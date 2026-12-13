import { readFileSync } from "node:fs";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { describe, expect, it } from "vitest";
import { getDiscoveryItemDetail, getDiscoveryItemDetailSellerOverlay } from "./queries";

const backend = new URL("../api/seller-overlay-backend/", import.meta.url);
const fixture = JSON.parse(readFileSync(new URL("seller-supply-fixture.json", backend), "utf8")) as {
  account: string;
  catalogItem: string;
  inventoryRows: unknown[];
  inventory: unknown[];
  cases: Array<{
    selection: string | null;
    stockRow: boolean | null;
    listingRow: unknown;
    stock: boolean;
    listing: unknown;
  }>;
};

function fixedSql(file: string) {
  return readFileSync(new URL(`src/sql/${file}.sql`, backend), "utf8")
    .replaceAll("\r\n", "\n")
    .trim();
}

describe("Discovery seller supply read-model migration contract", () => {
  it("selects the canonical item using the incumbent reference candidates and priority", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const db = {
      async query(sql: string, params?: readonly unknown[]) {
        calls.push({ sql: sql.replaceAll("\r\n", "\n").trim(), params });
        return { rows: [] };
      },
    } satisfies PgQueryable;
    expect(await getDiscoveryItemDetail(db, "older-slug")).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toEqual(["older-slug"]);
    // The overlay consumes only catalog_item_id, not the other item columns.
    expect(calls[0]?.sql.replace(/^SELECT[\s\S]*?(?=\n +FROM \()/, "SELECT page.catalog_item_id")).toBe(
      fixedSql("item_reference"),
    );
  });

  for (const example of fixture.cases) {
    it(`binds the fixed reads and maps projection rows for selection ${JSON.stringify(example.selection)}`, async () => {
      const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
      const replies = [
        [],
        fixture.inventoryRows,
        example.stockRow === null ? [] : [{ exists: example.stockRow }],
        example.listingRow === null ? [] : [example.listingRow],
      ];
      const db = {
        async query<Row = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
          const rows = replies[calls.length];
          if (!rows) throw new Error("unexpected read");
          calls.push({ sql: sql.replaceAll("\r\n", "\n").trim(), params });
          return { rows: structuredClone(rows) as Row[] };
        },
      } satisfies PgQueryable;

      const reply = await getDiscoveryItemDetailSellerOverlay(db, {
        accountId: fixture.account,
        catalogItemId: fixture.catalogItem,
        selectedListingId: example.selection,
      });
      expect(calls.slice(1)).toEqual([
        { sql: fixedSql("seller_inventory"), params: [fixture.account, fixture.catalogItem] },
        { sql: fixedSql("listing_stock_exists"), params: [fixture.account] },
        ...(example.selection
          ? [{ sql: fixedSql("selected_listing"), params: [example.selection, fixture.account, fixture.catalogItem] }]
          : []),
      ]);
      expect(reply.sellerInventoryItems).toEqual(fixture.inventory);
      expect(reply.hasListingStockLocation).toBe(example.stock);
      expect(reply.selectedSellerListing).toEqual(example.listing);
    });
  }
});
