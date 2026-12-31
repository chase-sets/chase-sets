import { describe, expect, it, vi } from "vitest";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { channelProviderRegistry, createChannelProviderRegistry } from "../../publication-port/api/registry";
import { createOutboundOperationStore } from "../../outbound-sync/api/store";
import * as orderPull from "../../outbound-sync/api/order-pull";
import { createUnavailableOutboundSyncServices } from "../../outbound-sync/tests/test-support";
import { createConnectorFeedRuntime, type ConnectorFeedServices } from "../api/runtime";
import { createConnectorTransport } from "../api/transport";
import { ConnectorPairingError, type ConnectorAuthority } from "../domain/contracts";
import { connectorPolicyDefaults, connectorTransportPolicy } from "../domain/policy";
import type { OutboundSyncServices } from "../../outbound-sync/domain/contracts";
import type { ConnectorRunSettlement } from "../domain/run-settlement";

function harness(
  paused = false,
  member = true,
  remainingMs = 3_600_000,
  maxOperationsPerClaim = 100,
  windowBusy = false,
  maxIngestRecords = connectorPolicyDefaults.maxIngestRecords,
) {
  const calls: string[] = [];
  const db: PgTransactionalPool = {
    query: vi.fn<PgTransactionalPool["query"]>().mockImplementation(async (sql) => {
      calls.push(sql.startsWith("UPDATE") ? "E2" : "pairing-fence");
      if (windowBusy && sql.includes("channel_connector_dispatch_windows")) return { rows: [] };
      // No browser paired before this one is still sending.
      if (sql.includes("pairing_id<>$2")) return { rows: [] };
      return { rows: [{ revision: 2, pairing_id: "pair_test" }] };
    }),
    connect: async (): Promise<never> => {
      throw new Error("unexpected-db-transaction");
    },
  };
  const authority: ConnectorAuthority = {
    connectionId: "connection_test",
    accountId: "acc_test",
    connectionState: paused ? "paused" : "active",
    inbound: "live",
    pairingId: "pair_test",
    claimReportAllowed: member,
    grant: {
      grantId: "grant_test",
      connectionId: "connection_test",
      accountId: "acc_test",
      pairingId: "pair_test",
      userId: "usr_test",
      clientId: "client_test",
      revision: 1,
      expiresAt: "2026-10-07T13:00:00Z",
      valid: true,
    },
  };
  const withAuthority: ConnectorFeedServices["withAuthority"] = async (input, work, identify) => {
    calls.push("authority");
    if (input.operation !== "ingest" && !member) throw new ConnectorPairingError("authorization-refused");
    identify?.({ connectionId: authority.connectionId, pairingId: authority.pairingId });
    const result = await work(authority, db, Date.parse("2026-10-07T12:00:00Z") + remainingMs);
    calls.push("commit");
    return result;
  };
  const reserve = vi.fn(async () => {
    calls.push("reserve");
    return null;
  });
  const report = vi.fn<OutboundSyncServices["reportClaimedOperationOutcomes"]>(async () => {
    calls.push("report");
  });
  const pairing = createConnectorFeedRuntime({ db, eventStore: createPostgresEventStore({ pool: db }) });
  const services = createConnectorTransport({
    db,
    authority: { ...pairing, withAuthority },
    outboundSync: {
      ...createUnavailableOutboundSyncServices(),
      reserveConnectorClaimedOperations: reserve,
      reportClaimedOperationOutcomes: report,
    },
    registry: createChannelProviderRegistry([]),
    resolvePolicy: async () => ({
      policyKey: connectorTransportPolicy.policyKey,
      value: { ...connectorPolicyDefaults, maxOperationsPerClaim, maxIngestRecords },
      source: "fallback",
      documentId: null,
      effectiveFrom: null,
      effectiveUntil: null,
      resolvedAt: "2026-10-07T12:00:00Z",
    }),
    now: () => new Date("2026-10-07T12:00:00Z"),
  });
  return {
    services,
    db,
    reserve,
    report,
    calls,
    input: { token: "synthetic", connectionId: "connection_test" },
    identify: vi.fn(),
  };
}

describe("connector authority and producer boundary", () => {
  it("validates history grants before settlement and rejects leases for a stale pairing", async () => {
    const h = harness(false, true, 3_600_000, 100, false, 1);
    const lease = crypto.randomUUID();
    const value = {
      inboundKind: "order-history/v1",
      lease,
      result: { kind: "page", seller: "a".repeat(64), references: ["A"], total: 1 },
    };
    for (const invalid of [
      { ...value, lease: "not-a-lease" },
      { ...value, result: { ...value.result, references: ["A", "B"], total: 2 } },
      { ...value, result: { ...value.result, buyer: "discard" } },
    ])
      await expect(h.services.ingest(h.input, invalid, h.identify)).rejects.toMatchObject({ code: "invalid-request" });
    expect(h.calls).toEqual([]);
    // The account's seller lock is open, but no scan holds this lease for the pairing.
    vi.mocked(h.db.query).mockImplementation(async (sql) =>
      sql.includes("FROM channel_tcgplayer_seller_binding_accounts") ? { rows: [{ closed: false }] } : { rows: [] },
    );
    await expect(h.services.ingest(h.input, value, h.identify)).rejects.toMatchObject({ code: "conflict" });
    expect(h.db.query).toHaveBeenCalledWith(expect.stringContaining("pairing_id=$3 AND lease=$4"), [
      "connection_test",
      "acc_test",
      "pair_test",
      lease,
      expect.any(Date),
    ]);
    for (const denied of [harness(true), harness(false, false)])
      await expect(denied.services.ingest(denied.input, value, denied.identify)).rejects.toMatchObject({
        code: "authorization-refused",
      });
  });
  it("only prompts on an active TCGplayer idle poll and never offers work to a paused or unrelated pairing", async () => {
    const value = { capabilities: ["tcgplayer-live-export"], history: "required" };
    const active = harness();
    expect(await active.services.claim(active.input, value, active.identify, true)).toMatchObject({
      history: "permission",
    });
    const paused = harness(true);
    expect(await paused.services.claim(paused.input, value, paused.identify, true)).not.toHaveProperty("history");
    const other = harness();
    vi.mocked(other.db.query).mockImplementation(async (sql) => ({
      rows: sql.includes("provider_key='tcgplayer'") ? [] : [{ revision: 2, pairing_id: "pair_test" }],
    }));
    expect(await other.services.claim(other.input, value, other.identify, true)).not.toHaveProperty("history");
    // Whether new orders come first is asked for every connection. No history is claimed for this one.
    const scans = vi.mocked(other.db.query).mock.calls.filter(([sql]) => sql.includes("channel_order_history_scans"));
    expect(scans.map(([sql]) => sql.includes("FROM channel_order_absorption"))).toEqual([true]);
  });
  it("asks for buyer messaging on an idle claim only when the active connection has the default-enabled setting", async () => {
    const active = harness();
    expect(
      await active.services.claim(
        active.input,
        { capabilities: ["tcgplayer-live-export"], buyerMessages: "required" },
        active.identify,
        true,
      ),
    ).toMatchObject({ buyerMessages: "permission" });
    expect(active.reserve).toHaveBeenCalledOnce();

    // Work that is waiting is always handed over; the ask waits for an idle poll.
    const busy = harness();
    const reservation = { reservationId: "res_waiting" } as unknown as Awaited<ReturnType<typeof busy.reserve>>;
    busy.reserve.mockResolvedValueOnce(reservation);
    const handed = await busy.services.claim(
      busy.input,
      { capabilities: ["tcgplayer-live-export"], buyerMessages: "required" },
      busy.identify,
      true,
    );
    expect(handed).toMatchObject({ reservation });
    expect(handed).not.toHaveProperty("buyerMessages");

    const disabled = harness();
    vi.mocked(disabled.db.query).mockImplementation(async (sql) =>
      sql.includes("channels_connection_shipped_message_settings")
        ? { rows: [{ enabled: false }] }
        : { rows: [{ revision: 2, pairing_id: "pair_test" }] },
    );
    expect(
      await disabled.services.claim(
        disabled.input,
        { capabilities: ["tcgplayer-live-export"], buyerMessages: "required" },
        disabled.identify,
        true,
      ),
    ).not.toHaveProperty("buyerMessages");

    const granted = harness();
    expect(
      await granted.services.claim(
        granted.input,
        { capabilities: ["tcgplayer-live-export"], buyerMessages: "granted" },
        granted.identify,
        true,
      ),
    ).not.toHaveProperty("buyerMessages");
  });
  it("keeps a legacy Live export build online without leasing any provider operation", async () => {
    const h = harness();
    const response = await h.services.claim(h.input, { capabilities: ["tcgplayer-live-export"] }, h.identify);
    expect(response.reservation).toBeNull();
    expect(h.calls).toEqual(["authority", "E2", "commit"]);
    expect(h.reserve).not.toHaveBeenCalled();
  });
  it("a blocked dispatch renews liveness without reserving another operation", async () => {
    const h = harness(false, true, 3_600_000, 100, true);
    const result = await h.services.claim(
      h.input,
      {
        providerWindow: { phase: "begin", reservationId: "busy", nonce: crypto.randomUUID() },
      },
      h.identify,
    );
    expect(result.reservation).toBeNull();
    expect(h.reserve).not.toHaveBeenCalled();
    expect(h.calls).toEqual(["authority", "pairing-fence", "E2", "commit"]);
  });
  it("authorizes a provider window without taking another reservation, and denies a paused profile", async () => {
    const providerWindow = { phase: "begin", reservationId: "r1", nonce: crypto.randomUUID() };
    const h = harness();
    const response = await h.services.claim(h.input, { providerWindow }, h.identify);
    expect(response.reservation).toBeNull();
    expect(h.reserve).not.toHaveBeenCalled();
    expect(h.calls).toEqual(["authority", "pairing-fence", "commit"]);
    const paused = harness(true);
    await expect(paused.services.claim(paused.input, { providerWindow }, paused.identify)).rejects.toMatchObject({
      code: "authorization-refused",
    });
    expect(paused.reserve).not.toHaveBeenCalled();
    await expect(h.services.claim(h.input, { providerWindow, capabilities: [] }, h.identify)).rejects.toThrow();
    await expect(
      h.services.claim(h.input, { providerWindow: { ...providerWindow, nonce: "not-a-nonce" } }, h.identify),
    ).rejects.toThrow();
  });
  it("uses the oldest eligible listing as the cutoff before a pull can reserve", async () => {
    const enqueuedAt = "2026-10-07T11:58:00.000Z";
    const row = {
      operation_kind: "publish",
      operation_id: "listing",
      payload: { kind: "delist" },
      enqueued_at: enqueuedAt,
      source_occurred_at: enqueuedAt,
    };
    const query = vi.fn<PgTransactionalPool["query"]>().mockImplementation(async (sql) => ({
      rows: sql.includes("FROM channel_connections")
        ? [{ connection_id: "connection_test", provider_key: "tcgplayer", environment: "sandbox", status: "active" }]
        : sql.includes("channel_outbound_operations")
          ? [row]
          : [],
    }));
    const store = createOutboundOperationStore(
      {
        db: { query, connect: async () => ({ query, release: () => undefined }) },
        readAdditionalOutboundHold: async () => ({ held: false, sources: [] }),
      },
      { assertDelistDirective: () => {} },
    );
    const reserve = vi.spyOn(orderPull, "reserveOrderPull").mockResolvedValue(null);
    try {
      const claim = await store.reserveConnectorClaimedOperations({
        connectionId: "connection_test",
        claimant: { claimantKind: "connector", claimantId: "pair_test" },
        registry: channelProviderRegistry,
        maxOperations: 2,
        leaseMs: 1_800_000,
        capabilities: ["publish", "tcgplayer-order-pull"],
      });
      expect(claim?.operations[0].operationId).toBe("listing");
      expect(reserve).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ oldestListingAt: enqueuedAt }),
      );
    } finally {
      reserve.mockRestore();
    }
  });
  it("rejects connector claimants on both generic listing ports unless explicitly composing a non-feed batch", async () => {
    const query = vi.fn<PgTransactionalPool["query"]>().mockRejectedValue(new Error("unexpected query"));
    const store = createOutboundOperationStore(
      {
        db: { query, connect: async () => ({ query, release: () => undefined }) },
        readAdditionalOutboundHold: async () => ({ held: false, sources: [] }),
      },
      { assertDelistDirective: () => {} },
    );
    const input = {
      connectionId: "connection_test",
      claimant: { claimantKind: "connector" as const, claimantId: "pair_test" },
      registry: channelProviderRegistry,
      maxOperations: 2,
      leaseMs: 1_800_000,
    };
    await expect(store.reserveClaimedOutboundOperations(input)).rejects.toMatchObject({ code: "invalid-input" });
    await expect(store.reserveClaimedOutboundOperationsInTransaction(input, { query })).rejects.toMatchObject({
      code: "invalid-input",
    });
    expect(query).not.toHaveBeenCalled();
  });
  it.each([
    { capabilities: [], delay: 0, selectsListings: false },
    { capabilities: ["tcgplayer-order-pull"], delay: 0, selectsListings: false },
    { capabilities: ["publish"], delay: 0, selectsListings: true },
    { capabilities: ["publish"], delay: 61_000, selectsListings: false },
  ] as const)(
    "gates listing selection on capability and lease: %o",
    async ({ capabilities, delay, selectsListings }) => {
      let time = Date.parse("2026-10-07T12:00:00Z");
      const query = vi.fn<PgTransactionalPool["query"]>().mockImplementation(async (sql) => ({
        rows: sql.includes("FROM channel_connections")
          ? [{ connection_id: "connection_test", provider_key: "tcgplayer", environment: "sandbox", status: "active" }]
          : [],
      }));
      const store = createOutboundOperationStore(
        {
          db: { query, connect: async () => ({ query, release: () => undefined }) },
          clock: { now: () => new Date(time) },
          readAdditionalOutboundHold: async () => {
            time += delay;
            return { held: false, sources: [] };
          },
        },
        { assertDelistDirective: () => {} },
      );
      const reservation = await store.reserveConnectorClaimedOperations({
        connectionId: "connection_test",
        claimant: { claimantKind: "connector", claimantId: "pair_test" },
        registry: channelProviderRegistry,
        maxOperations: 1,
        capabilities,
        leaseMs: 1_800_000,
        maxLeaseExpiresAtMs: time + 1_830_000,
      });
      expect(reservation).toBeNull();
      expect(query.mock.calls.some(([sql]) => sql.includes("FROM channel_outbound_operations"))).toBe(selectsListings);
    },
  );
  it("keeps the heartbeat but refuses to reserve a lease that outlives access", async () => {
    const h = harness(false, true, connectorPolicyDefaults.leaseMs + 30_000);
    expect(await h.services.claim(h.input, {}, h.identify, true)).toEqual({
      reservation: null,
      pollWindowSeconds: 60,
      requiredLeaseMs: connectorPolicyDefaults.leaseMs,
      connectionState: "active",
    });
    expect(h.calls).toEqual(["authority", "E2", "commit"]);
    expect(h.reserve).not.toHaveBeenCalled();
  });
  it("commits fenced E2 before the sole producer reservation call", async () => {
    const h = harness();
    expect(await h.services.claim(h.input, {}, h.identify, true)).toEqual({
      reservation: null,
      pollWindowSeconds: 60,
      connectionState: "active",
    });
    // Between the two it only reads whether TCGplayer's new orders come first.
    expect(h.calls).toEqual(["authority", "E2", "commit", "pairing-fence", "reserve"]);
    expect(h.reserve).toHaveBeenCalledTimes(1);
    expect(h.reserve).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: h.input.connectionId,
        claimant: { claimantKind: "connector", claimantId: "pair_test" },
        maxOperations: 100,
        leaseMs: 1_800_000,
        maxLeaseExpiresAtMs: Date.parse("2026-10-07T12:59:30Z"),
        capabilities: [],
      }),
    );
  });
  it("passes only a declared order-pull capability to the producer and refuses unknown capabilities before authority", async () => {
    const h = harness();
    await h.services.claim(h.input, { capabilities: ["tcgplayer-order-pull"] }, h.identify, true);
    expect(h.reserve).toHaveBeenCalledWith(expect.objectContaining({ capabilities: ["tcgplayer-order-pull"] }));
    for (const body of [
      { capabilities: ["listing-publish"] },
      { capabilities: ["tcgplayer-order-pull", "tcgplayer-order-pull"] },
      { capabilities: "tcgplayer-order-pull" },
      { operationKinds: ["tcgplayer-order-pull"] },
    ]) {
      const refused = harness();
      await expect(refused.services.claim(refused.input, body, refused.identify)).rejects.toMatchObject({
        code: "invalid-input",
      });
      expect(refused.calls).toEqual([]);
    }
  });
  it("tells the producer whether the connector can send a letter's buyer a message", async () => {
    const h = harness();
    const capabilities = ["tcgplayer-ship-without-tracking"];
    await h.services.claim(h.input, { capabilities, letterMessages: true }, h.identify, true);
    expect(h.reserve).toHaveBeenLastCalledWith(expect.objectContaining({ capabilities, letterMessages: true }));
    await h.services.claim(h.input, { capabilities }, h.identify, true);
    expect(h.reserve).toHaveBeenLastCalledWith(expect.objectContaining({ capabilities, letterMessages: false }));
    for (const letterMessages of [false, "granted", null])
      await expect(h.services.claim(h.input, { capabilities, letterMessages }, h.identify)).rejects.toMatchObject({
        code: "invalid-input",
      });
  });
  it("accepts heartbeat-only backpressure and can only reduce the server claim limit", async () => {
    const large = harness(false, true, 3_600_000, 1_000_000);
    for (const body of [{}, { maxOperations: 1_000_000 }]) {
      await large.services.claim(large.input, body, large.identify, true);
      expect(large.reserve).toHaveBeenLastCalledWith(expect.objectContaining({ maxOperations: 4096 }));
    }
    const h = harness();
    await h.services.claim(h.input, { maxOperations: 0 }, h.identify, true);
    expect(h.calls).toEqual(["authority", "E2", "commit"]);
    for (const maxOperations of [1, 4096]) {
      await h.services.claim(h.input, { maxOperations }, h.identify, true);
      expect(h.reserve).toHaveBeenLastCalledWith(
        expect.objectContaining({ maxOperations: Math.min(100, maxOperations) }),
      );
    }
    for (const maxOperations of [-1, 0.5, "1", null, 1_000_001]) {
      await expect(h.services.claim(h.input, { maxOperations }, h.identify)).rejects.toMatchObject({
        code: "invalid-input",
      });
    }
  });
  it("does not even call reserve on paused polls, including a producer that would throw", async () => {
    const h = harness(true);
    h.reserve.mockRejectedValue(new Error("must-not-call-reserve"));
    // A paused connection is not active: a connector's server check refuses provider reads.
    expect(await h.services.claim(h.input, {}, h.identify, true)).toEqual({
      reservation: null,
      pollWindowSeconds: 60,
      connectionState: "inactive",
    });
    expect(h.calls).toEqual(["authority", "E2", "commit"]);
    expect(h.reserve).not.toHaveBeenCalled();
  });
  it("refuses membership before E2 and reserve", async () => {
    const h = harness(false, false);
    await expect(h.services.claim(h.input, {}, h.identify)).rejects.toMatchObject({ code: "authorization-refused" });
    expect(h.calls).toEqual(["authority"]);
    expect(h.reserve).not.toHaveBeenCalled();
  });
  it("preserves the complete report vector and producer refusal without local settlement or E2", async () => {
    const h = harness();
    const value = {
      reservationId: "cor_test",
      outcomes: [
        {
          operationId: "cop_test",
          attemptId: "coa_test",
          claimGeneration: 5,
          desiredStateSequence: 9,
          outcome: { kind: "outcome-unknown" },
        },
      ],
    };
    await h.services.report(h.input, value, h.identify);
    expect(h.calls).toEqual(["authority", "report", "commit"]);
    // Settlement joins the authority transaction rather than opening its own.
    expect(h.report).toHaveBeenCalledWith(
      {
        ...value,
        claimant: { claimantKind: "connector", claimantId: "pair_test" },
      },
      h.db,
    );
  });
});

describe("connector-settlement-authority", () => {
  const runSettlement: ConnectorRunSettlement = {
    runId: "run_test",
    expectedRunRevision: 2,
    stagedReadback: null,
    fromState: "claimed",
    toState: "abandoned",
    verificationSnapshotId: null,
    verificationSnapshotGeneration: null,
    uploadAttemptedAt: null,
    uploadFileName: null,
    importSummary: null,
  };
  const value = { reservationId: "cor_test", outcomes: [], runSettlement };
  it("adds server-only null context and the pairing claimant once inside authority, with zero E2", async () => {
    const h = harness();
    const before = JSON.stringify(value);
    await h.services.report(h.input, value, h.identify);
    expect(h.calls).toEqual(["authority", "report", "commit"]);
    expect(h.report).toHaveBeenCalledTimes(1);
    expect(h.report).toHaveBeenCalledWith(
      {
        ...value,
        runSettlement: { ...runSettlement, context: null },
        claimant: { claimantKind: "connector", claimantId: "pair_test" },
      },
      h.db,
    );
    expect(JSON.stringify(value)).toBe(before);
  });
  it("refuses lost membership before any producer effect", async () => {
    const h = harness(false, false);
    await expect(h.services.report(h.input, value, h.identify)).rejects.toMatchObject({
      code: "authorization-refused",
    });
    expect(h.calls).toEqual(["authority"]);
    expect(h.report).not.toHaveBeenCalled();
  });
  it("refuses client authority rather than stripping or forwarding it", async () => {
    for (const body of [
      { ...value, claimant: { claimantKind: "connector", claimantId: "forged" } },
      { ...value, runSettlement: { ...runSettlement, context: null } },
      {
        ...value,
        runSettlement: {
          ...runSettlement,
          context: { tenantId: "forged", audit: { forAccountId: "acc_test", performedByUserId: "usr_test" } },
        },
      },
    ]) {
      const h = harness();
      await expect(h.services.report(h.input, body, h.identify)).rejects.toMatchObject({ code: "invalid-input" });
      expect(h.calls).toEqual([]);
      expect(h.report).not.toHaveBeenCalled();
    }
  });
});
