import path from "node:path";
import { describe, expect, it } from "vitest";
import { readCitedSourceSlice } from "../integrations/privacy-product-truth-inventory.mjs";
import { termsOfServicePolicyArtifact } from "./terms-of-service";
import {
  evaluateSellerAgreementPublicationReadiness,
  requiredSellerAgreementSubjectIds,
  sellerAgreementPolicyArtifact,
} from "./seller-agreement";

const repositoryRoot = path.resolve(import.meta.dirname, "../../../../..");

function sellerSection(id: string) {
  const section = sellerAgreementPolicyArtifact.sections.find((candidate) => candidate.id === id);
  if (section === undefined) throw new Error(`Seller Agreement has no section '${id}'`);
  return section;
}

const identityAccountDomain = "bounded-contexts/identity/features/accounts/domain/domain.ts";

function resolveIdentityCitation(reference: string) {
  const refs = reference.replace(/ \(.*$/, "").split("; ");
  return refs
    .map((ref) => {
      if (!ref.startsWith(`${identityAccountDomain}#`)) throw new Error(`Invalid Identity account citation: ${ref}`);
      const slice = readCitedSourceSlice(repositoryRoot, ref);
      if (slice.error !== undefined) throw new Error(`${ref}: ${slice.error}`);
      return slice.text;
    })
    .join("\n");
}

function sellerAgreementIdentityCitations() {
  const eligibility = sellerAgreementPolicyArtifact.sections.find(
    ({ id }) => id === "seller-eligibility-and-verification",
  )!;
  const enforcement = sellerAgreementPolicyArtifact.sections.find(({ id }) => id === "enforcement-and-termination")!;
  return [
    {
      name: "eligibility product truth",
      reference: eligibility.reviewManifest.productTruthRefs.find((reference) =>
        reference.includes("domain/domain.ts"),
      )!,
      symbols: ["SuspendAccountCommand", "Only active accounts can be suspended"],
    },
    {
      name: "eligibility assumption",
      reference: eligibility.reviewManifest.assumptions.find(({ evidenceRef }) =>
        evidenceRef.includes("domain/domain.ts"),
      )!.evidenceRef,
      symbols: ["SuspendAccount", "ReactivateAccount"],
    },
    {
      name: "enforcement product truth",
      reference: enforcement.reviewManifest.productTruthRefs.find((reference) =>
        reference.includes("domain/domain.ts"),
      )!,
      symbols: ["AccountSuspendedEvent", "AccountReactivatedEvent", "AccountClosedEvent", "lastEnforcementAction"],
    },
    {
      name: "enforcement assumption",
      reference: enforcement.reviewManifest.assumptions.find(({ evidenceRef }) =>
        evidenceRef.includes("domain/domain.ts"),
      )!.evidenceRef,
      symbols: ["AccountSuspendedEvent", "AccountEnforcementData", "enforcement"],
    },
  ];
}

describe("Seller Agreement policy artifact", () => {
  it("sends disputes, law and courts to the Terms and carries no second arbitration agreement", () => {
    const { draftText, reviewManifest } = sellerSection("dispute-resolution");
    expect(draftText).toBe(
      "Sections 23 and 24 of the Terms, on arbitration, class actions, governing law and courts, also apply to this agreement. There is one arbitration agreement between us. If you opt out of it under section 23 of the Terms, you have also opted out for this agreement.",
    );
    expect(termsOfServicePolicyArtifact.sections[22]!.id).toBe("dispute-resolution-with-platform");
    expect(termsOfServicePolicyArtifact.sections[23]!.id).toBe("governing-law-and-forum");
    // A second wording of the mechanics, the courts or the notice address could differ from the Terms.
    const text = sellerAgreementPolicyArtifact.sections.map((section) => section.draftText).join("\n");
    expect(text).not.toMatch(/American Arbitration|\bAAA\b|jury|small claims|Kansas|PO Box|legal@/i);
    expect(reviewManifest.decisionRefs).toEqual(expect.arrayContaining([5681, 5677]));
    expect(reviewManifest.openQuestions.join(" ")).toContain("Counsel must confirm that one arbitration agreement");
  });

  it.each(sellerAgreementIdentityCitations())("resolves the $name citation to its claimed Identity symbols", (row) => {
    const source = resolveIdentityCitation(row.reference);
    for (const symbol of row.symbols) {
      expect(source).toContain(symbol);
    }
  });

  it("rejects an adjacent unrelated source range for every Identity citation", () => {
    const unrelated = readCitedSourceSlice(repositoryRoot, `${identityAccountDomain}:27`).text!;
    for (const row of sellerAgreementIdentityCitations()) {
      expect(row.symbols.some((symbol) => unrelated.includes(symbol))).toBe(false);
    }
  });

  it("is a versioned, linkable, locale-specific artifact aligned to the canonical seller-agreement key", () => {
    expect(sellerAgreementPolicyArtifact.metadata).toMatchObject({
      policyKey: "seller-agreement",
      version: "v2",
      locale: "en",
      href: "/seller-agreement",
      publicationStatus: "published",
      effectiveAt: "2027-01-03T06:00:00.000Z",
      counselApprovalReference: null,
    });
  });

  it("carries decision references on every decision-sensitive subject", () => {
    for (const [id, decisions] of [
      ["seller-eligibility-and-verification", [5680]],
      ["payment-agent", [4388]],
      ["fees-and-deductions", [7818, 7819]],
      ["dispute-resolution", [5681]],
    ] as const) {
      expect(sellerSection(id).reviewManifest.decisionRefs, id).toEqual(expect.arrayContaining([...decisions]));
    }
  });

  it("makes the same payment-agent appointment as section 7 of the Terms", () => {
    const seller = sellerSection("payment-agent").draftText;
    const terms = termsOfServicePolicyArtifact.sections[6]!;
    expect(terms.id).toBe("payments-and-limited-payments-agent");
    for (const [inSeller, inTerms] of [
      [
        "You appoint Chase Sets as your agent to receive and process buyers' payments",
        "You appoint Chase Sets as your agent",
      ],
      ["however the buyer pays", "This covers every way a buyer can pay, including Chase Sets balance."],
      [
        "You hold us out to the public as accepting payments on your behalf.",
        "you hold us out to the public as accepting payments on your behalf",
      ],
      [
        "even if we do not pay it on to you, and you must then look only to us",
        "even if we do not pay the money on to the seller. The seller must then look only to us for it.",
      ],
      [
        "Spending your earnings afterward is a separate instruction that you give us each time.",
        "Spending your earnings afterward is a separate instruction that you give us each time",
      ],
      ["Section 7 of the Terms has the full appointment and its limits.", "**Limits of this role.**"],
    ] as const) {
      expect(seller).toContain(inSeller);
      expect(terms.draftText).toContain(inTerms);
    }
  });

  it("states seller duties as duties, never as checks the platform makes", () => {
    const listing = sellerSection("listing-obligations");
    expect(listing.draftText).toContain("List an item only if you have it and may sell it.");
    expect(listing.reviewManifest.openQuestions.join(" ")).toContain("The platform does not check it.");
    expect(sellerSection("off-platform-circumvention").reviewManifest.openQuestions.join(" ")).toContain(
      "no automated off-platform-circumvention detection",
    );
    expect(sellerSection("enforcement-and-termination").reviewManifest.openQuestions.join(" ")).toContain(
      "No structured in-product seller appeal workflow is shipped",
    );
    const text = sellerAgreementPolicyArtifact.sections.map(({ draftText }) => draftText).join("\n");
    expect(text).not.toMatch(
      /we (?:verify|check|detect|monitor)[^.]*(?:possession|circumvent|every listing)|appeal workflow/i,
    );
  });

  it("leaves every rate to the fee schedule and never charges the payment fee to the seller", () => {
    const { draftText, reviewManifest } = sellerSection("fees-and-deductions");
    expect(draftText).toContain("the [fee schedule](https://chasesets.com/sales-fees) set these");
    expect(draftText).toContain("Buyers pay the payment fee. We do not take it from your proceeds.");
    expect(draftText.replace(/[Ss]ection \d+ of the Terms/g, "")).not.toMatch(/\d/);
    expect(reviewManifest.productTruthRefs).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "bounded-contexts/settlement/features/payouts/domain/payout-policy.ts (settlement.payout-fee",
        ),
        expect.stringMatching(
          /^bounded-contexts\/settlement\/features\/payouts\/api\/payout-request-lifecycle\.ts#.*posting/,
        ),
        expect.stringContaining("bounded-contexts/settlement/features/payouts/ui/payout-request-panel.tsx"),
        "bounded-contexts/public-presence/features/help/domain/articles/sales-fees.en.md",
      ]),
    );
    expect(
      reviewManifest.openQuestions.some(
        (question) => /deducted from the requested amount/i.test(question) && /sufficient disclosure/i.test(question),
      ),
    ).toBe(true);
  });

  it("accepts a fully reviewed publication without changing the required subject taxonomy", () => {
    const readiness = evaluateSellerAgreementPublicationReadiness({
      ...sellerAgreementPolicyArtifact,
      metadata: {
        ...sellerAgreementPolicyArtifact.metadata,
        publicationStatus: "published",
        effectiveAt: "2026-09-01T00:00:00.000Z",
        counselApprovalReference: "LEGAL-SELLER-AGREEMENT-2026-08-15",
        rolloutJurisdictionsOrProductLimits: ["United States launch scope approved in the referenced record."],
      },
      sections: sellerAgreementPolicyArtifact.sections.map((section) => ({
        ...section,
        reviewStatus: "counsel-approved" as const,
      })),
    });

    expect(readiness).toEqual({ ready: true, errors: [] });
  });
});
