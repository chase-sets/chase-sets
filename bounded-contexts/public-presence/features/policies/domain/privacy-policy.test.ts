import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  collectPrivacyProductTruthInventory,
  readCitedSourceSlice,
} from "../integrations/privacy-product-truth-inventory.mjs";
import { evaluateCanonicalClaimConsistency } from "./canonical-claim-guard";
import {
  evaluatePublicPolicyPublicationReadiness,
  isConsentActivatable,
  validatePublicPolicyArtifactStructure,
  type PublicPolicyArtifact,
} from "./policy-artifact";
import { type PublicPolicyRegistryEntry } from "./policy-registry";
import {
  evaluatePrivacyProductTruthBindings,
  evaluatePrivacyReservedCharacterizations,
  privacyExternalClientPackageClassifications,
  privacyFactFamilies,
  privacyNoticeBoundaries,
  privacyPilotEvidencedFacts,
  privacyProductTruthBindings,
  type PrivacyPilotEvidencedFact,
  type PrivacyProductTruthBinding,
} from "./privacy-policy-product-truth";
import { privacyPolicyArtifact, requiredPrivacyPolicySubjectIds } from "./privacy-policy";
import { agentConnectorTermsPolicyArtifact } from "./agent-connector-terms";
import { termsOfServicePolicyArtifact } from "./terms-of-service";

const domainDirectory = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(domainDirectory, "../../../../..");
const LONG_DERIVATION_MS = 120_000;

const inventory = collectPrivacyProductTruthInventory({
  repoRoot,
  externalPackageClassifications: privacyExternalClientPackageClassifications,
});

const readCitedSource = (ref: string) => readCitedSourceSlice(repoRoot, ref);

function evaluate(
  artifact: PublicPolicyArtifact = privacyPolicyArtifact,
  bindings: readonly PrivacyProductTruthBinding[] = privacyProductTruthBindings,
  pilotEvidencedFacts: readonly PrivacyPilotEvidencedFact[] = privacyPilotEvidencedFacts,
): readonly string[] {
  return evaluatePrivacyProductTruthBindings({ inventory, artifact, bindings, pilotEvidencedFacts, readCitedSource });
}

function withPilotEvidence(
  factId: string,
  mutate: (fact: PrivacyPilotEvidencedFact) => PrivacyPilotEvidencedFact,
): readonly PrivacyPilotEvidencedFact[] {
  expect(
    privacyPilotEvidencedFacts.some((fact) => fact.factId === factId),
    factId,
  ).toBe(true);
  return privacyPilotEvidencedFacts.map((fact) => (fact.factId === factId ? mutate(fact) : fact));
}

function sectionText(artifact: PublicPolicyArtifact, sectionId: string): string {
  return artifact.sections.find((section) => section.id === sectionId)?.draftText ?? "";
}

function withSection(
  sectionId: string,
  mutate: (draftText: string) => string,
  artifact: PublicPolicyArtifact = privacyPolicyArtifact,
): PublicPolicyArtifact {
  const before = sectionText(artifact, sectionId);
  const after = mutate(before);
  expect(after, `mutation of '${sectionId}' changed nothing`).not.toBe(before);
  return {
    ...artifact,
    sections: artifact.sections.map((section) =>
      section.id === sectionId ? { ...section, draftText: after } : section,
    ),
  };
}

/** A control is only valid when the candidate is green, the mutant is red, and
 *  the mutant is red for its own named reason and nothing else. */
function expectSoleViolation(violations: readonly string[], matcher: RegExp | string) {
  expect(violations).toHaveLength(1);
  expect(violations[0]).toMatch(matcher);
}

describe("Privacy Policy candidate", () => {
  it("is the complete fourteen-section text with a valid closed-schema structure", () => {
    expect(privacyPolicyArtifact.sections.map((section) => section.id)).toEqual([...requiredPrivacyPolicySubjectIds]);
    expect(requiredPrivacyPolicySubjectIds).toHaveLength(14);
    expect(validatePublicPolicyArtifactStructure(privacyPolicyArtifact)).toEqual([]);
    for (const section of privacyPolicyArtifact.sections) {
      expect(section.reviewStatus, section.id).toBe("owner-approved");
      expect(section.draftText.trim().length, section.id).toBeGreaterThan(0);
      expect(section.reviewManifest.scopeNote.trim().length, section.id).toBeGreaterThan(0);
    }
  });

  it("is approved by the owner, not in effect, and cannot collect consent", () => {
    expect(privacyPolicyArtifact.metadata).toMatchObject({
      version: "v2",
      publicationStatus: "approved-not-in-effect",
      effectiveAt: null,
      counselApprovalReference: null,
      ownerApprovalReference: "todd-ruling-4388-6115402920",
      rolloutJurisdictionsOrProductLimits: ["Orders shipped within the United States, before general availability."],
    });
    expect(evaluatePublicPolicyPublicationReadiness(privacyPolicyArtifact, requiredPrivacyPolicySubjectIds)).toEqual({
      ready: false,
      errors: [
        "Privacy Policy publication status must be published.",
        "Privacy Policy publication requires an effective ISO timestamp.",
      ],
    });
    expect(isConsentActivatable(privacyPolicyArtifact, requiredPrivacyPolicySubjectIds)).toBe(false);
  });

  it("is non-ready for blank, whitespace-only, and missing required operative copy", () => {
    for (const draftText of ["", "   \n\t "]) {
      const blank = withSection("retention", () => draftText);
      expect(evaluatePublicPolicyPublicationReadiness(blank, requiredPrivacyPolicySubjectIds).ready).toBe(false);
      expect(isConsentActivatable(blank, requiredPrivacyPolicySubjectIds)).toBe(false);
    }
    const missingSubject: PublicPolicyArtifact = {
      ...privacyPolicyArtifact,
      sections: privacyPolicyArtifact.sections.filter((section) => section.id !== "retention"),
    };
    expect(evaluatePublicPolicyPublicationReadiness(missingSubject, requiredPrivacyPolicySubjectIds).errors).toEqual(
      expect.arrayContaining(["Privacy Policy publication is missing required subject 'retention'."]),
    );
  });

  it("cites only product-truth references that resolve to real source lines", () => {
    for (const section of privacyPolicyArtifact.sections) {
      for (const reference of section.reviewManifest.productTruthRefs) {
        // Issue comment links also carry a '#'; only repository paths are cited source.
        const named = /^[^:]+#/.test(reference) || reference.startsWith("deployables/corten-pilot/");
        if (!named && !/:\d+(-\d+)?$/.test(reference)) continue;
        const slice = readCitedSourceSlice(repoRoot, reference);
        expect(slice.error, `${section.id} -> ${reference}`).toBeUndefined();
      }
    }
  });

  it("keeps every canonical claim consistent with the shared registry provenance identity", () => {
    const registry: readonly PublicPolicyRegistryEntry[] = [
      { artifact: privacyPolicyArtifact, requiredSubjectIds: requiredPrivacyPolicySubjectIds },
    ];
    expect(evaluateCanonicalClaimConsistency(registry, repoRoot)).toEqual([]);
  });

  it("says what Stripe collects and that we keep no full numbers or identity documents", () => {
    expect(privacyPolicyArtifact.description).toContain("Stripe collects your card, bank and identity-check details.");
    expect(privacyPolicyArtifact.description).toContain(
      "We do not store full card or bank account numbers, tax identification numbers or identity documents.",
    );
    expect(sectionText(privacyPolicyArtifact, "recipients-and-disclosures")).toContain(
      "| Stripe | To take payments, check sellers' identity, send payouts, prevent fraud and prepare tax forms.",
    );
    // When a charge is captured is the Payments Terms' subject; this notice must not state its own version.
    const text = privacyPolicyArtifact.sections.map(({ draftText }) => draftText).join("\n");
    expect(text).not.toMatch(
      /charges? your (?:selected )?(?:card|payment method)|immediately confirm|statement will carry/i,
    );
  });

  it("carries one classification binding per derived or pilot-evidenced fact, with closed families and boundaries", () => {
    expect(evaluate()).toEqual([]);
    expect(privacyProductTruthBindings).toHaveLength(inventory.facts.length + privacyPilotEvidencedFacts.length);
    for (const binding of privacyProductTruthBindings) {
      expect(privacyNoticeBoundaries, binding.factId).toContain(binding.classification.noticeBoundary);
      expect(privacyFactFamilies, binding.factId).toContain(binding.classification.factFamily);
      expect(binding.factualSummary.trim().length, binding.factId).toBeGreaterThan(0);
    }
    expect(new Set(privacyProductTruthBindings.map((binding) => binding.factId)).size).toBe(
      privacyProductTruthBindings.length,
    );
  });

  it("lists exactly the facts the Corten marketplace and admin and the eBay and TCGplayer connections now evidence", () => {
    expect(privacyPilotEvidencedFacts.map((fact) => fact.factId).sort()).toEqual([
      "cache-storage-admin-pwa",
      "cache-storage-marketplace-pwa",
      "cookie-corten-notice",
      "cookie-corten-zone",
      "ebay-listing-census",
      "ebay-location-creation",
      "ebay-order-lines",
      "ebay-order-shipped",
      "ebay-order-shipping",
      "provider-loader-connect-js-notification-banner",
      "provider-loader-connect-js-payout-setup-page",
      "provider-loader-stripe-js-confirmation-card",
      "provider-loader-stripe-js-deferred-payment",
      "provider-loader-stripe-js-setup-card",
      "tcgplayer-order-shipping",
      "web-storage-corten-notice",
      "web-storage-recent-searches",
      "web-storage-registration-method",
      "web-storage-shipment-recovery",
    ]);
    for (const fact of privacyPilotEvidencedFacts) {
      for (const { ref, token } of fact.evidence) {
        expect(ref, fact.factId).toMatch(
          fact.factId.startsWith("ebay-")
            ? /^bounded-contexts\/(?:channels\/features\/ebay-(?:connection|orders)|fulfillment\/features\/channel-fulfillment)\//
            : fact.factId.startsWith("tcgplayer-")
              ? /^bounded-contexts\/(?:channels\/features\/(?:account-closure|tcgplayer-orders|order-fulfillment-observations|connector-(?:client|feed))|fulfillment\/features\/channel-fulfillment)\//
              : /^deployables\/corten-pilot\//,
        );
        const slice = readCitedSourceSlice(repoRoot, ref);
        expect(slice.error, `${fact.factId} -> ${ref}`).toBeUndefined();
        expect(slice.text, `${fact.factId} -> ${ref}`).toContain(token);
      }
    }
  });

  it("reserves the 'service provider' characterization for the N6 counsel question", () => {
    expect(evaluatePrivacyReservedCharacterizations(privacyPolicyArtifact)).toEqual([]);
    const reintroduced = withSection("recipients-and-disclosures", (text) =>
      text.replace("| Postage provider and carriers |", "| Our service providers |"),
    );
    expect(evaluatePrivacyReservedCharacterizations(reintroduced)).toEqual([
      "Privacy section 'recipients-and-disclosures' uses the reserved characterization 'service provider' in operative copy; the N6 counsel question owns whether any provider is a 'service provider', 'contractor', 'processor', or an independent business.",
    ]);
    for (const text of ["Our service providers help us.", "Our **service** [providers](https://chasesets.com/help)."]) {
      for (const [mutant, place] of [
        [withSection("security", (body) => `${body} ${text}`), "section 'security'"],
        [
          { ...privacyPolicyArtifact, description: `${privacyPolicyArtifact.description}\n\n${text}` },
          "the description",
        ],
        [{ ...privacyPolicyArtifact, title: `${privacyPolicyArtifact.title}: ${text}` }, "the title"],
      ] as const) {
        expect(evaluatePrivacyReservedCharacterizations(mutant), text).toEqual([
          expect.stringContaining(`Privacy ${place} uses the reserved characterization 'service provider'`),
        ]);
      }
    }
    const droppedQuestion: PublicPolicyArtifact = {
      ...privacyPolicyArtifact,
      sections: privacyPolicyArtifact.sections.map((section) =>
        section.id === "recipients-and-disclosures"
          ? {
              ...section,
              reviewManifest: {
                ...section.reviewManifest,
                openQuestions: section.reviewManifest.openQuestions.filter(
                  (question) => !question.toLowerCase().includes("service provider"),
                ),
              },
            }
          : section,
      ),
    };
    expect(evaluatePrivacyReservedCharacterizations(droppedQuestion)).toEqual([
      "Privacy section 'recipients-and-disclosures' no longer carries the counsel question that reserves 'service provider'.",
    ]);
  });

  it("makes no closed-count claim about cookies and names no stored key", () => {
    const cookies = sectionText(privacyPolicyArtifact, "cookies-and-analytics");
    expect(cookies).not.toMatch(
      /\b(?:ten|eleven|twelve|five|six|\d+)\s+(?:first-party\s+)?cookies\b|\bthese are the only\b|\bthe complete list of cookies\b/i,
    );
    // The bindings tie these plain words to the real names, which stay in the review record.
    expect(cookies).not.toMatch(/chase_sets_|chase-sets:|corten|mutation\/v1/i);
  });

  it("makes no claim about laws that counsel still has to answer", () => {
    const text = privacyPolicyArtifact.sections.map(({ draftText }) => draftText).join("\n");
    expect(text).not.toMatch(/\b(?:CCPA|CPRA|ADMT|COPPA|GDPR)\b|strictly necessary|exempt from consent/i);
    for (const [id, question] of [
      ["gpc-and-sale-share", "constitutes a 'sale' or 'sharing'"],
      ["automated-decisionmaking-technology", "ADMT applicability to Chase Sets"],
      ["children", "COPPA applicability conclusion"],
      ["state-supplements", "need state-specific supplements"],
      ["privacy-rights-and-requests", "Which rights apply in which launch states"],
    ] as const) {
      expect(privacySection(privacyPolicyArtifact, id).reviewManifest.openQuestions.join(" "), id).toContain(question);
    }
  });

  it("says only that Stripe's scripts load and may store something", () => {
    for (const section of privacyPolicyArtifact.sections) {
      expect(section.draftText, section.id).not.toMatch(/\b(?:__stripe_mid|__stripe_sid|machine identifier cookie)\b/i);
    }
    expect(sectionText(privacyPolicyArtifact, "cookies-and-analytics")).toContain(
      "Pages for payments and payout setup load scripts from Stripe, which may use its own storage",
    );
  });
});

describe(
  "Privacy Policy one-variable controls",
  () => {
    it("removing the chosen sign-up method key reds only its pilot-evidenced Web Storage disclosure", () => {
      const mutant = withSection("cookies-and-analytics", (text) => text.replace("a chosen sign-up method, ", ""));
      expectSoleViolation(
        evaluate(mutant),
        /does not disclose 'chase-sets:registration-chosen' as 'a chosen sign-up method' required by binding 'web-storage-registration-method'\./,
      );
    });

    it("control 1: removing exactly chase_sets_anonymous_cart reds only that cookie binding", () => {
      const mutant = withSection("cookies-and-analytics", (text) =>
        text.replace("Your cart, sell list", "Your sell list"),
      );
      expectSoleViolation(
        evaluate(mutant),
        /Privacy section 'cookies-and-analytics' does not disclose 'chase_sets_anonymous_cart' as 'Your cart' required by binding 'cookie-anonymous-cart'\./,
      );
    });

    it("control 2: removing exactly the corten-zone cookie reds only that pilot-evidenced cookie binding", () => {
      const mutant = withSection("cookies-and-analytics", (text) =>
        text.replace(", and your time zone for up to a year", ""),
      );
      expectSoleViolation(
        evaluate(mutant),
        /does not disclose 'corten-zone' as 'your time zone for up to a year' required by binding 'cookie-corten-zone'\./,
      );
    });

    it("control 3: removing exactly Facebook from recipients reds only the Facebook recipient disclosure", () => {
      const mutant = withSection("recipients-and-disclosures", (text) =>
        text.replace("| Google or Facebook |", "| Google |"),
      );
      expectSoleViolation(
        evaluate(mutant),
        /Privacy section 'recipients-and-disclosures' does not disclose 'facebook' required by binding 'social-provider-facebook'\./,
      );
    });

    it("control 6: removing only the provider-injected disclosure keeps every cookie and Web Storage binding green", () => {
      const mutant = withSection("cookies-and-analytics", (text) =>
        text.replace("Pages for payments and payout setup load scripts from Stripe, which", "Stripe"),
      );

      // Six required route tokens across the five provider surfaces.
      const violations = evaluate(mutant);
      expect(violations).toHaveLength(6);
      for (const violation of violations) {
        expect(violation).toMatch(/required by binding 'provider-loader-/);
      }
      expect(new Set(violations.map((violation) => /binding '([^']+)'/.exec(violation)?.[1])).size).toBe(5);
      // Frozen families: no cookie, Web Storage, CacheStorage, or social-provider
      // binding turns red through this mutant.
      for (const family of ["cookie-", "web-storage-", "cache-storage-", "social-provider-"]) {
        expect(violations.filter((violation) => violation.includes(`binding '${family}`))).toEqual([]);
      }
    });

    it("control 8: removing only the marketplace CacheStorage classification reds only the CacheStorage fact", () => {
      const mutantBindings = privacyProductTruthBindings.filter(
        (binding) => binding.factId !== "cache-storage-marketplace-pwa",
      );
      expectSoleViolation(
        evaluate(privacyPolicyArtifact, mutantBindings),
        /pilot-evidenced fact 'cache-storage-marketplace-pwa' has no binding\./,
      );
    });

    it("operator-boundary control: an operator-only subject in operative copy fails for its own reason", () => {
      const mutant = withSection(
        "cookies-and-analytics",
        (text) =>
          `${text} Operators also keep review selections in catalog.primaryWorkbench.observationSelection. keys.`,
      );
      expectSoleViolation(
        evaluate(mutant),
        /operator-only subject 'catalog\.primaryWorkbench\.observationSelection\.\*' appears in the operative copy of section 'cookies-and-analytics'/,
      );
      // The opening text is operative too, and a mark inside the name does not hide it.
      for (const name of [
        "catalog.primaryWorkbench.observationSelection.",
        "catalog.**primaryWorkbench**.observationSelection.",
        "catalog.[primaryWorkbench](https://chasesets.com/help).observationSelection.",
      ]) {
        const sentence = `Operators also keep review selections in ${name} keys.`;
        expectSoleViolation(
          evaluate({ ...privacyPolicyArtifact, description: `${privacyPolicyArtifact.description}\n\n${sentence}` }),
          /operator-only subject 'catalog\.primaryWorkbench\.observationSelection\.\*' appears in the operative copy of the description/,
        );
        expectSoleViolation(
          evaluate({ ...privacyPolicyArtifact, title: `${privacyPolicyArtifact.title}: ${sentence}` }),
          /appears in the operative copy of the title/,
        );
        expectSoleViolation(
          evaluate(withSection("cookies-and-analytics", (text) => `${text} ${sentence}`)),
          /appears in the operative copy of section 'cookies-and-analytics'/,
        );
      }
    });

    it("operator-visibility control: dropping the N9 counsel question hides an operator-only subject", () => {
      const mutant: PublicPolicyArtifact = {
        ...privacyPolicyArtifact,
        sections: privacyPolicyArtifact.sections.map((section) =>
          section.id === "cookies-and-analytics"
            ? {
                ...section,
                reviewManifest: {
                  ...section.reviewManifest,
                  openQuestions: section.reviewManifest.openQuestions.filter(
                    (question) => !question.includes("catalog.primaryWorkbench.observationSelection."),
                  ),
                },
              }
            : section,
        ),
      };
      const violations = evaluate(mutant);
      expect(violations).toHaveLength(2);
      expect(violations).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            "operator-only subject 'catalog.primaryWorkbench.observationSelection.*' is not counsel-visible",
          ),
          expect.stringContaining(
            "operator-only subject 'corten-pwa@deployables/corten-pilot/admin' is not counsel-visible",
          ),
        ]),
      );
    });

    it("hostedDomain control: omitting Google's hosted-domain mapping fails for its own reason", () => {
      const mutant = withSection("data-categories-and-sources", (text) =>
        text.replace(" and, for Google, your workspace domain", ""),
      );
      expectSoleViolation(
        evaluate(mutant),
        /Privacy section 'data-categories-and-sources' does not disclose 'hostedDomain' as 'for Google, your workspace domain' required by binding 'social-provider-google'\./,
      );
    });

    it("wording control: a phrase for a token the section is not required to disclose is rejected", () => {
      const mutantBindings = privacyProductTruthBindings.map((binding) =>
        binding.factId === "cookie-anonymous-cart"
          ? {
              ...binding,
              disclosures: binding.disclosures.map((disclosure) => ({
                ...disclosure,
                wording: { ...disclosure.wording, chase_sets_cart_copy: "sell list" },
              })),
            }
          : binding,
      );
      expectSoleViolation(
        evaluate(privacyPolicyArtifact, mutantBindings),
        /binding 'cookie-anonymous-cart' gives wording for 'chase_sets_cart_copy', which section 'cookies-and-analytics' is not required to disclose\./,
      );
    });

    it("gives every cookie and stored item its own words, except two that serve one purpose", () => {
      const users = new Map<string, string[]>();
      for (const binding of privacyProductTruthBindings) {
        if (!/^(?:cookie|web-storage)-/.test(binding.factId)) continue;
        for (const { wording } of binding.disclosures) {
          for (const words of Object.values(wording ?? {}))
            users.set(words, [...(users.get(words) ?? []), binding.factId]);
        }
      }
      expect([...users.values()].filter((facts) => facts.length > 1)).toEqual([
        ["cookie-corten-notice", "web-storage-corten-notice"],
        ["web-storage-inventory-recovery", "web-storage-shipment-recovery"],
      ]);
    });

    it("gap controls: a fact the text leaves out keeps its counsel question, and goes once the text covers it", () => {
      expect(
        privacyProductTruthBindings.flatMap(({ factId, gaps }) =>
          (gaps ?? []).map(({ sectionId }) => `${factId}: ${sectionId}`),
        ),
      ).toEqual([
        "cookie-registration-consent: cookies-and-analytics",
        "ebay-location-creation: recipients-and-disclosures",
        "ebay-order-shipping: connected-marketplaces",
      ]);

      const signUpDisclosed = withSection("cookies-and-analytics", (text) => `${text} The terms you agreed to.`);
      expectSoleViolation(
        evaluate(signUpDisclosed),
        /binding 'cookie-registration-consent' says section 'cookies-and-analytics' leaves out .* require the disclosure instead\./,
      );

      const unasked = withPrivacySection("recipients-and-disclosures", (section) => ({
        ...section,
        reviewManifest: {
          ...section.reviewManifest,
          openQuestions: section.reviewManifest.openQuestions.filter(
            (question) => !question.startsWith("Not disclosed"),
          ),
        },
      }));
      expectSoleViolation(
        evaluate(unasked),
        /asks no open question 'Not disclosed in the text \(eBay location\):' about a fact of binding 'ebay-location-creation'/,
      );
      const disclosed = withSection("connected-marketplaces", (text) => `${text} We keep a hash of the shipment.`);
      expectSoleViolation(
        evaluate(disclosed),
        /binding 'ebay-order-shipping' says section 'connected-marketplaces' leaves out .* require the disclosure instead\./,
      );
    });

    it("adjacent-ref control: swapping one evidence ref for a resolving adjacent range fails as stale evidence", () => {
      const cited = "bounded-contexts/checkout/support/request-support/guest-checkout.ts#cart-set";
      const { relativePath, start, end } = readCitedSourceSlice(repoRoot, cited);
      const adjacent = `${relativePath}:${start! - 7}-${end! - 7}`;
      expect(readCitedSourceSlice(repoRoot, adjacent).error).toBeUndefined();
      const mutantBindings = privacyProductTruthBindings.map((binding) =>
        binding.factId === "cookie-anonymous-cart"
          ? {
              ...binding,
              evidenceRefs: binding.evidenceRefs.map((ref) => (ref === cited ? adjacent : ref)),
            }
          : binding,
      );
      expectSoleViolation(
        evaluate(privacyPolicyArtifact, mutantBindings),
        /stale evidence on binding 'cookie-anonymous-cart'/,
      );
    });

    it("derived-ref controls: a named ref that resolves elsewhere, or not at all, fails its own binding", () => {
      const cited = "deployables/platform-api/src/main.ts#google-provider";
      const evaluateReading = (read: typeof readCitedSource) =>
        evaluatePrivacyProductTruthBindings({
          inventory,
          artifact: privacyPolicyArtifact,
          readCitedSource: (ref) => (ref === cited ? read(ref) : readCitedSource(ref)),
        });
      expectSoleViolation(
        evaluateReading((ref) => {
          const slice = readCitedSource(ref);
          return { ...slice, end: slice.end! + 1 };
        }),
        /stale evidence on binding 'social-provider-google'/,
      );
      expectSoleViolation(
        evaluateReading((ref) => ({ ref, error: "missing token" })),
        /derived evidence '.*#google-provider' for binding 'social-provider-google' does not resolve: missing token\./,
      );
    });

    it("entailment control: a disclosure token the evidence does not entail is rejected", () => {
      const mutantBindings = privacyProductTruthBindings.map((binding) =>
        binding.factId === "social-provider-facebook"
          ? {
              ...binding,
              disclosures: [{ sectionId: "data-categories-and-sources", requiredTokens: ["hostedDomain"] }],
            }
          : binding,
      );
      expectSoleViolation(
        evaluate(privacyPolicyArtifact, mutantBindings),
        /binding 'social-provider-facebook' requires disclosure token 'hostedDomain', which its derived evidence does not entail\./,
      );
    });

    it("pilot entailment control: a disclosure token the pilot's cited lines do not carry is rejected", () => {
      const mutantBindings = privacyProductTruthBindings.map((binding) =>
        binding.factId === "provider-loader-stripe-js-setup-card"
          ? {
              ...binding,
              disclosures: [{ sectionId: "cookies-and-analytics", requiredTokens: ["__stripe_mid"] }],
            }
          : binding,
      );
      expectSoleViolation(
        evaluate(privacyPolicyArtifact, mutantBindings),
        /binding 'provider-loader-stripe-js-setup-card' requires disclosure token '__stripe_mid', which its pilot evidence does not entail\./,
      );
    });

    it("pilot content control: a cited pilot line that no longer carries its token fails", () => {
      const mutant = withPilotEvidence("cache-storage-marketplace-pwa", (fact) => ({
        ...fact,
        evidence: fact.evidence.map((entry) =>
          entry.token === ".pwa(pwa())" ? { ...entry, token: ".pwa(retired_pwa())" } : entry,
        ),
      }));
      expectSoleViolation(
        evaluate(privacyPolicyArtifact, privacyProductTruthBindings, mutant),
        /pilot evidence 'deployables\/corten-pilot\/marketplace\/src\/app\.rs#register-pwa' for binding 'cache-storage-marketplace-pwa' no longer carries '\.pwa\(retired_pwa\(\)\)'\./,
      );
    });

    it("pilot moved-file control: a pilot ref to a file that is gone fails, and so does the stale binding", () => {
      const moved = "deployables/corten-pilot/marketplace/src/views/payment_setup_retired.js:84";
      const mutantFacts = withPilotEvidence("provider-loader-stripe-js-setup-card", (fact) => ({
        ...fact,
        evidence: fact.evidence.map((entry) =>
          entry.token === "await loadStripe()" ? { ...entry, ref: moved } : entry,
        ),
      }));
      const violations = evaluate(privacyPolicyArtifact, privacyProductTruthBindings, mutantFacts);
      expect(violations).toHaveLength(2);
      expect(violations).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /^pilot evidence '.*payment_setup_retired\.js:84' for binding 'provider-loader-stripe-js-setup-card' does not resolve/,
          ),
          expect.stringMatching(
            /^stale evidence on binding 'provider-loader-stripe-js-setup-card': .* but its pilot evidence lists/,
          ),
        ]),
      );
    });

    it("requires every Corten appearance writer as well as the derived Identity cookie", () => {
      const binding = privacyProductTruthBindings.find((entry) => entry.factId === "cookie-color-mode")!;
      expect(binding.evidenceRefs).toHaveLength(6);
      for (const removed of binding.evidenceRefs) {
        const bindings = privacyProductTruthBindings.map((entry) =>
          entry === binding ? { ...entry, evidenceRefs: entry.evidenceRefs.filter((ref) => ref !== removed) } : entry,
        );
        expectSoleViolation(evaluate(privacyPolicyArtifact, bindings), /stale evidence on binding 'cookie-color-mode'/);
        if (removed.startsWith("deployables/corten-pilot/")) {
          const result = evaluatePrivacyProductTruthBindings({
            inventory,
            artifact: privacyPolicyArtifact,
            readCitedSource: (ref) => (ref === removed ? { text: "writer removed" } : readCitedSource(ref)),
          });
          expectSoleViolation(result, /for binding 'cookie-color-mode' no longer carries/);
        }
      }
    });

    it("evaluation fails closed for every binding without a cited-source reader", () => {
      const violations = evaluatePrivacyProductTruthBindings({ inventory, artifact: privacyPolicyArtifact });
      expect(violations).toHaveLength(privacyProductTruthBindings.length);
      for (const violation of violations)
        expect(violation).toMatch(/cannot be checked without a cited-source reader\./);
    });

    it("pilot re-derivation control: a pilot-evidenced fact the inventory derives again must leave the list", () => {
      const setup = privacyProductTruthBindings.find(
        (binding) => binding.factId === "provider-loader-stripe-js-setup-card",
      )!;
      const violations = evaluatePrivacyProductTruthBindings({
        inventory: {
          ...inventory,
          facts: [
            ...inventory.facts,
            {
              factFamily: setup.classification.factFamily,
              subject: setup.inventorySubject,
              evidenceRefs: setup.evidenceRefs,
              detail: { consumerRoutes: ["/account/payment-methods"] },
            },
          ],
        },
        artifact: privacyPolicyArtifact,
        readCitedSource,
      });
      expectSoleViolation(
        violations,
        /pilot-evidenced binding 'provider-loader-stripe-js-setup-card' is derived by the inventory again/,
      );
    });

    it("classification controls: duplicate, multiply classified, orphan, and unknown-family bindings all fail", () => {
      const duplicate = evaluate(privacyPolicyArtifact, [
        ...privacyProductTruthBindings,
        privacyProductTruthBindings[0],
      ]);
      expect(duplicate).toEqual([`duplicate binding factId '${privacyProductTruthBindings[0].factId}'.`]);

      const orphan = evaluate(privacyPolicyArtifact, [
        ...privacyProductTruthBindings,
        {
          factId: "cookie-not-shipped",
          classification: { noticeBoundary: "consumer-notice", factFamily: "first-party-cookie" },
          inventorySubject: "chase_sets_never_shipped",
          evidenceRefs: ["bounded-contexts/auth/support/request-support/cookies.ts:1"],
          factualSummary: "A cookie the inventory does not derive.",
          disclosures: [{ sectionId: "cookies-and-analytics", requiredTokens: ["chase_sets_never_shipped"] }],
        },
      ]);
      expectSoleViolation(orphan, /orphan binding 'cookie-not-shipped'/);

      const unknownFamily = evaluate(privacyPolicyArtifact, [
        ...privacyProductTruthBindings,
        {
          ...privacyProductTruthBindings[0],
          factId: "unknown-family-binding",
          classification: {
            noticeBoundary: "consumer-notice",
            factFamily: "third-party-pixel" as never,
          },
        },
      ]);
      expectSoleViolation(unknownFamily, /declares unknown fact family 'third-party-pixel'\./);

      const unknownBoundary = evaluate(privacyPolicyArtifact, [
        ...privacyProductTruthBindings,
        {
          ...privacyProductTruthBindings[0],
          factId: "unknown-boundary-binding",
          classification: { noticeBoundary: "internal-only" as never, factFamily: "first-party-cookie" },
        },
      ]);
      expectSoleViolation(unknownBoundary, /declares unknown notice boundary 'internal-only'\./);

      const multiplyClassified = evaluate(privacyPolicyArtifact, [
        ...privacyProductTruthBindings.filter((binding) => binding.factId !== "cache-storage-admin-pwa"),
        {
          ...privacyProductTruthBindings.find((binding) => binding.factId === "cache-storage-admin-pwa")!,
          classification: { noticeBoundary: "consumer-notice", factFamily: "cache-storage" },
          disclosures: [{ sectionId: "cookies-and-analytics", requiredTokens: ["chase-sets-admin-pwa-v1"] }],
        },
        {
          ...privacyProductTruthBindings.find((binding) => binding.factId === "cache-storage-admin-pwa")!,
          factId: "cache-storage-admin-pwa-operator",
          classification: { noticeBoundary: "operator-only", factFamily: "cache-storage" },
        },
      ]);
      expect(multiplyClassified).toEqual(expect.arrayContaining([expect.stringContaining("is multiply classified")]));
    });

    it("an unresolved inventory makes every binding evaluation fail closed", () => {
      const violations = evaluatePrivacyProductTruthBindings({
        inventory: {
          ...inventory,
          indeterminate: [{ factFamily: "cache-storage", reason: "synthetic unresolved derivation" }],
        },
        artifact: privacyPolicyArtifact,
        readCitedSource,
      });
      expect(violations).toEqual([
        "unresolved product-truth derivation [cache-storage]: synthetic unresolved derivation",
      ]);
    });

    it("is publishable with the owner's approval before general availability or with counsel's, and with neither is not", () => {
      const published = (
        reviewStatus: "owner-approved" | "counsel-approved",
        references: Readonly<{ ownerApprovalReference?: string; counselApprovalReference: string | null }>,
      ): PublicPolicyArtifact => {
        const { ownerApprovalReference: _recorded, ...metadata } = privacyPolicyArtifact.metadata;
        return {
          ...privacyPolicyArtifact,
          metadata: {
            ...metadata,
            ...references,
            publicationStatus: "published",
            effectiveAt: "2026-09-01T00:00:00.000Z",
            rolloutJurisdictionsOrProductLimits: ["Test-only reviewed launch scope."],
          },
          sections: privacyPolicyArtifact.sections.map((section) => ({ ...section, reviewStatus })),
        };
      };
      const owner = "todd-ruling-4388-6115402920";
      const counsel = "LEGAL-PRIVACY-TEST-2026-08-15";
      for (const allowed of [
        published("owner-approved", { ownerApprovalReference: owner, counselApprovalReference: null }),
        published("counsel-approved", { counselApprovalReference: counsel }),
      ]) {
        expect(evaluatePublicPolicyPublicationReadiness(allowed, requiredPrivacyPolicySubjectIds)).toEqual({
          ready: true,
          errors: [],
        });
      }
      // Each kind of approval needs its own reference; the other kind's does not stand in for it.
      for (const refused of [
        published("owner-approved", { counselApprovalReference: null }),
        published("owner-approved", { counselApprovalReference: counsel }),
        published("counsel-approved", { ownerApprovalReference: owner, counselApprovalReference: null }),
      ]) {
        expect(evaluatePublicPolicyPublicationReadiness(refused, requiredPrivacyPolicySubjectIds).ready).toBe(false);
      }
      // The text that ships in this change is approved by the owner only.
      expect(privacyPolicyArtifact.metadata.publicationStatus).toBe("approved-not-in-effect");
      expect(isConsentActivatable(privacyPolicyArtifact, requiredPrivacyPolicySubjectIds)).toBe(false);
    });
  },
  LONG_DERIVATION_MS,
);

type PrivacySection = PublicPolicyArtifact["sections"][number];

function privacySection(artifact: PublicPolicyArtifact, sectionId: string): PrivacySection {
  const section = artifact.sections.find(({ id }) => id === sectionId);
  if (section === undefined) throw new Error(`missing Privacy section '${sectionId}'`);
  return section;
}

function withPrivacySection(sectionId: string, change: (section: PrivacySection) => PrivacySection) {
  return {
    ...privacyPolicyArtifact,
    sections: privacyPolicyArtifact.sections.map((section) => (section.id === sectionId ? change(section) : section)),
  };
}

const connectorGlossaryRef = "bounded-contexts/channels/GLOSSARY.md:21-32";

function connectorPairingErrors(artifact: PublicPolicyArtifact): readonly string[] {
  const questions = privacySection(artifact, "connected-marketplaces").reviewManifest.openQuestions.filter((question) =>
    question.includes("Connector Pairing"),
  );
  if (questions.length !== 1) return [`expected one Connector Pairing question, found ${questions.length}`];
  return [
    `Channels ships Connector Pairing (${connectorGlossaryRef})`,
    "one-use code to bind a Connector to one Channel Connection",
    "is a counsel question",
  ].flatMap((fragment) => (questions[0]!.includes(fragment) ? [] : [`question lacks '${fragment}'`]));
}

describe("Privacy reconciliation with ratified decisions and sibling artifacts", () => {
  it("carries the ratified rollout scope as the limit of the owner's approval", () => {
    expect(privacyPolicyArtifact.metadata.rolloutJurisdictionsOrProductLimits).toEqual(
      termsOfServicePolicyArtifact.metadata.rolloutJurisdictionsOrProductLimits,
    );
    const supplements = privacySection(privacyPolicyArtifact, "state-supplements");
    expect(supplements.reviewManifest.decisionRefs).toContain(5678);
    expect(supplements.reviewManifest.openQuestions.join(" ")).toContain(
      "#5678 rollout jurisdictions (US, all 50 states + DC)",
    );
    expect(supplements.draftText).toContain("**All states.** Section 8 applies to you in every state");
  });

  it("gives the ratified privacy address wherever it says how to ask, with the operator's authority", () => {
    for (const id of ["privacy-rights-and-requests", "contact"]) {
      const section = privacySection(privacyPolicyArtifact, id);
      expect(section.draftText).toContain("legal@chasesets.com");
      expect(section.draftText).toContain("Chase Sets Limited, PO Box 164, Maize, KS 67101-0164");
      expect(section.reviewManifest.decisionRefs).toEqual(expect.arrayContaining([5677, 8668, 10299]));
      expect(section.reviewManifest.productTruthRefs).toEqual(
        expect.arrayContaining([
          "https://github.com/chase-sets/chase-sets/issues/8668#issuecomment-6043970242",
          "https://github.com/chase-sets/chase-sets/issues/10299#issuecomment-6883088071",
        ]),
      );
    }
  });

  it("keeps one Connector Pairing question, on the same glossary entry as the Agent Connector Terms", () => {
    expect(connectorPairingErrors(privacyPolicyArtifact)).toEqual([]);
    const glossary = readCitedSourceSlice(repoRoot, connectorGlossaryRef);
    expect(glossary.error).toBeUndefined();
    expect(glossary.text).toContain("## Connector Pairing");
    const agentQuestion = agentConnectorTermsPolicyArtifact.sections
      .flatMap(({ reviewManifest }) => reviewManifest.openQuestions)
      .find((question) => question.includes("Connector Pairing"));
    expect(agentQuestion).toContain(`(${connectorGlossaryRef})`);

    const omitted = withPrivacySection("connected-marketplaces", (section) => ({
      ...section,
      reviewManifest: {
        ...section.reviewManifest,
        openQuestions: section.reviewManifest.openQuestions.filter(
          (question) => !question.includes("Connector Pairing"),
        ),
      },
    }));
    expect(connectorPairingErrors(omitted)).toEqual(["expected one Connector Pairing question, found 0"]);
  });
});
