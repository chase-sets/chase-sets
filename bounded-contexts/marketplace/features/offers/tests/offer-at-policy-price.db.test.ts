import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as marketplaceModule } from "../../../index";
import { buildBuyerOfferPolicyProjectionHandlers } from "../../offer-policy/read-model/projection";
import { context } from "../../offer-policy/tests/fixtures";
import type { ManagedOfferTarget } from "../api/managed-authority";
import { buildManagedOfferProjectionHandlers } from "../read-model/managed-projection";
import { buildMarketplaceOfferProjectionHandlers } from "../read-model/projection";
import { getOfferMatchForListing } from "../read-model/queries";
import { managedFixture } from "./managed-fixture";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for Offer policy DB tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;

const HOUR = 60 * 60 * 1000;
const inHours = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();

describeDb("an Offer that stands at its policy's price on Postgres", () => {
  let pools: Readonly<Record<"marketplace", PgTransactionalPool>>;
  /** What Pricing answers from now on. */
  let market: { amount: string; freshUntil: string } | null;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["marketplace"], "offer_at_policy_price");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    market = { amount: "10.00", freshUntil: inHours(1) };
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(marketplaceModule, pools.marketplace);
    await pools.marketplace.query(
      `INSERT INTO marketplace_account_pages (account_id, display_name, status)
       VALUES ('acc_one', 'Seller', 'active'), ('acc_buyer', 'Buyer', 'active')`,
    );
    await pools.marketplace.query(
      `INSERT INTO marketplace_supply_items (
        item_id, account_id, catalog_catalog_item_id, product_id, storage_location_id, total_quantity
      ) VALUES ('inv_one', 'acc_one', 'cat_one', 'cat_one::', 'loc_fixture', 10)`,
    );
    await pools.marketplace.query(
      `INSERT INTO marketplace_listing_pages (
        listing_id, account_id, inventory_item_id, catalog_catalog_item_id, product_id,
        price_amount, price_currency_code, listing_stream_version, marketplace_sales_fee_unit_amount,
        seller_net_unit_amount, fee_quote_fingerprint, quantity_cap, status
      ) VALUES ('lst_one', 'acc_one', 'inv_one', 'cat_one', 'cat_one::', 10, 'USD', 2, 0, 10, 'fixture', 10, 'active')`,
    );
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  async function setup() {
    const store = createPostgresEventStore({ pool: pools.marketplace });
    const f = await managedFixture(store, {
      evaluateTargets: async (requests) =>
        requests.map(({ policyRevision }): ManagedOfferTarget => {
          if (!market) return { status: "held", reason: "market-price-stale", evidence: { policyRevision } };
          const marketPrice = { freshUntil: market.freshUntil };
          return { status: "target", unitItemAmount: market.amount, evidence: { policyRevision, marketPrice } };
        }),
    });
    let work = 0;
    return {
      /** The policy's own job, on this Offer. */
      evaluate: () => f.offers.applyManagedOffer("off_one" as never, `work_${(work += 1)}`, context),
      edit: (priceAmount: string) =>
        f.offers.updateOfferPrice(
          {
            attemptId: crypto.randomUUID(),
            offerId: "off_one" as never,
            buyerAccountId: "acc_buyer" as never,
            priceAmount,
            priceCurrencyCode: "USD",
          },
          { ...context, audit: { ...context.audit, forAccountId: "acc_buyer" as never } },
        ),
      lifecycle: (action: "pause" | "resume") =>
        f.offers.changeOfferLifecycle(
          { offerId: "off_one" as never, buyerAccountId: "acc_buyer" as never, action },
          context,
        ),
      facts: async () =>
        (await store.readStream({ streamId: "marketplace.offer-off_one" })).map((event) => event.eventType),
    };
  }

  /** What the seller's read says after the projections ran. */
  async function read() {
    const db = pools.marketplace;
    const handlers: readonly ProjectorHandlerMap[] = [
      buildMarketplaceOfferProjectionHandlers(db),
      buildManagedOfferProjectionHandlers(db),
      buildBuyerOfferPolicyProjectionHandlers(db),
    ];
    for (const event of await createPostgresEventStore({ pool: db }).readAll())
      for (const handler of handlers)
        await handler[event.eventType]?.(
          buildTransportEvent(event.eventType, event.payload, {
            id: String(event.eventId),
            streamId: event.streamId,
            streamVersion: event.streamVersion,
            globalPosition: String(event.globalPosition),
          }),
        );
    const match = await getOfferMatchForListing(db, "off_one", "acc_one", "lst_one");
    return { price: match?.price_amount, managed: match?.managed_status, canFulfill: match?.can_fulfill };
  }
  const open = (price: string) => ({ price, managed: null, canFulfill: true });
  const closed = (price: string, managed: string) => ({ price, managed, canFulfill: false });

  it("can be accepted again once its policy has looked at a price its buyer typed", async () => {
    const f = await setup();
    expect(await read()).toEqual(open("10.00"));
    market = { amount: "11.00", freshUntil: inHours(1) };
    await f.edit("11.00");
    expect(await read()).toEqual(closed("11.00", "refresh_required"));
    await f.evaluate();
    expect(await read()).toEqual(open("11.00"));
    // One record is enough, and the price is not written again.
    const facts = await f.facts();
    expect(facts.filter((type) => type === "marketplace.offer.price-updated")).toHaveLength(1);
    expect(await f.evaluate()).toMatchObject({ status: "unchanged" });
    expect(await f.facts()).toEqual(facts);
  });

  it("stays closed while its buyer's price is not the policy's", async () => {
    const f = await setup();
    await f.edit("11.00");
    expect(await read()).toEqual(closed("11.00", "refresh_required"));
    await f.evaluate();
    expect(await read()).toEqual(open("10.00"));
  });

  it("opens again at the same price after a hold", async () => {
    const f = await setup();
    market = null;
    await f.evaluate();
    expect(await read()).toEqual(closed("10.00", "held"));
    market = { amount: "10.00", freshUntil: inHours(1) };
    await f.evaluate();
    expect(await read()).toEqual(open("10.00"));
  });

  it("opens again at the same price after its buyer paused and resumed it", async () => {
    const f = await setup();
    market = { amount: "11.00", freshUntil: inHours(1) };
    await f.evaluate();
    expect(await read()).toEqual(open("11.00"));
    await f.lifecycle("pause");
    await f.lifecycle("resume");
    expect(await read()).toEqual(closed("11.00", "refresh_required"));
    await f.evaluate();
    expect(await read()).toEqual(open("11.00"));
  });

  it("opens again when the Market Price is estimated again at the same amount", async () => {
    market = { amount: "10.00", freshUntil: new Date(Date.now() + 1_500).toISOString() };
    const f = await setup();
    await expect.poll(read, { timeout: 10_000, interval: 250 }).toEqual(closed("10.00", "refresh_required"));
    // Nothing is recorded from an estimate that is itself out of date.
    expect(await f.evaluate()).toMatchObject({ status: "unchanged" });
    market = { amount: "10.00", freshUntil: inHours(1) };
    await f.evaluate();
    expect(await read()).toEqual(open("10.00"));
  });
});
