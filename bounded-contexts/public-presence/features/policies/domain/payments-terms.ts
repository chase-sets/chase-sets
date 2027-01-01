import {
  paymentChargeTimingAndCaptureProductTruthRefs,
  payoutReleaseHoldProductTruthRefs,
  paymentChargebackRecoveryProductTruthRefs,
} from "./canonical-claims";
import type { PublicPolicyArtifact } from "./policy-artifact";

export const requiredPaymentsTermsSubjectIds = [
  "charge-timing-and-statement-descriptor",
  "processor-pass-through-and-collection-agent-role",
  "payout-timing-and-clearance",
  "holds-freezes-and-offsets",
  "chargebacks-and-disputes",
  "kyc-and-verification",
  "wallet-balance",
  "tax-form-delivery",
  "errors-and-unauthorized-transactions",
  "termination-and-residual-obligations",
] as const;

export type PaymentsTermsSubjectId = (typeof requiredPaymentsTermsSubjectIds)[number];

/**
 * The owner-approved text from Todd's rewritten legal package, word for word. Agreement-specific Stripe language stays
 * out of it until the evidence gate in the agreement question below clears.
 *
 * `owner-approved` is Todd's go-ahead before general availability. No lawyer has reviewed the text, and each section's
 * open questions list what counsel still has to confirm and what the product does not do yet.
 */
export const paymentsTermsPolicyArtifact: PublicPolicyArtifact<"payments-terms", PaymentsTermsSubjectId> = {
  metadata: {
    policyKey: "payments-terms",
    version: "v3",
    locale: "en",
    href: "/payments-terms",
    // docs/runbooks/legal-corpus-publication.md says when this changes to `published` with a date.
    publicationStatus: "approved-not-in-effect",
    effectiveAt: null,
    counselApprovalReference: null,
    ownerApprovalReference: "todd-ruling-4388-6115402920",
    rolloutJurisdictionsOrProductLimits: ["Orders shipped within the United States, before general availability."],
    launchRequired: true,
  },
  title: "Chase Sets Payments Terms",
  description: `These Payments Terms add detail to the [Terms of Service](https://chasesets.com/terms) about paying and getting paid. They are part of your contract with Chase Sets Limited once you accept them. "The Terms" below means the Terms of Service. If these Payments Terms and the Terms differ about payments, these apply. Sections 19 to 24 of the Terms always apply to warranties, liability and disputes.`,
  textFormat: "numbered-clauses",
  sections: [
    {
      id: "charge-timing-and-statement-descriptor",
      title: "Paying for an order",
      draftText: `**Who handles the payment.** Stripe processes card and bank payments for us. You authorize us and Stripe to charge the method you choose for the total we show before you confirm.

**When an order is paid.** We record your order first and then ask for payment. We have received a card or bank payment when Stripe confirms to us that it succeeded. We have received a payment from your Chase Sets balance when we record it for the order. Each amount settles that part of what you owe the seller, and the order is fully paid when the amounts cover the total. Your bank may ask for an extra check, and a bank payment can take several days. Until then we show the payment as not finished.

**Saved methods.** If you save a payment method, Stripe stores it. We charge it only for purchases you confirm. You can remove it in your account.

**Payment fee.** The regular payment fee is the one for paying by card. Paying from a bank account lowers it, and paying from your Chase Sets balance removes it. We show the fee for each choice before you confirm. Section 6 of the Terms explains the fee and when we refund it.

**Your statement.** We send Stripe a short description of the charge. Your bank decides how it appears on your statement.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Describe ordinary nonzero Marketplace payment requests after Order creation, authorization versus recorded capture, and statement descriptor suffix transmission, without promising completion timing or statement display.",
        decisionRefs: [5685, 4388],
        productTruthRefs: [
          "bounded-contexts/payments/features/payments/api/runtime.ts#payment-session-request",
          "infrastructure/stripe-payments/index.ts#replayable-payment-request",
          "infrastructure/stripe-payments/index.ts#payment-return-url",
          "infrastructure/stripe-payments/index.ts#capture-method-automatic",
          "bounded-contexts/payments/features/payments/domain/domain.ts#provider-session-attached",
          "infrastructure/stripe-payments/index.ts#checkout-session-completed",
          "infrastructure/stripe-payments/index.ts#payment-intent-processing",
          "bounded-contexts/payments/features/payments/api/runtime.ts#webhook-capture-recording",
          "infrastructure/stripe-payments/index.ts#reconcile-payment-intent",
          "bounded-contexts/payments/features/payments/api/runtime.ts#reconcile-capture-command",
          "bounded-contexts/payments/features/payments/api/runtime.ts#reconcile-payment-recording",
          "bounded-contexts/payments/features/payments/domain/domain.ts#record-payment-capture",
          "bounded-contexts/checkout/features/sessions/api/route.ts#orders-created-before-payment-request",
        ],
        openQuestions: [
          "Counsel should confirm when a payment made from a Chase Sets balance counts as received.",
          "What, if anything, may the policy say about the descriptor a card or bank statement will display? Sending a suffix does not establish issuer display.",
          "Any characterization of card-network processing or Chase Sets' control over it requires counsel review and external evidence; request and outcome-mapping code does not establish those guarantees.",
        ],
        assumptions: [
          {
            assertion:
              "For a nonzero processor amount, Payments requests a Stripe payment session and returns pending-confirmation. A saved-method request sends confirm: true but can require authentication or confirmation; a new session can remain open or unpaid. Setup and authorization outcomes are not capture. Payments records mapped capture outcomes from webhooks or reconciliation. Both request paths send a statement descriptor suffix.",
            evidenceRef:
              "bounded-contexts/payments/features/payments/api/runtime.ts#payment-session-request; infrastructure/stripe-payments/index.ts#replayable-payment-request; infrastructure/stripe-payments/index.ts#payment-return-url; infrastructure/stripe-payments/index.ts#capture-method-automatic; bounded-contexts/payments/features/payments/domain/domain.ts#provider-session-attached; infrastructure/stripe-payments/index.ts#checkout-session-completed; infrastructure/stripe-payments/index.ts#payment-intent-processing; bounded-contexts/payments/features/payments/api/runtime.ts#webhook-capture-recording; infrastructure/stripe-payments/index.ts#reconcile-payment-intent; bounded-contexts/payments/features/payments/api/runtime.ts#reconcile-capture-command; bounded-contexts/payments/features/payments/api/runtime.ts#reconcile-payment-recording; bounded-contexts/payments/features/payments/domain/domain.ts#record-payment-capture",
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
      id: "processor-pass-through-and-collection-agent-role",
      title: "How a seller's money moves",
      draftText: `**We collect it for you.** If you sell, you have appointed us as your agent to collect buyers' payments, as section 7 of the Terms says. A buyer who has paid us has paid you.

**Where it is held.** We hold it in Chase Sets' own Stripe account until it is paid out. It is not held in a separate account in your name, and we are not an escrow agent.

**How it reaches you.** When a payout is made, we send the money to your connected Stripe account, and Stripe sends it to your bank. Stripe's agreement for connected accounts applies to that account.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Describe the platform-held charge, separate transfer and on-demand payout flow, leaving its collection-agent classification to counsel, and state that Stripe presents and captures the Connected Account Agreement, without naming the selected agreement type or its mechanics.",
        decisionRefs: [5685, 5924, 5923, 4388],
        productTruthRefs: [
          "infrastructure/stripe-payments/index.ts#platform-held-charge",
          "infrastructure/stripe-connect/index.ts#connected-account-transfer",
          "infrastructure/stripe-connect/index.ts#embedded-account-session (embedded Account Session onboarding surface)",
          "infrastructure/stripe-connect/index.ts#hosted-account-link-onboarding (hosted Account Link onboarding surface)",
          "bounded-contexts/settlement/features/payout-readiness/ui/payout-setup-page.tsx#load-stripe-connect",
        ],
        openQuestions: [
          "Agreement-specific Stripe Connected Account language — including the selected service agreement type, the exact agreement-selection mechanics, and any dashboard, loss, fee, or requirements-allocation claim tied to that agreement type — is intentionally withheld pending #5924's written Stripe confirmation and test-mode evidence and #5923's counsel review of that evidence. This is a manifest-only drafting note, not a placeholder for an unresolved implementation decision in the section above: the section's generic Stripe-managed language is already complete and does not depend on this open question's resolution. A separate follow-up replaces this note with counsel-reviewed agreement-specific language once the gate clears; this artifact does not perform that follow-up.",
          "Whether the platform-held flow should be characterized as a limited collection-agent relationship, and its legal custody implications, requires counsel review; the technical fund flow does not settle that framing.",
        ],
        assumptions: [
          {
            assertion:
              "The generic Stripe-managed pass-through, onboarding, and payout language drafted in this section is accurate regardless of which service agreement type Stripe ultimately confirms for the Connected Account, and does not encode or assume the #5924/#5923 decision.",
            evidenceRef: "bounded-contexts/public-presence/features/policies/domain/payments-terms.test.ts",
          },
          {
            assertion:
              "Chase Sets does not submit a platform tos_acceptance attestation on a seller's behalf; Stripe's own managed onboarding UI presents and captures the applicable Connected Account Agreement.",
            evidenceRef:
              "infrastructure/stripe-connect/index.ts#embedded-account-session; infrastructure/stripe-connect/index.ts#hosted-account-link-onboarding",
          },
        ],
      },
    },
    {
      id: "payout-timing-and-clearance",
      title: "When a seller can be paid",
      draftText: `**Pending money.** Money from a sale is normally pending until the order is delivered and the clearance period in [Getting paid](https://chasesets.com/help/selling/getting-paid) has passed. That article lists the current periods. New sale money first pays off a balance below zero.

**Asking for a payout.** You can ask for a payout of your available earnings once payout setup is complete. Getting paid lists the smallest and largest amounts and the reasons we may refuse or delay one. We then tell you the reason in general terms.

**Payout fee.** The fee for each payout you ask for is in the [fee schedule](https://chasesets.com/sales-fees). We take it from the amount you ask for and show it before you confirm.

**Failed payouts.** If a payout fails, the money returns to your balance after Stripe confirms the failure. Correct your bank details before you ask again.

**No promised date.** After we send a payout, Stripe and your bank control how long it takes.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Say when sale money clears, how a payout is asked for and what it costs, without copying a period, limit or rate.",
        decisionRefs: [5685, 5924, 5923, 7818, 7819, 4388],
        productTruthRefs: [
          "bounded-contexts/settlement/GLOSSARY.md#payout-release-hold",
          "bounded-contexts/settlement/features/payouts/domain/reason-codes.ts",
          "bounded-contexts/settlement/features/payout-readiness/api/runtime.ts#payout-readiness-status",
          "bounded-contexts/settlement/features/payouts/domain/payout-policy.ts (settlement.payout-fee; quotePayoutFee)",
          "bounded-contexts/settlement/features/payouts/api/payout-request-lifecycle.ts#payout-and-fee-debits (Settlement net payout and Payout Fee Ledger Entry posting)",
          "bounded-contexts/settlement/features/payouts/api/payout-request-lifecycle.ts#commit-payout-request (commitPayoutRequest monthly fee determination)",
          "bounded-contexts/settlement/features/payouts/ui/payout-request-panel.tsx (fee preview before confirmation)",
        ],
        openQuestions: [
          "Agreement-specific Stripe Connected Account language — including the selected service agreement type, the exact agreement-selection mechanics, and any dashboard, loss, fee, or requirements-allocation claim tied to that agreement type — is intentionally withheld pending #5924's written Stripe confirmation and test-mode evidence and #5923's counsel review of that evidence. This is a manifest-only drafting note, not a placeholder for an unresolved implementation decision in the section above: the section's generic Stripe-managed language is already complete and does not depend on this open question's resolution. A separate follow-up replaces this note with counsel-reviewed agreement-specific language once the gate clears; this artifact does not perform that follow-up.",
          "Whether disclosing a payout fee that is deducted from the requested amount, by reference to the Payout Fee policy document rather than by stating a rate in this document, is sufficient disclosure is reserved for counsel.",
        ],
        assumptions: [
          {
            assertion:
              "The generic Stripe-managed pass-through, onboarding, and payout language drafted in this section is accurate regardless of which service agreement type Stripe ultimately confirms for the Connected Account, and does not encode or assume the #5924/#5923 decision.",
            evidenceRef: "bounded-contexts/public-presence/features/policies/domain/payments-terms.test.ts",
          },
          {
            assertion:
              "Chase Sets already models a payout-readiness status distinguishing account clearance, outstanding provider requirements, and active holds, without publishing a numeric clearance SLA.",
            evidenceRef: "bounded-contexts/settlement/features/payout-readiness/api/runtime.ts#payout-readiness-status",
          },
          {
            assertion:
              "Todd's #7818 ruling (with its addendum) establishes the payout fee as a Settlement-owned policy document, deducted from the requested payout amount, with an optional monthly active-account component defaulting to absorbed and applying only to an account's first payout of a calendar month, and this draft states that shape without restating the ruled percentage, fixed amount, or default value as prose.",
            evidenceRef: "https://github.com/chase-sets/chase-sets/issues/7818#issuecomment-5623255030",
          },
          {
            assertion:
              "The monthly active-account amount's first-payout-of-the-calendar-month mechanic, including that a failed first payout does not count, follows Todd's ruling addendum and Settlement's payout month determination. The calendar month is evaluated in UTC; this draft does not assert that the fee is charged in production today.",
            evidenceRef:
              "https://github.com/chase-sets/chase-sets/issues/7818#issuecomment-5623500011; bounded-contexts/settlement/features/payouts/api/runtime.test.ts (payout-fee-preview quotes first UTC-month payout, subsequent payout, failed-first retry, and month rollover)",
          },
        ],
      },
    },
    {
      id: "holds-freezes-and-offsets",
      title: "Holds",
      draftText: `**Our holds.** We may keep money from an order pending while there is an open support case, payment dispute, fraud review or legal order about it. We release it when the reason ends, unless you owe it. While money that was already available is on hold, we may refuse all payout requests.

**Stripe's holds.** Stripe may pause payouts, ask for more information or hold money under its own agreement. We do not control that decision. We tell you what Stripe tells us, when it allows us to.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Describe Stripe-level processor holds, Chase Sets' own Payout Release Hold, and the Terms of Service's existing Wallet setoff authority as three distinct mechanisms, without inventing release timing.",
        decisionRefs: [5685, 4388],
        productTruthRefs: [
          "bounded-contexts/settlement/features/payouts/domain/reason-codes.ts#payout-unavailable-reason-labels",
          "bounded-contexts/settlement/GLOSSARY.md#payout-release-hold (Payout Release Hold)",
        ],
        openQuestions: [],
        assumptions: [
          {
            assertion:
              "Chase Sets already models a Settlement-owned Payout Release Hold distinct from Stripe's own processor-level holds, plus a payout-unavailable reason for an outstanding provider requirement, without publishing a numeric release SLA.",
            evidenceRef: "bounded-contexts/settlement/GLOSSARY.md#payout-release-hold",
          },
        ],
        canonicalClaims: [
          { claimId: "payout-release-hold-mechanism", productTruthRefs: payoutReleaseHoldProductTruthRefs },
        ],
      },
    },
    {
      id: "chargebacks-and-disputes",
      title: "Payment disputes and chargebacks",
      draftText: `If a buyer disputes a charge with their bank, the card network's rules decide the dispute, not Chase Sets. We may send the bank the order's evidence, and you must help by answering our questions on time. If you are the seller, we may take your share of the disputed amount from your wallet while the dispute is open, even if that takes your balance below zero. If the dispute is won, we put it back. If it is lost, you bear it, except where section 7 of the Terms says you do not.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Describe the chargeback/dispute path as Stripe- and card-network-owned, and describe Chase Sets' own chargeback hold and recovery/release mechanics using the ratified Chargeback Clawback vocabulary's effects without naming that internal term, without inventing deadlines.",
        decisionRefs: [5685, 4388],
        productTruthRefs: ["bounded-contexts/settlement/GLOSSARY.md#chargeback-clawback (Chargeback Clawback)"],
        openQuestions: [],
        assumptions: [
          {
            assertion:
              "Chase Sets already holds pending sale proceeds during an open dispute, posts an automated recovery against the seller's Wallet balance (which may go negative) if the dispute is lost, and releases the hold with a matching credit if the dispute is won — a mechanism distinct from the operator-directed Wallet Adjustment path, which this section therefore does not name.",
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
      title: "Identity checks",
      draftText: `The law and Stripe's rules require identity, business, bank and tax information before a seller can be paid. Stripe collects and checks it and may ask for more later. Keep it accurate. If something is missing, payouts may stop until you provide it.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Describe Stripe-owned KYC/verification onboarding and Chase Sets' read-only status display, without asserting a verification SLA or which party bears requirement-collection responsibility.",
        decisionRefs: [5685, 4388],
        productTruthRefs: [
          "infrastructure/stripe-connect/index.ts#requirement-entry-is-advisory",
          "bounded-contexts/settlement/features/payout-readiness/api/runtime.ts#payout-readiness-status",
        ],
        openQuestions: [],
        assumptions: [
          {
            assertion:
              "Stripe's onboarding requirement set already groups identity, business, banking, and agreement information Stripe requires before payouts activate, and Chase Sets surfaces that state without performing the verification itself.",
            evidenceRef: "infrastructure/stripe-connect/index.ts#requirement-entry-is-advisory",
          },
        ],
      },
    },
    {
      id: "wallet-balance",
      title: "Your wallet",
      draftText: `Section 10 of the Terms explains the wallet. In particular, it is a record of what we owe each other and not a bank account, we do not insure it, and it earns no interest.

**Adding money.** Where we offer it, you can add money with your own card or bank account. We charge the payment fee once, when you add the money, and show it before you confirm. We charge your card or bank account only when you confirm. You can spend the money once Stripe confirms the payment and any security hold has ended. Bank payments can take several business days. Your wallet shows when the money is available, and section 10 of the Terms explains security holds.

**Spending it.** You can use your balance to buy items on Chase Sets, to buy postage from us and to pay our fees. We use added money before earnings. There is no payment fee on the part of an order that you pay from your balance.

**Taking it out.** Earnings can be paid out to your bank. Added money that you have not spent goes back to the card or bank account it came from, or another lawful way if that account can no longer receive it. The payment fee on added money is not returned, except as section 10 of the Terms says.

**Postage.** We take postage for a Chase Sets order from your wallet when you buy the label, even if that takes your balance below zero. Later sale money then covers it. For an order from another marketplace we collect no sale money, so your balance must cover the full price first, and we set that amount aside before we buy the label. Voiding a label does not return money by itself. If the carrier refunds it, the money goes back to the kind of balance it came from.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Repeat what the balance is, and say how money is added, spent, paid out or returned and how postage is taken.",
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
          "The owner approved this text before general availability (#4388). No lawyer has reviewed it: that the balance is not a bank account, is not insured and earns no interest is the owner's contract term, which no product source proves.",
          "Adding money takes cards by default; US bank debits need a policy change (bounded-contexts/payments/features/wallet-funding/api/limits-policy.ts). Returning it another lawful way when the source account is gone is not built.",
          "The exact duration of the processor refund window Stripe permits for a card is not yet confirmed by repository evidence and is not predicted: a withdrawal submits the refund and records the processor's outcome (#4388, https://github.com/chase-sets/chase-sets/issues/4388#issuecomment-6158407369). The text says added money goes back another lawful way when its source can no longer receive it.",
          "Whether the funding fee (the method's checkout processing fee charged on top of the requested amount and non-refundable, including when the unspent portion is refunded to the source card) is adequately disclosed in this section and at the Add-funds surface, and whether any jurisdiction requires a specific fee-disclosure form, is a counsel question. The text states the fee rule from #7807.",
        ],
        assumptions: [
          {
            assertion:
              "The #7807 product ruling requires recovery of the disputed funding amount plus the processor dispute fee after a lost funding dispute; this is not the seller-exposure Chargeback Clawback mechanism.",
            evidenceRef: "https://github.com/chase-sets/chase-sets/issues/7807#issuecomment-5625822930",
          },
          {
            assertion:
              "US-only describes the #5678 marketplace rollout, interpreted by #9039 within #7808. It is not an application-enforced eligibility predicate based on account-holder residence, card issuing country, shipping address or access location. The funding eligibility resolver supplies only good standing and Payments Terms status; the separate funding limits and production controls remain in force. Counsel must assess at GA whether this rollout and the absence of geographic eligibility verification require jurisdictional restrictions, licensing, disclosures or an enforced predicate; this interpretation is not counsel approval.",
            evidenceRef: "https://github.com/chase-sets/chase-sets/issues/9039",
          },
          {
            assertion:
              "The funding charge's processing fee is the same processing fee a checkout payment using the same method already incurs under the Commercial Terms checkout-processing-fee policy, not a separately invented rate.",
            evidenceRef:
              "bounded-contexts/commercial-terms/features/checkout-processing-fee/domain/policy.ts#checkout-fee-launch-value",
          },
          {
            assertion:
              "The Prepaid Balance ruling sets the rules in this text: added money is spent first, goes back to its source when it is not spent, is never paid out as earnings, earns no interest and does not expire, and its payment fee is not returned.",
            evidenceRef: "https://github.com/chase-sets/chase-sets/issues/7807#issuecomment-5625822930",
          },
        ],
        canonicalClaims: [
          { claimId: "wallet-no-interest", productTruthRefs: [] },
          { claimId: "wallet-deposit-and-fdic-posture", productTruthRefs: [] },
        ],
      },
    },
    {
      id: "tax-form-delivery",
      title: "Tax forms",
      draftText: `If the law requires a tax form about your payments, such as Form 1099-K, we or Stripe on our behalf prepare it from the information you gave in payout setup, send it to you and file it with the tax authorities. You are responsible for your own tax return, whether or not you receive a form.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Promise the tax forms the law requires, prepared by us or by Stripe for us. No repository evidence proves that either happens yet; the gap is filed separately.",
        decisionRefs: [6049, 4388],
        productTruthRefs: [],
        openQuestions: [
          "Tax-form delivery mechanics (which forms, and how/when Stripe or Chase Sets delivers them) lack repository evidence; the implementation/evidence gap is filed at #6049. This gap is unrelated to the agreement-type evidence gate tracked on this artifact's processor-pass-through and payout-timing sections.",
        ],
        assumptions: [
          {
            assertion:
              "No repository evidence currently proves a tax-form generation or delivery mechanism for Chase Sets connected accounts, so the sentence that we or Stripe prepare, send and file them is a commitment, not a description of the product.",
            evidenceRef: "https://github.com/chase-sets/chase-sets/issues/6049",
          },
        ],
      },
    },
    {
      id: "errors-and-unauthorized-transactions",
      title: "Mistakes and payments you did not authorize",
      draftText: `Tell [support](https://chasesets.com/contact) right away if a charge, refund or payout looks wrong, or if you did not authorize it. We will look into it, tell you what we found and correct a mistake we confirm. You can also contact your bank or card issuer. Nothing here limits your rights under federal or state law or your card agreement.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Describe the error/unauthorized-transaction reporting and correction path using the existing Wallet Adjustment reason codes, without inventing an investigation SLA.",
        decisionRefs: [5685, 4388],
        productTruthRefs: [
          "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#wallet-adjustment-reason-codes",
        ],
        openQuestions: [
          "Counsel should confirm whether Regulation E's error procedure applies to the wallet and payouts.",
        ],
        assumptions: [
          {
            assertion:
              "Chase Sets already has Wallet Adjustment reason codes for correcting transaction errors and reversing fraud-driven activity.",
            evidenceRef:
              "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts#wallet-adjustment-reason-codes",
          },
        ],
      },
    },
    {
      id: "termination-and-residual-obligations",
      title: "When you stop using payments",
      draftText: `You can stop at any time. Refunds, disputes and amounts owed from earlier orders still have to be settled. Sections 16 and 17 of the Terms explain what happens to your balance when an account is suspended or closed.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Say that earlier orders still have to be settled and point to the Terms for what happens to a balance.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/identity/features/accounts/api/account-closure.ts#close-account",
          "bounded-contexts/settlement/features/wallets/read-model/closed-account-balances.ts#closed-account-prepaid-balance",
        ],
        openQuestions: [
          "How what remains in the Wallet after an enforcement closing is paid out, including added funds that the processor no longer refunds to the card, is a counsel question. The text only points to the Terms of Service.",
        ],
        assumptions: [
          {
            assertion:
              "The Terms of Service say what happens to a balance when an account is suspended or closed, so this section does not repeat it.",
            evidenceRef: "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts",
          },
        ],
      },
    },
  ],
};
