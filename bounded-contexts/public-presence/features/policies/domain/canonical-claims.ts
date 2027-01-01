/**
 * `settled`: the code proves it. `owner-decided`: a contract term the owner chose before general availability; no code
 * proves it and no lawyer has reviewed it, so it keeps an open question for counsel. `unresolved`: nobody has decided.
 */
export type CanonicalClaimStatus = "settled" | "owner-decided" | "unresolved";

/**
 * The closed set of shared sensitive money/custody/processor and
 * authorized-agent-boundary claims that more than one Public Policy Artifact,
 * or more than one section of the same artifact, may need to reference. A
 * claim earns an id here when the same governed proposition surfaces in more
 * than one place and must carry one status everywhere. Adding an id here is
 * the one place a claim's settled/unresolved status is decided; no artifact
 * section may assert a different status for the same id.
 */
export const canonicalClaimIds = [
  "payment-charge-timing-and-capture",
  "payment-chargeback-recovery-mechanism",
  "payout-release-hold-mechanism",
  "wallet-no-interest",
  "wallet-deposit-and-fdic-posture",
  "authorized-agent-principal-responsibility-and-liability-boundary",
  "agent-access-and-agent-caused-account-sanction-boundary",
] as const;

export type CanonicalClaimId = (typeof canonicalClaimIds)[number];

export type CanonicalClaimDefinition = Readonly<{
  status: CanonicalClaimStatus;
  description: string;
  /**
   * The one provenance identity for this shared claim. Every artifact section
   * that references the claim must cite this exact ordered set, so a sibling
   * document cannot silently substitute adjacent but weaker evidence for the
   * same material claim. A claim that is not settled always owns an empty set.
   */
  productTruthRefs: readonly string[];
  /**
   * Only enforced when status is "settled": a section citing this claim must
   * cite at least one product-truth evidence reference whose exact cited
   * source lines contain one of these keywords (case-insensitive), so a
   * citation pointing at unrelated code fails
   * structurally instead of only on human review.
   */
  requiredEvidenceKeywords: readonly string[];
  /**
   * Required when status is "unresolved": the single canonical, generated
   * public disclosure sentence a section renders through a structural
   * `claimDisclosures` entry instead of hand-authored free-form prose. The
   * same registry entry that marks a claim unresolved also controls what the
   * public page says about it, so a section can never render the claim as
   * settled fact while a disclosure segment is in play.
   */
  unresolvedPublicDisclosure?: string;
  /**
   * Narrow, per-claim defense in depth: case-insensitive substrings no
   * document may say. For an unresolved claim they would assert it as settled
   * fact; for an owner-decided claim they contradict or overstate what the
   * owner decided. Checked corpus-wide, independent of whether the section
   * declares the claim in its own `canonicalClaims` manifest.
   */
  forbiddenAssertionPhrases?: readonly string[];
  /** Required when status is "owner-decided". */
  ownerDecision?: Readonly<{
    /** The recorded ruling. A document may state the claim only when this same ruling approved the document. */
    reference: string;
    /**
     * What the approved texts say, one entry for each place that says it. A section that declares the claim must
     * contain every sentence of at least one entry, so the decision cannot be reworded in one document only.
     */
    approvedStatements: readonly (readonly string[])[];
    /** Case-insensitive substrings that state or touch the claim. Only a section that declares it may use them. */
    governedPhrases: readonly string[];
  }>;
}>;

const ownerRuling = "todd-ruling-4388-6115402920";

export const canonicalClaimRegistry: Readonly<Record<CanonicalClaimId, CanonicalClaimDefinition>> = {
  "payment-charge-timing-and-capture": {
    status: "settled",
    description:
      "For ordinary Marketplace payments with a nonzero processor amount, Chase Sets requests a Stripe " +
      "payment session or confirmation of a saved payment method; creation and confirmation requests do not " +
      "establish capture. The Stripe adapter distinguishes setup and authorization from capture outcomes, " +
      "and Payments records capture from mapped webhook or reconciliation results.",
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
    ],
    requiredEvidenceKeywords: [
      "createPaymentSession",
      "payment_intent",
      "pending-confirmation",
      "payment-authorized",
      "payment-captured",
      "RecordPaymentCapture",
      "mapPaymentIntentReconciliationResult",
    ],
  },
  "payment-chargeback-recovery-mechanism": {
    status: "settled",
    description:
      "Chargeback/dispute recovery runs through Settlement's automated Chargeback Clawback hold/recovery/" +
      "release mechanism, distinct from the operator-directed Wallet Adjustment path.",
    productTruthRefs: ["bounded-contexts/settlement/GLOSSARY.md#chargeback-clawback"],
    requiredEvidenceKeywords: ["Chargeback Clawback"],
  },
  "payout-release-hold-mechanism": {
    status: "settled",
    description:
      "Chase Sets models a Settlement-owned Payout Release Hold distinct from Stripe's own processor-level " + "holds.",
    productTruthRefs: ["bounded-contexts/settlement/GLOSSARY.md#payout-release-hold"],
    requiredEvidenceKeywords: ["Payout Release Hold"],
  },
  "wallet-no-interest": {
    status: "owner-decided",
    description:
      "Chase Sets pays no interest on the Chase Sets balance, earnings and added money alike. The owner decided this " +
      "term; no product source or lawyer has confirmed it, so qualified counsel still has to before general " +
      "availability.",
    productTruthRefs: [],
    requiredEvidenceKeywords: [],
    forbiddenAssertionPhrases: [
      "pays interest",
      "pays you interest",
      "will pay interest",
      "will pay you interest",
      "earns interest",
      "will earn interest",
      "accrues interest",
      "bears interest",
      "interest-bearing",
    ],
    ownerDecision: {
      reference: ownerRuling,
      approvedStatements: [["we pay no interest on it"], ["it earns no interest"]],
      governedPhrases: [
        "no interest",
        "earn interest",
        "do not earn interest",
        "does not earn interest",
        "will not earn interest",
        "no interest is paid",
        "does not pay you interest on funds connected to your marketplace payment activity",
        "does not pay interest on funds connected to your marketplace payment activity",
        "does not pay you interest on wallet",
        "does not pay interest on wallet",
        "does not pay you interest on ordinary",
        "does not pay interest on ordinary",
        "does not pay you interest on marketplace payment activity",
        "does not pay interest on marketplace payment activity",
        "does not pay you interest on amounts pending payout",
        "does not pay interest on amounts pending payout",
        "does not pay interest on your wallet",
        "does not pay you interest on your wallet",
        "does not pay interest on any wallet",
        "does not pay you interest on any wallet",
        "does not pay interest on the wallet",
        "does not pay you interest on the wallet",
        "does not pay interest on a wallet",
        "does not pay you interest on a wallet",
        "does not pay interest on funds in your wallet",
        "does not pay you interest on funds in your wallet",
        "does not pay interest on funds in any wallet",
        "does not pay you interest on funds in any wallet",
        "does not pay interest on funds in the wallet",
        "does not pay you interest on funds in the wallet",
        "does not pay interest on funds in a wallet",
        "does not pay you interest on funds in a wallet",
        "does not pay interest on your marketplace payment activity",
        "does not pay you interest on your marketplace payment activity",
        "does not pay interest on any marketplace payment activity",
        "does not pay you interest on any marketplace payment activity",
        "does not pay interest on the marketplace payment activity",
        "does not pay you interest on the marketplace payment activity",
        "does not pay interest on your ordinary",
        "does not pay you interest on your ordinary",
        "does not pay interest on any ordinary",
        "does not pay you interest on any ordinary",
        "does not pay interest on the ordinary",
        "does not pay you interest on the ordinary",
        "does not pay interest on an ordinary",
        "does not pay you interest on an ordinary",
        "does not pay interest on pending payout",
        "does not pay you interest on pending payout",
        "does not pay interest on your pending payout",
        "does not pay you interest on your pending payout",
        "does not pay interest on any pending payout",
        "does not pay you interest on any pending payout",
        "does not pay interest on the pending payout",
        "does not pay you interest on the pending payout",
        "does not pay interest on any amount pending payout",
        "does not pay you interest on any amount pending payout",
        "does not pay interest on any amounts pending payout",
        "does not pay you interest on any amounts pending payout",
        "does not pay interest on your amount pending payout",
        "does not pay you interest on your amount pending payout",
        "does not pay interest on your amounts pending payout",
        "does not pay you interest on your amounts pending payout",
        "does not pay interest on the amount pending payout",
        "does not pay you interest on the amount pending payout",
        "does not pay interest on the amounts pending payout",
        "does not pay you interest on the amounts pending payout",
      ],
    },
  },
  "wallet-deposit-and-fdic-posture": {
    status: "owner-decided",
    description:
      "The Chase Sets balance is a record of what Chase Sets and the account owe each other. It is not a bank account " +
      "or deposit, and Chase Sets provides no FDIC or other government insurance for it. The owner decided this term; " +
      "qualified counsel still has to confirm the classification before general availability.",
    productTruthRefs: [],
    requiredEvidenceKeywords: [],
    forbiddenAssertionPhrases: [
      "is insured by the fdic",
      "are insured by the fdic",
      "fdic-insured",
      "fdic insured",
      "covered by fdic",
      "covered by the fdic",
      "is a bank account",
      "is a bank deposit",
      "is a deposit",
    ],
    ownerDecision: {
      reference: ownerRuling,
      approvedStatements: [
        [
          "the wallet is not a bank account or deposit, and chase sets is not a bank",
          "we do not provide fdic or any other government insurance for your balance",
        ],
        ["it is a record of what we owe each other and not a bank account, we do not insure it"],
      ],
      governedPhrases: ["fdic", "not a deposit", "non-deposit", "deposit insur", "not a bank account"],
    },
  },
  "authorized-agent-principal-responsibility-and-liability-boundary": {
    status: "owner-decided",
    description:
      "What an authorized software agent does within the access it was given counts as done by the account holder, " +
      "until the access is removed. The holder is not responsible for anything outside that access or caused by a " +
      "failure of Chase Sets. The owner decided this boundary; qualified counsel still has to confirm it before " +
      "general availability.",
    productTruthRefs: [],
    requiredEvidenceKeywords: [],
    forbiddenAssertionPhrases: [
      "you are fully responsible for",
      "you are solely responsible for",
      "is liable for all",
      "assumes all liability",
      "accepts full liability",
      "responsible for actions your authorized agent",
      "for all activity conducted through your account",
    ],
    ownerDecision: {
      reference: ownerRuling,
      approvedStatements: [
        [
          "what an agent does within the access you gave it counts as done by you",
          "this stops when you remove its access",
          "you are not responsible for something an agent does outside the access you gave it, or for something that happens because our system failed",
        ],
        [
          "what an agent does within the access you gave it, until you remove that access, counts as done by you",
          "it does not include what an agent does outside that access or because our system failed",
        ],
        [
          "for software agents as described in section 11",
          "you are not responsible for unauthorized use that happens because of our failure or after you have told us about it",
        ],
      ],
      governedPhrases: ["counts as done by you", "responsible for your agent", "responsible for an agent"],
    },
  },
  "agent-access-and-agent-caused-account-sanction-boundary": {
    status: "owner-decided",
    description:
      "Chase Sets may limit or stop an authorized software agent's access and tells the account holder when it does. " +
      "It may act against the account because of an agent only for the reasons, and in the way, that the Terms give " +
      "for every account. The owner decided this boundary; qualified counsel still has to confirm it before general " +
      "availability.",
    productTruthRefs: [],
    requiredEvidenceKeywords: [],
    forbiddenAssertionPhrases: [
      "may suspend or revoke at any time",
      "at chase sets' sole discretion",
      "without notice or liability",
      "immediately terminate agent access",
      "reserves the right to revoke",
      "suspend an agent's access, or your account",
    ],
    ownerDecision: {
      reference: ownerRuling,
      approvedStatements: [
        [
          "we may limit or stop an agent's access to protect you, other users or our service, and we will tell you if we do",
          "we may restrict your account because of an agent's conduct only for the reasons, and in the way, described in section 16",
        ],
        [
          "we may limit or stop an agent or a program if it breaks these terms, puts people or our service at risk, or if the law requires it",
          "we tell the account holder",
          "we take action against an account because of an agent only for the reasons and in the way that section 16 of the terms describes",
        ],
      ],
      governedPhrases: ["limit or stop an agent", "because of an agent", "suspend an agent", "revoke an agent"],
    },
  },
} as const;

export const paymentChargeTimingAndCaptureProductTruthRefs =
  canonicalClaimRegistry["payment-charge-timing-and-capture"].productTruthRefs;
export const paymentChargebackRecoveryProductTruthRefs =
  canonicalClaimRegistry["payment-chargeback-recovery-mechanism"].productTruthRefs;
export const payoutReleaseHoldProductTruthRefs =
  canonicalClaimRegistry["payout-release-hold-mechanism"].productTruthRefs;

/**
 * The single source of an unresolved claim's public disclosure text. A
 * section's `claimDisclosures` entries render through this resolver instead
 * of hand-typed prose, so the same registry entry that marks a claim
 * unresolved is the only place that can produce what the public page says
 * about it.
 */
export function resolveUnresolvedPublicDisclosureText(claimId: CanonicalClaimId): string {
  const definition = canonicalClaimRegistry[claimId];
  if (definition.status !== "unresolved" || !definition.unresolvedPublicDisclosure) {
    throw new Error(`Canonical claim '${claimId}' has no unresolved public disclosure text to render.`);
  }
  return definition.unresolvedPublicDisclosure;
}
