import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { createProviderBudget } from "../domain/provider-budget";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import { liveExportFixture } from "./live-export-test-support";
import { pullFixture } from "./connector-order-pull-test-support";
import { floorFixture } from "./staged-import-floor-test-support";
import { changeProviderBudget } from "../integrations/connector-indexeddb";

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const indexedDB = new IDBFactory();
  let time = 1_800_000_000_000;
  const now = () => time;
  const wait = vi.fn(async (ms: number) => {
    time += ms;
  });
  const restart = () => createProviderBudget({ indexedDB, now, wait });
  return {
    indexedDB,
    restart,
    now,
    wait,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

describe("one TCGplayer budget per browser connection", () => {
  const signal = new AbortController().signal;
  it("does not claim cooling history, but still budgets an export after the worker restarts", async () => {
    const f = await liveExportFixture();
    const wait = vi.fn(async (ms: number) => f.setNow(f.now() + ms));
    const run = () =>
      f
        .coordinator((ports) =>
          createConnectorOperationCoordinator({
            ...ports,
            historyAccess: async () => "granted",
            wait,
          }),
        )
        .coordinate({ ...f.input, reason: "work" });
    await createProviderBudget({ indexedDB: f.indexedDB, now: f.now, wait }).run(
      f.input.connectionId,
      "history",
      "search",
      signal,
      async () => new Response(null, { status: 429, headers: { "Retry-After": "90" } }),
    );
    f.platform.claims.push(await f.claim());
    await run();
    expect(f.platform.claimBodies[0]).not.toHaveProperty("history");
    expect(f.provider.calls).toHaveLength(1);
    expect(wait).toHaveBeenCalledExactlyOnceWith(10_000, expect.any(AbortSignal));
    f.setNow(f.now() + 80_000);
    await run();
    expect(f.platform.claimBodies.at(-1)).toMatchObject({ history: "granted" });
  });
  it("rechecks urgency after waiting, and never sends a cancelled request", async () => {
    const f = fixture();
    const budget = f.restart();
    const abort = new AbortController();
    const starts: string[] = [];
    await budget.run("a", "history", "search", signal, async () => {});
    const waiting = barrier();
    const resume = barrier();
    f.wait.mockImplementationOnce(async (ms) => {
      waiting.resolve();
      await resume.promise;
      f.advance(ms);
    });
    const refresh = budget.run("a", "market", "sales", signal, async () => starts.push("market"));
    await waiting.promise;
    const urgent = budget.run("a", "orders", "search", signal, async () => starts.push("orders"));
    const cancelled = budget.run("a", "orders", "detail", abort.signal, async () => starts.push("cancelled"));
    abort.abort();
    await expect(cancelled).rejects.toThrow();
    resume.resolve();
    await Promise.all([urgent, refresh]);
    expect(starts).toEqual(["orders", "market"]);
  });
  it("charges before sending, including interrupted reads, and never accrues catch-up credits", async () => {
    const f = fixture();
    const first = barrier();
    const release = barrier();
    const interrupted = f.restart().run("a", "history", "search", signal, async () => {
      first.resolve();
      await release.promise;
    });
    await first.promise;
    const start = f.now();
    await f.restart().run("b", "history", "search", signal, async () => {});
    expect(f.now()).toBe(start);
    await f.restart().run("a", "orders", "detail", signal, async () => {});
    expect(f.now()).toBe(start + 10_000);
    release.resolve();
    await interrupted;
    f.advance(86_400_000);
    const after = f.now();
    await Promise.all([1, 2, 3].map(() => f.restart().run("a", "orders", "detail", signal, async () => {})));
    expect(f.now()).toBe(after + 20_000);
  });
  it("serves urgent reads before history and SKU work, then the market, rotating peers across restarts", async () => {
    const f = fixture();
    await f.restart().run("a", "history", "search", signal, async () => {});
    const order: string[] = [];
    const budget = f.restart();
    const submit = (lane: "market" | "history" | "skus" | "orders" | "readback") =>
      budget.run("a", lane, "detail", signal, async () => order.push(lane));
    await Promise.all([
      submit("market"),
      submit("history"),
      submit("skus"),
      submit("orders"),
      submit("orders"),
      submit("readback"),
    ]);
    expect(order).toEqual(["orders", "readback", "orders", "skus", "history", "market"]);
  });
  it("honours a provider retry time across restarts and backs off only the failing endpoint", async () => {
    const f = fixture();
    const attempt = (response: () => Promise<Response>) => f.restart().run("a", "history", "detail", signal, response);
    const send = vi.fn(async () => new Response());
    await attempt(async () => new Response(null, { status: 429, headers: { "retry-after": "120" } }));
    expect(await f.restart().ready("a", ["detail"])).toBe(false);
    expect(await f.restart().ready("b", ["detail"])).toBe(true);
    await expect(attempt(send)).rejects.toThrow("provider-cooling-down");
    await f.restart().run("a", "history", "search", signal, send);
    f.advance(109_999);
    await expect(attempt(send)).rejects.toThrow("provider-cooling-down");
    expect(send).toHaveBeenCalledOnce();
    f.advance(1);
    await expect(
      attempt(async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
    f.advance(30_000);
    await expect(attempt(send)).rejects.toThrow("provider-cooling-down");
    f.advance(30_000);
    await attempt(async () => new Response(null, { status: 404 }));
    await attempt(send);
    expect(await f.restart().ready("a", ["detail"])).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("caps Retry-After, heals a backwards clock step and clears the failure counter on success", async () => {
    const f = fixture();
    const read = (status: number, after = "0") =>
      f
        .restart()
        .run(
          "a",
          "orders",
          "search",
          signal,
          async () => new Response(null, { status, headers: { "Retry-After": after } }),
        );
    const ready = () => f.restart().ready("a", ["search"]);
    await read(429, "86400");
    f.advance(3_599_999);
    expect(await ready()).toBe(false);
    f.advance(1);
    await read(200);
    await read(503);
    f.advance(29_999);
    expect(await ready()).toBe(false);
    f.advance(1);
    expect(await ready()).toBe(true);
    await read(503);
    f.advance(-3_600_000);
    expect(await ready()).toBe(true);
    const start = f.now();
    await read(200);
    expect(f.now() - start).toBe(10_000);
  });
  it("does not charge a failed guard or caller cancellation to the provider", async () => {
    const f = fixture();
    const budget = f.restart();
    const send = vi.fn(async () => new Response());
    await expect(
      budget.run("a", "history", "session", signal, send, async () => {
        throw new Error("stale-fence");
      }),
    ).rejects.toThrow("stale-fence");
    expect(send).not.toHaveBeenCalled();
    expect(await budget.ready("a", ["session"])).toBe(true);
    const abort = new AbortController();
    await expect(
      budget.run("a", "orders", "search", abort.signal, async () => {
        abort.abort();
        throw abort.signal.reason;
      }),
    ).rejects.toThrow();
    expect(await f.restart().ready("a", ["search"])).toBe(true);
    await budget.run("a", "orders", "search", signal, send);
    expect(send).toHaveBeenCalledOnce();
  });
  it("transfers the active profile's debit and cooldown when a replacement connection pairs", async () => {
    const f = fixture();
    await f.restart().run("a", "market", "sales", signal, async () => new Response(null, { status: 503 }));
    const start = f.now();
    await f.restart().activate("replacement");
    expect(await f.restart().ready("replacement", ["sales"])).toBe(false);
    expect(await changeProviderBudget(f.indexedDB, "a", (row) => ({ result: row }))).toBeUndefined();
    await f.restart().run("replacement", "orders", "detail", signal, async () => {});
    expect(f.now() - start).toBe(10_000);
  });
  it("ages market checks into the rotation under a sustained SKU backlog", async () => {
    const f = fixture();
    const budget = f.restart();
    const starts: string[] = [];
    await Promise.all([
      budget.run("a", "market", "sales", signal, async () => starts.push("market")),
      ...Array.from({ length: 12 }, () => budget.run("a", "skus", "product", signal, async () => starts.push("sku"))),
    ]);
    expect(starts.indexOf("market")).toBe(6);
  });
  it("a cooling publication endpoint blocks staged mutations before intent or dispatch", async () => {
    const f = await floorFixture([1000], ["mutation"]);
    const budget = createProviderBudget({ indexedDB: f.indexedDB, now: f.now, wait: f.ports.wait });
    await budget.run(
      f.input.connectionId,
      "readback",
      "publication",
      signal,
      async () => new Response(null, { status: 429 }),
    );
    expect(await createConnectorOperationCoordinator(f.ports).coordinate(f.input)).toMatchObject({
      waitingForWindow: true,
    });
    expect(f.starts).toEqual([]);
    expect((await f.journal.read(f.input.connectionId)).reservations[0]?.stagedImport).toBeUndefined();
  });
  it("debits the readback lane for the actual staged hop", async () => {
    const f = await floorFixture([1000], ["mutation"]);
    await createConnectorOperationCoordinator(f.ports).coordinate(f.input);
    expect(f.starts).toEqual([60_000]);
    const served = await changeProviderBudget(f.indexedDB, f.input.connectionId, (row) => ({ result: row }));
    expect(served).toMatchObject({ served: { readback: f.now() - 1000 } });
  });
  it.each(["session", "search", "detail"] as const)(
    "routes order %s through the matching shared endpoint",
    async (endpoint) => {
      const f = await pullFixture();
      const budget = createProviderBudget({ indexedDB: f.indexedDB, now: f.now, wait: async () => {} });
      const provider = vi.fn(async () => new Response(null, { status: 503 }));
      f.dispatch.mockImplementation(async (_u, _s, pull) => {
        await pull!.save(f.handoff);
        await pull!.read(endpoint, provider);
        return pull!.result();
      });
      await f.coordinator().coordinate(f.input);
      expect(provider).toHaveBeenCalledOnce();
      expect(await budget.ready(f.input.connectionId, [endpoint])).toBe(false);
      for (const other of ["session", "search", "detail"] as const)
        if (other !== endpoint) expect(await budget.ready(f.input.connectionId, [other])).toBe(true);
    },
  );
  it("rechecks the order fence inside the slot", async () => {
    const endpoint = "search";
    const f = await pullFixture();
    const wait = vi.fn(async (ms: number) => {
      f.setNow(f.now() + ms);
      f.setAuthority("report-only");
    });
    const budget = createProviderBudget({ indexedDB: f.indexedDB, now: f.now, wait });
    await budget.run(f.input.connectionId, "market", "sales", signal, async () => {});
    const provider = vi.fn(async () => new Response());
    f.dispatch.mockImplementation(async (_u, _s, pull) => {
      await pull!.save(f.handoff);
      await pull!.read(endpoint, provider);
      return pull!.result();
    });
    await createConnectorOperationCoordinator({ ...f.ports, wait }).coordinate(f.input);
    expect(wait).toHaveBeenCalledExactlyOnceWith(10_000, expect.any(AbortSignal));
    expect(provider).not.toHaveBeenCalled();
    expect(await budget.ready(f.input.connectionId, [endpoint])).toBe(true);
    const served = await changeProviderBudget(f.indexedDB, f.input.connectionId, (row) => ({ result: row }));
    expect(served).toMatchObject({ served: { orders: f.now() } });
  });
});
