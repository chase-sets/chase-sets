import type { PublicPolicyArtifact } from "./policy-artifact";

export const requiredAgentConnectorTermsSubjectIds = [
  "account-attribution-and-principal-liability",
  "permitted-purposes-and-rate-limits",
  "market-data-use",
  "changes-and-versioning",
  "suspension-and-revocation",
  "disclaimers-and-liability",
] as const;

export type AgentConnectorTermsSubjectId = (typeof requiredAgentConnectorTermsSubjectIds)[number];

/**
 * The owner-approved text from Todd's rewritten legal package, word for word.
 *
 * `owner-approved` is Todd's go-ahead before general availability. No lawyer has reviewed the text, and each section's
 * open questions list what counsel still has to confirm and what the product does not do yet.
 */
export const agentConnectorTermsPolicyArtifact: PublicPolicyArtifact<
  "agent-connector-terms",
  AgentConnectorTermsSubjectId
> = {
  metadata: {
    policyKey: "agent-connector-terms",
    version: "v2",
    locale: "en",
    href: "/agent-terms",
    // docs/runbooks/legal-corpus-publication.md says when this changes to `published` with a date.
    publicationStatus: "approved-not-in-effect",
    effectiveAt: null,
    counselApprovalReference: null,
    ownerApprovalReference: "todd-ruling-4388-6115402920",
    rolloutJurisdictionsOrProductLimits: ["Orders shipped within the United States, before general availability."],
    launchRequired: true,
  },
  title: "Chase Sets Agent Connector Terms",
  description: `These terms cover software agents and other programs that use Chase Sets through the interfaces we publish. They add to the [Terms of Service](https://chasesets.com/terms) ("the Terms"). They apply to you if you connect an agent to your account, or if you build or run a program that uses our interfaces. If they differ from the Terms about agents, these apply. Sections 19 to 24 of the Terms always apply.`,
  textFormat: "numbered-clauses",
  sections: [
    {
      id: "account-attribution-and-principal-liability",
      title: "Connecting an agent",
      draftText: `**You choose the access.** We show what an agent asks for before you connect it. Connect only agents you trust. You can remove access in your account at any time.

**What counts as yours.** What an agent does within the access you gave it, until you remove that access, counts as done by you. This includes offers, listings, prices and accepted sales. It does not include what an agent does outside that access or because our system failed, and it does not take away your rights about unauthorized payments.

**Payments.** An agent cannot pay for an order or add money to your wallet. You review and confirm those yourself on Chase Sets. If you give it permission, an agent can buy postage from your wallet or ask for a payout to your own bank account.

**Spending limits.** You can save spending limits for the day when agents can pay for orders. They do not limit offers, postage or payouts today. Check what your agent has done.

**The agent's maker.** Other companies make most agents. We do not control them, and their terms and privacy policies apply to what they do with information you let them see.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Say whose act an agent's act is, what an agent cannot do alone, and what the saved limits do not cover.",
        decisionRefs: [6817, 7223, 5696, 4388],
        productTruthRefs: [
          "infrastructure/platform-runtime/mcp-contracts.ts:168-194,264-299",
          "bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md:22-24,50-60,75-77",
          "bounded-contexts/identity/GLOSSARY.md:168-218",
          "docs/architecture/ucp-agent-commerce.md:17-21,48-75,83-89",
          "infrastructure/platform-runtime/mcp-contracts.ts:158-238",
          "infrastructure/platform-runtime/agent-guardrails.ts:208-319",
          "docs/architecture/ucp-agent-commerce.md:5-21,59-63",
          "docs/api/agent-connectors.md:3-10",
          "infrastructure/platform-runtime/mcp-contracts.ts:102-119,139-149",
        ],
        openQuestions: [
          "The owner approved this text before general availability (#4388). No lawyer has reviewed it: how far an account holder answers for an authorized agent, and how a mistake is shared with the agent's maker, need counsel's confirmation.",
          "Channels ships a Connector (bounded-contexts/channels/GLOSSARY.md:21-32): a client authorized for one Channel Connection through a separate Auth-issued grant, neither an agent nor a seller actor, bound to that Channel Connection by a Connector Pairing after a seller consumes a one-use pairing code. These draft terms do not describe Connectors or Connector Pairing; whether these terms, another policy, or neither should govern Connector access, without treating a Connector as an agent, is a counsel question.",
        ],
        assumptions: [
          {
            assertion:
              "The Developer Portal is a documentation and discovery route family, not an executable connector surface.",
            evidenceRef: "bounded-contexts/public-presence/GLOSSARY.md:27-38",
          },
        ],
        canonicalClaims: [
          { claimId: "authorized-agent-principal-responsibility-and-liability-boundary", productTruthRefs: [] },
        ],
      },
    },
    {
      id: "permitted-purposes-and-rate-limits",
      title: "Rules for builders",
      draftText: `If you build or run a program that uses our interfaces, you agree to:

- use only our published interfaces, with credentials issued to you or authorized by the user, and keep those credentials safe;
- ask only for the access you need, and use a user's information only to do what that user asked;
- say truthfully who you are and what your program does;
- stay within our limits, and not work around a limit, block or confirmation step;
- delete a user's information when they ask or remove your access, unless the law requires you to keep it;
- tell us at legal@chasesets.com right away about a security problem that affects Chase Sets or its users; and
- follow the law, including privacy law.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "List the duties of someone who builds or runs a program that uses the interfaces.",
        decisionRefs: [7223, 4388],
        productTruthRefs: [
          "bounded-contexts/platform-operations/features/rate-limit-policy/domain/rate-limit-policy.ts:5-22,143-171",
          "infrastructure/platform-runtime/agent-guardrails.ts:181-205",
          "docs/api/agent-connectors.md:18",
          "bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md:24-60",
          "infrastructure/platform-runtime/mcp-contracts.ts:158-192",
        ],
        openQuestions: [
          "No code detects every attempt to avoid a limit. The text states duties and does not claim that breaking them is technically prevented.",
          "Counsel should confirm the security-report and deletion duties for builders who have accepted nothing but these terms.",
        ],
        assumptions: [],
      },
    },
    {
      id: "market-data-use",
      title: "Using our data",
      draftText: `You may show our catalog, price and listing data to the user who asked for it and keep it for as long as that task needs. Without our written permission, you may not:

- sell it, or republish a substantial part of it;
- build a competing catalog or price database from it; or
- train an artificial intelligence model on it.

This does not limit what the law allows you to do with facts or with your own information.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote:
          "Limit republishing, competing databases and model training while leaving lawful use of facts alone.",
        decisionRefs: [7223, 4388],
        productTruthRefs: [
          "infrastructure/platform-runtime/mcp-contracts.ts:102-119,139-149",
          "docs/architecture/ucp-agent-commerce.md:29-31,35-46,61-63",
          "bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md:58-73",
        ],
        openQuestions: [
          "No code prevents these uses after the data is handed over. Counsel should confirm that the limits are enforceable as contract terms.",
        ],
        assumptions: [],
      },
    },
    {
      id: "changes-and-versioning",
      title: "Changes and availability",
      draftText: `Our interfaces can change, and not every tool is always available. We try to give notice before we remove a published interface that people use, but urgent changes may come without it.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Allow interfaces to change and promise an attempt at notice.",
        decisionRefs: [5696, 7223, 4388],
        productTruthRefs: [
          "bounded-contexts/public-presence/features/policies/domain/agent-connector-terms.ts#publication-metadata",
          "bounded-contexts/public-presence/features/policies/domain/policy-artifact.ts#publication-readiness",
        ],
        openQuestions: ["No notice list for builders exists; the operator must decide how notice is given."],
        assumptions: [],
      },
    },
    {
      id: "suspension-and-revocation",
      title: "Stopping access",
      draftText: `We may limit or stop an agent or a program if it breaks these terms, puts people or our service at risk, or if the law requires it. We tell the account holder. We tell the builder if we have contact details. We take action against an account because of an agent only for the reasons and in the way that section 16 of the Terms describes.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Say when access may be limited or stopped, who is told, and what that means for the account.",
        decisionRefs: [6817, 7223, 4388],
        productTruthRefs: [
          "docs/architecture/ucp-agent-commerce.md:11-15,83-87",
          "infrastructure/platform-runtime/mcp-contracts.ts:158-238",
          "infrastructure/platform-runtime/agent-guardrails.ts:181-319",
        ],
        openQuestions: [
          "The owner approved this text before general availability (#4388). No lawyer has reviewed it: the grounds, notice and effect on the account need counsel's confirmation.",
          "An account holder can remove an agent's access. Chase Sets has no operator action that stops one agent or program and no notice that says it did.",
        ],
        assumptions: [],
        canonicalClaims: [{ claimId: "agent-access-and-agent-caused-account-sanction-boundary", productTruthRefs: [] }],
      },
    },
    {
      id: "disclaimers-and-liability",
      title: "Responsibility",
      draftText: `If you build or run a program, you are responsible for it. If someone brings a claim against us because your program broke these terms or the law, you reimburse our reasonable losses and legal costs, except to the extent that we caused the problem. For people who only connect an agent to their own account, section 21 of the Terms applies instead.`,
      reviewStatus: "owner-approved",
      reviewManifest: {
        scopeNote: "Make builders answer for their own programs and leave account holders to the Terms.",
        decisionRefs: [5696, 7223, 4388],
        productTruthRefs: [
          "docs/architecture/ucp-agent-commerce.md:1-15",
          "bounded-contexts/public-presence/GLOSSARY.md:27-38,40-55",
        ],
        openQuestions: [
          "Counsel must confirm the builder's duty to reimburse and how it fits section 20 of the Terms.",
        ],
        assumptions: [],
      },
    },
  ],
};
