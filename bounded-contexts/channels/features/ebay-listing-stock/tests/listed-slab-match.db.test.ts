import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootstrapContextDatabase, createSubscriptionRunner } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
} from "@chase-sets/bounded-context-runtime/test-support";
import { catalogSeedIds } from "@chase-sets/catalog-seed/ids";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as inventoryModule } from "@chase-sets/inventory";
import { createInventoryItemGradedCardAuthority, createInventoryListedSlabPort } from "@chase-sets/inventory/server";
import { module as marketplaceModule } from "@chase-sets/marketplace";
import { module as channelsModule } from "../../../index";
import { migrateUrl, type EbayPost } from "../../ebay-connection/api/legacy-discovery";
import { createEbayListingMatches } from "../../ebay-connection/api/listing-matches";
import { createEbaySellerSetupRuntime } from "../../ebay-connection/api/setup-runtime";
import { context, finishListingCheck, fixture, owner } from "../../ebay-connection/tests/db-support";
import { choice, grant, setupRead } from "../../ebay-connection/tests/setup-fixtures";
import { createEbayListingLabels } from "../../ebay-listing-labels/api/runtime";
import { CHANNEL_STOCK_ALLOCATION_BUFFER_POLICY_FALLBACK } from "../../listing-composition/domain/allocation";
import { createEbayListingStock, type ListedSlabPort } from "../api/runtime";

const f = fixture("listed_slab_match");
const listingId = "110000000001";
const certificate = "70000001";
const { form, gradingCompany, grade } = catalogSeedIds.dimensions;
const generous = {
  cooldownSeconds: 0,
  sellerChecksPerDay: 10000,
  appCallsPerDay: 1000000,
  callsPerCheck: 33,
  windowSeconds: 86400,
};
const address = {
  name: "Card Shop",
  line1: "1 Main St",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};
const dimension = (dimensionId: string, dimensionName: string, options: Record<string, string>, graded = true) => ({
  dimensionId,
  dimensionName,
  required: true,
  appliesWhen: graded ? [{ dimensionId: form.dimensionId, optionIds: [form.optionIds.graded] }] : [],
  allowedOptions: Object.entries(options).map(([label, optionId]) => ({ optionId, code: optionId, label })),
});
const dimensions = [
  dimension(form.dimensionId, "Form", { Raw: form.optionIds.raw, Graded: form.optionIds.graded }, false),
  dimension(gradingCompany.dimensionId, "Grading Company", { PSA: gradingCompany.optionIds.psa }),
  dimension(grade.dimensionId, "Grade", { "Mint 9": grade.optionIds.mint9 }),
];
const productSchema = {
  canonicalDimensionOrder: dimensions.map(({ dimensionId, dimensionName }) => ({ dimensionId, dimensionName })),
  dimensions,
};

/** eBay's side: one live PSA 9 made in Seller Hub, without a custom label until the seller confirms one. */
const ebay: { label: string | null; moved: boolean } = { label: null, moved: false };
const listingSearch = () => ({
  status: 200,
  body: {
    data: {
      sellerListingSearch: {
        activeListings: {
          __typename: "SellerListings",
          listings: [
            {
              listingId,
              listing: {
                __typename: "SingleSkuListing",
                listingId,
                marketplace: "EBAY_US",
                listingOnHoldPolicies: null,
                listingTerms: { listingFormat: "FIXED_PRICE", lotSize: null },
                sellerProduct: {
                  title: "Dragonite PSA 9",
                  itemCondition: {
                    conditionDescriptors: [
                      ["27501", ["275010"], null],
                      ["27502", ["275022"], null],
                      ["27503", null, certificate],
                    ].map(([conditionDescriptorId, values, additionalInformation]) => ({
                      conditionDescriptor: { conditionDescriptorId },
                      conditionDescriptorValues:
                        values &&
                        (values as string[]).map((conditionDescriptorValueId) => ({ conditionDescriptorValueId })),
                      additionalInformation,
                    })),
                  },
                },
                items: [
                  {
                    sku: ebay.label,
                    itemSellerProduct: null,
                    itemTerms: {
                      availability: { quantityAvailable: 1 },
                      pricingTerms: { fixedPrice: { original: { value: "125.00", currency: "USD" } } },
                    },
                  },
                ],
              },
            },
          ],
          pagination: { nextCursor: null, totalElements: 1 },
        },
      },
    },
  },
});

const post: EbayPost = async (url) => {
  if (url !== migrateUrl(grant())) return listingSearch();
  ebay.moved = true;
  const inventoryItems = [{ sku: ebay.label, offerId: "offer-1" }];
  return {
    status: 200,
    body: { responses: [{ listingId, statusCode: 200, marketplaceId: "EBAY_US", inventoryItems }] },
  };
};
/** What eBay's Inventory API holds for the moved listing: no card details, and the quantity on the item only. */
const read = async (url: string) => {
  if (!ebay.moved) return { total: 0 };
  const sku = ebay.label;
  if (url.includes("/inventory_item"))
    return {
      total: 1,
      size: 1,
      inventoryItems: [
        {
          sku,
          product: { title: "Dragonite PSA 9" },
          condition: "LIKE_NEW",
          availability: { shipToLocationAvailability: { quantity: 1 } },
        },
      ],
    };
  return {
    total: 1,
    size: 1,
    offers: [
      {
        sku,
        offerId: "offer-1",
        listing: { listingId, listingStatus: "ACTIVE" },
        status: "PUBLISHED",
        pricingSummary: { price: { currency: "USD", value: "125.0" } },
        format: "FIXED_PRICE",
        marketplaceId: "EBAY_US",
        merchantLocationKey: "made-by-ebay",
      },
    ],
  };
};

describe("a graded card added from an eBay listing", () => {
  let pools: Readonly<Record<"inventory" | "marketplace", PgTransactionalPool>>;

  beforeAll(async () => {
    const base = process.env.TEST_DATABASE_URL!;
    const urls = createMultiContextTestDatabaseUrls(base, ["inventory", "marketplace"], "listed_slab_match");
    await ensureMultiContextTestDatabases(base, urls);
    pools = createMultiContextTestPools(urls);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    await bootstrapContextDatabase(marketplaceModule, pools.marketplace);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  it("is found by the next listing check without typing its certificate, and links once the listing is moved", async () => {
    const db = f.db();
    const marketplace = marketplaceModule.createServices(pools.marketplace, {
      commercialTermsResolver: {
        resolveListingTerms: async ({ accountId, amount }: { accountId: string; amount: string }) => ({
          accountId,
          accountType: "business",
          basisAmount: amount,
          marketplaceSalesFeeUnitAmount: "12.50",
          sellerNetUnitAmount: "112.50",
          marketplaceSalesFeePercentageBps: 1000,
          marketplaceSalesFeeFixedAmount: "0.00",
          marketplaceSalesFeeCapAmount: null,
          shippingAllowancePercentageBps: 0,
          scheduleId: "cts_listed_slab",
          agreementId: null,
          resolvedAt: "2026-12-29T12:00:00Z",
        }),
      } as never,
      inventoryItemGradedCardAuthority: {
        resolve: createInventoryItemGradedCardAuthority(pools.inventory).resolveInventoryItemGradedCard,
      },
    });
    const inventory = inventoryModule.createServices(pools.inventory, {
      draftListingDelivery: marketplace.inventoryDraftListingConsumer,
    });
    await pools.inventory.query(
      `INSERT INTO inventory_storage_locations (storage_location_id,account_id,name,ship_from_code,ship_from_address,is_archived)
       VALUES ('loc_shelf',$1,'Shelf','S1',$2,false)`,
      [owner, JSON.stringify(address)],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_items (catalog_item_id,title,status,product_schema) VALUES ('cat_card','Dragonite','active',$1)`,
      [JSON.stringify(productSchema)],
    );

    const r = f.runtime();
    const { authorizationUrl } = await r.service.start(owner, true);
    const state = new URL(authorizationUrl).searchParams.get("state")!;
    const { connectionId } = await r.service.callback(owner, state, "synthetic-code", context());
    const target = { accountId: owner, connectionId };
    await createEbaySellerSetupRuntime({
      db,
      eventStore: r.eventStore,
      ebayConnection: r.service,
      read: setupRead,
      storageLocationAuthority: {
        resolve: async (location) => ({ ...location, revision: 1, status: "active" }),
      },
    }).select(
      target,
      { ...choice(0), locationPairs: [{ storageLocationId: "loc_shelf", merchantLocationKey: "warehouse-1" }] },
      context(),
    );
    await db.query(
      "INSERT INTO channels_connection_facts (connection_id,account_id,provider_key,environment,status,updated_at," +
        "connection_stream_version) VALUES ($1,$2,'ebay','sandbox','active',now(),1)",
      [connectionId, owner],
    );
    const matches = createEbayListingMatches({
      db,
      censusLimits: generous,
      eventStore: r.eventStore,
      ebayConnection: r.service,
      read,
      post,
    });
    const run = async (value: unknown) => {
      await matches.listingMatches(target, { context: context(), value });
      expect(await finishListingCheck(db, matches)).toBeGreaterThan(0);
      const screen = await matches.listingMatches(target);
      if (!("legacy" in screen)) throw new Error("expected a screen, not " + JSON.stringify(screen));
      return screen;
    };
    const check = async () => (await run({ intent: "scan" })).legacy.rows;
    expect(await check()).toMatchObject([{ certificate, match: "unknown", matches: 0 }]);

    const stock = createEbayListingStock({
      db,
      ebayConnection: r.service,
      enabled: true,
      slabs: createInventoryListedSlabPort(() => inventory) as ListedSlabPort,
      post,
      censusLimits: generous,
    });
    const ask = async (value: unknown) => {
      const shown = await stock.listingStock(target, { value, context: context() });
      if (!shown.enabled) throw new Error("expected this to be on");
      return shown;
    };
    await ask({ intent: "read" });
    expect(await stock.processStockLists()).toBe(1);
    const shown = await stock.listingStock(target);
    const list = shown.enabled ? shown.list! : null;
    const [chosen] = list!.choices;
    const confirmation = {
      intent: "add",
      proof: list!.proof,
      storageLocationId: "loc_shelf",
      listings: [{ key: chosen!.key, catalogItemId: "cat_card", gradeId: chosen!.grades[0]!.optionId }],
    };
    const [added] = (await ask(confirmation)).results;
    expect(added).toMatchObject({ listingId, added: true });

    const { snapshot } = (
      await pools.inventory.query<{ message: { snapshot: { productId: string; selectedOptions: unknown } } }>(
        "SELECT message FROM inventory_import_draft_listing_outbox",
      )
    ).rows[0]!.message;
    await pools.marketplace.query(
      "INSERT INTO marketplace_catalog_items (catalog_item_id,title,status,product_measure_snapshots) VALUES ('cat_card','Dragonite','published',$1)",
      [
        JSON.stringify([
          {
            catalogItemId: "cat_card",
            productId: snapshot.productId,
            selectedOptions: snapshot.selectedOptions,
            measureVersion: "pm_slab",
            unitLengthInches: 5.4,
            unitWidthInches: 3.2,
            unitHeightInches: 0.3,
            unitWeightOunces: 3,
            physicalFlags: ["rigid"],
            stackBehavior: "stackable-thickness",
            source: "profile",
            confidence: "measured",
          },
        ]),
      ],
    );
    expect(await inventory.importBatches.processNextImportDraftListingDelivery()).toMatchObject({
      outcome: "accepted",
    });
    // The same confirmation once more is the same item and the same draft.
    expect((await ask(confirmation)).results).toEqual([added]);
    expect(await inventory.importBatches.processNextImportDraftListingDelivery()).toEqual({ outcome: "idle" });

    const channels = channelsModule.createServices(db, {
      channelSaleRecorder: async (): Promise<never> => {
        throw new Error("no sale here");
      },
    });
    for (const subscription of channelsModule.buildSubscriptions?.(channels) ?? []) {
      const source = subscription.sourceContextName;
      if (subscription.handlerKind !== "projection" || (source !== "inventory" && source !== "marketplace")) continue;
      const runner = createSubscriptionRunner("channels", db, pools[source], subscription);
      while ((await runner.runOnce()).processed > 0);
    }
    const drafts = await db.query(
      "SELECT listing_id,inventory_item_id,listing_status,graded_card->>'certificationNumber' AS certificate FROM channels_listing_publication_facts",
    );
    expect(drafts.rows).toEqual([
      {
        listing_id: added!.draftId,
        inventory_item_id: added!.itemId,
        listing_status: "draft",
        certificate,
      },
    ]);

    expect(await check()).toMatchObject([{ certificate, match: "matched", matches: 1 }]);
    // The same match lets the listing get its custom label.
    const labels = createEbayListingLabels({
      db,
      ebayConnection: r.service,
      enabled: true,
      readHold: async () => ({ held: false, sources: [] }) as never,
      resolveBuffer: async () => CHANNEL_STOCK_ALLOCATION_BUFFER_POLICY_FALLBACK,
      read,
      post,
      censusLimits: generous,
    });
    await labels.listingLabels(target, { value: { intent: "read" }, context: context() });
    expect(await labels.processListingLabels()).toBe(1);
    const label = added!.itemId!.replace(/[^A-Za-z0-9]/gu, "");
    expect(await labels.listingLabels(target)).toMatchObject({
      list: { choices: [{ listingId, itemTitle: "Dragonite", label }] },
    });

    // With its label the listing can move, and the next check knows it again although the Inventory
    // API repeats neither its grader, grade and certificate nor its offer's quantity.
    ebay.label = label;
    const labelled = await run({ intent: "scan" });
    const { adoptKey } = labelled.legacy.rows[0]!;
    const choices = [adoptKey!];
    expect(await run({ intent: "adopt", proof: labelled.proof, choices, confirm: true })).toMatchObject({
      adoption: { moved: 1, refused: [] },
    });
    const moved = await run({ intent: "scan" });
    expect(moved).toMatchObject({
      found: 1,
      linked: 1,
      legacy: { rows: [] },
      rows: [{ status: "linked", certificate, quantity: 1, priceUsd: "125.0" }],
    });
    expect(await run({ intent: "manage", proof: moved.proof, choices: [] })).toMatchObject({
      rows: [{ status: "managed" }],
    });
  });
});
