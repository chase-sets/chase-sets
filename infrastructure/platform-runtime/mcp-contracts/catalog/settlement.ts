import {
  type McpJsonSchemaProperty,
  type McpServiceDescriptor,
  arrayProperty,
  booleanProperty,
  idempotencyKeyProperty,
  integerProperty,
  objectSchema,
  nullableProperty,
  readTool,
  resource,
  service,
  stringProperty,
  writeTool,
} from "@chase-sets/platform-runtime/mcp-contracts/builders";

const settlementWalletOutputSchema = objectSchema(
  {
    accountId: stringProperty("Authenticated account scope."),
    wallet: {
      type: "object",
      description: "Settlement wallet balance row.",
      additionalProperties: true,
      required: ["account_id", "currency_code", "pending_balance_amount", "available_balance_amount"],
      properties: {
        account_id: stringProperty("Account that owns the wallet."),
        currency_code: stringProperty("Wallet currency code."),
        pending_balance_amount: stringProperty("Pending balance amount."),
        available_balance_amount: stringProperty("Available balance amount."),
        prepaid_balance_amount: stringProperty(
          "Money added by card and not yet spent. It pays for purchases and labels before available balance, is never paid out to a bank, and can only go back to the card it came from.",
        ),
      },
    },
  },
  ["accountId", "wallet"],
);

const settlementLedgerEntryOutputProperty: McpJsonSchemaProperty = {
  type: "object",
  description: "Settlement ledger entry row.",
  additionalProperties: true,
  required: ["ledger_entry_id", "account_id", "kind", "direction", "amount", "currency_code", "funds_status"],
  properties: {
    ledger_entry_id: stringProperty("Ledger entry identifier."),
    account_id: stringProperty("Account that owns the ledger entry."),
    kind: stringProperty("Ledger entry kind."),
    direction: stringProperty("Debit or credit direction."),
    amount: stringProperty("Ledger entry amount."),
    currency_code: stringProperty("Ledger entry currency code."),
    funds_status: stringProperty(
      "Funds status: pending, available, or prepaid for an entry that moved only money added by card.",
    ),
    prepaid_amount: stringProperty("The part of the amount that moved money added by card."),
  },
};

const settlementLedgerEntriesOutputSchema = objectSchema(
  {
    accountId: stringProperty("Authenticated account scope."),
    items: arrayProperty("Ledger entries visible to the actor.", settlementLedgerEntryOutputProperty),
    total: integerProperty("Total ledger entry count."),
    count: integerProperty("Returned ledger entry count."),
  },
  ["accountId", "items", "total", "count"],
);

const settlementPayoutOutputProperty: McpJsonSchemaProperty = {
  type: "object",
  description: "Settlement payout row.",
  additionalProperties: true,
  required: ["payout_id", "account_id", "amount", "currency_code", "status", "requested_at", "updated_at"],
  properties: {
    payout_id: stringProperty("Payout identifier."),
    account_id: stringProperty("Account that owns the payout."),
    amount: stringProperty("Payout amount."),
    currency_code: stringProperty("Payout currency code."),
    status: stringProperty("Payout lifecycle status."),
    requested_at: stringProperty("Payout request timestamp."),
    updated_at: stringProperty("Payout update timestamp."),
  },
};

const settlementPayoutsOutputSchema = objectSchema(
  {
    accountId: stringProperty("Authenticated account scope."),
    items: arrayProperty("Payouts visible to the actor.", settlementPayoutOutputProperty),
    total: integerProperty("Total payout count."),
    count: integerProperty("Returned payout count."),
    completeness: {
      type: "object",
      description: "Whether the payout summary is complete or capped.",
      additionalProperties: false,
      required: ["kind", "total"],
      properties: {
        kind: stringProperty("Summary completeness state."),
        total: integerProperty("Total actionable payout count."),
        cap: integerProperty("Summary hard cap when bounded."),
        reason: stringProperty("Reason the summary is bounded."),
      },
    },
    next_payout: nullableProperty({
      type: "object",
      description: "Next requested or in-transit payout.",
      additionalProperties: false,
      required: ["payout_id", "amount", "requested_amount", "fee_amount", "currency_code", "estimated_arrival_at"],
      properties: {
        payout_id: stringProperty("Payout identifier."),
        amount: stringProperty("Net payout amount."),
        requested_amount: stringProperty("Requested payout amount."),
        fee_amount: stringProperty("Payout fee amount."),
        currency_code: stringProperty("Payout currency code."),
        estimated_arrival_at: stringProperty("Estimated arrival timestamp."),
      },
    }),
    blocked_payouts: arrayProperty("Payouts requiring retry or reconciliation.", {
      type: "object",
      description: "Blocked payout summary row.",
      additionalProperties: false,
      required: ["payout_id", "account_id", "reference", "block_reason", "kind", "next_action", "observed_at"],
      properties: {
        payout_id: stringProperty("Payout identifier."),
        account_id: stringProperty("Account that owns the payout."),
        reference: stringProperty("Human payout reference."),
        block_reason: stringProperty("Provider-neutral blocked reason."),
        kind: stringProperty("Blocked payout kind."),
        next_action: stringProperty("Recommended next action."),
        observed_at: stringProperty("Timestamp the block was observed."),
      },
    }),
    availability: {
      type: "object",
      description: "Settlement payout availability.",
      additionalProperties: false,
      required: ["can_request", "unavailable_reasons", "unavailable_reason_details", "paused_until"],
      properties: {
        can_request: booleanProperty("Whether the actor may request a payout."),
        unavailable_reasons: arrayProperty("Availability reason codes.", stringProperty("Reason code.")),
        unavailable_reason_details: arrayProperty("Availability reason details.", {
          type: "object",
          description: "Availability reason detail.",
          additionalProperties: false,
          required: ["code", "message"],
          properties: {
            code: stringProperty("Reason code."),
            message: stringProperty("Human reason message."),
          },
        }),
        paused_until: nullableProperty({
          type: "string",
          description: "When the pause after a failed payout ends, or null.",
        }),
      },
    },
  },
  ["accountId", "items", "total", "count", "completeness", "next_payout", "blocked_payouts", "availability"],
);

const settlementPayoutOutputSchema = objectSchema(
  {
    accountId: stringProperty("Authenticated account scope."),
    payout: settlementPayoutOutputProperty,
  },
  ["accountId", "payout"],
);

const settlementPayoutReceiptOutputSchema = objectSchema(
  {
    accountId: stringProperty("Authenticated account scope."),
    id: stringProperty("Payout identifier."),
    payoutId: stringProperty("Payout identifier."),
    version: integerProperty("Committed payout stream version."),
    status: stringProperty("Payout lifecycle status."),
    resourceUri: stringProperty("MCP resource URI for the payout."),
    payout: settlementPayoutOutputProperty,
  },
  ["accountId", "id", "payoutId", "version", "status", "resourceUri", "payout"],
);

const settlementReadinessOutputProperty: McpJsonSchemaProperty = {
  type: "object",
  description: "Settlement payout readiness row.",
  additionalProperties: true,
  required: ["account_id", "status", "missing_requirements", "onboarding_status", "updated_at"],
  properties: {
    account_id: stringProperty("Account that owns the readiness row."),
    status: stringProperty("Provider-neutral payout readiness status."),
    missing_requirements: arrayProperty("Provider-neutral missing requirement keys.", stringProperty("Requirement.")),
    provider_reference: stringProperty("Provider connected account reference."),
    onboarding_status: stringProperty("Provider-neutral onboarding status."),
    updated_at: stringProperty("Last readiness update timestamp."),
  },
};

const settlementReadinessReceiptOutputSchema = objectSchema(
  {
    accountId: stringProperty("Authenticated account scope."),
    id: stringProperty("Account identifier."),
    status: stringProperty("Provider-neutral payout readiness status."),
    readiness: settlementReadinessOutputProperty,
    resourceUri: stringProperty("MCP resource URI for the settlement wallet."),
  },
  ["accountId", "id", "status", "readiness", "resourceUri"],
);

const settlementHostedOnboardingLinkOutputSchema = objectSchema(
  {
    accountId: stringProperty("Authenticated account scope."),
    id: stringProperty("Provider connected account reference."),
    providerReference: stringProperty("Provider connected account reference."),
    status: stringProperty("Provider-neutral payout readiness status."),
    url: stringProperty("Hosted provider onboarding URL."),
    expiresAt: stringProperty("Hosted onboarding link expiration timestamp."),
    readiness: settlementReadinessOutputProperty,
  },
  ["accountId", "id", "providerReference", "status", "url", "readiness"],
);

const settlementKeptFundingFactProperty: McpJsonSchemaProperty = {
  type: "object",
  description: "A kept Wallet Funding fact.",
  additionalProperties: true,
  required: ["event_id", "event_type", "account_id", "funding_id"],
  properties: {
    event_id: stringProperty("Event identifier of the kept fact. Operator actions name a fact by it."),
    event_type: stringProperty("Payments event type of the kept fact."),
    account_id: stringProperty("Account the fact belongs to."),
    funding_id: stringProperty("Wallet Funding Payment the fact is about."),
  },
};

const settlementPrepaidAttentionOutputSchema = objectSchema(
  {
    prepaid_balance_enabled: booleanProperty("Whether this deployment applies Wallet Funding facts to wallets."),
    kept_funding_fact_count: integerProperty("Wallet Funding facts not yet applied, waiting or held."),
    held_funding_fact_count: integerProperty("Kept facts held for an operator and never applied automatically."),
    held_funding_facts: arrayProperty(
      "One page of held facts, oldest first, each with why it is held and who set it aside.",
      settlementKeptFundingFactProperty,
    ),
    failing_funding_fact_count: integerProperty("Waiting facts that have failed at least once."),
    failing_funding_facts: arrayProperty(
      "One page of failing facts, each with how often it failed, why, and when it is tried again.",
      settlementKeptFundingFactProperty,
    ),
    kept_funding_fact_action_count: integerProperty("Operator actions recorded on kept facts."),
    kept_funding_fact_actions: arrayProperty(
      "One page of operator actions on kept facts, newest first, including facts since returned or applied.",
      {
        type: "object",
        description: "One operator action: who set a fact aside or returned it, why and when.",
        additionalProperties: true,
        required: ["action_id", "action", "event_id", "account_id", "funding_id", "reason", "at"],
        properties: {
          action_id: stringProperty("Action identifier."),
          action: stringProperty("set-aside, returned, or applied when a pass removed a set-aside fact."),
          event_id: stringProperty("Event identifier of the fact the action named."),
          account_id: stringProperty("Account the fact belongs to."),
          funding_id: stringProperty("Wallet Funding Payment the fact is about."),
          by: nullableProperty({ type: "string", description: "Operator user, or null for a pass." }),
          reason: stringProperty("Reason given for the action."),
          at: stringProperty("When the action was taken."),
        },
      },
    ),
    items: arrayProperty("Open refund reservations, refund exceptions and lost disputes, oldest first.", {
      type: "object",
      description: "Open Prepaid Balance item.",
      additionalProperties: true,
      properties: {},
    }),
    total: integerProperty("Total open item count."),
    count: integerProperty("Returned open item count."),
  },
  [
    "prepaid_balance_enabled",
    "kept_funding_fact_count",
    "held_funding_fact_count",
    "held_funding_facts",
    "failing_funding_fact_count",
    "failing_funding_facts",
    "kept_funding_fact_action_count",
    "kept_funding_fact_actions",
    "items",
    "total",
    "count",
  ],
);

const settlementKeptFundingFactActionInputSchema = objectSchema(
  {
    eventId: stringProperty("Event identifier of the kept fact, from the attention read."),
    reason: stringProperty("Why the operator takes this action, at most 500 characters. It is kept on record."),
    idempotencyKey: idempotencyKeyProperty(),
    confirmed: booleanProperty("Explicit confirmation of the requested action."),
    confirmationText: stringProperty("Exact confirmation text."),
  },
  ["eventId", "reason", "idempotencyKey", "confirmed", "confirmationText"],
);

const settlementKeptFundingFactActionOutputSchema = objectSchema(
  {
    outcome: stringProperty("set-aside or returned when the action was taken, refused when it was not."),
    reason: stringProperty(
      "Why the action was refused: not-found, already-held, not-failing, being-applied, already-applied, changed or not-set-aside.",
    ),
    retry_at: stringProperty("When a fact that is being applied can be asked about again."),
    event_id: stringProperty("Event identifier of the fact set aside."),
    account_id: stringProperty("Account of the fact set aside."),
    funding_id: stringProperty("Wallet Funding Payment of the fact set aside."),
    returned_fact_count: integerProperty("How many kept facts were returned to wait again."),
  },
  ["outcome"],
);

const settlementSupportHoldsOutputSchema = objectSchema(
  {
    items: arrayProperty("Holds that withhold the account's sales now, longest first, at most 100.", {
      type: "object",
      description: "One reason to hold one sale's funds.",
      additionalProperties: true,
      required: [
        "support_request_id",
        "hold_version",
        "order_id",
        "flow_type",
        "status",
        "resolution_type",
        "opened_at",
        "releasable",
      ],
      properties: {
        support_request_id: stringProperty("Hold identifier. A release names a hold by it."),
        hold_version: integerProperty("Version of the hold. A release names the version it ends."),
        order_id: stringProperty("Order whose funds are held."),
        flow_type: stringProperty(
          "What placed the hold: stripe-early-fraud-warning, stripe-chargeback, stripe-radar-review, or the support request's kind.",
        ),
        status: stringProperty("Where the dispute, review or support request stands."),
        resolution_type: nullableProperty({ type: "string", description: "How the support request was resolved." }),
        opened_at: stringProperty("When the hold was placed."),
        releasable: booleanProperty("Whether an operator may release the hold as it stands."),
      },
    }),
    total: integerProperty("Total hold count."),
  },
  ["items", "total"],
);

const settlementSupportHoldReleaseOutputSchema = objectSchema(
  {
    outcome: stringProperty("released, already-released when this version had been, or refused."),
    reason: stringProperty(
      "Why the release was refused: not-found, own-sale when one of the operator's accounts is part of the sale, accounts-unread when those accounts could not be checked and the release can be tried again, stale, not-held or in-progress.",
    ),
    support_request_id: stringProperty("Hold identifier."),
    hold_version: integerProperty("Version of the hold that was released."),
  },
  ["outcome"],
);

export const settlementService = {
  ...service(
    "settlement",
    "Settlement",
    "bounded-contexts/settlement",
    "Wallets, ledger entries, payout readiness, payout requests, and reconciliation.",
    "payouts.view",
    ["wallet"],
    {
      packageName: "@chase-sets/settlement",
    },
  ),
  tools: [
    {
      ...readTool(
        "settlement",
        "get-wallet",
        "Get Wallet",
        "Read account wallet balance, pending funds, and payout readiness.",
        "payouts.view",
        objectSchema({ accountId: stringProperty("Authenticated account scope.") }, ["accountId"]),
        "wallet",
        ["Use before payout setup, payout request, or reconciliation actions."],
      ),
      availability: "available",
      outputSchema: settlementWalletOutputSchema,
    },
    {
      ...readTool(
        "settlement",
        "list-ledger-entries",
        "List Ledger Entries",
        "Read account ledger entries that explain wallet balance changes.",
        "payouts.view",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            limit: integerProperty("Maximum number of ledger entries to return."),
            offset: integerProperty("Number of ledger entries to skip."),
          },
          ["accountId"],
        ),
        "ledger-entry",
        ["Use when explaining balance changes or payout availability."],
      ),
      availability: "available",
      outputSchema: settlementLedgerEntriesOutputSchema,
    },
    {
      ...readTool(
        "settlement",
        "list-payouts",
        "List Payouts",
        "Read account payout request history.",
        "payouts.view",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            limit: integerProperty("Maximum number of payouts to return."),
            offset: integerProperty("Number of payouts to skip."),
          },
          ["accountId"],
        ),
        "payout",
        ["Use to inspect payout history before requesting or reconciling payouts."],
      ),
      availability: "available",
      outputSchema: settlementPayoutsOutputSchema,
    },
    {
      ...readTool(
        "settlement",
        "get-payout",
        "Get Payout",
        "Read one payout by identifier.",
        "payouts.view",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            payoutId: stringProperty("Payout identifier."),
          },
          ["accountId", "payoutId"],
        ),
        "payout",
        ["Use to inspect payout status, provider references, or failure details."],
      ),
      availability: "available",
      outputSchema: settlementPayoutOutputSchema,
    },
    {
      ...readTool(
        "settlement",
        "list-prepaid-attention",
        "List Prepaid Balance Attention",
        "Read Prepaid Balance work across accounts: open refund and dispute items, kept Wallet Funding facts that are held or keep failing, and operator actions on kept facts.",
        "payouts.reconcile",
        objectSchema({
          limit: integerProperty("Maximum rows in each list, at most 200."),
          offset: integerProperty("Open items to skip."),
          heldOffset: integerProperty("Held facts to skip."),
          failingOffset: integerProperty("Failing facts to skip."),
          actionsOffset: integerProperty("Operator actions to skip."),
        }),
        "prepaid-balance-attention",
        [
          "Use before and after setting a kept Wallet Funding fact aside or returning it.",
          "A fact still listed as held after a set-aside is the only one to settle by hand.",
        ],
        "operator",
      ),
      availability: "available",
      outputSchema: settlementPrepaidAttentionOutputSchema,
    },
    {
      ...writeTool(
        "settlement",
        "set-aside-kept-funding-fact",
        "Set Aside Kept Funding Fact",
        "Hold the kept Wallet Funding fact an account is stuck on, so the account's other fundings are applied. Moves no money and records who did it and why.",
        "payouts.reconcile",
        settlementKeptFundingFactActionInputSchema,
        "kept-wallet-funding-fact",
        [
          "Use only for a failing fact whose recorded failure reason shows it can never be applied.",
          "Read the attention list again afterwards and settle by hand only a fact still listed as held.",
        ],
        "sensitive",
        "operator",
      ),
      availability: "available",
      outputSchema: settlementKeptFundingFactActionOutputSchema,
    },
    {
      ...writeTool(
        "settlement",
        "return-kept-funding-facts",
        "Return Kept Funding Facts",
        "Put the kept facts of a funding an operator set aside back to be applied, in the order they arrived. Moves no money and records who did it and why.",
        "payouts.reconcile",
        settlementKeptFundingFactActionInputSchema,
        "kept-wallet-funding-fact",
        ["Use once the cause of the failure is gone and nothing was settled by hand for the funding."],
        "sensitive",
        "operator",
      ),
      availability: "available",
      outputSchema: settlementKeptFundingFactActionOutputSchema,
    },
    {
      ...readTool(
        "settlement",
        "list-support-holds",
        "List Support Holds",
        "Read what holds an account's sales now: fraud warnings, disputes, reviews and support requests, and which of them an operator may release.",
        "payouts.platform.view",
        objectSchema({ accountId: stringProperty("Seller account whose holds to read.") }, ["accountId"]),
        "support-hold",
        ["Use before and after releasing a hold.", "An order waits for every one of its holds."],
        "operator",
      ),
      availability: "available",
      outputSchema: settlementSupportHoldsOutputSchema,
    },
    {
      ...writeTool(
        "settlement",
        "release-support-hold",
        "Release Support Hold",
        "End one hold on a seller's sale that nothing else will end. Moves no money: the sale still waits for its other holds, its delivery and its clearance window. For a support request, first check that the seller's part of the refund was charged or that none is due. Cannot be undone. Records who did it and why.",
        "payout-review-holds.manage",
        objectSchema(
          {
            accountId: stringProperty("Seller account the hold is on."),
            supportRequestId: stringProperty("Hold identifier, from the list read."),
            holdVersion: integerProperty(
              "Version of the hold, from the list read. A hold that changed since is refused.",
            ),
            reason: stringProperty("Why the operator releases the hold, at most 500 characters. It is kept on record."),
            idempotencyKey: idempotencyKeyProperty(),
            confirmed: booleanProperty("Explicit confirmation of the requested action."),
            confirmationText: stringProperty("Exact confirmation text."),
          },
          ["accountId", "supportRequestId", "holdVersion", "reason", "idempotencyKey", "confirmed", "confirmationText"],
        ),
        "support-hold",
        [
          "Use only after checking the payment, its disputes and its refunds.",
          "A hold that changes afterwards, such as a dispute that reopens, holds the sale again.",
        ],
        "sensitive",
        "operator",
      ),
      availability: "available",
      outputSchema: settlementSupportHoldReleaseOutputSchema,
    },
    {
      ...writeTool(
        "settlement",
        "request-payout",
        "Request Payout",
        "Request an account payout from available balance. If the outcome is unknown, do not request another under a new key until the first outcome is confirmed. Look at the account's payouts with settlement.list-payouts. That list can lag, so a payout that is missing from it may still exist.",
        "payouts.request",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            amount: stringProperty("Payout amount in decimal currency format."),
            reason: stringProperty("Business reason for payout request."),
            idempotencyKey: idempotencyKeyProperty(),
            confirmationText: stringProperty("Exact user or policy confirmation text."),
            dryRun: booleanProperty("Validate without requesting payout."),
          },
          ["accountId", "amount", "reason", "idempotencyKey", "confirmationText"],
        ),
        "payout",
        ["Use only after confirming available balance and payout readiness."],
        "sensitive",
      ),
      availability: "available",
      outputSchema: settlementPayoutReceiptOutputSchema,
    },
    {
      ...writeTool(
        "settlement",
        "refresh-readiness",
        "Refresh Payout Readiness",
        "Refresh payout readiness from the money movement provider.",
        "payouts.setup",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            providerReference: stringProperty("Optional expected connected payout account reference."),
            contactEmail: stringProperty("Optional account contact email for provider setup."),
            reason: stringProperty("Business reason for refreshing payout readiness."),
            idempotencyKey: idempotencyKeyProperty(),
            confirmationText: stringProperty("Exact user or policy confirmation text."),
            dryRun: booleanProperty("Validate without refreshing readiness."),
          },
          ["accountId", "reason", "idempotencyKey", "confirmationText"],
        ),
        "payout-readiness",
        ["Use when setup status appears stale or after provider onboarding."],
        "sensitive",
      ),
      availability: "available",
      outputSchema: settlementReadinessReceiptOutputSchema,
    },
    {
      ...writeTool(
        "settlement",
        "create-payout-onboarding-link",
        "Create Payout Onboarding Link",
        "Create a hosted provider onboarding link for account payout setup.",
        "payouts.setup",
        objectSchema(
          {
            accountId: stringProperty("Authenticated account scope."),
            returnUrl: stringProperty("HTTPS URL where the provider returns after onboarding."),
            refreshUrl: stringProperty("HTTPS URL where the provider sends expired-link recovery."),
            contactEmail: stringProperty("Optional account contact email for provider setup."),
            reason: stringProperty("Business reason for creating a hosted onboarding link."),
            idempotencyKey: idempotencyKeyProperty(),
            confirmationText: stringProperty("Exact user or policy confirmation text."),
            dryRun: booleanProperty("Validate without creating a hosted link."),
          },
          ["accountId", "returnUrl", "refreshUrl", "reason", "idempotencyKey", "confirmationText"],
        ),
        "payout-readiness",
        ["Use when an agent-driven account needs a hosted Stripe Connect onboarding handoff."],
        "sensitive",
      ),
      availability: "available",
      outputSchema: settlementHostedOnboardingLinkOutputSchema,
    },
  ],
  resources: [
    {
      ...resource(
        "settlement",
        "chase-sets://settlement/{accountId}/wallet",
        "Wallet",
        "Wallet, ledger summary, and payout state.",
        "payouts.view",
        ["Use for payout and reconciliation decisions."],
      ),
      availability: "available",
    },
    {
      ...resource(
        "settlement",
        "chase-sets://settlement/{accountId}/payouts/{payoutId}",
        "Payout",
        "Payout status, provider references, and failure details.",
        "payouts.view",
        ["Use for payout status and reconciliation decisions."],
      ),
      availability: "available",
    },
  ],
} as const satisfies McpServiceDescriptor;
