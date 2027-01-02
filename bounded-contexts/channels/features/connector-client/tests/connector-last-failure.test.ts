import { describe, expect, it, vi } from "vitest";
import { createConnectorBackground } from "../domain/connector-background";
import { createConnectorOperationCoordinator } from "../domain/operation-coordinator";
import type { ConnectorFailureKind } from "../domain/connector-failure";
import { backgroundFixture } from "./connector-background-test-support";
import { coordinatorFixture } from "./coordinator-test-support";
import { floorFixture } from "./staged-import-floor-test-support";

const instant = Date.parse("2026-10-07T12:00:00.000Z");
const sessionKey = "channel-connector-last-failure";

/** The real coordinator behind the real background, as a build composes them, with a synthetic platform. */
async function connector(access?: "granted") {
  const f = await coordinatorFixture("operation", {
    connectionId: "connection_A",
    pairingId: "pairing-1",
    at: instant,
  });
  const [claim] = f.claims.splice(0) as [typeof f.claim];
  const granted = async () => access;
  const coordinator = createConnectorOperationCoordinator({
    ...f.ports,
    ...(access ? { historyAccess: granted, skuAccess: granted } : {}),
  });
  const b = backgroundFixture("paired-idle", { coordinate: vi.fn(coordinator.coordinate) });
  const at = new Date(b.ports.clock.now()).toISOString();
  const calls = async (path: string) =>
    Promise.all(
      f.request.mock.calls
        .filter(([request]) => request.url.endsWith(path))
        .map(([request]) => request.clone().json() as Promise<Record<string, unknown>>),
    );
  return {
    f,
    b,
    claim,
    at,
    wake: () => b.alarm("connector-work"),
    failure: async () => (await b.background.status()).lastFailure,
    claims: async () => (await calls("/claim")).filter((body) => !("providerWindow" in body)),
    windows: async () => (await calls("/claim")).filter((body) => "providerWindow" in body),
    /** The same work offered again, as the server does once it was handed back or its lease ended. */
    again: (generation: number) => ({
      ...claim,
      reservationId: `reservation-${generation}`,
      operations: claim.operations.map((operation) => ({
        ...operation,
        attemptId: `attempt-${generation}`,
        claimGeneration: generation,
      })),
    }),
  };
}

/** Offers one order-history read on the next work claim, and answers TCGplayer's two reads as told. */
function offerHistory({ f }: Awaited<ReturnType<typeof connector>>, session: () => Response, orders: () => Response) {
  const platform = f.request.getMockImplementation()!;
  const provider: string[] = [];
  const answers: unknown[] = [];
  let offered = false;
  f.request.mockImplementation(async (request) => {
    const { origin, pathname } = new URL(request.url);
    if (origin !== f.ports.platformOrigin) {
      const account = pathname.startsWith("/account/");
      provider.push(account ? "session" : "orders");
      return account ? session() : orders();
    }
    if (pathname.endsWith("/ingest")) {
      answers.push((await request.json()).result.kind);
      return new Response("{}");
    }
    const response = await platform(request);
    if (!offered || !pathname.endsWith("/claim")) return response;
    offered = false;
    const work = {
      scanId: "11111111-1111-4111-8111-111111111111",
      lease: "22222222-2222-4222-8222-222222222222",
      offset: 0,
      seller: null,
      orderNumber: null,
      expiresAt: f.now() + 120_000,
    };
    const headers = new Headers(response.headers);
    headers.set("X-Channel-History", JSON.stringify(work));
    return new Response(response.body, { headers });
  });
  return {
    provider,
    answers,
    offer: () => {
      offered = true;
    },
  };
}

describe("connector-last-failure", () => {
  it.each([
    ["the browser is offline", async () => Promise.reject(new TypeError("Failed to fetch https://private.invalid"))],
    ["Chase Sets is down", async () => new Response("private body", { status: 503 })],
    ["Chase Sets is busy", async () => new Response(null, { status: 429 })],
  ])("keeps the time and kind when %s, through a restart, until Chase Sets answers", async (_name, answer) => {
    const { f, b, at, wake, failure } = await connector();
    await wake();
    expect(await failure()).toBeUndefined();
    const scheduled = vi.mocked(b.ports.alarms.create).mock.calls.length;
    f.request.mockImplementationOnce(answer);
    await wake();
    const lastFailure = { kind: "chase-sets-unavailable", at };
    expect(await failure()).toEqual(lastFailure);
    expect(b.ports.action.setBadge).toHaveBeenLastCalledWith(expect.objectContaining({ lastFailure }));
    expect(b.ports.action.setTitle).toHaveBeenLastCalledWith(expect.objectContaining({ lastFailure }));
    // Only the connection, the kind and the time are kept, and nothing asks the platform sooner.
    expect(b.session.rows()).toEqual({ [sessionKey]: { connectionId: "connection_A", ...lastFailure } });
    expect(b.ports.alarms.create).toHaveBeenCalledTimes(scheduled);
    expect(b.ports.transport.coordinate).toHaveBeenCalledTimes(2);
    const restarted = createConnectorBackground(b.ports);
    expect((await restarted.status()).lastFailure).toEqual(lastFailure);

    await b.alarm("connector-work");
    expect((await restarted.status()).lastFailure).toBeUndefined();
    expect(b.session.rows()).toEqual({});
  });

  it("keeps a run that threw, still lets it reject, and clears it on the next clean run", async () => {
    const { b, at, wake, failure } = await connector();
    vi.mocked(b.ports.transport.coordinate!).mockRejectedValueOnce(new Error("private failure detail"));
    await expect(wake()).rejects.toThrow("private failure detail");
    expect(await failure()).toEqual({ kind: "stopped", at });
    expect(JSON.stringify(b.session.rows())).not.toContain("private");
    await wake();
    expect(await failure()).toBeUndefined();
  });

  it("hands back work it could not prepare, once, and still asks for other work", async () => {
    const { f, claim, at, wake, failure, claims, windows, again } = await connector();
    f.claims.push(claim);
    f.prepare.mockRejectedValueOnce(new Error("private preparation detail"));
    await wake();
    expect(await failure()).toEqual({ kind: "work-not-started", at });
    expect(f.reports.map((body) => JSON.parse(body))).toEqual([
      {
        reservationId: "reservation-1",
        outcomes: [
          {
            operationId: "operation-1",
            attemptId: "attempt-1",
            claimGeneration: 1,
            desiredStateSequence: 1,
            outcome: { kind: "abandoned", reason: "claimant-cancelled" },
          },
        ],
      },
    ]);
    // Nothing went out, and this wake does not ask for the same kind of work again.
    expect(f.dispatchOnce).not.toHaveBeenCalled();
    expect(await windows()).toEqual([]);
    const asked = await claims();
    expect(asked).toHaveLength(2);
    expect(asked[0]).toMatchObject({ capabilities: ["publish"] });
    expect(asked[1]).not.toHaveProperty("capabilities");

    // The next wake takes it up again and finishes it.
    f.claims.push(again(2));
    await wake();
    expect(f.dispatchOnce).toHaveBeenCalledTimes(1);
    expect(f.reports).toHaveLength(2);
    expect(await failure()).toBeUndefined();
  });

  it("work that can never be prepared does not hold up another kind in the same wake", async () => {
    const f = await coordinatorFixture();
    f.ports.executors.push({
      ...f.executor,
      key: "update",
      accepts: [["update", "draft"]],
      prepare: async () => ({ ready: true }),
    });
    f.prepare.mockRejectedValue(new Error("private preparation detail"));
    const operation = { ...f.claim.operations[0], operationId: "operation-2", operationKind: "update" as const };
    f.claims.push({ ...f.claim, reservationId: "reservation-2", operations: [operation] });
    const events: string[] = [];
    await f.coordinator().coordinate({ ...f.input, observe: (event) => events.push(event) });
    const claims = await Promise.all(
      f.request.mock.calls
        .filter(([request]) => request.url.endsWith("/claim"))
        .map(([request]) => request.clone().json()),
    );
    expect(claims.filter((body) => !body.providerWindow).map((body) => body.capabilities)).toEqual([
      ["publish", "update"],
      ["update"],
      ["update"],
    ]);
    expect(f.dispatchOnce).toHaveBeenCalledTimes(1);
    expect(events.filter((event) => event !== "answered")).toEqual(["reported", "work-not-started", "finished"]);
  });

  it("never hands back work whose record this version refuses; it pauses as before", async () => {
    const { f, b, claim, wake } = await connector();
    const { refuse } = await import("../domain/operation-protocol");
    f.claims.push(claim);
    f.prepare.mockImplementationOnce(async () => refuse());
    await wake();
    expect(f.reports).toEqual([]);
    expect(await b.background.status()).toMatchObject({ state: "paused", pauseReason: "protocol-violation" });
  });

  it("keeps a change TCGplayer did not confirm until later work finishes", async () => {
    const { f, claim, at, wake, failure, windows, again } = await connector();
    f.claims.push(claim);
    f.dispatchOnce.mockRejectedValueOnce(new Error("private dispatch detail"));
    await wake();
    const unconfirmed = { kind: "change-not-confirmed", at };
    expect(await failure()).toEqual(unconfirmed);
    // It may have changed TCGplayer, so it is never handed back as not started.
    expect(f.reports).toEqual([]);
    expect(await windows()).toHaveLength(1);
    await wake();
    expect(JSON.parse(f.reports[0]!).outcomes[0].outcome).toEqual({ kind: "outcome-unknown" });
    expect(await failure()).toEqual(unconfirmed);
    await wake();
    expect(await failure()).toEqual(unconfirmed);
    expect(f.dispatchOnce).toHaveBeenCalledTimes(1);

    const next = again(2);
    f.claims.push({ ...next, operations: next.operations.map((row) => ({ ...row, operationId: "operation-2" })) });
    await wake();
    expect(f.dispatchOnce).toHaveBeenCalledTimes(2);
    expect(await failure()).toBeUndefined();
  });

  it("says Chase Sets did not confirm a result, sends the same one again, then clears it", async () => {
    const { f, claim, at, wake, failure } = await connector();
    f.claims.push(claim);
    const answer = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (request) =>
      request.url.endsWith("/report") ? new Response(null, { status: 503 }) : answer(request),
    );
    await wake();
    expect(await failure()).toEqual({ kind: "result-not-confirmed", at });
    f.request.mockImplementation(answer);
    await wake();
    expect(f.dispatchOnce).toHaveBeenCalledTimes(1);
    expect(f.reports).toHaveLength(1);
    expect(await failure()).toBeUndefined();
  });

  it.each(
    (["change-not-confirmed", "sign-in", "wrong-seller"] as const).flatMap((kind) =>
      (["chase-sets-unavailable", "stopped", "result-not-confirmed"] as const).map((later) => [kind, later] as const),
    ),
  )("keeps %s when %s follows, and after Chase Sets answers again", async (kind, later) => {
    const { f, b, at, wake, failure } = await connector();
    const coordinate = vi.mocked(b.ports.transport.coordinate!);
    coordinate.mockImplementationOnce(async (input) => {
      input.observe?.(kind);
      return { outcome: "unknown" };
    });
    await wake();
    expect(await failure()).toEqual({ kind, at });
    if (later === "chase-sets-unavailable") {
      f.request.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      await wake();
    } else if (later === "stopped") {
      coordinate.mockRejectedValueOnce(new Error("private failure detail"));
      await expect(wake()).rejects.toThrow("private failure detail");
    } else {
      coordinate.mockImplementationOnce(async (input) => {
        input.observe?.(later);
        return { outcome: "unknown" };
      });
      await wake();
    }
    expect(await failure()).toEqual({ kind, at });
    // An ordinary run that Chase Sets answers says nothing about TCGplayer.
    await wake();
    expect(await failure()).toEqual({ kind, at });
  });

  it("keeps an unconfirmed change when a later export or order pull completes", async () => {
    const { reportEvent, standingFailure } = await import("../domain/connector-failure");
    const at = "2026-10-07T12:00:00.000Z";
    const after = (kind: ConnectorFailureKind, outcome: string) => {
      const event = reportEvent([{ outcome: { kind: outcome } }] as unknown as Parameters<typeof reportEvent>[0]);
      return standingFailure({ connectionId: "connection_A", kind, at }, event ? [event] : [], "connection_A", at);
    };
    for (const read of [
      "live-export-complete",
      "order-pull-complete",
      "order-pull-gaps",
      "order-pull-pending",
      "continuation-required",
    ]) {
      expect(after("change-not-confirmed", read)).toMatchObject({ kind: "change-not-confirmed" });
      for (const kind of ["work-not-started", "read-failed", "sign-in", "wrong-seller"] as const)
        expect(after(kind, read)).toBeNull();
    }
    expect(after("change-not-confirmed", "applied")).toBeNull();
    for (const finished of ["live-export-complete", "applied"])
      expect(after("market-refused", finished)).toMatchObject({ kind: "market-refused" });
  });

  it("says price checks stopped, since when, until they go on, and in place of a failed read only", async () => {
    const { standingFailure } = await import("../domain/connector-failure");
    const first = "2026-10-07T12:00:00.000Z";
    const later = "2026-10-07T13:00:00.000Z";
    const stopped = { connectionId: "connection_A", kind: "market-refused", at: first } as const;
    const next = (
      ...[kept, ...events]: [Parameters<typeof standingFailure>[0], ...Parameters<typeof standingFailure>[1]]
    ) => standingFailure(kept, events, "connection_A", later);
    expect(standingFailure(null, ["answered", "market-refused"], "connection_A", first)).toEqual(stopped);
    expect(next(stopped, "answered", "read", "finished", "market-refused")).toEqual(stopped);
    expect(next(stopped, "market-open")).toBeNull();
    expect(next({ ...stopped, kind: "read-failed" }, "market-refused")).toEqual({ ...stopped, at: later });
    for (const kind of ["chase-sets-unavailable", "sign-in"] as const) {
      expect(next(stopped, kind)).toMatchObject({ kind, at: later });
      expect(next({ ...stopped, kind }, "market-refused")).toMatchObject({ kind, at: first });
      expect(next({ ...stopped, kind }, "market-open")).toMatchObject({ kind, at: first });
    }
  });

  it.each([
    ["refuses", async () => new Response(null, { status: 503 })],
    ["cannot be reached for", async () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("says Chase Sets was unavailable when it %s the staged import policy", async (_name, answer) => {
    const f = await floorFixture();
    const platform = f.request.getMockImplementation()!;
    f.request.mockImplementation(async (request) =>
      request.url.includes("dispatch-policy") ? answer() : platform(request),
    );
    const events: string[] = [];
    const run = createConnectorOperationCoordinator(f.ports);
    expect((await run.coordinate({ ...f.input, observe: (event) => events.push(event) })).outcome).toBe("unknown");
    expect(events.filter((event) => event !== "answered")).toEqual(["chase-sets-unavailable"]);
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(f.starts).toEqual([]);
  });

  it("still says the extension stopped when its own staged import plan is refused", async () => {
    const f = await floorFixture([600_001]);
    const events: string[] = [];
    const run = createConnectorOperationCoordinator(f.ports);
    await run.coordinate({ ...f.input, observe: (event) => events.push(event) });
    expect(events.filter((event) => event !== "answered")).toEqual(["stopped"]);
    expect(f.policyReads).toEqual([]);
  });

  it("keeps a TCGplayer read that failed through idle runs until TCGplayer answers one", async () => {
    const c = await connector("granted");
    const { f, at, wake, failure } = c;
    let signedIn = false;
    const { provider, answers, offer } = offerHistory(
      c,
      () =>
        signedIn ? Response.json({ seller: { sellerKey: "synthetic-seller" } }) : new Response(null, { status: 401 }),
      () => Response.json({ orders: [], totalOrders: 0 }),
    );
    offer();
    await wake();
    expect(answers).toEqual(["sign-in"]);
    expect(await failure()).toEqual({ kind: "sign-in", at });
    // An idle run proves only that Chase Sets answers, and it reads nothing from TCGplayer to find out more.
    await wake();
    expect(await failure()).toEqual({ kind: "sign-in", at });
    expect(provider).toEqual(["session"]);
    offer();
    signedIn = true;
    f.setNow(f.now() + 15 * 60_000);
    await wake();
    expect(answers).toEqual(["sign-in", "page"]);
    expect(await failure()).toBeUndefined();
  });

  it.each([
    ["sign-in", "read-failed"],
    ["wrong-seller", "read-failed"],
    // Signing in proves nothing about an earlier change.
    ["change-not-confirmed", "change-not-confirmed"],
  ] as const)("after %s, a read that proves the sign-in and then fails leaves %s", async (kind, left) => {
    const c = await connector("granted");
    const { b, at, wake, failure } = c;
    const { provider, answers, offer } = offerHistory(
      c,
      () => Response.json({ seller: { sellerKey: "synthetic-seller" } }),
      () => new Response(null, { status: 503 }),
    );
    vi.mocked(b.ports.transport.coordinate!).mockImplementationOnce(async (input) => {
      input.observe?.(kind);
      return { outcome: "unknown" };
    });
    await wake();
    expect(await failure()).toEqual({ kind, at });
    offer();
    await wake();
    expect(answers).toEqual(["unavailable"]);
    expect(await failure()).toEqual({ kind: left, at });
    // The proof comes from the read already being made; nothing more is asked of TCGplayer.
    expect(provider).toEqual(["session", "orders"]);
  });

  /** A paired browser whose last run said `kind`. */
  async function failed(kind: ConnectorFailureKind) {
    const c = await connector();
    vi.mocked(c.b.ports.transport.coordinate!).mockImplementationOnce(async (input) => {
      input.observe?.(kind);
      return { outcome: "unknown" };
    });
    await c.wake();
    expect(await c.failure()).toEqual({ kind, at: c.at });
    return c;
  }

  it("ends an unconfirmed change once the toolbar button opened the connection page to check it", async () => {
    const { b, failure } = await failed("change-not-confirmed");
    const { coordinate, request } = b.ports.transport;
    const count = (call: unknown) => vi.mocked(call as typeof request).mock.calls.length;
    const before = [coordinate, request, b.ports.alarms.create, b.ports.alarms.clear].map(count);
    await b.click();
    expect(vi.mocked(b.ports.action.openPage).mock.calls).toEqual([
      [`${b.ports.transport.platformOrigin}/account/channels/connection_A`],
    ]);
    expect(await failure()).toBeUndefined();
    expect(b.session.rows()).toEqual({});
    expect(b.ports.action.setBadge).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ lastFailure: expect.anything() }),
    );
    expect(b.ports.action.setTitle).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ lastFailure: expect.anything() }),
    );
    // Opening the page asks neither TCGplayer nor Chase Sets for anything, and moves no alarm.
    expect([coordinate, request, b.ports.alarms.create, b.ports.alarms.clear].map(count)).toEqual(before);
    expect((await createConnectorBackground(b.ports).status()).lastFailure).toBeUndefined();
  });

  it("keeps an unconfirmed change when only its status is read, or its page did not open", async () => {
    const { b, at, failure } = await failed("change-not-confirmed");
    const kept = { kind: "change-not-confirmed", at };
    // What the popup asks when it opens.
    await b.command("status");
    expect(await failure()).toEqual(kept);
    vi.mocked(b.ports.action.openPage).mockRejectedValueOnce(new Error("no window"));
    await expect(b.click()).rejects.toThrow("no window");
    expect(await failure()).toEqual(kept);
    // While paused it is not shown, so the page was not opened to check it.
    await b.command("pause");
    await b.click();
    await b.command("resume");
    expect(await failure()).toEqual(kept);
  });

  it("opening the connection page ends no other failure", async () => {
    const { connectorFailureKinds } = await import("../domain/connector-failure");
    for (const kind of connectorFailureKinds.filter((value) => value !== "change-not-confirmed")) {
      const { b, at, failure } = await failed(kind);
      await b.click();
      expect(b.ports.action.openPage).toHaveBeenCalledTimes(1);
      expect(await failure()).toEqual({ kind, at });
    }
  });

  it("is hidden while paused, and gone once this browser is unpaired or paired again", async () => {
    const { f, b, at, wake, failure } = await connector();
    f.request.mockImplementationOnce(async () => new Response(null, { status: 503 }));
    await wake();
    const kept = { kind: "chase-sets-unavailable", at };
    expect(await failure()).toEqual(kept);
    await b.command("pause");
    expect(await b.background.status()).not.toHaveProperty("lastFailure");
    await b.command("resume");
    expect(await failure()).toEqual(kept);
    await b.command("unpair");
    expect(await b.background.status()).toMatchObject({ state: "unpaired" });
    expect(await b.background.status()).not.toHaveProperty("lastFailure");
    expect(b.session.rows()).toEqual({});
    await b.command("start-pairing");
    expect(await b.background.status()).toMatchObject({ state: "paired-idle", connectionId: "connection_A" });
    expect(await b.background.status()).not.toHaveProperty("lastFailure");
  });

  it("drops one an earlier pairing left when a new pairing commits", async () => {
    const b = backgroundFixture("unpaired");
    await b.session.ports.local.set({
      [sessionKey]: { connectionId: "connection_A", kind: "stopped", at: "2026-10-07T12:00:00.000Z" },
    });
    await b.command("start-pairing");
    expect(await b.background.status()).toMatchObject({ state: "paired-idle", connectionId: "connection_A" });
    expect(await b.background.status()).not.toHaveProperty("lastFailure");
    expect(b.session.rows()).toEqual({});
  });

  it("ignores another connection's failure and anything it did not write itself", async () => {
    const at = "2026-10-07T12:00:00.000Z";
    const own = { connectionId: "connection_A", kind: "stopped", at };
    for (const kept of [
      { ...own, connectionId: "connection_B" },
      { ...own, kind: "private detail" },
      { ...own, kind: "toString" },
      { ...own, at: "yesterday" },
      { ...own, detail: "private" },
      "stopped",
      null,
    ]) {
      const b = backgroundFixture("paired-idle");
      await b.session.ports.local.set({ [sessionKey]: kept });
      expect(await b.background.status()).not.toHaveProperty("lastFailure");
    }
    const b = backgroundFixture("paired-idle");
    await b.session.ports.local.set({ [sessionKey]: own });
    expect((await b.background.status()).lastFailure).toEqual({ kind: "stopped", at });
  });

  it("a session that cannot be written still shows it, and never fails the run", async () => {
    const { f, b, at, wake, failure } = await connector();
    vi.mocked(b.session.ports.local.set).mockRejectedValue(new Error("session write failed"));
    f.request.mockImplementationOnce(async () => new Response(null, { status: 503 }));
    await wake();
    expect(await failure()).toEqual({ kind: "chase-sets-unavailable", at });
    await wake();
    expect(await failure()).toBeUndefined();
  });

  it("never records work a pause interrupted", async () => {
    const { f, b, claim, wake } = await connector();
    f.claims.push(claim);
    f.dispatchOnce.mockImplementationOnce(async () => {
      await b.command("pause");
      throw new Error("stopped by the pause");
    });
    await wake();
    await b.command("resume");
    expect(await b.background.status()).toMatchObject({ state: "paired-idle" });
    expect(b.session.rows()).toEqual({});
  });

  it("keeps what a run said when it runs again for a longer lease", async () => {
    const { b, at, wake, failure } = await connector();
    const coordinate = vi.mocked(b.ports.transport.coordinate!);
    const before = coordinate.mock.calls.length;
    coordinate.mockImplementationOnce(async (input) => {
      input.observe?.("change-not-confirmed");
      return { outcome: "ok", pollWindowSeconds: 60, requiredLeaseMs: 60_000 };
    });
    await wake();
    expect(coordinate).toHaveBeenCalledTimes(before + 2);
    expect(await failure()).toEqual({ kind: "change-not-confirmed", at });
  });

  it("ends only the failures a success disproves", async () => {
    const { connectorFailureKinds, standingFailure } = await import("../domain/connector-failure");
    const at = "2026-10-07T12:00:00.000Z";
    const left = (event: Parameters<typeof standingFailure>[1][number]) =>
      connectorFailureKinds.filter((kind) =>
        standingFailure({ connectionId: "connection_A", kind, at }, [event], "connection_A", at),
      );
    expect(left("answered")).toEqual(connectorFailureKinds.slice(2));
    expect(left("reported")).not.toContain("result-not-confirmed");
    // Card details are public: reading one says nothing about who is signed in to TCGplayer.
    expect(left("read-public")).toEqual(expect.arrayContaining(["sign-in", "wrong-seller", "change-not-confirmed"]));
    expect(left("read-public")).not.toContain("read-failed");
    expect(left("read")).toEqual([
      "chase-sets-unavailable",
      "stopped",
      "work-not-started",
      "change-not-confirmed",
      "market-refused",
    ]);
    // Price checks stay stopped whatever else goes well.
    expect(left("finished")).toEqual(["market-refused"]);
    expect(left("finished-read")).toEqual(["change-not-confirmed", "market-refused"]);
    expect(left("market-open")).toEqual(connectorFailureKinds.filter((kind) => kind !== "market-refused"));
    expect(left("signed-in")).toEqual(connectorFailureKinds.filter((kind) => !/^(sign-in|wrong-seller)$/.test(kind)));
    expect(left("page-opened")).toEqual(connectorFailureKinds.filter((kind) => kind !== "change-not-confirmed"));
    // A failure of another connection is never carried over.
    expect(standingFailure({ connectionId: "connection_B", kind: "stopped", at }, [], "connection_A", at)).toBeNull();
  });

  it("lets only a failure that needs the seller replace one that does", async () => {
    const { connectorFailureKinds, standingFailure } = await import("../domain/connector-failure");
    const at = "2026-10-07T12:00:00.000Z";
    const later = "2026-10-07T13:00:00.000Z";
    const needsSeller: readonly ConnectorFailureKind[] = ["change-not-confirmed", "sign-in", "wrong-seller"];
    for (const kind of connectorFailureKinds)
      for (const next of connectorFailureKinds)
        expect(standingFailure({ connectionId: "connection_A", kind, at }, [next], "connection_A", later)).toEqual(
          (next === "market-refused" && kind !== "read-failed") ||
            (needsSeller.includes(kind) && !needsSeller.includes(next))
            ? { connectionId: "connection_A", kind, at }
            : { connectionId: "connection_A", kind: next, at: later },
        );
  });

  it("classifies what a report or a read says, and nothing else, from its closed answer", async () => {
    const { readEvent, reportEvent } = await import("../domain/connector-failure");
    const report = (...outcomes: object[]) =>
      reportEvent(outcomes.map((outcome) => ({ outcome })) as unknown as Parameters<typeof reportEvent>[0]);
    const failed = (kind: ConnectorFailureKind) => kind;
    expect(report({ kind: "applied" })).toBe("finished");
    expect(report({ kind: "rejected", code: "validation" })).toBe("finished");
    expect(report({ kind: "order-pull-complete" }, { kind: "abandoned", reason: "claimant-cancelled" })).toBe(
      "finished-read",
    );
    expect(report({ kind: "live-export-complete" }, { kind: "applied" })).toBe("finished");
    expect(report({ kind: "abandoned", reason: "staged-satisfied" })).toBe("finished");
    // Work handed back, or held with its own words, neither failed nor finished.
    expect(report({ kind: "abandoned", reason: "claimant-cancelled" })).toBeNull();
    expect(report({ kind: "abandoned", reason: "staged-pending" })).toBeNull();
    expect(report({ kind: "applied" }, { kind: "outcome-unknown" })).toBe(failed("change-not-confirmed"));
    expect(report({ kind: "not-attempted", reason: "session-unavailable" })).toBe(failed("sign-in"));
    expect(report({ kind: "not-attempted", reason: "detail-unavailable" })).toBe(failed("read-failed"));
    expect(report({ kind: "not-attempted", reason: "not-ready" })).toBe(failed("work-not-started"));
    expect(report({ kind: "live-export-unknown", reason: "session-lost" })).toBe(failed("sign-in"));
    expect(report({ kind: "live-export-unknown", reason: "admission-ambiguous" })).toBe(failed("result-not-confirmed"));
    expect(report({ kind: "order-pull-unknown", reason: "budget-exceeded" })).toBe(failed("read-failed"));
    expect(readEvent("sign-in")).toBe(failed("sign-in"));
    expect(readEvent("wrong-seller")).toBe(failed("wrong-seller"));
    for (const kind of ["unavailable", "unreadable", "incomplete"]) expect(readEvent(kind)).toBe("read-failed");
  });
});
