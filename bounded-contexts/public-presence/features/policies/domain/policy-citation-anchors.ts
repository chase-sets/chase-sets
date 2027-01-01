import type { PrivacyPilotEvidence } from "./privacy-policy-product-truth";

// Named evidence for the Seller Agreement, the Founders Offer Terms, the Terms of Service and the
// Payments Terms; other policies may cite the same names. A reference reads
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
  {
    ref: `${accounts}#account-state-and-command-lifecycle`,
    token: "export type AccountState = Readonly<{",
    after: 60,
  },
  {
    ref: `${accounts}#account-enforcement-lifecycle`,
    token: "export type AccountSuspendedEvent =",
    after: 330,
  },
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
    token: "ledgerEntryId: payoutDebitLedgerEntryId(params.payoutId),",
    before: 6,
    after: 20,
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
  { ref: `${listingDomain}#command-union`, token: "export type MarketplaceListingCommand =", after: 22 },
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
    token: "await reconcileCriticalCommercialTermsPolicies(services, context);",
  },
  {
    ref: `${termsSeed}#seed-schedule`,
    token: "value: MARKETPLACE_SALES_FEE_SCHEDULE_LAUNCH_POLICY_VALUE,",
    before: 3,
    after: 6,
  },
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
  { ref: `${sellerAgreement}#fees-and-deductions`, token: 'id: "fees-and-deductions",', after: 12 },
  {
    ref: `${termsOfService}#wallet-and-marketplace-credit`,
    token: 'id: "wallet-and-payouts",',
    after: 32,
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
    ref: "infrastructure/stripe-connect/index.ts#embedded-account-session",
    token: "async function createEmbeddedAccountSession(",
    after: 41,
  },
  {
    ref: "infrastructure/stripe-connect/index.ts#hosted-account-link-onboarding",
    token: 'type: "account_onboarding",',
    before: 14,
    after: 17,
  },
  {
    ref: "bounded-contexts/settlement/features/payout-readiness/ui/payout-setup-page.tsx#load-stripe-connect",
    token: "return loadConnectAndInitialize({",
    before: 1,
    after: 45,
  },
  {
    ref: "bounded-contexts/checkout/features/sessions/api/route.ts#orders-created-before-payment-request",
    token: "const checkoutOrders = await createCheckoutOrdersThroughOrdering(c.req.raw, readySession, preview, {",
    after: 51,
  },
  { ref: "bounded-contexts/settlement/GLOSSARY.md#payout-release-hold", token: "## Payout Release Hold", after: 8 },
  {
    ref: "bounded-contexts/settlement/features/payout-readiness/api/runtime.ts#payout-readiness-status",
    token: "function readinessStatus(readiness: ProviderPayoutReadiness): PayoutReadinessStatus {",
    after: 18,
  },
  {
    ref: "bounded-contexts/settlement/features/payouts/api/payout-request-lifecycle.ts#commit-payout-request",
    token: "async function commitPayoutRequest",
    after: 60,
  },
  {
    ref: "bounded-contexts/settlement/features/payouts/domain/reason-codes.ts#payout-unavailable-reason-labels",
    token: "export const payoutUnavailableReasonLabels",
    after: 13,
  },
  { ref: "bounded-contexts/settlement/GLOSSARY.md#chargeback-clawback", token: "## Chargeback Clawback", after: 8 },
  {
    ref: "infrastructure/stripe-connect/index.ts#requirement-entry-is-advisory",
    token: "function requirementEntryIsAdvisory",
    after: 46,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#wallet-adjustment-reason-codes",
    token: "export const WALLET_ADJUSTMENT_REASON_CODES",
    after: 11,
  },
  {
    ref: "bounded-contexts/identity/features/accounts/api/account-closure.ts#close-account",
    token: "export async function closeAccount",
    before: 5,
    after: 33,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/read-model/closed-account-balances.ts#closed-account-prepaid-balance",
    token: "prepaid_balance_amount: string;",
    after: 29,
  },
  {
    ref: "bounded-contexts/commercial-terms/features/checkout-processing-fee/domain/policy.ts#checkout-fee-launch-value",
    token: "export const CHECKOUT_PROCESSING_FEE_LAUNCH_POLICY_VALUE",
    before: 1,
    after: 10,
  },
  {
    ref: "bounded-contexts/identity/features/accounts/api/wallet-funding-eligibility.ts#wallet-funding-eligibility",
    token: "export function createIdentityWalletFundingEligibilityResolver",
    after: 17,
  },
  {
    ref: "bounded-contexts/payments/features/wallet-funding/api/runtime.ts#wallet-funding-port",
    token: "export interface WalletFundingEligibilityResolver",
    before: 1,
    after: 3,
  },
  {
    ref: "bounded-contexts/payments/features/wallet-funding/api/runtime.ts#require-funding-open",
    token: "async function requireFundingOpen",
    after: 39,
  },
  {
    ref: "bounded-contexts/payments/features/wallet-funding/api/runtime.ts#release-failed-operation",
    token: 'if (operation.status === "failure-awaiting-release") {',
    after: 29,
  },
  {
    ref: "bounded-contexts/payments/features/wallet-funding/api/runtime.ts#credit-after-failed-refund",
    token: "const credited",
    before: 5,
    after: 12,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/domain.ts#prepaid-refund-failure",
    token: 'case "CreditPrepaidRefundFailure"',
    after: 69,
  },
  {
    ref: "bounded-contexts/payments/features/payments/api/runtime.ts#payment-session-request",
    token: "deps.processorGateway.createPaymentSession({ ...input, creationDispatch, confirmationTokenId })",
    before: 28,
    after: 3,
  },
  {
    ref: "infrastructure/stripe-payments/index.ts#replayable-payment-request",
    token: "function replayablePaymentRequest",
    after: 29,
  },
  {
    ref: "infrastructure/stripe-payments/index.ts#payment-return-url",
    token: "const paymentReturnUrl",
    before: 2,
    after: 62,
  },
  {
    ref: "infrastructure/stripe-payments/index.ts#capture-method-automatic",
    token: 'capture_method: "automatic",',
    before: 7,
    after: 44,
  },
  {
    ref: "bounded-contexts/payments/features/payments/domain/domain.ts#provider-session-attached",
    token: 'case "payments.payment.provider-session-attached.v1"',
    after: 14,
  },
  {
    ref: "infrastructure/stripe-payments/index.ts#checkout-session-completed",
    token: 'case "checkout.session.completed"',
    after: 65,
  },
  {
    ref: "infrastructure/stripe-payments/index.ts#payment-intent-processing",
    token: 'case "payment_intent.processing"',
    after: 27,
  },
  {
    ref: "bounded-contexts/payments/features/payments/api/runtime.ts#webhook-capture-recording",
    token: "capturedAt: webhookEvent.occurredAt,",
    before: 48,
    after: 3,
  },
  {
    ref: "infrastructure/stripe-payments/index.ts#reconcile-payment-intent",
    token: "function mapPaymentIntentReconciliationResult",
    after: 100,
  },
  {
    ref: "bounded-contexts/payments/features/payments/api/runtime.ts#reconcile-capture-command",
    token:
      "function paymentCommandFromProviderResult(result: ProcessorPaymentReconciliationResult): PaymentCommand | null {",
    after: 33,
  },
  {
    ref: "bounded-contexts/payments/features/payments/api/runtime.ts#reconcile-payment-recording",
    token: "async ({ db, eventStore, lock }) => {",
    before: 1,
    after: 44,
  },
  {
    ref: "bounded-contexts/payments/features/payments/domain/domain.ts#record-payment-capture",
    token: 'case "RecordPaymentCapture"',
    after: 37,
  },
  {
    ref: "bounded-contexts/settlement/GLOSSARY.md#wallet-definition",
    token: "A **Wallet** is the balance container for an account within the marketplace ledger.",
    before: 2,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#available-adjustment-credit",
    token: "An **available adjustment credit** is ordinary available wallet balance.",
    after: 0,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#distinguished-from-marketplace-credit",
    token: "### Distinguished from Marketplace Credit",
    after: 8,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#reason-codes-closed-taxonomy",
    token: "### Reason codes (closed taxonomy)",
    after: 17,
  },
  { ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#lifecycle", token: "### Lifecycle", after: 8 },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#elevation-reasons-for",
    token: "function elevationReasonsFor",
    after: 16,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#detail-required-reason-code",
    token: "reasonCode !== WALLET_ADJUSTMENT_DETAIL_REQUIRED_REASON_CODE",
    before: 1,
    after: 2,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#first-approved-by",
    token: "const firstApprovedBy",
    after: 16,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#assert-may-approve-wallet-adjustment",
    token: "export function assertMayApproveWalletAdjustment",
    before: 1,
    after: 18,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment-controls-policy.ts#wallet-adjustment-controls-policy",
    token: "export const walletAdjustmentControlsPolicy",
    after: 7,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#approval-distinct-operator",
    token:
      "2. **Approved** — a *different* authorized operator approves the request. Self-approval is never permitted.",
    after: 1,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#immutability-and-reversal",
    token: "### Immutability and reversal",
    after: 2,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#posted-adjustment-command",
    token:
      '4. **Posted** — approval triggers exactly one `PostLedgerEntry` command against the Wallet aggregate with `kind: "adjustment"`, producing the existing `settlement.wallet.ledger-entry-posted` event. A retry of an already-posted adjustment returns the existing result; it never posts twice.',
    after: 2,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#posted-adjustment-reversal",
    token: "Posted Wallet Adjustments, like all Settlement ledger entries, are never edited or deleted.",
    after: 3,
  },
  {
    ref: "bounded-contexts/settlement/GLOSSARY.md#negative-balance-setoff",
    token: "New sale proceeds and shipping allowances offset a Negative Balance",
  },
  { ref: "bounded-contexts/settlement/GLOSSARY.md#label-postage-debit", token: "## Label Postage Debit", after: 8 },
  { ref: "bounded-contexts/settlement/GLOSSARY.md#negative-balance", token: "## Negative Balance", after: 8 },
  { ref: "bounded-contexts/settlement/GLOSSARY.md#collections", token: "## Collections", after: 8 },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#negative-balance-and-approval-matrix",
    token: "### Negative balance and approval matrix",
    after: 12,
  },
  {
    ref: "deployables/corten-pilot/marketplace/src/money.rs#money-page-wallet-entries",
    token: "caller.wallet_entries(),",
    before: 9,
    after: 3,
  },
  {
    ref: "bounded-contexts/platform-operations/features/support-requests/domain/common.ts#support-request-vocabulary",
    token: "export type SupportRequestStatus =",
    after: 74,
  },
  {
    ref: "bounded-contexts/identity/features/consents/domain/terms-of-service-policy.ts#terms-of-service-active-version-policy",
    token: "export const identityTermsOfServicePolicy",
    before: 6,
    after: 6,
  },
  {
    ref: "docs/adr/0020-wallet-adjustment-authority-and-balance-types.md#required-detail-reason-code",
    token: "| `other-with-required-detail` |",
    after: 1,
  },
  {
    ref: "bounded-contexts/payments/GLOSSARY.md#marketplace-checkout-fee",
    token: "## Marketplace Checkout Fee",
    after: 2,
  },
  {
    ref: "bounded-contexts/auth/features/registration/ui/register-page.tsx#registration-details",
    token: "type RegistrationDetails = Readonly<{",
    after: 6,
  },
  {
    ref: "bounded-contexts/auth/features/registration/ui/register-page.tsx#registration-form-and-identity-fields",
    token: "function RegistrationFormCard({",
    after: 58,
  },
  {
    ref: "bounded-contexts/auth/features/registration/ui/register-page.tsx#registration-method-branches",
    token: '{method === "passkey" ? (',
    after: 165,
  },
  {
    ref: "bounded-contexts/auth/support/api-support/registration-gates.ts#default-registration-admission-config",
    token: "export const DEFAULT_REGISTRATION_ADMISSION_CONFIG",
    after: 4,
  },
  {
    ref: "bounded-contexts/auth/support/api-support/registration-gates.ts#waitlist-failure",
    token: "function waitlistFailure",
    after: 26,
  },
  {
    ref: "bounded-contexts/auth/support/api-support/register-routes.ts#register-registration-routes",
    token: "export function registerRegistrationRoutes",
    after: 22,
  },
  {
    ref: "bounded-contexts/marketplace/features/offers/domain/domain.ts#offer-status",
    token: "export type OfferStatus =",
  },
  {
    ref: "bounded-contexts/marketplace/features/offers/domain/domain.ts#offer-accepted-event",
    token: "export type OfferAcceptedEvent = DomainEvent<",
    after: 39,
  },
  {
    ref: "bounded-contexts/ordering/features/orders/domain/domain.ts#mark-ready-for-fulfillment-command",
    token: "| MarkReadyForFulfillmentCommand;",
    after: 37,
  },
  {
    ref: "bounded-contexts/ordering/features/orders/domain/domain.ts#order-pending-payment-recorded-event",
    token: "export type OrderPendingPaymentRecordedEvent",
    before: 2,
    after: 6,
  },
  {
    ref: "bounded-contexts/ordering/README.md#ordering-commercial-commitment",
    token: "Ordering owns the commercial commitment",
  },
  {
    ref: "bounded-contexts/ordering/README.md#inventory-holds-on-order-commit",
    token: "5. Inventory holds are placed only when an order is committed",
  },
  {
    ref: "bounded-contexts/ordering/GLOSSARY.md#order-definition",
    token: "An **Order** is the commercial commitment",
    before: 2,
    after: 5,
  },
  {
    ref: "bounded-contexts/ordering/GLOSSARY.md#self-service-purchase-cancellation",
    token: "## Self-Service Purchase Cancellation",
    after: 10,
  },
  {
    ref: "contracts/public-docs/policy-corpus.ts#public-policy-keys",
    token: "export const publicPolicyKeys",
    after: 20,
  },
  {
    ref: "bounded-contexts/public-presence/features/policies/domain/policy-registry.ts#public-policy-registry",
    token: "export const publicPolicyRegistry",
    after: 8,
  },
  {
    ref: "bounded-contexts/marketplace/GLOSSARY.md#listing-evidence",
    token: "**Listing Evidence** is the typed, policy-classified evidence collection attached to a Listing.",
    before: 2,
    after: 7,
  },
  {
    ref: "bounded-contexts/marketplace/GLOSSARY.md#review",
    token: "A **Review** is",
    before: 2,
    after: 11,
  },
  {
    ref: "bounded-contexts/marketplace/features/reports/domain/domain.ts#marketplace-listing-report-reasons",
    token: "export const marketplaceListingReportReasons",
    before: 1,
    after: 23,
  },
  { ref: "bounded-contexts/platform-operations/GLOSSARY.md#moderation-queue", token: "## Moderation Queue", after: 2 },
  {
    ref: "bounded-contexts/pricing/GLOSSARY.md#market-following-offer-target",
    token: "## Market-Following Offer Target",
    after: 2,
  },
  {
    ref: "bounded-contexts/public-presence/features/help/domain/articles/intellectual-property-and-dmca.en.md#where-to-send-a-notice",
    token: "## Where to send a notice",
    after: 4,
  },
  {
    ref: "bounded-contexts/marketplace/GLOSSARY.md#report",
    token: "A **Report** is",
    before: 2,
    after: 9,
  },
  {
    ref: "bounded-contexts/marketplace/GLOSSARY.md#listing-report-auto-unlist-policy",
    token: "## Listing Report Auto-Unlist Policy",
    after: 10,
  },
  {
    ref: "bounded-contexts/public-presence/features/developer-portal/domain/developer-manifest.ts#portal-url-base-url-developers",
    token: "portalUrl: `${baseUrl}/developers`,",
  },
  {
    ref: "bounded-contexts/public-presence/features/developer-portal/domain/developer-manifest.ts#mcp",
    token: "mcp: {",
    after: 4,
  },
  {
    ref: "bounded-contexts/identity/features/consents/domain/domain.ts#consent-commands-and-events",
    token: "export type RecordConsentCommand = Readonly<{",
    after: 49,
  },
  {
    ref: "bounded-contexts/identity/features/consents/api/route.ts#consent-list-response",
    token: "return c.json({ items: result.items, total: result.total, count: result.items.length });",
    before: 1,
    after: 51,
  },
  {
    ref: "bounded-contexts/auth/features/registration/ui/register-page.tsx#handle-completed",
    token: "function handleCompleted",
    after: 41,
  },
  {
    ref: "bounded-contexts/platform-operations/GLOSSARY.md#support-request-definition",
    token: "A **Support Request** is the Platform Operations-owned case",
    before: 2,
  },
  {
    ref: "bounded-contexts/platform-operations/features/support-requests/domain/common.ts#support-resolution",
    token: "export type SupportResolution = Readonly<{",
    after: 8,
  },
  {
    ref: "bounded-contexts/platform-operations/features/support-requests/domain/domain.ts#resolve-support-request",
    token: 'case "ResolveSupportRequest": {',
    after: 38,
  },
  {
    ref: "bounded-contexts/platform-operations/features/support-requests/domain/domain.ts#propose-support-remedy",
    token: 'case "ProposeSupportRemedy": {',
    after: 9,
  },
  {
    ref: "bounded-contexts/identity/features/consents/api/terms-route.ts#policy-consent-activation",
    token: "policies: Readonly<{ consentActivation: ConsentActivationAuthorityReader }>;",
    before: 1,
    after: 58,
  },
  {
    ref: "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment-controls-policy.ts#approval-thresholds",
    token: "the two high-value dollar thresholds",
    before: 2,
    after: 12,
  },
  {
    ref: "bounded-contexts/marketplace/features/offers/domain/domain.ts#only-submitted-offers-accepted",
    token: '"Only submitted offers can be accepted."',
  },
  {
    ref: "bounded-contexts/platform-operations/GLOSSARY.md#reported-content",
    token: "**Reported Content** is a target-level Trust & Safety queue item",
    after: 8,
  },
  {
    ref: "bounded-contexts/platform-operations/features/support-requests/domain/domain.ts#approve-support-remedy",
    token: 'case "ApproveSupportRemedy": {',
    after: 6,
  },
  {
    ref: "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts#minimum-age",
    token: "You must be at least 18 and old enough to make a binding contract where you live.",
  },
  {
    ref: "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts#authenticity-disclaimer",
    token:
      "We do not inspect or authenticate items, unless you use an authentication service that we offer under its own terms.",
  },
  {
    ref: "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts#user-vs-user-dispute-release",
    token: 'id: "user-vs-user-dispute-release",',
    after: 2,
  },
  {
    ref: "bounded-contexts/identity/features/consents/read-model/terms-acceptance.ts#acceptance-status-subject",
    token: "Resolves whether the paying person under this account has accepted",
    after: 1,
  },
  {
    ref: "bounded-contexts/identity/features/consents/read-model/terms-acceptance.ts#acceptance-version-match",
    token: "Acceptance requires an exact match",
    after: 2,
  },
  {
    ref: "bounded-contexts/identity/features/consents/read-model/terms-acceptance.ts#acceptance-fail-closed",
    token: "A thin fail-closed wrapper",
    after: 11,
  },
  {
    ref: `${policies}/agent-connector-terms.ts#publication-metadata`,
    token: 'policyKey: "agent-connector-terms",',
    after: 9,
  },
  {
    ref: `${policies}/policy-artifact.ts#publication-readiness`,
    token: "export function evaluatePublicPolicyPublicationReadiness(",
    before: 20,
    after: 58,
  },
];
