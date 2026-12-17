import { describe, expect, it } from "vitest";
import { createDiscoveryListingPatch, createDiscoveryOfferPatch } from "../support/realtime-support/patches";

describe("discovery realtime market patches", () => {
  it("emits accepted offer changes as public demand removals", () => {
    const patch = createDiscoveryOfferPatch(["item:item_1"], {
      offer_id: "offer_1",
      status: "accepted",
    });

    expect(patch.changes).toEqual([
      {
        op: "remove",
        entity: "discovery.buyerOffer",
        id: "offer_1",
      },
    ]);
  });

  it("requires complete checkout-readiness evidence before realtime upserts public listings", () => {
    const readyPatch = createDiscoveryListingPatch(
      ["item:item_1"],
      {
        listing_id: "listing_1",
        catalog_catalog_item_id: "item_1",
        status: "active",
        seller_listing_availability_status: "available",
        product_measure_snapshot: { unit: "item", quantity: 1 },
        supply_total_quantity: 3,
        active_held_quantity: 1,
        visible_quantity: 2,
      },
      { active_listing_count: 1, lowest_price_amount: "10.00", total_visible_quantity: 2 },
    );
    const missingSellerAvailabilityPatch = createDiscoveryListingPatch(
      ["item:item_1"],
      {
        listing_id: "listing_1",
        catalog_catalog_item_id: "item_1",
        status: "active",
        product_measure_snapshot: { unit: "item", quantity: 1 },
        visible_quantity: 2,
      },
      { active_listing_count: 0, lowest_price_amount: null, total_visible_quantity: 0 },
    );

    expect(readyPatch.changes[0]).toMatchObject({
      op: "upsert",
      entity: "discovery.marketListing",
      id: "listing_1",
      value: {
        listing_id: "listing_1",
        catalog_catalog_item_id: "item_1",
        visible_quantity: 2,
      },
    });
    expect(readyPatch.changes[0]).not.toMatchObject({
      value: expect.objectContaining({
        product_measure_snapshot: expect.anything(),
        supply_total_quantity: expect.anything(),
        active_held_quantity: expect.anything(),
      }),
    });
    expect(missingSellerAvailabilityPatch.changes[0]).toEqual({
      op: "remove",
      entity: "discovery.marketListing",
      id: "listing_1",
    });
  });

  it("reads a legacy JSON-text shipping measure as present and JSON null as missing", () => {
    const listing = {
      listing_id: "listing_1",
      catalog_catalog_item_id: "item_1",
      status: "active",
      seller_listing_availability_status: "available",
      visible_quantity: 2,
    };
    const patch = (productMeasureSnapshot: unknown) =>
      createDiscoveryListingPatch(
        ["item:item_1"],
        { ...listing, product_measure_snapshot: productMeasureSnapshot },
        null,
      )
        .changes.slice(0, 2)
        .map((change) => change.op);

    expect(patch(JSON.stringify({ unit: "item", quantity: 1 }))).toEqual(["upsert", "upsert"]);
    expect(patch("null")).toEqual(["remove", "remove"]);
    expect(patch(null)).toEqual(["remove", "remove"]);
  });

  it("sends a public Listing's fields and none of its stored-only fields on every realtime upsert", () => {
    const listing = {
      listing_id: "listing_1",
      catalog_catalog_item_id: "item_1",
      account_id: "acc_seller",
      status: "active",
      seller_listing_availability_status: "available",
      seller_account_status: "active",
      product_measure_snapshot: { unit: "item", quantity: 1 },
      supply_total_quantity: 3,
      active_held_quantity: 1,
      inventory_item_id: "itm_1",
      storage_location_name: "Back room, box 4",
      quantity_cap: 3,
      ship_from_code: "HOME",
      visible_quantity: 2,
    };

    const patch = createDiscoveryListingPatch(["item:item_1"], listing, null);
    const upserts = patch.changes.filter((change) => change.op === "upsert");

    expect(upserts.map((change) => change.entity)).toEqual([
      "discovery.marketListing",
      "discovery.publicListingDetail",
    ]);
    for (const change of upserts) {
      expect(change).toMatchObject({
        value: {
          listing_id: "listing_1",
          account_id: "acc_seller",
          ship_from_code: "HOME",
          visible_quantity: 2,
        },
      });
      for (const field of [
        "inventory_item_id",
        "storage_location_name",
        "quantity_cap",
        "supply_total_quantity",
        "active_held_quantity",
        "product_measure_snapshot",
        "seller_account_status",
      ])
        expect((change as { value: object }).value).not.toHaveProperty(field);
    }
  });
});
