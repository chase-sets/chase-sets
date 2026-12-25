import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, test } from "vitest";
import { configDefaults } from "vitest/config";
import { GIT_LISTING_MAX_BUFFER } from "./lib/git-listing.mjs";
import {
  boundedContextTestInclude,
  defineBoundedContextTestConfig,
  defineWorkspaceTestConfig,
  resolveVitestLaneProfile,
  samePoolReentryGuardTestEnv,
  samePoolReentrySetupPath,
} from "../vitest.shared.mjs";
import { defineScriptsTestConfig } from "../vitest.scripts.config.mjs";
import { heavySlotVitestGlobalSetupPath } from "./lib/heavy-slot.mjs";
import { heavySlotScriptBatteryGlobalSetupPath } from "./lib/heavy-slot-script-battery.mjs";
import { scriptBatteryTempCensusGlobalSetupPath } from "./lib/script-battery-temp-census.mjs";
import { repoRoot } from "./lib/repo.mjs";
import { scriptTestPhases } from "./run-script-tests.mjs";

const originalLaneMode = process.env.CHASE_SETS_LANE_MODE;
const canonicalRecordTest = "scripts/canonical-record.test.mjs";

function trackedScriptsTestFiles() {
  return execFileSync("git", ["ls-files", "--", "scripts/*.test.mjs", "scripts/**/*.test.mjs"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  })
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
}

function assertExactScriptsPartition({ canonicalFiles, remainderFiles, completeFiles }) {
  const expected = new Set(completeFiles);
  const first = [...canonicalFiles];
  const remainder = [...remainderFiles];
  assert.deepEqual(first, [canonicalRecordTest], "canonical phase must contain only the canonical file");
  assert.equal(new Set(first).size, first.length, "canonical phase must not duplicate a file");
  assert.equal(new Set(remainder).size, remainder.length, "remainder phase must not duplicate a file");
  assert.equal(first.filter((file) => remainder.includes(file)).length, 0, "phases must be disjoint");
  assert.deepEqual(new Set([...first, ...remainder]), expected, "phases must cover complete enrollment");
  assert.equal(first.filter((file) => file === canonicalRecordTest).length, 1);
}

function scriptsCommandPartition(phases = scriptTestPhases([])) {
  const packageJson = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(packageJson.scripts["test:scripts"], "node ./scripts/run-script-tests.mjs");
  assert.equal(phases.length, 2, "scripts command must contain exactly two complete phase invocations");
  const [canonicalPhase, remainderPhase] = phases.map((phase) => phase.join(" "));
  const canonicalCommand = packageJson.scripts["test:canonical-record"];
  const completeFiles = trackedScriptsTestFiles();
  const include = defineScriptsTestConfig().test.include;
  const includesScripts = completeFiles.filter((file) => /^scripts\/.*\.test\.mjs$/.test(file));
  const excludes = [...remainderPhase.matchAll(/--exclude\s+(\S+)/g)].map(([, file]) => file);

  assert.equal(canonicalPhase, "run test:canonical-record");
  assert.equal(
    canonicalCommand,
    "vitest run --config ./vitest.scripts.config.mjs scripts/canonical-record.test.mjs --maxWorkers=1 --fileParallelism=false --silent=false",
  );
  assert.equal(
    remainderPhase,
    "exec vitest run --config ./vitest.scripts.config.mjs --exclude scripts/canonical-record.test.mjs",
  );
  assert.deepEqual(include, ["scripts/**/*.test.mjs"]);
  assert.deepEqual(excludes, [canonicalRecordTest]);

  return {
    canonicalFiles: [canonicalRecordTest],
    remainderFiles: includesScripts.filter((file) => !excludes.includes(file)),
    completeFiles: includesScripts,
  };
}

// Runs the real launcher with a stand-in for pnpm that names each phase it is asked for and runs no test.
// The stand-in is an argument, not an environment variable, so the launcher cannot fall back to the real one.
// The heavy slot is a stand-in too: another checkout may hold the real one while this file runs.
function runInertScriptsPhases(canonicalExit, remainderExit, args = []) {
  const directory = mkdtempSync(path.join(tmpdir(), "inert-script-phases-"));
  try {
    const phaseRecorder = path.join(directory, "phase-recorder.mjs");
    writeFileSync(
      phaseRecorder,
      [
        "const args = process.argv.slice(2);",
        'const canonical = args.join(" ") === "run test:canonical-record";',
        'const complement = args.slice(0, 3).join(" ") === "exec vitest run" && args.includes("--exclude");',
        'const shard = args.filter((arg) => arg.startsWith("--shard")).map((arg) => ` ${arg}`).join("");',
        'console.log(canonical ? "synthetic-canonical" : complement ? `synthetic-complement${shard}` : "unexpected");',
        `process.exit(canonical ? ${canonicalExit} : complement ? ${remainderExit} : 99);`,
      ].join("\n"),
    );
    const launcher = pathToFileURL(path.join(repoRoot, "scripts/run-script-tests.mjs")).href;
    const program = [
      "const [launcher, phaseRecorder, ...args] = process.argv.slice(1);",
      "const { runScriptTests } = await import(launcher);",
      "const acquire = (slot) => console.log(`slot ${slot}`);",
      "const buildInvocation = (phase) => ({ command: process.execPath, args: [phaseRecorder, ...phase] });",
      "process.exitCode = runScriptTests(args, { acquire, buildInvocation });",
    ].join("\n");
    const programArgs = ["--input-type=module", "-e", program, "--", launcher, phaseRecorder, ...args];
    const result = spawnSync(process.execPath, programArgs, {
      cwd: repoRoot,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.stderr, "");
    const [slot, ...trace] = result.stdout.trim().split(/\r?\n/);
    assert.equal(slot, "slot script-battery");
    return { status: result.status, trace };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

afterEach(() => {
  if (originalLaneMode === undefined) delete process.env.CHASE_SETS_LANE_MODE;
  else process.env.CHASE_SETS_LANE_MODE = originalLaneMode;
});

function setLaneMode(value) {
  if (value === undefined) delete process.env.CHASE_SETS_LANE_MODE;
  else process.env.CHASE_SETS_LANE_MODE = value;
}

test("keeps the default and hosted workspace profile byte-semantically strict", () => {
  for (const laneMode of [undefined, "", "0", "true"]) {
    setLaneMode(laneMode);
    assert.deepEqual(resolveVitestLaneProfile({ CHASE_SETS_LANE_MODE: laneMode, CI: "true" }), {});
    assert.deepEqual(defineWorkspaceTestConfig().test, {
      environment: "node",
      include: ["**/*.test.ts", "**/*.test.tsx"],
      hookTimeout: 120_000,
      testTimeout: 120_000,
      globalSetup: [heavySlotVitestGlobalSetupPath],
      setupFiles: [samePoolReentrySetupPath],
      env: samePoolReentryGuardTestEnv,
      exclude: [...configDefaults.exclude, "**/dist/**"],
    });
  }
});

test("workspace env overrides cannot opt out of the shared reentry guard", () => {
  const config = defineWorkspaceTestConfig({
    test: { env: { CHASE_SETS_PG_SAME_POOL_REENTRY_GUARD: "0", LOCAL_FIXTURE: "1" } },
  });
  assert.deepEqual(config.test.env, { ...samePoolReentryGuardTestEnv, LOCAL_FIXTURE: "1" });
});

test("keeps the default and hosted scripts profile byte-semantically strict", () => {
  for (const env of [{}, { CI: "true" }, { CHASE_SETS_LANE_MODE: "0", CI: "true" }]) {
    assert.deepEqual(defineScriptsTestConfig(env).test, {
      hookTimeout: 120_000,
      testTimeout: 120_000,
      globalSetup: [heavySlotScriptBatteryGlobalSetupPath, scriptBatteryTempCensusGlobalSetupPath],
      setupFiles: ["./scripts/lib/tracked-checkout-write-guard.mjs"],
      include: ["scripts/**/*.test.mjs"],
    });
  }
});

test("runs canonical scripts first and enrolls the exact remaining test complement", () => {
  assertExactScriptsPartition(scriptsCommandPartition());
});

test("rejects canonical omission, duplication, and a second-file exclusion", () => {
  const partition = scriptsCommandPartition();
  const secondFile = partition.remainderFiles[0];
  const [canonicalPhase, remainderPhase] = scriptTestPhases([]);

  for (const changedPhases of [
    [remainderPhase],
    [canonicalPhase, remainderPhase, canonicalPhase],
    [canonicalPhase, [...remainderPhase, "--exclude", secondFile]],
  ]) {
    assert.throws(() => assertExactScriptsPartition(scriptsCommandPartition(changedPhases)));
  }

  assert.throws(() =>
    assertExactScriptsPartition({
      ...partition,
      canonicalFiles: [],
    }),
  );
  assert.throws(() =>
    assertExactScriptsPartition({
      ...partition,
      canonicalFiles: [canonicalRecordTest, canonicalRecordTest],
    }),
  );
  assert.throws(() =>
    assertExactScriptsPartition({
      ...partition,
      remainderFiles: partition.remainderFiles.filter((file) => file !== secondFile),
    }),
  );
});

test("runs both inert scripts phases in order and preserves success", () => {
  assert.deepEqual(runInertScriptsPhases(0, 0), {
    status: 0,
    trace: ["synthetic-canonical", "synthetic-complement"],
  });
});

test("runs the canonical file on exactly one shard and the remainder on every shard", () => {
  const workflow = readFileSync(path.join(repoRoot, ".github/workflows/platform-pr.yml"), "utf8");
  const hosted = [...workflow.matchAll(/^ +shard: (\d+\/\d+)$/gm)].map(([, shard]) => shard);
  assert.deepEqual(hosted, ["1/2", "2/2"]);
  assert.ok(workflow.includes("run: pnpm run test:scripts --shard=${{ matrix.shard }}\n"));

  for (const shards of [hosted, ["1/1"], ["1/3", "2/3", "3/3"]]) {
    const traces = shards.map((shard) => {
      const { status, trace } = runInertScriptsPhases(0, 0, [`--shard=${shard}`]);
      assert.equal(status, 0);
      return trace;
    });
    assert.equal(traces.flat().filter((phase) => phase === "synthetic-canonical").length, 1);
    assert.deepEqual(
      traces.map((trace) => trace.at(-1)),
      shards.map((shard) => `synthetic-complement --shard=${shard}`),
    );
  }
});

test("a failing canonical file fails the shard that runs it", () => {
  assert.deepEqual(runInertScriptsPhases(17, 0, ["--shard=2/2"]), { status: 17, trace: ["synthetic-canonical"] });
});

test("runs the canonical file whenever the shard is absent or not understood", () => {
  const withCanonical = (args) => scriptTestPhases(args).length === 2;
  for (const args of [[], ["scripts/repo.test.mjs"], ["--shard"], ["--shard=0/2"], ["--shard=1"], ["--shard=1/x"]]) {
    assert.equal(withCanonical(args), true, args.join(" "));
  }
  assert.equal(withCanonical(["--shard", "1/2"]), false);
  assert.equal(withCanonical(["--shard", "2/2"]), true);
});

test("preserves inert canonical failure without running the complement", () => {
  assert.deepEqual(runInertScriptsPhases(17, 0), {
    status: 17,
    trace: ["synthetic-canonical"],
  });
});

test("preserves inert complement failure after canonical success", () => {
  assert.deepEqual(runInertScriptsPhases(0, 19), {
    status: 19,
    trace: ["synthetic-canonical", "synthetic-complement"],
  });
});

test("applies the lane profile once to every shared-config consumer and the scripts battery", () => {
  setLaneMode("1");
  const laneProfile = {
    hookTimeout: 300_000,
    testTimeout: 300_000,
    maxWorkers: 2,
  };

  assert.deepEqual(resolveVitestLaneProfile({ CHASE_SETS_LANE_MODE: "1" }), laneProfile);
  assert.deepEqual(defineWorkspaceTestConfig().test, {
    environment: "node",
    include: ["**/*.test.ts", "**/*.test.tsx"],
    ...laneProfile,
    globalSetup: [heavySlotVitestGlobalSetupPath],
    setupFiles: [samePoolReentrySetupPath],
    env: samePoolReentryGuardTestEnv,
    exclude: [...configDefaults.exclude, "**/dist/**"],
  });
  assert.deepEqual(defineBoundedContextTestConfig().test.include, boundedContextTestInclude);
  assert.deepEqual(defineScriptsTestConfig({ CHASE_SETS_LANE_MODE: "1" }).test, {
    ...laneProfile,
    globalSetup: [heavySlotScriptBatteryGlobalSetupPath, scriptBatteryTempCensusGlobalSetupPath],
    setupFiles: ["./scripts/lib/tracked-checkout-write-guard.mjs"],
    include: ["scripts/**/*.test.mjs"],
  });
});

test("preserves explicit workspace overrides in lane mode", () => {
  setLaneMode("1");
  const config = defineWorkspaceTestConfig({
    test: { hookTimeout: 10_000, maxWorkers: 1, testTimeout: 20_000 },
  });

  assert.equal(config.test.hookTimeout, 10_000);
  assert.equal(config.test.testTimeout, 20_000);
  assert.equal(config.test.maxWorkers, 1);
});

test("keeps the exact 67+1 tracked Vitest config topology on the shared lane resolver", () => {
  const trackedConfigs = execFileSync("git", ["ls-files", "--", "*vitest*.config.*"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  })
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
  const scriptsConfig = "vitest.scripts.config.mjs";
  const workspaceConfigs = trackedConfigs.filter((configPath) => configPath !== scriptsConfig);

  // marketplace-web's, public-web's and admin-web's configs left with those deployables; the qualification
  // probe added one.
  assert.equal(trackedConfigs.length, 68);
  assert.equal(workspaceConfigs.length, 67);
  assert.ok(workspaceConfigs.includes("contracts/order-groups/vitest.config.ts"));
  assert.ok(workspaceConfigs.includes("contracts/tcgplayer-market-observations/vitest.config.ts"));
  assert.ok(workspaceConfigs.includes("deployables/agent-apps/vitest.config.ts"));
  assert.deepEqual(
    trackedConfigs.filter((configPath) => configPath === scriptsConfig),
    [scriptsConfig],
  );

  for (const configPath of workspaceConfigs) {
    const source = readFileSync(path.join(repoRoot, configPath), "utf8");
    assert.match(source, /from ["'][^"']*vitest\.shared\.mjs["']/, configPath);
    assert.match(source, /export default define(?:BoundedContext|Workspace)TestConfig\(/, configPath);
    assert.doesNotMatch(source, /from ["']vitest\/config["']/, configPath);
  }

  const marketEstimateSource = readFileSync(
    path.join(repoRoot, "contracts/market-estimate-display/vitest.config.ts"),
    "utf8",
  );
  assert.match(marketEstimateSource, /defineWorkspaceTestConfig/);
  assert.match(marketEstimateSource, /environment: "node"/);
  assert.match(marketEstimateSource, /include: \["\*\*\/\*\.test\.ts"\]/);

  const scriptsSource = readFileSync(path.join(repoRoot, scriptsConfig), "utf8");
  assert.match(scriptsSource, /resolveVitestLaneProfile/);
  assert.match(scriptsSource, /export default defineScriptsTestConfig\(\)/);
  assert.match(scriptsSource, /heavySlotScriptBatteryGlobalSetupPath/);
  assert.match(scriptsSource, /include: \["scripts\/\*\*\/\*\.test\.mjs"\]/);
});
