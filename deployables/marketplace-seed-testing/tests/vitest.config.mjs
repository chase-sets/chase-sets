import { defineWorkspaceTestConfig } from "../../../vitest.shared.mjs";

export default defineWorkspaceTestConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Every file creates its own databases, so two full seeds can run side by side.
    maxWorkers: 2,
    testTimeout: 300_000,
  },
});
