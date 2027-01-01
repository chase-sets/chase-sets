import path from "node:path";
import { describe, expect, it } from "vitest";
import { readCitedSourceSlice } from "../integrations/privacy-product-truth-inventory.mjs";
import {
  evaluatePublicPolicyPublicationReadiness,
  isConsentActivatable,
  validatePublicPolicyArtifactStructure,
  type PublicPolicyArtifact,
} from "./policy-artifact";
import { paymentsTermsPolicyArtifact, requiredPaymentsTermsSubjectIds } from "./payments-terms";
import { publicPolicyRegistry } from "./policy-registry";

const repositoryRoot = path.resolve(import.meta.dirname, "../../../../..");

function approvedPaymentsTermsArtifact(): PublicPolicyArtifact {
  return {
    ...paymentsTermsPolicyArtifact,
    metadata: {
      ...paymentsTermsPolicyArtifact.metadata,
      publicationStatus: "published",
      effectiveAt: "2026-09-01T00:00:00.000Z",
      counselApprovalReference: "LEGAL-PAYMENTS-TERMS-TEST-2026-08-15",
      rolloutJurisdictionsOrProductLimits: ["Test-only reviewed launch scope."],
    },
    sections: paymentsTermsPolicyArtifact.sections.map((section) => ({
      ...section,
      reviewStatus: "counsel-approved" as const,
    })),
  };
}

// Every one of these is a claim #5688 must not make in operative copy: the
// selected Stripe service agreement type, exact agreement-selection fields,
// agreement-specific mechanics, the resolved Accounts v1/v2 posture, or a
// dashboard/loss/fee/requirements-allocation claim tied to that agreement.
const forbiddenAgreementSpecificPatterns: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  // "your balance must cover the full price first" is about postage, not an agreement; any other "full" still fails.
  { label: "'full' service agreement type", pattern: /(?<!\bmust cover the )\bfull\b/i },
  { label: "'recipient' service agreement type", pattern: /\brecipient\b/i },
  { label: "tos_acceptance field", pattern: /tos_acceptance/i },
  { label: "service_agreement field", pattern: /service_agreement/i },
  { label: "resolved Accounts v1/v2 posture", pattern: /accounts\s*v[12]/i },
  { label: "dashboard=none controller posture", pattern: /dashboard\s*[:=]?\s*none/i },
  { label: "losses-collector allocation", pattern: /loss(?:es)?[\s_-]*collector/i },
  { label: "fees-collector allocation", pattern: /fees?[\s_-]*collector/i },
  { label: "requirements-collector allocation", pattern: /requirements?[\s_-]*collector/i },
  { label: "transfers-only capability claim", pattern: /transfers[\s-]*only/i },
];

const numericSlaPattern = /\d+\s*(?:hour|day|business\s*day|minute)/i;

function collectRenderedSurfaces(artifact: PublicPolicyArtifact) {
  return [
    { path: "title", value: artifact.title },
    { path: "description", value: artifact.description },
    ...artifact.sections.flatMap((section) => [
      { path: `sections['${section.id}'].title`, value: section.title },
      { path: `sections['${section.id}'].draftText`, value: section.draftText },
    ]),
  ];
}

function paymentsSection(id: string) {
  const section = paymentsTermsPolicyArtifact.sections.find((candidate) => candidate.id === id);
  if (section === undefined) throw new Error(`Payments Terms has no section '${id}'`);
  return section;
}

describe("payments terms artifact", () => {
  it("says who holds sale money the same way in the Terms and here", () => {
    const sections = [
      ["payments-terms", "processor-pass-through-and-collection-agent-role"],
      ["terms-of-service", "wallet-and-payouts"],
      ["terms-of-service", "payments-and-limited-payments-agent"],
      ["seller-agreement", "fees-and-deductions"],
    ].map(
      ([policyKey, sectionId]) =>
        publicPolicyRegistry
          .find((entry) => entry.artifact.metadata.policyKey === policyKey)!
          .artifact.sections.find((candidate) => candidate.id === sectionId)!,
    );
    for (const { draftText, reviewManifest } of sections) {
      expect(draftText).not.toMatch(
        /(?:do|does) not (?:itself )?hold (?:the|your|this) money|held by Stripe for you|trust account/i,
      );
      expect(reviewManifest.productTruthRefs).toEqual(
        expect.arrayContaining([
          "infrastructure/stripe-payments/index.ts#platform-held-charge",
          "infrastructure/stripe-connect/index.ts#connected-account-transfer",
        ]),
      );
    }
    expect(sections[0]!.draftText).toContain(
      "It is not held in a separate account in your name, and we are not an escrow agent.",
    );
    expect(sections[1]!.draftText).toContain("not in a separate account in your name");
    expect(sections[0]!.reviewManifest.openQuestions.join(" ")).toMatch(/collection.agent.*counsel/i);
  });

  it("separates our hold, Stripe's hold and the time a payout takes", () => {
    const holds = paymentsSection("holds-freezes-and-offsets");
    expect(holds.draftText).toContain("**Our holds.** We may keep money from an order pending");
    expect(holds.draftText).toContain("**Stripe's holds.** Stripe may pause payouts");
    expect(holds.draftText).toContain("We do not control that decision.");
    const payouts = paymentsSection("payout-timing-and-clearance");
    expect(payouts.draftText).toContain("After we send a payout, Stripe and your bank control how long it takes.");
    expect(payouts.reviewManifest.productTruthRefs).toContain(
      "bounded-contexts/settlement/GLOSSARY.md#payout-release-hold",
    );
  });

  it("is structurally valid and registered under the canonical /payments-terms route", () => {
    expect(paymentsTermsPolicyArtifact.metadata.policyKey).toBe("payments-terms");
    expect(paymentsTermsPolicyArtifact.metadata.href).toBe("/payments-terms");
    expect(validatePublicPolicyArtifactStructure(paymentsTermsPolicyArtifact)).toEqual([]);
    expect(validatePublicPolicyArtifactStructure(approvedPaymentsTermsArtifact())).toEqual([]);
  });

  it("drafts non-empty generic copy for every required Scope subject", () => {
    const sectionsById = new Map(paymentsTermsPolicyArtifact.sections.map((section) => [section.id, section]));
    expect(sectionsById.size).toBe(requiredPaymentsTermsSubjectIds.length);

    for (const subjectId of requiredPaymentsTermsSubjectIds) {
      const section = sectionsById.get(subjectId);
      expect(section, `missing required subject '${subjectId}'`).toBeDefined();
      expect(section?.draftText.trim().length ?? 0).toBeGreaterThan(0);
    }
  });

  it("contains no forbidden agreement-specific claims in title, description, section titles, or draft text", () => {
    const surfaces = collectRenderedSurfaces(paymentsTermsPolicyArtifact);

    for (const surface of surfaces) {
      for (const forbidden of forbiddenAgreementSpecificPatterns) {
        expect(
          forbidden.pattern.test(surface.value),
          `${surface.path} must not assert ${forbidden.label}: "${surface.value}"`,
        ).toBe(false);
      }
    }
  });

  it("does not invent numeric timing, clearance, dispute, or verification SLAs", () => {
    const surfaces = collectRenderedSurfaces(paymentsTermsPolicyArtifact);

    for (const surface of surfaces) {
      expect(
        numericSlaPattern.test(surface.value),
        `${surface.path} must not invent a numeric SLA: "${surface.value}"`,
      ).toBe(false);
    }
  });

  it("does not let generic wording encode the #5924 agreement decision by referencing issue numbers in operative copy", () => {
    for (const section of paymentsTermsPolicyArtifact.sections) {
      expect(section.draftText).not.toMatch(/#\d+/);
    }
    expect(paymentsTermsPolicyArtifact.title).not.toMatch(/#\d+/);
    expect(paymentsTermsPolicyArtifact.description).not.toMatch(/#\d+/);
  });

  it("carries a conspicuous, non-placeholder open question and assumption linking #5924 and #5923", () => {
    const sectionsWithGateNote = paymentsTermsPolicyArtifact.sections.filter((section) =>
      section.reviewManifest.openQuestions.some((question) => question.includes("#5924") && question.includes("#5923")),
    );

    // Conspicuous means present on more than one section that the agreement
    // type materially affects (the collection-agent framing and payout
    // timing), not buried in a single easy-to-miss spot.
    expect(sectionsWithGateNote.length).toBeGreaterThanOrEqual(2);

    for (const section of sectionsWithGateNote) {
      const openQuestion = section.reviewManifest.openQuestions.find(
        (question) => question.includes("#5924") && question.includes("#5923"),
      );
      expect(openQuestion).toBeDefined();
      expect(openQuestion).toContain("manifest-only");
      expect(openQuestion).not.toMatch(/\bTODO\b|\bTBD\b/i);

      const assumption = section.reviewManifest.assumptions.find((candidate) =>
        candidate.assertion.includes("#5924/#5923"),
      );
      expect(assumption).toBeDefined();
      expect(assumption?.evidenceRef.length).toBeGreaterThan(0);

      // The gate note is manifest-only drafting metadata: it must never
      // appear inside the section's own operative public copy.
      expect(section.draftText).not.toContain("#5924");
      expect(section.draftText).not.toContain("#5923");
    }
  });

  it("cites real payment-session/capture source for charge timing, not the unrelated refund-proration helper (#6052 finding 1)", () => {
    const section = paymentsTermsPolicyArtifact.sections.find(
      (candidate) => candidate.id === "charge-timing-and-statement-descriptor",
    );
    const refs = section?.reviewManifest.productTruthRefs.join(" ") ?? "";
    expect(refs).not.toContain("runtime.ts:499-517");
    expect(refs).toContain("bounded-contexts/payments/features/payments/api/runtime.ts#payment-session-request");
  });

  it("distinguishes Order creation, payment requests and recorded capture without promising statement display", () => {
    const section = paymentsTermsPolicyArtifact.sections.find(
      (candidate) => candidate.id === "charge-timing-and-statement-descriptor",
    )!;
    expect(section.draftText).toContain("We record your order first and then ask for payment.");
    expect(section.draftText).toContain(
      "We have received a card or bank payment when Stripe confirms to us that it succeeded.",
    );
    expect(section.draftText).toContain("Until then we show the payment as not finished.");
    expect(section.draftText).toContain("Your bank decides how it appears on your statement.");
    const allClaims = [
      section.draftText,
      section.reviewManifest.scopeNote,
      ...section.reviewManifest.assumptions.map(({ assertion }) => assertion),
    ].join(" ");
    expect(allClaims).not.toMatch(
      /charges your selected payment method when you complete|immediately confirming|before the purchase is recorded|no repository evidence shows|statement will carry|Chase Sets does not control/i,
    );
    const ordersBeforePaymentRef =
      "bounded-contexts/checkout/features/sessions/api/route.ts#orders-created-before-payment-request";
    expect(section.reviewManifest.productTruthRefs).toContain(ordersBeforePaymentRef);
    const confirmSteps = readCitedSourceSlice(repositoryRoot, ordersBeforePaymentRef).text ?? "";
    const stepOffsets = [
      "createCheckoutOrdersThroughOrdering(",
      "await recordOrders(checkoutOrders);",
      "createCheckoutPaymentThroughPayments(",
      "services.recordPaymentStarted(",
    ].map((step) => confirmSteps.indexOf(step));
    expect(stepOffsets.every((offset) => offset >= 0)).toBe(true);
    expect(stepOffsets).toEqual([...stepOffsets].sort((left, right) => left - right));
    expect(section.reviewManifest.openQuestions.join(" ")).toMatch(/statement.*display/i);
    expect(section.reviewManifest.openQuestions.join(" ")).toMatch(/network.*control/i);
  });

  it("would pass readiness once every section is counsel-approved and the artifact is published", () => {
    const approved = approvedPaymentsTermsArtifact();
    const readiness = evaluatePublicPolicyPublicationReadiness(approved, requiredPaymentsTermsSubjectIds);
    expect(readiness.ready).toBe(true);
    expect(readiness.errors).toEqual([]);
    expect(isConsentActivatable(approved, requiredPaymentsTermsSubjectIds)).toBe(true);
  });

  it("keeps the balance ruling: added money first, back to its source, never paid out as earnings", () => {
    const { draftText, reviewManifest } = paymentsSection("wallet-balance");
    for (const sentence of [
      "We use added money before earnings.",
      "There is no payment fee on the part of an order that you pay from your balance.",
      "Added money that you have not spent goes back to the card or bank account it came from",
      "The payment fee on added money is not returned, except as section 10 of the Terms says.",
      "it is a record of what we owe each other and not a bank account, we do not insure it, and it earns no interest",
    ]) {
      expect(draftText).toContain(sentence);
    }
    // No refund window, rate or amount is invented here; the page shows them before the user confirms.
    expect(draftText.replace(/[Ss]ection \d+ of the Terms/g, "")).not.toMatch(/\d|unlimited/i);
    expect(reviewManifest.decisionRefs).toEqual([7807, 7808, 5678, 9039, 4388]);
    expect(reviewManifest.canonicalClaims).toEqual([
      { claimId: "wallet-no-interest", productTruthRefs: [] },
      { claimId: "wallet-deposit-and-fdic-posture", productTruthRefs: [] },
    ]);
    expect(reviewManifest.productTruthRefs).toEqual(
      expect.arrayContaining([
        "bounded-contexts/payments/features/wallet-funding/api/runtime.ts#release-failed-operation",
        "bounded-contexts/payments/features/wallet-funding/api/runtime.ts#credit-after-failed-refund",
        "bounded-contexts/settlement/features/wallets/domain/domain.ts#prepaid-refund-failure",
      ]),
    );
    const questions = reviewManifest.openQuestions.join(" ");
    expect(questions).toContain("Adding money takes cards by default; US bank debits need a policy change");
    expect(questions).toContain("is not predicted");
    expect(questions).toMatch(/fee.*adequately disclosed/);
  });

  it("does not read the United States rollout as a check on where an account holder lives", () => {
    const { draftText, reviewManifest } = paymentsSection("wallet-balance");
    expect(draftText).not.toMatch(/resident|United States|citizen/i);
    const rollout = reviewManifest.assumptions.filter(({ evidenceRef }) => evidenceRef.endsWith("/issues/9039"));
    expect(rollout).toHaveLength(1);
    expect(rollout[0]!.assertion).toContain("It is not an application-enforced eligibility predicate");
    expect(rollout[0]!.assertion).toContain("this interpretation is not counsel approval");
  });

  it("grounds recovery of reversed added money in the balance ruling, not the seller's chargeback clawback", () => {
    const { reviewManifest } = paymentsSection("wallet-balance");
    expect(reviewManifest.canonicalClaims!.map(({ claimId }) => claimId)).not.toContain(
      "payment-chargeback-recovery-mechanism",
    );
    expect(reviewManifest.assumptions).toContainEqual({
      assertion:
        "The #7807 product ruling requires recovery of the disputed funding amount plus the processor dispute fee after a lost funding dispute; this is not the seller-exposure Chargeback Clawback mechanism.",
      evidenceRef: "https://github.com/chase-sets/chase-sets/issues/7807#issuecomment-5625822930",
    });
  });

  it("sends a closing account's balance to the Terms, where it has to be empty first", () => {
    const { draftText, reviewManifest } = paymentsSection("termination-and-residual-obligations");
    expect(draftText).toContain("Sections 16 and 17 of the Terms explain what happens to your balance");
    const closing = publicPolicyRegistry[0]!.artifact.sections[16]!;
    expect(closing.id).toBe("closing-your-account");
    expect(closing.draftText).toContain(
      "We cannot close an account while its wallet holds or owes money or a payment is unfinished.",
    );
    expect(reviewManifest.productTruthRefs).toEqual([
      "bounded-contexts/identity/features/accounts/api/account-closure.ts#close-account",
      "bounded-contexts/settlement/features/wallets/read-model/closed-account-balances.ts#closed-account-prepaid-balance",
    ]);
  });

  it("takes the payout fee from the requested amount, shows it first and leaves the rate to the schedule", () => {
    const { draftText, reviewManifest } = paymentsSection("payout-timing-and-clearance");
    expect(draftText).toContain("We take it from the amount you ask for and show it before you confirm.");
    expect(draftText).toContain("is in the [fee schedule](https://chasesets.com/sales-fees)");
    expect(reviewManifest.decisionRefs).toEqual(expect.arrayContaining([7818, 7819]));
    expect(reviewManifest.productTruthRefs).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "bounded-contexts/settlement/features/payouts/domain/payout-policy.ts (settlement.payout-fee",
        ),
        expect.stringMatching(
          /^bounded-contexts\/settlement\/features\/payouts\/api\/payout-request-lifecycle\.ts#payout-and-fee-debits \(.*posting/,
        ),
        expect.stringContaining("bounded-contexts/settlement/features/payouts/ui/payout-request-panel.tsx"),
      ]),
    );
    expect(
      reviewManifest.openQuestions.some(
        (question) => /deducted from the requested amount/i.test(question) && /sufficient disclosure/i.test(question),
      ),
    ).toBe(true);
  });
});
