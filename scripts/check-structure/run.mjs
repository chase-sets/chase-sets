import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import ts from "@chase-sets/typescript-compiler-api";
import { GIT_LISTING_MAX_BUFFER } from "../lib/git-listing.mjs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  reportStructureCheckResults,
  runImportBoundaryValidation,
  runManifestValidation,
  writeStructureMetricsReport,
} from "./phases.mjs";
import { checkWorkspaceTsconfigExtends } from "../check-workspace-tsconfig-extends.mjs";
import { checkDesignSystemDeadExports } from "../check-design-system-dead-exports.mjs";
import {
  findAccountCapabilityLanguageViolations,
  isAccountCapabilityLanguageGuardedFile,
} from "./account-capability-language.mjs";
import {
  findSoftwareDeliveryConceptViolations,
  isSoftwareDeliveryConceptGuardedFile,
} from "./software-delivery-concepts.mjs";
import { findBusinessLiteralGuardViolations, isBusinessLiteralGuardedFile } from "./business-literal-guard.mjs";
import {
  findGradedItemDetailsTextViolations,
  isGradedItemDetailsTextGuardedFile,
} from "./graded-item-details-text.mjs";
import { validateCrossContextEventPayloadCasts } from "./cross-context-event-payload-casts.mjs";
import { validateCrossContextFallbackInventory } from "./cross-context-fallback-inventory.mjs";
import { validateLinkIntentActionProducers } from "./link-intent-action-producer-inventory.mjs";
import { validateCrossContextReadInventory } from "./cross-context-read-inventory.mjs";
import { validateGlossaryCoverage } from "./glossary-coverage.mjs";
import { validateIaRegistry } from "./ia-registry-guard.mjs";
import { validateReadAfterWriteRouteInventory } from "./read-after-write-inventory.mjs";
import { findFeatureRouteReexports } from "./feature-route-reexports.mjs";
import { validateServerBarrelReactFree } from "./server-barrel-react-free.mjs";
import { findStreamReadLimitViolations } from "./stream-read-limits.mjs";
import { createServerExportImporterCheck } from "./server-export-importers.mjs";
import { findBootSchemaDdlDisciplineViolations } from "./boot-schema-ddl-discipline.mjs";
import { validateDoksIngressChartVersion } from "./doks-ingress-chart-version.mjs";
import { validateRetentionSweepCoverage } from "./retention-sweep-coverage.mjs";
import { validateBrowserE2eDisclosureGuard } from "./browser-e2e-disclosure-guard.mjs";
import { validateResponsiveEvidenceGuard } from "./responsive-evidence-guard.mjs";
import { validateBrandFoilOwners } from "./brand-foil-owners.mjs";
import { validatePublicPolicyPosture } from "./public-policy-posture.mjs";
import { validatePolicyValueDiscriminantChokepoint } from "./policy-value-discriminant-chokepoint.mjs";
import { validatePolicyConsoleRegistration } from "./policy-console-registration.mjs";
import { findGitKeySetTripwireViolations } from "./catalog-localization-keyset-tripwire.mjs";
import { validateLostUpdateWriteGuard } from "./lost-update-write-guard.mjs";
import { validateRealClockElapsedBounds } from "./real-clock-elapsed-bounds.mjs";
import { validateProviderScopePickerShapeGuard } from "./provider-scope-picker-shape-guard.mjs";
import { validatePricingRegistryConformance } from "./pricing-registry-conformance.mjs";
import { validateJsonImportAttributes } from "./json-import-attributes.mjs";
import { validateContextRegistries } from "./context-registry-guard.mjs";
import { validateScheduledJobs } from "./scheduled-jobs.mjs";
import { findContextDependencyCycleViolations } from "./context-dependency-cycles.mjs";
import { findCustomerFeedbackDependencyViolations } from "./customer-feedback-dependencies.mjs";
import { validateChannelConnectionContractProvenance } from "./channel-connection-contract-provenance.mjs";
import { validateCancellationProducerUniqueness } from "./cancellation-producer-uniqueness.mjs";
import { validateConnectorFakeGraph } from "./connector-fake-public-codecs.mjs";
import { runSqlExecutionSurfaceGuard } from "./sql-execution-surface.mjs";
import {
  listWorkspacePackages,
  loadContextSourceManifest,
  METADATA_ONLY_WEB_HOSTS,
  repoRoot,
  workspaceRoots,
} from "../lib/repo.mjs";
import { defaultSkippedDirectories } from "../lib/files.mjs";
import { checkDbDurationBaseline } from "./db-duration-baseline.mjs";
import { staleCargoLocks, trackedCargoFiles, unsharedCargoCrates } from "./cargo-locks.mjs";
import {
  enumerateListingAttemptCallers,
  enumerateMarketplaceAttemptCallers,
  enumerateReviewReportAttemptCallers,
  readTrackedMarketplaceCallerSources,
  unpartitionedListingAttemptCallers,
  unpartitionedMarketplaceOfferCallers,
  unpartitionedReviewReportAttemptCallers,
} from "./marketplace-attempt-callers.mjs";
import { scanTcgplayerHostCredentialPolicy } from "./tcgplayer-host-credential-guard.mjs";

const roots = workspaceRoots;
const sourceExtensions = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const moduleFileExtensions = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const ignoredDirectories = defaultSkippedDirectories;
const allowedTopLevelDirectories = new Set([
  "artifacts",
  "bounded-contexts",
  "contracts",
  "deployables",
  "docs",
  "infrastructure",
  "node_modules",
  "packages",
  "scripts",
  "secure",
]);
const forbiddenBoundedContextDirectoryNames = new Set(["infrastructure", "shared"]);
const nonSupportSuffixDirectoryExceptions = new Set(["tests"]);
const supportDirectoryNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*-support$/;
const forbiddenUmbrellaSliceNames = new Set(["authoring", "customer", "items"]);
const directoryIntentAllowedFields = new Set([
  "classification",
  "crossCuttingRuntimeComposition",
  "expectedConsumers",
  "purpose",
]);
const intentPlaceholderGuardFields = ["purpose"];
const placeholderFieldTokens = new Set([
  "bd",
  "fixme",
  "misc",
  "na",
  "n/a",
  "none",
  "placeholder",
  "temp",
  "temporary",
  "tbd",
  "todo",
  "unknown",
]);
const crossCuttingRuntimeCompositionSupportDirectories = new Set(["auth-support", "request-support", "seed-support"]);
const registeredWorkerFactoryFiles = new Set();
const nonPackageWorkspaceDirectoryExceptions = new Set([
  // A Rust (Corten) app; its scripts run with the root workspace's tools.
  "deployables/corten-pilot",
  "infrastructure/digitalocean",
  "infrastructure/helm",
  "infrastructure/remote-dev",
]);
const manifestRequiredFields = [
  "contextName",
  "packageName",
  "ownedNouns",
  "streamPrefix",
  "apiBasePath",
  "slices",
  "allowedSupportDirectories",
  "publicExports",
  "allowedContextDependencies",
  "seedRequirements",
  "hostPorts",
  "apiDeployables",
  "apiRuntimeProfiles",
  "apiMounts",
  "workerRuntimeProfiles",
  "deployableContributions",
  "shellContributions",
  "directoryIntent",
];
const knownDeployables = new Set(["admin-web", "marketplace-web", "public-web"]);
const knownApiDeployables = new Set(["platform-api"]);
const knownLifecycleDeployables = new Set(["platform-api", "platform-worker"]);
const knownRuntimeDeployables = new Set(["platform-worker"]);
const knownShellDeployables = new Set(["admin-web", "marketplace-web"]);
const knownShellDeployableSlots = new Map([
  ["admin-web", new Set(["primary-nav"])],
  ["marketplace-web", new Set(["top-nav", "bottom-nav", "account-menu"])],
]);
const deployableRouteTests = /\.test\.(ts|tsx)$/;
const domainFacingImportHeuristic =
  /(?:^|\/)(?:domain|domains|query|queries|projection|projections|read-model|read-models|projector|projectors)(?:\/|$)/;
const contractsForbiddenImports = /^(react($|\/)|react-dom($|\/)|react-router($|\/)|@react-router\/|hono($|\/))/;
const forbiddenRootSurfaceReexports =
  /export\s+(?:\*|\{[\s\S]*?\})\s+from\s+["']\.\/(?:client|server|web|seed-support(?:\/[^"']+)?)["']/;
const boundedContextSurfaceFiles = new Set(["client.ts", "server.ts", "web.ts"]);
const contextRootExportContracts = new Map([
  [
    "bounded-contexts/channels",
    new Set([
      "contextManifest",
      "module",
      "TCGPLAYER_CONNECTOR_EXTENSION_ID",
      "TCGPLAYER_CONNECTOR_EXTENSION_KEY",
      "TCGPLAYER_CONNECTOR_REDIRECT_URI",
      "buildConnectorManifest",
      "ChannelEnvironment",
      "channelExecutionModes",
      "ChannelExecutionMode",
      "ChannelFetchBoundedUnknownReason",
      "channelPublicationRejectionCodes",
      "ChannelPublicationRejectionCode",
      "ChannelProviderIdentity",
      "ChannelPublicationPrice",
      "ChannelPublicationAttribute",
      "ChannelPublicationDraft",
      "PublishListingInput",
      "UpdatePriceQuantityInput",
      "DelistListingInput",
      "ChannelPublicationSuccess",
      "ChannelPublicationRejection",
      "ChannelPublicationResult",
      "ChannelStateLineV1",
      "ChannelStateFetchResult",
      "ChannelSaleLineV1",
      "ChannelSaleFetchResult",
      "ChannelPublicationCapability",
      "ChannelProviderDescriptor",
      "ResolvedChannelPublication",
      "ResolvedChannelProvider",
      "ChannelProviderRegistry",
      "createChannelProviderRegistry",
      "channelProviderRegistry",
      "assertChannelListingDelistDirective",
      "createChannelListingCompositionRuntime",
      "ChannelListingCompositionServices",
      "buildChannelCategorySourceKeys",
      "buildChannelConditionSourceKeys",
      "buildChannelGradedAttributeSourceEntries",
      "channelCompositionProfileRegistry",
      "createChannelCompositionProfileRegistry",
      "deriveChannelListingId",
      "deriveChannelSelectedOptionKey",
      "composeChannelListingPublication",
      "parseChannelListingCompositionInput",
      "ChannelMappingCandidate",
      "channelCompositionProgrammingErrors",
      "channelListingPublishStates",
      "channelMappingConfidenceTiers",
      "channelMappingDimensions",
      "channelMappingReviewStatuses",
      "channelPublicationBlockingReasons",
      "channelPublicationConfigurationBlockingReasons",
      "channelPublicationListingBlockingReasons",
      "ChannelCommandRefusal",
      "ChannelCommandResult",
      "ChannelCompositionProfile",
      "ChannelCompositionProfileRegistry",
      "ChannelCompositionProgrammingError",
      "ChannelListingCompositionInput",
      "ChannelListingCompositionResult",
      "ChannelListingDelistDirective",
      "ChannelListingDesiredStateChangedData",
      "ChannelListingEvent",
      "ChannelListingLinkState",
      "ChannelMappingConfidenceTier",
      "ChannelMappingDimension",
      "ChannelMappingResolution",
      "ChannelMappingReviewPage",
      "ChannelMappingReviewStatus",
      "ChannelPublicationAdoption",
      "ChannelPublicationBlockingReason",
      "ChannelPublicationConnectionDetail",
      "ChannelPublicationConnectionSummary",
      "ChannelPublicationOutcome",
      "ChannelPublicationSettings",
      "ChannelReferenceRead",
      "ChannelReferenceResolution",
      "ParseChannelListingCompositionInputResult",
      "ChannelListingReconciliationScope",
    ]),
  ],
]);
const approvedCrossContextTypeContracts = new Map([
  [
    "@chase-sets/channels",
    {
      importer: /^bounded-contexts\/pricing\/features\/economics\/[^/]+(?:\/.*)?\.ts$/,
      symbols: new Set(["ChannelEnvironment", "ChannelProviderIdentity"]),
    },
  ],
  [
    "@chase-sets/channels/server",
    {
      importer: /^bounded-contexts\/pricing\/features\/economics\/api\/channel-connection-identity-reader\.ts$/,
      symbols: new Set(["ChannelConnectionServices"]),
    },
  ],
  [
    "@chase-sets/commercial-terms/server",
    {
      importer:
        /^(?:bounded-contexts\/pricing\/features\/economics\/(?:api\/services|integrations\/native-commercial-terms\/provider)|bounded-contexts\/pricing\/support\/runtime-support\/services)\.ts$/,
      symbols: new Set(["CommercialTermsResolver"]),
    },
  ],
  [
    "@chase-sets/inventory/server",
    {
      importer:
        /^bounded-contexts\/channels\/(?:index|features\/(?:publication-port|reconciliation)\/domain\/contracts)\.ts$/,
      symbols: new Set(["ExternalChannelSaleKeyV1", "RecordExternalChannelSale"]),
    },
  ],
]);
const canonicalBoundedContextRootFiles = new Set([
  "README.md",
  "GLOSSARY.md",
  "api.ts",
  "client.ts",
  "context.json",
  "context.source.mjs",
  "ids.ts",
  "index.ts",
  "package.json",
  "server.ts",
  "web.ts",
]);
export function isCanonicalBoundedContextRootFile(fileName) {
  return canonicalBoundedContextRootFiles.has(fileName);
}

export function isAdmittedFeatureMetadataFile(fileName) {
  return fileName === "metadata.json";
}
const allowedFeatureSubdirectories = new Set(["api", "domain", "integrations", "read-model", "tests", "ui"]);
const singleSliceSupportFileAllowlist = [
  // Temporary migration exceptions: remove entries once each file is relocated into its owning slice.
  // {
  //   file: "bounded-contexts/<context>/<support-directory>/<file>.ts",
  //   owner: "@team-handle",
  //   removeBy: "YYYY-MM-DD",
  // },
];
const singleSliceSupportFileAllowlistByFile = new Map(
  singleSliceSupportFileAllowlist.map((entry) => [entry.file, entry]),
);
const singleSliceSupportEnforcementMode =
  process.env.STRUCTURE_SINGLE_SLICE_SUPPORT_ENFORCEMENT === "violation" ? "violation" : "warn";
const temporarySingleSliceSupportDebtFlag = process.env.STRUCTURE_ALLOW_TEMPORARY_SINGLE_SLICE_SUPPORT_DEBT === "true";
const temporarySingleSliceSupportDebtLabel =
  process.env.STRUCTURE_TEMPORARY_SINGLE_SLICE_SUPPORT_DEBT_LABEL ?? "structure-temporary-debt";
const structureMetricsOutputPath = process.env.STRUCTURE_METRICS_OUTPUT_PATH ?? "artifacts/structure-metrics.json";
const violations = [];
const warnings = [];
const lostUpdateWriteGuard = await validateLostUpdateWriteGuard({ repoRoot });
violations.push(...lostUpdateWriteGuard.violations);
const providerScopePickerShapeGuard = await validateProviderScopePickerShapeGuard({ repoRoot });
violations.push(...providerScopePickerShapeGuard.violations);
const pricingRegistryConformance = await validatePricingRegistryConformance({ repoRoot });
violations.push(...pricingRegistryConformance.violations);
const clientSurfaceConsumers = new Map();
const supportFileConsumers = new Map();
const crossContextSqlReadGuards = [
  { tableName: "identity_accounts", ownerContextName: "identity" },
  { tableName: "inventory_catalog_items", ownerContextName: "inventory" },
  { tableName: "inventory_items", ownerContextName: "inventory" },
  { tableName: "inventory_holds", ownerContextName: "inventory" },
  { tableName: "inventory_storage_locations", ownerContextName: "inventory" },
  { tableName: "ordering_order_pages", ownerContextName: "ordering" },
  { tableName: "ordering_order_line_pages", ownerContextName: "ordering" },
  { tableName: "fulfillment_shipment_pages", ownerContextName: "fulfillment" },
].map((entry) => ({
  ...entry,
  pattern: new RegExp(
    `(?:from|join|into|update|references)\\s+${entry.tableName}\\b|delete\\s+from\\s+${entry.tableName}\\b|to_regclass\\(\\s*['"]public\\.${entry.tableName}['"]\\s*\\)`,
    "i",
  ),
}));
function normalizeRelative(filePath) {
  return path.relative(repoRoot, filePath).replaceAll("\\", "/");
}

function addViolation(file, message) {
  violations.push(`${normalizeRelative(file)}: ${message}`);
}

function addPathViolation(relativePath, message) {
  violations.push(`${relativePath}: ${message}`);
}

function addPathWarning(relativePath, message) {
  warnings.push(`${relativePath}: ${message}`);
}

function recordClientSurfaceConsumer(packageName, relativeFile) {
  const consumers = clientSurfaceConsumers.get(packageName) ?? new Set();
  consumers.add(relativeFile);
  clientSurfaceConsumers.set(packageName, consumers);
}

function classifyContextTopLevelSegment(context, relativePath) {
  const remainder = relativePath.slice(`${context.root}/`.length);
  const [segment, nestedSegment] = remainder.split("/");
  if (!segment) {
    return null;
  }

  if (
    segment === "features" &&
    nestedSegment &&
    context.manifest.directoryIntent?.[nestedSegment]?.classification === "slice"
  ) {
    return { kind: "slice", name: nestedSegment };
  }

  if (
    segment === "support" &&
    nestedSegment &&
    context.manifest.directoryIntent?.[nestedSegment]?.classification === "support"
  ) {
    return { kind: "support", name: nestedSegment };
  }

  if (segment === "routes") {
    return { kind: "routes", name: "routes" };
  }

  const declaredIntent = context.manifest.directoryIntent?.[segment];
  if (declaredIntent) {
    return { kind: declaredIntent.classification, name: segment };
  }

  return { kind: "other", name: segment };
}

function recordSupportFileConsumer(importerContext, importerRelativeFile, resolvedSpecifier) {
  if (!resolvedSpecifier?.startsWith(`${importerContext.root}/`)) {
    return;
  }

  const importerSegment = classifyContextTopLevelSegment(importerContext, importerRelativeFile);
  if (!importerSegment || importerSegment.kind !== "slice") {
    return;
  }

  const importedSegment = classifyContextTopLevelSegment(importerContext, resolvedSpecifier);
  if (!importedSegment || importedSegment.kind !== "support") {
    return;
  }

  const usageRecord = supportFileConsumers.get(resolvedSpecifier) ?? {
    contextRoot: importerContext.root,
    supportDirectory: importedSegment.name,
    consumerSlices: new Set(),
  };
  usageRecord.consumerSlices.add(importerSegment.name);
  supportFileConsumers.set(resolvedSpecifier, usageRecord);
}

function formatSetValues(values) {
  return [...values].sort().join(", ") || "none";
}

function setsAreEqual(left, right) {
  if (left.size !== right.size) {
    return false;
  }

  for (const value of left) {
    if (!right.has(value)) {
      return false;
    }
  }

  return true;
}

function readGitHubPullRequestLabels() {
  if (!process.env.GITHUB_EVENT_PATH || !existsSync(process.env.GITHUB_EVENT_PATH)) {
    return [];
  }

  try {
    const eventPayload = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    return (eventPayload.pull_request?.labels ?? [])
      .map((label) => label?.name)
      .filter((label) => typeof label === "string");
  } catch {
    return [];
  }
}

function isValidIsoDate(value) {
  return /^\\d{4}-\\d{2}-\\d{2}$/.test(value);
}

function normalizeIntentFieldValue(value) {
  return value.trim().toLowerCase();
}

function splitIntentFieldTokens(value) {
  return normalizeIntentFieldValue(value)
    .split(/[^a-z0-9/.-]+/)
    .filter(Boolean);
}

function containsPlaceholderToken(value) {
  const normalized = normalizeIntentFieldValue(value);
  if (placeholderFieldTokens.has(normalized)) {
    return true;
  }

  const tokens = splitIntentFieldTokens(value);
  return tokens.some((token) => placeholderFieldTokens.has(token));
}

function collectSpecificityTerms(manifest) {
  return new Set(
    [manifest.contextName, ...(manifest.ownedNouns ?? []), ...(manifest.slices ?? [])]
      .filter((term) => typeof term === "string")
      .map((term) => term.trim().toLowerCase())
      .filter((term) => term.length >= 3),
  );
}

function hasSpecificityTerm(value, specificityTerms) {
  const normalizedValue = normalizeIntentFieldValue(value);
  for (const term of specificityTerms) {
    if (normalizedValue.includes(term)) {
      return true;
    }
  }

  return false;
}

export function validateDirectoryIntentEntry({ manifest, relativeRoot, directoryName, intent }) {
  const violations = [];
  const warnings = [];
  const intentLabel = `${relativeRoot}/context.json directoryIntent.${directoryName}`;
  const intentFieldPath = (fieldName) => `${relativeRoot}/context.json directoryIntent.${directoryName}.${fieldName}`;
  const addEntryViolation = (path, message) => violations.push({ path, message });
  const addEntryWarning = (path, message) => warnings.push({ path, message });

  if (!isPlainObject(intent)) {
    addEntryViolation(intentLabel, "intent metadata must be an object");
    return { violations, warnings };
  }

  for (const field of Object.keys(intent)) {
    if (!directoryIntentAllowedFields.has(field)) {
      addEntryViolation(
        intentFieldPath(field),
        `field is not part of the directoryIntent schema; allowed fields: ${formatSetValues(directoryIntentAllowedFields)}`,
      );
    }
  }

  if (!isValidDirectoryClassification(intent.classification)) {
    addEntryViolation(intentFieldPath("classification"), "classification must be one of: slice, support, routes");
  }

  if (typeof intent.purpose !== "string" || intent.purpose.trim().length === 0) {
    addEntryViolation(intentFieldPath("purpose"), "purpose must be a non-empty string");
  }

  if (!isStringArray(intent.expectedConsumers) || intent.expectedConsumers.length === 0) {
    addEntryViolation(intentFieldPath("expectedConsumers"), "expectedConsumers must be a non-empty array of strings");
  }

  if (Array.isArray(intent.expectedConsumers)) {
    const uniqueExpectedConsumers = new Set(intent.expectedConsumers);
    if (uniqueExpectedConsumers.size !== intent.expectedConsumers.length) {
      addEntryViolation(intentFieldPath("expectedConsumers"), "expectedConsumers must not contain duplicates");
    }
  }

  for (const field of intentPlaceholderGuardFields) {
    if (typeof intent[field] !== "string" || intent[field].trim().length === 0) {
      continue;
    }

    if (containsPlaceholderToken(intent[field])) {
      addEntryViolation(
        intentFieldPath(field),
        `must not use placeholder values (forbidden tokens: ${formatSetValues(placeholderFieldTokens)})`,
      );
    }
  }

  const specificityTerms = collectSpecificityTerms(manifest);
  if (typeof intent.purpose === "string" && intent.purpose.trim().length > 0) {
    if (!hasSpecificityTerm(intent.purpose, specificityTerms)) {
      addEntryWarning(
        intentFieldPath("purpose"),
        "should reference at least one bounded-context term or slice name from context.json (contextName, ownedNouns, or slices)",
      );
    }
  }

  return { violations, warnings };
}

function isTmpFile(file) {
  return /\.tmp($|\.)|\.(ts|tsx|json)\.tmp$/i.test(path.basename(file));
}

function matchesPackageSpecifier(specifier, packageName) {
  return specifier === packageName || specifier.startsWith(`${packageName}/`);
}

function resolveRelativeSpecifier(relativeFile, specifier) {
  if (!specifier.startsWith(".")) {
    return null;
  }

  return path.posix.normalize(path.posix.join(path.posix.dirname(relativeFile), specifier));
}

function classifyRouteOrShellSupportFile(relativeFile) {
  if (relativeFile.includes("/routes/")) {
    return "routes";
  }
  if (relativeFile.includes("/shell-support/")) {
    return "shell-support";
  }
  return null;
}

function extractImportSpecifiers(content) {
  const specifiers = [];
  const patterns = [
    /from\s+["']([^"']+)["']/g,
    /import\s*\(\s*["']([^"']+)["']\s*\)/g,
    /export\s+[^\n]*from\s+["']([^"']+)["']/g,
    /(?:^|;)[ \t]*import\s*["']([^"'\s]+)["']/gm,
  ];

  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      specifiers.push(match[1]);
    }
  }

  return specifiers;
}

export function isApprovedCrossContextTypeContractImport(relativeFile, specifier, content) {
  const contract = approvedCrossContextTypeContracts.get(specifier);
  if (!contract || !contract.importer.test(relativeFile.replaceAll("\\", "/"))) return false;

  const declarations = [...content.matchAll(/(?:^|\n)\s*import\s+([\s\S]*?)\s+from\s+["']([^"']+)["']\s*;?/g)]
    .filter((match) => match[2] === specifier)
    .map((match) => match[1].trim());
  const references = extractImportSpecifiers(content).filter((candidate) => candidate === specifier);
  if (declarations.length === 0 || declarations.length !== references.length) return false;

  return declarations.every((declaration) => {
    const named = declaration.match(/^type\s*\{([\s\S]*)\}$/);
    if (!named) return false;
    const symbols = named[1]
      .split(",")
      .map((member) => member.trim())
      .filter(Boolean)
      .map((member) => member.replace(/^type\s+/, "").split(/\s+as\s+/)[0]);
    return symbols.length > 0 && symbols.every((symbol) => contract.symbols.has(symbol));
  });
}

function stripContextManifestSurfaceExport(content) {
  return content
    .replace(/^\s*export\s+\{\s*default\s+as\s+contextManifest\s*\}\s+from\s+["']\.\/context\.json["'];?\s*$/gm, "")
    .trim();
}

export function findContextRootExportViolation(content, contextRoot = "") {
  const diagnostic = contextRootExportContracts.has(contextRoot)
    ? "context root entrypoint exports must match the approved closed contract"
    : "context root entrypoints must export only contextManifest and module";
  const exportStarts = [...content.matchAll(/^\s*export\b/gm)].length;
  const reexports = [
    ...content.matchAll(/^\s*export\s*\{([\s\S]*?)\}\s*from\s*["'][^"']+["'](?:\s+with\s*\{[^}]+\})?;\s*$/gm),
  ];
  const moduleDeclarations = [...content.matchAll(/^\s*export\s+const\s+module\b/gm)];
  if (exportStarts !== reexports.length + moduleDeclarations.length) return diagnostic;

  const canonicalManifest = 'export { default as contextManifest } from "./context.json" with { type: "json" };';
  const manifestReexports = reexports.filter((match) =>
    match[1]
      .split(",")
      .map((member) => member.trim())
      .includes("default as contextManifest"),
  );
  if (manifestReexports.some((match) => match[0].trim() !== canonicalManifest)) return diagnostic;

  const exportedNames = new Set(moduleDeclarations.map(() => "module"));
  for (const match of reexports) {
    for (const rawMember of match[1].split(",")) {
      const member = rawMember.trim().replace(/^type\s+/, "");
      if (!member) continue;
      exportedNames.add(member.split(/\s+as\s+/).at(-1));
    }
  }

  const contract = contextRootExportContracts.get(contextRoot);
  if (contract) {
    if (exportedNames.size !== contract.size || [...contract].some((name) => !exportedNames.has(name))) {
      return diagnostic;
    }
    return null;
  }

  return [...exportedNames].some((name) => name !== "contextManifest" && name !== "module") ? diagnostic : null;
}

function extractExportedValueNames(content) {
  const names = new Set();

  for (const match of content.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z0-9_]+)/g)) {
    names.add(match[1]);
  }

  for (const match of content.matchAll(/export\s+(?:const|let|var|class)\s+([A-Za-z0-9_]+)/g)) {
    names.add(match[1]);
  }

  for (const match of content.matchAll(/export\s*\{([^}]+)\}/g)) {
    const entries = match[1]
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);

    for (const entry of entries) {
      if (entry.startsWith("type ")) {
        continue;
      }

      const aliasMatch = entry.match(/(?:[A-Za-z0-9_]+\s+as\s+)?([A-Za-z0-9_]+)/);
      if (aliasMatch?.[1]) {
        names.add(aliasMatch[1]);
      }
    }
  }

  return names;
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isBoolean(value) {
  return value === true || value === false;
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateEventDeclarationOptions(declaration, declarationLabel) {
  const diagnostics = [];
  const addDiagnostic = (message) => {
    diagnostics.push(`${declarationLabel}: ${message}`);
  };

  if (!isPlainObject(declaration)) {
    return diagnostics;
  }

  if (
    "subscriptionName" in declaration &&
    (typeof declaration.subscriptionName !== "string" || declaration.subscriptionName.trim().length === 0)
  ) {
    addDiagnostic("subscriptionName must be a non-empty string when provided");
  }

  if ("filterToEventTypes" in declaration && !isBoolean(declaration.filterToEventTypes)) {
    addDiagnostic("filterToEventTypes must be a boolean when provided");
  }

  return diagnostics;
}

export function validateProjectionGroupOwnershipReset(projectionGroup, projectionGroupLabel) {
  const diagnostics = [];
  const addDiagnostic = (message) => {
    diagnostics.push(`${projectionGroupLabel}: ${message}`);
  };

  if (
    "handlerKind" in projectionGroup &&
    projectionGroup.handlerKind !== "projection" &&
    projectionGroup.handlerKind !== "reaction"
  ) {
    addDiagnostic("handlerKind must be projection or reaction when provided");
  }

  if ("sideEffectOnly" in projectionGroup && !isBoolean(projectionGroup.sideEffectOnly)) {
    addDiagnostic("sideEffectOnly must be a boolean when provided");
  }

  if ("independentSources" in projectionGroup && !isBoolean(projectionGroup.independentSources)) {
    addDiagnostic("independentSources must be a boolean when provided");
  }

  const handlerKind = projectionGroup.handlerKind ?? "projection";
  const sideEffectOnly = projectionGroup.sideEffectOnly === true;
  if (!isStringArray(projectionGroup.ownedTables)) {
    addDiagnostic("ownedTables must be an array of strings");
  } else if (sideEffectOnly && projectionGroup.ownedTables.length > 0) {
    addDiagnostic("sideEffectOnly projection groups must not declare ownedTables");
  } else if (handlerKind === "projection" && !sideEffectOnly && projectionGroup.ownedTables.length === 0) {
    addDiagnostic("ownedTables must be a non-empty array of strings unless sideEffectOnly is true");
  }

  const supportedResetStrategies = new Set([
    "append-only-no-reset",
    "generation-cutover",
    "replay-only",
    "truncate-owned-tables",
  ]);
  if (!supportedResetStrategies.has(projectionGroup.resetStrategy)) {
    addDiagnostic(
      "resetStrategy must be one of append-only-no-reset, generation-cutover, replay-only, or truncate-owned-tables",
    );
  }
  if (sideEffectOnly && projectionGroup.resetStrategy !== "replay-only") {
    addDiagnostic("sideEffectOnly projection groups must use replay-only resetStrategy");
  }
  if (handlerKind === "reaction" && projectionGroup.resetStrategy !== "replay-only") {
    addDiagnostic("reaction groups must use replay-only resetStrategy");
  }

  if ("requiredDuringBootstrap" in projectionGroup && !isBoolean(projectionGroup.requiredDuringBootstrap)) {
    addDiagnostic("requiredDuringBootstrap must be a boolean when provided");
  }

  return diagnostics;
}

export function validateEventReactionDeclaration(reaction, reactionLabel) {
  const diagnostics = [];
  const addDiagnostic = (message) => {
    diagnostics.push(`${reactionLabel}: ${message}`);
  };

  if (!isPlainObject(reaction)) {
    addDiagnostic("event reaction must be an object");
    return diagnostics;
  }

  diagnostics.push(...validateEventDeclarationOptions(reaction, reactionLabel));

  if (typeof reaction.sourceContextName !== "string" || reaction.sourceContextName.length === 0) {
    addDiagnostic("sourceContextName must be a non-empty string");
  }

  if (typeof reaction.reactionName !== "string" || reaction.reactionName.length === 0) {
    addDiagnostic("reactionName must be a non-empty string");
  }

  if (!Number.isInteger(reaction.subscriptionVersion) || reaction.subscriptionVersion < 1) {
    addDiagnostic("subscriptionVersion must be an integer >= 1");
  }

  if (!isStringArray(reaction.reactionHandlerSetNames) || reaction.reactionHandlerSetNames.length === 0) {
    addDiagnostic("reactionHandlerSetNames must be a non-empty array of strings");
  }

  // Legacy guard. Reaction retry and failure behavior is fixed by the shared
  // runtime, so these retired single-value keys are refused on presence instead
  // of being ignored: validateEventDeclarationOptions does not reject unknown
  // declaration keys, and a stale declaration would otherwise pass silently.
  // Delete this guard when unknown declaration keys are rejected there.
  const retiredReactionKeys = ["idempotencyPolicy", "retryPolicy", "failurePolicy"];
  for (const retiredKey of retiredReactionKeys) {
    if (retiredKey in reaction) {
      addDiagnostic(`${retiredKey} is retired and must be removed; the shared runtime fixes reaction semantics`);
    }
  }

  if ("eventTypes" in reaction && !isStringArray(reaction.eventTypes)) {
    addDiagnostic("eventTypes must be an array of strings when provided");
  }

  if ("streamPrefixes" in reaction && !isStringArray(reaction.streamPrefixes)) {
    addDiagnostic("streamPrefixes must be an array of strings when provided");
  }

  if ("order" in reaction && (typeof reaction.order !== "number" || Number.isNaN(reaction.order))) {
    addDiagnostic("order must be a number when provided");
  }

  return diagnostics;
}

function isEventSubscriptionDeclaration(value) {
  return isPlainObject(value);
}

export function isAllowedPublicExportName(value) {
  return (
    value === "." ||
    value === "./context" ||
    value === "./client" ||
    value === "./host-config" ||
    value === "./localization" ||
    value === "./seed-support/*" ||
    value === "./test-support" ||
    value === "./integration/link-intents" ||
    value === "./server" ||
    value === "./web" ||
    value === "./routes/*"
  );
}

export function singleSliceSupportSeverity({ sourceBacked, enforcementMode }) {
  return sourceBacked || enforcementMode === "violation" ? "violation" : "warn";
}

export function findLinkIntentExportViolation(manifest, target) {
  if (target !== "./support/runtime-support/link-intents.ts")
    return "link-intent integration must target the generated runtime-support builder";
  if (
    !manifest.deployableContributions?.some((contribution) =>
      contribution.routes?.some((route) => route.canonicalLink?.kind === "route-derived"),
    )
  )
    return "link-intent integration requires owner-published canonical route metadata";
  return null;
}

function isValidDirectoryClassification(value) {
  return value === "slice" || value === "support" || value === "routes";
}

function resolveExistingModulePath(rootDir, relativeSpecifier) {
  const normalized = relativeSpecifier.replace(/^\.\//, "");
  const absoluteBase = path.join(rootDir, normalized);

  if (existsSync(absoluteBase)) {
    return absoluteBase;
  }

  for (const extension of moduleFileExtensions) {
    const candidate = `${absoluteBase}${extension}`;
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  for (const extension of moduleFileExtensions) {
    const candidate = path.join(absoluteBase, `index${extension}`);
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

function resolveLocalizationModulePath(rootDir, relativeSpecifier) {
  const normalized = relativeSpecifier.replace(/^\.\//, "");
  const absoluteBase = path.join(rootDir, normalized);
  const isFile = (candidate) => existsSync(candidate) && statSync(candidate).isFile();

  if (isFile(absoluteBase)) {
    return absoluteBase;
  }

  for (const extension of moduleFileExtensions) {
    const candidate = `${absoluteBase}${extension}`;
    if (isFile(candidate)) {
      return candidate;
    }
  }

  for (const extension of moduleFileExtensions) {
    const candidate = path.join(absoluteBase, `index${extension}`);
    if (isFile(candidate)) {
      return candidate;
    }
  }

  return null;
}

function readRelativeModuleSource(relativeSpecifier) {
  const resolvedPath = resolveExistingModulePath(repoRoot, relativeSpecifier);
  if (!resolvedPath) {
    return null;
  }

  return readFileSync(resolvedPath, "utf8");
}

function stripKnownModuleExtension(relativeFile) {
  for (const extension of moduleFileExtensions) {
    if (relativeFile.endsWith(extension)) {
      return relativeFile.slice(0, -extension.length);
    }
  }

  return relativeFile;
}

function isExportedFromContextServer(supportFile, usageRecord) {
  const serverSource = readRelativeModuleSource(`${usageRecord.contextRoot}/server`);
  if (!serverSource) {
    return false;
  }

  const contextRootPath = path.join(repoRoot, usageRecord.contextRoot);
  for (const specifier of extractImportSpecifiers(serverSource)) {
    const resolvedPath = resolveExistingModulePath(contextRootPath, specifier);
    if (!resolvedPath) {
      continue;
    }

    if (stripKnownModuleExtension(normalizeRelative(resolvedPath)) === supportFile) {
      return true;
    }
  }

  return false;
}

function isRequestSupportAdapter(supportFile, usageRecord, contextManifests) {
  if (usageRecord.supportDirectory !== "request-support") {
    return false;
  }

  const context = contextManifests.get(usageRecord.contextRoot);
  if (!context) {
    return false;
  }

  if (isExportedFromContextServer(supportFile, usageRecord)) {
    return true;
  }

  const source = readRelativeModuleSource(supportFile);
  if (!source) {
    return false;
  }

  return (context.manifest.allowedContextDependencies ?? []).some((packageName) =>
    source.includes(`${packageName}/server`),
  );
}

export async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  const directories = [dir];

  for (const entry of entries) {
    if (entry.isDirectory() && ignoredDirectories.has(entry.name)) {
      continue;
    }

    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await walk(fullPath);
      files.push(...nested.files);
      directories.push(...nested.directories);
      continue;
    }

    files.push(fullPath);
  }

  return { files, directories };
}

async function loadContextManifests() {
  const root = path.join(repoRoot, "bounded-contexts");
  const entries = await readdir(root, { withFileTypes: true });
  const manifests = new Map();

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }

    const contextRootAbs = path.join(root, entry.name);
    const packagePath = path.join(contextRootAbs, "package.json");
    const manifestPath = path.join(contextRootAbs, "context.json");

    if (!existsSync(packagePath)) {
      continue;
    }

    if (!existsSync(manifestPath)) {
      addPathViolation(
        `bounded-contexts/${entry.name}/context.json`,
        "implemented context must declare a context manifest",
      );
      continue;
    }

    const sourcePath = path.join(contextRootAbs, "context.source.mjs");
    let manifest;
    if (existsSync(sourcePath)) {
      try {
        manifest = loadContextSourceManifest(sourcePath);
      } catch (error) {
        addPathViolation(
          `bounded-contexts/${entry.name}/context.source.mjs`,
          error instanceof Error ? error.message : String(error),
        );
        manifest = {};
      }
    } else {
      manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    }
    const packageJson = JSON.parse(await readFile(packagePath, "utf8"));
    const relativeRoot = `bounded-contexts/${entry.name}`;

    for (const field of manifestRequiredFields) {
      if (!(field in manifest)) {
        addPathViolation(`${relativeRoot}/context.json`, `manifest must declare ${field}`);
      }
    }

    if (manifest.packageName !== packageJson.name) {
      addPathViolation(relativeRoot, "context manifest packageName must match package.json name");
    }

    if (typeof manifest.contextName !== "string" || manifest.contextName.length === 0) {
      addPathViolation(`${relativeRoot}/context.json`, "contextName must be a non-empty string");
    }

    if (!isStringArray(manifest.ownedNouns)) {
      addPathViolation(`${relativeRoot}/context.json`, "ownedNouns must be an array of strings");
    }

    if (typeof manifest.streamPrefix !== "string" || !manifest.streamPrefix.endsWith(".")) {
      addPathViolation(`${relativeRoot}/context.json`, "streamPrefix must be a dotted string ending in '.'");
    }

    if (typeof manifest.apiBasePath !== "string" || !manifest.apiBasePath.startsWith("/")) {
      addPathViolation(`${relativeRoot}/context.json`, "apiBasePath must be an absolute path");
    }

    if (!isStringArray(manifest.slices)) {
      addPathViolation(`${relativeRoot}/context.json`, "slices must be an array of strings");
    } else {
      for (const sliceName of manifest.slices) {
        if (forbiddenUmbrellaSliceNames.has(sliceName)) {
          addPathViolation(
            `${relativeRoot}/context.json`,
            `slice names must be concrete capabilities or journeys, not umbrella labels (${sliceName})`,
          );
        }
      }
    }

    if (!isStringArray(manifest.allowedSupportDirectories)) {
      addPathViolation(`${relativeRoot}/context.json`, "allowedSupportDirectories must be an array of strings");
    } else {
      const declaredSlices = new Set(manifest.slices ?? []);
      const seenSupportDirectories = new Set();

      for (const supportDirectory of manifest.allowedSupportDirectories) {
        if (seenSupportDirectories.has(supportDirectory)) {
          addPathViolation(
            `${relativeRoot}/context.json`,
            `allowedSupportDirectories must not contain duplicates (${supportDirectory})`,
          );
        }
        seenSupportDirectories.add(supportDirectory);

        if (declaredSlices.has(supportDirectory)) {
          addPathViolation(
            `${relativeRoot}/context.json`,
            `allowedSupportDirectories entry must not overlap slices (${supportDirectory})`,
          );
        }

        const hasSupportSuffix = supportDirectoryNamePattern.test(supportDirectory);
        if (!hasSupportSuffix && !nonSupportSuffixDirectoryExceptions.has(supportDirectory)) {
          addPathViolation(
            `${relativeRoot}/context.json`,
            `support directories must use *-support naming unless explicitly exempt (tests): ${supportDirectory}`,
          );
        }
      }
    }

    if (!isPlainObject(manifest.directoryIntent)) {
      addPathViolation(`${relativeRoot}/context.json`, "directoryIntent must be an object");
    } else {
      for (const [directoryName, intent] of Object.entries(manifest.directoryIntent)) {
        const diagnostics = validateDirectoryIntentEntry({ manifest, relativeRoot, directoryName, intent });
        for (const violation of diagnostics.violations) {
          addPathViolation(violation.path, violation.message);
        }
        for (const warning of diagnostics.warnings) {
          addPathWarning(warning.path, warning.message);
        }
      }
    }

    if ("plannedSupportDirectories" in manifest && !isStringArray(manifest.plannedSupportDirectories)) {
      addPathViolation(
        `${relativeRoot}/context.json`,
        "plannedSupportDirectories must be an array of strings when provided",
      );
    }

    if ("localeCatalogs" in manifest && !isStringArray(manifest.localeCatalogs)) {
      addPathViolation(`${relativeRoot}/context.json`, "localeCatalogs must be an array of strings when provided");
    }

    if (!isStringArray(manifest.publicExports)) {
      addPathViolation(`${relativeRoot}/context.json`, "publicExports must be an array of strings");
    }

    if (!isStringArray(manifest.allowedContextDependencies)) {
      addPathViolation(`${relativeRoot}/context.json`, "allowedContextDependencies must be an array of package names");
    }

    if (!isStringArray(manifest.seedRequirements)) {
      addPathViolation(`${relativeRoot}/context.json`, "seedRequirements must be an array of context names");
    }

    if (
      manifest.contextName === "payments" &&
      (!Array.isArray(manifest.eventSubscriptions) ||
        !manifest.eventSubscriptions.some(
          (subscription) =>
            subscription.sourceContextName === "ordering" &&
            subscription.projectionName === "payments-order-input-projection",
        ) ||
        !Array.isArray(manifest.projectionGroups) ||
        !manifest.projectionGroups.some(
          (group) =>
            group.projectionName === "payments-order-input-projection" &&
            Array.isArray(group.sourceContextNames) &&
            group.sourceContextNames.includes("ordering"),
        ))
    ) {
      addPathViolation(
        `${relativeRoot}/context.json`,
        "payments must declare an ordering-backed payments-order-input-projection projection group",
      );
    }

    if ("eventSubscriptions" in manifest && !Array.isArray(manifest.eventSubscriptions)) {
      addPathViolation(`${relativeRoot}/context.json`, "eventSubscriptions must be an array when provided");
    }

    if ("eventReactions" in manifest && !Array.isArray(manifest.eventReactions)) {
      addPathViolation(`${relativeRoot}/context.json`, "eventReactions must be an array when provided");
    }

    if ("projectionGroups" in manifest && !Array.isArray(manifest.projectionGroups)) {
      addPathViolation(`${relativeRoot}/context.json`, "projectionGroups must be an array when provided");
    }

    if (
      ((Array.isArray(manifest.eventSubscriptions) && manifest.eventSubscriptions.length > 0) ||
        (Array.isArray(manifest.eventReactions) && manifest.eventReactions.length > 0)) &&
      !Array.isArray(manifest.projectionGroups)
    ) {
      addPathViolation(
        `${relativeRoot}/context.json`,
        "contexts with eventSubscriptions or eventReactions must declare projectionGroups",
      );
    }

    if (!Array.isArray(manifest.hostPorts)) {
      addPathViolation(`${relativeRoot}/context.json`, "hostPorts must be an array");
    }

    if (!isStringArray(manifest.apiDeployables)) {
      addPathViolation(`${relativeRoot}/context.json`, "apiDeployables must be an array of deployable names");
    }

    if ("runtimeDeployables" in manifest && !isStringArray(manifest.runtimeDeployables)) {
      addPathViolation(
        `${relativeRoot}/context.json`,
        "runtimeDeployables must be an array of deployable names when provided",
      );
    }

    if ("sourceRuntimeDeployables" in manifest && !isStringArray(manifest.sourceRuntimeDeployables)) {
      addPathViolation(
        `${relativeRoot}/context.json`,
        "sourceRuntimeDeployables must be an array of deployable names when provided",
      );
    }

    if (!Array.isArray(manifest.apiMounts)) {
      addPathViolation(`${relativeRoot}/context.json`, "apiMounts must be an array");
    }

    if (
      Array.isArray(manifest.apiDeployables) &&
      manifest.apiDeployables.length > 0 &&
      (!Array.isArray(manifest.apiMounts) || manifest.apiMounts.length === 0)
    ) {
      addPathViolation(
        `${relativeRoot}/context.json`,
        "apiMounts must declare at least one API contribution when apiDeployables are configured",
      );
    }

    if (!Array.isArray(manifest.deployableContributions)) {
      addPathViolation(`${relativeRoot}/context.json`, "deployableContributions must be an array");
    }

    if (!Array.isArray(manifest.shellContributions)) {
      addPathViolation(`${relativeRoot}/context.json`, "shellContributions must be an array");
    }

    manifests.set(relativeRoot, {
      root: relativeRoot,
      rootAbs: contextRootAbs,
      manifest,
      packageJson,
      packageName: manifest.packageName,
      sourceBacked: existsSync(sourcePath),
    });
  }

  return manifests;
}

export async function findWorkspaceDirectoryManifestViolations(options = {}) {
  const rootDir = options.repoRoot ?? repoRoot;
  const workspaceRootNames = options.workspaceRoots ?? roots;
  const diagnostics = [];

  for (const workspaceRoot of workspaceRootNames) {
    const rootPath = path.join(rootDir, workspaceRoot);
    const entries = await readdir(rootPath, { withFileTypes: true }).catch(() => []);

    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }

      const relativeDirectory = `${workspaceRoot}/${entry.name}`;
      if (nonPackageWorkspaceDirectoryExceptions.has(relativeDirectory)) {
        continue;
      }

      const directoryPath = path.join(rootPath, entry.name);
      if (!existsSync(path.join(directoryPath, "package.json"))) {
        diagnostics.push({
          path: `${relativeDirectory}/package.json`,
          message: "workspace directory must declare package.json",
        });
        continue;
      }

      if (workspaceRoot === "bounded-contexts" && !existsSync(path.join(directoryPath, "context.json"))) {
        diagnostics.push({
          path: `${relativeDirectory}/context.json`,
          message: "bounded context workspace directory must declare context.json",
        });
      }
    }
  }

  return diagnostics;
}

function isTestFile(relativeFile) {
  return (
    relativeFile.includes("/tests/") ||
    relativeFile.includes("/__tests__/") ||
    relativeFile.endsWith(".test.ts") ||
    relativeFile.endsWith(".test.tsx") ||
    relativeFile.endsWith(".test.js") ||
    relativeFile.endsWith(".test.jsx")
  );
}

function isRunnableWorkspaceTestFile(relativeFile) {
  return /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(relativeFile);
}

const testsWithoutDatabase = '--exclude "**/*.db.test.*"';

/**
 * A test's file name decides whether it runs with PostgreSQL: `test:db` selects every `.db.test.` file and the
 * scripts that run without a database exclude them, so no script may keep its own list of files.
 */
export function databaseTestScriptViolations({ packageJson, testFiles, readsDatabaseUrl }) {
  const scripts = packageJson.scripts ?? {};
  const unitScripts = ["test:unit", "test:fast", ...(packageJson.chaseSets?.testProfile === "db" ? [] : ["test"])];
  const unitCommands = unitScripts.filter((name) => typeof scripts[name] === "string");
  const databaseCommands = Object.keys(scripts).filter((name) => /^test:db(?::|$)/.test(name));
  const hasDatabaseTests = testFiles.some((file) => file.includes(".db.test."));
  const violations = [];

  if (hasDatabaseTests && databaseCommands.length === 0) {
    violations.push("workspace has .db.test. files but no test:db script");
  }
  for (const name of [...unitCommands, ...databaseCommands]) {
    if (/\w\.db\.test\./.test(scripts[name])) {
      violations.push(`${name} names single .db.test. files; select them by the file name rule instead`);
    }
  }
  if (unitCommands.length === 0) {
    return violations;
  }
  if (hasDatabaseTests) {
    for (const name of unitCommands.filter((name) => !scripts[name].includes(testsWithoutDatabase))) {
      violations.push(`${name} runs without a database and must carry ${testsWithoutDatabase}`);
    }
  }
  for (const name of databaseCommands) {
    if (scripts[name].includes("vitest run") && !/\s\.db\.test\.(?:\s|$)/.test(scripts[name])) {
      violations.push(`${name} must select its files with the .db.test. filter`);
    }
  }
  for (const file of testFiles.filter((file) => !file.includes(".db.test.") && readsDatabaseUrl(file))) {
    violations.push(`${file} reads TEST_DATABASE_URL, so its name must end in .db.test.ts or .db.test.tsx`);
  }
  return violations;
}

function isTypecheckableWorkspaceTestFile(relativeFile) {
  return /\.(?:test|spec)\.tsx?$/.test(relativeFile);
}

function isWebDeployableFile(relativeFile) {
  return /deployables\/(admin-web|marketplace)\//.test(relativeFile);
}

function isApiDeployableFile(relativeFile) {
  return /deployables\/(platform-api|platform-worker)\//.test(relativeFile);
}

function hasSafePathSegments(value) {
  return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

export function hasValidTestSupportDeclaration(targetContext) {
  const target = targetContext?.packageJson?.exports?.["./test-support"];
  if (
    typeof targetContext?.packageName !== "string" ||
    targetContext.packageName !== targetContext.packageJson?.name ||
    targetContext.packageName !== targetContext.manifest?.packageName ||
    !Array.isArray(targetContext.manifest?.publicExports) ||
    !targetContext.manifest.publicExports.includes("./test-support") ||
    typeof targetContext.rootAbs !== "string" ||
    !path.isAbsolute(targetContext.rootAbs) ||
    typeof target !== "string" ||
    !target.startsWith("./") ||
    /[\\:*?#[\]{}]/.test(target) ||
    !hasSafePathSegments(target.slice(2)) ||
    !/^\.\/features\/[^/]+\/tests\/(?:[^/]+\/)*[^/]+\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(target)
  ) {
    return false;
  }
  try {
    const root = realpathSync(targetContext.rootAbs);
    const file = realpathSync(path.resolve(targetContext.rootAbs, target));
    const relative = path.relative(root, file).replaceAll("\\", "/");
    const testsRoot = target.slice(2).split("/").slice(0, 3).join("/");
    return relative.startsWith(`${testsRoot}/`) && hasSafePathSegments(relative) && statSync(file).isFile();
  } catch {
    return false;
  }
}

export function findTestSupportImportViolations(relativeFile, content, contexts) {
  const targets = [...contexts];
  return ts.preProcessFile(content, true, true).importedFiles.flatMap(({ fileName: specifier }) => {
    const normalized = specifier.replaceAll("\\", "/");
    const target = targets.find(({ packageName }) => normalized.startsWith(`${packageName}/test-support`));
    if (!target || isAllowedDeployableBoundedContextImport(relativeFile, specifier, target)) return [];
    return [
      `bounded-context test-support requires a declared slice-local target and a platform-api DB witness (${specifier})`,
    ];
  });
}

export function isAllowedDeployableBoundedContextImport(relativeFile, specifier, targetContext) {
  const normalizedFile = relativeFile.replaceAll("\\", "/");
  if (/^@chase-sets\/[^/]+\/test-support(?:[/\\?#]|$)/.test(specifier)) {
    return (
      (/^deployables\/platform-api\/__tests__\/(?:[^/]+\/)*[^/]+\.db\.test\.ts$/.test(normalizedFile) ||
        /^deployables\/marketplace-seed-testing\/(?:index\.ts|tests\/(?:[^/]+\/)*[^/]+\.test\.ts)$/.test(
          normalizedFile,
        )) &&
      !/[:?#]/.test(normalizedFile) &&
      hasSafePathSegments(normalizedFile) &&
      specifier === `${targetContext?.packageName}/test-support` &&
      hasValidTestSupportDeclaration(targetContext)
    );
  }
  if (normalizedFile.startsWith("deployables/tcgplayer-operator-extension/")) {
    return specifier === "@chase-sets/catalog/client";
  }
  if (
    normalizedFile.startsWith("deployables/tcgplayer-connector-extension/") &&
    specifier === "@chase-sets/catalog/client"
  ) {
    return true;
  }
  if (
    normalizedFile.startsWith("deployables/tcgplayer-connector-extension/") &&
    specifier === "@chase-sets/channels/client"
  ) {
    return true;
  }
  // The founder's one-session staged-import qualification probe reaches Channels through one module.
  if (
    normalizedFile === "deployables/tcgplayer-qualification-probe/src/channels.ts" &&
    specifier === "@chase-sets/channels/client"
  ) {
    return true;
  }

  if (
    /^deployables\/corten-pilot\/e2e\/(?:[^/]+\/)*[^/]+\.spec\.ts$/.test(normalizedFile) &&
    normalizedFile.split("/").every((segment) => segment !== "." && segment !== "..") &&
    targetContext?.packageName === targetContext?.packageJson?.name &&
    targetContext?.packageName === targetContext?.manifest?.packageName &&
    typeof targetContext?.rootAbs === "string" &&
    specifier.startsWith(`${targetContext.packageName}/seed-support/`)
  ) {
    const subpath = specifier.slice(`${targetContext.packageName}/seed-support/`.length);
    const exportTarget = targetContext.packageJson.exports?.["./seed-support/*"];
    if (
      subpath.includes("\\") ||
      subpath.split("/").some((segment) => segment === "" || segment === "." || segment === "..") ||
      !(targetContext.manifest.publicExports ?? []).includes("./seed-support/*") ||
      typeof exportTarget !== "string" ||
      !exportTarget.startsWith("./")
    ) {
      return false;
    }

    const mappedTarget = exportTarget.slice(2).replaceAll("*", subpath);
    if (
      mappedTarget.includes("\\") ||
      mappedTarget.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
    ) {
      return false;
    }
    const resolvedTarget = resolveExistingModulePath(targetContext.rootAbs, mappedTarget);
    return resolvedTarget !== null && statSync(resolvedTarget).isFile();
  }

  if (isWebDeployableFile(relativeFile) && !isTestFile(relativeFile)) {
    return /^@chase-sets\/[^/]+\/(context|host-config|web|server|routes\/.+)$/.test(specifier);
  }

  if (isApiDeployableFile(relativeFile) && !isTestFile(relativeFile)) {
    return /^@chase-sets\/[^/]+(?:\/server)?$/.test(specifier);
  }

  return /^@chase-sets\/[^/]+(?:\/(context|host-config|web|server|routes\/.+))?$/.test(specifier);
}

function isAllowedContextImporter(relativeFile) {
  return (
    relativeFile.includes("/tests/") ||
    relativeFile.includes("/__tests__/") ||
    relativeFile.includes("/seed-support/") ||
    relativeFile.endsWith(".test.ts") ||
    relativeFile.endsWith(".test.tsx") ||
    relativeFile.endsWith(".test.js") ||
    relativeFile.endsWith(".test.jsx") ||
    relativeFile.endsWith("/seed.ts") ||
    relativeFile.endsWith("/seed.test.ts")
  );
}

// A context whose route contributions mount route modules must export ./routes/* publicly. A metadata-only
// host's contributions name no route module, so they alone do not require the export.
export function findRoutesExportViolation(manifest) {
  const mountsRouteModules = (manifest.deployableContributions ?? []).some(
    (contribution) => !METADATA_ONLY_WEB_HOSTS.includes(contribution?.deployable),
  );
  return mountsRouteModules && !(manifest.publicExports ?? []).includes("./routes/*")
    ? "contexts with route contributions must export ./routes/* publicly"
    : null;
}

export function findAuthOwnershipViolations(manifest) {
  if (manifest.contextName !== "auth") return [];
  return ["authentication", "session-journey", "account-selection"]
    .filter((noun) => !(manifest.ownedNouns ?? []).includes(noun))
    .map((noun) => `Auth must own ${noun}`);
}

export function findDeployableBoundaryViolation(relativeFile, content) {
  if (!relativeFile.startsWith("deployables/")) return null;
  if (path.posix.basename(relativeFile) === "api.server.ts") {
    return "deployables must not define local business API helpers";
  }
  if (/\/src\/stack\.ts$/.test(relativeFile)) {
    return "API deployables must not keep hand-written stack composition modules";
  }
  if (/\/src\/seed-stack\.ts$/.test(relativeFile)) {
    return "API deployables must not keep hand-written seed stack composition modules";
  }
  if (isTestFile(relativeFile) && /@chase-sets\/[^/]+\/client/.test(content)) {
    return "deployable tests must not depend on bounded-context client surfaces";
  }
  return null;
}

function isAllowedServerSurfaceConsumer(relativeFile) {
  return (
    registeredWorkerFactoryFiles.has(relativeFile) ||
    relativeFile.includes("/auth-api/") ||
    relativeFile.includes("/support/api-support/") ||
    relativeFile.includes("/routes/") ||
    relativeFile.includes("/request-support/") ||
    relativeFile.includes("/support/request-support/") ||
    relativeFile.includes("/support/ucp-support/") ||
    relativeFile.includes("/route-support/") ||
    relativeFile.includes("/support/route-support/") ||
    relativeFile.endsWith("/api.ts")
  );
}

const routeAdapterExportPattern =
  /\bexport\s+(?:async\s+)?function\s+(?:loader|action)\b|\bexport\s+const\s+(?:loader|action)\b|\bexport\s*\{[^}]*\b(?:loader|action)\b[^}]*\}/;

export function findRouteSupportPlacementViolation({ relativeFile, content, contextManifest, isTest = false }) {
  if (isTest) {
    return null;
  }

  const match = relativeFile.match(/^bounded-contexts\/[^/]+\/support\/([^/]+)\/.+\.[cm]?[jt]sx?$/);
  if (!match) {
    return null;
  }

  const supportDirectory = match[1];
  if (supportDirectory === "route-support") {
    return null;
  }

  const supportIntent = contextManifest?.directoryIntent?.[supportDirectory];
  if (supportIntent?.crossCuttingRuntimeComposition === true) {
    return null;
  }

  if (!routeAdapterExportPattern.test(content)) {
    return null;
  }

  return `route loader/action modules must live under support/route-support/<route-name>/, not support/${supportDirectory}/`;
}

function hasBrowserUnsafeLocalizationSpecifier(content) {
  const unsafePatterns = [
    /(?:^|["'])node:[^"'\n]+/,
    /(?:^|["'])(?:fs|path|crypto|pg|react-router\/node|\.\/server)(?:["'\/]|$)/,
    /(?:^|["'])[^"'\n]*\/server(?:["'\/]|$)/,
    /process\.env|globalThis\.process|window\.location\.assign/,
  ];
  return (
    extractImportSpecifiers(content).some((specifier) => unsafePatterns.some((pattern) => pattern.test(specifier))) ||
    /process\.env|globalThis\.process|window\.location\.assign/.test(content)
  );
}

export function findBrowserUnsafeLocalizationExport(content) {
  return hasBrowserUnsafeLocalizationSpecifier(content);
}

export function findBrowserUnsafeLocalizationReachability({ contextRoot, targetPath }) {
  const rootPath = path.resolve(contextRoot);
  const visited = new Set();
  const pending = [path.resolve(targetPath)];

  while (pending.length > 0) {
    const currentPath = pending.pop();
    if (visited.has(currentPath)) continue;
    visited.add(currentPath);
    const relativeToRoot = path.relative(rootPath, currentPath);
    if (relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) continue;
    const content = readFileSync(currentPath, "utf8");
    if (hasBrowserUnsafeLocalizationSpecifier(content)) return currentPath;
    for (const specifier of extractImportSpecifiers(content)) {
      if (!specifier.startsWith(".")) continue;
      const nextPath = resolveLocalizationModulePath(path.dirname(currentPath), specifier);
      if (nextPath) pending.push(nextPath);
    }
  }

  return null;
}

export function isThinRouteAdapter(content) {
  const withoutComments = content.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const withoutImports = withoutComments.replace(/^\s*import[\s\S]*?;\s*$/gm, "");
  const withoutExports = withoutImports
    .replace(/^\s*export\s+(?:type\s+)?\{[^}]*\}\s+from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^\s*export\s+\{[^}]*\};?\s*$/gm, "")
    .replace(/^\s*export\s+default\s+[^;]+;?\s*$/gm, "");
  return withoutExports.trim().length === 0;
}

export function findSourceBackedRouteAdapterViolation(file, content) {
  const thin = isThinRouteAdapter(content);
  return thin
    ? null
    : "migrated contexts must keep routes/ modules as thin public adapters; route behavior belongs under features/<slice>";
}

// admin-web routes mount under their declared section, so identity is per section.
function buildManifestHostRouteIdentity(deployable, route) {
  if (deployable !== "admin-web") {
    return {
      routeId: route.routeId,
      routePath: route.routePath,
    };
  }

  const section = route.section;
  return {
    routeId: `${section}:${route.routeId}`,
    routePath: `${section}:${route.routeType}:${route.routePath}`,
  };
}

function isShellObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function classifyShellManifest({ manifest, root, manifestPath = `${root}/context.json` }) {
  const diagnostics = [];
  const nodes = [];
  function visit(node, nodePath, owner, inlineParent) {
    if (!isShellObject(node)) {
      diagnostics.push({ code: "SHELL_NODE_SHAPE", path: nodePath, message: "shell contribution must be an object" });
      return;
    }
    const record = { node, path: nodePath, owner: owner ?? node, inlineParent };
    nodes.push(record);
    if (node.children !== undefined && !Array.isArray(node.children)) {
      diagnostics.push({
        code: "SHELL_CHILDREN_SHAPE",
        path: nodePath,
        message: "children must be an array when provided",
      });
    }
    for (const [index, child] of (Array.isArray(node.children) ? node.children : []).entries()) {
      visit(child, `${nodePath}.children[${index}]`, owner ?? node, record);
    }
  }
  if (!Array.isArray(manifest.shellContributions)) {
    diagnostics.push({
      code: "SHELL_ARRAY_SHAPE",
      path: `${manifestPath} shellContributions`,
      message: "shellContributions must be an array",
    });
  } else {
    manifest.shellContributions.forEach((node, index) => visit(node, `${manifestPath} shellContributions[${index}]`));
  }
  return { manifest, root, manifestPath, nodes, diagnostics };
}

export async function discoverShellContributionManifests({ repoRoot: rootDir = repoRoot } = {}) {
  const files = execFileSync("git", ["ls-files", "-z", "--", "*.json"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: GIT_LISTING_MAX_BUFFER,
  })
    .split("\0")
    .filter(Boolean);
  const manifests = [];
  const diagnostics = [];
  let candidates = 0;
  for (const file of files) {
    let source;
    try {
      source = await readFile(path.join(rootDir, file), "utf8");
    } catch {
      diagnostics.push({
        code: "SHELL_MANIFEST_READ",
        path: file,
        message: "tracked JSON could not be read for shell discovery",
      });
      continue;
    }

    const parsed = ts.parseJsonText(file, source);
    const expression = parsed.statements[0]?.expression;
    if (
      !expression ||
      !ts.isObjectLiteralExpression(expression) ||
      !expression.properties.some((property) => property.name?.text === "shellContributions")
    ) {
      continue;
    }

    candidates += 1;
    const errors = [...parsed.parseDiagnostics];
    const manifest = errors.length === 0 ? ts.convertToObject(parsed, errors) : undefined;
    if (errors.length > 0) {
      diagnostics.push({
        code: "SHELL_MANIFEST_JSON",
        path: file,
        message: "shell contribution manifest could not be parsed",
      });
      continue;
    }
    manifests.push(classifyShellManifest({ manifest, root: path.posix.dirname(file), manifestPath: file }));
  }
  return { scanned: files.length, candidates, manifests, diagnostics };
}

function isLiteralShellPath(value) {
  return typeof value === "string" && value.startsWith("/") && !/[?#*:[\]{}()\\\s]/.test(value);
}

function normalizeShellPath(value) {
  return `/${value.split("/").filter(Boolean).join("/")}`;
}

export function validateShellContributionEntries(context) {
  const { manifest, nodes, diagnostics: shapeDiagnostics } = context.nodes ? context : classifyShellManifest(context);
  const diagnostics = [...shapeDiagnostics];
  const routesByDeployable = new Map();
  for (const contribution of Array.isArray(manifest.deployableContributions) ? manifest.deployableContributions : []) {
    if (!isShellObject(contribution)) continue;
    const routes = routesByDeployable.get(contribution.deployable) ?? [];
    routes.push(...(Array.isArray(contribution.routes) ? contribution.routes.filter(isShellObject) : []));
    routesByDeployable.set(contribution.deployable, routes);
  }

  function addViolation(path, message, code = "SHELL_ENTRY_INVALID") {
    diagnostics.push({ path, message, code });
  }

  function validateShellContributionNode(contribution, contributionLabel, deployable) {
    if (typeof contribution.key !== "string" || contribution.key.length === 0) {
      addViolation(contributionLabel, "key must be a non-empty string");
    }

    if (typeof contribution.label !== "string" || contribution.label.length === 0) {
      addViolation(contributionLabel, "label must be a non-empty string");
    }

    if (typeof contribution.icon !== "string" || contribution.icon.length === 0) {
      addViolation(contributionLabel, "icon must be a non-empty string");
    }

    const hasChildren = Array.isArray(contribution.children) && contribution.children.length > 0;

    if (contribution.href !== undefined && !isLiteralShellPath(contribution.href)) {
      addViolation(contributionLabel, "href must be an absolute path");
    }

    if (!Number.isFinite(contribution.order)) {
      addViolation(contributionLabel, "order must be a finite number", "SHELL_ORDER_INVALID");
    }

    if (
      contribution.visibility !== "always" &&
      contribution.visibility !== "signed-in" &&
      contribution.visibility !== "signed-out"
    ) {
      addViolation(contributionLabel, "visibility must be 'always', 'signed-in', or 'signed-out'");
    }

    if (!isStringArray(contribution.requiredPermissions)) {
      addViolation(contributionLabel, "requiredPermissions must be an array of strings");
    }

    if (
      contribution.requiredPermissionsMatch !== undefined &&
      contribution.requiredPermissionsMatch !== "all" &&
      contribution.requiredPermissionsMatch !== "any"
    ) {
      addViolation(contributionLabel, "requiredPermissionsMatch must be 'all' or 'any' when provided");
    }

    if (
      contribution.href === undefined &&
      !hasChildren &&
      contribution.activation !== "action" &&
      !Array.isArray(contribution.children)
    ) {
      addViolation(contributionLabel, "href is required when children are not provided");
    }

    const normalizedHref = typeof contribution.href === "string" ? contribution.href.replace(/^\//, "") : undefined;
    const ownedRoutes = routesByDeployable.get(deployable) ?? [];
    const hasOwnedRoute =
      normalizedHref === undefined || ownedRoutes.some((route) => route.routePath === normalizedHref);
    if (!hasOwnedRoute) {
      addViolation(
        contributionLabel,
        "shell contributions must point at a same-context route contribution for the target deployable",
      );
    }

    if (
      contribution.activation !== undefined &&
      contribution.activation !== "action" &&
      contribution.activation !== "route"
    ) {
      addViolation(contributionLabel, "activation must be 'route' or 'action'", "SHELL_ACTIVATION_INVALID");
    }
    if (
      contribution.activation === "action" &&
      (contribution.href !== undefined ||
        contribution.children !== undefined ||
        contribution.activePathPatterns !== undefined)
    ) {
      addViolation(
        contributionLabel,
        "action must not declare href, children, or activePathPatterns",
        "SHELL_ACTION_INVALID",
      );
    }
    if (
      contribution.activation === "route" &&
      (!isLiteralShellPath(contribution.href) || contribution.children !== undefined)
    ) {
      addViolation(contributionLabel, "route must be an href leaf", "SHELL_ROUTE_INVALID");
    }
    if (contribution.placement !== undefined && !["primary", "utility"].includes(contribution.placement)) {
      addViolation(contributionLabel, "placement must be 'primary' or 'utility'", "SHELL_PLACEMENT_INVALID");
    }
    if (contribution.packingPriority !== undefined && !Number.isFinite(contribution.packingPriority)) {
      addViolation(contributionLabel, "packingPriority must be finite", "SHELL_PRIORITY_INVALID");
    }
    if (contribution.excludedRoleKeys !== undefined && !isStringArray(contribution.excludedRoleKeys)) {
      addViolation(contributionLabel, "excludedRoleKeys must be an array of strings", "SHELL_ROLES_INVALID");
    }
    if (
      contribution.activePathPatterns !== undefined &&
      (!Array.isArray(contribution.activePathPatterns) ||
        !contribution.activePathPatterns.every(isLiteralShellPath) ||
        hasChildren ||
        !isLiteralShellPath(contribution.href))
    ) {
      addViolation(
        contributionLabel,
        "activePathPatterns must be literal absolute paths on an href leaf",
        "SHELL_ACTIVE_PATH_INVALID",
      );
    }
    if (
      contribution.badge !== undefined &&
      (!isShellObject(contribution.badge) ||
        typeof contribution.badge.valueKey !== "string" ||
        !contribution.badge.valueKey ||
        !Number.isFinite(contribution.badge.max) ||
        contribution.badge.max <= 0 ||
        typeof contribution.badge.hideWhenEmptyForSignedOut !== "boolean")
    ) {
      addViolation(
        contributionLabel,
        "badge requires valueKey, a positive finite max, and hideWhenEmptyForSignedOut",
        "SHELL_BADGE_INVALID",
      );
    }
  }

  for (const { node: contribution, path: contributionLabel, owner, inlineParent } of nodes) {
    validateShellContributionNode(contribution, contributionLabel, owner.deployable);
    if (inlineParent) continue;

    if (!knownShellDeployables.has(contribution.deployable)) {
      addViolation(contributionLabel, `deployable must be one of ${[...knownShellDeployables].join(", ")}`);
      continue;
    }

    const allowedSlots = knownShellDeployableSlots.get(contribution.deployable) ?? new Set();
    if (
      contribution.deployable === "admin-web" &&
      !["access", "catalog", "commerce", "growth", "support", "platform"].includes(contribution.section)
    ) {
      addViolation(
        contributionLabel,
        "admin-web section must be access, catalog, commerce, growth, support, or platform",
        "SHELL_SECTION_INVALID",
      );
    }
    if (!allowedSlots.has(contribution.slot)) {
      addViolation(contributionLabel, `slot must be one of ${[...allowedSlots].sort().join(", ")}`);
    }

    if (
      contribution.placements !== undefined &&
      (!Array.isArray(contribution.placements) || contribution.placements.length === 0)
    ) {
      addViolation(contributionLabel, "placements must be a non-empty array when provided");
    }

    for (const placement of Array.isArray(contribution.placements) ? contribution.placements : []) {
      if (!allowedSlots.has(placement)) {
        addViolation(contributionLabel, `placements must only use ${[...allowedSlots].sort().join(", ")}`);
      }
    }
  }

  return diagnostics;
}

function shellAccessWidens(child, parent) {
  if (parent.visibility !== "always" && child.visibility !== parent.visibility) return true;
  if ((parent.excludedRoleKeys ?? []).some((role) => !(child.excludedRoleKeys ?? []).includes(role))) return true;
  const required = parent.requiredPermissions ?? [];
  const granted = child.requiredPermissions ?? [];
  if (!required.length) return false;
  if (!granted.length) return true;
  if (parent.requiredPermissionsMatch === "any")
    return child.requiredPermissionsMatch === "any"
      ? granted.some((permission) => !required.includes(permission))
      : !granted.some((permission) => required.includes(permission));
  return child.requiredPermissionsMatch === "any"
    ? granted.some((permission) => required.some((item) => item !== permission))
    : required.some((permission) => !granted.includes(permission));
}

export function validateDeployableShellOwnership(contexts) {
  const diagnostics = [];
  const scopes = new Map();
  for (const context of contexts.values()) {
    const classified = context.nodes ? context : classifyShellManifest(context);
    diagnostics.push(...classified.diagnostics);
    for (const record of classified.nodes) {
      const { owner, node } = record;
      const placements = Array.isArray(owner.placements) && owner.placements.length ? owner.placements : [owner.slot];
      for (const slot of placements) {
        if (!knownShellDeployableSlots.get(owner.deployable)?.has(slot)) continue;
        const scope = `${owner.deployable}:${slot}`;
        const entries = scopes.get(scope) ?? [];
        const prefix = owner.deployable === "admin-web" ? `/${owner.section}` : "";
        entries.push({
          ...record,
          prefix,
          href: isLiteralShellPath(node.href) ? normalizeShellPath(`${prefix}${node.href}`) : undefined,
        });
        scopes.set(scope, entries);
      }
    }
  }
  for (const entries of scopes.values()) {
    const keys = new Map();
    const hrefs = new Map();
    const badges = new Map();
    const activePaths = new Map();
    const parents = new Map();
    const add = (entry, code, message) => diagnostics.push({ code, path: entry.path, message });
    for (const entry of entries) {
      const { node } = entry;
      if (keys.has(node.key))
        add(entry, "SHELL_DUPLICATE_KEY", `shell contribution keys must be unique per slot (${node.key})`);
      keys.set(node.key, entry);
      if (entry.href) {
        if (hrefs.has(entry.href))
          add(entry, "SHELL_DUPLICATE_HREF", `shell contribution hrefs must be unique per slot (${entry.href})`);
        hrefs.set(entry.href, entry);
      }
      if (isShellObject(node.badge) && typeof node.badge.valueKey === "string") {
        if (badges.has(node.badge.valueKey))
          add(entry, "SHELL_DUPLICATE_BADGE", `badge valueKey must have one owner per slot (${node.badge.valueKey})`);
        badges.set(node.badge.valueKey, entry);
      }
      if (node.activation !== "action" && !node.children?.length && entry.href) {
        for (const value of [
          node.href,
          ...(Array.isArray(node.activePathPatterns) ? node.activePathPatterns : []),
        ].filter(isLiteralShellPath)) {
          const activePath = normalizeShellPath(`${entry.prefix}${value}`);
          const existing = activePaths.get(activePath);
          if (existing && existing !== node.key)
            add(entry, "SHELL_ACTIVE_PATH_AMBIGUOUS", `active path belongs to different keys (${activePath})`);
          activePaths.set(activePath, node.key);
        }
      }
    }
    for (const entry of entries) {
      const { node } = entry;
      if (node.parentKey !== undefined && (typeof node.parentKey !== "string" || !node.parentKey)) {
        add(entry, "SHELL_PARENT_INVALID", "parentKey must be a non-empty string");
        continue;
      }
      if (node.parentKey !== undefined && entry.inlineParent) {
        add(entry, "SHELL_PARENT_INVALID", "inline children must not also declare parentKey");
        continue;
      }
      const parentKey = node.parentKey ?? entry.inlineParent?.node.key;
      if (parentKey === undefined) continue;
      const parent = keys.get(parentKey);
      if (!parent) {
        add(entry, "SHELL_PARENT_MISSING", `parentKey does not exist in this host and slot (${parentKey})`);
        continue;
      }
      if (parent === entry) {
        add(entry, "SHELL_PARENT_SELF", "parentKey must not reference itself");
        continue;
      }
      if (
        node.parentKey !== undefined &&
        (parent.node.activation !== undefined || parent.node.href !== undefined || !Array.isArray(parent.node.children))
      ) {
        add(entry, "SHELL_PARENT_INVALID", "parentKey must reference a group");
      }
      if (parent.owner.deployable === "admin-web" && parent.owner.section !== entry.owner.section) {
        add(entry, "SHELL_PARENT_SECTION", "parentKey must stay within the admin-web section");
      }
      parents.set(entry, parent);
      // Inline children retain their legacy inherited access; attached children declare their restrictions explicitly.
      if (
        node.parentKey !== undefined &&
        isStringArray(node.requiredPermissions) &&
        isStringArray(parent.node.requiredPermissions) &&
        (node.excludedRoleKeys === undefined || isStringArray(node.excludedRoleKeys)) &&
        (parent.node.excludedRoleKeys === undefined || isStringArray(parent.node.excludedRoleKeys)) &&
        shellAccessWidens(node, parent.node)
      ) {
        add(
          entry,
          "SHELL_PARENT_WIDENING",
          "parentKey child must not widen parent visibility, permissions, or excludedRoleKeys",
        );
      }
    }
    for (const entry of entries) {
      const visited = new Set();
      for (let current = entry; current; current = parents.get(current)) {
        if (visited.has(current)) {
          add(entry, "SHELL_PARENT_CYCLE", "parentKey must not form a cycle");
          break;
        }
        visited.add(current);
      }
    }
  }
  return diagnostics;
}

export async function validateDiscoveredShellContributions(options = {}) {
  const discovered = await discoverShellContributionManifests(options);
  const diagnostics = [
    ...discovered.diagnostics,
    ...discovered.manifests.flatMap(validateShellContributionEntries),
    ...validateDeployableShellOwnership(discovered.manifests),
  ];
  return {
    scanned: discovered.scanned,
    candidates: discovered.candidates,
    diagnostics: diagnostics.filter(
      (item, index) =>
        diagnostics.findIndex(
          (other) => other.code === item.code && other.path === item.path && other.message === item.message,
        ) === index,
    ),
  };
}

export async function runStructureCheck(options = {}) {
  violations.length = 0;
  warnings.length = 0;
  clientSurfaceConsumers.clear();
  supportFileConsumers.clear();
  registeredWorkerFactoryFiles.clear();

  const sqlExecutionSurface = runSqlExecutionSurfaceGuard({ repoRoot });
  violations.push(...sqlExecutionSurface.violations);
  const realClockElapsedBounds = await validateRealClockElapsedBounds({ repoRoot });
  violations.push(...realClockElapsedBounds.violations);
  const tcgplayerHostCredentialGuard = await scanTcgplayerHostCredentialPolicy({ repoRoot });
  violations.push(...tcgplayerHostCredentialGuard.violations);

  for (const violation of findGitKeySetTripwireViolations({ repoRoot })) {
    addPathViolation(violation.testPath, violation.message);
  }

  for (const diagnostic of await findWorkspaceDirectoryManifestViolations({ repoRoot })) {
    addPathViolation(diagnostic.path, diagnostic.message);
  }

  const contextManifests = await loadContextManifests();
  violations.push(
    ...findContextDependencyCycleViolations([...contextManifests.values()].map(({ manifest }) => manifest)),
    ...findCustomerFeedbackDependencyViolations([...contextManifests.values()].map(({ manifest }) => manifest)),
  );
  for (const context of contextManifests.values()) {
    const indexPath = path.join(repoRoot, context.root, "index.ts");
    const violation = findContextRootExportViolation(await readFile(indexPath, "utf8"), context.root);
    if (violation) {
      addPathViolation(`${context.root}/index.ts`, violation);
    }
  }

  const jsonImportAttributesResult = await validateJsonImportAttributes({ repoRoot });
  violations.push(...jsonImportAttributesResult.violations);
  violations.push(...validateContextRegistries({ repoRoot }).violations);
  const scheduledJobsValidation = validateScheduledJobs({ repoRoot });
  violations.push(...scheduledJobsValidation.violations);
  for (const file of scheduledJobsValidation.factoryFiles) registeredWorkerFactoryFiles.add(file);
  const channelConnectionContractProvenance = await validateChannelConnectionContractProvenance({ repoRoot });
  violations.push(...channelConnectionContractProvenance.violations);
  const cancellationProducerUniqueness = validateCancellationProducerUniqueness({ repoRoot });
  violations.push(...cancellationProducerUniqueness.violations);
  const connectorFakeGraph = await validateConnectorFakeGraph({ repoRoot });
  violations.push(...connectorFakeGraph.violations);
  const boundedContextPackages = [...contextManifests.values()].map(({ packageName }) => packageName);
  const contextMetricsByRoot = new Map(
    [...contextManifests.values()].map((context) => [
      context.root,
      {
        contextRoot: context.root,
        contextName: context.manifest.contextName,
        sliceCount: Array.isArray(context.manifest.slices) ? context.manifest.slices.length : 0,
        supportDirectoryCount: Array.isArray(context.manifest.allowedSupportDirectories)
          ? context.manifest.allowedSupportDirectories.length
          : 0,
        singleSliceSupportFiles: 0,
        driftCount: 0,
      },
    ]),
  );

  function getContextRoot(relativeFile) {
    for (const root of contextManifests.keys()) {
      if (relativeFile === root || relativeFile.startsWith(`${root}/`)) {
        return root;
      }
    }

    return null;
  }

  function isBoundedContextSpecifier(specifier) {
    return boundedContextPackages.some((packageName) => matchesPackageSpecifier(specifier, packageName));
  }

  function isDeployableSpecifier(specifier) {
    return specifier.includes("deployables/");
  }

  function isInfrastructureSpecifier(specifier) {
    return (
      specifier.includes("infrastructure/") ||
      specifier === "@chase-sets/bounded-context-runtime" ||
      specifier.startsWith("@chase-sets/bounded-context-runtime/") ||
      specifier === "@chase-sets/event-core-postgres" ||
      specifier.startsWith("@chase-sets/event-core-postgres/")
    );
  }

  function isWorkspacePackageSpecifier(specifier) {
    return (
      specifier.includes("packages/") ||
      specifier === "@chase-sets/design-system" ||
      specifier.startsWith("@chase-sets/design-system/")
    );
  }

  async function validateWorkspaceTestScriptCoverage() {
    const rootPackageJson = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    const rootScripts = rootPackageJson.scripts ?? {};
    const verifyTypecheckScript = path.join(repoRoot, "scripts", "verify-typecheck.mjs");
    const verifyTypecheckScriptContent = existsSync(verifyTypecheckScript)
      ? readFileSync(verifyTypecheckScript, "utf8")
      : "";
    const hasCentralTestTypecheck =
      typeof rootScripts["test:typecheck"] === "string" &&
      typeof rootScripts["verify:typecheck"] === "string" &&
      (rootScripts["verify:typecheck"].includes("test:typecheck") ||
        (rootScripts["verify:typecheck"].includes("verify-typecheck.mjs") &&
          verifyTypecheckScriptContent.includes("test:typecheck")));

    for (const workspace of listWorkspacePackages({ repoRoot })) {
      const { files } = await walk(workspace.dir);
      const testFiles = files.map(normalizeRelative).filter(isRunnableWorkspaceTestFile);
      if (testFiles.length === 0) {
        continue;
      }

      const scripts = workspace.packageJson.scripts ?? {};
      const hasRunnableTestScript =
        typeof scripts.test === "string" ||
        typeof scripts["test:unit"] === "string" ||
        typeof scripts["test:db"] === "string";
      if (!hasRunnableTestScript) {
        addPathViolation(
          normalizeRelative(workspace.packageJsonPath),
          `workspace has ${testFiles.length} test file(s) but no runnable test script (expected test, test:unit, or test:db)`,
        );
      }

      // platform-api divides its tests over two named lists, which its check-bootstrap-db-enrollment.mjs guards.
      if (workspace.name !== "@chase-sets/app-platform-api") {
        for (const violation of databaseTestScriptViolations({
          packageJson: workspace.packageJson,
          testFiles,
          readsDatabaseUrl: (file) => readFileSync(path.join(repoRoot, file), "utf8").includes("TEST_DATABASE_URL"),
        })) {
          addPathViolation(normalizeRelative(workspace.packageJsonPath), violation);
        }
      }

      const typecheckableTestFiles = testFiles.filter(isTypecheckableWorkspaceTestFile);
      if (typecheckableTestFiles.length === 0) {
        continue;
      }

      const hasWorkspaceTypecheck =
        typeof scripts.typecheck === "string" ||
        typeof scripts["test:typecheck"] === "string" ||
        typeof scripts["typecheck:tests"] === "string";
      if (hasCentralTestTypecheck || hasWorkspaceTypecheck) {
        continue;
      }

      addPathViolation(
        normalizeRelative(workspace.packageJsonPath),
        `workspace has ${typecheckableTestFiles.length} TypeScript test file(s) but no test typecheck coverage (expected root test:typecheck in verify:typecheck or a workspace typecheck script)`,
      );
    }
  }

  async function validateContextManifest(context) {
    const { manifest, packageJson, rootAbs, root } = context;
    if (typeof packageJson.exports !== "object" || packageJson.exports === null) {
      addPathViolation(`${root}/package.json`, "implemented bounded contexts must declare package exports");
    }

    if (!existsSync(path.join(rootAbs, "README.md"))) {
      addPathViolation(`${root}/README.md`, "implemented bounded contexts must define a README");
    }

    if (!existsSync(path.join(rootAbs, "GLOSSARY.md"))) {
      addPathViolation(`${root}/GLOSSARY.md`, "implemented bounded contexts must define a glossary");
    }

    const declaredPublicExports = new Set(manifest.publicExports ?? []);
    const packageExportKeys = new Set(Object.keys(packageJson.exports ?? {}).filter((key) => key !== "."));

    if (
      (declaredPublicExports.has("./test-support") || packageExportKeys.has("./test-support")) &&
      !hasValidTestSupportDeclaration(context)
    ) {
      addPathViolation(
        `${root}/package.json`,
        "./test-support must declare an existing literal slice-local tests module",
      );
    }

    for (const exportKey of packageExportKeys) {
      if (!declaredPublicExports.has(exportKey)) {
        addPathViolation(
          `${root}/package.json`,
          `package export ${exportKey} must be declared in context.json publicExports`,
        );
      }
    }

    for (const publicExport of manifest.publicExports ?? []) {
      if (!isAllowedPublicExportName(publicExport)) {
        addPathViolation(`${root}/context.json`, `publicExports contains an unsupported surface (${publicExport})`);
      }

      const exportTarget =
        publicExport === "."
          ? (packageJson.exports?.["."] ?? packageJson.exports)
          : packageJson.exports?.[publicExport];

      if (publicExport === "./integration/link-intents") {
        const violation = findLinkIntentExportViolation(manifest, exportTarget);
        if (violation) addPathViolation(`${root}/package.json`, violation);
      }

      if (!exportTarget) {
        addPathViolation(`${root}/package.json`, `package exports must include ${publicExport}`);
        continue;
      }

      if (typeof exportTarget !== "string") {
        addPathViolation(`${root}/package.json`, `package export ${publicExport} must resolve to a source file`);
        continue;
      }

      if (!exportTarget.includes("*")) {
        const resolvedTarget = resolveExistingModulePath(rootAbs, exportTarget);
        if (!resolvedTarget) {
          addPathViolation(
            `${root}/package.json`,
            `package export ${publicExport} targets a missing file (${exportTarget})`,
          );
        } else if (publicExport === "./localization") {
          if (findBrowserUnsafeLocalizationReachability({ contextRoot: rootAbs, targetPath: resolvedTarget })) {
            addPathViolation(
              `${root}/package.json`,
              "./localization must be browser-safe and must not import server/runtime modules",
            );
          }
        }
      }
    }

    const routesExportViolation = findRoutesExportViolation(manifest);
    if (routesExportViolation) addPathViolation(`${root}/context.json`, routesExportViolation);

    if ((manifest.publicExports ?? []).includes("./integration/*")) {
      addPathViolation(
        `${root}/context.json`,
        "contexts must not export ./integration/*; cross-context access belongs on ./server or through published events",
      );
    }

    for (const dependency of manifest.allowedContextDependencies ?? []) {
      if (typeof dependency !== "string" || !dependency.startsWith("@chase-sets/")) {
        addPathViolation(
          `${root}/context.json`,
          `allowedContextDependencies must contain workspace package names (${dependency})`,
        );
      }
    }

    for (const seedRequirement of manifest.seedRequirements ?? []) {
      if (typeof seedRequirement !== "string" || seedRequirement.length === 0) {
        addPathViolation(
          `${root}/context.json`,
          `seedRequirements must contain bounded context names (${seedRequirement})`,
        );
      }
    }

    for (const dependency of Object.keys(packageJson.dependencies ?? {})) {
      const dependencyContext = [...contextManifests.values()].find(
        (candidate) => candidate.packageName === dependency,
      );

      if (!dependencyContext || dependency === manifest.packageName) {
        continue;
      }

      if (dependency === "@chase-sets/catalog") {
        addPathViolation(
          `${root}/package.json`,
          "non-catalog bounded contexts must not declare a runtime dependency on @chase-sets/catalog; seed fixtures live in @chase-sets/catalog-seed and test-only module mounts belong in devDependencies",
        );
        continue;
      }

      const dependencyContextName = dependencyContext.manifest.contextName;
      const isAllowedDependency =
        (manifest.allowedContextDependencies ?? []).includes(dependency) ||
        (manifest.seedRequirements ?? []).includes(dependencyContextName);

      if (!isAllowedDependency) {
        addPathViolation(
          `${root}/package.json`,
          `bounded-context dependency ${dependency} must be declared through allowedContextDependencies or seedRequirements`,
        );
      }
    }

    for (const deployable of manifest.apiDeployables ?? []) {
      if (!knownApiDeployables.has(deployable)) {
        addPathViolation(
          `${root}/context.json`,
          `apiDeployables must be one of ${[...knownApiDeployables].join(", ")}`,
        );
      }
    }

    for (const deployable of manifest.runtimeDeployables ?? []) {
      if (!knownRuntimeDeployables.has(deployable)) {
        addPathViolation(
          `${root}/context.json`,
          `runtimeDeployables must be one of ${[...knownRuntimeDeployables].join(", ")}`,
        );
      }
    }

    for (const deployable of manifest.sourceRuntimeDeployables ?? []) {
      if (!knownLifecycleDeployables.has(deployable)) {
        addPathViolation(
          `${root}/context.json`,
          `sourceRuntimeDeployables must be one of ${[...knownLifecycleDeployables].join(", ")}`,
        );
      }
    }

    for (const [index, subscription] of (manifest.eventSubscriptions ?? []).entries()) {
      const subscriptionLabel = `${root}/context.json eventSubscriptions[${index}]`;

      if (!isEventSubscriptionDeclaration(subscription)) {
        addPathViolation(subscriptionLabel, "event subscription must be an object");
        continue;
      }

      for (const diagnostic of validateEventDeclarationOptions(subscription, subscriptionLabel)) {
        violations.push(diagnostic);
      }

      if (typeof subscription.sourceContextName !== "string" || subscription.sourceContextName.length === 0) {
        addPathViolation(subscriptionLabel, "sourceContextName must be a non-empty string");
      }

      if (typeof subscription.projectionName !== "string" || subscription.projectionName.length === 0) {
        addPathViolation(subscriptionLabel, "projectionName must be a non-empty string");
      }

      if (!Number.isInteger(subscription.subscriptionVersion) || subscription.subscriptionVersion < 1) {
        addPathViolation(subscriptionLabel, "subscriptionVersion must be an integer >= 1");
      }

      if (
        !isStringArray(subscription.projectionHandlerSetNames) ||
        subscription.projectionHandlerSetNames.length === 0
      ) {
        addPathViolation(subscriptionLabel, "projectionHandlerSetNames must be a non-empty array of strings");
      }

      if ("reactionHandlerSetNames" in subscription) {
        addPathViolation(subscriptionLabel, "reactionHandlerSetNames belongs under eventReactions");
      }

      if ("handlerKind" in subscription && subscription.handlerKind !== "projection") {
        addPathViolation(subscriptionLabel, "eventSubscriptions must declare projection handlers only");
      }

      if ("eventTypes" in subscription && !isStringArray(subscription.eventTypes)) {
        addPathViolation(subscriptionLabel, "eventTypes must be an array of strings when provided");
      }

      if ("streamPrefixes" in subscription && !isStringArray(subscription.streamPrefixes)) {
        addPathViolation(subscriptionLabel, "streamPrefixes must be an array of strings when provided");
      }

      if ("order" in subscription && (typeof subscription.order !== "number" || Number.isNaN(subscription.order))) {
        addPathViolation(subscriptionLabel, "order must be a number when provided");
      }

      if ("nativeHost" in subscription && !isBoolean(subscription.nativeHost)) {
        addPathViolation(subscriptionLabel, "nativeHost must be a boolean when provided");
      }

      if (
        subscription.nativeHost === true &&
        (!isStringArray(subscription.eventTypes) || subscription.eventTypes.length === 0)
      ) {
        addPathViolation(subscriptionLabel, "a nativeHost subscription must declare its eventTypes");
      }
    }

    for (const [index, reaction] of (manifest.eventReactions ?? []).entries()) {
      const reactionLabel = `${root}/context.json eventReactions[${index}]`;
      const diagnostics = validateEventReactionDeclaration(reaction, reactionLabel);
      for (const diagnostic of diagnostics) {
        violations.push(diagnostic);
      }

      if (!isPlainObject(reaction)) {
        continue;
      }

      if ("projectionHandlerSetNames" in reaction) {
        addPathViolation(reactionLabel, "projectionHandlerSetNames belongs under eventSubscriptions");
      }
    }

    const projectionGroupsByName = new Map();
    for (const [index, projectionGroup] of (manifest.projectionGroups ?? []).entries()) {
      const projectionGroupLabel = `${root}/context.json projectionGroups[${index}]`;

      if (!isPlainObject(projectionGroup)) {
        addPathViolation(projectionGroupLabel, "projection group must be an object");
        continue;
      }

      if (typeof projectionGroup.projectionName !== "string" || projectionGroup.projectionName.length === 0) {
        addPathViolation(projectionGroupLabel, "projectionName must be a non-empty string");
        continue;
      }

      if (projectionGroupsByName.has(projectionGroup.projectionName)) {
        addPathViolation(
          projectionGroupLabel,
          `projectionGroups must not contain duplicate projection names (${projectionGroup.projectionName})`,
        );
        continue;
      }
      projectionGroupsByName.set(projectionGroup.projectionName, projectionGroup);

      if (!isStringArray(projectionGroup.sourceContextNames) || projectionGroup.sourceContextNames.length === 0) {
        addPathViolation(projectionGroupLabel, "sourceContextNames must be a non-empty array of strings");
      }

      for (const diagnostic of validateProjectionGroupOwnershipReset(projectionGroup, projectionGroupLabel)) {
        violations.push(diagnostic);
      }
    }

    const subscribedSourcesByProjection = new Map();
    for (const subscription of manifest.eventSubscriptions ?? []) {
      const projectionName = subscription.projectionName;
      if (typeof projectionName !== "string" || projectionName.length === 0) {
        continue;
      }

      const projectionGroup = projectionGroupsByName.get(projectionName);
      if (!projectionGroup) {
        addPathViolation(
          `${root}/context.json`,
          `eventSubscriptions references undeclared projection group ${projectionName}`,
        );
        continue;
      }
      if ((projectionGroup.handlerKind ?? "projection") !== "projection") {
        addPathViolation(
          `${root}/context.json`,
          `eventSubscriptions references reaction group ${projectionName}; use eventReactions`,
        );
        continue;
      }

      const subscribedSources = subscribedSourcesByProjection.get(projectionName) ?? new Set();
      subscribedSources.add(subscription.sourceContextName);
      subscribedSourcesByProjection.set(projectionName, subscribedSources);
    }

    const subscribedSourcesByReaction = new Map();
    for (const reaction of manifest.eventReactions ?? []) {
      const reactionName = reaction.reactionName;
      if (typeof reactionName !== "string" || reactionName.length === 0) {
        continue;
      }

      const projectionGroup = projectionGroupsByName.get(reactionName);
      if (!projectionGroup) {
        addPathViolation(`${root}/context.json`, `eventReactions references undeclared reaction group ${reactionName}`);
        continue;
      }
      if ((projectionGroup.handlerKind ?? "projection") !== "reaction") {
        addPathViolation(
          `${root}/context.json`,
          `eventReactions references projection group ${reactionName}; mark its projectionGroups entry with handlerKind reaction`,
        );
        continue;
      }

      const subscribedSources = subscribedSourcesByReaction.get(reactionName) ?? new Set();
      subscribedSources.add(reaction.sourceContextName);
      subscribedSourcesByReaction.set(reactionName, subscribedSources);
    }

    for (const [projectionName, subscribedSources] of subscribedSourcesByProjection.entries()) {
      const projectionGroup = projectionGroupsByName.get(projectionName);
      if (!projectionGroup) {
        continue;
      }

      const declaredSources = new Set(projectionGroup.sourceContextNames ?? []);
      if (!setsAreEqual(subscribedSources, declaredSources)) {
        addPathViolation(
          `${root}/context.json`,
          `projection group ${projectionName} sourceContextNames must exactly match subscribed sources; declared [${formatSetValues(declaredSources)}], actual [${formatSetValues(subscribedSources)}]`,
        );
      }
    }

    for (const [reactionName, subscribedSources] of subscribedSourcesByReaction.entries()) {
      const reactionGroup = projectionGroupsByName.get(reactionName);
      if (!reactionGroup) {
        continue;
      }

      const declaredSources = new Set(reactionGroup.sourceContextNames ?? []);
      if (!setsAreEqual(subscribedSources, declaredSources)) {
        addPathViolation(
          `${root}/context.json`,
          `reaction group ${reactionName} sourceContextNames must exactly match subscribed sources; declared [${formatSetValues(declaredSources)}], actual [${formatSetValues(subscribedSources)}]`,
        );
      }
    }

    for (const [index, hostPort] of (manifest.hostPorts ?? []).entries()) {
      const hostPortLabel = `${root}/context.json hostPorts[${index}]`;

      if (!isPlainObject(hostPort)) {
        addPathViolation(hostPortLabel, "host port must be an object");
        continue;
      }

      if (typeof hostPort.portName !== "string" || hostPort.portName.length === 0) {
        addPathViolation(hostPortLabel, "portName must be a non-empty string");
      }

      if (typeof hostPort.providedBy !== "string" || hostPort.providedBy.length === 0) {
        addPathViolation(hostPortLabel, "providedBy must name the context or deployable that supplies the host port");
      }

      if (typeof hostPort.purpose !== "string" || hostPort.purpose.length === 0) {
        addPathViolation(hostPortLabel, "purpose must describe why this host port is required");
      }
    }

    const apiMounts = manifest.apiMounts ?? [];
    const primaryMounts = apiMounts.filter((mount) => mount.kind === "primary");
    if ((manifest.apiDeployables?.length ?? 0) === 0) {
      if (apiMounts.length !== 0) {
        addPathViolation(`${root}/context.json`, "contexts without apiDeployables must not declare apiMounts");
      }
    } else if (primaryMounts.length !== 1) {
      addPathViolation(`${root}/context.json`, "apiMounts must declare exactly one primary mount");
    }

    for (const [index, mount] of apiMounts.entries()) {
      const mountLabel = `${root}/context.json apiMounts[${index}]`;

      if (typeof mount.mountPath !== "string" || !mount.mountPath.startsWith("/")) {
        addPathViolation(mountLabel, "mountPath must be an absolute path");
      }

      if (mount.kind !== "primary" && mount.kind !== "additional") {
        addPathViolation(mountLabel, "kind must be 'primary' or 'additional'");
      }

      if (!isBoolean(mount.requiresAuth)) {
        addPathViolation(mountLabel, "requiresAuth must be a boolean");
      }

      if ("readFreshnessRoutes" in mount) {
        if (!Array.isArray(mount.readFreshnessRoutes)) {
          addPathViolation(mountLabel, "readFreshnessRoutes must be an array when provided");
        } else {
          for (const [routeIndex, route] of mount.readFreshnessRoutes.entries()) {
            const routeLabel = `${mountLabel} readFreshnessRoutes[${routeIndex}]`;
            if (!isPlainObject(route)) {
              addPathViolation(routeLabel, "read freshness route must be an object");
              continue;
            }

            if (typeof route.routePath !== "string" || !route.routePath.startsWith("/")) {
              addPathViolation(routeLabel, "routePath must be a mount-relative absolute path");
            }

            if ("methods" in route) {
              const supportedMethods = new Set(["GET", "HEAD"]);
              if (
                !Array.isArray(route.methods) ||
                route.methods.length === 0 ||
                !route.methods.every((method) => supportedMethods.has(method))
              ) {
                addPathViolation(routeLabel, "methods must contain GET and/or HEAD when provided");
              }
            }

            if (!Array.isArray(route.dependencies) || route.dependencies.length === 0) {
              addPathViolation(routeLabel, "dependencies must be a non-empty array");
              continue;
            }

            for (const [dependencyIndex, dependency] of route.dependencies.entries()) {
              const dependencyLabel = `${routeLabel} dependencies[${dependencyIndex}]`;
              if (!isPlainObject(dependency)) {
                addPathViolation(dependencyLabel, "read freshness dependency must be an object");
                continue;
              }

              const hasProjectionName =
                typeof dependency.projectionName === "string" && dependency.projectionName.length > 0;
              const hasReadModelTable =
                typeof dependency.readModelTable === "string" && dependency.readModelTable.length > 0;
              if (hasProjectionName === hasReadModelTable) {
                addPathViolation(dependencyLabel, "declare exactly one of projectionName or readModelTable");
              }

              if ("targetContextName" in dependency && typeof dependency.targetContextName !== "string") {
                addPathViolation(dependencyLabel, "targetContextName must be a string when provided");
              }
            }
          }
        }
      }
    }

    const expectedTopLevelDirectories = new Set(["features", "support", "routes", "tests", "docs"]);
    const declaredDirectoryIntent = manifest.directoryIntent ?? {};
    const declaredDirectoryIntentNames = new Set(Object.keys(declaredDirectoryIntent));

    for (const message of findAuthOwnershipViolations(manifest)) {
      addPathViolation(`${root}/context.json`, message);
    }

    const rootEntries = await readdir(rootAbs, { withFileTypes: true });
    const topLevelDirectories = new Set(
      rootEntries
        .filter((entry) => entry.isDirectory() && !ignoredDirectories.has(entry.name))
        .map((entry) => entry.name),
    );
    const featureDirectories = new Set(
      (await readdir(path.join(rootAbs, "features"), { withFileTypes: true }).catch(() => []))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name),
    );
    const supportDirectories = new Set(
      (await readdir(path.join(rootAbs, "support"), { withFileTypes: true }).catch(() => []))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name),
    );
    const allowedSupportDirectories = manifest.allowedSupportDirectories ?? [];
    const plannedSupportDirectories = new Set(manifest.plannedSupportDirectories ?? []);

    for (const supportDirectory of plannedSupportDirectories) {
      if (!allowedSupportDirectories.includes(supportDirectory)) {
        addPathViolation(
          `${root}/context.json`,
          `plannedSupportDirectories must reference declared support directories (${supportDirectory})`,
        );
      }
    }

    for (const supportDirectory of allowedSupportDirectories) {
      if (supportDirectory === "routes") {
        addPathViolation(
          `${root}/context.json`,
          "routes is implicit and must not be declared in allowedSupportDirectories",
        );
      }

      if (supportDirectories.has(supportDirectory)) {
        continue;
      }

      if (!plannedSupportDirectories.has(supportDirectory)) {
        addPathViolation(
          `${root}/context.json`,
          `declared support directory must exist or be listed in plannedSupportDirectories (${supportDirectory})`,
        );
      }
    }

    for (const sliceDirectory of manifest.slices ?? []) {
      const intent = declaredDirectoryIntent[sliceDirectory];
      if (!intent) {
        addPathViolation(`${root}/context.json`, `directoryIntent must define slice metadata (${sliceDirectory})`);
        continue;
      }

      if (intent.classification !== "slice") {
        addPathViolation(`${root}/context.json`, `directoryIntent classification for ${sliceDirectory} must be slice`);
      }

      if (!featureDirectories.has(sliceDirectory)) {
        addPathViolation(
          `${root}/context.json`,
          `declared slice directory must exist under features/ (${sliceDirectory})`,
        );
      }
    }

    for (const supportDirectory of allowedSupportDirectories) {
      const intent = declaredDirectoryIntent[supportDirectory];
      const supportIntentFieldPath = (fieldName) =>
        `${root}/context.json directoryIntent.${supportDirectory}.${fieldName}`;
      if (!intent) {
        addPathViolation(`${root}/context.json`, `directoryIntent must define support metadata (${supportDirectory})`);
        continue;
      }

      if (intent.classification !== "support") {
        addPathViolation(
          `${root}/context.json`,
          `directoryIntent classification for ${supportDirectory} must be support`,
        );
      }

      const expectedConsumers = Array.isArray(intent.expectedConsumers) ? intent.expectedConsumers : [];
      const taggedAsCrossCuttingRuntimeComposition = intent.crossCuttingRuntimeComposition === true;
      if (expectedConsumers.length < 1 && !taggedAsCrossCuttingRuntimeComposition) {
        addPathViolation(
          supportIntentFieldPath("expectedConsumers"),
          "must include at least one expected consumer unless crossCuttingRuntimeComposition is true",
        );
      }

      if (
        taggedAsCrossCuttingRuntimeComposition &&
        !crossCuttingRuntimeCompositionSupportDirectories.has(supportDirectory)
      ) {
        addPathViolation(
          supportIntentFieldPath("crossCuttingRuntimeComposition"),
          `crossCuttingRuntimeComposition is only allowed for: ${formatSetValues(crossCuttingRuntimeCompositionSupportDirectories)}`,
        );
      }
    }

    if (!declaredDirectoryIntent.routes) {
      addPathViolation(`${root}/context.json`, "directoryIntent must define routes metadata");
    } else if (declaredDirectoryIntent.routes.classification !== "routes") {
      addPathViolation(`${root}/context.json`, "directoryIntent classification for routes must be routes");
    }

    for (const [directoryName, intent] of Object.entries(declaredDirectoryIntent)) {
      const expectedClassification = (manifest.slices ?? []).includes(directoryName)
        ? "slice"
        : allowedSupportDirectories.includes(directoryName)
          ? "support"
          : directoryName === "routes"
            ? "routes"
            : null;

      if (!expectedClassification) {
        addPathViolation(
          `${root}/context.json`,
          `directoryIntent entry must reference a declared slice, allowed support directory, or routes (${directoryName})`,
        );
        continue;
      }

      if (intent.classification !== expectedClassification) {
        addPathViolation(
          `${root}/context.json`,
          `directoryIntent classification for ${directoryName} must be ${expectedClassification}`,
        );
      }
    }

    for (const featureDirectory of featureDirectories) {
      if (!(manifest.slices ?? []).includes(featureDirectory)) {
        addPathViolation(`${root}/features/${featureDirectory}`, "feature directory must map to a declared slice");
      }

      const featureEntries = await readdir(path.join(rootAbs, "features", featureDirectory), {
        withFileTypes: true,
      }).catch(() => []);

      for (const entry of featureEntries) {
        if (entry.isDirectory() && ignoredDirectories.has(entry.name)) {
          continue;
        }

        if (entry.isDirectory() && !allowedFeatureSubdirectories.has(entry.name)) {
          addPathViolation(
            `${root}/features/${featureDirectory}/${entry.name}`,
            "feature subdirectories must be domain, read-model, api, ui, integrations, or tests",
          );
        }

        if (entry.isFile() && !isAdmittedFeatureMetadataFile(entry.name)) {
          addPathViolation(
            `${root}/features/${featureDirectory}/${entry.name}`,
            "feature roots must not contain loose files; place code under domain, read-model, api, ui, integrations, or tests",
          );
        }
      }
    }

    for (const supportDirectory of supportDirectories) {
      if (!allowedSupportDirectories.includes(supportDirectory)) {
        addPathViolation(
          `${root}/support/${supportDirectory}`,
          "support directory must map to an allowed support directory",
        );
      }
    }

    for (const entry of rootEntries) {
      if (entry.isDirectory() && ignoredDirectories.has(entry.name)) {
        continue;
      }

      if (entry.isDirectory() && entry.name === "deployables") {
        continue;
      }

      if (entry.isDirectory() && !expectedTopLevelDirectories.has(entry.name)) {
        addPathViolation(
          `${root}/${entry.name}`,
          "top-level bounded-context directory must be one of features, support, routes, or tests",
        );
      }

      if (
        entry.isDirectory() &&
        entry.name === "features" &&
        (manifest.slices ?? []).length > 0 &&
        featureDirectories.size === 0
      ) {
        addPathViolation(
          `${root}/features`,
          "contexts with declared slices must store them under the features/ bucket",
        );
      }

      if (
        entry.isDirectory() &&
        entry.name === "support" &&
        allowedSupportDirectories.length > 0 &&
        supportDirectories.size === 0
      ) {
        addPathViolation(
          `${root}/support`,
          "contexts with declared support directories must store them under the support/ bucket",
        );
      }

      if (!entry.isFile()) {
        continue;
      }

      if (!isCanonicalBoundedContextRootFile(entry.name)) {
        addPathViolation(
          `${root}/${entry.name}`,
          "implemented bounded-context roots must keep top-level files canonical and avoid ad hoc helper files",
        );
      }
    }

    for (const directoryName of declaredDirectoryIntentNames) {
      const intent = declaredDirectoryIntent[directoryName];
      const existsForIntent =
        directoryName === "routes"
          ? topLevelDirectories.has("routes") || directoryName === "routes"
          : intent?.classification === "slice"
            ? featureDirectories.has(directoryName)
            : intent?.classification === "support"
              ? supportDirectories.has(directoryName)
              : topLevelDirectories.has(directoryName);
      if (!existsForIntent && directoryName !== "routes") {
        addPathViolation(
          `${root}/context.json`,
          `directoryIntent entry must map to an existing bucketed directory (${directoryName})`,
        );
      }
    }
  }

  async function validateDeployableApiMountOwnership(contexts) {
    for (const context of contexts.values()) {
      for (const deployable of context.manifest.apiDeployables ?? []) {
        if (!knownApiDeployables.has(deployable)) {
          continue;
        }

        for (const mount of context.manifest.apiMounts ?? []) {
          if (typeof mount.mountPath !== "string" || mount.mountPath.length === 0) {
            addPathViolation(`${context.root}/context.json`, "apiMounts mountPath must be a non-empty string");
          }
        }
      }
    }
  }

  async function validateDeployableRuntimeOwnership(contexts) {
    for (const context of contexts.values()) {
      const contextDeployables = new Set(context.manifest.runtimeDeployables ?? context.manifest.apiDeployables ?? []);
      const sourceConsumers = [
        ...(context.manifest.eventSubscriptions ?? []).map((subscription) => ({
          sourceContextName: subscription.sourceContextName,
          label: "eventSubscriptions",
        })),
        ...(context.manifest.eventReactions ?? []).map((reaction) => ({
          sourceContextName: reaction.sourceContextName,
          label: "eventReactions",
        })),
      ];

      for (const sourceConsumer of sourceConsumers) {
        const providerContext = [...contexts.values()].find(
          (candidate) => candidate.manifest.contextName === sourceConsumer.sourceContextName,
        );

        if (!providerContext) {
          addPathViolation(
            `${context.root}/context.json`,
            `${sourceConsumer.label} references unknown context ${sourceConsumer.sourceContextName}`,
          );
          continue;
        }

        const providerDeployables = new Set(
          providerContext.manifest.runtimeDeployables ?? providerContext.manifest.apiDeployables ?? [],
        );
        const sharesDeployable = [...contextDeployables].some((deployable) => providerDeployables.has(deployable));

        if (!sharesDeployable) {
          addPathViolation(
            `${context.root}/context.json`,
            `${sourceConsumer.label} context ${sourceConsumer.sourceContextName} must be mounted in the same runtime deployable`,
          );
        }
      }
    }
  }

  async function validateDeployableLifecycleOwnership(contexts) {
    for (const context of contexts.values()) {
      const contextDeployables = new Set(context.manifest.runtimeDeployables ?? context.manifest.apiDeployables ?? []);

      for (const requirement of context.manifest.seedRequirements ?? []) {
        const providerContext = [...contexts.values()].find(
          (candidate) => candidate.manifest.contextName === requirement,
        );

        if (!providerContext) {
          addPathViolation(
            `${context.root}/context.json`,
            `seedRequirements references unknown context ${requirement}`,
          );
          continue;
        }

        const providerDeployables = new Set(
          providerContext.manifest.runtimeDeployables ?? providerContext.manifest.apiDeployables ?? [],
        );
        const sharesDeployable = [...contextDeployables].some((deployable) => providerDeployables.has(deployable));

        if (!sharesDeployable) {
          addPathViolation(
            `${context.root}/context.json`,
            `seedRequirements context ${requirement} must be mounted in the same API deployable`,
          );
        }
      }
    }
  }

  async function validateDeployableRouteOwnership(contexts) {
    const routesByDeployable = new Map([...knownDeployables].map((deployable) => [deployable, []]));

    for (const context of contexts.values()) {
      const { manifest, packageName, rootAbs, root } = context;

      for (const [contributionIndex, contribution] of (manifest.deployableContributions ?? []).entries()) {
        const contributionLabel = `${root}/context.json deployableContributions[${contributionIndex}]`;

        if (!knownDeployables.has(contribution.deployable)) {
          addPathViolation(contributionLabel, `deployable must be one of ${[...knownDeployables].join(", ")}`);
          continue;
        }

        if (!Array.isArray(contribution.routes)) {
          addPathViolation(contributionLabel, "routes must be an array");
          continue;
        }

        for (const [routeIndex, route] of contribution.routes.entries()) {
          const routeLabel = `${contributionLabel}.routes[${routeIndex}]`;

          if (typeof route.routeId !== "string" || route.routeId.length === 0) {
            addPathViolation(routeLabel, "routeId must be a non-empty string");
          }

          if (typeof route.routePath !== "string") {
            addPathViolation(routeLabel, "routePath must be a string");
          }

          if (route.routeType !== "route" && route.routeType !== "index") {
            addPathViolation(routeLabel, "routeType must be 'route' or 'index'");
          }

          if (route.placement !== undefined && route.placement !== "root" && route.placement !== "layout") {
            addPathViolation(routeLabel, "placement must be 'root' or 'layout' when provided");
          }

          if (METADATA_ONLY_WEB_HOSTS.includes(contribution.deployable)) {
            // The host's pages are served elsewhere; the record keeps only its
            // link-catalog identity and must not name a module.
            if (route.fileExport !== undefined || route.pageComponentExport !== undefined) {
              addPathViolation(
                routeLabel,
                `${contribution.deployable} is a metadata-only host; its routes must not name fileExport or pageComponentExport`,
              );
            }
            routesByDeployable.get(contribution.deployable)?.push({
              ...route,
              packageName,
              sourceContext: manifest.contextName,
            });
            continue;
          }

          if (typeof route.fileExport !== "string" || !route.fileExport.startsWith("./routes/")) {
            addPathViolation(routeLabel, "fileExport must target a context-owned route module under ./routes/");
            continue;
          }

          if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(route.fileExport)) {
            addPathViolation(routeLabel, "fileExport should omit file extensions");
          }

          const resolvedRouteFile = resolveExistingModulePath(rootAbs, route.fileExport);
          if (!resolvedRouteFile) {
            addPathViolation(routeLabel, `fileExport targets a missing route module (${route.fileExport})`);
          }

          routesByDeployable.get(contribution.deployable)?.push({
            ...route,
            packageName,
            sourceContext: manifest.contextName,
          });
        }
      }
    }

    for (const [deployable, unsortedRoutes] of routesByDeployable.entries()) {
      const routes = [...unsortedRoutes].sort((left, right) => left.routePath.localeCompare(right.routePath));
      const routeIds = new Set();
      const routePaths = new Set();

      for (const route of routes) {
        const manifestRouteIdentity = buildManifestHostRouteIdentity(deployable, route);

        if (routeIds.has(manifestRouteIdentity.routeId)) {
          addPathViolation(
            `deployables/${deployable}/app/routes/${route.routeId}.tsx`,
            "routeId must be unique per deployable",
          );
        }
        routeIds.add(manifestRouteIdentity.routeId);

        const routePathKey = manifestRouteIdentity.routePath;
        if (routePaths.has(routePathKey)) {
          addPathViolation(
            `deployables/${deployable}/app/routes.ts`,
            `routePath must be unique per deployable (${route.routePath})`,
          );
        }
        routePaths.add(routePathKey);
      }
    }
  }

  function checkImport(file, specifier, content) {
    const normalized = specifier.replaceAll("\\", "/");
    const relativeFile = normalizeRelative(file);
    const resolvedSpecifier = resolveRelativeSpecifier(relativeFile, normalized);
    const routeOrShellSupportClassification = classifyRouteOrShellSupportFile(relativeFile);
    const importerContextRoot = getContextRoot(relativeFile);
    const importerContext = importerContextRoot ? contextManifests.get(importerContextRoot) : null;

    if (importerContext && resolvedSpecifier) {
      recordSupportFileConsumer(importerContext, relativeFile, resolvedSpecifier);
    }

    if (
      importerContextRoot !== null &&
      (resolvedSpecifier === `${importerContextRoot}/client` ||
        resolvedSpecifier === `${importerContextRoot}/server` ||
        resolvedSpecifier === `${importerContextRoot}/integration`)
    ) {
      const surfaceName = path.posix.basename(resolvedSpecifier);
      const isPublicSurface =
        surfaceName === "server" ||
        (surfaceName === "client" && (importerContext?.manifest.publicExports ?? []).includes("./client")) ||
        (surfaceName === "integration" && (importerContext?.manifest.publicExports ?? []).includes("./integration"));

      if (isPublicSurface && !relativeFile.endsWith("/host-config.ts")) {
        addViolation(file, `same-context code must not import its own public ./${surfaceName} surface (${specifier})`);
      }
    }

    for (const packageName of boundedContextPackages) {
      if (
        normalized === `${packageName}/client` &&
        !matchesPackageSpecifier(normalized, importerContext?.packageName ?? "")
      ) {
        recordClientSurfaceConsumer(packageName, relativeFile);
      }
    }

    if (
      importerContextRoot !== null &&
      (isDeployableSpecifier(normalized) || isDeployableSpecifier(resolvedSpecifier ?? ""))
    ) {
      addViolation(file, `bounded contexts must not import deployables (${specifier})`);
    }

    // Catalog is the largest and most-edited context. Its only legitimate
    // cross-context surface is seed fixtures, which live in
    // @chase-sets/catalog-seed. Keeping non-catalog runtime code off
    // @chase-sets/catalog holds a catalog edit's change-scope blast radius to
    // catalog plus the deployables that mount it; tests may still mount the
    // catalog module for acceptance composition.
    if (
      importerContextRoot !== null &&
      importerContext?.packageName !== "@chase-sets/catalog" &&
      matchesPackageSpecifier(normalized, "@chase-sets/catalog") &&
      !isTestFile(relativeFile)
    ) {
      addViolation(
        file,
        `non-catalog bounded contexts must not import @chase-sets/catalog outside tests; use @chase-sets/catalog-seed fixtures instead (${specifier})`,
      );
    }

    if (
      importerContextRoot !== null &&
      !isAllowedContextImporter(relativeFile) &&
      !isApprovedCrossContextTypeContractImport(relativeFile, normalized, content) &&
      boundedContextPackages.some(
        (packageName) =>
          matchesPackageSpecifier(normalized, packageName) &&
          !matchesPackageSpecifier(normalized, contextManifests.get(importerContextRoot)?.packageName ?? ""),
      )
    ) {
      const dependency = [...contextManifests.values()].find(({ packageName }) =>
        matchesPackageSpecifier(normalized, packageName),
      );

      if (!dependency) {
        addViolation(file, `bounded contexts must not import another bounded context (${specifier})`);
      } else {
        const isAllowedIntegrationImport =
          normalized.startsWith(`${dependency.packageName}/integration/`) &&
          (importerContext?.manifest.allowedContextDependencies ?? []).includes(dependency.packageName);
        const isAllowedServerImport =
          normalized === `${dependency.packageName}/server` &&
          isAllowedServerSurfaceConsumer(relativeFile) &&
          (importerContext?.manifest.allowedContextDependencies ?? []).includes(dependency.packageName);
        const isAllowedWebImport =
          normalized === `${dependency.packageName}/web` &&
          relativeFile.startsWith(`${importerContextRoot}/routes/`) &&
          (importerContext?.manifest.allowedContextDependencies ?? []).includes(dependency.packageName);

        if (!isAllowedIntegrationImport && !isAllowedServerImport && !isAllowedWebImport) {
          addViolation(file, `bounded contexts must use explicit integration exports only (${specifier})`);
        }
      }
    }

    if (relativeFile.startsWith("contracts/")) {
      if (
        isBoundedContextSpecifier(normalized) ||
        isDeployableSpecifier(normalized) ||
        isInfrastructureSpecifier(normalized) ||
        isWorkspacePackageSpecifier(normalized) ||
        contractsForbiddenImports.test(normalized)
      ) {
        addViolation(file, `contracts must stay pure (${specifier})`);
      }
    }

    if (relativeFile.startsWith("infrastructure/") && !relativeFile.startsWith("infrastructure/platform-runtime/")) {
      if (
        isBoundedContextSpecifier(normalized) ||
        isDeployableSpecifier(normalized) ||
        isWorkspacePackageSpecifier(normalized)
      ) {
        addViolation(file, `infrastructure must stay technology-only (${specifier})`);
      }
    }

    if (relativeFile.startsWith("packages/")) {
      if (
        isBoundedContextSpecifier(normalized) ||
        isDeployableSpecifier(normalized) ||
        isInfrastructureSpecifier(normalized)
      ) {
        addViolation(file, `packages must stay domain-agnostic (${specifier})`);
      }
    }

    if (relativeFile.startsWith("deployables/")) {
      if (
        normalized.includes("bounded-contexts/") ||
        normalized.includes("contracts/") ||
        normalized.includes("infrastructure/") ||
        (resolvedSpecifier?.includes("bounded-contexts/") ?? false) ||
        (resolvedSpecifier?.includes("contracts/") ?? false) ||
        (resolvedSpecifier?.includes("infrastructure/") ?? false)
      ) {
        addViolation(file, `deployables must use package imports (${specifier})`);
      }

      if (
        isBoundedContextSpecifier(normalized) &&
        boundedContextPackages.some(
          (packageName) => matchesPackageSpecifier(normalized, packageName) && normalized !== packageName,
        ) &&
        !isAllowedDeployableBoundedContextImport(
          relativeFile,
          normalized,
          [...contextManifests.values()].find(({ packageName }) => matchesPackageSpecifier(normalized, packageName)),
        )
      ) {
        addViolation(file, `deployables must consume public context entrypoints (${specifier})`);
      }
    }

    const importsScripts =
      normalized.startsWith("scripts/") ||
      normalized.includes("/scripts/") ||
      (resolvedSpecifier?.includes("/scripts/") ?? false);
    const isRuntimeSource =
      !relativeFile.startsWith("scripts/") &&
      !relativeFile.includes("/tests/") &&
      !relativeFile.includes("/__tests__/") &&
      !relativeFile.endsWith(".test.ts") &&
      !relativeFile.endsWith(".test.tsx") &&
      !relativeFile.endsWith(".test.js") &&
      !relativeFile.endsWith(".test.jsx") &&
      !relativeFile.endsWith("/seed.ts") &&
      !relativeFile.endsWith("/seed.test.ts") &&
      !relativeFile.includes("/seed-support/") &&
      !relativeFile.includes("/scripts/") &&
      !/\/(?:playwright|vite|vitest)\.config\.ts$/.test(relativeFile);

    if (isRuntimeSource && importsScripts) {
      addViolation(file, `runtime code must not import scripts (${specifier})`);
    }

    if (routeOrShellSupportClassification && domainFacingImportHeuristic.test(normalized)) {
      addViolation(
        file,
        `${routeOrShellSupportClassification} modules must stay composition-only and must not import domain/query/projection code (${specifier}); move this dependency behind a slice-local adapter module`,
      );
    }

    if (routeOrShellSupportClassification && resolvedSpecifier && domainFacingImportHeuristic.test(resolvedSpecifier)) {
      addViolation(
        file,
        `${routeOrShellSupportClassification} modules must stay composition-only and must not import domain/query/projection code (${specifier}); move this dependency behind a slice-local adapter module`,
      );
    }

    if (
      routeOrShellSupportClassification &&
      importerContextRoot &&
      resolvedSpecifier?.startsWith(`${importerContextRoot}/`) &&
      domainFacingImportHeuristic.test(resolvedSpecifier)
    ) {
      addViolation(
        file,
        `${routeOrShellSupportClassification} modules must depend on slice-local route adapters, not domain-facing internals (${specifier})`,
      );
    }

    if (routeOrShellSupportClassification && !isTestFile(relativeFile) && importerContextRoot) {
      const isSameContextImport = resolvedSpecifier?.startsWith(`${importerContextRoot}/`) ?? false;
      const isBoundedContextPackageImport = isBoundedContextSpecifier(normalized);
      const isAllowedBoundedContextImport =
        isBoundedContextPackageImport &&
        /^@chase-sets\/[^/]+(?:\/(routes\/.+|web|server|client|integration(?:\/.+)?))$/.test(normalized);

      if (!isSameContextImport && isBoundedContextPackageImport && !isAllowedBoundedContextImport) {
        addViolation(
          file,
          `${routeOrShellSupportClassification} modules may import only slice route handlers, ui/contracts, or deployable-facing interfaces (${specifier})`,
        );
      }
    }
  }

  await validateWorkspaceTestScriptCoverage();

  await runManifestValidation({
    contextManifests,
    validateContextManifest,
    validateDeployableRouteOwnership,
    validateDeployableApiMountOwnership,
    validateDeployableRuntimeOwnership,
    validateDeployableLifecycleOwnership,
    validateDeployableShellOwnership: async () => {
      const result = await validateDiscoveredShellContributions();
      for (const diagnostic of result.diagnostics) {
        addPathViolation(diagnostic.path, `${diagnostic.code}: ${diagnostic.message}`);
      }
    },
  });

  const topLevelEntries = await readdir(repoRoot, { withFileTypes: true });
  for (const entry of topLevelEntries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) {
      continue;
    }

    if (!allowedTopLevelDirectories.has(entry.name)) {
      addPathViolation(entry.name, "top-level directory is not allowed");
    }
  }

  const serverExportImporters = createServerExportImporterCheck({ repoRoot });
  await runImportBoundaryValidation({
    roots: roots.map((root) => path.join(repoRoot, root)),
    walk,
    onDirectory: async (directory) => {
      const relativeDir = normalizeRelative(directory);

      if (/^bounded-contexts\/[^/]+\/deployables(?:\/|$)/.test(relativeDir)) {
        addPathViolation(
          relativeDir,
          "nested bounded-context deployables are retired; keep deployables only under the top-level deployables/ directory",
        );
      }

      if (relativeDir.startsWith("bounded-contexts/")) {
        const directoryName = path.basename(directory);
        if (forbiddenBoundedContextDirectoryNames.has(directoryName)) {
          addPathViolation(
            relativeDir,
            "bounded contexts must use purpose-specific folder names instead of generic infrastructure/shared/support directories",
          );
        }
      }
    },
    onFile: async (file) => {
      if (isTmpFile(file)) {
        addViolation(file, "tracked tmp artifact should not exist");
      }

      const normalizedFile = normalizeRelative(file);
      if (/bounded-contexts\/[^/]+(?:\/[^/]+)?\/shell\/nav\.ts$/.test(normalizedFile)) {
        addViolation(
          file,
          "shell navigation must come from manifest-driven platform-runtime composition, not hand-authored nav modules",
        );
      }

      const extension = path.extname(file);
      let content = null;

      if (/^bounded-contexts\/[^/]+\/docs\//.test(normalizedFile) && sourceExtensions.has(extension)) {
        addViolation(
          file,
          "bounded-context docs must remain documentation-only and must not contain runtime source files",
        );
      }

      if (isAccountCapabilityLanguageGuardedFile(normalizedFile, extension)) {
        content = await readFile(file, "utf8");

        for (const guard of findAccountCapabilityLanguageViolations({
          relativeFile: normalizedFile,
          content,
        })) {
          addViolation(
            file,
            `account capability language is retired; replace ${guard.label} with account-neutral naming unless buyer/seller is a durable transaction-party identifier`,
          );
        }
      }

      // Operator scripts are .mts files. The rules below do not cover them, but they do import server exports.
      if (extension === ".mts") serverExportImporters.observe(normalizedFile, await readFile(file, "utf8"));

      if (!sourceExtensions.has(extension)) {
        return;
      }

      content ??= await readFile(file, "utf8");
      serverExportImporters.observe(normalizedFile, content);

      const deployableBoundaryViolation = findDeployableBoundaryViolation(normalizedFile, content);
      if (deployableBoundaryViolation) {
        addViolation(file, deployableBoundaryViolation);
      }

      if (isSoftwareDeliveryConceptGuardedFile(normalizedFile, extension)) {
        for (const guard of findSoftwareDeliveryConceptViolations({
          relativeFile: normalizedFile,
          content,
        })) {
          addViolation(
            file,
            `software-delivery concepts belong in delivery tooling (scripts/, .github/, infrastructure/, docs/), not product code; remove ${guard.label}`,
          );
        }
      }

      if (isBusinessLiteralGuardedFile(normalizedFile, extension)) {
        for (const violation of findBusinessLiteralGuardViolations({
          relativeFile: normalizedFile,
          content,
        })) {
          addViolation(file, violation.message);
        }
      }

      if (isGradedItemDetailsTextGuardedFile(normalizedFile, extension)) {
        for (const message of findGradedItemDetailsTextViolations({
          relativeFile: normalizedFile,
          content,
        })) {
          addViolation(file, message);
        }
      }

      if (!isTestFile(normalizedFile)) {
        for (const { line, message } of findStreamReadLimitViolations({
          relativeFile: normalizedFile,
          content,
          repoRoot,
        })) {
          addPathViolation(`${normalizedFile}:${line}`, message);
        }
      }

      if (
        (normalizedFile.startsWith("bounded-contexts/") || normalizedFile.startsWith("deployables/")) &&
        /application\/x-ndjson/i.test(content)
      ) {
        addViolation(
          file,
          "request-tied NDJSON progress streams are retired; long-running work must use durable jobs with SSE status events",
        );
      }

      if (
        normalizedFile.startsWith("bounded-contexts/") &&
        normalizedFile.endsWith("/api/route.ts") &&
        /createDurableJobEventStream\s*\(/.test(content) &&
        !/waitForEvents\s*:/.test(content)
      ) {
        addViolation(
          file,
          "durable job SSE routes must pass a notification-backed waitForEvents hook with polling fallback",
        );
      }

      if (
        normalizedFile.startsWith("bounded-contexts/catalog/features/source-observations/") &&
        /catalog_source_observation_(?:bulk_jobs|integration_jobs|job_events)\b/.test(content)
      ) {
        addViolation(
          file,
          "Source Observation jobs must use the shared durable job store tables, not legacy unfenced job tables",
        );
      }

      if (
        normalizedFile === "bounded-contexts/catalog/features/source-observations/api/runtime.ts" &&
        /function\s+importIntegrationExpansion/.test(content) &&
        !/importIntegrationExpansion[\s\S]*onProgress\?:\s*\(progress:\s*TcgdexSetImportProgress\)/.test(content)
      ) {
        addViolation(
          file,
          "TCGdex durable integration imports must forward per-set progress so long set recording renews the job claim",
        );
      }

      if (
        normalizedFile === "bounded-contexts/inventory/features/import-batches/api/runtime.ts" &&
        !/create\?:\s*Readonly<\{[\s\S]*batchId\?:\s*string/.test(content)
      ) {
        addViolation(
          file,
          "inventory create import jobs must carry a stable batchId in the durable payload for replay-safe retries",
        );
      }

      if (
        normalizedFile === "bounded-contexts/inventory/features/import-batches/api/runtime.ts" &&
        /DELETE FROM inventory_import_batch_job_inputs/.test(content) &&
        !/NOT EXISTS \([\s\S]*inventory_import_batch_jobs[\s\S]*status IN \('queued', 'running'\)/.test(content)
      ) {
        addViolation(
          file,
          "inventory staged input retention must exclude inputs referenced by queued or running durable jobs",
        );
      }

      if (
        normalizedFile === "bounded-contexts/pricing/features/recommendations/api/runtime.ts" &&
        /createListing\(\{[\s\S]*inventoryItemId[\s\S]*quantityCap/.test(content) &&
        !/listingIdOverride:\s*listingIdForPricingRecommendation/.test(content)
      ) {
        addViolation(
          file,
          "pricing apply jobs that create draft listings must provide a deterministic listingIdOverride for replay safety",
        );
      }

      if (
        normalizedFile === "infrastructure/platform-runtime/control-plane.ts" &&
        (!/event_sequence integer NOT NULL DEFAULT 0/.test(content) ||
          !/RETURNING event_sequence/.test(content) ||
          !/claimed_until = now\(\) \+ \(\$5::text \|\| ' milliseconds'\)::interval/.test(content))
      ) {
        addViolation(
          file,
          "projection operation jobs must renew claims and reserve event sequences through the control-plane row",
        );
      }

      if (
        normalizedFile === "infrastructure/platform-runtime/durable-job-events.ts" &&
        (!/createInMemoryDurableJobStreamLimiter/.test(content) || !/too_many_durable_job_streams/.test(content))
      ) {
        addViolation(file, "durable job SSE streams must use a shared in-process stream limiter");
      }

      if (
        normalizedFile.startsWith("bounded-contexts/") &&
        normalizedFile.endsWith("/api/route.ts") &&
        !normalizedFile.endsWith("/source-observations/api/route.ts") &&
        /\benqueue[A-Za-z0-9_]*Job\b/.test(content) &&
        /return\s+c\.json\(\s*job\s*,\s*202\s*\)/.test(content)
      ) {
        addViolation(
          file,
          "durable job enqueue routes must return a public job status snapshot, not the private worker job record",
        );
      }

      if (
        normalizedFile === "deployables/platform-worker/src/main.ts" &&
        /name:\s*"catalog\.authoring-bulk-jobs",\s*\n\s*kind:\s*"job",\s*\n\s*runOnce:\s*async\s*\(\s*\)\s*=>/.test(
          content,
        )
      ) {
        addViolation(file, "catalog authoring durable jobs must receive worker cancellation and lease-loss context");
      }

      if (
        ((normalizedFile.startsWith("deployables/") &&
          (normalizedFile.endsWith("/src/config.ts") || isTestFile(normalizedFile))) ||
          normalizedFile === "scripts/dev-system.mjs" ||
          (normalizedFile.startsWith("bounded-contexts/") && isTestFile(normalizedFile))) &&
        /\bDATABASE_URL\b/.test(content)
      ) {
        const databaseUrlAllowed =
          normalizedFile === "deployables/platform-api/src/config.ts" ||
          normalizedFile === "deployables/platform-api/__tests__/config.test.ts" ||
          normalizedFile === "deployables/platform-api/__tests__/database-pools.test.ts" ||
          normalizedFile === "deployables/platform-worker/src/config.ts" ||
          normalizedFile === "deployables/platform-worker/__tests__/config.test.ts" ||
          normalizedFile === "deployables/platform-worker/__tests__/database-pools.test.ts" ||
          normalizedFile === "scripts/dev-system.mjs";

        if (!databaseUrlAllowed) {
          addViolation(
            file,
            "DATABASE_URL is reserved for the platform host; bounded-context tests should continue using TEST_DATABASE_URL helpers",
          );
        }
      }

      if (
        (normalizedFile.startsWith("bounded-contexts/") || normalizedFile.startsWith("deployables/")) &&
        isTestFile(normalizedFile) &&
        /\bTEST_DATABASE_URL\b/.test(content) &&
        content.includes("@chase-sets/bounded-context-runtime/test-support") === false
      ) {
        addViolation(
          file,
          "DB-backed tests using TEST_DATABASE_URL must create per-context databases through @chase-sets/bounded-context-runtime/test-support",
        );
      }

      if (
        (normalizedFile.startsWith("bounded-contexts/") || normalizedFile.startsWith("deployables/")) &&
        isTestFile(normalizedFile) &&
        content.includes("composeSchemaSql(")
      ) {
        addViolation(
          file,
          "DB-backed tests must not compose multiple bounded-context schemas into one database; use per-context databases instead",
        );
      }

      const routeOrShellSupportClassification = classifyRouteOrShellSupportFile(normalizedFile);
      const contextRoot = getContextRoot(normalizedFile);
      const contextName = contextRoot ? (contextManifests.get(contextRoot)?.manifest.contextName ?? null) : null;
      const context = contextRoot ? contextManifests.get(contextRoot) : null;
      if (context?.sourceBacked && normalizedFile.startsWith(`${contextRoot}/routes/`) && !isTestFile(normalizedFile)) {
        const violation = findSourceBackedRouteAdapterViolation(normalizedFile, content);
        if (violation) addViolation(file, violation);
      }
      const routeSupportPlacementViolation = findRouteSupportPlacementViolation({
        relativeFile: normalizedFile,
        content,
        contextManifest: contextRoot ? contextManifests.get(contextRoot)?.manifest : null,
        isTest: isTestFile(normalizedFile),
      });
      if (routeSupportPlacementViolation) {
        addViolation(file, routeSupportPlacementViolation);
      }

      if (contextName && !isTestFile(normalizedFile)) {
        for (const guard of crossContextSqlReadGuards) {
          if (guard.ownerContextName === contextName) {
            continue;
          }

          if (guard.pattern.test(content)) {
            addViolation(
              file,
              `non-owning contexts must not query ${guard.tableName}; subscribe to ${guard.ownerContextName} events and persist a local projection instead`,
            );
          }
        }
      }

      if (
        normalizedFile.startsWith("bounded-contexts/") &&
        routeOrShellSupportClassification === "routes" &&
        !isTestFile(normalizedFile) &&
        !/(export\s+const\s+(?:loader|action|meta|headers)|export\s+default\s+function)/.test(content) &&
        findFeatureRouteReexports(repoRoot, normalizedFile, content).length === 0
      ) {
        addViolation(
          file,
          "routes/ must contain deployable adapter modules with route exports (loader/action/meta/default component)",
        );
      }

      if (/^bounded-contexts\/[^/]+\/index\.ts$/.test(normalizedFile) && forbiddenRootSurfaceReexports.test(content)) {
        addViolation(file, "context root entrypoints must not re-export secondary public surfaces");
      }

      if (
        normalizedFile.startsWith("bounded-contexts/") &&
        boundedContextSurfaceFiles.has(path.basename(file)) &&
        /^bounded-contexts\/[^/]+\/(?:client|server|web)\.ts$/.test(normalizedFile) &&
        /export\s+\{\s*default\s+as\s+contextManifest\s*\}\s+from\s+["']\.\/context\.json["'];?/.test(content)
      ) {
        addViolation(file, "non-root public surfaces must not export contextManifest");
      }

      if (
        normalizedFile.startsWith("bounded-contexts/") &&
        boundedContextSurfaceFiles.has(path.basename(file)) &&
        /^bounded-contexts\/[^/]+\/(?:client|server|web)\.ts$/.test(normalizedFile) &&
        stripContextManifestSurfaceExport(content).length === 0
      ) {
        addViolation(file, "declared public surfaces must not be placeholder-only");
      }

      if (
        normalizedFile.startsWith("bounded-contexts/") &&
        path.basename(file) === "client.ts" &&
        /\bcreate[A-Z][A-Za-z0-9]*Request(?:Api|Integration)Client\b/.test(content)
      ) {
        addViolation(file, "client surfaces must stay browser-safe and must not export request-scoped helpers");
      }

      if (
        normalizedFile.startsWith("bounded-contexts/") &&
        path.basename(file) === "client.ts" &&
        /\/ui\/contracts\b/.test(content)
      ) {
        addViolation(file, "client surfaces must not export presentation-named DTO folders");
      }

      if (/^bounded-contexts\/[^/]+\/web\.ts$/.test(normalizedFile)) {
        const webSurfaceSpecifiers = extractImportSpecifiers(content).filter((specifier) => specifier.startsWith("."));
        const invalidSpecifiers = webSurfaceSpecifiers.filter(
          (specifier) =>
            !(
              specifier.startsWith("./shell") ||
              specifier.startsWith("./shell-support") ||
              specifier.startsWith("./support/shell-support") ||
              specifier.startsWith("./support/ui-support") ||
              specifier.startsWith("./browser") ||
              specifier.startsWith("./providers")
            ),
        );

        if (invalidSpecifiers.length > 0) {
          addViolation(
            file,
            "web surfaces must stay deployable-facing and may only export shell, provider, or browser-entry modules",
          );
        }

        if (/\bcreate[A-Z][A-Za-z0-9]*ApiClient\b|\b[A-Z][A-Za-z0-9]*ApiError\b/.test(content)) {
          addViolation(file, "web surfaces must not export API client factories or API error types");
        }
      }

      if (
        /deployables\/[^/]+\/(?:vite|vitest)\.config\.ts$/.test(normalizedFile) &&
        !content.includes("createWorkspaceSourceAliases")
      ) {
        addViolation(file, "deployable build configs must use the shared workspace alias helper");
      }

      if (
        /deployables\/[^/]+\/(?:vite|vitest)\.config\.ts$/.test(normalizedFile) &&
        /(replacement\s*:\s*[\s\S]{0,160}?\.\.\/\.\.\/(?:bounded-contexts|contracts|infrastructure|packages)\/|resolve\([\s\S]{0,120}?\.\.\/\.\.\/(?:bounded-contexts|contracts|infrastructure|packages)\/)/.test(
          content,
        )
      ) {
        addViolation(file, "deployable build configs must not hard-code workspace source paths");
      }

      if (normalizedFile.startsWith("contracts/") && /\bprocess\.env\b/.test(content)) {
        addViolation(file, "contracts must not read environment variables");
      }

      for (const violation of findTestSupportImportViolations(normalizedFile, content, contextManifests.values())) {
        addViolation(file, violation);
      }
      for (const specifier of extractImportSpecifiers(content)) {
        checkImport(file, specifier, content);
      }
    },
  });

  for (const context of contextManifests.values()) {
    if (!(context.manifest.publicExports ?? []).includes("./client")) {
      continue;
    }

    const consumers = clientSurfaceConsumers.get(context.packageName) ?? new Set();
    if (consumers.size === 0) {
      addPathViolation(
        `${context.root}/context.json`,
        "contexts must not export ./client without an external consumer",
      );
    }
  }

  const todayIsoDate = new Date().toISOString().slice(0, 10);
  for (const entry of singleSliceSupportFileAllowlist) {
    if (!entry || typeof entry !== "object") {
      addPathViolation(
        "scripts/check-structure.mjs",
        "singleSliceSupportFileAllowlist entries must be objects with file, owner, and removeBy",
      );
      continue;
    }

    const { file, owner, removeBy } = entry;
    if (!file || typeof file !== "string") {
      addPathViolation("scripts/check-structure.mjs", "allowlist entries must include a file path");
    }
    if (!owner || typeof owner !== "string") {
      addPathViolation("scripts/check-structure.mjs", `allowlist entry for ${file ?? "unknown"} must include an owner`);
    }
    if (!removeBy || typeof removeBy !== "string" || !isValidIsoDate(removeBy)) {
      addPathViolation(
        "scripts/check-structure.mjs",
        `allowlist entry for ${file ?? "unknown"} must include removeBy in YYYY-MM-DD format`,
      );
      continue;
    }

    if (removeBy < todayIsoDate) {
      addPathViolation(
        file,
        `single-slice support allowlist entry expired on ${removeBy}; owner=${owner ?? "unknown"}`,
      );
    }
  }

  const pullRequestLabels = readGitHubPullRequestLabels();
  const temporaryDebtPermittedByLabel = pullRequestLabels.includes(temporarySingleSliceSupportDebtLabel);
  const temporaryDebtPermitted = temporarySingleSliceSupportDebtFlag || temporaryDebtPermittedByLabel;
  if (process.env.CI && singleSliceSupportFileAllowlist.length > 0 && !temporaryDebtPermitted) {
    addPathViolation(
      "scripts/check-structure.mjs",
      `singleSliceSupportFileAllowlist must be empty in CI unless STRUCTURE_ALLOW_TEMPORARY_SINGLE_SLICE_SUPPORT_DEBT=true or PR label ${temporarySingleSliceSupportDebtLabel} is present`,
    );
  }

  for (const [supportFile, usageRecord] of supportFileConsumers.entries()) {
    if (singleSliceSupportFileAllowlistByFile.has(supportFile)) {
      continue;
    }

    if (isRequestSupportAdapter(supportFile, usageRecord, contextManifests)) {
      continue;
    }

    if (usageRecord.consumerSlices.size === 1) {
      const metrics = contextMetricsByRoot.get(usageRecord.contextRoot);
      if (metrics) {
        metrics.singleSliceSupportFiles += 1;
      }

      const [sliceName] = [...usageRecord.consumerSlices];
      const message =
        `support file in ${usageRecord.supportDirectory} is imported by only one slice (${sliceName}); ` +
        `relocate it to bounded-contexts/.../${sliceName}/`;
      if (
        singleSliceSupportSeverity({
          sourceBacked: contextManifests.get(usageRecord.contextRoot)?.sourceBacked === true,
          enforcementMode: singleSliceSupportEnforcementMode,
        }) === "warn"
      ) {
        addPathWarning(supportFile, message);
      } else {
        addPathViolation(supportFile, message);
      }
    }
  }

  const supportDirectoryConsumerSlicesByContext = new Map();
  for (const usageRecord of supportFileConsumers.values()) {
    const contextSupportMap = supportDirectoryConsumerSlicesByContext.get(usageRecord.contextRoot) ?? new Map();
    const directoryConsumers = contextSupportMap.get(usageRecord.supportDirectory) ?? new Set();
    for (const consumerSlice of usageRecord.consumerSlices) {
      directoryConsumers.add(consumerSlice);
    }
    contextSupportMap.set(usageRecord.supportDirectory, directoryConsumers);
    supportDirectoryConsumerSlicesByContext.set(usageRecord.contextRoot, contextSupportMap);
  }

  for (const context of contextManifests.values()) {
    const contextSupportMap = supportDirectoryConsumerSlicesByContext.get(context.root);
    if (!contextSupportMap) {
      continue;
    }

    for (const [supportDirectory, actualConsumers] of contextSupportMap.entries()) {
      const directoryIntent = context.manifest.directoryIntent?.[supportDirectory];
      if (!directoryIntent || directoryIntent.classification !== "support") {
        const metrics = contextMetricsByRoot.get(context.root);
        if (metrics) {
          metrics.driftCount += 1;
        }

        addPathViolation(
          `${context.root}/context.json`,
          `support consumer usage exists for ${supportDirectory} but directoryIntent support metadata is missing`,
        );
        continue;
      }

      const expectedConsumers = new Set(directoryIntent.expectedConsumers ?? []);
      if (!setsAreEqual(actualConsumers, expectedConsumers)) {
        const metrics = contextMetricsByRoot.get(context.root);
        if (metrics) {
          metrics.driftCount += 1;
        }

        addPathViolation(
          `${context.root}/context.json`,
          `directoryIntent expectedConsumers drift for ${supportDirectory}; expected [${formatSetValues(expectedConsumers)}], actual [${formatSetValues(actualConsumers)}]`,
        );
      }
    }
  }

  const contextMetrics = [...contextMetricsByRoot.values()].sort((left, right) =>
    left.contextName.localeCompare(right.contextName),
  );
  const structureMetrics = {
    generatedAt: new Date().toISOString(),
    totals: {
      contextCount: contextMetrics.length,
      sliceCount: contextMetrics.reduce((total, metrics) => total + metrics.sliceCount, 0),
      supportDirectoryCount: contextMetrics.reduce((total, metrics) => total + metrics.supportDirectoryCount, 0),
      singleSliceSupportFiles: contextMetrics.reduce((total, metrics) => total + metrics.singleSliceSupportFiles, 0),
      driftCount: contextMetrics.reduce((total, metrics) => total + metrics.driftCount, 0),
    },
    contexts: contextMetrics,
  };

  if (structureMetrics.totals.singleSliceSupportFiles !== 0) {
    addPathWarning(
      structureMetricsOutputPath,
      "singleSliceSupportFiles should trend to 0; move single-slice support assets into their owning slice",
    );
  }

  validateLinkIntentActionProducers({ addPathViolation });
  const readAfterWriteInventoryResult = await validateReadAfterWriteRouteInventory({
    repoRoot,
    contextManifests,
  });
  for (const violation of readAfterWriteInventoryResult.violations) {
    violations.push(violation);
  }
  for (const warning of readAfterWriteInventoryResult.warnings) {
    warnings.push(warning);
  }

  const crossContextFallbackInventoryResult = validateCrossContextFallbackInventory({
    repoRoot,
    contextManifests,
  });
  for (const violation of crossContextFallbackInventoryResult.violations) {
    violations.push(violation);
  }
  for (const warning of crossContextFallbackInventoryResult.warnings) {
    warnings.push(warning);
  }

  const crossContextReadInventoryResult = await validateCrossContextReadInventory({
    repoRoot,
    contextManifests,
  });
  for (const violation of crossContextReadInventoryResult.violations) {
    violations.push(violation);
  }
  for (const warning of crossContextReadInventoryResult.warnings) {
    warnings.push(warning);
  }

  const crossContextEventPayloadCastsResult = validateCrossContextEventPayloadCasts({
    repoRoot,
    contextManifests,
  });
  for (const violation of crossContextEventPayloadCastsResult.violations) {
    violations.push(violation);
  }
  for (const warning of crossContextEventPayloadCastsResult.warnings) {
    warnings.push(warning);
  }

  const glossaryCoverageResult = validateGlossaryCoverage({
    repoRoot,
    contextManifests,
  });
  for (const violation of glossaryCoverageResult.violations) {
    violations.push(violation);
  }
  for (const warning of glossaryCoverageResult.warnings) {
    warnings.push(warning);
  }

  const serverBarrelReactFreeResult = await validateServerBarrelReactFree({
    repoRoot,
    contextManifests,
  });
  for (const violation of serverBarrelReactFreeResult.violations) {
    violations.push(violation);
  }
  for (const warning of serverBarrelReactFreeResult.warnings) {
    warnings.push(warning);
  }
  violations.push(...serverExportImporters.finish());

  const iaRegistryResult = validateIaRegistry({ repoRoot, contextManifests });
  for (const violation of iaRegistryResult.violations) {
    violations.push(violation);
  }
  for (const warning of iaRegistryResult.warnings) {
    warnings.push(warning);
  }

  const bootSchemaDdlDisciplineViolations = await findBootSchemaDdlDisciplineViolations({ repoRoot });
  for (const violation of bootSchemaDdlDisciplineViolations) {
    violations.push(`${violation.file}:${violation.line}: ${violation.message}`);
  }

  const doksIngressChartVersionResult = await validateDoksIngressChartVersion({ repoRoot });
  violations.push(...doksIngressChartVersionResult.violations);
  violations.push(...checkDbDurationBaseline({ repoRoot }).map(({ file, message }) => `${file}: ${message}`));
  const cargoFiles = trackedCargoFiles(repoRoot);
  violations.push(...staleCargoLocks(cargoFiles), ...unsharedCargoCrates(cargoFiles));
  violations.push(
    ...readTrackedMarketplaceCallerSources(repoRoot)
      .flatMap((source) => [
        ...unpartitionedMarketplaceOfferCallers(enumerateMarketplaceAttemptCallers([source])),
        ...unpartitionedListingAttemptCallers(enumerateListingAttemptCallers([source])),
        ...unpartitionedReviewReportAttemptCallers(enumerateReviewReportAttemptCallers([source])),
      ])
      .map(({ path, line, method }) => `${path}:${line}: Unpartitioned Marketplace attempt caller: ${method}`),
  );

  const retentionSweepCoverageResult = await validateRetentionSweepCoverage({ repoRoot });
  violations.push(...retentionSweepCoverageResult.violations);

  const browserE2eDisclosureGuardResult = await validateBrowserE2eDisclosureGuard({ repoRoot });
  violations.push(...browserE2eDisclosureGuardResult.violations);

  const responsiveEvidenceGuardResult = await validateResponsiveEvidenceGuard({ repoRoot });
  violations.push(...responsiveEvidenceGuardResult.violations);

  violations.push(...validateBrandFoilOwners({ repoRoot }).violations);

  const publicPolicyPostureResult = await validatePublicPolicyPosture({ repoRoot });
  violations.push(...publicPolicyPostureResult.violations);

  const policyValueDiscriminantChokepointResult = validatePolicyValueDiscriminantChokepoint({ repoRoot });
  violations.push(...policyValueDiscriminantChokepointResult.violations);

  const policyConsoleRegistrationResult = validatePolicyConsoleRegistration({ repoRoot });
  violations.push(...policyConsoleRegistrationResult.violations);

  const workspaceTsconfigResult = await checkWorkspaceTsconfigExtends({ repoRoot });
  for (const violation of workspaceTsconfigResult.violations) {
    violations.push(violation);
  }

  const designSystemDeadExportResult = await checkDesignSystemDeadExports({ repoRoot });
  for (const violation of designSystemDeadExportResult.violations) {
    violations.push(violation);
  }

  writeStructureMetricsReport({
    repoRoot,
    outputPath: structureMetricsOutputPath,
    metrics: structureMetrics,
  });

  const ok = reportStructureCheckResults({ violations, warnings });
  const result = {
    ok,
    metrics: structureMetrics,
    violations: [...violations],
    warnings: [...warnings],
  };

  if (!ok && options.exit !== false) {
    process.exit(1);
  }

  return result;
}
