import { describe, expect, it, vi } from "vitest";
import net from "node:net";
import { Duplex } from "node:stream";
import type { ContextProjectionGroup } from "@chase-sets/bounded-context-runtime";
import {
  createGroupProjectionDispatch,
  createGroupProjectionSocket,
  groupHostFingerprint,
  ProjectionDispatchBusyError,
  type GroupBinding,
  type GroupProjectionPort,
  type HostDatabases,
  type ProjectionBinding,
} from "./worker";

const OWNER = "native-affected-line-" + "a".repeat(32);
const HOST_LINE = "fingerprint v1 build=abc target=platform-operations\n";

describe("multi-source group socket", () => {
  function socket(members = 2) {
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
    const port = createGroupProjectionSocket("/private/fixture.sock", "affected-line", members);
    return { connect, peer, writes, port };
  }
  async function answer(reply: string, call: (port: GroupProjectionPort) => Promise<unknown>) {
    const { connect, peer, writes, port } = socket();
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
    // A group has two to eight members.
    for (const members of [1, 9])
      expect(() => createGroupProjectionSocket("/p.sock", "affected-line", members)).toThrow();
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

  function fixture() {
    // `marker` null stands for a checkpoint with no recovery marker; otherwise the marker covers it.
    const state = members.map(() => ({
      position: 5n,
      head: 9n,
      owner: "old" as string,
      token: 1n,
      marker: undefined as null | undefined,
    }));
    const status = (i: number) => ({
      checkpointKey: members[i]!.checkpointKey,
      initialized: true,
      lastGlobalPosition: String(state[i]!.position),
      sourceHeadGlobalPosition: String(state[i]!.head),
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
      nativeHost: true,
      handlers: {},
      refreshStatus: async () => status(i),
    }));
    const group = {
      targetContextName: binding.targetContextName,
      projectionName: binding.projectionName,
      projectionRevision: 1,
      sourceContextNames: [...sources],
      subscriptionRunners: runners,
      targetPool: {
        query: async (_sql: string, params: string[]) => {
          const i = members.findIndex((m) => m.checkpointKey === params[0]);
          const s = state[i]!;
          return {
            rows: [
              {
                position: String(s.position),
                marker: s.marker === null ? null : String(s.position),
                owner: s.owner,
                token: String(s.token),
              },
            ],
          };
        },
      },
      refreshStatus: async () => ({ storedProjectionRevision: 1, revisionSyncToken: { activeGeneration: "1" } }),
      getStatus: () => ({ subscriptions: members.map((_, i) => status(i)) }),
    } as unknown as ContextProjectionGroup;
    const fingerprint = groupHostFingerprint({ ...host, binding });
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
        if (to !== s.position) Object.assign(s, { position: to, owner: OWNER, token: fence });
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
    const dispatch = createGroupProjectionDispatch({ projectionGroups: [group], binding, port, publish, host });
    return { state, group, fingerprint, apply, port, publish, dispatch };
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

  it("runs a member whose checkpoint never left 0 without a recovery marker, and refuses one past 0", async () => {
    const f = fixture();
    // The second member's source has no facts yet: its checkpoint is 0 with no marker.
    Object.assign(f.state[1]!, { position: 0n, head: 0n, marker: null });
    f.port.run.mockImplementationOnce(async () => f.apply([9n, undefined]));
    await expect(f.dispatch.pass()).resolves.toMatchObject({ kind: "applied", processed: 4 });
    // Past 0 a member's marker must cover its checkpoint.
    Object.assign(f.state[1]!, { position: 5n, head: 9n });
    await expect(f.dispatch.pass()).rejects.toThrow("handback");
    expect(f.port.run).toHaveBeenCalledTimes(1);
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
