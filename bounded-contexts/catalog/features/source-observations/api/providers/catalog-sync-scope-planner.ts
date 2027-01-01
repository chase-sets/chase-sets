import { createHash } from "node:crypto";
import { ProviderSendStoppedError } from "./provider-send-admission";
import { t } from "../../ui/localization/translator";
import type { CatalogIntegrationUnitKey } from "../governance/integration-unit";
import type { ProviderAdapterRegistry } from "../provider-adapters/registry";
import type { ProviderUsageEstimate } from "../provider-adapters/provider-adapter";
import type { CatalogProviderIntegrationProfileVersionRecord } from "../provider-integration-profiles";
import type { CatalogIntegrationRolloutControlPolicy } from "../governance/catalog-integration-rollout-controls";
import { unitKeyForCatalogProviderProfileVersion } from "../governance/catalog-integration-impact-analysis";
import type { SourceObservationIntegrationJobScope } from "../runtime";
import { normalizeCatalogScopeProductDomain } from "../../../scope-registry/domain/contract";
import { tcgplayerSetNameUnits } from "../../../operator-session/domain/extension/set-names/contract";
import {
  cardRequestProductLine,
  sealedRequestProductLine,
  setProductsRequestLine,
  type SealedRequestCoordinates,
} from "./tcgplayer/sealed-request-coordinates";

export function catalogSetNamesProductLineId(unitKey: string): number | null {
  return tcgplayerSetNameUnits.find((unit) => unit.unitKey === unitKey)?.productLineId ?? null;
}

export function catalogSetNamesUnitKeyForProductDomain(productDomain: string): string | undefined {
  return tcgplayerSetNameUnits.find(
    (unit) => unit.productLineId !== null && unitMatchesProductDomain(unit.unitKey, productDomain),
  )?.unitKey;
}

const namesSetScope = (kind: CatalogSyncScopeReferenceKind) => kind === "set" || kind === "expansion";

/**
 * Whether a unit asks the extension for one set's products at this scope. A game whose cards the
 * extension names has one unit for both questions: its sets at the product line, its cards at a set.
 */
function requestsSetProducts(unitKey: string, kind: CatalogSyncScopeReferenceKind): boolean {
  return (
    sealedRequestProductLine(unitKey) !== null || (namesSetScope(kind) && cardRequestProductLine(unitKey) !== null)
  );
}

export type CatalogSyncProviderProfileUnit = Readonly<{
  version: CatalogProviderIntegrationProfileVersionRecord;
  unitKey: CatalogIntegrationUnitKey;
}>;

/** The profile units available to the planner, retaining inactive versions only when no active
 * version exists for that unit. */
export function catalogSyncProviderProfileUnits(
  providerProfileVersions: readonly CatalogProviderIntegrationProfileVersionRecord[],
  providerAdapterRegistry?: ProviderAdapterRegistry,
): readonly CatalogSyncProviderProfileUnit[] {
  const candidates = providerProfileVersions
    .filter(
      (version) =>
        version.profile.capabilities.includes("source-observation-import") &&
        (!providerAdapterRegistry ||
          !declaresNoImportPlanning(providerAdapterRegistry, version.providerKey) ||
          catalogSetNamesProductLineId(unitKeyForCatalogProviderProfileVersion(version)) !== null ||
          sealedRequestProductLine(unitKeyForCatalogProviderProfileVersion(version)) !== null),
    )
    .map((version) => ({ version, unitKey: unitKeyForCatalogProviderProfileVersion(version) }));
  const activeUnitKeys = new Set(
    candidates.filter(({ version }) => isActiveProviderProfileVersion(version)).map(({ unitKey }) => unitKey),
  );
  return candidates.filter(
    ({ version, unitKey }) => isActiveProviderProfileVersion(version) || !activeUnitKeys.has(unitKey),
  );
}

export function catalogSyncProviderUnitMatchesScope(
  version: CatalogProviderIntegrationProfileVersionRecord,
  unitKey: CatalogIntegrationUnitKey,
  scope: CatalogSyncScope,
): boolean {
  return unitMatchesCatalogSyncScope(version, unitKey, scope);
}

export function catalogSyncDefaultRequiredProviderUnits(
  candidates: readonly CatalogSyncProviderProfileUnit[],
  selectedUnitKeys: ReadonlySet<string> = new Set(),
  acceptedScopeMappings: readonly CatalogSyncAcceptedScopeMapping[] = [],
): readonly string[] {
  const noEquivalentUnitKeys = new Set(
    acceptedScopeMappings
      .filter((mapping) => mapping.disposition === "no-equivalent")
      .map((mapping) => mapping.unitKey),
  );
  return [
    ...new Set(
      candidates
        .filter(({ version, unitKey }) => selectedUnitKeys.has(unitKey) || isActiveProviderProfileVersion(version))
        .filter(({ version, unitKey }) => !noEquivalentUnitKeys.has(unitKey))
        .filter(({ unitKey }) => catalogSetNamesProductLineId(unitKey) === null)
        .filter(({ version }) => providerParticipationRole(version) === "primary-source-observation")
        .map(({ unitKey }) => unitKey),
    ),
  ];
}

export type CatalogSyncScopeReferenceKind = "product-line" | "series" | "expansion" | "set" | "catalog-item";

// A Catalog sync scope v2 reference points at a canonical Catalog Scope Record
// by id. The reference kind stays as a classification (it decides which provider
// units can serve the scope) but the scope no longer carries any raw provider
// coordinates or names: every provider coordinate is resolved at planning time
// through an accepted Provider Scope Mapping keyed by this `scopeRecordId`.
export type CatalogSyncScopeReference = Readonly<{
  kind: CatalogSyncScopeReferenceKind;
  scopeRecordId: string;
}>;

// A provider's accepted (or auto-accepted) Provider Scope Mapping, resolved for
// a sync scope's canonical scope record. This is the ONLY source of provider
// coordinates during scope planning; the legacy per-submission provider-hint
// escape hatch has been deleted.
export type CatalogSyncAcceptedScopeMapping = Readonly<{
  scopeRecordId: string;
  providerKey: string;
  unitKey: CatalogIntegrationUnitKey;
  productLineId?: string | null;
  seriesId?: string | null;
  setId?: string | null;
  setName?: string | null;
  languageCode?: string | null;
  mappingId: string;
  mappingVersion: string;
  reviewStatus: string;
  disposition?: "no-equivalent" | null;
  dispositionReason?: string | null;
  sealedCoordinates?: SealedRequestCoordinates | null;
}>;

export type CatalogSyncProviderParticipationSelection = Readonly<{
  requiredUnitKeys?: readonly CatalogIntegrationUnitKey[];
  selectedUnitKeys?: readonly CatalogIntegrationUnitKey[];
  excludedUnitKeys?: readonly CatalogIntegrationUnitKey[];
}>;

export type CatalogSyncScope = Readonly<{
  scopeVersion: "catalog-sync-scope-v2";
  productDomain: string;
  productForm?: string | null;
  languageCode?: string | null;
  reference: CatalogSyncScopeReference;
  providerParticipation?: CatalogSyncProviderParticipationSelection | null;
}>;

// Narrows a persisted Provider Scope Mapping read-model row into the planner's
// accepted-mapping input. Structural typing keeps the planner decoupled from the
// provider-scope-mapping read model while both the interactive runtime and the
// scope-sync batch planner feed it the same rows.
export function catalogSyncAcceptedScopeMappingFromRow(row: {
  scope_record_id: string;
  provider_key: string;
  unit_key: string;
  product_line_id: string | null;
  series_id: string | null;
  set_id: string | null;
  set_name: string | null;
  language_coordinates?: unknown;
  mapping_id: string;
  review_status: string;
  updated_at: string;
  disposition?: "no-equivalent" | null;
  disposition_reason?: string | null;
}): CatalogSyncAcceptedScopeMapping {
  return {
    scopeRecordId: row.scope_record_id.trim(),
    providerKey: row.provider_key.trim().toLowerCase(),
    unitKey: row.unit_key.trim(),
    productLineId: normalizeOptionalKey(row.product_line_id),
    seriesId: normalizeOptionalKey(row.series_id),
    setId: normalizeOptionalKey(row.set_id),
    setName: (setProductsRequestLine(row.unit_key) !== null ? row.set_name : row.set_name?.trim()) || null,
    languageCode: readLanguageCode(row.language_coordinates),
    mappingId: row.mapping_id,
    mappingVersion: row.updated_at,
    reviewStatus: row.review_status,
    disposition: row.disposition ?? null,
    dispositionReason: row.disposition_reason ?? null,
  };
}

export type CatalogSyncProviderParticipationBlocker = Readonly<{
  code:
    | "provider-adapter-missing"
    | "provider-adapter-diagnostics"
    | "inactive-profile-unit"
    | "scope-product-domain-mismatch"
    | "scope-product-form-mismatch"
    | "scope-reference-unsupported"
    | "provider-scope-mapping-missing"
    | "sealed-request-coordinates-unavailable"
    | "provider-plan-unavailable"
    | "provider-credential-not-ready"
    | "provider-transport-blocked"
    | "provider-rollout-blocked"
    | "credited-provider-preflight-unavailable"
    | "required-provider-unit-missing";
  severity: "error" | "warning";
  message: string;
  action: string;
}>;

export type CatalogSyncProviderParticipationUnit = Readonly<{
  providerKey: string;
  unitKey: CatalogIntegrationUnitKey;
  profileKey: string;
  profileVersion: string;
  displayName: string;
  role: "primary-source-observation" | "supplemental-marketplace-reference" | "reference-data" | "image-evidence";
  requirement: "required" | "optional";
  eligibility: "eligible" | "ineligible";
  defaultSelected: boolean;
  selected: boolean;
  childExecutionScope: SourceObservationIntegrationJobScope | null;
  // Digest of the profile content that shapes this unit's observations; see
  // catalogProviderProfileContentDigest.
  profileContentDigest?: string;
  planningEvidence?: Readonly<{
    rollout: readonly Readonly<{
      capability: "provider-transport" | "import";
      allowed: boolean;
      controls: readonly Readonly<{ controlId: string; status: string }>[];
    }>[];
    credentials: readonly Readonly<{
      unitKey: string | null;
      requirement: string;
      sourceKind: string;
      state: string;
      importBlocking: boolean;
      diagnosticCode: string | null;
    }>[];
    transport: readonly Readonly<{
      unitKey: string | null;
      code: string;
      severity: string;
      retryAfterSeconds: number | null;
    }>[];
  }>;
  estimate: Readonly<{
    countSource?: ProviderUsageEstimate["countSource"];
    enforcedAdmissionMaximum?: ProviderUsageEstimate["enforcedAdmissionMaximum"];
    targetCount: number | null;
    requestStrategy: ProviderUsageEstimate["requestStrategy"] | null;
    estimatedRequestCount: number | null;
    estimateState: ProviderUsageEstimate["estimateState"] | "not-requested" | "unavailable";
    estimateReason: string | null;
    usageCheckState?: ProviderUsageEstimate["usageCheckState"] | null;
    creditDiagnostic?: string | null;
    degradedDiagnostic?: string | null;
    transportSteps: readonly string[];
  }>;
  blockers: readonly CatalogSyncProviderParticipationBlocker[];
  explanation: string;
}>;

export type CatalogSyncProviderParticipationEstimate = Readonly<{
  totalEstimatedRequestCount: number | null;
  estimateState: "estimated" | "estimate-unavailable";
  estimateReason: string | null;
  creditConsumingProviders: readonly Readonly<{
    providerKey: string;
    displayName: string;
    unitKeys: readonly CatalogIntegrationUnitKey[];
  }>[];
}>;

export type CatalogSyncProviderParticipationPreview = Readonly<{
  previewVersion: "catalog-sync-provider-participation-preview-v1";
  scope: CatalogSyncScope;
  status: "ready" | "degraded" | "blocked";
  startAllowed: boolean;
  units: readonly CatalogSyncProviderParticipationUnit[];
  estimate: CatalogSyncProviderParticipationEstimate;
  blockers: readonly CatalogSyncProviderParticipationBlocker[];
  explanation: string;
}>;

export async function previewCatalogSyncProviderParticipation(input: {
  scope: CatalogSyncScope;
  acceptedScopeMappings: readonly CatalogSyncAcceptedScopeMapping[];
  providerProfileVersions: readonly CatalogProviderIntegrationProfileVersionRecord[];
  providerAdapterRegistry: ProviderAdapterRegistry;
  rolloutControlPolicy?: CatalogIntegrationRolloutControlPolicy;
  includeOperationalGates?: boolean;
  /** Also names, as optional, the unit that asks the paired extension for a mapped set's cards. */
  offerExtensionCards?: boolean;
}): Promise<CatalogSyncProviderParticipationPreview> {
  const scope = normalizeCatalogSyncScope(input.scope);
  // Only mappings resolved for THIS scope record supply provider coordinates.
  const acceptedScopeMappings = input.acceptedScopeMappings.filter(
    (mapping) => mapping.scopeRecordId === scope.reference.scopeRecordId,
  );
  const selectedUnitKeys = new Set(scope.providerParticipation?.selectedUnitKeys ?? []);
  const excludedUnitKeys = new Set(scope.providerParticipation?.excludedUnitKeys ?? []);
  const requiredUnitKeys = new Set(scope.providerParticipation?.requiredUnitKeys ?? []);
  const noEquivalentUnitKeys = new Set(
    acceptedScopeMappings
      .filter((mapping) => mapping.disposition === "no-equivalent")
      .map((mapping) => mapping.unitKey),
  );
  const effectiveRequiredUnitKeys = new Set(
    [...requiredUnitKeys].filter((unitKey) => !noEquivalentUnitKeys.has(unitKey)),
  );
  const restrictToExplicitParticipation = selectedUnitKeys.size > 0 || effectiveRequiredUnitKeys.size > 0;
  // An adapter with no import planning cannot enroll a server import. Qualified
  // SetNames units have a separate browser path and never call the adapter.
  const candidates = catalogSyncProviderProfileUnits(input.providerProfileVersions, input.providerAdapterRegistry);
  // An inactive version is only a blocker when its unit has no active version to plan with.
  const isOffered = (unitKey: string) =>
    input.offerExtensionCards === true &&
    restrictToExplicitParticipation &&
    !selectedUnitKeys.has(unitKey) &&
    !requiredUnitKeys.has(unitKey) &&
    cardRequestProductLine(unitKey) !== null;
  const matchingCandidates = candidates.filter(({ version, unitKey }) => {
    if (excludedUnitKeys.has(unitKey)) {
      return false;
    }
    if (requiredUnitKeys.has(unitKey) || selectedUnitKeys.has(unitKey)) {
      return true;
    }
    if (restrictToExplicitParticipation && !(isOffered(unitKey) && namesSetScope(scope.reference.kind))) {
      return false;
    }
    if (requestsSetProducts(unitKey, scope.reference.kind))
      return (
        namesSetScope(scope.reference.kind) &&
        unitMatchesProductDomain(unitKey, scope.productDomain) &&
        (!scope.productForm || unitMatchesProductForm(unitKey, scope.productForm)) &&
        // A mapping of another language than the page's names no set for it.
        (isOffered(unitKey)
          ? Boolean(
              acceptedMappingFor(acceptedScopeMappings, version.providerKey, unitKey, scope.languageCode)
                ?.sealedCoordinates,
            )
          : acceptedScopeMappings.some((mapping) => mapping.unitKey === unitKey && mapping.sealedCoordinates))
      );
    if (catalogSetNamesProductLineId(unitKey) !== null)
      return scope.reference.kind === "product-line" && unitMatchesProductDomain(unitKey, scope.productDomain);
    return unitMatchesCatalogSyncScope(version, unitKey, scope);
  });

  const requiredDefaults = new Set(effectiveRequiredUnitKeys);
  const plannedUnitKeys = new Set(matchingCandidates.map((candidate) => candidate.unitKey));
  const missingRequiredUnitBlockers: CatalogSyncProviderParticipationBlocker[] = [...effectiveRequiredUnitKeys]
    .filter((unitKey) => !plannedUnitKeys.has(unitKey))
    .map((unitKey) => ({
      code: "required-provider-unit-missing",
      severity: "error",
      message: t("catalog.features.sourceObservations.api.catalogSyncScopePlanner.requiredUnitMissing", {
        unitKey,
      }),
      action: "Activate the provider profile unit or remove it from the required provider selection.",
    }));
  if (requiredDefaults.size === 0) {
    for (const candidate of matchingCandidates) {
      if (isOffered(candidate.unitKey)) continue;
      if (!selectedUnitKeys.has(candidate.unitKey) && !isActiveProviderProfileVersion(candidate.version)) {
        continue;
      }
      const defaults = catalogSyncDefaultRequiredProviderUnits([candidate], selectedUnitKeys, acceptedScopeMappings);
      for (const unitKey of defaults) requiredDefaults.add(unitKey);
    }
  }

  const units = await Promise.all(
    matchingCandidates.map(({ version, unitKey }) =>
      planProviderUnit({
        scope,
        version,
        unitKey,
        mapping: acceptedMappingFor(acceptedScopeMappings, version.providerKey, unitKey, scope.languageCode),
        registry: input.providerAdapterRegistry,
        rolloutControlPolicy: input.rolloutControlPolicy,
        includeOperationalGates: input.includeOperationalGates ?? false,
        required: requiredDefaults.has(unitKey),
        explicitlySelected: selectedUnitKeys.has(unitKey),
      }),
    ),
  );
  const blockers = units.flatMap((unit) =>
    unit.requirement === "required" ? unit.blockers.filter((blocker) => blocker.severity === "error") : [],
  );
  const allBlockers = [...missingRequiredUnitBlockers, ...blockers];
  const hasIneligibleOptional = units.some(
    (unit) => unit.requirement === "optional" && unit.eligibility === "ineligible",
  );
  const status = allBlockers.length > 0 ? "blocked" : hasIneligibleOptional ? "degraded" : "ready";
  const estimate = aggregateCatalogSyncProviderParticipationEstimate(units);

  return {
    previewVersion: "catalog-sync-provider-participation-preview-v1",
    scope,
    status,
    startAllowed: status !== "blocked",
    units,
    estimate,
    blockers: allBlockers,
    explanation:
      status === "blocked"
        ? "Required provider units must be eligible before this Catalog sync can start."
        : status === "degraded"
          ? "The required provider units are eligible, but at least one selected optional unit cannot participate."
          : "Eligible provider units are ready to pull Source Observations for this Catalog scope.",
  };
}

export function aggregateCatalogSyncProviderParticipationEstimate(
  units: readonly CatalogSyncProviderParticipationUnit[],
  selectedUnitKeys?: ReadonlySet<string>,
): CatalogSyncProviderParticipationEstimate {
  const selectedEligibleUnits = units.filter(
    (unit) =>
      unit.eligibility === "eligible" && unit.selected && (!selectedUnitKeys || selectedUnitKeys.has(unit.unitKey)),
  );
  const estimates = selectedEligibleUnits.map((unit) => unit.estimate);
  const unavailableEstimate = estimates.find((estimate) => estimate.estimatedRequestCount === null);
  const creditConsumingProviders = creditConsumingProviderSummaries(selectedEligibleUnits);

  return {
    totalEstimatedRequestCount: unavailableEstimate
      ? null
      : estimates.reduce((total, estimate) => total + (estimate.estimatedRequestCount ?? 0), 0),
    estimateState: unavailableEstimate ? "estimate-unavailable" : "estimated",
    estimateReason: unavailableEstimate?.estimateReason ?? null,
    creditConsumingProviders,
  };
}

export function catalogSyncProviderConsumesCredits(providerKey: string): boolean {
  return providerKey.toLowerCase() === "scrydex";
}

/** Whether a settled unit can be asked again at no cost: Catalog calls the provider itself and spends no credits. */
export function catalogSyncUnitIsFreeToRepeat(
  unit: Readonly<{
    providerKey: string;
    childExecutionScope: Pick<SourceObservationIntegrationJobScope, "execution"> | null;
  }>,
): boolean {
  return (
    unit.childExecutionScope !== null &&
    !unit.childExecutionScope.execution &&
    !catalogSyncProviderConsumesCredits(unit.providerKey)
  );
}

// A profile can be corrected in place without a profileVersion bump, so the
// version alone does not say what a settled import produced. This digest
// covers the profile content that shapes observations and promotion, and
// leaves out lifecycle, status, display names, fixtures and authoring
// metadata, which do not change what an import writes.
export function catalogProviderProfileContentDigest(version: CatalogProviderIntegrationProfileVersionRecord): string {
  const { status: _status, displayName: _displayName, ...profile } = version.profile;
  const mapping = version.executableMappingContract;
  return createHash("sha256")
    .update(
      canonicalJson({
        profile,
        executableMapping: mapping
          ? {
              connector: mapping.connector,
              sourceObservation: mapping.sourceObservation,
              normalizedObservation: mapping.normalizedObservation,
              externalReferences: mapping.externalReferences,
              referenceHierarchy: mapping.referenceHierarchy,
              aliasCandidates: mapping.aliasCandidates,
              duplicatePrevention: mapping.duplicatePrevention,
              promotionCommandPlan: mapping.promotionCommandPlan,
            }
          : null,
      }),
    )
    .digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function creditConsumingProviderSummaries(
  units: readonly CatalogSyncProviderParticipationUnit[],
): CatalogSyncProviderParticipationEstimate["creditConsumingProviders"] {
  const summaries = new Map<
    string,
    { providerKey: string; displayName: string; unitKeys: CatalogIntegrationUnitKey[] }
  >();
  for (const unit of units) {
    if (!catalogSyncProviderConsumesCredits(unit.providerKey)) {
      continue;
    }
    const summary = summaries.get(unit.providerKey) ?? {
      providerKey: unit.providerKey,
      displayName: unit.displayName,
      unitKeys: [],
    };
    summary.unitKeys.push(unit.unitKey);
    summaries.set(unit.providerKey, summary);
  }
  return [...summaries.values()];
}

export function normalizeCatalogSyncScope(scope: CatalogSyncScope): CatalogSyncScope {
  return {
    ...scope,
    productDomain: normalizeRequiredKey(scope.productDomain, "Catalog sync scope productDomain is required."),
    productForm: normalizeOptionalKey(scope.productForm),
    languageCode: normalizeOptionalKey(scope.languageCode),
    reference: {
      kind: scope.reference.kind,
      scopeRecordId: normalizeRequiredKey(
        scope.reference.scopeRecordId,
        "Catalog sync scope reference.scopeRecordId is required.",
        { preserveCase: true },
      ),
    },
    providerParticipation: scope.providerParticipation
      ? {
          requiredUnitKeys: normalizeUnitKeys(scope.providerParticipation.requiredUnitKeys),
          selectedUnitKeys: normalizeUnitKeys(scope.providerParticipation.selectedUnitKeys),
          excludedUnitKeys: normalizeUnitKeys(scope.providerParticipation.excludedUnitKeys),
        }
      : null,
  };
}

async function planProviderUnit(input: {
  scope: CatalogSyncScope;
  version: CatalogProviderIntegrationProfileVersionRecord;
  unitKey: CatalogIntegrationUnitKey;
  mapping: CatalogSyncAcceptedScopeMapping | null;
  registry: ProviderAdapterRegistry;
  rolloutControlPolicy?: CatalogIntegrationRolloutControlPolicy;
  includeOperationalGates: boolean;
  required: boolean;
  explicitlySelected: boolean;
}): Promise<CatalogSyncProviderParticipationUnit> {
  const coordinates = input.mapping?.sealedCoordinates;
  // Without the set's own marketplace id its cards cannot be asked for, so the unit refreshes the set names that hold it.
  const cards =
    Boolean(coordinates) && namesSetScope(input.scope.reference.kind) && cardRequestProductLine(input.unitKey) !== null;
  const sealed = cards || sealedRequestProductLine(input.unitKey) !== null;
  const productLineId = sealed ? null : catalogSetNamesProductLineId(input.unitKey);
  const blockers = catalogSyncProfileEligibilityBlockers(
    input.version,
    input.unitKey,
    input.scope,
    input.mapping,
    productLineId !== null,
    sealed,
  );
  const noEquivalent = input.mapping?.disposition === "no-equivalent";
  if (noEquivalent) {
    blockers.length = 0;
  }
  if (!noEquivalent && sealed && !coordinates) {
    blockers.push({
      code: "sealed-request-coordinates-unavailable",
      severity: "error",
      message: t("catalog.features.sourceObservations.api.catalogSyncScopePlanner.sealedCoordinatesUnavailable"),
      action: "Refresh set names and review the accepted sealed Provider Scope Mapping.",
    });
  }
  if (
    !noEquivalent &&
    productLineId !== null &&
    input.mapping?.productLineId &&
    input.mapping.productLineId !== String(productLineId)
  ) {
    blockers.push({
      code: "provider-plan-unavailable",
      severity: "error",
      message: t("catalog.features.sourceObservations.api.catalogSyncScopePlanner.setNamesProductLineMismatch"),
      action: "Review the accepted Provider Scope Mapping before refreshing set names.",
    });
  }
  const adapter = input.registry.get(input.version.providerKey);
  const rolloutEvidence: Array<
    NonNullable<CatalogSyncProviderParticipationUnit["planningEvidence"]>["rollout"][number]
  > = [];
  for (const capability of !noEquivalent && input.includeOperationalGates
    ? (["provider-transport", "import"] as const)
    : []) {
    const decision = input.rolloutControlPolicy?.decide({
      capability,
      providerKey: input.version.providerKey,
      profileKey: input.version.profileKey,
      profileVersion: input.version.profileVersion,
      profileLifecycle: input.version.lifecycle,
      unitKey: input.unitKey,
    });
    rolloutEvidence.push({
      capability,
      allowed: decision?.allowed ?? true,
      controls: (decision?.controls ?? []).map((control) => ({
        controlId: control.controlId,
        status: control.status,
      })),
    });
    if (decision && !decision.allowed) {
      blockers.push({
        code: "provider-rollout-blocked",
        severity: "error",
        message: decision.message ?? "Provider rollout controls block this unit.",
        action: "Open the provider rollout gate before confirming this sync.",
      });
    }
  }
  let readinessEvidence: Awaited<ReturnType<typeof appendProviderReadinessBlockers>> = {
    credentials: [],
    transport: [],
  };
  if (!noEquivalent && productLineId === null && !sealed && !adapter) {
    blockers.push({
      code: "provider-adapter-missing",
      severity: "error",
      message: t("catalog.features.sourceObservations.api.catalogSyncScopePlanner.providerAdapterMissing", {
        providerKey: input.version.providerKey,
      }),
      action: "Register and configure this provider adapter before selecting the unit.",
    });
  } else if (!noEquivalent && productLineId === null && !sealed && adapter && input.includeOperationalGates) {
    readinessEvidence = await appendProviderReadinessBlockers(adapter, input.unitKey, blockers);
  }

  const childExecutionScope =
    !noEquivalent && blockers.length === 0
      ? productLineId === null
        ? sealed && coordinates
          ? {
              ...childScopeForProviderUnit(input.scope, input.version, input.unitKey, input.mapping),
              execution: "extension-sealed-products" as const,
              productLineId: String(coordinates.productLineId),
              setId: String(coordinates.setNameId),
              setName: coordinates.searchName,
              language: "en",
            }
          : childScopeForProviderUnit(input.scope, input.version, input.unitKey, input.mapping)
        : {
            execution: "extension-set-names" as const,
            provider: input.version.providerKey,
            profileKey: input.version.profileKey,
            ingestionUnitKey: input.unitKey,
            productLineId: String(productLineId),
            planningFingerprint: `profile:${input.version.profileVersion}`,
          }
      : null;
  const selected = noEquivalent ? false : input.explicitlySelected || input.required || blockers.length === 0;
  const estimate =
    childExecutionScope && productLineId !== null
      ? {
          targetCount: 1,
          requestStrategy: null,
          estimatedRequestCount: 1,
          estimateState: "estimated" as const,
          estimateReason: null,
          transportSteps: [],
        }
      : childExecutionScope && !sealed && adapter
        ? await planEstimate(adapter, input.unitKey, childExecutionScope, blockers)
        : null;
  const eligibility = catalogSyncProviderEligibility(blockers);
  // A card request only names marketplace products for Items another provider supplies.
  const participationRole = cards ? "supplemental-marketplace-reference" : providerParticipationRole(input.version);

  return {
    providerKey: input.version.providerKey,
    unitKey: input.unitKey,
    profileKey: input.version.profileKey,
    profileVersion: input.version.profileVersion,
    displayName:
      productLineId === null
        ? input.version.profile.displayName
        : t("catalog.features.sourceObservations.api.catalogSyncScopePlanner.setNamesDisplayName"),
    role: productLineId === null ? participationRole : "reference-data",
    requirement: noEquivalent ? "optional" : input.required ? "required" : "optional",
    eligibility,
    defaultSelected: noEquivalent ? false : eligibility === "eligible",
    selected,
    childExecutionScope,
    ...(childExecutionScope ? { profileContentDigest: catalogProviderProfileContentDigest(input.version) } : {}),
    planningEvidence: { rollout: rolloutEvidence, ...readinessEvidence },
    estimate: estimate ?? {
      targetCount: null,
      requestStrategy: null,
      estimatedRequestCount: null,
      estimateState: "not-requested",
      estimateReason: null,
      usageCheckState: null,
      creditDiagnostic: null,
      degradedDiagnostic: null,
      transportSteps: [],
    },
    blockers,
    explanation: noEquivalent
      ? t("catalog.features.sourceObservations.api.catalogSyncScopePlanner.providerScopeMappingNoEquivalent", {
          reason: input.mapping?.dispositionReason ?? "No equivalent scope exists.",
        })
      : unitExplanation(input.version, participationRole, input.required, eligibility, blockers),
  };
}

async function planEstimate(
  adapter: NonNullable<ReturnType<ProviderAdapterRegistry["get"]>>,
  unitKey: CatalogIntegrationUnitKey,
  childScope: SourceObservationIntegrationJobScope,
  blockers: CatalogSyncProviderParticipationBlocker[],
): Promise<CatalogSyncProviderParticipationUnit["estimate"] | null> {
  try {
    const plan = await adapter.planImport({
      unitKey,
      scopeKey: providerImportScopeKey(childScope),
      values: providerImportScopeValues(childScope),
    });
    return {
      targetCount: plan.estimatedPayloads ?? null,
      requestStrategy: plan.usageEstimate?.requestStrategy ?? null,
      estimatedRequestCount: plan.usageEstimate?.estimatedRequestCount ?? null,
      countSource: plan.usageEstimate?.countSource ?? null,
      enforcedAdmissionMaximum: plan.usageEstimate?.enforcedAdmissionMaximum ?? null,
      estimateState: plan.usageEstimate?.estimateState ?? "unavailable",
      estimateReason: plan.usageEstimate?.estimateReason ?? null,
      usageCheckState: plan.usageEstimate?.usageCheckState ?? null,
      creditDiagnostic: plan.usageEstimate?.creditDiagnostic ?? null,
      degradedDiagnostic: plan.usageEstimate?.degradedDiagnostic ?? null,
      transportSteps: plan.transportSteps,
    };
  } catch (error) {
    if (error instanceof ProviderSendStoppedError) throw error;
    blockers.push({
      code: "provider-plan-unavailable",
      severity: "error",
      message: error instanceof Error ? error.message : "Provider import plan could not be built.",
      action: "Complete the provider source-scope inputs or deselect this provider unit.",
    });
    return null;
  }
}

async function appendProviderReadinessBlockers(
  adapter: NonNullable<ReturnType<ProviderAdapterRegistry["get"]>>,
  unitKey: CatalogIntegrationUnitKey,
  blockers: CatalogSyncProviderParticipationBlocker[],
): Promise<Pick<NonNullable<CatalogSyncProviderParticipationUnit["planningEvidence"]>, "credentials" | "transport">> {
  const credentials: Array<
    NonNullable<CatalogSyncProviderParticipationUnit["planningEvidence"]>["credentials"][number]
  > = [];
  const transport: Array<NonNullable<CatalogSyncProviderParticipationUnit["planningEvidence"]>["transport"][number]> =
    [];
  try {
    const readiness = await adapter.getCredentialReadiness();
    for (const item of readiness.filter((candidate) => !candidate.unitKey || candidate.unitKey === unitKey)) {
      credentials.push({
        unitKey: item.unitKey ?? null,
        requirement: item.requirement,
        sourceKind: item.sourceKind,
        state: item.state,
        importBlocking: item.importBlocking,
        diagnosticCode: item.diagnosticCode,
      });
      if (item.importBlocking) {
        blockers.push({
          code: "provider-credential-not-ready",
          severity: "error",
          message: item.message,
          action: "Restore provider credential readiness before confirming this sync.",
        });
      }
    }
  } catch (error) {
    if (error instanceof ProviderSendStoppedError) throw error;
    credentials.push({
      unitKey,
      requirement: "unknown",
      sourceKind: "unknown",
      state: "unknown",
      importBlocking: true,
      diagnosticCode: "credential-readiness-unavailable",
    });
    blockers.push({
      code: "provider-credential-not-ready",
      severity: "error",
      message: t("catalog.features.sourceObservations.api.catalogSyncScopePlanner.credentialReadinessUnavailable"),
      action: "Restore provider credential readiness evidence before confirming this sync.",
    });
  }

  try {
    const diagnostics = await adapter.getTransportDiagnostics();
    for (const diagnostic of diagnostics.filter((candidate) => !candidate.unitKey || candidate.unitKey === unitKey)) {
      transport.push({
        unitKey: diagnostic.unitKey ?? null,
        code: diagnostic.code,
        severity: diagnostic.severity,
        retryAfterSeconds: diagnostic.retryAfterSeconds ?? null,
      });
      if (diagnostic.severity !== "error") continue;
      blockers.push({
        code: "provider-transport-blocked",
        severity: "error",
        message: diagnostic.message,
        action: "Clear the provider transport blocker before confirming this sync.",
      });
    }
  } catch (error) {
    if (error instanceof ProviderSendStoppedError) throw error;
    transport.push({
      unitKey,
      code: "transport-diagnostics-unavailable",
      severity: "error",
      retryAfterSeconds: null,
    });
    blockers.push({
      code: "provider-transport-blocked",
      severity: "error",
      message: t("catalog.features.sourceObservations.api.catalogSyncScopePlanner.transportDiagnosticsUnavailable"),
      action: "Restore provider transport evidence before confirming this sync.",
    });
  }
  return { credentials, transport };
}

function isActiveProviderProfileVersion(version: CatalogProviderIntegrationProfileVersionRecord): boolean {
  return version.active && version.lifecycle === "active" && version.profile.status === "active";
}

// No registered adapter means no declaration; its server units fail closed as
// provider-adapter-missing instead of silently disappearing from the preview.
function declaresNoImportPlanning(registry: ProviderAdapterRegistry, providerKey: string): boolean {
  return registry.get(providerKey)?.capabilities.supportsImportPlanning === false;
}

export function catalogSyncProviderEligibility(
  blockers: readonly Pick<CatalogSyncProviderParticipationBlocker, "severity">[],
): CatalogSyncProviderParticipationUnit["eligibility"] {
  return blockers.some((blocker) => blocker.severity === "error") ? "ineligible" : "eligible";
}

export function catalogSyncProfileEligibilityBlockers(
  version: CatalogProviderIntegrationProfileVersionRecord,
  unitKey: CatalogIntegrationUnitKey,
  scope: CatalogSyncScope,
  mapping: CatalogSyncAcceptedScopeMapping | null,
  browserSetNames = false,
  browserSealed = false,
): CatalogSyncProviderParticipationBlocker[] {
  const blockers: CatalogSyncProviderParticipationBlocker[] = [];
  if (!isActiveProviderProfileVersion(version)) {
    blockers.push({
      code: "inactive-profile-unit",
      severity: "error",
      message: t("catalog.features.sourceObservations.api.catalogSyncScopePlanner.inactiveProfileUnit", {
        unitKey,
      }),
      action: "Activate a provider profile unit for this scope or leave it unselected.",
    });
  }
  if (!unitMatchesProductDomain(unitKey, scope.productDomain)) {
    blockers.push({
      code: "scope-product-domain-mismatch",
      severity: "error",
      message: t("catalog.features.sourceObservations.api.catalogSyncScopePlanner.productDomainMismatch", {
        unitKey,
        productDomain: scope.productDomain,
      }),
      action: "Select a provider unit for the same Catalog product domain.",
    });
  }
  if (browserSetNames) return blockers;
  if (scope.productForm && !unitMatchesProductForm(unitKey, scope.productForm)) {
    blockers.push({
      code: "scope-product-form-mismatch",
      severity: "error",
      message: t("catalog.features.sourceObservations.api.catalogSyncScopePlanner.productFormMismatch", {
        unitKey,
        productForm: scope.productForm,
      }),
      action: "Select a provider unit with the same Catalog product form.",
    });
  }
  if (
    !(browserSealed ? namesSetScope(scope.reference.kind) : unitSupportsReferenceScope(version, scope.reference.kind))
  ) {
    blockers.push({
      code: "scope-reference-unsupported",
      severity: "error",
      message: t("catalog.features.sourceObservations.api.catalogSyncScopePlanner.referenceUnsupported", {
        unitKey,
        referenceKind: scope.reference.kind,
      }),
      action: "Select a provider unit that supports Expansion or Set source scopes.",
    });
  }
  // Provider coordinates come only from an accepted Provider Scope Mapping. A
  // missing mapping — or one that does not yet supply a coordinate this provider
  // unit requires — is an actionable blocker that points the operator at the
  // unmapped-scope inbox instead of asking them to hand-enter provider values.
  if (browserSealed) return blockers;
  const childScope = childScopeForProviderUnit(scope, version, unitKey, mapping);
  for (const coordinate of requiredProviderScopeCoordinates(version)) {
    if (childScope[coordinate.field]) {
      continue;
    }
    blockers.push({
      code: "provider-scope-mapping-missing",
      severity: "error",
      message: t("catalog.features.sourceObservations.api.catalogSyncScopePlanner.providerScopeMappingMissing", {
        unitKey,
        coordinate: coordinate.label,
      }),
      action: "Resolve this scope in the unmapped-scope inbox before selecting this provider unit.",
    });
  }

  return blockers;
}

// The provider coordinate an accepted mapping MUST supply for a unit to plan a
// child execution scope, derived purely from the provider profile's supported
// scope granularities (never from a provider-key branch). Set-name and
// product-line/category are TCGplayer-shaped catalog coordinates; a bare
// expansion granularity resolves through the mapping's set id.
function requiredProviderScopeCoordinates(
  version: CatalogProviderIntegrationProfileVersionRecord,
): readonly Readonly<{ field: "setName" | "productLineId" | "setId"; label: string }>[] {
  const supported = version.profile.supportedScopes;
  const coordinates: Array<Readonly<{ field: "setName" | "productLineId" | "setId"; label: string }>> = [];
  if (supported.includes("set-name")) {
    coordinates.push({ field: "setName", label: "set-name" });
  }
  if (supported.includes("product-line/category")) {
    coordinates.push({ field: "productLineId", label: "product-line/category" });
  }
  if (supported.includes("expansion") && !supported.includes("set-name")) {
    coordinates.push({ field: "setId", label: "expansion" });
  }
  return coordinates;
}

// Translates the resolved accepted Provider Scope Mapping into the provider's
// transport-scoped child execution scope. Every coordinate comes from the
// mapping — there is deliberately NO fallback to the scope's reference id or
// name, so an unmapped scope can never silently plan against a raw canonical
// name (enforced by the scope-first boundary guard).
function childScopeForProviderUnit(
  scope: CatalogSyncScope,
  version: CatalogProviderIntegrationProfileVersionRecord,
  unitKey: CatalogIntegrationUnitKey,
  mapping: CatalogSyncAcceptedScopeMapping | null,
): SourceObservationIntegrationJobScope {
  const supportsSetName = version.profile.supportedScopes.includes("set-name");

  return {
    provider: version.providerKey,
    profileKey: version.profileKey,
    ingestionUnitKey: unitKey,
    language: scope.languageCode ?? normalizeOptionalKey(mapping?.languageCode) ?? undefined,
    productLineId: mapping?.productLineId ?? undefined,
    seriesId: mapping?.seriesId ?? undefined,
    setId: mapping?.setId ?? undefined,
    setName: supportsSetName ? (mapping?.setName ?? undefined) : undefined,
    productId: undefined,
    planningFingerprint: mapping
      ? [`profile:${version.profileVersion}`, `mapping:${mapping.mappingId}:${mapping.mappingVersion}`].join("|")
      : undefined,
  };
}

function unitMatchesCatalogSyncScope(
  version: CatalogProviderIntegrationProfileVersionRecord,
  unitKey: CatalogIntegrationUnitKey,
  scope: CatalogSyncScope,
): boolean {
  return (
    unitMatchesProductDomain(unitKey, scope.productDomain) &&
    (!scope.productForm || unitMatchesProductForm(unitKey, scope.productForm)) &&
    unitSupportsReferenceScope(version, scope.reference.kind)
  );
}

function providerParticipationRole(
  version: CatalogProviderIntegrationProfileVersionRecord,
): CatalogSyncProviderParticipationUnit["role"] {
  if (version.profile.capabilities.includes("catalog-item-promotion")) {
    return "primary-source-observation";
  }
  if (version.profile.capabilities.includes("reference-data-promotion")) {
    return "reference-data";
  }
  if (version.profileKey.includes("image")) {
    return "image-evidence";
  }
  return "supplemental-marketplace-reference";
}

function unitExplanation(
  version: CatalogProviderIntegrationProfileVersionRecord,
  role: CatalogSyncProviderParticipationUnit["role"],
  required: boolean,
  eligibility: CatalogSyncProviderParticipationUnit["eligibility"],
  blockers: readonly CatalogSyncProviderParticipationBlocker[],
): string {
  if (eligibility === "eligible") {
    return `${version.profile.displayName} can participate as a ${role.replaceAll("-", " ")} unit.`;
  }
  const impact = required ? "blocks this Catalog sync" : "will be skipped unless the operator fixes it";
  return `${version.profile.displayName} is ineligible and ${impact}: ${blockers[0]?.message ?? "No reason was reported."}`;
}

function unitSupportsReferenceScope(
  version: CatalogProviderIntegrationProfileVersionRecord,
  referenceKind: CatalogSyncScopeReferenceKind,
): boolean {
  if (referenceKind === "expansion" || referenceKind === "set") {
    return (
      version.profile.supportedScopes.includes("expansion") || version.profile.supportedScopes.includes("set-name")
    );
  }
  if (referenceKind === "series") {
    return version.profile.supportedScopes.includes("series");
  }
  if (referenceKind === "product-line") {
    return version.profile.supportedScopes.includes("product-line/category");
  }
  return (
    version.profile.supportedScopes.includes("product/card") || version.profile.supportedScopes.includes("product")
  );
}

function providerImportScopeKey(scope: SourceObservationIntegrationJobScope): string {
  if (scope.productId) {
    return "product";
  }
  if (scope.setName) {
    return "set-name";
  }
  if (scope.setId) {
    return "expansion";
  }
  if (scope.seriesId) {
    return "series";
  }
  return "catalog-sync-scope";
}

function providerImportScopeValues(scope: SourceObservationIntegrationJobScope): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries({
      provider: scope.provider,
      profileKey: scope.profileKey,
      ingestionUnitKey: scope.ingestionUnitKey,
      language: scope.language,
      seriesId: scope.seriesId,
      setId: scope.setId,
      productLineId: scope.productLineId,
      setName: scope.setName,
      productId: scope.productId,
    }).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim().length > 0),
  );
}

// Resolves the accepted mapping that supplies a provider unit's coordinates.
// An exact (providerKey, unitKey) match wins; a provider-wide mapping (one with
// no unit-specific coordinates) serves as the fallback for every unit of that
// provider.
function acceptedMappingFor(
  mappings: readonly CatalogSyncAcceptedScopeMapping[],
  providerKey: string,
  unitKey: CatalogIntegrationUnitKey,
  scopeLanguageCode: string | null | undefined,
): CatalogSyncAcceptedScopeMapping | null {
  const providerMappings = mappings.filter((mapping) => mapping.providerKey === providerKey);
  const mapping =
    providerMappings.find((mapping) => mapping.unitKey === unitKey) ??
    providerMappings.find((mapping) => !mapping.unitKey) ??
    null;
  const mappingLanguageCode = normalizeOptionalKey(mapping?.languageCode);
  if (!mapping || !scopeLanguageCode || !mappingLanguageCode || mappingLanguageCode === scopeLanguageCode) {
    return mapping;
  }
  return { ...mapping, productLineId: null, seriesId: null, setId: null, setName: null, sealedCoordinates: null };
}

function unitMatchesProductDomain(unitKey: CatalogIntegrationUnitKey, productDomain: string): boolean {
  const canonicalScopeDomain = normalizeCatalogScopeProductDomain(productDomain);
  const canonicalUnitDomain = normalizeCatalogScopeProductDomain(unitKey.split(":")[1]);
  return canonicalScopeDomain !== null && canonicalUnitDomain !== null && canonicalUnitDomain === canonicalScopeDomain;
}

function unitMatchesProductForm(unitKey: CatalogIntegrationUnitKey, productForm: string): boolean {
  return unitKey.split(":")[2] === productForm;
}

function normalizeUnitKeys(
  unitKeys: readonly CatalogIntegrationUnitKey[] | undefined,
): readonly CatalogIntegrationUnitKey[] {
  return [...new Set((unitKeys ?? []).map((unitKey) => unitKey.trim()).filter(Boolean))];
}

function normalizeRequiredKey(
  value: string,
  message: string,
  options: Readonly<{ preserveCase?: boolean }> = {},
): string {
  const trimmed = value?.trim() ?? "";
  const normalized = options.preserveCase ? trimmed : trimmed.toLowerCase();
  if (!normalized) {
    throw new Error(message);
  }
  return normalized;
}

function normalizeOptionalKey(value: string | null | undefined): string | null {
  const normalized = value?.trim();
  return normalized ? normalized : null;
}

function readLanguageCode(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const languageCode = (value as { languageCode?: unknown }).languageCode;
  return typeof languageCode === "string" && languageCode.trim() ? languageCode.trim().toLowerCase() : null;
}
