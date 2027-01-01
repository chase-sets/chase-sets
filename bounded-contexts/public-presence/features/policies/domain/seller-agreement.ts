import {
  evaluatePublicPolicyPublicationReadiness,
  type PublicPolicyArtifact,
  type PublicPolicyPublicationReadiness,
} from "./policy-artifact";

export const requiredSellerAgreementSubjectIds = [
  "seller-eligibility-and-verification",
  "payment-agent",
  "listing-obligations",
  "fulfillment-obligations",
  "fees-and-deductions",
  "taxes",
  "buyer-data-use-restrictions",
  "off-platform-circumvention",
  "enforcement-and-termination",
  "dispute-resolution",
] as const;

export type SellerAgreementSubjectId = (typeof requiredSellerAgreementSubjectIds)[number];

export type SellerAgreementPolicyArtifact = PublicPolicyArtifact<"seller-agreement", SellerAgreementSubjectId>;

/**
 * The owner-approved text from Todd's rewritten legal package, word for word. Disputes follow the Terms of Service's one
 * arbitration agreement, so this document no longer has its own.
 *
 * `owner-approved` is Todd's go-ahead before general availability. No lawyer has reviewed the text, and each section's
 * open questions list what counsel still has to confirm and what the product does not do yet.
 */
export const sellerAgreementPolicyArtifact: SellerAgreementPolicyArtifact = {
  metadata: {
    policyKey: "seller-agreement",
    version: "v2",
    locale: "en",
    href: "/seller-agreement",
    // docs/runbooks/legal-corpus-publication.md says when this changes to `published` with a date.
    publicationStatus: "approved-not-in-effect",
    effectiveAt: null,
    counselApprovalReference: null,
    ownerApprovalReference: "todd-ruling-4388-6115402920",
    rolloutJurisdictionsOrProductLimits: ["Orders shipped within the United States, before general availability."],
    launchRequired: true,
  },
  title: "Chase Sets Seller Agreement",
  description: `This agreement adds rules for selling to the [Terms of Service](https://chasesets.com/terms) ("the Terms") and is part of your contract with Chase Sets Limited. You must accept it and the Payments Terms before you can list an item. If it differs from the Terms about selling, this agreement applies. Sections 19 to 24 of the Terms always apply to warranties, liability and disputes.`,
  textFormat: "numbered-clauses",
  sections: [
    {
      id: "seller-eligibility-and-verification",
      title: "Your seller account",
      draftText: `**Who is bound.** An owner or administrator accepts this agreement for the selling account. It binds the account and everyone who sells through it. That person must have authority to accept it.

**Payout setup.** Complete payout setup before you ask for a payout, and keep your identity, business, bank and tax information current.

**If you sell a lot.** Federal law sets extra rules for high-volume sellers of new or unused goods. A seller reaches them with 200 or more such sales and $5,000 or more in revenue from them on Chase Sets in any 12 months in a row during the past 24 months. Then:

- you must give us, and we must check, your bank account, tax identification number, contact details and, for a business, its identity documents;
- you must confirm or update this information every year; and
- at $20,000 or more in yearly revenue on Chase Sets, buyers must be able to see your name, physical address and a way to contact you. The law allows some individuals to show less. Ask us if that may apply to you.

We ask for this in writing. If something is still missing, we send a notice and give you 10 days to provide it. After that, the law requires us to suspend your sales until you do.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Say who the agreement binds (#5680) and what payout setup needs, and restate what federal law asks of a high-volume seller (#5685).",
        decisionRefs: [5680, 4388],
        productTruthRefs: [
          "bounded-contexts/settlement/features/payout-readiness/domain/setup-progress.ts#requirement-group-ids (payout-setup requirement groups, including identity-and-business)",
          "bounded-contexts/settlement/features/payout-readiness/domain/setup-progress.ts#identity-and-business-requirement; bounded-contexts/settlement/features/payout-readiness/domain/setup-progress.ts#identity-and-business-step (identity-and-business requirement id)",
          "bounded-contexts/identity/features/accounts/domain/domain.ts#suspend-command; bounded-contexts/identity/features/accounts/domain/domain.ts#suspend-decision (SuspendAccount command and active-only precondition)",
          "bounded-contexts/platform-operations/features/risk-alerts/read-model/projection.ts#alert-signals; bounded-contexts/platform-operations/features/risk-alerts/read-model/projection.ts#alert-thresholds (partial velocity/threshold signals, per #5685's INFORM findings)",
        ],
        openQuestions: [
          "The thresholds and the 10-day notice restate the INFORM Consumers Act. Counsel should confirm them and whether single cards count as new or unused goods.",
          "Whether the INFORM Consumers Act's high-volume new-or-unused-consumer-product threshold applies to Chase Sets' singles-heavy trading card marketplace is unresolved and reserved for counsel (#5685 INFORM track).",
          "Annual recertification (#5903), the $20,000 public-disclosure hook (#5904), and telephonic suspicious-activity intake (#5905) are not built. The text describes them as what the law requires, so the operator must do them by hand until they are.",
        ],
        assumptions: [
          {
            assertion:
              "Chase Sets does not verify a seller's age or contracting capacity at signup; eligibility rests on the seller's own representation.",
            evidenceRef:
              "bounded-contexts/auth/support/api-support/registration-gates.ts (invitation-admission and disposable-email screening only; no age/capacity check)",
          },
          {
            assertion:
              "Identity and business information is collected through the payment processor's embedded payout onboarding, gating payout eligibility rather than selling or listing eligibility.",
            evidenceRef:
              "bounded-contexts/settlement/features/payout-readiness/domain/setup-progress.ts#requirement-group-ids; bounded-contexts/settlement/features/payout-readiness/domain/setup-progress.ts#identity-and-business-requirement",
          },
          {
            assertion:
              "An account-level suspend/reactivate capability exists and is available as the mechanism behind any verification-driven suspension.",
            evidenceRef:
              "bounded-contexts/identity/features/accounts/domain/domain.ts#suspend-command; bounded-contexts/identity/features/accounts/domain/domain.ts#reactivate-command; bounded-contexts/identity/features/accounts/domain/domain.ts#suspend-decision; bounded-contexts/identity/features/accounts/domain/domain.ts#reactivate-decision (SuspendAccount/ReactivateAccount commands and preconditions)",
          },
          {
            assertion:
              "High-volume threshold tracking, bank/TIN verification, annual recertification, the disclosure threshold, and suspicious-activity intake are partial or missing platform hooks tracked as fixed-scope gaps.",
            evidenceRef: "#5901, #5902, #5903, #5904, #5905 (filed from #5685's INFORM findings comment)",
          },
        ],
      },
    },
    {
      id: "payment-agent",
      title: "Your payment agent",
      draftText: `You appoint Chase Sets as your agent to receive and process buyers' payments for your items and their shipping, however the buyer pays, and you direct us to do so. A payment from a buyer's Chase Sets balance counts as a payment to you. You hold us out to the public as accepting payments on your behalf. When we receive a buyer's payment, you have received it. The buyer owes you nothing more for that amount, even if we do not pay it on to you, and you must then look only to us. This appointment covers collecting payment for your sales. Spending your earnings afterward is a separate instruction that you give us each time. Section 7 of the Terms has the full appointment and its limits.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Repeat the seller's appointment of Chase Sets as its payment agent where the seller accepts it.",
        decisionRefs: [4388],
        productTruthRefs: ["infrastructure/stripe-payments/index.ts#platform-held-charge"],
        openQuestions: [
          "Counsel must confirm that the appointment meets the agent-of-the-payee exemption in each state, including for payments from a Chase Sets balance.",
        ],
        assumptions: [],
      },
    },
    {
      id: "listing-obligations",
      title: "Your listings",
      draftText: `**Be exact.** Choose the catalog product, printing, language, condition or grade that matches the item you have. Follow [Condition and photo standards](https://chasesets.com/help/selling/condition-and-photo-standards). For a graded item, give the correct grading company, grade and certificate number.

**Only items you have.** List an item only if you have it and may sell it. Do not list presales. Keep quantities correct, including when you sell the same item elsewhere, and pause or withdraw a listing you cannot fill.

**Genuine and safe.** Do not list counterfeit, stolen or recalled goods, or a proxy, custom or reproduction as a genuine item. If you learn that something you sold was counterfeit, stolen or recalled, tell us right away.

**Proof.** If there is a real question about where an item came from or whether it is genuine, send us what you have about it, such as a receipt or photos, when we ask.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Incorporate condition-standard and Listing Evidence Policy accuracy requirements by reference, state the closed-catalog listing rule, and state a physical-possession/no-drop-shipping representation as a seller warranty rather than a platform-verified control.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/marketplace/features/listing-evidence-policy/domain/policy.ts#launch-policy (photo requirements for top raw conditions and graded listings; seller-trust price gating)",
          "bounded-contexts/marketplace/features/listings/domain/listing-evidence-readiness.test.ts (publication blocked until evidence/seller-trust requirements are satisfied)",
          'bounded-contexts/marketplace/features/listings/api/runtime.ts#missing-supply (start with createListingOnce: missing account-owned Inventory supply raises MarketplaceListingDomainError with code inventory-item-not-found and message "Inventory item not found.")',
          "bounded-contexts/marketplace/features/listings/api/runtime.ts#supply-upsert (Inventory supply row upsert persists catalog_catalog_item_id from params.catalogItemId)",
          "bounded-contexts/public-presence/features/help/domain/articles/condition-and-photo-standards.en.md",
        ],
        openQuestions: ["Having the item in hand is the seller's promise. The platform does not check it."],
        assumptions: [
          {
            assertion:
              "Listings can only be created against an existing catalog entry; there is no free-text or off-catalog listing path.",
            evidenceRef:
              "bounded-contexts/marketplace/features/listings/api/runtime.ts#missing-supply; bounded-contexts/marketplace/features/listings/api/runtime.ts#supply-upsert",
          },
          {
            assertion:
              "Physical possession before listing (no drop-shipping) is not a platform-enforced check today; it is drafted here as a seller representation only.",
            evidenceRef:
              "Repo-wide search found no possession or drop-shipping gate in the marketplace, inventory, or fulfillment domains",
          },
        ],
      },
    },
    {
      id: "fulfillment-obligations",
      title: "Filling orders",
      draftText: `**Shipping time.** List an item only if you can reasonably expect to ship it on time. Ship within the time promised, or within 30 days if no time was promised. If you will be late, tell us before that time ends, so that the buyer can choose to wait or to cancel for a full refund. Do the same if there is another delay. The buyer keeps this choice until you ship, even after you start packing.

**Postage.** Buy postage through Chase Sets. Use at least the level of tracking, signature and insurance that the order requires. Orders that qualify may go as letters without tracking. Because a letter has no tracking, you carry more risk if the buyer says it did not arrive. Mark a letter as delivered only when you know that it has arrived.

**Packing.** Send the exact item you listed and pack it so that it arrives in the same condition. Do not put prices, payment details or advertising for sales outside Chase Sets in the package.

**If you cannot fill an order.** Cancel it, or tell us through a support request, right away. The buyer gets a full refund. If this happens often, we may limit your selling.

**Problems and returns.** Answer support requests by the deadline shown. If you do not, the published outcome may apply. For an item that was damaged, wrong, not genuine or not as described, you pay for the return.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Describe the shipped label/tracking requirement, the dispatch-window seller-standing measure, and cannot-fulfill consequences as seller obligations, incorporating the Shipping requirements and Cannot fulfill an order help articles by reference rather than restating their published figures.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/public-presence/features/help/domain/articles/shipping-requirements.en.md (label purchase required before dispatch; tracking-driven delivery recording)",
          "bounded-contexts/marketplace/features/seller-metrics/domain/behavioral-metrics-policy.ts#dispatch-window; bounded-contexts/marketplace/features/seller-metrics/domain/behavioral-metrics-policy.ts#launch-dispatch-window; bounded-contexts/marketplace/features/seller-metrics/domain/behavioral-metrics-policy.ts#dispatch-window-bounds (dispatchWindowHours On-Time Shipment Rate input)",
          "bounded-contexts/marketplace/GLOSSARY.md (On-Time Shipment Rate; Seller Reliability)",
          "bounded-contexts/platform-operations/features/support-requests/domain/domain.test.ts and bounded-contexts/platform-operations/features/support-requests/api/runtime.test.ts (urgent cannot-fulfill case routing)",
          "bounded-contexts/public-presence/features/help/domain/articles/cannot-fulfill-an-order.en.md",
        ],
        openQuestions: [
          "The 30-day rule and the buyer's choice to wait or cancel follow the FTC's Mail, Internet, or Telephone Order Merchandise Rule. The product has no step where a seller asks for more time or a buyer cancels after packing; support has to do both.",
          "There is no separate contractual ship-by deadline distinct from the On-Time Shipment Rate standing measure; if a hard ship-by SLA with its own remedy is added later, this subject will need a fixed-scope revision.",
        ],
        assumptions: [
          {
            assertion:
              "Seller shipping timeliness is measured today as a seller-standing metric (On-Time Shipment Rate against a dispatch window), not as a separate enforced order-level deadline with its own automatic remedy.",
            evidenceRef:
              "bounded-contexts/marketplace/features/seller-metrics/domain/behavioral-metrics-policy.ts#dispatch-window; bounded-contexts/marketplace/features/seller-metrics/domain/behavioral-metrics-policy.ts#launch-dispatch-window; bounded-contexts/marketplace/features/seller-metrics/domain/behavioral-metrics-policy.ts#dispatch-window-bounds",
          },
        ],
      },
    },
    {
      id: "fees-and-deductions",
      title: "Fees and money",
      draftText: `**Sales fee, allowance and payout fee.** Section 6 of the Terms and the [fee schedule](https://chasesets.com/sales-fees) set these. We work out the sales fee for each item and round it up to the next cent. We show it before you publish a listing and lock its terms for the units you list. Buyers pay the payment fee. We do not take it from your proceeds.

**Using your earnings.** Once your earnings are available, you can ask for a payout or, where we offer it, spend them on Chase Sets. Section 10 of the Terms explains both.

**Postage for sales on other marketplaces.** If you buy postage here for an order from another marketplace, it comes from your Chase Sets balance, and the balance must cover the full price first. Section 10 of the Terms explains how to add money.

**What we can recover.** Refunds, lost payment disputes, postage and other amounts you owe come out of your wallet as section 10 of the Terms describes.

**No extra reserve.** We do not hold back an extra reserve. If we suspend or close your account, the limits in section 16 of the Terms apply to what we hold.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Point to the live fee schedule and the Terms for every fee, and rule out an extra reserve.",
        decisionRefs: [4066, 7818, 7819, 4388],
        productTruthRefs: [
          "bounded-contexts/commercial-terms/features/marketplace-sales-fee/domain/policy.ts (commercial-terms.marketplace-sales-fee-schedule)",
          "bounded-contexts/commercial-terms/features/checkout-processing-fee/domain/policy.ts (commercial-terms.checkout-processing-fee)",
          "bounded-contexts/settlement/features/payouts/domain/payout-policy.ts (settlement.payout-fee; quotePayoutFee)",
          "bounded-contexts/settlement/features/payouts/api/payout-request-lifecycle.ts#payout-and-fee-debits (Settlement net payout and Payout Fee Ledger Entry posting)",
          "bounded-contexts/settlement/features/payouts/ui/payout-request-panel.tsx (fee preview before confirmation)",
          "bounded-contexts/marketplace/features/listings/domain/fee-lock.ts#fee-lock-snapshot; bounded-contexts/marketplace/features/listings/domain/fee-lock.ts#price-edit-tranches; bounded-contexts/marketplace/features/listings/domain/fee-lock.ts#quantity-resize (fee-lock snapshot, tranche preservation, resize)",
          "bounded-contexts/public-presence/features/help/domain/articles/sales-fees.en.md",
          "bounded-contexts/settlement/GLOSSARY.md (Wallet Adjustment; Rebate; Chargeback Clawback)",
          "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts (wallet-and-payouts — cross-referenced, not restated)",
          "bounded-contexts/public-presence/features/help/domain/articles/getting-paid.en.md",
          "infrastructure/stripe-payments/index.ts#platform-held-charge",
          "infrastructure/stripe-connect/index.ts#connected-account-transfer",
          "bounded-contexts/public-presence/features/help/domain/articles/order-protection.en.md",
          "bounded-contexts/settlement/features/payouts/api/payout-request-lifecycle.ts#setup-required (payout requests blocked while readiness is not ready)",
          'bounded-contexts/settlement/features/payouts/api/runtime.test.ts#setup-required ("blocks payout requests until payout readiness is ready")',
          "bounded-contexts/settlement/GLOSSARY.md (Payout Release Hold; Connected Payout Account; Chargeback Clawback)",
          "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts (wallet-and-payouts, suspension-closure-and-holds subjects — cross-referenced, not restated)",
        ],
        openQuestions: [
          "Spending earnings on general Chase Sets fees is not built; the text says 'where we offer it'.",
          "Whether disclosing a payout fee that is deducted from the requested amount, by reference to the Payout Fee policy document rather than by stating a rate in this Agreement, is sufficient disclosure as drafted is reserved for counsel.",
        ],
        assumptions: [
          {
            assertion:
              "Fee figures are sourced live from the Marketplace Sales Fee Schedule and Checkout Processing Fee policy documents and must not be restated as prose numbers here.",
            evidenceRef:
              "bounded-contexts/public-presence/features/help/domain/public-policy-value-whitelist.mjs (marketplace-sales-fee.* and checkout-processing-fee.* whitelist entries)",
          },
          {
            assertion:
              "Todd's #7818 ruling establishes the payout fee as a Settlement-owned policy document deducted from the requested payout amount; the text points to the Terms and the fee schedule without restating a figure.",
            evidenceRef: "https://github.com/chase-sets/chase-sets/issues/7818#issuecomment-5623255030",
          },
          {
            assertion:
              "No separate 'post-termination reserve' ledger mechanic exists today distinct from ordinary Payout Release Holds and the Wallet's suspension/closure/dormant-balance treatment.",
            evidenceRef:
              "bounded-contexts/settlement/GLOSSARY.md (Payout Release Hold, Collections); bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts (suspension-closure-and-holds)",
          },
        ],
      },
    },
    {
      id: "taxes",
      title: "Taxes",
      draftText: `**Sales tax.** Where the law makes us responsible for sales tax on your Chase Sets sales, we collect it from the buyer and pay it. Do not collect it again. You remain responsible for sales you make elsewhere, and for any registration or return a state requires of you.

**Income tax and forms.** You are responsible for your own income tax. We report your sales to tax authorities when the law requires it. If you do not give a correct taxpayer identification number, the law may require us to withhold part of your payments and send it to the tax authority. We tell you if we do.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Say who collects sales tax where the law makes us responsible, and who is responsible for income tax and forms.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/settlement/features/payout-readiness/domain/setup-progress.ts#requirement-group-ids; bounded-contexts/settlement/features/payout-readiness/domain/setup-progress.ts#identity-and-business-requirement; bounded-contexts/settlement/features/payout-readiness/domain/setup-progress.ts#identity-and-business-step (identity-and-business/tax-id requirement group)",
          'bounded-contexts/settlement/features/payout-readiness/domain/domain.test.ts#tax-id-requirement (missingRequirements includes "tax-id")',
          "bounded-contexts/settlement/features/payouts/api/payout-request-lifecycle.ts#setup-required (payout blocked while readiness is not ready)",
        ],
        openQuestions: [
          "Backup withholding is described as the law requires it; no code withholds it today.",
          "Chase Sets' marketplace-facilitator tax posture by jurisdiction has not been determined and is reserved for counsel.",
        ],
        assumptions: [
          {
            assertion:
              'Taxpayer-identification collection is an opaque payment-processor-provided requirement ("tax-id") gating payout readiness, not a first-party W-9/TIN capture or verification flow.',
            evidenceRef:
              "bounded-contexts/settlement/features/payout-readiness/domain/domain.test.ts#tax-id-requirement",
          },
        ],
      },
    },
    {
      id: "buyer-data-use-restrictions",
      title: "Buyers' information",
      draftText: `Use a buyer's name, address and order details only to fill and support that order. Do not use them for marketing or to arrange a sale outside Chase Sets. Do not add them to a contact list, share them or sell them. Keep them safe, and delete them when you no longer need them for the order or the law. Tell us right away if they are lost or exposed.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Describe the shipped, minimized buyer-data surface available to sellers (an order-scoped shipping-address snapshot only, with no messaging or contact channel) and state the corresponding seller use restriction.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/fulfillment/features/shipments/domain/shipment-action.ts (per-shipment address snapshot)",
          "bounded-contexts/public-presence/features/help/domain/articles/shipping-requirements.en.md (addresses sent to the postage provider at purchase time but excluded from durable postage records; packing slips print without prices or payment details)",
        ],
        openQuestions: [],
        assumptions: [
          {
            assertion:
              "No seller-facing buyer messaging or contact-information surface exists beyond the order-scoped shipping-address snapshot.",
            evidenceRef: "Repo-wide search found no buyer-seller messaging bounded context or route",
          },
        ],
      },
    },
    {
      id: "off-platform-circumvention",
      title: "Fair dealing",
      draftText: `- Do not bid, buy or review through an account you control, or arrange for others to do it.
- Do not offer anything for a positive review, or punish an honest negative one.
- Do not move a sale that began on Chase Sets elsewhere to avoid fees or protections. Order Protection does not cover such a sale.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Ban self-dealing, paid or punished reviews and moving a sale away from Chase Sets.",
        decisionRefs: [4388],
        productTruthRefs: [],
        openQuestions: [
          "Chase Sets has no automated off-platform-circumvention detection today; this subject is a contractual restriction enforced through the ordinary enforcement path (reports, support review, account action) rather than a claim of automated detection.",
        ],
        assumptions: [
          {
            assertion:
              "No product surface detects or flags off-platform circumvention attempts; enforcement of this subject relies on reports and manual review like other policy violations.",
            evidenceRef: "Repo-wide search found no off-platform-circumvention detection logic",
          },
        ],
      },
    },
    {
      id: "enforcement-and-termination",
      title: "Stopping",
      draftText: `You can stop selling at any time by withdrawing your listings. Orders already placed still have to be completed. Section 16 of the Terms says when and how we may limit, suspend or close an account, and how to ask us to look again.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Let a seller stop, and leave enforcement to section 16 of the Terms.",
        decisionRefs: [4388],
        productTruthRefs: [
          "bounded-contexts/identity/features/accounts/domain/domain.ts#account-state; bounded-contexts/identity/features/accounts/domain/domain.ts#suspend-command; bounded-contexts/identity/features/accounts/domain/domain.ts#reactivate-command; bounded-contexts/identity/features/accounts/domain/domain.ts#close-command; bounded-contexts/identity/features/accounts/domain/domain.ts#enforcement-events; bounded-contexts/identity/features/accounts/domain/domain.ts#suspend-decision; bounded-contexts/identity/features/accounts/domain/domain.ts#reactivate-decision; bounded-contexts/identity/features/accounts/domain/domain.ts#close-decision; bounded-contexts/identity/features/accounts/domain/domain.ts#enforcement-evolution; bounded-contexts/identity/features/accounts/domain/domain.ts#enforcement-record (Account enforcement commands, events, retained action state, and active/suspended/closed lifecycle)",
          "bounded-contexts/platform-operations/features/reported-content/api/contracts.ts#action-status (dismiss/contact-seller/unlist/escalate-account-suspension moderation actions)",
          "bounded-contexts/platform-operations/features/reported-content/read-model/projection.ts#action-recorded (statusByAction projection)",
          "bounded-contexts/marketplace/GLOSSARY.md (Seller Listing Availability)",
          "bounded-contexts/marketplace/features/reports/domain/domain.ts (auto-unlist on distinct-reporter threshold)",
          'bounded-contexts/marketplace/features/reports/api/runtime.test.ts#auto-unlist-threshold ("auto-unlists an active listing only when the distinct reporter window threshold is reached")',
        ],
        openQuestions: [
          'No structured in-product seller appeal workflow is shipped; "Reputation Appeal" is explicitly planned, unshipped Marketplace vocabulary. Account enforcement reasons and stable action identities are now recorded, while #6048 continues to track the broader outcome.',
        ],
        assumptions: [
          {
            assertion:
              "Account suspension, reactivation, and closure are separate event-sourced facts with a closed provenance reason and stable action identity; this recording does not add an appeal workflow or change who may enforce.",
            evidenceRef:
              "bounded-contexts/identity/features/accounts/domain/domain.ts#suspend-command; bounded-contexts/identity/features/accounts/domain/domain.ts#reactivate-command; bounded-contexts/identity/features/accounts/domain/domain.ts#close-command; bounded-contexts/identity/features/accounts/domain/domain.ts#enforcement-events; bounded-contexts/identity/features/accounts/domain/domain.ts#suspend-decision; bounded-contexts/identity/features/accounts/domain/domain.ts#reactivate-decision; bounded-contexts/identity/features/accounts/domain/domain.ts#close-decision (AccountSuspendedEvent/AccountReactivatedEvent/AccountClosedEvent publish AccountEnforcementData)",
          },
          {
            assertion:
              'The only shipped seller-account escalation reachable from content moderation is a status flag ("suspension-escalated"); no automated end-to-end account-suspension execution from a report was found.',
            evidenceRef:
              "bounded-contexts/platform-operations/features/reported-content/read-model/projection.ts#action-recorded",
          },
          {
            assertion:
              'No in-product appeal workflow exists; "Reputation Appeal" is listed as planned, not shipped, vocabulary.',
            evidenceRef:
              "bounded-contexts/marketplace/GLOSSARY.md (Planned Reputation And Authenticity — Reputation Appeal)",
          },
        ],
      },
    },
    {
      id: "dispute-resolution",
      title: "Disputes",
      draftText: `Sections 23 and 24 of the Terms, on arbitration, class actions, governing law and courts, also apply to this agreement. There is one arbitration agreement between us. If you opt out of it under section 23 of the Terms, you have also opted out for this agreement.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Apply the Terms' one arbitration agreement, law and courts to this agreement.",
        decisionRefs: [5681, 5677, 8668, 10299, 4388],
        productTruthRefs: [
          "https://github.com/chase-sets/chase-sets/issues/8668#issuecomment-6043970242",
          "https://github.com/chase-sets/chase-sets/issues/10299#issuecomment-6883088071",
        ],
        openQuestions: [
          "Counsel must confirm that one arbitration agreement, and one opt-out from it, can cover both documents.",
        ],
        assumptions: [],
      },
    },
  ],
};

export function evaluateSellerAgreementPublicationReadiness(
  artifact: SellerAgreementPolicyArtifact,
): PublicPolicyPublicationReadiness {
  return evaluatePublicPolicyPublicationReadiness(artifact, requiredSellerAgreementSubjectIds);
}
