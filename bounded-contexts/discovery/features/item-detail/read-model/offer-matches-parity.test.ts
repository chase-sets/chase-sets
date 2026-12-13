import { readFileSync } from "node:fs";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { describe, expect, it } from "vitest";
import { getDiscoveryItemDetailSellerOverlay } from "./queries";

const backend = new URL("../api/seller-overlay-backend/", import.meta.url);
const fixture = JSON.parse(readFileSync(new URL("offer-matches-fixture.json", backend), "utf8")) as {
  account: string;
  catalogItem: string;
  rows: Array<[string, boolean, string, string, number, string, number]>;
  localeOrder: string[];
  expected: string[];
};

describe("Discovery account offer match migration contract", () => {
  it("binds the fixed offer read and applies the same ranking and row mapping", async () => {
    expect([...fixture.localeOrder].sort((a, b) => a.localeCompare(b))).toEqual(fixture.localeOrder);
    const rows = fixture.rows.map(([id, fulfillable, currency, price, quantity, created, millis]) => {
      expect(Date.parse(created)).toBe(millis);
      return {
        offer_id: id,
        can_fulfill: fulfillable,
        price_currency_code: currency,
        price_amount: price,
        quantity_requested: quantity,
        created_at: created,
        selected_options: { unexpected: true },
      };
    });
    const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const db = {
      async query<Row = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
        calls.push({ sql: sql.replaceAll("\r\n", "\n").trim(), params });
        const replyRows: unknown[] = calls.length === 1 ? rows : [];
        return { rows: structuredClone(replyRows) as Row[] };
      },
    } satisfies PgQueryable;
    const reply = await getDiscoveryItemDetailSellerOverlay(db, {
      accountId: fixture.account,
      catalogItemId: fixture.catalogItem,
    });
    const sql = readFileSync(new URL("src/sql/account_offer_matches.sql", backend), "utf8").replaceAll("\r\n", "\n");
    const rankColumn =
      "       CASE WHEN isfinite(offer.created_at) THEN floor(EXTRACT(EPOCH FROM offer.created_at) * 1000)::bigint END AS rank_created_at_ms,\n";
    expect(sql).toContain(rankColumn);
    expect(calls[0]).toEqual({
      sql: sql.replace(rankColumn, "").trim(),
      params: [fixture.account, fixture.catalogItem],
    });
    expect(reply.accountOfferMatches).toEqual(
      fixture.expected.map((id) => ({
        ...rows.find((row) => row.offer_id === id),
        selected_options: [],
        acceptance_terms: null,
      })),
    );
  });
});
