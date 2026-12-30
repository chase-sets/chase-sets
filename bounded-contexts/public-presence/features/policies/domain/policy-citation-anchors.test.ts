import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  computePrivacyCitedSourceDigest,
  readCitedSourceSlice,
} from "../integrations/privacy-product-truth-inventory.mjs";
import { foundersOfferTermsPolicyArtifact } from "./founders-offer-terms";
import { policyCitationAnchors } from "./policy-citation-anchors";
import { sellerAgreementPolicyArtifact } from "./seller-agreement";

const repoRoot = path.resolve(import.meta.dirname, "../../../../..");
const read = (_root: string, file: string) => readFileSync(path.join(repoRoot, file), "utf8");

const refsOf = (artifact: typeof sellerAgreementPolicyArtifact | typeof foundersOfferTermsPolicyArtifact) =>
  artifact.sections.flatMap(({ reviewManifest }) => [
    ...reviewManifest.productTruthRefs,
    ...reviewManifest.assumptions.map(({ evidenceRef }) => evidenceRef),
  ]);
const documentRefs = [...refsOf(sellerAgreementPolicyArtifact), ...refsOf(foundersOfferTermsPolicyArtifact)];
const namedRefs = [...new Set(documentRefs.flatMap((ref) => ref.match(/[\w./-]+\.(?:ts|md)#[\w-]+/g) ?? []))].sort();

describe("Seller Agreement and Founders Offer Terms citations", () => {
  it("cites no code by line number", () => {
    expect(documentRefs.filter((ref) => /\.\w+:\d/.test(ref))).toEqual([]);
  });

  it("names exactly the listed evidence, and each name resolves", () => {
    expect(namedRefs).toEqual(policyCitationAnchors.map(({ ref }) => ref).sort());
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
