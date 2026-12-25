import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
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
import { checkoutOwnerRuntimeFixture } from "../../sell-list/api/owner-read.fixture";
import { buildSellListReviewPlan } from "../../sell-list/api/review-plan";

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
