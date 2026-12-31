import {
  paymentChargebackRecoveryProductTruthRefs,
  paymentChargeTimingAndCaptureProductTruthRefs,
  payoutReleaseHoldProductTruthRefs,
} from "./canonical-claims";
import type { PublicPolicyArtifact } from "./policy-artifact";

export const requiredPaymentsTermsSubjectIds = [
  "processor-pass-through-and-collection-agent-role",
  "charge-timing-and-statement-descriptor",
  "payout-timing-and-clearance",
  "payout-fee",
  "holds-freezes-and-offsets",
  "chargebacks-and-disputes",
  "kyc-and-verification",
  "no-interest",
  "tax-form-delivery",
  "errors-and-unauthorized-transactions",
  "termination-and-residual-obligations",
  "prepaid-balance",
] as const;

export type PaymentsTermsSubjectId = (typeof requiredPaymentsTermsSubjectIds)[number];

const agreementSpecificGateOpenQuestion =
  "Agreement-specific Stripe Connected Account language — including the selected service agreement type, the " +
  "exact agreement-selection mechanics, and any dashboard, loss, fee, or requirements-allocation claim tied to " +
  "that agreement type — is intentionally withheld pending #5924's written Stripe confirmation and test-mode " +
  "evidence and #5923's counsel review of that evidence. This is a manifest-only drafting note, not a " +
  "placeholder for an unresolved implementation decision in the section above: the section's generic " +
  "Stripe-managed language is already complete and does not depend on this open question's resolution. A " +
  "separate follow-up replaces this note with counsel-reviewed agreement-specific language once the gate " +
  "clears; this artifact does not perform that follow-up.";

const agreementSpecificGateAssumption = {
  assertion:
    "The generic Stripe-managed pass-through, onboarding, and payout language drafted in this section is " +
    "accurate regardless of which service agreement type Stripe ultimately confirms for the Connected Account, " +
    "and does not encode or assume the #5924/#5923 decision.",
  evidenceRef: "bounded-contexts/public-presence/features/policies/domain/payments-terms.test.ts",
};

/**
 * Generic Stripe-managed payment acceptance and pass-through draft. Every
 * section remains counsel-required and non-operative; agreement-specific
 * Stripe language stays fenced behind the evidence gate recorded in the
 * gate open question on the processor-pass-through and payout-timing
 * subjects' review manifests.
 */
export const paymentsTermsPolicyArtifact: PublicPolicyArtifact<"payments-terms", PaymentsTermsSubjectId> = {
  metadata: {
    policyKey: "payments-terms",
    version: "v2",
    locale: "en",
    href: "/payments-terms",
    publicationStatus: "counsel-review-required",
    effectiveAt: null,
    counselApprovalReference: null,
    rolloutJurisdictionsOrProductLimits: [],
    launchRequired: true,
  },
  title: "Payments terms",
  description:
    "This versioned artifact drafts the Chase Sets payments terms in the public policy corpus, describing the " +
    "Marketplace's Stripe-managed payment acceptance and processor pass-through posture in generic terms. " +
    "Nothing in it takes effect, and none of it is binding, before qualified counsel approves the final " +
    "language, launch scope, and external approval reference.",
  sections: [
    {
      id: "processor-pass-through-and-collection-agent-role",
      title: "Processor pass-through and limited collection-agent role",
      draftText:
        "Chase Sets is not a bank. Buyer payments are processed through Stripe and collected on Chase Sets' " +
        "own platform account, where funds are held until payout. After a seller requests and qualifies for " +
        "payout, Chase Sets transfers the net proceeds from its platform balance to the seller's connected " +
        "account and requests an on-demand payout through Stripe to the seller's payout destination. " +
        "Amounts retained are governed by the Terms of Service and this document. If you want to receive payouts as " +
        "a seller, Stripe requires you to review and accept the Connected Account Agreement it presents during " +
        "its own onboarding flow before your account can receive funds.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "Describe the platform-held charge, separate transfer and on-demand payout flow, leaving its " +
          "collection-agent classification to counsel, and state that Stripe presents and captures the " +
          "Connected Account Agreement, without naming the selected agreement type or its mechanics.",
        decisionRefs: [5685, 5924, 5923],
        productTruthRefs: [
          "infrastructure/stripe-payments/index.ts#platform-held-charge",
          "infrastructure/stripe-connect/index.ts#connected-account-transfer",
          "infrastructure/stripe-connect/index.ts#embedded-account-session (embedded Account Session onboarding surface)",
          "infrastructure/stripe-connect/index.ts#hosted-account-link-onboarding (hosted Account Link onboarding surface)",
          "bounded-contexts/settlement/features/payout-readiness/ui/payout-setup-page.tsx#load-stripe-connect",
        ],
        openQuestions: [
          agreementSpecificGateOpenQuestion,
          "Whether the platform-held flow should be characterized as a limited collection-agent relationship, and its legal custody implications, requires counsel review; the technical fund flow does not settle that framing.",
        ],
        assumptions: [
          agreementSpecificGateAssumption,
          {
            assertion:
              "Chase Sets does not submit a platform tos_acceptance attestation on a seller's behalf; Stripe's " +
              "own managed onboarding UI presents and captures the applicable Connected Account Agreement.",
            evidenceRef:
              "infrastructure/stripe-connect/index.ts#embedded-account-session; infrastructure/stripe-connect/index.ts#hosted-account-link-onboarding",
          },
        ],
      },
    },
    {
      id: "charge-timing-and-statement-descriptor",
      title: "Charge timing and statement descriptor",
      draftText:
        "For a Marketplace checkout with an amount to pay through Stripe, Chase Sets creates your Orders before requesting payment. " +
        "Chase Sets requests confirmation of a saved payment method or creates a payment session for you to complete. " +
        "Creating an Order or requesting payment does not itself establish that funds have been captured; " +
        "additional confirmation or authentication may be needed, and authorization is distinct from capture. " +
        "Chase Sets records capture when a Stripe webhook or reconciliation result is mapped to a captured payment. " +
        "Chase Sets sends a statement descriptor suffix to Stripe with the payment request.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "Describe ordinary nonzero Marketplace payment requests after Order creation, authorization versus recorded capture, " +
          "and statement descriptor suffix transmission, without promising completion timing or statement display.",
        decisionRefs: [5685],
        productTruthRefs: [
          ...paymentChargeTimingAndCaptureProductTruthRefs,
          "bounded-contexts/checkout/features/sessions/api/route.ts#orders-created-before-payment-request",
        ],
        openQuestions: [
          "What, if anything, may the policy say about the descriptor a card or bank statement will display? Sending a suffix does not establish issuer display.",
          "Any characterization of card-network processing or Chase Sets' control over it requires counsel review and external evidence; request and outcome-mapping code does not establish those guarantees.",
        ],
        assumptions: [
          {
            assertion:
              "For a nonzero processor amount, Payments requests a Stripe payment session and returns pending-confirmation. " +
              "A saved-method request sends confirm: true but can require authentication or confirmation; a new session " +
              "can remain open or unpaid. Setup and authorization outcomes are not capture. Payments records mapped " +
              "capture outcomes from webhooks or reconciliation. Both request paths send a statement descriptor suffix.",
            evidenceRef: paymentChargeTimingAndCaptureProductTruthRefs.join("; "),
          },
          {
            assertion:
              "Checkout creates and records Orders before requesting Payment; neither Order creation nor Payment creation proves nonzero capture.",
            evidenceRef:
              "bounded-contexts/checkout/features/sessions/api/route.ts#orders-created-before-payment-request; bounded-contexts/payments/features/payments/domain/domain.ts#provider-session-attached",
          },
        ],
        canonicalClaims: [
          {
            claimId: "payment-charge-timing-and-capture",
            productTruthRefs: paymentChargeTimingAndCaptureProductTruthRefs,
          },
        ],
      },
    },
    {
      id: "payout-timing-and-clearance",
      title: "Payout timing and clearance",
      draftText:
        "Settlement's Payout Release Hold keeps sale proceeds and shipping allowances pending until delivery, " +
        "risk, support, and aging rules clear. Settlement owns the release decision even when Stripe payment " +
        "risk checks pass. Once the funds are available, your account is cleared for payouts, you have a " +
        "payout destination on file, and you request a payout, Chase " +
        "Sets requests payouts to that destination through Stripe's payout systems. Stripe controls the " +
        "mechanics and processing path funds follow after a payout is requested. This document does not state " +
        "a fixed number of days for release or payout processing. Your payout-readiness status " +
        "reflects whether your account is cleared, whether Stripe still needs information from you, and " +
        "whether a hold described elsewhere in this document is active.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "Distinguish Settlement-owned availability from payout initiation and Stripe's post-request mechanics without asserting a numeric " +
          "clearance SLA or the agreement-specific timing that depends on the #5924/#5923 gate.",
        decisionRefs: [5685, 5924, 5923],
        productTruthRefs: [
          "bounded-contexts/settlement/GLOSSARY.md#payout-release-hold",
          "bounded-contexts/settlement/features/payouts/domain/reason-codes.ts",
          "bounded-contexts/settlement/features/payout-readiness/api/runtime.ts#payout-readiness-status",
        ],
        openQuestions: [agreementSpecificGateOpenQuestion],
        assumptions: [
          agreementSpecificGateAssumption,
          {
            assertion:
              "Chase Sets already models a payout-readiness status distinguishing account clearance, " +
              "outstanding provider requirements, and active holds, without publishing a numeric clearance SLA.",
            evidenceRef: "bounded-contexts/settlement/features/payout-readiness/api/runtime.ts#payout-readiness-status",
          },
        ],
      },
    },
    {
      id: "payout-fee",
      title: "Payout fee",
      draftText:
        "Each payout you request carries a payout fee, published in the current Payout Fee policy document and " +
        "deducted from the requested amount before Chase Sets sends the remainder toward your payout " +
        "destination. Chase Sets shows you the fee before you confirm a payout request. If the Payout Fee " +
        "policy document also sets a separate monthly active-account amount, that amount applies only once, on " +
        "your account's first payout of each calendar month, and does not apply again to a later payout in " +
        "that same month. This document does not restate the payout fee's rate or amount; " +
        "the figures in effect are published in the Payout Fee policy document.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "State that a payout fee applies to every requested payout, is deducted from the requested amount, " +
          "is shown before confirmation, and that an optional monthly active-account component in the same " +
          "policy document applies once per calendar month on the account's first payout, without stating a " +
          "rate, a fixed amount, or any other numeral, and without asserting the Payout Fee policy document is " +
          "already populated with a live value or that a payout fee is charged in production today.",
        decisionRefs: [7818, 7819],
        productTruthRefs: [
          "bounded-contexts/settlement/features/payouts/domain/payout-policy.ts (settlement.payout-fee; quotePayoutFee)",
          "bounded-contexts/settlement/features/payouts/api/payout-request-lifecycle.ts#payout-and-fee-debits (Settlement net payout and Payout Fee Ledger Entry posting)",
          "bounded-contexts/settlement/features/payouts/api/payout-request-lifecycle.ts#commit-payout-request (commitPayoutRequest monthly fee determination)",
          "bounded-contexts/settlement/features/payouts/ui/payout-request-panel.tsx (fee preview before confirmation)",
        ],
        openQuestions: [
          "Whether disclosing a payout fee that is deducted from the requested amount, by reference to the " +
            "Payout Fee policy document rather than by stating a rate in this document, is sufficient disclosure " +
            "is reserved for counsel.",
        ],
        assumptions: [
          {
            assertion:
              "Todd's #7818 ruling (with its addendum) establishes the payout fee as a Settlement-owned policy " +
              "document, deducted from the requested payout amount, with an optional monthly active-account " +
              "component defaulting to absorbed and applying only to an account's first payout of a calendar " +
              "month, and this draft states that shape without restating the ruled percentage, fixed amount, or " +
              "default value as prose.",
            evidenceRef: "https://github.com/chase-sets/chase-sets/issues/7818#issuecomment-5623255030",
          },
          {
            assertion:
              "The monthly active-account amount's first-payout-of-the-calendar-month mechanic, including that a " +
              "failed first payout does not count, follows Todd's ruling addendum and Settlement's payout " +
              "month determination. The calendar month is evaluated in UTC; this draft does not assert " +
              "that the fee is charged in production today.",
            evidenceRef:
              "https://github.com/chase-sets/chase-sets/issues/7818#issuecomment-5623500011; " +
              "bounded-contexts/settlement/features/payouts/api/runtime.test.ts (payout-fee-preview quotes first UTC-month payout, subsequent payout, failed-first retry, and month rollover)",
          },
        ],
      },
    },
    {
      id: "holds-freezes-and-offsets",
      title: "Holds, freezes, and offsets",
      draftText:
        "Stripe may place a hold on funds connected to your account, pause your payout capability, or request " +
        "additional verification in connection with risk review, incomplete verification, an open dispute, or " +
        "its own compliance obligations. Chase Sets separately places its own hold on sale proceeds pending " +
        "delivery, risk, support, and aging rules, and reflects that and other payout-unavailable states — " +
        "such as an outstanding provider requirement — in your payout-readiness status. Where the Terms of " +
        "Service authorize it, Chase Sets may also apply, hold, or offset your available Wallet balance " +
        "against amounts you owe Chase Sets. Neither Chase Sets nor Stripe guarantees when a hold or freeze " +
        "will be released.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "Describe Stripe-level processor holds, Chase Sets' own Payout Release Hold, and the Terms of " +
          "Service's existing Wallet setoff authority as three distinct mechanisms, without inventing release " +
          "timing.",
        decisionRefs: [5685],
        productTruthRefs: [
          "bounded-contexts/settlement/features/payouts/domain/reason-codes.ts#payout-unavailable-reason-labels",
          "bounded-contexts/settlement/GLOSSARY.md#payout-release-hold (Payout Release Hold)",
        ],
        openQuestions: [],
        assumptions: [
          {
            assertion:
              "Chase Sets already models a Settlement-owned Payout Release Hold distinct from Stripe's own " +
              "processor-level holds, plus a payout-unavailable reason for an outstanding provider requirement, " +
              "without publishing a numeric release SLA.",
            evidenceRef: "bounded-contexts/settlement/GLOSSARY.md#payout-release-hold",
          },
        ],
        canonicalClaims: [
          {
            claimId: "payout-release-hold-mechanism",
            productTruthRefs: payoutReleaseHoldProductTruthRefs,
          },
        ],
      },
    },
    {
      id: "chargebacks-and-disputes",
      title: "Chargebacks and disputes",
      draftText:
        "If a buyer disputes a charge with their card issuer or bank, or opens a dispute through Stripe, " +
        "Stripe manages that chargeback or dispute under its own card-network and processor rules, including " +
        "any evidence submission process. While a dispute is open, Chase Sets may hold the related pending " +
        "sale proceeds so they do not become available to the seller. If the dispute is resolved against the " +
        "seller, Chase Sets records the resulting recovery against the seller's Wallet balance, which can " +
        "create a negative balance if the related funds already left the Wallet. If the dispute is resolved " +
        "in the seller's favor, Chase Sets releases the hold and credits the seller's Wallet balance. Chase " +
        "Sets does not control a card network's or Stripe's dispute decision, evidence deadlines, or " +
        "resolution timing.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "Describe the chargeback/dispute path as Stripe- and card-network-owned, and describe Chase Sets' " +
          "own chargeback hold and recovery/release mechanics using the ratified Chargeback Clawback " +
          "vocabulary's effects without naming that internal term, without inventing deadlines.",
        decisionRefs: [5685],
        productTruthRefs: ["bounded-contexts/settlement/GLOSSARY.md#chargeback-clawback (Chargeback Clawback)"],
        openQuestions: [],
        assumptions: [
          {
            assertion:
              "Chase Sets already holds pending sale proceeds during an open dispute, posts an automated " +
              "recovery against the seller's Wallet balance (which may go negative) if the dispute is lost, " +
              "and releases the hold with a matching credit if the dispute is won — a mechanism distinct from " +
              "the operator-directed Wallet Adjustment path, which this section therefore does not name.",
            evidenceRef: "bounded-contexts/settlement/GLOSSARY.md#chargeback-clawback",
          },
        ],
        canonicalClaims: [
          {
            claimId: "payment-chargeback-recovery-mechanism",
            productTruthRefs: paymentChargebackRecoveryProductTruthRefs,
          },
        ],
      },
    },
    {
      id: "kyc-and-verification",
      title: "KYC and verification",
      draftText:
        "Before Stripe activates payout capability for your account, Stripe's onboarding requires identifying, " +
        "business, banking, and tax information that Stripe or applicable law requires to verify who you are " +
        "and to set up a payout destination. Stripe evaluates that information, may ask for more " +
        "documentation, and controls whether and when your account clears for payouts. Chase Sets shows you " +
        "the verification and payout-readiness status Stripe reports for your account so you can track " +
        "outstanding requirements, but Chase Sets does not perform this verification itself and does not " +
        "control Stripe's verification decisions or timing.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "Describe Stripe-owned KYC/verification onboarding and Chase Sets' read-only status display, without " +
          "asserting a verification SLA or which party bears requirement-collection responsibility.",
        decisionRefs: [5685],
        productTruthRefs: [
          "infrastructure/stripe-connect/index.ts#requirement-entry-is-advisory",
          "bounded-contexts/settlement/features/payout-readiness/api/runtime.ts#payout-readiness-status",
        ],
        openQuestions: [],
        assumptions: [
          {
            assertion:
              "Stripe's onboarding requirement set already groups identity, business, banking, and agreement " +
              "information Stripe requires before payouts activate, and Chase Sets surfaces that state without " +
              "performing the verification itself.",
            evidenceRef: "infrastructure/stripe-connect/index.ts#requirement-entry-is-advisory",
          },
        ],
      },
    },
    {
      id: "no-interest",
      title: "Ordinary payment-activity interest",
      draftText:
        "Ordinary Marketplace payment activity, including amounts pending payout, shares the Wallet interest " +
        "question described below. The separate Prepaid Balance product term appears in the Prepaid Balance section.",
      reviewStatus: "counsel-required",
      claimDisclosures: [{ claimId: "wallet-no-interest" }],
      reviewManifest: {
        scopeNote:
          "Preserve one unresolved interest posture for ordinary Wallet and Marketplace payment activity, " +
          "distinct from #7808's ruled Prepaid Balance term, using the canonical public disclosure.",
        decisionRefs: [],
        productTruthRefs: [],
        openQuestions: [
          "Whether Chase Sets pays interest on ordinary Wallet balances or Marketplace payment activity, including amounts pending payout, requires qualified counsel confirmation before publication; no ratified product-truth source settles that ordinary proposition.",
        ],
        assumptions: [
          {
            assertion:
              "Ordinary Wallet and payment-activity interest share the unresolved wallet-no-interest claim; the distinct Prepaid Balance term does not resolve it.",
            evidenceRef:
              "bounded-contexts/public-presence/features/policies/domain/canonical-claims.ts (wallet-no-interest)",
          },
        ],
        canonicalClaims: [{ claimId: "wallet-no-interest", productTruthRefs: [] }],
      },
    },
    {
      id: "tax-form-delivery",
      title: "Tax-form delivery",
      draftText:
        "Where applicable law requires a tax information return in connection with payments processed through " +
        "the Marketplace, Stripe, as our payment processor, or Chase Sets, where legally required, prepares " +
        "and makes it available using the tax information collected during onboarding. You are responsible " +
        "for keeping that tax information accurate and current, and for your own tax reporting obligations.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "State a general, mechanism-agnostic tax-form delivery commitment. No repository evidence proves an " +
          "implemented tax-form generation or delivery mechanism; the implementation/evidence gap is filed " +
          "separately rather than guessed at here.",
        decisionRefs: [6049],
        productTruthRefs: [],
        openQuestions: [
          "Tax-form delivery mechanics (which forms, and how/when Stripe or Chase Sets delivers them) lack " +
            "repository evidence; the implementation/evidence gap is filed at #6049. This gap is unrelated to " +
            "the agreement-type evidence gate tracked on this artifact's processor-pass-through and " +
            "payout-timing sections.",
        ],
        assumptions: [
          {
            assertion:
              "No repository evidence currently proves a tax-form generation or delivery mechanism for Chase " +
              "Sets connected accounts, so this section stays at a general policy-commitment level.",
            evidenceRef: "https://github.com/chase-sets/chase-sets/issues/6049",
          },
        ],
      },
    },
    {
      id: "errors-and-unauthorized-transactions",
      title: "Errors and unauthorized transactions",
      draftText:
        "If you believe a charge, payout, or transfer connected to your Marketplace payment activity is " +
        "unauthorized or was made in error, contact Chase Sets support. Chase Sets may investigate using the " +
        "account and transaction information available to it and correct a confirmed error or unauthorized " +
        "transaction through a Wallet Adjustment, a refund, or a request to Stripe, consistent with the Terms " +
        "of Service. Chase Sets does not control the outcome or timing of an investigation your card network, " +
        "bank, or Stripe conducts on its own.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "Describe the error/unauthorized-transaction reporting and correction path using the existing Wallet " +
          "Adjustment reason codes, without inventing an investigation SLA.",
        decisionRefs: [5685],
        productTruthRefs: [
          "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#wallet-adjustment-reason-codes",
        ],
        openQuestions: [],
        assumptions: [
          {
            assertion:
              "Chase Sets already has Wallet Adjustment reason codes for correcting transaction errors and " +
              "reversing fraud-driven activity.",
            evidenceRef:
              "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#wallet-adjustment-reason-codes",
          },
        ],
      },
    },
    {
      id: "termination-and-residual-obligations",
      title: "Termination and residual obligations",
      draftText:
        "Ending your use of Payments features, closing your account, or Chase Sets suspending your account " +
        "does not erase obligations that arose before that point. Amounts you owe Chase Sets, and any amount " +
        "tied to an open dispute, chargeback, hold, or legal process, continue to apply after termination, and " +
        "Chase Sets may continue to hold, apply, or offset available funds toward those obligations to the " +
        "extent the Terms of Service already authorize. Chase Sets does not close your account at your request " +
        "while its Wallet holds money, owes money, or has a payment, refund, or dispute that is not finished, so " +
        "first withdraw or spend what is in it and pay what you owe; if Chase Sets closes your account as an " +
        "enforcement action, what remains in the Wallet is settled under the Terms of Service. The provisions of " +
        "this document that by their nature should survive termination — including your payment obligations, " +
        "Chase Sets' processor pass-through role, and the dispute-related terms above — continue after your " +
        "access to Payments features ends.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "State standard survival-of-obligations language tied to the Terms of Service's existing suspension, " +
          "closure, and hold posture, and state that an account is not closed at its own request until its " +
          "Wallet is empty and settled, without restating the sibling Wallet terms.",
        decisionRefs: [],
        productTruthRefs: [
          "bounded-contexts/identity/features/accounts/api/account-closure.ts#close-account",
          "bounded-contexts/settlement/features/wallets/read-model/closed-account-balances.ts#closed-account-prepaid-balance",
        ],
        openQuestions: [
          "How what remains in the Wallet after an enforcement closing is paid out, including added funds that " +
            "the processor no longer refunds to the card, is a counsel question; this draft only points to the " +
            "Terms of Service.",
        ],
        assumptions: [
          {
            assertion:
              "The Terms of Service's sibling suspension-closure-and-holds subject already reserves Wallet " +
              "fund treatment at suspension or closure, so this document limits itself to residual " +
              "Payments-feature obligations rather than restating the Wallet's terms.",
            evidenceRef: "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts",
          },
        ],
      },
    },
    {
      id: "prepaid-balance",
      title: "Prepaid Balance",
      draftText:
        "You can add funds to your Wallet by card to create a Prepaid Balance. Adding funds charges your card " +
        "the amount you request plus the processing fee that applies to a card payment under the Marketplace's " +
        "checkout processing-fee terms; your account is credited the amount you requested, and the fee is not " +
        "refundable. A Prepaid Balance is spent before any other available Wallet balance, so sale proceeds you " +
        "are owed stay available for payout. You can spend a Prepaid Balance at checkout, on channel labels, " +
        "and on other features that draw on your Wallet balance. You may request a refund of the unspent " +
        "portion of your Prepaid Balance back to the card used to add it at any time within the refund window " +
        "Stripe's processor rules allow; the processing fee charged when you added the funds is not part of " +
        "that refund. If the processor confirms that a refund was refused or failed, its unspent amount returns " +
        "to your Prepaid Balance and is available to spend once that return is recorded, subject to other " +
        "holds. Withdrawing older unspent Prepaid Balance to a bank account is not available in this " +
        "version; Chase Sets may enable a bank-withdrawal option in the future, subject to conditions Chase " +
        "Sets discloses when that option becomes available, and an amount that remains past the refund-to-card " +
        "window stays spendable in the meantime. If a card charge that added funds is later disputed and the " +
        "dispute is resolved against your account, Chase Sets recovers the disputed amount and the processor's " +
        "dispute fee from your account; if a " +
        "bank-withdrawal option is enabled, a withdrawal carries the processor's payout cost as a fee. Chase " +
        "Sets does not pay interest on a Prepaid Balance, and a Prepaid Balance does not expire in this " +
        "version. Chase Sets offers adding funds as part of its United States marketplace rollout, covering " +
        "all 50 states and the District of Columbia. For each funding, Chase Sets requests 3D Secure " +
        "authentication and requires your account to be in good standing and to have accepted the current " +
        "Payments Terms. Chase Sets may set and " +
        "change the minimum, per-funding, and rolling-period maximum amounts for adding funds; the amounts in " +
        "effect when the funding feature launches are a minimum of $5.00 and a maximum of $500.00 per funding, " +
        "and a maximum of $2,000.00 within any rolling thirty-day period. A Prepaid Balance is not Marketplace " +
        "Credit: it is value you added with your own card, and Marketplace Credit, if offered, is governed by " +
        "its own terms.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "State that Prepaid Balance is funded by card, spends before available balance, refunds unspent " +
          "value to the source card within the processor refund window with the funding fee non-refundable, " +
          "parks bank withdrawal behind a future disclosure, and states the ruled limits, nongeographic " +
          "eligibility gates and US marketplace rollout including the ruled no-interest, no-expiry-in-v1 " +
          "product terms, without inventing a refund-window duration, a bank-withdrawal launch date, or a " +
          "Stripe/counsel position, without describing Prepaid Balance as Marketplace Credit, and without " +
          "resolving the sibling Wallet's separate, still-unresolved corpus-wide wallet-no-interest claim, " +
          "which governs the general Wallet ledger balance (terms-of-service.ts), not the ruled Prepaid " +
          "Balance product term stated here. State that a refund the processor confirms as refused or failed " +
          "returns to the Prepaid Balance, without promising card arrival, a refund-window duration or " +
          "unlimited eligibility.",
        decisionRefs: [7807, 7808, 5678, 9039, 4388],
        productTruthRefs: [
          "bounded-contexts/commercial-terms/features/checkout-processing-fee/domain/policy.ts#checkout-fee-launch-value",
          "bounded-contexts/identity/features/accounts/api/wallet-funding-eligibility.ts#wallet-funding-eligibility",
          "bounded-contexts/payments/features/wallet-funding/api/runtime.ts#wallet-funding-port",
          "bounded-contexts/payments/features/wallet-funding/api/runtime.ts#require-funding-open",
          "bounded-contexts/payments/features/wallet-funding/api/runtime.ts#release-failed-operation",
          "bounded-contexts/payments/features/wallet-funding/api/runtime.ts#credit-after-failed-refund",
          "bounded-contexts/settlement/features/wallets/domain/domain.ts#prepaid-refund-failure",
        ],
        openQuestions: [
          "Bank withdrawal of older unspent Prepaid Balance is parked: it stays gated behind a written Stripe " +
            "permission-probe answer and qualified counsel's money-transmitter read per the ruled Prepaid " +
            "Balance decision (#7807, " +
            "https://github.com/chase-sets/chase-sets/issues/7807#issuecomment-5625822930). This draft does " +
            "not assert when, or under what conditions, that option will become available.",
          "The exact duration of the processor refund window Stripe permits for a card is not yet confirmed by " +
            "repository evidence and is not predicted: a withdrawal submits the refund and records the " +
            "processor's outcome (#4388, " +
            "https://github.com/chase-sets/chase-sets/issues/4388#issuecomment-6158407369). This draft states " +
            "only that a refund is available within whatever window the processor's own rules allow.",
          "ADR 0020:29 and settlement/GLOSSARY.md:158 " +
            "still define Marketplace Credit as 'promotional or prepaid'; #7807 rules 'prepaid' struck by a " +
            "separate Prepaid Balance ADR that has not yet landed. This draft does not restate Marketplace " +
            "Credit's definition.",
          "Whether the funding fee (the card checkout processing fee charged on top of the requested amount and " +
            "non-refundable, including when the unspent portion is refunded to the source card) is adequately " +
            "disclosed in this section and at the Add-funds surface, and whether any jurisdiction requires a " +
            "specific fee-disclosure form, is a counsel question; this draft states the fee rule from #7807 " +
            "only.",
        ],
        assumptions: [
          {
            assertion:
              "The #7807 product ruling requires recovery of the disputed funding amount plus the processor dispute fee after a lost funding dispute; this is not the seller-exposure Chargeback Clawback mechanism.",
            evidenceRef: "https://github.com/chase-sets/chase-sets/issues/7807#issuecomment-5625822930",
          },
          {
            assertion:
              "The ruled Prepaid Balance decision and the ruled terms/consent-key decision together establish " +
              "that prepaid funding is drafted in place into Payments Terms v2, staying counsel-review-required: " +
              "spent before available balance, refunded to source for the unspent portion with the funding fee " +
              "non-refundable, bank withdrawal parked, no interest, no expiry in v1, US marketplace rollout (all " +
              "50 states plus DC) without geographic eligibility checks, a minimum of $5.00 and maximum of " +
              "$500.00 per funding and $2,000.00 per rolling thirty-day period, 3D Secure requested, good standing " +
              "and current Payments Terms acceptance required.",
            evidenceRef: "https://github.com/chase-sets/chase-sets/issues/7807#issuecomment-5625822930",
          },
          {
            assertion:
              "US-only describes the #5678 marketplace rollout, interpreted by #9039 within #7808. It is not an " +
              "application-enforced eligibility predicate based on account-holder residence, card issuing country, " +
              "shipping address or access location. The funding eligibility resolver supplies only good standing " +
              "and Payments Terms status; the separate funding limits and production controls remain in force. " +
              "Counsel must assess at GA whether this rollout and the absence of geographic eligibility verification " +
              "require jurisdictional restrictions, licensing, disclosures or an enforced predicate; this " +
              "interpretation is not counsel approval.",
            evidenceRef: "https://github.com/chase-sets/chase-sets/issues/9039",
          },
          {
            assertion:
              "The funding charge's processing fee is the same processing fee a card checkout payment already " +
              "incurs under the Commercial Terms checkout-processing-fee policy, not a separately invented " +
              "rate.",
            evidenceRef:
              "bounded-contexts/commercial-terms/features/checkout-processing-fee/domain/policy.ts#checkout-fee-launch-value",
          },
        ],
      },
    },
  ],
};
