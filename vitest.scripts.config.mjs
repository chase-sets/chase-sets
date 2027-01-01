import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { heavySlotScriptBatteryGlobalSetupPath } from "./scripts/lib/heavy-slot-script-battery.mjs";
import { scriptBatteryTempCensusGlobalSetupPath } from "./scripts/lib/script-battery-temp-census.mjs";
import { repositoryWideTests } from "./scripts/repository-wide-tests.mjs";
import { createWorkspaceSourceAliases } from "./scripts/workspace-source-aliases.mjs";
import { resolveVitestLaneProfile } from "./vitest.shared.mjs";

// Single vitest configuration for every script-level test under scripts/.
// verify:static invokes this once instead of spawning one vitest process per
// file (issue #1327). Rule: a new check may be added to verify:static only by
// replacing or merging into an existing step — new script tests are picked up
// here automatically and must not become their own chain entries. The workspace tests that depend on the whole
// repository run here too, because this command runs for every change.
export function defineScriptsTestConfig(env = process.env) {
  return defineConfig({
    // The Corten pilot's browser scripts import their runtime by this name.
    resolve: {
      alias: [
        { find: /^corten$/, replacement: fileURLToPath(new URL("./scripts/lib/corten-page.mjs", import.meta.url)) },
        ...createWorkspaceSourceAliases(),
      ],
    },
    test: {
      // Same CI-sized budget as the canonical workspace shape and test:structure;
      // script tests spawn real Git, compiler and CLI subprocesses.
      hookTimeout: 120_000,
      testTimeout: 120_000,
      ...resolveVitestLaneProfile(env),
      globalSetup: [heavySlotScriptBatteryGlobalSetupPath, scriptBatteryTempCensusGlobalSetupPath],
      setupFiles: ["./scripts/lib/tracked-checkout-write-guard.mjs"],
      include: ["scripts/**/*.test.mjs", ...repositoryWideTests],
    },
  });
}

export default defineScriptsTestConfig();
