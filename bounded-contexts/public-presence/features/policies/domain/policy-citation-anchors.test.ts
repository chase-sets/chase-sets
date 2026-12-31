import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  computePrivacyCitedSourceDigest,
  readCitedSourceSlice,
} from "../integrations/privacy-product-truth-inventory.mjs";
import { policyCitationAnchors } from "./policy-citation-anchors";
import { publicPolicyRegistry } from "./policy-registry";

const repoRoot = path.resolve(import.meta.dirname, "../../../../..");
const read = (_root: string, file: string) => readFileSync(path.join(repoRoot, file), "utf8");

const documentRefs = publicPolicyRegistry.flatMap(({ artifact }) =>
  artifact.sections.flatMap(({ reviewManifest }) => [
    ...reviewManifest.productTruthRefs,
    ...reviewManifest.assumptions.map(({ evidenceRef }) => evidenceRef),
    ...(reviewManifest.canonicalClaims ?? []).flatMap(({ productTruthRefs }) => productTruthRefs),
  ]),
);
const namedRefs = [
  ...new Set(JSON.stringify(publicPolicyRegistry).match(/[\w./-]+\.(?:ts|tsx|md|rs)#[\w-]+/g) ?? []),
].sort();
const lineReferenceInText = /[\w./-]+\.(?:ts|tsx|md|rs|mjs|js|json|sql|yaml|yml):\d+(?:[-,]\d+)*/g;
// Line references still written inside open questions. Those sentences are fixed, so each one stays
// until its citation is decided. A new one, or one that goes, has to change this list.
const openQuestionLineReferences: Readonly<Record<string, readonly string[]>> = {
  "terms-of-service": [
    "bounded-contexts/settlement/features/wallets/api/wallet-adjustment-route.ts:583,628",
    "wallet-adjustment-route.ts:663",
  ],
  "payments-terms": ["settlement/GLOSSARY.md:158"],
};

describe("policy citation anchors", () => {
  it("keeps converted documents free of code line references", () => {
    const convertedPolicyKeys = new Set([
      "seller-agreement",
      "founders-offer-terms",
      "terms-of-service",
      "payments-terms",
    ]);
    for (const { artifact } of publicPolicyRegistry) {
      if (!convertedPolicyKeys.has(artifact.metadata.policyKey)) continue;
      const refs = artifact.sections.flatMap(({ reviewManifest }) => [
        ...reviewManifest.productTruthRefs,
        ...reviewManifest.assumptions.map(({ evidenceRef }) => evidenceRef),
        ...(reviewManifest.canonicalClaims ?? []).flatMap(({ productTruthRefs }) => productTruthRefs),
      ]);
      expect(
        refs.filter((ref) => /\.\w+:\d/.test(ref)),
        artifact.metadata.policyKey,
      ).toEqual([]);
      expect(
        artifact.sections.flatMap(({ reviewManifest }) =>
          reviewManifest.openQuestions.flatMap((question) => question.match(lineReferenceInText) ?? []),
        ),
        artifact.metadata.policyKey,
      ).toEqual(openQuestionLineReferences[artifact.metadata.policyKey] ?? []);
    }
  });

  it("names every converted citation, and each name resolves", () => {
    expect(policyCitationAnchors.map(({ ref }) => ref).every((ref) => namedRefs.includes(ref))).toBe(true);
    for (const ref of namedRefs) expect(readCitedSourceSlice(repoRoot, ref).error, ref).toBeUndefined();
  });

  it("finds the same text after the cited code moves", () => {
    for (const ref of namedRefs) {
      const moved = readCitedSourceSlice(repoRoot, ref, (root, file) => `// moved\r\n\r\n${read(root, file)}`);
      const current = readCitedSourceSlice(repoRoot, ref);
      expect(moved.text, ref).toBe(current.text);
      expect(moved.start, ref).toBe(current.start! + 2);
    }
  });

  it("refuses a name whose token is gone or occurs twice", () => {
    for (const { ref, token } of policyCitationAnchors) {
      expect(readCitedSourceSlice(repoRoot, ref, (root, file) => read(root, file).replace(token, "")).error, ref).toBe(
        "missing token",
      );
      expect(readCitedSourceSlice(repoRoot, ref, (root, file) => `${read(root, file)}\n${token}`).error, ref).toBe(
        "ambiguous token",
      );
    }
  });

  it("does not admit these names as privacy evidence", () => {
    const binding = {
      factId: "synthetic",
      classification: { noticeBoundary: "synthetic", factFamily: "synthetic" },
      inventorySubject: "synthetic",
      evidenceRefs: [policyCitationAnchors[0]!.ref],
      factualSummary: "synthetic",
      disclosures: [],
    };
    expect(() => computePrivacyCitedSourceDigest(repoRoot, [binding])).toThrow("not reviewed privacy evidence");
  });
});
