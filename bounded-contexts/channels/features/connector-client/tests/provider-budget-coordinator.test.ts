import { describe, expect, it, vi } from "vitest";
import { createProviderBudget, type ProviderRequest } from "../domain/provider-budget";
import { liveExportFixture } from "./live-export-test-support";
import { pullFixture } from "./connector-order-pull-test-support";
import { mutatedStagedImport } from "./coordinator-mutation-support";

describe("coordinator provider authority", () => {
  const signal = new AbortController().signal;
  it("grants one request per send and none after returning", async () => {
    const f = await liveExportFixture();
    const transport = vi.fn(async () => new Response());
    const budget = createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      request: transport,
      wait: async (ms) => f.setNow(f.now() + ms),
    });
    const req = new Request("https://order-management-api.tcgplayer.com/orders/1");
    let retained!: ProviderRequest;
    await budget.run("a", "orders", "detail", signal, async (send) => {
      const result = await send(req);
      await expect(send(req)).rejects.toThrow("provider-slot-refused");
      return result;
    });
    await budget.run("a", "orders", "detail", signal, async (send) => {
      retained = send;
    });
    await expect(retained(req)).rejects.toThrow("provider-slot-refused");
    // The budget asks beforeSend to learn when the request actually leaves.
    expect(transport).toHaveBeenCalledExactlyOnceWith(req, { beforeSend: expect.any(Function) });
  });
  it.each([
    ["session", "sp-api"],
    ["search", "order-management-api"],
    ["detail", "order-management-api"],
    ["export", "store"],
    ["publication", "store"],
    ["product", "mp-search-api"],
    ["listings", "mp-search-api"],
    ["sales", "mpapi"],
  ] as const)("binds %s to its exact provider origin without backing off a local refusal", async (endpoint, host) => {
    const f = await liveExportFixture();
    const request = vi.fn(async () => new Response());
    const budget = createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      request,
      wait: async (ms) => f.setNow(f.now() + ms),
    });
    const run = (url: string) => budget.run("a", "orders", endpoint, signal, (send) => send(new Request(url)));
    const wrong = host === "mp-search-api" ? "store" : "mp-search-api";
    for (const url of [
      `https://${wrong}.tcgplayer.com/`,
      `https://${host}.tcgplayer.com:8443/`,
      `http://${host}.tcgplayer.com/`,
      "http://127.0.0.1:46175/",
    ]) {
      await expect(run(url)).rejects.toThrow("provider-origin-refused");
      expect(await budget.ready("a", [endpoint])).toBe(true);
    }
    expect(request).not.toHaveBeenCalled();
    await run(`https://${host}.tcgplayer.com/`);
    expect(request).toHaveBeenCalledOnce();
  });
  it("permits only the registered loopback portal as a store stand-in", async () => {
    const f = await liveExportFixture();
    const request = vi.fn(async () => new Response());
    const budget = createProviderBudget({
      indexedDB: f.indexedDB,
      now: f.now,
      request,
      storeStandIn: "http://127.0.0.1:46175",
      wait: async (ms) => f.setNow(f.now() + ms),
    });
    const run = (port: number) =>
      budget.run("a", "readback", "export", signal, (send) => send(new Request(`http://127.0.0.1:${port}/`)));
    await expect(run(46174)).rejects.toThrow("provider-origin-refused");
    await run(46175);
    expect(request).toHaveBeenCalledOnce();
  });
  it("rejects a send with the caller's abort reason even after the slot was granted", async () => {
    const f = await liveExportFixture();
    const request = vi.fn(async () => new Response());
    const budget = createProviderBudget({ indexedDB: f.indexedDB, now: f.now, request, wait: async () => {} });
    const abort = new AbortController();
    const reason = new Error("caller cancelled");
    let sent!: Promise<Response>;
    const job = budget.run("a", "orders", "detail", abort.signal, (send) => {
      abort.abort(reason);
      sent = send(new Request("https://order-management-api.tcgplayer.com/orders/1"));
      return sent;
    });
    await expect(job).rejects.toBe(reason);
    await expect(sent).rejects.toBe(reason);
    expect(request).not.toHaveBeenCalled();
  });
  it("surfaces a raw request as a wiring error even inside a reader that handles network errors", async () => {
    const f = await liveExportFixture();
    f.platform.claims.push(await f.claim());
    const raw = mutatedStagedImport({ coordinator: [["(send) => send(read())", "() => ports.request(read())"]] });
    await expect(f.coordinator(raw.createConnectorOperationCoordinator).coordinate(f.input)).rejects.toThrow(
      "unbudgeted-provider-request",
    );
    expect(f.provider.calls).toHaveLength(0);
    expect(f.platform.reports).toHaveLength(0);
  });
  it("keeps a cooling export prepared until the cooldown expires", async () => {
    const f = await liveExportFixture();
    const budget = createProviderBudget({ indexedDB: f.indexedDB, now: f.now, wait: async () => {} });
    await budget.run(
      f.input.connectionId,
      "readback",
      "export",
      signal,
      async () => new Response(null, { status: 429 }),
    );
    f.platform.claims.push(await f.claim());
    expect(await f.coordinator().coordinate(f.input)).toMatchObject({ outcome: "ok", waitingForWindow: true });
    expect(f.provider.calls).toHaveLength(0);
    expect(f.platform.reports).toHaveLength(0);
    expect((await f.journal.read(f.input.connectionId)).members[0].state).toBe("prepared");
    f.setNow(f.now() + 30_000);
    await f.coordinator().coordinate(f.input);
    expect(f.provider.calls).toHaveLength(1);
    expect(f.lastOutcome()).toMatchObject({ kind: "live-export-complete" });
  });
  it.each(["session", "search", "detail"] as const)(
    "preflights the actual %s endpoint before opening a recovery window",
    async (endpoint) => {
      const f = await pullFixture();
      f.dispatch.mockImplementation(async (_unit, _signal, pull) => {
        await pull!.save(f.handoff);
        throw new Error("synthetic interruption");
      });
      await f.coordinator().coordinate(f.input);
      const budget = createProviderBudget({ indexedDB: f.indexedDB, now: f.now, wait: async () => {} });
      await budget.run(
        f.input.connectionId,
        "orders",
        endpoint,
        signal,
        async () => new Response(null, { status: 503 }),
      );
      const provider = vi.fn(async () => new Response());
      f.ports.executors = [
        {
          ...f.executor,
          reconcileAmbiguous: async (_unit, pull) => {
            await pull!.read(endpoint, provider);
            return pull!.result("completeness-unproven");
          },
        },
      ];
      const phases: string[] = [];
      const platform = f.request.getMockImplementation()!;
      f.request.mockImplementation(async (req) => {
        const window = req.url.endsWith("/claim") && (await req.clone().json()).providerWindow;
        if (window) phases.push(window.phase);
        return platform(req);
      });
      expect(await f.coordinator().coordinate(f.input)).toMatchObject({ outcome: "ok", waitingForWindow: true });
      expect(phases).toEqual([]);
      expect(provider).not.toHaveBeenCalled();
      f.setNow(f.now() + 30_000);
      await f.coordinator().coordinate(f.input);
      expect(phases).toEqual(["begin", "complete"]);
      expect(provider).toHaveBeenCalledOnce();
    },
  );
  it("releases the server window if a concurrent cooldown prevents a recovery send after begin", async () => {
    const f = await pullFixture();
    f.dispatch.mockImplementation(async (_unit, _signal, pull) => {
      await pull!.save(f.handoff);
      throw new Error("synthetic interruption");
    });
    await f.coordinator().coordinate(f.input);
    const provider = vi.fn(async () => new Response());
    f.ports.executors = [
      {
        ...f.executor,
        reconcileAmbiguous: async (_unit, pull) => {
          await pull!.read("detail", provider);
          return pull!.result("completeness-unproven");
        },
      },
    ];
    const phases: string[] = [];
    const platform = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (req) => {
      const window = req.url.endsWith("/claim") && (await req.clone().json()).providerWindow;
      if (window) {
        phases.push(window.phase);
        if (phases.length === 1) {
          const concurrent = createProviderBudget({ indexedDB: f.indexedDB, now: f.now, wait: async () => {} });
          await concurrent.run(
            f.input.connectionId,
            "history",
            "detail",
            signal,
            async () => new Response(null, { status: 429 }),
          );
        }
      }
      return platform(req);
    });
    expect(await f.coordinator().coordinate(f.input)).toMatchObject({ outcome: "ok", waitingForWindow: true });
    expect(phases).toEqual(["begin", "complete"]);
    expect(provider).not.toHaveBeenCalled();
    f.setNow(f.now() + 30_000);
    await f.coordinator().coordinate(f.input);
    expect(provider).toHaveBeenCalledOnce();
    expect(phases).toEqual(["begin", "complete", "begin", "complete"]);
  });
});
