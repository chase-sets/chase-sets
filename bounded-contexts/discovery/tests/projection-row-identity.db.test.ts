import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { buildDiscoveryCategoryProjectionHandlers } from "../features/categories/read-model/projection";
import { buildDiscoveryItemDetailProjectionHandlers } from "../features/item-detail/read-model/projection";
import { buildProductAlertPageProjectionHandlers } from "../features/product-alerts/read-model/projection";
import { buildDiscoverySearchItemProjectionHandlers } from "../features/search/read-model/projection";
import { queryVocabularyPolicy } from "../features/search/domain/query-vocabulary-policy";
import { previewBulkAddSearchResults, searchDiscoveryItems } from "../features/search/read-model/queries";
import { discoverySearchDimensionListKeySql } from "../features/search/read-model/schema";
import { buildGoogleShoppingFeedRowProjectionHandlers } from "../features/google-shopping-operations/api/projection";
import { buildDiscoveryMarketProjectionHandlers } from "../support/market-support/projection";
import { discoverySchemaSql } from "../support/runtime-support/schema";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["discovery"] as const;

describeDb("discovery projection row identity", () => {
  let pool: PgTransactionalPool;
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(
      requireDatabaseBaseUrl(),
      contextNames,
      "discovery_projection_rows",
    );
    await ensureMultiContextTestDatabases(requireDatabaseBaseUrl(), databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
    pool = pools.discovery;
  });

  beforeEach(async () => {
    nextGlobalPosition = 0;
    await resetMultiContextTestSchemas({ discovery: pool });
    await pool.query(discoverySchemaSql);
    await pool.query(discoverySearchDimensionListKeySql);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  it("projects representative discovery rows exactly as the pre-toolkit SQL did", async () => {
    const categoryHandlers = buildDiscoveryCategoryProjectionHandlers(pool);
    const searchHandlers = buildDiscoverySearchItemProjectionHandlers(pool);
    const itemDetailHandlers = buildDiscoveryItemDetailProjectionHandlers(pool);
    const productAlertHandlers = buildProductAlertPageProjectionHandlers(pool);
    const marketHandlers = buildDiscoveryMarketProjectionHandlers(pool);
    const googleShoppingHandlers = buildGoogleShoppingFeedRowProjectionHandlers(pool);
    const catalogHandlers = [categoryHandlers, searchHandlers, itemDetailHandlers, googleShoppingHandlers];

    await projectAll(
      catalogHandlers,
      event("catalog.category.created", "catalog.category-cat_parent", {
        categoryId: "cat_parent",
        key: "pokemon",
        name: text("Pokemon"),
        description: text("Pokemon cards"),
        displayOrder: 1,
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.category.created", "catalog.category-cat_child", {
        categoryId: "cat_child",
        key: "singles",
        name: text("Singles"),
        description: text("Single cards"),
        parentCategoryId: "cat_parent",
        displayOrder: 2,
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.category.revised", "catalog.category-cat_child", {
        key: "featured-singles",
        name: text("Featured Singles"),
        description: text("Featured single cards"),
        parentCategoryId: "cat_parent",
        displayOrder: 3,
      }),
    );
    await projectAll(catalogHandlers, event("catalog.category.published", "catalog.category-cat_parent", {}));
    await projectAll(catalogHandlers, event("catalog.category.published", "catalog.category-cat_child", {}));

    await projectAll(
      catalogHandlers,
      event("catalog.catalog-item.created", "catalog.item-item_1", {
        itemId: "item_1",
        languageCode: "en",
        title: text("Charizard"),
        subtitle: text("Base Set"),
        description: text("Original description"),
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.catalog-item.category-assigned", "catalog.item-item_1", { categoryId: "cat_parent" }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.catalog-item.category-assigned", "catalog.item-item_1", { categoryId: "cat_child" }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.catalog-item.category-assigned", "catalog.item-item_1", { categoryId: "cat_child" }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.catalog-item.category-removed", "catalog.item-item_1", { categoryId: "cat_parent" }),
    );
    await projectAll(catalogHandlers, event("catalog.catalog-item.published", "catalog.item-item_1", {}));

    await projectAll(
      catalogHandlers,
      event("catalog.blueprint.created", "catalog.blueprint-bp_card", {
        blueprintId: "bp_card",
        name: text("Trading Card"),
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.blueprint.revised", "catalog.blueprint-bp_card", {
        name: text("Pokemon Card"),
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.dimension.created", "catalog.dimension-dim_condition", {
        dimensionId: "dim_condition",
        name: text("Condition"),
        valueKind: "ordered",
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.dimension.option-added", "catalog.dimension-dim_condition", {
        optionId: "opt_nm",
        code: "near_mint",
        label: text("Near Mint"),
        displayOrder: 1,
        numericValue: 9,
        status: "active",
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.dimension.option-revised", "catalog.dimension-dim_condition", {
        optionId: "opt_nm",
        code: "near_mint_plus",
        label: text("Near Mint+"),
        displayOrder: 2,
        numericValue: 9.5,
        status: "active",
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.dimension.options-reordered", "catalog.dimension-dim_condition", {
        optionIds: ["opt_nm"],
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.blueprint.dimensions-set", "catalog.blueprint-bp_card", {
        dimensionRules: [
          {
            dimensionId: "dim_condition",
            required: true,
            allowedOptionIds: ["opt_nm"],
            appliesWhen: [],
          },
        ],
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.blueprint.product-resolution-rules-set", "catalog.blueprint-bp_card", {
        canonicalDimensionOrder: ["dim_condition"],
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.catalog-item.blueprint-assigned", "catalog.item-item_1", { blueprintId: "bp_card" }),
    );

    await projectAll(
      catalogHandlers,
      event("catalog.field.created", "catalog.field-fld_character", {
        fieldId: "fld_character",
        name: text("Character"),
        valueType: "reference",
        behavior: { filterable: true, searchable: true, sortable: false },
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.reference-record.created", "catalog.reference-record-ref_charizard", {
        referenceRecordId: "ref_charizard",
        typeKey: "pokemon",
        key: "charizard",
        name: text("Charizard"),
        attributes: { number: "4/102" },
        relationships: [],
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.reference-record.published", "catalog.reference-record-ref_charizard", {}),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.catalog-item.field-value-set", "catalog.item-item_1", {
        fieldId: "fld_character",
        value: { referenceId: "ref_charizard" },
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.catalog-item.field-value-cleared", "catalog.item-item_1", { fieldId: "fld_unused" }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.catalog-item.metadata-revised", "catalog.item-item_1", {
        description: text("Revised description"),
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.catalog-item.tags-set", "catalog.item-item_1", { tags: ["fire", "holo"] }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.catalog-item.image-urls-set", "catalog.item-item_1", {
        imageUrls: ["https://assets.example/item_1/front.jpg"],
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.catalog-item.product-asset-sets-set", "catalog.item-item_1", {
        productAssetSets: [
          {
            variants: [
              {
                role: "catalog-detail",
                publicUrl: "https://assets.example/item_1/detail.webp",
                width: 960,
                height: 1344,
              },
            ],
          },
        ],
      }),
    );
    await projectAll(
      catalogHandlers,
      event("catalog.catalog-item.image-fallback-set", "catalog.item-item_1", {
        imageFallback: { url: "https://assets.example/item_1/fallback.jpg" },
      }),
    );
    await projectAll(catalogHandlers, event("catalog.catalog-item.image-fallback-cleared", "catalog.item-item_1", {}));

    await project(
      productAlertHandlers,
      event("discovery.product-alert.created", "discovery.product-alert-alert_1", {
        alertId: "alert_1",
        accountId: "buyer_1",
        marketSide: "listing",
        catalogItemId: "item_1",
        productId: "product_1",
        selectedOptions: [{ dimensionId: "dim_condition", optionId: "opt_nm" }],
        productSummary: "Near Mint Charizard",
        thresholdAmount: "125.00",
      }),
    );
    await project(productAlertHandlers, event("discovery.product-alert.paused", "discovery.product-alert-alert_1", {}));
    await project(
      productAlertHandlers,
      event("discovery.product-alert.resumed", "discovery.product-alert-alert_1", {}),
    );
    await project(
      productAlertHandlers,
      event("discovery.product-alert.deleted", "discovery.product-alert-alert_1", {}),
    );

    await project(
      marketHandlers,
      event("identity.account.created", "identity.account-acc_seller", {
        accountId: "acc_seller",
        displayName: "Seller One",
      }),
    );
    await project(
      marketHandlers,
      event("identity.account.profile-updated", "identity.account-acc_seller", {
        displayName: "Seller Uno",
      }),
    );
    await project(marketHandlers, event("identity.account.suspended", "identity.account-acc_seller", {}));
    await project(marketHandlers, event("identity.account.reactivated", "identity.account-acc_seller", {}));
    await project(
      marketHandlers,
      event("marketplace.seller-listing-availability.disabled", "marketplace.seller-listing-availability-acc_seller", {
        accountId: "acc_seller",
        reasonCategory: "vacation",
        availableAgainOn: "2026-07-01",
      }),
    );
    await project(
      marketHandlers,
      event("marketplace.seller-listing-availability.enabled", "marketplace.seller-listing-availability-acc_seller", {
        accountId: "acc_seller",
      }),
    );
    await project(
      marketHandlers,
      event("marketplace.listing.created", "marketplace.listing-listing_1", {
        listingId: "listing_1",
        accountId: "acc_seller",
        inventoryItemId: "inv_1",
        catalogItemId: "item_1",
        productId: "product_1",
        itemTitle: "Charizard",
        itemSubtitle: "Base Set",
        selectedOptions: [{ dimensionId: "dim_condition", optionId: "opt_nm" }],
        productSummary: "Near Mint Charizard",
        storageLocationName: "Vault A",
        shipFromCode: "US",
        priceAmount: "150.00",
        shippingAllowancePercentageBps: 600,
        quantityCap: 2,
        purchaseLimits: {
          maxUnitsPerOrder: 1,
          maxUnitsPerDay: 2,
          maxUnitsPerCustomerAccount: 3,
        },
      }),
    );
    await project(
      marketHandlers,
      event("marketplace.listing.price-updated", "marketplace.listing-listing_1", {
        priceAmount: "145.00",
        shippingAllowancePercentageBps: 650,
      }),
    );
    await project(
      marketHandlers,
      event("marketplace.listing.purchase-limits-updated", "marketplace.listing-listing_1", {
        purchaseLimits: {
          maxUnitsPerOrder: 2,
          maxUnitsPerDay: 4,
          maxUnitsPerCustomerAccount: 6,
        },
      }),
    );
    await project(marketHandlers, event("marketplace.listing.published", "marketplace.listing-listing_1", {}));
    await project(marketHandlers, event("marketplace.listing.paused", "marketplace.listing-listing_1", {}));
    await project(marketHandlers, event("marketplace.listing.published", "marketplace.listing-listing_1", {}));
    await project(
      marketHandlers,
      event("marketplace.offer.submitted", "marketplace.offer-offer_1", {
        offerId: "offer_1",
        buyerAccountId: "buyer_1",
        catalogItemId: "item_1",
        productId: "product_1",
        itemTitle: "Charizard",
        itemSubtitle: "Base Set",
        selectedOptions: [{ dimensionId: "dim_condition", optionId: "opt_nm" }],
        productSummary: "Near Mint Charizard",
        priceAmount: "130.00",
        quantityRequested: 1,
      }),
    );
    await project(
      marketHandlers,
      event("marketplace.offer.accepted", "marketplace.offer-offer_1", {
        offerId: "offer_1",
        sellerAccountId: "acc_seller",
        acceptedAt: "2026-06-12T13:01:00.000Z",
      }),
    );
    await project(
      marketHandlers,
      event("marketplace.review.submitted", "marketplace.review-review_1", {
        reviewId: "review_1",
        authorAccountId: "buyer_1",
        subjectAccountId: "acc_seller",
        authorRole: "buyer",
        rating: 5,
        feedback: "Packed well.",
        submittedAt: "2026-06-12T13:02:00.000Z",
      }),
    );
    await project(
      marketHandlers,
      event("marketplace.review.updated", "marketplace.review-review_1", {
        reviewId: "review_1",
        rating: 4,
        feedback: "Packed well after update.",
        updatedAt: "2026-06-12T13:03:00.000Z",
      }),
    );
    await project(
      marketHandlers,
      event("marketplace.review.withdrawn", "marketplace.review-review_1", {
        reviewId: "review_1",
        withdrawnAt: "2026-06-12T13:04:00.000Z",
      }),
    );

    const snapshot = await readDiscoveryProjectionSnapshot(pool);

    // Row-identity proof: these expected rows are hand-computed from the pre-toolkit handlers' SQL for this event stream.
    expect(snapshot).toEqual(
      JSON.parse(`{
  "productAlertPages": [
    {
      "alert_id": "alert_1",
      "account_id": "buyer_1",
      "market_side": "listing",
      "catalog_catalog_item_id": "item_1",
      "product_id": "product_1",
      "selected_options": [
        {
          "optionId": "opt_nm",
          "dimensionId": "dim_condition"
        }
      ],
      "product_summary": "Near Mint Charizard",
      "threshold_amount": "125.00",
      "threshold_currency_code": null,
      "status": "deleted",
      "created_at": "2026-06-12T12:32:00.000Z",
      "updated_at": "2026-06-12T12:35:00.000Z"
    }
  ],
  "categorySources": [
    {
      "category_id": "cat_child",
      "key": "featured-singles",
      "slug": "featured-singles-cat-child-1xgxzwe",
      "name": "Featured Singles",
      "description": "Featured single cards",
      "status": "active",
      "parent_category_id": "cat_parent",
      "display_order": 3,
      "updated_at": "2026-06-12T12:05:00.000Z"
    },
    {
      "category_id": "cat_parent",
      "key": "pokemon",
      "slug": "pokemon-cat-parent-1gy3ipk",
      "name": "Pokemon",
      "description": "Pokemon cards",
      "status": "active",
      "parent_category_id": null,
      "display_order": 1,
      "updated_at": "2026-06-12T12:04:00.000Z"
    }
  ],
  "categoryItemSources": [
    {
      "catalog_item_id": "item_1",
      "category_ids": [
        "cat_child",
        "cat_child"
      ],
      "status": "active",
      "updated_at": "2026-06-12T12:11:00.000Z"
    }
  ],
  "categories": [
    {
      "category_id": "cat_child",
      "key": "featured-singles",
      "slug": "featured-singles-cat-child-1xgxzwe",
      "name": "Featured Singles",
      "description": "Featured single cards",
      "status": "active",
      "parent_category_id": "cat_parent",
      "parent_category": {
        "name": "Pokemon",
        "categoryId": "cat_parent"
      },
      "display_order": 3,
      "item_count": 1,
      "updated_at": "2026-06-12T12:05:00.000Z"
    },
    {
      "category_id": "cat_parent",
      "key": "pokemon",
      "slug": "pokemon-cat-parent-1gy3ipk",
      "name": "Pokemon",
      "description": "Pokemon cards",
      "status": "active",
      "parent_category_id": null,
      "parent_category": null,
      "display_order": 1,
      "item_count": 0,
      "updated_at": "2026-06-12T12:04:00.000Z"
    }
  ],
  "searchCatalogItems": [
    {
      "catalog_item_id": "item_1",
      "slug": "charizard-base-set-item-1-1i58wji",
      "resolved_aliases": {},
      "language_code": "en",
      "title_i18n": {
        "values": {
          "en": "Charizard"
        },
        "defaultLocale": "en"
      },
      "title": "Charizard",
      "subtitle_i18n": {
        "values": {
          "en": "Base Set"
        },
        "defaultLocale": "en"
      },
      "subtitle": "Base Set",
      "display_badges": [],
      "description_i18n": {
        "values": {
          "en": "Revised description"
        },
        "defaultLocale": "en"
      },
      "description": "Revised description",
      "blueprint_id": "bp_card",
      "status": "active",
      "field_values": [
        {
          "value": {
            "referenceId": "ref_charizard"
          },
          "fieldId": "fld_character"
        }
      ],
      "category_ids": [
        "cat_child"
      ],
      "tags": [
        "fire",
        "holo"
      ],
      "image_urls": [
        "https://assets.example/item_1/front.jpg"
      ],
      "product_asset_sets": [
        {
          "variants": [
            {
              "role": "catalog-detail",
              "width": 960,
              "height": 1344,
              "publicUrl": "https://assets.example/item_1/detail.webp"
            }
          ]
        }
      ],
      "image_fallback": null,
      "updated_at": "2026-06-12T12:31:00.000Z"
    }
  ],
  "searchBlueprints": [
    {
      "blueprint_id": "bp_card",
      "name": "Pokemon Card",
      "updated_at": "2026-06-12T12:13:00.000Z"
    }
  ],
  "searchBlueprintDimensions": [
    {
      "blueprint_id": "bp_card",
      "dimension_id": "dim_condition",
      "required": true,
      "allowed_option_ids": [
        "opt_nm"
      ],
      "applies_when": [],
      "display_order": 0,
      "updated_at": "2026-06-12T12:18:00.000Z"
    }
  ],
  "searchFields": [
    {
      "field_id": "fld_character",
      "key": "",
      "name": "Character",
      "value_type": "reference",
      "filterable": true,
      "searchable": true,
      "sortable": false,
      "updated_at": "2026-06-12T12:21:00.000Z"
    }
  ],
  "searchReferenceRecords": [
    {
      "reference_record_id": "ref_charizard",
      "type_key": "pokemon",
      "key": "charizard",
      "slug": "",
      "name": "Charizard",
      "attributes": {
        "number": "4/102"
      },
      "relationships": [],
      "status": "active",
      "updated_at": "2026-06-12T12:23:00.000Z"
    }
  ],
  "searchDimensions": [
    {
      "dimension_id": "dim_condition",
      "name": "Condition",
      "value_kind": "ordered",
      "updated_at": "2026-06-12T12:14:00.000Z"
    }
  ],
  "searchDimensionOptions": [
    {
      "option_id": "opt_nm",
      "dimension_id": "dim_condition",
      "code": "near_mint_plus",
      "label": "Near Mint+",
      "display_order": 0,
      "numeric_value": "9.5",
      "status": "active",
      "applies_when": [],
      "updated_at": "2026-06-12T12:17:00.000Z"
    }
  ],
  "searchItems": [
    {
      "catalog_item_id": "item_1",
      "slug": "charizard-base-set-item-1-1i58wji",
      "language_code": "en",
      "title_i18n": {
        "values": {
          "en": "Charizard"
        },
        "defaultLocale": "en"
      },
      "title": "Charizard",
      "subtitle_i18n": {
        "values": {
          "en": "Base Set"
        },
        "defaultLocale": "en"
      },
      "subtitle": "Base Set",
      "display_badges": [],
      "description_i18n": {
        "values": {
          "en": "Revised description"
        },
        "defaultLocale": "en"
      },
      "description": "Revised description",
      "blueprint_id": "bp_card",
      "blueprint_name": "Pokemon Card",
      "status": "active",
      "category_names": [
        "Featured Singles"
      ],
      "category_slugs": [
        "featured-singles-cat-child-1xgxzwe"
      ],
      "tags": [
        "fire",
        "holo"
      ],
      "field_values_text": "Charizard charizard pokemon number 4/102",
      "field_filter_values": [
        {
          "label": "Character",
          "value": "ref_charizard",
          "fieldId": "fld_character",
          "sortKind": null,
          "sortValue": null,
          "valueType": "reference",
          "valueLabel": "Charizard"
        }
      ],
      "reference_filter_values": [
        {
          "label": "Pokemon",
          "typeKey": "pokemon",
          "sortKind": null,
          "sortValue": null,
          "referenceId": "ref_charizard",
          "referenceLabel": "Charizard"
        }
      ],
      "dimension_filter_values": [
        {
          "label": "Condition",
          "optionId": "opt_nm",
          "valueKind": "ordered",
          "dimensionId": "dim_condition",
          "optionLabel": "Near Mint+",
          "displayOrder": 0,
          "numericValue": 9.5
        }
      ],
      "image_urls": [
        "https://assets.example/item_1/front.jpg"
      ],
      "product_asset_sets": [
        {
          "variants": [
            {
              "role": "catalog-detail",
              "width": 960,
              "height": 1344,
              "publicUrl": "https://assets.example/item_1/detail.webp"
            }
          ]
        }
      ],
      "image_fallback": null,
      "updated_at": "2026-06-12T12:31:00.000Z"
    }
  ],
  "itemDetailCatalogItems": [
    {
      "catalog_item_id": "item_1",
      "slug": "charizard-base-set-item-1-1i58wji",
      "language_code": "en",
      "title_i18n": {
        "values": {
          "en": "Charizard"
        },
        "defaultLocale": "en"
      },
      "title": "Charizard",
      "subtitle_i18n": {
        "values": {
          "en": "Base Set"
        },
        "defaultLocale": "en"
      },
      "subtitle": "Base Set",
      "display_badges": [],
      "description_i18n": {
        "values": {
          "en": "Revised description"
        },
        "defaultLocale": "en"
      },
      "description": "Revised description",
      "blueprint_id": "bp_card",
      "status": "active",
      "field_values": [
        {
          "value": {
            "referenceId": "ref_charizard"
          },
          "fieldId": "fld_character"
        }
      ],
      "category_ids": [
        "cat_child"
      ],
      "tags": [
        "fire",
        "holo"
      ],
      "image_urls": [
        "https://assets.example/item_1/front.jpg"
      ],
      "product_asset_sets": [
        {
          "variants": [
            {
              "role": "catalog-detail",
              "width": 960,
              "height": 1344,
              "publicUrl": "https://assets.example/item_1/detail.webp"
            }
          ]
        }
      ],
      "image_fallback": null,
      "updated_at": "2026-06-12T12:31:00.000Z"
    }
  ],
  "itemDetailBlueprints": [
    {
      "blueprint_id": "bp_card",
      "name": "Pokemon Card",
      "dimension_rules": [
        {
          "required": true,
          "appliesWhen": [],
          "dimensionId": "dim_condition",
          "allowedOptionIds": [
            "opt_nm"
          ]
        }
      ],
      "canonical_dimension_order": [
        "dim_condition"
      ],
      "updated_at": "2026-06-12T12:19:00.000Z"
    }
  ],
  "itemDetailCategories": [
    {
      "category_id": "cat_child",
      "slug": "featured-singles-cat-child-1xgxzwe",
      "name": "Featured Singles",
      "updated_at": "2026-06-12T12:03:00.000Z"
    },
    {
      "category_id": "cat_parent",
      "slug": "pokemon-cat-parent-1gy3ipk",
      "name": "Pokemon",
      "updated_at": "2026-06-12T12:01:00.000Z"
    }
  ],
  "itemDetailFields": [
    {
      "field_id": "fld_character",
      "name": "Character",
      "updated_at": "2026-06-12T12:21:00.000Z"
    }
  ],
  "itemDetailReferenceRecords": [
    {
      "reference_record_id": "ref_charizard",
      "type_key": "pokemon",
      "key": "charizard",
      "name": "Charizard",
      "attributes": {
        "number": "4/102"
      },
      "relationships": [],
      "status": "active",
      "updated_at": "2026-06-12T12:23:00.000Z"
    }
  ],
  "itemDetailDimensions": [
    {
      "dimension_id": "dim_condition",
      "name": "Condition",
      "value_kind": "ordered",
      "updated_at": "2026-06-12T12:14:00.000Z"
    }
  ],
  "itemDetailDimensionOptions": [
    {
      "option_id": "opt_nm",
      "dimension_id": "dim_condition",
      "code": "near_mint_plus",
      "label_i18n": {
        "values": {
          "en": "Near Mint+"
        },
        "defaultLocale": "en"
      },
      "label": "Near Mint+",
      "display_order": 0,
      "numeric_value": "9.5",
      "applies_when": [],
      "updated_at": "2026-06-12T12:17:00.000Z"
    }
  ],
  "itemDetailPages": [
    {
      "catalog_item_id": "item_1",
      "slug": "charizard-base-set-item-1-1i58wji",
      "language_code": "en",
      "title_i18n": {
        "values": {
          "en": "Charizard"
        },
        "defaultLocale": "en"
      },
      "title": "Charizard",
      "subtitle_i18n": {
        "values": {
          "en": "Base Set"
        },
        "defaultLocale": "en"
      },
      "subtitle": "Base Set",
      "display_badges": [],
      "description_i18n": {
        "values": {
          "en": "Revised description"
        },
        "defaultLocale": "en"
      },
      "description": "Revised description",
      "blueprint_id": "bp_card",
      "blueprint": {
        "name": "Pokemon Card",
        "blueprintId": "bp_card"
      },
      "status": "active",
      "field_values": [
        {
          "value": {
            "referenceId": "ref_charizard"
          },
          "fieldId": "fld_character",
          "fieldName": "Character",
          "reference": {
            "key": "charizard",
            "name": "Charizard",
            "status": "active",
            "typeKey": "pokemon",
            "attributes": {
              "number": "4/102"
            },
            "referenceId": "ref_charizard",
            "relationships": []
          }
        }
      ],
      "categories": [
        {
          "name": "Featured Singles",
          "slug": "featured-singles-cat-child-1xgxzwe",
          "categoryId": "cat_child"
        }
      ],
      "tags": [
        "fire",
        "holo"
      ],
      "image_urls": [
        "https://assets.example/item_1/front.jpg"
      ],
      "product_asset_sets": [
        {
          "variants": [
            {
              "role": "catalog-detail",
              "width": 960,
              "height": 1344,
              "publicUrl": "https://assets.example/item_1/detail.webp"
            }
          ]
        }
      ],
      "image_fallback": null,
      "product_schema": {
        "dimensions": [
          {
            "required": true,
            "valueKind": "ordered",
            "appliesWhen": [],
            "dimensionId": "dim_condition",
            "dimensionName": "Condition",
            "allowedOptions": [
              {
                "code": "near_mint_plus",
                "label": "Near Mint+",
                "optionId": "opt_nm",
                "label_i18n": {
                  "values": {
                    "en": "Near Mint+"
                  },
                  "defaultLocale": "en"
                },
                "displayOrder": 0,
                "numericValue": 9.5
              }
            ]
          }
        ],
        "canonicalDimensionOrder": [
          {
            "dimensionId": "dim_condition",
            "dimensionName": "Condition"
          }
        ]
      },
      "updated_at": "2026-06-12T12:31:00.000Z"
    }
  ],
  "marketAccounts": [
    {
      "account_id": "acc_seller",
      "seller_slug": "seller-uno-acc-seller-1g1h3n4",
      "seller_display_name": "Seller Uno",
      "status": "active",
      "status_stream_version": 39,
      "updated_at": "2026-06-12T13:04:00.000Z",
      "seller_listing_availability_status": "available",
      "seller_listing_availability_reason_category": null,
      "seller_listing_available_again_on": null,
      "seller_available_again_at": null,
      "seller_at_capacity": false,
      "seller_at_capacity_changed_at": null,
      "average_rating_as_seller": null,
      "review_count_as_seller": 0,
      "rating_count_as_seller": 0,
      "rating_1_count_as_seller": 0,
      "rating_2_count_as_seller": 0,
      "rating_3_count_as_seller": 0,
      "rating_4_count_as_seller": 0,
      "rating_5_count_as_seller": 0,
      "average_rating_as_buyer": null,
      "review_count_as_buyer": 0,
      "rating_count_as_buyer": 0,
      "rating_1_count_as_buyer": 0,
      "rating_2_count_as_buyer": 0,
      "rating_3_count_as_buyer": 0,
      "rating_4_count_as_buyer": 0,
      "rating_5_count_as_buyer": 0,
      "reputation_updated_at": "2026-06-12T13:04:00.000Z",
      "created_at": "2026-06-12T12:36:00.000Z",
      "badges": [],
      "founder_number": null
    }
  ],
  "marketListings": [
    {
      "listing_id": "listing_1",
      "listing_slug": "charizard-base-set-near-mint-charizard-listing-1-1b58ckj",
      "product_slug": "charizard-base-set-near-mint-charizard-product-1-h4keug",
      "account_id": "acc_seller",
      "inventory_item_id": "inv_1",
      "catalog_catalog_item_id": "item_1",
      "product_id": "product_1",
      "item_title": "Charizard",
      "item_subtitle": "Base Set",
      "selected_options": [
        {
          "optionId": "opt_nm",
          "dimensionId": "dim_condition"
        }
      ],
      "product_summary": "Near Mint Charizard",
      "storage_location_name": "Vault A",
      "ship_from_code": "US",
      "price_amount": "145.00",
      "price_currency_code": null,
      "listing_stream_version": 43,
      "shipping_allowance_percentage_bps": 650,
      "quantity_cap": 2,
      "max_units_per_order": 2,
      "max_units_per_day": 4,
      "max_units_per_customer_account": 6,
      "status": "active",
      "active_held_quantity": null,
      "graded_card": null,
      "product_measure_snapshot": null,
      "supply_total_quantity": null,
      "created_at": "2026-06-12T12:42:00.000Z",
      "updated_at": "2026-06-12T12:47:00.000Z"
    }
  ],
  "offerDemandMatches": [
    {
      "offer_id": "offer_1",
      "buyer_account_id": "buyer_1",
      "catalog_catalog_item_id": "item_1",
      "product_id": "product_1",
      "item_title": "Charizard",
      "item_subtitle": "Base Set",
      "selected_options": [
        {
          "optionId": "opt_nm",
          "dimensionId": "dim_condition"
        }
      ],
      "product_summary": "Near Mint Charizard",
      "price_amount": "130.00",
      "price_currency_code": null,
      "offer_stream_version": 49,
      "quantity_requested": 1,
      "status": "accepted",
      "accepted_seller_account_id": "acc_seller",
      "accepted_at": "2026-06-12T13:01:00.000Z",
      "created_at": "2026-06-12T12:48:00.000Z",
      "updated_at": "2026-06-12T13:01:00.000Z"
    }
  ],
  "marketAccountReviews": [
    {
      "review_id": "review_1",
      "order_id": null,
      "author_account_id": "buyer_1",
      "subject_account_id": "acc_seller",
      "author_role": "buyer",
      "rating": 4,
      "feedback": "Packed well after update.",
      "status": "withdrawn",
      "submitted_at": "2026-06-12T13:02:00.000Z",
      "updated_at": "2026-06-12T13:04:00.000Z",
      "revealed_at": null,
      "feedback_redacted_at": null,
      "held": false,
      "scoring_disposition": "included",
      "scoring_reason_code": "normal-completion",
      "scoring_policy_version": "resolution-aware-v1",
      "scoring_source_fact_versions": [],
      "scoring_operational_signal": null,
      "last_scoring_stream_version": "0",
      "reply_id": null,
      "reply_feedback": null,
      "reply_status": null,
      "reply_submitted_at": null,
      "reply_withdrawn_at": null
    }
  ]
}`),
    );
  });

  // m87 badge facts, m108 #4271: discovery's own local mirror of Identity's
  // badge-assigned/-removed events, the same add/remove-one-value-from-a-jsonb-array
  // idiom marketplace's marketplace_account_pages.badges already uses.
  it("mirrors account badge-assigned and badge-removed events into a deduplicated jsonb array", async () => {
    const marketHandlers = buildDiscoveryMarketProjectionHandlers(pool);

    await project(
      marketHandlers,
      event("identity.account.created", "identity.account-acc_badged", {
        accountId: "acc_badged",
        displayName: "Badged Seller",
      }),
    );

    const beforeBadges = await pool.query<{ badges: unknown }>(
      `SELECT badges FROM discovery_market_accounts WHERE account_id = $1`,
      ["acc_badged"],
    );
    expect(beforeBadges.rows[0]?.badges).toEqual([]);

    await project(
      marketHandlers,
      event("identity.account.badge-assigned", "identity.account-acc_badged", { badgeKey: "trusted-seller" }),
    );
    // Re-assigning the same badge (e.g. a replayed or redelivered event) must
    // not duplicate the array entry.
    await project(
      marketHandlers,
      event("identity.account.badge-assigned", "identity.account-acc_badged", { badgeKey: "trusted-seller" }),
    );

    const afterAssign = await pool.query<{ badges: unknown }>(
      `SELECT badges FROM discovery_market_accounts WHERE account_id = $1`,
      ["acc_badged"],
    );
    expect(afterAssign.rows[0]?.badges).toEqual(["trusted-seller"]);

    await project(
      marketHandlers,
      event("identity.account.badge-removed", "identity.account-acc_badged", { badgeKey: "trusted-seller" }),
    );

    const afterRemove = await pool.query<{ badges: unknown }>(
      `SELECT badges FROM discovery_market_accounts WHERE account_id = $1`,
      ["acc_badged"],
    );
    expect(afterRemove.rows[0]?.badges).toEqual([]);
  });

  it("follows an option's applicability on the item page and in search, and changes nothing without it", async () => {
    const handlers = [
      buildDiscoverySearchItemProjectionHandlers(pool),
      buildDiscoveryItemDetailProjectionHandlers(pool),
    ];
    const apply = (type: string, streamId: string, data: TransportEvent["data"]) =>
      projectAll(handlers, event(`catalog.${type}`, `catalog.${streamId}`, data));
    const ten = (change: Record<string, unknown> = {}) => ({
      optionId: "ten",
      code: "10",
      label: text("10"),
      displayOrder: 0,
      numericValue: 10,
      ...change,
    });
    await apply("dimension.created", "dimension-form", { dimensionId: "form", name: text("Form") });
    for (const optionId of ["raw", "slab"]) {
      await apply("dimension.option-added", "dimension-form", { optionId, code: optionId, label: text(optionId) });
    }
    await apply("dimension.created", "dimension-grade", { dimensionId: "grade", name: text("Grade") });
    await apply("dimension.option-added", "dimension-grade", ten());
    await apply("blueprint.created", "blueprint-card", { blueprintId: "card", name: text("Card") });
    await apply("blueprint.dimensions-set", "blueprint-card", {
      dimensionRules: [
        { dimensionId: "form", required: true, allowedOptionIds: ["raw", "slab"], appliesWhen: [] },
        { dimensionId: "grade", required: false, allowedOptionIds: ["ten"], appliesWhen: [] },
      ],
    });
    await apply("blueprint.product-resolution-rules-set", "blueprint-card", {
      canonicalDimensionOrder: ["form", "grade"],
    });
    await apply("catalog-item.created", "item-item_1", { itemId: "item_1", title: text("Charizard") });
    await apply("catalog-item.blueprint-assigned", "item-item_1", { blueprintId: "card" });
    await apply("catalog-item.published", "item-item_1", {});

    // The stored page and search document without the times of their refresh, and what the search page would add.
    const read = async () => {
      const page = await pool.query<{
        row: { product_schema: { dimensions: { allowedOptions: unknown[] }[] } };
      }>("SELECT to_jsonb(page) - 'updated_at' AS row FROM discovery_item_detail_pages AS page");
      const document = await pool.query<Record<string, unknown>>(
        "SELECT to_jsonb(item) - 'updated_at' - 'source_updated_at' AS row FROM discovery_search_items AS item",
      );
      const [raw, slab] = await Promise.all(
        ["raw", "slab"].map((optionId) =>
          previewBulkAddSearchResults(
            pool,
            {
              status: "active",
              dimensionFilters: [
                { dimensionId: "form", optionId },
                { dimensionId: "grade", optionId: "ten" },
              ],
            },
            { expansions: {} },
          ),
        ),
      );
      return { page: page.rows, document: document.rows, raw, slab };
    };
    const offered = (state: Awaited<ReturnType<typeof read>>) =>
      state.page[0]?.row.product_schema.dimensions[1]?.allowedOptions[0];

    const before = await read();
    const plainOption = {
      optionId: "ten",
      code: "10",
      label_i18n: text("10"),
      label: "10",
      displayOrder: 0,
      numericValue: 10,
    };
    expect(offered(before)).toEqual(plainOption);
    expect(before.raw?.lines).toMatchObject([{ product_id: "item_1::form:raw|grade:ten" }]);

    const appliesWhen = [{ dimensionId: "form", optionIds: ["slab"] }];
    await apply("dimension.option-revised", "dimension-grade", ten({ appliesWhen }));
    const guarded = await read();
    expect(offered(guarded)).toEqual({ ...plainOption, appliesWhen });
    expect(guarded.raw).toMatchObject({
      lines: [],
      skippedItems: [{ reason: "invalid-product-selection", message: "Grade does not match this item." }],
    });
    expect(guarded.slab).toEqual(before.slab);

    // A revision that does not name the clauses keeps them; an empty list clears them.
    await apply("dimension.option-revised", "dimension-grade", ten());
    expect(await read()).toEqual(guarded);
    await apply("dimension.option-revised", "dimension-grade", ten({ appliesWhen: [] }));
    expect(await read()).toEqual(before);
  });

  // Search counts an item once for each element of its field list and each slug of its category
  // list, without checking that the item has not been counted already. That is right only while
  // the projection, the lists' one writer, cannot repeat a field or a category in an item.
  it("lists a field and a category once in an item whatever the events repeat, so search counts each item once", async () => {
    const handlers = [buildDiscoverySearchItemProjectionHandlers(pool)];
    const apply = (type: string, streamId: string, data: TransportEvent["data"]) =>
      projectAll(handlers, event(`catalog.${type}`, `catalog.${streamId}`, data));
    const behavior = { filterable: true, searchable: true, sortable: false };
    const setField = (itemId: string, fieldId: string, value: unknown) =>
      apply("catalog-item.field-value-set", `item-${itemId}`, { fieldId, value } as TransportEvent["data"]);

    for (const [categoryId, name] of [
      ["cat_singles", "Singles"],
      ["cat_promos", "Promos"],
    ] as const) {
      await apply("category.created", `category-${categoryId}`, { categoryId, key: categoryId, name: text(name) });
      await apply("category.published", `category-${categoryId}`, {});
    }
    await apply("field.created", "field-fld_rarity", {
      fieldId: "fld_rarity",
      name: text("Rarity"),
      valueType: "text",
      behavior,
    });
    await apply("field.created", "field-fld_year", {
      fieldId: "fld_year",
      name: text("Year"),
      valueType: "number",
      behavior,
    });
    await apply("field.created", "field-fld_set", {
      fieldId: "fld_set",
      name: text("Set"),
      valueType: "reference",
      behavior,
    });
    await apply("reference-record.created", "reference-record-ref_base", {
      referenceRecordId: "ref_base",
      typeKey: "set",
      key: "base",
      name: text("Base"),
      attributes: {},
      relationships: [],
    });
    await apply("reference-record.published", "reference-record-ref_base", {});
    // Two categories from before categories had slugs: their rows have the blank one.
    await pool.query(
      `INSERT INTO discovery_search_catalog_categories (category_id, slug, name)
       VALUES ('cat_old_sets', '', 'Old sets'), ('cat_old_promos', '', 'Old promos')`,
    );
    for (const itemId of ["item_1", "item_2", "item_3", "item_4"]) {
      await apply("catalog-item.created", `item-${itemId}`, { itemId, title: text(`Card ${itemId}`) });
      await apply("catalog-item.published", `item-${itemId}`, {});
    }

    // The same field set again and again, to the same value and to others, and around a clear.
    await setField("item_1", "fld_rarity", "Rare");
    await setField("item_1", "fld_rarity", "Rare");
    await setField("item_1", "fld_rarity", "Common");
    await setField("item_1", "fld_year", 1999);
    await setField("item_1", "fld_rarity", "Rare");
    await setField("item_1", "fld_set", { referenceId: "ref_base" });
    await setField("item_1", "fld_set", { referenceId: "ref_base" });
    await setField("item_2", "fld_rarity", "Rare");
    await apply("catalog-item.field-value-cleared", "item-item_2", { fieldId: "fld_rarity" });
    await setField("item_2", "fld_rarity", "Rare");
    await setField("item_2", "fld_year", 1999);
    await setField("item_2", "fld_year", 2000);
    await setField("item_3", "fld_rarity", "Common");
    await setField("item_3", "fld_rarity", "Common");
    // A category assigned twice, removed and assigned again; two categories on one item.
    for (const itemId of ["item_1", "item_2", "item_3"]) {
      await apply("catalog-item.category-assigned", `item-${itemId}`, { categoryId: "cat_singles" });
      await apply("catalog-item.category-assigned", `item-${itemId}`, { categoryId: "cat_singles" });
    }
    await apply("catalog-item.category-removed", "item-item_2", { categoryId: "cat_singles" });
    await apply("catalog-item.category-assigned", "item-item_2", { categoryId: "cat_singles" });
    await apply("catalog-item.category-assigned", "item-item_1", { categoryId: "cat_promos" });
    for (const categoryId of ["cat_old_sets", "cat_old_promos"]) {
      await apply("catalog-item.category-assigned", "item-item_3", { categoryId });
      await apply("catalog-item.category-assigned", "item-item_4", { categoryId });
    }
    // A renamed field and category write every document that holds them again.
    await apply("field.configured", "field-fld_rarity", {
      name: text("Rarity"),
      valueType: "text",
      behavior,
    });
    await apply("category.revised", "category-cat_singles", { key: "cat_singles", name: text("Single cards") });

    // A category's slug is its name, its id and a check of both.
    const named = (slug: string) => slug.replace(/-cat-.*$/u, "");
    const listed = await pool.query<{ id: string; fields: string[] | null; slugs: string[] }>(
      `SELECT item.catalog_item_id AS id, item.category_slugs AS slugs,
              (SELECT jsonb_agg(element->>'fieldId' ORDER BY element->>'fieldId')
               FROM jsonb_array_elements(item.field_filter_values) AS held(element)) AS fields
       FROM discovery_search_items AS item
       ORDER BY item.catalog_item_id`,
    );
    expect(listed.rows.map(({ id, fields, slugs }) => [id, fields ?? [], slugs.map(named)])).toEqual([
      ["item_1", ["fld_rarity", "fld_set", "fld_year"], ["single-cards", "promos"]],
      ["item_2", ["fld_rarity", "fld_year"], ["single-cards"]],
      // The blank slug is the one an item can list twice. Search leaves it out of the category counts.
      ["item_3", ["fld_rarity"], ["single-cards", "", ""]],
      ["item_4", [], ["", ""]],
    ]);

    // What search answers, beside a count of the distinct items that hold each value.
    const counted = async (params: Parameters<typeof searchDiscoveryItems>[1]) => {
      const coverage: Record<string, number> = {};
      const recording = {
        query: async (sql: string, values?: readonly unknown[]) => {
          const result = await pool.query<Record<string, unknown>>(sql, values as unknown[]);
          if (sql.includes("'field'::text AS kind")) {
            for (const row of result.rows) coverage[`${String(row.kind)} ${String(row.id)}`] = Number(row.coverage);
          }
          return result;
        },
      } as PgQueryable;
      const page = await searchDiscoveryItems(
        recording,
        { ...params, limit: 50, includeTotal: true },
        { queryVocabulary: queryVocabularyPolicy.defaultValue, loadMarketSummaries: false },
      );
      return {
        total: page.total,
        coverage,
        categories: Object.fromEntries(page.category_counts.map(({ slug, count }) => [named(slug), count])),
        fields: Object.fromEntries(
          page.facets
            .filter((group) => group.kind === "field")
            .map((group) => [group.id, Object.fromEntries(group.values.map(({ id, count }) => [id, count]))]),
        ),
      };
    };
    const distinctItems = async (fieldId: string, where = "TRUE") =>
      Object.fromEntries(
        (
          await pool.query<{ value: string; count: number }>(
            `SELECT element->>'value' AS value, COUNT(DISTINCT item.catalog_item_id)::integer AS count
             FROM discovery_search_items AS item
             CROSS JOIN LATERAL jsonb_array_elements(item.field_filter_values) AS element
             WHERE item.status = 'active' AND element->>'fieldId' = $1 AND ${where}
             GROUP BY 1`,
            [fieldId],
          )
        ).rows.map(({ value, count }) => [value, count]),
      );

    const everything = await counted({});
    expect(everything.total).toBe(4);
    expect(everything.fields).toEqual({
      fld_rarity: await distinctItems("fld_rarity"),
      fld_year: await distinctItems("fld_year"),
    });
    expect(everything.fields).toEqual({ fld_rarity: { rare: 2, common: 1 }, fld_year: { "1999": 1, "2000": 1 } });
    expect(everything.coverage).toMatchObject({ "field fld_rarity": 3, "field fld_year": 2 });
    expect(everything.categories).toEqual({ "single-cards": 3, promos: 1 });

    // With a field selected its values are read by their own statement, and the other field's
    // values and the categories are counted among the selected items only.
    const rare = await counted({ fieldFilters: [{ fieldId: "fld_rarity", value: "rare" }] });
    expect(rare.total).toBe(2);
    expect(rare.fields).toEqual({
      fld_rarity: await distinctItems("fld_rarity"),
      fld_year: await distinctItems(
        "fld_year",
        `item.field_filter_values @> '[{"fieldId": "fld_rarity", "value": "rare"}]'`,
      ),
    });
    expect(rare.fields).toEqual({ fld_rarity: { rare: 2, common: 1 }, fld_year: { "1999": 1, "2000": 1 } });
    expect(rare.categories).toEqual({ "single-cards": 2, promos: 1 });
  });
});

function requireDatabaseBaseUrl(): string {
  if (!databaseBaseUrl) {
    throw new Error("TEST_DATABASE_URL is required for discovery projection row identity tests.");
  }

  return databaseBaseUrl;
}

let nextGlobalPosition = 0;

function event(type: string, streamId: string, data: TransportEvent["data"]): TransportEvent {
  nextGlobalPosition += 1;
  const recordedAt = new Date(Date.UTC(2026, 5, 12, 12, nextGlobalPosition, 0)).toISOString();

  return buildTransportEvent(type, data, {
    id: `evt_${nextGlobalPosition}`,
    streamId,
    streamVersion: nextGlobalPosition,
    globalPosition: String(nextGlobalPosition),
    tenantId: "tnt_test",
    audit: { performedByUserId: "usr_actor", forAccountId: "acc_actor" },
    timing: { occurredAt: recordedAt, recordedAt },
  });
}

async function projectAll(handlers: readonly ProjectorHandlerMap[], projectedEvent: TransportEvent): Promise<void> {
  for (const handlerMap of handlers) {
    await projectIfPresent(handlerMap, projectedEvent);
  }
}

async function project(handlers: ProjectorHandlerMap, projectedEvent: TransportEvent): Promise<void> {
  const handler = handlers[projectedEvent.type];
  if (!handler) {
    throw new Error(`Missing projection handler for ${projectedEvent.type}.`);
  }

  await handler(projectedEvent);
}

async function projectIfPresent(handlers: ProjectorHandlerMap, projectedEvent: TransportEvent): Promise<void> {
  const handler = handlers[projectedEvent.type];
  if (handler) {
    await handler(projectedEvent);
  }
}

function text(value: string) {
  return { defaultLocale: "en", values: { en: value } };
}

async function readDiscoveryProjectionSnapshot(pool: PgTransactionalPool) {
  const [
    productAlertPages,
    categorySources,
    categoryItemSources,
    categories,
    searchCatalogItems,
    searchBlueprints,
    searchBlueprintDimensions,
    searchFields,
    searchReferenceRecords,
    searchDimensions,
    searchDimensionOptions,
    searchItems,
    itemDetailCatalogItems,
    itemDetailBlueprints,
    itemDetailCategories,
    itemDetailFields,
    itemDetailReferenceRecords,
    itemDetailDimensions,
    itemDetailDimensionOptions,
    itemDetailPages,
    marketAccounts,
    marketListings,
    offerDemandMatches,
    marketAccountReviews,
  ] = await Promise.all([
    pool.query(`SELECT * FROM discovery_product_alert_pages ORDER BY alert_id`),
    pool.query(`SELECT * FROM discovery_category_catalog_categories ORDER BY category_id`),
    pool.query(`SELECT * FROM discovery_category_catalog_items ORDER BY catalog_item_id`),
    pool.query(`SELECT * FROM discovery_categories ORDER BY category_id`),
    pool.query(`SELECT * FROM discovery_search_catalog_items ORDER BY catalog_item_id`),
    pool.query(`SELECT * FROM discovery_search_catalog_blueprints ORDER BY blueprint_id`),
    pool.query(`SELECT * FROM discovery_search_catalog_blueprint_dimensions ORDER BY blueprint_id, dimension_id`),
    pool.query(`SELECT * FROM discovery_search_catalog_fields ORDER BY field_id`),
    pool.query(`SELECT * FROM discovery_search_catalog_reference_records ORDER BY reference_record_id`),
    pool.query(`SELECT * FROM discovery_search_catalog_dimensions ORDER BY dimension_id`),
    pool.query(`SELECT * FROM discovery_search_catalog_dimension_options ORDER BY option_id`),
    pool.query(
      `SELECT
         catalog_item_id,
         slug,
         language_code,
         title_i18n,
         title,
         subtitle_i18n,
         subtitle,
         display_badges,
         description_i18n,
         description,
         blueprint_id,
         blueprint_name,
         status,
         category_names,
         category_slugs,
         tags,
         field_values_text,
         field_filter_values,
         reference_filter_values,
         dimension_filter_values,
         image_urls,
         product_asset_sets,
         image_fallback,
         updated_at
       FROM discovery_search_items
       ORDER BY catalog_item_id`,
    ),
    pool.query(`SELECT * FROM discovery_item_detail_catalog_items ORDER BY catalog_item_id`),
    pool.query(`SELECT * FROM discovery_item_detail_catalog_blueprints ORDER BY blueprint_id`),
    pool.query(`SELECT * FROM discovery_item_detail_catalog_categories ORDER BY category_id`),
    pool.query(`SELECT * FROM discovery_item_detail_catalog_fields ORDER BY field_id`),
    pool.query(`SELECT * FROM discovery_item_detail_catalog_reference_records ORDER BY reference_record_id`),
    pool.query(`SELECT * FROM discovery_item_detail_catalog_dimensions ORDER BY dimension_id`),
    pool.query(`SELECT * FROM discovery_item_detail_catalog_dimension_options ORDER BY option_id`),
    pool.query(`SELECT * FROM discovery_item_detail_pages ORDER BY catalog_item_id`),
    pool.query(`SELECT * FROM discovery_market_accounts ORDER BY account_id`),
    pool.query(`SELECT * FROM discovery_market_listings ORDER BY listing_id`),
    pool.query(`SELECT * FROM discovery_offer_demand_matches ORDER BY offer_id`),
    pool.query(`SELECT * FROM discovery_market_account_reviews ORDER BY review_id`),
  ]);

  return normalizeRows({
    productAlertPages: productAlertPages.rows,
    categorySources: categorySources.rows,
    categoryItemSources: categoryItemSources.rows,
    categories: categories.rows,
    searchCatalogItems: searchCatalogItems.rows,
    searchBlueprints: searchBlueprints.rows,
    searchBlueprintDimensions: searchBlueprintDimensions.rows,
    searchFields: searchFields.rows,
    searchReferenceRecords: searchReferenceRecords.rows,
    searchDimensions: searchDimensions.rows,
    searchDimensionOptions: searchDimensionOptions.rows,
    searchItems: searchItems.rows,
    itemDetailCatalogItems: itemDetailCatalogItems.rows,
    itemDetailBlueprints: itemDetailBlueprints.rows,
    itemDetailCategories: itemDetailCategories.rows,
    itemDetailFields: itemDetailFields.rows,
    itemDetailReferenceRecords: itemDetailReferenceRecords.rows,
    itemDetailDimensions: itemDetailDimensions.rows,
    itemDetailDimensionOptions: itemDetailDimensionOptions.rows,
    itemDetailPages: itemDetailPages.rows,
    marketAccounts: marketAccounts.rows,
    marketListings: marketListings.rows,
    offerDemandMatches: offerDemandMatches.rows,
    marketAccountReviews: marketAccountReviews.rows,
  });
}

function normalizeRows<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
