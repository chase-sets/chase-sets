import payments from "./features/payments/metadata.json" with { type: "json" };

export const contextManifest = {
  scheduledJobs: [
    {
      id: "payments.wallet-funding-reconciliation",
      schedule: {
        kind: "configured-interval",
        configKey: "paymentReconciliationIntervalMs",
      },
      runnerExport: "createPaymentsWalletFundingReconciliationRunners",
      group: "scheduled",
      order: 104,
      runtimeProfiles: ["proof", "public"],
      lockScope: "job:payments.wallet-funding-reconciliation",
    },
    {
      id: "payments.refund-decisions",
      schedule: {
        kind: "configured-interval",
        configKey: "paymentReconciliationIntervalMs",
      },
      runnerExport: "createPaymentsWalletFundingReconciliationRunners",
      group: "scheduled",
      order: 104,
      runtimeProfiles: ["proof", "public"],
      lockScope: "job:payments.refund-decisions",
    },
    {
      id: "payments.reconciliation",
      schedule: {
        kind: "configured-interval",
        configKey: "paymentReconciliationIntervalMs",
      },
      runnerExport: "createPaymentsWalletFundingReconciliationRunners",
      group: "scheduled",
      order: 104,
      runtimeProfiles: ["proof", "public"],
      lockScope: "job:payments.reconciliation",
    },
  ],
  contextName: "payments",
  packageName: "@chase-sets/payments",
  localeCatalogs: ["contracts/localization/locales/en/payments.ts", ...payments.localeCatalogs],
  ownedNouns: ["payment", "refund", "wallet-funding"],
  streamPrefix: "payments.",
  apiBasePath: "/api/marketplace",
  slices: ["payments", "refunds", "wallet-funding"],
  allowedSupportDirectories: ["request-support", "runtime-support", "seed-support"],
  publicExports: [".", "./context", "./seed-support/*", "./server"],
  allowedContextDependencies: ["@chase-sets/marketplace", "@chase-sets/ordering"],
  seedRequirements: ["identity", "marketplace", "ordering"],
  eventSubscriptions: [
    {
      sourceContextName: "ordering",
      projectionName: "payments-order-input-projection",
      subscriptionVersion: 3,
      eventTypes: [
        "ordering.order.created",
        "ordering.order.pending-payment-recorded",
        "ordering.order.cancelled",
        "ordering.order.ready-for-fulfillment-recorded",
      ],
      order: 10,
      projectionHandlerSetNames: ["payments-order-input-projection"],
    },
    {
      sourceContextName: "fulfillment",
      projectionName: "payments-fulfillment-dispute-evidence-source-projection",
      subscriptionVersion: 1,
      eventTypes: [
        "fulfillment.shipment.created",
        "fulfillment.shipment.label-attached",
        "fulfillment.shipment.dispatched",
        "fulfillment.shipment.delivered",
        "fulfillment.shipment.cancelled",
        "fulfillment.shipment.returned",
      ],
      order: 11,
      projectionHandlerSetNames: ["payments-fulfillment-dispute-evidence-source-projection"],
    },
    {
      sourceContextName: "platform-operations",
      projectionName: "payments-support-refund-effect",
      subscriptionVersion: 1,
      filterToEventTypes: true,
      eventTypes: [
        "support.support-request.resolved",
        "support.support-request.return-delivered",
        "support.support-request.return-condition-disputed",
        "support.support-request.return-decided",
        "support.support-request.return-refund-released",
        "support.support-request.refund-released.v1",
      ],
      order: 70,
      projectionHandlerSetNames: ["payments-support-refund-effect"],
    },
    {
      sourceContextName: "fulfillment",
      projectionName: "payments-support-refund-effect",
      subscriptionVersion: 1,
      filterToEventTypes: true,
      eventTypes: [
        "fulfillment.return-shipment.requested.v2",
        "fulfillment.return-shipment.label-ready.v1",
        "fulfillment.return-shipment.label-voided.v1",
      ],
      order: 71,
      projectionHandlerSetNames: ["payments-support-refund-effect"],
    },
    {
      sourceContextName: "ordering",
      projectionName: "payments-order-cancellation-refund-effect",
      subscriptionVersion: 1,
      filterToEventTypes: true,
      eventTypes: ["ordering.order.cancelled"],
      order: 20,
      projectionHandlerSetNames: ["payments-order-cancellation-refund-effect"],
    },
    {
      sourceContextName: "settlement",
      projectionName: "payments-account-risk-source-projection",
      subscriptionVersion: 1,
      eventTypes: ["settlement.payout-review-hold.placed", "settlement.payout-review-hold.released"],
      order: 30,
      projectionHandlerSetNames: ["payments-account-risk-source-projection"],
    },
    {
      sourceContextName: "payments",
      projectionName: "payments-order-cancellation-refund-effect",
      subscriptionVersion: 1,
      subscriptionName: "payments.payment-capture-cancellation-refund-effect",
      filterToEventTypes: true,
      eventTypes: ["payments.payment-captured"],
      order: 21,
      projectionHandlerSetNames: ["payments-order-cancellation-refund-effect"],
    },
    {
      sourceContextName: "payments",
      projectionName: "payments-account-risk-source-projection",
      subscriptionVersion: 1,
      eventTypes: [
        "payments.payment-fraud-warning-received",
        "payments.payment-fraud-review-opened",
        "payments.payment-fraud-review-closed",
      ],
      order: 31,
      projectionHandlerSetNames: ["payments-account-risk-source-projection"],
    },
  ],
  eventReactions: [
    {
      sourceContextName: "payments",
      reactionName: "payments-dispute-evidence-submission",
      subscriptionVersion: 1,
      eventTypes: ["payments.payment-disputed"],
      order: 32,
      reactionHandlerSetNames: ["payments-dispute-evidence-submission"],
    },
  ],
  projectionGroups: [
    {
      projectionName: "payments-wallet-funding-projection",
      sourceContextNames: ["payments"],
      ownedTables: ["payments_wallet_funding_pages"],
      requiredDuringBootstrap: false,
      resetStrategy: "truncate-owned-tables",
    },
    {
      projectionName: "platform-policy-document-projection",
      sourceContextNames: ["payments"],
      ownedTables: ["platform_policy_documents", "platform_policy_document_history"],
      requiredDuringBootstrap: false,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "payments-order-input-projection",
      sourceContextNames: ["ordering"],
      ownedTables: ["payments_order_inputs"],
      requiredDuringBootstrap: true,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "payments-fulfillment-dispute-evidence-source-projection",
      sourceContextNames: ["fulfillment"],
      ownedTables: ["payments_fulfillment_dispute_evidence_sources"],
      requiredDuringBootstrap: false,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "payments-support-refund-effect",
      sourceContextNames: ["platform-operations", "fulfillment"],
      ownedTables: ["payments_support_refund_effects", "payments_return_label_sources"],
      requiredDuringBootstrap: false,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "payments-order-cancellation-refund-effect",
      sourceContextNames: ["ordering", "payments"],
      ownedTables: ["payments_order_cancellation_refund_effects"],
      requiredDuringBootstrap: false,
      resetStrategy: "replay-only",
    },
    {
      projectionName: "payments-payment-projection",
      sourceContextNames: ["payments"],
      ownedTables: ["payments_payment_orders", "payments_payment_pages"],
      requiredDuringBootstrap: false,
      resetStrategy: "truncate-owned-tables",
    },
    {
      projectionName: "payments-account-risk-source-projection",
      projectionRevision: 2,
      sourceContextNames: ["settlement", "payments"],
      ownedTables: ["payments_account_risk_sources"],
      requiredDuringBootstrap: false,
      resetStrategy: "truncate-owned-tables",
    },
    {
      projectionName: "payments-dispute-evidence-submission",
      handlerKind: "reaction",
      sourceContextNames: ["payments"],
      ownedTables: [],
      requiredDuringBootstrap: false,
      resetStrategy: "replay-only",
    },
  ],
  hostPorts: [
    {
      portName: "walletFundingEligibilityResolver",
      providedBy: "identity",
      purpose: "Resolve account standing and active Payments Terms acceptance before wallet funding.",
    },
    {
      portName: "prepaidBalanceSwitch",
      providedBy: "settlement",
      purpose:
        "Say whether Settlement holds added funds now; absent or off refuses every wallet funding quote and charge.",
    },
    {
      portName: "prepaidHoldings",
      providedBy: "settlement",
      purpose:
        "Read what is left unspent of each funding from the Wallet stream before more money is taken; unbound, no funding is quoted or charged.",
    },
    {
      portName: "prepaidRefundAuthority",
      providedBy: "settlement",
      purpose: "Reserve, commit and release exact prepaid refunds; absent authority refuses all reservations.",
    },
    {
      portName: "processorGateway",
      providedBy: "platform-api",
      purpose: "Create and observe external payment processor intents from the API host.",
    },
    {
      portName: "webhookTelemetry",
      providedBy: "platform-api",
      purpose: "Record support-safe Stripe webhook failure classes, retry decisions, and provider event references.",
    },
    {
      portName: "providerModeObservation",
      providedBy: "platform-api",
      purpose: "Report the locally configured payment provider mode observation loaded once by the API host.",
    },
    {
      portName: "balanceCreditResolver",
      providedBy: "settlement",
      purpose:
        "Apply available settlement wallet balance as checkout credit without Payments querying Settlement storage.",
    },
    {
      portName: "checkoutProcessingFeePolicyResolver",
      providedBy: "commercial-terms",
      purpose:
        "Resolve the runtime-configurable checkout processing-fee policy at quote time without Payments querying Commercial Terms storage.",
    },
    {
      portName: "notificationOutbox",
      providedBy: "platform-worker",
      purpose: "Durable outbound notification outbox consumed only by payment and refund event projectors.",
    },
    {
      portName: "evidenceWindowProviderWrite",
      providedBy: "platform-runtime",
      purpose:
        "Journal admitted provider writes before send and resolve immutable operations through guarded recovery.",
    },
    {
      portName: "evidenceWindowCorrelation",
      providedBy: "platform-runtime",
      purpose:
        "Read the current admitted provider evidence window immediately before a provider call without gaining registration write authority.",
    },
    {
      portName: "listingPhotoDelivery",
      providedBy: "platform-api",
      purpose:
        "Read the public base Listing photos are served from now, so order photo galleries derive URLs from stored keys and never republish a recorded, account-prefixed or local URL.",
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
          routePath: "/account/payments/:id",
          methods: ["GET", "HEAD"],
          dependencies: [
            {
              readModelTable: "payments_payment_pages",
            },
          ],
        },
        {
          routePath: "/account/wallet-fundings/availability",
          methods: ["GET", "HEAD"],
          dependencies: [
            { readModelTable: "payments_wallet_funding_pages" },
            { targetContextName: "identity", readModelTable: "identity_accounts" },
            { targetContextName: "identity", readModelTable: "identity_consent_current_states" },
          ],
        },
        {
          routePath: "/account/checkout/status",
          methods: ["GET", "HEAD"],
          dependencies: [
            {
              readModelTable: "payments_order_inputs",
            },
            {
              targetContextName: "identity",
              readModelTable: "identity_consents",
            },
          ],
        },
        {
          routePath: "/account/checkout/preview-status",
          methods: ["GET", "HEAD"],
          dependencies: [{ targetContextName: "identity", readModelTable: "identity_consents" }],
        },
        {
          routePath: "/account/checkout/recovery",
          methods: ["GET", "HEAD"],
          dependencies: [
            { readModelTable: "payments_order_inputs" },
            { readModelTable: "payments_payment_pages" },
            { targetContextName: "identity", readModelTable: "identity_consents" },
          ],
        },
      ],
    },
    {
      mountPath: "/api/payments/provider",
      kind: "additional",
      requiresAuth: false,
    },
  ],
  anonymousRoutes: [
    {
      routePath: "/api/marketplace/payment-provider-mode",
      methods: ["GET"],
    },
  ],
  mcpCapabilities: {
    tools: [
      {
        name: "payments.start-payment-method-setup",
        ownerSlice: "payments",
      },
      {
        name: "payments.confirm-payment-method-setup",
        ownerSlice: "payments",
      },
      {
        name: "payments.get-payment",
        ownerSlice: "payments",
      },
      {
        name: "payments.get-refund-status",
        ownerSlice: "refunds",
      },
    ],
    resources: [
      {
        uriTemplate: "chase-sets://payments/{accountId}/payments/{paymentId}",
        ownerSlice: "payments",
      },
    ],
  },
  readAfterWriteRouteInventory: [
    ...payments.readAfterWriteRouteInventory,
    {
      id: "payments.terms-to-checkout-preview",
      owner: "payments",
      risk: "critical",
      freshnessSlo: { flowClass: "critical-customer-handoff", p95Ms: 1000, p99Ms: 2250 },
      source: {
        routeId: "account-consents",
        actions: ["Accept the Terms of Service and return to checkout"],
        command: "Identity RecordConsent",
      },
      destination: {
        routeId: "buy-checkout-session",
        apiContextName: "payments",
        apiRoutePath: "/account/checkout/preview-status",
        readModelTables: ["identity_consents"],
        transientRecovery: {
          kinds: "refreshable-catching-up",
          behavior:
            "Checkout forwards the acceptance receipt to the preview. Wait for the payer's Terms before offering balance credit and retry the read if it is behind.",
        },
      },
      proof: {
        tests: [
          "deployables/platform-api/__tests__/read-after-write-live-waits.test.ts",
          "deployables/corten-pilot/marketplace/src/tests.rs: agreement_review_posts_only_the_document_shown_and_returns_to_a_known_page",
        ],
      },
    },
    {
      id: "payments.terms-to-checkout-recovery",
      owner: "payments",
      risk: "critical",
      freshnessSlo: { flowClass: "critical-customer-handoff", p95Ms: 1000, p99Ms: 2250 },
      source: {
        routeId: "account-consents",
        actions: ["Accept or withdraw the Terms of Service"],
        command: "Identity RecordConsent or WithdrawConsent",
      },
      destination: {
        routeId: "account-payment-new",
        apiContextName: "payments",
        apiRoutePath: "/account/checkout/recovery",
        readModelTables: ["payments_order_inputs", "payments_payment_pages", "identity_consents"],
        transientRecovery: {
          kinds: "refreshable-catching-up",
          behavior:
            "A recovery request carrying the receipt waits for the payer's Terms before returning payment options. Retry the read if it times out, not the payment.",
        },
      },
      proof: {
        tests: [
          "bounded-contexts/payments/features/payments/api/route.test.ts",
          "deployables/platform-api/__tests__/read-after-write-live-waits.test.ts",
        ],
      },
    },
    {
      id: "payments.payments-terms-to-funding-availability",
      owner: "payments",
      risk: "critical",
      freshnessSlo: { flowClass: "critical-customer-handoff", p95Ms: 1000, p99Ms: 2250 },
      source: {
        routeId: "account-consents",
        actions: ["Accept the Payments Terms and return to Add funds"],
        command: "Identity RecordConsent",
      },
      destination: {
        routeId: "account-desk-money",
        apiContextName: "payments",
        apiRoutePath: "/account/wallet-fundings/availability",
        readModelTables: ["payments_wallet_funding_pages", "identity_accounts", "identity_consent_current_states"],
        transientRecovery: {
          kinds: "refreshable-catching-up",
          behavior:
            "Add funds under Money checks availability with the receipt for the account's Payments Terms. On timeout it offers a fresh read without starting a funding.",
        },
      },
      proof: {
        tests: [
          "deployables/platform-api/__tests__/read-after-write-live-waits.test.ts",
          "deployables/corten-pilot/marketplace/src/tests.rs: agreement_review_keeps_the_checked_shortfall_and_way_back_from_add_funds and agreement_review_posts_only_the_document_shown_and_returns_to_a_known_page",
        ],
      },
    },
  ],
  mutationConsistencyInventory: [
    {
      id: "payments.wallet-funding-command-snapshots",
      owner: "payments",
      risk: "critical",
      strategy: "snapshot-return",
      surfaces: [
        "api-route:bounded-contexts/payments/features/wallet-funding/api/route.ts:POST /wallet-fundings",
        "api-route:bounded-contexts/payments/features/wallet-funding/api/route.ts:POST /wallet-fundings/:fundingId/check",
        "api-route:bounded-contexts/payments/features/wallet-funding/api/route.ts:POST /wallet-fundings/:fundingId/refunds",
      ],
      visibleDestination: {
        description: "Funding and refund requests return their authoritative aggregate state, not a projection reread.",
      },
      proof: {
        authoritativeResponse:
          "The Wallet Funding command result and refund operation are loaded from the event stream before returning.",
        tests: ["bounded-contexts/payments/features/wallet-funding/api/runtime.test.ts"],
      },
    },
    {
      id: "payments.payment-command-snapshots",
      owner: "payments",
      risk: "critical",
      strategy: "snapshot-return",
      surfaces: [
        "api-route:bounded-contexts/payments/features/payments/api/route.ts:POST /checkout/recover",
        "api-route:bounded-contexts/payments/features/payments/api/route.ts:POST /payments",
      ],
      visibleDestination: {
        description:
          "Payment creation and recovery API calls return the Payments-owned payment detail snapshot and command receipt used by browser routes to continue into payment detail.",
      },
      proof: {
        authoritativeResponse:
          "The Payments runtime builds the returned payment detail from the same command path that creates the processor payment session; the platform API attaches the Payments commit receipt headers to the response.",
        tests: ["bounded-contexts/payments/features/payments/api/route.test.ts"],
      },
    },
    {
      id: "payments.method-api-snapshots",
      owner: "payments",
      risk: "important",
      strategy: "snapshot-return",
      surfaces: [
        "api-route:bounded-contexts/payments/features/payments/api/route.ts:POST /payment-methods/:instrumentId/default",
        "api-route:bounded-contexts/payments/features/payments/api/route.ts:POST /payment-methods/:instrumentId/remove",
        "api-route:bounded-contexts/payments/features/payments/api/route.ts:POST /payment-methods/reconcile",
        "api-route:bounded-contexts/payments/features/payments/api/route.ts:POST /payment-methods/setup-sessions",
        "api-route:bounded-contexts/payments/features/payments/api/route.ts:POST /payment-methods/setup-sessions/:processorSetupReference/reconcile",
      ],
      visibleDestination: {
        description:
          "Saved payment setup, default, removal, and reconciliation responses return sanitized Payments-owned setup or saved-method snapshots directly from command-owned storage.",
      },
      proof: {
        authoritativeResponse:
          "The API serializes only user-visible setup and saved-method fields from Payments-owned rows after the provider/setup command completes; reconcile also returns the authoritative saved-method list snapshot.",
        tests: ["bounded-contexts/payments/features/payments/api/route.test.ts"],
      },
    },
    {
      id: "payments.refund-resume-command-snapshot",
      owner: "payments",
      risk: "critical",
      strategy: "snapshot-return",
      surfaces: ["api-route:bounded-contexts/payments/features/refunds/api/route.ts:POST /refunds/:refundId/resume"],
      visibleDestination: {
        description:
          "Resuming a parked refund returns what was decided for it: back in line with its recorded amount and processor idempotency key, already held by the processor, or left unchanged with the reason.",
      },
      proof: {
        authoritativeResponse:
          "The outcome is decided under the Payment lock from the locked provider operation and the refund stream, and is returned as decided, not reread from a projection.",
        tests: [
          "bounded-contexts/payments/features/refunds/api/route.test.ts",
          "bounded-contexts/payments/features/refunds/api/runtime.test.ts",
        ],
      },
    },
    {
      id: "payments.provider-webhook-internal",
      owner: "payments",
      risk: "internal",
      strategy: "non-user-visible",
      surfaces: ["api-route:bounded-contexts/payments/features/payments/api/route.ts:POST /webhooks"],
      exception: {
        owner: "payments",
        reason:
          "As of 2026-06-15 this is a provider-to-server webhook endpoint with no browser-visible destination; account payment and method pages read through their own GET/fresh-read or setup reconciliation paths.",
        reviewBy: "2026-09-30",
        issue: "#1828",
      },
    },
  ],
  deployableContributions: [
    {
      deployable: "marketplace-web",
      routes: [
        payments.accountPaymentRoute,
        payments.accountPaymentNewRoute,
        payments.accountPaymentMethodsRoute,
        payments.checkoutPaymentRoute,
      ],
    },
  ],
  shellContributions: [
    {
      deployable: "marketplace-web",
      slot: "account-menu",
      key: "payment-methods",
      label: "Payment methods",
      icon: "creditCard",
      href: "/account/payment-methods",
      order: 210,
      visibility: "signed-in",
      requiredPermissions: [],
      excludedRoleKeys: ["guest-buyer"],
    },
  ],
  directoryIntent: {
    "wallet-funding": {
      classification: "slice",
      purpose:
        "Own Wallet Funding card charges, fee quotes and reserved refund execution without order payments or wallet ledger writes.",
      expectedConsumers: ["platform-api", "platform-worker", "settlement"],
    },
    payments: {
      classification: "slice",
      purpose: "Own payments feature behavior, read models, and UI contracts for the payments context.",
      expectedConsumers: ["Internal payments module composition"],
    },
    refunds: {
      classification: "slice",
      purpose: "Own refunds feature behavior, read models, and UI contracts for the payments context.",
      expectedConsumers: ["Internal payments module composition"],
    },
    "request-support": {
      classification: "support",
      purpose: "Provide reusable request-support assets shared by payments-owned features and composition seams.",
      expectedConsumers: ["payments"],
      crossCuttingRuntimeComposition: true,
    },
    "runtime-support": {
      classification: "support",
      purpose: "Provide reusable runtime-support assets shared by payments-owned features and composition seams.",
      expectedConsumers: ["payments", "refunds", "wallet-funding"],
    },
    "seed-support": {
      classification: "support",
      purpose: "Provide reusable seed-support assets shared by payments-owned features and composition seams.",
      expectedConsumers: ["Multiple payments slices", "Deployable composition for payments"],
      crossCuttingRuntimeComposition: true,
    },
    routes: {
      classification: "routes",
      purpose: "Expose payments-owned route modules consumed by generated deployable adapters.",
      expectedConsumers: ["Generated deployable route adapters"],
    },
  },
  runtimeDeployables: ["platform-worker"],
  apiRuntimeProfiles: ["proof", "public"],
  workerRuntimeProfiles: ["proof", "public"],
};
