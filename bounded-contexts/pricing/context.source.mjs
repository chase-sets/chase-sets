import bulkRepriceIngestion from "./features/bulk-reprice-ingestion/metadata.json" with { type: "json" };
import marketEstimates from "./features/market-estimates/metadata.json" with { type: "json" };
import marketRollups from "./features/market-rollups/metadata.json" with { type: "json" };
import marketTrades from "./features/market-trades/metadata.json" with { type: "json" };
import pricingHealth from "./features/pricing-health/metadata.json" with { type: "json" };
import publicMarketPages from "./features/public-market-pages/metadata.json" with { type: "json" };

const maintenanceJob = (id) => ({
  id,
  schedule: {
    kind: "configured-interval",
    configKey: "marketRollupsCloserIntervalMs",
  },
  runnerExport: "createPricingMaintenanceRunners",
  group: "scheduled",
  order: 114,
  runtimeProfiles: ["proof", "public"],
  lockScope: `job:${id}`,
});

export const contextManifest = {
  scheduledJobs: [
    {
      id: "pricing.market-rollups-closer",
      schedule: {
        kind: "configured-interval",
        configKey: "marketRollupsCloserIntervalMs",
      },
      runnerExport: "createPricingMarketRollupsCloserRunners",
      group: "scheduled",
      order: 114,
      runtimeProfiles: ["proof", "public"],
      lockScope: "job:pricing.market-rollups-closer",
    },
    maintenanceJob("pricing.market-estimates-closer"),
    maintenanceJob("pricing.demand-curve-closer"),
    maintenanceJob("pricing.repricing-drift-sweep"),
    maintenanceJob("pricing.repricing-activity-digest"),
    maintenanceJob("pricing.forecast-grading"),
    {
      id: "pricing.evaluated-decision-recovery",
      schedule: {
        kind: "interval",
        intervalMs: 60000,
      },
      runnerExport: "createPricingEvaluatedDecisionRecoveryRunners",
      group: "scheduled",
      order: 114,
      runtimeProfiles: ["proof", "public"],
      lockScope: "job:pricing.evaluated-decision-recovery",
    },
    {
      id: "pricing.repricing-dry-run-jobs",
      schedule: {
        kind: "durable",
        laneCount: "pricingRepricingDryRunJobLaneCount",
      },
      runnerExport: "createPricingJobRunners",
      group: "jobs",
      order: 30,
      runtimeProfiles: ["proof", "public"],
      lockScope: "job:job:pricing.repricing-dry-run-jobs.lane-{lane}",
    },
    {
      id: "pricing.recommendation-jobs",
      schedule: {
        kind: "durable",
        laneCount: "pricingRecommendationJobLaneCount",
      },
      runnerExport: "createPricingJobRunners",
      group: "jobs",
      order: 30,
      runtimeProfiles: ["proof", "public"],
      lockScope: "job:job:pricing.recommendation-jobs.lane-{lane}",
    },
    {
      id: "pricing.repricing-evaluation-jobs",
      schedule: {
        kind: "durable",
        laneCount: "pricingRepricingEvaluationJobLaneCount",
      },
      runnerExport: "createPricingJobRunners",
      group: "jobs",
      order: 30,
      runtimeProfiles: ["proof", "public"],
      lockScope: "job:job:pricing.repricing-evaluation-jobs.lane-{lane}",
    },
    bulkRepriceIngestion.scheduledJob,
  ],
  contextName: "pricing",
  packageName: "@chase-sets/pricing",
  localeCatalogs: [
    "contracts/localization/locales/en/pricing.ts",
    ...pricingHealth.localeCatalogs,
    ...bulkRepriceIngestion.localeCatalogs,
  ],
  ownedNouns: [
    "market-price",
    "market-price-snapshot",
    "price-recommendation",
    "price-signal",
    "trades-tape",
    "daily-product-rollup",
    "platform-daily-rollup",
    "gross-merchandise-value",
    "market-state-snapshot",
    "repricing-policy",
    "repricing-preset",
    "authoring-prerequisites",
    "repricing-listing-outcome",
    "repricing-management-policy",
    "repricing-activity",
    "repricing-activity-digest",
    "digest-window",
    "digest-window-member",
    "digest-baseline",
    "repricing-halt",
    "scope-preview",
    "repricing-policy-assignment",
    "repricing-dry-run",
    bulkRepriceIngestion.ownedNoun,
    "market-capture",
    "demand-curve",
    "condition-ladder",
    "pooled-supply",
    "buyer-arrival-interval",
    "store-win-share",
    "sell-time-forecast",
    "provider-sale-observation",
    "weekly-sale-bucket",
    "listing-snapshot",
    "listing-ask-depth",
    "anonymous-capture-seller-ordinal",
    "own-sale-observation",
    "economics",
    "economics-fact",
    "fact-source",
    "policy-owned",
    "observed-hold",
    "observed-turnaround",
    "daily-return-hurdle",
  ],
  streamPrefix: "pricing.",
  apiBasePath: "/api/marketplace",
  slices: [
    "recommendations",
    "price-signals",
    marketTrades.slice,
    marketRollups.slice,
    marketEstimates.slice,
    "offer-targets",
    "repricing-policies",
    "repricing-engine",
    publicMarketPages.slice,
    bulkRepriceIngestion.slice,
    "own-sale-observations",
    "economics",
    "forecast-ledger",
    "pricing-health",
  ],
  allowedSupportDirectories: ["request-support", "route-support", "runtime-support"],
  publicExports: [".", "./context", "./server", "./test-support", "./integration/link-intents"],
  allowedContextDependencies: [
    "@chase-sets/channels",
    "@chase-sets/commercial-terms",
    "@chase-sets/marketplace",
    "@chase-sets/inventory",
  ],
  seedRequirements: [
    "catalog",
    "identity",
    "inventory",
    "marketplace",
    "ordering",
    "fulfillment",
    "payments",
    "settlement",
    "authenticity",
  ],
  eventSubscriptions: [
    {
      sourceContextName: "catalog",
      projectionName: "pricing-catalog-input-projection",
      subscriptionVersion: 8,
      eventTypes: [
        "catalog.category.created",
        "catalog.category.revised",
        "catalog.category.published",
        "catalog.category.deprecated",
        "catalog.category.archived",
        "catalog.catalog-item.created",
        "catalog.catalog-item.field-value-set",
        "catalog.catalog-item.field-value-cleared",
        "catalog.catalog-item.display-identity-resolved",
        "catalog.catalog-item.published",
        "catalog.catalog-item.retired",
        "catalog.catalog-item.archived",
        "catalog.catalog-item.external-product-reference-linked",
        "catalog.catalog-item.external-product-reference-unlinked",
        "catalog.catalog-item.external-catalog-item-reference-linked",
        "catalog.catalog-item.external-catalog-item-reference-unlinked",
        "catalog.catalog-item.category-assigned",
        "catalog.catalog-item.category-removed",
        "catalog.reference-record.created",
        "catalog.reference-record.revised",
        "catalog.reference-record.published",
        "catalog.reference-record.deprecated",
        "catalog.reference-record.archived",
      ],
      order: 10,
      projectionHandlerSetNames: ["pricing-catalog-input-projection"],
    },
    {
      sourceContextName: "inventory",
      projectionName: "pricing-inventory-input-projection",
      subscriptionVersion: 3,
      eventTypes: [
        "inventory.item.created",
        "inventory.item.adjusted",
        "inventory.external-channel-sale.recorded",
        "inventory.item.offline-sale-recorded",
        "inventory.hold.placed",
        "inventory.hold.converted",
        "inventory.hold.extended",
        "inventory.hold.released",
        "inventory.hold.expired",
      ],
      order: 20,
      projectionHandlerSetNames: ["pricing-inventory-input-projection"],
    },
    {
      sourceContextName: "marketplace",
      projectionName: "pricing-market-input-projection",
      subscriptionVersion: 2,
      eventTypes: [
        "marketplace.listing.created",
        "marketplace.listing.price-updated",
        "marketplace.listing.quantity-cap-updated",
        "marketplace.listing.published",
        "marketplace.listing.paused",
        "marketplace.listing.auto-unlisted",
        "marketplace.listing.operator-unlisted",
        "marketplace.listing.withdrawn",
        "marketplace.offer.submitted",
        "marketplace.offer.price-updated",
        "marketplace.offer.paused",
        "marketplace.offer.resumed",
        "marketplace.offer.withdrawn",
        "marketplace.offer.accepted",
      ],
      order: 30,
      projectionHandlerSetNames: ["pricing-market-input-projection"],
    },
    {
      sourceContextName: "ordering",
      projectionName: "pricing-order-input-projection",
      subscriptionVersion: 1,
      eventTypes: [
        "ordering.order.created",
        "ordering.order.cancelled",
        "ordering.order.ready-for-fulfillment-recorded",
      ],
      order: 40,
      projectionHandlerSetNames: ["pricing-order-input-projection"],
    },
    {
      sourceContextName: "fulfillment",
      projectionName: "pricing-fulfillment-input-projection",
      subscriptionVersion: 1,
      eventTypes: ["fulfillment.shipment.created", "fulfillment.shipment.delivered", "fulfillment.shipment.returned"],
      order: 50,
      projectionHandlerSetNames: ["pricing-fulfillment-input-projection"],
    },
    {
      sourceContextName: "ordering",
      projectionName: "pricing-market-trades-projection",
      subscriptionVersion: 3,
      filterToEventTypes: true,
      eventTypes: [
        "ordering.order.created",
        "ordering.order.cancelled",
        "ordering.order.ready-for-fulfillment-recorded",
      ],
      order: 60,
      projectionHandlerSetNames: ["pricing-market-trades-projection"],
    },
    {
      sourceContextName: "fulfillment",
      projectionName: "pricing-market-trades-projection",
      subscriptionVersion: 1,
      filterToEventTypes: true,
      eventTypes: ["fulfillment.shipment.created", "fulfillment.shipment.delivered", "fulfillment.shipment.returned"],
      order: 70,
      projectionHandlerSetNames: ["pricing-market-trades-projection"],
    },
    {
      sourceContextName: "identity",
      projectionName: "pricing-market-trades-projection",
      subscriptionVersion: 1,
      filterToEventTypes: true,
      eventTypes: ["identity.account.badge-assigned"],
      order: 80,
      projectionHandlerSetNames: ["pricing-market-trades-projection"],
    },
    {
      sourceContextName: "payments",
      projectionName: "pricing-market-trades-projection",
      subscriptionVersion: 1,
      filterToEventTypes: true,
      eventTypes: ["payments.payment-captured", "payments.payment-fraud-warning-received"],
      order: 90,
      projectionHandlerSetNames: ["pricing-market-trades-projection"],
    },
    {
      sourceContextName: "authenticity",
      sourceContextMount: "when-mounted",
      projectionName: "pricing-market-trades-projection",
      subscriptionVersion: 1,
      filterToEventTypes: true,
      eventTypes: ["authenticity.case.opened", "authenticity.case.verdict-recorded"],
      order: 100,
      projectionHandlerSetNames: ["pricing-market-trades-projection"],
    },
    {
      sourceContextName: "settlement",
      projectionName: "pricing-market-trades-projection",
      subscriptionVersion: 2,
      filterToEventTypes: true,
      eventTypes: [
        "settlement.account-linkage.flagged",
        "settlement.account-linkage.cleared",
        "settlement.payout-review-hold.placed",
      ],
      order: 110,
      projectionHandlerSetNames: ["pricing-market-trades-projection"],
    },
    {
      sourceContextName: "ordering",
      projectionName: "pricing-shipping-evidence-projection",
      subscriptionVersion: 1,
      filterToEventTypes: true,
      eventTypes: ["ordering.order.created", "ordering.order.cancelled"],
      order: 120,
      projectionHandlerSetNames: ["pricing-shipping-evidence-projection"],
    },
    {
      sourceContextName: "payments",
      projectionName: "pricing-shipping-evidence-projection",
      subscriptionVersion: 1,
      filterToEventTypes: true,
      eventTypes: ["payments.payment-captured", "payments.payment-refunded", "payments.payment-disputed"],
      order: 130,
      projectionHandlerSetNames: ["pricing-shipping-evidence-projection"],
    },
    {
      sourceContextName: "fulfillment",
      projectionName: "pricing-shipping-evidence-projection",
      subscriptionVersion: 1,
      filterToEventTypes: true,
      eventTypes: [
        "fulfillment.shipment.created",
        "fulfillment.shipment.package-prepared",
        "fulfillment.shipment.cancelled",
        "fulfillment.shipment.label-attached",
        "fulfillment.shipment.label-voided",
        "fulfillment.shipment.label-refund-status-recorded",
      ],
      order: 140,
      projectionHandlerSetNames: ["pricing-shipping-evidence-projection"],
    },
    {
      sourceContextName: "channels",
      projectionName: "pricing-seller-market-evidence-projection",
      subscriptionVersion: 1,
      filterToEventTypes: true,
      eventTypes: ["channels.seller-market-evidence.admitted", "channels.seller-market-evidence.withdrawn"],
      order: 150,
      projectionHandlerSetNames: ["pricing-seller-market-evidence-projection"],
    },
    {
      sourceContextName: "identity",
      projectionName: "pricing-seller-market-evidence-projection",
      subscriptionVersion: 1,
      filterToEventTypes: true,
      eventTypes: ["identity.account.closed"],
      order: 160,
      projectionHandlerSetNames: ["pricing-seller-market-evidence-projection"],
    },
  ],
  eventReactions: [
    {
      sourceContextName: "marketplace",
      reactionName: "pricing-repricing-evaluation-reaction",
      subscriptionVersion: 1,
      filterToEventTypes: true,
      eventTypes: [
        "marketplace.listing.created",
        "marketplace.listing.price-updated",
        "marketplace.listing.quantity-cap-updated",
        "marketplace.listing.published",
        "marketplace.listing.paused",
        "marketplace.listing.auto-unlisted",
        "marketplace.listing.operator-unlisted",
        "marketplace.listing.withdrawn",
      ],
      order: 31,
      reactionHandlerSetNames: ["pricing-repricing-evaluation-reaction"],
    },
    {
      sourceContextName: "pricing",
      reactionName: "pricing-repricing-evaluation-reaction",
      subscriptionVersion: 1,
      filterToEventTypes: true,
      eventTypes: ["pricing.market-price.estimated"],
      order: 32,
      reactionHandlerSetNames: ["pricing-repricing-evaluation-reaction"],
    },
  ],
  projectionGroups: [
    {
      projectionName: "pricing-repricing-evaluation-projection",
      projectionRevision: 2,
      sourceContextNames: ["pricing"],
      ownedTables: [
        "pricing_repricing_policy_evaluations",
        "pricing_repricing_listing_outcome_facts",
        "pricing_repricing_listing_outcomes",
      ],
      requiredDuringBootstrap: true,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "pricing-repricing-policy-projection",
      sourceContextNames: ["pricing"],
      ownedTables: ["pricing_repricing_policies"],
      requiredDuringBootstrap: true,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "pricing-repricing-halt-projection",
      sourceContextNames: ["pricing"],
      ownedTables: ["pricing_repricing_halts"],
      requiredDuringBootstrap: true,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "pricing-catalog-input-projection",
      sourceContextNames: ["catalog"],
      ownedTables: [
        "pricing_catalog_item_inputs",
        "pricing_catalog_category_inputs",
        "pricing_catalog_reference_inputs",
        "pricing_catalog_reference_records",
        "pricing_external_product_reference_inputs",
        "pricing_external_catalog_item_reference_inputs",
      ],
      requiredDuringBootstrap: true,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "pricing-inventory-input-projection",
      sourceContextNames: ["inventory"],
      ownedTables: [
        "pricing_inventory_item_inputs",
        "pricing_inventory_hold_inputs",
        "pricing_own_sale_observations",
        "pricing_inventory_acquisition_lots",
      ],
      requiredDuringBootstrap: true,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "pricing-seller-market-evidence-projection",
      sourceContextNames: ["channels", "identity"],
      ownedTables: [
        "pricing_seller_market_captures",
        "pricing_seller_market_sales",
        "pricing_seller_market_asks",
        "pricing_seller_market_account_erasures",
      ],
      requiredDuringBootstrap: false,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "pricing-market-input-projection",
      sourceContextNames: ["marketplace"],
      ownedTables: ["pricing_market_listing_inputs", "pricing_buyer_offer_inputs"],
      requiredDuringBootstrap: true,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "pricing-order-input-projection",
      sourceContextNames: ["ordering"],
      ownedTables: ["pricing_order_signal_lines"],
      requiredDuringBootstrap: true,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "pricing-fulfillment-input-projection",
      sourceContextNames: ["fulfillment"],
      ownedTables: ["pricing_fulfillment_signal_lines"],
      requiredDuringBootstrap: true,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "pricing-shipping-evidence-projection",
      sourceContextNames: ["ordering", "payments", "fulfillment"],
      ownedTables: ["pricing_shipping_evidence"],
      requiredDuringBootstrap: false,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "pricing-market-trades-projection",
      projectionRevision: 2,
      sourceContextNames: ["ordering", "fulfillment", "identity", "payments", "authenticity", "settlement"],
      optionalSourceContextNames: ["authenticity"],
      ownedTables: [
        "pricing_market_trades",
        "pricing_market_trade_denominations",
        "pricing_market_trade_authenticity_cases",
        "pricing_market_trade_linkage_clusters",
        "pricing_market_trade_payout_review_cutoffs",
        "pricing_market_trade_rollup_rederive_queue",
      ],
      requiredDuringBootstrap: true,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "pricing-forecast-ledger-projection",
      sourceContextNames: ["pricing"],
      ownedTables: ["pricing_forecast_ledger_entries"],
      requiredDuringBootstrap: false,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "pricing-economics-overrides-projection",
      sourceContextNames: ["pricing"],
      ownedTables: ["pricing_economics_overrides"],
      requiredDuringBootstrap: true,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "pricing-repricing-evaluation-reaction",
      handlerKind: "reaction",
      sourceContextNames: ["marketplace", "pricing"],
      ownedTables: [],
      sideEffectOnly: true,
      requiredDuringBootstrap: false,
      resetStrategy: "replay-only",
    },
  ],
  hostPorts: [
    {
      portName: "commercialTermsResolver",
      providedBy: "commercial-terms",
      purpose: "Resolve the four Commercial Terms-owned Economics facts at the caller-supplied evaluation instant.",
    },
    {
      portName: "channelConnectionIdentityReader",
      providedBy: "channels",
      purpose:
        "Resolve account-qualified Channel Connection identity before provider selection for the channel-connection Economics scope.",
    },
    {
      portName: "sellerMarketEvidenceSubjects",
      providedBy: "channels",
      purpose:
        "Resolve the pseudonym in seller market evidence events to its seller; erased on disconnect and account closure, so replays project nothing.",
    },
    {
      portName: "sellerMarketNames",
      providedBy: "inventory",
      purpose:
        "Name a seller's own matched TCGplayer SKUs, so their market evidence prices cards that no shared sale names.",
    },
    {
      portName: "catalogCategoryAncestry",
      providedBy: "catalog",
      purpose: "Read the categories above the ones a repricing policy can use, so two with one name can be told apart.",
    },
    {
      portName: "sellerListingNames",
      providedBy: "marketplace",
      purpose: "Name a seller's own listings, so repricing activity says which item each row is about.",
    },
    {
      portName: "pricingPredicateConsumerPool",
      providedBy: "composition root",
      purpose: "Route Pricing predicate invalidation to the original Marketplace request terminal.",
    },
    {
      portName: "pricingEvaluationOwners",
      providedBy: "composition root",
      purpose:
        "Supply the Marketplace, Inventory, and Catalog stores for authoritative evaluation inputs and reservations.",
    },
    {
      portName: "pricingEvaluationConsumers",
      providedBy: "composition root",
      purpose: "Identify the Marketplace consumer store and incarnation for Pricing standing grants and closure.",
    },
  ],
  apiDeployables: ["platform-api"],
  apiMounts: [
    {
      mountPath: "/api/marketplace",
      kind: "primary",
      requiresAuth: true,
      readFreshnessRoutes: [
        {
          routePath: "/account/repricing-policies",
          methods: ["GET", "HEAD"],
          dependencies: [
            {
              readModelTable: "pricing_repricing_policies",
            },
          ],
        },
        {
          routePath: "/account/repricing-policies/:policyId",
          methods: ["GET", "HEAD"],
          dependencies: [
            {
              readModelTable: "pricing_repricing_policies",
            },
          ],
        },
      ],
    },
  ],
  mcpCapabilities: {
    tools: [
      {
        name: "pricing.recommend-price",
        ownerSlice: "recommendations",
      },
      {
        name: "pricing.explain-signals",
        ownerSlice: "recommendations",
      },
    ],
    resources: [
      {
        uriTemplate: "chase-sets://pricing/catalog-items/{catalogItemId}/recommendations",
        ownerSlice: "recommendations",
      },
    ],
  },
  readAfterWriteRouteInventory: [
    {
      id: "pricing.seller-desk-repricing-policy-list-refresh",
      owner: "pricing",
      risk: "important",
      freshnessSlo: {
        flowClass: "important-self-refresh",
        p95Ms: 2500,
        p99Ms: 5000,
      },
      source: {
        routeIds: ["account-desk-repricing", "account-desk-repricing-policy"],
        actions: ["Pause policy", "Resume policy", "Delete policy"],
        command: "Pricing repricing policy pause, resume and delete commands",
        helperUses: ["navigateAfterWriteWithPlatformPostWriteToken"],
      },
      destination: {
        routeId: "account-desk-repricing",
        apiContextName: "pricing",
        apiRoutePath: "/account/repricing-policies",
        readModelTables: ["pricing_repricing_policies"],
        helperUses: ["loadAfterWrite"],
        transientRecovery: {
          kinds: "refreshable-catching-up",
          behavior:
            "The Seller Desk repricing list loader forwards the policy command receipt to the policy list read only; a valid fresh-write projection freshness timeout shows a refreshable catching-up banner in place of the policy table, so a deleted policy never lingers in the list from stale membership. The page reloads itself with the same receipt at most ten times, 250 ms apart, and the refresh link stays available once that budget is spent. Halt, budget and dry-run reads never carry the receipt.",
        },
      },
      proof: {
        tests: [
          "bounded-contexts/pricing/features/repricing-policies/ui/policy-editor-drawer.test.tsx",
          "bounded-contexts/pricing/features/repricing-policies/api/route.test.ts",
        ],
      },
    },
    {
      id: "pricing.seller-desk-repricing-policy-detail-self-refresh",
      owner: "pricing",
      risk: "important",
      freshnessSlo: {
        flowClass: "important-self-refresh",
        p95Ms: 2500,
        p99Ms: 5000,
      },
      source: {
        routeId: "account-desk-repricing-policy",
        actions: ["Pause policy", "Resume policy"],
        command: "Pricing repricing policy pause, resume and delete commands",
        helperUses: ["navigateAfterWriteWithPlatformPostWriteToken"],
      },
      destination: {
        routeId: "account-desk-repricing-policy",
        apiContextName: "pricing",
        apiRoutePath: "/account/repricing-policies/:policyId",
        readModelTables: ["pricing_repricing_policies"],
        helperUses: ["loadAfterWrite"],
        transientRecovery: {
          kinds: "refreshable-catching-up",
          behavior:
            "The Seller Desk policy detail loader treats valid fresh-write not-found and projection freshness timeout responses as a refreshable catching-up page that reloads itself with the same receipt at most ten times, 250 ms apart, before leaving the refresh link to the seller; without a valid, unexpired receipt a missing policy stays an ordinary not-found and authorization failures propagate unchanged.",
        },
      },
      proof: {
        tests: ["bounded-contexts/pricing/features/repricing-policies/api/route.test.ts"],
      },
    },
  ],
  mutationConsistencyInventory: [
    {
      id: "pricing.health-compute-durable-snapshot",
      owner: "pricing",
      risk: "important",
      strategy: "snapshot-return",
      surfaces: [
        "api-route:bounded-contexts/pricing/features/pricing-health/api/route.ts:POST /:policyId/compute",
        "api-route:bounded-contexts/pricing/features/pricing-health/api/route.ts:POST /:policyId/compare",
        "api-route:bounded-contexts/pricing/features/pricing-health/api/route.ts:POST /:policyId/apply-goal",
      ],
      visibleDestination: {
        description:
          "Compute verdict returns the persisted dry-run snapshot and redirects to direct durable request/summary reads; queued work is visibly pending and revalidated without waiting for an event projection.",
      },
      proof: {
        authoritativeResponse:
          "The existing enqueueDryRun atomically persists the request and job; GET never enqueues and reads completed summaries by current body hash.",
        tests: [
          "bounded-contexts/pricing/features/pricing-health/tests/pricing-health-loader.db.test.ts",
          "bounded-contexts/pricing/features/pricing-health/tests/apply-goal.db.test.ts",
        ],
      },
    },
    {
      id: "pricing.repricing-policy-control-snapshots",
      owner: "pricing",
      risk: "important",
      strategy: "snapshot-return",
      surfaces: [
        "api-route:bounded-contexts/pricing/features/repricing-policies/api/route.ts:POST /",
        "api-route:bounded-contexts/pricing/features/repricing-policies/api/route.ts:POST /:policyId/shipping-terms",
        "api-route:bounded-contexts/pricing/features/repricing-policies/api/route.ts:POST /:policyId/revise",
        "api-route:bounded-contexts/pricing/features/repricing-policies/api/route.ts:POST /:policyId/pause",
        "api-route:bounded-contexts/pricing/features/repricing-policies/api/route.ts:POST /:policyId/resume",
        "api-route:bounded-contexts/pricing/features/repricing-policies/api/route.ts:POST /:policyId/delete",
        "api-route:bounded-contexts/pricing/features/repricing-policies/api/route.ts:POST /halt",
        "api-route:bounded-contexts/pricing/features/repricing-policies/api/route.ts:POST /scope-preview",
        "api-route:bounded-contexts/pricing/features/repricing-policies/api/route.ts:POST /presets/compile",
      ],
      visibleDestination: {
        description:
          "Policy and halt commands return folded aggregate state; scope preview returns the computed counts and preset compile returns the compiled body, both without mutation.",
      },
      proof: {
        authoritativeResponse:
          "Creation appends and consumes atomically; owned commands fence the aggregate before dispatch and return its state.",
        tests: [
          "bounded-contexts/pricing/features/repricing-policies/api/route.test.ts",
          "bounded-contexts/pricing/features/repricing-policies/tests/policy-activation.db.test.ts",
        ],
      },
    },
    {
      id: "pricing.repricing-dry-run-command-snapshot",
      owner: "pricing",
      risk: "important",
      strategy: "snapshot-return",
      surfaces: ["api-route:bounded-contexts/pricing/features/repricing-engine/api/dry-run-route.ts:POST /"],
      visibleDestination: {
        description: "Dry-run creation returns the persisted account-owned snapshot and body hash.",
      },
      proof: {
        authoritativeResponse:
          "enqueueDryRun atomically persists the request and durable job and returns the inserted request snapshot.",
        tests: [
          "bounded-contexts/pricing/features/repricing-engine/api/dry-run-route.test.ts",
          "bounded-contexts/pricing/features/repricing-engine/tests/repricing-dry-run.db.test.ts",
        ],
      },
    },
    {
      id: "pricing.recommendation-publish-command-snapshot",
      owner: "pricing",
      risk: "important",
      strategy: "snapshot-return",
      surfaces: [
        "api-route:bounded-contexts/pricing/features/recommendations/api/route.ts:POST /recommendations/:id/publish",
      ],
      visibleDestination: {
        description:
          "Recommendation publish responses include the command-owned recommendation snapshot and version so callers do not need to trust a potentially lagging recommendation feed read.",
      },
      proof: {
        authoritativeResponse:
          "publishRecommendation returns the aggregate state produced by the command handler, and the API route returns that snapshot alongside id/version receipt fields.",
        tests: [
          "bounded-contexts/pricing/features/recommendations/api/runtime.test.ts",
          "bounded-contexts/pricing/features/recommendations/api/route.test.ts",
        ],
      },
    },
    {
      id: "pricing.recommendation-job-command-snapshots",
      owner: "pricing",
      risk: "important",
      strategy: "snapshot-return",
      surfaces: [
        "api-route:bounded-contexts/pricing/features/recommendations/api/route.ts:POST /recommendations/apply",
        "api-route:bounded-contexts/pricing/features/recommendations/api/route.ts:POST /recommendations/dismiss",
        "api-route:bounded-contexts/pricing/features/recommendations/api/route.ts:POST /recommendations/refresh",
      ],
      visibleDestination: {
        description:
          "Refresh, apply, and dismiss responses return the durable job public snapshot that owns queued/running/completed state for the submitted recommendation write.",
      },
      proof: {
        authoritativeResponse:
          "enqueueRecommendationJob persists and returns the durable job public snapshot; the account route reloads that snapshot by jobId before rendering post-write recommendation controls.",
        tests: ["bounded-contexts/pricing/features/recommendations/api/route.test.ts"],
      },
    },
    bulkRepriceIngestion.mutationConsistencyEntry,
    {
      id: "pricing.account-repricing-job-correction",
      owner: "pricing",
      risk: "important",
      strategy: "snapshot-return",
      surfaces: [
        "post-form:bounded-contexts/pricing/features/recommendations/ui/recommendation-list-page.tsx:H2df726441e2a#1",
        "post-form:bounded-contexts/pricing/features/recommendations/ui/recommendation-list-page.tsx:H2df726441e2a#2",
      ],
      visibleDestination: {
        routeId: "account-repricing",
        description:
          "The account repricing page renders the active durable job snapshot, pauses recommendation controls while it is queued or running, and the SSE terminal path reloads the recommendation list.",
      },
      proof: {
        authoritativeResponse:
          "The route action redirects with jobId, the loader fetches the durable job snapshot, and the list page disables refresh/apply/dismiss controls until terminal status triggers a page refetch.",
        tests: ["bounded-contexts/pricing/features/recommendations/ui/recommendation-list-page.test.tsx"],
      },
    },
    {
      id: "pricing.economics-resolution-observation",
      owner: "pricing",
      risk: "important",
      strategy: "read-model-neutral",
      surfaces: ["api-route:bounded-contexts/pricing/features/economics/api/route.ts:POST /resolve"],
      exception: {
        owner: "pricing",
        reason:
          "Economics resolution is a read-only calculation over authoritative provider facts, policy, acquisition and sale evidence, and account-scoped overrides. The POST body carries the calculation coordinates; the route appends no event and creates no post-write read.",
        reviewBy: "2027-03-08",
        issue: "#7707",
      },
    },
    {
      id: "pricing.economics-override-command-snapshots",
      owner: "pricing",
      risk: "important",
      strategy: "snapshot-return",
      surfaces: [
        "api-route:bounded-contexts/pricing/features/economics/api/route.ts:POST /overrides/set",
        "api-route:bounded-contexts/pricing/features/economics/api/route.ts:POST /overrides/clear",
        "api-route:bounded-contexts/pricing/features/economics/api/route.ts:POST /overrides/clear-all",
      ],
      visibleDestination: {
        description:
          "Override command responses return the command-folded Economics override entries and aggregate version, so callers do not depend on the asynchronously projected override table for post-write state.",
      },
      proof: {
        authoritativeResponse:
          "EconomicsOverrideRuntime.execute appends with expected-version concurrency, folds the emitted events into aggregate state, and the API returns that state's version and entries directly.",
        tests: [
          "bounded-contexts/pricing/features/economics/api/override-runtime.test.ts",
          "bounded-contexts/pricing/features/economics/api/route.test.ts",
        ],
      },
    },
  ],
  deployableContributions: [
    {
      deployable: "marketplace-web",
      routes: [
        {
          routeId: "account-desk-pricing-health",
          routePath: "account/desk/pricing-health",
          routeType: "route",
          sourceContext: "pricing",
          delivery: "server-only",
          authorization: {
            kind: "authenticated",
            requiredPermissions: ["pricing.view"],
          },
          canonicalLink: {
            kind: "route-derived",
          },
          availability: {
            web: true,
            mobile: false,
          },
          unsupportedMobile: {
            owner: "pricing",
            followUp: "#5238",
            reason: "Portable data operations have not been extracted for this route.",
          },
          linkParameters: {
            query: {
              policyId: {
                kind: "value",
                maxLength: 256,
              },
            },
          },
        },
        {
          routeId: "account-repricing",
          routePath: "account/repricing",
          routeType: "route",
          sourceContext: "pricing",
          delivery: "server-only",
          authorization: {
            kind: "authenticated",
            requiredPermissions: [],
          },
          canonicalLink: {
            kind: "not-applicable",
            reason: "Canonical-link publication is deferred with mobile route extraction.",
          },
          availability: {
            web: true,
            mobile: false,
          },
          unsupportedMobile: {
            owner: "pricing",
            followUp: "#5238",
            reason: "Portable data operations have not been extracted for this route.",
          },
        },
        {
          routeId: "account-desk-repricing",
          routePath: "account/desk/repricing",
          routeType: "route",
          sourceContext: "pricing",
          delivery: "server-only",
          authorization: {
            kind: "authenticated",
            requiredPermissions: [],
          },
          canonicalLink: {
            kind: "route-derived",
          },
          availability: {
            web: true,
            mobile: false,
          },
          unsupportedMobile: {
            owner: "pricing",
            followUp: "#5238",
            reason: "Portable data operations have not been extracted for this route.",
          },
          linkParameters: {
            query: {},
          },
        },
        {
          routeId: "account-desk-repricing-policy",
          routePath: "account/desk/repricing/:policyId",
          routeType: "route",
          sourceContext: "pricing",
          delivery: "server-only",
          authorization: {
            kind: "authenticated",
            requiredPermissions: [],
          },
          canonicalLink: {
            kind: "not-applicable",
            reason: "Canonical-link publication is deferred with mobile route extraction.",
          },
          availability: {
            web: true,
            mobile: false,
          },
          unsupportedMobile: {
            owner: "pricing",
            followUp: "#5238",
            reason: "Portable data operations have not been extracted for this route.",
          },
        },
        bulkRepriceIngestion.marketplaceRoute,
      ],
    },
    publicMarketPages.deployableContribution,
  ],
  shellContributions: [
    {
      deployable: "marketplace-web",
      slot: "top-nav",
      key: "repricing",
      label: "Pricing",
      icon: "chart",
      href: "/account/repricing",
      order: 120,
      visibility: "signed-in",
      requiredPermissions: ["pricing.view"],
      excludedRoleKeys: ["guest-buyer"],
    },
  ],
  directoryIntent: {
    "pricing-health": {
      classification: "slice",
      purpose:
        "Read current-policy stored Pricing Health summaries and disclosed platform Forecast Grades for the Seller Desk.",
      expectedConsumers: ["Internal pricing module composition", "routes"],
    },
    economics: {
      classification: "slice",
      purpose:
        "Resolve replayable native-marketplace or Channel Connection Economics facts, evidence, and overrides for Pricing consumers.",
      expectedConsumers: [
        "Internal pricing module composition",
        "Pricing Goal consumers through the Pricing server contract",
      ],
    },
    recommendations: {
      classification: "slice",
      purpose: "Own recommendations feature behavior, read models, and UI contracts for the pricing context.",
      expectedConsumers: ["Internal pricing module composition"],
    },
    "price-signals": {
      classification: "slice",
      purpose: "Own provider market evidence ingestion and normalized Price Signal records for the pricing context.",
      expectedConsumers: ["Internal pricing module composition"],
    },
    "market-trades": marketTrades.directoryIntent,
    "market-rollups": marketRollups.directoryIntent,
    "market-estimates": marketEstimates.directoryIntent,
    "offer-targets": {
      classification: "slice",
      purpose:
        "Evaluate buyer Offer unit item targets from fresh published market-price evidence in market-estimates and authorized Marketplace policy terms without seller inputs.",
      expectedConsumers: ["Marketplace buyer Offer preview and application through the Pricing server contract"],
    },
    "repricing-policies": {
      classification: "slice",
      purpose:
        "Own the RepricingPolicy aggregate (seller-owned rule pipeline: anchor chain, offset, floor, ceiling, tolerance, budgets, scope) and the resolved listing-to-policy assignment read model that is the repricing evaluation engine's work queue input.",
      expectedConsumers: ["Internal pricing module composition"],
    },
    "repricing-engine": {
      classification: "slice",
      purpose:
        "React to changed market signals, evaluate assigned Repricing Policies in simultaneous product rounds, suppress writes inside tolerance, and publish RepricingPolicyEvaluated facts.",
      expectedConsumers: ["Internal pricing module composition", "platform-worker"],
    },
    "public-market-pages": publicMarketPages.directoryIntent,
    "bulk-reprice-ingestion": bulkRepriceIngestion.directoryIntent,
    "own-sale-observations": {
      classification: "slice",
      purpose:
        "Own seller-scoped observations of external-channel and offline sales projected from Inventory as pricing evidence that remains isolated from the published Market-Value Estimate.",
      expectedConsumers: ["Internal pricing module composition", "Future Pricing-owned seller analytics"],
    },
    "forecast-ledger": {
      classification: "slice",
      purpose:
        "Record every incumbent and shadow price's registered sell-time forecasts from RepricingPolicyEvaluated facts, grade each Forecast Kind against realized sales from the trades tape and Own-Sale Observations, publish ForecastGraded facts, and apply the Adoption Gate to goal versions.",
      expectedConsumers: ["Internal pricing module composition", "platform-worker", "Pricing Health surface (#7709)"],
    },
    "runtime-support": {
      classification: "support",
      purpose: "Provide reusable runtime-support assets shared by pricing-owned features and composition seams.",
      expectedConsumers: ["economics", "repricing-engine"],
    },
    "request-support": {
      classification: "support",
      purpose: "Provide Pricing request HTTP client composition for route loaders and composition seams.",
      expectedConsumers: [
        "bulk-reprice-ingestion",
        "pricing-health",
        "recommendations",
        "repricing-engine",
        "repricing-policies",
      ],
      crossCuttingRuntimeComposition: true,
    },
    "route-support": {
      classification: "support",
      purpose:
        "Provide the bulk-reprice-ingestion slice's route loader/action modules (m113 #4328) so the route module itself stays a thin re-export.",
      expectedConsumers: ["routes"],
    },
    routes: {
      classification: "routes",
      purpose: "Expose pricing-owned route modules consumed by generated deployable adapters.",
      expectedConsumers: ["Generated deployable route adapters"],
    },
  },
  runtimeDeployables: ["platform-worker"],
  apiRuntimeProfiles: ["proof", "public"],
  workerRuntimeProfiles: ["proof", "public"],
};
