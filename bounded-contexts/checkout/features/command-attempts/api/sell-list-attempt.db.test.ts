import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { buildCheckoutMarketplaceSellerOptionsProjectionHandlers } from "../../cart/integrations/marketplace/marketplace-projection";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as checkoutModule } from "../../../index";
import { sellListAttemptCases } from "./sell-list-attempt.test-support";
import { buildCheckoutSellListProjectionHandlers } from "../../sell-list/read-model/projection";
import {
  listSellListLines,
  listStoredSelectedOfferQuantities,
  loadCheckoutSellListRawReview,
} from "../../sell-list/read-model/queries";
import { checkoutOwnerRuntimeFixture, prepareSellerConfirmation, stamp } from "../../sell-list/api/owner-read.fixture";
import { buildSellListReviewPlan } from "../../sell-list/api/review-plan";
import { createCheckoutSellListRuntime } from "../../sell-list/api/runtime";

const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
};
const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for Sell List attempt proof.");
(databaseUrl ? describe : describe.skip)(
  "Sell List attempts against real PostgreSQL (lagged confirmation projection is an injected read seam)",
  () => {
    let pools: Readonly<Record<"checkout", PgTransactionalPool>>;
    beforeAll(async () => {
      const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["checkout"], "sell_list_attempt");
      await ensureMultiContextTestDatabases(databaseUrl!, urls);
      pools = createMultiContextTestPools(urls);
    });
    beforeEach(async () => {
      await resetMultiContextTestSchemas(pools);
      await bootstrapContextDatabase(checkoutModule, pools.checkout);
      await pools.checkout.query(
        "INSERT INTO checkout_catalog_items (catalog_item_id, title, status, product_schema, language_code, updated_at) VALUES ('cat_attempt', 'Synthetic Item', 'active', NULL, 'en', now())",
      );
    });
    afterAll(async () => {
      if (pools) await closeMultiContextTestPools(pools);
    });
    sellListAttemptCases(
      () => createPostgresEventStore({ pool: pools.checkout }),
      () => pools.checkout,
    );
    it("maps real PostgreSQL bigint Offer and Listing versions to safe domain numbers", async () => {
      await pools.checkout.query(
        "INSERT INTO checkout_sell_list_line_pages (seller_account_id, line_id, line_type, offer_id, offer_price_amount, offer_price_currency_code, offer_stream_version, listing_stream_version, catalog_catalog_item_id, product_id, item_title, quantity) VALUES ('acc_seller', 'sll_bigint', 'selected-offer', 'off_bigint', '10.00', 'USD', 7, 9, 'cat_attempt', 'cat_attempt::', 'Synthetic Item', 1)",
      );
      const raw = await pools.checkout.query<{ offer_stream_version: unknown; listing_stream_version: unknown }>(
        "SELECT offer_stream_version, listing_stream_version FROM checkout_sell_list_line_pages WHERE line_id = 'sll_bigint'",
      );
      expect(raw.rows[0]).toEqual({ offer_stream_version: "7", listing_stream_version: "9" });
      expect(await listSellListLines(pools.checkout, "acc_seller")).toEqual([
        expect.objectContaining({ offer_stream_version: 7, listing_stream_version: 9 }),
      ]);
      await pools.checkout.query(
        "INSERT INTO checkout_sell_offer_pages (offer_id, buyer_account_id, catalog_catalog_item_id, product_id, item_title, price_amount, price_currency_code, quantity_requested, last_stream_version) VALUES ('off_bigint', 'acc_buyer', 'cat_attempt', 'cat_attempt::', 'Synthetic Item', 10, 'USD', 1, 7)",
      );
      const { deps } = checkoutOwnerRuntimeFixture();
      const review = async () =>
        loadCheckoutSellListRawReview(pools.checkout, deps.commercialTermsResolver, {
          sellerAccountId: "acc_seller",
          lines: await listSellListLines(pools.checkout, "acc_seller"),
        });
      expect((await review()).offerReviews).toEqual([expect.objectContaining({ status: "ready" })]);
      await pools.checkout.query(
        "UPDATE checkout_sell_offer_pages SET last_stream_version = 8 WHERE offer_id = 'off_bigint'",
      );
      expect((await review()).offerReviews).toEqual([expect.objectContaining({ status: "unavailable" })]);
      await pools.checkout.query(
        "UPDATE checkout_sell_list_line_pages SET offer_stream_version = 9007199254740992 WHERE line_id = 'sll_bigint'",
      );
      await expect(listSellListLines(pools.checkout, "acc_seller")).rejects.toThrow(
        "Invalid Sell List stream version.",
      );
    });
    it("reads a selected-offer line at its Offer's quantity before and after the Offer is accepted", async () => {
      await pools.checkout.query(
        `INSERT INTO checkout_sell_list_line_pages (seller_account_id, line_id, line_type, offer_id, listing_id, catalog_catalog_item_id, product_id, item_title, quantity)
         VALUES ('acc_seller', 'sll_offer', 'selected-offer', 'off_three', 'lst_three', 'cat_attempt', 'cat_attempt::', 'Synthetic Item', 7),
                ('acc_seller', 'sll_unread', 'selected-offer', 'off_unread', 'lst_unread', 'cat_attempt', 'cat_attempt::', 'Synthetic Item', 5),
                ('acc_seller', 'sll_product', 'product', NULL, NULL, 'cat_attempt', 'cat_attempt::', 'Synthetic Item', 4)`,
      );
      await pools.checkout.query(
        `INSERT INTO checkout_sell_offer_pages (offer_id, buyer_account_id, catalog_catalog_item_id, product_id, item_title, price_amount, price_currency_code, quantity_requested, last_stream_version)
         VALUES ('off_three', 'acc_buyer', 'cat_attempt', 'cat_attempt::', 'Synthetic Item', 10, 'USD', 3, 1)`,
      );
      const quantities = async () =>
        Object.fromEntries(
          (await listSellListLines(pools.checkout, "acc_seller")).map((line) => [line.line_id, line.quantity]),
        );

      // The line was stored with 7 before Checkout read the Offer's quantity.
      expect(await quantities()).toEqual({ sll_offer: 3, sll_unread: 5, sll_product: 4 });
      expect(await listStoredSelectedOfferQuantities(pools.checkout, "acc_seller")).toEqual(
        new Map([
          ["sll_offer", 7],
          ["sll_unread", 5],
        ]),
      );

      const plan = await buildSellListReviewPlan(
        async () => null,
        await listSellListLines(pools.checkout, "acc_seller"),
        { lines: [{ lineId: "sll_offer", selectedOfferFeeQuoteFingerprint: "quote" }] },
      );
      expect(plan.lines.find((line) => line.lineId === "sll_offer")).toMatchObject({
        quantity: 3,
        selectedOffer: { offerId: "off_three" },
      });

      // Another seller's acceptance leaves the line in this list. It must not go back to 7.
      await buildCheckoutSellListProjectionHandlers(pools.checkout)["marketplace.offer.accepted"]!({
        streamId: "marketplace.offer-off_three",
        streamVersion: 2,
        timing: { recordedAt: "2026-12-24T00:00:00.000Z" },
        data: {
          offerId: "off_three",
          sellerAccountId: "acc_other",
          buyerAccountId: "acc_buyer",
          catalogItemId: "cat_attempt",
          productId: "cat_attempt::",
          itemTitle: "Synthetic Item",
          selectedOptions: [],
          priceAmount: "10.00",
          priceCurrencyCode: "USD",
          quantityRequested: 3,
          acceptedAt: "2026-12-24T00:00:00.000Z",
        },
      } as never);
      const accepted = await pools.checkout.query(
        "SELECT status FROM checkout_sell_offer_pages WHERE offer_id = 'off_three'",
      );
      expect(accepted.rows).toEqual([{ status: "accepted" }]);
      expect(await quantities()).toEqual({ sll_offer: 3, sll_unread: 5, sll_product: 4 });
    });
    /** One stock row per entry. Later entries were updated earlier, so the first entry of a product reads first. */
    async function stock(
      rows: readonly Readonly<{ itemId: string; productId: string; accountId?: string; quantity?: number }>[],
    ) {
      await pools.checkout.query(
        `INSERT INTO checkout_supply_locations (storage_location_id, account_id, name, ship_from_code, ship_from_address)
         SELECT 'loc_' || account_id, account_id, 'Back room shelf', 'ICT', $2::jsonb
         FROM unnest($1::text[]) AS account_id
         ON CONFLICT DO NOTHING`,
        [
          [...new Set(rows.map((row) => row.accountId ?? "acc_seller"))],
          JSON.stringify({ name: "Synthetic Seller", line1: "1 Main St", city: "Wichita", state: "KS", country: "US" }),
        ],
      );
      await pools.checkout.query(
        `INSERT INTO checkout_supply_items
           (item_id, account_id, catalog_catalog_item_id, product_id, selected_options, storage_location_id, total_quantity, updated_at)
         SELECT item_id, account_id, 'cat_attempt', product_id, $5::jsonb, 'loc_' || account_id, quantity,
                timestamptz '2026-12-24T00:00:00Z' - row_number * interval '1 minute'
         FROM unnest($1::text[], $2::text[], $3::text[], $4::integer[])
           WITH ORDINALITY AS row (item_id, account_id, product_id, quantity, row_number)`,
        [
          rows.map((row) => row.itemId),
          rows.map((row) => row.accountId ?? "acc_seller"),
          rows.map((row) => row.productId),
          rows.map((row) => row.quantity ?? 1),
          JSON.stringify([
            { dimensionId: "dim_condition", optionId: "opt_near_mint" },
            { dimensionId: "dim_finish", optionId: "opt_reverse_holofoil" },
            { dimensionId: "dim_language", optionId: "opt_english" },
          ]),
        ],
      );
    }

    /** Prepares a handoff for one product line that falls back to a new listing of `inventoryItemId`. */
    async function prepareFallback(confirmationId: string, inventoryItemId: string) {
      const eventStore = createPostgresEventStore({ pool: pools.checkout });
      const f = checkoutOwnerRuntimeFixture();
      const services = createCheckoutSellListRuntime({ ...f.deps, db: pools.checkout, eventStore });
      await services.commandHandler({
        streamId: "checkout.sell-list-acc_seller",
        context,
        command: {
          type: "AddSellListLine",
          sellerAccountId: "acc_seller" as never,
          lineId: "sll_stocked" as never,
          lineType: "product",
          offerId: null,
          listingId: null,
          buyerAccountId: null,
          buyerDisplayName: null,
          offerPriceAmount: null,
          offerPriceCurrencyCode: null,
          offerStreamVersion: null,
          listingPriceAmount: null,
          listingPriceCurrencyCode: null,
          listingStreamVersion: null,
          catalogItemId: "cat_attempt",
          productId: "cat_attempt::",
          itemTitle: "Synthetic Item",
          itemSubtitle: null,
          selectedOptions: [],
          productSummary: null,
          quantity: 1,
          fallbackMode: "create-listing",
          minimumListingPriceAmount: "10.00",
        },
      });
      const projection = buildCheckoutSellListProjectionHandlers(pools.checkout);
      for (const event of await eventStore.readAll()) await projection[event.eventType]?.(toTransportEvent(event));
      await pools.checkout.query(
        "INSERT INTO checkout_sell_payout_readiness_pages (account_id, status, updated_at) VALUES ('acc_seller', 'ready', $1)",
        [stamp],
      );
      const readiness = await prepareSellerConfirmation(services, confirmationId, context, {
        lines: [
          {
            lineId: "sll_stocked",
            fallbackListing: { inventoryItemId, priceAmount: "10.00", priceCurrencyCode: "USD" },
          },
        ],
      });
      const prepared = (await eventStore.readAll()).filter(
        (event) => event.eventType === "checkout.sell-list.handoff-prepared",
      );
      return { services, readiness, prepared };
    }

    it("prepares a one-line handoff for a seller who stocks 100 other products", async () => {
      await stock([
        ...Array.from({ length: 100 }, (_, index) => ({
          itemId: `inv_other_${String(index).padStart(3, "0")}`,
          productId: `cat_attempt::other-${index}`,
        })),
        { itemId: "inv_listed", productId: "cat_attempt::" },
      ]);

      const { readiness, prepared } = await prepareFallback("slc_stocked_seller", "inv_listed");

      expect(readiness.status).toBe("ready");
      expect(prepared).toHaveLength(1);
      expect(prepared[0]!.payload).toMatchObject({ review: { inventoryItems: [{ item_id: "inv_listed" }] } });
    });

    it("prepares a handoff for a product with 300 stock rows and saves only the row the seller chose", async () => {
      await stock(
        Array.from({ length: 300 }, (_, index) => ({
          itemId: `inv_same_${String(index).padStart(3, "0")}`,
          productId: "cat_attempt::",
        })),
      );

      const { services, readiness, prepared } = await prepareFallback("slc_deep_stock", "inv_same_150");

      expect(readiness.status).toBe("ready");
      expect(prepared[0]!.payload).toMatchObject({ review: { inventoryItems: [{ item_id: "inv_same_150" }] } });
      // The page still offers every row of the product to choose from.
      expect((await services.loadCompositeReview("acc_seller")).inventoryItems).toHaveLength(300);
    });

    it("reviews only the seller's own available stock of the products on the list", async () => {
      await stock([
        { itemId: "inv_newer", productId: "cat_attempt::", quantity: 5 },
        { itemId: "inv_older", productId: "cat_attempt::", quantity: 2 },
        { itemId: "inv_all_held", productId: "cat_attempt::", quantity: 3 },
        { itemId: "inv_second", productId: "cat_attempt::second" },
        { itemId: "inv_offer_only", productId: "cat_attempt::offer" },
        { itemId: "inv_unlisted", productId: "cat_attempt::unlisted" },
        { itemId: "inv_foreign", productId: "cat_attempt::", accountId: "acc_other" },
      ]);
      await pools.checkout.query(
        `INSERT INTO checkout_supply_holds (hold_id, item_id, quantity, status)
         VALUES ('hld_1', 'inv_newer', 1, 'active'), ('hld_2', 'inv_newer', 2, 'active'),
                ('hld_3', 'inv_newer', 1, 'released'), ('hld_4', 'inv_all_held', 3, 'active'),
                ('hld_5', 'inv_unlisted', 1, 'active')`,
      );
      await pools.checkout.query(
        `INSERT INTO checkout_sell_list_line_pages (seller_account_id, line_id, line_type, offer_id, listing_id, catalog_catalog_item_id, product_id, item_title, quantity)
         VALUES ('acc_seller', 'sll_a', 'product', NULL, NULL, 'cat_attempt', 'cat_attempt::', 'Synthetic Item', 1),
                ('acc_seller', 'sll_b', 'product', NULL, NULL, 'cat_attempt', 'cat_attempt::second', 'Synthetic Item', 1),
                ('acc_seller', 'sll_c', 'selected-offer', 'off_c', 'lst_c', 'cat_attempt', 'cat_attempt::offer', 'Synthetic Item', 1)`,
      );

      const { inventoryItems } = await loadCheckoutSellListRawReview(
        pools.checkout,
        checkoutOwnerRuntimeFixture().deps.commercialTermsResolver,
        { sellerAccountId: "acc_seller", lines: await listSellListLines(pools.checkout, "acc_seller") },
      );

      expect(inventoryItems.map((item) => [item.item_id, item.available_quantity])).toEqual([
        ["inv_newer", 2],
        ["inv_older", 2],
        ["inv_second", 1],
      ]);
    });
    it("preserves evidence freshness for acceptance refresh in PostgreSQL, while meaningful policy drift advances it", async () => {
      const before = "2026-11-06T00:00:00.000Z";
      const after = "2026-11-07T00:00:00.000Z";
      const requirements = { policyHash: "synthetic_policy", policyVersion: 1, requirements: {}, evaluatedAt: before };
      await pools.checkout.query(
        "INSERT INTO checkout_marketplace_seller_options (listing_id, seller_account_id, product_id, catalog_catalog_item_id, price_amount, listing_quantity_cap, status, updated_at, evidence_requirements) VALUES ('lst_refresh', 'acc_seller', 'cat_attempt::', 'cat_attempt', 10, 1, 'active', $1, $2)",
        [before, JSON.stringify(requirements)],
      );
      const handlers = buildCheckoutMarketplaceSellerOptionsProjectionHandlers(pools.checkout);
      const refresh = (snapshot: unknown) =>
        handlers["marketplace.listing.evidence-requirements-refreshed"]!(
          buildTransportEvent(
            "marketplace.listing.evidence-requirements-refreshed",
            { evidenceRequirements: snapshot },
            { streamId: "marketplace.listing-lst_refresh", timing: { occurredAt: after, recordedAt: after } },
          ),
        );
      const read = async () =>
        (
          await pools.checkout.query<{ updated_at: Date; evidence_requirements: unknown }>(
            "SELECT updated_at, evidence_requirements FROM checkout_marketplace_seller_options WHERE listing_id = 'lst_refresh'",
          )
        ).rows[0]!;
      await refresh({ ...requirements, evaluatedAt: after });
      expect((await read()).updated_at.toISOString()).toBe(before);
      expect((await read()).evidence_requirements).toMatchObject({ evaluatedAt: after });
      await refresh({ ...requirements, evaluatedAt: after, policyHash: "synthetic_changed" });
      expect((await read()).updated_at.toISOString()).toBe(after);
    });
  },
);
