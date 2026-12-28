import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { restingLines } from "./projection-idle-check";
import { createIdleSocket, createProjectionIdleCheck, idleHostFingerprint, type IdlePort } from "./worker";

const POOLER = "pooler:25061";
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
  payments: named("payments"),
  "platform-operations": named("platform_operations"),
};
const pools = {
  "platform-operations": { server: POOLER, pool: "platform-operations-runtime" },
  ordering: { server: POOLER, pool: "ordering_runtime" },
  catalog: { server: POOLER, pool: "catalog-runtime" },
  payments: { server: POOLER, pool: "payments-runtime" },
  discovery: { server: POOLER, pool: "discovery-runtime" },
};
// Byte for byte the line the native host attests for these bindings (its idle check test).
const LINE =
  "fingerprint v1 build=build-1 check=idle " +
  "catalog=catalog_db.catalog.catalog_role@pooler:25061/catalog-runtime " +
  "discovery=discovery_db.discovery.discovery_role@pooler:25061/discovery-runtime " +
  "ordering=ordering_db.ordering.ordering_role@pooler:25061/ordering_runtime " +
  "payments=payments_db.payments.payments_role@pooler:25061/payments-runtime " +
  "platform-operations=platform_operations_db.platform_operations.platform_operations_role@pooler:25061/platform-operations-runtime\n";

const group = { targetContextName: "discovery", projectionName: "p", projectionRevision: 1 };
const member = {
  sourceContextName: "catalog",
  checkpointKey: "p:catalog:v1",
  position: "7",
  token: "3",
  blockedStreams: 0,
  poisonEvents: 0,
};
const REST = { lines: restingLines(group, "1", [member]), forMs: 300_000 };
const restingExcept = (at: number, line: string) => REST.lines.map((resting, index) => (index === at ? line : resting));

describe("a resting group's lines", () => {
  it("are those the native host answers of it", () => {
    expect(REST.lines).toEqual([
      "group discovery p 1 active 1 -",
      "head catalog 7",
      "member discovery p:catalog:v1 7 7 3 0 0",
    ]);
  });
  it("cover each source of the group, a checkpoint no fenced writer wrote and the streams that wait", () => {
    expect(
      restingLines({ ...group, projectionRevision: 2 }, "5", [
        { ...member, position: "0", token: null },
        {
          ...member,
          sourceContextName: "ordering",
          checkpointKey: "p:ordering:v1",
          blockedStreams: 1,
          poisonEvents: 2,
        },
      ]),
    ).toEqual([
      "group discovery p 2 active 5 -",
      "head catalog 0",
      "member discovery p:catalog:v1 0 0 - 0 0",
      "head ordering 7",
      "member discovery p:ordering:v1 7 7 3 1 2",
    ]);
  });
});

describe("the idle check", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  function idle(answer: IdlePort["check"] = async () => REST.lines) {
    vi.useFakeTimers({ now: 0 });
    const check = vi.fn(answer);
    const onUnread = vi.fn();
    const idle = createProjectionIdleCheck({
      port: { attest: async () => LINE, check },
      fingerprint: LINE,
      onUnread,
      now: () => Date.now(),
    });
    return { idle, check, onUnread };
  }

  it("asks once a second for every group together", async () => {
    const { idle: subject, check } = idle();
    const settled: number[] = [];
    const ask = () => subject.unchanged(REST).then((same) => settled.push(same ? Date.now() : -1));
    void ask();
    void ask();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toEqual([0, 0]);
    void ask();
    await vi.advanceTimersByTimeAsync(400);
    void ask();
    await vi.advanceTimersByTimeAsync(599);
    expect(settled).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toEqual([0, 0, 1_000, 1_000]);
    expect(check).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenLastCalledWith(LINE, expect.any(AbortSignal));
  });

  it("never answers from a question that was already under way", async () => {
    const answers: ((lines: readonly string[]) => void)[] = [];
    const { idle: subject, check } = idle(() => new Promise((resolve) => answers.push(resolve)));
    const first = subject.unchanged(REST);
    await vi.advanceTimersByTimeAsync(0);
    const second = subject.unchanged(REST);
    // The group moved between the two; the first question may not have seen it.
    answers[0]!(REST.lines);
    expect(await first).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(check).toHaveBeenCalledTimes(2);
    answers[1]!(restingExcept(1, "head catalog 8"));
    expect(await second).toBe(false);
  });

  it.each([
    ["a new event", 1, "head catalog 8"],
    ["a source that lost events", 1, "head catalog 6"],
    ["a source that went unread", 1, "unread catalog"],
    ["another revision", 0, "group discovery p 2 active 1 -"],
    ["another generation", 0, "group discovery p 1 active 2 -"],
    ["a rebuild", 0, "group discovery p 1 rebuilding 1 1"],
    ["a checkpoint that moved", 2, "member discovery p:catalog:v1 6 6 3 0 0"],
    ["a lost marker", 2, "member discovery p:catalog:v1 7 - 3 0 0"],
    ["another writer", 2, "member discovery p:catalog:v1 7 7 4 0 0"],
    ["a stream that blocked", 2, "member discovery p:catalog:v1 7 7 3 1 0"],
    ["a target that went unread", 2, "unread discovery"],
  ])("does not vouch for a group with %s", async (_, at, line) => {
    const { idle: subject } = idle(async () => restingExcept(at, line));
    expect(await subject.unchanged(REST)).toBe(false);
  });

  it("does not vouch for a group whose lines are missing, or that has none", async () => {
    const { idle: subject, check } = idle(async () => []);
    expect(await subject.unchanged({ ...REST, lines: [] })).toBe(false);
    expect(check).not.toHaveBeenCalled();
    expect(await subject.unchanged(REST)).toBe(false);
  });

  it("reports what went unread once, and when it is read again", async () => {
    const { idle: subject, check, onUnread } = idle();
    const ask = async () => {
      const same = subject.unchanged(REST);
      await vi.advanceTimersByTimeAsync(1_000);
      return same;
    };
    onUnread.mockImplementation(() => {
      throw new Error("telemetry");
    });
    expect(await ask()).toBe(true);
    expect(onUnread).not.toHaveBeenCalled();
    check.mockResolvedValueOnce([...REST.lines, "unread ordering"]);
    check.mockResolvedValueOnce([...REST.lines, "unread ordering"]);
    // Another context that went unread says nothing of this group.
    expect([await ask(), await ask()]).toEqual([true, true]);
    check.mockRejectedValueOnce(new Error("down"));
    check.mockRejectedValueOnce(new Error("down"));
    expect([await ask(), await ask(), await ask()]).toEqual([false, false, true]);
    expect(onUnread.mock.calls).toEqual([[["ordering"]], [undefined], [[]]]);
  });

  it("stops at once, whatever it waits for", async () => {
    const {
      idle: subject,
      check,
      onUnread,
    } = idle(
      (_, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    );
    const asked = subject.unchanged(REST);
    await vi.advanceTimersByTimeAsync(0);
    const waiting = subject.unchanged(REST);
    await subject.stop();
    expect([await asked, await waiting, await subject.unchanged(REST)]).toEqual([false, false, false]);
    expect(check).toHaveBeenCalledTimes(1);
    expect(onUnread).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("the idle check's socket", () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });
  async function host(reply: (line: string) => string) {
    const root = await mkdtemp(join(tmpdir(), "idle-socket-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const path =
      process.platform === "win32"
        ? `\\\\.\\pipe\\chase-sets-test-idle-${process.pid}-${Date.now()}`
        : join(root, "idle.sock");
    const lines: string[] = [];
    const open = new Set<net.Socket>();
    const server = net.createServer({ allowHalfOpen: true }, (socket) => {
      let line = "";
      open.add(socket);
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        line += chunk.toString("latin1");
        if (!line.endsWith("\n")) return;
        lines.push(line);
        socket.end(reply(line));
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    cleanups.push(() => {
      const closed = new Promise((resolve) => server.close(resolve));
      for (const socket of open) socket.destroy();
      return closed;
    });
    return { path, lines };
  }
  const signal = () => new AbortController().signal;

  it("attests each context it reads, by its database and its pool, as the native host does", () => {
    const input = { build: "build-1", pools, databases };
    expect(idleHostFingerprint(input)).toBe(LINE);
    for (const bad of [
      { build: "not a build" },
      { pools: {} },
      { pools: { ...pools, control: pools.catalog } },
      { pools: { ...pools, inventory: pools.catalog } },
      { pools: { ...pools, toString: pools.catalog } },
      { pools: { ...pools, catalog: { ...pools.catalog, pool: "Catalog" } } },
      { pools: { ...pools, catalog: { ...pools.catalog, pool: "" } } },
      { pools: { ...pools, catalog: { ...pools.catalog, server: "pooler" } } },
    ])
      expect(() => idleHostFingerprint({ ...input, ...bad }), JSON.stringify(bad)).toThrow("unavailable");
  });

  it("asks for a fingerprint, and for the check against exactly that fingerprint", async () => {
    const answer = ["head catalog 7", "unread ordering", "head discovery 0", ...REST.lines];
    const { path, lines } = await host((line) => (line === "fingerprint\n" ? LINE : answer.join("\n") + "\nend\n"));
    const socket = createIdleSocket(() => path);
    await expect(socket.attest(signal())).resolves.toBe(LINE);
    await expect(socket.check(LINE, signal())).resolves.toEqual(answer);
    expect(lines).toEqual(["fingerprint\n", `idle.check ${LINE}`]);
    await expect(socket.check("fingerprint v2 x\n", signal())).rejects.toThrow("unavailable");
    expect(lines).toHaveLength(2);
  });

  it("accepts only a whole reply", async () => {
    let reply = "";
    const { path } = await host(() => reply);
    const socket = createIdleSocket(path);
    const check = (text: string) => {
      reply = text;
      return socket.check(LINE, signal());
    };
    await expect(check("end\n")).resolves.toEqual([]);
    // Hundreds of groups fit.
    const many = Array.from(
      { length: 1_500 },
      (_, i) => `member discovery ${"p".repeat(90)}-${i}:catalog:v1 7 7 3 0 0`,
    );
    await expect(check([...many, "end\n"].join("\n"))).resolves.toEqual(many);
    for (const bad of [
      "",
      "head catalog 7\n",
      "head catalog 7\nend",
      "head catalog 7end\n",
      "end\nhead catalog 7\n",
      "end\nend\n",
      "head\nend\n",
      "head  catalog 7\nend\n",
      "other catalog 7\nend\n",
      "refused\n",
      many.concat(many, "end\n").join("\n"),
    ])
      await expect(check(bad), JSON.stringify(bad.slice(0, 80))).rejects.toThrow("unavailable");
  });
});
