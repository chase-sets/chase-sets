import { describe, expect, it, vi } from "vitest";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createChannelProviderRegistry } from "../../publication-port/api/registry";
import { createUnavailableOutboundSyncServices } from "../../outbound-sync/tests/test-support";
import { parseTcgplayerFullExport } from "../../tcgplayer-csv/domain/csv";
import { tcgplayerLiveExportHeader } from "../../tcgplayer-csv/domain/profile";
import { createConnectorFeedRuntime, type ConnectorFeedServices } from "../api/runtime";
import { createConnectorTransport } from "../api/transport";
import { createConnectorTransportRoutes } from "../api/transport-routes";
import type { ConnectorTransportServices } from "../api/transport";
import { ConnectorPairingError, type ConnectorAuthority } from "../domain/contracts";
import { connectorPolicyDefaults, connectorTransportPolicy } from "../domain/policy";
import { parseSkuReadResults, parseSkuReadWork, skuReadsPerClaim, type ChannelSkuReadPort } from "../domain/sku-reads";
import { assertConnectorClaim } from "../domain/transport";

const digest = "d".repeat(64);
const facts = { skuId: "7001", productId: "610001", condition: "Near Mint", printing: "Holofoil", language: "English" };
const work = { skuId: "7001", productId: "610001", evidenceDigest: digest, claim: 3 };
const result = { skuId: "7001", evidenceDigest: digest, claim: 3, outcome: { kind: "observed", facts } };

function harness(options: Readonly<{ paused?: boolean; member?: boolean; granted?: boolean }> = {}) {
  const sql: string[] = [];
  const db: PgTransactionalPool = {
    query: vi.fn<PgTransactionalPool["query"]>().mockImplementation(async (text) => {
      sql.push(text);
      if (text.includes("SELECT sku_reads_granted")) return { rows: [{ sku_reads_granted: options.granted === true }] };
      return { rows: [{ revision: 2, pairing_id: "pair_test" }] };
    }),
    connect: async (): Promise<never> => {
      throw new Error("unexpected-db-transaction");
    },
  };
  const authority: ConnectorAuthority = {
    connectionId: "connection_test",
    accountId: "acc_test",
    connectionState: options.paused ? "paused" : "active",
    inbound: "live",
    pairingId: "pair_test",
    claimReportAllowed: options.member !== false,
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
  const withAuthority: ConnectorFeedServices["withAuthority"] = async (_input, run, identify) => {
    identify?.({ connectionId: authority.connectionId, pairingId: authority.pairingId });
    return run(authority, db, Date.parse("2026-10-07T13:00:00Z"));
  };
  const port = {
    noteListed: vi.fn<ChannelSkuReadPort["noteListed"]>().mockResolvedValue({ opened: 1 }),
    pending: vi.fn<ChannelSkuReadPort["pending"]>().mockResolvedValue(true),
    claim: vi.fn<ChannelSkuReadPort["claim"]>().mockResolvedValue([]),
    record: vi.fn<ChannelSkuReadPort["record"]>().mockResolvedValue({}),
  };
  const services = createConnectorTransport({
    db,
    authority: {
      ...createConnectorFeedRuntime({ db, eventStore: createPostgresEventStore({ pool: db }) }),
      withAuthority,
    },
    outboundSync: {
      ...createUnavailableOutboundSyncServices(),
      reserveConnectorClaimedOperations: vi.fn(async () => null),
    },
    registry: createChannelProviderRegistry([]),
    resolvePolicy: async () => ({
      policyKey: connectorTransportPolicy.policyKey,
      value: connectorPolicyDefaults,
      source: "fallback",
      documentId: null,
      effectiveFrom: null,
      effectiveUntil: null,
      resolvedAt: "2026-10-07T12:00:00Z",
    }),
    skuReads: port,
    now: () => new Date("2026-10-07T12:00:00Z"),
  });
  return { services, port, sql, input: { token: "synthetic", connectionId: "connection_test" }, identify: vi.fn() };
}

function exportValue(rows: readonly Record<string, string>[]) {
  const csv = [
    tcgplayerLiveExportHeader.join(","),
    ...rows.map((values) => tcgplayerLiveExportHeader.map((key) => values[key] ?? "").join(",")),
  ].join("\n");
  const parsed = parseTcgplayerFullExport({ surface: "live", csv }, { maxRecords: 100 });
  if (parsed.kind !== "parsed") throw new Error("invalid-test-snapshot");
  return {
    inboundKind: "export",
    externalReference: "export.v1:abc",
    payload: { parsed, fileSha256: "a".repeat(64), capturedAt: "2026-10-07T12:00:00Z" },
  };
}
const row = (id: string, overrides: Record<string, string> = {}) => ({
  "TCGplayer Id": id,
  "Product Line": "Pokemon",
  "Set Name": "Prismatic Evolutions",
  "Product Name": "Eevee ex",
  Number: "167/131",
  Condition: "Near Mint Holofoil",
  "Total Quantity": "1",
  "Add to Quantity": "0",
  "TCG Marketplace Price": "1.00",
  ...overrides,
});

describe("connector SKU read contract", () => {
  it("accepts only closed, bounded work and results that name the SKU they answer", () => {
    expect(parseSkuReadWork([work])).toEqual([work]);
    expect(parseSkuReadResults([result, { ...result, skuId: "7002", outcome: { kind: "incomplete" } }])).toHaveLength(
      2,
    );
    for (const invalid of [
      [],
      [{ ...work, title: "Eevee ex" }],
      [{ ...work, productId: "0" }],
      [work, work],
      Array.from({ length: skuReadsPerClaim + 1 }, (_, index) => ({ ...work, skuId: String(7001 + index) })),
    ])
      expect(() => parseSkuReadWork(invalid)).toThrow();
    for (const invalid of [
      [{ ...result, outcome: { kind: "observed", facts: { ...facts, skuId: "7002" } } }],
      [{ ...result, outcome: { kind: "observed", facts: { ...facts, raw: "{}" } } }],
      [{ ...result, outcome: { kind: "incomplete", facts } }],
      [{ ...result, outcome: { kind: "guessed" } }],
      [{ ...result, detail: { productId: 610001 } }],
      [{ ...result, claim: 0 }],
    ])
      expect(() => parseSkuReadResults(invalid)).toThrow();
    expect(() => assertConnectorClaim({ skuReads: "granted" })).not.toThrow();
    expect(() => assertConnectorClaim({ skuReads: true })).toThrow();
  });
});

describe("connector SKU reads", () => {
  const claim = { capabilities: ["tcgplayer-live-export"], skuReads: "required" };

  it("asks for access only while SKUs are waiting, and records that the connector cannot read yet", async () => {
    const h = harness();
    expect(await h.services.claim(h.input, claim, h.identify, true)).toMatchObject({ skuReads: "permission" });
    expect(h.port.pending).toHaveBeenCalledWith("acc_test");
    expect(h.sql.find((text) => text.includes("SET sku_reads_granted"))).toBeDefined();
    h.port.pending.mockResolvedValueOnce(false);
    expect(await h.services.claim(h.input, claim, h.identify, true)).not.toHaveProperty("skuReads");
  });

  it("hands a granted connector only SKUs whose product is named, and retries the rest later", async () => {
    const h = harness();
    h.port.claim.mockResolvedValueOnce([
      { skuId: "7001", productId: "610001", evidenceDigest: digest, claim: 3 },
      { skuId: "7002", productId: null, evidenceDigest: digest, claim: 4 },
    ]);
    const claimed = await h.services.claim(h.input, { ...claim, skuReads: "granted" }, h.identify, true);
    expect(claimed).toMatchObject({ skuReads: [work] });
    expect(h.port.claim).toHaveBeenCalledWith({ accountId: "acc_test", limit: skuReadsPerClaim, leaseSeconds: 600 });
    expect(h.port.record).toHaveBeenCalledWith({
      accountId: "acc_test",
      results: [{ skuId: "7002", evidenceDigest: digest, claim: 4, outcome: { kind: "incomplete" } }],
    });
  });

  it("never offers reads to a paused connection, and an Inventory failure costs only the reads", async () => {
    const paused = harness({ paused: true });
    expect(await paused.services.claim(paused.input, claim, paused.identify, true)).not.toHaveProperty("skuReads");
    expect(paused.port.pending).not.toHaveBeenCalled();
    const failing = harness();
    failing.port.claim.mockRejectedValueOnce(new Error("inventory down"));
    const claimed = await failing.services.claim(
      failing.input,
      { ...claim, skuReads: "granted" },
      failing.identify,
      true,
    );
    expect(claimed).toMatchObject({ reservation: null });
    expect(claimed).not.toHaveProperty("skuReads");
  });

  it("puts the work or the access request on the claim response headers", async () => {
    const services = {
      resolveTransportPolicy: vi.fn().mockResolvedValue(connectorPolicyDefaults),
      claim: vi.fn<ConnectorTransportServices["claim"]>(),
      report: vi.fn(),
      ingest: vi.fn(),
      readAdmittedConnectorInboundEvents: vi.fn(),
    };
    const app = createConnectorTransportRoutes(services as unknown as ConnectorTransportServices, {
      query: vi.fn().mockResolvedValue({ rows: [] }),
    });
    const post = () =>
      app.request("/connections/connection_test/claim", {
        method: "POST",
        headers: { authorization: "Bearer sentinel-token", "content-type": "application/json" },
        body: JSON.stringify({ skuReads: "granted" }),
      });
    services.claim.mockResolvedValueOnce({ reservation: null, pollWindowSeconds: 60, skuReads: [work] });
    const granted = await post();
    expect(JSON.parse(granted.headers.get("X-Channel-Sku-Reads")!)).toEqual([work]);
    expect(await granted.json()).toEqual({ reservation: null, pollWindowSeconds: 60 });
    services.claim.mockResolvedValueOnce({ reservation: null, pollWindowSeconds: 60, skuReads: "permission" });
    const asked = await post();
    expect(asked.headers.get("X-Channel-Sku-Reads-Access")).toBe("required");
    expect(asked.headers.has("X-Channel-Sku-Reads")).toBe(false);
  });

  it("admits closed results for the authority's account only", async () => {
    const h = harness();
    for (const invalid of [
      { inboundKind: "sku-facts/v1", results: [result], detail: "{}" },
      {
        inboundKind: "sku-facts/v1",
        results: [{ ...result, outcome: { kind: "observed", facts: { ...facts, skuId: "1" } } }],
      },
    ])
      await expect(h.services.ingest(h.input, invalid, h.identify)).rejects.toMatchObject({ code: "invalid-request" });
    expect(h.sql).toEqual([]);
    await h.services.ingest(h.input, { inboundKind: "sku-facts/v1", results: [result] }, h.identify);
    expect(h.port.record).toHaveBeenCalledWith({ accountId: "acc_test", results: [result] });
    const outsider = harness({ member: false });
    await expect(
      outsider.services.ingest(outsider.input, { inboundKind: "sku-facts/v1", results: [result] }, outsider.identify),
    ).rejects.toBeInstanceOf(ConnectorPairingError);
    expect(outsider.port.record).not.toHaveBeenCalled();
  });

  it("opens links from an export only for a connector that can read them, and never fails the export", async () => {
    const value = exportValue([
      row("7001"),
      row("7002", { "Product Name": "x".repeat(257) }),
      row("7003", { Condition: "Near Mint" }),
      row("7003", { Condition: "Lightly Played" }),
    ]);
    const notGranted = harness();
    await notGranted.services.ingest(notGranted.input, value, notGranted.identify);
    expect(notGranted.port.noteListed).not.toHaveBeenCalled();
    const granted = harness({ granted: true });
    granted.port.noteListed.mockRejectedValueOnce(new Error("inventory down"));
    await expect(granted.services.ingest(granted.input, value, granted.identify)).resolves.toBeUndefined();
    // A field Inventory would refuse, or a SKU listed twice with different evidence, is left out.
    expect(granted.port.noteListed).toHaveBeenCalledWith({
      accountId: "acc_test",
      connectionId: "connection_test",
      listings: [
        {
          skuId: "7001",
          listing: {
            productLine: "Pokemon",
            setName: "Prismatic Evolutions",
            productName: "Eevee ex",
            number: "167/131",
            condition: "Near Mint Holofoil",
          },
        },
      ],
    });
  });
});
