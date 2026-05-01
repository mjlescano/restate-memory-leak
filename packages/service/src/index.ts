import { createEndpointHandler as createUnpatchedHandler } from "@restatedev/restate-sdk/fetch";
import { createEndpointHandler as createPatchedHandler } from "@restatedev/restate-sdk-patched/fetch";
import { leakyObject, fixedObject } from "./service";

const UNPATCHED_PORT = 9090;
const PATCHED_PORT = 9091;
const RESTATE_INGRESS = process.env.RESTATE_INGRESS ?? "http://localhost:8080";
const RESTATE_ADMIN = process.env.RESTATE_ADMIN ?? "http://localhost:9070";
const SERVICE_HOST = process.env.SERVICE_HOST ?? "localhost";
const N = parseInt(process.env.N ?? "500", 10);

const unpatchedServer = Bun.serve({
  port: UNPATCHED_PORT,
  fetch: createUnpatchedHandler({ services: [leakyObject] }),
});
const patchedServer = Bun.serve({
  port: PATCHED_PORT,
  fetch: createPatchedHandler({ services: [fixedObject] }),
});
console.log(`[service] unpatched SDK listening on :${UNPATCHED_PORT}`);
console.log(`[service]   patched SDK listening on :${PATCHED_PORT}`);

async function waitForRestate(): Promise<void> {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${RESTATE_ADMIN}/deployments`);
      if (res.ok) return;
    } catch {}
    await Bun.sleep(1000);
  }
  throw new Error("Restate admin did not become ready in 60s");
}

async function register(uri: string): Promise<void> {
  const res = await fetch(`${RESTATE_ADMIN}/deployments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uri, use_http_11: true, force: true }),
  });
  if (!res.ok) {
    throw new Error(`registration of ${uri} failed: ${res.status} ${await res.text()}`);
  }
}

await waitForRestate();
console.log(`[restate] admin reachable at ${RESTATE_ADMIN}`);

await register(`http://${SERVICE_HOST}:${UNPATCHED_PORT}`);
await register(`http://${SERVICE_HOST}:${PATCHED_PORT}`);
console.log("[restate] both deployments registered");

await Bun.sleep(1000);

const fmtMB = (bytes: number) => (bytes / 1024 / 1024).toFixed(1) + " MB";

type Sample = { rss: number; heap: number };
const sample = (): Sample => ({
  rss: process.memoryUsage().rss,
  heap: process.memoryUsage().heapUsed,
});

async function settle(): Promise<void> {
  Bun.gc(true);
  await Bun.sleep(2000);
  Bun.gc(true);
  await Bun.sleep(1000);
}

async function fire(serviceName: string): Promise<number> {
  const start = Date.now();
  for (let i = 0; i < N; i++) {
    const res = await fetch(`${RESTATE_INGRESS}/${serviceName}/key${i % 10}/ping`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    await res.body?.cancel();
  }
  return Date.now() - start;
}

function diff(label: string, before: Sample, after: Sample): void {
  const rssGrowthMB = (after.rss - before.rss) / 1024 / 1024;
  const rssPerCallKB = (after.rss - before.rss) / 1024 / N;
  const heapGrowthMB = (after.heap - before.heap) / 1024 / 1024;
  const heapPerCallKB = (after.heap - before.heap) / 1024 / N;
  console.log(`  ${label}:`);
  console.log(`    RSS  ${fmtMB(before.rss)} -> ${fmtMB(after.rss)}   (+${rssGrowthMB.toFixed(2)} MB, ${rssPerCallKB.toFixed(1)} KB/call)`);
  console.log(`    Heap ${fmtMB(before.heap)} -> ${fmtMB(after.heap)}   (+${heapGrowthMB.toFixed(2)} MB, ${heapPerCallKB.toFixed(1)} KB/call)`);
}

await settle();

console.log("");
console.log(`Phase A: ${N} invocations of test-leaky/<key>/ping (unpatched SDK)`);
const beforeA = sample();
const elapsedA = await fire("test-leaky");
await settle();
const afterA = sample();
diff(`done in ${(elapsedA / 1000).toFixed(1)}s`, beforeA, afterA);

console.log("");
console.log(`Phase B: ${N} invocations of test-fixed/<key>/ping (patched SDK)`);
const beforeB = sample();
const elapsedB = await fire("test-fixed");
await settle();
const afterB = sample();
diff(`done in ${(elapsedB / 1000).toFixed(1)}s`, beforeB, afterB);

const heapPerCallA = (afterA.heap - beforeA.heap) / 1024 / N;
const heapPerCallB = (afterB.heap - beforeB.heap) / 1024 / N;

console.log("");
console.log("Verdict");
console.log(`  unpatched SDK : ${heapPerCallA.toFixed(1)} KB heap/call`);
console.log(`    patched SDK : ${heapPerCallB.toFixed(1)} KB heap/call`);
if (heapPerCallA > 100 && heapPerCallB < 50) {
  console.log("  -> bug confirmed in @restatedev/restate-sdk; @restatedev/restate-sdk-patched does NOT leak");
} else {
  console.log("  -> unexpected result");
  process.exitCode = 2;
}

unpatchedServer.stop();
patchedServer.stop();
process.exit(process.exitCode ?? 0);
