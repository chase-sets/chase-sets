import { readFileSync } from "node:fs";
import { catalogRealtimeManifest, catalogRealtimeTopicPolicyManifest } from "@chase-sets/catalog/server";
import { discoveryRealtimeManifest, discoveryRealtimeTopicPolicyManifest } from "@chase-sets/discovery/server";
import { marketplaceRealtimeManifest, marketplaceRealtimeTopicPolicyManifest } from "@chase-sets/marketplace/server";
import {
  platformOperationsRealtimeManifest,
  platformOperationsRealtimeTopicPolicyManifest,
} from "@chase-sets/platform-operations/server";
import { pricingRealtimeManifest } from "@chase-sets/pricing/server";
import ts from "@chase-sets/typescript-compiler-api";
import { expect, it } from "vitest";
import { apiContextRegistry } from "../src/context-registry";

// Dispatch app.ts at 879e01e1: original behavior -> public owner values used in the host.
// Pool/profile selection, callback transport and middleware placement are host injection, not product policy.
const hostBindings = {
  "Seller Attention source reads and late repricing halt": {
    fulfillment: ["createShipByAttentionSourceFromReadModel", "createChannelOrderAttentionSource"],
    inventory: ["createImportResolutionAttentionSourceFromReadModel"],
    settlement: ["createBlockedPayoutAttentionSourceFromReadModel"],
    channels: ["createChannelActionAttentionSourceFromReadModel"],
    pricing: ["createRepricingAttentionSourceFromReadModel"],
  },
  "Marketplace clamp and Inventory draft delivery": {
    marketplace: [
      "createMarketplaceChannelInboundClampCapability",
      "readMarketplaceChannelInboundClampSource",
      "bindInventoryDraftListingConsumer",
      "readMarketplaceInventoryDraftListingConsumer",
    ],
  },
  "Market and Saved List analytics": {
    pricing: ["createPlatformMarketAnalyticsReads"],
    collections: ["createSavedListAnalyticsRecorder"],
  },
  "Commercial Terms resolver and fresh Identity account source": {
    "commercial-terms": ["createCommercialTermsHostResolver"],
    identity: ["readIdentityAccounts"],
  },
  "Four-owner Offer Economics and current offer acceptance terms": {
    "platform-operations": ["createOfferEconomicsCrossContext"],
    marketplace: [
      "getLockedFeeListingCohortSummary",
      "createMarketplaceOfferAcceptanceTermsSource",
      "readMarketplaceOfferAcceptanceTerms",
    ],
    pricing: ["getSellerCohortGmvSummary", "getSellerCohortWeeklyGmv", "getPlatformKpiSummary"],
    "commercial-terms": ["createStandardScheduleResolver"],
    settlement: ["getProtectionReserveSummary"],
  },
  "Settlement checkout credit, Wallet holds and funding eligibility": {
    settlement: [
      "createSettlementCheckoutBalanceCreditResolver",
      "createSettlementChannelLabelFunding",
      "createSettlementPrepaidBalanceSwitch",
      "createSettlementPrepaidHoldingsReader",
      "createMountedSettlementPayoutReviewHoldPort",
    ],
    identity: [
      "createIdentityTermsAcceptanceResolver",
      "createIdentityWalletFundingEligibilityResolver",
      "createIdentityAccountCreatedAtReader",
    ],
    payments: ["createPaymentsPrepaidSpendWait"],
  },
  "Checkout processing, authenticity and rate-limit policies": {
    "commercial-terms": ["createCheckoutProcessingFeePolicyResolver", "createAuthenticityFeePolicyResolver"],
    "platform-operations": ["createRateLimitPolicyResolver"],
  },
  "Saved List Product lookup and registration waitlist": {
    catalog: ["createCatalogSavedListProductLookup"],
    "public-presence": ["createAdmittedWaitlistSignupLookup"],
  },
  "Policy Console definitions and late writes, and public policy sources": {
    payments: ["createPaymentsPolicyConsoleSource"],
    identity: ["createIdentityPolicyConsoleSource"],
    settlement: ["createSettlementPolicyConsoleSource", "createSettlementPublicPolicySources"],
    "commercial-terms": ["createCommercialTermsPolicyConsoleSource", "createCommercialTermsPublicPolicySources"],
    marketplace: ["createMarketplacePolicyConsoleSource"],
    pricing: ["createPricingPolicyConsoleSource"],
    "public-presence": ["createPublicPresencePolicyConsoleSource"],
    discovery: ["createDiscoveryPolicyConsoleSource"],
    ordering: ["createOrderingPolicyConsoleSource"],
    channels: ["createChannelsPolicyConsoleSource"],
    "platform-operations": ["readPolicyConsoleWritePort", "createPlatformOperationsPublicPolicySources"],
  },
  "Operator view of orders held past their payment deadline": {
    ordering: ["listOrdersPastPaymentDeadline"],
  },
  "Operator view of unshipped orders whose payment was lost in a dispute": {
    ordering: ["listOrdersHeldAfterLostDispute"],
  },
  "Operator view of payment fraud signals": {
    payments: ["listPaymentFraudSignals"],
  },
  "Support reference dispatch and redaction": {
    "platform-operations": ["createSupportReferenceLookupCrossContext"],
    ordering: ["lookupOrderBySupportReference", "lookupOrderBySupportId"],
    fulfillment: ["lookupShipmentBySupportReference", "lookupShipmentBySupportId"],
    settlement: [
      "lookupPayoutBySupportReference",
      "lookupPayoutBySupportId",
      "lookupWalletAdjustmentBySupportReference",
      "lookupWalletAdjustmentBySupportId",
    ],
    checkout: ["lookupCheckoutSupportReference"],
  },
  "Inventory cleanup, external sale, Saved List import and Shipment Group admission": {
    ordering: ["createOrderingInventoryCleanupAuthorityCapability"],
    channels: ["createChannelsApiExternalChannelSaleRecorder"],
    inventory: [
      "createInventoryHoldCleanupAuthorityForPool",
      "createInventoryExternalChannelSaleRecorderForPool",
      "createInventorySavedListImportBatchCreator",
    ],
    fulfillment: ["createFulfillmentShipmentGroupAdmissionAuthority"],
  },
  "Pricing host ports and Channels identity": {
    pricing: ["createPricingHostPorts"],
    channels: ["isChannelsServices"],
  },
  "Late Listing authority inputs (not Listing eligibility or Request Terminal policy)": {
    auth: ["readAuthSessionAuthority"],
    identity: ["readIdentityListingActivationAuthority"],
    channels: ["readChannelConnectionAuthority"],
    pricing: ["readListingPricingAuthority"],
  },
  "Connector OAuth mount and late Auth services": {
    auth: ["createMountedConnectorOAuthService"],
  },
};

const appBindings = {
  "UCP product service selection and Checkout cross-context reads": {
    discovery: ["createDiscoveryUcpHandlers", "createDiscoveryPublicListingLookup"],
    checkout: ["createMountedCheckoutUcpHandlers", "createCheckoutUcpOrderFactsReader"],
    ordering: ["createMountedOrderingApiBindings"],
    auth: ["readAuthUcpOAuthServices", "createUcpOAuthRoutes"],
    identity: ["readIdentityMountedAgentAuthorizations"],
  },
  "Native MCP Checkout closure and mounted authority": {
    checkout: ["applyCheckoutClosedMcpPolicy"],
    auth: ["readAuthOperatorAuthority"],
  },
  "Auth bootstrap and Catalog permissions (not host route placement)": {
    auth: ["readAuthBootstrapServices"],
    catalog: ["catalogApiPermissionMiddleware"],
  },
};

const retiredHostFactories = [
  "adaptCheckoutSupportLookup",
  "adaptFulfillmentSupportLookup",
  "adaptOrderingSupportLookup",
  "adaptSettlementSupportLookup",
  "adaptSettlementWalletAdjustmentSupportLookup",
  "createChannelConnectionIdentityReader",
  "createIdentityCommercialTermsAccountSource",
  "createPlatformApiChannelSaleRecorder",
  "createPlatformApiMarketplaceChannelInboundClampBinding",
  "createPublicPolicySource",
  "createSavedListAnalyticsRecorder",
  "isPaymentProcessorPublicConfig",
  "lazyPolicyConsoleWritePort",
  "requirePricingCommercialTermsResolver",
];

const hostSource = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");

function ownerImport(checker: ts.TypeChecker, use: ts.Identifier) {
  const binding = checker.getSymbolAtLocation(use)?.declarations?.[0];
  if (!binding || !ts.isImportSpecifier(binding) || binding.isTypeOnly) return undefined;
  const clause = binding.parent.parent;
  const { moduleSpecifier } = clause.parent;
  if (clause.isTypeOnly || !ts.isStringLiteral(moduleSpecifier)) return undefined;
  return `${moduleSpecifier.text}:${(binding.propertyName ?? binding.name).text}`;
}

function isMountedServiceRead(expression: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(expression)) return isMountedServiceRead(expression.expression);
  if (!ts.isPropertyAccessExpression(expression) && !ts.isElementAccessExpression(expression)) return false;
  const member = ts.isPropertyAccessExpression(expression) ? expression.name : expression.argumentExpression;
  const receiver = expression.expression;
  return (
    ((ts.isIdentifier(member) || ts.isStringLiteral(member)) &&
      member.text === "services" &&
      ts.isIdentifier(receiver) &&
      receiver.text === "runtime") ||
    isMountedServiceRead(receiver)
  );
}

const payoutHoldOwner = "@chase-sets/settlement/server:createMountedSettlementPayoutReviewHoldPort";
const payoutHoldSelectionViolation = "Settlement payout holds: pass the whole late-mounted service to the owner";

function passesWholeMountedSettlement(call: ts.CallExpression): boolean {
  const [resolve] = call.arguments;
  if (call.arguments.length !== 1 || !resolve || !ts.isArrowFunction(resolve) || resolve.parameters.length !== 0) {
    return false;
  }
  const { body } = resolve;
  if (!ts.isPropertyAccessExpression(body) || body.name.text !== "settlement") return false;
  const services = body.expression;
  return (
    ts.isPropertyAccessExpression(services) &&
    services.name.text === "services" &&
    !!services.questionDotToken &&
    ts.isIdentifier(services.expression) &&
    services.expression.text === "runtime"
  );
}

function ownershipViolations(text: string): string[] {
  // Lexical symbol provenance only. Workspace Typecheck resolves the real modules and checks their contracts.
  const source = ts.createSourceFile("app.ts", text, ts.ScriptTarget.Latest, true);
  const options = { noLib: true, noResolve: true, types: [] };
  const program = ts.createProgram([source.fileName], options, {
    ...ts.createCompilerHost(options),
    getSourceFile: (name) => (name === source.fileName ? source : undefined),
  });
  const parseErrors = program.getSyntacticDiagnostics(source);
  if (parseErrors.length) throw new Error(ts.flattenDiagnosticMessageText(parseErrors[0].messageText, "\n"));
  const checker = program.getTypeChecker();
  const violations: string[] = [];

  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && retiredHostFactories.includes(statement.name.text)) {
      violations.push(`retired host factory: ${statement.name.text}`);
    }
  }

  function visit(node: ts.Node, use?: (key: string) => void) {
    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) && isMountedServiceRead(node.expression)) {
      violations.push(`mounted service assertion: ${node.expression.getText(source)}`);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      ownerImport(checker, node.expression) === payoutHoldOwner &&
      !passesWholeMountedSettlement(node)
    ) {
      violations.push(payoutHoldSelectionViolation);
    }
    if (use) {
      const values = ts.isCallExpression(node)
        ? [node.expression, ...node.arguments]
        : ts.isPropertyAssignment(node)
          ? [node.initializer]
          : [];
      for (const value of values) {
        const key = ts.isIdentifier(value) && ownerImport(checker, value);
        if (key) use(key);
      }
    }
    ts.forEachChild(node, (child) => visit(child, use));
  }

  for (const [entry, bindings] of Object.entries({
    createPlatformApiHost: hostBindings,
    buildPlatformApiApp: appBindings,
  })) {
    const statement = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === entry);
    const used = new Set<string>();
    if (statement) visit(statement, (key) => used.add(key));
    for (const [behavior, owners] of Object.entries<Record<string, readonly string[]>>(bindings)) {
      for (const [owner, values] of Object.entries(owners)) {
        for (const value of values) {
          const key = `@chase-sets/${owner}/server:${value}`;
          if (!used.has(key)) violations.push(`${behavior}: missing value use from ${key}`);
        }
      }
    }
  }
  for (const statement of source.statements) {
    if (
      ts.isFunctionDeclaration(statement) &&
      ["createPlatformApiHost", "buildPlatformApiApp"].includes(statement.name?.text ?? "")
    )
      continue;
    visit(statement);
  }
  return violations;
}

it("api product binding ownership is complete", () => {
  expect(ownershipViolations(hostSource)).toEqual([]);

  // The former host switch and topic definitions are now module contributions. Pricing is store-only;
  // Platform Operations is a later store/topic owner. The realtime transport remains in Platform API.
  const realtimeOwners = apiContextRegistry.flatMap(({ contextName, module }) =>
    "realtime" in module ? [{ contextName, ...module.realtime }] : [],
  );
  const contributions = [
    { store: catalogRealtimeManifest, topicPolicy: catalogRealtimeTopicPolicyManifest },
    { store: discoveryRealtimeManifest, topicPolicy: discoveryRealtimeTopicPolicyManifest },
    { store: marketplaceRealtimeManifest, topicPolicy: marketplaceRealtimeTopicPolicyManifest },
    { store: platformOperationsRealtimeManifest, topicPolicy: platformOperationsRealtimeTopicPolicyManifest },
    { store: pricingRealtimeManifest, topicPolicy: undefined },
  ];
  expect(realtimeOwners.map(({ contextName }) => contextName)).toEqual(
    contributions.map(({ store }) => store.contextName),
  );
  for (const [index, { store, topicPolicy }] of contributions.entries()) {
    expect(realtimeOwners[index]?.store).toBe(store);
    const registration = realtimeOwners[index];
    expect(registration && "topicPolicy" in registration ? registration.topicPolicy : undefined).toBe(topicPolicy);
  }
});

const missingDraftListing =
  "Marketplace clamp and Inventory draft delivery: missing value use from @chase-sets/marketplace/server:bindInventoryDraftListingConsumer";

it.each([
  [
    "private owner import",
    '} from "@chase-sets/marketplace/server";\n\nexport type BuildPlatformApiOptions',
    [
      '} from "@chase-sets/marketplace',
      '/features/listings/api/inventory-draft-consumer";\n\nexport type BuildPlatformApiOptions',
    ].join(""),
    missingDraftListing,
  ],
  [
    "wrong public owner import",
    '} from "@chase-sets/marketplace/server";\n\nexport type BuildPlatformApiOptions',
    '} from "@chase-sets/inventory/server";\n\nexport type BuildPlatformApiOptions',
    missingDraftListing,
  ],
  [
    "public import without a value use",
    "bindInventoryDraftListingConsumer(() =>",
    "((read: () => unknown) => read)(() =>",
    missingDraftListing,
  ],
  [
    "direct mounted service assertion",
    "const authServices = runtime.services.auth;",
    'const authServices = runtime["services"]?.["auth"] as object;',
    'mounted service assertion: runtime["services"]?.["auth"]',
  ],
  [
    "local replacement for a mounted owner factory",
    "createMountedOrderingApiBindings(runtime.services.ordering)",
    "createLocalOrderingApiBindings(runtime.services.ordering)",
    "UCP product service selection and Checkout cross-context reads: missing value use from @chase-sets/ordering/server:createMountedOrderingApiBindings",
  ],
  [
    "host-owned payout hold selector that still calls the Settlement factory",
    "createMountedSettlementPayoutReviewHoldPort(() => runtime?.services.settlement)",
    "createMountedSettlementPayoutReviewHoldPort(() => ({ payoutReviewHold: runtime?.services.settlement?.payoutReviewHold }))",
    payoutHoldSelectionViolation,
  ],
])("rejects a parse-valid %s", (_name, before, after, violation) => {
  const mutated = hostSource.replace(before, after);
  expect(mutated).not.toBe(hostSource);
  expect(ownershipViolations(mutated)).toContain(violation);
});
