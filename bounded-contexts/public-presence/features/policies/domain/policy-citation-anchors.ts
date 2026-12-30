import type { PrivacyPilotEvidence } from "./privacy-policy-product-truth";

// Named evidence for the Seller Agreement and the Founders Offer Terms; other policies may cite
// the same names. A reference reads
// `file#name`, so moving cited code never changes a document. The token must occur exactly once in
// the file; `before` and `after` add its neighbouring lines. A renamed token fails instead of
// pointing at other code.
const listings = "bounded-contexts/marketplace/features/listings";
const policies = "bounded-contexts/public-presence/features/policies/domain";
const payoutSetup = "bounded-contexts/settlement/features/payout-readiness/domain/setup-progress.ts";
const payoutReadinessTests = "bounded-contexts/settlement/features/payout-readiness/domain/domain.test.ts";
const payoutRequest = "bounded-contexts/settlement/features/payouts/api/payout-request-lifecycle.ts";
const payoutRequestTests = "bounded-contexts/settlement/features/payouts/api/runtime.test.ts";
const accounts = "bounded-contexts/identity/features/accounts/domain/domain.ts";
const identityApi = "bounded-contexts/identity/api.ts";
const identityGlossary = "bounded-contexts/identity/GLOSSARY.md";
const foundersCohort = "bounded-contexts/identity/features/founders-cohort/domain/domain.ts";
const foundersClaim = "bounded-contexts/identity/features/founders-cohort/api/runtime.ts";
const foundersClaimReaction =
  "bounded-contexts/identity/features/founders-cohort/integrations/marketplace/founder-claim-reaction.ts";
const riskAlerts = "bounded-contexts/platform-operations/features/risk-alerts/read-model/projection.ts";
const reportedContent = "bounded-contexts/platform-operations/features/reported-content/api/contracts.ts";
const reportedContentProjection =
  "bounded-contexts/platform-operations/features/reported-content/read-model/projection.ts";
const listingEvidence = "bounded-contexts/marketplace/features/listing-evidence-policy/domain/policy.ts";
const sellerMetrics = "bounded-contexts/marketplace/features/seller-metrics/domain/behavioral-metrics-policy.ts";
const reportTests = "bounded-contexts/marketplace/features/reports/api/runtime.test.ts";
const listingDomain = `${listings}/domain/domain.ts`;
const listingTests = `${listings}/domain/domain.test.ts`;
const listingRuntime = `${listings}/api/runtime.ts`;
const listingRuntimeTests = `${listings}/api/runtime.test.ts`;
const feeLock = `${listings}/domain/fee-lock.ts`;
const feeQuotes = "bounded-contexts/marketplace/support/runtime-support/fee-quotes.ts";
const foundersAgreement =
  "bounded-contexts/commercial-terms/features/agreements/integrations/identity/founders-window-reaction.ts";
const termsResolver = "bounded-contexts/commercial-terms/features/resolutions/read-model/resolve.ts";
const salesFeePolicy = "bounded-contexts/commercial-terms/features/marketplace-sales-fee/domain/policy.ts";
const termsSeed = "bounded-contexts/commercial-terms/support/runtime-support/seed.ts";
const publicPolicyValuesTests = "bounded-contexts/public-presence/features/help/api/public-policy-values.test.ts";
const sellerAgreement = `${policies}/seller-agreement.ts`;
const termsOfService = `${policies}/terms-of-service.ts`;
const policyCorpus = "contracts/public-docs/policy-corpus.ts";
const offerEconomics = "docs/campaigns/offer-economics-claims-substantiation.md";
const stripePayments = "infrastructure/stripe-payments/index.ts";
const stripeConnect = "infrastructure/stripe-connect/index.ts";

export const policyCitationAnchors: readonly PrivacyPilotEvidence[] = [
  { ref: `${payoutSetup}#requirement-group-ids`, token: "export type MissingRequirementGroupId =", after: 5 },
  {
    ref: `${payoutSetup}#identity-and-business-requirement`,
    token: "function missingRequirementGroupId(requirement: string): MissingRequirementGroupId {",
    after: 26,
  },
  { ref: `${payoutSetup}#identity-and-business-step`, token: 'id: "identity-and-business",', after: 1 },
  {
    ref: `${payoutReadinessTests}#tax-id-requirement`,
    token: 'it("normalizes readiness requirements and provider references", () => {',
    after: 25,
  },
  { ref: `${payoutRequest}#setup-required`, token: 'if (readiness.status !== "ready") {', after: 13 },
  {
    ref: `${payoutRequest}#payout-and-fee-debits`,
    token: "ledgerEntryId: payoutDebitLedgerEntryId(payoutId),",
    before: 4,
    after: 29,
  },
  {
    ref: `${payoutRequestTests}#setup-required`,
    token: 'it("blocks payout requests until payout readiness is ready", async () => {',
  },
  { ref: `${accounts}#account-state`, token: "export type AccountState = Readonly<{", after: 12 },
  { ref: `${accounts}#suspend-command`, token: "export type SuspendAccountCommand = Readonly<{", after: 3 },
  { ref: `${accounts}#reactivate-command`, token: "export type ReactivateAccountCommand = Readonly<{", after: 3 },
  { ref: `${accounts}#close-command`, token: "export type CloseAccountCommand = Readonly<{", after: 3 },
  {
    ref: `${accounts}#enforcement-events`,
    token: 'export type AccountSuspendedEvent = DomainEvent<"identity.account.suspended", IdentityAcco',
    after: 2,
  },
  { ref: `${accounts}#suspend-decision`, token: 'case "SuspendAccount": {', after: 10 },
  { ref: `${accounts}#reactivate-decision`, token: 'case "ReactivateAccount": {', after: 14 },
  { ref: `${accounts}#close-decision`, token: 'case "CloseAccount": {', after: 10 },
  { ref: `${accounts}#enforcement-evolution`, token: 'case "identity.account.suspended":', after: 5 },
  { ref: `${accounts}#enforcement-record`, token: "function evolveAccountEnforcement(", after: 38 },
  { ref: `${identityApi}#founders-window-start`, token: "if (params.foundersBetaAccessStartedAt) {", after: 12 },
  { ref: `${identityGlossary}#founders-window`, token: "### Founders Window", after: 8 },
  { ref: `${foundersCohort}#claim-rules`, token: "export const FOUNDERS_COHORT_CAP = 500;", after: 54 },
  { ref: `${foundersClaim}#claim-founder-number`, token: "async function claimFounderNumber(", after: 45 },
  {
    ref: `${foundersClaimReaction}#qualifying-acts`,
    token: "export function buildFounderClaimReactionHandlers(claimFounderNumber: ClaimFounderNumber):",
    after: 27,
  },
  { ref: `${riskAlerts}#alert-signals`, token: "async function refreshAccountAlerts(", after: 85 },
  {
    ref: `${riskAlerts}#alert-thresholds`,
    token: "const chargeback30dCount = Number(row.chargeback_30d_count);",
    after: 84,
  },
  {
    ref: `${reportedContent}#action-status`,
    token: "export const REPORTED_CONTENT_STATUS_BY_ACTION: Readonly<",
    after: 12,
  },
  {
    ref: `${reportedContentProjection}#action-recorded`,
    token: '"platform-operations.reported-content.action-recorded": async (event) => {',
    after: 58,
  },
  {
    ref: `${listingEvidence}#launch-policy`,
    token: "export const LISTING_EVIDENCE_LAUNCH_POLICY_VALUE: ListingEvidencePolicyValue = {",
    after: 111,
  },
  { ref: `${sellerMetrics}#dispatch-window`, token: "dispatchWindowHours: number;", before: 1 },
  { ref: `${sellerMetrics}#launch-dispatch-window`, token: "dispatchWindowHours: 48," },
  {
    ref: `${sellerMetrics}#dispatch-window-bounds`,
    token: 'dispatchWindowHours: normalizeBoundedInteger(record.dispatchWindowHours, "Dispatch window',
    after: 3,
  },
  {
    ref: `${reportTests}#auto-unlist-threshold`,
    token: 'it("auto-unlists an active listing only when the distinct reporter window threshold is rea',
  },
  { ref: `${listingDomain}#create-command`, token: "export type CreateListingCommand = Readonly<{", after: 27 },
  { ref: `${listingDomain}#command-union`, token: "export type MarketplaceListingCommand =", after: 21 },
  { ref: `${listingDomain}#created-event`, token: "export type ListingCreatedEvent = DomainEvent<", after: 41 },
  { ref: `${listingDomain}#update-price`, token: 'case "UpdateListingPrice": {', after: 31 },
  { ref: `${listingDomain}#update-quantity`, token: 'case "UpdateListingQuantityCap": {', after: 33 },
  { ref: `${listingDomain}#update-purchase-limits`, token: 'case "UpdateListingPurchaseLimits": {', after: 10 },
  { ref: `${listingDomain}#withdraw`, token: 'case "WithdrawListing":', after: 3 },
  {
    ref: `${listingDomain}#created-evolution`,
    token: "export const evolveMarketplaceListing: AggregateEvolver<MarketplaceListingState, Marketpla",
    after: 42,
  },
  {
    ref: `${listingDomain}#purchase-limits-evolution`,
    token: 'case "marketplace.listing.purchase-limits-updated":',
    after: 4,
  },
  {
    ref: `${listingTests}#preserved-fee-locks`,
    token: 'it("preserves fee locks across photos, publish, pause, automated unlisting, and resume", (',
    after: 27,
  },
  {
    ref: `${listingTests}#terminal-withdrawal`,
    token: 'it("makes withdrawal terminal so relisting requires a new listing identity", () => {',
    after: 32,
  },
  {
    ref: `${listingRuntime}#current-quote`,
    token: "async function quoteListingTerms(accountId: string, priceAmount: string) {",
    after: 20,
  },
  { ref: `${listingRuntime}#supply-upsert`, token: "`INSERT INTO marketplace_supply_items (", before: 1, after: 38 },
  {
    ref: `${listingRuntime}#missing-supply`,
    token: 'if (params.publicationScope !== "channel-only") assertListingShippingMeasure(',
    before: 4,
  },
  {
    ref: `${listingRuntime}#create-listing`,
    token: 'if (params.publicationScope !== "channel-only") assertListingShippingMeasure(supply.produc',
    after: 72,
  },
  { ref: `${listingRuntime}#drive-bulk-price-updates`, token: "async function driveBulkPriceUpdates(", after: 105 },
  { ref: `${listingRuntime}#update-price`, token: "updateListingPrice: async (params, context) => {", after: 33 },
  {
    ref: `${listingRuntime}#bulk-price-updates`,
    token: "applyBulkListingPriceUpdates: async (params, context) => {",
    after: 75,
  },
  {
    ref: `${listingRuntime}#update-quantity`,
    token: "updateListingQuantityCap: async (params, context) => {",
    after: 76,
  },
  {
    ref: `${listingRuntimeTests}#changed-schedule`,
    token: 'it("keeps existing listing fee locks when management changes future terms", async () => {',
    after: 133,
  },
  {
    ref: `${feeLock}#fee-lock-snapshot`,
    token: "export type MarketplaceListingFeeTermsSnapshot = Readonly<{",
    after: 16,
  },
  { ref: `${feeLock}#price-edit-tranches`, token: "export function sameMarketplaceListingFeeTerms(", after: 29 },
  { ref: `${feeLock}#tranches-preserved`, token: "export function assertFeeLockTranchesPreserved(", after: 14 },
  { ref: `${feeLock}#quantity-resize`, token: "export function resizeMarketplaceListingFeeLocks(", after: 44 },
  { ref: `${feeQuotes}#quote-terms`, token: "export async function quoteMarketplaceTerms(", after: 25 },
  { ref: `${feeQuotes}#lock-from-quote`, token: "export function feeLockFromMarketplaceTermsQuote(", after: 19 },
  { ref: `${feeQuotes}#requote-lock`, token: "export function requoteMarketplaceListingFeeLock(", after: 22 },
  { ref: `${foundersAgreement}#create-agreement`, token: "await agreements.createAgreement(", after: 13 },
  { ref: `${termsResolver}#terms-basis`, token: "async function resolveListingTermsBasis(", after: 50 },
  {
    ref: `${termsResolver}#allowance-fallback`,
    token: "agreement?.shipping_allowance_percentage_bps ??",
    before: 1,
    after: 2,
  },
  {
    ref: `${salesFeePolicy}#launch-schedule`,
    token: "export const MARKETPLACE_SALES_FEE_SCHEDULE_LAUNCH_POLICY_VALUE: MarketplaceSalesFeeSchedu",
    after: 6,
  },
  {
    ref: `${termsSeed}#seed-schedule-call`,
    token: 'await seedMarketplaceSalesFeeScheduleIfMissing(services, context, "2026-07-03T00:00:00.000',
  },
  { ref: `${termsSeed}#seed-schedule`, token: "async function seedMarketplaceSalesFeeScheduleIfMissing(", after: 19 },
  {
    ref: `${publicPolicyValuesTests}#schedule-values`,
    token: '"commercial-terms.marketplace-sales-fee-schedule": {',
    after: 6,
  },
  {
    ref: `${publicPolicyValuesTests}#published-rate`,
    token: 'it("publishes only reviewed field-level permissions and derives processing fees", async ()',
    after: 3,
  },
  { ref: `${sellerAgreement}#fees-and-deductions`, token: 'id: "fees-and-deductions",', after: 24 },
  {
    ref: `${termsOfService}#wallet-and-marketplace-credit`,
    token: 'id: "cash-equivalent-and-marketplace-credit",',
    after: 20,
  },
  { ref: `${policyCorpus}#policy-routes`, token: "export const publicPolicyHrefsByKey = {", after: 8 },
  { ref: `${offerEconomics}#founders-fee-claim`, token: '## Claim 1a — "Founders lock 0% for 60 days"', after: 16 },
  {
    ref: `${offerEconomics}#founders-cohort-rules`,
    token: "- **Activation, numbering, and the 500 cap:** `bounded-contexts/identity/features/founders",
    after: 6,
  },
  {
    ref: `${stripePayments}#platform-held-charge`,
    token: "confirmation_token: input.confirmationTokenId,",
    before: 9,
    after: 11,
  },
  {
    ref: `${stripeConnect}#connected-account-transfer`,
    token: "async transferPlatformBalanceToConnectedAccount(input) {",
    after: 28,
  },
  {
    ref: "infrastructure/stripe-connect/index.ts#index-71a7b301b8",
    token: "  async function configureOnDemandPayouts(providerReference: string, idempotencyKey: string) {",
    before: 1,
    after: 87,
  },
  {
    ref: "infrastructure/stripe-connect/index.ts#index-21e23421d1",
    token: '      if (window && input.evidenceWindowSlot !== 3) throw new ProviderWriteRefused("invalid-identity");',
    before: 0,
    after: 31,
  },
  {
    ref: "bounded-contexts/settlement/features/payout-readiness/ui/payout-setup-page.tsx#payout-setup-page-47cdfe6cf2",
    token: "  return loadConnectAndInitialize({",
    before: 1,
    after: 45,
  },
  {
    ref: "bounded-contexts/checkout/features/sessions/api/route.ts#route-b115d7d7b0",
    token: "            shippingAddress: verification.shippingAddress,",
    before: 2,
    after: 87,
  },
  {
    ref: "bounded-contexts/payments/features/payments/domain/domain.ts#domain-d1fd33c42d",
    token: '    case "payments.payment.provider-session-attached.v1":',
    before: 0,
    after: 14,
  },
  {
    ref: "bounded-contexts/settlement/GLOSSARY.md#glossary-9f657587e7",
    token: "## Payout Release Hold",
    before: 0,
    after: 8,
  },
  {
    ref: "bounded-contexts/settlement/features/payout-readiness/api/runtime.ts#runtime-0d974120ae",
    token: "        const session = await deps.moneyMovementGateway.createPayoutSetupSession({",
    before: 20,
    after: 5,
  },
  {
    ref: "bounded-contexts/settlement/features/payouts/api/payout-request-lifecycle.ts#payout-request-lifecycle-acdedca9d2",
    token: "            ledgerEntryId: payoutDebitLedgerEntryId(payoutId),",
    before: 4,
    after: 29,
  },
  {
    ref: "bounded-contexts/settlement/features/payouts/api/payout-request-lifecycle.ts#payout-request-lifecycle-7b6eb57f95",
    token: "  async function commitPayoutRequest(",
    before: 0,
    after: 60,
  },
  {
    ref: "bounded-contexts/settlement/features/payouts/domain/reason-codes.ts#reason-codes-abac6a834c",
    token: "export const payoutUnavailableReasonLabels = {",
    before: 0,
    after: 13,
  },
  {
    ref: "bounded-contexts/settlement/GLOSSARY.md#glossary-dd01a112d8",
    token: "## Chargeback Clawback",
    before: 0,
    after: 8,
  },
  {
    ref: "infrastructure/stripe-connect/index.ts#index-6fa342cc82",
    token: "function requirementEntryIsAdvisory(entry: StripeRequirementEntry) {",
    before: 0,
    after: 46,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#wallet-adjustment-0f14f496f8",
    token: "export const WALLET_ADJUSTMENT_REASON_CODES = [",
    before: 0,
    after: 11,
  },
  {
    ref: "bounded-contexts/identity/features/accounts/api/account-closure.ts#account-closure-111d2cf856",
    token: " * Closes an account, unless its Wallet still holds or owes money. Nobody can sign in to a closed",
    before: 1,
    after: 37,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/read-model/closed-account-balances.ts#closed-account-balances-52c2d98510",
    token: "  prepaid_balance_amount: string;",
    before: 0,
    after: 29,
  },
  {
    ref: "bounded-contexts/commercial-terms/features/checkout-processing-fee/domain/policy.ts#policy-f119d8b309",
    token:
      "/** The launch values (290bps + $0.30 card, 50bps bank, 0bps credit) -- the migration's byte-identical seed and compiled fallback. */",
    before: 0,
    after: 11,
  },
  {
    ref: "bounded-contexts/identity/features/accounts/api/wallet-funding-eligibility.ts#wallet-funding-eligibility-61d9039a4c",
    token: "export function createIdentityWalletFundingEligibilityResolver(pool: PgTransactionalPool) {",
    before: 0,
    after: 17,
  },
  {
    ref: "bounded-contexts/payments/features/wallet-funding/api/runtime.ts#runtime-c22cf4edc2",
    token: "export interface WalletFundingEligibilityResolver {",
    before: 1,
    after: 3,
  },
  {
    ref: "bounded-contexts/payments/features/wallet-funding/api/runtime.ts#runtime-db0a6c5fd0",
    token: "  async function requireFundingOpen(accountId: AccountId) {",
    before: 0,
    after: 39,
  },
  {
    ref: "bounded-contexts/payments/features/wallet-funding/api/runtime.ts#runtime-47904ec9f5",
    token: '      if (operation.status === "failure-awaiting-release") {',
    before: 0,
    after: 29,
  },
  {
    ref: "bounded-contexts/payments/features/wallet-funding/api/runtime.ts#runtime-ede903175c",
    token: "          const credited = await authority.credit({",
    before: 5,
    after: 12,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/domain.ts#domain-8f8d7fcfc3",
    token: '    case "CreditPrepaidRefundFailure": {',
    before: 0,
    after: 69,
  },
  {
    ref: "bounded-contexts/settlement/GLOSSARY.md#glossary-7eb72d5c97",
    token: "A **Wallet** is the balance container for an account within the marketplace ledger.",
    before: 2,
    after: 0,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#a-0020-wallet-adjustment-authority-and-balance-types-789748a638",
    token:
      'An **available adjustment credit** is ordinary available wallet balance. It is spendable against `platform-purchase` debits and payoutable under the same payout-readiness and clearance rules as any other available balance (`bounded-contexts/settlement/features/wallets/domain/clearance-policy.ts`, `funds-hold-policy.ts`). This ADR does not create a second, adjustment-specific clearance window. An adjustment credit posts with `fundsStatus: "available"` by default, because it is an already-approved correction rather than new unclearanced sale proceeds; a future implementation slice may choose `"pending"` for a specific reason code only with documented evidence that the risk profile warrants it. Per the existing Wallet invariant, an available adjustment credit offsets a Negative Balance before any remainder becomes payout-eligible, the same as sale proceeds and shipping allowances (Settlement `GLOSSARY.md`, Negative Balance notes).',
    before: 0,
    after: 0,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#a-0020-wallet-adjustment-authority-and-balance-types-d471c8000f",
    token: "### Distinguished from Marketplace Credit",
    before: 0,
    after: 8,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#a-0020-wallet-adjustment-authority-and-balance-types-8b3eddc788",
    token: "### Reason codes (closed taxonomy)",
    before: 0,
    after: 17,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#a-0020-wallet-adjustment-authority-and-balance-types-1114fd5852",
    token: "### Lifecycle",
    before: 0,
    after: 8,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#wallet-adjustment-6188aa7c47",
    token: "function elevationReasonsFor(",
    before: 0,
    after: 16,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#wallet-adjustment-62408f736b",
    token: "        reasonCode !== WALLET_ADJUSTMENT_DETAIL_REQUIRED_REASON_CODE || explanation !== null,",
    before: 1,
    after: 2,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#wallet-adjustment-ed63ffb7d6",
    token: "      const firstApprovedBy = state.approvedBy;",
    before: 0,
    after: 16,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#wallet-adjustment-1b89ac3687",
    token:
      "/** Who may give an approval: never the requester, and never a person whose own account the money moves on. */",
    before: 0,
    after: 19,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment-controls-policy.ts#wallet-adjustment-controls-policy-35887ad87f",
    token: "/**",
    before: 0,
    after: 14,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment-controls-policy.ts#wallet-adjustment-controls-policy-122a509546",
    token: '  policyKey: "settlement.wallet-adjustment-controls",',
    before: 1,
    after: 6,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/api/wallet-adjustment-route.ts#wallet-adjustment-route-86d31bb9ab",
    token: "        selfBenefiting: targetAccountId === access.actor.accountId,",
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/api/wallet-adjustment-route.ts#wallet-adjustment-route-e02f3152a6",
    token: "          selfBenefiting: targetAccountId === access.actor.accountId,",
    before: 0,
    after: 0,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#a-0020-wallet-adjustment-authority-and-balance-types-1cd5bcb6bf",
    token: "### Reason codes (closed taxonomy)",
    before: 0,
    after: 15,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#a-0020-wallet-adjustment-authority-and-balance-types-58afe98e44",
    token:
      "2. **Approved** — a *different* authorized operator approves the request. Self-approval is never permitted.",
    before: 0,
    after: 1,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#a-0020-wallet-adjustment-authority-and-balance-types-2b97ac5991",
    token: "### Immutability and reversal",
    before: 0,
    after: 2,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#a-0020-wallet-adjustment-authority-and-balance-types-75e67ab1e0",
    token:
      '4. **Posted** — approval triggers exactly one `PostLedgerEntry` command against the Wallet aggregate with `kind: "adjustment"`, producing the existing `settlement.wallet.ledger-entry-posted` event. A retry of an already-posted adjustment returns the existing result; it never posts twice.',
    before: 0,
    after: 2,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#a-0020-wallet-adjustment-authority-and-balance-types-600715219e",
    token:
      "Posted Wallet Adjustments, like all Settlement ledger entries, are never edited or deleted. A correction to a posted Wallet Adjustment is a new, linked, opposite-direction Wallet Adjustment referencing the original — the same pattern the existing `payout-reversal` ledger kind and chargeback-clawback release already use. The reversal preserves both entries and restores the balance the original entry would have left had it never posted.",
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/settlement/GLOSSARY.md#glossary-218aafdb9f",
    token:
      "- New sale proceeds and shipping allowances offset a Negative Balance before any remaining funds enter normal payout release holds.",
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/settlement/GLOSSARY.md#glossary-7f32e737d0",
    token: "## Label Postage Debit",
    before: 0,
    after: 8,
  },
  {
    ref: "bounded-contexts/settlement/GLOSSARY.md#glossary-93aee95b76",
    token: "## Negative Balance",
    before: 0,
    after: 8,
  },
  { ref: "bounded-contexts/settlement/GLOSSARY.md#glossary-a8795e6aa5", token: "## Collections", before: 0, after: 8 },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#a-0020-wallet-adjustment-authority-and-balance-types-e406a68855",
    token: "### Negative balance and approval matrix",
    before: 0,
    after: 12,
  },
  {
    ref: "deployables/corten-pilot/marketplace/src/money.rs#money-09ae1e79ea",
    token: "    let adjustment = async {",
    before: 1,
    after: 11,
  },
  {
    ref: "bounded-contexts/platform-operations/features/support-requests/domain/common.ts#common-d7c1851488",
    token: 'import type { EventStoreContext } from "@chase-sets/event-core/storage";',
    before: 0,
    after: 74,
  },
  {
    ref: "bounded-contexts/identity/features/accounts/domain/domain.ts#domain-72c9893255",
    token: "  status: AccountStatus;",
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/identity/features/accounts/domain/domain.ts#domain-3566e1707e",
    token: "export type SuspendAccountCommand = Readonly<{",
    before: 0,
    after: 11,
  },
  {
    ref: "bounded-contexts/identity/features/accounts/domain/domain.ts#domain-694810faf9",
    token: '    case "SuspendAccount": {',
    before: 0,
    after: 36,
  },
  {
    ref: "bounded-contexts/identity/features/accounts/domain/domain.ts#domain-db1de61976",
    token: '    case "identity.account.suspended":',
    before: 0,
    after: 5,
  },
  {
    ref: "bounded-contexts/identity/features/accounts/domain/domain.ts#domain-7a69c61c5c",
    token: "  lastEnforcementAction: AccountEnforcementAction | null;",
    before: 0,
    after: 2,
  },
  {
    ref: "bounded-contexts/identity/features/accounts/domain/domain.ts#domain-a065b32412",
    token:
      'export type AccountSuspendedEvent = DomainEvent<"identity.account.suspended", IdentityAccountSuspendedPayload>;',
    before: 0,
    after: 2,
  },
  {
    ref: "bounded-contexts/identity/features/accounts/domain/domain.ts#domain-9f731621e3",
    token: "    lastEnforcementAction: action,",
    before: 3,
    after: 3,
  },
  {
    ref: "bounded-contexts/identity/features/consents/domain/terms-of-service-policy.ts#terms-of-service-policy-188cedbe48",
    token: " * A PLACEHOLDER DEFAULT IS NOT AN ACTIVE VERSION. Nothing in requirement",
    before: 0,
    after: 31,
  },
  {
    ref: "bounded-contexts/identity/features/consents/read-model/terms-acceptance.ts#terms-acceptance-ed0d819cdc",
    token: " * Resolves whether a subject (user and/or account) has accepted the currently",
    before: 0,
    after: 1,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#a-0020-wallet-adjustment-authority-and-balance-types-edc9946fd6",
    token:
      "| `other-with-required-detail` | Catch-all. The only reason code where a mandatory free-text explanation is required in addition to the code; every other code may carry optional free-text detail but must not depend on it for its meaning. |",
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/payments/GLOSSARY.md#glossary-53ac3ca257",
    token: "## Marketplace Checkout Fee",
    before: 0,
    after: 2,
  },
  {
    ref: "bounded-contexts/auth/features/registration/ui/register-page.tsx#register-page-ac25e5f2a9",
    token: "type RegistrationDetails = Readonly<{",
    before: 0,
    after: 6,
  },
  {
    ref: "bounded-contexts/auth/features/registration/ui/register-page.tsx#register-page-c6e6c2d85f",
    token: "function RegistrationFormCard({",
    before: 0,
    after: 58,
  },
  {
    ref: "bounded-contexts/auth/features/registration/ui/register-page.tsx#register-page-aa6941a5f6",
    token: '      {method === "passkey" ? (',
    before: 0,
    after: 165,
  },
  {
    ref: "bounded-contexts/auth/support/api-support/registration-gates.ts#registration-gates-27b77eef2b",
    token: "export const DEFAULT_REGISTRATION_ADMISSION_CONFIG: RegistrationAdmissionConfig = {",
    before: 0,
    after: 4,
  },
  {
    ref: "bounded-contexts/auth/support/api-support/registration-gates.ts#registration-gates-310e62c003",
    token: "function waitlistFailure(): RegistrationGateFailure {",
    before: 0,
    after: 26,
  },
  {
    ref: "bounded-contexts/auth/support/api-support/register-routes.ts#register-routes-70f03469ed",
    token: "export function registerRegistrationRoutes(app: AuthApiApp, services: AuthServices) {",
    before: 0,
    after: 22,
  },
  {
    ref: "bounded-contexts/marketplace/features/offers/domain/domain.ts#domain-d064e5a843",
    token: "    .map((selection) => ({",
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/marketplace/features/offers/domain/domain.ts#domain-104cf5de02",
    token: "export type UpdateOfferPriceCommand = Readonly<{",
    before: 8,
    after: 26,
  },
  {
    ref: "bounded-contexts/ordering/features/orders/domain/domain.ts#domain-8756bea749",
    token: "  | MarkReadyForFulfillmentCommand;",
    before: 0,
    after: 37,
  },
  {
    ref: "bounded-contexts/ordering/features/orders/domain/domain.ts#domain-978c0d2994",
    token: "export type OrderPendingPaymentRecordedEvent = DomainEvent<",
    before: 2,
    after: 6,
  },
  {
    ref: "bounded-contexts/ordering/README.md#readme-611b0ec191",
    token:
      "Ordering owns the commercial commitment between buyer and seller after Checkout asks for orders grouped by seller account.",
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/ordering/README.md#readme-d30b0aa522",
    token: "4. A checkout session may produce one or more orders grouped by seller account.",
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/pricing/GLOSSARY.md#glossary-df6dbd5620",
    token: "## Market-Following Offer Target",
    before: 0,
    after: 2,
  },
  {
    ref: "bounded-contexts/ordering/GLOSSARY.md#glossary-afe6aa497b",
    token: "An **Order** is the commercial commitment between",
    before: 2,
    after: 5,
  },
  {
    ref: "bounded-contexts/ordering/GLOSSARY.md#glossary-e449501ac4",
    token: "## Self-Service Purchase Cancellation",
    before: 0,
    after: 10,
  },
  {
    ref: "contracts/public-docs/policy-corpus.ts#policy-corpus-aa8d28d53b",
    token: "export const publicPolicyKeys = [",
    before: 0,
    after: 20,
  },
  {
    ref: "bounded-contexts/public-presence/features/policies/domain/policy-registry.ts#policy-registry-42d7393d1e",
    token: "export const publicPolicyRegistry: readonly PublicPolicyRegistryEntry[] = [",
    before: 0,
    after: 8,
  },
  {
    ref: "bounded-contexts/marketplace/GLOSSARY.md#glossary-bc4fb0b7dd",
    token: "## Channel Activation",
    before: 0,
    after: 9,
  },
  {
    ref: "bounded-contexts/marketplace/GLOSSARY.md#glossary-b52f695f9c",
    token:
      "- The automatic removal records the threshold it used and the count of distinct reporting accounts. The window in force is reproduced from the policy's document history at the time the removal event was recorded, which is the time of the evaluation. That is not the event's `autoUnlistedAt`, which carries the sourcing Report's submission time, or the Listing's activation time when that is later, and can predate a revision.",
    before: 0,
    after: 13,
  },
  {
    ref: "bounded-contexts/marketplace/features/reports/domain/domain.ts#domain-bd6d64d54b",
    token: "export const marketplaceListingReportReasons = [",
    before: 1,
    after: 23,
  },
  {
    ref: "bounded-contexts/platform-operations/GLOSSARY.md#glossary-10c1f8860e",
    token:
      "**Reported Content** is a target-level Trust & Safety queue item created from Marketplace Report and Identity Account Profile Report facts. Its closed targets are `listing`, `review` and `account-profile`, and each target accepts exactly its own moderation actions (`features/reported-content/api/contracts.ts`). An `account-profile` target is the reported Account, which is also its owner. A target is actionable only once a report has queued it. Operators see the minimum reporter evidence: reporter kind, reason, details, submission time and a distinct reporter count, never a reporter identifier.",
    before: 2,
    after: 0,
  },
  {
    ref: "bounded-contexts/platform-operations/GLOSSARY.md#glossary-900aaaef61",
    token: "## Moderation Queue",
    before: 0,
    after: 2,
  },
  {
    ref: "bounded-contexts/public-presence/features/help/domain/articles/intellectual-property-and-dmca.en.md#intellectual-property-and-dmca-en-0e626a1175",
    token: "## Where to send a notice",
    before: 0,
    after: 4,
  },
  {
    ref: "bounded-contexts/marketplace/GLOSSARY.md#glossary-d4d01a332b",
    token: "## Order Capacity",
    before: 0,
    after: 11,
  },
  {
    ref: "bounded-contexts/marketplace/GLOSSARY.md#glossary-0f31aa548e",
    token:
      "An **Away Window** is a seller-scheduled future away period on Seller Listing Availability. It records a scope, a start instant and an optional end instant, so the covered sides disable and resume automatically. Old windows without a scope cover Listings only.",
    before: 1,
    after: 9,
  },
  {
    ref: "bounded-contexts/public-presence/features/developer-portal/domain/developer-manifest.ts#developer-manifest-8d7e97af87",
    token: "    portalUrl: `${baseUrl}/developers`,",
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/public-presence/features/developer-portal/domain/developer-manifest.ts#developer-manifest-4d43ac8996",
    token: "    mcp: {",
    before: 0,
    after: 4,
  },
  {
    ref: "bounded-contexts/identity/features/consents/domain/domain.ts#domain-f756ef44a1",
    token: '  status: "unrecorded",',
    before: 0,
    after: 44,
  },
  {
    ref: "bounded-contexts/identity/features/consents/api/route.ts#route-1c01f79912",
    token: "    return c.json({ items: result.items, total: result.total, count: result.items.length });",
    before: 1,
    after: 51,
  },
  {
    ref: "bounded-contexts/auth/features/registration/ui/register-page.tsx#register-page-1fc0f87d1b",
    token: "  function handleCompleted(methodCompleted: RegistrationMethod, event: FormEvent<HTMLFormElement>) {",
    before: 0,
    after: 41,
  },
  {
    ref: "bounded-contexts/platform-operations/GLOSSARY.md#glossary-7cb5beb754",
    token:
      "A **Support Request** is the Platform Operations-owned case through which an account and operators record evidence, responses, escalations, resolutions, returns, and closure for a marketplace support concern.",
    before: 2,
    after: 0,
  },
  {
    ref: "bounded-contexts/platform-operations/features/support-requests/domain/domain.ts#domain-ef1f863c98",
    token: "  type SupportFlowType,",
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/platform-operations/features/support-requests/domain/domain.ts#domain-751171112d",
    token: "      ? { ...item, satisfiedAt: submittedAt }",
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/platform-operations/features/support-requests/domain/domain.ts#domain-ae7b7e5fcb",
    token: "          resolvedByRole: response.submittedByRole,",
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/identity/features/consents/api/terms-route.ts#terms-route-0de5c36703",
    token: "  // value is structurally unreachable from this route.",
    before: 0,
    after: 59,
  },
  {
    ref: "bounded-contexts/identity/features/consents/read-model/terms-acceptance.ts#terms-acceptance-21252e4c84",
    token: " * Acceptance requires an exact match on both the canonical policy key and the",
    before: 0,
    after: 2,
  },
  {
    ref: "bounded-contexts/identity/features/consents/read-model/terms-acceptance.ts#terms-acceptance-4f2368f42f",
    token: " * A thin fail-closed wrapper over the generalized per-policy resolver: the",
    before: 0,
    after: 11,
  },
  {
    ref: "bounded-contexts/channels/GLOSSARY.md#glossary-ccd661015c",
    token: "A **Connector** is a client authorized for one Channel Connection through a",
    before: 2,
    after: 9,
  },
  {
    ref: "bounded-contexts/auth/docs/security-lifetimes.md#security-lifetimes-9a2d20a8a2",
    token:
      "Auth owns nine security-sensitive lifetimes: session tokens, account-selection tokens, magic links, WebAuthn/OTP challenges, social-login state, guest checkout tokens, and the three UCP OAuth token TTLs (access, refresh, authorization code).",
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/public-presence/features/waitlist/domain/common.ts#common-083038c1a1",
    token: " * Bucketed self-reported inventory size, captured only from sell/both-intent",
    before: 1,
    after: 12,
  },
  {
    ref: "bounded-contexts/public-presence/features/waitlist/domain/common.ts#common-764583cf91",
    token: "export type WaitlistSource = Readonly<{",
    before: 0,
    after: 8,
  },
  {
    ref: "bounded-contexts/public-presence/features/waitlist/domain/domain.ts#domain-8499d9ffcc",
    token: "export type WaitlistSignupState = Readonly<{",
    before: 0,
    after: 8,
  },
  {
    ref: "bounded-contexts/ordering/GLOSSARY.md#glossary-d471ea4f59",
    token: "- Orders store the resulting immutable tax snapshot.",
    before: 0,
    after: 2,
  },
  {
    ref: "bounded-contexts/platform-operations/features/support-requests/domain/common.ts#common-27d5f8db5d",
    token: '  | "payment-problem";',
    before: 0,
    after: 18,
  },
  {
    ref: "bounded-contexts/public-presence/docs/landing-page-analytics.md#landing-page-analytics-eeccbea75d",
    token: "Event details include:",
    before: 1,
    after: 6,
  },
  {
    ref: "docs/adr/0006-stripe-connect-custom-account-experience.md#a-0006-stripe-connect-custom-account-experience-468d09b317",
    token: "Data and security rules:",
    before: 0,
    after: 6,
  },
  {
    ref: "bounded-contexts/auth/support/social-login-support/providers.ts#providers-c4c5f54906",
    token: '        providerName: "google",',
    before: 1,
    after: 8,
  },
  {
    ref: "bounded-contexts/auth/support/social-login-support/providers.ts#providers-4e91340f86",
    token: '        providerName: "facebook",',
    before: 1,
    after: 7,
  },
  {
    ref: "bounded-contexts/auth/support/api-support/registration-gates.ts#registration-gates-019fd4ea75",
    token: 'export type RegistrationAdmissionMode = "invitation" | "open";',
    before: 0,
    after: 21,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/clearance-policy.ts#clearance-policy-1b70767a03",
    token: " * The settlement clearance policy: how long a seller's sale credit stays",
    before: 1,
    after: 12,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/integrations/account-risk-source/account-risk-source-projection.ts#account-risk-source-projection-8dcb348bde",
    token: "type ShippingAddressSnapshot = Readonly<{",
    before: 0,
    after: 45,
  },
  {
    ref: "bounded-contexts/platform-operations/features/support-requests/domain/common.ts#common-94939fc873",
    token: 'import type { EventStoreContext } from "@chase-sets/event-core/storage";',
    before: 0,
    after: 25,
  },
  {
    ref: "infrastructure/ses-email/index.ts#index-258af99ef1",
    token: 'import { createVerify } from "node:crypto";',
    before: 0,
    after: 6,
  },
  {
    ref: "infrastructure/twilio-messaging/index.ts#index-b899cb61b2",
    token: 'import { createHmac, timingSafeEqual } from "node:crypto";',
    before: 0,
    after: 19,
  },
  {
    ref: "infrastructure/easypost-postage/index.ts#index-a72dc926ca",
    token: "function normalizeText(value: string, fieldName: string) {",
    before: 2,
    after: 21,
  },
  {
    ref: "bounded-contexts/public-presence/docs/landing-page-analytics.md#landing-page-analytics-58edb5b326",
    token: "Public Presence landing-page analytics are provider-neutral.",
    before: 0,
    after: 4,
  },
  {
    ref: "infrastructure/stripe-payments/index.ts#index-fa7fbb775e",
    token: "  function replayablePaymentRequest(input: CreateProcessorPaymentInput) {",
    before: 0,
    after: 21,
  },
  {
    ref: "bounded-contexts/marketplace/GLOSSARY.md#glossary-2560fdda19",
    token: "## Listing Price",
    before: 1,
    after: 0,
  },
  {
    ref: "bounded-contexts/public-presence/docs/landing-page-analytics.md#landing-page-analytics-5b835361c7",
    token:
      "The UI emits browser `CustomEvent` events named `chase-sets:waitlist-analytics` and also pushes the same bounded detail object into `window.dataLayer` when a deployable provides one. This keeps the bounded context testable without adding a vendor SDK, cookie, or third-party script.",
    before: 0,
    after: 0,
  },
  {
    ref: "docs/adr/0006-stripe-connect-custom-account-experience.md#a-0006-stripe-connect-custom-account-experience-d4349783bf",
    token:
      "The launch implementation must preserve the existing money movement strategy. Chase Sets intentionally holds purchase funds on the platform, posts sale wallet credit in Settlement, and moves funds to a connected payout account only when an eligible account requests an on-demand payout. The Connect account experience changes how accounts complete payout setup and account management, not charge type, wallet ownership, payout release rules, or platform-balance funding assumptions.",
    before: 0,
    after: 0,
  },
  {
    ref: "docs/adr/0006-stripe-connect-custom-account-experience.md#a-0006-stripe-connect-custom-account-experience-51f9da08ae",
    token:
      "Chase Sets chooses Stripe embedded components over full raw API onboarding because the product needs a Chase Sets-owned account workflow, not a Chase Sets-owned verification system. Embedded components keep the account operator in Chase Sets while Stripe continues to render localized requirement collection, verification validation, document upload, service-agreement presentation, and payout destination handling. Full raw API onboarding would add materially more compliance, localization, validation, support, and data-handling responsibility without improving the core marketplace payout workflow.",
    before: 0,
    after: 0,
  },
  {
    ref: "docs/adr/0006-stripe-connect-custom-account-experience.md#a-0006-stripe-connect-custom-account-experience-00ad682cc7",
    token:
      "- Stripe owns verification rules, sensitive requirement collection, embedded component rendering, Stripe service-agreement presentation, payout destination tokenization, provider object state, and signed provider webhooks.",
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/auth/docs/security-lifetimes.md#security-lifetimes-78df92809d",
    token: "| Lifetime | Env var | Default | Bounds |",
    before: 0,
    after: 12,
  },
  {
    ref: "bounded-contexts/customer-feedback/features/privacy/domain/policy.ts#policy-7316b1e7dc",
    token: "const retentionDefaultValue: CustomerFeedbackRetentionPolicyValue = {",
    before: 0,
    after: 8,
  },
  {
    ref: "bounded-contexts/customer-feedback/features/privacy/domain/policy.ts#policy-24361f6d71",
    token: "export const customerFeedbackRetentionSchedule: readonly CustomerFeedbackRetentionRule[] = [",
    before: 0,
    after: 50,
  },
  {
    ref: "bounded-contexts/customer-feedback/docs/privacy-and-retention.md#privacy-and-retention-d41d08768d",
    token: "| Data class | Examples | Retention | Action and clock |",
    before: 0,
    after: 10,
  },
  {
    ref: "bounded-contexts/customer-feedback/docs/privacy-and-retention.md#privacy-and-retention-12963d8e93",
    token:
      "Customer Feedback owns this policy and its behavior. The implementation uses irreversible, attributed redaction facts plus projection masking. It does not introduce a platform-wide privacy framework or cryptographic erasure.",
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts#terms-of-service-412915db1d",
    token:
      '        "You must be at least 18 years old and able to form a binding contract to create a Chase Sets Account. You are responsible for the accuracy of the information you provide when you register, for keeping your contact information current, and for safeguarding your credentials, including any password, passkey, or API key. Chase Sets may screen registration and decline, delay, or condition an Account, including through an invitation or waitlist process. Notify Chase Sets promptly through a Support Request if you believe your Account or credentials have been compromised.",',
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/platform-operations/features/support-requests/domain/common.ts#common-610db7c77a",
    token:
      'export type SupportResponsibility = "seller" | "buyer" | "carrier" | "platform" | "shared" | "undetermined";',
    before: 0,
    after: 5,
  },
  {
    ref: "docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-d1fc3b33c7",
    token: "## Surfaces",
    before: 0,
    after: 16,
  },
  {
    ref: "docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-e26b4f9410",
    token: "- Same handler path into the owning bounded context.",
    before: 0,
    after: 4,
  },
  {
    ref: "docs/api/agent-connectors.md#agent-connectors-54a062cf67",
    token:
      "Every valid `GET /ucp/oauth/authorize` opens interactive OAuth Consent or sign-in, never a code callback. Invalid authorization requests retain their JSON 400 responses. Signed-out, agent-bearer, and guest-checkout actors are sent through sign-in. The browser shows the client-provided name, redirect origin, active account, and requested scopes. Only a same-origin native `POST /ucp/oauth/authorize` with a valid session-bound, single-use consent token and `decision=approve` returns a code. Deny returns `error=access_denied` with the original state. Consent expires after ten minutes; switching accounts starts a new authorization request. Token exchange, refresh, introspection, and revocation are unchanged.",
    before: 0,
    after: 7,
  },
  {
    ref: "infrastructure/platform-runtime/mcp-contracts.ts#mcp-contracts-6a20371d3a",
    token: "] as const satisfies readonly McpServiceDescriptor[];",
    before: 0,
    after: 17,
  },
  {
    ref: "infrastructure/platform-runtime/mcp-contracts.ts#mcp-contracts-8bf92fe95c",
    token: "export function flattenAvailableMcpTools(",
    before: 2,
    after: 8,
  },
  {
    ref: "bounded-contexts/public-presence/GLOSSARY.md#glossary-6181cc9ba2",
    token:
      "A **Developer Article** is a locale-specific guide for integrating with Chase Sets agent-facing protocols. Developer Articles compile from a corpus separate from consumer Help Articles and publish only through the readiness-gated Developer Portal.",
    before: 1,
    after: 10,
  },
  {
    ref: "infrastructure/platform-runtime/mcp-contracts.ts#mcp-contracts-3e477b0545",
    token: '  if (tool.permissionBoundary.scope !== "public" && actor === null) {',
    before: 0,
    after: 26,
  },
  {
    ref: "infrastructure/platform-runtime/mcp-contracts.ts#mcp-contracts-6e384577e9",
    token: "/**",
    before: 0,
    after: 35,
  },
  {
    ref: "bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md#agent-authentication-en-c37c137df3",
    token: "## The model in one paragraph",
    before: 0,
    after: 2,
  },
  {
    ref: "bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md#agent-authentication-en-6230dcca0b",
    token: "## The authorization flow",
    before: 0,
    after: 10,
  },
  {
    ref: "bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md#agent-authentication-en-f654ef50c4",
    token: "## After authorizing",
    before: 0,
    after: 2,
  },
  { ref: "bounded-contexts/identity/GLOSSARY.md#glossary-182120e9bb", token: "- density", before: 0, after: 50 },
  {
    ref: "bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md#agent-authentication-en-c19dd019c1",
    token:
      "Chase Sets authorizes agents with OAuth 2.0 Authorization Code and PKCE, following the Unified Commerce Protocol (UCP) conventions. Agent hosts connect as public clients: there is no client secret. A human authorizes the agent for a specific account and a specific set of scopes, and the agent receives an access token it presents as a bearer token to the MCP endpoint. This keeps the human in the loop for consent while letting the agent act within a bounded permission set.",
    before: 0,
    after: 36,
  },
  {
    ref: "infrastructure/platform-runtime/mcp-contracts.ts#mcp-contracts-806e786e5c",
    token: "export function authorizeMcpToolInvocation(",
    before: 2,
    after: 32,
  },
  {
    ref: "bounded-contexts/platform-operations/features/rate-limit-policy/domain/rate-limit-policy.ts#rate-limit-policy-5f1a7988d9",
    token: " * Platform Operations' rate-limit policy: one policy family covering every",
    before: 1,
    after: 16,
  },
  {
    ref: "bounded-contexts/platform-operations/features/rate-limit-policy/domain/rate-limit-policy.ts#rate-limit-policy-686d92136c",
    token: '  policyKey: "platform-operations.rate-limits",',
    before: 1,
    after: 27,
  },
  {
    ref: "infrastructure/platform-runtime/agent-guardrails.ts#agent-guardrails-9e944f3625",
    token: '  return sessionId.startsWith("ucp:") ? sessionId.slice("ucp:".length) || null : null;',
    before: 0,
    after: 24,
  },
  {
    ref: "docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-7fa855bab5",
    token: "The ChatGPT app uses mixed authentication:",
    before: 0,
    after: 2,
  },
  {
    ref: "docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-62eb082526",
    token:
      "ChatGPT OAuth does not replace UCP request signatures. If ChatGPT calls signed checkout completion or cancellation tools without `UCP-Agent`, HTTP Message Signature, `Content-Digest`, and idempotency headers, the MCP runtime returns a trusted checkout handoff instead of invoking headless money movement. Signed UCP agents keep the existing signed-write path and the Payments-owned completion decision.",
    before: 0,
    after: 11,
  },
  {
    ref: "docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-de615a2a3c",
    token:
      "Native `/mcp` is a separate Chase Sets operator/first-party bridge. It supports MCP `2025-06-18` and `2025-11-25` through legacy `initialize`, and `2026-07-28` through stateless per-request protocol metadata and `Mcp-Method`/`Mcp-Name` routing headers. The native bridge must not depend on `Mcp-Session-Id` or load-balancer affinity.",
    before: 0,
    after: 2,
  },
  {
    ref: "bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md#agent-authentication-en-8943e76e94",
    token: "## Request only the scopes you need",
    before: 0,
    after: 15,
  },
  {
    ref: "docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-d401003031",
    token: "## Native MCP Bridge",
    before: 0,
    after: 4,
  },
  {
    ref: "docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-fb2ecc40e5",
    token: "| Signatures, digest, replay plumbing | Infrastructure |",
    before: 0,
    after: 27,
  },
  {
    ref: "docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-3db2897091",
    token:
      "General response signing is not part of the v1 production baseline. UCP REST and MCP responses, including checkout, rely on HTTPS transport, OAuth/signed-request enforcement for protected writes, audit, and idempotency evidence. If a future agent profile requires response verification, define one response-signature scheme across REST and MCP before advertising it as a capability.",
    before: 0,
    after: 6,
  },
  {
    ref: "infrastructure/platform-runtime/mcp-contracts.ts#mcp-contracts-d1728d1e13",
    token: "export function authorizeMcpToolInvocation(",
    before: 2,
    after: 78,
  },
  {
    ref: "infrastructure/platform-runtime/agent-guardrails.ts#agent-guardrails-9cf1b3316a",
    token: "// Pure enforcement decision. Restrictions on rail/human-presence are evaluated before caps",
    before: 3,
    after: 108,
  },
  {
    ref: "docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-6a2b751a23",
    token: "- `/.well-known/oauth-authorization-server`: OAuth metadata for UCP identity linking.",
    before: 0,
    after: 4,
  },
  {
    ref: "docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-21bac16b90",
    token:
      "General response signing is not part of the v1 production baseline. UCP REST and MCP responses, including checkout, rely on HTTPS transport, OAuth/signed-request enforcement for protected writes, audit, and idempotency evidence. If a future agent profile requires response verification, define one response-signature scheme across REST and MCP before advertising it as a capability.",
    before: 0,
    after: 4,
  },
  {
    ref: "infrastructure/platform-runtime/agent-guardrails.ts#agent-guardrails-30e2233fd8",
    token: '  return sessionId.startsWith("ucp:") ? sessionId.slice("ucp:".length) || null : null;',
    before: 0,
    after: 138,
  },
  {
    ref: "docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-cbdce2d62a",
    token: "# UCP Agent Commerce Architecture",
    before: 0,
    after: 14,
  },
  {
    ref: "bounded-contexts/public-presence/GLOSSARY.md#glossary-e864472af7",
    token: "- The m86 certification readiness flag defaults off.",
    before: 2,
    after: 13,
  },
  {
    ref: "bounded-contexts/public-presence/features/policies/domain/agent-connector-terms.ts#agent-connector-terms-c499a72143",
    token: '    policyKey: "agent-connector-terms",',
    before: 0,
    after: 10,
  },
  {
    ref: "bounded-contexts/public-presence/features/policies/domain/policy-artifact.ts#policy-artifact-fb4ccb1764",
    token: "export function evaluatePublicPolicyPublicationReadiness(",
    before: 0,
    after: 60,
  },
  {
    ref: "bounded-contexts/authenticity/README.md#readme-850cca33c6",
    token: "Authenticity owns the judgment lifecycle for authenticity-checked orders: it",
    before: 0,
    after: 3,
  },
  {
    ref: "bounded-contexts/authenticity/features/cases/domain/domain.ts#domain-a2470276f0",
    token: '    case "RecordAuthenticityVerdict":',
    before: 0,
    after: 21,
  },
  {
    ref: "bounded-contexts/authenticity/features/cases/domain/case-primitives.ts#case-primitives-bbc9e0ae73",
    token: 'export const authenticityVerdicts = ["passed", "failed", "inconclusive"] as const;',
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/commercial-terms/features/authenticity-fee/domain/policy.ts#policy-b8e39abcbc",
    token: "export const AUTHENTICITY_FEE_LAUNCH_POLICY_VALUE: AuthenticityFeePolicyValue = {",
    before: 0,
    after: 11,
  },
  {
    ref: "bounded-contexts/commercial-terms/features/authenticity-fee/domain/policy.ts#policy-34fbeaefd3",
    token: '  policyKey: "commercial-terms.authenticity-fee",',
    before: 1,
    after: 7,
  },
  {
    ref: "bounded-contexts/checkout/features/sessions/domain/domain.ts#domain-48edd6622b",
    token: "            shippingAddress: normalizeShippingAddress(command.shippingAddress),",
    before: 1,
    after: 21,
  },
  {
    ref: "bounded-contexts/ordering/features/orders/domain/authenticity-check-fee.ts#authenticity-check-fee-c2df47b7cd",
    token: " * (order value at/above `optInThresholdAmount`) and the banded flat +",
    before: 0,
    after: 24,
  },
  {
    ref: "bounded-contexts/authenticity/README.md#readme-c9ee2f8b83",
    token: "- None wired yet. The case-opening command carries an order/listing snapshot",
    before: 0,
    after: 3,
  },
  {
    ref: "bounded-contexts/ordering/features/orders/api/authenticity-fee-policy-resolver.ts#authenticity-fee-policy-resolver-319cb022be",
    token: " * Ordering-owned port for resolving the authenticity-check fee policy at",
    before: 1,
    after: 10,
  },
  {
    ref: "bounded-contexts/authenticity/features/cases/domain/domain.ts#domain-9df855e3af",
    token: '    case "ReceiveAuthenticityCase":',
    before: 0,
    after: 11,
  },
  {
    ref: "bounded-contexts/authenticity/GLOSSARY.md#glossary-89ad4afaea",
    token: "- `authenticity.case.received` marks leg-1 (seller -> facility) delivery",
    before: 0,
    after: 4,
  },
  {
    ref: "bounded-contexts/authenticity/features/cases/domain/domain.ts#domain-bc0779e887",
    token: '    case "RecordAuthenticityVerdict":',
    before: 0,
    after: 50,
  },
  {
    ref: "bounded-contexts/authenticity/README.md#readme-bf31733d70",
    token: "1. A case follows exactly one path: `awaiting-inbound` -> `received` ->",
    before: 0,
    after: 3,
  },
  {
    ref: "bounded-contexts/authenticity/README.md#readme-e24be98f23",
    token: "- Verdict reactions such as refunds, risk flags, and moderation escalation",
    before: 0,
    after: 1,
  },
  {
    ref: "bounded-contexts/authenticity/features/cases/domain/domain.ts#domain-36b87fccbe",
    token: '    case "ReturnAuthenticityCase":',
    before: 0,
    after: 15,
  },
  {
    ref: "bounded-contexts/authenticity/features/cases/domain/case-primitives.ts#case-primitives-3ccde8e18b",
    token: "export const authenticityVerdictReasonCodes = [",
    before: 0,
    after: 6,
  },
  {
    ref: "bounded-contexts/authenticity/features/cases/domain/domain.ts#domain-9e81954b1c",
    token: '    case "ReturnAuthenticityCase":',
    before: 0,
    after: 5,
  },
  {
    ref: "bounded-contexts/authenticity/README.md#readme-d8aeba6366",
    token: "- Package movement, tracking, and delivery facts (Fulfillment)",
    before: 0,
    after: 2,
  },
  {
    ref: "bounded-contexts/authenticity/README.md#readme-ef1447bfe9",
    token: "   funds or creates review eligibility -- only leg-2 (facility -> buyer)",
    before: 0,
    after: 1,
  },
  {
    ref: "bounded-contexts/authenticity/features/cases/domain/domain.ts#domain-5f10de8493",
    token: "function validateEvidencePhotoRefs(evidencePhotoRefs: readonly string[]) {",
    before: 0,
    after: 5,
  },
  {
    ref: "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts#terms-of-service-9e9f846faf",
    token: '      id: "user-vs-user-dispute-release",',
    before: 0,
    after: 26,
  },
  {
    ref: "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts#terms-of-service-34ea7f2a9c",
    token:
      '        "Chase Sets provides the marketplace on an as-is, as-available basis and disclaims all warranties not expressly stated in these Terms, to the extent the law allows. Chase Sets does not warrant the authenticity, condition, or description of any Listing except through the optional authenticity-check service described in the Authenticity Service Terms (chasesets.com/authenticity-terms), and even that service is limited to the scope stated in those terms. To the extent the law allows, Chase Sets is not liable for indirect, incidental, special, consequential, or punitive damages, or for lost profits, arising from your use of the marketplace, and Chase Sets\' total liability to you for claims arising from these Terms is limited to the greater of the marketplace fees you paid Chase Sets on the transaction giving rise to the claim in the twelve months before the claim, or [LIABILITY-CAP-FLOOR-AMOUNT]. Nothing in this subject limits liability that the law does not allow Chase Sets to limit.",',
    before: 0,
    after: 0,
  },
  {
    ref: "bounded-contexts/checkout/features/sessions/ui/checkout-shipping-section.tsx#checkout-shipping-section-1852076c70",
    token: "        {authenticityCheckEligible && authenticityCheckOffer ? (",
    before: 0,
    after: 11,
  },
  {
    ref: "bounded-contexts/ordering/features/orders/api/runtime.ts#runtime-88b6605fb0",
    token: "  const serviceLevels = [",
    before: 0,
    after: 17,
  },
  {
    ref: "bounded-contexts/payments/features/payments/api/runtime.ts#runtime-52b0830ad8",
    token: "        if (replayable) {",
    before: 1,
    after: 44,
  },
  {
    ref: "infrastructure/stripe-payments/index.ts#index-5ac299395f",
    token: "  function replayablePaymentRequest(input: CreateProcessorPaymentInput) {",
    before: 0,
    after: 29,
  },
  {
    ref: "infrastructure/stripe-payments/index.ts#index-bfd1ba5037",
    token:
      '    const paymentReturnUrl = normalizeOptionalText(input.returnUrl) ?? "http://localhost/account/payments";',
    before: 2,
    after: 62,
  },
  {
    ref: "infrastructure/stripe-payments/index.ts#index-dac18a8396",
    token: "        const intent = await rawStripeRequest<StripePaymentIntentResponse>(",
    before: 0,
    after: 50,
  },
  {
    ref: "infrastructure/stripe-payments/index.ts#index-bfb8143d34",
    token: '    case "checkout.session.completed":',
    before: 0,
    after: 65,
  },
  {
    ref: "infrastructure/stripe-payments/index.ts#index-0e128b4c22",
    token: '    case "payment_intent.processing":',
    before: 0,
    after: 27,
  },
  {
    ref: "bounded-contexts/payments/features/payments/api/runtime.ts#runtime-eec83b9a3a",
    token: "          switch (webhookEvent.kind) {",
    before: 4,
    after: 49,
  },
  {
    ref: "infrastructure/stripe-payments/index.ts#index-1796ef466f",
    token: "function mapPaymentIntentReconciliationResult(",
    before: 0,
    after: 100,
  },
  {
    ref: "bounded-contexts/payments/features/payments/api/runtime.ts#runtime-87c39bf868",
    token:
      "function paymentCommandFromProviderResult(result: ProcessorPaymentReconciliationResult): PaymentCommand | null {",
    before: 1,
    after: 32,
  },
  {
    ref: "bounded-contexts/payments/features/payments/api/runtime.ts#runtime-7a0658dacc",
    token: "        candidate.payment_id,",
    before: 0,
    after: 45,
  },
  {
    ref: "bounded-contexts/payments/features/payments/domain/domain.ts#domain-0be9489857",
    token: '    case "RecordPaymentCapture": {',
    before: 0,
    after: 37,
  },
];
