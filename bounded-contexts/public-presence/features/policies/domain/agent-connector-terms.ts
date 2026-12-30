import type { PublicPolicyArtifact } from "./policy-artifact";

export const requiredAgentConnectorTermsSubjectIds = [
  "scope-and-definitions",
  "account-attribution-and-principal-liability",
  "authentication-and-authorized-surfaces",
  "permitted-purposes-and-rate-limits",
  "market-data-use",
  "agent-transactions",
  "suspension-and-revocation",
  "disclaimers-and-liability",
  "changes-and-versioning",
] as const;

export type AgentConnectorTermsSubjectId = (typeof requiredAgentConnectorTermsSubjectIds)[number];

const agentResponsibilityClaimId = "authorized-agent-principal-responsibility-and-liability-boundary" as const;
const agentAccessAndAccountSanctionClaimId = "agent-access-and-agent-caused-account-sanction-boundary" as const;

/**
 * Original pre-counsel draft. Product behavior is limited to the cited current
 * sources; every legal allocation and restriction remains an explicit counsel
 * question, and the artifact cannot take effect while its counsel gate is shut.
 */
export const agentConnectorTermsPolicyArtifact: PublicPolicyArtifact<
  "agent-connector-terms",
  AgentConnectorTermsSubjectId
> = {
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
    "These draft terms describe the current Chase Sets connector surfaces and collect the legal questions qualified counsel must resolve before the artifact can be approved, published, effective, or consent-activatable.",
  sections: [
    {
      id: "scope-and-definitions",
      title: "Scope and connector definitions",
      draftText:
        "These Agent Connector Terms address automated access through the documented Chase Sets connector surfaces. The native `/mcp` bridge is a separate first-party and operator automation surface where Chase Sets controls the agent host and binds requests to a platform session or operator principal. External agent commerce uses the distinct `/.well-known/ucp` discovery profile and `/ucp/mcp` transport. The Developer Portal documents and links these surfaces; it is not an executable connector and does not imply that every API, tool, or resource is available.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "Define the connector surfaces without transferring native MCP authority to external UCP or treating documentation as executable behavior.",
        decisionRefs: [5696, 7223],
        productTruthRefs: [
          "docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-d1fc3b33c7; docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-e26b4f9410",
          "docs/api/agent-connectors.md#agent-connectors-54a062cf67",
          "infrastructure/platform-runtime/mcp-contracts.ts#mcp-contracts-6a20371d3a; infrastructure/platform-runtime/mcp-contracts.ts#mcp-contracts-8bf92fe95c",
        ],
        openQuestions: [
          "How should qualified counsel define the parties, covered automation, and document precedence without implying that every API, tool, or resource is available?",
          "Channels ships a Connector (bounded-contexts/channels/GLOSSARY.md#glossary-ccd661015c): a client authorized for one Channel Connection through a separate Auth-issued grant, neither an agent nor a seller actor, bound to that Channel Connection by a Connector Pairing after a seller consumes a one-use pairing code. These draft terms do not describe Connectors or Connector Pairing; whether these terms, another policy, or neither should govern Connector access, without treating a Connector as an agent, is a counsel question.",
        ],
        assumptions: [
          {
            assertion:
              "The Developer Portal is a documentation and discovery route family, not an executable connector surface.",
            evidenceRef: "bounded-contexts/public-presence/GLOSSARY.md#glossary-6181cc9ba2",
          },
        ],
        canonicalClaims: [],
      },
      claimDisclosures: [],
    },
    {
      id: "account-attribution-and-principal-liability",
      title: "Account attribution and principal questions",
      draftText:
        "Connector activity presented with an authorized credential is evaluated in, and attributable to, the authenticated actor and Account context resolved for that credential. Each call is checked against granted OAuth scopes and permissions, including an Account-scoped actor where the tool requires one. The authorization flow binds the grant to the Account selected by the human authorizing the connector.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "State the shipped Account and permission attribution boundary while leaving the extent of principal responsibility and liability unresolved.",
        decisionRefs: [6817, 7223],
        productTruthRefs: [
          "infrastructure/platform-runtime/mcp-contracts.ts#mcp-contracts-3e477b0545; infrastructure/platform-runtime/mcp-contracts.ts#mcp-contracts-6e384577e9",
          "bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md#agent-authentication-en-c37c137df3; bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md#agent-authentication-en-6230dcca0b; bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md#agent-authentication-en-f654ef50c4",
          "bounded-contexts/identity/GLOSSARY.md#glossary-182120e9bb",
        ],
        openQuestions: [
          "To what extent, if any, should an Account holder be responsible or liable for actions taken by an authorized agent? Qualified counsel must settle the allocation before publication.",
        ],
        assumptions: [],
        canonicalClaims: [{ claimId: agentResponsibilityClaimId, productTruthRefs: [] }],
      },
      claimDisclosures: [{ claimId: agentResponsibilityClaimId }],
    },
    {
      id: "authentication-and-authorized-surfaces",
      title: "Authentication and authorized surfaces",
      draftText:
        "Connector clients use only the documented authentication and authorization surfaces for the connector they call. External UCP clients discover OAuth endpoints from the well-known metadata, use Authorization Code with PKCE, and request the scopes needed for their workflow; the runtime refuses tool calls that exceed the granted permission boundary. Developer Portal documentation does not expand those authorized surfaces or the capabilities currently available.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "Describe only documented authentication and authorization surfaces, without guaranteeing access beyond implemented scopes and capabilities.",
        decisionRefs: [7223],
        productTruthRefs: [
          "docs/api/agent-connectors.md:18",
          "bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md#agent-authentication-en-c19dd019c1",
          "infrastructure/platform-runtime/mcp-contracts.ts#mcp-contracts-806e786e5c",
        ],
        openQuestions: [
          "What credential-protection duties and consequences for attempting unauthorized access should qualified counsel state, and how should those terms avoid guaranteeing a broader surface than the implementation provides?",
        ],
        assumptions: [],
        canonicalClaims: [],
      },
      claimDisclosures: [],
    },
    {
      id: "permitted-purposes-and-rate-limits",
      title: "Permitted purposes and rate limits",
      draftText:
        "Connector requests are subject to the current per-surface Rate-Limit Policy and shipped agent guardrails. The policy can apply named-surface request-volume overrides, and the agent-grant guardrail can refuse writes that arrive too quickly. Numeric limits remain live policy and runtime values rather than fixed promises in these terms.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "Describe the current policy and rate-limit guardrail kinds without copying mutable numeric defaults or claiming universal technical prevention.",
        decisionRefs: [7223],
        productTruthRefs: [
          "bounded-contexts/platform-operations/features/rate-limit-policy/domain/rate-limit-policy.ts#rate-limit-policy-5f1a7988d9; bounded-contexts/platform-operations/features/rate-limit-policy/domain/rate-limit-policy.ts#rate-limit-policy-686d92136c",
          "infrastructure/platform-runtime/agent-guardrails.ts#agent-guardrails-9e944f3625",
        ],
        openQuestions: [
          "Which connector purposes should be permitted, and what restrictions and remedies should qualified counsel state for scraping, rate-limit bypass, or other attempts to evade documented access controls?",
          "No shipped source cited here proves a detector or universal prevention mechanism; should the final terms describe obligations without making that technical claim?",
        ],
        assumptions: [],
        canonicalClaims: [],
      },
      claimDisclosures: [],
    },
    {
      id: "market-data-use",
      title: "Connector and market data use",
      draftText:
        "Connector responses expose the catalog and marketplace data returned by tools advertised as available on the current surface. Public discovery tools provide documented read-only marketplace discovery, while the native MCP surface lists only callable capabilities. These product boundaries do not establish terms for downstream retention, redistribution, model training, competitive use, or other reuse.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "Bound the current data proposition to returned documented tool data and leave downstream-use restrictions to counsel.",
        decisionRefs: [7223],
        productTruthRefs: [
          "infrastructure/platform-runtime/mcp-contracts.ts#mcp-contracts-6a20371d3a; infrastructure/platform-runtime/mcp-contracts.ts#mcp-contracts-8bf92fe95c",
          "docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-7fa855bab5; docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-62eb082526; docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-de615a2a3c",
          "bounded-contexts/public-presence/features/developer-portal/domain/articles/agent-authentication.en.md#agent-authentication-en-8943e76e94",
        ],
        openQuestions: [
          "What restrictions, if any, should qualified counsel place on retention, redistribution, model training, competitive use, or other downstream handling of connector and market data?",
          "No cited implementation proves technical prevention of those downstream uses; the final terms must not assert such prevention without new product-truth evidence.",
        ],
        assumptions: [],
        canonicalClaims: [],
      },
      claimDisclosures: [],
    },
    {
      id: "agent-transactions",
      title: "Agent-assisted transactions",
      draftText:
        "Agent-assisted transactions use the guardrails implemented for the invoked surface. Native tools can require an authenticated actor, permissions, Account scope, exact confirmation, and write idempotency; agent-grant spend checks can apply rail, human-presence, per-order, daily, and monthly boundaries from the resolved mandate. UCP checkout remains a trusted UI handoff unless mandate verification and provider-backed payment conditions are configured, and the shipped checkout and payment path applies only when those gates pass.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "State the exact current confirmation, idempotency, mandate, spend, and handoff guardrails without promising end-to-end completion.",
        decisionRefs: [7223],
        productTruthRefs: [
          "docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-d401003031; docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-fb2ecc40e5; docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-3db2897091",
          "infrastructure/platform-runtime/mcp-contracts.ts#mcp-contracts-d1728d1e13",
          "infrastructure/platform-runtime/agent-guardrails.ts#agent-guardrails-9cf1b3316a",
        ],
        openQuestions: [
          "What legal effect and attribution should an agent-assisted transaction have, and how should mistakes be allocated among the Account holder, agent provider, counterparties, and Chase Sets?",
          "How should qualified counsel describe transaction limitations without promising end-to-end, error-free, or universally headless completion beyond the executed runtime?",
        ],
        assumptions: [],
        canonicalClaims: [],
      },
      claimDisclosures: [],
    },
    {
      id: "suspension-and-revocation",
      title: "Authorization revocation and access questions",
      draftText:
        "The Account consent-management surface lists and revokes Linked Platform Authorizations, and a linked Account can revoke platform consent. Separately, current runtime guardrails refuse operations only when their shipped authorization, confirmation, rate-limit, mandate, or spend checks return a refusal. Those product behaviors do not establish a contractual ground, notice, process, consequence, or Account sanction based on agent conduct.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "Separate shipped consent revocation and runtime refusal checks from the unresolved authority to suspend agent access or sanction an Account because of agent conduct.",
        decisionRefs: [6817, 7223],
        productTruthRefs: [
          "docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-6a2b751a23; docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-21bac16b90",
          "infrastructure/platform-runtime/mcp-contracts.ts#mcp-contracts-d1728d1e13",
          "infrastructure/platform-runtime/agent-guardrails.ts#agent-guardrails-30e2233fd8",
        ],
        openQuestions: [
          "On what grounds, through what process and notice, and with what consequences may agent access be suspended or revoked, and may the underlying Account separately be restricted, suspended, or closed because of agent conduct? Qualified counsel must settle that boundary.",
        ],
        assumptions: [],
        canonicalClaims: [{ claimId: agentAccessAndAccountSanctionClaimId, productTruthRefs: [] }],
      },
      claimDisclosures: [{ claimId: agentAccessAndAccountSanctionClaimId }],
    },
    {
      id: "disclaimers-and-liability",
      title: "Disclaimers and liability questions",
      draftText:
        "The connector surfaces are components of the bounded Chase Sets services described by the applicable public policies and Developer Portal documentation. Any warranties, disclaimers, exclusions, remedy limits, or liability cap for connector use require qualified counsel review; this draft states no numeric cap and does not label a legal allocation as current product behavior.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "Cross-reference the bounded service while leaving every warranty, disclaimer, exclusion, remedy, and liability allocation to qualified counsel.",
        decisionRefs: [5696, 7223],
        productTruthRefs: [
          "docs/architecture/ucp-agent-commerce.md#ucp-agent-commerce-cbdce2d62a",
          "bounded-contexts/public-presence/GLOSSARY.md#glossary-6181cc9ba2; bounded-contexts/public-presence/GLOSSARY.md#glossary-e864472af7",
        ],
        openQuestions: [
          "What warranties, disclaimers, exclusions, remedy limits, and liability cap are enforceable for connector use, and how should they interact with the other applicable public policies?",
        ],
        assumptions: [],
        canonicalClaims: [],
      },
      claimDisclosures: [],
    },
    {
      id: "changes-and-versioning",
      title: "Changes and versioning",
      draftText:
        "This artifact is version `v1` and remains `counsel-review-required`, with no effective date or counsel approval reference. The canonical policy machinery therefore keeps it non-activatable. Any notice, acceptance, transition, survival, or re-acceptance rule for a later version requires qualified counsel review and is not claimed as current wiring.",
      reviewStatus: "counsel-required",
      reviewManifest: {
        scopeNote:
          "Record the current v1 counsel-gated artifact state without inventing notice, acceptance, or re-acceptance wiring.",
        decisionRefs: [5696, 7223],
        productTruthRefs: [
          "bounded-contexts/public-presence/features/policies/domain/agent-connector-terms.ts#agent-connector-terms-c499a72143",
          "bounded-contexts/public-presence/features/policies/domain/policy-artifact.ts#policy-artifact-fb4ccb1764",
        ],
        openQuestions: [
          "What notice, acceptance, transition, survival, and re-acceptance terms should apply to later versions, and what product wiring would be required before those terms could describe current behavior?",
        ],
        assumptions: [],
        canonicalClaims: [],
      },
      claimDisclosures: [],
    },
  ],
};
