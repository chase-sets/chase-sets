import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { BcContextManifest } from "@chase-sets/bounded-context-module";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { buildListingStockReactionHandlers, marketplaceSupplyCheckpointKey } from "./listing-stock-reaction";

const reactionName = "marketplace-listing-stock-reaction";
const manifest = JSON.parse(
  readFileSync(new URL("../../../../context.json", import.meta.url), "utf8"),
) as BcContextManifest;

function setup(heldItemId: string | null = "inv_1", supplyApplied = true) {
  const raiseListingFollowingStock = vi.fn(async () => undefined);
  const raiseListingsFollowingStock = vi.fn(async () => undefined);
  const raiseListingsBesideListing = vi.fn(async () => undefined);
  const query = vi.fn(async (text: string, _values?: readonly unknown[]) => {
    if (text.includes("event_subscription_checkpoints")) return { rows: [{ applied: supplyApplied }], rowCount: 1 };
    return { rows: heldItemId ? [{ item_id: heldItemId }] : [], rowCount: heldItemId ? 1 : 0 };
  });
  const handlers = buildListingStockReactionHandlers(
    { query } as unknown as PgQueryable,
    {
      raiseListingFollowingStock,
      raiseListingsFollowingStock,
      raiseListingsBesideListing,
    } as never,
  );
  return { handlers, query, raiseListingFollowingStock, raiseListingsFollowingStock, raiseListingsBesideListing };
}

function event(type: string, data: Record<string, unknown>, streamId = "inventory.item-inv_1") {
  return buildTransportEvent(type, data, { id: "evt_1", streamId });
}

describe("listing stock reaction", () => {
  it("raises an item's Listings when stock is added, and leaves them alone when it is taken away", async () => {
    const { handlers, raiseListingsFollowingStock } = setup();
    const adjusted = handlers["inventory.item.adjusted"]!;

    await adjusted(event("inventory.item.adjusted", { itemId: "inv_1", quantityDelta: -2 }));
    await adjusted(event("inventory.item.adjusted", { itemId: "inv_1", quantityDelta: 0 }));
    expect(raiseListingsFollowingStock).not.toHaveBeenCalled();

    await adjusted(event("inventory.item.adjusted", { itemId: "inv_1", quantityDelta: 3 }));
    expect(raiseListingsFollowingStock.mock.calls).toEqual([["inv_1"]]);
  });

  it.each(["inventory.hold.released", "inventory.hold.expired"])(
    "raises the Listings of the item %s frees",
    async (type) => {
      const { handlers, query, raiseListingsFollowingStock } = setup("inv_held");
      await handlers[type]!(event(type, { holdId: "hld_1" }, "inventory.hold-hld_1"));
      expect(query).toHaveBeenCalledWith(expect.stringContaining("marketplace_supply_holds"), ["hld_1"]);
      expect(raiseListingsFollowingStock.mock.calls).toEqual([["inv_held"]]);
    },
  );

  it("does nothing for a hold Marketplace never recorded", async () => {
    const { handlers, raiseListingsFollowingStock } = setup(null);
    await handlers["inventory.hold.released"]!(event("inventory.hold.released", { holdId: "hld_1" }));
    expect(raiseListingsFollowingStock).not.toHaveBeenCalled();
  });

  it("waits for the supply projection, so a raise never reads the stock from before the change", async () => {
    const { handlers, query, raiseListingsFollowingStock } = setup("inv_1", false);
    // Inventory's side of the subscription knows nothing of a Marketplace projection.
    const context = { hasSourceProjectionApplied: vi.fn(async () => true) };
    const stockAdded = event("inventory.item.adjusted", { itemId: "inv_1", quantityDelta: 3 });

    await expect(handlers["inventory.item.adjusted"]!(stockAdded, context as never)).rejects.toMatchObject({
      message: "marketplace-inventory-supply-projection has not applied inventory.item.adjusted evt_1 yet.",
    });
    expect(query.mock.calls.map(([, values]) => values)).toEqual([
      [marketplaceSupplyCheckpointKey, "evt_1", "inventory.item-inv_1", String(stockAdded.globalPosition)],
    ]);
    expect(context.hasSourceProjectionApplied).not.toHaveBeenCalled();
    expect(raiseListingsFollowingStock).not.toHaveBeenCalled();
  });

  it("raises a Listing as it goes on sale", async () => {
    const { handlers, raiseListingFollowingStock, raiseListingsFollowingStock } = setup();
    await handlers["marketplace.listing.published"]!(
      event("marketplace.listing.published", {}, "marketplace.listing-lst_1"),
    );
    expect(raiseListingFollowingStock.mock.calls).toEqual([["lst_1"]]);
    expect(raiseListingsFollowingStock).not.toHaveBeenCalled();
  });

  it.each(["marketplace.listing.quantity-cap-updated", "marketplace.listing.withdrawn"])(
    "raises the Listings beside one that may have given units back: %s",
    async (type) => {
      const { handlers, raiseListingsBesideListing } = setup();
      await handlers[type]!(event(type, {}, "marketplace.listing-lst_1"));
      expect(raiseListingsBesideListing.mock.calls).toEqual([["lst_1"]]);
    },
  );

  it("subscribes to exactly the facts it handles, behind the supply projection it reads", () => {
    const declared = manifest.eventReactions?.filter(({ reactionName: name }) => name === reactionName) ?? [];
    expect(declared.flatMap(({ eventTypes }) => eventTypes).sort()).toEqual(Object.keys(setup().handlers).sort());
    expect(manifest.projectionGroups?.find(({ projectionName }) => projectionName === reactionName)).toEqual({
      projectionName: reactionName,
      handlerKind: "reaction",
      sourceContextNames: ["inventory", "marketplace"],
      ownedTables: [],
      includeInBootstrap: false,
      resetStrategy: "replay-only",
    });
    const supply = manifest.eventSubscriptions?.find(
      ({ projectionName, sourceContextName }) =>
        projectionName === "marketplace-inventory-supply-projection" && sourceContextName === "inventory",
    );
    expect(marketplaceSupplyCheckpointKey).toBe(
      `marketplace-inventory-supply-projection:inventory:v${supply?.subscriptionVersion}`,
    );
  });
});
