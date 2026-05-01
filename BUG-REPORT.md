# Memory Leak in `@restatedev/restate-sdk` — `invocationLoggers` Map Never Cleaned Up

## Summary

Every Restate handler invocation processed by the `@restatedev/restate-sdk` (fetch/Bun
target) leaks ~595 KB of memory. The leak is in `core_logging.js`: a module-level
`invocationLoggers` Map accumulates one entry per invocation and never removes them on
normal completion.

Measured: **594.8 KB per invocation** in a live environment using SDK version `1.13.0`.

---

## Environment

- `@restatedev/restate-sdk`: `1.13.0`
- Runtime: Bun `1.3.12` (fetch/Bun SDK target, `createEndpointHandler` from
  `@restatedev/restate-sdk/fetch`)
- Restate server: `1.6.1`
- Platform: Linux arm64

---

## Root Cause

In `dist/endpoint/handlers/core_logging.js`, there is a module-level Map:

```js
const invocationLoggers = new Map();

function registerLogger(loggerId, logger) {
  invocationLoggers.set(loggerId, logger);  // called on every invocation
}
function destroyLogger(loggerId) {
  invocationLoggers.delete(loggerId);       // ONLY called on abort
}
```

In `dist/endpoint/handlers/generic.js`, inside `RestateInvokeResponse.process()`:

```js
async process({ inputReader, outputWriter, abortSignal }) {
  // destroyLogger is ONLY wired to the abort signal
  abortSignal.addEventListener("abort", () => {
    destroyLogger(this.loggerId);   // ← only fires if connection is aborted
    // ...
  }, { once: true });

  registerLogger(this.loggerId, this.vmLogger);  // ← adds entry every invocation

  // ... handler runs ...

  try {
    await startUserHandler(ctx, this.service, this.handler, journalValueCodec);
  } catch (e) {
    notifyError(e, ctx, this.handler.executionOptions.asTerminalError);
  } finally {
    await flushAndClose(this.coreVm, this.vmLogger, inputReader, outputWriter);
    // ← destroyLogger is NEVER called here on normal completion
  }
}
```

`loggerId` is a random 32-bit integer (`Math.floor(Math.random() * 4294967295)`).
Every invocation that completes normally (the vast majority) leaves a permanent entry
in `invocationLoggers`. The Map grows without bound for the lifetime of the process.

### Fix (in the SDK)

Add `destroyLogger(this.loggerId)` to the `finally` block:

```js
} finally {
  destroyLogger(this.loggerId);   // ← add this
  await flushAndClose(this.coreVm, this.vmLogger, inputReader, outputWriter);
}
```

---

## Evidence

### Measurement script

```ts
const N = 200;
const RESTATE_INGRESS = "http://localhost:8080";

async function getRssKb(): Promise<number> {
  const proc = Bun.spawn(["docker", "exec", "crawler-service", "cat", "/proc/1/status"]);
  const text = await new Response(proc.stdout).text();
  return parseInt(text.match(/VmRSS:\s+(\d+)/)![1]);
}

async function dequeue(): Promise<void> {
  const res = await fetch(`${RESTATE_INGRESS}/crawler-queue/global/dequeue`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  await res.body?.cancel();
}

const before = await getRssKb();
for (let i = 0; i < N; i++) await dequeue();
await Bun.sleep(3000);
const after = await getRssKb();

console.log(`Growth: ${((after - before) / 1024).toFixed(2)} MB`);
console.log(`Per invocation: ${((after - before) / N).toFixed(1)} KB`);
```

### Result

```
RSS before : 106.5 MB
RSS after  : 222.7 MB
Growth     : 116.18 MB
Per call   : 594.8 KB
```

### Real-world impact

In production with 6 crawler workers polling a Restate Virtual Object every 60 seconds:

```
6 invocations/min × 595 KB = ~3.5 MB/min = ~5 GB/day
```

The process reached 11 GB RSS after ~22 hours of uptime with no scraping activity —
just idle worker polling.

---

## Instructions for Reproduction Repository

Create a **minimal standalone Bun + Restate reproduction** that demonstrates the leak.
The repo should be self-contained and runnable with `docker compose up`.

### Structure

```
restate-memory-leak/
├── docker-compose.yml       # Restate + the service
├── package.json             # Bun workspace
├── packages/
│   └── service/
│       ├── package.json
│       ├── tsconfig.json
│       └── src/
│           ├── index.ts     # starts the endpoint + runs the leak test
│           └── service.ts   # minimal Virtual Object with one handler
└── README.md
```

### What it should do

1. Start a Restate server via Docker Compose
2. In the same process, start a minimal Restate fetch endpoint with one Virtual Object:
   ```ts
   const testObject = restate.object({
     name: "test",
     handlers: {
       ping: async (ctx: restate.ObjectContext) => "pong",
     },
   });
   ```
3. Register the service with Restate admin
4. Fire N invocations of `test/key/ping` at the Restate ingress
5. Sample `process.memoryUsage().rss` before and after (with a GC pause between)
6. Print growth per invocation

### Expected output (demonstrating the bug)

```
Firing 500 invocations of test/key/ping...
RSS before : ~50 MB
RSS after  : ~350 MB
Growth     : ~300 MB
Per call   : ~600 KB     ← should be near 0 if fixed
```

### Key requirements

- Use `@restatedev/restate-sdk` version `^1.5.0` (resolves to `1.13.0` — the affected
  version)
- Use `createEndpointHandler` from `@restatedev/restate-sdk/fetch` (Bun target)
- The handler should be simple and fast (no sleeps, no awakeables) so the leak is
  attributable purely to the logger Map, not to in-flight state
- Include a `README.md` with the bug description, steps to run, and expected vs actual
  output
- The Restate server in docker-compose should use image
  `docker.restate.dev/restatedev/restate:1.6.1`
- Ports: Restate ingress on `8080`, admin on `9070`; service on `9090`
