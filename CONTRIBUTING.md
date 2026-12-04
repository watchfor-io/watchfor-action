# Contributing

Thank you for looking. Bug reports and small, focused pull requests are
welcome.

## Building and testing

```sh
npm ci
npm run all          # biome, tsc, vitest, then the bundle in dist/
```

Node 24. Unit tests need no network and no WatchFor account: the API is
played by a fake `fetch` (`test/helpers.ts`), and the waits in `check` run
on a fake clock.

`dist/` is committed, because GitHub runs the action straight from the
repository. Rebuild it with `npm run build` and commit it with the source
change; CI fails when they differ.

End-to-end against a real organization (it creates and deletes a monitor
and maintenance windows tagged `gha-test-*`, so use a test organization):

```sh
WATCHFOR_API_KEY=… npm run integration
```

`scripts/run-local.mjs` runs the bundle the way a runner does (inputs as
`INPUT_*` variables, outputs, state and summary through files, then the
post step), so this exercises exactly what users get.

## Pull requests

- One change per PR, with a test that fails without it.
- User-facing changes get a line in `CHANGELOG.md` and, where they change
  behaviour or inputs, a matching edit in `README.md` and `action.yml`.
- Comments explain a decision, not the code.
