import { describe, expect, it } from "vitest";
import { coordinatorFixture } from "./coordinator-test-support";
import { liveExportFixture } from "./live-export-test-support";

describe("connector dispatch window", () => {
  it("negotiates the dispatch window protocol on every claim", async () => {
    const f = await coordinatorFixture();
    await f.coordinator().coordinate(f.input);
    const claims = f.request.mock.calls.map(([request]) => request).filter((request) => request.url.endsWith("/claim"));
    expect(claims.length).toBeGreaterThan(1);
    for (const request of claims) expect(request.headers.get("X-Channel-Dispatch-Protocol")).toBe("1");
  });
  it.each([401, 403])("preserves the normal authorization outcome for a refused window (%i)", async (status) => {
    const f = await coordinatorFixture();
    f.request
      .mockImplementationOnce(f.request.getMockImplementation()!)
      .mockResolvedValueOnce(new Response(null, { status }));
    const result = await f.coordinator().coordinate(f.input);
    expect(result).toMatchObject({
      outcome: status === 401 ? "invalid-credential" : "authorization-refused",
    });
    // The pairing's own request was refused, which is what the status reports as refused work.
    expect(result).not.toHaveProperty("inboundOnly");
    expect(f.dispatchOnce).not.toHaveBeenCalled();
  });

  it("reports a refused claim as the pairing's own refusal and asks nothing more", async () => {
    const f = await coordinatorFixture();
    f.request.mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect(await f.coordinator().coordinate(f.input)).toEqual({ outcome: "authorization-refused" });
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.request.mock.calls[0]![0].url.endsWith("/claim")).toBe(true);
    expect(f.dispatchOnce).not.toHaveBeenCalled();
  });

  it("requests a full minute of cooldown after a throttled Live export, without retrying the download", async () => {
    const f = await liveExportFixture();
    const platform = f.request.getMockImplementation()!;
    const controls: unknown[] = [];
    f.request.mockImplementation(async (req) => {
      if (req.url.endsWith("/claim")) {
        const window = (await req.clone().json()).providerWindow;
        if (window) controls.push(window);
      }
      return platform(req);
    });
    f.platform.claims.push(await f.claim());
    f.provider.reply = () => ({ status: 429 });
    await f.coordinator().coordinate(f.input);
    expect(f.provider.calls).toHaveLength(1);
    expect(controls).toMatchObject([
      { phase: "begin", cooldownMs: 10_000 },
      { phase: "complete", cooldownMs: 60_000 },
    ]);
  });

  it("keeps a second profile prepared across restarts and shares one budget across executors, not sellers", async () => {
    const first = await coordinatorFixture();
    const replacement = await liveExportFixture();
    replacement.platform.claims.push(await replacement.claim());
    const other = await coordinatorFixture("operation", {
      connectionId: "connection-2",
      pairingId: "pairing-2",
      at: first.now(),
    });
    const busy = new Map<string, number>();
    let now = first.now();
    const windows: string[] = [];
    for (const f of [first, replacement, other]) {
      const platform = f.request.getMockImplementation()!;
      f.request.mockImplementation(async (req) => {
        if (!req.url.endsWith("/claim")) return platform(req);
        const window = (await req.clone().json()).providerWindow;
        if (!window) return platform(req);
        // The replacement profile belongs to the first seller; only the third fixture is another seller.
        const key = f === other ? "another-seller" : "one-seller";
        windows.push(window.phase);
        const allowed = window.phase === "complete" || (busy.get(key) ?? 0) <= now;
        if (allowed) busy.set(key, now + (window.phase === "complete" ? 10_000 : 1_800_000));
        return Response.json(
          { reservation: null, pollWindowSeconds: 60 },
          {
            headers: allowed ? { "X-Channel-Provider-Window": window.nonce } : {},
          },
        );
      });
    }
    await first.coordinator().coordinate(first.input);
    expect(first.dispatchOnce).toHaveBeenCalledOnce();
    await replacement.coordinator().coordinate(replacement.input);
    expect(replacement.provider.calls).toHaveLength(0);
    expect((await replacement.journal.read(replacement.input.connectionId)).members[0].state).toBe("prepared");
    await other.coordinator().coordinate(other.input);
    expect(other.dispatchOnce).toHaveBeenCalledOnce();
    now += 9_999;
    await replacement.coordinator().coordinate(replacement.input);
    expect(replacement.provider.calls).toHaveLength(0);
    now++;
    await replacement.coordinator().coordinate(replacement.input);
    expect(replacement.provider.calls).toHaveLength(1);
    expect(windows.filter((phase) => phase === "complete")).toHaveLength(3);
  });

  it.each(["lost", "stale", "revoked"])("never starts a dispatch with a %s permit", async (failure) => {
    const f = await coordinatorFixture();
    const platform = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (req) => {
      if (!req.url.endsWith("/claim")) return platform(req);
      const window = (await req.clone().json()).providerWindow;
      if (!window) return platform(req);
      if (failure === "lost") throw new Error("synthetic-response-lost");
      if (failure === "revoked") f.setAuthority("absent");
      return Response.json(
        { reservation: null, pollWindowSeconds: 60 },
        {
          headers: { "X-Channel-Provider-Window": failure === "stale" ? "stale" : window.nonce },
        },
      );
    });
    await f.coordinator().coordinate(f.input);
    expect(f.dispatchOnce).not.toHaveBeenCalled();
    expect((await f.journal.read(f.input.connectionId)).members[0].state).toBe("prepared");
  });
});
