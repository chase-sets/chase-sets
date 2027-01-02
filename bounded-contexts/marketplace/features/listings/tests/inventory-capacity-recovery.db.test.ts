import { listingTestCommand } from "./listing-attempt-test-support";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { bootstrapContextDatabase, eventSubscriptionSchemaSql } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { JsonObject } from "@chase-sets/primitives/json";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { module as marketplaceModule } from "../../../index";
import { createMarketplaceListingRuntime } from "../api/runtime";
import {
  evolveMarketplaceListing,
  initialMarketplaceListingState,
  type MarketplaceListingEvent,
} from "../domain/domain";
import {
  buildListingStockReactionHandlers,
  marketplaceSupplyCheckpointKey,
} from "../integrations/supply/listing-stock-reaction";
import { buildChannelSaleQuantityReactionHandlers } from "../integrations/supply/channel-sale-quantity-reaction";
import { buildListingQuantityReactionHandlers } from "../integrations/supply/listing-quantity-reaction";
import { buildMarketplaceInventoryProjectionHandlers } from "../integrations/supply/supply-projection";
import { LISTINGS_CREATED_FOR_ITEMS_SQL } from "../read-model/created-listings";
import { buildMarketplaceListingProjectionHandlers } from "../read-model/projection";
import { createListingActionAttentionSourceFromReadModel } from "../read-model/seller-attention-source";
import {
  evaluateListingEvidencePolicy,
  LISTING_EVIDENCE_LAUNCH_POLICY_VALUE,
  type ListingEvidenceSelector,
} from "../../listing-evidence-policy/domain/policy";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["marketplace"] as const;
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_seller" as never, forAccountId: "acc_seller" as never },
};
const measure = {
  catalogItemId: "cat_test",
  productId: "cat_test::",
  selectedOptions: [],
  measureVersion: "pm_test",
  unitLengthInches: 3.5,
  unitWidthInches: 2.5,
  unitHeightInches: 0.01,
  unitWeightOunces: 0.1,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-thickness",
  source: "profile",
  confidence: "measured",
};
const address = {
  name: "Seller",
  line1: "1 Main St",
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
};

describeDb("inventory capacity recovery through stored events and projections", () => {
  let pools: Readonly<Record<"marketplace", PgTransactionalPool>>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      contextNames,
      "marketplace_inventory_capacity_recovery",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.marketplace.query(marketplaceModule.schemaSql);
    await pools.marketplace.query(eventSubscriptionSchemaSql);
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  it.each(["released", "expired"] as const)(
    "restores a held quantity-one Listing on hold %s, with replay and day-after no-ops",
    async (terminal) => {
      const f = await fixture(pools.marketplace, 1);
      await f.create("lst_one", 1);
      const original = await f.listings.loadListingState("lst_one");
      await f.hold("hold_one", 1);
      expect(await f.listings.loadListingState("lst_one")).toMatchObject({
        status: "paused",
        pauseReason: "inventory-capacity",
      });
      expect(await f.row("lst_one")).toMatchObject({ status: "paused", pause_reason: "inventory-capacity" });
      expect(
        await createListingActionAttentionSourceFromReadModel(pools.marketplace).load({
          accountId: "acc_seller",
          now: new Date().toISOString(),
        }),
      ).toHaveLength(0);
      const pause = (await f.events("lst_one")).find((e) => e.eventType === "marketplace.listing.paused");
      expect(pause?.performedByUserId).toBe("usr_marketplace_system");
      // The seller's own tenant, so the pause belongs to the Listing's history like every other change.
      expect(pause).toMatchObject({ tenantId: "tnt_identity", forAccountId: "acc_seller" });
      const shortageCount = await f.count();
      await f.reconcile();
      expect(await f.count()).toBe(shortageCount);
      await f.release("hold_one", terminal);
      expect(await f.listings.loadListingState("lst_one")).toMatchObject({
        status: "active",
        pauseReason: null,
        inventoryCapacityRecoveryBlock: null,
        feeLocks: original.feeLocks,
        priceAmount: original.priceAmount,
        quantityCap: 1,
      });
      await f.replay();
      expect(await f.row("lst_one")).toMatchObject({
        status: "active",
        pause_reason: null,
        inventory_capacity_recovery_block: null,
      });
      const replayed = (await f.events("lst_one")).reduce(
        (state, event) =>
          evolveMarketplaceListing(state, {
            type: event.eventType,
            data: event.payload,
          } as MarketplaceListingEvent),
        initialMarketplaceListingState,
      );
      expect(replayed).toEqual(await f.listings.loadListingState("lst_one"));
      const recoveredCount = await f.count();
      await Promise.all([f.reconcile(), f.reconcile()]);
      expect(await f.count()).toBe(recoveredCount);
    },
  );

  it("retains one durable actionable evidence condition across reads/restart, then clears it on recovery or seller pause", async () => {
    const f = await fixture(pools.marketplace, 1);
    await f.create("lst_blocked", 1);
    await f.hold("hold_blocked", 1);
    await pools.marketplace.query(
      "UPDATE marketplace_listing_pages SET product_measure_snapshot = NULL WHERE listing_id = 'lst_blocked'",
    );
    const restart = f.restart({
      evaluate: async () => {
        throw new Error("policy unavailable");
      },
    });
    await f.release("hold_blocked", "released", restart);
    const source = () =>
      createListingActionAttentionSourceFromReadModel(pools.marketplace).load({
        accountId: "acc_seller",
        now: new Date().toISOString(),
      });
    expect(await source()).toMatchObject([
      {
        entity: "listing",
        summary: { params: { action: "inventory-capacity:publication-unavailable" } },
        deepLink: { href: "/account/listings/lst_blocked" },
      },
    ]);
    const blockedCount = await f.count();
    await restart.reconcileInventoryCapacity("inv_shared");
    await f.project();
    expect(await f.count()).toBe(blockedCount);
    expect(await source()).toHaveLength(1);
    await f.replay();
    expect(await source()).toHaveLength(1);
    await f.restart().reconcileInventoryCapacity("inv_shared");
    await f.project();
    expect(await source()).toHaveLength(0);
    await f.hold("hold_again", 1);
    await f.release("hold_again", "released", restart);
    await restart.pauseListing(
      listingTestCommand("listing.pause", { accountId: "acc_seller", listingId: "lst_blocked" }),
      context,
    );
    await f.project();
    expect(await f.row("lst_blocked")).toMatchObject({
      pause_reason: "seller",
      inventory_capacity_recovery_block: null,
    });
    await f.reconcile();
    expect((await f.listings.loadListingState("lst_blocked")).status).toBe("paused");
  });

  describe("a stored photo rule for an item whose Catalog facts have not arrived", () => {
    const [launchRule] = LISTING_EVIDENCE_LAUNCH_POLICY_VALUE.rules;
    const photoRule = (selector: Partial<ListingEvidenceSelector>) => ({
      evaluate: async (facts: Parameters<typeof evaluateListingEvidencePolicy>[1]) =>
        evaluateListingEvidencePolicy(
          {
            ...LISTING_EVIDENCE_LAUNCH_POLICY_VALUE,
            rules: [
              ...LISTING_EVIDENCE_LAUNCH_POLICY_VALUE.rules,
              {
                ...launchRule!,
                ruleId: "stored-photo-rule",
                selector: { ...launchRule!.selector, options: [], ...selector },
              },
            ],
          },
          facts,
          { policyId: "pol_stored", policyVersion: 1, effectiveFrom: null, effectiveUntil: null },
        ),
    });
    const publish = (listings: ReturnType<typeof createMarketplaceListingRuntime>, listingId = "lst_draft") =>
      listings.publishListing(listingTestCommand("listing.publish", { accountId: "acc_seller", listingId }), context);
    const forget = "DELETE FROM marketplace_catalog_items WHERE catalog_item_id = 'cat_test'";
    // Every item's facts have arrived, so only the row itself says whether this one's have.
    beforeEach(async () => {
      await pools.marketplace.query(
        `INSERT INTO event_projection_group_generations (target_context_name, projection_name, state, updated_at)
         VALUES ('marketplace', 'marketplace-catalog-item-projection', 'active', now())`,
      );
    });
    /** What a replay into an empty table shows between the item's first fact and its publication. */
    const halfReplayed = "UPDATE marketplace_catalog_items SET status = 'draft' WHERE catalog_item_id = 'cat_test'";

    async function draft(f: Awaited<ReturnType<typeof fixture>>) {
      await f.listings.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_shared",
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          quantityCap: 1,
          listingIdOverride: "lst_draft" as never,
        }),
        context,
      );
    }

    it.each([
      ["category", "missing", { categoryIds: ["ctg_photos"] }, forget],
      ["blueprint", "missing", { blueprintIds: ["bpr_photos"] }, forget],
      ["category", "half replayed", { categoryIds: ["ctg_photos"] }, halfReplayed],
    ] as const)(
      "refuses to publish under a rule by %s while the item is %s, stores nothing, and judges it once it is known",
      async (_by, _state, selector, unknown) => {
        const f = await fixture(pools.marketplace, 1);
        await draft(f);
        await pools.marketplace.query(unknown);
        const listings = f.restart(photoRule(selector));
        const before = await f.count();

        await expect(publish(listings)).rejects.toMatchObject({ name: "ListingItemDetailsLoadingError" });
        expect(await f.count()).toBe(before);
        // Reading the Listing does not depend on the replay.
        await expect(
          listings.getListingReadiness({ accountId: "acc_seller", listingId: "lst_draft" }),
        ).resolves.toBeDefined();

        await pools.marketplace.query(
          `INSERT INTO marketplace_catalog_items (catalog_item_id, title, status, blueprint_id, category_ids)
           VALUES ('cat_test', 'Test Card', 'published', 'bpr_photos', '["ctg_photos"]')
           ON CONFLICT (catalog_item_id) DO UPDATE SET
             status = EXCLUDED.status, blueprint_id = EXCLUDED.blueprint_id, category_ids = EXCLUDED.category_ids`,
        );
        await expect(publish(listings)).rejects.toMatchObject({ name: "MarketplaceListingEvidenceIncompleteError" });
      },
    );

    it.each([
      ["only the launch rules are stored", undefined],
      ["the rule cannot apply to this Listing", photoRule({ categoryIds: ["ctg_photos"], gradedItem: true })],
    ])("publishes without the item's Catalog facts when %s", async (_case, evaluator) => {
      const f = await fixture(pools.marketplace, 1);
      await draft(f);
      await pools.marketplace.query(forget);
      await publish(f.restart(evaluator));
      expect(await f.listings.loadListingState("lst_draft")).toMatchObject({ status: "active" });
    });

    it("keeps a sold out Listing paused when its stock comes back", async () => {
      const f = await fixture(pools.marketplace, 1);
      await f.create("lst_one", 1);
      await f.hold("hold_one", 1);
      await pools.marketplace.query(forget);
      await f.release("hold_one", "released", f.restart(photoRule({ categoryIds: ["ctg_photos"] })));
      expect(await f.listings.loadListingState("lst_one")).toMatchObject({
        status: "paused",
        inventoryCapacityRecoveryBlock: "publication-unavailable",
      });
    });
  });

  it("lets the seller name the front and the back of a Damaged card that is already on sale", async () => {
    const f = await fixture(pools.marketplace, 1);
    await f.create("lst_damaged", 1);
    const photo = (photoId: string, sortOrder: number) => {
      const asset = (role: string) => ({
        role,
        width: 1200,
        height: 1600,
        density: null,
        mediaType: "image/webp",
        storageKey: `key/${photoId}/${role}`,
        publicUrl: `https://assets.test/${photoId}/${role}.webp`,
        byteSize: 1000,
        generatedAt: "2026-07-10T00:00:00.000Z",
      });
      return {
        photoId,
        originalFilename: null,
        altText: null,
        slotId: null,
        viewKind: null,
        status: "active",
        sortOrder,
        capturedAt: null,
        uploadedAt: "2026-07-10T00:00:00.000Z",
        assetRevision: `rev_${photoId}`,
        replacesPhotoId: null,
        assetSet: {
          kind: "listing-photo",
          sourceHash: `hash_${photoId}`,
          source: asset("source"),
          variants: [asset("catalog-detail")],
        },
      };
    };
    await createPostgresEventStore({ pool: pools.marketplace }).appendToStream({
      streamId: "marketplace.listing-lst_damaged",
      expectedVersion: (await f.events("lst_damaged")).length,
      context,
      events: [
        {
          eventType: "marketplace.listing.photos-added",
          payload: { evidence: [photo("ph_1", 0), photo("ph_2", 1)] },
        },
      ],
    });
    // The rule arrives while the Listing is on sale.
    const { condition } = catalogSeedIds.dimensions;
    const listings = f.restart({
      evaluate: async (facts: Parameters<typeof evaluateListingEvidencePolicy>[1]) =>
        evaluateListingEvidencePolicy(
          LISTING_EVIDENCE_LAUNCH_POLICY_VALUE,
          {
            ...facts,
            selectedOptions: [{ dimensionId: condition.dimensionId, optionId: condition.optionIds.damaged }],
          },
          { policyId: null, policyVersion: null, effectiveFrom: null, effectiveUntil: null },
        ),
    });
    const owned = { accountId: "acc_seller", listingId: "lst_damaged" };
    expect(await listings.getListingReadiness(owned)).toMatchObject({
      evidenceReadiness: {
        ready: false,
        requirements: {
          requiredSlots: [
            { slotId: "back", viewKind: "back" },
            { slotId: "front", viewKind: "front" },
          ],
        },
      },
    });

    await listings.classifyListingPhotos(
      {
        ...owned,
        views: [
          { photoId: "ph_1", slotId: "front", viewKind: "front" },
          { photoId: "ph_2", slotId: "back", viewKind: "back" },
        ],
      },
      context,
    );
    expect(await listings.getListingReadiness(owned)).toMatchObject({ evidenceReadiness: { ready: true } });
    expect(await listings.loadListingState("lst_damaged")).toMatchObject({ status: "active", pauseReason: null });
  });

  it("keeps a partly sold Listing on sale with what is left, and pauses it when nothing is", async () => {
    const f = await fixture(pools.marketplace, 4);
    const seen = async () => {
      const listing = await f.listings.getSellerListing("lst_four", "acc_seller");
      const listed = await f.listings.listSellerListings({ accountId: "acc_seller" });
      expect(listed.items.map((item) => item.visible_quantity)).toEqual([listing?.visible_quantity]);
      return [listing?.status, listing?.quantity_cap, listing?.visible_quantity];
    };
    await f.create("lst_four", 4);
    expect(await seen()).toEqual(["active", 4, 4]);
    await f.hold("hold_sold", 1);
    expect(await seen()).toEqual(["active", 4, 3]);
    await f.hold("hold_rest", 3);
    expect(await seen()).toEqual(["paused", 4, 0]);
    await f.release("hold_sold", "released");
    expect(await seen()).toEqual(["active", 4, 1]);
  });

  it("keeps Listings on sale while an order's units ship, and counts those units once", async () => {
    const f = await fixture(pools.marketplace, 3);
    const statuses = () =>
      Promise.all(["lst_a", "lst_b"].map(async (id) => (await f.listings.loadListingState(id)).status));
    await f.create("lst_a", 1);
    await f.create("lst_b", 1);
    await f.hold("hold_order", 1);
    expect(await statuses()).toEqual(["active", "active"]);
    const before = await f.count();
    await f.ship("hold_order", 1);
    expect(await f.count()).toBe(before);
    expect(await statuses()).toEqual(["active", "active"]);
    // Two of three are left: the shipped unit is neither held nor for sale.
    await f.hold("hold_next", 1);
    expect(await statuses()).toEqual(["active", "paused"]);
  });

  it("offers stock added or freed later on a Listing without a quantity, until its seller sets one", async () => {
    const f = await fixture(pools.marketplace, 2);
    const offered = async () => {
      const listing = await f.listings.getSellerListing("lst_all", "acc_seller");
      const { quantityCap, followsStock, feeLocks } = await f.listings.loadListingState("lst_all");
      expect([listing?.quantity_cap, listing?.follows_stock]).toEqual([quantityCap, followsStock]);
      expect(feeLocks.reduce((units, lock) => units + lock.unitCount, 0)).toBe(quantityCap);
      return [quantityCap, listing?.visible_quantity, followsStock];
    };
    await f.create("lst_all", null);
    expect(await offered()).toEqual([2, 2, true]);
    await f.hold("hold_sold", 1);
    expect(await offered()).toEqual([2, 1, true]);
    await f.adjust(5);
    expect(await offered()).toEqual([4, 4, true]);
    await f.release("hold_sold", "released");
    expect(await offered()).toEqual([5, 5, true]);

    const raised = await f.count();
    await f.listings.raiseListingsFollowingStock("inv_shared");
    expect(await f.count()).toBe(raised);
    await f.replay();
    expect(await offered()).toEqual([5, 5, true]);

    await f.listings.updateListingQuantityCap(
      listingTestCommand("listing.update-quantity", {
        accountId: "acc_seller",
        listingId: "lst_all",
        quantityCap: 5,
      }),
      context,
    );
    await f.adjust(9);
    expect(await offered()).toEqual([5, 5, false]);
  });

  describe("a typed quantity as Orders sell it", () => {
    async function selling(total: number) {
      const f = await fixture(pools.marketplace, total);
      await pools.marketplace.query(
        "INSERT INTO marketplace_account_pages (account_id, display_name, status) VALUES ('acc_seller', 'Seller', 'active') ON CONFLICT (account_id) DO NOTHING",
      );
      return {
        ...f,
        /** Status, reason, units for sale and what a page shows; the fee terms always cover the quantity. */
        shown: async (listingId = "lst_typed") => {
          const listing = await f.listings.getSellerListing(listingId, "acc_seller");
          const state = await f.listings.loadListingState(listingId);
          expect([listing?.quantity_cap, listing?.pause_reason]).toEqual([state.quantityCap, state.pauseReason]);
          expect(state.feeLocks.reduce((units, lock) => units + lock.unitCount, 0)).toBe(state.quantityCap);
          const onSale = await f.listings.listItemListings("cat_test::", listingId);
          const buyers = onSale.reduce((units, item) => units + item.visible_quantity, 0);
          expect(buyers).toBe(state.status === "active" ? listing?.visible_quantity : 0);
          return [state.status, state.pauseReason, listing?.quantity_cap, listing?.visible_quantity];
        },
        setQuantity: async (quantityCap: number, listingId = "lst_typed", listings = f.listings) => {
          const quote = await listings.previewListingTerms({ accountId: "acc_seller", priceAmount: "10.00" });
          await listings.updateListingQuantityCap(
            {
              ...listingTestCommand("listing.update-quantity", { accountId: "acc_seller", listingId, quantityCap }),
              feeQuoteFingerprint: quote.fee_quote_fingerprint,
            },
            context,
          );
          await f.project();
        },
      };
    }

    it("counts down as units sell, stops at zero with stock left, and comes back when an Order is cancelled", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 2);
      const { feeLocks } = await f.listings.loadListingState("lst_typed");
      expect(await f.shown()).toEqual(["active", null, 2, 2]);
      await f.sell("ord_a", { lst_typed: 1 });
      expect(await f.shown()).toEqual(["active", null, 1, 1]);
      await f.sell("ord_b", { lst_typed: 1 });
      expect(await f.shown()).toEqual(["paused", "quantity-sold", 1, 0]);
      expect(
        await createListingActionAttentionSourceFromReadModel(pools.marketplace).load({
          accountId: "acc_seller",
          now: new Date().toISOString(),
        }),
      ).toEqual([]);

      // Stock added later never raises a quantity the seller typed.
      await f.adjust(9);
      expect(await f.shown()).toEqual(["paused", "quantity-sold", 1, 0]);
      await expect(
        f.listings.publishListing(
          listingTestCommand("listing.publish", { accountId: "acc_seller", listingId: "lst_typed" }),
          context,
        ),
      ).rejects.toMatchObject({ code: "quantity-sold" });

      await f.cancel("ord_a");
      expect(await f.shown()).toEqual(["active", null, 1, 1]);
      await f.cancel("ord_b", "payment-deadline");
      expect(await f.shown()).toEqual(["active", null, 2, 2]);
      expect((await f.listings.loadListingState("lst_typed")).feeLocks).toEqual(feeLocks);
      await f.replay();
      expect(await f.shown()).toEqual(["active", null, 2, 2]);
    });

    it("counts each Order once, however often its events are applied or a worker stops half way", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 3);
      const order = await f.sell("ord_a", { lst_typed: 2 });
      expect(await f.shown()).toEqual(["active", null, 1, 1]);
      const sold = await f.count();
      await Promise.all([order.again(), order.again()]);
      expect(await f.count()).toBe(sold);

      const back = await f.cancel("ord_a");
      expect(await f.shown()).toEqual(["active", null, 3, 3]);
      const returned = await f.count();
      await Promise.all([back.again(), order.again()]);
      await back.again();
      expect(await f.count()).toBe(returned);
      expect(await f.shown()).toEqual(["active", null, 3, 3]);
    });

    it("never offers more than was typed when several Orders land on one Listing together", async () => {
      const f = await selling(9);
      await f.create("lst_typed", 3);
      const orders = [];
      for (const orderId of ["ord_a", "ord_b", "ord_c"])
        orders.push(await f.sell(orderId, { lst_typed: 1 }, { apply: false }));
      await Promise.all(orders.map((order) => order.again()));
      await f.project();
      expect(await f.shown()).toEqual(["paused", "quantity-sold", 1, 0]);
      const uses = (await f.events("lst_typed")).flatMap(({ payload }) => {
        const use = (payload as { quantityUse?: { orderId: string } }).quantityUse;
        return use ? [use.orderId] : [];
      });
      expect(uses.sort()).toEqual(["ord_a", "ord_b", "ord_c"]);
    });

    it("waits for the Order and for the stock it holds before it counts a sale", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 3);
      const before = await f.count();
      await expect(f.confirm("ord_missing", "hold_missing")).rejects.toThrow("Order ord_missing is not recorded yet");
      await f.recordOrder("ord_missing", { lst_typed: 1 });
      await expect(f.confirm("ord_missing", "hold_missing")).rejects.toThrow("hold hold_missing is not projected yet");
      expect(await f.count()).toBe(before);
      await f.hold("hold_missing", 1);
      await f.confirm("ord_missing", "hold_missing");
      await expect(f.releaseReservation("ord_missing", "hold_missing", "order-cancelled")).rejects.toThrow(
        "the end of hold hold_missing is not projected yet",
      );
      expect(await f.shown()).toEqual(["active", null, 2, 2]);
    });

    it("keeps the quantity of Listings that sold before this began, and of stock that left another way", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 3);
      await pools.marketplace.query(
        "UPDATE marketplace_listing_quantity_start SET started_at = now() + interval '1 h'",
      );
      const early = await f.sell("ord_early", { lst_typed: 2 });
      expect(await f.shown()).toEqual(["active", null, 3, 3]);
      await pools.marketplace.query("UPDATE marketplace_listing_quantity_start SET started_at = now()");
      await early.again();
      await f.cancel("ord_early");
      expect(await f.shown()).toEqual(["active", null, 3, 3]);

      // The units of a colliding hold went to somebody else, so they don't come back.
      await f.sell("ord_collided", { lst_typed: 1 });
      await f.cancel("ord_collided", "hold-collision");
      expect(await f.shown()).toEqual(["active", null, 2, 2]);
    });

    it("keeps a seller's pause while units come back, and lets a new quantity start from zero", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 1);
      // Both reads a seller has say what a new quantity alone would not undo.
      const pausedBeforeSold = async () => {
        const listing = await f.listings.getSellerListing("lst_typed", "acc_seller");
        const listed = await f.listings.listSellerListings({ accountId: "acc_seller" });
        expect(listed.items.find((row) => row.listing_id === "lst_typed")).toEqual(listing);
        return listing?.pause_reason_before_sold;
      };
      await f.sell("ord_a", { lst_typed: 1 });
      expect(await pausedBeforeSold()).toBeNull();
      await f.listings.pauseListing(
        listingTestCommand("listing.pause", { accountId: "acc_seller", listingId: "lst_typed" }),
        context,
      );
      await f.project();
      expect(await f.shown()).toEqual(["paused", "quantity-sold", 1, 0]);
      expect(await pausedBeforeSold()).toBe("seller");
      await f.cancel("ord_a");
      expect(await f.shown()).toEqual(["paused", "seller", 1, 1]);
      expect(await pausedBeforeSold()).toBeNull();
      await f.reconcile();
      expect(await f.shown()).toEqual(["paused", "seller", 1, 1]);

      await f.create("lst_again", 1);
      await f.sell("ord_b", { lst_again: 1 });
      expect(await f.shown("lst_again")).toEqual(["paused", "quantity-sold", 1, 0]);
      await expect(f.setQuantity(5, "lst_again")).rejects.toMatchObject({ code: "quantity-exceeds-stock" });
      await f.setQuantity(1, "lst_again");
      expect(await f.shown("lst_again")).toEqual(["active", null, 1, 1]);
      // The Order that used up the old quantity adds its unit to the new one when it is cancelled.
      await f.cancel("ord_b");
      expect(await f.shown("lst_again")).toEqual(["active", null, 2, 2]);
    });

    it("lets a Listing beside it offer everything else, without counting units that are gone", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 2);
      await f.create("lst_all", null);
      expect([await f.shown(), await f.shown("lst_all")]).toEqual([
        ["active", null, 2, 2],
        ["active", null, 3, 3],
      ]);
      await f.sell("ord_a", { lst_typed: 2 });
      expect([await f.shown(), await f.shown("lst_all")]).toEqual([
        ["paused", "quantity-sold", 2, 0],
        ["active", null, 3, 3],
      ]);
      await f.sell("ord_all", { lst_all: 1 });
      expect(await f.shown("lst_all")).toEqual(["active", null, 3, 2]);
      // A sold-out Listing offers nothing, so added stock is all for the other one.
      await f.adjust(7);
      expect([await f.shown(), await f.shown("lst_all")]).toEqual([
        ["paused", "quantity-sold", 2, 0],
        ["active", null, 4, 4],
      ]);
    });

    it("doesn't put a returned unit on sale twice when a Listing beside it offers it already", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 3);
      await f.create("lst_all", null);
      await f.sell("ord_a", { lst_typed: 1 });
      expect([await f.shown(), await f.shown("lst_all")]).toEqual([
        ["active", null, 2, 2],
        ["active", null, 2, 2],
      ]);
      // The freed stock reaches the Listing that offers everything before the cancelled Order does.
      await f.cancel("ord_a");
      expect([await f.shown(), await f.shown("lst_all")]).toEqual([
        ["active", null, 2, 2],
        ["active", null, 3, 3],
      ]);
    });

    it("splits an Order over the Listings it was sold from", async () => {
      const f = await selling(6);
      await f.create("lst_typed", 3);
      await f.create("lst_other", 3);
      await f.sell("ord_both", { lst_typed: 1, lst_other: 3 });
      expect([await f.shown(), await f.shown("lst_other")]).toEqual([
        ["active", null, 2, 2],
        ["paused", "quantity-sold", 3, 0],
      ]);
      await f.cancel("ord_both");
      expect([await f.shown(), await f.shown("lst_other")]).toEqual([
        ["active", null, 3, 3],
        ["active", null, 3, 3],
      ]);
    });

    it("asks whether the item sells elsewhere before a new quantity puts it back on sale", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 1);
      const mayGoOnSale = vi.fn(async () => false);
      const listings = f.restart(undefined, undefined, undefined, { mayGoOnSale });
      await f.sell("ord_a", { lst_typed: 1 });
      const sold = await f.count();

      await expect(f.setQuantity(2, "lst_typed", listings)).rejects.toMatchObject({ code: "listed-elsewhere" });
      expect(mayGoOnSale).toHaveBeenCalledExactlyOnceWith({ accountId: "acc_seller", inventoryItemId: "inv_shared" });
      mayGoOnSale.mockRejectedValueOnce(new Error("secret"));
      await expect(f.setQuantity(2, "lst_typed", listings)).rejects.toMatchObject({
        name: "OutsideListingUnavailableError",
      });
      expect(await f.count()).toBe(sold);
      expect(await f.shown()).toEqual(["paused", "quantity-sold", 1, 0]);

      mayGoOnSale.mockResolvedValue(true);
      await f.setQuantity(2, "lst_typed", listings);
      expect(await f.shown()).toEqual(["active", null, 2, 2]);
      // It is on sale already, so nothing is put back.
      mayGoOnSale.mockClear();
      await f.setQuantity(3, "lst_typed", listings);
      expect(await f.shown()).toEqual(["active", null, 3, 3]);
      expect(mayGoOnSale).not.toHaveBeenCalled();
    });

    it.each([
      ["seller", false],
      ["channel-inbound-dark", true],
      ["policy-input-missing", true],
    ] as const)(
      "asks for a new quantity of one that %s kept off sale only if it goes back by itself",
      async (reason, asks) => {
        const f = await selling(5);
        await f.create("lst_typed", 1);
        await f.listings.pauseListing(
          {
            ...listingTestCommand("listing.pause", { accountId: "acc_seller", listingId: "lst_typed", reason }),
            reason,
          },
          context,
        );
        await f.sellOnChannel("sale_a", "lst_typed", 1);
        expect(await f.shown()).toEqual(["paused", "quantity-sold", 1, 0]);
        const mayGoOnSale = vi.fn(async () => false);
        const listings = f.restart(undefined, undefined, undefined, { mayGoOnSale });
        const set = f.setQuantity(2, "lst_typed", listings);
        if (asks) {
          await expect(set).rejects.toMatchObject({ code: "listed-elsewhere" });
          expect(await f.shown()).toEqual(["paused", "quantity-sold", 1, 0]);
          return;
        }
        await set;
        expect(mayGoOnSale).not.toHaveBeenCalled();
        expect((await f.shown()).slice(0, 2)).toEqual(["paused", reason]);
        const publish = listingTestCommand("listing.publish", { accountId: "acc_seller", listingId: "lst_typed" });
        await expect(listings.publishListing(publish, context)).rejects.toMatchObject({ code: "listed-elsewhere" });
      },
    );

    it("counts down as TCGplayer or eBay sells units, and goes off sale at zero with stock left", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 3);
      await f.sellOnChannel("sale_a", "lst_typed", 1);
      expect(await f.shown()).toEqual(["active", null, 2, 2]);
      await f.sell("ord_a", { lst_typed: 1 });
      expect(await f.shown()).toEqual(["active", null, 1, 1]);
      await f.sellOnChannel("sale_b", "lst_typed", 1);
      expect(await f.shown()).toEqual(["paused", "quantity-sold", 1, 0]);
      // The cancelled Order's unit is the only one that comes back.
      await f.cancel("ord_a");
      expect(await f.shown()).toEqual(["active", null, 1, 1]);
      await f.replay();
      expect(await f.shown()).toEqual(["active", null, 1, 1]);
    });

    it("counts each channel sale once, however often its event is applied", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 4);
      const sale = await f.sellOnChannel("sale_a", "lst_typed", 2);
      expect(await f.shown()).toEqual(["active", null, 2, 2]);
      const sold = await f.count();
      await Promise.all([sale.again(), sale.again()]);
      await f.replay();
      await sale.again();
      expect(await f.count()).toBe(sold);
      expect(await f.shown()).toEqual(["active", null, 2, 2]);
    });

    it("takes a channel sale off the Listing it was sold from, and leaves the one beside it on sale", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 3);
      await f.create("lst_other", 2);
      await f.sellOnChannel("sale_a", "lst_typed", 1);
      expect([await f.shown(), await f.shown("lst_other")]).toEqual([
        ["active", null, 2, 2],
        ["active", null, 2, 2],
      ]);
      await f.sellOnChannel("sale_b", "lst_other", 2);
      expect([await f.shown(), await f.shown("lst_other")]).toEqual([
        ["active", null, 2, 2],
        ["paused", "quantity-sold", 2, 0],
      ]);
    });

    it("lets stock alone limit a Listing that offers everything when a channel sells from it", async () => {
      const f = await selling(5);
      await f.create("lst_all", null);
      const before = await f.count();
      await f.sellOnChannel("sale_all", "lst_all", 1);
      expect(await f.shown("lst_all")).toEqual(["active", null, 5, 4]);
      expect((await f.listings.loadListingState("lst_all")).followsStock).toBe(true);
      expect(await f.count()).toBe(before);
    });

    it("leaves a typed quantity alone when the channel sale names no Listing", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 2);
      const before = await f.count();
      await f.sellOnChannel("sale_unnamed", null, 1);
      expect(await f.count()).toBe(before);
      expect(await f.shown()).toEqual(["active", null, 2, 2]);
    });

    it("leaves out a channel sale from before the seller last set the quantity, however late it arrives", async () => {
      const f = await selling(9);
      const minutes = (count: number) => new Date(Date.now() + count * 60_000).toISOString();
      await f.create("lst_typed", 3);
      const early = await f.sellOnChannel("sale_early", "lst_typed", 1, minutes(-5));
      expect(await f.shown()).toEqual(["active", null, 3, 3]);
      await f.sellOnChannel("sale_later", "lst_typed", 1, minutes(5));
      expect(await f.shown()).toEqual(["active", null, 2, 2]);
      // What a sale left over is not a quantity the seller set.
      await f.sellOnChannel("sale_between", "lst_typed", 1);
      expect(await f.shown()).toEqual(["active", null, 1, 1]);
      const beforeSet = new Date().toISOString();
      await f.setQuantity(5);
      await f.sellOnChannel("sale_known", "lst_typed", 1, beforeSet);
      await early.again();
      expect(await f.shown()).toEqual(["active", null, 5, 5]);
    });

    it("gives a cancelled channel sale's units back once, and offers no more than is in stock", async () => {
      const f = await selling(3);
      await f.create("lst_typed", 3);
      const { feeLocks } = await f.listings.loadListingState("lst_typed");
      const sale = await f.sellOnChannel("sale_a", "lst_typed", 2);
      expect(await f.shown()).toEqual(["active", null, 1, 1]);
      const back = await sale.cancel();
      expect(await f.shown()).toEqual(["active", null, 3, 1]);
      expect((await f.listings.loadListingState("lst_typed")).feeLocks).toEqual(feeLocks);
      const returned = await f.count();
      await Promise.all([back.again(), sale.again()]);
      await f.replay();
      expect(await f.count()).toBe(returned);
      await f.adjust(3);
      expect(await f.shown()).toEqual(["active", null, 3, 3]);
    });

    it("puts a sold-out Listing back on sale once the seller has the cancelled units in stock again", async () => {
      const f = await selling(1);
      await f.create("lst_typed", 1);
      const sale = await f.sellOnChannel("sale_a", "lst_typed", 1);
      expect(await f.shown()).toEqual(["paused", "quantity-sold", 1, 0]);
      await sale.cancel();
      expect(await f.shown()).toEqual(["paused", "inventory-capacity", 1, 0]);
      await f.adjust(1);
      expect(await f.shown()).toEqual(["active", null, 1, 1]);
    });

    it("gives back only the cancelled units the Listings beside it leave", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 3);
      const sale = await f.sellOnChannel("sale_a", "lst_typed", 2);
      await f.create("lst_other", 1);
      expect([await f.shown(), await f.shown("lst_other")]).toEqual([
        ["active", null, 1, 1],
        ["active", null, 1, 1],
      ]);
      await sale.cancel();
      expect([await f.shown(), await f.shown("lst_other")]).toEqual([
        ["active", null, 2, 2],
        ["active", null, 1, 1],
      ]);
      // The unit that did not fit is not kept for later.
      await f.adjust(5);
      expect(await f.shown()).toEqual(["active", null, 2, 2]);
    });

    it("gives nothing back to a quantity the seller set after the sale", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 3);
      const sale = await f.sellOnChannel("sale_a", "lst_typed", 2);
      const later = await f.sellOnChannel("sale_b", "lst_typed", 1);
      expect(await f.shown()).toEqual(["paused", "quantity-sold", 1, 0]);
      await f.setQuantity(2);
      const afterSet = await f.sellOnChannel("sale_c", "lst_typed", 1, new Date(Date.now() + 60_000).toISOString());
      expect(await f.shown()).toEqual(["active", null, 1, 1]);
      const before = await f.count();
      await sale.cancel();
      await later.cancel();
      expect(await f.count()).toBe(before);
      // A sale made since is still part of the quantity that was set.
      await afterSet.cancel();
      expect(await f.shown()).toEqual(["active", null, 2, 1]);
    });

    it("leaves a Listing alone when the cancelled sale took nothing from it", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 3);
      const early = await f.sellOnChannel("sale_early", "lst_typed", 1, new Date(Date.now() - 300_000).toISOString());
      await f.create("lst_all", null);
      const all = await f.sellOnChannel("sale_all", "lst_all", 1);
      const before = await f.count();
      await early.cancel();
      await all.cancel();
      expect(await f.count()).toBe(before);
    });

    it("takes nothing the seller took off sale back on when a channel cancels", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 1);
      const paused = await f.sellOnChannel("sale_a", "lst_typed", 1);
      await f.listings.pauseListing(
        listingTestCommand("listing.pause", { accountId: "acc_seller", listingId: "lst_typed" }),
        context,
      );
      await f.project();
      await paused.cancel();
      expect(await f.shown()).toEqual(["paused", "seller", 1, 1]);
      await f.reconcile();
      expect(await f.shown()).toEqual(["paused", "seller", 1, 1]);

      await f.create("lst_withdrawn", 2);
      const withdrawn = await f.sellOnChannel("sale_b", "lst_withdrawn", 1);
      await f.listings.withdrawListing(
        listingTestCommand("listing.withdraw", { accountId: "acc_seller", listingId: "lst_withdrawn" }),
        context,
      );
      const before = await f.count();
      await withdrawn.cancel();
      expect(await f.count()).toBe(before);
      expect((await f.listings.loadListingState("lst_withdrawn")).status).toBe("withdrawn");
    });

    it("keeps a seller's pause when a channel sells the last units", async () => {
      const f = await selling(5);
      await f.create("lst_typed", 1);
      await f.listings.pauseListing(
        listingTestCommand("listing.pause", { accountId: "acc_seller", listingId: "lst_typed" }),
        context,
      );
      await f.sellOnChannel("sale_a", "lst_typed", 1);
      expect(await f.shown()).toEqual(["paused", "quantity-sold", 1, 0]);
      expect(await f.listings.loadListingState("lst_typed")).toMatchObject({ pauseReasonBeforeSold: "seller" });
    });
  });

  it("allocates fitting candidates deterministically after active commitments despite stale projections and concurrent callbacks", async () => {
    const f = await fixture(pools.marketplace, 6);
    await f.create("lst_a_large", 3);
    await f.create("lst_b_small", 1);
    await f.create("lst_z_active", 2);
    await f.hold("hold_shared", 4);
    // Reconciler state must not depend on the display projection, including a stale active row.
    await pools.marketplace.query("UPDATE marketplace_listing_pages SET status = 'active'");
    await f.adjust(4);
    await Promise.all([
      f.listings.reconcileInventoryCapacity("inv_shared"),
      f.restart().reconcileInventoryCapacity("inv_shared"),
    ]);
    const states = await Promise.all(
      ["lst_a_large", "lst_b_small", "lst_z_active"].map((id) => f.listings.loadListingState(id)),
    );
    expect(states.filter((s) => s.status === "active").reduce((sum, s) => sum + s.quantityCap, 0)).toBeLessThanOrEqual(
      0,
    );
    await f.release("hold_shared", "released");
    const recovered = await Promise.all(
      ["lst_a_large", "lst_b_small", "lst_z_active"].map((id) => f.listings.loadListingState(id)),
    );
    expect(recovered.map((s) => s.status)).toEqual(["active", "active", "paused"]);
    expect(recovered.filter((s) => s.status === "active").reduce((sum, s) => sum + s.quantityCap, 0)).toBe(4);
    expect((await f.events("lst_a_large")).filter((e) => e.eventType === "marketplace.listing.published")).toHaveLength(
      2,
    );
    const settled = await f.count();
    await f.reconcile();
    expect(await f.count()).toBe(settled);
  });

  it.each(["pause", "withdraw"] as const)(
    "honors a seller %s immediately before the protected recovery append",
    async (action) => {
      const f = await fixture(pools.marketplace, 1);
      await f.create("lst_race", 1);
      await f.hold("hold_race", 1);
      const inner = f.store;
      let raced = false;
      const racingStore: EventStore = {
        ...inner,
        appendToStreams: async (inputs) => {
          if (!raced && inputs.some((i) => i.events.some((e) => e.eventType === "marketplace.listing.published"))) {
            raced = true;
            if (action === "pause")
              await f.listings.pauseListing(
                listingTestCommand("listing.pause", { accountId: "acc_seller", listingId: "lst_race" }),
                context,
              );
            else
              await f.listings.withdrawListing(
                listingTestCommand("listing.withdraw", { accountId: "acc_seller", listingId: "lst_race" }),
                context,
              );
          }
          return inner.appendToStreams!(inputs);
        },
      };
      await f.release("hold_race", "released", f.restart(undefined, racingStore));
      expect(raced).toBe(true);
      expect(await f.listings.loadListingState("lst_race")).toMatchObject({
        status: action === "pause" ? "paused" : "withdrawn",
        inventoryCapacityRecoveryBlock: null,
      });
      expect((await f.events("lst_race")).filter((e) => e.eventType === "marketplace.listing.published")).toHaveLength(
        1,
      );
    },
  );

  it("saves no snapshot of a quantity change that only replayed the same request's earlier write", async () => {
    const f = await fixture(pools.marketplace, 3);
    const listingId = "lst_replayed";
    const streamId = `marketplace.listing-${listingId}`;
    await f.create(listingId, 1);
    const change = (quantityCap: number) =>
      listingTestCommand("listing.update-quantity", { accountId: "acc_seller", listingId, quantityCap });
    const quote = await f.listings.previewListingTerms({ accountId: "acc_seller", priceAmount: "10.00" });
    const raise = { ...change(3), feeQuoteFingerprint: quote.fee_quote_fingerprint };
    const purchaseLimits = { maxUnitsPerOrder: null, maxUnitsPerDay: null, maxUnitsPerCustomerAccount: null };
    let raced = false;
    const racingStore: EventStore = {
      ...f.store,
      readStream: async (input) => {
        const read = await f.store.readStream(input);
        if (!raced && input.streamId === streamId) {
          raced = true;
          // After the retry found no receipt: the first request commits, the seller lowers the quantity again,
          // and the stream becomes due for a snapshot.
          await f.listings.updateListingQuantityCap(raise, context);
          await f.listings.updateListingQuantityCap(change(1), context);
          await f.store.appendToStream({
            streamId,
            expectedVersion: (await f.events(listingId)).length,
            context,
            events: Array.from({ length: 100 }, () => ({
              eventType: "marketplace.listing.purchase-limits-updated",
              payload: { purchaseLimits },
            })),
          });
        }
        return read;
      },
    };
    const query = vi.spyOn(pools.marketplace, "query");
    try {
      await f.restart(undefined, racingStore).updateListingQuantityCap(raise, context);
      const { length } = await f.events(listingId);
      await f.listings.updateListingPurchaseLimits(
        listingTestCommand("listing.update-purchase-limits", {
          accountId: "acc_seller",
          listingId,
          purchaseLimits: { maxUnitsPerOrder: 1 },
        }),
        context,
      );
      const saves = query.mock.calls.filter(([sql]) =>
        String(sql).includes("INSERT INTO event_store_aggregate_snapshots"),
      );
      expect(saves.map(([, params]) => params?.slice(0, 2))).toEqual([[streamId, length + 1]]);
      expect(saves[0]?.[1]?.[3]).toMatchObject({ quantityCap: 1, purchaseLimits: { maxUnitsPerOrder: 1 } });
    } finally {
      query.mockRestore();
    }
  });

  it("recovers from existing item-created/adjusted availability callbacks without publishing from attention reads", async () => {
    const f = await fixture(pools.marketplace, 1);
    await f.create("lst_adjust", 1);
    await f.adjust(0);
    expect((await f.listings.loadListingState("lst_adjust")).pauseReason).toBe("inventory-capacity");
    await f.adjust(1);
    expect((await f.listings.loadListingState("lst_adjust")).status).toBe("active");
    const count = await f.count();
    await createListingActionAttentionSourceFromReadModel(pools.marketplace).load({
      accountId: "acc_seller",
      now: new Date().toISOString(),
    });
    expect(await f.count()).toBe(count);
  });

  it("upgrades existing Listing rows without inventing historical capacity provenance", async () => {
    const f = await fixture(pools.marketplace, 1);
    await f.create("lst_legacy", 1);
    await f.listings.pauseListing(
      listingTestCommand("listing.pause", { accountId: "acc_seller", listingId: "lst_legacy" }),
      context,
    );
    await f.project();
    await pools.marketplace.query(
      "ALTER TABLE marketplace_listing_pages DROP COLUMN pause_reason, DROP COLUMN inventory_capacity_recovery_block",
    );
    await bootstrapContextDatabase(marketplaceModule, pools.marketplace);
    expect(await f.row("lst_legacy")).toMatchObject({
      status: "paused",
      pause_reason: null,
      inventory_capacity_recovery_block: null,
    });
    await f.reconcile();
    expect((await f.listings.loadListingState("lst_legacy")).pauseReason).toBe("seller");
  });
});

describeDb("finding the Listings already created for a stock item", () => {
  let pools: Readonly<Record<"marketplace", PgTransactionalPool>>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "marketplace_created_listings");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(marketplaceModule, pools.marketplace);
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  const capacityStream = "marketplace.inventory-listing-capacity-inv_shared";
  const createdIndex = "marketplace_listing_created_item_idx";
  const createdIndexMigration = "20261225_marketplace_listing_created_item_index";

  /** Listings made before the registry existed: only their creation events name the item. */
  async function forgetRegistry() {
    await pools.marketplace.query("DELETE FROM event_store_events WHERE stream_id = $1", [capacityStream]);
    await pools.marketplace.query("DELETE FROM event_store_streams WHERE stream_id = $1", [capacityStream]);
  }

  async function registered() {
    const events = await createPostgresEventStore({ pool: pools.marketplace }).readStream({ streamId: capacityStream });
    return events.flatMap((event) => (event.payload as { listingIds?: string[] }).listingIds ?? []).sort();
  }

  /** Creations of other sellers' Listings, each for an item of its own. */
  async function unrelatedListings(count: number) {
    await pools.marketplace.query(
      `INSERT INTO event_store_streams (stream_id, current_version, updated_at)
       SELECT 'marketplace.listing-lst_other_' || number, 1, now() FROM generate_series(1, $1::integer) AS number`,
      [count],
    );
    await pools.marketplace.query(
      `INSERT INTO event_store_events (
         event_id, stream_id, stream_version, tenant_id, stream_context_name, stream_category,
         event_type, payload, occurred_at, recorded_at, performed_by_user_id, for_account_id
       )
       SELECT 'evt_other_' || number, 'marketplace.listing-lst_other_' || number, 1, 'tnt_test', 'marketplace',
         'marketplace.listing', 'marketplace.listing.created',
         jsonb_build_object('listingId', 'lst_other_' || number, 'inventoryItemId', 'inv_other_' || number),
         now(), now(), 'usr_other', 'acc_other'
       FROM generate_series(1, $1::integer) AS number`,
      [count],
    );
    await pools.marketplace.query("ANALYZE event_store_events");
  }

  const draft = (listingId: string) =>
    listingTestCommand("listing.create", {
      accountId: "acc_seller" as never,
      inventoryItemId: "inv_shared",
      priceAmount: "10.00",
      priceCurrencyCode: "USD",
      quantityCap: 1,
      listingIdOverride: listingId as never,
    });

  it.each([
    { name: "none", earlier: [] },
    { name: "one", earlier: ["lst_one"] },
    { name: "several, one of them withdrawn", earlier: ["lst_b", "lst_a", "lst_withdrawn"] },
  ])("registers the item's earlier Listings with its next one: $name", async ({ earlier }) => {
    const f = await fixture(pools.marketplace, 5);
    await unrelatedListings(3);
    for (const listingId of earlier) await f.listings.createListing(draft(listingId), context);
    if (earlier.includes("lst_withdrawn"))
      await f.listings.withdrawListing(
        listingTestCommand("listing.withdraw", { accountId: "acc_seller", listingId: "lst_withdrawn" }),
        context,
      );
    await forgetRegistry();

    expect([...(await f.listings.findListingIdsByInventoryItem(["inv_shared", "inv_other_2", "inv_never"]))]).toEqual([
      ["inv_shared", [...earlier].sort()],
      ["inv_other_2", ["lst_other_2"]],
      ["inv_never", []],
    ]);
    await f.listings.createListing(draft("lst_next"), context);
    expect(await registered()).toEqual([...earlier, "lst_next"].sort());
  });

  it("reads the same rows for an item's first Listing however many unrelated Listings exist", async () => {
    const f = await fixture(pools.marketplace, 5);
    async function readsOfFirstListing(listingId: string) {
      const reads = { queries: 0, rows: 0 };
      const counted = {
        connect: () => pools.marketplace.connect(),
        query: async (sql: string, values?: readonly unknown[]) => {
          const result = await pools.marketplace.query(sql, values);
          reads.queries += 1;
          reads.rows += result.rows.length;
          return result;
        },
      } as PgTransactionalPool;
      await f
        .restart(undefined, createPostgresEventStore({ pool: counted }), counted)
        .createListing(draft(listingId), context);
      await pools.marketplace.query("DELETE FROM event_store_events WHERE stream_id = $1", [
        `marketplace.listing-${listingId}`,
      ]);
      await forgetRegistry();
      return reads;
    }
    const alone = await readsOfFirstListing("lst_alone");
    await unrelatedListings(1_200);
    expect(await readsOfFirstListing("lst_among_many")).toEqual(alone);
  });

  it("keeps one Listing for an item when the first is still being written as the second looks for it", async () => {
    const f = await fixture(pools.marketplace, 5);
    const writer = await pools.marketplace.connect();
    let written!: () => void;
    let finish!: () => void;
    const firstWritten = new Promise<void>((resolve) => (written = resolve));
    const commitAllowed = new Promise<void>((resolve) => (finish = resolve));
    const slowStore: EventStore = {
      ...f.store,
      appendToStreams: async (inputs) => {
        await writer.query("BEGIN");
        const results = await f.store.appendToStreamsInTransaction(writer, inputs);
        written();
        await commitAllowed;
        await writer.query("COMMIT");
        return results;
      },
    };
    let secondAppends = 0;
    const secondStore: EventStore = {
      ...f.store,
      appendToStreams: (inputs) => {
        secondAppends += 1;
        finish();
        return f.store.appendToStreams!(inputs);
      },
    };
    const list = (runtime: typeof f.listings, idempotencyKey: string, earlierListingIds: readonly string[]) =>
      runtime.createListingForUnlistedStock(
        {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_shared",
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          idempotencyKey,
          earlierListingIds,
        },
        context,
      );
    try {
      const first = list(f.restart(undefined, slowStore), "unlisted_stock_first_writer", []);
      await firstWritten;
      const second = f.restart(undefined, secondStore);
      // The first Listing is not committed, so the second seller's request cannot see it and goes on to append.
      const earlier = await second.findListingIdsByInventoryItem(["inv_shared"]);
      expect(earlier.get("inv_shared")).toEqual([]);
      await expect(list(second, "unlisted_stock_second_writer", earlier.get("inv_shared")!)).rejects.toMatchObject({
        code: "already-listed",
      });
      expect(secondAppends).toBe(1);
      expect(await registered()).toEqual([(await first).listingId]);
    } finally {
      finish();
      writer.release();
    }
  });

  it("lists an item once and registers every Listing when many first requests arrive together", async () => {
    const f = await fixture(pools.marketplace, 5);
    const attempts = await Promise.allSettled(
      Array.from({ length: 4 }, async (_, index) => {
        const runtime = f.restart();
        return runtime.createListingForUnlistedStock(
          {
            accountId: "acc_seller" as never,
            inventoryItemId: "inv_shared",
            priceAmount: "10.00",
            priceCurrencyCode: "USD",
            idempotencyKey: `unlisted_stock_together_${index}`,
            earlierListingIds: (await runtime.findListingIdsByInventoryItem(["inv_shared"])).get("inv_shared")!,
          },
          context,
        );
      }),
    );
    const listed = attempts.flatMap((attempt) => (attempt.status === "fulfilled" ? [attempt.value.listingId] : []));
    expect(listed).toHaveLength(1);
    for (const attempt of attempts)
      if (attempt.status === "rejected") expect(attempt.reason).toMatchObject({ code: "already-listed" });

    // Ordinary creation allows several Listings of one item, and none may be missing from the registry.
    await f.listings.withdrawListing(
      listingTestCommand("listing.withdraw", { accountId: "acc_seller", listingId: listed[0]! }),
      context,
    );
    await forgetRegistry();
    const together = ["lst_first", "lst_second", "lst_third"];
    await Promise.all(together.map((listingId) => f.restart().createListing(draft(listingId), context)));
    expect(await registered()).toEqual([...listed, ...together].sort());
  });

  it("finds them through its own index, which a failed earlier build does not leave unusable", async () => {
    const pool = pools.marketplace;
    const index = async () =>
      (
        await pool.query<{ valid: boolean; definition: string }>(
          `SELECT indisvalid AND indisready AS valid, pg_get_indexdef(indexrelid) AS definition
           FROM pg_index WHERE indexrelid = to_regclass($1)`,
          [createdIndex],
        )
      ).rows;
    const fresh = await index();
    expect(fresh).toMatchObject([{ valid: true }]);

    await unrelatedListings(5_000);
    const plan = await pool.query<{ "QUERY PLAN": string }>(`EXPLAIN ${LISTINGS_CREATED_FOR_ITEMS_SQL}`, [
      [JSON.stringify("inv_other_7"), JSON.stringify("inv_never")],
    ]);
    expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain(createdIndex);

    // A concurrent build that stops part way leaves an invalid index and no ledger row.
    await pool.query(`DROP INDEX ${createdIndex}`);
    await expect(
      pool.query(`CREATE UNIQUE INDEX CONCURRENTLY ${createdIndex} ON event_store_events (event_type)`),
    ).rejects.toMatchObject({ code: "23505" });
    expect(await index()).toMatchObject([{ valid: false }]);
    await pool.query("DELETE FROM bounded_context_schema_migrations WHERE migration_id = $1", [createdIndexMigration]);
    await bootstrapContextDatabase(marketplaceModule, pool);
    expect(await index()).toEqual(fresh);
  });
});

async function fixture(pool: PgTransactionalPool, total: number) {
  const store = createPostgresEventStore({ pool });
  const restart = (
    listingEvidencePolicyEvaluator?: Parameters<
      typeof createMarketplaceListingRuntime
    >[0]["listingEvidencePolicyEvaluator"],
    eventStore: EventStore = store,
    db: PgTransactionalPool = pool,
    outsideListingAuthority?: Parameters<typeof createMarketplaceListingRuntime>[0]["outsideListingAuthority"],
  ) =>
    createMarketplaceListingRuntime({
      eventStore,
      db,
      ...(outsideListingAuthority ? { outsideListingAuthority } : {}),
      checkpointStore: createPostgresProjectionStore({ db }),
      listingEvidencePolicyEvaluator,
      commercialTermsResolver: {
        resolveListingTerms: async ({ amount, accountId }: { amount: string; accountId: string }) => ({
          accountId,
          accountType: "business",
          basisAmount: amount,
          marketplaceSalesFeeUnitAmount: "0.50",
          sellerNetUnitAmount: "9.50",
          scheduleId: "cts_test",
          agreementId: null,
          resolvedAt: "2026-10-28T00:00:00.000Z",
        }),
      } as never,
    });
  const listings = restart();
  const handlers = buildMarketplaceListingProjectionHandlers(pool);
  let projected = new Set<string>();
  async function events(listingId: string) {
    return store.readStream({ streamId: `marketplace.listing-${listingId}` });
  }
  async function project() {
    let afterGlobalPosition;
    for (;;) {
      const page = await store.readAll({ afterGlobalPosition, limit: 500 });
      for (const e of page) {
        if (handlers[e.eventType] && !projected.has(e.eventId)) {
          await handlers[e.eventType]!(toTransportEvent(e));
          projected.add(e.eventId);
        }
      }
      if (page.length < 500) break;
      afterGlobalPosition = page.at(-1)!.globalPosition;
    }
  }
  async function emit(type: string, payload: JsonObject, streamId: string, runtime = listings) {
    const previous = await store.readStream({ streamId });
    const appended = await store.appendToStream({
      streamId,
      expectedVersion: previous.length,
      context,
      events: [{ eventType: type, payload }],
    });
    const supply = buildMarketplaceInventoryProjectionHandlers(pool, {
      onInventoryItemChanged: runtime.reconcileInventoryCapacity,
    });
    const event = toTransportEvent(appended[0]!);
    const reaction = buildListingStockReactionHandlers(pool, runtime)[type];
    if (reaction) await expect(reaction(event)).rejects.toThrow("has not applied");
    if (payload.channelSale) await expect(channelSales[type]!(event)).rejects.toThrow("is not projected yet");
    await supply[type]!(event);
    await pool.query(
      `WITH reached AS (
         INSERT INTO event_subscription_checkpoints
           (checkpoint_key, projection_name, source_context_name, subscription_version, last_global_position, updated_at)
         VALUES ($1, 'marketplace-inventory-supply-projection', 'inventory', 1, $2::bigint, now())
         ON CONFLICT (checkpoint_key) DO UPDATE SET last_global_position = EXCLUDED.last_global_position
         RETURNING checkpoint_key, last_global_position
       )
       INSERT INTO event_projection_recovery_markers (projection_kind, projection_key, last_global_position, updated_at)
       SELECT 'subscription', checkpoint_key, last_global_position, now() FROM reached
       ON CONFLICT (projection_kind, projection_key) DO UPDATE SET last_global_position = EXCLUDED.last_global_position`,
      [marketplaceSupplyCheckpointKey, String(event.globalPosition)],
    );
    await reaction?.(event);
    await channelSales[type]?.(event);
    await project();
    return event;
  }
  const quantity = buildListingQuantityReactionHandlers(pool, listings);
  const channelSales = buildChannelSaleQuantityReactionHandlers(pool, listings);
  async function append(type: string, payload: JsonObject, streamId: string) {
    const previous = await store.readStream({ streamId });
    const [stored] = await store.appendToStream({
      streamId,
      expectedVersion: previous.length,
      context,
      events: [{ eventType: type, payload }],
    });
    const event = toTransportEvent(stored!);
    return {
      again: async () => {
        await quantity[type]!(event);
        await project();
      },
    };
  }
  async function recordOrder(orderId: string, units: Readonly<Record<string, number>>) {
    const lines = Object.entries(units).map(([listingId, count], index) => ({
      lineId: `${orderId}_${index}`,
      listingId,
      inventoryItemId: "inv_shared",
      quantity: count,
    }));
    const order = await append(
      "ordering.order.created",
      {
        orderId,
        lines,
        reservationRequests: [
          {
            reservationRequestId: `rsv_${orderId}`,
            inventoryItemId: "inv_shared",
            sellerAccountId: "acc_seller",
            quantity: lines.reduce((sum, line) => sum + line.quantity, 0),
          },
        ],
      },
      `ordering.order-${orderId}`,
    );
    await order.again();
  }
  const reservation = (orderId: string, holdId: string) => ({
    orderId,
    reservationRequestId: `rsv_${orderId}`,
    holdId,
  });
  const reserve = (orderId: string, holdId: string) =>
    append("inventory.reservation.confirmed", reservation(orderId, holdId), `ordering.reservation-${orderId}`);
  const unreserve = (orderId: string, holdId: string, releaseReason: string) =>
    append(
      "inventory.reservation.released",
      {
        ...reservation(orderId, holdId),
        sellerAccountId: "acc_seller",
        releasedAt: new Date().toISOString(),
        releaseReason,
      },
      `ordering.reservation-${orderId}`,
    );
  await pool.query(
    "INSERT INTO marketplace_catalog_items (catalog_item_id, title, status, product_measure_snapshots) VALUES ('cat_test', 'Test Card', 'published', $1)",
    [JSON.stringify([measure])],
  );
  await emit(
    "inventory.storage-location.created",
    {
      storageLocationId: "loc_test",
      accountId: "acc_seller",
      name: "Main",
      shipFromCode: "CHI",
      shipFromAddress: address,
    },
    "inventory.storage-location-loc_test",
  );
  await emit(
    "inventory.item.created",
    {
      itemId: "inv_shared",
      accountId: "acc_seller",
      catalogItemId: "cat_test",
      productId: "cat_test::",
      selectedOptions: [],
      gradedCard: null,
      storageLocationId: "loc_test",
      totalQuantity: total,
      acquisitionCostAmount: null,
    },
    "inventory.item-inv_shared",
  );
  const placeHold = (id: string, held: number) =>
    emit(
      "inventory.hold.placed",
      {
        holdId: id,
        itemId: "inv_shared",
        accountId: "acc_seller",
        quantity: held,
        reason: "Ordering commitment",
        notes: null,
        purpose: "order",
        sourceRef: null,
        expiresAt: null,
      },
      `inventory.hold-${id}`,
    );
  const releaseHold = (id: string, terminal: "released" | "expired", runtime = listings) =>
    emit(
      `inventory.hold.${terminal}`,
      {
        holdId: id,
        releasedAt: new Date().toISOString(),
        expiredAt: new Date().toISOString(),
        releaseReason: "checkout-expired",
      },
      `inventory.hold-${id}`,
      runtime,
    );
  return {
    listings,
    store,
    restart,
    events,
    project,
    count: async () =>
      Number(
        (
          await pool.query<{ count: string }>(
            "SELECT count(*) AS count FROM event_store_events WHERE event_type LIKE 'marketplace.%'",
          )
        ).rows[0]!.count,
      ),
    row: async (id: string) =>
      (
        await pool.query(
          "SELECT status, pause_reason, inventory_capacity_recovery_block FROM marketplace_listing_pages WHERE listing_id=$1",
          [id],
        )
      ).rows[0],
    create: async (id: string, quantityCap: number | null) => {
      await listings.createListing(
        listingTestCommand("listing.create", {
          accountId: "acc_seller" as never,
          inventoryItemId: "inv_shared",
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          quantityCap,
          listingIdOverride: id as never,
        }),
        context,
      );
      await listings.publishListing(
        listingTestCommand("listing.publish", { accountId: "acc_seller", listingId: id }),
        context,
      );
      await project();
    },
    hold: placeHold,
    release: releaseHold,
    /** Inventory writes both facts together, the item's first. */
    ship: async (id: string, quantity: number) => {
      await emit(
        "inventory.item.adjusted",
        { itemId: "inv_shared", quantityDelta: -quantity, reason: "Stock consumed", reasonCode: "sale-consumed" },
        "inventory.item-inv_shared",
      );
      await emit(
        "inventory.hold.consumed",
        { holdId: id, consumedAt: new Date().toISOString(), consumptionReason: "Order shipped" },
        `inventory.hold-${id}`,
      );
    },
    adjust: async (totalQuantity: number) => {
      const current = await pool.query<{ total_quantity: number }>(
        "SELECT total_quantity FROM marketplace_supply_items WHERE item_id='inv_shared'",
      );
      await emit(
        "inventory.item.adjusted",
        { itemId: "inv_shared", quantityDelta: totalQuantity - current.rows[0]!.total_quantity },
        "inventory.item-inv_shared",
      );
    },
    /** A sale Inventory recorded from TCGplayer or eBay: one stock change, which names the Listing if it is known. */
    sellOnChannel: async (
      saleId: string,
      listingId: string | null,
      units: number,
      soldAt = new Date().toISOString(),
    ) => {
      const event = await emit(
        "inventory.item.adjusted",
        {
          itemId: "inv_shared",
          quantityDelta: -units,
          reason: "External channel sale",
          reasonCode: "sold-external-channel",
          sourceRef: null,
          ...(listingId ? { channelSale: { saleId, listingId, soldAt } } : {}),
        },
        "inventory.item-inv_shared",
      );
      return {
        again: async () => {
          await channelSales["inventory.item.adjusted"]!(event);
          await project();
        },
        /** The channel cancelled the order. Stock stays as it is until the seller changes it. */
        cancel: async () => {
          const type = "inventory.external-channel-sale.cancelled";
          const [stored] = await store.appendToStream({
            streamId: `inventory.external-channel-sale-cancellation-v1-${saleId}`,
            expectedVersion: "no_stream",
            context,
            events: [
              {
                eventType: type,
                payload: {
                  eventVersion: 1,
                  saleId,
                  accountId: "acc_seller",
                  inventoryItemId: "inv_shared",
                  listingId,
                  stockChange: { eventId: String(event.id), globalPosition: String(event.globalPosition) },
                },
              },
            ],
          });
          const again = async () => {
            await channelSales[type]!(toTransportEvent(stored!));
            await project();
          };
          await again();
          return { again };
        },
      };
    },
    recordOrder,
    confirm: async (orderId: string, holdId: string) => (await reserve(orderId, holdId)).again(),
    releaseReservation: async (orderId: string, holdId: string, reason: string) =>
      (await unreserve(orderId, holdId, reason)).again(),
    /** Units of one Order by Listing, in the order Inventory and Ordering write them. */
    sell: async (orderId: string, units: Readonly<Record<string, number>>, options = { apply: true }) => {
      await recordOrder(orderId, units);
      await placeHold(
        `hold_${orderId}`,
        Object.values(units).reduce((sum, count) => sum + count, 0),
      );
      const confirmed = await reserve(orderId, `hold_${orderId}`);
      if (options.apply) await confirmed.again();
      return confirmed;
    },
    cancel: async (orderId: string, reason = "order-cancelled") => {
      await releaseHold(`hold_${orderId}`, "released");
      const released = await unreserve(orderId, `hold_${orderId}`, reason);
      await released.again();
      return released;
    },
    reconcile: async () => {
      await listings.reconcileInventoryCapacity("inv_shared");
      await project();
    },
    replay: async () => {
      await pool.query("TRUNCATE marketplace_listing_pages");
      projected = new Set();
      await project();
    },
  };
}
