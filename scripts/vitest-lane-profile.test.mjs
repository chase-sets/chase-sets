import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, test } from "vitest";
import { configDefaults } from "vitest/config";
import { GIT_LISTING_MAX_BUFFER } from "./lib/git-listing.mjs";
import {
  boundedContextTestInclude,
  defineBoundedContextTestConfig,
  defineWorkspaceTestConfig,
  repositoryReadGuardPath,
  resolveVitestLaneProfile,
  samePoolReentryGuardTestEnv,
  samePoolReentrySetupPath,
} from "../vitest.shared.mjs";
import { defineScriptsTestConfig } from "../vitest.scripts.config.mjs";
import { heavySlotVitestGlobalSetupPath } from "./lib/heavy-slot.mjs";
import { heavySlotScriptBatteryGlobalSetupPath } from "./lib/heavy-slot-script-battery.mjs";
import { scriptBatteryTempCensusGlobalSetupPath } from "./lib/script-battery-temp-census.mjs";
import { repoRoot } from "./lib/repo.mjs";
import { repositoryWideTests } from "./repository-wide-tests.mjs";

const originalLaneMode = process.env.CHASE_SETS_LANE_MODE;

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
      setupFiles: [samePoolReentrySetupPath, repositoryReadGuardPath],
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
      include: ["scripts/**/*.test.mjs", ...repositoryWideTests],
    });
  }
});

test("runs every tracked script test in one command, split over the hosted shards", () => {
  const packageJson = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(packageJson.scripts["test:scripts"], "vitest run --config ./vitest.scripts.config.mjs");
  assert.deepEqual(defineScriptsTestConfig().test.include, ["scripts/**/*.test.mjs", ...repositoryWideTests]);
  assert.equal(defineScriptsTestConfig().test.exclude, undefined);

  const workflow = readFileSync(path.join(repoRoot, ".github/workflows/platform-pr.yml"), "utf8");
  const hosted = [...workflow.matchAll(/^ +shard: (\d+\/\d+)$/gm)].map(([, shard]) => shard);
  assert.deepEqual(hosted, ["1/2", "2/2"]);
  assert.ok(workflow.includes("run: pnpm run test:scripts --shard=${{ matrix.shard }}\n"));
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
    setupFiles: [samePoolReentrySetupPath, repositoryReadGuardPath],
    env: samePoolReentryGuardTestEnv,
    exclude: [...configDefaults.exclude, "**/dist/**"],
  });
  assert.deepEqual(defineBoundedContextTestConfig().test.include, boundedContextTestInclude);
  assert.deepEqual(defineScriptsTestConfig({ CHASE_SETS_LANE_MODE: "1" }).test, {
    ...laneProfile,
    globalSetup: [heavySlotScriptBatteryGlobalSetupPath, scriptBatteryTempCensusGlobalSetupPath],
    setupFiles: ["./scripts/lib/tracked-checkout-write-guard.mjs"],
    include: ["scripts/**/*.test.mjs", ...repositoryWideTests],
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
  assert.match(scriptsSource, /include: \["scripts\/\*\*\/\*\.test\.mjs", \.\.\.repositoryWideTests\]/);
});
