import { describe, expect, it } from "vitest";
import type { PgQueryResult, PgQueryable } from "@chase-sets/event-core-postgres";
import { listInventoryItems, listNativeInventoryExportItems } from "./queries";

describe("inventory item read model queries", () => {
  it("lists account inventory through a single paged query before aggregating active holds", async () => {
    const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
    const db: PgQueryable = {
      query: async <Row = Record<string, unknown>>(
        sql: string,
        values: readonly unknown[] = [],
      ): Promise<PgQueryResult<Row>> => {
        calls.push({ sql, values });

        if (sql.includes("WITH matching_items AS")) {
          return {
            rows: [
              {
                total_count: 12,
                item_id: "inv_1",
                account_id: "acc_1",
                catalog_catalog_item_id: "cat_1",
                product_id: "cat_1::condition:near_mint",
                selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
                graded_card: null,
                storage_location_id: "loc_1",
                storage_location_name: "Main shelf",
                ship_from_code: "HOME",
                ship_from_address: {
                  name: "Seller",
                  line1: "1 Main",
                  city: "Chicago",
                  state: "IL",
                  postalCode: "60601",
                  country: "US",
                },
                total_quantity: 5,
                held_quantity: 2,
                available_quantity: 3,
                acquisition_cost_amount: null,
                acquisition_cost_currency_code: null,
                created_at: "2026-07-01T00:00:00.000Z",
                updated_at: "2026-07-02T00:00:00.000Z",
              },
            ] as Row[],
            rowCount: 1,
          };
        }

        if (sql.includes("to_regclass('public.inventory_catalog_items')")) {
          return { rows: [{ table_name: null } as Row], rowCount: 1 };
        }

        throw new Error(`Unexpected query: ${sql}`);
      },
    };

    const result = await listInventoryItems(db, { accountId: "acc_1", limit: 100, offset: 0 });
    const listQuery = calls.find((call) => call.sql.includes("WITH matching_items AS"));

    expect(result.total).toBe(12);
    expect(result.items).toHaveLength(1);
    expect(listQuery?.values).toEqual(["acc_1", 100, 0, null, null, null, null]);
    expect(listQuery?.sql).toContain("COUNT(*) OVER()::integer AS total_count");
    expect(listQuery?.sql).toContain("FROM inventory_items");
    expect(listQuery?.sql).toContain("WHERE item.account_id = $1");
    expect(listQuery?.sql).toContain("($4::text IS NULL OR item.catalog_catalog_item_id = $4)");
    expect(listQuery?.sql).toContain("($5::text IS NULL OR item.product_id = $5)");
    expect(listQuery?.sql).toContain("($6::text IS NULL OR item.storage_location_id = $6)");
    expect(listQuery?.sql).toContain("$7::text IS NULL");
    expect(listQuery?.sql).toContain("LIMIT $2");
    expect(listQuery?.sql).toContain("OFFSET $3");
    expect(listQuery?.sql).toContain("LEFT JOIN LATERAL");
    expect(listQuery?.sql).toContain("WHERE inventory_holds.item_id = item.item_id");
    expect(listQuery?.sql).toContain("AND status = 'active'");
    expect(listQuery?.sql).not.toContain("SELECT COUNT(*) AS count");
    expect(listQuery?.sql).not.toContain("GROUP BY item_id");
    expect(result.items[0]).not.toHaveProperty("total_count");
  });

  it("returns an empty account inventory page without catalog enrichment work", async () => {
    const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
    const db: PgQueryable = {
      query: async <Row = Record<string, unknown>>(
        sql: string,
        values: readonly unknown[] = [],
      ): Promise<PgQueryResult<Row>> => {
        calls.push({ sql, values });

        if (sql.includes("WITH matching_items AS")) {
          return { rows: [], rowCount: 0 };
        }

        throw new Error(`Unexpected query: ${sql}`);
      },
    };

    const result = await listInventoryItems(db, { accountId: "acc_empty" });

    expect(result).toEqual({ items: [], total: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).not.toContain("SELECT COUNT(*) AS count");
    expect(calls.some((call) => call.sql.includes("inventory_catalog_items"))).toBe(false);
  });

  it("passes natural key and hold-derived availability filters into the paged inventory query", async () => {
    const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
    const db: PgQueryable = {
      query: async <Row = Record<string, unknown>>(
        sql: string,
        values: readonly unknown[] = [],
      ): Promise<PgQueryResult<Row>> => {
        calls.push({ sql, values });

        if (sql.includes("WITH matching_items AS")) {
          return { rows: [], rowCount: 0 };
        }

        throw new Error(`Unexpected query: ${sql}`);
      },
    };

    await listInventoryItems(db, {
      accountId: "acc_1",
      catalogItemId: "cat_1",
      productId: "prod_1",
      storageLocationId: "loc_1",
      availability: "available",
      limit: 25,
      offset: 5,
    });

    expect(calls[0]?.values).toEqual(["acc_1", 25, 5, "cat_1", "prod_1", "loc_1", "available"]);
  });

  describe("search", () => {
    const recording = () => {
      const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
      const db: PgQueryable = {
        query: async <Row = Record<string, unknown>>(
          sql: string,
          values: readonly unknown[] = [],
        ): Promise<PgQueryResult<Row>> => {
          calls.push({ sql, values });
          return { rows: [], rowCount: 0 };
        },
      };
      return { calls, db };
    };

    it("asks for every word, with what LIKE would read as a wildcard escaped", async () => {
      const { calls, db } = recording();
      await listInventoryItems(db, { accountId: "acc_1", search: "  100%  a_b \\ " });

      expect(calls[0]?.values).toEqual(["acc_1", 50, 0, null, null, null, null, "%100\\%%", "%a\\_b%", "%\\\\%"]);
      expect(calls[0]?.sql).toContain("WHERE item.account_id = $1");
      for (const parameter of ["$8", "$9", "$10"]) {
        expect(calls[0]?.sql.split(`ILIKE ${parameter}\n`)).toHaveLength(3);
      }
      expect(calls[0]?.sql).toContain("WHERE sku.account_id = $1");
    });

    it("reads as it does today when there is nothing to search for", async () => {
      const { calls, db } = recording();
      for (const search of [undefined, null, "", "   ", "\0"]) {
        await listInventoryItems(db, { accountId: "acc_1", search });
      }

      expect(new Set(calls.map((call) => call.sql)).size).toBe(1);
      expect(calls).toHaveLength(5);
      expect(calls[0]?.sql).not.toContain("ILIKE");
      expect(calls[0]?.sql).not.toContain("inventory_catalog_items");
      expect(calls[4]?.values).toEqual(["acc_1", 50, 0, null, null, null, null]);
    });

    it("counts again when an account with nothing in stock is read past its first page", async () => {
      const { calls, db } = recording();
      for (const search of [undefined, null, "", "   ", "\0"]) {
        calls.length = 0;
        expect(await listInventoryItems(db, { accountId: "acc_1", offset: 50, search })).toEqual({
          items: [],
          total: 0,
        });

        expect(calls.map((call) => call.values)).toEqual([
          ["acc_1", 50, 50, null, null, null, null],
          ["acc_1", 1, 0, null, null, null, null],
        ]);
        expect(calls[1]?.sql).toBe(calls[0]?.sql);
        expect(calls[0]?.sql).not.toContain("ILIKE");
      }
    });

    it("searches for no more than the first 100 characters", async () => {
      const { calls, db } = recording();
      await listInventoryItems(db, { accountId: "acc_1", search: "é".repeat(300) });

      expect(calls[0]?.values[7]).toBe(`%${"e".repeat(100)}%`);
    });

    it("folds accents in the words and in what they are looked for in", async () => {
      const { calls, db } = recording();
      await listInventoryItems(db, { accountId: "acc_1", search: "Pok\u00e9mon FLABE\u0301BE\u0301 \u30ac" });

      expect(calls[0]?.values.slice(7)).toEqual(["%pokemon%", "%flabebe%", "%\u30ac%"]);
      const [, from, to] = /translate\(sku\.normalized_seller_sku, '([^']+)', '([^']+)'\)/.exec(calls[0]!.sql) ?? [];
      expect(from).toHaveLength(to!.length);
      expect(to![from!.indexOf("\u00e9")]).toBe("e");
      expect(to![from!.indexOf("\u00c9")]).toBe("E");
      expect(calls[0]?.sql).toContain("catalog_item.card_variant");
    });

    it("asks once for a repeated word and for no more than eight", async () => {
      const { calls, db } = recording();
      await listInventoryItems(db, { accountId: "acc_1", search: "a A \u00e1 b c d e f g h i j" });

      expect(calls[0]?.values.slice(7)).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"].map((word) => `%${word}%`));
    });

    it("counts the matches again for a page past the last one", async () => {
      const calls: Array<readonly unknown[]> = [];
      const db: PgQueryable = {
        query: async <Row = Record<string, unknown>>(
          _sql: string,
          values: readonly unknown[] = [],
        ): Promise<PgQueryResult<Row>> => {
          calls.push(values);
          return calls.length === 1 ? { rows: [], rowCount: 0 } : { rows: [{ total_count: 7 } as Row], rowCount: 1 };
        },
      };

      const result = await listInventoryItems(db, { accountId: "acc_1", limit: 25, offset: 100, search: "base" });

      expect(result).toEqual({ items: [], total: 7 });
      expect(calls.map((values) => values.slice(0, 3))).toEqual([
        ["acc_1", 25, 100],
        ["acc_1", 1, 0],
      ]);
    });
  });

  it("lists native CSV export rows scoped to the account", async () => {
    const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
    const db: PgQueryable = {
      query: async <Row = Record<string, unknown>>(
        sql: string,
        values: readonly unknown[] = [],
      ): Promise<PgQueryResult<Row>> => {
        calls.push({ sql, values });
        return {
          rows: [
            {
              catalog_item_id: "cat_1",
              storage_location_id: "loc_1",
              total_quantity: 4,
              selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
              acquisition_cost_amount: "1.50",
              acquisition_cost_currency_code: "CAD",
            },
          ] as Row[],
          rowCount: 1,
        };
      },
    };

    const rows = await listNativeInventoryExportItems(db, { accountId: "acc_1" });

    expect(calls[0]?.sql).toContain("WHERE item.account_id = $1");
    expect(calls[0]?.sql).toContain("ORDER BY item.updated_at DESC, item.item_id ASC");
    expect(calls[0]?.values).toEqual(["acc_1"]);
    expect(rows).toEqual([
      {
        catalog_item_id: "cat_1",
        storage_location_id: "loc_1",
        total_quantity: 4,
        selected_options: [{ dimensionId: "condition", optionId: "near_mint" }],
        acquisition_cost_amount: "1.50",
        acquisition_cost_currency_code: "CAD",
      },
    ]);
  });
});
