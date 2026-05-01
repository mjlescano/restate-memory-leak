#!/usr/bin/env bun
// Monkey-patches @restatedev/restate-sdk-patched to fix the invocationLoggers leak.
//
// Bun installs the npm:@restatedev/restate-sdk@1.14.1 alias as a symlink that
// shares storage with the unaliased @restatedev/restate-sdk install. We break
// the symlink by replacing it with an independent copy and add the missing
// `destroyLogger(this.loggerId)` call in `RestateInvokeResponse.process()`'s
// `finally` block. This leaves the unpatched SDK side by side for comparison.

import { readFile, writeFile, readlink, lstat, rm, cp, mkdir, symlink, readdir } from "node:fs/promises";
import { resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVICE_DIR = resolve(HERE, "..");
const PATCHED_DIR = resolve(SERVICE_DIR, "node_modules/@restatedev/restate-sdk-patched");
const TARGET_FILE = resolve(PATCHED_DIR, "dist/endpoint/handlers/generic.js");

const PATCH_MARKER = "/* monkey-patched: invocationLoggers cleanup */";

async function isSymlink(path) {
  try {
    const s = await lstat(path);
    return s.isSymbolicLink();
  } catch {
    return false;
  }
}

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

if (await isSymlink(PATCHED_DIR)) {
  const target = await readlink(PATCHED_DIR);
  const resolved = resolve(dirname(PATCHED_DIR), target);
  // The original symlink target lives in bun's isolated layout where peer deps
  // are siblings under .../node_modules/@restatedev/. Replace it with a real
  // copy and link the peer deps inside the new package's node_modules so
  // resolution from within the package still works.
  await rm(PATCHED_DIR);
  await cp(resolved, PATCHED_DIR, { recursive: true, dereference: true });

  const peerScopeDir = dirname(resolved);
  const localScopeDir = resolve(PATCHED_DIR, "node_modules/@restatedev");
  await mkdir(localScopeDir, { recursive: true });
  for (const name of await readdir(peerScopeDir)) {
    if (name === "restate-sdk") continue; // that's us
    const linkPath = resolve(localScopeDir, name);
    if (await exists(linkPath)) continue;
    const relTarget = relative(localScopeDir, resolve(peerScopeDir, name));
    await symlink(relTarget, linkPath, "dir");
  }
  console.log(`[patch-sdk] copied ${target} -> ${PATCHED_DIR}`);
}

const original = await readFile(TARGET_FILE, "utf8");
if (original.includes(PATCH_MARKER)) {
  console.log("[patch-sdk] already patched, skipping");
  process.exit(0);
}

const needle =
  "\t\t} finally {\n" +
  "\t\t\tawait flushAndClose(this.coreVm, this.vmLogger, inputReader, outputWriter);\n" +
  "\t\t}";
const replacement =
  "\t\t} finally {\n" +
  `\t\t\t${PATCH_MARKER}\n` +
  "\t\t\tdestroyLogger(this.loggerId);\n" +
  "\t\t\tawait flushAndClose(this.coreVm, this.vmLogger, inputReader, outputWriter);\n" +
  "\t\t}";

if (!original.includes(needle)) {
  console.error("[patch-sdk] target snippet not found — SDK layout may have changed");
  process.exit(1);
}

await writeFile(TARGET_FILE, original.replace(needle, replacement));
console.log(`[patch-sdk] patched ${TARGET_FILE}`);
