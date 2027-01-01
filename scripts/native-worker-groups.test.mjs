import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { repoRoot } from "./lib/repo.mjs";

it("holds what the native worker knows of each projection group to what the TypeScript worker tells its host", () => {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ["--import", "tsx", "./scripts/native-worker-groups.mjs"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: "", stderr: "" });
}, 60_000);
