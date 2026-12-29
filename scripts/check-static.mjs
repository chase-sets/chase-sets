import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireHeavySlot } from "./lib/heavy-slot.mjs";
import { buildPackageManagerInvocation } from "./lib/process.mjs";
import { readJson, repoRoot } from "./lib/repo.mjs";
import { parseVerifyStaticChain } from "./lib/verify-static-chain.mjs";

// Hosted runners have four cores and most checks use one. Three at a time leaves room for the
// multi-threaded lint and for compiler garbage collection.
const concurrentChecks = 3;

function runPnpm(args) {
  const invocation = buildPackageManagerInvocation(args);
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: repoRoot,
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

// Holds each check's output until it ends, so concurrent checks do not interleave in the log.
function runCheck(args) {
  const label = args.join(" ");
  const invocation = buildPackageManagerInvocation(args);
  const startedAt = performance.now();
  console.log(`Started: pnpm ${label}`);
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const output = [];
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.stderr.on("data", (chunk) => output.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      const status = code ?? 1;
      const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
      process.stdout.write(Buffer.concat(output));
      console.log(`${status === 0 ? "Passed" : `Failed (exit ${status})`}: pnpm ${label} (${seconds}s)`);
      resolve(status);
    });
  });
}

// Starts checks in chain order. After a failure, running checks finish and no further check starts.
async function runConcurrently(invocations, run) {
  const statuses = [];
  let next = 0;
  let stopped = false;
  async function lane() {
    while (!stopped && next < invocations.length) {
      const index = next++;
      try {
        statuses[index] = await run(invocations[index]);
      } catch (error) {
        stopped = true;
        throw error;
      }
      if (statuses[index] !== 0) stopped = true;
    }
  }
  const lanes = await Promise.allSettled(Array.from({ length: concurrentChecks }, lane));
  const crashed = lanes.find(({ status }) => status === "rejected");
  if (crashed) throw crashed.reason;
  return statuses.find((status) => status !== 0) ?? 0;
}

export async function runStaticChecks(
  argv,
  {
    acquire = acquireHeavySlot,
    loadPackage = () => readJson(path.join(repoRoot, "package.json")),
    runChain = runPnpm,
    run = runCheck,
  } = {},
) {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  if (args.length !== 0 && (args.length !== 1 || args[0] !== "--checks-only")) {
    throw new Error("Usage: pnpm run check:static [-- --checks-only]");
  }
  acquire("repository-gate");
  if (args.length === 0) return runChain(["run", "verify:static"]);

  const chain = parseVerifyStaticChain(loadPackage());
  const checks = chain.slice(0, -1);
  if (
    chain.at(-1)?.command !== "pnpm run test:scripts" ||
    !checks.length ||
    checks.some(({ name }) => name === "test:scripts")
  ) {
    throw new Error("Expected exactly one final test:scripts step in verify:static");
  }
  const invocations = checks.map(({ name, forwarded }) => {
    if (!/^[a-z0-9][a-z0-9:_-]*$/.test(name) || !/^[a-z0-9 \t:./_-]*$/i.test(forwarded)) {
      throw new Error(`Unsupported arguments in verify:static step ${name}`);
    }
    return ["run", name, ...(forwarded ? forwarded.split(/\s+/) : [])];
  });
  return runConcurrently(invocations, run);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await runStaticChecks(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
