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
  parseSellerMarketEvidenceBatch,
  sellerMarketEvidenceLimits,
  sellerMarketEvidencePayload,
} from "../domain/seller-market-evidence";
import { sellerMarketEvidenceDataClasses } from "../domain/retention";
import { connectorFeedSchemaSql } from "../read-model/schema";
import { sellerMarketEvidenceRetentionSweeps } from "../read-model/retention-policy";
import { tcgplayerOrdersSchemaSql } from "../../tcgplayer-orders/read-model/schema";
import {
  evidenceBatch,
  evidencePosture,
  evidenceProducts,
  evidenceSubmission,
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
