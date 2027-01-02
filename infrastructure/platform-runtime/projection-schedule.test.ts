import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectionDispatch } from "./projection-dispatch";
import { scheduledGroupLine } from "./projection-schedule";
import {
  createNativeProjectionSchedule,
  createScheduleSocket,
  ProjectionRebuildBlockedError,
  ProjectionRequestNotRunError,
  scheduleHostFingerprint,
  type SchedulePort,
} from "./worker";

const named = (name: string) => ({
  database: name + "_db",
  schema: name,
  role: name + "_role",
  server: "localhost:5433",
});
const databases = {
  catalog: named("catalog"),
  discovery: named("discovery"),
  control: named("control"),
  ordering: named("ordering"),
};
const pool = (name: string) => ({ server: "pooler:25061", pool: name });
const fingerprintInput = {
  build: "build-1",
  ownerId: "worker-1:7",
  apart: [] as readonly string[],
  deliveries: [] as readonly string[],
  pools: { discovery: pool("discovery-runtime"), catalog: pool("catalog-runtime") },
  control: pool("control-runtime"),
  databases,
};
// Byte for byte the line the native host attests for these bindings.
const LINE =
  "fingerprint v1 build=build-1 check=schedule owner=worker-1:7 apart= deliveries= " +
  "catalog=catalog_db.catalog.catalog_role@pooler:25061/catalog-runtime " +
  "discovery=discovery_db.discovery.discovery_role@pooler:25061/discovery-runtime " +
  "control=control_db.control.control_role@pooler:25061/control-runtime\n";

const status = (projectionName: string, sources: readonly string[] = ["catalog"], over: object = {}) => ({
  projectionName,
  projectionRevision: 1,
  targetContextName: "discovery",
  blockedStreamCount: 0,
  subscriptions: sources.map((sourceContextName) => ({
    sourceContextName,
    checkpointKey: `${projectionName}:${sourceContextName}:v1`,
  })),
  ...over,
});

function dispatch(projectionName: string, sources?: readonly string[], over: object = {}) {
  const members = (sources ?? ["catalog"]).map((sourceContextName) => ({ sourceContextName }));
  return {
    binding: members.length === 1 ? members[0] : { members },
    group: { getStatus: () => status(projectionName, sources), resetStrategy: "truncate-owned-tables" },
    stop: vi.fn(async () => true),
    ...over,
  } as unknown as ProjectionDispatch;
}

describe("the line that names a group", () => {
  it("carries its reset, each member's cascade budget and its status", () => {
    const line = (resetStrategy: string, binding: object) =>
      JSON.parse(
        scheduledGroupLine(
          "one",
          dispatch("p", ["catalog"], { binding, group: { getStatus: () => status("p"), resetStrategy } }),
        ),
      );
    expect(line("truncate-owned-tables", { cascadeBudget: 10 })).toEqual({
      group: "one",
      resetStrategy: "truncate-owned-tables",
      cascadeBudgets: [10],
      status: status("p"),
    });
    expect(line("generation-cutover", { members: [{}, { cascadeBudget: 5 }] })).toMatchObject({
      resetStrategy: "generation-cutover",
      cascadeBudgets: [0, 5],
    });
    // The host never drops the rows of a group that only replays.
    expect(line("replay-only", {})).toMatchObject({ resetStrategy: "none", cascadeBudgets: [0] });
  });
});

describe("the schedule", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function scheduling(
    hold: SchedulePort["hold"] = async () => () => {},
    attest: SchedulePort["attest"] = async () => LINE,
    turns?: "small" | "any",
    wakes?: "told",
  ) {
    vi.useFakeTimers({ now: 0 });
    const connections: {
      lines: readonly string[];
      say: (event: object | string) => void;
      end: () => void;
      told: string[];
    }[] = [];
    const port: Omit<SchedulePort, "runJobs"> = {
      attest,
      hold,
      run: (fingerprint, lines, onLine) => {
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
    };
    const input = {
      onRan: vi.fn(),
      onRefused: vi.fn(),
      onUnread: vi.fn(),
      onLooked: vi.fn(),
      onConnection: vi.fn(),
      onEventToTurn: vi.fn(),
    };
    const schedule = createNativeProjectionSchedule({
      port,
      fingerprint: LINE,
      pollIntervalMs: 250,
      ...(turns ? { turns } : {}),
      ...(wakes ? { wakes } : {}),
      now: () => Date.now(),
      ...input,
    });
    const reports = () => ({
      onFailure: vi.fn(),
      onRecovery: vi.fn(),
      onPass: vi.fn(),
      onServed: vi.fn(),
      onStatus: vi.fn(),
    });
    return { schedule, connections, reports, ...input };
  }

  async function started(attest?: SchedulePort["attest"]) {
    const all = scheduling(undefined, attest);
    const [one, two] = [all.reports(), all.reports()];
    const dispatches = [dispatch("p"), dispatch("q", ["catalog", "ordering"])] as const;
    const pumps = [
      all.schedule.pump("one", { dispatch: dispatches[0], ...one }),
      all.schedule.pump("two", { dispatch: dispatches[1], ...two }),
    ] as const;
    all.schedule.start();
    all.connections[0]!.say("started");
    return { ...all, one, two, pumps, dispatches, say: all.connections[0]!.say };
  }

  it("names every group on one connection and hands each its own events", async () => {
    const { connections, one, two, say, onRan, onConnection } = await started();
    expect(connections).toHaveLength(1);
    expect(connections[0]!.lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ group: "one", cascadeBudgets: [0], status: status("p") }),
      expect.objectContaining({ group: "two", cascadeBudgets: [0, 0] }),
      { start: { pollMs: 250, turns: "one" } },
    ]);
    expect(onConnection.mock.calls).toEqual([["started"]]);
    const told = status("p", ["catalog"], { blockedStreamCount: 2 });
    say({ event: "status", group: "one", status: told });
    say({ event: "completed", group: "one" });
    expect(one.onStatus.mock.calls).toEqual([[told]]);
    // The alert sees by them that a source of a group whose pass completed is stuck.
    expect(one.onPass.mock.calls).toEqual([["completed", told.subscriptions]]);
    // Until the host has read it, the group is where this worker last saw it.
    const second = status("q", ["catalog", "ordering"]);
    say({ event: "failed", group: "two", stage: "run", cause: "refused", code: null });
    const moved = second.subscriptions.map((member) => ({ ...member, lastGlobalPosition: "7" }));
    say({ event: "status", group: "two", status: { ...second, subscriptions: moved } });
    say({ event: "failed", group: "two", stage: "before", cause: "database", code: "28P01" });
    expect(two.onFailure.mock.calls).toEqual([
      [{ stage: "run", cause: "refused" }],
      [{ stage: "before", cause: "database", code: "28P01" }],
    ]);
    // The alert tells by them a group that fails and still moves from one that is stuck.
    expect(two.onPass.mock.calls).toEqual([
      ["failed", second.subscriptions],
      ["failed", moved],
    ]);
    say({ event: "ran", group: "two", outcome: "applied", runMs: 12, processed: 3 });
    expect(onRan.mock.calls).toEqual([["two", { outcome: "applied", runMs: 12, processed: 3 }]]);
    expect(one.onFailure).not.toHaveBeenCalled();
    expect(two.onStatus).toHaveBeenCalledTimes(1);
  });

  it("counts a pass whose readiness was not recorded as completed", async () => {
    const { one, say } = await started();
    say({ event: "completed", group: "one" });
    say({ event: "failed", group: "one", stage: "readiness", cause: "deadline", code: null });
    expect(one.onPass.mock.calls).toEqual([["completed", expect.anything()]]);
    expect(one.onFailure.mock.calls).toEqual([[{ stage: "readiness", cause: "deadline" }]]);
  });

  it("reports a recovery as the group's pump does", async () => {
    const { one, say } = await started();
    const told = status("p", ["catalog"], { blockedStreamCount: 1 });
    say({ event: "status", group: "one", status: told });
    for (const outcome of ["contended", "blocked", "recovered"])
      say({ event: "recovery", group: "one", outcome, reason: null });
    expect(one.onPass).not.toHaveBeenCalled();
    say({ event: "recovery", group: "one", outcome: "failed", reason: "It stopped." });
    expect(one.onPass.mock.calls).toEqual([["failed", told.subscriptions]]);
    expect(one.onRecovery.mock.calls.map(([outcome]) => outcome)).toEqual([
      "contended",
      "blocked",
      "recovered",
      "failed",
    ]);
    const [, blocked, , failed] = one.onRecovery.mock.calls.map(([, cause]) => cause);
    expect(blocked).toBeInstanceOf(ProjectionRebuildBlockedError);
    expect((blocked as ProjectionRebuildBlockedError).status).toEqual(told);
    expect((failed as Error).message).toBe("It stopped.");
  });

  it("tells of a group that its own host has served, and not of what another worker did", async () => {
    const { one, two, say } = await started();
    say({ event: "completed", group: "one" });
    for (const outcome of ["contended", "failed"]) say({ event: "ran", group: "one", outcome, runMs: 1, processed: 0 });
    for (const outcome of ["contended", "recovered", "failed"])
      say({ event: "recovery", group: "one", outcome, reason: null });
    expect(one.onServed).not.toHaveBeenCalled();
    say({ event: "ran", group: "one", outcome: "applied", runMs: 1, processed: 0 });
    expect(one.onServed).toHaveBeenCalledTimes(1);
    // A rebuild that goes on, and one that a blocked stream holds open.
    say({ event: "recovering", group: "two" });
    expect(two.onServed).toHaveBeenCalledTimes(1);
    say({ event: "recovery", group: "two", outcome: "blocked", reason: null });
    expect(two.onServed).toHaveBeenCalledTimes(2);
    expect(one.onServed).toHaveBeenCalledTimes(1);
  });

  const late = async (attest: () => Promise<boolean | undefined>) => {
    const all = scheduling();
    const [one, two] = [all.reports(), all.reports()];
    all.schedule.pump("one", { dispatch: dispatch("p"), ...one });
    all.schedule.pump("two", { dispatch: dispatch("q"), ...two, attest });
    all.schedule.start();
    all.connections[0]!.say("started");
    const named = (i: number) => all.connections[i]!.lines.map((line) => JSON.parse(line).group).filter(Boolean);
    return { ...all, one, two, named };
  };

  it("takes a group the host has not attested once it has, and keeps the others running until then", async () => {
    const attest = vi.fn<() => Promise<boolean | undefined>>();
    attest.mockRejectedValueOnce(new Error("no answer")).mockResolvedValueOnce(undefined).mockResolvedValue(true);
    const { connections, one, two, named, onConnection, schedule } = await late(attest);
    expect(named(0)).toEqual(["one"]);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(attest).toHaveBeenCalledTimes(2);
    expect(two.onFailure.mock.calls).toEqual(Array(2).fill([{ stage: "attest", cause: "host" }]));
    expect(connections[0]!.told).toEqual([]);
    await vi.advanceTimersByTimeAsync(4_000);
    // The turn under way ends before the schedule begins again, which is no loss to report.
    expect(connections[0]!.told).toEqual(["stop"]);
    connections[0]!.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(named(1)).toEqual(["one", "two"]);
    connections[1]!.say("started");
    expect(onConnection.mock.calls).toEqual([["started"], ["started"]]);
    expect(one.onFailure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(attest).toHaveBeenCalledTimes(3);
    void schedule.stop();
  });

  it("leaves a group of another contract standing, and counts it as failed from then on", async () => {
    const attest = vi.fn(async () => false);
    const { connections, two, named } = await late(attest);
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      connections[0]!.say({ event: "looked", waitedMs: 0 });
    }
    expect(attest).toHaveBeenCalledTimes(1);
    expect(two.onFailure.mock.calls).toEqual([[{ stage: "attest", cause: "refused" }]]);
    expect(two.onPass.mock.calls.length).toBeGreaterThan(4);
    expect(new Set(two.onPass.mock.calls.map(([step]) => step))).toEqual(new Set(["failed"]));
    expect(connections).toHaveLength(1);
    expect(named(0)).toEqual(["one"]);
  });

  it("repeats a status while the host still looks at the group, and no longer", async () => {
    const { one, two, say } = await started();
    say({ event: "status", group: "one", status: status("p") });
    say({ event: "status", group: "two", status: status("q", ["catalog", "ordering"]) });
    say({ event: "unread", contexts: ["ordering"] });
    for (let i = 0; i < 20; i++) {
      await vi.advanceTimersByTimeAsync(30_000);
      say({ event: "looked", waitedMs: 0 });
    }
    expect(one.onStatus).toHaveBeenCalledTimes(21);
    // One of its sources went unread, so what was last told of it no longer holds.
    expect(two.onStatus).toHaveBeenCalledTimes(10);
  });

  it("passes on how long a group has waited, and hangs up on a look that does not say", async () => {
    const { connections, say, onLooked } = await started();
    say({ event: "looked", waitedMs: 0 });
    say({ event: "looked", waitedMs: 1_500 });
    expect(onLooked.mock.calls).toEqual([[0], [1_500]]);
    expect(connections[0]!.told).toEqual([]);
    say({ event: "looked" });
    expect(onLooked).toHaveBeenCalledTimes(2);
    expect(connections[0]!.told).toEqual(["kill"]);
  });

  it("hangs up on a host that has gone silent, reports the group it was at and connects again", async () => {
    const { connections, one, two, say, onConnection } = await started();
    say({ event: "turn", group: "one", over: false });
    say({ event: "turn", group: "two", over: false });
    say({ event: "turn", group: "one", over: true });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(connections[0]!.told).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connections[0]!.told).toEqual(["kill"]);
    expect(two.onFailure.mock.calls).toEqual([[{ stage: "run", cause: "host" }]]);
    expect(two.onPass.mock.calls).toEqual([["failed", expect.anything()]]);
    expect(onConnection.mock.calls).toEqual([["started"], ["lost"]]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connections).toHaveLength(2);
    connections[1]!.say("started");
    connections[1]!.end();
    await vi.advanceTimersByTimeAsync(0);
    // A host that is started again is no failure of the groups it had not begun.
    expect(two.onFailure).toHaveBeenCalledTimes(1);
    expect(one.onFailure).not.toHaveBeenCalled();
  });

  it("reports both groups a host was at when it ended, and hangs up on a turn it does not know", async () => {
    const { connections, one, two, say } = await started();
    say({ event: "turn", group: "one", over: false });
    say({ event: "turn", group: "two", over: false });
    connections[0]!.end();
    await vi.advanceTimersByTimeAsync(1_000);
    for (const group of [one, two]) expect(group.onFailure.mock.calls).toEqual([[{ stage: "run", cause: "host" }]]);
    connections[1]!.say("started");
    connections[1]!.say({ event: "turn", group: "one" });
    expect(connections[1]!.told).toEqual(["kill"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(one.onFailure).toHaveBeenCalledTimes(1);
  });

  it.each(["small", "any"] as const)("lets the host give a second turn only when told to: %s", (turns) => {
    const { schedule, connections, reports } = scheduling(undefined, undefined, turns);
    schedule.pump("one", { dispatch: dispatch("p"), ...reports() });
    schedule.start();
    expect(JSON.parse(connections[0]!.lines.at(-1)!)).toEqual({ start: { pollMs: 250, turns } });
  });

  it("names the groups whose turns are under way", async () => {
    const { schedule, connections, say } = await started();
    expect(schedule.turning()).toEqual([]);
    say({ event: "turn", group: "two", over: false });
    say({ event: "turn", group: "one", over: false });
    expect(schedule.turning()).toEqual(["two", "one"]);
    say({ event: "turn", group: "two", over: true });
    expect(schedule.turning()).toEqual(["one"]);
    connections[0]!.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(schedule.turning()).toEqual([]);
  });

  it("connects ever less often to a host that does not answer, then at once again", async () => {
    const { connections, one } = await started();
    const opened: number[] = [];
    connections[0]!.end();
    for (let second = 0; second < 200; second++) {
      const before = connections.length;
      await vi.advanceTimersByTimeAsync(1_000);
      for (const connection of connections.slice(before)) {
        opened.push(Date.now() / 1_000);
        connection.end();
      }
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(opened).toEqual([1, 3, 7, 15, 31, 63, 123, 183]);
    // Each time from the first minute on: nobody passes the groups any more.
    expect(one.onFailure.mock.calls).toEqual(Array(3).fill([{ stage: "attest", cause: "host" }]));
    await vi.advanceTimersByTimeAsync(60_000);
    connections.at(-1)!.say("started");
    connections.at(-1)!.end();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connections).toHaveLength(11);
  });

  it("connects as soon as a host that was down answers again", async () => {
    const answers = vi.fn(async () => LINE);
    const { connections } = await started(answers);
    connections[0]!.end();
    for (let tries = 1; tries <= 5; tries++) {
      await vi.advanceTimersByTimeAsync(2 ** (tries - 1) * 1_000);
      connections[tries]!.end();
    }
    // It would now wait 32 s.
    answers.mockRejectedValue(new Error("down"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(connections).toHaveLength(6);
    answers.mockResolvedValue(LINE);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connections).toHaveLength(7);
  });

  it("waits quietly while the host still ends an earlier schedule, and reports one it refuses", async () => {
    const { connections, one, onConnection } = await started();
    connections[0]!.end();
    await vi.advanceTimersByTimeAsync(1_000);
    one.onFailure.mockClear();
    connections[1]!.say("busy");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(one.onFailure).not.toHaveBeenCalled();
    connections[2]!.say("refused");
    await vi.advanceTimersByTimeAsync(0);
    expect(one.onFailure.mock.calls).toEqual([[{ stage: "attest", cause: "refused" }]]);
    expect(onConnection).toHaveBeenLastCalledWith("refused", undefined);
    // One that says which group it does not run like this.
    await vi.advanceTimersByTimeAsync(2_000);
    connections[3]!.say("refused two");
    await vi.advanceTimersByTimeAsync(0);
    expect(one.onFailure).toHaveBeenLastCalledWith({ stage: "attest", cause: "refused" });
    expect(onConnection).toHaveBeenLastCalledWith("refused", "two");
  });

  it.each([
    ["no JSON", "applied"],
    ["another group", { event: "completed", group: "three" }],
    ["another event", { event: "finished", group: "one" }],
    ["another stage", { event: "failed", group: "one", stage: "elsewhere", cause: "host" }],
    ["another outcome", { event: "recovery", group: "one", outcome: "maybe" }],
  ])("hangs up on a line it does not know: %s", async (_, line) => {
    const { connections, say } = await started();
    say(line);
    expect(connections[0]!.told).toEqual(["kill"]);
  });

  it("tells the host of events only while it looks at its groups, and the relay whenever it stops", async () => {
    const { schedule, connections, reports, onEventToTurn } = scheduling(undefined, undefined, undefined, "told");
    const down = vi.fn();
    const ignore = schedule.wakes.onDown(down);
    const one = dispatch("p");
    schedule.pump("one", { dispatch: one, ...reports() });
    expect([schedule.wakes.has("p:catalog:v1"), schedule.wakes.has("q:catalog:v1")]).toEqual([true, false]);
    schedule.start();
    await vi.advanceTimersByTimeAsync(0);
    const first = connections[0]!;
    first.say("started");
    // It has not looked at any source yet, so the relay still stores the wakes.
    schedule.wakes.look("catalog");
    expect([schedule.wakes.isLooking(), schedule.wakes.isDown(), first.told]).toEqual([false, false, []]);
    first.say({ event: "looked", waitedMs: 0 });
    schedule.wakes.look("catalog");
    expect([schedule.wakes.isLooking(), first.told]).toEqual([true, ["look catalog"]]);

    schedule.wakes.expect("p:catalog:v1", "7", new Date(0).toISOString());
    await vi.advanceTimersByTimeAsync(40);
    const told = status("p");
    first.say({
      event: "status",
      group: "one",
      status: { ...told, subscriptions: told.subscriptions.map((member) => ({ ...member, lastGlobalPosition: "7" })) },
    });
    expect(onEventToTurn.mock.calls).toEqual([[{ wake: "told", durationMs: 40 }]]);

    first.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(down).toHaveBeenCalledTimes(1);
    expect([schedule.wakes.isLooking(), schedule.wakes.isDown()]).toEqual([false, true]);
    // Neither an attempt that the host still keeps waiting nor one that only started ends that.
    await vi.advanceTimersByTimeAsync(1_000);
    connections.at(-1)!.say("busy");
    await vi.advanceTimersByTimeAsync(1_000);
    connections.at(-1)!.say("started");
    expect([schedule.wakes.isDown(), down.mock.calls.length]).toEqual([true, 1]);
    connections.at(-1)!.say({ event: "looked", waitedMs: 0 });
    expect([schedule.wakes.isLooking(), schedule.wakes.isDown()]).toEqual([true, false]);

    // A pass that this worker asked for itself is not told of over the connection.
    schedule.wakes.expect("p:catalog:v1", "9", new Date(Date.now()).toISOString());
    const release = await schedule.hold("one")(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(30);
    const passed = {
      ...told,
      subscriptions: told.subscriptions.map((member) => ({ ...member, lastGlobalPosition: "9" })),
    };
    vi.spyOn(one.group, "getStatus").mockReturnValue(passed as never);
    release!();
    expect(onEventToTurn.mock.calls.slice(1)).toEqual([[{ wake: "told", durationMs: 30 }]]);
    // One that failed before it read them says nothing newer, and takes nothing back.
    vi.spyOn(one.group, "getStatus").mockReturnValue(told as never);
    (await schedule.hold("one")(new AbortController().signal))!();
    schedule.wakes.expect("p:catalog:v1", "9", new Date(Date.now()).toISOString());
    expect(onEventToTurn.mock.calls.length).toBe(3);

    ignore();
    connections.at(-1)!.end();
    await vi.advanceTimersByTimeAsync(0);
    expect([schedule.wakes.isDown(), down.mock.calls.length]).toEqual([true, 1]);
  });

  it("goes on when a report throws", async () => {
    const { connections, one, say } = await started();
    one.onStatus.mockImplementation(() => {
      throw new Error("telemetry");
    });
    say({ event: "status", group: "one", status: status("p") });
    expect(connections[0]!.told).toEqual([]);
  });

  it("knows which databases have not answered the host yet, and which never will", async () => {
    const { schedule, connections, onRefused, say } = await started();
    const refused = (contexts: string[], misconfigured: string[] = []) =>
      say({ event: "refused", contexts, misconfigured });
    expect(schedule.unverified()).toBeUndefined();
    refused(["ordering", "catalog"], ["catalog"]);
    // Its own reads are not known yet.
    expect(schedule.unverified()).toBeUndefined();
    say({ event: "unread", contexts: ["discovery"] });
    say({ event: "looked", waitedMs: 0 });
    expect(schedule.unverified()).toEqual({
      contexts: ["ordering", "catalog", "discovery"],
      misconfigured: ["catalog"],
    });
    expect(onRefused).toHaveBeenLastCalledWith(["ordering", "catalog"], ["catalog"]);
    refused(["ordering"]);
    refused(["ordering", "catalog"], ["ordering", "catalog"]);
    say({ event: "unread", contexts: [] });
    // Catalog's did once; that it refuses now holds back its groups, not the worker.
    expect(schedule.unverified()).toEqual({ contexts: ["ordering"], misconfigured: ["ordering"] });
    refused([]);
    const none = { contexts: [], misconfigured: [] };
    expect(schedule.unverified()).toEqual(none);
    connections[0]!.end();
    await vi.advanceTimersByTimeAsync(1_000);
    connections[1]!.say("started");
    connections[1]!.say({ event: "refused", contexts: ["catalog"], misconfigured: ["catalog"] });
    connections[1]!.say({ event: "unread", contexts: ["catalog"] });
    connections[1]!.say({ event: "looked", waitedMs: 0 });
    expect(schedule.unverified()).toEqual(none);
  });

  it("stops as a whole once the turn under way has ended", async () => {
    const { connections, pumps, dispatches, one, say } = await started();
    const stopped = [vi.fn(), vi.fn()] as const;
    void pumps[0].stop().then(stopped[0]);
    void pumps[1].stop().then(stopped[1]);
    await vi.advanceTimersByTimeAsync(0);
    expect(connections[0]!.told).toEqual(["stop", "stop"]);
    say({ event: "completed", group: "one" });
    expect(one.onPass.mock.calls).toEqual([["completed", expect.anything()]]);
    expect(stopped[0]).not.toHaveBeenCalled();
    connections[0]!.end();
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped[0]).toHaveBeenCalledWith(true);
    expect(stopped[1]).toHaveBeenCalledWith(true);
    for (const { stop } of dispatches) expect(stop).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(connections).toHaveLength(1);
    expect(one.onFailure).not.toHaveBeenCalled();
  });

  it("stops while it waits to connect again", async () => {
    const { schedule, connections } = await started();
    connections[0]!.end();
    await vi.advanceTimersByTimeAsync(0);
    await schedule.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connections).toHaveLength(1);
  });

  it("takes each group once, and none after it started", async () => {
    const { schedule, reports } = await started();
    expect(() => schedule.pump("three", { dispatch: dispatch("r"), ...reports() })).toThrow();
    const other = scheduling();
    other.schedule.pump("one", { dispatch: dispatch("p"), ...other.reports() });
    expect(() => other.schedule.pump("one", { dispatch: dispatch("p"), ...other.reports() })).toThrow();
  });

  it("defers whoever waits too long for a group's turn, but not one that gave up", async () => {
    const waiting: SchedulePort["hold"] = (_, __, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new ProjectionRequestNotRunError()));
      });
    const { schedule } = scheduling(waiting);
    const held = schedule.hold("one")(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await held).toBeUndefined();
    const caller = new AbortController();
    const given = expect(schedule.hold("one")(caller.signal)).rejects.toBeInstanceOf(ProjectionRequestNotRunError);
    caller.abort();
    await given;
  });
});

describe("the schedule's socket", () => {
  let cleanup: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const end of cleanup.splice(0).reverse()) await end();
    cleanup = [];
  });

  async function host(serve: (socket: net.Socket, line: string) => void) {
    const directory = await mkdtemp(join(tmpdir(), "schedule-"));
    const path =
      process.platform === "win32" ? `\\\\.\\pipe\\schedule-${process.pid}-${Date.now()}` : join(directory, "s.sock");
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.setEncoding("utf8");
      socket.on("error", () => {});
      let rest = "";
      socket.on("data", (chunk: string) => {
        const lines = (rest + chunk).split("\n");
        rest = lines.pop()!;
        for (const line of lines) serve(socket, line);
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    cleanup.push(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      await rm(directory, { recursive: true, force: true });
    });
    return createScheduleSocket(path);
  }
  const signal = () => AbortSignal.timeout(5_000);

  it("attests the same line as the host, and only a whole one", async () => {
    expect(scheduleHostFingerprint(fingerprintInput)).toBe(LINE);
    const apart = ["job-one", "job-two"];
    expect(scheduleHostFingerprint({ ...fingerprintInput, apart, deliveries: ["job-two"] })).toContain(
      " apart=job-one,job-two deliveries=job-two ",
    );
    expect(() => scheduleHostFingerprint({ ...fingerprintInput, apart, deliveries: ["job-three"] })).toThrow();
    expect(() => scheduleHostFingerprint({ ...fingerprintInput, ownerId: "worker 1" })).toThrow();
    expect(() => scheduleHostFingerprint({ ...fingerprintInput, apart: ["a,b"] })).toThrow();
    expect(() => scheduleHostFingerprint({ ...fingerprintInput, pools: {} })).toThrow();
    const port = await host((socket) => socket.end(LINE));
    expect(await port.attest(signal())).toBe(LINE);
  });

  it("holds a group until it lets go", async () => {
    const asked: string[] = [];
    let closed!: () => void;
    const released = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const port = await host((socket, line) => {
      asked.push(line);
      socket.once("close", closed);
      socket.write("held\n");
    });
    const release = await port.hold(LINE, "one", signal());
    expect(asked).toEqual([`schedule.hold one ${LINE.trimEnd()}`]);
    release!();
    await released;
  });

  it("tells a busy group from a host that did not answer", async () => {
    const answers = ["busy\n", "refused\n"];
    const port = await host((socket) => socket.end(answers.shift() ?? ""));
    expect(await port.hold(LINE, "one", signal())).toBeUndefined();
    for (let i = 0; i < 2; i++)
      await expect(port.hold(LINE, "one", signal())).rejects.toBeInstanceOf(ProjectionRequestNotRunError);
    await expect(port.hold(LINE, "one", AbortSignal.abort())).rejects.toBeInstanceOf(ProjectionRequestNotRunError);
  });

  it("lets go of a hold it no longer waits for", async () => {
    let closed!: () => void;
    const released = new Promise<void>((resolve) => {
      closed = resolve;
    });
    const caller = new AbortController();
    const port = await host((socket) => {
      socket.once("close", closed);
      caller.abort();
    });
    await expect(port.hold(LINE, "one", caller.signal)).rejects.toBeInstanceOf(ProjectionRequestNotRunError);
    await released;
  });

  it.each([
    ["schedule.run", "run"],
    ["jobs.run", "runJobs"],
  ] as const)("sends the lines of %s, reads line by line and asks to stop", async (verb, name) => {
    const asked: string[] = [];
    const port = await host((socket, line) => {
      asked.push(line);
      if (line === "last") {
        socket.write("star");
        setTimeout(() => socket.write('ted\n{"event":"looked"}\n'), 20);
      }
      if (line === "stop") socket.end('{"event":"done"}\n');
    });
    const read: string[] = [];
    let two!: () => void;
    const both = new Promise<void>((resolve) => {
      two = resolve;
    });
    const run = port[name](LINE, ["first", "last"], (line) => {
      if (read.push(line) === 2) two();
    });
    await both;
    run.stop();
    await run.ended;
    expect(asked).toEqual([`${verb} ${LINE.trimEnd()}`, "first", "last", "stop"]);
    expect(read).toEqual(["started", '{"event":"looked"}', '{"event":"done"}']);
  });

  it("ends when nothing listens", async () => {
    const port = createScheduleSocket(
      process.platform === "win32" ? "\\\\.\\pipe\\schedule-none" : join(tmpdir(), "schedule-none.sock"),
    );
    const onLine = vi.fn();
    await port.run(LINE, [], onLine).ended;
    expect(onLine).not.toHaveBeenCalled();
    await expect(port.hold(LINE, "one", signal())).rejects.toBeInstanceOf(ProjectionRequestNotRunError);
  });
});
