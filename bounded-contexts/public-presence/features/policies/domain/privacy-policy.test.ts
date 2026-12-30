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
import { sellerAgreementPolicyArtifact } from "./seller-agreement";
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
  it("is the complete twelve-subject counsel candidate with a valid closed-schema structure", () => {
    expect(privacyPolicyArtifact.sections.map((section) => section.id)).toEqual([...requiredPrivacyPolicySubjectIds]);
    expect(requiredPrivacyPolicySubjectIds).toHaveLength(12);
    expect(validatePublicPolicyArtifactStructure(privacyPolicyArtifact)).toEqual([]);
    for (const section of privacyPolicyArtifact.sections) {
      expect(section.reviewStatus, section.id).toBe("counsel-required");
      expect(section.draftText.trim().length, section.id).toBeGreaterThan(0);
      expect(section.reviewManifest.scopeNote.trim().length, section.id).toBeGreaterThan(0);
    }
  });

  it("stays fail-closed: counsel-review-required, no effective date, no approval reference, no rollout scope", () => {
    expect(privacyPolicyArtifact.metadata).toMatchObject({
      publicationStatus: "counsel-review-required",
      effectiveAt: null,
      counselApprovalReference: null,
      rolloutJurisdictionsOrProductLimits: [],
    });
    const readiness = evaluatePublicPolicyPublicationReadiness(privacyPolicyArtifact, requiredPrivacyPolicySubjectIds);
    expect(readiness.ready).toBe(false);
    expect(readiness.errors).toEqual(
      expect.arrayContaining([
        "Privacy Policy publication status must be published.",
        "Privacy Policy publication requires an effective ISO timestamp.",
        "Privacy Policy publication requires a non-placeholder counsel approval reference.",
        "Privacy Policy publication requires at least one reviewed rollout jurisdiction or product limit.",
      ]),
    );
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
      for (const reference of section.reviewManifest.productTruthRefs.flatMap((ref) =>
        ref.split(";").map((part) => part.trim()),
      )) {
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

  it("separates payment requests and capture evidence from platform-held strategy and payout onboarding", () => {
    const section = privacyPolicyArtifact.sections.find(({ id }) => id === "stripe-managed-processing")!;
    expect(section.draftText).toContain("requests payment through Stripe");
    expect(section.draftText).toContain("authorization is distinct from capture");
    expect(section.draftText).toContain("webhook or reconciliation");
    expect(section.draftText).not.toMatch(
      /charges your selected payment method as part of completing|immediately confirm|statement will carry/i,
    );
    const [capture, strategy, onboarding] = section.reviewManifest.assumptions;
    expect(capture.assertion).toContain("records capture");
    expect(capture.evidenceRef).toContain("runtime.ts#runtime-eec83b9a3a");
    expect(capture.evidenceRef).toContain("domain.ts#domain-0be9489857");
    expect(capture.evidenceRef).not.toMatch(/1485-1515|0006-stripe-connect/);
    expect(strategy.evidenceRef).toBe(
      "docs/adr/0006-stripe-connect-custom-account-experience.md#a-0006-stripe-connect-custom-account-experience-d4349783bf",
    );
    expect(onboarding.assertion).toContain("seller onboarding uses Stripe embedded components");
    expect(onboarding.evidenceRef).not.toContain("stripe-payments");
    expect(section.reviewManifest.openQuestions.join(" ")).toMatch(/network.*control/i);
    expect(section.reviewStatus).toBe("counsel-required");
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
    // The operative copy still names marketplace-web's retired cache; the
    // wording is Todd's to change, and the issue carries it.
    expect(privacyPilotEvidencedFacts.find((fact) => fact.factId === "cache-storage-marketplace-pwa")?.followUp).toBe(
      "https://github.com/chase-sets/chase-sets/issues/12095",
    );
  });

  it("reserves the 'service provider' characterization for the N6 counsel question", () => {
    expect(evaluatePrivacyReservedCharacterizations(privacyPolicyArtifact)).toEqual([]);
    const reintroduced = withSection("recipients-and-disclosures", (text) =>
      text.replace("the companies that perform specific functions for the marketplace", "its service providers"),
    );
    expect(evaluatePrivacyReservedCharacterizations(reintroduced)).toEqual([
      "Privacy section 'recipients-and-disclosures' uses the reserved characterization 'service provider' in operative copy; the N6 counsel question owns whether any provider is a 'service provider', 'contractor', 'processor', or an independent business.",
    ]);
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

  it("makes no closed-count claim about cookies or browser storage", () => {
    const cookies = sectionText(privacyPolicyArtifact, "cookies-and-analytics");
    expect(cookies).toContain("rather than asserting a fixed total");
    expect(cookies).not.toMatch(
      /\b(?:ten|eleven|twelve|five|six|\d+)\s+(?:first-party\s+)?cookies\b|\bthese are the only\b|\bthe complete list of cookies\b/i,
    );
  });

  it("reserves every counsel-owned conclusion behind an explicit placeholder", () => {
    expect(sectionText(privacyPolicyArtifact, "gpc-and-sale-share")).toContain("[SALE-SHARE-AND-GPC-STATEMENT:");
    expect(sectionText(privacyPolicyArtifact, "privacy-rights-and-requests")).toContain(
      "[RIGHTS-VERIFICATION-AND-RESPONSE:",
    );
    expect(sectionText(privacyPolicyArtifact, "children")).toContain("[CHILDREN-STATEMENT:");
    expect(sectionText(privacyPolicyArtifact, "state-supplements")).toContain("[STATE-SUPPLEMENTS:");
    const admt = sectionText(privacyPolicyArtifact, "automated-decisionmaking-technology");
    expect(admt).toContain("[ADMT-APPLICABILITY:");
    expect(admt).toContain("became effective on January 1, 2026");
    expect(admt).toContain("begins on January 1, 2027 for businesses whose use");
    expect(admt).toContain("does not currently use card-scanning or image-recognition technology");
    expect(admt).not.toMatch(/ADMT (?:rules|regulations|requirements) apply to Chase Sets/i);
  });

  it("claims no concrete provider-controlled storage behaviour anywhere in operative copy", () => {
    for (const section of privacyPolicyArtifact.sections) {
      expect(section.draftText, section.id).not.toMatch(/\b(?:__stripe_mid|__stripe_sid|machine identifier cookie)\b/i);
    }
    const cookies = sectionText(privacyPolicyArtifact, "cookies-and-analytics");
    expect(cookies).toContain("may use provider-controlled client-side storage");
    expect(cookies).toContain("described by that provider rather than by Chase Sets");
  });

  it("describes the marketplace CacheStorage family factually without a legal conclusion", () => {
    const cookies = sectionText(privacyPolicyArtifact, "cookies-and-analytics");
    expect(cookies).toContain("chase-sets-marketplace-pwa-v1");
    expect(cookies).toContain("skips requests carrying credentials");
    expect(cookies).not.toMatch(/\b(?:strictly necessary|not personal information|exempt from consent)\b/i);
  });
});

describe(
  "Privacy Policy one-variable controls",
  () => {
    it("removing the chosen sign-up method key reds only its pilot-evidenced Web Storage disclosure", () => {
      const mutant = withSection("cookies-and-analytics", (text) =>
        text.replace("chase-sets:registration-chosen", "a sign-up key"),
      );
      expectSoleViolation(
        evaluate(mutant),
        /does not disclose 'chase-sets:registration-chosen' required by binding 'web-storage-registration-method'\./,
      );
    });

    it("control 1: removing exactly chase_sets_anonymous_cart reds only that cookie binding", () => {
      const mutant = withSection("cookies-and-analytics", (text) =>
        text.replace("a signed-out cart (chase_sets_anonymous_cart), ", "a signed-out cart, "),
      );
      expectSoleViolation(
        evaluate(mutant),
        /Privacy section 'cookies-and-analytics' does not disclose 'chase_sets_anonymous_cart' required by binding 'cookie-anonymous-cart'\./,
      );
    });

    it("control 2: removing exactly the corten-zone cookie reds only that pilot-evidenced cookie binding", () => {
      const mutant = withSection("cookies-and-analytics", (text) =>
        text.replace("The corten-zone cookie holds", "Another cookie holds"),
      );
      expectSoleViolation(
        evaluate(mutant),
        /does not disclose 'corten-zone' required by binding 'cookie-corten-zone'\./,
      );
    });

    it("control 3: removing exactly Facebook from recipients reds only the Facebook recipient disclosure", () => {
      const mutant = withSection("recipients-and-disclosures", (text) =>
        text.replace("when you choose Google or Facebook social login", "when you choose Google social login"),
      );
      expectSoleViolation(
        evaluate(mutant),
        /Privacy section 'recipients-and-disclosures' does not disclose 'facebook' required by binding 'social-provider-facebook'\./,
      );
    });

    it("control 6: removing only the provider-injected disclosure keeps every cookie and Web Storage binding green", () => {
      const cookies = sectionText(privacyPolicyArtifact, "cookies-and-analytics");
      const providerParagraphStart = cookies.indexOf("Some pages load a payment provider's own browser script.");
      const providerParagraphEnd = cookies.indexOf("In production builds the marketplace also registers");
      expect(providerParagraphStart).toBeGreaterThan(-1);
      expect(providerParagraphEnd).toBeGreaterThan(providerParagraphStart);
      const mutant = withSection(
        "cookies-and-analytics",
        (text) => text.slice(0, providerParagraphStart) + text.slice(providerParagraphEnd),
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
        text.replace(
          " For Google, that mapped profile also includes the hosted domain (the Google Workspace domain claim) when the signing-in account has one.",
          "",
        ),
      );
      expectSoleViolation(
        evaluate(mutant),
        /Privacy section 'data-categories-and-sources' does not disclose 'hostedDomain' required by binding 'social-provider-google'\./,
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

    it("keeps the candidate publishable only after counsel approval is separately recorded", () => {
      const approved: PublicPolicyArtifact = {
        ...privacyPolicyArtifact,
        metadata: {
          ...privacyPolicyArtifact.metadata,
          publicationStatus: "published",
          effectiveAt: "2026-09-01T00:00:00.000Z",
          counselApprovalReference: "LEGAL-PRIVACY-TEST-2026-08-15",
          rolloutJurisdictionsOrProductLimits: ["Test-only reviewed launch scope."],
        },
        sections: privacyPolicyArtifact.sections.map((section) => ({
          ...section,
          reviewStatus: "counsel-approved" as const,
        })),
      };
      expect(evaluatePublicPolicyPublicationReadiness(approved, requiredPrivacyPolicySubjectIds)).toEqual({
        ready: true,
        errors: [],
      });
      // The candidate that ships in this change is still the fail-closed one.
      expect(privacyPolicyArtifact.metadata.publicationStatus).toBe("counsel-review-required");
      expect(isConsentActivatable(privacyPolicyArtifact, requiredPrivacyPolicySubjectIds)).toBe(false);
    });
  },
  LONG_DERIVATION_MS,
);

type PrivacySection = PublicPolicyArtifact["sections"][number];

function manifestTexts(artifact: PublicPolicyArtifact): readonly string[] {
  return artifact.sections.flatMap((section) => [
    section.reviewManifest.scopeNote,
    ...section.reviewManifest.openQuestions,
    ...section.reviewManifest.assumptions.flatMap(({ assertion, evidenceRef }) => [assertion, evidenceRef]),
  ]);
}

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

function rolloutScopeErrors(artifact: PublicPolicyArtifact): readonly string[] {
  const errors: string[] = [];
  if (artifact.metadata.rolloutJurisdictionsOrProductLimits.length !== 0) errors.push("publication metadata populated");
  const scope = privacySection(artifact, "privacy-notice-scope").reviewManifest;
  if (!scope.decisionRefs.includes(5678)) errors.push("privacy-notice-scope does not cite #5678");
  if (
    !scope.openQuestions.some((question) =>
      question.includes("Initial rollout jurisdictions are ratified (#5678: US, all 50 states + DC)"),
    )
  ) {
    errors.push("privacy-notice-scope does not state the ratified rollout scope");
  }
  const supplements = privacySection(artifact, "state-supplements").reviewManifest;
  if (!supplements.decisionRefs.includes(5678)) errors.push("state-supplements does not cite #5678");
  if (!supplements.scopeNote.includes("ratified #5678 rollout scope")) errors.push("state-supplements scope drifted");
  if (
    !supplements.openQuestions.some(
      (question) =>
        question.includes("(US, all 50 states + DC) need state-specific supplements") &&
        question.includes("are counsel judgments"),
    )
  ) {
    errors.push("state-supplement counsel question missing");
  }
  if (manifestTexts(artifact).some((text) => /undecided/i.test(text))) errors.push("rollout scope called undecided");
  return errors;
}

/** The scope subject's draft text, byte-identical to its text before the Connector Pairing question was added. */
const privacyScopeDraftFixture =
  "This privacy notice describes how Chase Sets Limited (“Chase Sets”) collects, uses, shares, and retains personal information when you visit the Chase Sets website, join the waitlist, create an Account, buy or sell trading cards and related collectibles, set up payouts, or contact support. It applies to the Chase Sets marketplace and its account, developer, and support surfaces. It does not replace the Terms of Service or the other policies that govern your use of the marketplace, and it does not cover the independent practices of other users or of providers acting under their own notices, such as the payment processing described in the Stripe-managed processing section below.";

const connectorGlossaryRef = "bounded-contexts/channels/GLOSSARY.md#glossary-ccd661015c";

function privacyConnectorPairingErrors(artifact: PublicPolicyArtifact): readonly string[] {
  const errors: string[] = [];
  const section = privacySection(artifact, "privacy-notice-scope");
  if (section.draftText !== privacyScopeDraftFixture) errors.push("privacy-notice-scope draft text changed");
  const questions = section.reviewManifest.openQuestions.filter((question) => question.includes("Connector Pairing"));
  if (questions.length !== 1) return [...errors, `expected one Connector Pairing question, found ${questions.length}`];
  for (const fragment of [
    `Channels ships Connector Pairing (${connectorGlossaryRef})`,
    "neither an agent nor a seller actor",
    "covered surfaces do not name Channel Connections or Connector Pairing",
    "is a counsel question",
  ]) {
    if (!questions[0]!.includes(fragment)) errors.push(`question lacks '${fragment}'`);
  }
  return errors;
}

describe("Privacy reconciliation with ratified decisions and sibling artifacts", () => {
  it("privacy rollout scope cites ratified decision and preserves empty publication metadata", () => {
    expect(rolloutScopeErrors(privacyPolicyArtifact)).toEqual([]);
    // The Seller Agreement carries the same ratified scope with the same publication-time placement.
    const sellerRolloutQuestion = sellerAgreementPolicyArtifact.sections
      .flatMap(({ reviewManifest }) => reviewManifest.openQuestions)
      .find((question) => question.includes("#5678"));
    expect(sellerRolloutQuestion).toContain("#5678: US, all 50 states + DC");
    expect(sellerRolloutQuestion).toContain("rolloutJurisdictionsOrProductLimits metadata field at publication time");
    expect(sellerAgreementPolicyArtifact.metadata.rolloutJurisdictionsOrProductLimits).toEqual([]);

    const undecided = withPrivacySection("privacy-notice-scope", (section) => ({
      ...section,
      reviewManifest: {
        ...section.reviewManifest,
        openQuestions: section.reviewManifest.openQuestions.map((question, index) =>
          index === 0 ? "Launch jurisdiction scope is undecided." : question,
        ),
      },
    }));
    expect(rolloutScopeErrors(undecided)).toEqual([
      "privacy-notice-scope does not state the ratified rollout scope",
      "rollout scope called undecided",
    ]);
    const populated = {
      ...privacyPolicyArtifact,
      metadata: { ...privacyPolicyArtifact.metadata, rolloutJurisdictionsOrProductLimits: ["US"] },
    };
    expect(rolloutScopeErrors(populated)).toEqual(["publication metadata populated"]);
  });

  it("records the ratified privacy-request email and its operator authority in both manifests", () => {
    expect(sectionText(privacyPolicyArtifact, "privacy-rights-and-requests")).toContain(
      "US, or to legal@chasesets.com.",
    );
    for (const id of ["privacy-notice-scope", "privacy-rights-and-requests"]) {
      const section = privacySection(privacyPolicyArtifact, id);
      expect(section.reviewManifest.decisionRefs).toEqual(expect.arrayContaining([5677, 8668, 10299]));
      expect(section.reviewManifest.productTruthRefs).toContain(
        "https://github.com/chase-sets/chase-sets/issues/8668#issuecomment-6043970242",
      );
      expect(section.reviewManifest.productTruthRefs).toContain(
        "https://github.com/chase-sets/chase-sets/issues/10299#issuecomment-6883088071",
      );
      expect(JSON.stringify(section.reviewManifest)).not.toContain("[NOTICE-EMAIL]");
      const emailStatements = [section.reviewManifest.scopeNote, ...section.reviewManifest.openQuestions].filter(
        (statement) => /notice.{0,20}email|legal@chasesets.com/i.test(statement),
      );
      expect(emailStatements.length).toBeGreaterThan(0);
      for (const statement of emailStatements) expect(statement).not.toMatch(/pending|missing|counsel-owned/);
      expect(section.reviewStatus).toBe("counsel-required");
    }
    expect(
      privacySection(privacyPolicyArtifact, "privacy-rights-and-requests").reviewManifest.openQuestions.join(" "),
    ).toContain("are counsel judgments");
  });

  it("connector pairing privacy manifest question is draft-preserving", () => {
    expect(privacyConnectorPairingErrors(privacyPolicyArtifact)).toEqual([]);
    const glossary = readCitedSourceSlice(repoRoot, connectorGlossaryRef);
    expect(glossary.error).toBeUndefined();
    expect(glossary.text).toContain("It is neither an agent nor a seller actor.");
    expect(glossary.text).toContain("## Connector Pairing");
    // One status and provenance across artifacts: the Agent Connector Terms question cites the same entry.
    const agentQuestion = agentConnectorTermsPolicyArtifact.sections
      .flatMap(({ reviewManifest }) => reviewManifest.openQuestions)
      .find((question) => question.includes("Connector Pairing"));
    expect(agentQuestion).toContain(`(${connectorGlossaryRef})`);
    expect(agentQuestion).toContain("neither an agent nor a seller actor");

    const omitted = withPrivacySection("privacy-notice-scope", (section) => ({
      ...section,
      reviewManifest: {
        ...section.reviewManifest,
        openQuestions: section.reviewManifest.openQuestions.filter(
          (question) => !question.includes("Connector Pairing"),
        ),
      },
    }));
    expect(privacyConnectorPairingErrors(omitted)).toEqual(["expected one Connector Pairing question, found 0"]);
    const misclassified = withPrivacySection("privacy-notice-scope", (section) => ({
      ...section,
      reviewManifest: {
        ...section.reviewManifest,
        openQuestions: section.reviewManifest.openQuestions.map((question) =>
          question.replace("neither an agent nor a seller actor", "an authorized agent"),
        ),
      },
    }));
    expect(privacyConnectorPairingErrors(misclassified)).toEqual([
      "question lacks 'neither an agent nor a seller actor'",
    ]);
    const draftChanged = withPrivacySection("privacy-notice-scope", (section) => ({
      ...section,
      draftText: `${section.draftText} It also covers Connector Pairing.`,
    }));
    expect(privacyConnectorPairingErrors(draftChanged)).toEqual(["privacy-notice-scope draft text changed"]);
  });
});
