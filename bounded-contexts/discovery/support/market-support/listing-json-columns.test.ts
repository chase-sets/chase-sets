import { describe, expect, it } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { listingJsonObject, listingJsonObjectParameter } from "./listing-json-columns";
import { buildDiscoveryMarketProjectionHandlers } from "./projection";

const snapshot = { productId: "cat_1::raw", weightOunces: 1, lengthInches: 3.5 };
const gradedCard = { gradingCompany: "PSA", grade: "10", certificationNumber: null };

describe("Discovery market listing json columns", () => {
  it("reads stored objects and legacy JSON text, and nothing else, as objects", () => {
    expect(listingJsonObject(snapshot)).toEqual(snapshot);
    expect(listingJsonObject(JSON.stringify(snapshot))).toEqual(snapshot);
    for (const value of [null, undefined, "null", "", "{", "[1]", "3", [snapshot], 3, true])
      expect(listingJsonObject(value)).toBeNull();
  });

  it("encodes a parameter once and leaves absent values as SQL NULL", () => {
    expect(listingJsonObjectParameter(snapshot)).toBe(JSON.stringify(snapshot));
    expect(listingJsonObjectParameter(JSON.stringify(snapshot))).toBe(JSON.stringify(snapshot));
    expect(listingJsonObjectParameter(null)).toBeNull();
    expect(listingJsonObjectParameter(undefined)).toBeNull();
  });
});

describe("marketplace.listing.created in the Discovery market projection", () => {
  it.each([
    { source: "the event payload", payload: { productMeasureSnapshot: snapshot, gradedCard }, stored: null },
    { source: "the stored Product Measure", payload: { gradedCard: null }, stored: snapshot },
    { source: "neither", payload: {}, stored: null },
  ])("writes the snapshot from $source as an object or SQL NULL", async ({ payload, stored }) => {
    const listingWrites: { sql: string; values: readonly unknown[] }[] = [];
    const db: PgQueryable = {
      async query<Row>(sql: string, values: readonly unknown[] = []) {
        if (sql.includes("INSERT INTO discovery_market_listings")) listingWrites.push({ sql, values });
        if (sql.includes("FROM discovery_market_product_measures") && stored)
          return { rows: [{ measure_snapshot: stored }] as Row[] };
        return { rows: [] as Row[] };
      },
    };

    await buildDiscoveryMarketProjectionHandlers(db)["marketplace.listing.created"]!(
      buildTransportEvent(
        "marketplace.listing.created",
        {
          listingId: "lst_1",
          accountId: "acc_1",
          inventoryItemId: "inv_1",
          catalogItemId: "cat_1",
          productId: "cat_1::raw",
          itemTitle: "Card",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: null,
          storageLocationName: null,
          shipFromCode: null,
          priceAmount: "1.00",
          quantityCap: 1,
          ...payload,
        },
        {
          id: "evt_1",
          streamId: "marketplace.listing-lst_1",
          streamVersion: 1,
          globalPosition: "1",
          tenantId: "tnt_test",
          audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
          timing: { occurredAt: "2026-12-17T00:00:00.000Z", recordedAt: "2026-12-17T00:00:00.000Z" },
        },
      ),
    );

    expect(listingWrites).toHaveLength(1);
    const [{ sql, values }] = listingWrites;
    const columns = /INSERT INTO discovery_market_listings \(([^)]*)\)/.exec(sql)![1].split(", ");
    const parameter = (column: string) => {
      const index = columns.indexOf(column);
      expect(sql).not.toContain(`$${index + 1}::jsonb`);
      return values[index];
    };
    const expectedSnapshot = (payload as { productMeasureSnapshot?: object }).productMeasureSnapshot ?? stored;
    const expectedGradedCard = (payload as { gradedCard?: object | null }).gradedCard ?? null;

    expect(parameter("product_measure_snapshot")).toBe(expectedSnapshot ? JSON.stringify(expectedSnapshot) : null);
    expect(parameter("graded_card")).toBe(expectedGradedCard ? JSON.stringify(expectedGradedCard) : null);
  });
});
