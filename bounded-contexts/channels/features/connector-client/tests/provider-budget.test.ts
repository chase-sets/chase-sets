import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { createProviderBudget } from "../domain/provider-budget";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import { liveExportFixture } from "./live-export-test-support";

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
    resume.resolve();
    await Promise.all([urgent, refresh, expect(cancelled).rejects.toThrow()]);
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
});
