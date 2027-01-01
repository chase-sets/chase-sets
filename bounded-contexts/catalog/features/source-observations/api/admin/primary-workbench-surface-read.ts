import type { ListResponse } from "@chase-sets/http/responses";
import type { CatalogAliasServices } from "../../../alias-equivalence/api/runtime";
import type { CatalogAliasReviewReadModel } from "../../../alias-equivalence/api/alias-review-admin-contracts";
import {
  boundCatalogImportPreview,
  CatalogImportPreviewTimeoutError,
  catalogImportPreviewMatchesSelection,
  summarizeCatalogImportPreviewUsage,
  type CatalogDailyImportPreview,
} from "./daily-import-preview";
import type {
  SourceObservationIntegrationImportPreview,
  SourceObservationIntegrationJobScope,
} from "../../ui/contracts";
import { integrationJobScopeForUnit } from "../../ui/primary-workbench-scope-context";
import type { ResolvedActor } from "@chase-sets/auth-context";
import type { ProviderRefreshScheduleRecord } from "../../../provider-scope-discovery/api/refresh-schedule-store";
import type { ProviderScopeDiscoveryServices } from "../../../provider-scope-discovery/api/runtime";
import { operatorSessionProviderKey } from "../../../operator-session/ui/admin-panel/operator-session-admin-types";
import {
  catalogSyncProviderConsumesCredits,
  type CatalogSyncProviderParticipationPreview,
  type CatalogSyncScope,
} from "../providers/catalog-sync-scope-planner";
import type { CatalogProviderProfileVersionSelector } from "../provider-integration-profiles";
import type { SourceObservationPromotionOutcomeRecord } from "../runtime";
import type { CatalogAdminRollbackRetirementImpactSummaryReadModel } from "../admin-control-plane-read-model-contracts";
import type {
  CatalogPrimaryWorkbenchLifecycleOperation,
  CatalogPrimaryWorkbenchReadModel,
  CatalogPrimaryWorkbenchRouteContext,
} from "./primary-workbench-admin-contracts";
import type {
  CatalogIntegrationControlPlaneOverview,
  CatalogMergeCandidateListItem,
  CatalogProviderProfileAuthoringModel,
  CatalogProviderProfileVersionReview,
  SourceObservationIntegrationOptionResponse,
  SourceObservationIntegrationScope,
  SourceObservationListItem,
  SourceObservationPromotionPreview,
  SourceObservationPromotionValidation,
} from "../../ui/contracts";
import type { CatalogControlPlaneRouteSurfaceKey } from "../../ui/admin-control-plane/information-architecture";
import {
  buildCatalogPrimaryWorkbenchDeferredSourceOptions,
  buildCatalogPrimaryWorkbenchReadModelForSurface,
  buildCatalogPrimaryWorkbenchSourceObservationReviewQuery,
  buildCatalogPrimaryWorkbenchSourceOptionRequests,
  type CatalogPrimaryWorkbenchSourceOptionPageSnapshot,
} from "../../ui/primary-workbench-read-model";
import type {
  CatalogPrimaryWorkbenchInput,
  CatalogPrimaryWorkbenchReadModelFailure,
} from "../../ui/primary-workbench-read-model-input";
import {
  catalogPrimaryWorkbenchHref,
  catalogProviderKeyFromPath,
  parseCatalogPrimaryWorkbenchRouteContext,
} from "../../ui/primary-workbench-route-context";
import { findNamedProfile } from "../../ui/primary-workbench-route-selection";
import {
  catalogPrimaryWorkbenchSourceOptionForcesRefresh,
  parseCatalogPrimaryWorkbenchSourceOptionIntent,
} from "../../ui/primary-workbench-source-option-refresh";
import {
  scopeContextFromRouteContext,
  scopeContextToObservationFilterScope,
} from "../../ui/primary-workbench-scope-context";

// ---------------------------------------------------------------------------
// Catalog primary workbench surface read
//
// The Catalog API composes the integrations workbench for one audience surface
// (daily, governance, health) from its own services, so every client renders the
// same read model without re-implementing the joins, the source-option cursor
// exhaustion or the fail-soft fallback order. The admin loaders only pass the
// route location and stream their supplementary panels.
//
// Fail-soft stays visible: a projection that cannot be read (or that makes the
// composition throw) is dropped and named in `readModelFailures`; it degrades
// only its own panel and never reads as empty.
// ---------------------------------------------------------------------------

const SOURCE_OPTION_CACHE_PAGE_TIMEOUT_MS = 2_500;
const SOURCE_OPTION_LIVE_REFRESH_TIMEOUT_MS = 20_000;
const SOURCE_OPTION_CONTINUATION_PAGE_LIMIT = 200;
export const MAX_SOURCE_OPTION_CONTINUATION_PAGES = 100;

export type CatalogPrimaryWorkbenchSurfaceKey = CatalogControlPlaneRouteSurfaceKey;

export const catalogPrimaryWorkbenchSurfaceKeys = [
  "daily",
  "governance",
  "health",
] as const satisfies readonly CatalogPrimaryWorkbenchSurfaceKey[];

export type CatalogIntegrationsOverviewAudience = "full" | "daily";

export type CatalogPrimaryWorkbenchLifecycleImpacts = Partial<
  Record<CatalogPrimaryWorkbenchLifecycleOperation, CatalogAdminRollbackRetirementImpactSummaryReadModel>
>;

// A documented refusal from an option query, carrying the HTTP status and error
// body the option route answers with, so the status panel reports it exactly as
// the route would.
export class CatalogSourceOptionQueryRefusedError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    super("Provider source option query was refused.");
    this.name = "CatalogSourceOptionQueryRefusedError";
  }
}

// The Catalog reads the workbench composes. Each source answers with the wire
// shape its HTTP route returns (the `ui/contracts` records). Query-string inputs
// are parsed by the same functions the HTTP routes use.
export type CatalogPrimaryWorkbenchSurfaceSources = Readonly<{
  getAliasReview?: CatalogAliasServices["getCatalogAliasReviewReadModel"];
  previewIntegrationImport?: (
    scope: SourceObservationIntegrationJobScope,
  ) => Promise<SourceObservationIntegrationImportPreview>;
  actor?: Partial<Pick<ResolvedActor, "roleKey" | "userId" | "membershipId">> | null;
  listRefreshSchedules?: ProviderScopeDiscoveryServices["listRefreshSchedules"];
  canManageCatalog: boolean;
  listIntegrationScopes: (
    filter: Readonly<{ source?: string; language?: string; setId?: string }>,
  ) => Promise<ListResponse<SourceObservationIntegrationScope>>;
  listProviderProfiles: () => Promise<ListResponse<CatalogProviderProfileVersionReview>>;
  getControlPlaneOverview: (
    audience: CatalogIntegrationsOverviewAudience,
  ) => Promise<CatalogIntegrationControlPlaneOverview>;
  listSourceObservations: (query: string) => Promise<ListResponse<SourceObservationListItem>>;
  listMergeCandidates: (query: string) => Promise<ListResponse<CatalogMergeCandidateListItem>>;
  /** Null when the job is unknown, not a promotion, or has no outcome yet. */
  getPromotionOutcome: (jobId: string) => Promise<SourceObservationPromotionOutcomeRecord | null>;
  previewPromotion: (
    input: Readonly<{
      observationIds: readonly string[];
      scope: ReturnType<typeof scopeContextToObservationFilterScope>;
      promoteAsDraft: boolean;
    }>,
  ) => Promise<SourceObservationPromotionPreview>;
  /** Null when the provider profile version does not exist, or several profiles have it and none is named. */
  getProviderProfileAuthoringModel: (
    providerKey: string,
    profileVersion: string,
    selector: CatalogProviderProfileVersionSelector,
  ) => Promise<CatalogProviderProfileAuthoringModel | null>;
  getProviderProfileLifecycleImpact: (
    providerKey: string,
    profileVersion: string,
    selector: CatalogProviderProfileVersionSelector,
    operation: CatalogPrimaryWorkbenchLifecycleOperation,
  ) => Promise<CatalogAdminRollbackRetirementImpactSummaryReadModel>;
  /** Throws {@link CatalogSourceOptionQueryRefusedError} for a documented refusal. */
  queryIntegrationOptions: (query: string) => Promise<SourceObservationIntegrationOptionResponse>;
  previewCatalogSyncScope: (scope: CatalogSyncScope) => Promise<CatalogSyncProviderParticipationPreview>;
  /** The selected units a sync of this scope is refused for, because only a batch limits the credits they spend. */
  listCatalogSyncUnitsNeedingCreditLimit: (
    preview: CatalogSyncProviderParticipationPreview,
  ) => Promise<readonly string[]>;
}>;

// The parts of the read model each surface's pages draw. The rest is composed
// only where these need it, and is not sent.
export const catalogPrimaryWorkbenchSurfaceParts = {
  daily: [
    "routeContext",
    "readiness",
    "catalogSync",
    "importJobs",
    "sourceObservationReview",
    "mergeCandidateReview",
    "promotionPreview",
    "promotionResult",
    "actions",
    "providerScope",
    "sourceScopeWorkset",
    "sourceOptions",
    "flow",
    "dailyStatus",
    "auditEvidence",
    "healthTriage",
  ],
  governance: [
    "sourceObservationReview",
    "importJobs",
    "promotionPreview",
    "healthTriage",
    "governanceControls",
    "auditEvidence",
  ],
  health: [
    "generatedAt",
    "routeContext",
    "readiness",
    "providerScope",
    "healthTriage",
    "profileAuthoring",
    "validationReadiness",
    "lifecycleRecovery",
    "governanceControls",
    "auditEvidence",
    "importJobs",
    "sourceObservationReview",
    "promotionPreview",
  ],
} as const satisfies Record<CatalogPrimaryWorkbenchSurfaceKey, readonly (keyof CatalogPrimaryWorkbenchReadModel)[]>;

export type CatalogPrimaryWorkbenchSurfaceReadModel = Readonly<
  Partial<
    Pick<
      CatalogPrimaryWorkbenchReadModel,
      (typeof catalogPrimaryWorkbenchSurfaceParts)[CatalogPrimaryWorkbenchSurfaceKey][number]
    >
  >
>;

export type CatalogPrimaryWorkbenchSurfaceRead = Readonly<{
  aliasReview?: CatalogAliasReviewReadModel | null;
  readModel: CatalogPrimaryWorkbenchSurfaceReadModel;
  /** Every projection the read model was built without. */
  readModelFailures: readonly CatalogPrimaryWorkbenchReadModelFailure[];
  /** The Catalog sync scope the daily surface's "Sync scope" action submits, when the selection names one. */
  catalogSyncScope: CatalogSyncScope | null;
  providerRefreshSchedules: readonly ProviderRefreshScheduleRecord[] | null;
  operatorSession: boolean;
}>;

// Provider profiles + the control plane overview are the shared baseline every
// integrations surface needs: the cross-surface metric strip, navigation, and
// readiness summary derive from them. Each surface adds only the reads its own
// slices consume (daily: the review wave; governance and health: the selected
// authoring model and lifecycle impacts).
type CatalogIntegrationsBaseline = Readonly<{
  scopes: ListResponse<SourceObservationIntegrationScope>;
  profileReviews: ListResponse<CatalogProviderProfileVersionReview>;
  controlPlaneOverview: CatalogIntegrationControlPlaneOverview | null;
  readModelFailures: readonly CatalogPrimaryWorkbenchReadModelFailure[];
  canManageCatalog: boolean;
}>;

export async function readCatalogPrimaryWorkbenchSurface(
  surface: CatalogPrimaryWorkbenchSurfaceKey,
  location: URL,
  sources: CatalogPrimaryWorkbenchSurfaceSources,
): Promise<CatalogPrimaryWorkbenchSurfaceRead> {
  if (surface === "daily") {
    return readDailySurface(location, sources);
  }

  // Governance and health load the selected profile's authoring model and
  // lifecycle impacts: lifecycle recovery folds in validation readiness (derived
  // from the authoring model) and the audit timeline cites both. The review
  // wave is not fetched.
  // Start the supplement alongside the baseline, not after composition.
  const pathProviderKey = surface === "health" ? catalogProviderKeyFromPath(location.pathname) : null;
  const schedules = readProviderRefreshSchedules(sources, pathProviderKey);
  const baseline = await loadIntegrationsBaseline(location, sources, "full");
  const routeContext = parseCatalogPrimaryWorkbenchRouteContext(location);
  const profileSelector = namedProfileSelector(baseline, routeContext);
  const [profileAuthoringModel, lifecycleImpacts] = await Promise.all([
    selectedProviderProfileAuthoringModel(sources, routeContext, profileSelector),
    selectedProviderProfileLifecycleImpacts(sources, routeContext, profileSelector),
  ]);

  const result = await finalizeSurfaceRead(sources, {
    surface,
    baseline,
    requestUrl: location.toString(),
    profileAuthoringModel,
    lifecycleImpacts,
    readModelFailures: baseline.readModelFailures,
    reviewObservations: null,
    mergeCandidates: null,
    reviewPagination: undefined,
    sourceOptionPages: null,
    catalogSyncPreview: null,
    canManageCatalog: baseline.canManageCatalog,
  });
  const actor = sources.actor;
  return {
    ...result,
    providerRefreshSchedules: await schedules,
    operatorSession: Boolean(
      pathProviderKey === operatorSessionProviderKey &&
      actor?.roleKey === "platform-admin" &&
      actor.userId &&
      actor.membershipId,
    ),
  };
}

async function readProviderRefreshSchedules(
  sources: CatalogPrimaryWorkbenchSurfaceSources,
  providerKey: string | null,
): Promise<readonly ProviderRefreshScheduleRecord[] | null> {
  if (!providerKey) return [];
  if (!sources.listRefreshSchedules) return null;
  try {
    return (await sources.listRefreshSchedules()).filter((schedule) => schedule.providerKey === providerKey);
  } catch {
    return null;
  }
}

// Daily import-to-promotion surface. Reads the baseline plus the paginated
// Source Observation review wave: the data the shell, metric strip, and 3-stage
// flow paint from. The source-option fan-out is a separate read
// (`readCatalogPrimaryWorkbenchDeferredSourceOptions`) so the shell paints
// before the option pages resolve.
async function readDailySurface(
  location: URL,
  sources: CatalogPrimaryWorkbenchSurfaceSources,
): Promise<CatalogPrimaryWorkbenchSurfaceRead> {
  const homeEvidence = location.pathname === "/catalog/scopes" && location.searchParams.has("evidenceRef");
  const getAliasReview = sources.getAliasReview;
  const baseline = await loadIntegrationsBaseline(
    location,
    sources,
    location.searchParams.has("evidenceRef") ? "full" : "daily",
  );
  const routeContext = parseCatalogPrimaryWorkbenchRouteContext(location);
  const normalized = normalizedDailyRouteContext(location, baseline, routeContext);
  const normalizedRouteContext = normalized.routeContext;
  const reviewRouteContext = routeContext.providerKey ? normalizedRouteContext : routeContext;
  const reviewPagination = dailyReviewPaginationFor(reviewRouteContext);
  const reviewQuery = buildCatalogPrimaryWorkbenchSourceObservationReviewQuery(
    reviewRouteContext,
    reviewPagination,
    normalized.selectedScope,
  );
  const [reviewObservationResult, mergeCandidateResult, promotionOutcome, currentPromotionPreview, aliasResult] =
    await Promise.all([
      reviewQuery && !homeEvidence
        ? sourceResult(() => sources.listSourceObservations(reviewQuery), null)
        : Promise.resolve({ value: null, failed: false } as const),
      homeEvidence
        ? Promise.resolve({ value: null, failed: false })
        : sourceResult(() => sources.listMergeCandidates(buildDailyMergeCandidateQuery(normalizedRouteContext)), null),
      selectedPromotionOutcome(sources, normalizedRouteContext),
      selectedPromotionPreview(sources, normalizedRouteContext),
      homeEvidence && getAliasReview
        ? sourceResult(() => getAliasReview({ generatedAt: new Date().toISOString(), candidateLimit: 200 }), null)
        : Promise.resolve({ value: null, failed: homeEvidence }),
    ]);
  const readModelFailures: CatalogPrimaryWorkbenchReadModelFailure[] = [...normalized.readModelFailures];
  if (reviewObservationResult.failed) {
    readModelFailures.push("source-observation-review");
  }
  if (mergeCandidateResult.failed) {
    readModelFailures.push("merge-candidate-review");
  }
  if (aliasResult.failed) readModelFailures.push("audit-evidence");

  const result = await finalizeSurfaceRead(sources, {
    surface: "daily",
    baseline,
    requestUrl: location.toString(),
    profileAuthoringModel: null,
    lifecycleImpacts: null,
    readModelFailures,
    reviewObservations: reviewObservationResult.value,
    mergeCandidates: mergeCandidateResult.value,
    auditAliases: aliasResult.value?.candidates ?? [],
    promotionOutcome,
    promotionValidation: currentPromotionPreview?.validation ?? null,
    promotionPreviewFingerprint: currentPromotionPreview?.fingerprint ?? null,
    promotionPreviewCommittable: promotionPreviewHasCompleteCoverage(normalizedRouteContext, currentPromotionPreview),
    reviewPagination,
    sourceOptionPages: null,
    catalogSyncPreview: null,
    canManageCatalog: baseline.canManageCatalog,
  });
  return homeEvidence ? { ...result, aliasReview: aliasResult.value } : result;
}

// The populated source-options slice for the daily status panel: the option
// fan-out resolved cache-only (or force-refreshed for a refresh intent), every
// continuation page exhausted from one cache snapshot, and the slice built from
// the same baseline and normalized route context the daily read uses. Returning
// the built slice keeps the raw option pages out of the browser payload.
export async function readCatalogPrimaryWorkbenchDeferredSourceOptions(
  location: URL,
  sources: CatalogPrimaryWorkbenchSurfaceSources,
): Promise<CatalogPrimaryWorkbenchReadModel["sourceOptions"]> {
  const baseline = await loadIntegrationsBaseline(location, sources, "daily");
  const { routeContext } = normalizedDailyRouteContext(
    location,
    baseline,
    parseCatalogPrimaryWorkbenchRouteContext(location),
  );
  const sourceOptionPages = await selectedProviderSourceOptionPages(sources, location, baseline, routeContext);

  return buildCatalogPrimaryWorkbenchDeferredSourceOptions({
    requestUrl: new URL(catalogPrimaryWorkbenchHref(routeContext), location).toString(),
    scopes: baseline.scopes,
    profileReviews: baseline.profileReviews,
    controlPlaneOverview: baseline.controlPlaneOverview,
    sourceOptionPages,
    canManageCatalog: baseline.canManageCatalog,
  });
}

// A supplementary read, never part of the daily shell's critical path.
export async function readCatalogPrimaryWorkbenchDeferredImportPreview(
  location: URL,
  sources: CatalogPrimaryWorkbenchSurfaceSources,
): Promise<CatalogDailyImportPreview> {
  const baseline = await loadIntegrationsBaseline(location, sources, "daily");
  const { routeContext: context } = normalizedDailyRouteContext(
    location,
    baseline,
    parseCatalogPrimaryWorkbenchRouteContext(location),
  );
  if (!context.providerKey || !context.unitKey || !context.importScope || !sources.previewIntegrationImport)
    return null;
  try {
    const scope = context.scope ?? scopeContextFromRouteContext(context);
    const filterLanguage = context.sourceObservationFilters.language;
    if (scope.productId && filterLanguage && scope.languageCode && filterLanguage !== scope.languageCode) return null;
    const expected = integrationJobScopeForUnit(scope, context.unitKey, context.sourceObservationFilters);
    const preview = await boundCatalogImportPreview(sources.previewIntegrationImport(expected));
    return catalogImportPreviewMatchesSelection(preview, expected, context)
      ? { status: "ready", preview, usageSummary: summarizeCatalogImportPreviewUsage(preview.targets) }
      : null;
  } catch (error) {
    return error instanceof CatalogImportPreviewTimeoutError ? { status: "unavailable" } : null;
  }
}

async function loadIntegrationsBaseline(
  location: URL,
  sources: CatalogPrimaryWorkbenchSurfaceSources,
  audience: CatalogIntegrationsOverviewAudience,
): Promise<CatalogIntegrationsBaseline> {
  const [scopesResult, profileReviewsResult, controlPlaneOverviewResult] = await Promise.all([
    sourceResult(
      () => sources.listIntegrationScopes(integrationScopeFilterFromLocation(location)),
      emptyListResponse<SourceObservationIntegrationScope>(),
    ),
    sourceResult(() => sources.listProviderProfiles(), emptyListResponse<CatalogProviderProfileVersionReview>()),
    sourceResult<CatalogIntegrationControlPlaneOverview | null>(() => sources.getControlPlaneOverview(audience), null),
  ]);
  const readModelFailures: CatalogPrimaryWorkbenchReadModelFailure[] = [];
  if (scopesResult.failed) {
    readModelFailures.push("integration-scopes");
  }
  if (controlPlaneOverviewResult.failed) {
    readModelFailures.push("control-plane-overview");
  }
  if (profileReviewsResult.failed) {
    readModelFailures.push("provider-profiles");
  }

  return {
    scopes: scopesResult.value,
    profileReviews: profileReviewsResult.value,
    controlPlaneOverview: controlPlaneOverviewResult.value,
    readModelFailures,
    canManageCatalog: sources.canManageCatalog,
  };
}

// The Catalog list filters the integration-scope read honours: the provider
// (`source`), language and set, trimmed, as the admin list query states them.
function integrationScopeFilterFromLocation(location: URL): Readonly<{
  source?: string;
  language?: string;
  setId?: string;
}> {
  const value = (key: string) => location.searchParams.get(key)?.trim() || undefined;
  const source = value("source");
  const language = value("language");
  const setId = value("setId");

  return {
    ...(source ? { source } : {}),
    ...(language ? { language } : {}),
    ...(setId ? { setId } : {}),
  };
}

async function finalizeSurfaceRead(
  sources: CatalogPrimaryWorkbenchSurfaceSources,
  input: BuildSurfaceReadModelInput,
): Promise<CatalogPrimaryWorkbenchSurfaceRead> {
  // The source-option fan-out is not read here: every surface builds its read
  // model without the option pages, so `sourceOptions` is the structural
  // skeleton. The daily surface streams the populated slice separately; the
  // other surfaces do not render the status panel.
  let built = buildSurfaceReadModelFailSoft(input);
  const catalogSyncPreview =
    input.surface === "daily" ? await selectedCatalogSyncPreview(sources, built.readModel.catalogSync) : null;
  if (catalogSyncPreview) {
    const creditLimitUnitKeys = await catalogSyncCreditLimitUnitKeys(sources, catalogSyncPreview);
    built = buildSurfaceReadModelFailSoft({ ...input, catalogSyncPreview, creditLimitUnitKeys });
  }

  return {
    readModel: surfaceParts(input.surface, built.readModel),
    readModelFailures: built.readModelFailures,
    catalogSyncScope: input.surface === "daily" ? catalogSyncScopeFromReadModel(built.readModel.catalogSync) : null,
    providerRefreshSchedules: [],
    operatorSession: false,
  };
}

function surfaceParts(
  surface: CatalogPrimaryWorkbenchSurfaceKey,
  readModel: CatalogPrimaryWorkbenchReadModel,
): CatalogPrimaryWorkbenchSurfaceReadModel {
  return Object.fromEntries(catalogPrimaryWorkbenchSurfaceParts[surface].map((part) => [part, readModel[part]]));
}

function normalizedDailyRouteContext(
  location: URL,
  baseline: CatalogIntegrationsBaseline,
  routeContext: CatalogPrimaryWorkbenchRouteContext,
): Readonly<{
  routeContext: CatalogPrimaryWorkbenchRouteContext;
  readModelFailures: readonly CatalogPrimaryWorkbenchReadModelFailure[];
  selectedScope: CatalogPrimaryWorkbenchReadModel["sourceScopeWorkset"]["selectedScope"]["scope"];
}> {
  const { readModel, readModelFailures } = buildSurfaceReadModelFailSoft({
    surface: "daily",
    baseline,
    requestUrl: location.toString(),
    profileAuthoringModel: null,
    lifecycleImpacts: null,
    readModelFailures: baseline.readModelFailures,
    reviewObservations: null,
    mergeCandidates: null,
    reviewPagination: dailyReviewPaginationFor(routeContext),
    sourceOptionPages: null,
    catalogSyncPreview: null,
    canManageCatalog: baseline.canManageCatalog,
  });
  return {
    routeContext: readModel.routeContext,
    selectedScope: readModel.sourceScopeWorkset.selectedScope.scope,
    readModelFailures,
  };
}

async function selectedCatalogSyncPreview(
  sources: CatalogPrimaryWorkbenchSurfaceSources,
  catalogSync: CatalogPrimaryWorkbenchReadModel["catalogSync"],
): Promise<CatalogSyncProviderParticipationPreview | null> {
  const scope = catalogSyncScopeFromReadModel(catalogSync);
  if (!scope) {
    return null;
  }

  // Nobody has chosen units yet: the read selects those it can judge by itself. Naming them would leave out
  // the ones only the planner can judge, such as a unit the paired extension answers from an accepted mapping.
  const excludedUnitKeys = scope.providerParticipation?.excludedUnitKeys ?? [];
  try {
    return await sources.previewCatalogSyncScope({
      ...scope,
      providerParticipation: { requiredUnitKeys: [], selectedUnitKeys: [], excludedUnitKeys },
    });
  } catch {
    return null;
  }
}

// When this cannot be read, every unit that spends credits is left out, so the
// sync the page offers is one the API accepts.
async function catalogSyncCreditLimitUnitKeys(
  sources: CatalogPrimaryWorkbenchSurfaceSources,
  preview: CatalogSyncProviderParticipationPreview,
): Promise<readonly string[]> {
  try {
    return await sources.listCatalogSyncUnitsNeedingCreditLimit(preview);
  } catch {
    return preview.units
      .filter((unit) => unit.eligibility === "eligible" && catalogSyncProviderConsumesCredits(unit.providerKey))
      .map((unit) => unit.unitKey);
  }
}

export function catalogSyncScopeFromReadModel(
  catalogSync: CatalogPrimaryWorkbenchReadModel["catalogSync"],
): CatalogSyncScope | null {
  const selectedUnitKeys = catalogSync.preview.units
    .filter((unit) => unit.selected && unit.unitKey)
    .map((unit) => unit.unitKey as string);
  // Only a unit the read offered as eligible and left unselected is excluded.
  // A blocked unit is left for the planner, which resolves provider
  // coordinates from the Scope Record's accepted mappings: on Scope Detail the
  // route names no provider import scope, so every unit reads blocked here,
  // and excluding them left the planned preview with no units at all.
  const excludedUnitKeys = catalogSync.preview.units
    .filter((unit) => unit.unitKey && unit.eligibility === "eligible" && !selectedUnitKeys.includes(unit.unitKey))
    .map((unit) => unit.unitKey as string);

  if (
    !catalogSync.scope.productDomain ||
    !catalogSync.scope.languageCode ||
    !catalogSync.scope.reference.kind ||
    !catalogSync.scope.reference.scopeRecordId
  ) {
    return null;
  }

  return {
    scopeVersion: "catalog-sync-scope-v2",
    productDomain: catalogSync.scope.productDomain,
    ...(catalogSync.scope.productForm ? { productForm: catalogSync.scope.productForm } : {}),
    languageCode: catalogSync.scope.languageCode,
    reference: {
      kind: catalogSync.scope.reference.kind,
      scopeRecordId: catalogSync.scope.reference.scopeRecordId,
    },
    providerParticipation: {
      requiredUnitKeys: [],
      selectedUnitKeys,
      excludedUnitKeys,
    },
  };
}

async function selectedPromotionOutcome(
  sources: CatalogPrimaryWorkbenchSurfaceSources,
  context: CatalogPrimaryWorkbenchRouteContext,
): Promise<SourceObservationPromotionOutcomeRecord | null> {
  if (!context.jobId) {
    return null;
  }

  try {
    return await sources.getPromotionOutcome(context.jobId);
  } catch {
    return null;
  }
}

// The read-only pre-write preview for the route's promotion preview token, so the
// create/update stage paints the current per-observation verdicts and the current
// evidence fingerprint rather than a count-only eligibility. Previewing needs
// catalog.manage; absence renders as not-previewed.
async function selectedPromotionPreview(
  sources: CatalogPrimaryWorkbenchSurfaceSources,
  context: CatalogPrimaryWorkbenchRouteContext,
): Promise<SourceObservationPromotionPreview | null> {
  if (!context.promotionPreviewId || !sources.canManageCatalog) {
    return null;
  }

  try {
    const preview = await sources.previewPromotion({
      observationIds: context.selectedObservationIds,
      scope: scopeContextToObservationFilterScope(
        scopeContextFromRouteContext(context),
        context.sourceObservationFilters,
      ),
      promoteAsDraft: context.promoteAsDraft === true,
    });
    return preview;
  } catch {
    return null;
  }
}

// The daily API owns the held selection's coverage rule; admission still owns the stale-token guard.
function promotionPreviewHasCompleteCoverage(
  context: CatalogPrimaryWorkbenchRouteContext,
  preview: SourceObservationPromotionPreview | null,
): boolean {
  if (!preview || !context.promotionPreviewId || !preview.fingerprint) return false;
  const { validation } = preview;
  const selected = context.selectedObservationIds;
  const covered = new Set(validation.coveredObservationIds);
  const selectedSet = new Set(selected);
  return (
    validation.promoteAsDraft === (context.promoteAsDraft === true) &&
    validation.coverage === "complete" &&
    validation.continuation === null &&
    validation.pageLimit > 0 &&
    preview.eligible > 0 &&
    covered.size <= validation.pageLimit &&
    selectedSet.size === selected.length &&
    covered.size === validation.coveredObservationIds.length &&
    covered.size === preview.eligible &&
    (selected.length === 0 ||
      (selected.length === preview.matched && [...covered].every((id) => selectedSet.has(id)))) &&
    !validation.diagnostics.some((diagnostic) => diagnostic.blocking)
  );
}

async function sourceResult<T>(
  operation: () => Promise<T>,
  fallback: T,
): Promise<Readonly<{ value: T; failed: boolean }>> {
  try {
    return { value: await operation(), failed: false };
  } catch {
    return { value: fallback, failed: true };
  }
}

type BuildSurfaceReadModelInput = Readonly<{
  auditAliases?: CatalogPrimaryWorkbenchInput["auditAliases"];
  surface: CatalogPrimaryWorkbenchSurfaceKey;
  baseline: CatalogIntegrationsBaseline;
  requestUrl: string;
  profileAuthoringModel: CatalogProviderProfileAuthoringModel | null;
  lifecycleImpacts: CatalogPrimaryWorkbenchLifecycleImpacts | null;
  readModelFailures: readonly CatalogPrimaryWorkbenchReadModelFailure[];
  reviewObservations: ListResponse<SourceObservationListItem> | null;
  mergeCandidates: ListResponse<CatalogMergeCandidateListItem> | null;
  promotionOutcome?: SourceObservationPromotionOutcomeRecord | null;
  promotionValidation?: SourceObservationPromotionValidation | null;
  promotionPreviewFingerprint?: string | null;
  promotionPreviewCommittable?: boolean;
  reviewPagination: Readonly<{ limit: number; offset: number }> | undefined;
  sourceOptionPages: readonly CatalogPrimaryWorkbenchSourceOptionPageSnapshot[] | null;
  catalogSyncPreview: CatalogSyncProviderParticipationPreview | null;
  creditLimitUnitKeys?: readonly string[];
  canManageCatalog: boolean;
}>;

// Build the surface read model, dropping optional projections only when the
// composition cannot build with them. Combinations are tried fewest-dropped
// first, so the result keeps every projection it can.
function buildSurfaceReadModelFailSoft(input: BuildSurfaceReadModelInput): Readonly<{
  readModel: CatalogPrimaryWorkbenchReadModel;
  readModelFailures: readonly CatalogPrimaryWorkbenchReadModelFailure[];
}> {
  const initialFailures = uniqueReadModelFailures(input.readModelFailures);
  const fallbackKeys = optionalProjectionFallbackKeys(input, initialFailures);
  const fallbackMasks = projectionFallbackMasks(fallbackKeys.length);
  let lastError: unknown = null;

  for (const mask of fallbackMasks) {
    const readModelFailures = uniqueReadModelFailures([
      ...initialFailures,
      ...fallbackKeys.filter((_, index) => (mask & (1 << index)) !== 0),
    ]);

    try {
      return {
        readModel: buildCatalogPrimaryWorkbenchReadModelForSurface(
          input.surface,
          surfaceReadModelInput(input, readModelFailures),
        ),
        readModelFailures,
      };
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError;
}

function surfaceReadModelInput(
  input: BuildSurfaceReadModelInput,
  readModelFailures: readonly CatalogPrimaryWorkbenchReadModelFailure[],
): CatalogPrimaryWorkbenchInput {
  const failures = new Set(readModelFailures);

  return {
    requestUrl: input.requestUrl,
    auditAliases: input.auditAliases,
    scopes: failures.has("integration-scopes")
      ? emptyListResponse<SourceObservationIntegrationScope>()
      : input.baseline.scopes,
    profileReviews: input.baseline.profileReviews,
    profileAuthoringModel: input.profileAuthoringModel,
    lifecycleImpacts: input.lifecycleImpacts,
    controlPlaneOverview: failures.has("control-plane-overview") ? null : input.baseline.controlPlaneOverview,
    readModelFailures,
    reviewObservations: failures.has("source-observation-review") ? null : input.reviewObservations,
    mergeCandidates: failures.has("merge-candidate-review") ? null : input.mergeCandidates,
    promotionOutcome: input.promotionOutcome,
    promotionValidation: input.promotionValidation ?? null,
    promotionPreviewFingerprint: input.promotionPreviewFingerprint ?? null,
    promotionPreviewCommittable: input.promotionPreviewCommittable === true,
    reviewPagination: input.reviewPagination,
    sourceOptionPages: input.sourceOptionPages,
    catalogSyncPreview: input.catalogSyncPreview,
    creditLimitUnitKeys: input.creditLimitUnitKeys,
    canManageCatalog: input.canManageCatalog,
  };
}

function uniqueReadModelFailures(
  failures: readonly CatalogPrimaryWorkbenchReadModelFailure[],
): readonly CatalogPrimaryWorkbenchReadModelFailure[] {
  return [...new Set(failures)];
}

function optionalProjectionFallbackKeys(
  input: BuildSurfaceReadModelInput,
  initialFailures: readonly CatalogPrimaryWorkbenchReadModelFailure[],
): readonly CatalogPrimaryWorkbenchReadModelFailure[] {
  const failures = new Set(initialFailures);
  const keys: CatalogPrimaryWorkbenchReadModelFailure[] = [];
  if (input.reviewObservations && !failures.has("source-observation-review")) {
    keys.push("source-observation-review");
  }
  if (input.mergeCandidates && !failures.has("merge-candidate-review")) {
    keys.push("merge-candidate-review");
  }
  if (input.baseline.controlPlaneOverview && !failures.has("control-plane-overview")) {
    keys.push("control-plane-overview");
  }
  if (!failures.has("integration-scopes")) {
    keys.push("integration-scopes");
  }

  return keys;
}

function projectionFallbackMasks(count: number): readonly number[] {
  return Array.from({ length: 1 << count }, (_, mask) => mask).sort(
    (left, right) => selectedBitCount(left) - selectedBitCount(right),
  );
}

function selectedBitCount(value: number): number {
  let count = 0;
  for (let remaining = value; remaining > 0; remaining >>= 1) {
    count += remaining & 1;
  }

  return count;
}

function emptyListResponse<T>(): ListResponse<T> {
  return { items: [], total: 0, count: 0 };
}

// Resolve the Source Observation review page window from the durable, URL-backed
// pager cursor (reviewOffset/reviewLimit) the route context carries: clamp the
// page size to a sane band and snap the offset onto a page boundary so the read
// and the pager hrefs agree on every reachable page.
const dailyReviewPageSize = 25;
const dailyReviewMaxPageSize = 100;

function dailyReviewPaginationFor(
  routeContext: CatalogPrimaryWorkbenchRouteContext,
): Readonly<{ limit: number; offset: number }> {
  const limit = Math.min(Math.max(routeContext.reviewLimit ?? dailyReviewPageSize, 1), dailyReviewMaxPageSize);
  const requestedOffset = Math.max(routeContext.reviewOffset ?? 0, 0);
  const offset = Math.floor(requestedOffset / limit) * limit;

  return { limit, offset };
}

export function buildDailyMergeCandidateQuery(routeContext: CatalogPrimaryWorkbenchRouteContext): string {
  const params = new URLSearchParams();
  params.set("limit", String(dailyReviewPageSize));
  params.set("offset", "0");
  const scope = routeContext.scope;
  const hasSelectedScope = Boolean(
    scope?.providerKey || scope?.languageCode || scope?.productLineId || scope?.expansionId || scope?.expansionName,
  );
  if (scope?.providerKey) {
    params.set("provider", scope.providerKey);
  }
  if (scope?.languageCode) {
    params.set("language", scope.languageCode);
  }
  if (scope?.productLineId) {
    params.set("productLineId", scope.productLineId);
  }
  if (scope?.productLineName) {
    params.set("productLineName", scope.productLineName);
  }
  if (routeContext.scopeRecordId) {
    params.set("scopeRecordId", routeContext.scopeRecordId);
  } else if (scope?.expansionId) {
    params.set("expansionId", scope.expansionId);
    params.set("setId", scope.expansionId);
  } else if (scope?.expansionName) {
    params.set("expansionId", scope.expansionName);
    params.set("setId", scope.expansionName);
  }
  if (routeContext.jobId && !hasSelectedScope) {
    params.set("syncRunId", routeContext.jobId);
  }
  const status = candidateStatusFromReviewStatus(routeContext.sourceObservationFilters.status);
  if (status) {
    params.set("status", status);
  }
  const search = routeContext.sourceObservationFilters.search?.trim();
  if (search) {
    params.set("search", search);
  }

  return params.toString();
}

function candidateStatusFromReviewStatus(status: string | undefined): string | null {
  switch (status) {
    case "ready":
    case "has-conflicts":
    case "stale":
    case "deferred":
    case "rejected":
    case "promoted":
      return status;
    default:
      return null;
  }
}

// Several profiles of a provider can carry the same version, so the reads name
// the one the surface shows. Without the profile list, the location's unit is
// all there is to name it by.
function namedProfileSelector(
  baseline: CatalogIntegrationsBaseline,
  context: CatalogPrimaryWorkbenchRouteContext,
): CatalogProviderProfileVersionSelector {
  const profile = findNamedProfile(baseline.profileReviews.items, context);
  if (profile) {
    return { profileKey: profile.profileKey };
  }
  return context.unitKey ? { ingestionUnitKey: context.unitKey } : {};
}

async function selectedProviderProfileAuthoringModel(
  sources: CatalogPrimaryWorkbenchSurfaceSources,
  context: CatalogPrimaryWorkbenchRouteContext,
  selector: CatalogProviderProfileVersionSelector,
): Promise<CatalogProviderProfileAuthoringModel | null> {
  if (!context.providerKey || !context.profileVersion) {
    return null;
  }

  // A deep link from a missing/invalid-profile blocker can carry a provider and a
  // stale or unknown profileVersion; the source answers that with null, the
  // "no authoring model" state, so the surfaces render the author-a-profile
  // path. Any other failure propagates.
  return sources.getProviderProfileAuthoringModel(context.providerKey, context.profileVersion, selector);
}

async function selectedProviderProfileLifecycleImpacts(
  sources: CatalogPrimaryWorkbenchSurfaceSources,
  context: CatalogPrimaryWorkbenchRouteContext,
  selector: CatalogProviderProfileVersionSelector,
): Promise<CatalogPrimaryWorkbenchLifecycleImpacts | null> {
  if (!context.providerKey || !context.profileVersion) {
    return null;
  }

  const providerKey = context.providerKey;
  const profileVersion = context.profileVersion;
  const operations: readonly CatalogPrimaryWorkbenchLifecycleOperation[] = [
    "activation",
    "rollback",
    "deprecate",
    "retire",
  ];
  const results = await Promise.allSettled(
    operations.map(async (operation) => ({
      operation,
      impact: await sources.getProviderProfileLifecycleImpact(providerKey, profileVersion, selector, operation),
    })),
  );
  const impacts: CatalogPrimaryWorkbenchLifecycleImpacts = {};
  for (const result of results) {
    if (result.status === "fulfilled") {
      impacts[result.value.operation] = result.value.impact;
    }
  }

  return impacts;
}

async function selectedProviderSourceOptionPages(
  sources: CatalogPrimaryWorkbenchSurfaceSources,
  location: URL,
  baseline: CatalogIntegrationsBaseline,
  routeContext: CatalogPrimaryWorkbenchRouteContext,
): Promise<readonly CatalogPrimaryWorkbenchSourceOptionPageSnapshot[]> {
  const requests = buildCatalogPrimaryWorkbenchSourceOptionRequests({
    requestUrl: location.toString(),
    scopes: baseline.scopes.items,
    profiles: baseline.profileReviews.items,
    routeContext,
    cacheOnly: true,
  });
  // A workbench reload stays cache-only; a per-group or refresh-all intent
  // escalates the matching request(s) to the force-refresh (live) query.
  const refreshIntent = parseCatalogPrimaryWorkbenchSourceOptionIntent(location);
  const requestsToResolve =
    refreshIntent?.queryKind && refreshIntent.action !== "force-refresh-all"
      ? requests.filter((sourceOptionRequest) => sourceOptionRequest.queryKind === refreshIntent.queryKind)
      : requests;

  return Promise.all(
    requestsToResolve.map(async (sourceOptionRequest): Promise<CatalogPrimaryWorkbenchSourceOptionPageSnapshot> => {
      if (
        sourceOptionRequest.parentRequired &&
        sourceOptionRequest.parentScope !== null &&
        !sourceOptionRequest.selectedParentValue
      ) {
        return { request: sourceOptionRequest };
      }

      const forceRefresh =
        catalogPrimaryWorkbenchSourceOptionForcesRefresh(refreshIntent, sourceOptionRequest.queryKind) &&
        !(refreshIntent?.action === "force-refresh-all" && sourceOptionRequest.scope === "product/card");
      const href =
        forceRefresh && sourceOptionRequest.refreshHref
          ? sourceOptionRequest.refreshHref
          : sourceOptionRequest.queryHref;

      try {
        const query = new URL(href, location).searchParams.toString();
        const firstResponse = await withSourceOptionPageTimeout(
          sources.queryIntegrationOptions(query),
          forceRefresh ? SOURCE_OPTION_LIVE_REFRESH_TIMEOUT_MS : SOURCE_OPTION_CACHE_PAGE_TIMEOUT_MS,
        );
        const response = await completeSourceOptionResponse(
          sources,
          location,
          sourceOptionRequest,
          href,
          firstResponse,
        );
        return { request: sourceOptionRequest, response };
      } catch (error) {
        return { request: sourceOptionRequest, error: sourceOptionPageError(error) };
      }
    }),
  );
}

// Guided selectors need the complete provider-neutral option list, while the
// option query exposes bounded cursor pages. Resolve the first page with the
// requested cache/live semantics, then exhaust continuation cursors from that
// same cache snapshot: a force refresh happens once, and continuation pages
// never repeat provider I/O or move refresh timestamps. A list that exceeds the
// page cap, stalls its cursor, changes count or cache between pages, or ends
// with fewer or more options than its total is an error for its group, never a
// complete list.
async function completeSourceOptionResponse(
  sources: CatalogPrimaryWorkbenchSurfaceSources,
  location: URL,
  sourceOptionRequest: CatalogPrimaryWorkbenchSourceOptionPageSnapshot["request"],
  firstHref: string,
  firstResponse: SourceObservationIntegrationOptionResponse,
): Promise<SourceObservationIntegrationOptionResponse> {
  const queryKind = sourceOptionRequest.queryKind;
  assertSourceOptionPage(firstResponse, queryKind);
  if (!firstResponse.page?.hasMore) {
    assertSourceOptionListComplete(firstResponse.total, firstResponse.items.length, queryKind);
    return firstResponse;
  }

  const items = [...firstResponse.items];
  const seenCursors = new Set<string>();
  let continuationPageCount = 0;
  let response = firstResponse;

  while (response.page?.hasMore) {
    if (continuationPageCount >= MAX_SOURCE_OPTION_CONTINUATION_PAGES) {
      throw new CatalogSourceOptionPaginationError(
        sourceOptionRequest.queryKind,
        `the response exceeded ${MAX_SOURCE_OPTION_CONTINUATION_PAGES} continuation pages`,
      );
    }
    const cursor = response.page.nextCursor?.trim();
    if (!cursor || seenCursors.has(cursor)) {
      throw new CatalogSourceOptionPaginationError(sourceOptionRequest.queryKind, "the cursor did not advance");
    }
    seenCursors.add(cursor);

    const continuationResponse = await withSourceOptionPageTimeout(
      sources.queryIntegrationOptions(sourceOptionContinuationQuery(firstHref, location, cursor)),
      SOURCE_OPTION_CACHE_PAGE_TIMEOUT_MS,
    );
    continuationPageCount += 1;
    assertSourceOptionPage(continuationResponse, queryKind);
    assertSourceOptionContinuation(firstResponse, continuationResponse, cursor, queryKind);
    response = continuationResponse;
    items.push(...response.items);
  }
  assertSourceOptionListComplete(firstResponse.total, items.length, queryKind);

  return {
    ...firstResponse,
    items,
    total: firstResponse.total,
    count: items.length,
    page: {
      cursor: firstResponse.page.cursor,
      nextCursor: null,
      limit: Math.max(firstResponse.page.limit, items.length),
      hasMore: false,
    },
  };
}

function sourceOptionContinuationQuery(href: string, location: URL, cursor: string): string {
  const continuation = new URL(href, location);
  continuation.searchParams.set("cursor", cursor);
  continuation.searchParams.set("limit", String(SOURCE_OPTION_CONTINUATION_PAGE_LIMIT));
  continuation.searchParams.set("cacheOnly", "true");
  continuation.searchParams.delete("forceRefresh");
  return continuation.searchParams.toString();
}

// A page's total is the whole list's option count, and its count is the options it carries.
function assertSourceOptionPage(response: SourceObservationIntegrationOptionResponse, queryKind: string): void {
  if (!Number.isSafeInteger(response.total) || response.total < 0) {
    throw new CatalogSourceOptionPaginationError(queryKind, "the option total was not a count");
  }
  if (response.count !== response.items.length) {
    throw new CatalogSourceOptionPaginationError(queryKind, "a page's count did not match its options");
  }
}

function assertSourceOptionListComplete(total: number, collected: number, queryKind: string): void {
  if (collected !== total) {
    throw new CatalogSourceOptionPaginationError(queryKind, `the pages carried ${collected} of ${total} options`);
  }
}

function assertSourceOptionContinuation(
  firstResponse: SourceObservationIntegrationOptionResponse,
  response: SourceObservationIntegrationOptionResponse,
  expectedCursor: string,
  queryKind: string,
): void {
  if (!response.page || response.page.cursor !== expectedCursor) {
    throw new CatalogSourceOptionPaginationError(queryKind, "the continuation page did not match its cursor");
  }
  if (response.total !== firstResponse.total) {
    throw new CatalogSourceOptionPaginationError(queryKind, "the cached option count changed between pages");
  }
  if (firstResponse.cache?.cacheKey && response.cache?.cacheKey !== firstResponse.cache.cacheKey) {
    throw new CatalogSourceOptionPaginationError(queryKind, "the option cache changed between pages");
  }
}

class CatalogSourceOptionPaginationError extends Error {
  readonly code = "catalog_provider_option_pagination_invalid";

  constructor(queryKind: string, reason: string) {
    super(`Provider source option query '${queryKind}' could not load every option because ${reason}.`);
    this.name = "CatalogSourceOptionPaginationError";
  }
}

class CatalogSourceOptionPageTimeoutError extends Error {
  readonly code = "catalog_provider_option_query_timeout";

  constructor(readonly timeoutMs: number) {
    super(
      `Provider source option query did not finish within ${Math.round(
        timeoutMs / 1_000,
      )} seconds, so the importer kept the page usable with degraded source options.`,
    );
    this.name = "CatalogSourceOptionPageTimeoutError";
  }
}

// The diagnostic a source-option page carries when the provider option query fails for a reason
// with no refusal body of its own.
const SOURCE_OPTIONS_UNAVAILABLE = "Provider source options are unavailable.";

function withSourceOptionPageTimeout<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  return new Promise<T>((resolve, reject) => {
    timeout = setTimeout(() => {
      timeout = null;
      reject(new CatalogSourceOptionPageTimeoutError(timeoutMs));
    }, timeoutMs);

    operation.then(
      (value) => {
        if (timeout) {
          clearTimeout(timeout);
        }
        resolve(value);
      },
      (error) => {
        if (timeout) {
          clearTimeout(timeout);
        }
        reject(error);
      },
    );
  });
}

function sourceOptionPageError(error: unknown): CatalogPrimaryWorkbenchSourceOptionPageSnapshot["error"] {
  if (error instanceof CatalogSourceOptionQueryRefusedError) {
    const parsed = sourceOptionRefusalBody(error.body);
    return {
      status: error.status,
      code: parsed.code,
      message: parsed.message,
      rolloutBlocked: error.status === 403 && parsed.code === "catalog_integration_rollout_control_denied",
    };
  }
  if (error instanceof CatalogSourceOptionPageTimeoutError || error instanceof CatalogSourceOptionPaginationError) {
    return {
      status: null,
      code: error.code,
      message: error.message,
      rolloutBlocked: false,
    };
  }

  return {
    status: null,
    code: "catalog_provider_option_query_unavailable",
    message: SOURCE_OPTIONS_UNAVAILABLE,
    rolloutBlocked: false,
  };
}

function sourceOptionRefusalBody(body: unknown): Readonly<{ code: string; message: string }> {
  if (typeof body !== "object" || body === null || !("error" in body)) {
    return {
      code: "catalog_provider_option_query_unavailable",
      message: SOURCE_OPTIONS_UNAVAILABLE,
    };
  }

  const errorBody = (body as Readonly<{ error?: unknown }>).error;
  if (typeof errorBody !== "object" || errorBody === null) {
    return {
      code: "catalog_provider_option_query_unavailable",
      message: String(errorBody ?? SOURCE_OPTIONS_UNAVAILABLE),
    };
  }

  const fields = errorBody as Readonly<Record<string, unknown>>;
  return {
    code:
      typeof fields.code === "string" && fields.code.trim()
        ? fields.code.trim()
        : "catalog_provider_option_query_unavailable",
    message:
      typeof fields.message === "string" && fields.message.trim() ? fields.message.trim() : SOURCE_OPTIONS_UNAVAILABLE,
  };
}
