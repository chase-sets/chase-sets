import { readCitedSourceSlice } from "../integrations/privacy-product-truth-inventory.mjs";
import {
  canonicalClaimRegistry,
  resolveUnresolvedPublicDisclosureText,
  type CanonicalClaimDefinition,
  type CanonicalClaimId,
} from "./canonical-claims";
import { policyPlainText } from "./policy-markup";
import type { PublicPolicyRegistryEntry } from "./policy-registry";

export type CanonicalClaimViolation = Readonly<{
  policyKey: string;
  sectionId: string;
  claimId: string;
  reason: string;
}>;

export type CanonicalClaimReviewCorpusDisclosure = Readonly<{
  claimId: CanonicalClaimId;
  /** Resolved from the canonical registry, never from the section. */
  disclosureText: string;
}>;

export type CanonicalClaimReviewCorpusRow = Readonly<{
  policyKey: string;
  sectionId: string;
  /** Operative public prose, exactly as registered. */
  draftText: string;
  /** The section's structural disclosure segments, resolved. */
  claimDisclosures: readonly CanonicalClaimReviewCorpusDisclosure[];
}>;

/**
 * Read-only projection of the registered corpus for independent review: one
 * row per registered section, with operative public prose and the resolved
 * claim-disclosure segments as SEPARATE columns.
 *
 * Keeping the two columns apart is the whole point. A reviewer adjudicating
 * whether some governed proposition is asserted in public draft text must be
 * able to read that text alone: a disclosure segment DECLINES a proposition
 * exactly where draftText would assert it, so folding both into one string
 * would let a decline read as an assertion and hide the distinction the
 * corpus is built on.
 *
 * This projects; it decides nothing. It adds no rule to
 * `evaluateCanonicalClaimConsistency`, scores nothing, and classifies nothing.
 * Its output is evidence a human reads, never a verdict.
 */
export function projectCanonicalClaimReviewCorpus(
  registry: readonly PublicPolicyRegistryEntry[],
): readonly CanonicalClaimReviewCorpusRow[] {
  return registry.flatMap((entry) =>
    entry.artifact.sections.map((section) => ({
      policyKey: entry.artifact.metadata.policyKey,
      sectionId: section.id,
      draftText: section.draftText,
      claimDisclosures: (section.claimDisclosures ?? []).map((disclosure) => ({
        claimId: disclosure.claimId,
        disclosureText: resolveUnresolvedPublicDisclosureText(disclosure.claimId),
      })),
    })),
  );
}

/** The sentences a reader sees, in lower case. A line, list item or table cell always ends one. */
function visibleSentences(source: string): readonly string[] {
  return policyPlainText(source)
    .toLowerCase()
    .split(/\n|(?<=[.!?])\s+/)
    .map((sentence) => sentence.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

function citationParts(ref: string): readonly string[] {
  return ref
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * The one canonical-claim cross-artifact consistency check. The
 * registry in canonical-claims.ts is the sole arbiter of a shared claim's
 * settled/unresolved status, so every section across every artifact that
 * references the same claimId is checked against that single status — no two
 * artifacts can disagree, and a settled claim's cited evidence must actually
 * contain the claim's required keywords at the exact cited lines, so a
 * mis-citation (evidence pointing at unrelated code) fails closed instead of
 * only on human review.
 *
 * Beyond that manifest bookkeeping, this also evaluates the PUBLIC/rendered
 * source — `draftText` and the structural `claimDisclosures` segments — not
 * just the packet-only review manifest: a section that registers a claim as
 * unresolved must carry a structural claim-disclosure segment for it (the
 * claim-aware boundary, not free-form prose), and no section's rendered
 * draft text corpus-wide may contain a claim's narrow, per-claim forbidden
 * phrasing (defense in depth, independent of section/file naming). The text
 * a numbered document opens with is checked the same way.
 *
 * An owner-decided claim may be stated only by a section that declares it, in
 * words the owner approved, in a document the same ruling approved, and it
 * keeps an open question until counsel has reviewed it. In that section every
 * sentence that touches the claim must be one of the approved ones.
 */
export function evaluateCanonicalClaimConsistency(
  registry: readonly PublicPolicyRegistryEntry[],
  repoRoot: string,
  claims: Readonly<Record<string, CanonicalClaimDefinition>> = canonicalClaimRegistry,
): readonly CanonicalClaimViolation[] {
  const violations: CanonicalClaimViolation[] = [];

  for (const entry of registry) {
    const policyKey = entry.artifact.metadata.policyKey;
    const texts = [
      { id: "title", text: entry.artifact.title, declared: [] as readonly string[] },
      { id: "description", text: entry.artifact.description, declared: [] as readonly string[] },
      ...entry.artifact.sections.map((section) => ({
        id: section.id,
        text: `${section.title}\n${section.draftText}`,
        declared: (section.reviewManifest.canonicalClaims ?? []).map(({ claimId }): string => claimId),
      })),
    ];
    for (const { id, text, declared } of texts) {
      const lowered = policyPlainText(text).toLowerCase();
      for (const [claimId, definition] of Object.entries(claims)) {
        if (definition.status === "settled") {
          continue;
        }
        for (const phrase of definition.forbiddenAssertionPhrases ?? []) {
          if (lowered.includes(phrase.toLowerCase())) {
            violations.push({
              policyKey,
              sectionId: id,
              claimId,
              reason:
                `renders a forbidden settled-style assertion ('${phrase}') in its public draft text for the ` +
                `${definition.status} canonical claim '${claimId}' — this applies regardless of whether the section ` +
                "declares that claim in its own canonicalClaims manifest.",
            });
          }
        }
        for (const term of declared.includes(claimId) ? [] : (definition.ownerDecision?.governedTerms ?? [])) {
          if (term.test(lowered)) {
            violations.push({
              policyKey,
              sectionId: id,
              claimId,
              reason: `touches the owner-decided claim '${claimId}' ('${term.source}') without declaring it.`,
            });
          }
        }
      }
    }
  }

  for (const entry of registry) {
    const policyKey = entry.artifact.metadata.policyKey;
    for (const section of entry.artifact.sections) {
      const claimRefs = section.reviewManifest.canonicalClaims ?? [];
      for (const claimRef of claimRefs) {
        const definition = claims[claimRef.claimId];
        if (!definition) {
          violations.push({
            policyKey,
            sectionId: section.id,
            claimId: claimRef.claimId,
            reason: "references a canonical claim id that is not registered in canonical-claims.ts.",
          });
          continue;
        }

        if (definition.status === "settled") {
          // One provenance identity per shared claim: a sibling artifact may
          // not cite adjacent or narrower evidence for the same material
          // claim, so cross-document drift fails structurally.
          if (
            claimRef.productTruthRefs.length !== definition.productTruthRefs.length ||
            claimRef.productTruthRefs.some((ref, index) => ref !== definition.productTruthRefs[index])
          ) {
            violations.push({
              policyKey,
              sectionId: section.id,
              claimId: claimRef.claimId,
              reason:
                "does not cite this canonical claim's exact product-truth provenance identity " +
                `(${definition.productTruthRefs.join("; ")}).`,
            });
          }
          if (claimRef.productTruthRefs.length === 0) {
            violations.push({
              policyKey,
              sectionId: section.id,
              claimId: claimRef.claimId,
              reason: "is registered settled but this section cites no product-truth evidence for it.",
            });
          }
          for (const ref of claimRef.productTruthRefs.flatMap(citationParts)) {
            const cited = readCitedSourceSlice(repoRoot, ref);
            if (cited.error !== undefined || cited.text === undefined) {
              violations.push({
                policyKey,
                sectionId: section.id,
                claimId: claimRef.claimId,
                reason: `evidence citation '${ref}' does not resolve to real source lines (${cited.error ?? "no cited text"}).`,
              });
              continue;
            }
            const lowered = cited.text.toLowerCase();
            const matched = definition.requiredEvidenceKeywords.some((keyword) =>
              lowered.includes(keyword.toLowerCase()),
            );
            if (!matched) {
              violations.push({
                policyKey,
                sectionId: section.id,
                claimId: claimRef.claimId,
                reason: `evidence citation '${ref}' does not contain any of this claim's required keywords (${definition.requiredEvidenceKeywords.join(", ")}) — the cited text does not support the claim.`,
              });
            }
          }
        } else {
          if (claimRef.productTruthRefs.length > 0) {
            violations.push({
              policyKey,
              sectionId: section.id,
              claimId: claimRef.claimId,
              reason: `is registered ${definition.status} but this section cites settled-style product-truth evidence for it.`,
            });
          }
          if (section.reviewManifest.openQuestions.length === 0) {
            violations.push({
              policyKey,
              sectionId: section.id,
              claimId: claimRef.claimId,
              reason: `is registered ${definition.status} but this section carries no open question reflecting that.`,
            });
          }
          if (definition.status === "owner-decided") {
            const sentences = visibleSentences(`${section.title}\n${section.draftText}`);
            const {
              approvedStatements = [],
              governedTerms = [],
              sectionTerms = [],
              reference,
            } = definition.ownerDecision ?? {};
            const approved = new Set(approvedStatements.flat());
            for (const sentence of sentences) {
              if (!approved.has(sentence) && [...governedTerms, ...sectionTerms].some((term) => term.test(sentence))) {
                violations.push({
                  policyKey,
                  sectionId: section.id,
                  claimId: claimRef.claimId,
                  reason: `is owner-decided but this section touches it in a sentence the owner did not approve: '${sentence}'`,
                });
              }
            }
            if (
              !approvedStatements.some((statements) => statements.every((statement) => sentences.includes(statement)))
            ) {
              violations.push({
                policyKey,
                sectionId: section.id,
                claimId: claimRef.claimId,
                reason: "is owner-decided but this section does not state it in the words the owner approved.",
              });
            }
            if (reference === undefined || entry.artifact.metadata.ownerApprovalReference !== reference) {
              violations.push({
                policyKey,
                sectionId: section.id,
                claimId: claimRef.claimId,
                reason: "is owner-decided but the ruling that decided it did not approve this document.",
              });
            }
            continue;
          }
          const hasDisclosure = (section.claimDisclosures ?? []).some(
            (disclosure) => disclosure.claimId === claimRef.claimId,
          );
          if (!hasDisclosure) {
            violations.push({
              policyKey,
              sectionId: section.id,
              claimId: claimRef.claimId,
              reason:
                "is registered unresolved but this section has no structural claimDisclosures segment for it; an " +
                "unresolved claim's public disclosure must come from an explicit claim-aware structure, not " +
                "unconstrained free-form draftText.",
            });
          }
        }
      }

      for (const disclosure of section.claimDisclosures ?? []) {
        const definition = claims[disclosure.claimId];
        if (!definition) {
          violations.push({
            policyKey,
            sectionId: section.id,
            claimId: disclosure.claimId,
            reason:
              "renders a claimDisclosures segment for a canonical claim id that is not registered in canonical-claims.ts.",
          });
          continue;
        }
        if (definition.status !== "unresolved") {
          violations.push({
            policyKey,
            sectionId: section.id,
            claimId: disclosure.claimId,
            reason:
              "renders a claimDisclosures segment for a claim the canonical registry does not mark unresolved; use ordinary draftText prose instead.",
          });
        } else if (!definition.unresolvedPublicDisclosure) {
          violations.push({
            policyKey,
            sectionId: section.id,
            claimId: disclosure.claimId,
            reason:
              "renders a claimDisclosures segment for an unresolved claim that has no unresolvedPublicDisclosure text configured.",
          });
        }
        const trackedInManifest = claimRefs.some((claimRef) => claimRef.claimId === disclosure.claimId);
        if (!trackedInManifest) {
          violations.push({
            policyKey,
            sectionId: section.id,
            claimId: disclosure.claimId,
            reason:
              "renders a claimDisclosures segment that is not tracked in this section's reviewManifest.canonicalClaims.",
          });
        }
      }
    }
  }

  return violations;
}
