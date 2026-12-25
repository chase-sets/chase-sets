import { afterEach, describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { forgetEbayOrders } from "../read-model/store";

describe("forgetting a disconnected eBay account's orders", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  async function forget(unfinished: Readonly<{ openOrders: number; unrecordedSales: number }>) {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const statements: string[] = [];
    const query = async (sql: string) => {
      statements.push(sql);
      return { rows: sql.startsWith("SELECT") ? [unfinished] : [] };
    };
    await forgetEbayOrders({ query } as PgQueryable, "chn_seller");
    return { statements, warn };
  }

  it("says how much unfinished work it drops, counted after reads stop and before anything else is deleted", async () => {
    const { statements, warn } = await forget({ openOrders: 2, unrecordedSales: 1 });
    expect(warn.mock.calls).toEqual([
      [expect.any(String), { connectionId: "chn_seller", openOrders: 2, unrecordedSales: 1 }],
    ]);
    const order = [
      "DELETE FROM channels_ebay_order_reads",
      "SELECT",
      "DELETE FROM channels_ebay_order_lines",
      "UPDATE channel_fulfillment_orders",
    ].map((text) => statements.findIndex((sql) => sql.startsWith(text)));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("says nothing when every order was finished", async () => {
    expect((await forget({ openOrders: 0, unrecordedSales: 0 })).warn).not.toHaveBeenCalled();
  });
});
