# Changelog

Releases are tagged `vX.Y.Z`; `v1` points at the latest 1.x release. Dates
are the day the tag was pushed.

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
