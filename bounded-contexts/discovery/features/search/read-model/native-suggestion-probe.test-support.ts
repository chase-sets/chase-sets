import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";

type Probe = (input: unknown) => Promise<unknown>;

/** Each request opens a fresh connection in one Rust process; no real credentials are inherited. */
export async function withNativeProbe(
  executable: string,
  directory: string,
  sentinelPort: number,
  exercise: (probe: Probe) => Promise<void>,
) {
  if (!isAbsolute(executable)) throw new Error("Expected an absolute native fixture executable.");
  const child = spawn(executable, [], {
    env: {
      RUNNER_TEMP: directory,
      GITHUB_ACTIONS: "true",
      SystemRoot: process.env.SystemRoot,
      PGHOST: "127.0.0.1",
      PGHOSTADDR: "127.0.0.1",
      PGPORT: String(sentinelPort),
    },
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 90_000,
    windowsHide: true,
  });
  const closed = new Promise<number | null>((resolve) => {
    child.once("close", resolve);
    child.once("error", () => resolve(null));
  });
  child.stdin.on("error", () => {
    /* Refused by the missing-response or exit check. */
  });
  // Bound output before readline accumulates a malformed unterminated response.
  let received = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    received += chunk.length;
    if (received > 256 * 1024) child.kill();
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const replies = lines[Symbol.asyncIterator]();
  try {
    await exercise(async (input) => {
      child.stdin.write(JSON.stringify(input) + "\n");
      const reply = await replies.next();
      if (reply.done) throw new Error("Native fixture closed without a response.");
      let message: unknown;
      try {
        message = JSON.parse(reply.value);
      } catch {
        throw new Error("Invalid native fixture response.");
      }
      if (message && typeof message === "object" && Object.keys(message).length === 1) {
        if ("Ok" in message && Array.isArray(message.Ok)) return message.Ok;
        if ("Err" in message && message.Err === "verified login refused") throw new Error("verified login refused");
      }
      throw new Error("Native fixture failed.");
    });
    child.stdin.end();
    if (!(await replies.next()).done || (await closed) !== 0) throw new Error("Unexpected native fixture exit.");
  } finally {
    lines.close();
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}
