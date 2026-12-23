import { defineConfig } from "@playwright/test";
import { acquireHeavySlot } from "../../scripts/lib/heavy-slot.mjs";

acquireHeavySlot("playwright");

const [authoritySpecs, restartProbeSpec] = ["e2e/**/*.spec.ts", "__tests__/extension-restart-probe-chromium.spec.ts"];

export default defineConfig({
  testDir: ".",
  projects: [
    { name: "authority", testMatch: authoritySpecs },
    { name: "restart_probe", testMatch: restartProbeSpec },
  ],
  outputDir: "../../artifacts/chromium-authority/test-results",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"], ["../../scripts/lib/playwright-retry-telemetry-reporter.ts"]],
  use: {
    headless: false,
    trace: "on",
    screenshot: "only-on-failure",
    video: "off",
  },
});
