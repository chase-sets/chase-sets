import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireHeavySlot } from "./lib/heavy-slot.mjs";
import { buildPackageManagerInvocation } from "./lib/process.mjs";
import { readJson, repoRoot } from "./lib/repo.mjs";
import { parseVerifyStaticChain } from "./lib/verify-static-chain.mjs";

const require = createRequire(import.meta.url);
// Hosted runners have four cores and most checks use one. Three at a time leaves room for the
// multi-threaded lint and for compiler garbage collection.
const concurrentChecks = 3;
// `check:managed-postgres-client-policy` owns these files and the structure scan does not load them, so
// the directory-wide proof rule does not apply. An import from the scan still selects the proof.
const managedPostgresPolicyFile =
  /^scripts\/check-structure\/managed-postgres-(?:client-policy(?:\.test)?\.mjs$|writers\/)/;

// The files a hosted pull request or merge group would change. An empty list means the exact candidate
// could not be identified, and the caller then keeps the full proof.
export function hostedCandidateFiles(env, root = repoRoot) {
  const { inspectProofCandidate } = require("./check-structure/brand-foil-proof.mjs");
  const { readGitText } = require("./lib/git-listing.mjs");
  const { head, mergeBase, parents } = inspectProofCandidate(root, root);
  if (head !== env.GITHUB_SHA) return [];
  let base;
  if (env.GITHUB_EVENT_NAME === "pull_request") {
    if (parents.length !== 2 || !/^refs\/pull\/\d+\/merge$/.test(env.GITHUB_REF)) return [];
    base = parents[0];
  } else {
    if (!env.GITHUB_REF?.startsWith("refs/heads/gh-readonly-queue/main/")) return [];
    // Includes the entries queued ahead that are not on main yet, so their proof inputs count too.
    base = mergeBase;
  }
  return readGitText({
    cwd: root,
    args: ["diff", "--no-renames", "--name-only", "-z", base, head, "--"],
  })
    .split("\0")
    .filter(Boolean);
}

function aggregateOnly(link, env, readCandidateFiles) {
  if (
    env.GITHUB_ACTIONS !== "true" ||
    !["pull_request", "merge_group"].includes(env.GITHUB_EVENT_NAME) ||
    env.GITHUB_JOB !== "static-source"
  )
    return false;
  // Load the existing local proof selector only after acquiring the repository slot.
  const { deriveBrandFoilProofStepSurface, linkSurfaceMatches } = require("./verify-static-surfaces.mjs");
  const expected = "node ./scripts/check-structure.mjs && node ./scripts/check-structure/brand-foil-proof.mjs";
  if (link.forwarded || link.script !== expected) return false;
  const files = readCandidateFiles(env);
  // The proof stages a new file in a clone. Git rules can change that operation without changing JS.
  if (
    !files.length ||
    files.includes("scripts/check-static.mjs") ||
    files.includes("scripts/verify-static-surfaces.mjs") ||
    files.includes("scripts/opaque-violation.data") ||
    files.some((file) => /(^|\/)\.git(ignore|attributes)$/.test(file))
  )
    return false;
  const surface = deriveBrandFoilProofStepSurface();
  const imported = surface.filter(({ kind }) => kind === "exact");
  return !files.some((file) =>
    linkSurfaceMatches({ include: managedPostgresPolicyFile.test(file) ? imported : surface }, [file]),
  );
}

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
      // The brand foil proof compares the index bytes, so no concurrent Git read may refresh them.
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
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
    env = process.env,
    readCandidateFiles = hostedCandidateFiles,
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
  const invocations = checks.map((link) => {
    const { name, forwarded } = link;
    if (!/^[a-z0-9][a-z0-9:_-]*$/.test(name) || !/^[a-z0-9 \t:./_-]*$/i.test(forwarded)) {
      throw new Error(`Unsupported arguments in verify:static step ${name}`);
    }
    if (name === "check:structure" && aggregateOnly(link, env, readCandidateFiles)) {
      console.log("Running the full structure scan; brand foil mutation proof inputs unchanged by this candidate.");
      return ["exec", "node", "./scripts/check-structure.mjs"];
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
