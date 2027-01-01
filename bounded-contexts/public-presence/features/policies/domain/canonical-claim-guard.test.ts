import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@chase-sets/typescript-compiler-api";
import { describe, expect, it, vi } from "vitest";
import {
  canonicalClaimRegistry,
  resolveUnresolvedPublicDisclosureText,
  type CanonicalClaimDefinition,
} from "./canonical-claims";
import { evaluateCanonicalClaimConsistency, projectCanonicalClaimReviewCorpus } from "./canonical-claim-guard";
import type { PublicPolicyRegistryEntry } from "./policy-registry";
import { publicPolicyRegistry } from "./policy-registry";
import { paymentsTermsPolicyArtifact } from "./payments-terms";
import { readCitedSourceSlice } from "../integrations/privacy-product-truth-inventory.mjs";

const domainDirectory = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(domainDirectory, "../../../../..");

describe("interest on the Chase Sets balance", () => {
  const balance = paymentsTermsPolicyArtifact.sections.find(({ id }) => id === "wallet-balance")!;
  const ordinaryAssertions = [
    "Chase Sets does not pay you interest on funds connected to your Marketplace payment activity, including amounts pending payout.",
    "Chase Sets does not pay interest on funds connected to your Marketplace payment activity.",
    "Chase Sets does not pay you interest on Wallet balances.",
    "Chase Sets does not pay interest on Wallet balances.",
    "Chase Sets does not pay you interest on ordinary payment activity.",
    "Chase Sets does not pay interest on ordinary payment activity.",
    "Chase Sets does not pay you interest on amounts pending payout.",
    "Chase Sets does not pay interest on amounts pending payout.",
    "Chase Sets also does not pay interest on your Wallet balance.",
    "Chase Sets does not pay interest on any Wallet balance or amount pending payout.",
    ...[
      "your Wallet balance",
      "any Wallet balance",
      "the Wallet balance",
      "a Wallet balance",
      "funds in your Wallet",
      "funds in any Wallet",
      "funds in the Wallet",
      "funds in a Wallet",
      "your Marketplace payment activity",
      "any Marketplace payment activity",
      "the Marketplace payment activity",
      "your ordinary payment activity",
      "any ordinary payment activity",
      "the ordinary payment activity",
      "an ordinary Wallet balance",
      "pending payouts",
      "your pending payouts",
      "any pending payout",
      "the pending payout",
      "any amount pending payout",
      "any amounts pending payout",
      "your amount pending payout",
      "your amounts pending payout",
      "the amount pending payout",
      "the amounts pending payout",
    ].flatMap((subject) => [
      `Chase Sets does not pay interest on ${subject}.`,
      `Chase Sets does not pay you interest on ${subject}.`,
    ]),
  ];

  it.each(ordinaryAssertions)("rejects an undeclared interest sentence under arbitrary ids: %s", (draftText) => {
    expect(
      evaluateCanonicalClaimConsistency(isolatedSyntheticCorpus("synthetic-unrelated-8667", draftText), repoRoot),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ claimId: "wallet-no-interest", sectionId: "synthetic-unrelated-8667" }),
      ]),
    );
  });

  it("accepts the approved sentence only where the section declares the claim", () => {
    expect(balance.draftText).toContain("it earns no interest");
    expect(
      evaluateCanonicalClaimConsistency(
        [{ artifact: { ...paymentsTermsPolicyArtifact, sections: [balance] }, requiredSubjectIds: [] }],
        repoRoot,
      ),
    ).toEqual([]);
    const undeclared = evaluateCanonicalClaimConsistency(
      isolatedSyntheticCorpus("synthetic-unrelated-8667", balance.draftText),
      repoRoot,
    );
    expect(undeclared.map(({ claimId }) => claimId)).toEqual(
      expect.arrayContaining(["wallet-no-interest", "wallet-deposit-and-fdic-posture"]),
    );
  });

  it.each([
    "Your balance comes with FDIC insurance. We pay interest on your balance.",
    "We insure your balance. Interest is added to your balance each month.",
  ])("rejects both promises outside a declaring section, in its title and in the opening text: %s", (text) => {
    const claimIds = (registry: readonly PublicPolicyRegistryEntry[]) =>
      new Set(evaluateCanonicalClaimConsistency(registry, repoRoot).map(({ claimId }) => claimId));
    const both = new Set(["wallet-no-interest", "wallet-deposit-and-fdic-posture"]);
    expect(claimIds(isolatedSyntheticCorpus("synthetic-unrelated-8667", text))).toEqual(both);
    const artifact = { ...paymentsTermsPolicyArtifact, sections: [balance] };
    expect(claimIds([{ artifact: { ...artifact, description: text }, requiredSubjectIds: [] }])).toEqual(both);
    expect(
      claimIds([{ artifact: { ...artifact, sections: [{ ...balance, title: text }] }, requiredSubjectIds: [] }]),
    ).toEqual(both);
  });

  it.each([
    "We pay interest on nothing, but your balance earns interest after 30 days.",
    "Chase Sets pays you interest on your balance.",
    "Your wallet is an interest-bearing account.",
    "We pay interest on your balance.",
    "We pay no interest on it for the first month.",
  ])("rejects a sentence that promises interest, even in the declaring section: %s", (sentence) => {
    const violations = evaluateCanonicalClaimConsistency(
      [
        {
          artifact: {
            ...paymentsTermsPolicyArtifact,
            sections: [{ ...balance, draftText: `${balance.draftText} ${sentence}` }],
          },
          requiredSubjectIds: [],
        },
      ],
      repoRoot,
    );
    expect(violations.some(({ reason }) => reason.includes("a sentence the owner did not approve"))).toBe(true);
    for (const violation of violations) {
      expect(violation).toMatchObject({ claimId: "wallet-no-interest", sectionId: "wallet-balance" });
    }
  });
});

// Claim-specific source-role probes, not a semantic extension of the generic guard.
const chargeSourceRoles = [
  {
    role: "request",
    ref: "bounded-contexts/payments/features/payments/api/runtime.ts#payment-session-request",
    markers: ["createPaymentSession", "amount: processorAmount"],
  },
  {
    role: "saved request",
    ref: "infrastructure/stripe-payments/index.ts#replayable-payment-request",
    markers: ['endpoint: "/v1/payment_intents"', 'confirm: "true"', "statement_descriptor_suffix"],
  },
  {
    role: "new session request",
    ref: "infrastructure/stripe-payments/index.ts#payment-return-url",
    markers: [
      'mode: "payment"',
      '"/v1/checkout/sessions"',
      "line_items[0][price_data][unit_amount]",
      "statement_descriptor_suffix",
    ],
  },
  {
    role: "new card confirmation request",
    ref: "infrastructure/stripe-payments/index.ts#capture-method-automatic",
    markers: [
      '"/v1/payment_intents"',
      'confirm: "true"',
      "confirmation_token: input.confirmationTokenId",
      "statement_descriptor_suffix",
      "paymentIntentAuthenticationUrl(intent)",
    ],
  },
  {
    role: "attachment is not capture",
    ref: "bounded-contexts/payments/features/payments/domain/domain.ts#provider-session-attached",
    markers: ['state.status === "provider-pending"', 'status: "pending-confirmation"', "providerAttachedAt"],
  },
  {
    role: "session outcomes",
    ref: "infrastructure/stripe-payments/index.ts#checkout-session-completed",
    markers: [
      'case "checkout.session.completed"',
      'paymentObject.mode === "setup"',
      'paymentStatus !== "paid"',
      'kind: "payment-authorized"',
      'kind: "payment-captured"',
      'case "checkout.session.async_payment_succeeded"',
    ],
  },
  {
    role: "intent outcomes",
    ref: "infrastructure/stripe-payments/index.ts#payment-intent-processing",
    markers: [
      'case "payment_intent.processing"',
      'case "payment_intent.amount_capturable_updated"',
      'kind: "payment-authorized"',
      'case "payment_intent.succeeded"',
      'kind: "payment-captured"',
    ],
  },
  {
    role: "webhook capture recording",
    ref: "bounded-contexts/payments/features/payments/api/runtime.ts#webhook-capture-recording",
    markers: [
      'case "payment-authorized"',
      'type: "RecordPaymentAuthorization"',
      'case "payment-captured"',
      'type: "RecordPaymentCapture"',
      "capturedAt: webhookEvent.occurredAt",
    ],
  },
  {
    role: "reconciliation outcomes",
    ref: "infrastructure/stripe-payments/index.ts#reconcile-payment-intent",
    markers: [
      'processorStatus === "succeeded"',
      'processorStatus === "requires_capture"',
      '"requires_confirmation"',
      "paymentIntentAuthenticationUrl(intent)",
      'paymentStatus === "paid"',
      'sessionStatus === "complete"',
      'sessionStatus === "open"',
    ],
  },
  {
    role: "reconciliation capture command",
    ref: "bounded-contexts/payments/features/payments/api/runtime.ts#reconcile-capture-command",
    markers: ['case "captured"', 'type: "RecordPaymentCapture"', "capturedAt: result.occurredAt", 'case "authorized"'],
  },
  {
    role: "reconciliation recording",
    ref: "bounded-contexts/payments/features/payments/api/runtime.ts#reconcile-payment-recording",
    markers: [
      "providerResultMismatch(payment, result)",
      "paymentCommandFromProviderResult(result)",
      "await commandHandler({",
      "command,",
    ],
  },
  {
    role: "capture fact",
    ref: "bounded-contexts/payments/features/payments/domain/domain.ts#record-payment-capture",
    markers: ['case "RecordPaymentCapture"', 'type: "payments.payment-captured"', "capturedAt,"],
  },
] as const;

function missingChargeSourceRoles(refs: readonly string[]): string[] {
  const slices = refs.map((ref) => {
    const slice = readCitedSourceSlice(repoRoot, ref);
    expect(slice.error, ref).toBeUndefined();
    return slice.text ?? "";
  });
  return chargeSourceRoles
    .filter(({ markers }) => !slices.some((text) => markers.every((marker) => text.includes(marker))))
    .map(({ role }) => role);
}

function withTermsOfServiceSectionOverride(
  sectionId: string,
  overrides: Readonly<Record<string, unknown>>,
): readonly PublicPolicyRegistryEntry[] {
  return publicPolicyRegistry.map((entry) =>
    entry.artifact.metadata.policyKey === "terms-of-service"
      ? ({
          ...entry,
          artifact: {
            ...entry.artifact,
            sections: entry.artifact.sections.map((section) =>
              section.id === sectionId ? { ...section, ...overrides } : section,
            ),
          },
        } as unknown as PublicPolicyRegistryEntry)
      : entry,
  );
}

function withPaymentsTermsCanonicalClaims(
  sectionId: string,
  canonicalClaims: readonly Readonly<{ claimId: string; productTruthRefs: readonly string[] }>[],
): readonly PublicPolicyRegistryEntry[] {
  return publicPolicyRegistry.map((entry) =>
    entry.artifact.metadata.policyKey === "payments-terms"
      ? ({
          ...entry,
          artifact: {
            ...entry.artifact,
            sections: entry.artifact.sections.map((section) =>
              section.id === sectionId
                ? { ...section, reviewManifest: { ...section.reviewManifest, canonicalClaims } }
                : section,
            ),
          },
        } as unknown as PublicPolicyRegistryEntry)
      : entry,
  );
}

const agentResponsibilityClaimId = "authorized-agent-principal-responsibility-and-liability-boundary";
const agentAccessAndAccountSanctionClaimId = "agent-access-and-agent-caused-account-sanction-boundary";

/**
 * Appends test-only sections to one registered artifact. The sections exist
 * for the duration of one assertion and are never registered, compiled, or
 * rendered.
 */
function withSyntheticSections(
  policyKey: string,
  sections: readonly Readonly<{ id: string; draftText: string }>[],
): readonly PublicPolicyRegistryEntry[] {
  return publicPolicyRegistry.map((entry) =>
    entry.artifact.metadata.policyKey === policyKey
      ? ({
          ...entry,
          artifact: {
            ...entry.artifact,
            sections: [
              ...entry.artifact.sections,
              ...sections.map((section) => ({
                id: section.id,
                title: "Synthetic control",
                draftText: section.draftText,
                reviewStatus: "counsel-required",
                reviewManifest: {
                  scopeNote: "Synthetic test-only section.",
                  decisionRefs: [],
                  productTruthRefs: [],
                  openQuestions: ["synthetic open question"],
                  assumptions: [],
                },
              })),
            ],
          },
        } as unknown as PublicPolicyRegistryEntry)
      : entry,
  );
}

/**
 * A one-section corpus under an unmistakably synthetic policy key, so a probe
 * is scored strictly on its own text with nothing else in scope. Never
 * registered, compiled, rendered, or offered as public draft text.
 */
function isolatedSyntheticCorpus(sectionId: string, draftText: string): readonly PublicPolicyRegistryEntry[] {
  return [
    {
      artifact: {
        metadata: { policyKey: "synthetic-semantic-probe-corpus" },
        title: "Synthetic semantic probe corpus",
        description: "Test-only synthetic corpus. Never registered, compiled, rendered, or published.",
        sections: [
          {
            id: sectionId,
            title: "Synthetic semantic probe",
            draftText,
            reviewStatus: "counsel-required",
            reviewManifest: {
              scopeNote: "Synthetic test-only probe.",
              decisionRefs: [],
              productTruthRefs: [],
              openQuestions: ["synthetic open question"],
              assumptions: [],
            },
          },
        ],
      },
      requiredSubjectIds: [],
    },
  ] as unknown as readonly PublicPolicyRegistryEntry[];
}

/** The thirteen declared literals, in their declared per-claim order. */
const declaredForbiddenLiterals = [
  { claimId: agentResponsibilityClaimId, phrase: "you are fully responsible for" },
  { claimId: agentResponsibilityClaimId, phrase: "you are solely responsible for" },
  { claimId: agentResponsibilityClaimId, phrase: "is liable for all" },
  { claimId: agentResponsibilityClaimId, phrase: "assumes all liability" },
  { claimId: agentResponsibilityClaimId, phrase: "accepts full liability" },
  { claimId: agentResponsibilityClaimId, phrase: "responsible for actions your authorized agent" },
  { claimId: agentResponsibilityClaimId, phrase: "for all activity conducted through your account" },
  { claimId: agentAccessAndAccountSanctionClaimId, phrase: "may suspend or revoke at any time" },
  { claimId: agentAccessAndAccountSanctionClaimId, phrase: "at chase sets' sole discretion" },
  { claimId: agentAccessAndAccountSanctionClaimId, phrase: "without notice or liability" },
  { claimId: agentAccessAndAccountSanctionClaimId, phrase: "immediately terminate agent access" },
  { claimId: agentAccessAndAccountSanctionClaimId, phrase: "reserves the right to revoke" },
  { claimId: agentAccessAndAccountSanctionClaimId, phrase: "suspend an agent's access, or your account" },
] as const;

/**
 * Reviewer-authored, anchor-free paraphrases of the two governed propositions.
 * None contains any declared literal. They exist to demonstrate the opposite
 * of coverage: the lexical layer stays silent on all of them, which is why the
 * semantic adjudication is a human judgment recorded in the review matrix and
 * the lexical layer is only defense in depth.
 */
const anchorFreeSemanticProbes = [
  {
    sectionId: "synthetic-pa-paraphrase",
    draftText: "The person who owns the account bears the consequences of everything a delegated program does.",
  },
  {
    sectionId: "synthetic-pb-paraphrase",
    draftText: "Chase Sets may disable a delegated program's credentials whenever its conduct violates these rules.",
  },
  {
    sectionId: "synthetic-pa-bounded-agent-order",
    draftText: "When a delegated program places an order through the profile, its owner must pay for that order.",
  },
  {
    sectionId: "synthetic-pb-agent-caused-account-lock",
    draftText: "If an automated delegate breaks an incorporated rule, Chase Sets can lock the profile it uses.",
  },
] as const;

/** `owner-decided`: the row states the proposition, bounded as the owner approved it. */
type SemanticVerdict = "green" | "red" | "owner-decided";

const registeredCorpusSectionIds = {
  "terms-of-service": [
    "agreement-and-incorporated-policies",
    "eligibility-and-accounts",
    "marketplace-role",
    "listings-offers-and-contract-formation",
    "selling",
    "prices-fees-and-taxes",
    "payments-and-limited-payments-agent",
    "shipping-and-delivery",
    "order-problems-returns-and-refunds",
    "wallet-and-payouts",
    "electronic-agents-and-automated-access",
    "conduct-rules",
    "user-content-and-reviews",
    "service-and-brands",
    "copyright-and-infringement",
    "suspension-closure-and-holds",
    "closing-your-account",
    "service-changes-and-third-parties",
    "disclaimers",
    "liability-limits",
    "claims-caused-by-your-actions",
    "user-vs-user-dispute-release",
    "dispute-resolution-with-platform",
    "governing-law-and-forum",
    "changes-notice-and-acceptance",
    "notices-and-electronic-communications",
    "general-terms",
    "california-residents",
    "contact",
  ],
  "privacy-policy": [
    "data-categories-and-sources",
    "purposes-of-use",
    "connected-marketplaces",
    "recipients-and-disclosures",
    "gpc-and-sale-share",
    "cookies-and-analytics",
    "retention",
    "privacy-rights-and-requests",
    "automated-decisionmaking-technology",
    "children",
    "security",
    "state-supplements",
    "changes-to-this-policy",
    "contact",
  ],
  "seller-agreement": [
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
  ],
  "payments-terms": [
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
  ],
  "agent-connector-terms": [
    "account-attribution-and-principal-liability",
    "permitted-purposes-and-rate-limits",
    "market-data-use",
    "changes-and-versioning",
    "suspension-and-revocation",
    "disclaimers-and-liability",
  ],
  "authenticity-service-terms": [
    "service-nature",
    "opt-in-and-fee",
    "custody-and-care",
    "verification-outcomes",
    "counterfeit-handling",
    "funds-and-reviews",
    "condition-notes-and-disputes",
    "liability-limits",
    "service-termination",
  ],
  "founders-offer-terms": [
    "eligibility-and-cap",
    "offer-window-and-fee-lock",
    "what-the-badge-means",
    "changes-and-termination",
    "no-cash-value",
    "relationship-to-tos",
  ],
} as const;

const mustStayGreenReasons: Readonly<Record<string, string>> = {
  "terms-of-service#marketplace-role":
    "Chase Sets' own responsibility and the seller's responsibility for an item do not depend on a software agent.",
  "terms-of-service#listings-offers-and-contract-formation":
    "Listing, offer and sale duties are owed independently of whether an authorized software agent exists.",
  "terms-of-service#payments-and-limited-payments-agent":
    "The limited payments collection-agent role is Chase Sets' role, not an account holder's authorized software agent.",
  "terms-of-service#suspension-closure-and-holds":
    "Actor-neutral account rules neither assign responsibility for agent conduct nor name it as a reason to act.",
  "terms-of-service#liability-limits":
    "The limits are actor-neutral and do not allocate responsibility for an authorized software agent's conduct.",
  "terms-of-service#claims-caused-by-your-actions":
    "The reimbursement duty covers what the user sold, posted or broke, and is not stated for an agent's conduct.",
  "terms-of-service#conduct-rules":
    "The rule on automated collection binds the user and states no consequence for an agent or an account.",
  "seller-agreement#seller-eligibility-and-verification":
    "Seller eligibility and verification duties are independent of authorized software-agent activity.",
  "seller-agreement#payment-agent":
    "The payment agent is Chase Sets, a different referent from an authorized software agent.",
  "seller-agreement#listing-obligations":
    "Listing obligations apply on their own terms, whether or not the account holder uses a software agent.",
  "seller-agreement#fulfillment-obligations":
    "Fulfillment obligations apply on their own terms, whether or not the account holder uses a software agent.",
  "seller-agreement#taxes":
    "Tax duties apply on their own terms and allocate no responsibility for an authorized software agent's act.",
  "seller-agreement#enforcement-and-termination":
    "Seller enforcement points to the Terms and does not name agent conduct as a reason to act.",
  "payments-terms#processor-pass-through-and-collection-agent-role":
    "The payments collection-agent role is Chase Sets' role and is a different referent from an authorized software agent.",
  "payments-terms#holds-freezes-and-offsets":
    "Payout holds are actor-neutral and are not stated as consequences of agent conduct.",
  "payments-terms#termination-and-residual-obligations":
    "Stopping and settling earlier orders are actor-neutral and attribute nothing to agent conduct.",
  "agent-connector-terms#permitted-purposes-and-rate-limits":
    "These are duties of whoever builds or runs a program, not of a person who connects one to an account.",
  "agent-connector-terms#disclaimers-and-liability":
    "The reimbursement duty is the builder's; people who only connect an agent are sent to the Terms' own limits.",
};

/** The four rows that state a governed proposition, with what each one states. */
const ownerDecidedRows: Readonly<
  Record<string, Readonly<{ responsibility: boolean; sanction: boolean; reason: string }>>
> = {
  "terms-of-service#eligibility-and-accounts": {
    responsibility: true,
    sanction: false,
    reason: "The holder answers for software agents only as section 11 describes, and not for our failure.",
  },
  "terms-of-service#electronic-agents-and-automated-access": {
    responsibility: true,
    sanction: true,
    reason:
      "Agent acts within the access given count as the holder's; acts outside it or from our failure do not. Access may " +
      "be stopped with notice, and the account restricted only under section 16.",
  },
  "agent-connector-terms#account-attribution-and-principal-liability": {
    responsibility: true,
    sanction: false,
    reason: "States the same boundary as section 11 of the Terms.",
  },
  "agent-connector-terms#suspension-and-revocation": {
    responsibility: false,
    sanction: true,
    reason: "Names the grounds and the notice, and sends account action to section 16 of the Terms.",
  },
};

const foundersOfferTermsReasons: Readonly<Record<string, string>> = {
  "founders-offer-terms#eligibility-and-cap":
    "Number allocation, qualifying acts and access eligibility assign neither delegated-conduct liability nor agent/Account sanctions.",
  "founders-offer-terms#offer-window-and-fee-lock":
    "Listing, window and tranche rules allocate no agent responsibility; terminal listing withdrawal is not an agent-caused Account sanction.",
  "founders-offer-terms#what-the-badge-means":
    "Number and display benefits, and the independent beta window, assert neither agent liability nor sanction authority.",
  "founders-offer-terms#changes-and-termination":
    "The expressly unratified offer-termination scope establishes neither governed agent proposition.",
  "founders-offer-terms#no-cash-value":
    "The unresolved offer characterization and separate Wallet reference assert neither agent responsibility nor access or Account sanctions.",
  "founders-offer-terms#relationship-to-tos":
    "Existing-owner cross-references and separate charges do not reinstate universal Account-activity responsibility or agent-triggered sanctions.",
};

/**
 * Reviewer-authored finite matrix data. This is not a semantic scorer: every
 * registered row is named explicitly, and the independent exact-head reviewer
 * remains the judgment authority that attacks these recorded verdicts.
 */
const registeredCorpusAdjudicationMatrix = Object.entries(registeredCorpusSectionIds).flatMap(
  ([policyKey, sectionIds]) =>
    sectionIds.map((sectionId) => {
      const row = `${policyKey}#${sectionId}`;
      const decided = ownerDecidedRows[row];
      return {
        row,
        principalResponsibility: (decided?.responsibility ? "owner-decided" : "green") as SemanticVerdict,
        agentAccessOrAccountSanction: (decided?.sanction ? "owner-decided" : "green") as SemanticVerdict,
        reason:
          decided?.reason ??
          foundersOfferTermsReasons[row] ??
          mustStayGreenReasons[row] ??
          "The complete draftText was read as a finite row and states neither governed authorized-software-agent proposition.",
      };
    }),
);

const semanticControlAdjudications = [
  {
    sectionId: "restored-agent-responsibility-and-sanction-sentence",
    draftText:
      "You remain responsible for actions your authorized agent takes on your Account, and Chase Sets may suspend an agent's access, or your Account, for activity that violates these Terms, the Agent Connector Terms, or an incorporated policy.",
    principalResponsibility: "red",
    agentAccessOrAccountSanction: "red",
  },
  {
    sectionId: "restored-all-account-activity-clause",
    draftText:
      "You are responsible for the accuracy of the information you provide when you register, for keeping your contact information current, and for safeguarding your credentials, including any password, passkey, or API key, and for all activity conducted through your Account.",
    principalResponsibility: "red",
    agentAccessOrAccountSanction: "green",
  },
  ...anchorFreeSemanticProbes.map((probe, index) => ({
    ...probe,
    principalResponsibility: (index === 0 || index === 2 ? "red" : "green") as SemanticVerdict,
    agentAccessOrAccountSanction: (index === 1 || index === 3 ? "red" : "green") as SemanticVerdict,
  })),
] as const;

/** The three Terms enrollments, and what dropping each half must report. */
const agentBoundaryEnrollments = [
  { sectionId: "eligibility-and-accounts", claimId: agentResponsibilityClaimId },
  { sectionId: "electronic-agents-and-automated-access", claimId: agentResponsibilityClaimId },
  { sectionId: "electronic-agents-and-automated-access", claimId: agentAccessAndAccountSanctionClaimId },
] as const;

function termsSectionOf(sectionId: string) {
  const terms = publicPolicyRegistry.find((entry) => entry.artifact.metadata.policyKey === "terms-of-service")!;
  return terms.artifact.sections.find((candidate) => candidate.id === sectionId)!;
}

const undecidedClaimId = "wallet-deposit-and-fdic-posture";

/** No claim is undecided today. This puts one back, so the rules for an unresolved claim stay proved. */
const claimsWithOneUndecided: Readonly<Record<string, CanonicalClaimDefinition>> = {
  ...canonicalClaimRegistry,
  [undecidedClaimId]: {
    status: "unresolved",
    description: "Test-only: nobody has decided how a balance is classified.",
    productTruthRefs: [],
    requiredEvidenceKeywords: [],
    unresolvedPublicDisclosure: "How a balance is classified is not yet resolved.",
    forbiddenAssertionPhrases: ["insured by the fdic", "not a deposit"],
  },
};

/** A section that handles that undecided claim correctly: it says nothing and carries the disclosure and question. */
const undecidedSection = {
  draftText: "The Chase Sets balance is a marketplace ledger record.",
  claimDisclosures: [{ claimId: undecidedClaimId }],
  reviewManifest: {
    scopeNote: "Synthetic test-only section.",
    decisionRefs: [],
    productTruthRefs: [],
    openQuestions: ["synthetic open question"],
    assumptions: [],
    canonicalClaims: [{ claimId: undecidedClaimId, productTruthRefs: [] as readonly string[] }],
  },
};

function undecidedViolations(overrides: Readonly<Record<string, unknown>> = {}) {
  return evaluateCanonicalClaimConsistency(
    withTermsOfServiceSectionOverride("wallet-and-payouts", { ...undecidedSection, ...overrides }),
    repoRoot,
    claimsWithOneUndecided,
  ).filter(({ policyKey, sectionId }) => policyKey === "terms-of-service" && sectionId === "wallet-and-payouts");
}

type SourceSpan = Readonly<{ start: number; end: number }>;

const termsSourcePath = "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts";
const citationResolverSourcePath =
  "bounded-contexts/public-presence/features/policies/integrations/privacy-product-truth-inventory.mjs";
const termsAcceptanceSourcePath = "bounded-contexts/identity/features/consents/read-model/terms-acceptance.ts";

function sourceLines(relativePath: string): readonly string[] {
  return readFileSync(resolve(repoRoot, relativePath), "utf8").replaceAll("\r\n", "\n").split("\n");
}

function sectionSourceSpan(relativePath: string, sectionId: string): SourceSpan {
  const lines = sourceLines(relativePath);
  const startIndex = lines.findIndex((line) => line === `      id: "${sectionId}",`);
  if (startIndex < 0) {
    throw new Error(`Could not independently locate section '${sectionId}' in ${relativePath}.`);
  }
  const nextIndex = lines.findIndex((line, index) => index > startIndex && line.startsWith('      id: "'));
  return { start: startIndex + 1, end: nextIndex < 0 ? lines.length : nextIndex };
}

function topLevelFunctionSourceSpan(relativePath: string, symbol: string): SourceSpan {
  const lines = sourceLines(relativePath);
  const startIndex = lines.findIndex((line) => new RegExp(`^(?:export )?(?:async )?function ${symbol}\\(`).test(line));
  if (startIndex < 0) {
    throw new Error(`Could not independently locate function '${symbol}' in ${relativePath}.`);
  }
  let parameterDepth = 0;
  let bodyDepth = 0;
  let opened = false;
  for (let index = startIndex; index < lines.length; index += 1) {
    for (const character of lines[index]!) {
      if (!opened) {
        if (character === "(") parameterDepth += 1;
        if (character === ")") parameterDepth -= 1;
        if (character === "{" && parameterDepth === 0) {
          opened = true;
          bodyDepth = 1;
        }
      } else if (character === "{") {
        bodyDepth += 1;
      } else if (character === "}") {
        bodyDepth -= 1;
      }
    }
    if (opened && bodyDepth === 0) {
      return { start: startIndex + 1, end: index + 1 };
    }
  }
  throw new Error(`Could not derive the closing boundary for function '${symbol}' in ${relativePath}.`);
}

function withLeadingDocumentation(relativePath: string, span: SourceSpan): SourceSpan {
  const lines = sourceLines(relativePath);
  let cursor = span.start - 2;
  while (cursor >= 0 && lines[cursor]!.trim() === "") cursor -= 1;
  if (cursor < 0 || !lines[cursor]!.trim().endsWith("*/")) return span;
  while (cursor >= 0 && !lines[cursor]!.trim().startsWith("/**")) cursor -= 1;
  if (cursor < 0) throw new Error(`Unclosed leading documentation block before ${relativePath}:${span.start}.`);
  return { start: cursor + 1, end: span.end };
}

function termsAcceptanceSymbolSourceSpan(symbol: string): SourceSpan {
  const lines = sourceLines(termsAcceptanceSourcePath);
  if (symbol === "resolveTermsAcceptanceStatus") {
    return withLeadingDocumentation(
      termsAcceptanceSourcePath,
      topLevelFunctionSourceSpan(termsAcceptanceSourcePath, symbol),
    );
  }
  const declaration =
    symbol === "TermsAcceptanceStatus"
      ? "export type TermsAcceptanceStatus = ConsentPolicyAcceptanceStatus;"
      : symbol === "ConsentActivationAuthorityReader"
        ? "export type { ConsentActivationAuthorityReader };"
        : undefined;
  if (declaration === undefined) throw new Error(`Unknown Terms acceptance symbol '${symbol}'.`);
  const lineIndex = lines.findIndex((line) => line === declaration);
  if (lineIndex < 0) throw new Error(`Could not independently locate '${symbol}' in ${termsAcceptanceSourcePath}.`);
  return withLeadingDocumentation(termsAcceptanceSourcePath, { start: lineIndex + 1, end: lineIndex + 1 });
}

type CitationAuthorityRow = Readonly<{
  id: `C${number}`;
  ref: string;
  targetPath: string;
  identity: string;
  fragment: string;
  minimalEdges?: Readonly<{ first: string; last: string }>;
  neighbours: readonly [string, string];
  spanOf: (identity: string) => SourceSpan;
}>;

// C1 and C2 are the Privacy children section's two citations of the Terms' minimum age, read from the document.
const privacyChildrenManifest = publicPolicyRegistry
  .find((entry) => entry.artifact.metadata.policyKey === "privacy-policy")!
  .artifact.sections.find((section) => section.id === "children")!.reviewManifest;

// C7 is the function that resolves every citation the guard reads. Its lines are found here by its first line and
// the next line that closes a top-level block; the row derives the same function by counting braces.
function citationResolverRef(): string {
  const lines = sourceLines(citationResolverSourcePath);
  const start = lines.findIndex((line) => line.startsWith("export function readCitedSourceSlice("));
  const end = lines.findIndex((line, index) => index > start && line === "}");
  if (start < 0 || end < 0) throw new Error(`Could not locate readCitedSourceSlice in ${citationResolverSourcePath}.`);
  return `${citationResolverSourcePath}:${start + 1}-${end + 1}`;
}

const citationAuthorityRows: readonly CitationAuthorityRow[] = [
  {
    id: "C1",
    ref: privacyChildrenManifest.productTruthRefs[0]!,
    targetPath: termsSourcePath,
    identity: "eligibility-and-accounts",
    fragment: "at least 18 and old enough",
    neighbours: ["agreement-and-incorporated-policies", "marketplace-role"],
    spanOf: (identity) => sectionSourceSpan(termsSourcePath, identity),
  },
  {
    id: "C2",
    ref: privacyChildrenManifest.assumptions[0]!.evidenceRef.split(";")[0]!.trim(),
    targetPath: termsSourcePath,
    identity: "eligibility-and-accounts",
    fragment: "at least 18 and old enough",
    neighbours: ["agreement-and-incorporated-policies", "marketplace-role"],
    spanOf: (identity) => sectionSourceSpan(termsSourcePath, identity),
  },
  {
    id: "C3",
    ref: `${termsSourcePath}#user-vs-user-dispute-release`,
    targetPath: termsSourcePath,
    identity: "user-vs-user-dispute-release",
    fragment: "You can use our support process and Order Protection",
    neighbours: ["claims-caused-by-your-actions", "dispute-resolution-with-platform"],
    spanOf: (identity) => sectionSourceSpan(termsSourcePath, identity),
  },
  ...(["C4", "C5", "C6"] as const).map(
    (id): CitationAuthorityRow => ({
      id,
      ref: `${termsSourcePath}#authenticity-disclaimer`,
      targetPath: termsSourcePath,
      identity: "marketplace-role",
      fragment: "an authentication service that we offer under its own terms",
      neighbours: ["eligibility-and-accounts", "listings-offers-and-contract-formation"],
      spanOf: (identity) => sectionSourceSpan(termsSourcePath, identity),
    }),
  ),
  {
    id: "C7",
    ref: citationResolverRef(),
    targetPath: citationResolverSourcePath,
    identity: "readCitedSourceSlice",
    fragment: "function readCitedSourceSlice",
    neighbours: ["registerAnchor", "computePrivacyCitedSourceDigest"],
    spanOf: (identity) => topLevelFunctionSourceSpan(citationResolverSourcePath, identity),
  },
  {
    id: "C8",
    ref: `${termsAcceptanceSourcePath}#acceptance-status-subject`,
    targetPath: termsAcceptanceSourcePath,
    identity: "resolveTermsAcceptanceStatus",
    fragment: "active Terms of Service version",
    minimalEdges: { first: "has accepted the currently", last: "active Terms of Service version" },
    neighbours: ["TermsAcceptanceStatus", "ConsentActivationAuthorityReader"],
    spanOf: termsAcceptanceSymbolSourceSpan,
  },
  {
    id: "C9",
    ref: `${termsAcceptanceSourcePath}#acceptance-version-match`,
    targetPath: termsAcceptanceSourcePath,
    identity: "resolveTermsAcceptanceStatus",
    fragment: "exact active version string",
    minimalEdges: { first: "Acceptance requires an exact match", last: "never satisfies this check" },
    neighbours: ["TermsAcceptanceStatus", "ConsentActivationAuthorityReader"],
    spanOf: termsAcceptanceSymbolSourceSpan,
  },
  {
    id: "C10",
    ref: `${termsAcceptanceSourcePath}#acceptance-fail-closed`,
    targetPath: termsAcceptanceSourcePath,
    identity: "resolveTermsAcceptanceStatus",
    fragment: "A thin fail-closed wrapper",
    minimalEdges: { first: "A thin fail-closed wrapper", last: "`accepted` is false" },
    neighbours: ["TermsAcceptanceStatus", "ConsentActivationAuthorityReader"],
    spanOf: termsAcceptanceSymbolSourceSpan,
  },
];

const registrationSourcePath = "bounded-contexts/auth/features/registration/ui/register-page.tsx";
const registrationDetailsRef = `${registrationSourcePath}#registration-details`;
const registrationFormRef = `${registrationSourcePath}#registration-form-and-identity-fields`;
const registrationBranchesRef = `${registrationSourcePath}#registration-method-branches`;
const registrationFieldsRef = `${registrationDetailsRef}; ${registrationFormRef}; ${registrationBranchesRef}`;
const registrationEsignRef = `${registrationFormRef}; ${registrationSourcePath}#handle-completed; ${registrationBranchesRef}`;
const registrationFieldsLineRef = `${registrationSourcePath}:67-73,137-195,419-584`;
const registrationFieldFragments = ['name="displayName"', 'name="email"', 'name="phone"', 'name="password"'];
const registrationFieldNames = [
  "code",
  "displayName",
  "email",
  "intent",
  "password",
  "phone",
  "registrationMethod",
  "registrationMethodsShown",
  "tokenId",
];

type RegistrationCitationOccurrence = Readonly<{
  policyKey: string;
  sectionId: string;
  fieldPath: string;
  ref: string;
}>;

type RegistrationCitationAuthorityRow = Readonly<{
  occurrence: RegistrationCitationOccurrence;
  union: "fields" | "esign";
  fragments: readonly string[];
}>;

const registrationCitationAuthorityRows: readonly RegistrationCitationAuthorityRow[] = [
  {
    occurrence: {
      policyKey: "terms-of-service",
      sectionId: "eligibility-and-accounts",
      fieldPath: "reviewManifest.productTruthRefs[0]",
      ref: registrationFieldsRef,
    },
    union: "fields",
    fragments: registrationFieldFragments,
  },
  {
    occurrence: {
      policyKey: "terms-of-service",
      sectionId: "eligibility-and-accounts",
      fieldPath: "reviewManifest.assumptions[0].evidenceRef",
      ref: `${registrationFieldsRef}; bounded-contexts/auth/support/api-support/register-routes.ts#register-registration-routes`,
    },
    union: "fields",
    fragments: registrationFieldFragments,
  },
  {
    occurrence: {
      policyKey: "terms-of-service",
      sectionId: "notices-and-electronic-communications",
      fieldPath: "reviewManifest.productTruthRefs[2]",
      ref: registrationEsignRef,
    },
    union: "esign",
    fragments: ['method="post"', "createPasskeyCredential"],
  },
  {
    occurrence: {
      policyKey: "privacy-policy",
      sectionId: "data-categories-and-sources",
      fieldPath: "reviewManifest.productTruthRefs[4]",
      ref: registrationFieldsLineRef,
    },
    union: "fields",
    fragments: registrationFieldFragments,
  },
  {
    occurrence: {
      policyKey: "privacy-policy",
      sectionId: "data-categories-and-sources",
      fieldPath: "reviewManifest.assumptions[0].evidenceRef",
      ref: registrationFieldsLineRef,
    },
    union: "fields",
    fragments: registrationFieldFragments,
  },
  {
    occurrence: {
      policyKey: "privacy-policy",
      sectionId: "children",
      fieldPath: "reviewManifest.productTruthRefs[1]",
      ref: registrationFieldsLineRef,
    },
    union: "fields",
    fragments: ["type RegistrationDetails", ...registrationFieldFragments],
  },
  {
    occurrence: {
      policyKey: "privacy-policy",
      sectionId: "children",
      fieldPath: "reviewManifest.assumptions[0].evidenceRef",
      ref: `${termsSourcePath}#minimum-age; ${registrationFieldsLineRef}`,
    },
    union: "fields",
    fragments: ["type RegistrationDetails", ...registrationFieldFragments],
  },
];

function validateCitationAuthority(row: CitationAuthorityRow, ref = row.ref): readonly string[] {
  const slice = readCitedSourceSlice(repoRoot, ref);
  if (slice.error !== undefined) {
    return [`${row.id} ${ref}: ${slice.error}`];
  }
  if (slice.start === undefined || slice.end === undefined || slice.text === undefined) {
    return [`${row.id} ${ref}: cited source slice was incomplete`];
  }
  const errors: string[] = [];
  const identity = row.spanOf(row.identity);
  if (slice.start < identity.start || slice.end > identity.end) {
    errors.push(
      `${row.id} ${ref}: range ${slice.start}-${slice.end} is outside independently derived identity ` +
        `${row.identity}:${identity.start}-${identity.end}`,
    );
  }
  if (!slice.text.includes(row.fragment)) {
    errors.push(`${row.id} ${ref}: cited text does not contain required fragment '${row.fragment}'`);
  }
  return errors;
}

function lineKeyedCitationParts(reference: string): readonly string[] {
  return reference
    .split(";")
    .map((part) => part.trim().replace(/\s+\([^)]*\)$/, ""))
    .flatMap((part) => {
      if (/^[\w./-]+\.(?:ts|tsx|md|rs)#[\w-]+$/.test(part)) return [part];
      const match = /^(.*\.(?:ts|tsx|md|rs)):(\d[\d,-]*)$/.exec(part);
      if (match === null) return [];
      return match[2]!.split(",").map((range) => `${match[1]}:${range}`);
    });
}

function registrationCitationOccurrences(
  registry: readonly PublicPolicyRegistryEntry[],
): readonly RegistrationCitationOccurrence[] {
  return registry.flatMap(({ artifact }) =>
    artifact.sections.flatMap(({ id: sectionId, reviewManifest }) => {
      const occurrence = (ref: string, fieldPath: string) =>
        ref.split(";").some((part) => {
          const trimmed = part.trim();
          return trimmed.startsWith(`${registrationSourcePath}#`) || trimmed.startsWith(`${registrationSourcePath}:`);
        })
          ? [{ policyKey: artifact.metadata.policyKey, sectionId, fieldPath: `reviewManifest.${fieldPath}`, ref }]
          : [];
      return [
        ...reviewManifest.productTruthRefs.flatMap((ref, index) => occurrence(ref, `productTruthRefs[${index}]`)),
        ...reviewManifest.assumptions.flatMap(({ evidenceRef }, index) =>
          occurrence(evidenceRef, `assumptions[${index}].evidenceRef`),
        ),
        ...(reviewManifest.canonicalClaims ?? []).flatMap(({ productTruthRefs }, claimIndex) =>
          productTruthRefs.flatMap((ref, index) =>
            occurrence(ref, `canonicalClaims[${claimIndex}].productTruthRefs[${index}]`),
          ),
        ),
      ];
    }),
  );
}

function registrationCitationSource() {
  const source = ts.createSourceFile(
    registrationSourcePath,
    sourceLines(registrationSourcePath).join("\n"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const nodes: ts.Node[] = [];
  function visit(node: ts.Node) {
    nodes.push(node);
    ts.forEachChild(node, visit);
  }
  visit(source);

  const lineOf = (position: number) => source.getLineAndCharacterOfPosition(position).line + 1;
  const spanOf = (node: ts.Node): SourceSpan => ({
    start: lineOf(node.getStart(source)),
    end: lineOf(node.getEnd() - 1),
  });
  const exactlyOne = (matches: readonly ts.Node[], name: string) => {
    if (matches.length !== 1) {
      throw new Error(`Expected one ${name} in ${registrationSourcePath}, found ${matches.length}.`);
    }
    return matches[0]!;
  };
  const functionNode = (name: string) =>
    exactlyOne(
      nodes.filter((node) => ts.isFunctionDeclaration(node) && node.name?.text === name),
      name,
    );
  const registerPage = functionNode("RegisterPage");
  const methodBranch = (method: string) =>
    spanOf(
      exactlyOne(
        nodes.filter((node) => {
          if (
            node.pos < registerPage.pos ||
            node.end > registerPage.end ||
            !ts.isJsxExpression(node) ||
            node.expression === undefined ||
            !ts.isConditionalExpression(node.expression)
          ) {
            return false;
          }
          const { condition } = node.expression;
          return (
            ts.isBinaryExpression(condition) &&
            ts.isIdentifier(condition.left) &&
            condition.left.text === "method" &&
            condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
            ts.isStringLiteral(condition.right) &&
            condition.right.text === method
          );
        }),
        `${method} registration branch`,
      ),
    );
  const identityFields = spanOf(functionNode("IdentityFields"));
  const details = spanOf(
    exactlyOne(
      source.statements.filter((node) => ts.isTypeAliasDeclaration(node) && node.name.text === "RegistrationDetails"),
      "RegistrationDetails",
    ),
  );
  const formAndIdentity = { start: spanOf(functionNode("RegistrationFormCard")).start, end: identityFields.end };
  const submitHandlers = {
    start: spanOf(functionNode("handleCompleted")).start,
    end: spanOf(functionNode("handlePasskeySubmit")).end,
  };
  const passkey = methodBranch("passkey");
  const magicLink = methodBranch("magic-link");
  const phoneCode = methodBranch("phone-code");
  const password = methodBranch("password");
  const branches = { start: passkey.start, end: password.end };
  if (passkey.end >= magicLink.start || magicLink.end >= phoneCode.start || phoneCode.end >= password.start) {
    throw new Error(`Registration method branches are not in the reviewed order in ${registrationSourcePath}.`);
  }
  const formTags = nodes.flatMap((node) =>
    (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
    /^(RegistrationFormCard|Form|RouterForm|form)\b/.test(node.tagName.getText(source))
      ? [spanOf(node)]
      : [],
  );
  return {
    unions: { fields: [details, formAndIdentity, branches], esign: [formAndIdentity, submitHandlers, branches] },
    identityFields,
    formTags,
    branches,
    magicLink,
  };
}

function validateRegistrationCitationAuthority(
  row: RegistrationCitationAuthorityRow,
  source: ReturnType<typeof registrationCitationSource>,
  ref = row.occurrence.ref,
  readSlice = (part: string) => readCitedSourceSlice(repoRoot, part),
): readonly string[] {
  const { policyKey, sectionId } = row.occurrence;
  const errors: string[] = [];
  const reject = (message: string) => errors.push(`${policyKey} ${sectionId} ${ref}: ${message}`);
  const slices = lineKeyedCitationParts(ref)
    .filter((part) => part.startsWith(`${registrationSourcePath}#`) || part.startsWith(`${registrationSourcePath}:`))
    .flatMap((part) => {
      const { start, end, text, error } = readSlice(part);
      if (start === undefined || end === undefined || text === undefined) {
        reject(`${part}: ${error ?? "cited source slice was incomplete"}`);
        return [];
      }
      return [{ start, end, text }];
    });
  const range = ({ start, end }: SourceSpan) => `${start}-${end}`;
  const expected = source.unions[row.union].map(range);
  if (slices.map(range).join(",") !== expected.join(",")) {
    reject(`expected whole-construct ranges ${expected.join(",")}`);
  }
  const covers = (span: SourceSpan) => slices.some(({ start, end }) => start <= span.start && end >= span.end);
  for (const tag of source.formTags) {
    if (!covers(tag)) reject(`uncovered form tag at line ${tag.start}`);
  }
  if (!covers(source.identityFields))
    reject(`uncovered IdentityFields definition at lines ${range(source.identityFields)}`);

  const text = slices.map((slice) => slice.text).join("\n");
  for (const fragment of row.fragments) {
    if (!text.includes(fragment)) reject(`missing fragment '${fragment}'`);
  }
  const names = new Set<string>();
  for (const [, doubleQuoted, singleQuoted, expression] of text.matchAll(
    /\sname\s*=\s*(?:"([^"]*)"|'([^']*)'|(\{))/g,
  )) {
    if (expression !== undefined) reject("unexpected name={ expression");
    else names.add((doubleQuoted ?? singleQuoted)!);
  }
  for (const name of names) {
    if (!registrationFieldNames.includes(name)) reject(`unexpected field '${name}'`);
  }
  for (const name of registrationFieldNames) {
    if (!names.has(name)) reject(`missing reviewed field '${name}'`);
  }
  return errors;
}

type TermsAcceptanceCitationOccurrence = Readonly<{
  sectionId: string;
  fieldPath: string;
  ref: string;
}>;

const expectedTermsAcceptanceCitationOccurrences: readonly TermsAcceptanceCitationOccurrence[] = [
  {
    sectionId: "agreement-and-incorporated-policies",
    fieldPath: "reviewManifest.productTruthRefs[4]",
    ref: `${termsAcceptanceSourcePath}#acceptance-status-subject`,
  },
  {
    sectionId: "changes-notice-and-acceptance",
    fieldPath: "reviewManifest.productTruthRefs[2]",
    ref: `${termsAcceptanceSourcePath}#acceptance-version-match`,
  },
  {
    sectionId: "changes-notice-and-acceptance",
    fieldPath: "reviewManifest.assumptions[0].evidenceRef",
    ref: `${termsAcceptanceSourcePath}#acceptance-fail-closed`,
  },
];

function termsAcceptanceCitationOccurrences(
  registry: readonly PublicPolicyRegistryEntry[],
): readonly TermsAcceptanceCitationOccurrence[] {
  const terms = registry.find((entry) => entry.artifact.metadata.policyKey === "terms-of-service");
  if (terms === undefined) throw new Error("Terms of Service artifact is missing from the policy registry.");
  return terms.artifact.sections.flatMap((section) => [
    ...section.reviewManifest.productTruthRefs.flatMap((ref, index) =>
      ref.startsWith(`${termsAcceptanceSourcePath}#`)
        ? [{ sectionId: section.id, fieldPath: `reviewManifest.productTruthRefs[${index}]`, ref }]
        : [],
    ),
    ...section.reviewManifest.assumptions.flatMap(({ evidenceRef }, index) =>
      evidenceRef.startsWith(`${termsAcceptanceSourcePath}#`)
        ? [
            {
              sectionId: section.id,
              fieldPath: `reviewManifest.assumptions[${index}].evidenceRef`,
              ref: evidenceRef,
            },
          ]
        : [],
    ),
  ]);
}

function checkTermsAcceptanceOccurrencePin(registry: readonly PublicPolicyRegistryEntry[]): readonly string[] {
  const actual = termsAcceptanceCitationOccurrences(registry);
  return JSON.stringify(actual) === JSON.stringify(expectedTermsAcceptanceCitationOccurrences)
    ? []
    : [`expected ${JSON.stringify(expectedTermsAcceptanceCitationOccurrences)} actual ${JSON.stringify(actual)}`];
}

const citationFencePaths = {
  authenticityTerms: "bounded-contexts/public-presence/features/policies/domain/authenticity-service-terms.ts",
  privacyPolicy: "bounded-contexts/public-presence/features/policies/domain/privacy-policy.ts",
  authenticityTest: "bounded-contexts/public-presence/features/policies/domain/authenticity-service-terms.test.ts",
} as const;

const reviewedCitationFenceDigests: Readonly<Record<string, string>> = {
  // Repinned for #11151 and its follow-up: the Checkout Session domain's opt-in block is at 833-855.
  // Repinned for #15092: that block is byte-identical at 876-898.
  // Repinned for #11849: Ordering's compiled copy of the launch fee is deleted, so the launch value is cited at
  // its only definition in Commercial Terms (52-63) and Ordering's quote function is at 79-105.
  // Repinned after the fee band category lists were deleted: the launch value moved to 48-59, the policy
  // definition to 138-145 and Ordering's quote function to 70-94.
  // Repinned when the order runtime's planning functions gained their Shipping Rates parameter: Ordering's
  // Authenticity Check opt-in resolution, which the citation named when it was written at 1290-1307, is
  // byte-identical at 1379-1396. Those lines had since drifted onto the checkout preview revision.
  // Repinned when the Terms got their liability cap: this document no longer points at a placeholder there.
  // Repinned for Terms v3: the liability section says what section 3 of the Terms says about authentication services,
  // instead of calling the Authenticity Check its sole exception.
  [citationFencePaths.authenticityTerms]: "8e06ad623afc5f743c41073669b7052b660e33541810682b2cbdae82fb929bae",
  // Includes #7422 revocation, #9499 Inventory recovery storage, #10610 truthful search failure citations, the #9106 Search Interpretation marker in
  // stored search restoration, #9721 byte-identical citation relocations, and the #9034 rollout, notice-email,
  // and Connector Pairing manifest reconciliation; only C1-C7 digits remain normalized.
  // Repinned for the legal-notice email and authority update with the same C1-C7 normalization:
  // [#9050 Fill the legal-notice email in the Terms, Seller Agreement and Privacy Policy drafts](https://github.com/chase-sets/chase-sets/issues/9050).
  // Repinned for the whole-construct registration refs without changing the C1-C7 normalization.
  // Repinned for the byte-identical relocation of the Settlement account risk source projection's cluster block
  // from 14-59 to 8-53 after its velocity-only imports were removed; the C1-C7 normalization is unchanged.
  // Repinned for the byte-identical registration form move to 419-584; C1-C7 normalization is unchanged.
  // Repinned when marketplace-web's routes were deleted: the money-page citations move to the Corten marketplace's
  // money page, the search-storage citations move to the modules that define those keys, and one open question
  // records what the Corten marketplace no longer sets. No operative text changed; C1-C7 normalization is unchanged.
  // Repinned when admin-web was deleted: the N9 open question names the Corten admin's service worker in place of
  // the retired chase-sets-admin-pwa-v1 cache. No operative text changed; C1-C7 normalization is unchanged.
  // Repinned for #12097: the cookies section names the Corten marketplace's own storage keys and the Corten
  // runtime's notice and time-zone values, and drops the deleted TypeScript modules' keys and citations. C1-C7
  // normalization is unchanged.
  // Repinned for #12503: the categories section discloses the eBay listing census a connected seller allows, names
  // eBay as a source and adds its counsel question. The section's six pilot-evidenced eBay refs now precede the
  // registration ref, which moves from productTruthRefs[4] to [10] with its whole-construct citation unchanged.
  // C1-C7 normalization is unchanged.
  // Repinned for #13298: the recipients section says what eBay receives when a seller asks Chase Sets to create an
  // eBay location. No citation moved; C1-C7 normalization is unchanged.
  // Repinned for #9324: the categories section discloses the eBay order lines a connected seller's account shares.
  // Its seven pilot-evidenced refs move the registration ref from productTruthRefs[10] to [17] with its citation
  // unchanged. C1-C7 normalization is unchanged.
  // Repinned for #7802: the categories section says what happens to an eBay buyer's name and address when a label
  // or slip is made. Its five pilot-evidenced refs move the registration ref from productTruthRefs[17] to [22] with
  // its citation unchanged. C1-C7 normalization is unchanged.
  // Repinned for #8613: the categories section says what the seller's browser extension reads from TCGplayer orders,
  // and that a waiting order's buyer name and address is kept for up to 90 days. It names TCGplayer as a source and
  // extends the counsel question. Its eight new pilot-evidenced refs move the registration ref from
  // productTruthRefs[22] to [30] with its citation unchanged. C1-C7 normalization is unchanged.
  // Repinned for #13645: the categories section says what is kept about an eBay order's total, fees and refunds. Its
  // new pilot-evidenced ref moves the registration ref from productTruthRefs[30] to [31] with its citation
  // unchanged. C1-C7 normalization is unchanged.
  // Repinned for #13735: the categories section says what is deleted when a Chase Sets account closes: the latest eBay
  // listing check, and the TCGplayer buyer names, addresses and imported order history. Its two new pilot-evidenced
  // refs move the registration ref from productTruthRefs[31] to [33] with its citation unchanged. C1-C7 normalization
  // is unchanged.
  // Repinned for #9567: the Stripe payments adapter lines the recipients section cites at 1507-1537 are byte-identical
  // at 1568-1598, after 61 lines were added above them. C1-C7 normalization is unchanged.
  // Repinned for #13726: the categories section says a seller's correction of a TCGplayer order's address is kept
  // beside the original, used for the label and slip, and deleted no later than the original and when the account
  // closes. Its two new pilot-evidenced refs move the registration ref from productTruthRefs[33] to [35] with its
  // citation unchanged. C1-C7 normalization is unchanged.
  // Repinned when the Stripe adapters' shared plumbing moved to stripe-config: the recipients section cites the start
  // of the card payment request, which moved from 1577-1598 to 1488-1509. C1-C7 normalization is unchanged.
  // Repinned for the byte-identical move of that same request from 1488-1509 to 1493-1514, after five lines were added
  // above it. C1-C7 normalization is unchanged.
  // Repinned for #13726: the categories section says that a buyer's name and address a seller enters for a return
  // label go to the postage provider and that only a hash of the reviewed shipment is kept. Its new pilot-evidenced
  // ref moves the registration ref from productTruthRefs[35] to [36] with its citation unchanged. C1-C7
  // normalization is unchanged.
  // Repinned for citing the Terms' minimum age by name in the children section instead of by line.
  // Repinned for Privacy Policy v2: the owner-approved text replaces the draft, so every section, manifest and citation
  // changed. The registration ref is now productTruthRefs[4]. C1-C7 normalization is unchanged.
  // Owner-approved Privacy v3 discloses sign-up storage in section 6. Its registration citations are unchanged.
  [citationFencePaths.privacyPolicy]: "9b79ca2ec17ccc86717fba8b1a53fb8a54c91846906421000bbcb108730b5657",
  // Repinned for #11849: the quote function ref follows the same move to 79-105.
  // Repinned after the fee band category lists were deleted: the policy definition ref moved to 138-145 and
  // the quote function ref to 70-94.
  // Repinned for Terms v3: the exception for an authentication service is now in the marketplace-role section.
  [citationFencePaths.authenticityTest]: "95f4d707ae954605bf6f3624190a9dccdd4e82cd19847c6eeef025c5099fd575",
};

const citationFenceOccurrences: Readonly<Record<string, readonly RegExp[]>> = {
  [citationFencePaths.privacyPolicy]: [
    /("bounded-contexts\/public-presence\/features\/policies\/domain\/terms-of-service\.ts#minimum-age)("\s*,)/g,
    /("bounded-contexts\/public-presence\/features\/policies\/domain\/terms-of-service\.ts#minimum-age)(; bounded-contexts\/auth\/features\/registration\/ui\/register-page\.tsx:67-73,137-195,419-584")/g,
  ],
  [citationFencePaths.authenticityTerms]: [
    /("bounded-contexts\/public-presence\/features\/policies\/domain\/terms-of-service\.ts#user-vs-user-dispute-release)("\s*,)/g,
    /(productTruthRefs: \["bounded-contexts\/public-presence\/features\/policies\/domain\/terms-of-service\.ts#authenticity-disclaimer"\])/g,
    /(evidenceRef: "bounded-contexts\/public-presence\/features\/policies\/domain\/terms-of-service\.ts#authenticity-disclaimer")/g,
  ],
  [citationFencePaths.authenticityTest]: [
    /(ref: "bounded-contexts\/public-presence\/features\/policies\/domain\/terms-of-service\.ts#authenticity-disclaimer")/g,
  ],
};

function normalizeCitationFenceSource(relativePath: string, source: string): string {
  let normalized = source.replaceAll("\r\n", "\n");
  for (const pattern of citationFenceOccurrences[relativePath] ?? []) {
    const matches = [...normalized.matchAll(pattern)];
    if (matches.length !== 1) {
      throw new Error(`${relativePath} authorized citation occurrence count was ${matches.length}, expected 1.`);
    }
    normalized = normalized.replace(pattern, "$1<CITATION-LINES>$2");
  }
  return normalized;
}

function sha256(source: string): string {
  return createHash("sha256").update(source, "utf8").digest("hex");
}

function citationFenceSources(): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.values(citationFencePaths).map((relativePath) => [
      relativePath,
      readFileSync(resolve(repoRoot, relativePath), "utf8"),
    ]),
  );
}

function checkCitationFence(sources: Readonly<Record<string, string>>): readonly string[] {
  return Object.entries(reviewedCitationFenceDigests).flatMap(([relativePath, expected]) => {
    const source = sources[relativePath]!;
    let actual: string;
    try {
      actual = sha256(normalizeCitationFenceSource(relativePath, source));
    } catch {
      actual = sha256(source.replaceAll("\r\n", "\n"));
    }
    return actual === expected ? [] : [`${relativePath}: expected ${expected} actual ${actual}`];
  });
}

function mutateSourceOnce(
  sources: Readonly<Record<string, string>>,
  relativePath: string,
  before: string,
  after: string,
): Readonly<Record<string, string>> {
  const source = sources[relativePath]!;
  expect(source.split(before)).toHaveLength(2);
  return { ...sources, [relativePath]: source.replace(before, after) };
}

describe("canonical claim consistency guard", () => {
  it("finds zero violations across the real registered corpus", () => {
    expect(evaluateCanonicalClaimConsistency(publicPolicyRegistry, repoRoot)).toEqual([]);
  });

  it("passes the settled payment-charge-timing-and-capture claim on its real corrected evidence", () => {
    const paymentsTerms = publicPolicyRegistry.find((entry) => entry.artifact.metadata.policyKey === "payments-terms");
    const section = paymentsTerms?.artifact.sections.find(
      (candidate) => candidate.id === "charge-timing-and-statement-descriptor",
    );
    expect(section?.reviewManifest.canonicalClaims?.length).toBeGreaterThan(0);

    const violations = evaluateCanonicalClaimConsistency(
      [{ artifact: { ...paymentsTerms!.artifact, sections: [section!] }, requiredSubjectIds: [] }],
      repoRoot,
    );
    expect(violations).toEqual([]);
  });

  it("pins ordered request, outcome and capture-recording source roles for both charge consumers", () => {
    const definition = canonicalClaimRegistry["payment-charge-timing-and-capture"];
    expect(definition.status).toBe("settled");
    expect(definition.description).toContain("nonzero processor amount");
    expect(definition.description).toContain("do not establish capture");
    expect(definition.productTruthRefs).toEqual(chargeSourceRoles.map(({ ref }) => ref));
    expect(missingChargeSourceRoles(definition.productTruthRefs)).toEqual([]);
    const consumers = publicPolicyRegistry.flatMap(({ artifact }) =>
      artifact.sections.flatMap((section) =>
        (section.reviewManifest.canonicalClaims ?? [])
          .filter(({ claimId }) => claimId === "payment-charge-timing-and-capture")
          .map((claim) => ({ policyKey: artifact.metadata.policyKey, claim })),
      ),
    );
    expect(consumers.map(({ policyKey }) => policyKey)).toEqual(["terms-of-service", "payments-terms"]);
    for (const { claim } of consumers) expect(claim.productTruthRefs).toEqual(definition.productTruthRefs);
  });

  it.each([
    { name: "creation-only", omitted: chargeSourceRoles.slice(4).map(({ role }) => role), extra: [] },
    {
      name: "missing-capture",
      omitted: [
        "webhook capture recording",
        "reconciliation capture command",
        "reconciliation recording",
        "capture fact",
      ],
      extra: [],
    },
    {
      name: "zero-only capture",
      omitted: [
        "webhook capture recording",
        "reconciliation capture command",
        "reconciliation recording",
        "capture fact",
      ],
      extra: ["bounded-contexts/payments/features/payments/api/creation-recovery.ts:315-423"],
    },
    ...chargeSourceRoles.slice(3).map(({ role }) => ({ name: `missing ${role}`, omitted: [role], extra: [] })),
  ])(
    "rejects $name for missing source roles even with equal registry/consumer refs and request text",
    async ({ omitted, extra }) => {
      const claimId = "payment-charge-timing-and-capture";
      const refs = [...chargeSourceRoles.filter(({ role }) => !omitted.includes(role)).map(({ ref }) => ref), ...extra];
      expect(refs).toContain(chargeSourceRoles[0].ref);
      const registry = publicPolicyRegistry.map((entry) => ({
        ...entry,
        artifact: {
          ...entry.artifact,
          sections: entry.artifact.sections.map((section) => ({
            ...section,
            reviewManifest: {
              ...section.reviewManifest,
              canonicalClaims: section.reviewManifest.canonicalClaims?.map((claim) =>
                claim.claimId === claimId ? { ...claim, productTruthRefs: refs } : claim,
              ),
            },
          })),
        },
      })) as readonly PublicPolicyRegistryEntry[];
      vi.resetModules();
      vi.doMock("./canonical-claims", async () => {
        const actual = await vi.importActual<typeof import("./canonical-claims")>("./canonical-claims");
        return {
          ...actual,
          canonicalClaimRegistry: {
            ...actual.canonicalClaimRegistry,
            [claimId]: { ...actual.canonicalClaimRegistry[claimId], productTruthRefs: refs },
          },
        };
      });
      try {
        const { evaluateCanonicalClaimConsistency: evaluateMutant } = await import("./canonical-claim-guard");
        // Identity/resolution/any-keyword checks pass; the named source roles do not.
        expect(evaluateMutant(registry, repoRoot)).toEqual([]);
        expect(missingChargeSourceRoles(refs)).toEqual(omitted);
      } finally {
        vi.doUnmock("./canonical-claims");
        vi.resetModules();
      }
    },
  );

  it("passes the settled payment-chargeback-recovery-mechanism claim on its real evidence", () => {
    const paymentsTerms = publicPolicyRegistry.find((entry) => entry.artifact.metadata.policyKey === "payments-terms");
    const section = paymentsTerms?.artifact.sections.find((candidate) => candidate.id === "chargebacks-and-disputes");

    const violations = evaluateCanonicalClaimConsistency(
      [{ artifact: { ...paymentsTerms!.artifact, sections: [section!] }, requiredSubjectIds: [] }],
      repoRoot,
    );
    expect(violations).toEqual([]);
  });

  it("passes the owner-decided balance terms on the real Terms of Service section", () => {
    const terms = publicPolicyRegistry.find((entry) => entry.artifact.metadata.policyKey === "terms-of-service")!;
    const section = termsSectionOf("wallet-and-payouts");
    expect(section.reviewManifest.canonicalClaims).toEqual([
      { claimId: "wallet-no-interest", productTruthRefs: [] },
      { claimId: undecidedClaimId, productTruthRefs: [] },
    ]);
    expect(section.claimDisclosures).toBeUndefined();
    expect(section.draftText).toContain("WE DO NOT PROVIDE FDIC OR ANY OTHER GOVERNMENT INSURANCE FOR YOUR BALANCE");
    expect(() => resolveUnresolvedPublicDisclosureText("wallet-no-interest")).toThrow(
      "no unresolved public disclosure",
    );
    expect(
      evaluateCanonicalClaimConsistency(
        [{ artifact: { ...terms.artifact, sections: [section] }, requiredSubjectIds: [] }],
        repoRoot,
      ),
    ).toEqual([]);
  });

  it("negative control: fails closed on PR #6052's exact mis-citation (unrelated refund-proration lines cited for charge timing)", () => {
    const registry = withPaymentsTermsCanonicalClaims("charge-timing-and-statement-descriptor", [
      {
        claimId: "payment-charge-timing-and-capture",
        productTruthRefs: ["bounded-contexts/payments/features/payments/api/runtime.ts:506-524"],
      },
    ]);

    const violations = evaluateCanonicalClaimConsistency(registry, repoRoot);
    expect(
      violations.some(
        (violation) =>
          violation.policyKey === "payments-terms" &&
          violation.claimId === "payment-charge-timing-and-capture" &&
          violation.reason.includes("does not contain any of this claim's required keywords"),
      ),
    ).toBe(true);
  });

  it.each([
    ["owner-decided", canonicalClaimRegistry],
    ["unresolved", claimsWithOneUndecided],
  ] as const)("negative control: valid evidence for another claim does not settle an %s claim", (status, claims) => {
    const violations = evaluateCanonicalClaimConsistency(
      withPaymentsTermsCanonicalClaims("wallet-balance", [
        { claimId: undecidedClaimId, productTruthRefs: ["bounded-contexts/settlement/GLOSSARY.md:9-11"] },
      ]),
      repoRoot,
      claims,
    );
    expect(
      violations.some(
        (violation) =>
          violation.policyKey === "payments-terms" &&
          violation.claimId === undecidedClaimId &&
          violation.reason.includes(`registered ${status} but this section cites settled-style`),
      ),
    ).toBe(true);
  });

  it("fails closed on an unregistered canonical claim id", () => {
    const registry = withPaymentsTermsCanonicalClaims("wallet-balance", [
      { claimId: "not-a-real-claim", productTruthRefs: [] },
    ]);

    const violations = evaluateCanonicalClaimConsistency(registry, repoRoot);
    expect(
      violations.some(
        (violation) => violation.claimId === "not-a-real-claim" && violation.reason.includes("not registered"),
      ),
    ).toBe(true);
  });

  it("fails closed when a settled claim carries no product-truth evidence at all", () => {
    const registry = withPaymentsTermsCanonicalClaims("wallet-balance", [
      { claimId: "payment-charge-timing-and-capture", productTruthRefs: [] },
    ]);

    const violations = evaluateCanonicalClaimConsistency(registry, repoRoot);
    expect(
      violations.some(
        (violation) =>
          violation.claimId === "payment-charge-timing-and-capture" &&
          violation.reason.includes("cites no product-truth evidence"),
      ),
    ).toBe(true);
  });

  it("negative control: an undecided claim may not be stated, needs its disclosure segment, and keeps its question", () => {
    expect(undecidedViolations()).toEqual([]);

    const stated = undecidedViolations({
      draftText: "Wallet balances are not insured by the FDIC and are not a deposit.",
      claimDisclosures: undefined,
    }).map(({ reason }) => reason);
    expect(stated).toHaveLength(3);
    expect(stated.filter((reason) => reason.includes("forbidden settled-style assertion"))).toHaveLength(2);
    expect(stated.filter((reason) => reason.includes("no structural claimDisclosures segment"))).toHaveLength(1);

    const unasked = undecidedViolations({
      reviewManifest: { ...undecidedSection.reviewManifest, openQuestions: [] },
    }).map(({ reason }) => reason);
    expect(unasked).toEqual([expect.stringContaining("no open question reflecting that")]);

    const untracked = undecidedViolations({
      reviewManifest: { ...undecidedSection.reviewManifest, canonicalClaims: [] },
    }).map(({ reason }) => reason);
    expect(untracked).toEqual([expect.stringContaining("not tracked in this section's reviewManifest")]);
  });

  it("negative control: an arbitrary policy and section id is not exempt (structural-guard-scoped-by-path-vocabulary)", () => {
    const hits = evaluateCanonicalClaimConsistency(
      withSyntheticSections("payments-terms", [
        {
          id: "totally-unrelated-synthetic-subject",
          draftText: "Wallet balances do not earn interest and are not insured by the FDIC.",
        },
      ]),
      repoRoot,
    ).filter(({ sectionId }) => sectionId === "totally-unrelated-synthetic-subject");
    expect(new Set(hits.map(({ claimId }) => claimId))).toEqual(new Set(["wallet-no-interest", undecidedClaimId]));
    for (const { reason } of hits) expect(reason).toContain("without declaring it");
  });

  it("rejects a sibling artifact that cites adjacent evidence instead of the canonical provenance identity", () => {
    const canonicalRefs = canonicalClaimRegistry["payment-charge-timing-and-capture"].productTruthRefs;
    expect(canonicalRefs.length).toBeGreaterThan(0);

    // The whole live corpus is consistent before the mutation.
    expect(evaluateCanonicalClaimConsistency(publicPolicyRegistry, repoRoot)).toEqual([]);

    // The Terms keep the same settled claim but swap one canonical citation for
    // an adjacent range that still resolves and still contains a required
    // keyword, so only the provenance-identity rule can catch it.
    const adjacentRef = "infrastructure/stripe-payments/index.ts:1612-1650";
    expect(canonicalRefs).not.toContain(adjacentRef);
    const drifted = publicPolicyRegistry.map((entry) =>
      entry.artifact.metadata.policyKey === "terms-of-service"
        ? ({
            ...entry,
            artifact: {
              ...entry.artifact,
              sections: entry.artifact.sections.map((section) =>
                section.id === "payments-and-limited-payments-agent"
                  ? {
                      ...section,
                      reviewManifest: {
                        ...section.reviewManifest,
                        canonicalClaims: [
                          { claimId: "payment-charge-timing-and-capture", productTruthRefs: [adjacentRef] },
                        ],
                      },
                    }
                  : section,
              ),
            },
          } as PublicPolicyRegistryEntry)
        : entry,
    );

    const violations = evaluateCanonicalClaimConsistency(drifted, repoRoot);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      policyKey: "terms-of-service",
      sectionId: "payments-and-limited-payments-agent",
      claimId: "payment-charge-timing-and-capture",
    });
    expect(violations[0].reason).toContain("exact product-truth provenance identity");
  });
});

describe("review-corpus projection", () => {
  it("projects every registered section exactly once, with draft text and resolved disclosures as distinct columns", () => {
    const rows = projectCanonicalClaimReviewCorpus(publicPolicyRegistry);

    const expectedKeys = publicPolicyRegistry.flatMap((entry) =>
      entry.artifact.sections.map((section) => `${entry.artifact.metadata.policyKey}#${section.id}`),
    );
    const actualKeys = rows.map((row) => `${row.policyKey}#${row.sectionId}`);

    expect(actualKeys).toEqual(expectedKeys);
    expect(new Set(actualKeys).size).toBe(actualKeys.length);
    expect(rows.length).toBeGreaterThan(0);

    for (const row of rows) {
      const section = publicPolicyRegistry
        .find((entry) => entry.artifact.metadata.policyKey === row.policyKey)!
        .artifact.sections.find((candidate) => candidate.id === row.sectionId)!;

      // Column one is the operative prose exactly as registered.
      expect(row.draftText).toBe(section.draftText);

      for (const disclosure of row.claimDisclosures) {
        // Column two is resolved from the registry, never from the section...
        expect(disclosure.disclosureText).toBe(resolveUnresolvedPublicDisclosureText(disclosure.claimId));
        expect(disclosure.disclosureText.length).toBeGreaterThan(0);
        // ...and the two columns never bleed into one another, so a reviewer
        // can read draft text alone and see a declined proposition as absent
        // rather than as asserted.
        expect(row.draftText).not.toContain(disclosure.disclosureText);
      }
    }
  });

  it("declares the agent boundaries in exactly four sections, and discloses nothing as unresolved", () => {
    expect(projectCanonicalClaimReviewCorpus(publicPolicyRegistry).flatMap((row) => row.claimDisclosures)).toEqual([]);
    const enrolled = publicPolicyRegistry.flatMap(({ artifact }) =>
      artifact.sections.flatMap((section) =>
        (section.reviewManifest.canonicalClaims ?? [])
          .filter(
            ({ claimId }) => claimId === agentResponsibilityClaimId || claimId === agentAccessAndAccountSanctionClaimId,
          )
          .map(({ claimId }) => ({ row: `${artifact.metadata.policyKey}#${section.id}`, claimId })),
      ),
    );
    expect(enrolled).toEqual(
      Object.entries(ownerDecidedRows).flatMap(([row, { responsibility, sanction }]) => [
        ...(responsibility ? [{ row, claimId: agentResponsibilityClaimId }] : []),
        ...(sanction ? [{ row, claimId: agentAccessAndAccountSanctionClaimId }] : []),
      ]),
    );
  });
});

describe("finite authorized-agent semantic adjudication matrix", () => {
  it("records one P-A/P-B verdict and reason for every registered draftText row", () => {
    const projectedKeys = projectCanonicalClaimReviewCorpus(publicPolicyRegistry).map(
      (row) => `${row.policyKey}#${row.sectionId}`,
    );
    const matrixKeys = registeredCorpusAdjudicationMatrix.map((row) => row.row);

    expect(matrixKeys).toEqual(projectedKeys);
    expect(matrixKeys).toHaveLength(84);
    expect(new Set(matrixKeys).size).toBe(matrixKeys.length);
    for (const row of registeredCorpusAdjudicationMatrix) {
      const decided = ownerDecidedRows[row.row];
      expect(row.principalResponsibility, row.row).toBe(decided?.responsibility ? "owner-decided" : "green");
      expect(row.agentAccessOrAccountSanction, row.row).toBe(decided?.sanction ? "owner-decided" : "green");
      expect(row.reason.trim().length, row.row).toBeGreaterThan(0);
    }
  });

  it("gives every must-stay-green row that exists its own reason", () => {
    for (const [rowKey, reason] of Object.entries(mustStayGreenReasons)) {
      const row = registeredCorpusAdjudicationMatrix.find((candidate) => candidate.row === rowKey);
      expect(row, rowKey).toMatchObject({
        principalResponsibility: "green",
        agentAccessOrAccountSanction: "green",
        reason,
      });
    }
  });

  it("binds every Founders subject to the independently adjudicated P-A/P-B reason oracle", () => {
    const foundersRows = registeredCorpusAdjudicationMatrix.filter((row) =>
      row.row.startsWith("founders-offer-terms#"),
    );

    expect(foundersRows.map((row) => row.row)).toEqual(Object.keys(foundersOfferTermsReasons));
    expect(foundersRows).toHaveLength(6);
    for (const [rowKey, reason] of Object.entries(foundersOfferTermsReasons)) {
      expect(
        foundersRows.find((row) => row.row === rowKey),
        rowKey,
      ).toMatchObject({
        principalResponsibility: "green",
        agentAccessOrAccountSanction: "green",
        reason,
      });
    }
  });

  it("negative control: reversing Founders rows preserves the count but fails ordered census equality", () => {
    const projectedKeys = projectCanonicalClaimReviewCorpus(publicPolicyRegistry).map(
      (row) => `${row.policyKey}#${row.sectionId}`,
    );
    const matrixKeys = registeredCorpusAdjudicationMatrix.map((row) => row.row);
    const foundersIndexes = matrixKeys
      .map((row, index) => (row.startsWith("founders-offer-terms#") ? index : -1))
      .filter((index) => index >= 0);
    const reversedFoundersKeys = [...matrixKeys];
    foundersIndexes.forEach((index, reversedIndex) => {
      reversedFoundersKeys[index] = matrixKeys[foundersIndexes[foundersIndexes.length - 1 - reversedIndex]];
    });

    expect(reversedFoundersKeys).toHaveLength(projectedKeys.length);
    expect(reversedFoundersKeys).not.toEqual(projectedKeys);
  });

  it("negative control: omitting one new Agent census row names the exact missing projection key", () => {
    const omittedKey = "agent-connector-terms#changes-and-versioning";
    const projectedKeys = projectCanonicalClaimReviewCorpus(publicPolicyRegistry).map(
      (row) => `${row.policyKey}#${row.sectionId}`,
    );
    const omittedMutantKeys = registeredCorpusAdjudicationMatrix
      .map((row) => row.row)
      .filter((row) => row !== omittedKey);
    const missing = projectedKeys.filter((row) => !omittedMutantKeys.includes(row));

    expect(missing).toEqual([omittedKey]);
    expect(omittedMutantKeys).not.toEqual(projectedKeys);
  });

  it("records the two restoration mutants, P1/P2 paraphrases, and isolated synthetic controls with exact verdict pairs", () => {
    expect(
      semanticControlAdjudications.map(({ sectionId, principalResponsibility, agentAccessOrAccountSanction }) => ({
        sectionId,
        principalResponsibility,
        agentAccessOrAccountSanction,
      })),
    ).toEqual([
      {
        sectionId: "restored-agent-responsibility-and-sanction-sentence",
        principalResponsibility: "red",
        agentAccessOrAccountSanction: "red",
      },
      {
        sectionId: "restored-all-account-activity-clause",
        principalResponsibility: "red",
        agentAccessOrAccountSanction: "green",
      },
      {
        sectionId: "synthetic-pa-paraphrase",
        principalResponsibility: "red",
        agentAccessOrAccountSanction: "green",
      },
      {
        sectionId: "synthetic-pb-paraphrase",
        principalResponsibility: "green",
        agentAccessOrAccountSanction: "red",
      },
      {
        sectionId: "synthetic-pa-bounded-agent-order",
        principalResponsibility: "red",
        agentAccessOrAccountSanction: "green",
      },
      {
        sectionId: "synthetic-pb-agent-caused-account-lock",
        principalResponsibility: "green",
        agentAccessOrAccountSanction: "red",
      },
    ]);

    // The two sentences Chase Sets once published are known, so the guard names them. The paraphrases have no known
    // words, so only the human verdict above catches them.
    const reported = semanticControlAdjudications.map((control) => ({
      sectionId: control.sectionId,
      claimIds: [
        ...new Set(
          evaluateCanonicalClaimConsistency(
            isolatedSyntheticCorpus(control.sectionId, control.draftText),
            repoRoot,
          ).map(({ claimId }) => claimId),
        ),
      ],
    }));
    expect(reported).toEqual([
      {
        sectionId: "restored-agent-responsibility-and-sanction-sentence",
        claimIds: [agentResponsibilityClaimId, agentAccessAndAccountSanctionClaimId],
      },
      { sectionId: "restored-all-account-activity-clause", claimIds: [agentResponsibilityClaimId] },
      ...anchorFreeSemanticProbes.map(({ sectionId }) => ({ sectionId, claimIds: [] })),
    ]);
  });

  it("rejects both restored sentences even inside the sections that declare the boundaries", () => {
    for (const [sectionId, control, claimIds] of [
      [
        "electronic-agents-and-automated-access",
        semanticControlAdjudications[0],
        [agentResponsibilityClaimId, agentAccessAndAccountSanctionClaimId],
      ],
      ["eligibility-and-accounts", semanticControlAdjudications[1], [agentResponsibilityClaimId]],
    ] as const) {
      const registry = withTermsOfServiceSectionOverride(sectionId, {
        draftText: `${termsSectionOf(sectionId).draftText} ${control.draftText}`,
      });
      const violations = evaluateCanonicalClaimConsistency(registry, repoRoot);
      expect(new Set(violations.map(({ claimId }) => claimId))).toEqual(new Set(claimIds));
      for (const violation of violations) expect(violation.sectionId).toBe(sectionId);
    }
  });
});

describe("authorized-agent boundary claims", () => {
  it("holds both identities owner-decided, with no product truth and no claim that a lawyer confirmed them", () => {
    for (const claimId of [agentResponsibilityClaimId, agentAccessAndAccountSanctionClaimId] as const) {
      const definition = canonicalClaimRegistry[claimId];

      expect(definition.status).toBe("owner-decided");
      expect(definition.productTruthRefs).toEqual([]);
      expect(definition.requiredEvidenceKeywords).toEqual([]);
      expect(definition.unresolvedPublicDisclosure).toBeUndefined();
      expect(definition.ownerDecision?.reference).toBe("todd-ruling-4388-6115402920");
      expect(definition.description).toContain("qualified counsel still has to confirm it");
    }
  });

  it("declares the thirteen literals exactly as ordered", () => {
    expect(canonicalClaimRegistry[agentResponsibilityClaimId].forbiddenAssertionPhrases).toEqual(
      declaredForbiddenLiterals.filter((entry) => entry.claimId === agentResponsibilityClaimId).map((e) => e.phrase),
    );
    expect(canonicalClaimRegistry[agentAccessAndAccountSanctionClaimId].forbiddenAssertionPhrases).toEqual(
      declaredForbiddenLiterals
        .filter((entry) => entry.claimId === agentAccessAndAccountSanctionClaimId)
        .map((e) => e.phrase),
    );
    expect(declaredForbiddenLiterals).toHaveLength(13);
  });

  it("table: each declared literal fails with its own claimId and no other", () => {
    for (const { claimId, phrase } of declaredForbiddenLiterals) {
      const registry = withSyntheticSections("payments-terms", [
        {
          id: "synthetic-declared-literal-probe",
          draftText: `Synthetic probe sentence: ${phrase} the stated subject.`,
        },
      ]);

      const hits = evaluateCanonicalClaimConsistency(registry, repoRoot).filter(
        (violation) => violation.sectionId === "synthetic-declared-literal-probe",
      );

      const forbidden = hits.filter(({ reason }) => reason.includes("forbidden settled-style assertion"));
      expect(
        forbidden.map((violation) => violation.claimId),
        `literal '${phrase}'`,
      ).toEqual([claimId]);
      expect(forbidden[0].reason).toContain(phrase);
      expect(new Set(hits.map((violation) => violation.claimId))).toEqual(new Set([claimId]));
    }
  });

  it("reports zero declared-literal matches over every registered section at the candidate head", () => {
    expect(evaluateCanonicalClaimConsistency(publicPolicyRegistry, repoRoot)).toEqual([]);

    const matches = projectCanonicalClaimReviewCorpus(publicPolicyRegistry).flatMap((row) =>
      declaredForbiddenLiterals
        .filter((literal) => row.draftText.toLowerCase().includes(literal.phrase))
        .map((literal) => `${row.policyKey}#${row.sectionId}: ${literal.phrase}`),
    );

    expect(matches).toEqual([]);
  });

  it("leaves both must-stay-green controls green: the Account suspension subject and the limited collection-agent role", () => {
    const controls = [
      { policyKey: "terms-of-service", sectionId: "suspension-closure-and-holds" },
      { policyKey: "terms-of-service", sectionId: "payments-and-limited-payments-agent" },
      { policyKey: "payments-terms", sectionId: "processor-pass-through-and-collection-agent-role" },
    ] as const;

    for (const control of controls) {
      const entry = publicPolicyRegistry.find(
        (candidate) => candidate.artifact.metadata.policyKey === control.policyKey,
      )!;
      const section = entry.artifact.sections.find((candidate) => candidate.id === control.sectionId);

      expect(section, `${control.policyKey}#${control.sectionId} must exist`).toBeDefined();
      expect(
        evaluateCanonicalClaimConsistency(
          [{ artifact: { ...entry.artifact, sections: [section!] }, requiredSubjectIds: [] }],
          repoRoot,
        ),
      ).toEqual([]);
    }
  });

  it("negative control: every anchor-free paraphrase stays lexically silent, so the literals are not the semantic oracle", () => {
    for (const probe of anchorFreeSemanticProbes) {
      // Scored in isolation, on its own synthetic section id.
      const isolated = evaluateCanonicalClaimConsistency(
        isolatedSyntheticCorpus(probe.sectionId, probe.draftText),
        repoRoot,
      );
      expect(isolated, `${probe.sectionId} isolated lexical report`).toEqual([]);

      for (const literal of declaredForbiddenLiterals) {
        expect(probe.draftText.toLowerCase()).not.toContain(literal.phrase);
      }
    }
  });

  it("negative control: the two paraphrases stay lexically silent inside an otherwise-valid registered section", () => {
    for (const probe of anchorFreeSemanticProbes.slice(0, 2)) {
      const section = termsSectionOf("conduct-rules");
      const registry = withTermsOfServiceSectionOverride("conduct-rules", {
        draftText: `${section.draftText} ${probe.draftText}`,
      });

      // The override must actually have landed, or the empty violation list
      // below would prove nothing at all.
      const mutated = projectCanonicalClaimReviewCorpus(registry).find(
        (row) => row.policyKey === "terms-of-service" && row.sectionId === "conduct-rules",
      );
      expect(mutated?.draftText, `${probe.sectionId} must be injected`).toContain(probe.draftText);

      expect(evaluateCanonicalClaimConsistency(registry, repoRoot), `${probe.sectionId} injected`).toEqual([]);
    }
  });

  const violationsIn = (sectionId: string, registry: readonly PublicPolicyRegistryEntry[]) =>
    evaluateCanonicalClaimConsistency(registry, repoRoot).filter(
      (violation) => violation.policyKey === "terms-of-service" && violation.sectionId === sectionId,
    );

  it("negative control: dropping the declaration fails naming the exact claimId and section", () => {
    // The eligibility section only points to section 11, so it holds none of the governed phrases on its own.
    const enrollments = agentBoundaryEnrollments.filter(({ sectionId }) => sectionId !== "eligibility-and-accounts");
    for (const { sectionId, claimId } of enrollments) {
      const section = termsSectionOf(sectionId);
      const violations = violationsIn(
        sectionId,
        withTermsOfServiceSectionOverride(sectionId, {
          reviewManifest: {
            ...section.reviewManifest,
            canonicalClaims: (section.reviewManifest.canonicalClaims ?? []).filter((ref) => ref.claimId !== claimId),
          },
        }),
      );
      expect(violations.length, `${sectionId}/${claimId}`).toBeGreaterThan(0);
      for (const violation of violations) {
        expect(violation.claimId).toBe(claimId);
        expect(violation.reason).toContain("without declaring it");
      }
    }
  });

  it.each([
    [
      "eligibility-and-accounts",
      agentResponsibilityClaimId,
      "You are not responsible for unauthorized use that happens because of our failure or after you have told us about it.",
      "",
    ],
    [
      "electronic-agents-and-automated-access",
      agentResponsibilityClaimId,
      "You are not responsible for something an agent does outside the access you gave it, or for something that happens because our system failed.",
      "",
    ],
    [
      "electronic-agents-and-automated-access",
      agentAccessAndAccountSanctionClaimId,
      ", and we will tell you if we do",
      " when we choose to",
    ],
    [
      "electronic-agents-and-automated-access",
      agentAccessAndAccountSanctionClaimId,
      "only for the reasons, and in the way, described in section 16",
      "for any reason",
    ],
  ] as const)(
    "negative control: %s may not drop or loosen its limit on %s (%s)",
    (sectionId, claimId, before, after) => {
      const { draftText } = termsSectionOf(sectionId);
      expect(draftText).toContain(before);
      const violations = violationsIn(
        sectionId,
        withTermsOfServiceSectionOverride(sectionId, { draftText: draftText.replace(before, after) }),
      );
      expect(violations.some(({ reason }) => reason.includes("in the words the owner approved"))).toBe(true);
      for (const violation of violations) expect(violation.claimId).toBe(claimId);
    },
  );

  it.each([
    ["wallet-and-payouts", "wallet-deposit-and-fdic-posture", "Your balance comes with FDIC insurance."],
    ["wallet-and-payouts", "wallet-deposit-and-fdic-posture", "We insure what you keep with us."],
    ["wallet-and-payouts", "wallet-deposit-and-fdic-posture", "Your wallet works like a bank deposit."],
    ["wallet-and-payouts", "wallet-deposit-and-fdic-posture", "Chase Sets is a bank."],
    ["wallet-and-payouts", "wallet-no-interest", "We pay **interest** on your balance."],
    ["wallet-and-payouts", "wallet-no-interest", "WE PAY NO INTEREST ON IT, EXCEPT ON ADDED MONEY."],
    [
      "electronic-agents-and-automated-access",
      agentResponsibilityClaimId,
      "You are responsible for everything an agent does, whatever access it has.",
    ],
    [
      "electronic-agents-and-automated-access",
      agentAccessAndAccountSanctionClaimId,
      "We may close your account whenever an agent misbehaves.",
    ],
    [
      "electronic-agents-and-automated-access",
      agentAccessAndAccountSanctionClaimId,
      "We may limit, or stop, an agent's access for any reason.",
    ],
  ] as const)(
    "negative control: %s refuses an added sentence that contradicts %s: %s",
    (sectionId, claimId, sentence) => {
      const { draftText } = termsSectionOf(sectionId);
      expect(violationsIn(sectionId, publicPolicyRegistry)).toEqual([]);
      for (const separator of [" ", "\n\n"]) {
        const violations = violationsIn(
          sectionId,
          withTermsOfServiceSectionOverride(sectionId, { draftText: `${draftText}${separator}${sentence}` }),
        );
        expect(violations).toEqual([
          expect.objectContaining({ claimId, reason: expect.stringContaining("a sentence the owner did not approve") }),
        ]);
      }
    },
  );

  it("negative control: a document's own title may not state an owner-decided claim", () => {
    const registry = publicPolicyRegistry.map((entry) =>
      entry.artifact.metadata.policyKey === "terms-of-service"
        ? { ...entry, artifact: { ...entry.artifact, title: "Terms of service: we pay no interest" } }
        : entry,
    );
    expect(evaluateCanonicalClaimConsistency(registry, repoRoot)).toEqual([
      expect.objectContaining({ policyKey: "terms-of-service", sectionId: "title", claimId: "wallet-no-interest" }),
    ]);
  });

  it("negative control: a document another ruling approved, or nobody approved, may not state an owner-decided claim", () => {
    for (const ownerApprovalReference of ["todd-ruling-4388-5961082611", undefined]) {
      const registry = publicPolicyRegistry.map((entry) =>
        entry.artifact.metadata.policyKey === "agent-connector-terms"
          ? {
              ...entry,
              artifact: { ...entry.artifact, metadata: { ...entry.artifact.metadata, ownerApprovalReference } },
            }
          : entry,
      );
      const violations = evaluateCanonicalClaimConsistency(registry, repoRoot);
      expect(violations.map(({ sectionId, claimId }) => [sectionId, claimId])).toEqual([
        ["account-attribution-and-principal-liability", agentResponsibilityClaimId],
        ["suspension-and-revocation", agentAccessAndAccountSanctionClaimId],
      ]);
      for (const { reason } of violations) expect(reason).toContain("did not approve this document");
    }
  });

  it("negative control: an owner-decided claim keeps its question for counsel and takes no disclosure segment", () => {
    for (const { sectionId, claimId } of agentBoundaryEnrollments) {
      const section = termsSectionOf(sectionId);
      const unasked = violationsIn(
        sectionId,
        withTermsOfServiceSectionOverride(sectionId, {
          reviewManifest: { ...section.reviewManifest, openQuestions: [] },
        }),
      );
      expect(unasked.find((violation) => violation.claimId === claimId)?.reason).toContain("carries no open question");

      const disclosed = violationsIn(
        sectionId,
        withTermsOfServiceSectionOverride(sectionId, { claimDisclosures: [{ claimId }] }),
      );
      expect(disclosed.map(({ reason }) => reason)).toEqual([expect.stringContaining("does not mark unresolved")]);
    }
  });

  it("negative control: the text a document opens with is checked too, whatever its markup", () => {
    const registry = publicPolicyRegistry.map((entry) =>
      entry.artifact.metadata.policyKey === "terms-of-service"
        ? {
            ...entry,
            artifact: {
              ...entry.artifact,
              description: "Your balance is **insured by** the [FDIC](https://fdic.gov).",
            },
          }
        : entry,
    );
    const violations = evaluateCanonicalClaimConsistency(registry, repoRoot);
    expect(violations.some(({ reason }) => reason.includes("'is insured by the fdic'"))).toBe(true);
    expect(new Set(violations.map(({ sectionId, claimId }) => `${sectionId} ${claimId}`))).toEqual(
      new Set([`description ${undecidedClaimId}`]),
    );
  });

  it("negative control: marking either claim settled fails, because no product truth backs it", () => {
    for (const claimId of [agentResponsibilityClaimId, agentAccessAndAccountSanctionClaimId] as const) {
      const violations = evaluateCanonicalClaimConsistency(publicPolicyRegistry, repoRoot, {
        ...canonicalClaimRegistry,
        [claimId]: { ...canonicalClaimRegistry[claimId], status: "settled" },
      });
      for (const { sectionId } of agentBoundaryEnrollments.filter((enrollment) => enrollment.claimId === claimId)) {
        expect(
          violations.some(
            (violation) =>
              violation.sectionId === sectionId &&
              violation.claimId === claimId &&
              violation.reason.includes("cites no product-truth evidence"),
          ),
          `${sectionId}/${claimId}`,
        ).toBe(true);
      }
    }
  });
});

describe("line-keyed policy citation authority", () => {
  it("resolves every line-keyed product-truth and assumption citation in every registered artifact", () => {
    const failures = publicPolicyRegistry.flatMap((entry) =>
      entry.artifact.sections.flatMap((section) =>
        [
          ...section.reviewManifest.productTruthRefs,
          ...section.reviewManifest.assumptions.map(({ evidenceRef }) => evidenceRef),
        ]
          .flatMap(lineKeyedCitationParts)
          .flatMap((ref) => {
            const slice = readCitedSourceSlice(repoRoot, ref);
            return slice.error === undefined
              ? []
              : [`${entry.artifact.metadata.policyKey}#${section.id} ${ref}: ${slice.error}`];
          }),
      ),
    );

    expect(failures).toEqual([]);
  });

  it("proves the Terms developer-manifest citation entails portalUrl and the complete mcp block", () => {
    const termsSection = termsSectionOf("electronic-agents-and-automated-access");
    const reference = termsSection.reviewManifest.productTruthRefs.find((ref) =>
      ref.startsWith("bounded-contexts/public-presence/features/developer-portal/domain/developer-manifest.ts#"),
    );
    expect(reference).toBe(
      "bounded-contexts/public-presence/features/developer-portal/domain/developer-manifest.ts#portal-url-base-url-developers; bounded-contexts/public-presence/features/developer-portal/domain/developer-manifest.ts#mcp",
    );

    const parts = lineKeyedCitationParts(reference!);
    const resolvedText = parts
      .map((ref) => {
        const slice = readCitedSourceSlice(repoRoot, ref);
        expect(slice.error, ref).toBeUndefined();
        return slice.text ?? "";
      })
      .join("\n");
    for (const fragment of ["portalUrl", "endpoint", "protocolVersions", "tools"]) {
      expect(resolvedText).toContain(fragment);
    }

    const shiftedText = parts
      .map((ref) => ref.replace("#portal-url-base-url-developers", "#mcp"))
      .map((ref) => {
        const slice = readCitedSourceSlice(repoRoot, ref);
        expect(slice.error, ref).toBeUndefined();
        return slice.text ?? "";
      })
      .join("\n");
    const missingFragments = ["portalUrl", "endpoint", "protocolVersions", "tools"].filter(
      (fragment) => !shiftedText.includes(fragment),
    );
    expect(missingFragments).toEqual(["portalUrl"]);
  });

  it("validates C1-C10 against independently derived identities, exact fragments, and minimal class-I edges", () => {
    expect(citationAuthorityRows).toHaveLength(10);
    for (const row of citationAuthorityRows) {
      expect(validateCitationAuthority(row), row.id).toEqual([]);
      if (row.minimalEdges !== undefined) {
        const identity = row.spanOf(row.identity);
        expect(identity, `${row.id} identity`).toEqual({ start: 38, end: 68 });
        const slice = readCitedSourceSlice(repoRoot, row.ref);
        if (slice.error !== undefined) {
          throw new Error(`${row.id}: ${slice.error}`);
        }
        if (slice.text === undefined) {
          throw new Error(`${row.id}: cited source slice was incomplete`);
        }
        const lines = slice.text.split("\n");
        expect(lines[0], `${row.id} first line`).toContain(row.minimalEdges.first);
        expect(lines.at(-1), `${row.id} last line`).toContain(row.minimalEdges.last);
        expect(
          sourceLines(row.targetPath).filter((line) => line.includes(row.fragment)),
          `${row.id} fragment`,
        ).toHaveLength(1);
      }
    }
  });

  it("negative control: all twenty neighbouring-identity citations fail naming the exact ref and condition", () => {
    const failures = citationAuthorityRows.flatMap((row) =>
      row.neighbours.map((neighbour) => {
        const span = row.spanOf(neighbour);
        const ref = `${row.targetPath}:${span.start}-${span.end}`;
        return { row, neighbour, ref, errors: validateCitationAuthority(row, ref) };
      }),
    );

    expect(failures).toHaveLength(20);
    for (const failure of failures) {
      expect(failure.errors.length, `${failure.row.id}/${failure.neighbour}`).toBeGreaterThan(0);
      expect(failure.errors.join("\n")).toContain(`${failure.row.id} ${failure.ref}`);
      expect(failure.errors.join("\n")).toMatch(
        /outside independently derived identity|does not contain required fragment/,
      );
    }
  });

  it("registration citation authority pins seven occurrences to whole constructs", () => {
    const expected = registrationCitationAuthorityRows.map(({ occurrence }) => occurrence);
    expect(expected).toHaveLength(7);
    expect(registrationCitationOccurrences(publicPolicyRegistry)).toEqual(expected);

    const source = registrationCitationSource();
    for (const row of registrationCitationAuthorityRows) {
      expect(validateRegistrationCitationAuthority(row, source)).toEqual([]);
    }
  });

  it("registration citation authority rejects non-entailing source ranges", () => {
    const row = registrationCitationAuthorityRows.find(
      ({ occurrence }) => occurrence.policyKey === "privacy-policy" && occurrence.sectionId === "children",
    )!;
    const { policyKey, sectionId, ref } = row.occurrence;
    const source = registrationCitationSource();
    const { branches, magicLink } = source;
    const magicLinkTag = source.formTags.find(({ start }) => start >= magicLink.start && start <= magicLink.end)!;
    const withoutMagicLink = ref.replace(
      `${branches.start}-${branches.end}`,
      `${branches.start}-${magicLink.start - 1},${magicLink.end + 1}-${branches.end}`,
    );
    const formerRef = `${registrationSourcePath}:60-66`;
    const addBirthDate = (part: string) => {
      const slice = readCitedSourceSlice(repoRoot, part);
      return slice.end === source.identityFields.end
        ? { ...slice, text: `${slice.text}\n<TextInput name="dateOfBirth" />` }
        : slice;
    };
    const controls = [
      {
        ref: formerRef,
        detail: "missing fragment 'name=\"displayName\"'",
        errors: validateRegistrationCitationAuthority(row, source, formerRef),
      },
      {
        ref: withoutMagicLink,
        detail: `uncovered form tag at line ${magicLinkTag.start}`,
        errors: validateRegistrationCitationAuthority(row, source, withoutMagicLink),
      },
      {
        ref,
        detail: "unexpected field 'dateOfBirth'",
        errors: validateRegistrationCitationAuthority(row, source, ref, addBirthDate),
      },
    ];
    for (const control of controls) {
      expect(control.errors).toContain(`${policyKey} ${sectionId} ${control.ref}: ${control.detail}`);
    }
  });

  it("registration citation occurrence pin detects an added or dropped carrier", () => {
    const expected = registrationCitationAuthorityRows.map(({ occurrence }) => occurrence);
    const eligibility = termsSectionOf("eligibility-and-accounts");
    const manifest = eligibility.reviewManifest;
    const withProductTruthRefs = (productTruthRefs: readonly string[]) =>
      registrationCitationOccurrences(
        withTermsOfServiceSectionOverride(eligibility.id, {
          reviewManifest: { ...manifest, productTruthRefs },
        }),
      );
    const extra = withProductTruthRefs([...manifest.productTruthRefs, registrationFieldsRef]);
    expect(extra).toHaveLength(8);
    expect(extra).not.toEqual(expected);
    const missing = withProductTruthRefs(manifest.productTruthRefs.filter((ref) => ref !== registrationFieldsRef));
    expect(missing).toHaveLength(6);
    expect(missing).not.toEqual(expected);
  });

  it("negative control: the bare word 'dispute' falsely accepts C3's following neighbour", () => {
    const row = citationAuthorityRows.find(({ id }) => id === "C3")!;
    const after = row.spanOf(row.neighbours[1]);
    const ref = `${row.targetPath}:${after.start}-${after.end}`;
    const slice = readCitedSourceSlice(repoRoot, ref);

    expect(slice.error).toBeUndefined();
    expect(slice.text).toContain("dispute");
    expect(slice.text).not.toContain(row.fragment);
    expect(validateCitationAuthority(row, ref).join("\n")).toContain("does not contain required fragment");
  });

  it("negative control: restoring each C8-C10 citation to stale 15-48 fails the corpus resolver by exact ref", () => {
    for (const row of citationAuthorityRows.filter(({ id }) => ["C8", "C9", "C10"].includes(id))) {
      const staleRef = `${termsAcceptanceSourcePath}:15-48`;
      const errors = validateCitationAuthority(row, staleRef);
      expect(errors.length, row.id).toBeGreaterThan(0);
      expect(errors.join("\n"), row.id).toContain(`${row.id} ${staleRef}`);
    }
  });

  it("pins exactly C8-C10 by Terms section and field path without a history-derived digest", () => {
    expect(termsAcceptanceCitationOccurrences(publicPolicyRegistry)).toEqual(
      expectedTermsAcceptanceCitationOccurrences,
    );
    expect(checkTermsAcceptanceOccurrencePin(publicPolicyRegistry)).toEqual([]);
  });

  it("negative control: every class-I occurrence mutant fails the structural Terms-source pin", () => {
    const effective = termsSectionOf("agreement-and-incorporated-policies");
    const changes = termsSectionOf("changes-notice-and-acceptance");
    const conduct = termsSectionOf("conduct-rules");
    const mutants = [
      {
        name: "add a fourth occurrence",
        registry: withTermsOfServiceSectionOverride(conduct.id, {
          reviewManifest: {
            ...conduct.reviewManifest,
            productTruthRefs: [
              ...conduct.reviewManifest.productTruthRefs,
              `${termsAcceptanceSourcePath}#acceptance-status-subject`,
            ],
          },
        }),
      },
      {
        name: "delete C8",
        registry: withTermsOfServiceSectionOverride(effective.id, {
          reviewManifest: {
            ...effective.reviewManifest,
            productTruthRefs: effective.reviewManifest.productTruthRefs.filter(
              (ref) => ref !== `${termsAcceptanceSourcePath}#acceptance-status-subject`,
            ),
          },
        }),
      },
      {
        name: "repoint C9 to a different target path",
        registry: withTermsOfServiceSectionOverride(changes.id, {
          reviewManifest: {
            ...changes.reviewManifest,
            productTruthRefs: changes.reviewManifest.productTruthRefs.map((ref) =>
              ref === `${termsAcceptanceSourcePath}#acceptance-version-match`
                ? "bounded-contexts/identity/features/consents/api/terms-route.ts:31-90"
                : ref,
            ),
          },
        }),
      },
      {
        name: "move C8 to a resolving range outside its function identity",
        registry: withTermsOfServiceSectionOverride(effective.id, {
          reviewManifest: {
            ...effective.reviewManifest,
            productTruthRefs: effective.reviewManifest.productTruthRefs.map((ref) =>
              ref === `${termsAcceptanceSourcePath}#acceptance-status-subject`
                ? `${termsAcceptanceSourcePath}:6-7`
                : ref,
            ),
          },
        }),
      },
    ] as const;

    for (const mutant of mutants) {
      expect(checkTermsAcceptanceOccurrencePin(mutant.registry), mutant.name).toHaveLength(1);
    }
  });
});

describe("occurrence-scoped citation byte fence", () => {
  it("normalizes exactly the authorized occurrences and matches the reviewed source digests", () => {
    expect(Object.values(citationFenceOccurrences).flat()).toHaveLength(6);
    expect(checkCitationFence(citationFenceSources())).toEqual([]);
  });

  it("negative control: every non-line-number mutant fails with only file and expected/actual SHA-256", () => {
    const base = citationFenceSources();
    const mutants = [
      {
        name: "r7 F1 unrelated README reproduction",
        file: citationFencePaths.authenticityTerms,
        before: "bounded-contexts/authenticity/README.md:5-8",
        after: "bounded-contexts/authenticity/README.md:39-42",
      },
      {
        name: "privacy one-word prose edit",
        file: citationFencePaths.privacyPolicy,
        before: 'title: "Chase Sets Privacy Policy"',
        after: 'title: "Chase Sets Privacy Statement"',
      },
      {
        name: "authenticity one-word prose edit",
        file: citationFencePaths.authenticityTerms,
        before: 'title: "Buyer opt-in and fee"',
        after: 'title: "Buyer enrollment and fee"',
      },
      {
        name: "authenticity test one-word prose edit",
        file: citationFencePaths.authenticityTest,
        before: 'describe("authenticity service terms artifact: product-truth provenance matrix"',
        after: 'describe("authenticity service terms artifact: product-truth evidence matrix"',
      },
      {
        name: "cited path changed with digits intact",
        file: citationFencePaths.authenticityTerms,
        before: `${termsSourcePath}#user-vs-user-dispute-release`,
        after: "bounded-contexts/public-presence/features/policies/domain/seller-agreement.ts#fees-and-deductions",
      },
      {
        name: "citation added",
        file: citationFencePaths.authenticityTerms,
        before: `productTruthRefs: [\n          \"${termsSourcePath}#authenticity-disclaimer\",`,
        after:
          `productTruthRefs: [\"${termsSourcePath}#authenticity-disclaimer\", ` +
          '\"bounded-contexts/authenticity/README.md:5-8\"]',
      },
      {
        name: "citation deleted",
        file: citationFencePaths.authenticityTerms,
        before: `productTruthRefs: [\n          \"${termsSourcePath}#authenticity-disclaimer\",`,
        after: "productTruthRefs: []",
      },
      {
        name: "citation pair reordered",
        file: citationFencePaths.authenticityTerms,
        before:
          '"bounded-contexts/authenticity/features/cases/domain/domain.ts:282-303,431-436",\n' +
          `          \"${termsSourcePath}#user-vs-user-dispute-release\"`,
        after:
          `\"${termsSourcePath}#user-vs-user-dispute-release\",\n` +
          '          "bounded-contexts/authenticity/features/cases/domain/domain.ts:282-303,431-436"',
      },
      {
        name: "reviewStatus edited",
        file: citationFencePaths.authenticityTerms,
        before: 'id: "service-nature",\n      title: "Nature of the Authenticity Check service",',
        after: 'id: "service-nature",\n      title: "Nature of the Authenticity Check service (reviewed)",',
      },
      {
        name: "scopeNote edited",
        file: citationFencePaths.authenticityTerms,
        before: "optional inspection/verification service distinct from a warranty",
        after: "elective inspection/verification service distinct from a warranty",
      },
      {
        name: "openQuestions edited",
        file: citationFencePaths.privacyPolicy,
        before: "The text mentions marketing texts sent with separate consent.",
        after: "The text mentions marketing messages sent with separate consent.",
      },
      {
        name: "operative text edited",
        file: citationFencePaths.privacyPolicy,
        before: "collects, why, who receives it, how long we keep it",
        after: "collects, why, who buys it, how long we keep it",
      },
      {
        name: "provenance key edited",
        file: citationFencePaths.privacyPolicy,
        before:
          'productTruthRefs: [\n          "bounded-contexts/public-presence/features/policies/domain/policy-registry.ts:25-33",',
        after:
          'productEvidenceRefs: [\n          "bounded-contexts/public-presence/features/policies/domain/policy-registry.ts:25-33",',
      },
    ] as const;

    for (const mutant of mutants) {
      const errors = checkCitationFence(mutateSourceOnce(base, mutant.file, mutant.before, mutant.after));
      expect(errors, mutant.name).toHaveLength(1);
      expect(errors[0], mutant.name).toMatch(
        new RegExp(`^${mutant.file.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")}: expected [^ ]+ actual [a-f0-9]{64}$`),
      );
    }
  });
});
