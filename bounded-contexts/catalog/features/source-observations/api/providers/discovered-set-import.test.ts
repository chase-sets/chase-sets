import { toJsonValue } from "@chase-sets/primitives/json";
import { describe, expect, it, vi } from "vitest";

import type { CatalogItemServices } from "../../../catalog-items/api/runtime";
import {
  listProviderScopeDiscoveryTargets,
  type ProviderScopeDiscoveryTarget,
} from "../../../provider-scope-discovery/api/discovery-targets";
import {
  classifyProviderScopeDiscoveryTarget,
  providerScopeMappingCoordinates,
} from "../../../provider-scope-discovery/api/scope-observation-matcher";
import { buildProviderScopeMappingCandidate } from "../../../provider-scope-mapping/domain/mapping";
import type { ProviderScopeMappingRow } from "../../../provider-scope-mapping/read-model/queries";
import type { SourceObservationListRow } from "../../read-model/queries";
import { unitKeyForCatalogProviderProfileVersion } from "../governance/catalog-integration-impact-analysis";
import { buildCatalogMergeCandidatesFromObservations } from "../promotion/catalog-merge-candidate-matcher";
import { requireCatalogProviderSourceObservation } from "../promotion/provider-source-observation-normalizer";
import type { ProviderAdapter, ProviderPayloadEnvelope } from "../provider-adapters/provider-adapter";
import { ProviderAdapterRegistry } from "../provider-adapters/registry";
import {
  catalogProviderIntegrationProfileVersions,
  type CatalogProviderIntegrationProfileVersionRecord,
} from "../provider-integration-profiles";
import { createIntegrationJobClaimHandoffHarness } from "../seeding/runtime-test-harness";
import { requireSourceObservationMappingContract } from "../source-observation-promotion-execution";
import { createSourceObservationProviderImportRuntime } from "../source-observation-provider-import-runtime";
import {
  catalogSyncAcceptedScopeMappingFromRow,
  previewCatalogSyncProviderParticipation,
} from "./catalog-sync-scope-planner";
import { createLorcanajsonValidationProviderAdapter } from "./lorcanajson/adapter";
import { createLorcastProviderAdapter, createLorcastValidationProviderAdapter } from "./lorcast/adapter";
import { createMtgjsonValidationProviderAdapter } from "./mtgjson/adapter";
import { createScryfallValidationProviderAdapter } from "./scryfall/adapter";
import { createScrydexOnePieceProviderAdapter } from "./scrydex/adapter";
import { createYgojsonValidationProviderAdapter, YGOJSON_YUGIOH_SET_REFERENCE_DATA_UNIT_KEY } from "./ygojson/adapter";
import { createYgoprodeckValidationProviderAdapter } from "./ygoprodeck/adapter";

const scopeRecordId = "scope_synthetic_discovered_set";
const observedAt = "2026-12-28T00:00:00.000Z";

const fixtureAdapters: Readonly<Record<string, () => ProviderAdapter>> = {
  lorcanajson: createLorcanajsonValidationProviderAdapter,
  lorcast: createLorcastValidationProviderAdapter,
  mtgjson: createMtgjsonValidationProviderAdapter,
  scryfall: createScryfallValidationProviderAdapter,
  ygojson: createYgojsonValidationProviderAdapter,
  ygoprodeck: createYgoprodeckValidationProviderAdapter,
};

type DiscoveredUnit = Readonly<{
  providerKey: string;
  unitKey: string;
  target: ProviderScopeDiscoveryTarget;
  version: CatalogProviderIntegrationProfileVersionRecord;
}>;

const discoveredUnits: readonly DiscoveredUnit[] = catalogProviderIntegrationProfileVersions.flatMap((version) =>
  listProviderScopeDiscoveryTargets([version], classifyProviderScopeDiscoveryTarget)
    .filter((target) => target.providerScope === "set-name")
    .map((target) => ({
      providerKey: version.providerKey,
      unitKey: unitKeyForCatalogProviderProfileVersion(version),
      target,
      version,
    })),
);
const unitsOf = (providerKeys: readonly string[]) =>
  discoveredUnits.filter((unit) => providerKeys.includes(unit.providerKey));

// Discovery stores a listed set in the mapping's set name, whatever the provider lists sets by. These tests
// take that stored value through planning and the import, so the two sides cannot drift apart.
describe("importing a set whose provider source was found by discovery", () => {
  it("covers every provider whose sets discovery stores by set name", () => {
    expect([...new Set(discoveredUnits.map((unit) => unit.providerKey))].sort()).toEqual(
      [...Object.keys(fixtureAdapters), "scrydex"].sort(),
    );
  });

  it.each(unitsOf(Object.keys(fixtureAdapters)))("plans, fetches and matches $unitKey", async (unit) => {
    const adapter = fixtureAdapters[unit.providerKey]!();
    const {
      items: [option],
    } = await adapter.listOptions({ unitKey: unit.unitKey, optionKind: unit.target.queryKind });
    const mapping = discoveredMapping(unit, option!.value, option!.label);
    expect(mapping).toMatchObject({ set_id: null, set_name: option!.value });

    const { preview, plan } = await previewAndPlan(unit, adapter, mapping);
    expect(preview).toMatchObject({ status: "ready", startAllowed: true, blockers: [] });

    const payloads = await collect(adapter.fetchPayloads(plan!));
    expect(payloads.length).toBeGreaterThan(0);
    const rows = payloads.map((envelope) => observationRow(unit, envelope));
    const matched = buildCatalogMergeCandidatesFromObservations(rows, {
      addedAt: observedAt,
      acceptedScopeMappings: [mapping],
      providerUnitKeyByObservationId: Object.fromEntries(rows.map((row) => [row.observation_id, unit.unitKey])),
    });
    expect(matched.exclusions).toEqual([]);
    expect(new Set(matched.candidates.map((candidate) => candidate.snapshot.identity.scopeRecordId))).toEqual(
      new Set([scopeRecordId]),
    );
  });

  // Scrydex spends credits and has no fixture transport, so its units are planned and not fetched.
  it.each(unitsOf(["scrydex"]))("plans $unitKey", async (unit) => {
    const deniedFetch = vi.fn<typeof fetch>(async () => {
      throw new Error("Live fetch denied.");
    });
    const adapter = createScrydexOnePieceProviderAdapter({ credentials: {}, fetch: deniedFetch });
    const { preview, plan } = await previewAndPlan(unit, adapter, discoveredMapping(unit, "OP01", "Romance Dawn"));

    expect(preview).toMatchObject({ status: "ready", blockers: [] });
    expect(plan).toMatchObject({ scope: { values: { expansionId: "OP01" } } });
    expect(deniedFetch).not.toHaveBeenCalled();
  });

  describe.each(unitsOf(["lorcast"]))("Lorcast set codes for $unitKey", (unit) => {
    const deniedAdapter = () => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () => {
        throw new Error("Live fetch denied.");
      });
      return { adapter: createLorcastProviderAdapter({ fetch }), fetch };
    };

    it.each(["1", "P1", "C1", "D23", "D100"])("accepts the discovered code %s", async (code) => {
      const { adapter, fetch } = deniedAdapter();
      const { preview, plan } = await previewAndPlan(unit, adapter, discoveredMapping(unit, code, "Synthetic Set"));

      expect(preview).toMatchObject({ status: "ready", blockers: [] });
      expect(plan!.scope.values.setCode).toBe(code);
      expect(fetch).not.toHaveBeenCalled();
    });

    it.each(["The First Chapter", "Fabled"])("refuses the readable name %s", async (setName) => {
      const { adapter, fetch } = deniedAdapter();
      const message = `'${setName}' is a set name, not a Lorcast set code.`;
      const { preview } = await previewAndPlan(unit, adapter, discoveredMapping(unit, setName, setName), {
        planImport: false,
      });
      expect(preview.units[0]!.eligibility).toBe("ineligible");
      expect(preview.units[0]!.blockers).toEqual([
        expect.objectContaining({ code: "provider-plan-unavailable", message: expect.stringContaining(message) }),
      ]);

      // The import copies the name into the set code and the set id, so it is refused there too.
      const [target] = await importTargets(unit, adapter, { provider: "lorcast", setName });
      expect(target!.values).toMatchObject({ setCode: setName, setId: setName, setName });
      for (const values of [target!.values, { setId: setName, setName }]) {
        await expect(adapter.planImport({ unitKey: unit.unitKey, scopeKey: "set", values })).rejects.toThrow(message);
      }
      expect(fetch).not.toHaveBeenCalled();
    });

    it("keeps an explicit code ahead of a readable name and encodes it in the address", async () => {
      const { adapter, fetch } = deniedAdapter();
      const planFor = (values: Readonly<Record<string, string>>) =>
        adapter.planImport({ unitKey: unit.unitKey, scopeKey: "set", values });
      for (const coordinate of ["setCode", "code", "setId"]) {
        expect((await planFor({ [coordinate]: "9", setName: "Fabled" })).scope.values.setCode).toBe("9");
      }

      const plan = await planFor({ setCode: "a/b c", setName: "Fabled" });
      await expect(collect(adapter.fetchPayloads(plan))).rejects.toThrow("Live fetch denied.");
      expect(String(fetch.mock.calls[0]![0])).toContain("/sets/A%2FB%20C");
    });
  });

  describe("YGOJSON set ids", () => {
    const unit = unitsOf(["ygojson"]).find(
      (candidate) => candidate.unitKey === YGOJSON_YUGIOH_SET_REFERENCE_DATA_UNIT_KEY,
    )!;
    const setId = "11111111-1111-4111-8111-111111111111";

    it("keeps planning a mapping that already has the set id, with or without a readable name", async () => {
      const discovered = discoveredMapping(unit, setId, "Legend of Blue Eyes White Dragon");
      for (const set_name of [setId, "Legend of Blue Eyes White Dragon"]) {
        const { preview, plan } = await previewAndPlan(unit, createYgojsonValidationProviderAdapter(), {
          ...discovered,
          set_id: setId,
          set_name,
        });
        expect(preview).toMatchObject({ status: "ready", blockers: [] });
        expect(plan).toMatchObject({ planKey: `ygojson:set:${setId}`, scope: { values: { setId } } });
      }
    });

    it("blocks a mapping that only has a readable name instead of asking for a file that does not exist", async () => {
      const adapter = createYgojsonValidationProviderAdapter();
      const fetchPayloads = vi.spyOn(adapter, "fetchPayloads");
      const mapping = discoveredMapping(unit, "Legend of Blue Eyes White Dragon", "Legend of Blue Eyes White Dragon");
      const message = "'Legend of Blue Eyes White Dragon' is a set name, not a YGOJSON set id.";

      const { preview } = await previewAndPlan(unit, adapter, mapping, { planImport: false });
      expect(preview.units[0]!.eligibility).toBe("ineligible");
      expect(preview.units[0]!.blockers).toEqual([
        expect.objectContaining({ code: "provider-plan-unavailable", message: expect.stringContaining(message) }),
      ]);
      // The import copies the name into the set id, so it is refused there too.
      const [target] = await importTargets(unit, adapter, { provider: "ygojson", setName: mapping.set_name! });
      await expect(
        adapter.planImport({ unitKey: unit.unitKey, scopeKey: target!.scopeKey, values: target!.values }),
      ).rejects.toThrow(message);
      expect(fetchPayloads).not.toHaveBeenCalled();
    });
  });
});

/** The accepted mapping row discovery leaves for one option a provider listed. */
function discoveredMapping(unit: DiscoveredUnit, externalId: string, label: string): ProviderScopeMappingRow {
  const candidate = buildProviderScopeMappingCandidate({
    scopeRecordId,
    providerKey: unit.providerKey,
    unitKey: unit.unitKey,
    coordinates: providerScopeMappingCoordinates(unit.target, {
      providerKey: unit.providerKey,
      unitKey: unit.unitKey,
      scopeKind: unit.target.scopeKind,
      sourceQueryKind: unit.target.queryKind,
      languageCode: "en",
      externalId,
      label,
      parents: [],
      imageUrl: null,
      metadata: {},
      scanId: "synthetic-scan",
      scannedAt: observedAt,
      firstObservedAt: observedAt,
      observationHash: "synthetic-observation",
      newlyObserved: true,
      changed: true,
    })!,
    confidence: "exact",
    reviewStatus: "accepted",
    provenance: { source: "provider-scope-observation" },
  });
  return {
    mapping_id: candidate.mappingId,
    scope_record_id: candidate.scopeRecordId,
    provider_key: candidate.providerKey,
    unit_key: candidate.unitKey,
    product_line_id: candidate.coordinates.productLineId,
    series_id: candidate.coordinates.seriesId,
    set_id: candidate.coordinates.setId,
    set_name: candidate.coordinates.setName,
    language_coordinates: { languageCode: "en" },
    confidence: candidate.confidence,
    review_status: candidate.reviewStatus,
    provenance: {},
    evidence: {},
    last_actor: "usr_reviewer",
    last_reason: "verified",
    policy_version: "scope-mapping-v1",
    proposed_at: observedAt,
    reviewed_at: observedAt,
    updated_at: observedAt,
  };
}

/** Previews the set, then plans its import from the scope the preview hands to the import job. */
async function previewAndPlan(
  unit: DiscoveredUnit,
  adapter: ProviderAdapter,
  mapping: ProviderScopeMappingRow,
  options: Readonly<{ planImport: boolean }> = { planImport: true },
) {
  const preview = await previewCatalogSyncProviderParticipation({
    scope: {
      scopeVersion: "catalog-sync-scope-v2",
      productDomain: unit.unitKey.split(":")[1]!,
      languageCode: "en",
      reference: { kind: "set", scopeRecordId },
      providerParticipation: { selectedUnitKeys: [unit.unitKey] },
    },
    acceptedScopeMappings: [catalogSyncAcceptedScopeMappingFromRow(mapping)],
    providerProfileVersions: [unit.version],
    providerAdapterRegistry: new ProviderAdapterRegistry([adapter]),
  });
  if (!options.planImport) return { preview, plan: null };
  expect(preview.units.flatMap((candidate) => candidate.blockers)).toEqual([]);
  const targets = await importTargets(unit, adapter, preview.units[0]!.childExecutionScope!);
  expect(targets).toHaveLength(1);
  const plan = await adapter.planImport({
    unitKey: unit.unitKey,
    scopeKey: targets[0]!.scopeKey,
    values: targets[0]!.values,
  });
  return { preview, plan };
}

async function importTargets(
  unit: DiscoveredUnit,
  adapter: ProviderAdapter,
  scope: Parameters<
    ReturnType<typeof createSourceObservationProviderImportRuntime>["resolveProviderAdapterImportTargets"]
  >[0],
) {
  const denied = vi.fn(async () => {
    throw new Error("Import side effects denied.");
  });
  const harness = createIntegrationJobClaimHandoffHarness();
  const runtime = createSourceObservationProviderImportRuntime({
    deps: harness.deps,
    items: {} as CatalogItemServices,
    referenceData: harness.referenceData,
    aliasCandidateSink: denied,
    commandHandler: denied,
    providerAdapterRegistry: new ProviderAdapterRegistry([adapter]),
    mergeCandidates: {
      persistCatalogMergeCandidatesFromObservations: denied,
      sourceObservationRecordToCandidateRow: () => {
        throw new Error("Import side effects denied.");
      },
    },
  });
  return runtime.resolveProviderAdapterImportTargets(scope, unit.version);
}

function observationRow(unit: DiscoveredUnit, envelope: ProviderPayloadEnvelope): SourceObservationListRow {
  const observation = requireCatalogProviderSourceObservation({
    contract: requireSourceObservationMappingContract(unit.version),
    payload: toJsonValue(envelope.payload),
    observedAt,
  });
  return {
    observation_id: observation.observationId,
    sync_run_id: null,
    provider_key: observation.providerKey,
    external_key: observation.externalKey,
    source_url: observation.sourceUrl,
    language_code: observation.languageCode,
    source_record_hash: observation.sourceRecordHash,
    source_updated_at: observation.sourceUpdatedAt ?? null,
    observed_at: observation.observedAt,
    source_profile_key: observation.sourceProfileKey,
    source_profile_version: observation.sourceProfileVersion,
    source_mapping_fingerprint: observation.sourceMappingFingerprint,
    normalized: observation.normalized,
    status: "observed",
    status_reason: null,
    promoted_catalog_item_id: null,
    promoted_reference_record_id: null,
    promoted_at: null,
    promotion_profile_key: null,
    promotion_profile_version: null,
    promotion_plan_fingerprint: null,
    updated_at: observation.observedAt,
  };
}

async function collect(payloads: AsyncIterable<ProviderPayloadEnvelope>): Promise<ProviderPayloadEnvelope[]> {
  const collected: ProviderPayloadEnvelope[] = [];
  for await (const payload of payloads) collected.push(payload);
  return collected;
}
