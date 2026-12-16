import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { createProviderBudget } from "../domain/provider-budget";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import { liveExportFixture } from "./live-export-test-support";
import { pullFixture } from "./connector-order-pull-test-support";
import { floorFixture } from "./staged-import-floor-test-support";
import { changeProviderBudget } from "../integrations/connector-indexeddb";
import type { ConnectorRequestOptions } from "../domain/connector-background-contract";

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
    // The interrupted read still holds its slot's reservation: a restarted worker waits for it to
    // lapse (a minute), then spaces from the latest moment that read could have left.
    await f.restart().run("a", "orders", "detail", signal, async () => {});
    expect(f.now()).toBe(start + 70_000);
    release.resolve();
    await interrupted;
    f.advance(86_400_000);
    const after = f.now();
    await Promise.all([1, 2, 3].map(() => f.restart().run("a", "orders", "detail", signal, async () => {})));
    // Three slots, no catch-up; a worker that finds another's reservation unsettled looks again a second later.
    expect(f.now() - after).toBeGreaterThanOrEqual(20_000);
    expect(f.now() - after).toBeLessThanOrEqual(21_000);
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
  it("honours a shared provider retry time across restarts without blocking unrelated origins", async () => {
    const f = fixture();
    const attempt = (response: () => Promise<Response>) => f.restart().run("a", "history", "detail", signal, response);
    const send = vi.fn(async () => new Response());
    await attempt(async () => new Response(null, { status: 429, headers: { "retry-after": "120" } }));
    expect(await f.restart().ready("a", ["detail"])).toBe(false);
    expect(await f.restart().ready("b", ["detail"])).toBe(true);
    await expect(attempt(send)).rejects.toThrow("provider-cooling-down");
    await expect(f.restart().run("a", "history", "search", signal, send)).rejects.toThrow("provider-cooling-down");
    await f.restart().run("a", "history", "session", signal, send);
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
  it("holds an HTTP-date Retry-After by the platform's clock for every reader", async () => {
    const f = fixture();
    // The browser runs a minute ahead of the platform; TCGplayer asks for ten minutes by date.
    const serverNow = () => f.now() - 60_000;
    const until = new Date(serverNow() + 600_000).toUTCString();
    const budget = createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      serverNow,
      wait: f.wait,
      request: async () => new Response(null, { status: 429, headers: { "retry-after": until } }),
    });
    await budget.run("a", "history", "search", signal, (send) =>
      send(new Request("https://order-management-api.tcgplayer.com/")),
    );
    f.advance(541_000);
    expect(await budget.ready("a", ["search"])).toBe(false);
    f.advance(60_000);
    expect(await budget.ready("a", ["search"])).toBe(true);
  });

  it("spaces the next slot from when a delayed request was actually sent", async () => {
    const f = fixture();
    const sent: number[] = [];
    const budget = createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      wait: f.wait,
      // The first request's transport takes 9 s (its permission check), then asks beforeSend and fetches.
      request: async (_req, options) => {
        if (!sent.length) f.advance(9_000);
        if (options?.beforeSend && !(await options.beforeSend()))
          throw new Error("connector-transport-request-expired");
        sent.push(f.now());
        return new Response();
      },
    });
    const read = (lane: "skus" | "orders") =>
      budget.run("a", lane, lane === "skus" ? "product" : "detail", signal, (send) =>
        send(
          new Request(
            lane === "skus" ? "https://mp-search-api.tcgplayer.com/" : "https://order-management-api.tcgplayer.com/",
          ),
        ),
      );
    await read("skus");
    await read("orders");
    expect(sent[1]! - sent[0]!).toBe(10_000);
  });

  it("holds a restarted worker's slot while a handed-over request is outstanding", async () => {
    const f = fixture();
    const sent: number[] = [];
    const outstanding = barrier();
    const handedOver = barrier();
    const first = createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      wait: f.wait,
      // Its permission check takes 9 s; then it fetches, and the response is slow to come back.
      request: async (_req, options) => {
        f.advance(9_000);
        if (options?.beforeSend && !(await options.beforeSend()))
          throw new Error("connector-transport-request-expired");
        sent.push(f.now());
        handedOver.resolve();
        await outstanding.promise;
        return new Response();
      },
    });
    const firstRead = first.run("a", "skus", "product", signal, (send) =>
      send(new Request("https://mp-search-api.tcgplayer.com/")),
    );
    await handedOver.promise;
    // The worker restarts with that response outstanding.
    const second = createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      wait: f.wait,
      request: async () => {
        sent.push(f.now());
        return new Response();
      },
    });
    await second.run("a", "orders", "detail", signal, (send) =>
      send(new Request("https://order-management-api.tcgplayer.com/")),
    );
    outstanding.resolve();
    await firstRead;
    expect(sent[1]! - sent[0]!).toBeGreaterThanOrEqual(10_000);
  });

  it("never lets a worker send once a clock rollback healed its reservation away and another took the slot", async () => {
    const f = fixture();
    const sent: Record<string, number> = {};
    const checking = barrier();
    const permitted = barrier();
    const first = createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      wait: f.wait,
      // Paused at its permission check, then asks beforeSend and fetches.
      request: async (_req, options) => {
        checking.resolve();
        await permitted.promise;
        if (options?.beforeSend && !(await options.beforeSend()))
          throw new Error("connector-transport-request-expired");
        sent.first = f.now();
        return new Response();
      },
    });
    const firstRead = first.run("a", "skus", "product", signal, (send) =>
      send(new Request("https://mp-search-api.tcgplayer.com/")),
    );
    await checking.promise;
    // The clock steps back two minutes; another worker's read heals the reservation short and saves it.
    f.advance(-120_000);
    expect(await f.restart().ready("a", ["detail"])).toBe(true);
    f.advance(120_000);
    // Once the clock is restored, the healed reservation has lapsed and another worker takes the slot.
    await createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      wait: f.wait,
      request: async () => {
        sent.second = f.now();
        return new Response();
      },
    }).run("a", "orders", "detail", signal, (send) => send(new Request("https://order-management-api.tcgplayer.com/")));
    permitted.resolve();
    await expect(firstRead).rejects.toThrow("connector-transport-request-expired");
    expect(Object.keys(sent)).toEqual(["second"]);
  });

  it.each([
    ["a wrong-origin refusal", "https://store.tcgplayer.com/", null, "provider-origin-refused"],
    ["a failed guard", "https://mp-search-api.tcgplayer.com/", "guard refused", "guard refused"],
  ] as const)(
    "never lets %s by a superseded worker release the reservation another worker holds",
    async (_, url, guardError, refusal) => {
      const f = fixture();
      const sent: Record<string, number> = {};
      const guarding = barrier();
      const guarded = barrier();
      const checking = barrier();
      const permitted = barrier();
      const transport = (name: string) => async () => {
        sent[name] = f.now();
        return new Response();
      };
      // The first worker's guard is slow; then its guard or its read's origin is refused.
      const first = createProviderBudget({
        indexedDB: f.indexedDB,
        now: f.now,
        wait: f.wait,
        request: transport("first"),
      });
      const firstRead = first.run(
        "a",
        "skus",
        "product",
        signal,
        (send) => send(new Request(url)),
        async () => {
          guarding.resolve();
          await guarded.promise;
          if (guardError) throw new Error(guardError);
        },
      );
      await guarding.promise;
      // A rollback heals its reservation away; restored, another worker reserves at the same instant,
      // so both reservations carry the same deadline.
      f.advance(-120_000);
      await f.restart().ready("a", ["detail"]);
      f.advance(120_000);
      const second = createProviderBudget({
        indexedDB: f.indexedDB,
        now: f.now,
        wait: f.wait,
        request: async (_req, options) => {
          checking.resolve();
          await permitted.promise;
          if (options?.beforeSend && !(await options.beforeSend()))
            throw new Error("connector-transport-request-expired");
          sent.second = f.now();
          return new Response();
        },
      });
      const secondRead = second.run("a", "orders", "detail", signal, (send) =>
        send(new Request("https://order-management-api.tcgplayer.com/")),
      );
      await checking.promise;
      guarded.resolve();
      await expect(firstRead).rejects.toThrow(refusal);
      // The second worker's reservation survives the first worker's refusal.
      const stored = await changeProviderBudget(f.indexedDB, "a", (row) => ({ result: row as { inFlight?: unknown } }));
      expect(stored.inFlight).toMatchObject({ until: f.now() + 60_000 });
      permitted.resolve();
      await secondRead;
      await createProviderBudget({
        indexedDB: f.indexedDB,
        now: f.now,
        wait: f.wait,
        request: transport("third"),
      }).run("a", "orders", "detail", signal, (send) =>
        send(new Request("https://order-management-api.tcgplayer.com/")),
      );
      expect(sent.first).toBeUndefined();
      expect(sent.third! - sent.second!).toBeGreaterThanOrEqual(10_000);
    },
  );

  /**
   * The first worker reserves a slot, then is held at `where`; a clock rollback heals its reservation
   * away, and once the clock is restored a second worker reserves at the same instant (so with the same
   * deadline) and parks inside its own permission check. Then the first worker goes on.
   */
  async function superseded(where: "guard" | "permission") {
    const f = fixture();
    const sent: string[] = [];
    const held = barrier();
    const resume = barrier();
    const checking = barrier();
    const permitted = barrier();
    const firstTransport = vi.fn(async (_req: Request, options?: ConnectorRequestOptions) => {
      if (where === "permission") {
        held.resolve();
        await resume.promise;
      }
      if (options?.beforeSend && !(await options.beforeSend())) throw new Error("connector-transport-request-expired");
      sent.push("first");
      return new Response();
    });
    const firstRead = createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      wait: f.wait,
      request: firstTransport,
    }).run(
      "a",
      "skus",
      "product",
      signal,
      (send) => send(new Request("https://mp-search-api.tcgplayer.com/")),
      async () => {
        if (where !== "guard") return;
        held.resolve();
        await resume.promise;
      },
    );
    await held.promise;
    f.advance(-120_000);
    await f.restart().ready("a", ["detail"]);
    f.advance(120_000);
    const secondRead = createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      wait: f.wait,
      request: async (_req, options) => {
        checking.resolve();
        await permitted.promise;
        if (options?.beforeSend && !(await options.beforeSend()))
          throw new Error("connector-transport-request-expired");
        sent.push("second");
        return new Response();
      },
    }).run("a", "orders", "detail", signal, (send) => send(new Request("https://order-management-api.tcgplayer.com/")));
    await checking.promise;
    resume.resolve();
    const firstOutcome = await firstRead.then(
      () => null,
      (error: Error) => error.message,
    );
    const stored = await changeProviderBudget(f.indexedDB, "a", (row) => ({ result: row as { inFlight?: unknown } }));
    const reservationAfterFirst = stored.inFlight;
    permitted.resolve();
    await secondRead;
    return { f, sent, firstTransport, firstOutcome, reservationAfterFirst };
  }

  it("refuses a superseded worker before its transport while another worker holds a reservation with the same deadline", async () => {
    const { f, sent, firstTransport, firstOutcome, reservationAfterFirst } = await superseded("guard");
    expect(firstOutcome).toBe("provider-reservation-expired");
    expect(firstTransport).not.toHaveBeenCalled();
    expect(reservationAfterFirst).toMatchObject({ until: f.now() + 60_000 });
    expect(sent).toEqual(["second"]);
  });

  it("refuses a superseded worker at its last check when it was superseded during its permission check", async () => {
    const { f, sent, firstTransport, firstOutcome, reservationAfterFirst } = await superseded("permission");
    expect(firstOutcome).toBe("connector-transport-request-expired");
    expect(firstTransport).toHaveBeenCalledOnce();
    expect(reservationAfterFirst).toMatchObject({ until: f.now() + 60_000 });
    expect(sent).toEqual(["second"]);
  });

  it("sends nothing when cancelled while the last check confirms the reservation", async () => {
    const f = fixture();
    const cancel = new AbortController();
    const sent: number[] = [];
    const finished = barrier();
    const read = createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      wait: f.wait,
      request: async (_req, options) => {
        try {
          // The cancellation lands while beforeSend awaits its ownership check.
          const decision = options!.beforeSend!();
          cancel.abort();
          if (!(await decision)) throw new Error("connector-transport-request-expired");
          sent.push(f.now());
          return new Response();
        } finally {
          finished.resolve();
        }
      },
    }).run("a", "skus", "product", cancel.signal, (send) => send(new Request("https://mp-search-api.tcgplayer.com/")));
    await expect(read).rejects.toThrow();
    await finished.promise;
    expect(sent).toEqual([]);
  });

  it("awaits the caller's asynchronous last check and sends nothing when it refuses", async () => {
    const f = fixture();
    const sent: number[] = [];
    const read = createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      wait: f.wait,
      request: async (_req, options) => {
        if (options?.beforeSend && !(await options.beforeSend()))
          throw new Error("connector-transport-request-expired");
        sent.push(f.now());
        return new Response();
      },
    }).run("a", "skus", "product", signal, (send) =>
      send(new Request("https://mp-search-api.tcgplayer.com/"), { beforeSend: async () => false }),
    );
    await expect(read).rejects.toThrow("connector-transport-request-expired");
    expect(sent).toEqual([]);
  });

  it("reserves the request with its slot, so another worker cannot send during a slow guard", async () => {
    const f = fixture();
    const sent: Record<string, number> = {};
    const guarding = barrier();
    const guarded = barrier();
    const transport = (name: string) => async () => {
      sent[name] = f.now();
      return new Response();
    };
    const first = createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      wait: f.wait,
      request: transport("first"),
    });
    const firstRead = first.run(
      "a",
      "skus",
      "product",
      signal,
      (send) => send(new Request("https://mp-search-api.tcgplayer.com/")),
      async () => {
        guarding.resolve();
        await guarded.promise;
      },
    );
    await guarding.promise;
    // The guard takes 11 s; meanwhile a restarted worker wants an urgent read.
    f.advance(11_000);
    const second = createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      wait: async (ms) => {
        f.advance(ms);
        guarded.resolve();
        await firstRead;
      },
      request: transport("second"),
    });
    await second.run("a", "orders", "detail", signal, (send) =>
      send(new Request("https://order-management-api.tcgplayer.com/")),
    );
    guarded.resolve();
    await firstRead;
    expect(Math.abs(sent.second! - sent.first!)).toBeGreaterThanOrEqual(10_000);
  });

  it("sends nothing once cancelled during the guard, and frees the slot's reservation", async () => {
    const f = fixture();
    const network = vi.fn(async () => new Response());
    const cancel = new AbortController();
    const budget = createProviderBudget({ indexedDB: f.indexedDB, now: f.now, wait: f.wait, request: network });
    const read = budget.run(
      "a",
      "skus",
      "product",
      cancel.signal,
      (send) => send(new Request("https://mp-search-api.tcgplayer.com/")),
      async () => {
        cancel.abort();
      },
    );
    await expect(read).rejects.toThrow();
    // A restarted worker waits only for the slot's spacing, not for a reservation nobody holds.
    const sent: number[] = [];
    const start = f.now();
    await createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      wait: f.wait,
      request: async () => {
        sent.push(f.now());
        return new Response();
      },
    }).run("a", "orders", "detail", signal, (send) => send(new Request("https://order-management-api.tcgplayer.com/")));
    expect(network).not.toHaveBeenCalled();
    expect(sent).toEqual([start + 10_000]);
  });

  it("sends nothing once cancelled while the transport checks permission", async () => {
    const f = fixture();
    const network = vi.fn(async () => new Response());
    const cancel = new AbortController();
    const budget = createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      wait: f.wait,
      request: async (_req, options) => {
        cancel.abort();
        if (options?.beforeSend && !(await options.beforeSend()))
          throw new Error("connector-transport-request-expired");
        return network();
      },
    });
    await expect(
      budget.run("a", "skus", "product", cancel.signal, (send) =>
        send(new Request("https://mp-search-api.tcgplayer.com/")),
      ),
    ).rejects.toThrow();
    await budget.run("a", "orders", "detail", signal, async () => new Response());
    expect(network).not.toHaveBeenCalled();
  });

  it("never sends a request after its in-flight debit lapses", async () => {
    const f = fixture();
    const network = vi.fn(async () => new Response());
    const budget = createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      wait: f.wait,
      // The transport's permission check outlasts the debit other workers honour.
      request: async (_req, options) => {
        f.advance(60_000);
        if (options?.beforeSend && !(await options.beforeSend()))
          throw new Error("connector-transport-request-expired");
        return network();
      },
    });
    await expect(
      budget.run("a", "skus", "product", signal, (send) => send(new Request("https://mp-search-api.tcgplayer.com/"))),
    ).rejects.toThrow("connector-transport-request-expired");
    expect(network).not.toHaveBeenCalled();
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
    expect(await ready()).toBe(false);
    const start = f.now();
    await f.restart().run("a", "orders", "session", signal, async () => new Response());
    expect(f.now() - start).toBe(10_000);
    f.advance(3_590_000);
    expect(await ready()).toBe(true);
  });
  it("honours absolute deadlines written by the previous extension", async () => {
    const f = fixture();
    const due = f.now() + 30_000;
    await changeProviderBudget(f.indexedDB, "a", () => ({
      next: { next: 0, served: {}, retry: { product: { failures: 1, due } }, limited: { marketSearch: due } },
      result: undefined,
    }));
    expect(await f.restart().ready("a", ["product"])).toBe(false);
    expect(await f.restart().ready("a", ["listings"])).toBe(false);
    f.advance(30_000);
    expect(await f.restart().ready("a", ["product", "listings"])).toBe(true);
  });
  it("restarts a short endpoint backoff for at most its original duration after a large clock rollback", async () => {
    const f = fixture();
    await f.restart().run("a", "orders", "session", signal, async () => new Response(null, { status: 503 }));
    f.advance(-3_600_000);
    expect(await f.restart().ready("a", ["session"])).toBe(false);
    f.advance(29_999);
    expect(await f.restart().ready("a", ["session"])).toBe(false);
    f.advance(1);
    expect(await f.restart().ready("a", ["session"])).toBe(true);
  });
  it("preserves a 50-minute Retry-After across re-pair and a 17-minute clock rollback", async () => {
    const f = fixture();
    await f
      .restart()
      .run(
        "a",
        "skus",
        "product",
        signal,
        async () => new Response(null, { status: 429, headers: { "Retry-After": "3000" } }),
      );
    await f.restart().activate("replacement");
    expect(await f.restart().ready("replacement", ["listings"])).toBe(false);
    f.advance(-17 * 60_000);
    expect(await f.restart().ready("replacement", ["product"])).toBe(false);
    expect(await f.restart().ready("replacement", ["listings"])).toBe(false);
    f.advance(2_999_999);
    expect(await f.restart().ready("replacement", ["listings"])).toBe(false);
    f.advance(1);
    expect(await f.restart().ready("replacement", ["product", "listings"])).toBe(true);
  });
  it.each([
    [429, null, false],
    [503, "45", false],
    [503, null, true],
  ] as const)(
    "shares only rate limits and retry instructions across product and listings: %i, %s",
    async (status, after, allowSibling) => {
      const f = fixture();
      await f
        .restart()
        .run(
          "a",
          "skus",
          "product",
          signal,
          async () => new Response(null, { status, headers: after ? { "Retry-After": after } : {} }),
        );
      expect(await f.restart().ready("a", ["listings"])).toBe(allowSibling);
      expect(await f.restart().ready("a", ["product"])).toBe(false);
      expect(await f.restart().ready("a", ["sales"])).toBe(true);
      expect(await f.restart().ready("b", ["listings"])).toBe(true);
      if (!allowSibling)
        await expect(f.restart().run("a", "market", "listings", signal, async () => new Response())).rejects.toThrow(
          "provider-cooling-down",
        );
    },
  );
  it("never promotes an aged market job above a newly queued order or readback", async () => {
    const f = fixture();
    const budget = f.restart();
    const starts: string[] = [];
    const waiting = barrier();
    const resume = barrier();
    await budget.run("a", "skus", "product", signal, async () => {});
    f.wait.mockImplementationOnce(async () => {
      f.advance(90_000);
      waiting.resolve();
      await resume.promise;
    });
    const market = budget.run("a", "market", "sales", signal, async () => starts.push("market"));
    await waiting.promise;
    const urgent = budget.run("a", "orders", "detail", signal, async () => starts.push("orders"));
    const check = budget.run("a", "readback", "publication", signal, async () => starts.push("readback"));
    resume.resolve();
    await Promise.all([market, urgent, check]);
    expect(starts).toEqual(["orders", "readback", "market"]);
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
