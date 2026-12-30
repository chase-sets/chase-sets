import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readCitedSourceSlice } from "../integrations/privacy-product-truth-inventory.mjs";
import {
  canonicalClaimRegistry,
  resolveUnresolvedPublicDisclosureText,
  type CanonicalClaimId,
} from "./canonical-claims";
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

function citationParts(ref: string): readonly string[] {
  return ref
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
}

// Kept as small source-level helpers for the citation authority tests and for
// callers that still need to inspect a legacy line range directly. Runtime
// claim validation below uses the named-anchor resolver so line movement does
// not alter policy fingerprints.
function resolveEvidenceRef(ref: string): Readonly<{ path: string; start: number; end: number }> | null {
  const match = /^([\w./-]+):(\d+)(?:-(\d+))?$/.exec(ref.trim());
  if (!match) return null;
  const start = Number(match[2]);
  const end = Number(match[3] ?? match[2]);
  return end < start ? null : { path: match[1]!, start, end };
}

function readCitedText(repoRoot: string, path: string, start: number, end: number): string | null {
  try {
    const lines = readFileSync(resolve(repoRoot, path), "utf8").split(/\r?\n/);
    return start < 1 || end > lines.length ? null : lines.slice(start - 1, end).join("\n");
  } catch {
    return null;
  }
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
 * settled-style phrasing while that claim remains unresolved (defense in
 * depth, independent of section/file naming).
 */
export function evaluateCanonicalClaimConsistency(
  registry: readonly PublicPolicyRegistryEntry[],
  repoRoot: string,
): readonly CanonicalClaimViolation[] {
  const violations: CanonicalClaimViolation[] = [];

  for (const entry of registry) {
    const policyKey = entry.artifact.metadata.policyKey;
    for (const section of entry.artifact.sections) {
      const lowered = section.draftText.toLowerCase();
      for (const [claimId, definition] of Object.entries(canonicalClaimRegistry)) {
        if (definition.status !== "unresolved") {
          continue;
        }
        for (const phrase of definition.forbiddenAssertionPhrases ?? []) {
          if (lowered.includes(phrase.toLowerCase())) {
            violations.push({
              policyKey,
              sectionId: section.id,
              claimId,
              reason:
                `renders a forbidden settled-style assertion ('${phrase}') in its public draft text for the ` +
                `unresolved canonical claim '${claimId}' — this applies regardless of whether the section ` +
                "declares that claim in its own canonicalClaims manifest.",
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
        const definition = (
          canonicalClaimRegistry as Record<string, (typeof canonicalClaimRegistry)[keyof typeof canonicalClaimRegistry]>
        )[claimRef.claimId];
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
              reason: "is registered unresolved but this section cites settled-style product-truth evidence for it.",
            });
          }
          if (section.reviewManifest.openQuestions.length === 0) {
            violations.push({
              policyKey,
              sectionId: section.id,
              claimId: claimRef.claimId,
              reason: "is registered unresolved but this section carries no open question reflecting that.",
            });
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
        const definition = (
          canonicalClaimRegistry as Record<string, (typeof canonicalClaimRegistry)[keyof typeof canonicalClaimRegistry]>
        )[disclosure.claimId];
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
              "renders a claimDisclosures segment for a claim the canonical registry marks settled; use ordinary draftText prose instead.",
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
