# WatchFor GitHub Action

[![CI](https://github.com/watchfor-io/watchfor-action/actions/workflows/ci.yml/badge.svg)](https://github.com/watchfor-io/watchfor-action/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/watchfor-io/watchfor-action)](https://github.com/watchfor-io/watchfor-action/releases)

Deploy-time jobs for [WatchFor](https://watchfor.io) uptime and
infrastructure monitoring:

- **`maintenance`**: mute alerts for the monitors a deploy touches, and
  close the window when the job ends, including when it fails or is
  cancelled.
- **`check`**: after the deploy, run your monitors now and run live checks
  (HTTP status, certificate, DNS, TLS grade) from WatchFor's probe network.
  The job fails with a readable summary when something is down.
- **`monitor`** and **`monitor-delete`**: give each preview environment its
  own monitor and remove it when the pull request closes.
- **`heartbeat`**: ping a heartbeat monitor when a scheduled job finishes
  (a nightly build, a release train), so a run that fails or never starts
  raises an incident. Needs only the monitor's ping URL, no API key.

It is a JavaScript action with no shell steps, so it runs wherever the
Actions runner runs; CI runs it on Linux and macOS runners. See
[macOS and iOS pipelines](#macos-and-ios-pipelines).

```yaml
- uses: watchfor-io/watchfor-action@v1
  with:
    api-key: ${{ secrets.WATCHFOR_API_KEY }}
    command: check
    monitors: Checkout API
```

## Setup

1. In WatchFor, open **Settings → API keys** and create a key with
   **read + write** scope (owners and admins can do this).
2. In GitHub, add it as a repository or environment secret named
   `WATCHFOR_API_KEY`.

The key belongs to one organization; everything the action does happens
there and appears in the organization's
[activity log](https://watchfor.io/docs/organization/activity-log) with
the client `watchfor-action`. GitHub does not pass secrets to workflows
started from forks, so run these steps on `push`, `workflow_dispatch` or
`pull_request` from branches of the same repository.

## Mute alerts while you deploy

One step before the deploy. The window opens before the step finishes and
closes when the job ends, whatever the outcome.

```yaml
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      - uses: watchfor-io/watchfor-action@v1
        with:
          api-key: ${{ secrets.WATCHFOR_API_KEY }}
          command: maintenance
          tags: production # every monitor tagged "production"
          duration: 30m # the longest it may stay open

      - run: ./deploy.sh
```

Name monitors instead of (or as well as) tags, one per line or
comma-separated:

```yaml
monitors: |
  Checkout API
  Storefront, EU
```

While the window is open, checks keep running: you see what happened
during the deploy, nobody is paged, and by default the time is left out of
uptime and SLA figures (`exclude-from-uptime: false` keeps it in). The
window is named `Deploy owner/repo@sha` and links back to the workflow run,
so the Maintenance page shows which deploy it was.

### Deploys that span several jobs

Open the window in one job and close it in another with the id output:

```yaml
jobs:
  start:
    runs-on: ubuntu-latest
    outputs:
      window: ${{ steps.mw.outputs.maintenance-id }}
    steps:
      - id: mw
        uses: watchfor-io/watchfor-action@v1
        with:
          api-key: ${{ secrets.WATCHFOR_API_KEY }}
          command: maintenance-start
          tags: production
          duration: 1h

  deploy:
    needs: start
    runs-on: ubuntu-latest
    steps:
      - run: ./deploy.sh

  finish:
    needs: [start, deploy]
    if: always()
    runs-on: ubuntu-latest
    steps:
      - uses: watchfor-io/watchfor-action@v1
        with:
          api-key: ${{ secrets.WATCHFOR_API_KEY }}
          command: maintenance-end
          maintenance-id: ${{ needs.start.outputs.window }}
```

If `finish` never runs, the window still ends on its own after `duration`.
`maintenance-end` also accepts the window's exact `name` instead of the id;
it only ever closes a window that is running, never one planned for later.

## Verify the deploy

`check` runs **check now** on each monitor, waits for the result of a check
that started after the step, and judges it the way WatchFor's alerting
does: a critical alert rule failing on that check (an HTTP 500, missing
text) fails the step, not only a site that does not answer. A failing
warning rule, such as a slow response, is a warning.

```yaml
- run: ./deploy.sh

- uses: watchfor-io/watchfor-action@v1
  with:
    api-key: ${{ secrets.WATCHFOR_API_KEY }}
    command: check
    tags: production
```

Live checks run from WatchFor's probe network against any URL, monitored or
not:

```yaml
- uses: watchfor-io/watchfor-action@v1
  with:
    api-key: ${{ secrets.WATCHFOR_API_KEY }}
    command: check
    url: https://shop.example.com/health
    diagnostics: http-headers, ssl-check, dns-lookup, tls-grade
    expected-status: 200
    min-grade: B
```

Both can go in one step. The job summary shows one row per check:

| Check                    | Target                          | Result | Details                | Location           |
| ------------------------ | ------------------------------- | ------ | ---------------------- | ------------------ |
| Monitor: Checkout API    | https://shop.example.com/api    | Passed | HTTP 200 in 182 ms     | Frankfurt, Germany |
| Live check: HTTP headers | https://shop.example.com/health | Failed | HTTP 503, expected 200 | Vilnius, Lithuania |
| Live check: TLS grade    | shop.example.com                | Passed | grade A                | Vilnius, Lithuania |

- **Results** are `passed`, `warning` or `failed` (`result` output), with
  every row as JSON in `results`. `fail-on: error` (default) fails the job
  on failed checks and checks that could not run; `warning` also on
  warnings (a certificate expiring within 14 days, a warning incident, a
  paused monitor); `never` only reports.
- **Live checks**: any check listed in
  [Live diagnostics](https://watchfor.io/docs/api/diagnostics), plus
  `diagnose-target` (DNS, TLS, HTTP and ping from up to three regions in
  one verdict; plans with location selection). Hostname checks such as
  `ssl-check` get the URL's hostname. Options per check:
  `diagnostic-options: '{"dns-lookup": {"recordType": "AAAA"}}'`.
- **Check-now allowance**: each plan allows a number of check-now runs per
  monitor per hour. When it is spent, the step waits for the monitor's next
  scheduled check instead, so a second deploy within the hour is still
  verified. `timeout` (default 300 seconds) bounds the wait; set it above
  the monitor's interval. Live checks spend the same hourly allowance as
  the dashboard's Toolbox.
- **Heartbeat** monitors are judged by their current status; there is
  nothing to run.

## Preview environments

Create or update a monitor when a preview deploys, delete it when the pull
request closes. The monitor is found by its exact name, so re-runs and new
commits update the same monitor instead of adding another.

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened, closed]

jobs:
  preview-monitor:
    runs-on: ubuntu-latest
    steps:
      - if: github.event.action != 'closed'
        uses: watchfor-io/watchfor-action@v1
        with:
          api-key: ${{ secrets.WATCHFOR_API_KEY }}
          command: monitor
          name: preview-pr-${{ github.event.number }}
          url: https://pr-${{ github.event.number }}.preview.example.dev
          tags: preview
          interval: 5m
          config: '{"notificationGroupIds": []}' # watch it, page nobody

      - if: github.event.action == 'closed'
        uses: watchfor-io/watchfor-action@v1
        with:
          api-key: ${{ secrets.WATCHFOR_API_KEY }}
          command: monitor-delete
          name: preview-pr-${{ github.event.number }}
          tags: preview
```

- `monitor` creates an HTTP monitor by default; `type` picks another (`api`,
  `ssl`, `tcp`, `dns`, `heartbeat`, …) and `config` takes the type's
  settings as JSON. Field names per type:
  [monitor type catalog](https://watchfor.io/docs/api/monitor-types).
- On a monitor that exists, only what the step states is compared and
  changed (target, interval, tags, locations, description, config); an
  input left empty never resets something set in the dashboard. A
  monitor's type cannot change.
- Without `locations`, a new monitor runs from one location in each of up
  to three regions (Europe and North America first), within the plan's
  region limit. `locations: Frankfurt, London` picks cities; names that
  contain a comma go one per line.
- `monitor-delete` with `tags` only deletes a monitor that carries every
  one of them, so a same-named monitor someone made by hand survives. A
  monitor that is already gone counts as done. Tags alone never delete
  anything.
- Outputs: `monitor-id`, `monitor-url`, `created`, and `ping-url` for a
  heartbeat monitor.

## Heartbeats from scheduled jobs

Some jobs fail by not running at all: the nightly build whose schedule was
edited away, the runner pool that was empty all night. Nothing errors, so
nothing alerts. A [heartbeat monitor](https://watchfor.io/docs/monitors/heartbeat)
turns that around: WatchFor expects a ping on a schedule (every 24 hours,
or a cron expression such as `0 2 * * *`, plus a grace period) and opens an
incident when the ping does not arrive.

```yaml
on:
  schedule:
    - cron: "0 2 * * *"

jobs:
  nightly:
    runs-on: macos-latest
    steps:
      - uses: watchfor-io/watchfor-action@v1
        with:
          command: heartbeat
          ping-url: ${{ secrets.WATCHFOR_NIGHTLY_PING_URL }}
          status: start

      - uses: actions/checkout@v7
      - run: ./scripts/nightly.sh

      - if: always()
        uses: watchfor-io/watchfor-action@v1
        with:
          command: heartbeat
          ping-url: ${{ secrets.WATCHFOR_NIGHTLY_PING_URL }}
          status: ${{ job.status }}
```

- **`ping-url`** is the URL on the monitor's **Setup** tab
  (`https://ingest.watchfor.io/p/<token>`), or only the token. Store it as
  a secret: anyone with it can ping the monitor. The action masks it and
  never prints it. A `monitor` step with `type: heartbeat` returns it as
  the `ping-url` output.
- **`status`**: `success` (default), `fail`, `start`, or an exit code
  `0`-`255`. The values of `job.status` work as they are: `failure` sends
  a failure, `cancelled` sends nothing. WatchFor's default alert rules:
  no ping in time is a critical _Missed schedule_ incident, a failure ping
  is a _Run failed_ warning. A failure still counts as a check-in, so you
  hear "the build failed", not "the build did not run".
- **Run duration**: a `start` ping and the finish ping that follows it with
  the same `run-id` measure how long the run took. The default run id is
  the workflow run and attempt, so a start and a finish in the same run
  pair up across jobs too.
- **What the ping carries**: `description` (default: the workflow, commit
  and a link to the run, up to 10 KB), shown with the ping in the monitor's
  **Pings** tab.
- **Delivery**: network errors, 429 and 5xx answers are retried with
  backoff (four retries, honouring `Retry-After` up to 30 seconds). A ping
  that cannot be delivered fails the step; `fail-on: never` makes it a
  warning. Either way the monitor reports a missed schedule if no ping
  arrives in time.
- GitHub may start scheduled workflows late when it is busy, so give the
  monitor a grace period that covers the delay plus the job's longest run.

## macOS and iOS pipelines

The action needs nothing from the runner beyond the Actions runner itself,
so it works on GitHub-hosted macOS runners (`runs-on: macos-latest`) and
on drop-in macOS runners such as [GetMac](https://getmac.io)'s Apple
Silicon runners (`runs-on: getmac`). CI runs the action on `ubuntu-latest`
and `macos-latest` on every change. A self-hosted runner needs a runner
version that runs `node24` actions.

Three jobs that catch what mobile release pipelines miss:

### Check the API after a TestFlight upload

The build is on its way to testers; make sure the backend it talks to is
answering, and fail the job before anyone opens the app if it is not.
Move the step above the upload to block the upload instead.

```yaml
jobs:
  beta:
    runs-on: getmac # or macos-latest
    steps:
      - uses: actions/checkout@v7
      - run: bundle exec fastlane beta # build, sign, upload to TestFlight

      - uses: watchfor-io/watchfor-action@v1
        with:
          api-key: ${{ secrets.WATCHFOR_API_KEY }}
          command: check
          tags: mobile-api # the monitors of the app's backend
          url: https://api.example.com/v2/health
          diagnostics: api-tester, ssl-check
          expected-status: 200
```

`ssl-check` fails when the API's certificate does not validate, which is
what the app's network calls see too, and warns when it expires within 14
days (`fail-on: warning` turns that into a failure).

### Mute alerts while the backend deploys

Backend and app often ship from one workflow. Wrap the backend deploy in a
maintenance window on a Linux runner, and keep the Mac for the build:

```yaml
jobs:
  backend:
    runs-on: ubuntu-latest
    steps:
      - uses: watchfor-io/watchfor-action@v1
        with:
          api-key: ${{ secrets.WATCHFOR_API_KEY }}
          command: maintenance
          tags: mobile-api
          duration: 20m
      - run: ./deploy-backend.sh

  ios:
    needs: backend
    runs-on: getmac # or macos-latest
    steps:
      - uses: actions/checkout@v7
      - run: bundle exec fastlane release
      - uses: watchfor-io/watchfor-action@v1
        with:
          api-key: ${{ secrets.WATCHFOR_API_KEY }}
          command: check
          tags: mobile-api
```

The window closes when the `backend` job ends, and the `ios` job checks
the same monitors once the deploy is done.

### Heartbeat for nightly builds

The [heartbeat example](#heartbeats-from-scheduled-jobs) above runs on a
Mac as it is: change `runs-on` to `getmac` or keep `macos-latest`. Create
the monitor in cron mode with the workflow's schedule (`0 2 * * *`, UTC)
and a grace period longer than the build.

## Inputs

| Input                 | Used by                                               | Default                       | Meaning                                                                                                  |
| --------------------- | ----------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------------- |
| `api-key`             | all except heartbeat                                  | (required)                    | Read + write API key, from a secret                                                                      |
| `command`             | all                                                   | (required)                    | `maintenance`, `maintenance-start`, `maintenance-end`, `check`, `monitor`, `monitor-delete`, `heartbeat` |
| `monitors`            | maintenance, check, monitor-delete                    |                               | Monitor ids or exact names                                                                               |
| `tags`                | maintenance, check, monitor, monitor-delete           |                               | Monitor tags (see each command)                                                                          |
| `name`                | maintenance, maintenance-end, monitor, monitor-delete |                               | Window name, or the monitor's exact name                                                                 |
| `description`         | maintenance, monitor, heartbeat                       | workflow, commit and run link | Window or monitor description; the text stored with a ping                                               |
| `duration`            | maintenance                                           | `30m`                         | Longest the window stays open: `45`, `30m`, `2h`, `1d` (5 minutes to 30 days)                            |
| `maintenance-id`      | maintenance-end                                       |                               | The `maintenance-id` output of `maintenance-start`                                                       |
| `close`               | maintenance, maintenance-end                          | `end`                         | `end` or `delete`, see [Closing a window](#closing-a-window)                                             |
| `exclude-from-uptime` | maintenance                                           | `true`                        | Leave the window's time out of uptime and SLA                                                            |
| `url`                 | check, monitor                                        |                               | Live-check target; the monitor's target                                                                  |
| `diagnostics`         | check                                                 |                               | Live checks to run against `url`                                                                         |
| `diagnostic-options`  | check                                                 |                               | JSON options per live check                                                                              |
| `expected-status`     | check                                                 | `200-399`                     | Status codes `http-headers` and `api-tester` accept: `200`, `2xx`, `200,301`                             |
| `min-grade`           | check                                                 |                               | Fail a graded check below this WatchFor Grade (`A+` … `F`)                                               |
| `fail-on`             | check, heartbeat                                      | `error`                       | `error`, `warning` or `never` (heartbeat: `never` makes an undelivered ping a warning)                   |
| `timeout`             | check                                                 | `300`                         | Seconds to wait for monitor results                                                                      |
| `type`                | monitor                                               | `http`                        | Monitor type                                                                                             |
| `interval`            | monitor                                               | type default                  | Seconds between checks: `60`, `5m`                                                                       |
| `locations`           | monitor                                               | spread over 3 regions         | Location ids, names or cities                                                                            |
| `config`              | monitor                                               |                               | Type-specific settings as JSON                                                                           |
| `ping-url`            | heartbeat                                             |                               | The heartbeat monitor's ping URL (or token), from a secret                                               |
| `status`              | heartbeat                                             | `success`                     | `success`, `fail`, `start`, an exit code `0`-`255`, or a `job.status` value                              |
| `run-id`              | heartbeat                                             | run id and attempt            | Pairs a `start` with its finish to measure the run's duration                                            |
| `base-url`            | all                                                   | `https://watchfor.io`         | Only for a non-production WatchFor installation                                                          |

## Outputs

| Output                | Command                        | Value                                                                                 |
| --------------------- | ------------------------------ | ------------------------------------------------------------------------------------- |
| `maintenance-id`      | maintenance, maintenance-start | The window's id                                                                       |
| `maintenance-ends-at` | maintenance, maintenance-start | Latest end, ISO 8601                                                                  |
| `result`              | check                          | `passed`, `warning` or `failed`                                                       |
| `failed`              | check                          | Checks that failed or could not run                                                   |
| `results`             | check                          | JSON array: `kind`, `name`, `target`, `outcome`, `detail`, `location`, `grade`, `url` |
| `monitor-id`          | monitor                        | The monitor's id                                                                      |
| `monitor-url`         | monitor                        | Its page in the dashboard                                                             |
| `created`             | monitor                        | `true` when this step created it                                                      |
| `ping-url`            | monitor                        | Heartbeat monitors: the URL your job pings                                            |
| `deleted`             | monitor-delete                 | Number of monitors deleted                                                            |
| `deleted-ids`         | monitor-delete                 | Their ids, comma-separated                                                            |

## Closing a window

Both ways to close a window early bring alerts back at once:

- **`close: end`** (default) ends the window now. Its uptime exclusion
  stops at the same moment instead of running to the planned end, and the
  window stays on the Maintenance page with the deploy's name and run
  link.
- **`close: delete`** removes the window. The deploy no longer shows on
  the Maintenance page, and its time counts in uptime like any other.

A window that is no longer running when the job ends (it reached the end
of `duration`, or someone ended or switched it off on the Maintenance
page) is left as it is; the step logs it and the job goes on.

A window that closes within its first minute is removed in both modes;
nothing about it was recorded yet. Plans limit how many windows can be
active or upcoming at once; closed windows do not count.

## How the action behaves

- **Secrets**: the key and the ping URL are masked in the log before
  anything else runs. The key is only ever sent to `base-url` as a bearer
  token; `heartbeat` sends no key at all. Error messages repeat the API's
  own message, never the request.
- **Retries**: a 429 or 5xx answer is retried with exponential backoff
  (honouring `Retry-After` up to 30 seconds). Writes carry an
  `Idempotency-Key`, so a retried request never opens a second window or
  creates a second monitor.
- **Failures are explicit**: an unknown monitor name or tag fails the step
  instead of checking nothing. Every refusal names the field or the limit,
  for example a read-only key or a plan's window limit.
- **Runtime**: Node 24 (`runs.using: node24`), tested on Linux and macOS
  runners, bundled with its two dependencies, [`@actions/core`](https://github.com/actions/toolkit) and
  the official [`watchfor`](https://www.npmjs.com/package/watchfor) SDK.

## Other CI systems

Everything the action does is a few calls to the
[REST API](https://watchfor.io/docs/api). In GitLab CI, for example, a
deploy wrapped in a maintenance window:

```yaml
deploy:
  script:
    - |
      WINDOW=$(curl -sf https://watchfor.io/api/v1/maintenance-windows \
        -H "Authorization: Bearer $WATCHFOR_API_KEY" -H "Content-Type: application/json" \
        -d "{\"name\":\"Deploy $CI_PROJECT_PATH@$CI_COMMIT_SHORT_SHA\",\"startsAt\":\"$(date -u -v+10S +%FT%TZ 2>/dev/null || date -u -d '+10 seconds' +%FT%TZ)\",\"durationMinutes\":30,\"monitorTags\":[\"production\"]}" \
        | jq -r .id)
    - echo "WINDOW=$WINDOW" > window.env
    - ./deploy.sh
  after_script:
    - source window.env
    - 'curl -sf -X POST "https://watchfor.io/api/v1/maintenance-windows/$WINDOW/complete" -H "Authorization: Bearer $WATCHFOR_API_KEY"'
```

The `date` line works with both GNU `date` (Linux) and BSD `date` (macOS
runners). A heartbeat needs no API key, only the ping URL:

```yaml
nightly:
  script:
    - curl -fsS --retry 3 "$WATCHFOR_PING_URL/start?rid=$CI_PIPELINE_ID"
    - ./scripts/nightly.sh
  after_script:
    - |
      case "$CI_JOB_STATUS" in
        success) curl -fsS --retry 3 "$WATCHFOR_PING_URL?rid=$CI_PIPELINE_ID" ;;
        failed) curl -fsS --retry 3 "$WATCHFOR_PING_URL/fail?rid=$CI_PIPELINE_ID" ;;
      esac # canceled: no ping
```

More GitLab CI examples (post-deploy checks, macOS runners):
[GitHub Actions and other CI](https://watchfor.io/docs/api/github-actions#gitlab-ci).
The [SDKs](https://watchfor.io/docs/api#sdks--cli) for TypeScript, Python and
Ruby wrap the same calls; their `watchfor` CLI reads status, incidents and
checks from any shell.

## Versioning

Releases follow semantic versioning. `@v1` moves to every 1.x release;
pin a full version (`@v1.0.0`) or a commit SHA if you prefer to update
deliberately. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Support

Questions and bugs: [open an issue](https://github.com/watchfor-io/watchfor-action/issues)
or write to hello@watchfor.io. Security reports: see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
