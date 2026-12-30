import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "@chase-sets/typescript-compiler-api";

// Every value a context exports from server.ts needs a production importer, or a scheduled job that names it
// in context.json. Type exports are not checked: they cost nothing at runtime.
//
// The listed names are the exception: only another package's test imports them, and that test may not
// import the context's internal files. An entry is refused as soon as that is no longer true.
export const testOnlyServerExports = new Map([
  [
    "bounded-contexts/auth",
    new Set(["createConnectorOAuthService", "parseReceiptLookupCredential", "resolveActorFromSessionId"]),
  ],
  [
    "bounded-contexts/catalog",
    new Set([
      "OBSERVATION_PACK_DECISION_LINK",
      "buildCatalogPrimaryWorkbenchReadModelForSurface",
      "buildObservationPack",
      "buildScopeSyncBatchPreviewProbeReceipt",
      "catalogIntegrationSeedRequirements",
      "catalogProviderIntegrationProfileVersions",
      "catalogProviderProfileVersionIngestionUnitKey",
      "catalogProviderSourceMappingFingerprint",
      "catalogRealtimeManifest",
      "catalogRealtimeTopicPolicyManifest",
      "classifyScopeSyncBatchPreviewProbeRefresh",
      "classifyScopeSyncBatchPreviewProbeRequest",
      "createSyntheticDisplayIdentityQueryable",
      "deriveScopeSyncBatchPreviewProbeRoster",
      "getActiveCatalogProviderIntegrationProfileVersion",
      "inspectCatalogIntegrationSeedState",
      "normalizeCatalogProviderSourceObservation",
      "observationPackEnvelopeContentHash",
      "planCatalogProviderPromotionCommands",
      "readScopeSyncBatchPreviewProbeDeployedRoster",
      "recordObservationPackAcceptance",
      "replayRepresentativeCatalogPacks",
      "representativeCatalogExternalReferenceDigest",
      "scopeSyncBatchPreviewProbeArtifactPath",
      "scopeSyncBatchPreviewProbeCredentialGate",
      "scopeSyncBatchPreviewProbeFormIntent",
      "scopeSyncBatchPreviewProbeJourneyScope",
      "scopeSyncBatchPreviewProbeOriginGate",
      "scopeSyncBatchPreviewProbeRows",
      "scopeSyncBatchPreviewProbeSupportSafeText",
      "scrydexOnePieceCardFixture",
      "seedCatalogProviderIntegrationProfileVersions",
      "serializeObservationPackManifest",
      "sourceObservationLinkExternalKey",
      "summarizeScopeSyncBatchPreviewProbeInbox",
      "summarizeScopeSyncBatchPreviewProbePreview",
      "validateScopeSyncBatchPreviewProbeReceipt",
    ]),
  ],
  [
    "bounded-contexts/channels",
    new Set([
      "CHANNELS_EBAY_ACCOUNT_DELETION_PATH",
      "OutboundSyncError",
      "accountScopedWorkerContext",
      "assertConnectorClaim",
      "assertConnectorReport",
      "createChannelsReconciliationRunners",
      "ebaySellerSetupReconciliationPolicy",
      "listConnectorLivenessCandidates",
      "materialFingerprint",
      "parseLocationItem",
      "parsePolicyItem",
      "readAdmittedConnectorInboundEvents",
      "readConnectorLivenessAuthority",
      "readConnectorLivenessAuthorityInTransaction",
    ]),
  ],
  ["bounded-contexts/checkout", new Set(["checkoutSeedIds", "createCheckoutUcpHandlers"])],
  ["bounded-contexts/collections", new Set(["createSavedListAdditionTokens", "createSavedListRuntime"])],
  [
    "bounded-contexts/commercial-terms",
    new Set(["createIdentityCommercialTermsAccountSource", "createNoopCommercialTermsResolver"]),
  ],
  ["bounded-contexts/discovery", new Set(["discoveryRealtimeManifest", "discoveryRealtimeTopicPolicyManifest"])],
  [
    "bounded-contexts/identity",
    new Set([
      "createIdentityListingActivationAuthority",
      "createIdentityOwnerEpochs",
      "createLinkedPlatformAuthorizationStore",
      "identitySeedIds",
    ]),
  ],
  [
    "bounded-contexts/inventory",
    new Set(["createStorageLocationAuthority", "inventorySeedIds", "withInventoryMutationAttempt"]),
  ],
  [
    "bounded-contexts/marketplace",
    new Set([
      "createManagedOfferWork",
      "createMarketplaceApiClient",
      "createMarketplaceOfferRuntime",
      "marketplaceRealtimeManifest",
      "marketplaceRealtimeTopicPolicyManifest",
      "resolveOfferPaymentEnforcement",
    ]),
  ],
  ["bounded-contexts/notifications", new Set(["platformEmailTemplateRenderer"])],
  ["bounded-contexts/ordering", new Set(["productionTaxQuoteProviderMissingMessage"])],
  ["bounded-contexts/payments", new Set(["cardAuthenticationPolicy", "quoteMarketplaceCheckoutFee"])],
  [
    "bounded-contexts/platform-operations",
    new Set([
      "SUPPORT_EVIDENCE_CLEANUP_RUNNER",
      "attachmentOperationStreamId",
      "createAttachmentManifest",
      "createSupportEvidenceSeedContext",
      "platformOperationsRealtimeManifest",
      "platformOperationsRealtimeTopicPolicyManifest",
    ]),
  ],
  [
    "bounded-contexts/pricing",
    new Set(["pricingRealtimeManifest", "processRepricingEvaluationJob", "repricingEnginePolicy"]),
  ],
  ["bounded-contexts/public-presence", new Set(["publicPolicyValueKeys"])],
  [
    "bounded-contexts/settlement",
    new Set([
      "MARKETPLACE_LABEL_POSTAGE_POLICY_VERSION",
      "createWalletRoutes",
      "settlementPayoutFeePolicy",
      "walletAdjustmentLimitsPolicy",
    ]),
  ],
]);

const checkFile = "scripts/check-structure/server-export-importers.mjs";

function isTestFile(relativeFile) {
  return (
    /(?:^|\/)(?:tests|__tests__|e2e)\//.test(relativeFile) ||
    /\.(?:test|spec)\.[^/]+$/.test(relativeFile) ||
    /test-support\.[^/]+$/.test(relativeFile)
  );
}

function parse(file, content) {
  return ts.createSourceFile(file, content, ts.ScriptTarget.Latest);
}

// The names one file takes from `specifier`, and whether it also takes the whole module (a namespace,
// `export *` or a dynamic import), which hides the exports it uses that way.
export function collectImportedNames(file, content, specifier) {
  const names = new Set();
  let wholeModule = false;
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier?.text === specifier) {
      const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
      if (bindings?.elements)
        for (const { propertyName, name } of bindings.elements) names.add((propertyName ?? name).text);
      else wholeModule = true;
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      if (node.arguments[0]?.text === specifier) wholeModule = true;
    }
    ts.forEachChild(node, visit);
  }
  visit(parse(file, content));
  return { names, wholeModule };
}

// The values server.ts exports, or null when an `export *` hides them.
function collectValueExports(file, content) {
  const names = [];
  for (const statement of parse(file, content).statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) continue;
      if (!statement.exportClause?.elements) return null;
      names.push(
        ...statement.exportClause.elements.filter((element) => !element.isTypeOnly).map(({ name }) => name.text),
      );
    } else if (
      statement.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword) &&
      !ts.isInterfaceDeclaration(statement) &&
      !ts.isTypeAliasDeclaration(statement)
    ) {
      const declarations = ts.isVariableStatement(statement) ? statement.declarationList.declarations : [statement];
      names.push(...declarations.map(({ name }) => name.text));
    }
  }
  return names;
}

// The structure check already reads every source file, so it hands each one to `observe` instead of
// having this check read them again.
export function createServerExportImporterCheck({ repoRoot, testOnlyExports = testOnlyServerExports }) {
  const roots = readdirSync(path.join(repoRoot, "bounded-contexts"))
    .map((name) => `bounded-contexts/${name}`)
    .filter((root) => existsSync(path.join(repoRoot, root, "server.ts")));
  const violations = [...testOnlyExports.keys()]
    .filter((root) => !roots.includes(root))
    .map((root) => `${checkFile}: ${root} has no server.ts; remove its entry`);
  const contexts = roots.map((root) => {
    const readJson = (file) => JSON.parse(readFileSync(path.join(repoRoot, root, file), "utf8"));
    return {
      root,
      testOnly: testOnlyExports.get(root) ?? new Set(),
      specifier: `${readJson("package.json").name}/server`,
      production: new Set((readJson("context.json").scheduledJobs ?? []).map((job) => job.runnerExport)),
      tests: new Set(),
    };
  });

  function observe(relativeFile, content) {
    for (const { specifier, production, tests } of contexts) {
      if (!content.includes(specifier)) continue;
      const isTest = isTestFile(relativeFile);
      const { names, wholeModule } = collectImportedNames(relativeFile, content, specifier);
      for (const name of names) (isTest ? tests : production).add(name);
      if (wholeModule && !isTest) {
        violations.push(`${relativeFile}: import the names it needs from ${specifier}, so unused exports show`);
      }
    }
  }

  function finish() {
    for (const context of contexts) violations.push(...findUnimportedExports({ repoRoot, ...context }));
    return violations;
  }

  return { observe, finish };
}

function findUnimportedExports({ repoRoot, root, testOnly, specifier, production, tests }) {
  const label = `${root}/server.ts`;
  const exported = collectValueExports(label, readFileSync(path.join(repoRoot, label), "utf8"));
  if (!exported) return [`${label}: name each export instead of using export *`];

  const violations = exported
    .filter((name) => !production.has(name) && !(testOnly.has(name) && tests.has(name)))
    .map((name) =>
      tests.has(name)
        ? `${label}: only tests import ${name} from ${specifier}; import it from its own file, or list it in ${checkFile} when another package's test needs it`
        : `${label}: nothing imports ${name} from ${specifier}; remove the export`,
    );
  for (const name of testOnly) {
    if (!exported.includes(name) || production.has(name) || !tests.has(name)) {
      violations.push(`${checkFile}: ${name} is no longer a test-only export of ${label}; remove the entry`);
    }
  }
  return violations;
}
