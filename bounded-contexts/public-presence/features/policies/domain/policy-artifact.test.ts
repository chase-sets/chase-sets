import { describe, expect, it } from "vitest";
import {
  evaluatePublicPolicyPublicationReadiness,
  isConsentActivatable,
  isPublicPolicyEffectiveAt,
  validatePublicPolicyArtifactStructure,
  type PublicPolicyArtifact,
} from "./policy-artifact";
import { requiredTermsOfServiceSubjectIds, termsOfServicePolicyArtifact } from "./terms-of-service";

function approvedTermsArtifact(): PublicPolicyArtifact {
  return {
    ...termsOfServicePolicyArtifact,
    metadata: {
      ...termsOfServicePolicyArtifact.metadata,
      publicationStatus: "published",
      effectiveAt: "2026-09-01T00:00:00.000Z",
      counselApprovalReference: "LEGAL-WALLET-TERMS-2026-08-15",
      rolloutJurisdictionsOrProductLimits: ["United States launch scope approved in the referenced record."],
    },
    sections: termsOfServicePolicyArtifact.sections.map((section) => ({
      ...section,
      draftText: `Reviewed operative test copy for ${section.id}.`,
      reviewStatus: "counsel-approved" as const,
    })),
  };
}

describe("public policy artifact closed schema", () => {
  it("accepts only real UTC instants in the canonical effective-at format", () => {
    expect(isPublicPolicyEffectiveAt("2026-09-01T00:00:00Z")).toBe(true);
    expect(isPublicPolicyEffectiveAt("2026-09-01T00:00:00.000Z")).toBe(true);

    for (const value of [
      "not-a-date",
      "2026-09-01",
      "2026-09-01T00:00:00",
      "2026-09-01T00:00:00+00:00",
      "2026-02-31T00:00:00.000Z",
    ]) {
      expect(isPublicPolicyEffectiveAt(value)).toBe(false);
    }
  });

  it("accepts the checked-in artifacts and the fully approved shape", () => {
    expect(validatePublicPolicyArtifactStructure(termsOfServicePolicyArtifact)).toEqual([]);
    expect(validatePublicPolicyArtifactStructure(approvedTermsArtifact())).toEqual([]);
  });

  it("rejects unknown fields at the artifact and metadata levels", () => {
    const withTopLevelUnknown = {
      ...termsOfServicePolicyArtifact,
      internalDraftNotes: "smuggled",
    } as unknown as PublicPolicyArtifact;
    expect(validatePublicPolicyArtifactStructure(withTopLevelUnknown)).toContain(
      "Terms of Service artifact has unexpected field 'internalDraftNotes'.",
    );

    const withMetadataUnknown = {
      ...termsOfServicePolicyArtifact,
      metadata: { ...termsOfServicePolicyArtifact.metadata, reviewedBy: "someone" },
    } as unknown as PublicPolicyArtifact;
    expect(validatePublicPolicyArtifactStructure(withMetadataUnknown)).toContain(
      "Terms of Service artifact has unexpected field 'metadata.reviewedBy'.",
    );
  });

  it("rejects nested unknown fields inside sections, review manifests, and assumptions", () => {
    const [firstSection, ...rest] = termsOfServicePolicyArtifact.sections;

    const withSectionUnknown = {
      ...termsOfServicePolicyArtifact,
      sections: [{ ...firstSection, placeholderScope: "legacy field" }, ...rest],
    } as unknown as PublicPolicyArtifact;
    expect(validatePublicPolicyArtifactStructure(withSectionUnknown)).toContain(
      "Terms of Service artifact has unexpected field 'sections['agreement-and-incorporated-policies'].placeholderScope'.",
    );

    const withManifestUnknown = {
      ...termsOfServicePolicyArtifact,
      sections: [
        { ...firstSection, reviewManifest: { ...firstSection.reviewManifest, internalNote: "smuggled" } },
        ...rest,
      ],
    } as unknown as PublicPolicyArtifact;
    expect(validatePublicPolicyArtifactStructure(withManifestUnknown)).toContain(
      "Terms of Service artifact has unexpected field 'sections['agreement-and-incorporated-policies'].reviewManifest.internalNote'.",
    );

    const withAssumptionUnknown = {
      ...termsOfServicePolicyArtifact,
      sections: [
        {
          ...firstSection,
          reviewManifest: {
            ...firstSection.reviewManifest,
            assumptions: [{ assertion: "A claim.", evidenceRef: "a/file.ts", confidence: "high" }],
          },
        },
        ...rest,
      ],
    } as unknown as PublicPolicyArtifact;
    expect(validatePublicPolicyArtifactStructure(withAssumptionUnknown)).toContain(
      "Terms of Service artifact has unexpected field 'sections['agreement-and-incorporated-policies'].reviewManifest.assumptions[].confidence'.",
    );
  });

  it("rejects malformed metadata and manifest values", () => {
    const withBadVersion = {
      ...termsOfServicePolicyArtifact,
      metadata: { ...termsOfServicePolicyArtifact.metadata, version: "v0" },
    } as unknown as PublicPolicyArtifact;
    expect(validatePublicPolicyArtifactStructure(withBadVersion).join("\n")).toContain("version must match");

    const withBadTimestamp = {
      ...termsOfServicePolicyArtifact,
      metadata: { ...termsOfServicePolicyArtifact.metadata, effectiveAt: "2026-13-99T99:99:99Z" },
    } as unknown as PublicPolicyArtifact;
    expect(validatePublicPolicyArtifactStructure(withBadTimestamp)).toContain(
      "Terms of Service artifact effectiveAt must be null or an ISO timestamp.",
    );

    const withWrongHref = {
      ...termsOfServicePolicyArtifact,
      metadata: { ...termsOfServicePolicyArtifact.metadata, href: "/privacy" },
    } as unknown as PublicPolicyArtifact;
    expect(validatePublicPolicyArtifactStructure(withWrongHref)).toContain(
      "Terms of Service artifact href must be the canonical '/terms' route.",
    );

    const withUnknownKey = {
      ...termsOfServicePolicyArtifact,
      metadata: { ...termsOfServicePolicyArtifact.metadata, policyKey: "shipping-terms" },
    } as unknown as PublicPolicyArtifact;
    expect(validatePublicPolicyArtifactStructure(withUnknownKey)).toContain(
      "Public policy artifact policy key must be one of the registered public policy keys.",
    );

    const [firstSection, ...rest] = termsOfServicePolicyArtifact.sections;
    const withBadDecisionRefs = {
      ...termsOfServicePolicyArtifact,
      sections: [
        { ...firstSection, reviewManifest: { ...firstSection.reviewManifest, decisionRefs: ["#5677"] } },
        ...rest,
      ],
    } as unknown as PublicPolicyArtifact;
    expect(validatePublicPolicyArtifactStructure(withBadDecisionRefs)).toContain(
      "Terms of Service section 'agreement-and-incorporated-policies' review manifest decision refs must be positive issue numbers.",
    );

    const withBadReviewStatus = {
      ...termsOfServicePolicyArtifact,
      sections: [{ ...firstSection, reviewStatus: "approved" }, ...rest],
    } as unknown as PublicPolicyArtifact;
    expect(validatePublicPolicyArtifactStructure(withBadReviewStatus)).toContain(
      "Terms of Service section 'agreement-and-incorporated-policies' review status must be one of counsel-required, owner-approved, counsel-approved.",
    );
  });

  it("fails the readiness gate for structurally invalid artifacts before evaluating publication state", () => {
    const withManifestUnknown = {
      ...termsOfServicePolicyArtifact,
      sections: termsOfServicePolicyArtifact.sections.map((section) => ({
        ...section,
        reviewManifest: { ...section.reviewManifest, internalNote: "smuggled" },
      })),
    } as unknown as PublicPolicyArtifact;

    const readiness = evaluatePublicPolicyPublicationReadiness(withManifestUnknown, requiredTermsOfServiceSubjectIds);
    expect(readiness.ready).toBe(false);
    expect(readiness.errors.every((error) => error.includes("unexpected field"))).toBe(true);
  });
});

describe("owner approval", () => {
  const { ownerApprovalReference: _none, ...withoutOwner } = termsOfServicePolicyArtifact.metadata;
  const publish = (
    reviewStatuses: readonly PublicPolicyArtifact["sections"][number]["reviewStatus"][],
    references: { counsel?: string; owner?: string },
  ): PublicPolicyArtifact => ({
    ...termsOfServicePolicyArtifact,
    metadata: {
      ...withoutOwner,
      publicationStatus: "published",
      effectiveAt: "2026-09-01T00:00:00.000Z",
      counselApprovalReference: references.counsel ?? null,
      ...(references.owner === undefined ? {} : { ownerApprovalReference: references.owner }),
    },
    sections: termsOfServicePolicyArtifact.sections.map((section, index) => ({
      ...section,
      reviewStatus: reviewStatuses[index % reviewStatuses.length]!,
    })),
  });
  const errors = (artifact: PublicPolicyArtifact) =>
    evaluatePublicPolicyPublicationReadiness(artifact, requiredTermsOfServiceSubjectIds).errors;
  const noOwner = "Terms of Service publication requires a non-placeholder owner approval reference.";
  const noCounsel = "Terms of Service publication requires a non-placeholder counsel approval reference.";

  it("needs the reference of each kind of approval the text records", () => {
    const owner = "todd-ruling-4388-6115402920";
    const counsel = "LEGAL-WALLET-TERMS-2026-08-15";
    expect(errors(publish(["owner-approved"], { owner }))).toEqual([]);
    expect(errors(publish(["owner-approved"], { counsel }))).toEqual([noOwner]);
    expect(errors(publish(["owner-approved"], { owner: "pending approval" }))).toEqual([noOwner]);
    expect(errors(publish(["counsel-approved"], { owner }))).toEqual([noCounsel]);
    expect(errors(publish(["owner-approved", "counsel-approved"], { owner }))).toEqual([noCounsel]);
    expect(errors(publish(["owner-approved", "counsel-approved"], { owner, counsel }))).toEqual([]);
  });

  it("does not let the owner's reference carry a section nobody approved", () => {
    const found = errors(publish(["counsel-required"], { owner: "todd-ruling-4388-6115402920" }));
    expect(found).toContain(noCounsel);
    expect(found.filter((error) => error.includes("requires counsel-approved copy"))).toHaveLength(
      requiredTermsOfServiceSubjectIds.length,
    );
  });

  it("cannot be activated, or dated, while it is not in effect", () => {
    const approved = publish(["owner-approved"], { owner: "todd-ruling-4388-6115402920" });
    expect(isConsentActivatable(approved, requiredTermsOfServiceSubjectIds)).toBe(true);
    const waiting = {
      ...approved,
      metadata: { ...approved.metadata, publicationStatus: "approved-not-in-effect" as const },
    };
    expect(isConsentActivatable(waiting, requiredTermsOfServiceSubjectIds)).toBe(false);
    expect(validatePublicPolicyArtifactStructure(waiting)).toEqual([
      "Terms of Service artifact cannot have an effective date while it is not in effect.",
    ]);
  });

  it("refuses an approved status on a text that nobody approved", () => {
    const unapproved = publish(["owner-approved", "counsel-required"], { owner: "todd-ruling-4388-6115402920" });
    const found = validatePublicPolicyArtifactStructure({
      ...unapproved,
      metadata: { ...unapproved.metadata, effectiveAt: null, publicationStatus: "approved-not-in-effect" },
    });
    expect(found).toContain(noCounsel);
    expect(found.filter((error) => error.endsWith("is not approved."))).toHaveLength(
      Math.floor(requiredTermsOfServiceSubjectIds.length / 2),
    );
  });
});

describe("publication-to-activation invariant", () => {
  it("rejects publication and activation while the Terms liability floor is still a placeholder", () => {
    const sectionId = "liability-limits";
    const draftText = termsOfServicePolicyArtifact.sections
      .find((section) => section.id === sectionId)!
      .draftText.replace("US$100", "[LIABILITY-CAP-FLOOR-AMOUNT]");
    expect(draftText).toContain("[LIABILITY-CAP-FLOOR-AMOUNT]");
    const withPlaceholder = (artifact: PublicPolicyArtifact): PublicPolicyArtifact => ({
      ...artifact,
      sections: artifact.sections.map((section) => (section.id === sectionId ? { ...section, draftText } : section)),
    });
    const draft = {
      ...termsOfServicePolicyArtifact,
      metadata: { ...termsOfServicePolicyArtifact.metadata, publicationStatus: "counsel-review-required" as const },
    };
    expect(validatePublicPolicyArtifactStructure(withPlaceholder(draft))).toEqual([]);

    const artifact = withPlaceholder(approvedTermsArtifact());

    const error = "Terms of Service section 'liability-limits' contains an operative placeholder.";
    expect(validatePublicPolicyArtifactStructure(artifact)).toContain(error);
    expect(evaluatePublicPolicyPublicationReadiness(artifact, requiredTermsOfServiceSubjectIds)).toEqual({
      ready: false,
      errors: [error],
    });
    expect(isConsentActivatable(artifact, requiredTermsOfServiceSubjectIds)).toBe(false);
  });

  it("keeps counsel-pending artifacts non-activatable and flips only for a published, readiness-valid artifact", () => {
    expect(isConsentActivatable(termsOfServicePolicyArtifact, requiredTermsOfServiceSubjectIds)).toBe(false);
    expect(isConsentActivatable(approvedTermsArtifact(), requiredTermsOfServiceSubjectIds)).toBe(true);

    const approvedButUnpublished: PublicPolicyArtifact = {
      ...approvedTermsArtifact(),
      metadata: { ...approvedTermsArtifact().metadata, publicationStatus: "counsel-review-required" },
    };
    expect(isConsentActivatable(approvedButUnpublished, requiredTermsOfServiceSubjectIds)).toBe(false);
  });

  it.each(["", "   \n\t"])("rejects required operative copy containing only %j", (draftText) => {
    const [firstSection, ...rest] = approvedTermsArtifact().sections;
    const artifact: PublicPolicyArtifact = {
      ...approvedTermsArtifact(),
      sections: [{ ...firstSection, draftText }, ...rest],
    };

    const readiness = evaluatePublicPolicyPublicationReadiness(artifact, requiredTermsOfServiceSubjectIds);
    expect(readiness.ready).toBe(false);
    expect(readiness.errors).toContain(
      `Terms of Service subject '${firstSection.id}' requires non-empty operative copy.`,
    );
    expect(isConsentActivatable(artifact, requiredTermsOfServiceSubjectIds)).toBe(false);
  });

  it("rejects an unreviewed extra section on an otherwise publication-ready artifact", () => {
    const artifact: PublicPolicyArtifact = {
      ...approvedTermsArtifact(),
      sections: [
        ...approvedTermsArtifact().sections,
        {
          id: "extra-public-section",
          title: "Extra public section",
          draftText: "Operative test copy for the extra section.",
          reviewStatus: "counsel-required",
          reviewManifest: {
            scopeNote: "Test-only extra section review scope.",
            decisionRefs: [],
            productTruthRefs: [],
            openQuestions: [],
            assumptions: [],
          },
        },
      ],
    };

    const readiness = evaluatePublicPolicyPublicationReadiness(artifact, requiredTermsOfServiceSubjectIds);
    expect(readiness.ready).toBe(false);
    expect(readiness.errors).toContain(
      "Terms of Service additional subject 'extra-public-section' requires counsel-approved copy.",
    );
    expect(isConsentActivatable(artifact, requiredTermsOfServiceSubjectIds)).toBe(false);
  });
});
