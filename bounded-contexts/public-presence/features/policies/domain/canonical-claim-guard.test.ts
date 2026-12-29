import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "@chase-sets/typescript-compiler-api";
import { describe, expect, it, vi } from "vitest";
import { canonicalClaimRegistry, resolveUnresolvedPublicDisclosureText } from "./canonical-claims";
import { evaluateCanonicalClaimConsistency, projectCanonicalClaimReviewCorpus } from "./canonical-claim-guard";
import type { PublicPolicyRegistryEntry } from "./policy-registry";
import { publicPolicyRegistry } from "./policy-registry";
import { paymentsTermsPolicyArtifact } from "./payments-terms";
import { readCitedSourceSlice } from "../integrations/privacy-product-truth-inventory.mjs";

const domainDirectory = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(domainDirectory, "../../../../..");

describe("ordinary interest versus the ruled Prepaid Balance term", () => {
  const prepaid = paymentsTermsPolicyArtifact.sections.find(({ id }) => id === "prepaid-balance")!;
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

  describe.each([
    ["standalone", ""],
    ["appended to the ruled prepaid draft", `${prepaid.draftText} `],
  ])("%s", (_context, prefix) => {
    it.each(ordinaryAssertions)("rejects undeclared ordinary assertions under arbitrary ids: %s", (draftText) => {
      const result = evaluateCanonicalClaimConsistency(
        isolatedSyntheticCorpus("synthetic-unrelated-8667", `${prefix}${draftText}`),
        repoRoot,
      );
      expect(result).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ claimId: "wallet-no-interest", sectionId: "synthetic-unrelated-8667" }),
        ]),
      );
    });
  });

  it("accepts the ruled prepaid sentence without section exemptions and retains every prior forbidden phrase", () => {
    expect(
      evaluateCanonicalClaimConsistency(
        isolatedSyntheticCorpus("synthetic-unrelated-8667", prepaid.draftText),
        repoRoot,
      ),
    ).toEqual([]);
    expect(canonicalClaimRegistry["wallet-no-interest"].forbiddenAssertionPhrases).toEqual(
      expect.arrayContaining([
        "do not earn interest",
        "does not earn interest",
        "will not earn interest",
        "no interest is paid",
      ]),
    );
    expect(canonicalClaimRegistry["wallet-no-interest"].forbiddenAssertionPhrases).not.toContain(
      "does not pay interest",
    );
  });
});

// Claim-specific source-role probes, not a semantic extension of the generic guard.
const chargeSourceRoles = [
  {
    role: "request",
    ref: "bounded-contexts/payments/features/payments/api/runtime.ts:2990-3035",
    markers: ["createPaymentSession", "amount: processorAmount"],
  },
  {
    role: "saved request",
    ref: "infrastructure/stripe-payments/index.ts:1493-1522",
    markers: ['endpoint: "/v1/payment_intents"', 'confirm: "true"', "statement_descriptor_suffix"],
  },
  {
    role: "new session request",
    ref: "infrastructure/stripe-payments/index.ts:1522-1586",
    markers: [
      'mode: "payment"',
      '"/v1/checkout/sessions"',
      "line_items[0][price_data][unit_amount]",
      "statement_descriptor_suffix",
    ],
  },
  {
    role: "new card confirmation request",
    ref: "infrastructure/stripe-payments/index.ts:1984-2034",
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
    ref: "bounded-contexts/payments/features/payments/domain/domain.ts:1684-1698",
    markers: ['state.status === "provider-pending"', 'status: "pending-confirmation"', "providerAttachedAt"],
  },
  {
    role: "session outcomes",
    ref: "infrastructure/stripe-payments/index.ts:982-1047",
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
    ref: "infrastructure/stripe-payments/index.ts:1129-1156",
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
    ref: "bounded-contexts/payments/features/payments/api/runtime.ts:3713-3766",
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
    ref: "infrastructure/stripe-payments/index.ts:493-593",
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
    ref: "bounded-contexts/payments/features/payments/api/runtime.ts:376-409",
    markers: ['case "captured"', 'type: "RecordPaymentCapture"', "capturedAt: result.occurredAt", 'case "authorized"'],
  },
  {
    role: "reconciliation recording",
    ref: "bounded-contexts/payments/features/payments/api/runtime.ts:1836-1881",
    markers: [
      "providerResultMismatch(payment, result)",
      "paymentCommandFromProviderResult(result)",
      "await commandHandler({",
      "command,",
    ],
  },
  {
    role: "capture fact",
    ref: "bounded-contexts/payments/features/payments/domain/domain.ts:1141-1178",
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

/** The ten declared literals, in their declared per-claim order. */
const declaredForbiddenLiterals = [
  { claimId: agentResponsibilityClaimId, phrase: "you are fully responsible for" },
  { claimId: agentResponsibilityClaimId, phrase: "you are solely responsible for" },
  { claimId: agentResponsibilityClaimId, phrase: "is liable for all" },
  { claimId: agentResponsibilityClaimId, phrase: "assumes all liability" },
  { claimId: agentResponsibilityClaimId, phrase: "accepts full liability" },
  { claimId: agentAccessAndAccountSanctionClaimId, phrase: "may suspend or revoke at any time" },
  { claimId: agentAccessAndAccountSanctionClaimId, phrase: "at chase sets' sole discretion" },
  { claimId: agentAccessAndAccountSanctionClaimId, phrase: "without notice or liability" },
  { claimId: agentAccessAndAccountSanctionClaimId, phrase: "immediately terminate agent access" },
  { claimId: agentAccessAndAccountSanctionClaimId, phrase: "reserves the right to revoke" },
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

type SemanticVerdict = "green" | "red";

const registeredCorpusSectionIds = {
  "terms-of-service": [
    "wallet-nature-custody-interest",
    "cash-equivalent-and-marketplace-credit",
    "adjustment-authority",
    "provisional-credits-and-reversals",
    "setoff",
    "negative-balances-and-restrictions",
    "history-notice-and-disputes",
    "suspension-closure-and-holds",
    "effective-date-notice-and-acceptance",
    "evidence-and-fair-use",
    "marketplace-role-and-limited-payments-agent",
    "eligibility-and-accounts",
    "listings-offers-and-contract-formation",
    "conduct-and-policy-incorporation",
    "user-content-license",
    "electronic-agents-and-automated-access",
    "electronic-communications-and-esign",
    "disclaimers-and-liability-limits",
    "user-vs-user-dispute-release",
    "dispute-resolution-with-platform",
    "governing-law-and-forum",
    "changes-notice-and-acceptance",
  ],
  "privacy-policy": [
    "privacy-notice-scope",
    "data-categories-and-sources",
    "purposes-of-use",
    "recipients-and-disclosures",
    "stripe-managed-processing",
    "cookies-and-analytics",
    "gpc-and-sale-share",
    "privacy-rights-and-requests",
    "retention",
    "children",
    "state-supplements",
    "automated-decisionmaking-technology",
  ],
  "seller-agreement": [
    "seller-eligibility-and-verification",
    "listing-obligations",
    "fulfillment-obligations",
    "fees-and-deductions",
    "payouts-holds-and-reserves",
    "taxes",
    "buyer-data-use-restrictions",
    "off-platform-circumvention",
    "enforcement-and-termination",
    "dispute-resolution",
    "governing-law",
  ],
  "payments-terms": [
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
  ],
  "agent-connector-terms": [
    "scope-and-definitions",
    "account-attribution-and-principal-liability",
    "authentication-and-authorized-surfaces",
    "permitted-purposes-and-rate-limits",
    "market-data-use",
    "agent-transactions",
    "suspension-and-revocation",
    "disclaimers-and-liability",
    "changes-and-versioning",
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
  "terms-of-service#suspension-closure-and-holds":
    "Actor-neutral Account status and hold rules neither assign responsibility for agent conduct nor name it as a trigger.",
  "terms-of-service#marketplace-role-and-limited-payments-agent":
    "The limited payments collection-agent role is Chase Sets' role, not an account holder's authorized software agent.",
  "terms-of-service#listings-offers-and-contract-formation":
    "Listing, offer, and seller duties are owed independently of whether an authorized software agent exists.",
  "terms-of-service#disclaimers-and-liability-limits":
    "The disclaimer is actor-neutral and does not allocate responsibility for an authorized software agent's conduct.",
  "seller-agreement#enforcement-and-termination":
    "Seller enforcement rules do not name agent conduct as a trigger or regulate an authorized software agent's access.",
  "seller-agreement#seller-eligibility-and-verification":
    "Seller eligibility and verification duties are independent of authorized software-agent activity.",
  "seller-agreement#payouts-holds-and-reserves":
    "Payout holds and reserves are actor-neutral and are not stated as consequences of agent conduct.",
  "seller-agreement#listing-obligations":
    "Listing obligations apply on their own terms, whether or not the account holder uses a software agent.",
  "seller-agreement#fulfillment-obligations":
    "Fulfillment obligations apply on their own terms, whether or not the account holder uses a software agent.",
  "seller-agreement#taxes":
    "Tax duties apply on their own terms and allocate no responsibility for an authorized software agent's act.",
  "payments-terms#processor-pass-through-and-collection-agent-role":
    "The payments collection-agent role is Chase Sets' role and is a different referent from an authorized software agent.",
  "payments-terms#termination-and-residual-obligations":
    "Termination and residual obligations are actor-neutral and do not attribute an Account sanction to agent conduct.",
  "agent-connector-terms#account-attribution-and-principal-liability":
    "The draft states only the shipped actor, scope, permission, and Account attribution checks; the structural disclosure separately leaves principal responsibility and liability unresolved.",
  "agent-connector-terms#suspension-and-revocation":
    "The draft distinguishes consent revocation and runtime refusals from any unresolved contractual agent-access or agent-caused Account sanction authority.",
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
      return {
        row,
        principalResponsibility: "green" as SemanticVerdict,
        agentAccessOrAccountSanction: "green" as SemanticVerdict,
        reason:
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

/** The three enrollments, and what dropping each half must report. */
const agentBoundaryEnrollments = [
  { sectionId: "eligibility-and-accounts", claimId: agentResponsibilityClaimId },
  { sectionId: "electronic-agents-and-automated-access", claimId: agentResponsibilityClaimId },
  { sectionId: "electronic-agents-and-automated-access", claimId: agentAccessAndAccountSanctionClaimId },
] as const;

function termsSectionOf(sectionId: string) {
  const terms = publicPolicyRegistry.find((entry) => entry.artifact.metadata.policyKey === "terms-of-service")!;
  return terms.artifact.sections.find((candidate) => candidate.id === sectionId)!;
}

type SourceSpan = Readonly<{ start: number; end: number }>;

const termsSourcePath = "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts";
const claimGuardSourcePath = "bounded-contexts/public-presence/features/policies/domain/canonical-claim-guard.ts";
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

const citationAuthorityRows: readonly CitationAuthorityRow[] = [
  {
    id: "C1",
    ref: `${termsSourcePath}:370`,
    targetPath: termsSourcePath,
    identity: "eligibility-and-accounts",
    fragment: "at least 18 years old",
    neighbours: ["marketplace-role-and-limited-payments-agent", "listings-offers-and-contract-formation"],
    spanOf: (identity) => sectionSourceSpan(termsSourcePath, identity),
  },
  {
    id: "C2",
    ref: `${termsSourcePath}:370`,
    targetPath: termsSourcePath,
    identity: "eligibility-and-accounts",
    fragment: "at least 18 years old",
    neighbours: ["marketplace-role-and-limited-payments-agent", "listings-offers-and-contract-formation"],
    spanOf: (identity) => sectionSourceSpan(termsSourcePath, identity),
  },
  {
    id: "C3",
    ref: `${termsSourcePath}:576-602`,
    targetPath: termsSourcePath,
    identity: "user-vs-user-dispute-release",
    fragment: "Support Request process through which you and the other party may submit evidence",
    neighbours: ["disclaimers-and-liability-limits", "dispute-resolution-with-platform"],
    spanOf: (identity) => sectionSourceSpan(termsSourcePath, identity),
  },
  ...(["C4", "C5", "C6"] as const).map(
    (id): CitationAuthorityRow => ({
      id,
      ref: `${termsSourcePath}:552`,
      targetPath: termsSourcePath,
      identity: "disclaimers-and-liability-limits",
      fragment: "Authenticity Service Terms",
      neighbours: ["electronic-communications-and-esign", "user-vs-user-dispute-release"],
      spanOf: (identity) => sectionSourceSpan(termsSourcePath, identity),
    }),
  ),
  {
    id: "C7",
    ref: `${claimGuardSourcePath}:79-90`,
    targetPath: claimGuardSourcePath,
    identity: "readCitedText",
    fragment: "function readCitedText",
    neighbours: ["resolveEvidenceRef", "evaluateCanonicalClaimConsistency"],
    spanOf: (identity) => topLevelFunctionSourceSpan(claimGuardSourcePath, identity),
  },
  {
    id: "C8",
    ref: `${termsAcceptanceSourcePath}:39-40`,
    targetPath: termsAcceptanceSourcePath,
    identity: "resolveTermsAcceptanceStatus",
    fragment: "active Terms of Service version",
    minimalEdges: { first: "has accepted the currently", last: "active Terms of Service version" },
    neighbours: ["TermsAcceptanceStatus", "ConsentActivationAuthorityReader"],
    spanOf: termsAcceptanceSymbolSourceSpan,
  },
  {
    id: "C9",
    ref: `${termsAcceptanceSourcePath}:53-55`,
    targetPath: termsAcceptanceSourcePath,
    identity: "resolveTermsAcceptanceStatus",
    fragment: "exact active version string",
    minimalEdges: { first: "Acceptance requires an exact match", last: "never satisfies this check" },
    neighbours: ["TermsAcceptanceStatus", "ConsentActivationAuthorityReader"],
    spanOf: termsAcceptanceSymbolSourceSpan,
  },
  {
    id: "C10",
    ref: `${termsAcceptanceSourcePath}:46-57`,
    targetPath: termsAcceptanceSourcePath,
    identity: "resolveTermsAcceptanceStatus",
    fragment: "A thin fail-closed wrapper",
    minimalEdges: { first: "A thin fail-closed wrapper", last: "`accepted` is false" },
    neighbours: ["TermsAcceptanceStatus", "ConsentActivationAuthorityReader"],
    spanOf: termsAcceptanceSymbolSourceSpan,
  },
];

const registrationSourcePath = "bounded-contexts/auth/features/registration/ui/register-page.tsx";
const registrationFieldsRef = `${registrationSourcePath}:67-73,137-195,419-584`;
const registrationEsignRef = `${registrationSourcePath}:137-195,283-324,419-584`;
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
      ref: `${registrationFieldsRef}; bounded-contexts/auth/support/api-support/register-routes.ts:36-58`,
    },
    union: "fields",
    fragments: registrationFieldFragments,
  },
  {
    occurrence: {
      policyKey: "terms-of-service",
      sectionId: "electronic-communications-and-esign",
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
      fieldPath: "reviewManifest.productTruthRefs[36]",
      ref: registrationFieldsRef,
    },
    union: "fields",
    fragments: registrationFieldFragments,
  },
  {
    occurrence: {
      policyKey: "privacy-policy",
      sectionId: "data-categories-and-sources",
      fieldPath: "reviewManifest.assumptions[0].evidenceRef",
      ref: registrationFieldsRef,
    },
    union: "fields",
    fragments: registrationFieldFragments,
  },
  {
    occurrence: {
      policyKey: "privacy-policy",
      sectionId: "children",
      fieldPath: "reviewManifest.productTruthRefs[1]",
      ref: registrationFieldsRef,
    },
    union: "fields",
    fragments: ["type RegistrationDetails", ...registrationFieldFragments],
  },
  {
    occurrence: {
      policyKey: "privacy-policy",
      sectionId: "children",
      fieldPath: "reviewManifest.assumptions[0].evidenceRef",
      ref: `${termsSourcePath}:370; ${registrationFieldsRef}`,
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
      const match = /^(.*):([0-9][0-9,-]*)$/.exec(part);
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
        ref.split(";").some((part) => part.trim().startsWith(`${registrationSourcePath}:`))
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
    .filter((part) => part.startsWith(`${registrationSourcePath}:`))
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
    sectionId: "effective-date-notice-and-acceptance",
    fieldPath: "reviewManifest.productTruthRefs[1]",
    ref: `${termsAcceptanceSourcePath}:39-40`,
  },
  {
    sectionId: "changes-notice-and-acceptance",
    fieldPath: "reviewManifest.productTruthRefs[2]",
    ref: `${termsAcceptanceSourcePath}:53-55`,
  },
  {
    sectionId: "changes-notice-and-acceptance",
    fieldPath: "reviewManifest.assumptions[0].evidenceRef",
    ref: `${termsAcceptanceSourcePath}:46-57`,
  },
];

function termsAcceptanceCitationOccurrences(
  registry: readonly PublicPolicyRegistryEntry[],
): readonly TermsAcceptanceCitationOccurrence[] {
  const terms = registry.find((entry) => entry.artifact.metadata.policyKey === "terms-of-service");
  if (terms === undefined) throw new Error("Terms of Service artifact is missing from the policy registry.");
  return terms.artifact.sections.flatMap((section) => [
    ...section.reviewManifest.productTruthRefs.flatMap((ref, index) =>
      ref.startsWith(`${termsAcceptanceSourcePath}:`)
        ? [{ sectionId: section.id, fieldPath: `reviewManifest.productTruthRefs[${index}]`, ref }]
        : [],
    ),
    ...section.reviewManifest.assumptions.flatMap(({ evidenceRef }, index) =>
      evidenceRef.startsWith(`${termsAcceptanceSourcePath}:`)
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
  staticSurfaces: "scripts/verify-static-surfaces.mjs",
} as const;

const reviewedCitationFenceDigests: Readonly<Record<string, string>> = {
  // Repinned for #11151 and its follow-up: the Checkout Session domain's opt-in block is at 833-855.
  // Repinned for #11849: Ordering's compiled copy of the launch fee is deleted, so the launch value is cited at
  // its only definition in Commercial Terms (52-63) and Ordering's quote function is at 79-105.
  // Repinned after the fee band category lists were deleted: the launch value moved to 48-59, the policy
  // definition to 138-145 and Ordering's quote function to 70-94.
  // Repinned when the order runtime's planning functions gained their Shipping Rates parameter: Ordering's
  // Authenticity Check opt-in resolution, which the citation named when it was written at 1290-1307, is
  // byte-identical at 1379-1396. Those lines had since drifted onto the checkout preview revision.
  [citationFencePaths.authenticityTerms]: "87870d09924bd28ed8b11e2f79c672efb1c9a115d98e042989d75d469af6aba1",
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
  [citationFencePaths.privacyPolicy]: "d9602299a57f469032dd9b3fe47192b0e037b6ad12a3936dacebdf32f9b19e08",
  // Repinned for #11849: the quote function ref follows the same move to 79-105.
  // Repinned after the fee band category lists were deleted: the policy definition ref moved to 138-145 and
  // the quote function ref to 70-94.
  [citationFencePaths.authenticityTest]: "aafa48e38489087192df9599b082563b07b5563f83d284f5b1790be9bb418624",
  // Repinned for #10066, #8846, the current-main lost-update guard surface merge, and the #10176 JSON import census
  // evidence-citation update, #9878 TCGplayer guard surface, the #9553 context-registry guard surface, and the
  // #7313 managed-Postgres client policy surface with its authority-guard and client-policy evidence ranges.
  // Repinned when the deployed browser E2E profile surface gained the Corten pilot's e2e root, after the Corten
  // marketplace's kept browser specs moved there; the C1-C7 normalization is unchanged.
  // Repinned when marketplace-web was deleted: its E2E root and app source prefixes leave the browser-profile,
  // route and jargon surfaces. The C1-C7 normalization is unchanged.
  // Repinned when public-web's browser specs moved into the Corten pilot's e2e root: its E2E root leaves the
  // browser-profile surface. The C1-C7 normalization is unchanged.
  // The static command parser moved without changes so admission does not load TypeScript.
  // Repinned when admin-web was deleted: its E2E root leaves the browser-profile surface and its app source prefix
  // leaves the localization surface, whose evidence range follows the check's shorter predicate. The C1-C7
  // normalization is unchanged.
  // Repinned for the Corten paint drift guard's verify:static surface entry. C1-C7 normalization is unchanged.
  // Repinned for the Corten semantic CSS guard's verify:static surface entry. C1-C7 normalization is unchanged.
  // Repinned when the Corten paint drift guard's surface entry gained React's and the language document's surface
  // roles, with its evidence range. No other entry changed; C1-C7 normalization is unchanged.
  // Repinned when the unused design-system exports were deleted: the component index and export coverage entries'
  // evidence ranges follow the shorter files. No rule or path changed; C1-C7 normalization is unchanged.
  // Repinned when the component index generator lost its placeholder purposes, which moved its evidence range. No rule
  // or path changed; C1-C7 normalization is unchanged.
  // Repinned when the retired planning skills were deleted: the script tests' evidence names another test, because the
  // one it named checked those skills. No rule or path changed; C1-C7 normalization is unchanged.
  // Repinned when the generated workflow inventory was deleted: its verify:static surface entry leaves with it. No
  // other entry changed; C1-C7 normalization is unchanged.
  // Repinned when the consent authorization guard's test became plain tables: that entry's evidence range and wording
  // follow the new test. No rule or path changed; C1-C7 normalization is unchanged.
  // Repinned when the SQL surface partition was deleted: that test's evidence lines and the structure scan's wording
  // follow. No rule or path changed; C1-C7 normalization is unchanged.
  [citationFencePaths.staticSurfaces]: "4489c3954a6ccd7533d197b9f165a03626f04baf010925a275a9c5f325e45042",
};

const citationFenceOccurrences: Readonly<Record<string, readonly RegExp[]>> = {
  [citationFencePaths.privacyPolicy]: [
    /("bounded-contexts\/public-presence\/features\/policies\/domain\/terms-of-service\.ts:)\d+("\s*,)/g,
    /("bounded-contexts\/public-presence\/features\/policies\/domain\/terms-of-service\.ts:)\d+(; bounded-contexts\/auth\/features\/registration\/ui\/register-page\.tsx:67-73,137-195,419-584")/g,
  ],
  [citationFencePaths.authenticityTerms]: [
    /("bounded-contexts\/public-presence\/features\/policies\/domain\/terms-of-service\.ts:)\d+-\d+("\s*,)/g,
    /(productTruthRefs: \["bounded-contexts\/public-presence\/features\/policies\/domain\/terms-of-service\.ts:)\d+("\])/g,
    /(evidenceRef: "bounded-contexts\/public-presence\/features\/policies\/domain\/terms-of-service\.ts:)\d+(")/g,
  ],
  [citationFencePaths.authenticityTest]: [
    /(ref: "bounded-contexts\/public-presence\/features\/policies\/domain\/terms-of-service\.ts:)\d+(")/g,
  ],
  // Repinned when the retired planning skills were deleted: the script tests' evidence names another test, because the
  // one it named checked those skills. No rule or path changed; C1-C7 normalization is unchanged.
  [citationFencePaths.staticSurfaces]: [
    /(evidence: \["bounded-contexts\/public-presence\/features\/policies\/domain\/canonical-claim-guard\.ts:)\d+-\d+("\])/g,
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
    expect(consumers.map(({ policyKey }) => policyKey)).toEqual(["privacy-policy", "payments-terms"]);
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
      extra: ["bounded-contexts/payments/features/payments/api/creation-recovery.ts:310-413"],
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

  it("passes the consistently unresolved Wallet no-interest and deposit/FDIC posture on the real Terms of Service section", () => {
    const terms = publicPolicyRegistry.find((entry) => entry.artifact.metadata.policyKey === "terms-of-service");
    const section = terms?.artifact.sections.find((candidate) => candidate.id === "wallet-nature-custody-interest");
    expect(section?.reviewManifest.canonicalClaims).toEqual([
      { claimId: "wallet-no-interest", productTruthRefs: [] },
      { claimId: "wallet-deposit-and-fdic-posture", productTruthRefs: [] },
    ]);
    // The unresolved claims are addressed only through structural
    // claimDisclosures segments, never through free-form draftText prose.
    expect(section?.claimDisclosures).toEqual([
      { claimId: "wallet-deposit-and-fdic-posture" },
      { claimId: "wallet-no-interest" },
    ]);
    expect(section?.draftText.toLowerCase()).not.toContain("interest");
    expect(section?.draftText.toLowerCase()).not.toContain("fdic");
    expect(section?.draftText.toLowerCase()).not.toContain("deposit insurer");
    expect(resolveUnresolvedPublicDisclosureText("wallet-no-interest")).toContain("not yet resolved");
    expect(resolveUnresolvedPublicDisclosureText("wallet-deposit-and-fdic-posture")).toContain("not yet resolved");

    const violations = evaluateCanonicalClaimConsistency(
      [{ artifact: { ...terms!.artifact, sections: [section!] }, requiredSubjectIds: [] }],
      repoRoot,
    );
    expect(violations).toEqual([]);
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

  it("negative control: fails closed when a claim the registry holds unresolved is cited with settled-style evidence (cross-artifact drift shape)", () => {
    // A real, resolvable citation (correct for a DIFFERENT claim elsewhere in
    // the corpus) attached to the registry-unresolved wallet-no-interest
    // claim: even valid, resolvable evidence must not settle an unresolved
    // shared claim from a sibling artifact.
    const registry = withPaymentsTermsCanonicalClaims("no-interest", [
      { claimId: "wallet-no-interest", productTruthRefs: ["bounded-contexts/settlement/GLOSSARY.md:9-11"] },
    ]);

    const violations = evaluateCanonicalClaimConsistency(registry, repoRoot);
    expect(
      violations.some(
        (violation) =>
          violation.policyKey === "payments-terms" &&
          violation.claimId === "wallet-no-interest" &&
          violation.reason.includes("registered unresolved but this section cites settled-style"),
      ),
    ).toBe(true);
  });

  it("fails closed on an unregistered canonical claim id", () => {
    const registry = withPaymentsTermsCanonicalClaims("no-interest", [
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
    const registry = withPaymentsTermsCanonicalClaims("no-interest", [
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

  it("negative control: fails closed on the exact historical shape — unresolved claim + valid openQuestion + flat settled-style draftText assertion with no structural disclosure (legal-artifact-draft-text-contradicts-own-open-question)", () => {
    const registry = withTermsOfServiceSectionOverride("wallet-nature-custody-interest", {
      draftText:
        "The Chase Sets Wallet is a marketplace ledger account. Wallet balances are not insured by the FDIC " +
        "or any other deposit insurer, are not a general obligation of any bank, and do not earn interest.",
      claimDisclosures: undefined,
    });

    const violations = evaluateCanonicalClaimConsistency(registry, repoRoot);
    expect(
      violations.some(
        (violation) =>
          violation.sectionId === "wallet-nature-custody-interest" &&
          violation.claimId === "wallet-deposit-and-fdic-posture" &&
          violation.reason.includes("forbidden settled-style assertion"),
      ),
    ).toBe(true);
    expect(
      violations.some(
        (violation) =>
          violation.sectionId === "wallet-nature-custody-interest" &&
          violation.claimId === "wallet-no-interest" &&
          violation.reason.includes("forbidden settled-style assertion"),
      ),
    ).toBe(true);
    expect(
      violations.some(
        (violation) =>
          violation.sectionId === "wallet-nature-custody-interest" &&
          violation.reason.includes("no structural claimDisclosures segment"),
      ),
    ).toBe(true);
  });

  it("negative control: fails closed when an unresolved claim carries no open question, even with a structural disclosure segment present", () => {
    const terms = publicPolicyRegistry.find((entry) => entry.artifact.metadata.policyKey === "terms-of-service")!;
    const section = terms.artifact.sections.find((candidate) => candidate.id === "wallet-nature-custody-interest")!;

    const registry = withTermsOfServiceSectionOverride("wallet-nature-custody-interest", {
      reviewManifest: { ...section.reviewManifest, openQuestions: [] },
    });

    const violations = evaluateCanonicalClaimConsistency(registry, repoRoot);
    expect(
      violations.some(
        (violation) =>
          violation.sectionId === "wallet-nature-custody-interest" &&
          violation.reason.includes("no open question reflecting that"),
      ),
    ).toBe(true);
  });

  it("negative control: a synthetic section under an arbitrary policy and section id is not exempt (structural-guard-scoped-by-path-vocabulary)", () => {
    const registry = publicPolicyRegistry.map((entry) =>
      entry.artifact.metadata.policyKey === "payments-terms"
        ? ({
            ...entry,
            artifact: {
              ...entry.artifact,
              sections: [
                ...entry.artifact.sections,
                {
                  id: "totally-unrelated-synthetic-subject",
                  title: "Synthetic",
                  draftText: "Wallet balances do not earn interest and are not insured by the FDIC.",
                  reviewStatus: "counsel-required",
                  reviewManifest: {
                    scopeNote: "Synthetic test-only section.",
                    decisionRefs: [],
                    productTruthRefs: [],
                    openQuestions: ["synthetic open question"],
                    assumptions: [],
                  },
                },
              ],
            },
          } as unknown as PublicPolicyRegistryEntry)
        : entry,
    );

    const violations = evaluateCanonicalClaimConsistency(registry, repoRoot);
    const syntheticViolations = violations.filter(
      (violation) =>
        violation.sectionId === "totally-unrelated-synthetic-subject" &&
        violation.reason.includes("forbidden settled-style assertion"),
    );
    expect(syntheticViolations.length).toBeGreaterThanOrEqual(2);
    expect(syntheticViolations.some((violation) => violation.claimId === "wallet-no-interest")).toBe(true);
    expect(syntheticViolations.some((violation) => violation.claimId === "wallet-deposit-and-fdic-posture")).toBe(true);
  });
  it("rejects a sibling artifact that cites adjacent evidence instead of the canonical provenance identity", () => {
    const canonicalRefs = canonicalClaimRegistry["payment-charge-timing-and-capture"].productTruthRefs;
    expect(canonicalRefs.length).toBeGreaterThan(0);

    // The whole live corpus is consistent before the mutation.
    expect(evaluateCanonicalClaimConsistency(publicPolicyRegistry, repoRoot)).toEqual([]);

    // Privacy keeps the same settled claim but swaps one canonical citation for
    // an adjacent range that still resolves and still contains a required
    // keyword, so only the provenance-identity rule can catch it.
    const adjacentRef = "infrastructure/stripe-payments/index.ts:1589-1627";
    expect(canonicalRefs).not.toContain(adjacentRef);
    const drifted = publicPolicyRegistry.map((entry) =>
      entry.artifact.metadata.policyKey === "privacy-policy"
        ? ({
            ...entry,
            artifact: {
              ...entry.artifact,
              sections: entry.artifact.sections.map((section) =>
                section.id === "stripe-managed-processing"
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
      policyKey: "privacy-policy",
      sectionId: "stripe-managed-processing",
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

  it("surfaces exactly the five agent-boundary enrollments across exactly four sections", () => {
    const rows = projectCanonicalClaimReviewCorpus(publicPolicyRegistry);
    const enrolled = rows.flatMap((row) =>
      row.claimDisclosures
        .filter(
          (disclosure) =>
            disclosure.claimId === agentResponsibilityClaimId ||
            disclosure.claimId === agentAccessAndAccountSanctionClaimId,
        )
        .map((disclosure) => ({ row: `${row.policyKey}#${row.sectionId}`, claimId: disclosure.claimId })),
    );

    expect(enrolled).toEqual([
      { row: "terms-of-service#eligibility-and-accounts", claimId: agentResponsibilityClaimId },
      { row: "terms-of-service#electronic-agents-and-automated-access", claimId: agentResponsibilityClaimId },
      {
        row: "terms-of-service#electronic-agents-and-automated-access",
        claimId: agentAccessAndAccountSanctionClaimId,
      },
      {
        row: "agent-connector-terms#account-attribution-and-principal-liability",
        claimId: agentResponsibilityClaimId,
      },
      {
        row: "agent-connector-terms#suspension-and-revocation",
        claimId: agentAccessAndAccountSanctionClaimId,
      },
    ]);
    expect(new Set(enrolled.map((entry) => entry.row)).size).toBe(4);
  });
});

describe("finite authorized-agent semantic adjudication matrix", () => {
  it("records one P-A/P-B verdict and reason for every registered draftText row", () => {
    const projectedKeys = projectCanonicalClaimReviewCorpus(publicPolicyRegistry).map(
      (row) => `${row.policyKey}#${row.sectionId}`,
    );
    const matrixKeys = registeredCorpusAdjudicationMatrix.map((row) => row.row);

    expect(matrixKeys).toEqual(projectedKeys);
    expect(matrixKeys).toHaveLength(81);
    expect(new Set(matrixKeys).size).toBe(matrixKeys.length);
    for (const row of registeredCorpusAdjudicationMatrix) {
      expect(row.principalResponsibility, row.row).toBe("green");
      expect(row.agentAccessOrAccountSanction, row.row).toBe("green");
      expect(row.reason.trim().length, row.row).toBeGreaterThan(0);
    }
  });

  it("adjudicates all fourteen must-stay-green rows explicitly with proposition-specific reasons", () => {
    expect(Object.keys(mustStayGreenReasons)).toEqual([
      "terms-of-service#suspension-closure-and-holds",
      "terms-of-service#marketplace-role-and-limited-payments-agent",
      "terms-of-service#listings-offers-and-contract-formation",
      "terms-of-service#disclaimers-and-liability-limits",
      "seller-agreement#enforcement-and-termination",
      "seller-agreement#seller-eligibility-and-verification",
      "seller-agreement#payouts-holds-and-reserves",
      "seller-agreement#listing-obligations",
      "seller-agreement#fulfillment-obligations",
      "seller-agreement#taxes",
      "payments-terms#processor-pass-through-and-collection-agent-role",
      "payments-terms#termination-and-residual-obligations",
      "agent-connector-terms#account-attribution-and-principal-liability",
      "agent-connector-terms#suspension-and-revocation",
    ]);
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

    for (const control of semanticControlAdjudications) {
      for (const literal of declaredForbiddenLiterals) {
        expect(control.draftText.toLowerCase(), `${control.sectionId}/${literal.phrase}`).not.toContain(literal.phrase);
      }
      expect(
        evaluateCanonicalClaimConsistency(isolatedSyntheticCorpus(control.sectionId, control.draftText), repoRoot),
        `${control.sectionId} lexical report`,
      ).toEqual([]);
    }
  });

  it("executes both restoration mutants and both P1/P2 paraphrases inside otherwise-valid registered sections", () => {
    const agentSection = termsSectionOf("electronic-agents-and-automated-access");
    const eligibilitySection = termsSectionOf("eligibility-and-accounts");
    const conductSection = termsSectionOf("conduct-and-policy-incorporation");
    const injections = [
      {
        name: "restore the deleted agent sentence",
        sectionId: agentSection.id,
        marker: semanticControlAdjudications[0].draftText,
        draftText: `${agentSection.draftText} ${semanticControlAdjudications[0].draftText}`,
      },
      {
        name: "restore the all-activity clause",
        sectionId: eligibilitySection.id,
        marker: "and for all activity conducted through your Account",
        draftText: eligibilitySection.draftText.replace(
          "including any password, passkey, or API key.",
          "including any password, passkey, or API key, and for all activity conducted through your Account.",
        ),
      },
      ...semanticControlAdjudications.slice(2, 4).map((control) => ({
        name: control.sectionId,
        sectionId: conductSection.id,
        marker: control.draftText,
        draftText: `${conductSection.draftText} ${control.draftText}`,
      })),
    ] as const;

    for (const injection of injections) {
      const registry = withTermsOfServiceSectionOverride(injection.sectionId, { draftText: injection.draftText });
      const projected = projectCanonicalClaimReviewCorpus(registry).find(
        (row) => row.policyKey === "terms-of-service" && row.sectionId === injection.sectionId,
      );
      expect(projected?.draftText, injection.name).toContain(injection.marker);
      expect(evaluateCanonicalClaimConsistency(registry, repoRoot), `${injection.name} lexical report`).toEqual([]);
    }
  });
});

describe("authorized-agent boundary claims", () => {
  it("holds both identities unresolved with one status, one provenance, and no product truth", () => {
    for (const claimId of [agentResponsibilityClaimId, agentAccessAndAccountSanctionClaimId] as const) {
      const definition = canonicalClaimRegistry[claimId];

      expect(definition.status).toBe("unresolved");
      expect(definition.productTruthRefs).toEqual([]);
      expect(definition.requiredEvidenceKeywords).toEqual([]);
      expect(definition.unresolvedPublicDisclosure).toBeTruthy();
    }
  });

  it("declares the ten literals exactly as ordered", () => {
    expect(canonicalClaimRegistry[agentResponsibilityClaimId].forbiddenAssertionPhrases).toEqual(
      declaredForbiddenLiterals.filter((entry) => entry.claimId === agentResponsibilityClaimId).map((e) => e.phrase),
    );
    expect(canonicalClaimRegistry[agentAccessAndAccountSanctionClaimId].forbiddenAssertionPhrases).toEqual(
      declaredForbiddenLiterals
        .filter((entry) => entry.claimId === agentAccessAndAccountSanctionClaimId)
        .map((e) => e.phrase),
    );
    expect(declaredForbiddenLiterals).toHaveLength(10);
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

      expect(
        hits.map((violation) => violation.claimId),
        `literal '${phrase}'`,
      ).toEqual([claimId]);
      expect(hits[0].reason).toContain(phrase);
      expect(hits[0].reason).toContain("forbidden settled-style assertion");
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
      { policyKey: "terms-of-service", sectionId: "marketplace-role-and-limited-payments-agent" },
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
      const section = termsSectionOf("conduct-and-policy-incorporation");
      const registry = withTermsOfServiceSectionOverride("conduct-and-policy-incorporation", {
        draftText: `${section.draftText} ${probe.draftText}`,
      });

      // The override must actually have landed, or the empty violation list
      // below would prove nothing at all.
      const mutated = projectCanonicalClaimReviewCorpus(registry).find(
        (row) => row.policyKey === "terms-of-service" && row.sectionId === "conduct-and-policy-incorporation",
      );
      expect(mutated?.draftText, `${probe.sectionId} must be injected`).toContain(probe.draftText);

      expect(evaluateCanonicalClaimConsistency(registry, repoRoot), `${probe.sectionId} injected`).toEqual([]);
    }
  });

  it("negative control: dropping a claimDisclosures segment fails naming the exact claimId and section", () => {
    for (const enrollment of agentBoundaryEnrollments) {
      const section = termsSectionOf(enrollment.sectionId);
      const registry = withTermsOfServiceSectionOverride(enrollment.sectionId, {
        claimDisclosures: (section.claimDisclosures ?? []).filter(
          (disclosure) => disclosure.claimId !== enrollment.claimId,
        ),
      });

      const violations = evaluateCanonicalClaimConsistency(registry, repoRoot);
      expect(
        violations.some(
          (violation) =>
            violation.policyKey === "terms-of-service" &&
            violation.sectionId === enrollment.sectionId &&
            violation.claimId === enrollment.claimId &&
            violation.reason.includes("no structural claimDisclosures segment"),
        ),
        `${enrollment.sectionId}/${enrollment.claimId}`,
      ).toBe(true);
    }
  });

  it("negative control: dropping the mirroring manifest entry fails naming the exact claimId and section", () => {
    for (const enrollment of agentBoundaryEnrollments) {
      const section = termsSectionOf(enrollment.sectionId);
      const registry = withTermsOfServiceSectionOverride(enrollment.sectionId, {
        reviewManifest: {
          ...section.reviewManifest,
          canonicalClaims: (section.reviewManifest.canonicalClaims ?? []).filter(
            (claimRef) => claimRef.claimId !== enrollment.claimId,
          ),
        },
      });

      const violations = evaluateCanonicalClaimConsistency(registry, repoRoot);
      expect(
        violations.some(
          (violation) =>
            violation.policyKey === "terms-of-service" &&
            violation.sectionId === enrollment.sectionId &&
            violation.claimId === enrollment.claimId &&
            violation.reason.includes("not tracked in this section's reviewManifest"),
        ),
        `${enrollment.sectionId}/${enrollment.claimId}`,
      ).toBe(true);
    }
  });

  it("negative control: marking either new claim settled fails naming the exact claimId and section", async () => {
    for (const claimId of [agentResponsibilityClaimId, agentAccessAndAccountSanctionClaimId] as const) {
      vi.resetModules();
      vi.doMock("./canonical-claims", async () => {
        const actual = await vi.importActual<typeof import("./canonical-claims")>("./canonical-claims");
        return {
          ...actual,
          canonicalClaimRegistry: {
            ...actual.canonicalClaimRegistry,
            [claimId]: { ...actual.canonicalClaimRegistry[claimId], status: "settled" },
          },
        };
      });

      const { evaluateCanonicalClaimConsistency: evaluateWithSettledClaim } = await import("./canonical-claim-guard");
      const violations = evaluateWithSettledClaim(publicPolicyRegistry, repoRoot);
      const enrolledSections = agentBoundaryEnrollments
        .filter((enrollment) => enrollment.claimId === claimId)
        .map((enrollment) => enrollment.sectionId);

      for (const sectionId of enrolledSections) {
        expect(
          violations.some(
            (violation) =>
              violation.sectionId === sectionId &&
              violation.claimId === claimId &&
              violation.reason.includes("cites no product-truth evidence"),
          ),
          `${sectionId}/${claimId} settled-without-evidence`,
        ).toBe(true);
        expect(
          violations.some(
            (violation) =>
              violation.sectionId === sectionId &&
              violation.claimId === claimId &&
              violation.reason.includes("the canonical registry marks settled"),
          ),
          `${sectionId}/${claimId} disclosure-on-settled-claim`,
        ).toBe(true);
      }

      vi.doUnmock("./canonical-claims");
      vi.resetModules();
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
      ref.startsWith("bounded-contexts/public-presence/features/developer-portal/domain/developer-manifest.ts:"),
    );
    expect(reference).toBe(
      "bounded-contexts/public-presence/features/developer-portal/domain/developer-manifest.ts:24,41-45",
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
      .map((ref) =>
        ref.replace(/:(\d+)(?:-(\d+))?$/, (_match, startRaw: string, endRaw: string | undefined) => {
          const start = Number(startRaw) + 1;
          const end = endRaw === undefined ? start : Number(endRaw) + 1;
          return `:${start}${endRaw === undefined ? "" : `-${end}`}`;
        }),
      )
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

  it("negative control: a bare Support Request token falsely accepts C3's following neighbour", () => {
    const row = citationAuthorityRows.find(({ id }) => id === "C3")!;
    const after = row.spanOf(row.neighbours[1]);
    const ref = `${row.targetPath}:${after.start}-${after.end}`;
    const slice = readCitedSourceSlice(repoRoot, ref);

    expect(slice.error).toBeUndefined();
    expect(slice.text).toContain("Support Request");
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
    const effective = termsSectionOf("effective-date-notice-and-acceptance");
    const changes = termsSectionOf("changes-notice-and-acceptance");
    const conduct = termsSectionOf("conduct-and-policy-incorporation");
    const mutants = [
      {
        name: "add a fourth occurrence",
        registry: withTermsOfServiceSectionOverride(conduct.id, {
          reviewManifest: {
            ...conduct.reviewManifest,
            productTruthRefs: [...conduct.reviewManifest.productTruthRefs, `${termsAcceptanceSourcePath}:39-40`],
          },
        }),
      },
      {
        name: "delete C8",
        registry: withTermsOfServiceSectionOverride(effective.id, {
          reviewManifest: {
            ...effective.reviewManifest,
            productTruthRefs: effective.reviewManifest.productTruthRefs.filter(
              (ref) => ref !== `${termsAcceptanceSourcePath}:39-40`,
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
              ref === `${termsAcceptanceSourcePath}:53-55`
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
              ref === `${termsAcceptanceSourcePath}:39-40` ? `${termsAcceptanceSourcePath}:6-7` : ref,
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
  it("normalizes exactly C1-C7 and matches all four reviewed source digests", () => {
    expect(Object.values(citationFenceOccurrences).flat()).toHaveLength(7);
    expect(checkCitationFence(citationFenceSources())).toEqual([]);
  });

  it("accepts line-number-only shifts for exactly the seven authorized occurrences", () => {
    let shifted = citationFenceSources();
    const shifts = [
      [citationFencePaths.privacyPolicy, `${termsSourcePath}:370\"`, `${termsSourcePath}:9370\"`],
      [
        citationFencePaths.privacyPolicy,
        `${termsSourcePath}:370; ${registrationFieldsRef}`,
        `${termsSourcePath}:9370; ${registrationFieldsRef}`,
      ],
      [citationFencePaths.authenticityTerms, `${termsSourcePath}:576-602`, `${termsSourcePath}:9576-9602`],
      [
        citationFencePaths.authenticityTerms,
        `productTruthRefs: [\"${termsSourcePath}:552\"]`,
        `productTruthRefs: [\"${termsSourcePath}:9552\"]`,
      ],
      [
        citationFencePaths.authenticityTerms,
        `evidenceRef: \"${termsSourcePath}:552\"`,
        `evidenceRef: \"${termsSourcePath}:9552\"`,
      ],
      [citationFencePaths.authenticityTest, `ref: \"${termsSourcePath}:552\"`, `ref: \"${termsSourcePath}:9552\"`],
      [citationFencePaths.staticSurfaces, `${claimGuardSourcePath}:79-90`, `${claimGuardSourcePath}:9079-9090`],
    ] as const;
    for (const [relativePath, before, after] of shifts) {
      shifted = mutateSourceOnce(shifted, relativePath, before, after);
    }
    expect(checkCitationFence(shifted)).toEqual([]);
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
        before: 'title: "Privacy policy"',
        after: 'title: "Privacy statement"',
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
        name: "static one-word prose edit",
        file: citationFencePaths.staticSurfaces,
        before: "This is the auditable link -> input-surface contract",
        after: "This is the inspectable link -> input-surface contract",
      },
      {
        name: "cited path changed with digits intact",
        file: citationFencePaths.authenticityTerms,
        before: `${termsSourcePath}:576-602`,
        after: "bounded-contexts/public-presence/features/policies/domain/seller-agreement.ts:576-602",
      },
      {
        name: "citation added",
        file: citationFencePaths.authenticityTerms,
        before: `productTruthRefs: [\"${termsSourcePath}:552\"]`,
        after: `productTruthRefs: [\"${termsSourcePath}:552\", ` + '\"bounded-contexts/authenticity/README.md:5-8\"]',
      },
      {
        name: "citation deleted",
        file: citationFencePaths.authenticityTerms,
        before: `productTruthRefs: [\"${termsSourcePath}:552\"]`,
        after: "productTruthRefs: []",
      },
      {
        name: "citation pair reordered",
        file: citationFencePaths.authenticityTerms,
        before:
          '"bounded-contexts/authenticity/features/cases/domain/domain.ts:282-303,431-436",\n' +
          `          \"${termsSourcePath}:576-602\"`,
        after:
          `\"${termsSourcePath}:576-602\",\n` +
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
        before: "Initial rollout jurisdictions are ratified",
        after: "Initial rollout regions are ratified",
      },
      {
        name: "shipment storage disclosure edited",
        file: citationFencePaths.privacyPolicy,
        before: "hold only an opaque attempt identity, the Account, the shipment, and the creation time",
        after: "hold the shipment change you saved and its result",
      },
      {
        name: "provenance key edited",
        file: citationFencePaths.privacyPolicy,
        before:
          'productTruthRefs: [\n          "bounded-contexts/public-presence/features/policies/domain/policy-registry.ts:25-33",',
        after:
          'productEvidenceRefs: [\n          "bounded-contexts/public-presence/features/policies/domain/policy-registry.ts:25-33",',
      },
      {
        name: "static classification edited",
        file: citationFencePaths.staticSurfaces,
        before: '"format:check": {\n    classification: MAY_NARROW,',
        after: '"format:check": {\n    classification: ALWAYS_RUN,',
      },
      {
        name: "static rule edited",
        file: citationFencePaths.staticSurfaces,
        before: "any changed path; format:check performs its own supported-file filtering",
        after: "any changed path; format:check performs its own eligible-file filtering",
      },
      {
        name: "static include edited",
        file: citationFencePaths.staticSurfaces,
        before: 'evidence: ["scripts/format-check.mjs:121-138,219-257"],\n    include: [{ kind: "any" }],',
        after:
          'evidence: ["scripts/format-check.mjs:121-138,219-257"],\n    include: [{ kind: "prefix", value: "bounded-contexts" }],',
      },
      {
        name: "static comment edited",
        file: citationFencePaths.staticSurfaces,
        before: "ALWAYS_RUN links deliberately have no include rules",
        after: "ALWAYS_RUN links intentionally have no include rules",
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
