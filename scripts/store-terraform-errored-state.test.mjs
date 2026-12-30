import { existsSync } from "node:fs";
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  COMMAND_TIMEOUT_MS,
  RETRY_DELAY_MS,
  STORE_ATTEMPTS,
  erroredStateSummary,
  recoveryStateKey,
  storeErroredState,
} from "./store-terraform-errored-state.mjs";

const content = '{"version":4,"marker":"synthetic-state-content"}';
let directory;
let options;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "errored-state-test-"));
  const statePath = join(directory, "errored.tfstate");
  await writeFile(statePath, content);
  options = { environment: "staging", runId: "123", runAttempt: "2", statePath, tempDirectory: directory };
});
afterEach(() => rm(directory, { recursive: true, force: true }));

function fakeStorage({ failPuts = 0, corrupt = false } = {}) {
  const calls = [];
  const object = join(directory, "stored-object");
  return {
    calls,
    waits: [],
    async commandOutput(command, args) {
      calls.push([command, ...args]);
      if (args[1] === "put-object") {
        if (failPuts > 0) {
          failPuts -= 1;
          throw new Error("storage error AccessDenied");
        }
        await copyFile(args[args.indexOf("--body") + 1], object);
        if (corrupt) await writeFile(object, "different");
      } else {
        await copyFile(object, args.at(-1));
      }
      return "";
    },
  };
}
const dependencies = (storage) => ({
  commandOutput: storage.commandOutput,
  wait: async (ms) => void storage.waits.push(ms),
});

describe("Terraform errored state storage", () => {
  it("writes a private object under the run's recovery key and reads it back", async () => {
    const storage = fakeStorage();
    const result = await storeErroredState(options, dependencies(storage));

    expect(result).toEqual({ status: "stored", key: "recovery/staging/123-2.tfstate" });
    expect(storage.calls.map((call) => call.slice(0, 3))).toEqual([
      ["aws", "s3api", "put-object"],
      ["aws", "s3api", "get-object"],
    ]);
    const put = storage.calls[0].join(" ");
    expect(put).toContain("--bucket chase-sets-terraform-state --key recovery/staging/123-2.tfstate");
    expect(put).toContain("--acl private");
    expect(put).toContain("--endpoint-url https://nyc3.digitaloceanspaces.com");
    // The read-back copy is gone; the workflow removes the source file.
    expect((await readdir(directory)).sort()).toEqual(["errored.tfstate", "stored-object"]);
    expect(await readFile(options.statePath, "utf8")).toBe(content);
  });

  it("retries a failed write before reporting success", async () => {
    const storage = fakeStorage({ failPuts: 2 });
    expect((await storeErroredState(options, dependencies(storage))).status).toBe("stored");
    expect(storage.waits).toEqual([5_000, 5_000]);
  });

  it.each([
    ["storage refuses the write", { failPuts: 3 }, "storage error AccessDenied"],
    ["the stored copy differs", { corrupt: true }, "the stored copy did not match"],
  ])("reports a failure when %s", async (_name, behavior, reason) => {
    const storage = fakeStorage(behavior);
    const result = await storeErroredState(options, dependencies(storage));
    expect(result).toEqual({ status: "failed", key: "recovery/staging/123-2.tfstate", reason });
    const summary = erroredStateSummary(result, "staging");
    expect(summary).toContain("**Not stored.**");
    expect(summary).toContain("`recovery/staging/123-2.tfstate`");
    expect(summary).not.toContain("synthetic-state-content");
    expect((await readdir(directory)).some((name) => name.startsWith("terraform-errored-state-"))).toBe(false);
  });

  it("does nothing when Terraform left no errored state", async () => {
    await rm(options.statePath);
    const storage = fakeStorage();
    const result = await storeErroredState(options, dependencies(storage));
    expect(result.status).toBe("absent");
    expect(storage.calls).toEqual([]);
    expect(existsSync(options.statePath)).toBe(false);
    expect(erroredStateSummary(result, "production")).toContain("### Production Terraform errored state");
  });

  it("finishes within a cancelled job's five minutes, with room for the interrupted step to stop", () => {
    const commandsPerAttempt = 2;
    const worstCase = STORE_ATTEMPTS * commandsPerAttempt * COMMAND_TIMEOUT_MS + (STORE_ATTEMPTS - 1) * RETRY_DELAY_MS;
    expect(worstCase).toBeLessThanOrEqual(4 * 60_000);
  });

  it("refuses an unknown environment or run identity", () => {
    expect(() => recoveryStateKey({ ...options, environment: "../landing" })).toThrow("--environment");
    expect(() => recoveryStateKey({ ...options, runId: undefined })).toThrow("GITHUB_RUN_ID");
    expect(() => recoveryStateKey({ ...options, runAttempt: "1/../x" })).toThrow("GITHUB_RUN_ATTEMPT");
  });
});
