import path from "node:path";
import { describe, expect, it } from "vitest";
import { readCitedSourceSlice } from "../integrations/privacy-product-truth-inventory.mjs";
import { isConsentActivatable } from "./policy-artifact";
import { policyPlainText } from "./policy-markup";
import {
  evaluateTermsOfServicePublicationReadiness,
  requiredTermsOfServiceSubjectIds,
  termsOfServicePolicyArtifact,
  type TermsOfServiceSubjectId,
} from "./terms-of-service";

// owner-approved-texts.test.ts holds the checks every approved document shares: approval, versions, figures,
// references between sections, and where each subject of v2 went.
const repositoryRoot = path.resolve(import.meta.dirname, "../../../../..");

function termsSection(sectionId: TermsOfServiceSubjectId) {
  const section = termsOfServicePolicyArtifact.sections.find((candidate) => candidate.id === sectionId);
  if (section === undefined) throw new Error(`Terms of Service artifact is missing section '${sectionId}'.`);
  return section;
}

/** The sections' words and their titles, without markup. */
const wholeText = termsOfServicePolicyArtifact.sections
  .map((section) => `${section.title}\n${policyPlainText(section.draftText)}`)
  .join("\n");

function citedText(reference: string): string {
  const slice = readCitedSourceSlice(repositoryRoot, reference.replace(/\s+\([^)]*\)$/, ""));
  if (slice.error !== undefined || slice.text === undefined) throw new Error(`${reference} — ${slice.error}`);
  return slice.text;
}

describe("Terms of Service policy artifact", () => {
  it("is the twenty-nine section text registered at /terms", () => {
    expect(termsOfServicePolicyArtifact.metadata).toMatchObject({
      policyKey: "terms-of-service",
      version: "v3",
      locale: "en",
      href: "/terms",
      rolloutJurisdictionsOrProductLimits: ["Orders shipped within the United States, before general availability."],
    });
    expect(requiredTermsOfServiceSubjectIds).toHaveLength(29);
  });

  it("draws attention to its role, its limits and arbitration before the first section", () => {
    const { description } = termsOfServicePolicyArtifact;
    expect(description).toContain("you buy it from the seller, not from Chase Sets (section 3)");
    expect(description).toContain("Sections 19 and 20 say what we do not promise and how much we can owe you.");
    expect(description).toContain("ARBITRATION AND CLASS ACTION WAIVER. SECTION 23 REQUIRES MOST DISPUTES WITH US");
    expect(description).toContain("YOU CAN OPT OUT WITHIN 30 DAYS.");
  });

  it("sets the clauses that must be conspicuous in capitals", () => {
    for (const [id, words] of [
      ["wallet-and-payouts", "THE WALLET IS NOT A BANK ACCOUNT OR DEPOSIT"],
      ["disclaimers", 'WE PROVIDE CHASE SETS "AS IS" AND "AS AVAILABLE".'],
      ["liability-limits", "WE ARE NOT LIABLE FOR INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL OR PUNITIVE DAMAGES"],
      ["dispute-resolution-with-platform", "NO JURY TRIAL AND NO CLASS ACTIONS."],
    ] as const) {
      expect(termsSection(id).draftText, id).toContain(words);
    }
  });

  it("accepts a fully reviewed publication without changing the required subject taxonomy", () => {
    const published = {
      ...termsOfServicePolicyArtifact,
      metadata: {
        ...termsOfServicePolicyArtifact.metadata,
        publicationStatus: "published" as const,
        effectiveAt: "2026-09-01T00:00:00.000Z",
        counselApprovalReference: "LEGAL-WALLET-TERMS-2026-08-15",
      },
      sections: termsOfServicePolicyArtifact.sections.map((section) => ({
        ...section,
        reviewStatus: "counsel-approved" as const,
      })),
    };
    expect(evaluateTermsOfServicePublicationReadiness(published)).toEqual({ ready: true, errors: [] });
    expect(isConsentActivatable(termsOfServicePolicyArtifact, requiredTermsOfServiceSubjectIds)).toBe(false);
  });
});

describe("Terms decisions and evidence", () => {
  it("states the ratified liability cap and what it does not cap", () => {
    const { draftText, reviewManifest } = termsSection("liability-limits");
    expect(draftText).toContain(
      "THE GREATER OF (A) ALL FEES YOU PAID US IN THE 12 MONTHS BEFORE THE CLAIM AROSE AND (B) US$100.",
    );
    expect(draftText).toContain("They do not apply to money we hold for you or owe you under these Terms");
    expect(draftText).toContain("They do not apply to our fraud, willful misconduct or gross negligence");
    expect(reviewManifest.decisionRefs).toContain(4388);
  });

  it("records the ratified legal-notice address and email with their sources", () => {
    const { draftText, reviewManifest } = termsSection("notices-and-electronic-communications");
    expect(draftText).toContain(
      "Send legal notices to legal@chasesets.com or to Chase Sets Limited, PO Box 164, Maize, KS 67101-0164, US.",
    );
    expect(reviewManifest.decisionRefs).toEqual(expect.arrayContaining([5677, 8668, 10299]));
    expect(reviewManifest.productTruthRefs).toEqual(
      expect.arrayContaining([
        "https://github.com/chase-sets/chase-sets/issues/8668#issuecomment-6043970242",
        "https://github.com/chase-sets/chase-sets/issues/10299#issuecomment-6883088071",
      ]),
    );
    expect(termsSection("governing-law-and-forum").draftText).toMatch(/^Kansas law governs these Terms/);
    expect(termsSection("governing-law-and-forum").reviewManifest.decisionRefs).toContain(5677);
  });

  it("keeps every ratified #5681 arbitration value and no unratified carve-out", () => {
    const { draftText, reviewManifest } = termsSection("dispute-resolution-with-platform");
    for (const value of [
      "Consumer Arbitration Rules",
      "For an individual claim of $10,000 or less, we pay all of the AAA's fees and the arbitrator's fees",
      "within 30 days after you first accept these Terms",
      "try in good faith to settle the matter for 45 days",
      "Either of us may bring an individual claim in small claims court instead",
      "If 25 or more similar claims are filed",
      "GIVE UP THE RIGHT TO A JURY TRIAL",
      "CLASS, COLLECTIVE OR REPRESENTATIVE ACTION",
    ]) {
      expect(draftText).toContain(value);
    }
    // #5681 ratified no court-injunction exception; adding one needs a new decision.
    expect(draftText).not.toMatch(/injuncti/i);
    expect(reviewManifest.decisionRefs).toContain(5681);
  });

  it("keeps money added by the user apart from earnings and promotional credit", () => {
    const { draftText, reviewManifest } = termsSection("wallet-and-payouts");
    expect(draftText).toContain("You cannot take added money as a payout, because payouts are for earnings.");
    expect(draftText).toContain("Promotional credit, if we ever offer it, has its own terms and cannot be paid out.");
    expect(reviewManifest.decisionRefs).toContain(7807);
    expect(reviewManifest.productTruthRefs).toContain(
      "https://github.com/chase-sets/chase-sets/issues/7807#issuecomment-5625822930",
    );
  });

  it("claims only the correction control the code enforces", () => {
    const { draftText, reviewManifest } = termsSection("wallet-and-payouts");
    const code = "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts";
    expect(draftText).toContain("A second authorized person must approve each correction that our staff make by hand.");
    expect(citedText(`${code}#assert-may-approve-wallet-adjustment`)).toContain("cannot be approved by its requester");
    // ADR 0020's common-control case is not enforced, so the text must not promise it.
    expect(draftText).not.toMatch(/common control|own account[^.]*approv|no one who benefits/i);
    expect(reviewManifest.openQuestions.join(" ")).toContain("common-control case is not enforced by code");
  });

  it("never names the buyer's payment fee as a seller deduction", () => {
    const fees = termsSection("prices-fees-and-taxes").draftText;
    expect(fees).toContain("The payment fee is a marketplace fee that we charge once for each payment.");
    expect(fees).toContain("**Sales fee.** Sellers pay a sales fee on each item sold.");
    expect(wholeText).not.toMatch(/payment fee[^.]*(?:from|out of) (?:the seller's|your) (?:proceeds|earnings)/i);
    expect(citedText("bounded-contexts/payments/GLOSSARY.md#marketplace-checkout-fee")).toContain(
      "buyer-side payment-level marketplace fee",
    );
  });

  it("sends copyright notices to the designated agent and other complaints to the legal address", () => {
    const { draftText, reviewManifest } = termsSection("copyright-and-infringement");
    expect(draftText).toMatch(/\*\*Copyright\.\*\* Send a copyright notice or counter-notice to our designated agent/);
    expect(draftText).toMatch(/\*\*Other rights\.\*\* Send trademark and other .* to legal@chasesets\.com\./);
    expect(draftText.split("**Other rights.**")[0]).not.toContain("legal@chasesets.com");
    expect(reviewManifest.openQuestions.join(" ")).toContain("registration still has to be proved");
  });

  it("describes a market-following offer as the code sets it, with a question for counsel", () => {
    const { draftText, reviewManifest } = termsSection("listings-offers-and-contract-formation");
    const ref = "bounded-contexts/pricing/GLOSSARY.md#market-following-offer-target";
    expect(draftText).toContain("that price is never above the limit you set");
    expect(reviewManifest.openQuestions.filter((question) => question.includes(`(${ref})`))).toHaveLength(1);
    expect(citedText(ref)).toContain("Pricing's proposed unit item amount for a buyer Offer");
  });

  it("promises nothing an earlier review found untrue", () => {
    for (const claim of [
      /accept, counter,? or decline/i,
      /right to receive a paper copy/i,
      /withdraw electronic-delivery consent/i,
      /optional authenticity-check service/i,
      /(?:we|Chase Sets) (?:guarantee|verif(?:y|ies)) (?:that )?(?:every|each|all) (?:listing|item|seller)/i,
    ]) {
      expect(wholeText).not.toMatch(claim);
    }
  });
});

describe("Terms citations of Identity", () => {
  const { reviewManifest } = termsSection("suspension-closure-and-holds");
  const isAccountDomain = (reference: string) => reference.includes("accounts/domain/domain.ts");
  const citations = [
    {
      name: "product truth",
      reference: reviewManifest.productTruthRefs.find(isAccountDomain)!,
      symbols: ["SuspendAccountCommand", "ReactivateAccountCommand", "CloseAccountCommand", "AccountStatus"],
    },
    {
      name: "assumption",
      reference: reviewManifest.assumptions.find(({ evidenceRef }) => isAccountDomain(evidenceRef))!.evidenceRef,
      symbols: ["AccountSuspendedEvent", "AccountClosedEvent", "lastEnforcementAction"],
    },
  ];

  it.each(citations)("resolves the $name citation to its claimed symbols", ({ reference, symbols }) => {
    for (const symbol of symbols) expect(citedText(reference)).toContain(symbol);
    const unrelated = citedText("bounded-contexts/identity/features/accounts/api/account-closure.ts#close-account");
    expect(symbols.some((symbol) => unrelated.includes(symbol))).toBe(false);
  });
});

describe("Terms on software agents", () => {
  const agents = termsSection("electronic-agents-and-automated-access");
  const accounts = termsSection("eligibility-and-accounts");

  it("limits what an agent does for its holder to the access given, in both places that say it", () => {
    expect(agents.draftText).toContain("What an agent does within the access you gave it counts as done by you");
    expect(agents.draftText).toContain("This stops when you remove its access.");
    expect(agents.draftText).toContain(
      "You are not responsible for something an agent does outside the access you gave it, or for something that happens because our system failed.",
    );
    expect(accounts.draftText).toContain("and for software agents as described in section 11");
    expect(accounts.draftText).not.toMatch(/all activity|everything that happens (?:in|on) your account/i);
  });

  it("says an agent cannot pay, and sends account consequences to the general rules", () => {
    expect(agents.draftText).toContain("An agent cannot pay for an order or add money to your wallet.");
    expect(agents.draftText).toContain(
      "We may restrict your account because of an agent's conduct only for the reasons, and in the way, described in section 16.",
    );
  });

  it("declares the shared claims where it states them, with no product evidence and an open question", () => {
    const declared = termsOfServicePolicyArtifact.sections.flatMap((section) =>
      (section.reviewManifest.canonicalClaims ?? []).map(({ claimId }) => `${section.id}: ${claimId}`),
    );
    expect(declared).toEqual(
      expect.arrayContaining([
        "eligibility-and-accounts: authorized-agent-principal-responsibility-and-liability-boundary",
        "electronic-agents-and-automated-access: authorized-agent-principal-responsibility-and-liability-boundary",
        "electronic-agents-and-automated-access: agent-access-and-agent-caused-account-sanction-boundary",
        "wallet-and-payouts: wallet-no-interest",
        "wallet-and-payouts: wallet-deposit-and-fdic-posture",
      ]),
    );
    for (const section of [agents, accounts]) {
      expect(section.reviewManifest.openQuestions.join(" ")).toContain("need");
      expect(section.reviewManifest.openQuestions.join(" ")).toContain("No lawyer has reviewed it");
    }
  });
});
