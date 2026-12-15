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
    const req = new Request("https://synthetic-provider.invalid/detail");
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
  it("refuses a raw request even inside a scheduled callback", async () => {
    const f = await liveExportFixture();
    f.platform.claims.push(await f.claim());
    const raw = mutatedStagedImport({ coordinator: [["(send) => send(read())", "() => ports.request(read())"]] });
    await f.coordinator(raw.createConnectorOperationCoordinator).coordinate(f.input);
    expect(f.provider.calls).toHaveLength(0);
    expect(f.lastOutcome()).toMatchObject({ reason: "download-unproven" });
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
