import { describe, expect, it } from "vitest";
import type { PgPoolClient, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { compensatePendingOrderSourceClaim } from "./order-source-claims";
import type { OrderId } from "@chase-sets/primitives/typed-ids";

describe("ordering purchase limits", () => {
  it.each(["usage", "authority"])("rolls back no-Order compensation when %s fails", async (failure) => {
    const calls: string[] = [];
    const client: PgPoolClient = {
      query: async <Row = Record<string, unknown>>(sql: string) => {
        calls.push(sql);
        if (sql.includes("FOR UPDATE")) return { rows: [{ source_type: "cart-checkout" }] as Row[] };
        if (sql.includes("DELETE FROM ordering_listing_purchase_limit_claims")) {
          return {
            rows: [{ listing_id: "lst_1", quantity: 1, claimed_day: "2026-09-15", status: "claimed" }] as Row[],
          };
        }
        if (sql.includes("UPDATE ordering_listing_purchase_limit_usage")) throw new Error("usage failed");
        return { rows: [] as Row[] };
      },
      release: () => {},
    };
    const pool: PgTransactionalPool = { query: client.query, connect: async () => client };
    await expect(
      compensatePendingOrderSourceClaim(
        pool,
        {
          sourceType: "cart-checkout",
          sourceReferenceId: "chk_1",
          buyerAccountId: "acc_buyer",
          orderIds: ["ord_1" as OrderId],
        },
        async () => {
          expect(calls.at(-1)).toContain("FOR UPDATE");
          if (failure === "authority") throw new Error("authority failed");
          return false;
        },
      ),
    ).rejects.toThrow(`${failure} failed`);
    expect(calls.at(-1)).toBe("ROLLBACK");
    expect(calls.some((sql) => sql.includes("DELETE FROM ordering_order_source_claims"))).toBe(false);
    expect(calls).not.toContain("COMMIT");
  });
});
