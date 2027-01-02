import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { repoRoot } from "./lib/repo.mjs";

it("holds what the native worker gives its host to what the TypeScript worker gives it", () => {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ["--import", "tsx", "./scripts/__tests__/native-worker-host.mjs"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: "", stderr: "" });
}, 60_000);
