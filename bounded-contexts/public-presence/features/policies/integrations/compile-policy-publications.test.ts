import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { publicPolicyRegistry, type PublicPolicyRegistryEntry } from "../domain/policy-registry";
import { renderPublicPolicyPublicationContracts } from "./compile-policy-publications.mjs";
import { computePrivacyCitedSourceDigest, readCitedSourceSlice } from "./privacy-product-truth-inventory.mjs";
import {
  colorModeWriters,
  privacyDerivedEvidence,
  privacyPilotEvidencedFacts,
  privacyProductTruthBindings,
} from "../domain/privacy-policy-product-truth";

const integrationsDirectory = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(integrationsDirectory, "../../..");
const repoRoot = resolve(integrationsDirectory, "../../../../..");
const compilerScript = resolve(integrationsDirectory, "compile-policy-publications.mjs");

const siblingPublicationModules = [
  "terms-of-service-publication.ts",
  "seller-agreement-publication.ts",
  "payments-terms-publication.ts",
  "agent-connector-terms-publication.ts",
  "authenticity-service-terms-publication.ts",
  "founders-offer-terms-publication.ts",
] as const;

/** Runs the real compiler entrypoint in a fresh process, so the Privacy
 *  cited-source digest is re-resolved from the working tree rather than
 *  reusing this process's memoized value. */
function runCompilerCheck(...sources: { path: string; content: string }[]) {
  const nodeArgs = [];
  if (sources.length) {
    // Feed large fixtures through stdin to the child only. Parallel inventory readers
    // still read the original file from the Git-indexed working tree.
    const preload = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";

      const { readFileSync } = fs;
      const overrides = new Map(JSON.parse(readFileSync(0, "utf8")).map(({path, content}) => [path, content]));
      fs.readFileSync = (path, options) =>
        options === "utf8" && overrides.has(path)
          ? overrides.get(path)
          : readFileSync(path, options);
      syncBuiltinESMExports();
    `;
    nodeArgs.push("--import", `data:text/javascript,${encodeURIComponent(preload)}`);
  }
  return spawnSync(process.execPath, [...nodeArgs, compilerScript, "--check"], {
    cwd: packageRoot,
    input: sources.length ? JSON.stringify(sources) : undefined,
    encoding: "utf8",
  });
}

function withEditedArtifact(policyKey: string): readonly PublicPolicyRegistryEntry[] {
  return withEditedArtifacts([policyKey]);
}

function withEditedArtifacts(policyKeys: readonly string[]): readonly PublicPolicyRegistryEntry[] {
  const editedKeys = new Set(policyKeys);
  return publicPolicyRegistry.map((entry) =>
    editedKeys.has(entry.artifact.metadata.policyKey)
      ? ({
          ...entry,
          artifact: {
            ...entry.artifact,
            description: `${entry.artifact.description} Content edit for the isolation control.`,
            sections: entry.artifact.sections.map((section) => ({
              ...section,
              draftText: `${section.draftText}\n\nOperative content edit for the isolation control.`,
              reviewManifest: {
                ...section.reviewManifest,
                scopeNote: `${section.reviewManifest.scopeNote} Edited for the isolation control.`,
              },
            })),
          },
        } as PublicPolicyRegistryEntry)
      : entry,
  );
}

function preAgentTermsDraftBaselineRegistry(): readonly PublicPolicyRegistryEntry[] {
  return publicPolicyRegistry.map((entry) => {
    if (entry.artifact.metadata.policyKey === "agent-connector-terms") {
      return {
        ...entry,
        requiredSubjectIds: ["agent-connector-terms-scope"],
        artifact: {
          ...entry.artifact,
          textFormat: undefined,
          metadata: {
            policyKey: "agent-connector-terms",
            version: "v1",
            locale: "en",
            href: "/agent-terms",
            publicationStatus: "counsel-review-required",
            effectiveAt: null,
            counselApprovalReference: null,
            rolloutJurisdictionsOrProductLimits: [],
            launchRequired: true,
          },
          title: "Agent connector terms",
          description:
            "This versioned artifact registers the Chase Sets agent connector terms in the public policy corpus. Its subject taxonomy and operative language are not yet drafted, and nothing in it takes effect before qualified counsel approves the final language, launch scope, and external approval reference.",
          sections: [
            {
              id: "agent-connector-terms-scope",
              title: "Agent connector terms scope",
              draftText: "",
              reviewStatus: "counsel-required" as const,
              reviewManifest: {
                scopeNote:
                  "Reserve the scope of the operative Chase Sets agent connector terms, covering authorized machine access to the marketplace through the published connector surface. Counsel-approved language is required before any of it takes effect.",
                decisionRefs: [],
                productTruthRefs: [],
                openQuestions: [
                  "Subject taxonomy and draft language are owned by issue #5690 (agent connector terms document slice).",
                ],
                assumptions: [],
              },
            },
          ],
        },
      } as unknown as PublicPolicyRegistryEntry;
    }

    if (entry.artifact.metadata.policyKey === "terms-of-service") {
      return {
        ...entry,
        artifact: {
          ...entry.artifact,
          sections: entry.artifact.sections.map((section) =>
            section.id === "electronic-agents-and-automated-access"
              ? {
                  ...section,
                  reviewManifest: {
                    ...section.reviewManifest,
                    productTruthRefs: section.reviewManifest.productTruthRefs.map((ref) =>
                      ref ===
                      "bounded-contexts/public-presence/features/developer-portal/domain/developer-manifest.ts#portal-url-base-url-developers; bounded-contexts/public-presence/features/developer-portal/domain/developer-manifest.ts#mcp"
                        ? "bounded-contexts/public-presence/features/developer-portal/domain/developer-manifest.ts:15,25-29"
                        : ref,
                    ),
                  },
                }
              : section,
          ),
        },
      } as PublicPolicyRegistryEntry;
    }

    return entry;
  });
}

function withPublishedSellerArtifact(
  draftText: string,
  options: Readonly<{ includeUnreviewedExtra?: boolean }> = {},
): readonly PublicPolicyRegistryEntry[] {
  return publicPolicyRegistry.map((entry) =>
    entry.artifact.metadata.policyKey === "seller-agreement"
      ? ({
          ...entry,
          artifact: {
            ...entry.artifact,
            metadata: {
              ...entry.artifact.metadata,
              publicationStatus: "published",
              effectiveAt: "2026-09-01T00:00:00.000Z",
              counselApprovalReference: "LEGAL-SELLER-TEST-2026-08-15",
              rolloutJurisdictionsOrProductLimits: ["Test-only reviewed launch scope."],
            },
            sections: [
              ...entry.artifact.sections.map((section) => ({
                ...section,
                draftText,
                reviewStatus: "counsel-approved" as const,
              })),
              ...(options.includeUnreviewedExtra
                ? [
                    {
                      id: "unreviewed-extra",
                      title: "Unreviewed extra",
                      draftText: "Test-only extra operative copy.",
                      reviewStatus: "counsel-required" as const,
                      reviewManifest: {
                        scopeNote: "Test-only extra review scope.",
                        decisionRefs: [],
                        productTruthRefs: [],
                        openQuestions: [],
                        assumptions: [],
                      },
                    },
                  ]
                : []),
            ],
          },
        } as PublicPolicyRegistryEntry)
      : entry,
  );
}

describe("named privacy evidence", () => {
  const app = resolve(repoRoot, "deployables/corten-pilot/marketplace/src/app.rs");
  const original = readFileSync(app, "utf8");
  const registration = ".pwa(pwa())";
  const authHttp = resolve(repoRoot, "bounded-contexts/auth/support/auth-support/http.ts");
  const authSource = readFileSync(authHttp, "utf8");
  const sessionWrite = "appendCookie(headers, AUTH_SESSION_COOKIE_NAME, sessionToken, {";

  it("keeps the entire publication current when only the positions of cited lines change", () => {
    const evidence = [
      ...[...privacyPilotEvidencedFacts, ...privacyDerivedEvidence].flatMap((fact) => fact.evidence),
      ...colorModeWriters,
    ];
    const files = new Set(evidence.map(({ ref }) => resolve(repoRoot, ref.split("#")[0])));
    const moved = [...files].map((path) => ({ path, content: "// moved\r\n\r\n" + readFileSync(path, "utf8") }));
    const result = runCompilerCheck(...moved);
    expect(result.status, result.stderr).toBe(0);
  });

  it("cites no product-truth binding by line number", () => {
    const refs = privacyProductTruthBindings.flatMap((binding) => binding.evidenceRefs);
    expect(refs.filter((ref) => !/^[^#:]+#[a-z][a-z0-9-]*$/.test(ref))).toEqual([]);
  });

  it("retains the payout policy's preceding lines and each site's full network-only list", () => {
    const market = "deployables/corten-pilot/marketplace/src/app.rs";
    const payout = readCitedSourceSlice(repoRoot, market + "#payout-policy");
    expect(payout.text?.split("\n")).toEqual([
      expect.stringContaining("url::payout_setup::area("),
      expect.stringContaining("views::PAYOUT_SETUP"),
      expect.stringContaining("stripe_connect(p)"),
    ]);
    for (const [path, length] of [
      [market, 12],
      ["deployables/corten-pilot/admin/src/site.rs", 10],
    ] as const) {
      const slice = readCitedSourceSlice(repoRoot, path + "#network-only");
      expect(slice.text?.split("\n")).toHaveLength(length);
      expect(slice.text?.startsWith("const NETWORK_ONLY")).toBe(true);
      expect(slice.text?.endsWith("];")).toBe(true);
    }
    expect(readCitedSourceSlice(repoRoot, market + "#unknown").error).toBeDefined();
  });

  it("stales the publication for a changed cited byte even with an intact token", () => {
    const changed = original.replace(registration, registration + "  ");
    const result = runCompilerCheck({ path: app, content: changed });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/stale generated module: .*privacy-policy-publication\.ts/);
  });

  it.each([
    ["a pilot", "missing token", app, original.replace(registration, "")],
    ["a pilot", "ambiguous token", app, original.replace(registration, registration.repeat(2))],
    ["a pilot", "outside the file", app, "stripe_connect(p)\n" + original.replace("stripe_connect(p)", "")],
    ["a derived", "missing token", authHttp, authSource.replace(sessionWrite, "")],
    ["a derived", "ambiguous token", authHttp, authSource.replace(sessionWrite, sessionWrite.repeat(2))],
  ])("refuses %s ref with %s rather than guessing a location", (_kind, reason, path, content) => {
    const result = runCompilerCheck({ path, content });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(reason);
  });
});

describe("public policy corpus compiler", () => {
  it("emits one generated metadata module per registry document plus the stable corpus index", async () => {
    const modules = await renderPublicPolicyPublicationContracts();

    expect(modules.map((module) => module.relativePath)).toEqual([
      "terms-of-service-publication.ts",
      "privacy-policy-publication.ts",
      "seller-agreement-publication.ts",
      "payments-terms-publication.ts",
      "agent-connector-terms-publication.ts",
      "authenticity-service-terms-publication.ts",
      "founders-offer-terms-publication.ts",
      "index.ts",
    ]);

    const terms = modules.find((module) => module.relativePath === "terms-of-service-publication.ts");
    expect(terms?.content).toContain('policyKey: "terms-of-service"');
    expect(terms?.content).toContain("as const satisfies PublicTermsOfServicePublicationMetadata");
    expect(terms?.content).toMatch(/contentFingerprint: "sha256:[a-f0-9]{64}"/);
    expect(terms?.content).toContain("consentActivatable: true");

    const index = modules.find((module) => module.relativePath === "index.ts");
    expect(index?.content).toContain("publicPolicyPublicationRecords");
  });

  it("payments-terms-v3-publication-record", async () => {
    const modules = await renderPublicPolicyPublicationContracts();
    const paymentsTerms = modules.find((module) => module.relativePath === "payments-terms-publication.ts");

    expect(paymentsTerms?.content).toContain('policyKey: "payments-terms"');
    expect(paymentsTerms?.content).toContain('version: "v3"');
    expect(paymentsTerms?.content).toContain('publicationStatus: "published"');
    expect(paymentsTerms?.content).toContain('effectiveAt: "2027-01-03T06:00:00.000Z"');
    expect(paymentsTerms?.content).toContain("counselApprovalReference: null");
    expect(paymentsTerms?.content).toContain("consentActivatable: true");
  });

  it("changes only the owned document module for a content-only edit with no metadata bump", async () => {
    const baseline = await renderPublicPolicyPublicationContracts();
    const editedRegistry = withEditedArtifact("seller-agreement");
    const editedSeller = editedRegistry.find((entry) => entry.artifact.metadata.policyKey === "seller-agreement");
    const baselineSeller = publicPolicyRegistry.find(
      (entry) => entry.artifact.metadata.policyKey === "seller-agreement",
    );
    expect(editedSeller?.artifact.metadata).toEqual(baselineSeller?.artifact.metadata);

    const regenerated = await renderPublicPolicyPublicationContracts(editedRegistry);

    const changed = regenerated.filter(
      (module) => baseline.find((entry) => entry.relativePath === module.relativePath)?.content !== module.content,
    );
    expect(changed.map((module) => module.relativePath)).toEqual(["seller-agreement-publication.ts"]);

    const index = regenerated.find((module) => module.relativePath === "index.ts");
    expect(index?.content).toBe(baseline.find((module) => module.relativePath === "index.ts")?.content);
  });

  it.each(["prose", "manifest"] as const)(
    "isolates charge-authority %s edits to two fingerprints without metadata or Privacy inventory changes",
    async (surface) => {
      const subjects = new Map([
        ["terms-of-service", "payments-and-limited-payments-agent"],
        ["payments-terms", "charge-timing-and-statement-descriptor"],
      ]);
      const digestBefore = computePrivacyCitedSourceDigest(repoRoot, privacyProductTruthBindings);
      const baseline = await renderPublicPolicyPublicationContracts();
      const editedRegistry = publicPolicyRegistry.map((entry) => ({
        ...entry,
        artifact: {
          ...entry.artifact,
          sections: entry.artifact.sections.map((section) =>
            section.id !== subjects.get(entry.artifact.metadata.policyKey)
              ? section
              : {
                  ...section,
                  ...(surface === "prose"
                    ? { draftText: `${section.draftText}\n\nSynthetic content-only control.` }
                    : {
                        reviewManifest: {
                          ...section.reviewManifest,
                          scopeNote: `${section.reviewManifest.scopeNote} Synthetic manifest-only control.`,
                        },
                      }),
                },
          ),
        },
      }));
      for (const [index, entry] of editedRegistry.entries()) {
        expect(entry.artifact.metadata).toEqual(publicPolicyRegistry[index].artifact.metadata);
      }
      const regenerated = await renderPublicPolicyPublicationContracts(editedRegistry);
      const changed = regenerated.filter(
        (module) =>
          baseline.find(({ relativePath }) => relativePath === module.relativePath)?.content !== module.content,
      );
      expect(changed.map(({ relativePath }) => relativePath)).toEqual([
        "terms-of-service-publication.ts",
        "payments-terms-publication.ts",
      ]);
      for (const module of changed) {
        const before = baseline.find(({ relativePath }) => relativePath === module.relativePath)!.content;
        const stripFingerprint = (content: string) =>
          content.replace(/contentFingerprint: "sha256:[a-f0-9]{64}"/, 'contentFingerprint: "<CONTENT-FINGERPRINT>"');
        expect(stripFingerprint(module.content)).toBe(stripFingerprint(before));
        expect(module.content).toContain("consentActivatable: true");
      }
      expect(regenerated).toHaveLength(8);
      expect(computePrivacyCitedSourceDigest(repoRoot, privacyProductTruthBindings)).toBe(digestBefore);
    },
  );

  it("isolates three simultaneous content-only edits to three fingerprint-only publication records", async () => {
    const editedPolicyKeys = ["terms-of-service", "privacy-policy", "authenticity-service-terms"] as const;
    const expectedChangedModules = [
      "terms-of-service-publication.ts",
      "privacy-policy-publication.ts",
      "authenticity-service-terms-publication.ts",
    ] as const;
    const baseline = await renderPublicPolicyPublicationContracts();
    const editedRegistry = withEditedArtifacts(editedPolicyKeys);

    for (const policyKey of editedPolicyKeys) {
      expect(
        editedRegistry.find((entry) => entry.artifact.metadata.policyKey === policyKey)?.artifact.metadata,
      ).toEqual(
        publicPolicyRegistry.find((entry) => entry.artifact.metadata.policyKey === policyKey)?.artifact.metadata,
      );
    }

    const regenerated = await renderPublicPolicyPublicationContracts(editedRegistry);
    const changed = regenerated.filter(
      (module) => baseline.find((entry) => entry.relativePath === module.relativePath)?.content !== module.content,
    );
    expect(changed.map((module) => module.relativePath)).toEqual(expectedChangedModules);

    const withoutFingerprint = (content: string | undefined) =>
      content?.replace(/contentFingerprint: "sha256:[a-f0-9]{64}"/, 'contentFingerprint: "<CONTENT-FINGERPRINT>"');
    for (const relativePath of expectedChangedModules) {
      const before = baseline.find((module) => module.relativePath === relativePath)?.content;
      const after = regenerated.find((module) => module.relativePath === relativePath)?.content;
      expect(after?.match(/contentFingerprint: "sha256:[a-f0-9]{64}"/)?.[0], relativePath).not.toBe(
        before?.match(/contentFingerprint: "sha256:[a-f0-9]{64}"/)?.[0],
      );
      expect(withoutFingerprint(after), relativePath).toBe(withoutFingerprint(before));
      expect(after, relativePath).toContain(
        `consentActivatable: ${relativePath !== "authenticity-service-terms-publication.ts"}`,
      );
    }

    for (const relativePath of [
      "seller-agreement-publication.ts",
      "payments-terms-publication.ts",
      "agent-connector-terms-publication.ts",
      "founders-offer-terms-publication.ts",
      "index.ts",
    ] as const) {
      expect(regenerated.find((module) => module.relativePath === relativePath)?.content, relativePath).toBe(
        baseline.find((module) => module.relativePath === relativePath)?.content,
      );
    }
  });

  it.each(["", "  \n\t"])(
    "compiles consentActivatable false when required operative copy is only %j",
    async (draftText) => {
      const modules = await renderPublicPolicyPublicationContracts(withPublishedSellerArtifact(draftText));
      const seller = modules.find((module) => module.relativePath === "seller-agreement-publication.ts");

      expect(seller?.content).toContain('publicationStatus: "published"');
      expect(seller?.content).toContain("consentActivatable: false");
    },
  );

  it("compiles consentActivatable true for the same published artifact with reviewed operative copy", async () => {
    const modules = await renderPublicPolicyPublicationContracts(
      withPublishedSellerArtifact("Reviewed operative test copy."),
    );
    const seller = modules.find((module) => module.relativePath === "seller-agreement-publication.ts");

    expect(seller?.content).toContain('publicationStatus: "published"');
    expect(seller?.content).toContain("consentActivatable: true");
  });

  it("compiles consentActivatable false for a published artifact with an unreviewed extra section", async () => {
    const modules = await renderPublicPolicyPublicationContracts(
      withPublishedSellerArtifact("Reviewed operative test copy.", { includeUnreviewedExtra: true }),
    );
    const seller = modules.find((module) => module.relativePath === "seller-agreement-publication.ts");

    expect(seller?.content).toContain('publicationStatus: "published"');
    expect(seller?.content).toContain("consentActivatable: false");
  });

  it("rejects nested unknown review-manifest fields through the compile path", async () => {
    const smuggled = publicPolicyRegistry.map((entry) =>
      entry.artifact.metadata.policyKey === "privacy-policy"
        ? ({
            ...entry,
            artifact: {
              ...entry.artifact,
              sections: entry.artifact.sections.map((section) => ({
                ...section,
                reviewManifest: { ...section.reviewManifest, internalNote: "smuggled" },
              })),
            },
          } as unknown as PublicPolicyRegistryEntry)
        : entry,
    );

    await expect(renderPublicPolicyPublicationContracts(smuggled)).rejects.toThrow(
      /unexpected field 'sections\['data-categories-and-sources'\]\.reviewManifest\.internalNote'/,
    );
  });

  it("rejects malformed metadata values through the compile path", async () => {
    const malformed = publicPolicyRegistry.map((entry) =>
      entry.artifact.metadata.policyKey === "payments-terms"
        ? ({
            ...entry,
            artifact: { ...entry.artifact, metadata: { ...entry.artifact.metadata, version: "v0" } },
          } as unknown as PublicPolicyRegistryEntry)
        : entry,
    );

    await expect(renderPublicPolicyPublicationContracts(malformed)).rejects.toThrow(/version must match/);
  });

  it("passes --check through the real compiler entrypoint and reports discovered generated modules", () => {
    const result = runCompilerCheck();

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("8/8 generated modules current (7 documents + index)");
  });

  it("isolates a Privacy content-only edit to Privacy's module and fingerprint", async () => {
    const baseline = await renderPublicPolicyPublicationContracts();
    const editedRegistry = withEditedArtifact("privacy-policy");
    const editedPrivacy = editedRegistry.find((entry) => entry.artifact.metadata.policyKey === "privacy-policy");
    const baselinePrivacy = publicPolicyRegistry.find(
      (entry) => entry.artifact.metadata.policyKey === "privacy-policy",
    );
    // A true content-only control: no metadata or version moves with it.
    expect(editedPrivacy?.artifact.metadata).toEqual(baselinePrivacy?.artifact.metadata);

    const regenerated = await renderPublicPolicyPublicationContracts(editedRegistry);
    const changed = regenerated.filter(
      (module) => baseline.find((entry) => entry.relativePath === module.relativePath)?.content !== module.content,
    );
    expect(changed.map((module) => module.relativePath)).toEqual(["privacy-policy-publication.ts"]);

    const fingerprintOf = (modules: readonly { relativePath: string; content: string }[]) =>
      modules
        .find((module) => module.relativePath === "privacy-policy-publication.ts")
        ?.content.match(/contentFingerprint: "(sha256:[a-f0-9]{64})"/)?.[1];
    expect(fingerprintOf(regenerated)).not.toBe(fingerprintOf(baseline));

    for (const sibling of [...siblingPublicationModules, "index.ts"]) {
      expect(regenerated.find((module) => module.relativePath === sibling)?.content, sibling).toBe(
        baseline.find((module) => module.relativePath === sibling)?.content,
      );
    }
  });

  it("isolates a Terms of Service content-only edit to the Terms module, leaving the other six and the index byte-identical", async () => {
    const baseline = await renderPublicPolicyPublicationContracts();
    const editedRegistry = withEditedArtifact("terms-of-service");
    const editedTerms = editedRegistry.find((entry) => entry.artifact.metadata.policyKey === "terms-of-service");
    const baselineTerms = publicPolicyRegistry.find(
      (entry) => entry.artifact.metadata.policyKey === "terms-of-service",
    );
    // A true content-only control: no metadata, version, or publication
    // posture moves with a section edit.
    expect(editedTerms?.artifact.metadata).toEqual(baselineTerms?.artifact.metadata);

    const regenerated = await renderPublicPolicyPublicationContracts(editedRegistry);
    const changed = regenerated.filter(
      (module) => baseline.find((entry) => entry.relativePath === module.relativePath)?.content !== module.content,
    );
    expect(changed.map((module) => module.relativePath)).toEqual(["terms-of-service-publication.ts"]);

    const termsSiblings = [
      "privacy-policy-publication.ts",
      "seller-agreement-publication.ts",
      "payments-terms-publication.ts",
      "agent-connector-terms-publication.ts",
      "authenticity-service-terms-publication.ts",
      "founders-offer-terms-publication.ts",
      "index.ts",
    ] as const;
    for (const sibling of termsSiblings) {
      expect(regenerated.find((module) => module.relativePath === sibling)?.content, sibling).toBe(
        baseline.find((module) => module.relativePath === sibling)?.content,
      );
    }

    // A content edit moves the fingerprint and nothing else: the artifact
    // stays approved by the owner and eligible for activation.
    const terms = regenerated.find((module) => module.relativePath === "terms-of-service-publication.ts");
    expect(terms?.content).toContain('publicationStatus: "published"');
    expect(terms?.content).toContain('effectiveAt: "2027-01-03T06:00:00.000Z"');
    expect(terms?.content).toContain("counselApprovalReference: null");
    expect(terms?.content).toContain("consentActivatable: true");
  });

  it("isolates the completed Agent draft and Terms citation re-pin to exactly their two generated records", async () => {
    const baseline = await renderPublicPolicyPublicationContracts(preAgentTermsDraftBaselineRegistry());
    const modules = await renderPublicPolicyPublicationContracts();
    const changed = modules.filter(
      (module) =>
        baseline.find((candidate) => candidate.relativePath === module.relativePath)?.content !== module.content,
    );
    expect(changed.map(({ relativePath }) => relativePath)).toEqual([
      "terms-of-service-publication.ts",
      "agent-connector-terms-publication.ts",
    ]);

    const fingerprint = (content: string | undefined) =>
      content?.match(/contentFingerprint: "(sha256:[a-f0-9]{64})"/)?.[1];
    expect(
      fingerprint(
        baseline.find(({ relativePath }) => relativePath === "agent-connector-terms-publication.ts")?.content,
      ),
    ).toBe("sha256:c527cca70b8e0f5055e8fc480f2deefc61629a422af3249dd452a192b06c5c98");
    // Baseline: current Terms with the electronic-agents-and-automated-access developer-manifest ref reverted.
    // Re-derived for #8667, the first Terms content edit since #7429; prior pin was on-disk Terms at bb85cc7a24^.
    // Re-derived again for the #9721 byte-identical Stripe payment citation relocations, and for the #9034
    // ratified-decision and shipped-control review-text reconciliation.
    // Re-derived with the same baseline registry after the legal-notice email and authority update:
    // [#9050 Fill the legal-notice email in the Terms, Seller Agreement and Privacy Policy drafts](https://github.com/chase-sets/chase-sets/issues/9050).
    // Re-derived for the Marketplace Checkout Fee glossary line move in
    // [#7864 Break the Auth and Payments dependency cycle and reject cycles in the structure gate](https://github.com/chase-sets/chase-sets/issues/7864).
    // Re-derived for the Identity account-domain citation shift that the required profile name check makes.
    // Re-derived for the payout review hold and whole-construct registration citations.
    // Re-derived with the inline card confirmation, Account Profile, and reservation-sweep citation changes.
    // Re-derived for the Ordering order-domain citation re-pin: one line fewer above the cited events with the
    // authenticity plan category removed, and two lines more that the recorded shipping rates had added unpinned.
    // Re-derived for the byte-identical registration form move to 419-584.
    // Re-derived for the Stripe charge-path citation after adding durable detach idempotency.
    // Re-derived for the byte-identical Marketplace glossary citation moves to 205-216 and 243-256, ten lines down
    // for the Certificate Number Format entry.
    // Re-derived for the glossary citation re-pins to the lines that hold the Order, Self-Service Purchase
    // Cancellation, Listing Evidence, Review, Report, Reported Content, Moderation Queue and Support Request
    // entries today.
    // Re-derived for the Wallet history citation's move to the Corten marketplace's money page, after
    // marketplace-web's money route was deleted.
    // Re-derived for the contracting-entity citation's move to the Corten public app's home page structured data,
    // after public-web's home route was deleted.
    // Re-derived for the on-demand transfer citation's end at 1156, where the transfer to the connected account
    // ends, now that a lookup of earlier transfers follows it.
    // Re-derived for the byte-identical Stripe charge-path citation move to 2007-2027.
    // Re-derived for the byte-identical moves of the Stripe charge-path citation to 2068-2088 and the Payments glossary
    // citation to 119-121, after lines were added above them for #9567.
    // Re-derived for the byte-identical moves of the Stripe charge-path citation to 1979-1999 and the on-demand transfer
    // citation to 997-1053, after the Stripe adapters' shared plumbing moved to stripe-config.
    // Re-derived for the byte-identical move of the Stripe charge-path citation to 1984-2004, after five lines were
    // added above it.
    // Re-derived for the moved Wallet Adjustment citations and the review note that an approver's own account is
    // refused too, once each approver approves in their own session.
    // Re-derived for citing the Stripe charge, the transfer and the seller's fees by name instead of by line.
    // Re-derived for the review note that every account of an operator is refused, not only the signed-in one.
    // Re-derived for citing the rest of the Terms' evidence by name instead of by line. The baseline still reverts
    // the developer-manifest citation, now from its two names, to the stale lines 15 and 25-29.
    // Re-derived for citing the Market-Following Offer Target entry by name inside its open question.
    // Re-derived for dropping the home page structured data from the contracting-entity evidence, which shows
    // none of the legal name, mailing address or legal email, and for citing what a support resolution records
    // in place of the line that imports its type.
    // Re-derived for Terms v2: the text says what the product does, and the owner approved it.
    // Re-derived for Terms v3: the rewritten text the owner approved, in numbered clauses.
    // Re-derived for the review note that US bank debits need a policy change. The clauses are unchanged.
    // Re-derived after recording the active copyright agent registration and the effective date.
    expect(
      fingerprint(baseline.find(({ relativePath }) => relativePath === "terms-of-service-publication.ts")?.content),
    ).toBe("sha256:5c29112521d6eca3c14a15b57b92e719acfc84ef13824ee1baf409513677fdf3");

    for (const module of changed) {
      const before = baseline.find((candidate) => candidate.relativePath === module.relativePath)?.content;
      expect(fingerprint(module.content), module.relativePath).not.toBe(fingerprint(before));
      const terms = module.relativePath === "terms-of-service-publication.ts";
      expect(module.content, module.relativePath).toContain(
        terms ? 'publicationStatus: "published"' : 'publicationStatus: "approved-not-in-effect"',
      );
      expect(module.content, module.relativePath).toContain(
        terms ? 'effectiveAt: "2027-01-03T06:00:00.000Z"' : "effectiveAt: null",
      );
      expect(module.content, module.relativePath).toContain("counselApprovalReference: null");
      expect(module.content, module.relativePath).toContain(`consentActivatable: ${terms}`);
    }

    for (const module of modules) {
      const onDisk = readFileSync(resolve(repoRoot, "contracts/public-docs/generated", module.relativePath), "utf8");
      expect(module.content, `${module.relativePath} on disk`).toBe(onDisk);
      if (!changed.some(({ relativePath }) => relativePath === module.relativePath)) {
        expect(module.content, `${module.relativePath} baseline isolation`).toBe(
          baseline.find((candidate) => candidate.relativePath === module.relativePath)?.content,
        );
      }
    }
  });

  it("negative control: reverting each fingerprint-owning citation repair stales exactly its derived module", async () => {
    const mutants = [
      {
        id: "C1",
        policyKey: "privacy-policy",
        sectionId: "children",
        carrier: "productTruthRef",
        before: "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts#minimum-age",
        after: "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts:345",
        module: "privacy-policy-publication.ts",
      },
      {
        id: "C2",
        policyKey: "privacy-policy",
        sectionId: "children",
        carrier: "assumptionEvidenceRef",
        before:
          "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts#minimum-age; bounded-contexts/auth/features/registration/ui/register-page.tsx:67-73,137-195,419-584",
        after:
          "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts:345; bounded-contexts/auth/features/registration/ui/register-page.tsx:67-73,137-195,419-584",
        module: "privacy-policy-publication.ts",
      },
      {
        id: "C3",
        policyKey: "authenticity-service-terms",
        sectionId: "condition-notes-and-disputes",
        carrier: "productTruthRef",
        before:
          "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts#user-vs-user-dispute-release",
        after: "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts:544-569",
        module: "authenticity-service-terms-publication.ts",
      },
      {
        id: "C4",
        policyKey: "authenticity-service-terms",
        sectionId: "liability-limits",
        carrier: "productTruthRef",
        before: "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts#authenticity-disclaimer",
        after: "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts:520",
        module: "authenticity-service-terms-publication.ts",
      },
      {
        id: "C5",
        policyKey: "authenticity-service-terms",
        sectionId: "liability-limits",
        carrier: "assumptionEvidenceRef",
        before: "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts#authenticity-disclaimer",
        after: "bounded-contexts/public-presence/features/policies/domain/terms-of-service.ts:520",
        module: "authenticity-service-terms-publication.ts",
      },
      {
        id: "C8",
        policyKey: "terms-of-service",
        sectionId: "agreement-and-incorporated-policies",
        carrier: "productTruthRef",
        before: "bounded-contexts/identity/features/consents/read-model/terms-acceptance.ts#acceptance-status-subject",
        after: "bounded-contexts/identity/features/consents/read-model/terms-acceptance.ts:15-48",
        module: "terms-of-service-publication.ts",
      },
      {
        id: "C9",
        policyKey: "terms-of-service",
        sectionId: "changes-notice-and-acceptance",
        carrier: "productTruthRef",
        before: "bounded-contexts/identity/features/consents/read-model/terms-acceptance.ts#acceptance-version-match",
        after: "bounded-contexts/identity/features/consents/read-model/terms-acceptance.ts:15-48",
        module: "terms-of-service-publication.ts",
      },
      {
        id: "C10",
        policyKey: "terms-of-service",
        sectionId: "changes-notice-and-acceptance",
        carrier: "assumptionEvidenceRef",
        before: "bounded-contexts/identity/features/consents/read-model/terms-acceptance.ts#acceptance-fail-closed",
        after: "bounded-contexts/identity/features/consents/read-model/terms-acceptance.ts:15-48",
        module: "terms-of-service-publication.ts",
      },
    ] as const;

    expect(runCompilerCheck().status).toBe(0);
    for (const mutant of mutants) {
      let replacementCount = 0;
      const revertedRegistry = publicPolicyRegistry.map((entry) =>
        entry.artifact.metadata.policyKey === mutant.policyKey
          ? ({
              ...entry,
              artifact: {
                ...entry.artifact,
                sections: entry.artifact.sections.map((section) =>
                  section.id === mutant.sectionId
                    ? {
                        ...section,
                        reviewManifest: {
                          ...section.reviewManifest,
                          productTruthRefs: section.reviewManifest.productTruthRefs.map((ref) => {
                            if (mutant.carrier !== "productTruthRef" || ref !== mutant.before) return ref;
                            replacementCount += 1;
                            return mutant.after;
                          }),
                          assumptions: section.reviewManifest.assumptions.map((assumption) => {
                            if (
                              mutant.carrier !== "assumptionEvidenceRef" ||
                              assumption.evidenceRef !== mutant.before
                            ) {
                              return assumption;
                            }
                            replacementCount += 1;
                            return { ...assumption, evidenceRef: mutant.after };
                          }),
                        },
                      }
                    : section,
                ),
              },
            } as PublicPolicyRegistryEntry)
          : entry,
      );
      expect(replacementCount, mutant.id).toBe(1);

      const regenerated = await renderPublicPolicyPublicationContracts(revertedRegistry);
      const staleModules = regenerated
        .filter((module) => {
          const committed = readFileSync(
            resolve(repoRoot, "contracts/public-docs/generated", module.relativePath),
            "utf8",
          );
          return module.content !== committed;
        })
        .map((module) => module.relativePath);
      expect(staleModules, mutant.id).toEqual([mutant.module]);
    }
    expect(runCompilerCheck().status).toBe(0);
  }, 120_000);

  it("stales only Privacy for a cited-source-only change, leaving every sibling and the index byte-identical", () => {
    // The cited byte range of one first-party cookie name binding. The edit is
    // whitespace-only inside the cited line: the AST, the derived subject, the
    // line count, and every sibling document are unchanged, so any staleness
    // can only come from Privacy's cited-source evidence digest.
    const citedModule = resolve(
      repoRoot,
      "bounded-contexts/marketplace/support/request-support/anonymous-listing-draft.ts",
    );
    const original = readFileSync(citedModule, "utf8");
    const marker =
      'export const MARKETPLACE_ANONYMOUS_LISTING_DRAFT_COOKIE_NAME = "chase_sets_anonymous_listing_drafts";';
    expect(original).toContain(marker);

    expect(runCompilerCheck().status).toBe(0);
    const stale = runCompilerCheck({
      path: citedModule,
      content: original.replace(marker, `${marker.slice(0, -1)}  ;`),
    });
    expect(readFileSync(citedModule, "utf8")).toBe(original);
    expect(stale.status).not.toBe(0);
    expect(stale.stderr).toContain("pnpm --filter @chase-sets/public-presence run compile:public-policies --fix");
    const staleModules = `${stale.stdout}${stale.stderr}`
      .split(/\r?\n/)
      .filter((line) => line.includes("stale generated module:"))
      .map((line) => line.slice(line.lastIndexOf("stale generated module:")).trim());
    expect(staleModules).toHaveLength(1);
    expect(staleModules[0]).toContain("privacy-policy-publication.ts");
    for (const sibling of [...siblingPublicationModules, "index.ts"]) {
      expect(staleModules[0], sibling).not.toContain(sibling);
    }
    expect(runCompilerCheck().status).toBe(0);
  }, 120_000);
});
