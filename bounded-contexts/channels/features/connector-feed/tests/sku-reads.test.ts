import { describe, expect, it, vi } from "vitest";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createChannelProviderRegistry } from "../../publication-port/api/registry";
import { createUnavailableOutboundSyncServices } from "../../outbound-sync/tests/test-support";
import { parseTcgplayerFullExport } from "../../tcgplayer-csv/domain/csv";
import { tcgplayerLiveExportHeader } from "../../tcgplayer-csv/domain/profile";
import { createConnectorFeedRuntime, type ConnectorFeedServices } from "../api/runtime";
import { createConnectorTransport } from "../api/transport";
import { createConnectorTransportRoutes, type ConnectorTransportRouteServices } from "../api/transport-routes";
import type { ConnectorTransportServices } from "../api/transport";
import { ConnectorPairingError, type ConnectorAuthority } from "../domain/contracts";
import { connectorPolicyDefaults, connectorTransportPolicy } from "../domain/policy";
import {
  parseSkuReadClaim,
  parseSkuReadResults,
  parseSkuReadWork,
  skuReadsPerClaim,
  type ChannelSkuReadPort,
} from "../domain/sku-reads";
import { assertConnectorClaim } from "../domain/transport";

// Market evidence claiming is its own read model (and DB-tested there); here only whether the
// transport asks for it matters.
const marketWork = { request: { requestId: "market_test" }, seller: null };
const claimMarket = vi.hoisted(() => vi.fn());
vi.mock("../read-model/seller-market-evidence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../read-model/seller-market-evidence")>()),
  claimSellerMarketEvidence: claimMarket,
}));

const digest = "d".repeat(64);
const facts = { skuId: "7001", productId: "610001", condition: "Near Mint", printing: "Holofoil", language: "English" };
const work = { skuId: "7001", productId: "610001", evidenceDigest: digest, claim: 3 };
const result = { skuId: "7001", evidenceDigest: digest, claim: 3, outcome: { kind: "observed", facts } };
/** The lease's end for work claimed at the harness's 12:00:00Z: the connector's deadline. */
const expiresAt = Date.parse("2026-10-07T12:02:00Z");

type HarnessOptions = Readonly<{
  paused?: boolean;
  member?: boolean;
  granted?: boolean;
  inactive?: boolean;
  exported?: boolean;
  windowClosed?: boolean;
  duplicate?: boolean;
  market?: boolean;
  /** Which read held the connection's window last. With it, the window opens and closes as reads come and go. */
  lastRead?: "history" | "sku-reads";
  /** Whether the seller's prices had no turn for a while. */
  priceTurn?: boolean;
  /** Whether a new order waits to be listed or read. */
  newOrder?: boolean;
}>;
type Issued = {
  pairingId: string;
  grantId: string;
  accountId: string;
  skuId: string;
  productId: string;
  evidenceDigest: string;
  claim: number;
  lease: string;
  leaseUntil: Date;
};

/** A fake of the queries SKU reads make: pairings, connections, exports, the dispatch window and issued claims. */
function harness(options: HarnessOptions = {}) {
  const sql: string[] = [];
  const issued: Issued[] = [];
  const completed: number[] = [];
  let holder = options.lastRead;
  let held = false;
  const db: PgTransactionalPool = {
    query: vi.fn<PgTransactionalPool["query"]>().mockImplementation(async (text, params = []) => {
      sql.push(text);
      const value = params as unknown[];
      if (text.includes("AS price_turn")) return { rows: [{ price_turn: options.priceTurn === true }] };
      if (text.includes("AS new_order")) return { rows: [{ new_order: options.newOrder === true }] };
      if (text.includes("SELECT sku_reads_granted")) return { rows: [{ sku_reads_granted: options.granted === true }] };
      if (text.includes("FROM channel_connections WHERE connection_id=$1 AND account_id=$2"))
        return { rows: options.inactive ? [] : [{ "?column?": 1 }] };
      if (text.includes("event_kind='export' LIMIT 1")) return { rows: options.exported ? [{ "?column?": 1 }] : [] };
      if (text.includes("starts_with(reservation_id,'history:')"))
        return { rows: holder === "history" ? [{ "?column?": 1 }] : [] };
      if (text.includes("SELECT 1 FROM channel_connector_dispatch_windows"))
        return { rows: options.windowClosed || held ? [{ "?column?": 1 }] : [] };
      if (text.includes("INSERT INTO channel_connector_dispatch_windows(connection_id")) {
        if (held) return { rows: [] };
        if (options.lastRead) held = true;
        holder = text.includes("'history:'||") ? "history" : "sku-reads";
        return { rows: [{ nonce: value[2] }] };
      }
      if (text.includes("UPDATE channel_connector_dispatch_windows")) {
        held = false;
        completed.push(Number(value[5]));
        return { rows: [{ nonce: value[3] }] };
      }
      if (text.includes("DELETE FROM channel_connector_sku_read_claims WHERE")) return { rows: [] };
      if (text.includes("INSERT INTO channel_connector_sku_read_claims")) {
        const items = JSON.parse(String(value[4])) as {
          sku_id: string;
          product_id: string;
          evidence_digest: string;
          claim: number;
        }[];
        for (const item of items)
          issued.push({
            pairingId: String(value[1]),
            grantId: String(value[2]),
            accountId: String(value[3]),
            skuId: item.sku_id,
            productId: item.product_id,
            evidenceDigest: item.evidence_digest,
            claim: Number(item.claim),
            lease: String(value[5]),
            leaseUntil: value[6] as Date,
          });
        return { rows: [] };
      }
      if (text.includes("DELETE FROM channel_connector_sku_read_claims AS issued")) {
        const [, pairingId, grantId, accountId, skus, claims, digests, at] = value as [
          string,
          string,
          string,
          string,
          string[],
          number[],
          string[],
          Date,
        ];
        const rows = [];
        for (const [index, skuId] of skus.entries()) {
          const at_ = issued.findIndex(
            (item) =>
              item.pairingId === pairingId &&
              item.grantId === grantId &&
              item.accountId === accountId &&
              item.skuId === skuId &&
              item.claim === claims[index] &&
              item.evidenceDigest === digests[index] &&
              item.leaseUntil > at,
          );
          if (at_ < 0) continue;
          const [hit] = issued.splice(at_, 1);
          rows.push({ sku_id: hit!.skuId, product_id: hit!.productId, lease: hit!.lease });
        }
        return { rows };
      }
      if (text.includes("SELECT provider_event_id"))
        return { rows: options.duplicate ? [{ provider_event_id: "x" }] : [] };
      if (text.includes("INSERT INTO channel_connector_inbound_events"))
        return { rows: options.duplicate ? [] : [{ provider_event_id: value[0] }] };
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
    linked: vi.fn<ChannelSkuReadPort["linked"]>().mockResolvedValue(true),
    claim: vi.fn<ChannelSkuReadPort["claim"]>().mockResolvedValue([]),
    record: vi.fn<ChannelSkuReadPort["record"]>().mockResolvedValue({}),
    products: vi.fn<ChannelSkuReadPort["products"]>().mockResolvedValue([]),
    stockCount: vi.fn<ChannelSkuReadPort["stockCount"]>().mockResolvedValue(null),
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
    ...(options.market ? { eventStore: createPostgresEventStore({ pool: db }) } : {}),
    now: () => new Date("2026-10-07T12:00:00Z"),
  });
  return {
    services,
    port,
    sql,
    issued,
    completed,
    input: { token: "synthetic", connectionId: "connection_test" },
    identify: vi.fn(),
  };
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
    expect(parseSkuReadClaim({ expiresAt, items: [work] })).toEqual({ expiresAt, items: [work] });
    for (const invalid of [
      [work],
      { items: [work] },
      { expiresAt: "soon", items: [work] },
      { expiresAt, items: [work], x: 1 },
    ])
      expect(() => parseSkuReadClaim(invalid)).toThrow();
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
  const granted = { ...claim, skuReads: "granted" };
  const ingestResults = (results: readonly unknown[], extra: Record<string, unknown> = {}) => ({
    inboundKind: "sku-facts/v1",
    results,
    ...extra,
  });

  it("asks for access only while SKUs are waiting, and records that the connector cannot read yet", async () => {
    const h = harness();
    expect(await h.services.claim(h.input, claim, h.identify, true)).toMatchObject({ skuReads: "permission" });
    expect(h.port.pending).toHaveBeenCalledWith("acc_test");
    expect(h.sql.find((text) => text.includes("SET sku_reads_granted"))).toBeDefined();
    h.port.pending.mockResolvedValueOnce(false);
    expect(await h.services.claim(h.input, claim, h.identify, true)).not.toHaveProperty("skuReads");
  });

  it("offers a connector with only order access the upgrade once the seller has exported and has no links", async () => {
    const h = harness({ exported: true });
    h.port.pending.mockResolvedValue(false);
    h.port.linked.mockResolvedValueOnce(false);
    expect(await h.services.claim(h.input, claim, h.identify, true)).toMatchObject({ skuReads: "permission" });
    // Already linked, or nothing exported yet: nothing to ask for.
    expect(await h.services.claim(h.input, claim, h.identify, true)).not.toHaveProperty("skuReads");
    const fresh = harness({ exported: false });
    fresh.port.pending.mockResolvedValue(false);
    fresh.port.linked.mockResolvedValue(false);
    expect(await fresh.services.claim(fresh.input, claim, fresh.identify, true)).not.toHaveProperty("skuReads");
  });

  it("hands a granted connector one named product's SKUs, bound to its pairing and grant, and retries the rest later", async () => {
    const h = harness({ granted: true });
    h.port.claim.mockResolvedValueOnce([
      { skuId: "7001", productId: "610001", evidenceDigest: digest, claim: 3 },
      { skuId: "7002", productId: null, evidenceDigest: digest, claim: 4 },
      { skuId: "7003", productId: "620001", evidenceDigest: digest, claim: 5 },
    ]);
    const claimed = await h.services.claim(h.input, granted, h.identify, true);
    expect(claimed).toMatchObject({ skuReads: { expiresAt, items: [work] } });
    expect(h.port.claim).toHaveBeenCalledWith({ accountId: "acc_test", limit: skuReadsPerClaim, leaseSeconds: 120 });
    expect(h.port.record).toHaveBeenCalledWith({
      accountId: "acc_test",
      results: [
        { skuId: "7002", evidenceDigest: digest, claim: 4, outcome: { kind: "incomplete" } },
        { skuId: "7003", evidenceDigest: digest, claim: 5, outcome: { kind: "incomplete" } },
      ],
    });
    expect(h.issued).toMatchObject([{ pairingId: "pair_test", grantId: "grant_test", accountId: "acc_test", ...work }]);
  });

  it("issues nothing when the pairing's read access was withdrawn while Inventory was claiming", async () => {
    const options = { granted: true };
    const h = harness(options);
    h.port.claim.mockImplementationOnce(async () => {
      // A concurrent poll from the same pairing says it can no longer read SKUs.
      options.granted = false;
      return [{ ...work }];
    });
    expect(await h.services.claim(h.input, granted, h.identify, true)).not.toHaveProperty("skuReads");
    expect(h.issued).toEqual([]);
    await expect(h.services.ingest(h.input, ingestResults([result]), h.identify)).rejects.toMatchObject({
      code: "authorization-refused",
    });
    expect(h.port.record).not.toHaveBeenCalled();
  });

  it("keeps one TCGplayer read per claim: market evidence waits while SKU reads are issued", async () => {
    claimMarket.mockImplementation(async (_db: unknown, _scope: unknown, access: string) =>
      access === "granted" ? marketWork : "permission",
    );
    const both = { ...granted, marketEvidence: "granted" };
    const h = harness({ granted: true, market: true });
    h.port.claim.mockResolvedValueOnce([{ ...work }]);
    const issuedSkus = await h.services.claim(h.input, both, h.identify, true);
    expect(issuedSkus).toMatchObject({ skuReads: { expiresAt, items: [work] } });
    expect(issuedSkus).not.toHaveProperty("marketEvidence");
    expect(claimMarket).not.toHaveBeenCalled();
    // Nothing to read: the market request goes out.
    expect(await h.services.claim(h.input, both, h.identify, true)).toMatchObject({ marketEvidence: marketWork });
    // Only asking for SKU access is not a read, so the market request still goes out with it.
    const asking = harness({ market: true });
    const answer = await asking.services.claim(
      asking.input,
      { ...claim, marketEvidence: "granted" },
      asking.identify,
      true,
    );
    expect(answer).toMatchObject({ skuReads: "permission", marketEvidence: marketWork });
    claimMarket.mockReset();
  });

  // Issue: https://github.com/chase-sets/chase-sets/issues/12497
  it("gives market evidence its turn before SKU and order imports, but never before a new order", async () => {
    claimMarket.mockResolvedValue(marketWork);
    const all = { ...granted, history: "granted", newOrders: true, marketEvidence: "granted" };
    const h = harness({ granted: true, market: true, priceTurn: true });
    h.port.claim.mockResolvedValue([{ ...work }]);
    const prices = await h.services.claim(h.input, all, h.identify, true);
    expect(prices).toMatchObject({ marketEvidence: marketWork });
    expect(prices).not.toHaveProperty("skuReads");
    expect(prices).not.toHaveProperty("history");
    expect(h.port.claim).not.toHaveBeenCalled();
    // Asking for access is not a read, so it is still answered.
    const asked = await h.services.claim(h.input, { ...all, skuReads: "required" }, h.identify, true);
    expect(asked).toMatchObject({ marketEvidence: marketWork, skuReads: "permission" });

    claimMarket.mockClear();
    const waiting = harness({ granted: true, market: true, priceTurn: true, newOrder: true });
    const orders = await waiting.services.claim(waiting.input, all, waiting.identify, true);
    expect(orders).toHaveProperty("history");
    expect(orders).not.toHaveProperty("marketEvidence");
    // An older connector can't say which of its orders are new, so all of them go first.
    const { newOrders: _newOrders, ...withoutNewOrders } = all;
    const older = harness({ granted: true, market: true, priceTurn: true });
    expect(await older.services.claim(older.input, withoutNewOrders, older.identify, true)).toHaveProperty("history");
    expect(claimMarket).not.toHaveBeenCalled();

    // No card is due: the import goes on, and the cards are looked up once.
    claimMarket.mockResolvedValue(null);
    const none = harness({ granted: true, market: true, priceTurn: true });
    none.port.claim.mockResolvedValue([{ ...work }]);
    expect(
      await none.services.claim(none.input, { ...granted, marketEvidence: "granted" }, none.identify, true),
    ).toMatchObject({ skuReads: { items: [work] } });
    expect(claimMarket).toHaveBeenCalledOnce();
    claimMarket.mockReset();
  });

  it("claims nothing while the connection's provider window is closed", async () => {
    const h = harness({ windowClosed: true });
    expect(await h.services.claim(h.input, granted, h.identify, true)).not.toHaveProperty("skuReads");
    expect(h.port.claim).not.toHaveBeenCalled();
  });

  it("never offers reads to a paused connection, and an Inventory failure costs only the reads", async () => {
    const paused = harness({ paused: true });
    expect(await paused.services.claim(paused.input, claim, paused.identify, true)).not.toHaveProperty("skuReads");
    expect(paused.port.pending).not.toHaveBeenCalled();
    const former = harness({ member: false });
    expect(await former.services.claim(former.input, granted, former.identify, true)).not.toHaveProperty("skuReads");
    expect(former.port.claim).not.toHaveBeenCalled();
    const failing = harness();
    failing.port.claim.mockRejectedValueOnce(new Error("inventory down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const claimed = await failing.services.claim(failing.input, granted, failing.identify, true);
    expect(claimed).toMatchObject({ reservation: null });
    expect(claimed).not.toHaveProperty("skuReads");
    expect(warn).toHaveBeenCalledExactlyOnceWith("[channels] a connector claim went without its SKU reads", {
      connectionId: failing.input.connectionId,
      access: "granted",
      error: "inventory down",
    });
    warn.mockRestore();
  });

  it("puts the work or the access request on the claim response headers", async () => {
    const services = {
      verifyCredential: vi.fn(),
      resolveTransportPolicy: vi.fn().mockResolvedValue(connectorPolicyDefaults),
      claim: vi.fn<ConnectorTransportServices["claim"]>(),
      report: vi.fn(),
      ingest: vi.fn(),
      readAdmittedConnectorInboundEvents: vi.fn(),
    };
    const app = createConnectorTransportRoutes(services as unknown as ConnectorTransportRouteServices, {
      query: vi.fn().mockResolvedValue({ rows: [] }),
    });
    const post = () =>
      app.request("/connections/connection_test/claim", {
        method: "POST",
        headers: { authorization: "Bearer sentinel-token", "content-type": "application/json" },
        body: JSON.stringify({ skuReads: "granted" }),
      });
    services.claim.mockResolvedValueOnce({
      reservation: null,
      pollWindowSeconds: 60,
      skuReads: { expiresAt, items: [work] },
      connectionState: "active",
    });
    const response = await post();
    expect(JSON.parse(response.headers.get("X-Channel-Sku-Reads")!)).toEqual({ expiresAt, items: [work] });
    expect(await response.json()).toEqual({ reservation: null, pollWindowSeconds: 60 });
    services.claim.mockResolvedValueOnce({
      reservation: null,
      pollWindowSeconds: 60,
      skuReads: "permission",
      connectionState: "active",
    });
    const asked = await post();
    expect(asked.headers.get("X-Channel-Sku-Reads-Access")).toBe("required");
    expect(asked.headers.has("X-Channel-Sku-Reads")).toBe(false);
  });

  it("admits a closed result once, only for the work issued to this pairing and grant", async () => {
    const h = harness({ granted: true });
    for (const invalid of [
      ingestResults([result], { detail: "{}" }),
      ingestResults([{ ...result, outcome: { kind: "observed", facts: { ...facts, skuId: "1" } } }]),
      ingestResults([result], { retryAfterSeconds: 0 }),
    ])
      await expect(h.services.ingest(h.input, invalid, h.identify)).rejects.toMatchObject({ code: "invalid-request" });
    expect(h.sql).toEqual([]);
    // Nothing was issued: refused.
    await expect(h.services.ingest(h.input, ingestResults([result]), h.identify)).rejects.toMatchObject({
      code: "conflict",
    });
    h.port.claim.mockResolvedValueOnce([{ ...work }]);
    await h.services.claim(h.input, granted, h.identify, true);
    await h.services.ingest(h.input, ingestResults([result]), h.identify);
    expect(h.port.record).toHaveBeenCalledWith({ accountId: "acc_test", results: [result] });
    // Answered, so the next read may be claimed at once.
    expect(h.completed).toEqual([0]);
    // A replay finds the claim consumed.
    await expect(h.services.ingest(h.input, ingestResults([result]), h.identify)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(h.port.record).toHaveBeenCalledOnce();
  });

  it("keeps the window closed for ten seconds after a read TCGplayer did not answer", async () => {
    const h = harness({ granted: true });
    for (const kind of ["incomplete", "unreadable"]) {
      h.port.claim.mockResolvedValueOnce([{ ...work }]);
      await h.services.claim(h.input, granted, h.identify, true);
      await h.services.ingest(h.input, ingestResults([{ ...result, outcome: { kind } }]), h.identify);
    }
    expect(h.completed).toEqual([10_000, 10_000]);
  });

  it("takes turns with order history, and gives way when there are no cards to read", async () => {
    const both = { ...granted, history: "granted" };
    const h = harness({ granted: true, lastRead: "history" });
    h.port.claim.mockResolvedValueOnce([{ ...work }]);
    const cards = await h.services.claim(h.input, both, h.identify, true);
    expect(cards).toMatchObject({ skuReads: { items: [work] } });
    expect(cards).not.toHaveProperty("history");
    await h.services.ingest(h.input, ingestResults([result]), h.identify);
    h.port.claim.mockResolvedValueOnce([{ ...work, claim: 4 }]);
    const orders = await h.services.claim(h.input, both, h.identify, true);
    expect(orders).toHaveProperty("history");
    expect(orders).not.toHaveProperty("skuReads");
    expect(h.port.claim).toHaveBeenCalledOnce();

    const noCards = harness({ granted: true, lastRead: "history" });
    expect(await noCards.services.claim(noCards.input, both, noCards.identify, true)).toHaveProperty("history");
    expect(noCards.port.claim).toHaveBeenCalledOnce();
  });

  it("drops an observation of another product than the one issued", async () => {
    const h = harness({ granted: true });
    h.port.claim.mockResolvedValueOnce([{ ...work }]);
    await h.services.claim(h.input, granted, h.identify, true);
    const other = { ...result, outcome: { kind: "observed", facts: { ...facts, productId: "620001" } } };
    await h.services.ingest(h.input, ingestResults([other]), h.identify);
    expect(h.port.record).not.toHaveBeenCalled();
    expect(h.issued).toEqual([]);
  });

  it("refuses results from a pairing that never granted reads, a member who left or an inactive connection", async () => {
    for (const options of [
      { granted: false },
      { granted: true, member: false },
      { granted: true, paused: true },
      { granted: true, inactive: true },
    ]) {
      const h = harness(options);
      await expect(h.services.ingest(h.input, ingestResults([result]), h.identify)).rejects.toMatchObject({
        code: "authorization-refused",
      });
      expect(h.port.record).not.toHaveBeenCalled();
    }
  });

  it("stretches the connection's cooldown to TCGplayer's Retry-After, at most an hour", async () => {
    const h = harness({ granted: true });
    const incomplete = { ...result, outcome: { kind: "incomplete" } };
    for (const retryAfterSeconds of [120, 86_400]) {
      h.port.claim.mockResolvedValueOnce([{ ...work }]);
      await h.services.claim(h.input, granted, h.identify, true);
      await h.services.ingest(h.input, ingestResults([incomplete], { retryAfterSeconds }), h.identify);
    }
    expect(h.completed).toEqual([120_000, 3_600_000]);
  });

  it("admits an export without waiting for its links, which the live-export consumer opens", async () => {
    const h = harness({ granted: true });
    await expect(h.services.ingest(h.input, exportValue([row("7001")]), h.identify)).resolves.toBeUndefined();
    expect(h.sql.some((text) => text.includes("INSERT INTO channel_connector_inbound_events"))).toBe(true);
    expect(h.port.noteListed).not.toHaveBeenCalled();
  });
});
