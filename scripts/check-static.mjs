import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireHeavySlot } from "./lib/heavy-slot.mjs";
import { buildPackageManagerInvocation } from "./lib/process.mjs";
import { readJson, repoRoot } from "./lib/repo.mjs";
import { parseVerifyStaticChain } from "./lib/verify-static-chain.mjs";

const require = createRequire(import.meta.url);

export function hostedPrFiles(env, root = repoRoot) {
  const { inspectProofCandidate } = require("./check-structure/brand-foil-proof.mjs");
  const { readGitText } = require("./lib/git-listing.mjs");
  const { head, parents } = inspectProofCandidate(root, root);
  if (head !== env.GITHUB_SHA || parents.length !== 2 || !/^refs\/pull\/\d+\/merge$/.test(env.GITHUB_REF)) return [];
  return readGitText({
    cwd: root,
    args: ["diff", "--no-renames", "--name-only", "-z", parents[0], head, "--"],
  })
    .split("\0")
    .filter(Boolean);
}

function aggregateOnly(link, env, readPrFiles) {
  if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_EVENT_NAME !== "pull_request" || env.GITHUB_JOB !== "static-source")
    return false;
  // Load the existing local proof selector only after acquiring the repository slot.
  const { deriveBrandFoilProofStepSurface, linkSurfaceMatches } = require("./verify-static-surfaces.mjs");
  const expected = "node ./scripts/check-structure.mjs && node ./scripts/check-structure/brand-foil-proof.mjs";
  if (link.forwarded || link.script !== expected) return false;
  const files = readPrFiles(env);
  // The proof stages a new file in a clone. Git rules can change that operation without changing JS.
  if (
    !files.length ||
    files.includes("scripts/check-static.mjs") ||
    files.includes("scripts/verify-static-surfaces.mjs") ||
    files.includes("scripts/opaque-violation.data") ||
    files.some((file) => /(^|\/)\.git(ignore|attributes)$/.test(file))
  )
    return false;
  return !linkSurfaceMatches({ include: deriveBrandFoilProofStepSurface() }, files);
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

export function runStaticChecks(
  argv,
  {
    acquire = acquireHeavySlot,
    loadPackage = () => readJson(path.join(repoRoot, "package.json")),
    run = runPnpm,
    env = process.env,
    readPrFiles = hostedPrFiles,
  } = {},
) {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  if (args.length !== 0 && (args.length !== 1 || args[0] !== "--checks-only")) {
    throw new Error("Usage: pnpm run check:static [-- --checks-only]");
  }
  acquire("repository-gate");
  if (args.length === 0) return run(["run", "verify:static"]);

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
    if (name === "check:structure" && aggregateOnly(link, env, readPrFiles)) {
      console.log("Running the full structure scan; brand foil mutation proof inputs unchanged on this PR.");
      return ["exec", "node", "./scripts/check-structure.mjs"];
    }
    return ["run", name, ...(forwarded ? forwarded.split(/\s+/) : [])];
  });
  for (const invocation of invocations) {
    const status = run(invocation);
    if (status !== 0) return status;
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runStaticChecks(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
