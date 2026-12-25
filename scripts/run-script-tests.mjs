#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireHeavySlot } from "./lib/heavy-slot.mjs";
import { buildPackageManagerInvocation } from "./lib/process.mjs";
import { repoRoot } from "./lib/repo.mjs";

export const canonicalRecordTest = "scripts/canonical-record.test.mjs";

const canonicalPhase = Object.freeze(["run", "test:canonical-record"]);
const remainderPhase = Object.freeze([
  "exec",
  "vitest",
  "run",
  "--config",
  "./vitest.scripts.config.mjs",
  "--exclude",
  canonicalRecordTest,
]);

// Vitest splits only the remainder, so without this every shard would repeat the canonical file. The last
// shard runs it. Anything that is not a well-formed shard runs it too, so a mistake repeats work and never
// skips it.
export function runsCanonicalRecord(args) {
  const text = args.join(" ");
  const shard = /(?:^|\s)--shard(?:=|\s+)([1-9]\d*)\/([1-9]\d*)(?=\s|$)/.exec(text);
  return !shard || Number(shard[1]) >= Number(shard[2]);
}

export function scriptTestPhases(args) {
  const remainder = [...remainderPhase, ...args];
  return runsCanonicalRecord(args) ? [[...canonicalPhase], remainder] : [remainder];
}

// Both phases run under one slot, which their Vitest processes inherit.
export function runScriptTests(
  args,
  { acquire = acquireHeavySlot, buildInvocation = buildPackageManagerInvocation } = {},
) {
  acquire("script-battery");
  for (const phase of scriptTestPhases(args)) {
    const invocation = buildInvocation(phase);
    const result = spawnSync(invocation.command, invocation.args, {
      cwd: repoRoot,
      stdio: "inherit",
      windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runScriptTests(process.argv.slice(2));
}
