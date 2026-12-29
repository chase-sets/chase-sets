import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { describe, expect, it, vi } from "vitest";
import { readSellerListingNames } from "./listing-names";

describe("the names of a seller's listings", () => {
  it("reads every listing asked for at once, and only the seller's own", async () => {
    const query = vi.fn(async () => ({
      rows: [
        {
          listing_id: "lst_1",
          item_title: "Air Balloon",
          item_subtitle: "Scarlet & Violet",
          product_summary: "Form: Raw | Condition: Near Mint",
        },
        { listing_id: "lst_2", item_title: null, item_subtitle: null, product_summary: null },
      ],
    }));

    const names = await readSellerListingNames({ query } as unknown as PgQueryable, "acc_1", [
      "lst_1",
      "lst_2",
      "lst_gone",
    ]);

    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("account_id = $1"), [
      "acc_1",
      ["lst_1", "lst_2", "lst_gone"],
    ]);
    expect([...names]).toEqual([
      [
        "lst_1",
        { title: "Air Balloon", subtitle: "Scarlet & Violet", productSummary: "Form: Raw | Condition: Near Mint" },
      ],
      ["lst_2", { title: null, subtitle: null, productSummary: null }],
    ]);
  });

  it("reads nothing when no listing is asked for", async () => {
    const query = vi.fn();
    expect(await readSellerListingNames({ query } as unknown as PgQueryable, "acc_1", [])).toEqual(new Map());
    expect(query).not.toHaveBeenCalled();
  });
});
