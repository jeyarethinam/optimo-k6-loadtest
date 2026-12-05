/**
 * HRP realistic ramp: +STEP VUs every 5 min up to PEAK, then a plateau.
 * Each VU iteration is ~25–28 min, so ramp-down waits (gracefulRampDown) for in-flight
 * iterations to finish their cancel step instead of leaving bookings open.
 *
 * Total wall time ≈ ramp + plateau + 1m ramp-down + up to ~28m for in-flight users to finish:
 *   hrp_ramp100 (100): 15m + 30m + 1m + ≤28m ≈ 46m of load, ~1h15m max
 *   hrp_ramp    (200): 25m + 30m + 1m + ≤28m ≈ 56m of load, ~1h25m max
 *   hrp_ramp350 (350): 45m + 30m + 1m + ≤28m ≈ 76m of load, ~1h45m max
 */
function stepRamp(prefix, defStep, defPeak) {
  const step = Number(__ENV[`${prefix}_STEP_VUS`] || defStep);
  const peak = Number(__ENV[`${prefix}_PEAK_VUS`] || defPeak);
  const plateau = __ENV[`${prefix}_PLATEAU`] || "30m";
  const stages = [];
  for (let vus = step; vus < peak + step; vus += step) {
    const target = Math.min(vus, peak);
    stages.push({ duration: "30s", target }); // step up
    stages.push({ duration: "4m30s", target }); // hold → one step every 5 min
    if (target === peak) break;
  }
  stages.push({ duration: plateau, target: peak });
  stages.push({ duration: "1m", target: 0 });
  return {
    scenarios: {
      hrp_ramp: {
        executor: "ramping-vus",
        startVUs: 0,
        stages,
        gracefulRampDown: "30m",
        gracefulStop: "30m",
      },
    },
  };
}

export const loadProfile = {
  // 100 users: +40 every 5 min (40 → 80 → 100). Override: HRP100_STEP_VUS / HRP100_PEAK_VUS / HRP100_PLATEAU
  hrp_ramp100: stepRamp("HRP100", 40, 100),
  // 200 users: +40 every 5 min (HRP-side profile). Override: HRP_STEP_VUS / HRP_PEAK_VUS / HRP_PLATEAU
  hrp_ramp: stepRamp("HRP", 40, 200),
  // 350 users: +40 every 5 min, same steps as the 200 profile (45-min ramp). Override: HRP350_STEP_VUS / HRP350_PEAK_VUS / HRP350_PLATEAU
  hrp_ramp350: stepRamp("HRP350", 40, 350),

  smoke: {
    vus: 1,
    iterations: 1,
  },

  // Matches Peak UI: 120 VUs, 10 mins, base load 24
  // 2m @ 24 → 2m ramp to 120 → 2m @ 120 → 2m ramp to 24 → 2m @ 24
  peak120_10m: {
    stages: [
      { duration: "2m", target: 24 },
      { duration: "2m", target: 120 },
      { duration: "2m", target: 120 },
      { duration: "2m", target: 24 },
      { duration: "2m", target: 24 },
    ],
  },

  // Alias of Peak UI profile (same wave)
  peak120: {
    stages: [
      { duration: "2m", target: 24 },
      { duration: "2m", target: 120 },
      { duration: "2m", target: 120 },
      { duration: "2m", target: 24 },
      { duration: "2m", target: 24 },
    ],
  },

  // Flat 120 VU for 10 minutes (no ramp — pure peak percentiles)
  peak120_constant_10m: {
    vus: 120,
    duration: "10m",
  },

  // Smaller soak before jumping to 120
  peak20_10m: {
    stages: [
      { duration: "2m", target: 4 },
      { duration: "2m", target: 20 },
      { duration: "2m", target: 20 },
      { duration: "2m", target: 4 },
      { duration: "2m", target: 4 },
    ],
  },
};

