import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireHeavySlot } from "./lib/heavy-slot.mjs";
import { buildPackageManagerInvocation } from "./lib/process.mjs";
import { readJson, repoRoot } from "./lib/repo.mjs";
import { parseVerifyStaticChain } from "./lib/verify-static-chain.mjs";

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
  { acquire = acquireHeavySlot, loadPackage = () => readJson(path.join(repoRoot, "package.json")), run = runPnpm } = {},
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
  const invocations = checks.map(({ name, forwarded }) => {
    if (!/^[a-z0-9][a-z0-9:_-]*$/.test(name) || !/^[a-z0-9 \t:./_-]*$/i.test(forwarded)) {
      throw new Error(`Unsupported arguments in verify:static step ${name}`);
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
