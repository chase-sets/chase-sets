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

describe("Seller Agreement and Founders Offer Terms citations", () => {
  it("cites no code by line number", () => {
    expect(documentRefs.filter((ref) => /\.\w+:\d/.test(ref))).toEqual([
      "bounded-contexts/marketplace/features/offers/domain/domain.ts#domain-d064e5a843; bounded-contexts/marketplace/features/offers/domain/domain.ts#domain-104cf5de02; bounded-contexts/marketplace/features/offers/domain/domain.ts:289",
      "bounded-contexts/platform-operations/features/support-requests/domain/domain.ts#domain-ef1f863c98; bounded-contexts/platform-operations/features/support-requests/domain/domain.ts#domain-751171112d; bounded-contexts/platform-operations/features/support-requests/domain/domain.ts#domain-ae7b7e5fcb; bounded-contexts/platform-operations/features/support-requests/domain/domain.ts:1508",
      "deployables/corten-pilot/public/src/home.rs:825",
      "docs/api/agent-connectors.md:18",
    ]);
  });

  it("names every policy citation, and each name resolves", () => {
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
    for (const { ref, token, after = 0 } of policyCitationAnchors) {
      expect(
        readCitedSourceSlice(repoRoot, ref, (root, file) => read(root, file).replaceAll(token, "")).error,
        ref,
      ).toBe("missing token");
      expect(
        readCitedSourceSlice(repoRoot, ref, (root, file) => {
          const source = read(root, file);
          const position = source.indexOf(token);
          const prefix = position > 0 && source[position - 1] !== "\n" ? "x" : "";
          return `${source}\n${prefix}${token}${"\n".repeat(after + 1)}`;
        }).error,
        ref,
      ).toBe("ambiguous token");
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
