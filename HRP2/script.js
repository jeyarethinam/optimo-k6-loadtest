// HRP2 — realistic HRP request flow (users spread across steps, not all doing the same action).
// Original HRP/ is left unchanged.
//
// Timeline per VU iteration (real pacing), minutes after request creation:
//   0      Login → List requests → Create request (Draft) → Get request
//   ~2     Get notes + load package sessions (package picker)
//   ~4     Add 25 packages, one PATCH per package, ~1 s apart (stock allocation)
//   ~6–7   Draft flags (PATCH attributes) + Save draft  (patch-queue, status Draft)
//   ~8–9   Download (full booking details)
//   ~10–12 Submit                                          (patch-queue, status Submitted)
//   ~12–14 End-client handling (list + summary)
//   ~14–16 Unsubmit via Optimo                             (patch-queue, status Draft)
//   23–26  Cancel request (cancel-booking)
//   +~2    pause, next iteration  → iteration ≈ 25–28 min
// Every step is separated by a randomized 110–120 s pause so VUs never sync up.
import { group, sleep } from "k6";
import exec from "k6/execution";
import { Gauge, Trend, Counter } from "k6/metrics";
import { login } from "./endpoints/auth.js";
import {
  listBookings,
  createBooking,
  getBooking,
  getNotes,
  getAuditHistories,
  resolvePackageStartDates,
  addSinglePackage,
  updateDraftFlags,
  getBookingFullDetails,
  getBookingSummary,
  queueBookingStatus,
  getPatchStatus,
  cancelBooking,
} from "./endpoints/booking.js";
import {
  HRP_CONTACT_ID,
  HRP_STATUS_DRAFT,
  HRP_STATUS_SUBMITTED,
  HRP_PACKAGES_PER_BOOKING,
  HRP_PACKAGE_GAP_S,
  HRP_STEP_PAUSE_MIN_S,
  HRP_STEP_PAUSE_MAX_S,
  HRP_CANCEL_AT_MIN_MIN,
  HRP_CANCEL_AT_MAX_MIN,
  HRP_PATCH_POLL_INTERVAL_S,
  HRP_PATCH_POLL_TIMEOUT_S,
  resolvePackageIds,
  uniqueEventName,
} from "./data.js";
import { loadProfile } from "./load-profile.js";
import { UNAUTHORIZED_MSG, logErrorReport, logFailedRequest } from "../shared/helpers.js";
import { createHandleSummary } from "./hrp-handle-summary.js";

const mode = __ENV.TEST_MODE || "smoke";
const environmentName = __ENV.ENV_NAME || __ENV.ENV || "HRP2";
const MAX_401_RETRIES = 3;
const P95_LIMIT_MS = Number(__ENV.P95_LIMIT_MS || "5000");
const P99_LIMIT_MS = Number(__ENV.P99_LIMIT_MS || "15000");

function envBool(name, fallback) {
  const v = __ENV[name];
  if (v === undefined || v === "") return fallback;
  return String(v).toLowerCase() === "true" || v === "1";
}

// Real pacing by default for load profiles; smoke runs fast unless HRP_PACING=real.
const PACING = (__ENV.HRP_PACING || (mode === "smoke" ? "fast" : "real")).toLowerCase();
const FAST = PACING === "fast";
// Full lifecycle is part of the realistic flow → unsubmit + cancel ON by default here.
const SKIP_UNSUBMIT = envBool("HRP_SKIP_UNSUBMIT", false);
const SKIP_CANCEL = envBool("HRP_SKIP_CANCEL", false);
const SKIP_AUDIT = envBool("HRP_SKIP_AUDIT", true);
const CLEANUP_ON_ERROR = envBool("HRP_CLEANUP_ON_ERROR", true);

const flowStepOrder = [
  "Login",
  "ListBookings",
  "CreateBooking",
  "GetBooking",
  "GetNotes",
  "GetAuditHistories",
  "AddPackage",
  "GetBookingAfterPackages",
  "DraftFlags",
  "SaveDraft",
  "Download",
  "SubmitBooking",
  "EndClientCheck",
  "UnsubmitBooking",
  "PatchStatusPoll",
  "VerifyStatus",
  "CancelBooking",
  "CleanupCancel",
  "LoginRefresh",
];

const smokeBookingIdGauge = new Gauge("smoke_booking_id");
const smokeContactIdGauge = new Gauge("smoke_contact_id");
const smokePackageCountGauge = new Gauge("smoke_package_count");
// Time from patch-queue 202 until the booking actually shows the new status.
const patchQueueSettleMs = new Trend("patch_queue_settle_ms", true);
const patchQueueTimeouts = new Counter("patch_queue_timeouts");
const iterationMinutes = new Trend("hrp_iteration_minutes");

function getModeOptions(testMode) {
  if (testMode === "hrp_ramp100" || testMode === "hrp100") return loadProfile.hrp_ramp100;
  if (testMode === "hrp_ramp" || testMode === "hrp200") return loadProfile.hrp_ramp;
  if (testMode === "hrp_ramp350" || testMode === "hrp350") return loadProfile.hrp_ramp350;
  if (testMode === "peak120_10m") return loadProfile.peak120_10m;
  if (testMode === "peak120") return loadProfile.peak120;
  if (testMode === "peak120_constant_10m") return loadProfile.peak120_constant_10m;
  if (testMode === "peak20_10m") return loadProfile.peak20_10m;
  return loadProfile.smoke;
}

const baseOptions = getModeOptions(mode);
export const options = {
  ...baseOptions,
  thresholds: {
    ...(baseOptions.thresholds || {}),
    http_req_failed: ["rate<0.01"],
    http_req_duration: [`p(95)<${P95_LIMIT_MS}`, `p(99)<${P99_LIMIT_MS}`],
    checks: ["rate>0.99"],
  },
  summaryTrendStats: ["avg", "min", "med", "max", "p(90)", "p(95)", "p(99)"],
};
for (const step of flowStepOrder) {
  const selector = `{flow_step:${step}}`;
  options.thresholds[`endpoint_requests${selector}`] = ["count>=0"];
  options.thresholds[`endpoint_duration${selector}`] = ["avg>=0"];
  options.thresholds[`endpoint_failures${selector}`] = ["count>=0"];
}

export const handleSummary = createHandleSummary({ mode, environmentName, flowStepOrder });

// ---------- pacing ----------
function rand(min, max) {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return lo + Math.random() * (hi - lo);
}

/** Randomized pause between user steps (110–120 s real, 1–2 s fast). */
function stepPause() {
  sleep(FAST ? rand(1, 2) : rand(HRP_STEP_PAUSE_MIN_S, HRP_STEP_PAUSE_MAX_S));
}

/** Short pause inside a step (e.g. between the 25 package adds). */
function smallPause(seconds) {
  sleep(FAST ? Math.min(seconds, 0.3) : seconds);
}

function minutesSince(ms) {
  return (Date.now() - ms) / 60000;
}

// ---------- step wrapper with per-step 401 refresh ----------
// A full iteration lasts ~25 min, so the token may expire mid-flow. On 401 we re-login and retry
// only the failing step — never restart the iteration (that would create a second booking).
function step(ctx, name, fn) {
  let authRetries = 0;
  for (;;) {
    exec.vu.tags.flow_step = name;
    try {
      return fn(ctx.token);
    } catch (e) {
      if (e && e.message === UNAUTHORIZED_MSG && authRetries < MAX_401_RETRIES) {
        authRetries += 1;
        exec.vu.tags.flow_step = "LoginRefresh";
        ctx.token = login();
        continue;
      }
      throw e;
    } finally {
      delete exec.vu.tags.flow_step;
    }
  }
}

/**
 * Status change through PATCH .../patch-queue, then wait until it has really applied.
 * patch-status keeps the PREVIOUS job's "Completed" until the new job starts, so "Completed"
 * alone is not proof — we confirm by reading the booking's status id.
 */
function changeStatusViaQueue(ctx, stepName, label, targetStatusId) {
  step(ctx, stepName, (t) => queueBookingStatus(t, ctx.bookingId, targetStatusId, label));
  const started = Date.now();
  const timeoutMs = (FAST ? Math.min(HRP_PATCH_POLL_TIMEOUT_S, 60) : HRP_PATCH_POLL_TIMEOUT_S) * 1000;
  let last = { status: null, errorMessage: null };
  let currentStatusId = null;

  while (Date.now() - started < timeoutMs) {
    sleep(HRP_PATCH_POLL_INTERVAL_S);
    last = step(ctx, "PatchStatusPoll", (t) => getPatchStatus(t, ctx.bookingId));
    if (last.status === "Failed") {
      throw new Error(
        `${label}: patch-queue Failed for bookingId=${ctx.bookingId}: ${last.errorMessage || "(no message)"}`
      );
    }
    if (last.status === "Processing") continue;
    // Completed or null (idle) → verify the booking really carries the target status.
    const b = step(ctx, "VerifyStatus", (t) => getBooking(t, ctx.bookingId)) || {};
    currentStatusId = b.statusId;
    if (String(currentStatusId) === String(targetStatusId)) {
      patchQueueSettleMs.add(Date.now() - started, { flow_step: stepName });
      return true;
    }
  }
  patchQueueTimeouts.add(1, { flow_step: stepName });
  throw new Error(
    `${label}: status ${targetStatusId} not applied within ${timeoutMs / 1000}s ` +
      `(patch-status=${last.status}, bookingStatus=${currentStatusId}) bookingId=${ctx.bookingId}`
  );
}

function logUnhandledFlowError(error, ctx = {}) {
  const failure = error?.k6Failure || {};
  const flowStep = failure.flowStep || exec?.vu?.tags?.flow_step || "UNMAPPED_STEP";
  const message = error?.message || String(error || "Unknown error");
  const details = {
    endpoint: failure.endpoint || flowStep,
    status: failure.status || "EXCEPTION",
    errorMessage: message,
    bookingId: failure.bookingId || ctx.bookingId,
    contactId: failure.contactId || ctx.contactId,
  };
  logErrorReport(details);
  logFailedRequest({
    requestTime: new Date().toISOString(),
    endpoint: failure.endpoint || flowStep,
    url: failure.url || "",
    method: failure.method || "",
    status: failure.status || "EXCEPTION",
    responseTimeMs: failure.responseTimeMs ?? null,
    networkError: failure.networkError || message,
    networkErrorCode: failure.networkErrorCode || "",
    requestBody: failure.requestBody || "",
    responseBody: failure.responseBody || (error?.stack ? String(error.stack) : message),
    ...details,
  });
}

function slotIndexForVu() {
  return ((Number(__VU) || 1) - 1) * 17 + (Number(__ITER) || 0);
}

/** 25 packages per booking, rotated per VU/iteration so users allocate different stock. */
function packagesForThisIteration() {
  const all = resolvePackageIds();
  const n = Math.max(1, HRP_PACKAGES_PER_BOOKING); // cycles through the list when it has fewer IDs
  const offset = slotIndexForVu() % all.length;
  const out = [];
  for (let i = 0; i < n; i++) out.push(all[(offset + i) % all.length]);
  return out;
}

export default function () {
  const iterStart = Date.now();
  const ctx = { contactId: __ENV.HRP_CONTACT_ID || HRP_CONTACT_ID };

  try {
    // ---- t=0: create the request ----
    group("001 Login", () => {
      exec.vu.tags.flow_step = "Login";
      try {
        ctx.token = login();
      } finally {
        delete exec.vu.tags.flow_step;
      }
    });
    group("002 List Requests", () => step(ctx, "ListBookings", (t) => listBookings(t)));
    smallPause(rand(2, 5));

    group("003 Create Request", () => {
      ctx.eventName = uniqueEventName(__VU || 0, __ITER || 0);
      const out = step(ctx, "CreateBooking", (t) => createBooking(t, ctx.contactId, ctx.eventName));
      ctx.bookingId = out?.bookingId;
      ctx.contactId = out?.contactId || ctx.contactId;
    });
    if (!ctx.bookingId) throw new Error("booking_id correlation failed after create");
    ctx.createdAt = Date.now();
    // Cancel moment for this request: random 23–26 min after creation.
    ctx.cancelAtMs =
      ctx.createdAt + (FAST ? 0 : rand(HRP_CANCEL_AT_MIN_MIN, HRP_CANCEL_AT_MAX_MIN) * 60000);

    if (__VU === 1) {
      const bId = Number(ctx.bookingId);
      const cId = Number(ctx.contactId);
      if (Number.isFinite(bId)) smokeBookingIdGauge.add(bId);
      if (Number.isFinite(cId)) smokeContactIdGauge.add(cId);
    }
    console.log(
      `HRP_IDS bookingId=${ctx.bookingId} contactId=${ctx.contactId} event=${ctx.eventName} vu=${__VU} iter=${__ITER} pacing=${PACING}`
    );
    group("004 Get Request", () => step(ctx, "GetBooking", (t) => getBooking(t, ctx.bookingId)));

    // ---- ~2 min: review request + open package picker ----
    stepPause();
    group("005 Get Notes", () => step(ctx, "GetNotes", (t) => getNotes(t, ctx.bookingId)));
    if (!SKIP_AUDIT) {
      group("006 Get Audit Histories", () =>
        step(ctx, "GetAuditHistories", (t) => getAuditHistories(t, ctx.bookingId))
      );
    }
    const pkgIds = packagesForThisIteration();
    // Session lookups are setup (picker load) — tagged under GetNotes' screen, not counted as AddPackage.
    const startByPkg = resolvePackageStartDates(ctx.token, pkgIds, slotIndexForVu());

    // ---- ~4 min: add packages one by one (stock allocation) ----
    stepPause();
    group("007 Add Packages (1 per request)", () => {
      for (let i = 0; i < pkgIds.length; i++) {
        const pkgId = pkgIds[i];
        step(ctx, "AddPackage", (t) =>
          addSinglePackage(t, ctx.bookingId, ctx.contactId, pkgId, startByPkg[String(pkgId)], ctx.eventName)
        );
        if (i < pkgIds.length - 1) smallPause(HRP_PACKAGE_GAP_S);
      }
    });
    group("008 Get Request After Packages", () => {
      const b = step(ctx, "GetBookingAfterPackages", (t) => getBooking(t, ctx.bookingId)) || {};
      ctx.packageCount = b.packageCount || 0;
    });
    if (__VU === 1) smokePackageCountGauge.add(Number(ctx.packageCount) || 0);
    console.log(
      `HRP_PACKAGES bookingId=${ctx.bookingId} added=${pkgIds.length} onBooking=${ctx.packageCount} at=${minutesSince(ctx.createdAt).toFixed(1)}min`
    );

    // ---- ~6–7 min: draft flags + save draft (status via patch-queue) ----
    stepPause();
    group("009 Draft Flags + Save Draft", () => {
      step(ctx, "DraftFlags", (t) => updateDraftFlags(t, ctx.bookingId, ctx.eventName));
      smallPause(rand(3, 8));
      changeStatusViaQueue(ctx, "SaveDraft", "Save Draft", HRP_STATUS_DRAFT);
    });

    // ---- ~8–9 min: download ----
    stepPause();
    group("010 Download", () => step(ctx, "Download", (t) => getBookingFullDetails(t, ctx.bookingId)));

    // ---- ~10–12 min: submit (patch-queue) ----
    stepPause();
    group("011 Submit Request", () =>
      changeStatusViaQueue(ctx, "SubmitBooking", "Submit Booking", HRP_STATUS_SUBMITTED)
    );
    console.log(`HRP_SUBMITTED bookingId=${ctx.bookingId} at=${minutesSince(ctx.createdAt).toFixed(1)}min`);

    // ---- ~12–14 min: end-client handling ----
    stepPause();
    group("012 End-client Handling", () => {
      step(ctx, "EndClientCheck", (t) => listBookings(t));
      step(ctx, "EndClientCheck", (t) => getBookingSummary(t, ctx.bookingId));
    });

    // ---- ~14–16 min: unsubmit via Optimo (patch-queue) ----
    if (!SKIP_UNSUBMIT) {
      stepPause();
      group("013 Unsubmit Request", () =>
        changeStatusViaQueue(ctx, "UnsubmitBooking", "Unsubmit Booking", HRP_STATUS_DRAFT)
      );
    }

    // ---- 23–26 min: cancellation ----
    if (!SKIP_CANCEL) {
      stepPause();
      const waitMs = ctx.cancelAtMs - Date.now();
      if (waitMs > 0) sleep(waitMs / 1000);
      group("014 Cancel Request", () => step(ctx, "CancelBooking", (t) => cancelBooking(t, ctx.bookingId)));
      ctx.cancelled = true;
      console.log(`HRP_CANCELLED bookingId=${ctx.bookingId} at=${minutesSince(ctx.createdAt).toFixed(1)}min`);
    }

    // Final pause so the next iteration doesn't start in lockstep (→ ~25–28 min total).
    stepPause();
    iterationMinutes.add(minutesSince(iterStart));
  } catch (e) {
    if (!e.k6Failure) logUnhandledFlowError(e, ctx);
    // Don't leave half-finished bookings holding stock: best-effort cancel.
    if (CLEANUP_ON_ERROR && !SKIP_CANCEL && ctx.bookingId && !ctx.cancelled) {
      try {
        step(ctx, "CleanupCancel", (t) => cancelBooking(t, ctx.bookingId));
        console.log(`HRP_CLEANUP_CANCELLED bookingId=${ctx.bookingId}`);
      } catch (_) {
        console.warn(`HRP_CLEANUP_FAILED bookingId=${ctx.bookingId}`);
      }
    }
    // Keep the VU desynchronised after a failure instead of hammering a new create immediately.
    stepPause();
    throw e;
  }
}
