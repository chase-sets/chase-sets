import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readCitedSourceSlice } from "../integrations/privacy-product-truth-inventory.mjs";
import {
  evaluatePublicPolicyPublicationReadiness,
  isConsentActivatable,
  validatePublicPolicyArtifactStructure,
} from "./policy-artifact";
import { numberedPolicyBlocks, policyMarkupErrors } from "./policy-markup";
import { publicPolicyRegistry } from "./policy-registry";

const repositoryRoot = path.resolve(import.meta.dirname, "../../../../..");

/** The five texts approved by the owner; only the agent terms are held back. */
const textVersions = {
  "terms-of-service": "v3",
  "privacy-policy": "v3",
  "seller-agreement": "v2",
  "payments-terms": "v3",
  "agent-connector-terms": "v2",
} as const;
type TextKey = keyof typeof textVersions;
const textKeys = Object.keys(textVersions) as TextKey[];

function entryOf(key: TextKey) {
  return publicPolicyRegistry.find(({ artifact }) => artifact.metadata.policyKey === key)!;
}

function sectionOf(key: TextKey, id: string) {
  const section = entryOf(key).artifact.sections.find((candidate) => candidate.id === id);
  if (section === undefined) throw new Error(`${key} has no section '${id}'`);
  return section;
}

function visibleTexts(key: TextKey): readonly Readonly<{ id: string; text: string }>[] {
  const { artifact } = entryOf(key);
  return [
    { id: "description", text: artifact.description },
    ...artifact.sections.map(({ id, title, draftText }) => ({ id, text: `${title}\n${draftText}` })),
  ];
}

describe.each(textKeys)("policy text: %s", (key) => {
  const { artifact, requiredSubjectIds } = entryOf(key);
  const published = key !== "agent-connector-terms";

  it("records only the approvals and publication dates given", () => {
    expect(artifact.metadata.ownerApprovalReference).toBe(
      key === "privacy-policy" ? "todd-ruling-4388-8285142938" : "todd-ruling-4388-6115402920",
    );
    expect(artifact.metadata).toMatchObject({
      version: textVersions[key],
      publicationStatus: published ? "published" : "approved-not-in-effect",
      effectiveAt: published ? "2027-01-03T06:00:00.000Z" : null,
      counselApprovalReference: null,
      launchRequired: true,
    });
    expect(artifact.sections.map(({ id }) => id)).toEqual(requiredSubjectIds);
    expect(new Set(artifact.sections.map(({ reviewStatus }) => reviewStatus))).toEqual(new Set(["owner-approved"]));
    expect(validatePublicPolicyArtifactStructure(artifact)).toEqual([]);
    for (const { id, text } of visibleTexts(key)) {
      expect(text, id).not.toMatch(
        /(?:counsel|lawyer|attorney|legal)[- ](?:approved|reviewed|review)|(?:approved|reviewed|checked) by (?:\w+ )?(?:counsel|lawyer|attorney)/i,
      );
      expect(text, id).not.toMatch(/\[[A-Z][A-Z0-9-]+\]|#\d{3,}|\bTODO\b|\bTBD\b/);
    }
  });

  it("is eligible for activation exactly when published", () => {
    const readiness = evaluatePublicPolicyPublicationReadiness(artifact, requiredSubjectIds);
    expect(readiness.ready).toBe(published);
    expect(isConsentActivatable(artifact, requiredSubjectIds)).toBe(published);
    if (published) {
      expect(readiness.errors).toEqual([]);
      return;
    }
    expect(readiness.errors).toHaveLength(2);
    expect(readiness.errors.join("\n")).toMatch(
      /publication status must be published\.\n.*publication requires an effective ISO timestamp\./,
    );
  });

  it("gives every section a scope, and says in an open question that no lawyer reviewed the riskiest ones", () => {
    for (const section of artifact.sections) {
      expect(section.reviewManifest.scopeNote.trim(), section.id).not.toBe("");
      expect(section.reviewManifest.decisionRefs, section.id).toContain(4388);
    }
    expect(JSON.stringify(artifact.sections)).toMatch(/[Cc]ounsel (?:should|must)/);
  });

  it("parses as numbered clauses with no stray markup", () => {
    expect(artifact.textFormat).toBe("numbered-clauses");
    expect(policyMarkupErrors(artifact.description)).toEqual([]);
    artifact.sections.forEach((section, index) => {
      expect(policyMarkupErrors(section.draftText), section.id).toEqual([]);
      const numbers = numberedPolicyBlocks(section.draftText, index).flatMap(({ number }) => number ?? []);
      expect(numbers, section.id).toEqual(numbers.map((_, clause) => `${index + 1}.${clause + 1}`));
    });
  });
});

/** Every "section 7", "sections 23 and 24" or "sections 7, 13 and 19 to 24" in a text, as single numbers. */
function citedSectionNumbers(text: string): readonly number[] {
  return [...text.matchAll(/\bsections? (\d+(?:(?:, | and | to )\d+)*)/gi)].flatMap(([, list]) =>
    list!.split(/, | and /).flatMap((part) => {
      const [first, last] = part.split(" to ").map(Number);
      return last === undefined ? [first!] : Array.from({ length: last - first! + 1 }, (_, step) => first! + step);
    }),
  );
}

describe("references between sections", () => {
  // What the texts mean by each number. A section that moves, or a number that changes, breaks this.
  const termsTitles: Readonly<Record<number, string>> = {
    1: "About these Terms",
    3: "Our role",
    6: "Prices, fees and taxes",
    7: "Payments, and our role as the seller's payment agent",
    9: "Order problems, returns and refunds",
    10: "Your wallet and payouts",
    11: "Software agents",
    13: "Your content and reviews",
    16: "Limits, suspension and closure by us",
    17: "Closing your account yourself",
    19: "What we do not promise",
    20: "Limits on what we can owe you",
    21: "If your actions lead to a claim against us",
    22: "Disputes between users",
    23: "Disputes with us: arbitration",
    24: "Governing law and courts",
    25: "Changes to these Terms",
    26: "Notices",
  };
  const privacyTitles: Readonly<Record<number, string>> = {
    1: "What we collect",
    2: "How we use it",
    3: "Accounts you connect from other marketplaces",
    4: "Who receives it",
    6: "Cookies and browser storage",
    7: "How long we keep it",
    8: "Your choices and rights",
  };

  it("point at the section the sentence means", () => {
    const terms = entryOf("terms-of-service").artifact.sections;
    for (const [number, title] of Object.entries(termsTitles)) expect(terms[Number(number) - 1]!.title).toBe(title);
    const privacy = entryOf("privacy-policy").artifact.sections;
    for (const [number, title] of Object.entries(privacyTitles)) expect(privacy[Number(number) - 1]!.title).toBe(title);

    const cited = (keys: readonly TextKey[]) =>
      [...new Set(keys.flatMap((key) => visibleTexts(key).flatMap(({ text }) => citedSectionNumbers(text))))].sort(
        (left, right) => left - right,
      );
    expect(cited(["terms-of-service", "seller-agreement", "payments-terms", "agent-connector-terms"])).toEqual(
      Object.keys(termsTitles).map(Number),
    );
    expect(cited(["privacy-policy"])).toEqual(Object.keys(privacyTitles).map(Number));
  });

  it("name the Terms whenever another document cites them", () => {
    for (const key of ["seller-agreement", "payments-terms", "agent-connector-terms"] as const) {
      for (const { id, text } of visibleTexts(key)) {
        for (const [reference] of text.matchAll(/\bsections? \d+(?:(?:, | and | to )\d+)*[^.]{0,13}/gi)) {
          expect(reference, `${key}#${id}`).toMatch(/\d of the Terms/);
        }
      }
    }
  });
});

describe("figures", () => {
  // Every amount, percentage and period in the texts. Rates and fees that a policy document owns stay out of them,
  // so a new figure has to be added here with the reason it may be stated.
  const figures: Readonly<Record<TextKey, Readonly<Record<string, readonly string[]>>>> = {
    "terms-of-service": {
      description: ["30 DAYS"], // the arbitration opt-out
      "listings-offers-and-contract-formation": ["30 days"], // the federal shipping rule's default
      "wallet-and-payouts": ["30 days"], // the owner's term for repaying a debt
      "suspension-closure-and-holds": ["180 days"], // the owner's limit on a hold
      "liability-limits": ["12 MONTHS", "US$100"], // the owner's cap
      "dispute-resolution-with-platform": ["45 days", "45 days", "$10,000", "25 or more", "30 days"], // #5681
      "changes-notice-and-acceptance": ["30 days"], // the owner's notice period
    },
    "privacy-policy": {
      "connected-marketplaces": ["180 days", "90 days"], // what Channels applies
      "cookies-and-analytics": ["14 days", "30 minutes"], // session and sign-up handoff
      retention: ["90 days", "180 days", "365 days"], // Channels and Customer Feedback
      "privacy-rights-and-requests": ["45 days", "45 days", "45 days", "45 days"], // the owner's answer times
      "state-supplements": ["12 months"], // the period California asks about
    },
    "seller-agreement": {
      // the INFORM Consumers Act's thresholds and notice
      "seller-eligibility-and-verification": ["200 or more", "$5,000", "12 months", "24 months", "$20,000", "10 days"],
      "fulfillment-obligations": ["30 days"], // the federal shipping rule's default
    },
    "payments-terms": {},
    "agent-connector-terms": {},
  };

  it.each(textKeys)("%s states only the listed ones", (key) => {
    const stated = Object.fromEntries(
      visibleTexts(key)
        .map(({ id, text }) => [
          id,
          text.match(
            /(?:US)?\$\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?(?:%|percent\b|(?:business )?(?:minute|hour|day|week|month|year)s?\b)|(?<![$,])\b\d+ or more\b/gi,
          ) ?? [],
        ])
        .filter(([, found]) => found!.length > 0),
    );
    expect(stated).toEqual(figures[key]);
  });
});

describe("sentences about the product", () => {
  const settlementGlossary = "bounded-contexts/settlement/GLOSSARY.md";
  const adjustments = "bounded-contexts/settlement/features/wallets/domain/wallet-adjustment.ts";
  // The sentence, the citation its section carries, and what the cited lines must still say.
  const pairs: readonly Readonly<{
    key: TextKey;
    section: string;
    sentence: string;
    ref: string;
    source: readonly string[];
  }>[] = [
    {
      key: "terms-of-service",
      section: "wallet-and-payouts",
      sentence: "We hold the money in our own account with Stripe",
      ref: "infrastructure/stripe-payments/index.ts#platform-held-charge",
      source: ['funds_strategy: "platform-held"'],
    },
    {
      key: "payments-terms",
      section: "processor-pass-through-and-collection-agent-role",
      sentence: "We hold it in Chase Sets' own Stripe account until it is paid out.",
      ref: "infrastructure/stripe-payments/index.ts#platform-held-charge",
      source: ['"/v1/payment_intents"', 'funds_strategy: "platform-held"'],
    },
    {
      key: "payments-terms",
      section: "processor-pass-through-and-collection-agent-role",
      sentence: "we send the money to your connected Stripe account, and Stripe sends it to your bank",
      ref: "infrastructure/stripe-connect/index.ts#connected-account-transfer",
      source: ["platform-held-on-demand-payout"],
    },
    {
      key: "terms-of-service",
      section: "wallet-and-payouts",
      sentence: "A second authorized person must approve each correction that our staff make by hand.",
      ref: `${adjustments}#assert-may-approve-wallet-adjustment`,
      source: ["cannot be approved by its requester"],
    },
    {
      key: "terms-of-service",
      section: "wallet-and-payouts",
      sentence: "If that leaves your balance below zero, we may pause your listings and payouts until it is repaid.",
      ref: `${settlementGlossary}#collections`,
      source: ["Collections pauses new listings", "Collections keeps payout requests paused"],
    },
    {
      key: "payments-terms",
      section: "chargebacks-and-disputes",
      sentence: "even if that takes your balance below zero",
      ref: `${settlementGlossary}#chargeback-clawback`,
      source: ["posted through Wallet commands and may create a negative available balance"],
    },
    {
      key: "payments-terms",
      section: "charge-timing-and-statement-descriptor",
      sentence: "We record your order first and then ask for payment.",
      ref: "bounded-contexts/checkout/features/sessions/api/route.ts#orders-created-before-payment-request",
      source: ["await recordOrders(checkoutOrders);", "createCheckoutPaymentThroughPayments("],
    },
    {
      key: "payments-terms",
      section: "termination-and-residual-obligations",
      sentence: "Refunds, disputes and amounts owed from earlier orders still have to be settled.",
      ref: "bounded-contexts/identity/features/accounts/api/account-closure.ts#close-account",
      source: ["wallet"],
    },
    {
      key: "terms-of-service",
      section: "payments-and-limited-payments-agent",
      sentence: "holding that money, making refunds from it, taking from it the amounts you owe under these Terms",
      ref: "bounded-contexts/payments/GLOSSARY.md#marketplace-checkout-fee",
      source: ["buyer-side payment-level marketplace fee"],
    },
    {
      key: "terms-of-service",
      section: "copyright-and-infringement",
      sentence:
        "Send a copyright notice or counter-notice to our designated agent, using the contact details and steps in",
      ref: "bounded-contexts/public-presence/features/help/domain/articles/intellectual-property-and-dmca.en.md#where-to-send-a-notice",
      source: ["Send DMCA notices for Chase Sets to the designated contact"],
    },
  ];

  it.each(pairs)("$key#$section: $sentence", ({ key, section, sentence, ref, source }) => {
    const { draftText, reviewManifest } = sectionOf(key, section);
    expect(draftText).toContain(sentence);
    expect(
      reviewManifest.productTruthRefs.flatMap((value) => value.split("; ")).map((value) => value.split(" (")[0]),
    ).toContain(ref);
    const slice = readCitedSourceSlice(repositoryRoot, ref);
    expect(slice.error).toBeUndefined();
    for (const marker of source) expect(slice.text).toContain(marker);
  });

  // A promise the product does not keep yet has to stay visible to whoever puts the text into effect.
  it.each([
    ["terms-of-service", "agreement-and-incorporated-policies", "#6119"],
    ["terms-of-service", "selling", "are not built (#5901 to #5905)"],
    ["terms-of-service", "wallet-and-payouts", "takes cards by default; US bank debits need a policy change"],
    ["terms-of-service", "electronic-agents-and-automated-access", "no operator action that stops one agent"],
    ["terms-of-service", "copyright-and-infringement", "registration-status-unverified"],
    ["terms-of-service", "suspension-closure-and-holds", "no code releases held money 180 days after the last order"],
    ["terms-of-service", "changes-notice-and-acceptance", "the operator must send that notice"],
    ["terms-of-service", "notices-and-electronic-communications", "#5900"],
    ["payments-terms", "wallet-balance", "takes cards by default; US bank debits need a policy change"],
    ["payments-terms", "tax-form-delivery", "#6049"],
    ["seller-agreement", "seller-eligibility-and-verification", "#5903"],
    ["seller-agreement", "taxes", "no code withholds it today"],
    ["privacy-policy", "privacy-rights-and-requests", "Nothing tracks the 45-day answer"],
    ["privacy-policy", "changes-to-this-policy", "the operator must send it"],
    ["agent-connector-terms", "suspension-and-revocation", "no operator action that stops one agent or program"],
  ] as const)("%s#%s records a gap: %s", (key, section, gap) => {
    expect(sectionOf(key, section).reviewManifest.openQuestions.join(" ")).toContain(gap);
  });
});

describe("subjects of the earlier versions", () => {
  // Where each subject of the version before went, with words that show the new section still covers it.
  const successors: Readonly<Record<TextKey, Readonly<Record<string, readonly [string, string]>>>> = {
    "terms-of-service": {
      "wallet-nature-custody-interest": ["wallet-and-payouts", "THE WALLET IS NOT A BANK ACCOUNT OR DEPOSIT"],
      "cash-equivalent-and-marketplace-credit": ["wallet-and-payouts", "**Promotional credit.**"],
      "adjustment-authority": ["wallet-and-payouts", "A second authorized person must approve"],
      "provisional-credits-and-reversals": ["wallet-and-payouts", "appears in your wallet history as its own entry"],
      setoff: ["wallet-and-payouts", "We may take these amounts from your wallet, including from later sales."],
      "negative-balances-and-restrictions": ["wallet-and-payouts", "leaves your balance below zero"],
      "history-notice-and-disputes": ["wallet-and-payouts", "If an entry looks wrong, tell us through support."],
      "suspension-closure-and-holds": ["suspension-closure-and-holds", "does not forfeit your money"],
      "effective-date-notice-and-acceptance": ["changes-notice-and-acceptance", "with its number and effective date"],
      "evidence-and-fair-use": ["order-problems-returns-and-refunds", "look at the evidence"],
      "marketplace-role-and-limited-payments-agent": ["payments-and-limited-payments-agent", "you appoint us"],
      "eligibility-and-accounts": ["eligibility-and-accounts", "You must be at least 18"],
      "listings-offers-and-contract-formation": [
        "listings-offers-and-contract-formation",
        "A sale contract between the buyer and the seller forms when we record the order.",
      ],
      "conduct-and-policy-incorporation": ["agreement-and-incorporated-policies", "**Other documents that apply.**"],
      "user-content-license": ["user-content-and-reviews", "non-exclusive, worldwide, royalty-free permission"],
      "electronic-agents-and-automated-access": ["electronic-agents-and-automated-access", "connect a software agent"],
      "electronic-communications-and-esign": [
        "notices-and-electronic-communications",
        "requires a separate consent before we give you a particular record only in electronic form",
      ],
      "disclaimers-and-liability-limits": ["liability-limits", "THE GREATER OF"],
      "user-vs-user-dispute-release": ["user-vs-user-dispute-release", "You release us from claims"],
      "dispute-resolution-with-platform": ["dispute-resolution-with-platform", "binding individual arbitration"],
      "governing-law-and-forum": ["governing-law-and-forum", "Kansas law governs these Terms"],
      "changes-notice-and-acceptance": ["changes-notice-and-acceptance", "at least 30 days before it takes effect"],
    },
    "privacy-policy": {
      "privacy-notice-scope": ["contact", "Chase Sets Limited, PO Box 164"],
      "data-categories-and-sources": ["data-categories-and-sources", "| Account and sign-in |"],
      "purposes-of-use": ["purposes-of-use", "We use personal information to:"],
      "recipients-and-disclosures": ["recipients-and-disclosures", "We share personal information only as follows:"],
      "stripe-managed-processing": ["recipients-and-disclosures", "| Stripe | To take payments"],
      "cookies-and-analytics": ["cookies-and-analytics", "We measure visits with our own tools."],
      "gpc-and-sale-share": ["gpc-and-sale-share", "Global Privacy Control"],
      "privacy-rights-and-requests": ["privacy-rights-and-requests", "**How to ask.**"],
      retention: ["retention", "We keep personal information for as long as we need it"],
      children: ["children", "We do not direct it to children"],
      "state-supplements": ["state-supplements", "**California.**"],
      "automated-decisionmaking-technology": ["automated-decisionmaking-technology", "Some checks run automatically:"],
    },
    "seller-agreement": {
      "seller-eligibility-and-verification": ["seller-eligibility-and-verification", "**Who is bound.**"],
      "listing-obligations": ["listing-obligations", "List an item only if you have it and may sell it."],
      "fulfillment-obligations": ["fulfillment-obligations", "**If you cannot fill an order.**"],
      "fees-and-deductions": ["fees-and-deductions", "**What we can recover.**"],
      "payouts-holds-and-reserves": ["fees-and-deductions", "We do not hold back an extra reserve."],
      taxes: ["taxes", "**Sales tax.**"],
      "buyer-data-use-restrictions": ["buyer-data-use-restrictions", "only to fill and support that order"],
      "off-platform-circumvention": ["off-platform-circumvention", "to avoid fees or protections"],
      "enforcement-and-termination": ["enforcement-and-termination", "how to ask us to look again"],
      "dispute-resolution": ["dispute-resolution", "There is one arbitration agreement between us."],
      "governing-law": ["dispute-resolution", "governing law and courts, also apply to this agreement"],
    },
    "payments-terms": {
      "processor-pass-through-and-collection-agent-role": [
        "processor-pass-through-and-collection-agent-role",
        "you have appointed us as your agent to collect buyers' payments",
      ],
      "charge-timing-and-statement-descriptor": ["charge-timing-and-statement-descriptor", "**Your statement.**"],
      "payout-timing-and-clearance": ["payout-timing-and-clearance", "**No promised date.**"],
      "payout-fee": ["payout-timing-and-clearance", "**Payout fee.**"],
      "holds-freezes-and-offsets": ["holds-freezes-and-offsets", "**Our holds.**"],
      "chargebacks-and-disputes": ["chargebacks-and-disputes", "the card network's rules decide the dispute"],
      "kyc-and-verification": ["kyc-and-verification", "Stripe collects and checks it"],
      "no-interest": ["wallet-balance", "it earns no interest"],
      "tax-form-delivery": ["tax-form-delivery", "Form 1099-K"],
      "errors-and-unauthorized-transactions": ["errors-and-unauthorized-transactions", "if you did not authorize it"],
      "termination-and-residual-obligations": ["termination-and-residual-obligations", "You can stop at any time."],
      "prepaid-balance": ["wallet-balance", "**Adding money.**"],
    },
    "agent-connector-terms": {
      "scope-and-definitions": ["account-attribution-and-principal-liability", "**You choose the access.**"],
      "account-attribution-and-principal-liability": [
        "account-attribution-and-principal-liability",
        "counts as done by you",
      ],
      "authentication-and-authorized-surfaces": ["permitted-purposes-and-rate-limits", "credentials issued to you"],
      "permitted-purposes-and-rate-limits": ["permitted-purposes-and-rate-limits", "stay within our limits"],
      "market-data-use": ["market-data-use", "train an artificial intelligence model on it"],
      "agent-transactions": ["account-attribution-and-principal-liability", "An agent cannot pay for an order"],
      "suspension-and-revocation": ["suspension-and-revocation", "We may limit or stop an agent"],
      "disclaimers-and-liability": ["disclaimers-and-liability", "you are responsible for it"],
      "changes-and-versioning": ["changes-and-versioning", "Our interfaces can change"],
    },
  };

  it.each(textKeys)("%s still covers each of them", (key) => {
    for (const [subject, [section, words]] of Object.entries(successors[key])) {
      expect(sectionOf(key, section).draftText, subject).toContain(words);
    }
  });
});

describe("links from other pages into a document", () => {
  const sources = [
    "bounded-contexts/settlement/features/payouts/ui/payout-request-panel.tsx",
    "deployables/corten-pilot/marketplace/src/views/money_page.rs",
    "deployables/corten-pilot/marketplace/src/views/withdraw_page.rs",
  ];

  it.each(sources)("%s names sections that exist", (source) => {
    const links = [...readFileSync(path.join(repositoryRoot, source), "utf8").matchAll(/"(\/[a-z-]+)#([a-z-]+)"/g)];
    expect(links.length).toBeGreaterThan(0);
    for (const [link, href, id] of links) {
      const entry = publicPolicyRegistry.find(({ artifact }) => artifact.metadata.href === href);
      expect(
        entry?.artifact.sections.map((section) => section.id),
        link,
      ).toContain(id);
    }
  });
});
