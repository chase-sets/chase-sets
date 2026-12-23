import { defineConfig } from "@playwright/test";
import { acquireHeavySlot } from "../../scripts/lib/heavy-slot.mjs";
acquireHeavySlot("playwright");
export default defineConfig({
  testDir: "./tests/e2e",
  outputDir: "../../artifacts/operator-extension-raw/test-results",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [
    ["list"],
    ["../../scripts/lib/playwright-retry-telemetry-reporter.ts"],
    ["./tests/e2e/artifact-reporter.ts"],
  ],
  use: { headless: false, trace: "off", screenshot: "off", video: "off" },
});
