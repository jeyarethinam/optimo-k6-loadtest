# LA2028 Load Test: Archived Results

## 1. Test details (fill in before archiving)

| Item | Value |
|---|---|
| Operator | |
| Test start (UTC) | see `run_info.json` > `TestStartUTC` |
| Test end (UTC) | see `run_info.json` > `TestEndUTC` |
| Duration (seconds) | see `run_info.json` > `DurationSeconds` |
| Queues back to baseline (UTC) | see `run_info.json` > `QueuesAtBaselineUTC` |
| Database | `la2028_clone` (Azure SQL Managed Instance, East US) |
| API build | |
| MI vCores | |
| App instances / SKU | |
| k6 script, version and ramp-up / peak / ramp-down | |
| Load generator location | |
| Production checks included | Yes if any `*_prod_*` files exist, otherwise No |
| Trial runs or other activity (UTC) | |
| Deviations / missing data | |

Sri Lanka time = UTC + 05:30.

## 2. Targets and results

| Measure | Target | Result | Pass/Fail |
|---|---|---|---|
| Concurrent users | 500 | | |
| POST booking average | <= 2.5 s | | |
| POST booking P95 | <= 5 s | | |
| Successful bookings | record | | |
| Throughput (successful bookings / duration seconds) | record | | |
| Unexpected errors | none | | |
| Expected stock rejections / retries | record separately | | |
| Transactional integrity violations | none | | |

Response times must be for **POST booking only**, not the overall k6 `http_req_duration`.

## 3. Archive layout

```
LA2028_LoadTest_<date>/
  README.md
  database/   run_<UTC date_time>.zip
  k6/         k6-report.html, k6-raw.gz, summary screenshot, test script (no secrets)
  azure/      MI CPU and IO, App Service CPU, memory, requests, HTTP 5xx
  integrity/  results of the Optimo application checks
```

## 4. How to archive

1. Wait until the collector shows **Finished**.
2. Use the `run_...` folder for the real test: its `run_info.json` has both start and end times. Do not include aborted or trial runs as test results.
3. Copy `run_<date_time>.zip` into `database/`. If there is no zip, right-click the run folder and compress it, and note that the run was incomplete.
4. Add the k6, Azure and integrity files. They are **not** inside the collector zip.
5. Zip the whole `LA2028_LoadTest_<date>` folder and store it in an access-restricted location.

## 5. Database file names

`<block>_<stage>_rs<result number>.csv`

| Stage | Meaning |
|---|---|
| `pre` | Before the test |
| `during` | Repeated samples. Filter by test start and end time |
| `post1` | Immediately after the test |
| `post2` | After the queue monitoring period (check whether queues recovered) |
| `post` | Deadlocks, Query Store and final integrity results |
| `post_late` | Collected later with menu option 3 |
| `*_prod` | Production read-only checks, if selected |

| Block | Content (result number) |
|---|---|
| 01 | Database settings (rs1), instance info (rs2), Query Store health (rs3) |
| 02 | Compilation counters |
| 03 | Instance wait counters |
| 05 | File IO |
| 06 | Index operational counters |
| 07 | Performance counters (rs1), table row counts (rs2), index state (rs3) |
| 08 | Schedulers, including runnable tasks |
| 09 | Blocked or long requests (rs1), waiting tasks and latches (rs2) |
| 10 | Sleeping sessions with open transactions |
| 11 | Pending memory grants (rs1), active and blocked requests by database (rs2) |
| 12 | Tempdb space (rs1), log space (rs2), log reuse wait (rs3) |
| 13 | Approximate queue rows (rs1), audit queue depth (rs2), queue columns (rs3) |
| 14 | Availability queue (rs1), recalculating timeslots (rs2), transmission queue (rs3), service queue status (rs4) |
| 15 | Deadlock source (rs1), deadlock events (rs2), plus `deadlock_*.xdl` graphs |
| 16 | Query Store top statements, also ranked by duration, reads and writes |
| 17 | Query Store wait categories (rs1), waits by query (rs2) |
| 18 | Targeted optimisation evidence |
| 19 | Negative available covers (rs1), negative reservation covers (rs2), negative allocated covers (rs3), possible over-capacity (rs4), possible duplicate tickets (rs5) |

Block 04 has no query. `run_info.json` holds run times and entered figures. `collector*.log` files record errors. The `.sql` file in the run folder is the version used.

## 6. Check data quality first

- Search all `collector*.log` files for `ERROR`, `FAILED` and `WARNING`.
- A `during` file with headings only means no rows were returned by the saved samples. Check the logs before concluding there was no problem.
- Sampling intervals are approximate.
- `CollectorPcUTC` is the PC clock. `CapturedUTC`, where present, is the server clock. The difference is in `PcClockMinusServerSeconds`.
- `HasViewServerState = 0` can appear when only the narrower performance permission was granted. Judge by the block results.
- Check the `.sql` copy: if block 02 selects `query_text_id` and not `query_sql_text`, SQL text was left out of block 02.

## 7. How to analyse

| Area | Method |
|---|---|
| Compilations (02) | Match by `query_id`; subtract `pre` from post for `count_compiles` and `EstimatedCompilationCPUSeconds`. Do not subtract averages. New IDs can be expected; missing IDs or negative values may mean a reset |
| Waits (03) | Subtract `pre` from `post1` per `wait_type`; ignore idle and background waits |
| File IO (05) | Change in stall time / change in operations |
| Indexes (06) | Compare per index; counters can reset |
| Rate counters (07) | Change in value / seconds between captures. Memory Grants Pending is read as is |
| CPU pressure (08) | Look for sustained `runnable_tasks_count` above zero during peak |
| Blocking (09, 10) | Follow `blocking_session_id` to the first blocker; check sleeping open transactions and `PAGELATCH` waits |
| Queues (12-14) | Compare baseline, peak and recovery |
| Deadlocks (15) | Count only events inside the test window; the server buffer is limited and may have lost older events |
| Query Store (16-18) | Edge intervals can include non-test activity; compare per execution and per successful booking |
| Integrity (19) | Compare `pre` and `post`. Investigate increases; existing anomalies are not caused by the test by default |

Instance-level figures include other databases on the shared instance.

Block 19 is only a screening check. Also verify oversell, orphaned or expired reservations, allocation reconciliation, missing or duplicate tickets, partial bookings, invoice and payment totals, audit completeness and integration actions.

## 8. Security

Results can contain SQL text, customer data, server names, host names and login names. Restrict access, never include passwords or tokens, and check data rules before sharing.
