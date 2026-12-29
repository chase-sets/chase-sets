import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { timingRecordLine } from "./provider-browser-install-timing.mjs";
import { INSTALLER_TIMEOUT_SECONDS, runInstaller, superviseInstaller } from "./provider-browser-install-timeout.mjs";

const identity = { runId: "123", runAttempt: 1, jobId: "456", headSha: "a".repeat(40) };
const env = {
  INSTALLER_TIMEOUT_SECONDS: "600",
  GH_TOKEN: "PRIVATE_TOKEN",
  PROVIDER_SECRET: "PRIVATE_PROVIDER",
};
const installer = { installerCommand: "node", installerArgs: ["-e", "process.exit(0)"] };

function fixture(options = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-22T00:00:00Z"));
  const child = Object.assign(new EventEmitter(), {
    pid: 4567,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    send: vi.fn(),
  });
  const spawnImpl = vi.fn(() => child);
  const signalGroupImpl = vi.fn();
  const lines = [];
  const result = runInstaller({
    identity,
    env,
    ...installer,
    spawnImpl,
    signalGroupImpl,
    write: (line) => lines.push(line),
    ...options,
  });
  return { child, spawnImpl, signalGroupImpl, lines, result };
}

afterEach(() => vi.useRealTimers());

describe("browser installer supervisor", () => {
  it.each([0, -1, 601, 180.5, "180", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "refuses unsafe native caller bound %s before spawn",
    (timeoutSeconds) => {
      const spawnImpl = vi.fn();
      expect(() => runInstaller({ identity, env, ...installer, timeoutSeconds, spawnImpl })).toThrow(/600/);
      expect(spawnImpl).not.toHaveBeenCalled();
    },
  );

  it.each([1, 180, 540, 600])(
    "honors native bound %s through child close, with the same five-second barrier",
    async (timeoutSeconds) => {
      const f = fixture({ timeoutSeconds });
      f.child.emit("spawn");
      f.child.emit("message", { installerStatus: 0 });
      expect(f.child.send).toHaveBeenCalledWith("release");
      await vi.advanceTimersByTimeAsync(timeoutSeconds * 1000 - 1);
      expect(f.signalGroupImpl).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(f.signalGroupImpl.mock.calls).toEqual([[4567, "TERM"]]);
      f.child.emit("close", 0);
      await vi.advanceTimersByTimeAsync(4999);
      expect(f.lines).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(f.signalGroupImpl.mock.calls).toEqual([
        [4567, "TERM"],
        [4567, "KILL"],
      ]);
      expect(await f.result).toMatchObject({
        status: 1,
        record: { terminalOutcome: "timeout", elapsedMs: timeoutSeconds * 1000 + 5000 },
      });
    },
  );

  it("marks only pre-start refusal and keeps started errors behind the cleanup barrier", async () => {
    const refused = fixture({
      spawnImpl: () => {
        throw new Error("synthetic start refusal");
      },
    });
    expect(await refused.result).toMatchObject({ startRefused: true, status: 1 });
    const invalidPid = fixture({ spawnImpl: () => Object.assign(new EventEmitter(), { pid: undefined }) });
    expect(await invalidPid.result).toMatchObject({ startRefused: true, status: 1 });
    const spawnError = fixture();
    spawnError.child.emit("error", new Error("synthetic pre-spawn error"));
    expect(await spawnError.result).toMatchObject({ startRefused: true, status: 1 });
    expect(spawnError.signalGroupImpl).not.toHaveBeenCalled();
    const started = fixture();
    started.child.emit("spawn");
    started.child.emit("error", new Error("synthetic started error"));
    started.child.emit("error", new Error("synthetic late error"));
    started.child.emit("close", 1);
    await vi.advanceTimersByTimeAsync(4999);
    expect(started.lines).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(started.signalGroupImpl.mock.calls).toEqual([
      [4567, "TERM"],
      [4567, "KILL"],
    ]);
    expect(await started.result).toMatchObject({ status: 1, record: { terminalOutcome: "refused" } });
    expect(await started.result).not.toHaveProperty("startRefused");
  });

  it.each(["cancelled", "cleanup-failure"])("late errors never overwrite %s or bypass its barrier", async (outcome) => {
    const cancel = new AbortController();
    const signalGroupImpl = vi.fn((_pid, signal) => {
      if (outcome === "cleanup-failure" && signal === "TERM") throw new Error("synthetic TERM refusal");
    });
    const f = fixture({ cancelSignal: cancel.signal, signalGroupImpl });
    f.child.emit("spawn");
    if (outcome === "cancelled") cancel.abort();
    else f.child.emit("message", { installerStatus: 1 });
    f.child.emit("error", new Error("synthetic late error"));
    await vi.advanceTimersByTimeAsync(4999);
    expect(f.lines).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await f.result).toMatchObject({ status: 1, record: { terminalOutcome: outcome } });
    expect(signalGroupImpl.mock.calls).toEqual([
      [4567, "TERM"],
      [4567, "KILL"],
    ]);
  });

  it("keeps the owned group leader alive through TERM and installer exit", () => {
    const runtime = Object.assign(new EventEmitter(), { pid: 777, send: vi.fn(), exit: vi.fn() });
    const installerProcess = new EventEmitter();
    const spawnImpl = vi.fn(() => installerProcess);
    superviseInstaller({ runtime, spawnImpl, ...installer });
    runtime.emit("SIGTERM");
    installerProcess.emit("close", 0);
    expect(runtime.exit).not.toHaveBeenCalled();
    expect(runtime.send).toHaveBeenCalledWith({ installerStatus: 0 });
    expect(spawnImpl.mock.calls[0].slice(0, 2)).toEqual(["node", ["-e", "process.exit(0)"]]);
    runtime.emit("message", "release");
    expect(runtime.exit).toHaveBeenCalledWith(0);
  });

  function startEntry(args, onMessage) {
    const child = spawn(process.execPath, ["scripts/provider-browser-install-timeout.mjs", ...args], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    return new Promise((resolve, reject) => {
      child.on("message", (message) => onMessage(message, child));
      child.once("error", reject);
      child.once("close", resolve);
    });
  }

  it("entry block decodes a composed installer spec and reports a successful child", async () => {
    const spec = Buffer.from(
      JSON.stringify({ command: process.execPath, args: ["-e", "process.exit(0)"] }),
      "utf8",
    ).toString("base64url");
    const messages = [];
    const status = await startEntry(["--installer-process-group", spec], (message, child) => {
      messages.push(message);
      child.send("release");
    });
    expect(status).toBe(0);
    expect(messages).toEqual([{ installerStatus: 0 }]);
  });

  it.each([
    ["missing", []],
    ["unreadable", ["not-a-spec"]],
    ["empty", [Buffer.from("{}", "utf8").toString("base64url")]],
  ])("entry block refuses a %s installer spec instead of running a default", async (_name, args) => {
    const messages = [];
    const status = await startEntry(["--installer-process-group", ...args], (message) => messages.push(message));
    expect(status).not.toBe(0);
    expect(messages).toEqual([]);
  });

  it("terminates only its own group if its supervising owner disconnects", async () => {
    vi.useFakeTimers();
    const runtime = Object.assign(new EventEmitter(), { pid: 777, send: vi.fn(), exit: vi.fn() });
    const signalGroupImpl = vi.fn();
    superviseInstaller({ runtime, spawnImpl: () => new EventEmitter(), signalGroupImpl, ...installer });
    runtime.emit("disconnect");
    expect(signalGroupImpl.mock.calls).toEqual([[777, "TERM"]]);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(signalGroupImpl).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(signalGroupImpl.mock.calls).toEqual([
      [777, "TERM"],
      [777, "KILL"],
    ]);
  });

  it("bounds the installer at 600 seconds and kills its group after the grace period", async () => {
    expect(INSTALLER_TIMEOUT_SECONDS).toBe(600);
    const f = fixture();
    await vi.advanceTimersByTimeAsync(599_999);
    expect(f.signalGroupImpl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.signalGroupImpl.mock.calls).toEqual([[4567, "TERM"]]);
    // The leader exits and its pipes close; its TERM-ignoring descendant still
    // owns the group. Killing must not depend on leader exitCode or open pipes.
    f.child.exitCode = 0;
    f.child.emit("close", 0);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(f.lines).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.signalGroupImpl.mock.calls).toEqual([
      [4567, "TERM"],
      [4567, "KILL"],
    ]);
    const { status, record } = await f.result;
    expect(record.terminalOutcome).toBe("timeout");
    expect(status).not.toBe(0);
    expect(f.spawnImpl).toHaveBeenCalledOnce();
    expect(f.spawnImpl.mock.calls[0][2].detached).toBe(true);
    expect(f.spawnImpl.mock.calls[0][1][1]).toBe("--installer-process-group");
    expect(f.lines).toEqual([timingRecordLine(record)]);
  });

  it.each([
    ["partial download fails closed", ["partial download\n"], "partial-download"],
    ["checksum failure fails closed", ["checksum mismatch\n"], "checksum-failure"],
    ["cache restore failure fails closed", ["cache restore failed\n"], "cache-restore-failure"],
    ["fallback browser path is refused", ["fallback browser executablePath=/usr/bin/chromium\n"], "refused"],
    [
      "a failure split across chunks is still read",
      ["Downloading Chromium\nchecksum mis", "match\n"],
      "checksum-failure",
    ],
  ])("fail-closed installer failures: %s", async (_name, chunks, outcome) => {
    const f = fixture();
    for (const chunk of chunks) f.child.stderr.write(chunk);
    // Even a mistaken success report and zero exit cannot turn a failure green.
    f.child.emit("message", { installerStatus: 0 });
    f.child.emit("close", 0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await f.result).status).not.toBe(0);
    expect((await f.result).record.terminalOutcome).toBe(outcome);
    expect(f.child.send).not.toHaveBeenCalled();
    expect(f.spawnImpl).toHaveBeenCalledOnce();
    expect(f.lines).toHaveLength(1);
  });

  it("fail-closed installer failures: cleanup failure", async () => {
    const signalGroupImpl = vi.fn(() => {
      throw new Error("SYNTHETIC kill denied");
    });
    const f = fixture({ signalGroupImpl });
    await vi.advanceTimersByTimeAsync(605_000);
    expect((await f.result).status).toBe(1);
    expect((await f.result).record.terminalOutcome).toBe("cleanup-failure");
    expect(signalGroupImpl.mock.calls).toEqual([
      [4567, "TERM"],
      [4567, "KILL"],
    ]);
  });

  it("fail-closed installer failures: secret and raw provider response are never logged", async () => {
    const f = fixture();
    f.child.stdout.write("PRIVATE_TOKEN\nRunner image: PRIVATE_PROVIDER\n");
    f.child.stderr.write("<html>PRIVATE_PROVIDER provider response</html>\n".repeat(10_000));
    f.child.emit("close", 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await f.result).status).toBe(1);
    expect(f.lines).toHaveLength(1);
    expect(f.lines.join("")).not.toMatch(/PRIVATE|<html>/);
    expect(f.spawnImpl.mock.calls[0][2].env).not.toHaveProperty("GH_TOKEN");
    expect(f.spawnImpl.mock.calls[0][2].env).not.toHaveProperty("PROVIDER_SECRET");
  });

  it.each([
    ["Downloading Chromium 123\n", "miss"],
    ["Chromium is already installed\n", "not-applicable"],
  ])("a successful installation writes one record and leaves no signal or timer: %s", async (output, cache) => {
    const f = fixture();
    f.child.stdout.write(output);
    f.child.emit("message", { installerStatus: 0 });
    f.child.emit("close", 0);
    const { status, record } = await f.result;
    expect(status).toBe(0);
    expect(record).toMatchObject({
      ...identity,
      terminalOutcome: "success",
      phase: "terminal",
      source: "provider-download",
      cache,
      retryCount: 0,
    });
    expect(f.lines).toEqual([timingRecordLine(record)]);
    expect(f.signalGroupImpl).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fail-closed installer failures: unreported exits, nonzero status, spawn failure and changed allowance", async () => {
    const unreported = fixture();
    unreported.child.emit("close", 0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await unreported.result).status).toBe(1);
    const nonzero = fixture();
    nonzero.child.emit("message", { installerStatus: 7 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await nonzero.result).status).toBe(1);
    expect(nonzero.child.send).not.toHaveBeenCalled();
    expect(nonzero.spawnImpl).toHaveBeenCalledOnce();
    const failed = fixture();
    failed.child.emit("error", new Error("PRIVATE spawn failure"));
    expect((await failed.result).status).toBe(1);
    expect(failed.lines.join("")).not.toContain("PRIVATE");
    expect(() => runInstaller({ identity, env: { ...env, INSTALLER_TIMEOUT_SECONDS: "601" }, ...installer })).toThrow(
      /600/,
    );
  });
});
