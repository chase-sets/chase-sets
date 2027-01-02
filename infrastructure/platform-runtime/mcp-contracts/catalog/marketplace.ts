import { agentOAuthScopesForPermissions } from "@chase-sets/auth-context";
import { UCP_MCP_PRODUCT_CARDS_RESOURCE_URI } from "@chase-sets/platform-runtime/ucp-contracts";

import {
  type McpJsonSchema,
  type McpJsonSchemaProperty,
  type McpServiceDescriptor,
  arrayProperty,
  booleanProperty,
  guardrails,
  idempotencyKeyProperty,
  integerProperty,
  mutationInput,
  nullableProperty,
  objectSchema,
  publicBoundary,
  readBoundary,
  readTool,
  resource,
  service,
  stringProperty,
  writeTool,
} from "@chase-sets/platform-runtime/mcp-contracts/builders";

const sellerAttentionQueueOutputSchema = objectSchema(
  {
    items: arrayProperty("Seller Desk work ordered by the canonical attention policy. At most the first 100 items.", {
      type: "object",
      description: "One account-owned item that needs seller attention.",
      additionalProperties: true,
      required: ["id", "source", "entity", "severity", "summary", "deepLink", "observedAt"],
      properties: {
        id: stringProperty("Stable attention item identifier used for follow-up actions."),
        source: stringProperty("Owning attention source."),
        entity: stringProperty("Seller entity type."),
        severity: stringProperty("Canonical attention severity.", ["critical", "warning", "info"]),
        summary: {
          type: "object",
          description: "Transport-neutral summary code and interpolation data.",
          additionalProperties: false,
          required: ["code", "params"],
          properties: {
            code: stringProperty("Stable summary code."),
            params: {
              type: "object",
              description: "Summary interpolation and follow-up data.",
              additionalProperties: true,
            },
          },
        },
        deepLink: {
          type: "object",
          description: "Canonical Seller Desk destination for the item.",
          additionalProperties: false,
          required: ["surface", "href"],
          properties: {
            surface: stringProperty("Seller Desk surface identifier."),
            href: stringProperty("Account surface deep link."),
          },
        },
        observedAt: stringProperty("Time the work first needed attention."),
      },
    }),
    rollup: {
      type: "object",
      description:
        "Counts of the work that could be read, including items past the first 100. An unavailable source counts as 0.",
      additionalProperties: true,
      required: ["total", "bySeverity", "bySource"],
      properties: {
        total: integerProperty("Total attention item count."),
        bySeverity: { type: "object", description: "Counts by severity.", additionalProperties: true },
        bySource: { type: "object", description: "Counts by attention source.", additionalProperties: true },
      },
    },
    sources: arrayProperty("Per-source availability and item counts.", {
      type: "object",
      description: "Health of one attention source.",
      additionalProperties: true,
      required: ["id", "status", "itemCount"],
      properties: {
        id: stringProperty("Attention source identifier."),
        status: stringProperty("Source availability.", ["available", "unavailable"]),
        itemCount: integerProperty("Items the source has."),
        reason: stringProperty("Why the source is unavailable."),
        reasonCode: stringProperty(
          "Present when the source is unavailable: the caller has no permission to view it, or reading it failed and can be tried again.",
          ["permission-required", "read-failed"],
        ),
      },
    }),
    degraded: booleanProperty("Whether any attention source was unavailable."),
  },
  ["items", "rollup", "sources", "degraded"],
);

const unlistedStockTallyProperty = (description: string): McpJsonSchemaProperty => ({
  type: "object",
  description,
  additionalProperties: false,
  required: ["items", "units"],
  properties: {
    items: integerProperty("Different items in stock."),
    units: integerProperty("Units of them."),
  },
});

const unlistedStockViews = ["ready", "needs-price", "left-out", "cannot-list", "listed", "not-listed"] as const;

const unlistedStockReviewProperties: McpJsonSchema["properties"] = {
  unlisted: unlistedStockTallyProperty("Stock with units left to sell and no Listing."),
  review: nullableProperty({
    type: "object",
    description: "The seller's current review, or null when none was started.",
    additionalProperties: false,
    required: ["status", "revision", "pricedAt", "pricesExpired", "views", "askingTotals"],
    properties: {
      status: stringProperty("Where the review stands. Only a ready review takes prices or a confirmation.", [
        "pricing",
        "ready",
        "listing",
        "completed",
      ]),
      revision: integerProperty("Send this back with prices and with the confirmation."),
      pricedAt: nullableProperty({ type: "string", description: "When every price was worked out." }),
      pricesExpired: booleanProperty("Whether the prices are more than a day old and have to be worked out again."),
      views: {
        type: "object",
        description: "How many items are in each view.",
        additionalProperties: false,
        required: unlistedStockViews,
        properties: Object.fromEntries(
          unlistedStockViews.map((view) => [view, unlistedStockTallyProperty(`Stock in the ${view} view.`)]),
        ),
      },
      askingTotals: arrayProperty("What the ready items ask for in total, by currency.", {
        type: "object",
        description: "One currency's total.",
        additionalProperties: false,
        required: ["amount", "currencyCode"],
        properties: {
          amount: stringProperty("Decimal amount."),
          currencyCode: stringProperty("Three-letter ISO-4217 currency code."),
        },
      }),
    },
  }),
};

const unlistedStockReviewOutputSchema = objectSchema(unlistedStockReviewProperties, ["unlisted", "review"]);

const unlistedStockReviewPageOutputSchema = objectSchema(
  {
    ...unlistedStockReviewProperties,
    view: stringProperty("The view the items came from.", unlistedStockViews),
    items: arrayProperty("One page of the view.", {
      type: "object",
      description: "One item in stock.",
      additionalProperties: false,
      required: [
        "inventoryItemId",
        "quantity",
        "priceAmount",
        "priceCurrencyCode",
        "priceBasis",
        "reason",
        "listingId",
      ],
      properties: {
        inventoryItemId: stringProperty("Inventory item identifier."),
        title: nullableProperty({ type: "string", description: "Item title." }),
        subtitle: nullableProperty({ type: "string", description: "Item subtitle." }),
        productSummary: nullableProperty({ type: "string", description: "Condition, printing and other options." }),
        quantity: integerProperty("Units left to sell when the review was priced."),
        priceAmount: nullableProperty({ type: "string", description: "Unit price in decimal currency format." }),
        priceCurrencyCode: nullableProperty({ type: "string", description: "Three-letter ISO-4217 currency code." }),
        priceBasis: nullableProperty({
          type: "string",
          description: "Where the price came from: rules, market or seller.",
        }),
        reason: nullableProperty({ type: "string", description: "Why the item has no price or was not listed." }),
        listingId: nullableProperty({ type: "string", description: "The Listing made for the item." }),
      },
    }),
  },
  ["unlisted", "review", "view", "items"],
);

const listingPurchaseLimitsInputProperty: McpJsonSchemaProperty = {
  type: "object",
  description: "Optional per-listing purchase limits.",
  additionalProperties: false,
  properties: {
    maxUnitsPerOrder: integerProperty("Maximum units per order."),
    maxUnitsPerDay: integerProperty("Maximum units per day."),
    maxUnitsPerCustomerAccount: integerProperty("Maximum units per customer account."),
  },
};

const marketplaceListingReceiptOutputSchema = objectSchema(
  {
    accountId: stringProperty("Authenticated account scope."),
    id: stringProperty("Listing identifier."),
    listingId: stringProperty("Listing identifier."),
    version: integerProperty("Committed listing stream version."),
    status: stringProperty("Lifecycle write result."),
    resourceUri: stringProperty("MCP resource URI for the listing."),
    inventoryItemId: stringProperty("Inventory item used to create the listing."),
    feeQuoteFingerprint: stringProperty("Marketplace sales-fee quote fingerprint."),
  },
  ["accountId", "id", "listingId", "version", "status", "resourceUri"],
);

const marketplaceSelectedOptionInputProperty: McpJsonSchemaProperty = {
  type: "object",
  description: "Selected product option.",
  additionalProperties: false,
  required: ["dimensionId", "optionId"],
  properties: {
    dimensionId: stringProperty("Product option dimension identifier."),
    optionId: stringProperty("Selected option identifier."),
  },
};

const marketplaceShippingDestinationInputProperty: McpJsonSchemaProperty = {
  type: "object",
  description: "Buyer shipping destination snapshot required to submit an offer.",
  additionalProperties: false,
  required: ["name", "line1", "city", "state", "postalCode", "country"],
  properties: {
    name: stringProperty("Recipient name."),
    company: stringProperty("Optional company."),
    line1: stringProperty("Street address line 1."),
    line2: stringProperty("Optional street address line 2."),
    city: stringProperty("City."),
    state: stringProperty("State or region."),
    postalCode: stringProperty("Postal code."),
    country: stringProperty("Country code."),
    phone: stringProperty("Optional recipient phone."),
    email: stringProperty("Optional recipient email."),
  },
};

const marketplaceSubmitOfferInputSchema = objectSchema(
  {
    attemptId: stringProperty("Opaque Marketplace attempt id (22-128 base64url characters), retained across retries."),
    requestHash: stringProperty("SHA-256 of the canonical Marketplace command, excluding rail and actor identity."),
    accountId: stringProperty("Authenticated buyer account scope."),
    catalogItemId: stringProperty("Catalog item identifier."),
    productId: stringProperty("Product identifier derived from selected options."),
    itemTitle: stringProperty("Item title snapshot."),
    itemSubtitle: stringProperty("Optional item subtitle snapshot."),
    selectedOptions: arrayProperty("Selected product options.", marketplaceSelectedOptionInputProperty),
    productSummary: stringProperty("Optional product summary snapshot."),
    shippingDestinationSnapshot: marketplaceShippingDestinationInputProperty,
    priceAmount: stringProperty("Offer unit price in decimal currency format."),
    priceCurrencyCode: stringProperty("Buyer-authored three-letter ISO-4217 Offer price currency code."),
    quantityRequested: integerProperty("Quantity requested by the buyer."),
    offerIdOverride: stringProperty("Optional deterministic offer id for idempotent handoffs."),
    idempotencyKey: idempotencyKeyProperty(),
    confirmationText: stringProperty("Exact user or policy confirmation text."),
    dryRun: booleanProperty("Validate the action without committing it."),
  },
  [
    "attemptId",
    "requestHash",
    "accountId",
    "catalogItemId",
    "productId",
    "itemTitle",
    "shippingDestinationSnapshot",
    "priceAmount",
    "priceCurrencyCode",
    "quantityRequested",
    "idempotencyKey",
    "confirmationText",
  ],
);

const marketplaceOfferReceiptOutputSchema = objectSchema(
  {
    accountId: stringProperty("Authenticated account scope."),
    id: stringProperty("Offer identifier."),
    offerId: stringProperty("Offer identifier."),
    version: integerProperty("Committed offer stream version."),
    status: stringProperty("Lifecycle write result."),
    resourceUri: stringProperty("MCP resource URI for the offer."),
    catalogItemId: stringProperty("Catalog item used to submit the offer."),
    productId: stringProperty("Product targeted by the offer."),
    counteredOfferId: stringProperty("Offer being countered when this receipt came from a counter-offer."),
  },
  ["accountId", "id", "offerId", "version", "status", "resourceUri"],
);

const marketplaceOfferListOutputSchema: McpJsonSchema = {
  type: "object",
  additionalProperties: true,
  required: ["accountId", "side", "items", "total", "count"],
  properties: {
    accountId: stringProperty("Authenticated account scope."),
    side: stringProperty("Offer side.", ["submitted", "matched"]),
    items: arrayProperty("Offer rows visible to the actor.", {
      type: "object",
      description: "Participant-safe offer row.",
      additionalProperties: true,
      required: ["offer_id", "buyer_account_id", "product_id", "price_amount", "quantity_requested", "status"],
      properties: {
        offer_id: stringProperty("Offer identifier."),
        buyer_account_id: stringProperty("Buyer account identifier."),
        product_id: stringProperty("Product identifier."),
        price_amount: stringProperty("Offer unit price."),
        quantity_requested: integerProperty("Requested quantity."),
        status: stringProperty("Offer status."),
      },
    }),
    total: integerProperty("Total visible offer count."),
    count: integerProperty("Returned offer count."),
  },
};

const stringListInputProperty = (description: string): McpJsonSchemaProperty =>
  arrayProperty(description, stringProperty("A normalized selector value."));

const listingEvidencePolicyOptionInputProperty: McpJsonSchemaProperty = {
  type: "object",
  description: "A selected catalog option that must be present.",
  additionalProperties: false,
  required: ["dimensionId", "optionId"],
  properties: {
    dimensionId: stringProperty("Catalog option dimension identifier."),
    optionId: stringProperty("Catalog option identifier."),
  },
};

const listingEvidencePolicySelectorInputProperty: McpJsonSchemaProperty = {
  type: "object",
  description: "Listing fact selectors. Omitted selectors default to an empty list or no constraint.",
  additionalProperties: false,
  properties: {
    catalogItemIds: stringListInputProperty("Catalog item identifiers; omitted or empty matches every item."),
    productIds: stringListInputProperty("Product identifiers; omitted or empty matches every product."),
    blueprintIds: stringListInputProperty("Blueprint identifiers; omitted or empty matches every blueprint."),
    categoryIds: stringListInputProperty("Category identifiers; omitted or empty matches any category."),
    options: arrayProperty("Required selected catalog options.", listingEvidencePolicyOptionInputProperty),
    gradedItem: booleanProperty("Whether the listing must be graded; omitted means either."),
    priceBand: {
      type: "object",
      description: "Optional non-negative decimal price interval; maximum is exclusive.",
      additionalProperties: false,
      properties: {
        minimumAmount: stringProperty("Optional non-negative decimal lower bound; null or empty means unbounded."),
        maximumAmount: stringProperty("Optional non-negative decimal upper bound; null or empty means unbounded."),
      },
    },
    seller: {
      type: "object",
      description: "Optional seller trust selectors.",
      additionalProperties: false,
      properties: {
        minimumReviewCount: integerProperty("Optional whole-number minimum from 0 through 1,000,000."),
        badgeKeys: stringListInputProperty("Accepted seller badge keys."),
        riskLevels: stringListInputProperty("Accepted seller risk levels."),
      },
    },
  },
};

const listingEvidencePolicySlotInputProperty: McpJsonSchemaProperty = {
  type: "object",
  description: "Evidence slot requirement.",
  additionalProperties: false,
  required: ["slotId", "viewKind"],
  properties: {
    slotId: stringProperty("Stable slot identifier (lowercase letters, digits, and hyphens)."),
    viewKind: stringProperty("Evidence view kind (lowercase letters, digits, and hyphens)."),
    minimumWidthPixels: integerProperty("Optional whole-number minimum from 1 through 100,000."),
    minimumHeightPixels: integerProperty("Optional whole-number minimum from 1 through 100,000."),
    maximumAgeHours: integerProperty("Optional whole-number maximum age from 1 through 87,600 hours."),
  },
};

const listingEvidencePolicyOutcomeInputProperty: McpJsonSchemaProperty = {
  type: "object",
  description: "Evidence requirements produced by the rule.",
  additionalProperties: false,
  properties: {
    minimumPhotoCount: integerProperty("Minimum photo count from 0 through 100; omitted defaults to 0."),
    requiredSlots: arrayProperty(
      "Required evidence slots; omitted defaults to an empty list.",
      listingEvidencePolicySlotInputProperty,
    ),
    sellerTrust: {
      type: "object",
      description: "Optional seller trust requirement; a positive review threshold or badge is required.",
      additionalProperties: false,
      properties: {
        satisfaction: stringProperty("Seller satisfaction posture; omitted defaults to any.", ["any"]),
        minimumReviewCount: integerProperty("Whole-number minimum from 0 through 1,000,000."),
        acceptedBadgeKeys: stringListInputProperty("Accepted seller badge keys."),
      },
    },
    buyerAcknowledgment: stringProperty("Buyer acknowledgment posture; omitted defaults to none.", [
      "none",
      "required",
    ]),
    certificateNumber: {
      type: "object",
      description:
        "Optional Certificate Number Format for a graded Listing: digits only, with a count in this range. The rule must select at least one Option.",
      additionalProperties: false,
      properties: {
        minimumDigits: integerProperty("Whole-number minimum digit count from 1 through 32."),
        maximumDigits: integerProperty("Whole-number maximum digit count from 1 through 32, not below the minimum."),
      },
    },
  },
};

const listingEvidencePolicyRuleInputProperty: McpJsonSchemaProperty = {
  type: "object",
  description: "Listing Evidence Policy rule. Priority and selector default from the rule position and empty selector.",
  additionalProperties: false,
  required: ["ruleId", "explanationCode", "outcome"],
  properties: {
    ruleId: stringProperty("Stable rule identifier (lowercase letters, digits, and hyphens)."),
    explanationCode: stringProperty("Stable explanation code (lowercase letters, digits, dots, and hyphens)."),
    priority: integerProperty("Optional rule evaluation priority from 0 through 1,000,000."),
    selector: listingEvidencePolicySelectorInputProperty,
    outcome: listingEvidencePolicyOutcomeInputProperty,
  },
};

const listingEvidencePolicyOverviewOutputSchema: McpJsonSchema = {
  type: "object",
  additionalProperties: true,
  required: ["policyKey", "current", "documents"],
  properties: {
    policyKey: stringProperty("Canonical Listing Evidence Policy key."),
    current: {
      type: "object",
      description: "Currently resolved policy snapshot.",
      additionalProperties: true,
      properties: {},
    },
    documents: arrayProperty("Policy document history summaries.", {
      type: "object",
      description: "Policy document summary.",
      additionalProperties: true,
      properties: {},
    }),
  },
};

const listingEvidencePolicyReceiptSchema = objectSchema(
  {
    policyId: stringProperty("Policy document identifier."),
    documentId: stringProperty("Policy document identifier."),
    version: integerProperty("Committed policy document version."),
    lifecycle: stringProperty("Policy lifecycle."),
  },
  ["version"],
);

const listingEvidencePolicyActivationReceiptSchema = objectSchema(
  {
    policyId: stringProperty("Activated policy document identifier."),
    version: integerProperty("Committed policy document version."),
    policyHash: stringProperty("Canonical hash of the activated policy."),
    scheduled: booleanProperty("Whether activation begins after the current time."),
  },
  ["policyId", "version", "policyHash", "scheduled"],
);

const listingEvidencePolicyValidationOutputSchema = objectSchema(
  {
    documentId: stringProperty("Validated policy document identifier."),
    version: integerProperty("Committed policy document version when valid."),
    valid: booleanProperty("Whether the policy passed semantic validation."),
    diagnostics: arrayProperty("Validation diagnostics.", {
      type: "object",
      description: "One validation diagnostic.",
      additionalProperties: false,
      required: ["code", "path", "message"],
      properties: {
        code: stringProperty("Stable diagnostic code."),
        path: stringProperty("Diagnostic source path."),
        message: stringProperty("Human-readable diagnostic message."),
      },
    }),
    policyHash: stringProperty("Canonical candidate policy hash."),
    semanticDiff: {
      type: "object",
      description: "Rule changes compared with the current policy.",
      additionalProperties: false,
      required: ["addedRuleIds", "removedRuleIds", "changedRuleIds"],
      properties: {
        addedRuleIds: stringListInputProperty("Added rule identifiers."),
        removedRuleIds: stringListInputProperty("Removed rule identifiers."),
        changedRuleIds: stringListInputProperty("Changed rule identifiers."),
      },
    },
    impactPreview: {
      type: "object",
      description: "Complete affected-listing count and bounded sample.",
      additionalProperties: false,
      required: ["impactedListingCount", "sample", "previewHash"],
      properties: {
        impactedListingCount: integerProperty("Total affected listing count."),
        previewHash: stringProperty("Current impact acknowledgment hash."),
        sample: arrayProperty("Bounded affected-listing sample.", {
          type: "object",
          description: "One affected listing.",
          additionalProperties: false,
          required: ["listingId", "beforeMatchedRuleIds", "afterMatchedRuleIds"],
          properties: {
            listingId: stringProperty("Listing identifier."),
            beforeMatchedRuleIds: stringListInputProperty("Previous matching rule identifiers."),
            afterMatchedRuleIds: stringListInputProperty("Candidate matching rule identifiers."),
          },
        }),
      },
    },
  },
  ["documentId", "version", "valid", "diagnostics", "policyHash", "semanticDiff", "impactPreview"],
);

const operatorPolicyBoundary = (permission: string) => ({
  ...readBoundary(permission, "operator"),
  requiredPermissions: [permission],
  requiredScopes: [],
});

export const marketplaceService = {
  ...service(
    "marketplace",
    "Marketplace",
    "bounded-contexts/marketplace",
    "Listings, buyer offers, seller offer matches, and market-facing supply.",
    "listings.view",
    ["listing"],
    {
      packageName: "@chase-sets/marketplace",
    },
  ),
  tools: [
    {
      ...readTool(
        "marketplace",
        "get-seller-attention-queue",
        "Get Seller Attention Queue",
        "Read the seller's attention queue in the Seller Desk's order. Work the caller has no permission to view is left out, and its source is reported as unavailable.",
        "listings.view",
        objectSchema({ accountId: stringProperty("Authenticated seller account scope.") }, ["accountId"]),
        "seller-attention-queue",
        ["Use before seller actions to find the highest-priority work and its follow-up entity data."],
      ),
      availability: "available",
      permissionBoundary: {
        ...readBoundary("listings.view"),
        requiredPermissions: ["inventory.view", "listings.view", "offers.view", "fulfillment.view", "payouts.view"],
        requiredScopes: agentOAuthScopesForPermissions([
          "inventory.view",
          "listings.view",
          "offers.view",
          "fulfillment.view",
          "payouts.view",
        ]),
      },
      outputSchema: sellerAttentionQueueOutputSchema,
    },
    {
      ...readTool(
        "marketplace",
        "get-unlisted-stock-review",
        "Get Unlisted Stock Review",
        "Read how much stock has no Listing, and the seller's review of it with one page of items and their opening prices.",
        "listings.view",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            view: stringProperty("Which items to return. Ready when left out.", unlistedStockViews),
            limit: integerProperty("Maximum items to return, up to 200."),
            offset: integerProperty("Result offset."),
          },
          ["accountId"],
        ),
        "unlisted-stock-review",
        ["Use to show a seller what would go on sale, at what price, before confirming."],
      ),
      availability: "available",
      outputSchema: unlistedStockReviewPageOutputSchema,
    },
    {
      ...writeTool(
        "marketplace",
        "start-unlisted-stock-review",
        "Start Unlisted Stock Review",
        "Work out opening prices for all stock that has no Listing. Nothing goes on sale until the review is confirmed.",
        "listings.manage",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            idempotencyKey: idempotencyKeyProperty(),
            confirmationText: stringProperty("Exact user or policy confirmation text."),
          },
          ["accountId", "idempotencyKey", "confirmationText"],
        ),
        "unlisted-stock-review",
        ["Use when stock has no Listing, then read the review until it is ready."],
      ),
      availability: "available",
      guardrails: guardrails("sensitive", { dryRunSupported: false }),
      outputSchema: unlistedStockReviewOutputSchema,
    },
    {
      ...writeTool(
        "marketplace",
        "set-unlisted-stock-prices",
        "Set Unlisted Stock Prices",
        "Set the seller's own opening prices in a ready review, or leave items out of it.",
        "listings.manage",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            revision: integerProperty("Revision of the review these prices were decided on."),
            prices: arrayProperty("1 to 100 prices, one for each item.", {
              type: "object",
              description: "One item's price.",
              additionalProperties: false,
              required: ["inventoryItemId", "priceAmount"],
              properties: {
                inventoryItemId: stringProperty("Inventory item in the review."),
                priceAmount: nullableProperty({
                  type: "string",
                  description: "Unit price in decimal currency format, or null to leave the item out.",
                }),
              },
            }),
            idempotencyKey: idempotencyKeyProperty(),
            confirmationText: stringProperty("Exact user or policy confirmation text."),
          },
          ["accountId", "revision", "prices", "idempotencyKey", "confirmationText"],
        ),
        "unlisted-stock-review",
        ["Use for items that need a price, or to change one before confirming."],
      ),
      availability: "available",
      guardrails: guardrails("sensitive", { dryRunSupported: false }),
      outputSchema: unlistedStockReviewOutputSchema,
    },
    {
      ...writeTool(
        "marketplace",
        "confirm-unlisted-stock-listings",
        "Confirm Unlisted Stock Listings",
        "Put every ready item in the review on sale at the price shown. Each Listing offers everything in stock.",
        "listings.manage",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            revision: integerProperty("Revision of the review the seller approved."),
            idempotencyKey: idempotencyKeyProperty(),
            confirmationText: stringProperty("Exact user or policy confirmation text."),
          },
          ["accountId", "revision", "idempotencyKey", "confirmationText"],
        ),
        "unlisted-stock-review",
        [
          "Use only after the seller approved this revision's items and prices, then read the review until it completes.",
        ],
      ),
      availability: "available",
      guardrails: guardrails("sensitive", { dryRunSupported: false }),
      outputSchema: unlistedStockReviewOutputSchema,
    },
    {
      ...readTool(
        "marketplace",
        "list-listings",
        "List Listings",
        "List account listings and publication state.",
        "listings.view",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            status: stringProperty("Only listings with this status. Leave it out, or use all, to list every listing.", [
              "draft",
              "active",
              "paused",
              "withdrawn",
              "all",
            ]),
            limit: integerProperty("Maximum listings to return."),
            offset: integerProperty("Result offset."),
          },
          ["accountId"],
        ),
        "listing",
        [
          "Use before listing price or publication changes.",
          "catalog_picture is the catalog's reference picture of the item, never a photo of the seller's item. The seller's own photos are in evidence.",
        ],
      ),
      availability: "available",
    },
    {
      ...readTool(
        "marketplace",
        "get-seller-insights",
        "Get Seller Insights",
        "Read seller availability, listings, fee-lock rows, and sellable supply from current Marketplace read models.",
        "listings.view",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            catalogItemId: stringProperty("Optional Catalog Item filter for supply."),
            limit: integerProperty("Maximum rows to return per section."),
            offset: integerProperty("Result offset."),
          },
          ["accountId"],
        ),
        "seller-insights",
        [
          "Use before repricing, listing maintenance, or seller workflow recommendations.",
          "catalog_picture is the catalog's reference picture of the item, never a photo of the seller's item. The seller's own photos are in evidence.",
        ],
      ),
      availability: "available",
    },
    {
      ...readTool(
        "marketplace",
        "list-offers",
        "List Offers",
        "List submitted offers and offer matches visible to the actor.",
        "offers.view",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            side: stringProperty("Offer side.", ["submitted", "matched"]),
            limit: integerProperty("Maximum offers to return."),
            offset: integerProperty("Result offset."),
            productIds: stringProperty("Optional comma-separated product ids for seller matches."),
            status: stringProperty("Optional offer status filter.", ["submitted"]),
            canFulfill: booleanProperty("When true, return only seller matches with enough active supply."),
          },
          ["accountId"],
        ),
        "offer",
        ["Use before accepting, declining, or revising offers."],
      ),
      availability: "available",
      outputSchema: marketplaceOfferListOutputSchema,
    },
    {
      ...readTool(
        "marketplace",
        "get-reputation-summary",
        "Get Reputation Summary",
        "Read the public review summary currently available for an account.",
        "reputation.view",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            subjectAccountId: stringProperty(
              "Account whose reputation summary should be read (ULID). Alternative to subjectAccountSlug.",
            ),
            subjectAccountSlug: stringProperty(
              "Public seller slug for the account whose reputation summary should be read (from a search result, listing, or order's seller reference). Alternative to subjectAccountId; if both are given, subjectAccountId wins.",
            ),
          },
          ["accountId"],
        ),
        "review-summary",
        ["Use before explaining seller or buyer review history."],
      ),
      availability: "available",
    },
    {
      ...readTool(
        "marketplace",
        "list-reviews",
        "List Reviews",
        "List written, received, or public account reviews from Marketplace review read models.",
        "reputation.view",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            side: stringProperty("Review side.", ["written", "received", "public"]),
            subjectAccountId: stringProperty(
              "Reviewed account for public review reads (ULID). Alternative to subjectAccountSlug.",
            ),
            subjectAccountSlug: stringProperty(
              "Public seller slug for the reviewed account, for public review reads. Alternative to subjectAccountId; if both are given, subjectAccountId wins.",
            ),
            limit: integerProperty("Maximum reviews to return."),
            offset: integerProperty("Result offset."),
          },
          ["accountId"],
        ),
        "review",
        ["Use before review support, reputation explanations, or review-detail reads."],
      ),
      availability: "available",
    },
    {
      ...writeTool(
        "marketplace",
        "submit-offer",
        "Submit Offer",
        "Submit a buyer offer for a specific product, price, quantity, and shipping destination.",
        "offers.manage",
        marketplaceSubmitOfferInputSchema,
        "offer",
        ["Use after resolving the product, selected options, price, quantity, and shipping destination."],
      ),
      availability: "available",
      outputSchema: marketplaceOfferReceiptOutputSchema,
    },
    {
      ...writeTool(
        "marketplace",
        "counter-offer",
        "Counter Offer",
        "Submit a replacement buyer offer that records the offer being countered in the MCP receipt.",
        "offers.manage",
        objectSchema(
          {
            ...marketplaceSubmitOfferInputSchema.properties,
            counteredOfferId: stringProperty("Offer being countered."),
          },
          [...(marketplaceSubmitOfferInputSchema.required ?? []), "counteredOfferId"],
        ),
        "offer",
        ["Use when the buyer wants to answer a prior offer position with a new submitted offer."],
      ),
      availability: "available",
      outputSchema: marketplaceOfferReceiptOutputSchema,
    },
    {
      ...writeTool(
        "marketplace",
        "update-offer-price",
        "Update Offer Price",
        "Replace a submitted buyer Offer price amount and currency as one pair.",
        "offers.manage",
        objectSchema(
          {
            accountId: stringProperty("Authenticated buyer account scope."),
            offerId: stringProperty("Submitted Offer identifier."),
            attemptId: stringProperty("Opaque Marketplace attempt identity retained across retries."),
            requestHash: stringProperty("SHA-256 of the canonical Marketplace command."),
            priceAmount: stringProperty("Offer unit price in decimal currency format."),
            priceCurrencyCode: stringProperty("Buyer-authored three-letter ISO-4217 Offer price currency code."),
            idempotencyKey: idempotencyKeyProperty(),
            confirmationText: stringProperty("Exact user or policy confirmation text."),
          },
          [
            "accountId",
            "offerId",
            "priceAmount",
            "priceCurrencyCode",
            "idempotencyKey",
            "confirmationText",
            "attemptId",
            "requestHash",
          ],
        ),
        "offer",
        ["Use only when the buyer explicitly authorizes both members of a submitted Offer price."],
      ),
      availability: "available",
      outputSchema: marketplaceOfferReceiptOutputSchema,
    },
    {
      ...writeTool(
        "marketplace",
        "create-listing",
        "Create Listing",
        "Create a draft listing from account-owned inventory.",
        "listings.manage",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            inventoryItemId: stringProperty(
              "Account-owned inventory item identifier resolved from Catalog or Inventory natural keys.",
            ),
            priceAmount: stringProperty("Listing unit price in decimal currency format."),
            priceCurrencyCode: stringProperty("Seller-authored three-letter ISO-4217 listing price currency code."),
            quantityCap: integerProperty(
              "Most units to offer. Leave it out to offer everything in stock, including stock added later.",
            ),
            purchaseLimits: listingPurchaseLimitsInputProperty,
            listingIdOverride: stringProperty("Optional deterministic listing id for idempotent handoffs."),
            idempotencyKey: idempotencyKeyProperty(),
            requestHash: stringProperty("SHA-256 of the canonical Marketplace Listing command."),
            confirmationText: stringProperty("Exact user or policy confirmation text."),
            dryRun: booleanProperty("Validate the action without committing it."),
          },
          [
            "accountId",
            "inventoryItemId",
            "priceAmount",
            "priceCurrencyCode",
            "idempotencyKey",
            "requestHash",
            "confirmationText",
          ],
        ),
        "listing",
        ["Use after resolving the seller inventory item and confirming listing price, quantity, and terms."],
      ),
      availability: "available",
      outputSchema: marketplaceListingReceiptOutputSchema,
    },
    {
      ...writeTool(
        "marketplace",
        "update-listing-price",
        "Update Listing Price",
        "Update the seller asking price for an account-owned listing.",
        "listings.manage",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            listingId: stringProperty("Listing to update."),
            priceAmount: stringProperty("New listing unit price in decimal currency format."),
            priceCurrencyCode: stringProperty("Seller-authored three-letter ISO-4217 listing price currency code."),
            feeQuoteFingerprint: stringProperty("Current marketplace sales-fee quote fingerprint."),
            idempotencyKey: idempotencyKeyProperty(),
            requestHash: stringProperty("SHA-256 of the canonical Marketplace Listing command."),
            confirmationText: stringProperty("Exact user or policy confirmation text."),
            dryRun: booleanProperty("Validate the action without committing it."),
          },
          [
            "accountId",
            "listingId",
            "priceAmount",
            "priceCurrencyCode",
            "idempotencyKey",
            "requestHash",
            "confirmationText",
          ],
        ),
        "listing",
        ["Use after reading the listing and confirming the current marketplace terms preview."],
      ),
      availability: "available",
      outputSchema: marketplaceListingReceiptOutputSchema,
    },
    {
      ...writeTool(
        "marketplace",
        "publish-listing",
        "Publish Listing",
        "Publish a listing to buyer discovery.",
        "listings.manage",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            listingId: stringProperty("Listing to publish."),
            feeQuoteFingerprint: stringProperty("Current marketplace sales-fee quote fingerprint."),
            idempotencyKey: idempotencyKeyProperty(),
            requestHash: stringProperty("SHA-256 of the canonical Marketplace Listing command."),
            confirmationText: stringProperty("Exact user or policy confirmation text."),
            dryRun: booleanProperty("Validate the action without committing it."),
          },
          ["accountId", "listingId", "idempotencyKey", "requestHash", "confirmationText"],
        ),
        "listing",
        ["Use after confirming inventory, pricing, photos when required, and commercial terms."],
      ),
      availability: "available",
      outputSchema: marketplaceListingReceiptOutputSchema,
    },
    {
      ...writeTool(
        "marketplace",
        "unpublish-listing",
        "Unpublish Listing",
        "Remove a listing from buyer discovery while keeping it seller-manageable.",
        "listings.manage",
        objectSchema(
          {
            ...mutationInput("listingId", "Listing to unpublish.").properties,
            requestHash: stringProperty("SHA-256 of the canonical Marketplace Listing command."),
          },
          [...(mutationInput("listingId", "Listing to unpublish.").required ?? []), "requestHash"],
        ),
        "listing",
        ["Use when the seller wants to stop buyer discovery without withdrawing the listing permanently."],
      ),
      availability: "available",
      outputSchema: marketplaceListingReceiptOutputSchema,
    },
    {
      ...writeTool(
        "marketplace",
        "accept-offer",
        "Accept Offer",
        "Accept a buyer offer and begin order creation.",
        "offers.manage",
        objectSchema(
          {
            accountId: stringProperty("Authenticated seller account scope."),
            offerId: stringProperty("Offer to accept."),
            listingId: stringProperty("Seller listing whose supply and evidence bind the acceptance."),
            feeQuoteFingerprint: stringProperty("Current marketplace sales-fee quote fingerprint."),
            attemptId: stringProperty(
              "Marketplace attempt identity, consumed as sourceActionKey; never actor authority.",
            ),
            requestHash: stringProperty("SHA-256 of the canonical Marketplace acceptance command."),
            reason: stringProperty("Business reason for the action."),
            idempotencyKey: idempotencyKeyProperty(),
            confirmationText: stringProperty("Exact user or policy confirmation text."),
            dryRun: booleanProperty("Validate the action without committing it."),
          },
          [
            "accountId",
            "offerId",
            "listingId",
            "feeQuoteFingerprint",
            "idempotencyKey",
            "confirmationText",
            "attemptId",
            "requestHash",
          ],
        ),
        "offer",
        ["Use only after confirming price, quantity, seller supply, and commercial terms."],
        "sensitive",
      ),
      availability: "available",
      permissionBoundary: {
        ...readBoundary("offers.manage"),
        requiredPermissions: ["offers.manage", "listings.view"],
      },
      outputSchema: marketplaceOfferReceiptOutputSchema,
    },
    {
      ...writeTool(
        "marketplace",
        "decline-offer",
        "Decline Offer",
        "Hide a seller offer match without ending marketplace-wide buyer demand.",
        "offers.manage",
        objectSchema(
          {
            ...mutationInput("offerId", "Offer match to decline.").properties,
            attemptId: stringProperty("Opaque Marketplace attempt identity retained across retries."),
            requestHash: stringProperty("SHA-256 of the canonical Marketplace decline command."),
          },
          [...(mutationInput("offerId", "Offer match to decline.").required ?? []), "attemptId", "requestHash"],
        ),
        "offer",
        ["Use when the seller does not want this matched offer for their active listing."],
        "sensitive",
      ),
      availability: "available",
      permissionBoundary: {
        ...readBoundary("offers.manage"),
        requiredPermissions: ["offers.manage", "listings.view"],
      },
      outputSchema: marketplaceOfferReceiptOutputSchema,
    },
    {
      ...readTool(
        "marketplace",
        "get-listing-evidence-policy-overview",
        "Get Listing Evidence Policy Overview",
        "Read the current Listing Evidence Policy and its version history for platform administration.",
        "listing-evidence-policy.view",
        objectSchema({}, []),
        "listing-evidence-policy",
        ["Use before validating or activating a Listing Evidence Policy draft."],
        "operator",
      ),
      availability: "available",
      permissionBoundary: operatorPolicyBoundary("listing-evidence-policy.view"),
      outputSchema: listingEvidencePolicyOverviewOutputSchema,
    },
    {
      ...readTool(
        "marketplace",
        "get-listing-evidence-policy-selectors",
        "Get Listing Evidence Policy Selectors",
        "Read the values that Listing Evidence Policy rules can name. Cards and products are listed at most 50 at a time, so either list can be incomplete: hasMoreCatalogItems and hasMoreProducts say so, and search narrows both.",
        "listing-evidence-policy.view",
        objectSchema(
          {
            search: stringProperty(
              "Words to find cards and products by: a card's title, set or number, in any order. Every word has to match.",
            ),
          },
          [],
        ),
        "listing-evidence-policy-selector",
        ["Use before authoring a Listing Evidence Policy draft."],
        "operator",
      ),
      availability: "available",
      permissionBoundary: operatorPolicyBoundary("listing-evidence-policy.view"),
    },
    {
      ...writeTool(
        "marketplace",
        "create-listing-evidence-policy-draft",
        "Create Listing Evidence Policy Draft",
        "Create an inactive Listing Evidence Policy draft for validation.",
        "listing-evidence-policy.draft",
        objectSchema(
          {
            policyName: stringProperty("Human-readable policy name."),
            rules: arrayProperty("Validated Listing Evidence Policy rules.", listingEvidencePolicyRuleInputProperty),
            idempotencyKey: idempotencyKeyProperty(),
            confirmed: booleanProperty("Must be true after the agent confirms this write."),
            confirmationText: stringProperty("Exact tool-title confirmation text."),
          },
          ["policyName", "rules", "idempotencyKey", "confirmed", "confirmationText"],
        ),
        "listing-evidence-policy",
        ["Use after reviewing the policy selectors and intended evidence requirements."],
        "sensitive",
        "operator",
      ),
      availability: "available",
      guardrails: guardrails("sensitive", { dryRunSupported: false }),
      permissionBoundary: operatorPolicyBoundary("listing-evidence-policy.draft"),
      outputSchema: listingEvidencePolicyReceiptSchema,
    },
    {
      ...writeTool(
        "marketplace",
        "validate-listing-evidence-policy-draft",
        "Validate Listing Evidence Policy Draft",
        "Validate a Listing Evidence Policy draft and persist its semantic diff and impact preview.",
        "listing-evidence-policy.validate",
        objectSchema(
          {
            policyId: stringProperty("Inactive Listing Evidence Policy draft identifier."),
            idempotencyKey: idempotencyKeyProperty(),
            confirmed: booleanProperty("Must be true after the agent confirms this write."),
            confirmationText: stringProperty("Exact tool-title confirmation text."),
          },
          ["policyId", "idempotencyKey", "confirmed", "confirmationText"],
        ),
        "listing-evidence-policy",
        ["Use before activation; the returned impact preview hash is required for activation."],
        "sensitive",
        "operator",
      ),
      availability: "available",
      guardrails: guardrails("sensitive", { dryRunSupported: false }),
      permissionBoundary: operatorPolicyBoundary("listing-evidence-policy.validate"),
      outputSchema: listingEvidencePolicyValidationOutputSchema,
    },
    {
      ...writeTool(
        "marketplace",
        "reject-listing-evidence-policy-draft",
        "Reject Listing Evidence Policy Draft",
        "Reject an inactive Listing Evidence Policy draft without activating it.",
        "listing-evidence-policy.draft",
        objectSchema(
          {
            policyId: stringProperty("Inactive Listing Evidence Policy draft identifier."),
            idempotencyKey: idempotencyKeyProperty(),
            confirmed: booleanProperty("Must be true after the agent confirms this write."),
            confirmationText: stringProperty("Exact tool-title confirmation text."),
          },
          ["policyId", "idempotencyKey", "confirmed", "confirmationText"],
        ),
        "listing-evidence-policy",
        ["Use when a draft should not proceed to validation or activation."],
        "sensitive",
        "operator",
      ),
      availability: "available",
      guardrails: guardrails("sensitive", { dryRunSupported: false }),
      permissionBoundary: operatorPolicyBoundary("listing-evidence-policy.draft"),
      outputSchema: listingEvidencePolicyReceiptSchema,
    },
    {
      ...writeTool(
        "marketplace",
        "create-listing-evidence-policy-rollback-draft",
        "Create Listing Evidence Policy Rollback Draft",
        "Create an inactive draft that restores a retained active Listing Evidence Policy version.",
        "listing-evidence-policy.draft",
        objectSchema(
          {
            policyId: stringProperty("Retained active Listing Evidence Policy identifier."),
            idempotencyKey: idempotencyKeyProperty(),
            confirmed: booleanProperty("Must be true after the agent confirms this write."),
            confirmationText: stringProperty("Exact tool-title confirmation text."),
          },
          ["policyId", "idempotencyKey", "confirmed", "confirmationText"],
        ),
        "listing-evidence-policy",
        ["Use when a retained active policy must be restored through the normal validation workflow."],
        "sensitive",
        "operator",
      ),
      availability: "available",
      guardrails: guardrails("sensitive", { dryRunSupported: false }),
      permissionBoundary: operatorPolicyBoundary("listing-evidence-policy.draft"),
      outputSchema: listingEvidencePolicyReceiptSchema,
    },
    {
      ...writeTool(
        "marketplace",
        "activate-listing-evidence-policy-draft",
        "Activate Listing Evidence Policy Draft",
        "Activate a validated Listing Evidence Policy draft for an explicit effective interval.",
        "listing-evidence-policy.activate",
        objectSchema(
          {
            policyId: stringProperty("Validated Listing Evidence Policy draft identifier."),
            effectiveFrom: stringProperty("Explicit ISO-8601 activation start time."),
            effectiveUntil: stringProperty("Optional ISO-8601 activation end time."),
            impactAcknowledgmentHash: stringProperty("Current validation impact preview hash."),
            idempotencyKey: idempotencyKeyProperty(),
            confirmed: booleanProperty("Must be true after the agent confirms this write."),
            confirmationText: stringProperty("Must exactly match impactAcknowledgmentHash."),
          },
          ["policyId", "effectiveFrom", "impactAcknowledgmentHash", "idempotencyKey", "confirmed", "confirmationText"],
        ),
        "listing-evidence-policy",
        ["Use only after reviewing the exact impact preview and its current hash."],
        "sensitive",
        "operator",
      ),
      availability: "available",
      permissionBoundary: operatorPolicyBoundary("listing-evidence-policy.activate"),
      guardrails: {
        ...guardrails("sensitive", { dryRunSupported: false }),
        confirmation: {
          required: true,
          prompt: "Confirm activation against the exact impact preview hash.",
          matchInputValue: "impactAcknowledgmentHash",
        },
      },
      outputSchema: listingEvidencePolicyActivationReceiptSchema,
    },
  ],
  resources: [
    {
      ...resource(
        "marketplace",
        "chase-sets://marketplace/{accountId}/listings/{listingId}",
        "Listing",
        "Listing publication and market-facing price state.",
        "listings.view",
        ["Use to inspect active marketplace supply."],
      ),
      availability: "available",
    },
    {
      ...resource(
        "marketplace",
        "chase-sets://marketplace/{accountId}/offers/{offerId}",
        "Offer",
        "Offer state and participant-safe details.",
        "offers.view",
        ["Use before offer negotiation or acceptance."],
      ),
      availability: "available",
    },
    {
      ...resource(
        "marketplace",
        "chase-sets://marketplace/{accountId}/reputation/summaries/{subjectAccountId}",
        "Reputation Summary",
        "Public review rollup currently available for an account.",
        "reputation.view",
        ["Use for account trust and review workflows."],
      ),
      availability: "available",
    },
    {
      ...resource(
        "marketplace",
        "chase-sets://marketplace/{accountId}/reviews/{reviewId}",
        "Review",
        "Review detail visible to the actor as author or subject.",
        "reputation.view",
        ["Use for review support and reputation explanations."],
      ),
      availability: "available",
    },
    {
      ...resource(
        "marketplace",
        UCP_MCP_PRODUCT_CARDS_RESOURCE_URI,
        "Product Cards Widget",
        "MCP Apps HTML template for in-chat marketplace product cards.",
        "listings.view",
        ["Use as the output template for UCP catalog search and product lookup results."],
        "public",
      ),
      permissionBoundary: publicBoundary,
    },
  ],
} as const satisfies McpServiceDescriptor;
