# Memory leak reproduction: `@restatedev/restate-sdk` `invocationLoggers` Map

A minimal, self-contained reproduction of a memory leak in
[`@restatedev/restate-sdk`](https://www.npmjs.com/package/@restatedev/restate-sdk)
on the fetch/Bun target. Each handler invocation leaks ~500–600 KB because a
module-level `invocationLoggers` Map in `core_logging.js` accumulates one entry
per invocation and only removes them on connection abort — never on normal
completion.

This repo runs the same test against two side-by-side installs of the SDK:

- `@restatedev/restate-sdk@1.14.1` — the unmodified npm package, leaks.
- `@restatedev/restate-sdk-patched@npm:@restatedev/restate-sdk@1.14.1` — the
  same npm package installed under an alias, then monkey-patched at install
  time to add the missing `destroyLogger(this.loggerId)` in the `finally` block.
  Does not leak.

See [`BUG-REPORT.md`](./BUG-REPORT.md) for the full root-cause analysis.

## Result

```
Phase A: 500 invocations of test-leaky/<key>/ping (unpatched SDK)
  done in 3.5s:
    RSS  101.4 MB -> 364.4 MB   (+262.97 MB, 538.6 KB/call)
    Heap 6.0 MB -> 266.3 MB   (+260.33 MB, 533.2 KB/call)

Phase B: 500 invocations of test-fixed/<key>/ping (patched SDK)
  done in 5.1s:
    RSS  364.4 MB -> 370.5 MB   (+6.11 MB, 12.5 KB/call)
    Heap 266.3 MB -> 268.5 MB   (+2.15 MB, 4.4 KB/call)

Verdict
  unpatched SDK : 533.2 KB heap/call
    patched SDK : 4.4 KB heap/call
  -> bug confirmed in @restatedev/restate-sdk; @restatedev/restate-sdk-patched does NOT leak
```

The patched SDK's 4.4 KB/call is measurement noise — it doesn't grow further
with more iterations.

## Requirements

- Docker (Compose v2)

Bun and the SDK run inside containers — nothing is installed on the host.

## How to run

```sh
bun install   # runs the postinstall patch script (see below)
docker compose up
```

The `service` container exposes two endpoints in one Bun process:

- `:9090` — fetch endpoint built with the **unpatched** SDK, hosting the
  `test-leaky` Virtual Object.
- `:9091` — fetch endpoint built with the **patched** SDK, hosting the
  `test-fixed` Virtual Object.

It registers both deployments with Restate, then runs two phases (default
`N=500` invocations each) against
`test-leaky/<key>/ping` and `test-fixed/<key>/ping`, sampling RSS / heap
before and after each phase with two `Bun.gc(true)` flushes in between.

To tear everything down:

```sh
docker compose down
```

### Tuning

```sh
N=2000 docker compose up
```

The leak scales linearly with `N`.

## How the monkey patch is wired up

`packages/service/package.json` has two dependencies that resolve to the same
npm tarball:

```json
{
  "dependencies": {
    "@restatedev/restate-sdk": "1.14.1",
    "@restatedev/restate-sdk-patched": "npm:@restatedev/restate-sdk@1.14.1"
  },
  "scripts": {
    "postinstall": "bun run scripts/patch-sdk.mjs"
  }
}
```

Bun's isolated install dedupes both names to a single physical location under
`node_modules/.bun/@restatedev+restate-sdk@1.14.1/`, so editing one would edit
the other. The [`scripts/patch-sdk.mjs`](packages/service/scripts/patch-sdk.mjs)
postinstall step:

1. Detects that `node_modules/@restatedev/restate-sdk-patched` is the dedup
   symlink, then replaces it with an independent copy of the same package
   contents.
2. Symlinks the peer deps (`@restatedev/restate-sdk-core`) inside the new copy
   so module resolution still works.
3. Edits `dist/endpoint/handlers/generic.js`, adding `destroyLogger(this.loggerId)`
   in the `finally` block of `RestateInvokeResponse.process()`:

   ```diff
        } finally {
   +      /* monkey-patched: invocationLoggers cleanup */
   +      destroyLogger(this.loggerId);
          await flushAndClose(this.coreVm, this.vmLogger, inputReader, outputWriter);
        }
   ```

The patch is idempotent — re-running `bun install` is a no-op if the marker
comment is already present.

## Layout

```
restate-memory-leak/
├── docker-compose.yml          # restate + bun service
├── package.json                # bun workspace root
├── packages/
│   └── service/
│       ├── package.json        # @restatedev/restate-sdk + npm-alias for -patched
│       ├── tsconfig.json
│       ├── scripts/
│       │   └── patch-sdk.mjs   # postinstall monkey patch
│       └── src/
│           ├── service.ts      # two Virtual Objects, one per SDK
│           └── index.ts        # two endpoints + side-by-side leak measurement
└── BUG-REPORT.md               # full root-cause analysis
```

## Root cause (short version)

In `dist/endpoint/handlers/core_logging.js`:

```js
const invocationLoggers = new Map();
function registerLogger(loggerId, logger) {
  invocationLoggers.set(loggerId, logger);  // every invocation
}
function destroyLogger(loggerId) {
  invocationLoggers.delete(loggerId);       // only on abort
}
```

In `dist/endpoint/handlers/generic.js`, `RestateInvokeResponse.process()`:

```js
abortSignal.addEventListener("abort", () => {
  destroyLogger(this.loggerId);             // only fires if connection aborts
  // ...
}, { once: true });

registerLogger(this.loggerId, this.vmLogger);

try {
  await startUserHandler(/* ... */);
} catch (e) {
  notifyError(/* ... */);
} finally {
  await flushAndClose(/* ... */);
  // ← destroyLogger should be called here too
}
```

`loggerId` is a random 32-bit integer. Every invocation that completes normally
(the vast majority) leaves a permanent entry in `invocationLoggers`.

The fix is one line in the SDK's `finally` block:

```js
} finally {
  destroyLogger(this.loggerId);
  await flushAndClose(this.coreVm, this.vmLogger, inputReader, outputWriter);
}
```

This repo demonstrates that the fix is sufficient: the patched build's heap
growth per invocation drops from ~530 KB to ~4 KB.
