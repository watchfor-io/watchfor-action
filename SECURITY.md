# Security

## Reporting

Please report vulnerabilities privately through GitHub's
[private vulnerability reporting](https://github.com/watchfor-io/watchfor-action/security/advisories/new)
on this repository, or by email to hello@watchfor.io with "security" in the
subject. You will get an answer within three working days. Please do not
open a public issue for anything that could be exploited before a fix is
out.

How WatchFor handles security in general, including the API this action
talks to: [watchfor.io/docs/security](https://watchfor.io/docs/security).

Supported: the latest release. Fixes ship as a new release; a published
tag is never rewritten, only the `v1` major tag moves.

## What the action does, and does not do

- It reads the API key from the `api-key` input and masks it in the job
  log before anything else runs. The key is sent only to `base-url`
  (default `https://watchfor.io`) as a bearer token; plain HTTP is refused
  except for `localhost`. It is never written to outputs, state or the job
  summary.
- It makes outbound HTTPS requests to the WatchFor REST API and nothing
  else. It runs no shell commands and executes nothing from inputs or API
  responses; JSON inputs are parsed as data only.
- What it can change is what the key's organization role and scope allow:
  maintenance windows and monitors. Give it a key of its own so it can be
  revoked without touching other integrations; every change it makes
  shows in the organization's activity log with the client
  `watchfor-action`.
- `dist/` is built from `src/` by `npm run build` with pinned
  dependencies; CI rebuilds it on every change and fails when the
  committed bundle differs. Third-party licenses of the bundled code are
  in `dist/licenses.txt`.
