import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";
import { heavySlotVitestGlobalSetupPath } from "./scripts/lib/heavy-slot.mjs";

export const samePoolReentrySetupPath = fileURLToPath(
  new URL("./scripts/lib/same-pool-reentry-vitest-setup.mjs", import.meta.url),
);
export const repositoryReadGuardPath = fileURLToPath(
  new URL("./scripts/lib/repository-read-guard.mjs", import.meta.url),
);
export const samePoolReentryGuardTestEnv = { CHASE_SETS_PG_SAME_POOL_REENTRY_GUARD: "1" };

// Canonical vitest shape for every workspace (issue #1420). Workspace configs
// import one of these factories with a small override object instead of
// cloning a config body, so the standard shape has exactly one definition.
//
// Override semantics are deliberately simple: keys under `test` replace the
// base values (no array concatenation surprises), except `exclude`,
// `globalSetup`, `setupFiles` and `env`, which compose with the safe
// defaults. The canonical heavy-slot guard always runs before consumer setup,
// every suite fails a same-pool checkout inside an open transaction, and every test file that reads repository files
// Change Scope does not run it for fails unless scripts/repository-wide-tests.mjs lists it.
// Top-level vite options (plugins, resolve) pass straight through.

export const boundedContextTestInclude = [
  "features/**/*.test.ts",
  "features/**/*.test.tsx",
  "routes/**/*.test.ts",
  "routes/**/*.test.tsx",
  "support/**/*.test.ts",
  "support/**/*.test.tsx",
  "tests/**/*.test.ts",
  "tests/**/*.test.tsx",
];

export function resolveVitestLaneProfile(env = process.env) {
  if (env.CHASE_SETS_LANE_MODE !== "1") return {};

  return {
    hookTimeout: 300_000,
    testTimeout: 300_000,
    maxWorkers: 2,
  };
}

export function defineWorkspaceTestConfig(overrides = {}) {
  const { test: testOverrides = {}, ...viteOverrides } = overrides;

  return defineConfig({
    ...viteOverrides,
    test: {
      environment: "node",
      include: ["**/*.test.ts", "**/*.test.tsx"],
      hookTimeout: 120_000,
      testTimeout: 120_000,
      ...resolveVitestLaneProfile(),
      ...testOverrides,
      globalSetup: [heavySlotVitestGlobalSetupPath, ...[testOverrides.globalSetup ?? []].flat()],
      setupFiles: [samePoolReentrySetupPath, repositoryReadGuardPath, ...[testOverrides.setupFiles ?? []].flat()],
      env: { ...testOverrides.env, ...samePoolReentryGuardTestEnv },
      exclude: [...configDefaults.exclude, "**/dist/**", ...(testOverrides.exclude ?? [])],
    },
  });
}

export function defineBoundedContextTestConfig(overrides = {}) {
  return defineWorkspaceTestConfig({
    ...overrides,
    test: {
      include: boundedContextTestInclude,
      ...(overrides.test ?? {}),
    },
  });
}
