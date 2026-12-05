# Changelog

Releases are tagged `vX.Y.Z`; `v1` points at the latest 1.x release. Dates
are the day the tag was pushed.

## Unreleased (1.1.0)

- `heartbeat`: pings a heartbeat monitor from a scheduled job, so a
  nightly build that fails or never runs raises an incident. Takes the
  monitor's `ping-url` (no API key needed) and `status`: `success`,
  `fail`, `start`, an exit code, or `job.status` as it is (`cancelled`
  sends nothing). A start and its finish pair up by `run-id`, which
  defaults to the workflow run and attempt, so WatchFor measures the run's
  duration. Retries network errors, 429 and 5xx with backoff, masks the
  ping URL, and writes a line to the job summary.
- `api-key` is no longer required by `action.yml`; every command except
  `heartbeat` still needs it and says so when it is missing.
- CI runs the action on `macos-latest` as well as `ubuntu-latest`, with
  the heartbeat steps against a local stand-in for the ping endpoint.
- `close: end` (the default for `maintenance` and `maintenance-end`)
  ends the window now instead of switching it off. A switched-off window
  brought alerts back within a minute, but its time up to the planned end
  still counted as maintenance, so an outage right after a short deploy
  was left out of uptime and SLA. Now alerts resume at once, the uptime
  exclusion stops when the job ends, and the window stays on the
  Maintenance page. A window that is no longer running by then (its
  `duration` ran out, or someone ended or switched it off) is logged and
  the job goes on. Against a WatchFor installation without the end-now
  call, the action still switches the window off as before.
- README: heartbeats from scheduled jobs, macOS and iOS pipelines
  (GitHub-hosted and drop-in macOS runners), and a GitLab CI example
  whose `date` call works on macOS too and whose `after_script` ends the
  window now.

## 1.0.0 — 2026-12-04

First release.

- `maintenance`: opens a maintenance window for monitors (ids or exact
  names) and tags before the step finishes, and closes it when the job
  ends, including on failure or cancellation. `maintenance-start` and
  `maintenance-end` do the same across jobs.
- `check`: runs check now on monitors and judges the first check that
  started after the step, including failing alert rules; runs live checks
  (`http-headers`, `ssl-check`, `dns-lookup`, `tls-grade`,
  `diagnose-target` and the rest of the catalog) against a URL. Job summary
  table, `result`/`failed`/`results` outputs, `fail-on`, `expected-status`
  and `min-grade`. When a monitor's check-now allowance is spent, waits for
  its next scheduled check instead.
- `monitor` / `monitor-delete`: creates or updates a monitor by exact name
  (only the stated fields are compared), deletes it with an optional tag
  guard; deleting what is already gone succeeds.
- Retries on 429 and 5xx with backoff, idempotency keys on every write,
  the API key masked before anything runs.
