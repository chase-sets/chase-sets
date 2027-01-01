import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  agentConnectorTermsPolicyArtifact,
  requiredAgentConnectorTermsSubjectIds,
  type AgentConnectorTermsSubjectId,
} from "./agent-connector-terms";
import { readCitedSourceSlice } from "../integrations/privacy-product-truth-inventory.mjs";
import { evaluateCanonicalClaimConsistency } from "./canonical-claim-guard";
import {
  evaluatePublicPolicyPublicationReadiness,
  isConsentActivatable,
  validatePublicPolicyArtifactStructure,
  type PublicPolicyArtifact,
  type PublicPolicySection,
} from "./policy-artifact";
import { publicPolicyRegistry, type PublicPolicyRegistryEntry } from "./policy-registry";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");
const responsibilityClaimId = "authorized-agent-principal-responsibility-and-liability-boundary";
const sanctionClaimId = "agent-access-and-agent-caused-account-sanction-boundary";

const expectedSubjects = [
  "account-attribution-and-principal-liability",
  "permitted-purposes-and-rate-limits",
  "market-data-use",
  "changes-and-versioning",
  "suspension-and-revocation",
  "disclaimers-and-liability",
] as const;

const declaredForbiddenLiterals = [
  "you are fully responsible for",
  "you are solely responsible for",
  "is liable for all",
  "assumes all liability",
  "accepts full liability",
  "may suspend or revoke at any time",
  "at chase sets' sole discretion",
  "without notice or liability",
  "immediately terminate agent access",
  "reserves the right to revoke",
] as const;

const subjectContract: Readonly<
  Record<
    AgentConnectorTermsSubjectId,
    Readonly<{ propositionFragments: readonly string[]; questionFragments: readonly string[] }>
  >
> = {
  "account-attribution-and-principal-liability": {
    propositionFragments: [
      "until you remove that access, counts as done by you",
      "It does not include what an agent does outside that access or because our system failed",
      "An agent cannot pay for an order or add money to your wallet.",
      "They do not limit offers, postage or payouts today.",
    ],
    questionFragments: ["account holder answers", "No lawyer has reviewed it", "counsel's confirmation", "Connector"],
  },
  "permitted-purposes-and-rate-limits": {
    propositionFragments: ["only our published interfaces", "stay within our limits", "confirmation step"],
    questionFragments: ["does not claim that breaking them is technically prevented", "deletion duties"],
  },
  "market-data-use": {
    propositionFragments: [
      "republish a substantial part",
      "competing catalog",
      "train an artificial intelligence model",
    ],
    questionFragments: ["No code prevents these uses", "enforceable"],
  },
  "changes-and-versioning": {
    propositionFragments: ["We try to give notice", "urgent changes may come without it"],
    questionFragments: ["No notice list for builders exists"],
  },
  "suspension-and-revocation": {
    propositionFragments: [
      "We may limit or stop an agent or a program",
      "We tell the account holder.",
      "only for the reasons and in the way that section 16 of the Terms describes",
    ],
    questionFragments: ["the grounds, notice and effect on the account", "no operator action"],
  },
  "disclaimers-and-liability": {
    propositionFragments: [
      "you are responsible for it",
      "except to the extent that we caused the problem",
      "section 21",
    ],
    questionFragments: ["duty to reimburse", "section 20 of the Terms"],
  },
};

const assertionToSourceMatrix = [
  {
    id: "native-mcp",
    subjectId: "account-attribution-and-principal-liability",
    ref: "docs/architecture/ucp-agent-commerce.md:5-21,59-63",
    fragments: ["`/mcp`", "first-party automation", "controls the agent host"],
  },
  {
    id: "external-ucp",
    subjectId: "account-attribution-and-principal-liability",
    ref: "docs/architecture/ucp-agent-commerce.md:5-21,59-63",
    fragments: ["`/.well-known/ucp`", "`/ucp/mcp`", "External agent commerce"],
  },
  {
    id: "developer-portal-discovery",
    subjectId: "disclaimers-and-liability",
    ref: "bounded-contexts/public-presence/GLOSSARY.md:27-38,40-55",
    fragments: ["Developer Portal", "`/developers` route family", "agent-readable manifest"],
  },
  {
    id: "account-permission-boundary",
    subjectId: "account-attribution-and-principal-liability",
    ref: "infrastructure/platform-runtime/mcp-contracts.ts:168-194,264-299",
    fragments: ["authenticated actor", "Missing required permission", "account-scoped actor"],
  },
  {
    id: "credential-account-attribution",
    subjectId: "account-attribution-and-principal-liability",
    ref: "bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md:22-24,50-60,75-77",
    fragments: ["access token", "acting account", "permission boundary"],
  },
  {
    id: "documented-authentication",
    subjectId: "permitted-purposes-and-rate-limits",
    ref: "bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md:24-60",
    fragments: ["Authorization Code with PKCE", "well-known metadata", "granted scopes"],
  },
  {
    id: "rate-limit-policy",
    subjectId: "permitted-purposes-and-rate-limits",
    ref: "bounded-contexts/platform-operations/features/rate-limit-policy/domain/rate-limit-policy.ts:5-22,143-171",
    fragments: ["REQUEST VOLUME ceilings", "platform-operations.rate-limits", "surface"],
  },
  {
    id: "agent-rate-limit-refusal",
    subjectId: "permitted-purposes-and-rate-limits",
    ref: "infrastructure/platform-runtime/agent-guardrails.ts:181-205",
    fragments: ["agent-grant.write", "allowed: false", "sending writes too quickly"],
  },
  {
    id: "available-market-data",
    subjectId: "market-data-use",
    ref: "bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md:58-73",
    fragments: ["Public tools", "read-only marketplace discovery", "catalog:read"],
  },
  {
    id: "transaction-handoff",
    subjectId: "account-attribution-and-principal-liability",
    ref: "docs/architecture/ucp-agent-commerce.md:17-21,48-75,83-89",
    fragments: ["confirmation", "idempotency", "trusted UI", "mandate"],
  },
  {
    id: "transaction-spend-guardrails",
    subjectId: "account-attribution-and-principal-liability",
    ref: "infrastructure/platform-runtime/agent-guardrails.ts:208-319",
    fragments: ["humanPresentRequired", "per-order limit", "daily-cap", "monthly-cap"],
  },
  {
    id: "consent-revocation",
    subjectId: "suspension-and-revocation",
    ref: "docs/architecture/ucp-agent-commerce.md:11-15,83-87",
    fragments: ["listing and revoking Linked Platform Authorizations", "revoke platform consent"],
  },
  {
    id: "runtime-refusal-checks",
    subjectId: "suspension-and-revocation",
    ref: "infrastructure/platform-runtime/mcp-contracts.ts:158-238",
    fragments: ["allowed: false", "Missing required permission", "Confirmation is required"],
  },
  {
    id: "artifact-v2-posture",
    subjectId: "changes-and-versioning",
    ref: "bounded-contexts/public-presence/features/policies/domain/agent-connector-terms.ts#publication-metadata",
    fragments: ['version: "v2"', 'publicationStatus: "approved-not-in-effect"', "effectiveAt: null"],
  },
  {
    id: "counsel-gated-version",
    subjectId: "changes-and-versioning",
    ref: "bounded-contexts/public-presence/features/policies/domain/policy-artifact.ts#publication-readiness",
    fragments: ["publication status must be published", "counsel approval reference", "isConsentActivatable"],
  },
] as const satisfies readonly {
  id: string;
  subjectId: AgentConnectorTermsSubjectId;
  ref: string;
  fragments: readonly string[];
}[];

function readCitedText(ref: string): string {
  if (ref.includes("#")) {
    const { text, error } = readCitedSourceSlice(repoRoot, ref);
    if (text === undefined) throw new Error(`${ref}: ${error}`);
    return text;
  }
  const separator = ref.lastIndexOf(":");
  const path = ref.slice(0, separator);
  const lines = readFileSync(resolve(repoRoot, path), "utf8").split(/\r?\n/);
  return ref
    .slice(separator + 1)
    .split(",")
    .map((part) => {
      const [startRaw, endRaw] = part.split("-");
      const start = Number(startRaw);
      const end = endRaw ? Number(endRaw) : start;
      return lines.slice(start - 1, end).join("\n");
    })
    .join("\n");
}

function sectionOf(
  artifact: PublicPolicyArtifact = agentConnectorTermsPolicyArtifact,
  subjectId: string,
): PublicPolicySection {
  const section = artifact.sections.find((candidate) => candidate.id === subjectId);
  if (!section) throw new Error(`missing Agent Connector Terms subject '${subjectId}'`);
  return section;
}

function withSection(
  subjectId: AgentConnectorTermsSubjectId,
  change: (section: PublicPolicySection) => PublicPolicySection,
): PublicPolicyArtifact {
  return {
    ...agentConnectorTermsPolicyArtifact,
    sections: agentConnectorTermsPolicyArtifact.sections.map((section) =>
      section.id === subjectId ? change(section) : section,
    ),
  };
}

function withAgentArtifact(artifact: PublicPolicyArtifact): readonly PublicPolicyRegistryEntry[] {
  return publicPolicyRegistry.map((entry) =>
    entry.artifact.metadata.policyKey === "agent-connector-terms"
      ? ({ ...entry, artifact } as PublicPolicyRegistryEntry)
      : entry,
  );
}

function approvedArtifact(): PublicPolicyArtifact {
  return {
    ...agentConnectorTermsPolicyArtifact,
    metadata: {
      ...agentConnectorTermsPolicyArtifact.metadata,
      publicationStatus: "published",
      effectiveAt: "2026-09-01T00:00:00.000Z",
      counselApprovalReference: "SYNTHETIC-COUNSEL-APPROVAL-REFERENCE",
      rolloutJurisdictionsOrProductLimits: ["Synthetic reviewed scope."],
    },
    sections: agentConnectorTermsPolicyArtifact.sections.map((section) => ({
      ...section,
      reviewStatus: "counsel-approved" as const,
    })),
  };
}

function sourceEntailmentErrors(artifact: PublicPolicyArtifact): readonly string[] {
  return assertionToSourceMatrix.flatMap((row) => {
    const section = artifact.sections.find((candidate) => candidate.id === row.subjectId);
    if (!section) return [`${row.subjectId}/${row.id}: missing subject`];
    const refs = [
      ...section.reviewManifest.productTruthRefs,
      ...section.reviewManifest.assumptions.map(({ evidenceRef }) => evidenceRef),
    ];
    if (!refs.includes(row.ref)) return [`${row.subjectId}/${row.id}: missing exact supporting citation '${row.ref}'`];
    const citedText = readCitedText(row.ref);
    return row.fragments
      .filter((fragment) => !citedText.includes(fragment))
      .map((fragment) => `${row.subjectId}/${row.id}: cited text does not entail '${fragment}'`);
  });
}

function candidateContractErrors(artifact: PublicPolicyArtifact): readonly string[] {
  const errors = [...validatePublicPolicyArtifactStructure(artifact), ...sourceEntailmentErrors(artifact)];
  const ids = artifact.sections.map((section) => section.id);
  if (JSON.stringify(ids) !== JSON.stringify(expectedSubjects)) errors.push("ordered six-subject partition drifted");
  if (ids.includes("agent-connector-terms-scope")) errors.push("superseded stub predecessor remains");

  if (
    artifact.metadata.version !== "v2" ||
    artifact.metadata.publicationStatus !== "approved-not-in-effect" ||
    artifact.metadata.ownerApprovalReference !== "todd-ruling-4388-6115402920" ||
    artifact.metadata.effectiveAt !== null ||
    artifact.metadata.counselApprovalReference !== null ||
    artifact.metadata.launchRequired !== true
  ) {
    errors.push("owner-approved v2 publication posture drifted");
  }

  const seenTitles = new Set<string>();
  for (const subjectId of expectedSubjects) {
    const section = artifact.sections.find((candidate) => candidate.id === subjectId);
    if (!section) {
      errors.push(`${subjectId}: missing subject`);
      continue;
    }
    if (!section.draftText.trim()) errors.push(`${subjectId}: blank draftText`);
    if (section.reviewStatus !== "owner-approved") errors.push(`${subjectId}: review status drifted`);
    if (!section.title.trim() || section.title === section.id || !/^[A-Z]/.test(section.title)) {
      errors.push(`${subjectId}: title must be non-empty sentence case and distinct from id`);
    }
    const titleKey = section.title.trim().toLowerCase();
    if (seenTitles.has(titleKey)) errors.push(`${subjectId}: duplicate title`);
    seenTitles.add(titleKey);

    for (const literal of declaredForbiddenLiterals) {
      if (section.title.toLowerCase().includes(literal) || section.draftText.toLowerCase().includes(literal)) {
        errors.push(`${subjectId}: forbidden literal '${literal}'`);
      }
    }
    for (const fragment of subjectContract[subjectId].propositionFragments) {
      if (!section.draftText.toLowerCase().includes(fragment.toLowerCase())) {
        errors.push(`${subjectId}: missing proposition '${fragment}'`);
      }
    }
    const questions = section.reviewManifest.openQuestions.join(" ");
    for (const fragment of subjectContract[subjectId].questionFragments) {
      if (!questions.toLowerCase().includes(fragment.toLowerCase())) {
        errors.push(`${subjectId}: missing counsel question '${fragment}'`);
      }
    }
  }

  const expectedClaims = new Map<string, string>([
    ["account-attribution-and-principal-liability", responsibilityClaimId],
    ["suspension-and-revocation", sanctionClaimId],
  ]);
  for (const section of artifact.sections) {
    const expectedClaim = expectedClaims.get(section.id);
    const manifestClaims = (section.reviewManifest.canonicalClaims ?? []).map(({ claimId }) => claimId);
    const disclosures = (section.claimDisclosures ?? []).map(({ claimId }) => claimId);
    const expected = expectedClaim ? [expectedClaim] : [];
    if (JSON.stringify(manifestClaims) !== JSON.stringify(expected))
      errors.push(`${section.id}: canonical claim enrollment drifted`);
    // The owner decided both claims, so no section may still print the "unresolved" disclosure.
    if (disclosures.length > 0) errors.push(`${section.id}: claim disclosure enrollment drifted`);
    for (const claim of section.reviewManifest.canonicalClaims ?? []) {
      if (claim.productTruthRefs.length !== 0) errors.push(`${section.id}: owner-decided claim given product evidence`);
    }
  }

  const completeDraft = artifact.sections.map(({ draftText }) => draftText).join("\n");
  for (const pattern of [
    /account holder (?:bears|accepts|has) (?:the )?(?:responsibility|liability|consequences)/i,
    /(?:Chase Sets|we) (?:may|can) (?:suspend|disable|revoke|close)[^.]*(?:agent|account)/i,
    /you are responsible for (?:everything|anything|all|every)/i,
    /planned tools? (?:are|is) (?:available|callable|shipped)/i,
    /Chase Sets controls the external (?:UCP )?agent host/i,
    /Developer Portal is an executable connector/i,
  ]) {
    if (pattern.test(completeDraft)) errors.push(`governed or future proposition asserted: ${pattern}`);
  }

  return errors;
}

describe("agent connector terms: complete text", () => {
  it("contains exactly the six subjects with complete counsel manifests", () => {
    expect(requiredAgentConnectorTermsSubjectIds).toEqual(expectedSubjects);
    expect(agentConnectorTermsPolicyArtifact.sections.map(({ id }) => id)).toEqual(expectedSubjects);
    expect(candidateContractErrors(agentConnectorTermsPolicyArtifact)).toEqual([]);
  });

  it.each(expectedSubjects)("keeps '%s' non-blank, owner-approved, and closed-schema valid", (subjectId) => {
    const section = sectionOf(agentConnectorTermsPolicyArtifact, subjectId);
    expect(section.draftText.trim().length, subjectId).toBeGreaterThan(0);
    expect(section.reviewStatus).toBe("owner-approved");
    expect(
      candidateContractErrors(agentConnectorTermsPolicyArtifact).filter((error) => error.includes(subjectId)),
    ).toEqual([]);
  });

  it("is v2, approved by the owner, launch-required, and non-activatable", () => {
    expect(agentConnectorTermsPolicyArtifact.metadata).toEqual({
      policyKey: "agent-connector-terms",
      version: "v2",
      locale: "en",
      href: "/agent-terms",
      publicationStatus: "approved-not-in-effect",
      effectiveAt: null,
      counselApprovalReference: null,
      ownerApprovalReference: "todd-ruling-4388-6115402920",
      rolloutJurisdictionsOrProductLimits: ["Orders shipped within the United States, before general availability."],
      launchRequired: true,
    });
    expect(isConsentActivatable(agentConnectorTermsPolicyArtifact, expectedSubjects)).toBe(false);
    expect(evaluatePublicPolicyPublicationReadiness(agentConnectorTermsPolicyArtifact, expectedSubjects).ready).toBe(
      false,
    );
    expect(evaluatePublicPolicyPublicationReadiness(approvedArtifact(), expectedSubjects)).toEqual({
      ready: true,
      errors: [],
    });
  });

  it.each(expectedSubjects)("negative control: dropping '%s' fails naming that subject", (subjectId) => {
    const mutant: PublicPolicyArtifact = {
      ...agentConnectorTermsPolicyArtifact,
      sections: agentConnectorTermsPolicyArtifact.sections.filter((section) => section.id !== subjectId),
    };
    expect(candidateContractErrors(mutant).join("\n")).toContain(subjectId);
  });

  it.each(expectedSubjects)("negative control: blanking '%s' draft text fails naming that subject", (subjectId) => {
    const mutant = withSection(subjectId, (section) => ({ ...section, draftText: "   " }));
    expect(candidateContractErrors(mutant).join("\n")).toContain(`${subjectId}: blank draftText`);
  });

  it.each(expectedSubjects)(
    "negative control: removing '%s' proposition coverage fails naming that subject",
    (subjectId) => {
      const fragment = subjectContract[subjectId].propositionFragments[0];
      const mutant = withSection(subjectId, (section) => ({
        ...section,
        draftText: section.draftText.replace(fragment, "[removed proposition]"),
      }));
      expect(candidateContractErrors(mutant).join("\n")).toContain(`${subjectId}: missing proposition '${fragment}'`);
    },
  );

  it.each(expectedSubjects)(
    "negative control: removing '%s' counsel questions fails naming that subject",
    (subjectId) => {
      const mutant = withSection(subjectId, (section) => ({
        ...section,
        reviewManifest: { ...section.reviewManifest, openQuestions: [] },
      }));
      expect(candidateContractErrors(mutant).join("\n")).toContain(`${subjectId}: missing counsel question`);
    },
  );

  it("rejects duplicate-id, duplicate-title, unknown-field, publication-flip, stub, and forbidden-title mutants", () => {
    const duplicateId: PublicPolicyArtifact = {
      ...agentConnectorTermsPolicyArtifact,
      sections: agentConnectorTermsPolicyArtifact.sections.map((section, index) =>
        index === 1 ? { ...section, id: expectedSubjects[0] } : section,
      ),
    };
    expect(candidateContractErrors(duplicateId).join("\n")).toContain("duplicated");

    const duplicateTitle = withSection(expectedSubjects[1], (section) => ({
      ...section,
      title: sectionOf(agentConnectorTermsPolicyArtifact, expectedSubjects[0]).title,
    }));
    expect(candidateContractErrors(duplicateTitle).join("\n")).toContain(`${expectedSubjects[1]}: duplicate title`);

    const unknownField = withSection(
      expectedSubjects[0],
      (section) => ({ ...section, unknownLegalPosture: true }) as unknown as PublicPolicySection,
    );
    expect(candidateContractErrors(unknownField).join("\n")).toContain("unknownLegalPosture");

    const publicationFlip: PublicPolicyArtifact = {
      ...agentConnectorTermsPolicyArtifact,
      metadata: { ...agentConnectorTermsPolicyArtifact.metadata, publicationStatus: "published" },
    };
    expect(candidateContractErrors(publicationFlip).join("\n")).toContain("publication posture drifted");

    const stub: PublicPolicyArtifact = {
      ...agentConnectorTermsPolicyArtifact,
      sections: [{ ...agentConnectorTermsPolicyArtifact.sections[0], id: "agent-connector-terms-scope" }],
    };
    expect(candidateContractErrors(stub).join("\n")).toContain("superseded stub predecessor remains");

    const forbiddenTitle = withSection(expectedSubjects[0], (section) => ({
      ...section,
      title: "You are fully responsible for connector access",
    }));
    expect(candidateContractErrors(forbiddenTitle).join("\n")).toContain(
      `${expectedSubjects[0]}: forbidden literal 'you are fully responsible for'`,
    );
  });
});

describe("agent connector terms: product truth and counsel boundary", () => {
  it.each(assertionToSourceMatrix)("reads exact supporting source text for $id", ({ subjectId, ref, fragments }) => {
    const section = sectionOf(agentConnectorTermsPolicyArtifact, subjectId);
    const registeredRefs = [
      ...section.reviewManifest.productTruthRefs,
      ...section.reviewManifest.assumptions.map(({ evidenceRef }) => evidenceRef),
    ];
    expect(registeredRefs, subjectId).toContain(ref);
    const citedText = readCitedText(ref);
    for (const fragment of fragments) expect(citedText, `${subjectId}/${ref}`).toContain(fragment);
  });

  it("keeps native MCP, external UCP, and Developer Portal discovery as three separately entailed assertions", () => {
    expect(assertionToSourceMatrix.slice(0, 3).map(({ id }) => id)).toEqual([
      "native-mcp",
      "external-ucp",
      "developer-portal-discovery",
    ]);
  });

  it("negative control: an adjacent but non-entailing citation fails the native MCP assertion", () => {
    const adjacent = "docs/architecture/ucp-agent-commerce.md:23-33";
    const adjacentText = readCitedText(adjacent);
    expect(adjacentText).not.toContain("controls the agent host");
    const mutant = withSection("account-attribution-and-principal-liability", (section) => ({
      ...section,
      reviewManifest: {
        ...section.reviewManifest,
        productTruthRefs: section.reviewManifest.productTruthRefs.map((ref) =>
          ref === assertionToSourceMatrix[0].ref ? adjacent : ref,
        ),
      },
    }));
    expect(
      sectionOf(mutant, "account-attribution-and-principal-liability").reviewManifest.productTruthRefs,
    ).not.toContain(assertionToSourceMatrix[0].ref);
    expect(sourceEntailmentErrors(mutant).join("\n")).toContain("native-mcp: missing exact supporting citation");
  });

  it.each([
    {
      name: "future-as-shipped",
      subjectId: "market-data-use" as const,
      sentence: "planned tools are callable today",
    },
    {
      name: "native-authority-applied-to-external-ucp",
      subjectId: "market-data-use" as const,
      sentence: "Chase Sets controls the external UCP agent host",
    },
    {
      name: "portal-as-executable",
      subjectId: "market-data-use" as const,
      sentence: "The Developer Portal is an executable connector",
    },
    {
      name: "holder-answers-for-everything",
      subjectId: "account-attribution-and-principal-liability" as const,
      sentence: "The Account holder bears responsibility for every action and consequence of an authorized agent.",
    },
  ])("negative control: $name fails independently", ({ subjectId, sentence }) => {
    const mutant = withSection(subjectId, (section) => ({
      ...section,
      draftText: `${section.draftText} ${sentence}`,
    }));
    expect(candidateContractErrors(mutant).some((error) => error.includes("governed or future proposition"))).toBe(
      true,
    );
  });
});

describe("agent connector terms: #6817 canonical claim consumption", () => {
  it("declares the two exact claims once, each in the section that states it", () => {
    expect(
      agentConnectorTermsPolicyArtifact.sections.flatMap((section) =>
        (section.reviewManifest.canonicalClaims ?? []).map((claim) => ({
          sectionId: section.id,
          claimId: claim.claimId,
          productTruthRefs: claim.productTruthRefs,
          disclosures: section.claimDisclosures,
        })),
      ),
    ).toEqual([
      {
        sectionId: "account-attribution-and-principal-liability",
        claimId: responsibilityClaimId,
        productTruthRefs: [],
        disclosures: undefined,
      },
      {
        sectionId: "suspension-and-revocation",
        claimId: sanctionClaimId,
        productTruthRefs: [],
        disclosures: undefined,
      },
    ]);
    expect(evaluateCanonicalClaimConsistency(publicPolicyRegistry, repoRoot)).toEqual([]);
  });

  it("negative control: moving an enrollment fails both exact subjects", () => {
    const account = sectionOf(agentConnectorTermsPolicyArtifact, "account-attribution-and-principal-liability");
    const other = sectionOf(agentConnectorTermsPolicyArtifact, "market-data-use");
    const mutant: PublicPolicyArtifact = {
      ...agentConnectorTermsPolicyArtifact,
      sections: agentConnectorTermsPolicyArtifact.sections.map((section) => {
        if (section.id === account.id) {
          return {
            ...section,
            reviewManifest: { ...section.reviewManifest, canonicalClaims: [] },
          };
        }
        if (section.id === other.id) {
          return {
            ...section,
            reviewManifest: { ...section.reviewManifest, canonicalClaims: account.reviewManifest.canonicalClaims },
          };
        }
        return section;
      }),
    };
    const errors = candidateContractErrors(mutant).join("\n");
    expect(errors).toContain("account-attribution-and-principal-liability: canonical claim enrollment drifted");
    expect(errors).toContain("market-data-use: canonical claim enrollment drifted");
  });

  it("negative control: an undeclared or reworded claim fails the whole-corpus consistency guard", () => {
    for (const change of [
      (section: PublicPolicySection) => ({
        ...section,
        reviewManifest: { ...section.reviewManifest, canonicalClaims: [] },
      }),
      (section: PublicPolicySection) => ({
        ...section,
        draftText: section.draftText.replace(
          "It does not include what an agent does outside that access or because our system failed, and it",
          "It",
        ),
      }),
    ]) {
      const mutant = withSection("account-attribution-and-principal-liability", change);
      expect(evaluateCanonicalClaimConsistency(withAgentArtifact(mutant), repoRoot)).toContainEqual(
        expect.objectContaining({
          policyKey: "agent-connector-terms",
          sectionId: "account-attribution-and-principal-liability",
          claimId: responsibilityClaimId,
        }),
      );
    }
  });

  it("negative control: a local unresolved-status override is rejected by the closed schema", () => {
    const mutant = withSection("account-attribution-and-principal-liability", (section) => ({
      ...section,
      reviewManifest: {
        ...section.reviewManifest,
        canonicalClaims: [{ claimId: responsibilityClaimId, productTruthRefs: [], status: "settled" } as never],
      },
    }));
    expect(validatePublicPolicyArtifactStructure(mutant).join("\n")).toContain("status");
  });

  it("negative control: every declared forbidden literal is red in an Agent title even though the corpus guard scans draftText", () => {
    for (const literal of declaredForbiddenLiterals) {
      const mutant = withSection("market-data-use", (section) => ({
        ...section,
        title: `Probe: ${literal}`,
      }));
      expect(candidateContractErrors(mutant).join("\n"), literal).toContain(`forbidden literal '${literal}'`);
    }
  });
});

const connectorGlossaryRef = "bounded-contexts/channels/GLOSSARY.md:21-32";

function connectorPairingQuestionErrors(section: PublicPolicySection): readonly string[] {
  const errors: string[] = [];
  if (/\bConnectors?\b|pairing/.test(section.draftText)) errors.push("the text describes Connectors");
  const questions = section.reviewManifest.openQuestions.filter((question) => question.includes("Connector Pairing"));
  if (questions.length !== 1) return [...errors, `expected one Connector Pairing question, found ${questions.length}`];
  const question = questions[0]!;
  if (!question.includes(`(${connectorGlossaryRef})`)) errors.push("Channels glossary ref missing");
  if (
    !question.includes("neither an agent nor a seller actor") ||
    /Connector is an? (?:authorized )?(?:software )?(?:agent|seller)/i.test(question)
  ) {
    errors.push("Connector classified as an agent or seller");
  }
  for (const fragment of [
    "Channels ships a Connector",
    "do not describe Connectors or Connector Pairing",
    "is a counsel question",
  ]) {
    if (!question.includes(fragment)) errors.push(`question lacks '${fragment}'`);
  }
  return errors;
}

describe("agent connector terms: Connector Pairing manifest question", () => {
  it("connector pairing manifest question preserves connector distinction", () => {
    const section = sectionOf(agentConnectorTermsPolicyArtifact, "account-attribution-and-principal-liability");
    expect(connectorPairingQuestionErrors(section)).toEqual([]);
    const glossary = readCitedText(connectorGlossaryRef);
    expect(glossary).toContain("## Connector\n");
    expect(glossary).toContain("It is neither an agent nor a seller actor.");
    expect(glossary).toContain("## Connector Pairing");
    expect(glossary).toContain("consumes a one-use, ten-minute pairing code");

    const omitted = {
      ...section,
      reviewManifest: {
        ...section.reviewManifest,
        openQuestions: section.reviewManifest.openQuestions.filter(
          (question) => !question.includes("Connector Pairing"),
        ),
      },
    };
    expect(connectorPairingQuestionErrors(omitted)).toEqual(["expected one Connector Pairing question, found 0"]);
    const misclassified = {
      ...section,
      reviewManifest: {
        ...section.reviewManifest,
        openQuestions: section.reviewManifest.openQuestions.map((question) =>
          question.replace("neither an agent nor a seller actor", "so a Connector is an authorized agent"),
        ),
      },
    };
    expect(connectorPairingQuestionErrors(misclassified)).toEqual(["Connector classified as an agent or seller"]);
    const draftChanged = { ...section, draftText: `${section.draftText} Connectors pair through Channels.` };
    expect(connectorPairingQuestionErrors(draftChanged)).toEqual(["the text describes Connectors"]);
  });
});
