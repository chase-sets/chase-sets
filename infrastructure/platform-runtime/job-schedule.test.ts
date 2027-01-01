import { afterEach, describe, expect, it, vi } from "vitest";
import { PROJECTION_HOST_UNAVAILABLE } from "./projection-socket";
import { createNativeJobSchedule } from "./worker";

const LINE = "fingerprint v1 build=build-1 check=schedule\n";

describe("the host's schedule of its jobs", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function scheduling(jobs: readonly string[] = ["one", "two"]) {
    vi.useFakeTimers({ now: 0 });
    const connections: {
      lines: readonly string[];
      say: (event: object | string) => void;
      end: () => void;
      told: string[];
    }[] = [];
    const observer = { leaseRenewFailed: vi.fn(), runnerCompleted: vi.fn(), runnerFailed: vi.fn() };
    const reports = { onRan: vi.fn(), onError: vi.fn(), onDue: vi.fn(), onConnection: vi.fn() };
    const loop = createNativeJobSchedule({
      workerId: "worker-1",
      port: {
        runJobs: (fingerprint, lines, onLine) => {
          expect(fingerprint).toBe(LINE);
          let end!: () => void;
          const ended = new Promise<void>((resolve) => {
            end = resolve;
          });
          const told: string[] = [];
          connections.push({
            lines,
            say: (event) => onLine(typeof event === "string" ? event : JSON.stringify(event)),
            end,
            told,
          });
          return {
            ended,
            look: (source) => void told.push(`look ${source}`),
            stop: () => void told.push("stop"),
            kill: () => (told.push("kill"), end()),
          };
        },
      },
      fingerprint: LINE,
      jobs,
      pollIntervalMs: 1_000,
      leaseTtlMs: 90_000,
      leaseRenewIntervalMs: 30_000,
      observer,
      now: () => Date.now(),
      ...reports,
    });
    return { loop, connections, observer, ...reports };
  }

  function started() {
    const all = scheduling();
    all.loop.start();
    const [connection] = all.connections;
    connection!.say("started");
    return { ...all, connection: connection!, say: connection!.say };
  }

  const lease = (job: string, token?: string) => ({
    workerId: "worker-1",
    runnerName: job,
    runnerKind: "job",
    leaseName: `native-job:${job}`,
    ...(token ? { ownerId: "worker-1", fencingToken: token } : {}),
  });

  it("names its jobs once and tells what each pass did as a runner loop does", () => {
    const { loop, connections, observer, onRan, onError, onConnection, say } = started();
    loop.start();
    expect(connections).toHaveLength(1);
    expect(connections[0]!.lines.map((line) => JSON.parse(line))).toEqual([
      { job: "one" },
      { job: "two" },
      { start: { pollMs: 1_000, leaseTtlMs: 90_000, leaseRenewMs: 30_000 } },
    ]);
    expect(onConnection.mock.calls).toEqual([["started"]]);
    say({ event: "began", job: "one" });
    say({ event: "began", job: "two" });
    expect(loop.status()).toMatchObject({ workerId: "worker-1", activeRunnerCount: 2, stopped: false });
    say({ event: "ended", job: "one", token: "7", reply: "ran 3 2 1", runMs: 12 });
    say({ event: "ended", job: "two", token: "8", reply: "not-due", runMs: 1 });
    expect(onRan.mock.calls).toEqual([["one", expect.objectContaining({ kind: "ran", due: 3, ran: 2, acted: 1 }), 12]]);
    expect(observer.runnerCompleted.mock.calls).toEqual([
      [{ ...lease("one", "7"), processed: 2 }],
      [{ ...lease("two", "8"), processed: 0 }],
    ]);
    expect(loop.status().activeRunnerCount).toBe(0);
    expect(onError).not.toHaveBeenCalled();
  });

  it("tells a failure and a lost lease", () => {
    const { observer, onError, say } = started();
    say({ event: "began", job: "one" });
    say({ event: "lost", job: "one" });
    expect(observer.leaseRenewFailed.mock.calls).toEqual([[lease("one")]]);
    say({ event: "failed", job: "one", token: "7", message: "Native job failed: one." });
    const error = new Error("Native job failed: one.");
    expect(observer.runnerFailed.mock.calls).toEqual([[{ ...lease("one", "7"), error }]]);
    // Without a lease there was no run that could fail, so only the error is told.
    say({ event: "failed", job: "two", token: null, message: PROJECTION_HOST_UNAVAILABLE });
    expect(observer.runnerFailed).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls).toEqual([
      [error, { name: "one", kind: "job" }],
      [new Error(PROJECTION_HOST_UNAVAILABLE), { name: "two", kind: "job" }],
    ]);
  });

  it("fails only the job whose reply it cannot read", () => {
    const { connection, loop, observer, onError, onRan, say } = started();
    say({ event: "began", job: "one" });
    say({ event: "began", job: "two" });
    say({ event: "ended", job: "one", token: "7", reply: "ran 1 2 0", runMs: 1 });
    const error = new Error(PROJECTION_HOST_UNAVAILABLE);
    expect(onError.mock.calls).toEqual([[error, { name: "one", kind: "job" }]]);
    expect(observer.runnerFailed.mock.calls).toEqual([[{ ...lease("one", "7"), error }]]);
    expect(onRan).not.toHaveBeenCalled();
    expect([connection.told, loop.status().activeRunnerCount]).toEqual([[], 1]);
  });

  it("says when the host cannot read which jobs are due, and goes on when a report throws", () => {
    const { connection, onDue, onRan, say } = started();
    say({ event: "due", read: false });
    say({ event: "due", read: true });
    expect(onDue.mock.calls).toEqual([[false], [true]]);
    onRan.mockImplementation(() => {
      throw new Error("telemetry");
    });
    say({ event: "ended", job: "one", token: "7", reply: "ran 1 1 1", runMs: 1 });
    expect(connection.told).toEqual([]);
  });

  it.each([
    ["a line that is no event", "null"],
    ["an event it does not know", { event: "paused", job: "one" }],
    ["a job it did not name", { event: "began", job: "three" }],
  ])("hangs up on %s", (_, line) => {
    const { connection, say } = started();
    say(line);
    expect(connection.told).toEqual(["kill"]);
  });

  it("hangs up on a host that has gone silent, reports what it was at and connects again", async () => {
    const { connections, connection, loop, onConnection, onError, say } = started();
    say({ event: "began", job: "two" });
    await vi.advanceTimersByTimeAsync(100_000);
    say({ event: "looked" });
    await vi.advanceTimersByTimeAsync(110_000);
    expect(connection.told).toEqual([]);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(connection.told).toEqual(["kill"]);
    expect(onConnection.mock.calls).toEqual([["started"], ["lost"]]);
    expect(onError.mock.calls).toEqual([[new Error(PROJECTION_HOST_UNAVAILABLE), { name: "two", kind: "job" }]]);
    expect(loop.status().activeRunnerCount).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connections).toHaveLength(2);
  });

  it("waits a second for a host that still ends the last schedule, and longer each time for one that is gone", async () => {
    const { connections, loop, onConnection } = scheduling();
    loop.start();
    connections[0]!.say("busy");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connections).toHaveLength(2);
    for (const [tries, seconds] of [1, 2, 4, 8, 16, 32, 60, 60].entries()) {
      connections[tries + 1]!.end();
      await vi.advanceTimersByTimeAsync(seconds * 1_000 - 1);
      expect(connections).toHaveLength(tries + 2);
      await vi.advanceTimersByTimeAsync(1);
      expect(connections).toHaveLength(tries + 3);
    }
    expect(onConnection).not.toHaveBeenCalled();
    connections.at(-1)!.say("refused two");
    await vi.advanceTimersByTimeAsync(0);
    expect(onConnection.mock.calls).toEqual([["refused", "two"]]);
  });

  it("lets the jobs under way end when it stops, and never starts again", async () => {
    const { connections, connection, loop, observer, say } = started();
    say({ event: "began", job: "one" });
    let over = false;
    const stopping = loop.stop().then(() => (over = true));
    await vi.advanceTimersByTimeAsync(5_000);
    expect([connection.told, over]).toEqual([["stop"], false]);
    say({ event: "ended", job: "one", token: "7", reply: "ran 1 1 0", runMs: 5_000 });
    connection.end();
    await stopping;
    expect(observer.runnerCompleted).toHaveBeenCalledTimes(1);
    loop.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connections).toHaveLength(1);
    expect(loop.status()).toMatchObject({ activeRunnerCount: 0, stopped: true });
  });

  it("stops between two connections, and opens none without jobs", async () => {
    const { connections, loop } = scheduling();
    loop.start();
    connections[0]!.end();
    await vi.advanceTimersByTimeAsync(10);
    await loop.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connections).toHaveLength(1);
    const none = scheduling([]);
    none.loop.start();
    await none.loop.stop();
    expect(none.connections).toHaveLength(0);
  });
});
