import { describe, expect, it, vi } from "vitest";
import type { SecondaryProduct } from "@chase-sets/tcgplayer-market-observations";
import type { PostgresEventStore } from "@chase-sets/event-core-postgres";
import { createChannelProviderRegistry } from "../../publication-port/api/registry";
import { createUnavailableOutboundSyncServices } from "../../outbound-sync/tests/test-support";
import type { ConnectorFeedServices } from "../api/runtime";
import { createConnectorTransport } from "../api/transport";
import { ConnectorPairingError, type ConnectorAuthority } from "../domain/contracts";
import { connectorPolicyDefaults, connectorTransportPolicy } from "../domain/policy";
import {
  assertSellerMarketEvidenceSubmission,
  buildSellerMarketEvidenceRequest,
  isSellerMarketEvidenceSubmission,
  marketProductChecks,
  marketProductsWithFiveSales,
  parseSellerMarketEvidenceBatch,
  sellerMarketEvidenceLimits,
  sellerMarketEvidencePayload,
  settleMarketRead,
  splitSellerMarketEvidencePayload,
} from "../domain/seller-market-evidence";
import {
  fullMarketRead,
  marketFirstDayWaitMs,
  marketFullReadAfterMs,
  marketPaceShare,
  marketRequestIntervalMs,
  marketSalesPagesPerRequest,
  marketSalesPageSpacingMs,
  newestMarketRead,
  newestSalesMarketEvidencePosture,
  nextMarketRequestAt,
  sellerMarketEvidencePosture,
} from "../domain/seller-market-evidence-pace";
import { tcgplayerLaneDefaults } from "../../connector-client/domain/tcgplayer-scheduler";
import { sellerMarketEvidenceDataClasses } from "../domain/retention";
import { connectorFeedSchemaSql } from "../read-model/schema";
import { sellerMarketEvidenceRetentionSweeps } from "../read-model/retention-policy";
import { tcgplayerOrdersSchemaSql } from "../../tcgplayer-orders/read-model/schema";
import {
  evidenceBatch,
  evidencePosture,
  evidenceProducts,
  evidenceSales,
  evidenceSubmission,
  unavailableAsks,
} from "./seller-market-evidence-test-support";

const issuedAt = "2026-10-07T12:00:00.000Z";
const now = new Date("2026-10-07T12:01:00.000Z");
const request = buildSellerMarketEvidenceRequest("4f0f6f1e-7c55-4b8e-9a51-0d6b3c2a1e10", issuedAt, {
  products: evidenceProducts,
  posture: evidencePosture,
});
const refused = (code: ConnectorPairingError["code"]) => expect.objectContaining({ code });

describe("seller market evidence data classes", () => {
  it("declares every Channels store of seller market evidence and its seller link, and sweeps the windowed ones", () => {
    const tables = [
      ...`${connectorFeedSchemaSql}\n${tcgplayerOrdersSchemaSql}`.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g),
    ]
      .map((match) => match[1]!)
      .filter((table) => /seller_market_evidence|seller_binding/.test(table));
    expect(tables.sort()).toEqual(
      sellerMarketEvidenceDataClasses
        .map((entry) => entry.store)
        .filter((store) => !store.startsWith("event:"))
        .sort(),
    );
    for (const entry of sellerMarketEvidenceDataClasses) {
      if (entry.retention !== "window") continue;
      const sweep = sellerMarketEvidenceRetentionSweeps.find((candidate) => candidate.tableName === entry.store);
      expect(sweep?.predicateSql).toContain(`candidate.${entry.clock} < CURRENT_TIMESTAMP`);
      expect(sweep?.predicateSql).toContain(`secs => ${entry.windowSeconds}`);
    }
    for (const entry of sellerMarketEvidenceDataClasses)
      if (entry.retention === "permanent-pseudonymous")
        expect(entry.fields.join(",")).not.toMatch(/account|connection|user|seller/i);
  });
});

describe("seller market evidence pace", () => {
  it("stays at half the extension's starting pace and never holds it longer than one visit", () => {
    expect(marketSalesPageSpacingMs).toBe(tcgplayerLaneDefaults.mpapi.delay);
    expect(marketPaceShare).toBeGreaterThanOrEqual(2);
    for (const read of [fullMarketRead, newestMarketRead])
      expect(read.products * read.salesPages).toBeLessThanOrEqual(marketSalesPagesPerRequest);
    expect(marketSalesPagesPerRequest * marketSalesPageSpacingMs).toBeLessThan(
      connectorPolicyDefaults.pollWindowSeconds * 1000,
    );
    expect(sellerMarketEvidencePosture.salesPageBudget).toBe(fullMarketRead.salesPages);
    // The later read is the same request with fewer pages of sales: nothing new is asked of TCGplayer.
    expect({ ...newestSalesMarketEvidencePosture, salesPageBudget: fullMarketRead.salesPages }).toEqual(
      sellerMarketEvidencePosture,
    );
  });

  it("waits after an answer twice as long as its pages take, or the whole interval when it has gaps", () => {
    const after = (salesPages: number, allRead: boolean, firstDay = false) =>
      nextMarketRequestAt(new Date(issuedAt), { salesPages, allRead, firstDay }).getTime() - Date.parse(issuedAt);
    expect([0, 1, 3, 4].map((pages) => after(pages, true))).toEqual([20_000, 20_000, 60_000, 80_000]);
    expect(after(4, false)).toBe(marketRequestIntervalMs);
    // The first day is slower for small reads too, and never shortens the wait after gaps.
    expect([0, 1, 3, 4].map((pages) => after(pages, true, true))).toEqual(Array(4).fill(marketFirstDayWaitMs));
    expect(after(4, false, true)).toBe(marketRequestIntervalMs);
  });

  it("asks for the asks of verified sellers only", () => {
    expect(sellerMarketEvidencePosture.listingsVerifiedOnly).toBe(true);
    expect(newestSalesMarketEvidencePosture.listingsVerifiedOnly).toBe(true);
  });
});

describe("what a card's read adds", () => {
  const capturedAt = new Date("2026-10-07T12:00:30.000Z");
  const ago = (hours: number) => capturedAt.getTime() - hours * 3_600_000;
  const dates = (hours: readonly number[]) => hours.map((value) => new Date(ago(value)).toISOString());
  const known = { latestSaleAt: new Date(ago(20)), fullReadAfter: new Date(ago(-1_000)) };
  function settle(
    hours: readonly number[],
    read: Partial<Parameters<typeof settleMarketRead>[1]> & {
      coverage?: string;
      listings?: object;
      rejectedRows?: number;
    } = {},
  ) {
    const { coverage, listings, rejectedRows = 0, ...rest } = read;
    const batch = JSON.parse(
      evidenceBatch(request, {
        posture: sellerMarketEvidencePosture,
        override: () => ({ sales: { ...evidenceSales(hours.map(ago), coverage), rejectedRows }, listings }),
      }),
    );
    const { product, state } = settleMarketRead(batch.products[0], { full: false, known, capturedAt, now, ...rest });
    return { sales: product.sales.rows.map((row) => row.orderDate), coverage: product.sales.coverage, state };
  }

  it("keeps every sale of a full read and plans the next full one", () => {
    expect(settle([30, 60, 900], { full: true, known: null })).toMatchObject({
      sales: dates([30, 60, 900]),
      state: { latestSaleAt: new Date(ago(30)), fullReadAfter: new Date(now.getTime() + marketFullReadAfterMs) },
    });
    // A card without any sale is known too.
    expect(settle([], { full: true, known: null }).state!.latestSaleAt).toBeNull();
  });

  it("drops from a later read the sales already recorded, except a day of overlap", () => {
    expect(settle([1, 20, 44, 45, 90, 91])).toMatchObject({
      sales: dates([1, 20, 44]),
      state: { latestSaleAt: new Date(ago(1)), fullReadAfter: known.fullReadAfter },
    });
    // Nothing sold since: the newest known sale stays the newest.
    expect(settle([44, 90]).state!.latestSaleAt).toEqual(known.latestSaleAt);
  });

  it("asks for a full read when a page does not reach what is known, or a day fills one", () => {
    const truncated = "page-budget-truncated";
    expect(settle([1, 2, 3], { coverage: truncated }).state!.fullReadAfter).toEqual(now);
    expect(settle([1, 2, 20], { coverage: truncated }).state!.fullReadAfter).toEqual(known.fullReadAfter);
    expect(settle([1, 2, 3]).state!.fullReadAfter).toEqual(known.fullReadAfter);
    const none = { ...known, latestSaleAt: null };
    expect(settle([1, 2, 3], { coverage: truncated, known: none }).state!.fullReadAfter).toEqual(now);
    const hours = (count: number, step: number) => Array.from({ length: count }, (_, index) => (index + 1) * step);
    expect(settle(hours(40, 0.5), { full: true }).state!.fullReadAfter).toEqual(now);
    expect(settle(hours(40, 2), { full: true }).state!.fullReadAfter).not.toEqual(now);
  });

  it("reads every sale again after a read with a refused one, whose sales don't count", () => {
    expect(settle([1, 20], { rejectedRows: 1 }).state!.fullReadAfter).toEqual(now);
    expect(settle([1, 20], { rejectedRows: 1, full: true }).state!.fullReadAfter).toEqual(now);
  });

  it("does not let a sale dated after the read hide later sales", () => {
    expect(settle([-48, 1, 30]).state!.latestSaleAt).toEqual(new Date(ago(1)));
  });

  it("never takes exactly five sales for all of them, because a signed-out browser may see no more", () => {
    const five = [1, 20, 44, 45, 90];
    for (const read of [{ full: true, known: null }, {}])
      expect(settle(five, read)).toEqual({ sales: dates(five), coverage: "unknown", state: null });
    expect(settle(five.slice(1)).coverage).toBe("complete");
    expect(settle([...five, 91]).coverage).toBe("complete");
    // Five of more is a page that says so, not a whole answer.
    expect(settle(five, { coverage: "page-budget-truncated" }).coverage).toBe("page-budget-truncated");
  });

  it("remembers nothing of a read TCGplayer did not answer in full", () => {
    expect(settle([1, 30], { listings: unavailableAsks }).state).toBeNull();
    expect(settle([1, 30], { coverage: "unknown" }).state).toBeNull();
    // Its reported total contradicts its rows, or changed between two pages.
    expect(settle([1, 30], { coverage: "inconsistent" }).state).toBeNull();
    expect(settle([1, 30], { listings: { coverage: "inconsistent", reportedTotal: 9 } }).state).toBeNull();
  });
});

describe("an answer larger than one event", () => {
  const payload = sellerMarketEvidencePayload(
    "5d1c3a2b-0e4f-4a6b-8c7d-9e0f1a2b3c4d",
    request,
    { "101": "cat_evidence_a", "202": "cat_evidence_b" },
    parseSellerMarketEvidenceBatch(evidenceSubmission(request), request, now),
  );
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

  it("stays one event up to the limit and is split between cards past it", () => {
    expect(splitSellerMarketEvidencePayload(payload, bytes(payload) + 1)).toEqual([payload]);
    const parts = splitSellerMarketEvidencePayload(payload, bytes(payload) - 1);
    expect(parts).toEqual(payload.products.map((product) => ({ ...payload, products: [product] })));
    for (const part of parts) expect(bytes(part)).toBeLessThan(bytes(payload));
    // One card alone is never cut: the event store refuses it, and another card takes its turn.
    expect(splitSellerMarketEvidencePayload(payload, 10)).toHaveLength(2);
  });
});

describe("seller market evidence admission rules", () => {
  it("dates each product by its older successful read, never by another product or a failed page", () => {
    const [first, second] = JSON.parse(evidenceBatch(request)).products as [SecondaryProduct, SecondaryProduct];
    const earlier = { ...first.sales, responseObservedAt: issuedAt };
    expect(marketProductChecks([{ ...first, sales: { ...first.sales, status: "unavailable" } }], now)).toEqual({});
    for (const failed of [
      { ...second.listings, status: "unavailable" as const },
      { ...second.listings, responseObservedAt: null },
      { ...second.listings, rejectedRows: 1 },
      { ...second.listings, coverage: "unknown" as const },
      { ...second.listings, coverage: "inconsistent" as const },
    ]) {
      expect(
        marketProductChecks(
          [
            { ...first, sales: earlier },
            { ...second, listings: failed },
          ],
          now,
        ),
      ).toEqual({ 101: issuedAt });
    }
    expect(marketProductChecks([first], new Date(issuedAt))).toEqual({ 101: issuedAt });
  });
  it("publishes an endpoint with a refused row as one that sets no price, and leaves the other alone", () => {
    const parsed = parseSellerMarketEvidenceBatch(evidenceSubmission(request), request, now);
    const [first, second] = parsed.products as [SecondaryProduct, SecondaryProduct];
    const items = { "101": "cat_evidence_a", "202": "cat_evidence_b" };
    const coverage = (sales: number, listings: number) =>
      sellerMarketEvidencePayload("5d1c3a2b-0e4f-4a6b-8c7d-9e0f1a2b3c4d", request, items, {
        ...parsed,
        products: [
          {
            ...first,
            sales: { ...first.sales, rejectedRows: sales },
            listings: { ...first.listings, rejectedRows: listings },
          },
          second,
        ] as never,
      }).products.map((product) => [product.sales.coverage, product.listings.coverage]);
    const whole = [first.sales.coverage, first.listings.coverage];
    expect(whole).not.toContain("unknown");
    expect(coverage(0, 0)[0]).toEqual(whole);
    expect(coverage(1, 0)[0]).toEqual(["unknown", whole[1]]);
    expect(coverage(0, 1)[0]).toEqual([whole[0], "unknown"]);
  });
  it("counts no check for a product with exactly five sales, and names it", () => {
    const [first, second] = JSON.parse(evidenceBatch(request)).products as [SecondaryProduct, SecondaryProduct];
    const sales = { ...first.sales, ...evidenceSales([1, 2, 3, 4, 5].map((day) => now.getTime() - day * 86_400_000)) };
    const five = { ...first, sales } as SecondaryProduct;
    expect(Object.keys(marketProductChecks([five, second], now))).toEqual(["202"]);
    expect(marketProductsWithFiveSales([five, second])).toEqual(["101"]);
    expect(
      marketProductsWithFiveSales([{ ...five, sales: { ...five.sales, status: "unavailable" } } as SecondaryProduct]),
    ).toEqual([]);
  });
  it("issues a secondary request in product order with the endpoint policy it will hold the answer to", () => {
    expect(request.phase).toBe("secondary");
    expect(request.products.map((product) => product.productId)).toEqual([101, 202]);
    expect(request.posture).toEqual(evidencePosture);
    expect(() =>
      buildSellerMarketEvidenceRequest(request.requestId, issuedAt, { products: [], posture: evidencePosture }),
    ).toThrow(refused("invalid-request"));
    expect(() =>
      buildSellerMarketEvidenceRequest(request.requestId, issuedAt, {
        products: [evidenceProducts[0], { ...evidenceProducts[0], catalogItemId: "cat_other" }],
        posture: evidencePosture,
      }),
    ).toThrow(refused("invalid-request"));
  });

  it("refuses a submission that does not say the seller's own listings were removed", () => {
    const valid = evidenceSubmission(request);
    expect(isSellerMarketEvidenceSubmission(valid)).toBe(true);
    expect(isSellerMarketEvidenceSubmission({ inboundKind: "order" })).toBe(false);
    expect(() => assertSellerMarketEvidenceSubmission(valid, 1_000_000)).not.toThrow();
    for (const invalid of [
      { ...valid, ownListingsExcluded: false },
      { ...valid, ownListingsExcluded: undefined },
      { ...valid, seller: "seller-name" },
      { ...valid, requestId: "not-a-request" },
      { ...valid, sellerName: "Card Shop" },
      { ...valid, batch: "" },
    ])
      expect(() => assertSellerMarketEvidenceSubmission(invalid, 1_000_000)).toThrow(refused("invalid-request"));
    expect(() => assertSellerMarketEvidenceSubmission(valid, 10)).toThrow(refused("invalid-request"));
  });

  it("admits only the requested products under the requested endpoint policy and capture window", () => {
    const parsed = parseSellerMarketEvidenceBatch(evidenceSubmission(request), request, now);
    expect(parsed.capturedAt).toBe("2026-10-07T12:00:01.000Z");
    const cases = [
      // A product Chase Sets did not ask about.
      evidenceBatch(request, { productIds: [101, 303] }),
      // One requested product left out.
      evidenceBatch(request, { productIds: [101] }),
      // A different endpoint policy than the one issued.
      evidenceBatch(request, { posture: { ...evidencePosture, listingsPageBudget: 2 } }),
      // Read before the request existed.
      evidenceBatch(request, { requestedAt: "2026-10-07T11:50:00.000Z" }),
      // Claims a time after the server's clock.
      evidenceBatch(request, { observedAt: "2026-10-07T12:10:00.000Z" }),
      // Not the canonical contract text.
      JSON.stringify(JSON.parse(evidenceBatch(request)), null, 2),
    ];
    for (const batch of cases)
      expect(() => parseSellerMarketEvidenceBatch(evidenceSubmission(request, { batch }), request, now)).toThrow(
        refused("invalid-request"),
      );
  });

  it("reduces the batch to delivered asks and sales under the seller's pseudonym and currency", () => {
    const parsed = parseSellerMarketEvidenceBatch(evidenceSubmission(request), request, now);
    const subject = "5d1c3a2b-0e4f-4a6b-8c7d-9e0f1a2b3c4d";
    const payload = sellerMarketEvidencePayload(
      subject,
      request,
      { "101": "cat_evidence_a", "202": "cat_evidence_b" },
      parsed,
    );
    // The event is permanent: only the declared fields persist, and none names the seller.
    const declared = sellerMarketEvidenceDataClasses.find(
      (entry) => entry.store === "event:channels.seller-market-evidence.admitted",
    );
    expect(Object.keys(payload).sort()).toEqual([...(declared as { fields: readonly string[] }).fields].sort());
    expect(payload).toMatchObject({
      requestId: request.requestId,
      subject,
      providerKey: "tcgplayer",
      currencyCode: "USD",
      issuedAt,
      capturedAt: "2026-10-07T12:00:01.000Z",
    });
    expect(payload.products.map((product) => [product.providerProductId, product.catalogItemId])).toEqual([
      [101, "cat_evidence_a"],
      [202, "cat_evidence_b"],
    ]);
    expect(payload.products[0]!.listings.rows.map((row) => [row.sellerOrdinal, row.deliveredAmount])).toEqual([
      [1, "5.75"],
      [2, "4.75"],
    ]);
    expect(payload.products[0]!.sales.rows[0]).toEqual({
      condition: "Near Mint",
      variant: "Normal",
      language: "English",
      listingType: "ListingWithoutPhotos",
      quantity: 1,
      unitPriceAmount: "4.25",
      shippingAmount: "0.99",
      soldAt: "2026-10-06T18:30:00.000Z",
    });
    expect(JSON.stringify(payload)).not.toMatch(/seller(Key|Name)|credentials|cookie|acc_|connection|usr_/i);
    expect(() => sellerMarketEvidencePayload(subject, request, { "101": "cat" }, parsed)).toThrow(
      refused("invalid-request"),
    );
  });
  it("bounds every number before a fact can be appended", () => {
    const batch = (options: Parameters<typeof evidenceBatch>[1]) =>
      parseSellerMarketEvidenceBatch(
        evidenceSubmission(request, { batch: evidenceBatch(request, options) }),
        request,
        now,
      );
    const items = { "101": "cat_evidence_a", "202": "cat_evidence_b" };
    const reduce = (options: Parameters<typeof evidenceBatch>[1]) =>
      sellerMarketEvidencePayload("5d1c3a2b-0e4f-4a6b-8c7d-9e0f1a2b3c4d", request, items, batch(options));
    // Sale quantity: one row past Postgres integer would stop the projection for good.
    expect(sellerMarketEvidenceLimits.saleQuantity).toBe(100_000);
    for (const quantity of [0, sellerMarketEvidenceLimits.saleQuantity])
      expect(reduce({ saleQuantity: quantity }).products[0]!.sales.rows[0]!.quantity).toBe(quantity);
    for (const quantity of [sellerMarketEvidenceLimits.saleQuantity + 1, 2_147_483_647, 2_147_483_648])
      expect(() => batch({ saleQuantity: quantity })).toThrow(refused("invalid-request"));
    // The largest contract prices still fit numeric(12,2) once price and shipping are added.
    const payload = reduce({ unitPrice: "9999999.99", listingPrice: "9999999.99", listingShipping: "9999999.99" });
    expect(payload.products[0]!.listings.rows[0]!.deliveredAmount).toBe("19999999.98");
    expect(payload.products[0]!.sales.rows[0]!.unitPriceAmount).toBe("9999999.99");
    // Provider product ids are stored as Postgres integer.
    const product = (providerProductId: number) => () =>
      buildSellerMarketEvidenceRequest(request.requestId, issuedAt, {
        products: [{ catalogItemId: "cat_limit", providerProductId, skuIds: [1] }],
        posture: evidencePosture,
      });
    expect(product(sellerMarketEvidenceLimits.providerProductId)).not.toThrow();
    for (const id of [0, sellerMarketEvidenceLimits.providerProductId + 1, 2 ** 53])
      expect(product(id)).toThrow(refused("invalid-request"));
  });
});

describe("seller market evidence transport", () => {
  const active: ConnectorAuthority = {
    connectionId: "connection_test",
    accountId: "acc_test",
    connectionState: "active",
    inbound: "live",
    pairingId: "pair_test",
    claimReportAllowed: true,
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
  function transport(authority: ConnectorAuthority, eventStore?: PostgresEventStore) {
    const calls: string[] = [];
    const query = vi.fn(async () => {
      calls.push("query");
      return { rows: [] };
    });
    const withAuthority = (async (_input, work) => {
      calls.push("authority");
      return work(authority, { query } as never, Date.parse("2026-10-07T13:00:00Z"));
    }) as ConnectorFeedServices["withAuthority"];
    const services = createConnectorTransport({
      db: { query, connect: vi.fn() } as never,
      authority: { withAuthority } as ConnectorFeedServices,
      outboundSync: createUnavailableOutboundSyncServices(),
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
      ...(eventStore ? { eventStore } : {}),
      now: () => now,
    });
    return { services, calls };
  }
  const input = { token: "synthetic", connectionId: "connection_test" };

  it("refuses an invalid submission before reading any authority and needs the event store", async () => {
    const without = transport(active);
    await expect(
      without.services.ingest(input, { ...evidenceSubmission(request), ownListingsExcluded: false }, vi.fn()),
    ).rejects.toThrow(refused("invalid-request"));
    await expect(without.services.ingest(input, evidenceSubmission(request), vi.fn())).rejects.toThrow(
      refused("unavailable"),
    );
    expect(without.calls).toEqual([]);
  });

  it("refuses a paused connection, a removed member and a missing grant before reading the request", async () => {
    const append = vi.fn();
    for (const authority of [
      { ...active, connectionState: "paused" as const },
      { ...active, claimReportAllowed: false },
      { ...active, grant: null },
    ]) {
      const h = transport(authority, { appendToStreamInTransaction: append } as unknown as PostgresEventStore);
      await expect(h.services.ingest(input, evidenceSubmission(request), vi.fn())).rejects.toThrow(
        refused("authorization-refused"),
      );
      expect(h.calls).toEqual(["authority"]);
    }
    expect(append).not.toHaveBeenCalled();
  });
});
