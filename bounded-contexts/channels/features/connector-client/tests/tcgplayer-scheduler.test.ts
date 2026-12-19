import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { createTcgplayerScheduler, retryAfterSeconds } from "../domain/tcgplayer-scheduler";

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
      storeStandIn: "http://127.0.0.1:46175",
      request: f.request,
    });
    expect(retryAfterSeconds("Tue, 15 Dec 2026 12:05:00 GMT", Date.parse("Tue, 15 Dec 2026 12:00:00 GMT"))).toBe(300);
    await scheduler.run("seller", "orders", "store", signal, (forward) =>
      forward(new Request("http://127.0.0.1:46175/export")),
    );
    await expect(
      scheduler.run("seller", "orders", "store", signal, (forward) =>
        forward(new Request("http://127.0.0.1:46174/export")),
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
});

function requestFor(host: string) {
  return new Request(`https://${host}.tcgplayer.com/`);
}
