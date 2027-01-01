/**
 * The closed public policy corpus vocabulary. Public Presence owns
 * publication; every launch legal document is registered here with a literal
 * key and a literal canonical route, so consumers discriminate on
 * `policyKey` instead of matching strings. This module is deliberately free
 * of generated imports so the corpus compiler can load it directly.
 */
export const publicPolicyKeys = [
  "terms-of-service",
  "privacy-policy",
  "seller-agreement",
  "payments-terms",
  "agent-connector-terms",
  "authenticity-service-terms",
  "founders-offer-terms",
] as const;

export type PublicPolicyKey = (typeof publicPolicyKeys)[number];

export const publicPolicyHrefsByKey = {
  "terms-of-service": "/terms",
  "privacy-policy": "/privacy",
  "seller-agreement": "/seller-agreement",
  "payments-terms": "/payments-terms",
  "agent-connector-terms": "/agent-terms",
  "authenticity-service-terms": "/authenticity-terms",
  "founders-offer-terms": "/founders",
} as const satisfies Record<PublicPolicyKey, `/${string}`>;

export type PublicPolicyHref = (typeof publicPolicyHrefsByKey)[PublicPolicyKey];

/**
 * `approved-not-in-effect` is an approved text that is on its page to read. It has no effective date and is never
 * consent-activatable. Only `published` is in effect.
 */
export const publicPolicyPublicationStatuses = [
  "counsel-review-required",
  "approved-not-in-effect",
  "published",
] as const;

export type PublicPolicyPublicationStatus = (typeof publicPolicyPublicationStatuses)[number];

export type PublicPolicyVersion = `v${number}`;

/**
 * The canonical Public Policy Artifact instant validator. Consumers use this
 * same predicate for readiness, visible posture, and machine metadata so an
 * invalid timestamp cannot appear published at one seam and pending at
 * another.
 */
export function isPublicPolicyEffectiveAt(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) {
    return false;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.valueOf())) {
    return false;
  }
  const normalized = value.includes(".") ? value : value.replace(/Z$/, ".000Z");
  return parsed.toISOString() === normalized;
}

/**
 * Generated per-document publication record. Distributes over the policy
 * keys so each member carries its literal key and canonical href — a
 * discriminated union, never a stringly-typed record. `contentFingerprint`
 * changes when document-owned content changes even without a metadata bump.
 * `consentActivatable` encodes the publication-to-activation invariant: it is
 * compiled true only for a published, readiness-valid artifact, so consent
 * surfaces can never gate on a placeholder stub.
 */
export type PublicPolicyPublicationRecord<Key extends PublicPolicyKey = PublicPolicyKey> = Key extends PublicPolicyKey
  ? Readonly<{
      policyKey: Key;
      version: PublicPolicyVersion;
      locale: string;
      href: (typeof publicPolicyHrefsByKey)[Key];
      publicationStatus: PublicPolicyPublicationStatus;
      effectiveAt: string | null;
      counselApprovalReference: string | null;
      /** Where the owner's own approval is recorded. Never a lawyer's review. */
      ownerApprovalReference?: string;
      rolloutJurisdictionsOrProductLimits: readonly string[];
      launchRequired: boolean;
      contentFingerprint: `sha256:${string}`;
      consentActivatable: boolean;
    }>
  : never;

/**
 * Frozen pre-corpus shape of the Terms of Service metadata export. Identity's
 * consent policy consumes the named export of this shape; it must keep
 * compiling with the exact historical field set.
 */
export type PublicTermsOfServicePublicationMetadata = Readonly<
  Omit<
    PublicPolicyPublicationRecord<"terms-of-service">,
    "launchRequired" | "contentFingerprint" | "consentActivatable" | "ownerApprovalReference"
  >
>;
