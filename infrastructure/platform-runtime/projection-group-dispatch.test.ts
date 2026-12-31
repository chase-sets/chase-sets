import { describe, expect, it, vi } from "vitest";
import net from "node:net";
import { Duplex } from "node:stream";
import type { ContextProjectionGroup } from "@chase-sets/bounded-context-runtime";
import {
  createGroupProjectionDispatch,
  createGroupProjectionSocket,
  groupHostFingerprint,
  ProjectionDispatchBusyError,
  startProjectionDispatchPump,
  type GroupBinding,
  type GroupProjectionPort,
  type HostDatabases,
  type ProjectionBinding,
  type ScheduleHold,
} from "./worker";
import { projectionPassFailure } from "./projection-dispatch";
import { PROJECTION_HOST_UNAVAILABLE, ProjectionRequestNotRunError } from "./projection-socket";

const OWNER = "native-affected-line-" + "a".repeat(32);
const HOST_LINE = "fingerprint v1 build=abc target=platform-operations\n";

describe("multi-source group socket", () => {
  function socket(members = 2, budgets: readonly number[] = []) {
    const writes: string[] = [];
    const peer = new Duplex({
      allowHalfOpen: true,
      read() {},
      write(chunk: Buffer, _encoding, done) {
        writes.push(chunk.toString());
        done();
      },
    });
    const connect = vi.spyOn(net, "createConnection").mockReturnValue(peer as net.Socket);
    const port = createGroupProjectionSocket("/private/fixture.sock", "affected-line", members, budgets);
    return { connect, peer, writes, port };
  }
  async function answer(
    reply: string,
    call: (port: GroupProjectionPort) => Promise<unknown>,
    budgets: readonly number[] = [],
  ) {
    const { connect, peer, writes, port } = socket(2, budgets);
    try {
      const result = call(port);
      peer.push(reply);
      peer.push(null);
      return {
        writes,
        result: await result.then(
          (value) => ({ value }),
          (error: Error) => ({ error }),
        ),
      };
    } finally {
      connect.mockRestore();
    }
  }
  const signal = () => new AbortController().signal;

  it("names each member that ran in a pass, in member order", async () => {
    const ran = await answer(`applied ${OWNER} 7 2 40 3 12 0\n`, (port) => port.run(HOST_LINE, signal()));
    expect(ran.writes).toEqual(["affected-line.run " + HOST_LINE]);
    expect(ran.result).toEqual({
      value: {
        kind: "applied",
        ownerId: OWNER,
        fencingToken: 7n,
        members: [
          { checkpoint: 40n, processed: 3 },
          { checkpoint: 12n, processed: 0 },
        ],
      },
    });
    // A member after a blocked order, or deferred, is absent.
    const first = await answer(`applied ${OWNER} 7 1 40 3\n`, (port) => port.run(HOST_LINE, signal()));
    expect(first.result).toMatchObject({ value: { members: [{ checkpoint: 40n, processed: 3 }] } });
    // An event of one of them may wait for another projection.
    const waiting = await answer(`waiting ${OWNER} 7 2 40 0 12 3\n`, (port) => port.run(HOST_LINE, signal()));
    expect(waiting.result).toEqual({
      value: {
        kind: "applied",
        ownerId: OWNER,
        fencingToken: 7n,
        members: [
          { checkpoint: 40n, processed: 0 },
          { checkpoint: 12n, processed: 3 },
        ],
        waits: true,
      },
    });
    for (const call of [
      (port: GroupProjectionPort) => port.run(HOST_LINE, signal()),
      (port: GroupProjectionPort) => port.recover(HOST_LINE, signal()),
    ])
      expect((await answer("waiting\n", call)).result).toEqual({ value: { kind: "failed", waits: true } });
    for (const bad of [
      // More members than the group has, a count that disagrees with its receipts,
      // none, a page too many, more events than the checkpoint, another
      // projection's owner, and a single-subscription receipt.
      `applied ${OWNER} 7 3 1 0 2 0 3 0\n`,
      `applied ${OWNER} 7 2 40 3\n`,
      `applied ${OWNER} 7 0\n`,
      `applied ${OWNER} 7 1 400 101\n`,
      `applied ${OWNER} 7 1 3 4\n`,
      `applied native-search-${"a".repeat(32)} 7 1 40 3\n`,
      `applied ${OWNER} 7 40 3\n`,
    ]) {
      const { result } = await answer(bad, (port) => port.run(HOST_LINE, signal()));
      expect(result, bad).toMatchObject({
        error: expect.objectContaining({ message: expect.stringMatching("unavailable") }),
      });
    }
  });

  it("lets a cascading member report up to its budget of refreshes beyond its events", async () => {
    const run = (reply: string) => answer(reply, (port) => port.run(HOST_LINE, signal()), [0, 100]);
    // The second member's page plus its budget, and more refreshes than events behind its checkpoint.
    expect((await run(`applied ${OWNER} 7 2 40 3 150 200\n`)).result).toMatchObject({
      value: {
        members: [
          { checkpoint: 40n, processed: 3 },
          { checkpoint: 150n, processed: 200 },
        ],
      },
    });
    for (const bad of [
      // Beyond a page plus the budget, beyond the checkpoint plus the budget, and a page too many on the member
      // without one.
      `applied ${OWNER} 7 2 40 3 150 201\n`,
      `applied ${OWNER} 7 2 40 3 5 106\n`,
      `applied ${OWNER} 7 1 400 101\n`,
    ]) {
      const { result } = await run(bad);
      expect(result, bad).toMatchObject({
        error: expect.objectContaining({ message: expect.stringMatching("unavailable") }),
      });
    }
    // One budget for each member, or none, each from 0 to 899.
    for (const budgets of [[100], [0, 0, 0], [0, -1], [0, 900], [0, 1.5]])
      expect(() => createGroupProjectionSocket("/p.sock", "affected-line", 2, budgets)).toThrow();
  });

  it("parses each recovery step and names its member on a retry", async () => {
    for (const [reply, expected] of [
      [`recovery ${OWNER} 9 current\n`, { step: "current" }],
      [`recovery ${OWNER} 9 reset\n`, { step: "reset" }],
      [
        `recovery ${OWNER} 9 replayed 2 40 3 12 1\n`,
        {
          step: "replayed",
          members: [
            { checkpoint: 40n, processed: 3 },
            { checkpoint: 12n, processed: 1 },
          ],
        },
      ],
      [
        `recovery ${OWNER} 9 completed 2 40 12\n`,
        { step: "completed", members: [{ checkpoint: 40n }, { checkpoint: 12n }] },
      ],
    ] as const) {
      const { writes, result } = await answer(reply, (port) => port.recover(HOST_LINE, signal(), "rebuild"));
      expect(writes).toEqual(["affected-line.rebuild " + HOST_LINE]);
      expect(result).toEqual({ value: { kind: "recovery", ownerId: OWNER, fencingToken: 9n, ...expected } });
    }
    const retried = await answer(`retry ${OWNER} 9 2 2 resolved\n`, (port) =>
      port.retry(HOST_LINE, signal(), 1, "order-1"),
    );
    expect(retried.writes).toEqual([`affected-line.retry 1 ${Buffer.from("order-1").toString("hex")} ${HOST_LINE}`]);
    expect(retried.result).toMatchObject({ value: { kind: "retry", state: "resolved" } });
    // A member the group does not have is refused before connecting.
    const { connect, port } = socket();
    try {
      await expect(port.retry(HOST_LINE, signal(), 2, "order-1")).rejects.toThrow("unavailable");
      expect(connect).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
    }
    // A group has two to nine members, as the native runner takes.
    for (const members of [1, 10])
      expect(() => createGroupProjectionSocket("/p.sock", "affected-line", members)).toThrow();
  });

  it("reads the longest reply of a group of nine", async () => {
    const position = "9223372036854775807";
    const owner = `native-${"n".repeat(16)}-${"a".repeat(32)}`;
    const read = async (reply: string, call: (port: GroupProjectionPort) => Promise<unknown>) => {
      const peer = new Duplex({ allowHalfOpen: true, read() {}, write: (_chunk, _encoding, done) => done() });
      const connect = vi.spyOn(net, "createConnection").mockReturnValue(peer as net.Socket);
      try {
        const result = call(createGroupProjectionSocket("/private/fixture.sock", "n".repeat(16), 9));
        peer.push(reply);
        peer.push(null);
        return await result;
      } finally {
        connect.mockRestore();
      }
    };
    const checkpoint = BigInt(position);
    const nine = <T>(value: T) => Array.from({ length: 9 }, () => value);
    expect(
      await read(`applied ${owner} ${position} 9${` ${position} 100`.repeat(9)}\n`, (port) =>
        port.run(HOST_LINE, signal()),
      ),
    ).toMatchObject({ kind: "applied", members: nine({ checkpoint, processed: 100 }) });
    expect(
      await read(`recovery ${owner} ${position} replayed 9${` ${position} 999999999`.repeat(9)}\n`, (port) =>
        port.recover(HOST_LINE, signal()),
      ),
    ).toMatchObject({ step: "replayed", members: nine({ checkpoint, processed: 999_999_999 }) });
    expect(
      await read(`recovery ${owner} ${position} completed 9${` ${position}`.repeat(9)}\n`, (port) =>
        port.recover(HOST_LINE, signal()),
      ),
    ).toMatchObject({ step: "completed", members: nine({ checkpoint }) });
  });
});

describe("multi-source group dispatch", () => {
  const sources = ["ordering", "payments"] as const;
  const member = (source: (typeof sources)[number], order: number): ProjectionBinding => ({
    targetContextName: "platform-operations",
    projectionName: "support-affected-line-amount-projection",
    projectionRevision: 1,
    subscriptionName: "support.affected-line-amount-projection",
    sourceContextName: source,
    subscriptionVersion: 1,
    checkpointKey: `support-affected-line-amount-projection:${source}:v1`,
    order,
    eventTypes: [`${source}.fixture-happened`],
  });
  const members = [member("ordering", 71), member("payments", 72)];
  const binding: GroupBinding = {
    targetContextName: "platform-operations",
    projectionName: "support-affected-line-amount-projection",
    projectionRevision: 1,
    members,
  };
  const database = (name: string) => ({
    database: name.replace("-", "_"),
    schema: "public",
    role: "r",
    server: "db:5432",
  });
  const host = {
    build: "test",
    databases: {
      discovery: database("discovery"),
      control: database("control"),
      ordering: database("ordering"),
      payments: database("payments"),
      "platform-operations": database("platform-operations"),
    } as HostDatabases,
  };

  it("attests the contexts a group's handlers read after its target, and refuses one it cannot name once", () => {
    const f = fixture();
    const databases = { ...host.databases, marketplace: database("marketplace") } as HostDatabases;
    const read = (furtherContextNames: readonly string[], given = databases) =>
      groupHostFingerprint({ ...host, databases: given, binding: { ...binding, furtherContextNames } });
    expect(read([])).toBe(f.fingerprint);
    expect(read(["marketplace"])).toBe(
      f.fingerprint.replace(" control=", " marketplace=marketplace.public.r@db:5432 control="),
    );
    // One that is a member's source is attested once, as that source, whatever is read beside it.
    expect(read(["ordering"])).toBe(f.fingerprint);
    expect(read(["payments", "marketplace", "ordering"])).toBe(read(["marketplace"]));
    // Not the target, one every host binds, one named twice, or one the worker did not configure.
    for (const names of [
      ["platform-operations"],
      ["discovery"],
      ["control"],
      ["marketplace", "marketplace"],
      ["ordering", "ordering"],
      ["catalog"],
      ["Marketplace"],
    ])
      expect(() => read(names), names.join()).toThrow("unavailable");
    expect(() => read(["marketplace"], host.databases)).toThrow("unavailable");
  });

  it("attests a group that is a reaction as one, and dispatches it only when the worker's group is one too", () => {
    const f = fixture();
    const reaction: GroupBinding = { ...binding, handlerKind: "reaction" };
    const fingerprint = groupHostFingerprint({ ...host, binding: reaction });
    expect(fingerprint).toBe(
      f.fingerprint.replace(
        " events=payments.fixture-happened ",
        " events=payments.fixture-happened handler=reaction ",
      ),
    );
    const make = (b: GroupBinding, group: "projection" | "reaction", runners: readonly ("projection" | "reaction")[]) =>
      createGroupProjectionDispatch({
        projectionGroups: [
          {
            ...f.group,
            handlerKind: group,
            subscriptionRunners: f.group.subscriptionRunners.map((runner, i) => ({
              ...runner,
              handlerKind: runners[i],
            })),
          } as ContextProjectionGroup,
        ],
        binding: b,
        port: f.port,
        publish: f.publish,
        host,
      });
    expect(make(reaction, "reaction", ["reaction", "reaction"]).fingerprint).toBe(fingerprint);
    expect(make(binding, "projection", ["projection", "projection"]).fingerprint).toBe(f.fingerprint);
    for (const [b, group, runners] of [
      [reaction, "projection", ["reaction", "reaction"]],
      [reaction, "reaction", ["reaction", "projection"]],
      [reaction, "projection", ["projection", "projection"]],
      [binding, "reaction", ["reaction", "reaction"]],
      [binding, "projection", ["projection", "reaction"]],
    ] as const)
      expect(() => make(b, group, runners)).toThrow("handback");
  });

  // The binding whose second member cascades by `budget`.
  const cascading = (budget: number): GroupBinding => ({
    ...binding,
    members: [members[0]!, { ...members[1]!, cascadeBudget: budget }],
  });

  // With `budget`, the second member's subscription cascades by it, and so does its binding.
  function fixture(budget?: number, hold?: ScheduleHold) {
    const bound = budget === undefined ? binding : cascading(budget);
    // `marker` null stands for a checkpoint with no recovery marker; otherwise the marker covers it.
    // `saved` false stands for one that no pass has saved yet.
    const state = members.map(() => ({
      position: 5n,
      head: 9n,
      owner: "old" as string,
      token: 1n,
      marker: undefined as null | undefined,
      saved: true,
    }));
    const markerRestores: unknown[] = [];
    const status = (i: number) => ({
      checkpointKey: members[i]!.checkpointKey,
      initialized: state[i]!.saved,
      lastGlobalPosition: String(state[i]!.position),
      sourceHeadGlobalPosition: String(state[i]!.head),
      blockedStreamCount: 0,
      poisonEventCount: 0,
    });
    const runners = members.map((m, i) => ({
      handlerKind: "projection" as const,
      targetContextName: m.targetContextName,
      projectionName: m.projectionName,
      subscriptionName: m.subscriptionName,
      sourceContextName: m.sourceContextName,
      subscriptionVersion: m.subscriptionVersion,
      checkpointKey: m.checkpointKey,
      order: m.order,
      eventTypes: [...m.eventTypes],
      ...(i === 1 && budget !== undefined ? { projectionCascadeChunkSize: budget } : {}),
      nativeHost: true,
      handlers: {},
      refreshStatus: async () => status(i),
    }));
    const query = vi.fn(async (_sql: string, params: string[]) => {
      const i = members.findIndex((m) => m.checkpointKey === params[0]);
      const s = state[i]!;
      return {
        rows: [
          {
            position: s.saved ? String(s.position) : null,
            marker: s.marker === null ? null : String(s.position),
            owner: s.owner,
            token: s.saved ? String(s.token) : null,
          },
        ],
      };
    });
    const group = {
      targetContextName: binding.targetContextName,
      projectionName: binding.projectionName,
      projectionRevision: 1,
      sourceContextNames: [...sources],
      subscriptionRunners: runners,
      targetPool: {
        query,
        // Only restoring a lost zero marker opens a transaction here.
        connect: async () => ({
          query: async (sql: string, params?: readonly unknown[]) => {
            if (sql.startsWith("INSERT INTO event_projection_recovery_markers")) {
              markerRestores.push(params?.[0]);
              const s = state[members.findIndex((m) => m.checkpointKey === params?.[0])]!;
              if (s.position === 0n) s.marker = undefined;
            }
            return { rows: [] };
          },
          release: () => {},
        }),
      },
      refreshStatus: async () => ({ storedProjectionRevision: 1, revisionSyncToken: { activeGeneration: "1" } }),
      getStatus: () => ({ subscriptions: members.map((_, i) => status(i)) }),
    } as unknown as ContextProjectionGroup;
    const fingerprint = groupHostFingerprint({ ...host, binding: bound });
    // The host applies each listed member: its checkpoint moves to `to` under the
    // reply's owner and fence.
    let fence = 1n;
    const apply = (moves: readonly (bigint | undefined)[]) => {
      fence += 1n;
      const ran: { checkpoint: bigint; processed: number }[] = [];
      for (const [i, to] of moves.entries()) {
        if (to === undefined) continue;
        const s = state[i]!;
        const processed = Number(to - s.position);
        if (to !== s.position || !s.saved)
          Object.assign(s, { position: to, owner: OWNER, token: fence, marker: undefined, saved: true });
        ran.push({ checkpoint: to, processed });
      }
      return { kind: "applied" as const, ownerId: OWNER, fencingToken: fence, members: ran };
    };
    const port = {
      members: 2,
      probe: vi.fn(async () => {}),
      attest: vi.fn(async () => fingerprint),
      run: vi.fn<GroupProjectionPort["run"]>(async () => apply([9n, 9n])),
      recover: vi.fn<GroupProjectionPort["recover"]>(async () => ({ kind: "contended" as const })),
      retry: vi.fn<GroupProjectionPort["retry"]>(async () => ({ kind: "contended" as const })),
    };
    const publish = vi.fn(async () => true);
    const dispatch = createGroupProjectionDispatch({
      projectionGroups: [group],
      binding: bound,
      port,
      publish,
      host,
      ...(hold ? { hold } : {}),
    });
    return { state, markerRestores, group, query, fingerprint, apply, port, publish, dispatch };
  }

  it("attests the group's line and refuses a binding that is not the worker's own", () => {
    const f = fixture();
    expect(f.dispatch.fingerprint).toBe(f.fingerprint);
    expect(f.dispatch.recoversNatively).toBe(true);
    const make = (b: GroupBinding, members = 2) =>
      createGroupProjectionDispatch({
        projectionGroups: [f.group],
        binding: b,
        port: { ...f.port, members },
        publish: f.publish,
        host,
      });
    expect(() => make(binding, 3)).toThrow("handback");
    expect(() => make({ ...binding, members: [...members].reverse() })).toThrow("handback");
    expect(() => make({ ...binding, members: [members[0]!, { ...members[1]!, order: 70 }] })).toThrow("handback");
    expect(() =>
      make({ ...binding, members: [members[0]!, { ...members[1]!, eventTypes: ["payments.other"] }] }),
    ).toThrow("handback");
  });

  it("applies every member that ran, sums their events and reports the member a wake names", async () => {
    const f = fixture();
    const pass = await f.dispatch.pass({
      requiredPosition: 9n,
      checkpointKey: members[1]!.checkpointKey,
    });
    expect(pass.kind).toBe("applied");
    expect(pass.processed).toBe(8);
    expect(pass.after.position).toBe(9n);
    expect(pass.after.members.map((m) => m.position)).toEqual([9n, 9n]);
    expect(f.publish).toHaveBeenCalledWith(expect.objectContaining({ ownerId: OWNER, processed: 8 }));
    // The named member is already there: no further host call.
    const again = await f.dispatch.pass({ requiredPosition: 9n, checkpointKey: members[1]!.checkpointKey });
    expect(again.kind).toBe("satisfied");
    expect(f.port.run).toHaveBeenCalledTimes(1);
    // A checkpoint that is not one of the group's members is refused.
    await expect(f.dispatch.pass({ checkpointKey: "other:ordering:v1" })).rejects.toThrow("handback");
  });

  it("tells what the host reads of a caught-up group, and for how long it may go without a pass", async () => {
    const f = fixture();
    expect(await f.dispatch.pass()).not.toHaveProperty("rest");
    expect(await f.dispatch.pass()).toMatchObject({
      kind: "satisfied",
      rest: {
        lines: [
          "group platform-operations support-affected-line-amount-projection 1 active 1 -",
          "head ordering 9",
          `member platform-operations ${members[0]!.checkpointKey} 9 9 2 0 0`,
          "head payments 9",
          `member platform-operations ${members[1]!.checkpointKey} 9 9 2 0 0`,
        ],
      },
    });
    // A wake's pass stops at the position it names, past which the group may be behind.
    expect(await f.dispatch.pass({ requiredPosition: 9n })).not.toHaveProperty("rest");
  });

  it("explains a failed pass by its step and a fixed cause, never the error's text", async () => {
    const database = (code: unknown) => Object.assign(new Error("Key (email)=(a@b.example) exists"), { code });
    for (const [arrange, expected] of [
      [(f) => f.port.attest.mockResolvedValueOnce("other"), { stage: "attest", cause: "refused" }],
      [
        (f) => f.port.attest.mockRejectedValueOnce(new Error(PROJECTION_HOST_UNAVAILABLE)),
        { stage: "attest", cause: "host" },
      ],
      [
        (f) => f.query.mockRejectedValueOnce(new Error("timeout exceeded when trying to connect")),
        { stage: "before", cause: "connect" },
      ],
      [(f) => f.query.mockRejectedValueOnce(database("57014")), { stage: "before", cause: "database", code: "57014" }],
      [
        (f) => f.query.mockRejectedValueOnce(database("ECONNRESET")),
        { stage: "before", cause: "database", code: "ECONNRESET" },
      ],
      // A code that is not one is left out, as its text is.
      [(f) => f.query.mockRejectedValueOnce(database("a@b.example")), { stage: "before", cause: "error" }],
      [(f) => f.port.run.mockResolvedValueOnce({ kind: "failed" }), { stage: "run", cause: "refused" }],
      [(f) => f.port.run.mockResolvedValueOnce({ kind: "failed", overran: true }), { stage: "run", cause: "overrun" }],
      [(f) => f.port.run.mockResolvedValueOnce({ kind: "failed", waits: true }), { stage: "run", cause: "waiting" }],
      [(f) => f.port.run.mockRejectedValueOnce(new ProjectionRequestNotRunError()), { stage: "run", cause: "not-run" }],
      [
        (f) =>
          f.port.run.mockImplementationOnce(async () => {
            f.query.mockRejectedValueOnce(database("08006"));
            return f.apply([9n, 9n]);
          }),
        { stage: "after", cause: "database", code: "08006" },
      ],
      [
        (f) => f.port.run.mockImplementationOnce(async () => ({ ...f.apply([9n, 9n]), fencingToken: 0n })),
        { stage: "confirm", cause: "refused" },
      ],
      [(f) => f.publish.mockResolvedValueOnce(false), { stage: "confirm", cause: "refused" }],
    ] as readonly (readonly [(f: ReturnType<typeof fixture>) => unknown, object])[]) {
      const f = fixture();
      arrange(f);
      const error = await f.dispatch.pass().then(
        () => undefined,
        (failure: unknown) => failure,
      );
      expect(projectionPassFailure(error)).toEqual(expected);
    }
  });

  it("confirms and publishes a pass in which one member waits, and says that it does", async () => {
    const f = fixture();
    f.port.run.mockImplementationOnce(async () => ({ ...f.apply([5n, 8n]), waits: true }));
    const pass = await f.dispatch.pass();
    expect(pass).toMatchObject({ kind: "applied", processed: 3, waits: true });
    expect(pass.after.members.map((m) => m.position)).toEqual([5n, 8n]);
    expect(f.publish).toHaveBeenCalledWith(expect.objectContaining({ processed: 3 }));
    expect(await f.dispatch.pass()).toMatchObject({ kind: "applied", processed: 5, waits: false });
    // Its receipts are held to the same rules.
    const other = fixture();
    other.port.run.mockImplementationOnce(async () => ({ ...other.apply([5n, 8n]), waits: true, fencingToken: 1n }));
    await expect(other.dispatch.pass()).rejects.toThrow("handback");
  });

  it("goes on with the other members while one waits, and asks every few polls once they are level", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      const f = fixture();
      let to = 5n;
      let head = 8n;
      const passes: number[] = [];
      f.port.run.mockImplementation(async () => {
        passes.push(Math.floor(Date.now() / 1_000));
        if (to < head) to += 1n;
        return { ...f.apply([5n, to]), waits: true };
      });
      const ready: unknown[] = [];
      const failures: unknown[] = [];
      const steps: string[] = [];
      const pump = startProjectionDispatchPump({
        dispatch: f.dispatch,
        workSignalStore: {
          recordCheckpointReady: async (recorded: Readonly<{ checkpointKey: string; readyPosition: unknown }>) => {
            ready.push([recorded.checkpointKey, recorded.readyPosition]);
          },
        } as unknown as Parameters<typeof startProjectionDispatchPump>[0]["workSignalStore"],
        pollIntervalMs: 1000,
        onFailure: (failure) => failures.push(failure),
        onPass: (step) => steps.push(step),
      });
      await vi.advanceTimersByTimeAsync(23_000);
      expect(passes).toEqual([0, 0, 0, 0, 1, 3, 7, 12, 17, 22]);
      expect(ready).toEqual(["6", "7", "8"].map((position) => [members[1]!.checkpointKey, position]));
      expect(failures).toEqual(passes.slice(3).map(() => ({ stage: "run", cause: "waiting" })));
      expect(steps).toEqual(passes.map((_, i) => (i < 3 ? "completed" : "failed")));
      // One more event of another member has the pace start over.
      passes.length = 0;
      failures.length = 0;
      head = 9n;
      await vi.advanceTimersByTimeAsync(12_000);
      expect(passes).toEqual([27, 27, 28, 30, 34]);
      f.port.run.mockImplementation(async () => f.apply([9n, 9n]));
      await vi.advanceTimersByTimeAsync(5_000);
      await pump.stop();
      expect(steps.at(-1)).toBe("completed");
      expect(failures).toHaveLength(passes.length - 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the deadline when a pass runs out of time", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.query.mockReturnValueOnce(new Promise(() => {}));
      const failed = f.dispatch.pass().catch((failure: unknown) => failure);
      await vi.advanceTimersByTimeAsync(165_000);
      expect(projectionPassFailure(await failed)).toEqual({ stage: "before", cause: "deadline" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the host's schedule off the group for each pass and each exclusive step, and lets go", async () => {
    const release = vi.fn();
    const hold = vi.fn<ScheduleHold>(async () => release);
    const f = fixture(undefined, hold);
    f.port.run.mockImplementationOnce(async () => {
      expect(release).not.toHaveBeenCalled();
      return f.apply([9n, 9n]);
    });
    expect((await f.dispatch.pass()).kind).toBe("applied");
    expect(release).toHaveBeenCalledTimes(1);
    // A failure lets go too.
    f.port.run.mockRejectedValueOnce(new Error("lost"));
    f.state[0]!.head = 10n;
    await expect(f.dispatch.pass()).rejects.toThrow();
    expect(release).toHaveBeenCalledTimes(2);
    // Every step of one operation runs under one hold.
    await f.dispatch.exclusive(async () => {
      expect(release).toHaveBeenCalledTimes(2);
      await f.dispatch.retryStep(new AbortController().signal, "order-1", members[1]!.checkpointKey);
      await f.dispatch.retryStep(new AbortController().signal, "order-1", members[1]!.checkpointKey);
    });
    expect(hold).toHaveBeenCalledTimes(3);
    expect(release).toHaveBeenCalledTimes(3);
    // One it cannot have defers whoever asked, and the host is not asked.
    hold.mockResolvedValue(undefined);
    f.port.run.mockClear();
    await expect(f.dispatch.pass()).rejects.toBeInstanceOf(ProjectionDispatchBusyError);
    await expect(f.dispatch.exclusive(async () => {})).rejects.toBeInstanceOf(ProjectionDispatchBusyError);
    expect(f.port.run).not.toHaveBeenCalled();
  });

  it("measures a pass from when the schedule let go of the group", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(undefined, () => new Promise((resolve) => setTimeout(() => resolve(() => {}), 60_000)));
      f.query.mockReturnValueOnce(new Promise(() => {}));
      const failed = vi.fn();
      void f.dispatch.pass().catch(failed);
      await vi.advanceTimersByTimeAsync(224_000);
      expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(projectionPassFailure(failed.mock.calls[0]![0])).toEqual({ stage: "before", cause: "deadline" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("binds a cascading member at its subscription's chunk size and accepts up to that many refreshes", async () => {
    const f = fixture(10);
    // The budget is the worker's own setting: the host's line does not carry it.
    expect(f.fingerprint).toBe(fixture().fingerprint);
    // The second member applied its 4 events and 10 refreshes for the event it stopped at.
    f.port.run.mockImplementationOnce(async () => {
      const reply = f.apply([9n, 9n]);
      return { ...reply, members: [reply.members[0]!, { checkpoint: 9n, processed: 14 }] };
    });
    await expect(f.dispatch.pass()).resolves.toMatchObject({ kind: "applied", processed: 18 });
    // One refresh more than its budget is refused.
    for (const s of f.state) s.head = 12n;
    f.port.run.mockImplementationOnce(async () => {
      const reply = f.apply([12n, 12n]);
      return { ...reply, members: [reply.members[0]!, { checkpoint: 12n, processed: 14 }] };
    });
    await expect(f.dispatch.pass()).rejects.toThrow("handback");
    // A budget other than the member's chunk size, on a member that does not cascade, or missing is refused, and
    // the host's line refuses a budget outside 1 to 899.
    const make = (b: GroupBinding, group = f.group) =>
      createGroupProjectionDispatch({ projectionGroups: [group], binding: b, port: f.port, publish: f.publish, host });
    for (const b of [
      binding,
      cascading(11),
      {
        ...binding,
        members: [
          { ...members[0]!, cascadeBudget: 10 },
          { ...members[1]!, cascadeBudget: 10 },
        ],
      },
    ])
      expect(() => make(b)).toThrow("handback");
    expect(() => make(cascading(10), fixture().group)).toThrow("handback");
    for (const budget of [0, 900, 1.5])
      expect(() => groupHostFingerprint({ ...host, binding: cascading(budget) })).toThrow();
  });

  it("runs a member whose checkpoint never left 0 without a recovery marker, and refuses one past 0", async () => {
    const f = fixture();
    // The second member's source has no facts yet: its checkpoint is 0 with no marker.
    Object.assign(f.state[1]!, { position: 0n, head: 0n, marker: null });
    f.port.run.mockImplementationOnce(async () => f.apply([9n, undefined]));
    await expect(f.dispatch.pass()).resolves.toMatchObject({ kind: "applied", processed: 4 });
    // Freshness reads join the marker, so the pass restores that member's and no other.
    expect(f.markerRestores).toEqual([members[1]!.checkpointKey]);
    // Past 0 a member's marker must cover its checkpoint.
    Object.assign(f.state[1]!, { position: 5n, head: 9n, marker: null });
    await expect(f.dispatch.pass()).rejects.toThrow("handback");
    expect(f.port.run).toHaveBeenCalledTimes(1);
    expect(f.markerRestores).toHaveLength(1);
  });

  it("starts a member that has no checkpoint yet at its first event, and refuses one that lost it", async () => {
    const f = fixture();
    // Its version was raised, so no pass has saved the new checkpoint.
    Object.assign(f.state[1]!, { position: 0n, head: 3n, marker: null, saved: false });
    f.port.run.mockImplementationOnce(async () => f.apply([9n, undefined]));
    await expect(f.dispatch.pass()).resolves.toMatchObject({ kind: "applied", processed: 4 });
    expect(f.markerRestores).toEqual([members[1]!.checkpointKey]);
    f.port.run.mockImplementationOnce(async () => f.apply([9n, 3n]));
    await expect(f.dispatch.pass()).resolves.toMatchObject({ kind: "applied", processed: 3 });
    expect(f.markerRestores).toHaveLength(1);
    await expect(f.dispatch.pass()).resolves.toMatchObject({ kind: "satisfied" });

    Object.assign(f.state[1]!, { position: 0n, saved: false });
    await expect(f.dispatch.pass()).rejects.toThrow("handback");
    expect(f.port.run).toHaveBeenCalledTimes(2);

    // Also one that had not moved from 0, when it goes missing during a pass.
    const g = fixture();
    Object.assign(g.state[1]!, { position: 0n, head: 0n });
    g.port.run.mockImplementationOnce(async () => {
      const reply = g.apply([9n, 0n]);
      g.state[1]!.saved = false;
      return reply;
    });
    await expect(g.dispatch.pass()).rejects.toThrow("handback");
  });

  it("accepts a member the host did not run only if it has not moved", async () => {
    const f = fixture();
    f.port.run.mockImplementationOnce(async () => f.apply([9n, undefined]));
    await expect(f.dispatch.pass()).resolves.toMatchObject({ kind: "applied", processed: 4 });
    // The host omits the second member yet its checkpoint moved.
    f.state[0]!.head = 12n;
    f.port.run.mockImplementationOnce(async () => {
      const reply = f.apply([12n, undefined]);
      Object.assign(f.state[1]!, { position: 9n, owner: OWNER, token: reply.fencingToken });
      return reply;
    });
    await expect(f.dispatch.pass()).rejects.toThrow("handback");
  });

  it("refuses a fence at or below a member's writer, a misreported checkpoint and a foreign writer", async () => {
    for (const tamper of [
      // The fence does not outrank the second member's durable writer.
      (f: ReturnType<typeof fixture>) => {
        f.state[1]!.token = 50n;
      },
      // The host reports a checkpoint the member did not reach.
      (f: ReturnType<typeof fixture>) =>
        f.port.run.mockImplementationOnce(async () => {
          const reply = f.apply([9n, 9n]);
          return { ...reply, members: [reply.members[0]!, { checkpoint: 8n, processed: 3 }] };
        }),
      // A member moved under another writer.
      (f: ReturnType<typeof fixture>) =>
        f.port.run.mockImplementationOnce(async () => {
          const reply = f.apply([9n, 9n]);
          f.state[1]!.owner = "native-affected-line-" + "b".repeat(32);
          return reply;
        }),
    ]) {
      const f = fixture();
      tamper(f);
      await expect(f.dispatch.pass()).rejects.toThrow("handback");
      expect(f.publish).not.toHaveBeenCalled();
    }
  });

  it("retries a blocked stream on the member whose checkpoint names it, only while exclusive", async () => {
    const f = fixture();
    await expect(
      f.dispatch.retryStep(new AbortController().signal, "order-1", members[1]!.checkpointKey),
    ).rejects.toBeInstanceOf(ProjectionDispatchBusyError);
    f.port.retry.mockResolvedValueOnce({
      kind: "retry",
      ownerId: OWNER,
      fencingToken: 5n,
      inspected: 1,
      applied: 1,
      state: "resolved",
    });
    await expect(
      f.dispatch.exclusive(() =>
        f.dispatch.retryStep(new AbortController().signal, "order-1", members[1]!.checkpointKey),
      ),
    ).resolves.toMatchObject({ kind: "retry", state: "resolved" });
    expect(f.port.retry).toHaveBeenCalledWith(f.fingerprint, expect.anything(), 1, "order-1");
    // Without a member's checkpoint the retry is refused before reaching the host.
    await expect(
      f.dispatch.exclusive(() => f.dispatch.retryStep(new AbortController().signal, "order-1")),
    ).rejects.toThrow("handback");
    expect(f.port.retry).toHaveBeenCalledTimes(1);
  });
});
