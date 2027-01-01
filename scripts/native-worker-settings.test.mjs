import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { repoRoot } from "./lib/repo.mjs";

it("holds the native worker's settings to what the TypeScript worker makes of the same variables", () => {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ["--import", "tsx", "./deployables/platform-worker/__tests__/native-worker-settings.test-support.mjs"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: "", stderr: "" });
}, 60_000);
