import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { changeProviderBudget } from "../integrations/connector-indexeddb";
import { createTcgplayerScheduler, retryAfterSeconds, tcgplayerHosts } from "../domain/tcgplayer-scheduler";

const signal = new AbortController().signal;

function fixture() {
  const indexedDB = new IDBFactory();
  let time = 1_800_000_000_000;
  const starts: string[] = [];
  const wait = vi.fn(async (ms: number) => {
    time += ms;
  });
  const request = vi.fn(async (request: Request) => {
    starts.push(new URL(request.url).hostname);
    return new Response();
  });
  const scheduler = () => createTcgplayerScheduler({ indexedDB, now: () => time, wait, request });
  return { indexedDB, starts, wait, request, scheduler, now: () => time, advance: (ms: number) => (time += ms) };
}

function request(host: string) {
  return new Request(`https://${host}.tcgplayer.com/`);
}

async function putSchedulerState(indexedDB: IDBFactory, value: unknown) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("connector-raw-exports", 6);
    open.onupgradeneeded = () => {
      const result = open.result;
      if (!result.objectStoreNames.contains("raw-exports")) result.createObjectStore("raw-exports");
      if (!result.objectStoreNames.contains("operation-attempts")) result.createObjectStore("operation-attempts");
      if (!result.objectStoreNames.contains("reservations")) result.createObjectStore("reservations");
      if (!result.objectStoreNames.contains("replay-receipts")) result.createObjectStore("replay-receipts");
      if (!result.objectStoreNames.contains("scheduler-state")) result.createObjectStore("scheduler-state");
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("scheduler-state", "readwrite");
    tx.objectStore("scheduler-state").put(value, "platform");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function readSchedulerState(indexedDB: IDBFactory) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("connector-raw-exports", 6);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const value = await new Promise<unknown>((resolve, reject) => {
    const request = db.transaction("scheduler-state").objectStore("scheduler-state").get("platform");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return value as { lanes: Record<string, { delay: number; floor: number }> };
}

async function readLegacyTimingRows(indexedDB: IDBFactory) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("connector-provider-timing", 1);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const rows = await new Promise<unknown[]>((resolve, reject) => {
    const request = db.transaction("budgets").objectStore("budgets").getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  db.close();
  return rows;
}

describe("extension-wide TCGplayer scheduler", () => {
  it("keeps hosts independent while sharing a seller and catalog lane", async () => {
    const f = fixture();
    const scheduler = f.scheduler();
    const send = (host: string) => scheduler.run("seller", "orders", host, signal, (forward) => forward(request(host)));
    await Promise.all([send("mpapi"), send("mp-search-api"), send("order-management-api")]);
    expect(f.starts).toHaveLength(3);
    expect(new Set(f.starts)).toEqual(
      new Set(["mpapi.tcgplayer.com", "mp-search-api.tcgplayer.com", "order-management-api.tcgplayer.com"]),
    );
  });

  it("enforces the exact provider-origin matrix for every host lane", async () => {
    const f = fixture();
    const scheduler = f.scheduler();
    for (const host of tcgplayerHosts)
      await scheduler.run("seller", "orders", host, signal, (forward) => forward(requestFor(host)));
    expect(f.starts).toHaveLength(tcgplayerHosts.length);
    expect(new Set(f.starts)).toEqual(new Set(tcgplayerHosts.map((host) => `${host}.tcgplayer.com`)));
  });

  it("does not let a delayed seller portal lane block an API host", async () => {
    const f = fixture();
    const scheduler = f.scheduler();
    await scheduler.run("seller", "orders", "store", signal, (forward) => forward(requestFor("store")));
    const storeRead = scheduler.run("seller", "orders", "store", signal, (forward) => forward(requestFor("store")));
    const apiRead = scheduler.run("seller", "orders", "mpapi", signal, (forward) => forward(requestFor("mpapi")));
    await apiRead;
    expect(f.starts).toContain("mpapi.tcgplayer.com");
    f.advance(2_000);
    await storeRead;
  });

  it("prioritizes seller work over queued catalog work in one host", async () => {
    const f = fixture();
    const labels: string[] = [];
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => (release = resolve));
    const request = vi.fn(async (req: Request) => {
      f.starts.push(new URL(req.url).hostname);
      if (f.starts.length === 1) await blocker;
      return new Response();
    });
    const scheduler = createTcgplayerScheduler({ indexedDB: f.indexedDB, now: f.now, wait: f.wait, request });
    const first = scheduler.run("seller", "orders", "store", signal, (forward) => {
      labels.push("first");
      return forward(requestFor("store"));
    });
    await vi.waitFor(() => expect(f.starts).toHaveLength(1));
    const catalog = scheduler.run("catalog", "catalog", "store", signal, (forward) => {
      labels.push("catalog");
      return forward(requestFor("store"));
    });
    const seller = scheduler.run("seller", "orders", "store", signal, (forward) => {
      labels.push("seller");
      return forward(requestFor("store"));
    });
    release();
    await first;
    await Promise.all([catalog, seller]);
    expect(f.starts).toEqual(["store.tcgplayer.com", "store.tcgplayer.com", "store.tcgplayer.com"]);
    expect(labels).toEqual(["first", "seller", "catalog"]);
  });

  it("ages catalog work into a bounded slot behind continuous seller work", async () => {
    const f = fixture();
    const labels: string[] = [];
    const scheduler = f.scheduler();
    const catalog = scheduler.run("catalog", "catalog", "mp-search-api", signal, (forward) => {
      labels.push("catalog");
      return forward(requestFor("mp-search-api"));
    });
    const sellers = Array.from({ length: 12 }, () =>
      scheduler.run("seller", "orders", "mp-search-api", signal, (forward) => {
        labels.push("seller");
        return forward(requestFor("mp-search-api"));
      }),
    );
    await Promise.all([catalog, ...sellers]);
    expect(labels).toContain("catalog");
    expect(f.now()).toBeGreaterThanOrEqual(6_000);
  });

  it("persists adaptive delay and cooldown across scheduler instances", async () => {
    const f = fixture();
    const limited = vi.fn(async () => new Response(null, { status: 429, headers: { "retry-after": "20" } }));
    const first = createTcgplayerScheduler({ indexedDB: f.indexedDB, now: f.now, wait: f.wait, request: limited });
    await first.run("seller", "orders", "mpapi", signal, (forward) => forward(requestFor("mpapi")));
    const second = createTcgplayerScheduler({ indexedDB: f.indexedDB, now: f.now, wait: f.wait, request: limited });
    expect(await second.ready("seller", ["mpapi"])).toBe(false);
    f.advance(19_000);
    expect(await second.ready("seller", ["mpapi"])).toBe(false);
    f.advance(1_000);
    expect(await second.ready("seller", ["mpapi"])).toBe(true);
  });

  it("uses the seller portal's conservative two-second lane", async () => {
    const f = fixture();
    const scheduler = f.scheduler();
    await scheduler.run("seller", "orders", "store", signal, (forward) => forward(requestFor("store")));
    await scheduler.run("seller", "orders", "store", signal, (forward) => forward(requestFor("store")));
    expect(f.now()).toBeGreaterThanOrEqual(2_000);
  });

  it("keeps Retry-After HTTP dates on server time and permits only the registered store stand-in", async () => {
    const f = fixture();
    const scheduler = createTcgplayerScheduler({
      indexedDB: f.indexedDB,
      now: f.now,
      wait: f.wait,
      storeStandIn: "http://127.0.0.1:26175",
      request: f.request,
    });
    expect(retryAfterSeconds("Tue, 15 Dec 2026 12:05:00 GMT", Date.parse("Tue, 15 Dec 2026 12:00:00 GMT"))).toBe(300);
    await scheduler.run("seller", "orders", "store", signal, (forward) =>
      forward(new Request("http://127.0.0.1:26175/export")),
    );
    await expect(
      scheduler.run("seller", "orders", "store", signal, (forward) =>
        forward(new Request("http://127.0.0.1:26174/export")),
      ),
    ).rejects.toThrow("provider-origin-refused");
    expect(f.starts).toEqual(["127.0.0.1"]);
  });

  it("honors abort while queued and persists only logical lane state", async () => {
    const f = fixture();
    const scheduler = f.scheduler();
    await scheduler.run("seller", "orders", "mpapi", signal, (forward) => forward(request("mpapi")));
    const abort = new AbortController();
    const pending = scheduler.run("seller", "orders", "mpapi", abort.signal, (forward) => forward(request("mpapi")));
    abort.abort(new Error("caller cancelled"));
    await expect(pending).rejects.toThrow("caller cancelled");
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = f.indexedDB.open("connector-raw-exports", 6);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const row = await new Promise<unknown>((resolve, reject) => {
      const request = db.transaction("scheduler-state").objectStore("scheduler-state").get("platform");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    expect(JSON.stringify(row)).not.toMatch(/tcgplayer\.com|export|caller cancelled/);
  });

  it("migrates legacy timing conservatively and idempotently", async () => {
    const f = fixture();
    await changeProviderBudget(f.indexedDB, "legacy-connection", () => ({
      next: {
        next: f.now() + 600_000,
        served: {},
        retry: {},
      },
      result: undefined,
    }));
    let releaseWait!: () => void;
    const wait = vi.fn(() => new Promise<void>((resolve) => (releaseWait = resolve)));
    const scheduler = createTcgplayerScheduler({ indexedDB: f.indexedDB, now: f.now, wait, request: f.request });
    await scheduler.activate("new-connection");
    await scheduler.activate("new-connection");
    const pending = scheduler.run("seller", "orders", "order-management-api", signal, (forward) =>
      forward(request("order-management-api")),
    );
    await vi.waitFor(() => expect(wait).toHaveBeenCalled());
    expect(f.starts).toEqual([]);
    f.advance(600_000);
    releaseWait();
    await pending;
    expect(f.starts).toEqual(["order-management-api.tcgplayer.com"]);
  });

  it("retains legacy timing when the scheduler-state write fails, then retries migration", async () => {
    const f = fixture();
    await changeProviderBudget(f.indexedDB, "legacy-connection", () => ({
      next: { next: f.now() + 600_000, served: {}, retry: {} },
      result: undefined,
    }));
    const originalPut = IDBObjectStore.prototype.put;
    let fail = true;
    const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      value,
      key,
    ) {
      if (fail && this.name === "scheduler-state") {
        fail = false;
        throw new Error("injected-scheduler-write-failure");
      }
      return originalPut.call(this, value, key);
    });
    const scheduler = f.scheduler();
    await expect(scheduler.activate("new-connection")).rejects.toThrow("injected-scheduler-write-failure");
    expect(await readLegacyTimingRows(f.indexedDB)).toHaveLength(1);
    put.mockRestore();
    await scheduler.activate("new-connection");
    expect(await scheduler.ready("new-connection", ["order-management-api"])).toBe(true);
  });

  it("fails malformed persisted state without retrying or sending", async () => {
    const f = fixture();
    await putSchedulerState(f.indexedDB, { lanes: { mpapi: { retry: { sales: { due: "bad" } } } } });
    const scheduler = f.scheduler();
    await expect(
      scheduler.run("seller", "orders", "mpapi", signal, (forward) => forward(request("mpapi"))),
    ).rejects.toThrow("tcgplayer-scheduler-state-invalid");
    expect(f.starts).toEqual([]);
  });

  it("resets transient-open recovery attempts after a successful reservation", async () => {
    const f = fixture();
    let failures = 2;
    const open = f.indexedDB.open.bind(f.indexedDB);
    Object.defineProperty(f.indexedDB, "open", {
      configurable: true,
      value: (...args: Parameters<IDBFactory["open"]>) => {
        if (failures > 0) {
          failures -= 1;
          throw new Error("tcgplayer-scheduler-unavailable");
        }
        return open(...args);
      },
    });
    const scheduler = f.scheduler();
    await scheduler.run("seller", "orders", "mp-search-api", signal, (forward) => forward(request("mp-search-api")));
    failures = 2;
    await scheduler.run("seller", "orders", "mp-search-api", signal, (forward) => forward(request("mp-search-api")));
    expect(f.starts).toHaveLength(2);
  });

  it("refuses URL-shaped endpoint keys before they reach durable state", async () => {
    const f = fixture();
    await expect(schedulerRun(f, "https://mpapi.tcgplayer.com/?token=secret")).rejects.toThrow(
      "tcgplayer-endpoint-refused",
    );
    expect(f.starts).toEqual([]);
  });

  it("allows only one send through a reserved slot", async () => {
    const f = fixture();
    const scheduler = f.scheduler();
    await expect(
      scheduler.run("seller", "orders", "mp-search-api", signal, async (forward) => {
        await forward(request("mp-search-api"));
        return forward(request("mp-search-api"));
      }),
    ).rejects.toThrow("provider-slot-refused");
    expect(f.starts).toEqual(["mp-search-api.tcgplayer.com"]);
  });

  it("releases a reserved slot when the caller aborts before send", async () => {
    const f = fixture();
    let release!: () => void;
    const prepared = new Promise<void>((resolve) => (release = resolve));
    const abort = new AbortController();
    const scheduler = f.scheduler();
    const pending = scheduler.run(
      "seller",
      "orders",
      "mpapi",
      abort.signal,
      (forward) => forward(request("mpapi")),
      () => prepared,
    );
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    abort.abort(new Error("caller cancelled"));
    release();
    await expect(pending).rejects.toThrow("caller cancelled");
    expect(f.starts).toEqual([]);
  });

  const sendingTransport = (send: () => Promise<Response>) =>
    vi.fn(async (_request: Request, options?: { beforeSend?: () => boolean | Promise<boolean> }) => {
      if (options?.beforeSend && !(await options.beforeSend())) throw new Error("synthetic last check refused");
      return send();
    });

  it.each([
    {
      refusal: "preparation",
      run: (scheduler: ReturnType<typeof createTcgplayerScheduler>) =>
        scheduler.run(
          "seller",
          "skus",
          "product",
          signal,
          (forward) => forward(request("mp-search-api")),
          async () => {
            throw new Error("synthetic preparation refused");
          },
        ),
    },
    {
      refusal: "the last check before the send",
      run: (scheduler: ReturnType<typeof createTcgplayerScheduler>) =>
        scheduler.run("seller", "skus", "product", signal, (forward) =>
          forward(request("mp-search-api"), { beforeSend: () => false }),
        ),
    },
  ])("does not hold the endpoint when $refusal refuses the read", async ({ run }) => {
    const f = fixture();
    const send = vi.fn(async () => new Response());
    const port = sendingTransport(send);
    const scheduler = createTcgplayerScheduler({ indexedDB: f.indexedDB, now: f.now, wait: f.wait, request: port });
    await expect(run(scheduler)).rejects.toThrow(/synthetic/);
    expect(send).not.toHaveBeenCalled();
    expect(await scheduler.ready("seller", ["product"])).toBe(true);
    await scheduler.run("seller", "skus", "product", signal, (forward) => forward(request("mp-search-api")));
    expect(send).toHaveBeenCalledOnce();
  });

  it("does not hold the endpoint when the transport refuses the request itself", async () => {
    const f = fixture();
    const refused = vi.fn(async () => {
      throw new Error("connector-transport-origin-refused");
    });
    const scheduler = createTcgplayerScheduler({ indexedDB: f.indexedDB, now: f.now, wait: f.wait, request: refused });
    await expect(
      scheduler.run("seller", "skus", "product", signal, (forward) => forward(request("mp-search-api"))),
    ).rejects.toThrow("connector-transport-origin-refused");
    expect(await scheduler.ready("seller", ["product"])).toBe(true);
  });

  it("holds the endpoint when a sent request fails on the network", async () => {
    const f = fixture();
    const port = sendingTransport(async () => {
      throw new TypeError("Failed to fetch");
    });
    const scheduler = createTcgplayerScheduler({ indexedDB: f.indexedDB, now: f.now, wait: f.wait, request: port });
    await expect(
      scheduler.run("seller", "skus", "product", signal, (forward) => forward(request("mp-search-api"))),
    ).rejects.toThrow("Failed to fetch");
    expect(await scheduler.ready("seller", ["product"])).toBe(false);
    f.advance(30_000);
    expect(await scheduler.ready("seller", ["product"])).toBe(true);
  });

  it.each([400, 404])("reads the next product after TCGplayer answers %i for one", async (status) => {
    const f = fixture();
    const answers = [new Response(null, { status }), new Response()];
    const port = vi.fn(async () => answers.shift()!);
    const scheduler = createTcgplayerScheduler({ indexedDB: f.indexedDB, now: f.now, wait: f.wait, request: port });
    const read = () =>
      scheduler.run("seller", "skus", "product", signal, (forward) => forward(request("mp-search-api")));
    expect((await read()).status).toBe(status);
    expect(await scheduler.ready("seller", ["product"])).toBe(true);
    expect((await read()).status).toBe(200);
    expect(port).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403, 429, 500, 502, 503])("holds the endpoint after TCGplayer answers %i", async (status) => {
    const f = fixture();
    const port = vi.fn(async () => new Response(null, { status }));
    const scheduler = createTcgplayerScheduler({ indexedDB: f.indexedDB, now: f.now, wait: f.wait, request: port });
    await scheduler.run("seller", "skus", "product", signal, (forward) => forward(request("mp-search-api")));
    expect(await scheduler.ready("seller", ["product"])).toBe(false);
  });

  it("applies server-clock Retry-After and doubles the adaptive floor", async () => {
    const f = fixture();
    const limited = vi.fn(
      async () =>
        new Response(null, {
          status: 429,
          headers: {
            "retry-after": "Tue, 15 Dec 2026 12:05:00 GMT",
            "x-channel-server-time": "Tue, 15 Dec 2026 12:00:00 GMT",
          },
        }),
    );
    const scheduler = createTcgplayerScheduler({ indexedDB: f.indexedDB, now: f.now, wait: f.wait, request: limited });
    await scheduler.run("seller", "orders", "mp-search-api", signal, (forward) => forward(request("mp-search-api")));
    const state = await readSchedulerState(f.indexedDB);
    expect(state.lanes["mp-search-api"]!.floor).toBe(400);
    expect(await scheduler.ready("seller", ["mp-search-api"])).toBe(false);
    f.advance(300_000);
    expect(await scheduler.ready("seller", ["mp-search-api"])).toBe(true);
  });

  it("lowers the learned AIMD floor by the founder step after ten successes", async () => {
    const f = fixture();
    let limited = true;
    const request = vi.fn(async () =>
      limited ? new Response(null, { status: 429, headers: { "retry-after": "0" } }) : new Response(),
    );
    const scheduler = createTcgplayerScheduler({ indexedDB: f.indexedDB, now: f.now, wait: f.wait, request });
    await scheduler.run("seller", "orders", "infinite-api", signal, (forward) => forward(requestFor("infinite-api")));
    limited = false;
    f.advance(10_000);
    for (let i = 0; i < 10; i++)
      await scheduler.run("seller", "orders", "infinite-api", signal, (forward) => forward(requestFor("infinite-api")));
    const state = await readSchedulerState(f.indexedDB);
    expect(state.lanes["infinite-api"]!.floor).toBe(300);
    expect(state.lanes["infinite-api"]!.delay).toBe(300);
  });

  describe("after TCGplayer turned a price read away", () => {
    const day = 86_400_000;
    const page = { headers: { "content-type": "text/html; charset=utf-8" } };
    const challenge = { "cf-mitigated": "challenge" };
    const hosts = { session: "sp-api", sales: "mpapi", listings: "mp-search-api", product: "mp-search-api" } as const;
    type Endpoint = keyof typeof hosts;
    function answering(f: ReturnType<typeof fixture>, answer: () => Response) {
      const port = vi.fn(async () => answer());
      const scheduler = createTcgplayerScheduler({ indexedDB: f.indexedDB, now: f.now, wait: f.wait, request: port });
      const read = (endpoint: Endpoint, lane: Parameters<typeof scheduler.run>[1] = "market") =>
        scheduler.run("seller", lane, endpoint, signal, (forward) => forward(request(hosts[endpoint])));
      return { port, scheduler, read };
    }

    it.each<[string, Endpoint, () => Response]>([
      ["403 to a sales read", "sales", () => new Response(null, { status: 403 })],
      ["429 to a sales read", "sales", () => new Response(null, { status: 429, headers: { "retry-after": "1" } })],
      ["403 to a listings read", "listings", () => new Response(null, { status: 403 })],
      ["a page in place of sales", "sales", () => new Response("<html>", page)],
      ["a marked challenge", "listings", () => new Response(null, { status: 503, headers: challenge })],
      ["a page with 503", "listings", () => new Response("<html>", { status: 503, ...page })],
      [
        "a firewall's challenge",
        "sales",
        () => new Response(null, { status: 405, headers: { "x-amzn-waf-action": "captcha" } }),
      ],
      ["429 to the seller check", "session", () => new Response(null, { status: 429 })],
      [
        "a marked challenge to the seller check",
        "session",
        () => new Response(null, { status: 403, headers: challenge }),
      ],
    ])("reads no price for a day after %s, also after a restart", async (_name, endpoint, answer) => {
      const f = fixture();
      const refused = answering(f, answer);
      expect(await refused.scheduler.marketStopped()).toBe(false);
      await refused.read(endpoint);
      expect(await refused.scheduler.marketStopped()).toBe(true);

      f.advance(day - 1);
      const restarted = answering(f, () => Response.json({}));
      expect(await restarted.scheduler.marketStopped()).toBe(true);
      for (const next of ["session", "sales", "listings"] as const)
        await expect(restarted.read(next)).rejects.toThrow("tcgplayer-cooling-down");
      expect(restarted.port).not.toHaveBeenCalled();

      f.advance(1);
      expect(await restarted.scheduler.marketStopped()).toBe(false);
      expect((await restarted.read("sales")).status).toBe(200);
    });

    it("sends no price read after one was turned away, also when that could not be stored", async () => {
      const f = fixture();
      const { port, scheduler, read } = answering(f, () => {
        vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => {
          throw new Error("synthetic storage failure");
        });
        return new Response(null, { status: 429 });
      });
      await expect(read("sales")).rejects.toThrow("synthetic storage failure");
      // Asking is enough to store it after all, so it also outlasts a restart.
      expect(await scheduler.marketStopped()).toBe(true);
      expect(await f.scheduler().marketStopped()).toBe(true);
      await expect(read("listings")).rejects.toThrow("tcgplayer-cooling-down");
      expect(port).toHaveBeenCalledOnce();
      vi.restoreAllMocks();
    });

    it("does not send a price read that already had its place when another was turned away", async () => {
      const f = fixture();
      const sent: string[] = [];
      let turnAway!: () => void;
      const port = vi.fn(async (input: Request) => {
        sent.push(new URL(input.url).hostname);
        await new Promise<void>((resolve) => (turnAway = resolve));
        return new Response(null, { status: 429 });
      });
      const scheduler = createTcgplayerScheduler({ indexedDB: f.indexedDB, now: f.now, wait: f.wait, request: port });
      const first = scheduler.run("seller", "market", "sales", signal, (send) => send(request("mpapi")));
      await vi.waitFor(() => expect(port).toHaveBeenCalledOnce());
      let prepared!: () => void;
      const second = scheduler.run(
        "seller",
        "market",
        "listings",
        signal,
        (send) => send(request("mp-search-api")),
        () => new Promise<void>((resolve) => (prepared = resolve)),
      );
      const refused = expect(second).rejects.toThrow("provider-reservation-expired");
      await vi.waitFor(() => expect(prepared).toBeDefined());
      turnAway();
      await first;
      prepared();
      await refused;
      expect(sent).toEqual(["mpapi.tcgplayer.com"]);
    });

    it("goes on with everything else once the host's own cooldown is over", async () => {
      const f = fixture();
      await answering(f, () => new Response(null, { status: 403 })).read("listings");
      f.advance(100_000);
      const { scheduler, read } = answering(f, () => Response.json({}));
      expect(await scheduler.marketStopped()).toBe(true);
      expect((await read("product", "skus")).status).toBe(200);
      expect((await read("session", "history")).status).toBe(200);
      for (const [lane, endpoint, host] of [
        ["orders", "search", "order-management-api"],
        ["readback", "export", "store"],
      ] as const)
        expect((await scheduler.run("seller", lane, endpoint, signal, (send) => send(request(host)))).status).toBe(200);
    });

    it("waits an hour after a redirected price read, and only backs off after a redirected seller check", async () => {
      const redirect = () => new Response(null, { status: 302 });
      for (const [endpoint, wait] of [
        ["sales", 3_600_000],
        ["listings", 3_600_000],
        ["session", 30_000],
      ] as const) {
        const f = fixture();
        const { scheduler, read } = answering(f, redirect);
        await read(endpoint);
        expect(await scheduler.marketStopped()).toBe(false);
        f.advance(wait - 1);
        expect(await scheduler.ready("seller", [endpoint])).toBe(false);
        f.advance(1);
        expect(await scheduler.ready("seller", [endpoint])).toBe(true);
      }
    });

    it("waits an hour after a redirect that arrives once the read's time is up", async () => {
      const f = fixture();
      const window = new AbortController();
      const scheduler = createTcgplayerScheduler({
        indexedDB: f.indexedDB,
        now: f.now,
        wait: f.wait,
        request: async () => {
          window.abort(new Error("window over"));
          return new Response(null, { status: 302 });
        },
      });
      await scheduler.run("seller", "market", "sales", window.signal, (send) => send(request(hosts.sales)));
      f.advance(3_599_999);
      expect(await scheduler.ready("seller", ["sales"])).toBe(false);
      f.advance(1);
      expect(await scheduler.ready("seller", ["sales"])).toBe(true);
    });

    it("counts a refusal of another read on a price host, but not the catalog's own", async () => {
      for (const [lane, stopped] of [
        ["skus", true],
        ["catalog", false],
      ] as const) {
        const { scheduler, read } = answering(fixture(), () => new Response(null, { status: 403 }));
        await read("product", lane);
        expect(await scheduler.marketStopped()).toBe(stopped);
      }
    });

    it.each<[string, Endpoint, () => Response]>([
      ["a card it does not know", "sales", () => new Response(null, { status: 404 })],
      ["a failure of its own", "listings", () => new Response(null, { status: 503 })],
      ["a failing gateway's page", "sales", () => new Response("<html>", { status: 502, ...page })],
      ["nobody signed in", "session", () => new Response(null, { status: 403 })],
      ["prices", "sales", () => Response.json({})],
    ])("does not stop for %s", async (_name, endpoint, answer) => {
      const { scheduler, read } = answering(fixture(), answer);
      await read(endpoint);
      expect(await scheduler.marketStopped()).toBe(false);
    });
  });
});

async function schedulerRun(f: ReturnType<typeof fixture>, endpoint: string) {
  return f.scheduler().run("seller", "orders", endpoint, signal, (forward) => forward(request("mpapi")));
}

function requestFor(host: string) {
  return new Request(`https://${host}.tcgplayer.com/`);
}
