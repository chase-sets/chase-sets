import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { CatalogScopeRecordRow } from "../../scope-registry/read-model/queries";
import type { ProviderScopeMappingRow } from "../../provider-scope-mapping/read-model/queries";
import { ProviderAdapterRegistry } from "../../source-observations/api/provider-adapters/registry";
import type { ProviderAdapter } from "../../source-observations/api/provider-adapters/provider-adapter";
import {
  catalogProviderIntegrationProfileVersions,
  type CatalogProviderIntegrationProfileVersionRecord,
} from "../../source-observations/api/provider-integration-profiles";
import { unitKeyForCatalogProviderProfileVersion } from "../../source-observations/api/governance/catalog-integration-impact-analysis";
import { previewCatalogSyncProviderParticipation } from "../../source-observations/api/catalog-sync-scope-planner";
import {
  createMtgjsonProviderAdapter,
  createMtgjsonValidationProviderAdapter,
  MTGJSON_MTG_SET_REFERENCE_DATA_UNIT_KEY,
} from "../../source-observations/api/providers/mtgjson/adapter";
import { createTcgplayerProviderAdapter } from "../../source-observations/api/provider-adapters/tcgplayer";
import { createTcgdexProviderAdapter } from "../../source-observations/api/providers/tcgdex/adapter";
import { createScopeSyncBatchPlanner, resolveScopeSyncCountMembership } from "./planner";
import { assertScopeSyncBatchPreviewCurrent, ScopeSyncBatchStalePreviewError } from "../domain/batch";
import { createScopeSyncBatchConfirmationCheck } from "./count-capture-planner";
import {
  captureCountQuery,
  createCapturePlannerFixture,
  createCaptureReaderFixture,
} from "../tests/count-capture-planner-fixture";

describe("accepted mapping SQL version boundary", () => {
  it.each(["2026-10-10T05:18:47.195000Z", "2026-10-10T05:18:47.195123Z"])(
    "preserves %s in membership, plan and JSON preview sample",
    async (version) => {
      const reader = createCaptureReaderFixture();
      const f = createCapturePlannerFixture((kind) => reader.read(captureCountQuery(kind)), { value: version });
      const membership = await resolveScopeSyncCountMembership(f.db, f.input.selection);
      expect(membership.mappings.map((mapping) => mapping.updated_at)).toEqual([version, version, version]);
      const result = await f.planner.resolve(f.input);
      expect(result.plans[0]!.mappingVersions.map((mapping) => mapping.version)).toEqual([version, version, version]);
      const json = JSON.parse(JSON.stringify(result.preview));
      expect(json.samples[0].mappingVersions.map((mapping: { version: string }) => mapping.version)).toEqual([
        version,
        version,
        version,
      ]);
    },
  );

  it.each(["2026-10-10T05:18:47.196000Z", "2026-10-10T05:18:47.195001Z"])(
    "changes only mapping updated_at to %s and refuses the stale fingerprint",
    async (changedVersion) => {
      const mappingVersion = { value: "2026-10-10T05:18:47.195000Z" };
      const reader = createCaptureReaderFixture();
      const f = createCapturePlannerFixture((kind) => reader.read(captureCountQuery(kind)), mappingVersion);
      const before = await f.planner.resolve(f.input);
      const repeated = await f.planner.resolve(f.input);
      expect(before.preview.confirmAllowed).toBe(true);
      expect(repeated.preview.planFingerprint).toBe(before.preview.planFingerprint);
      mappingVersion.value = changedVersion;
      const after = await f.planner.resolve(f.input);
      expect(after.preview.planFingerprint).not.toBe(before.preview.planFingerprint);
      expect(() => assertScopeSyncBatchPreviewCurrent(before.preview.planFingerprint, after.preview)).toThrow(
        ScopeSyncBatchStalePreviewError,
      );
      expect(
        await createScopeSyncBatchConfirmationCheck(f.planner).preConfirmPlannerRead({
          ...f.input,
          planFingerprint: before.preview.planFingerprint,
        }),
      ).toMatchObject({ eligible: false, refusal: "scope_sync_batch_stale_preview" });
    },
  );
});

const timestamp = "2026-10-14T00:00:00.000Z";
const selection = {
  mode: "matching-scope",
  query: { productDomain: "magic", scopeKind: "set", languageCode: null },
} as const;
const context: EventStoreContext = {
  tenantId: "tnt_synthetic_9645",
  audit: { performedByUserId: "usr_synthetic_9645", forAccountId: "acc_synthetic_9645" },
};
const profileKeys = [
  "mtg-card-reference-data",
  "mtg-set-reference-data",
  "mtg-card-print-reference-data",
  "mtg-single-card-product-sku",
  "mtg-sealed-product-sku",
];
const profiles = catalogProviderIntegrationProfileVersions.filter((profile) =>
  profileKeys.includes(profile.profileKey),
);

describe("whole Magic mapping preview", () => {
  it("plans the mapped Magic scope with browser SetNames and sealed work and zero Scrydex credits", async () => {
    const fixture = await magicFixture();
    const { preview, plans } = await fixture.resolve();
    expect(fixture.deniedFetch).not.toHaveBeenCalled();
    expect(preview).toMatchObject({
      status: "ready",
      confirmAllowed: true,
      counts: { scopes: 1, readyScopes: 1, blockedScopes: 0, providerUnits: 5 },
      budget: { creditedProviderRequestLimits: { scrydex: 0 } },
      blockers: [],
    });
    expect(preview.providerUnitTotals).toEqual({ mtgjson: 2, scryfall: 1, tcgplayer: 2 });
    expect(plans).toHaveLength(1);
    expect(preview.planFingerprint).toMatchInlineSnapshot(
      `"23049187e79f417bcebdbf56b8b2f637fd66db63d4b9b53ce316211d38a89b82"`,
    );
    expect(plans[0]!.participationPreview.units.map((unit) => unit.unitKey).sort()).toEqual(fixture.unitKeys);
    expect(plans[0]!.participationPreview.units.every((unit) => unit.selected && unit.eligibility === "eligible")).toBe(
      true,
    );
    expect(plans[0]!.participationPreview.units.filter((unit) => unit.providerKey === "scrydex")).toEqual([]);
    expect(
      plans[0]!.participationPreview.units.find(
        (unit) => unit.childExecutionScope?.execution === "extension-set-names",
      ),
    ).toMatchObject({
      requirement: "optional",
      childExecutionScope: { execution: "extension-set-names", productLineId: "1" },
    });
    expect(plans[0]!.participationPreview.units).toContainEqual(
      expect.objectContaining({
        providerKey: "tcgplayer",
        childExecutionScope: expect.objectContaining({
          execution: "extension-sealed-products",
          productLineId: "1",
          setId: "321",
          setName: "Time Spiral",
        }),
      }),
    );
    expect(fixture.planImport).toHaveBeenCalledTimes(2);
    const mtgjsonPlans = await Promise.all(fixture.planImport.mock.results.map((result) => result.value));
    expect(mtgjsonPlans.map((plan) => plan.planKey).sort()).toEqual(["mtgjson:cards:set:TSP", "mtgjson:set:TSP"]);
    expectNoAdapterCalls(fixture.tcgplayerCalls);
  });

  it("keeps the five plannable units with every active Magic profile, without planning the requirement pass", async () => {
    const activeMagicProfiles = catalogProviderIntegrationProfileVersions.filter(
      (profile) =>
        profile.active &&
        profile.lifecycle === "active" &&
        profile.profile.status === "active" &&
        unitKeyForCatalogProviderProfileVersion(profile).split(":")[1] === "mtg",
    );
    expect(activeMagicProfiles.map((profile) => profile.profileKey)).toContain("mtg-card-image-evidence");
    const fixture = await magicFixture(activeMagicProfiles);
    const { preview, plans } = await fixture.resolve();
    expect(preview).toMatchObject({
      confirmAllowed: true,
      counts: { scopes: 1, readyScopes: 1, blockedScopes: 0, providerUnits: 5 },
      budget: { creditedProviderRequestLimits: { scrydex: 0 } },
      blockers: [],
    });
    expect(preview.providerUnitTotals).toEqual({ mtgjson: 2, scryfall: 1, tcgplayer: 2 });
    expect(plans[0]!.scope.providerParticipation?.selectedUnitKeys).toEqual(
      fixture.mappings.map((mapping) => mapping.unit_key),
    );
    expect(plans[0]!.participationPreview.units.map((unit) => unit.unitKey).sort()).toEqual(fixture.unitKeys);
    expect(fixture.previewCatalogSyncScope).toHaveBeenCalledTimes(2);
    const baseline = await (await magicFixture()).resolve();
    expect(preview.planFingerprint).toBe(baseline.preview.planFingerprint);
    const requirementInput = fixture.previewCatalogSyncScope.mock.calls[0]![0];
    expect(requirementInput).toMatchObject({ acceptedScopeMappings: [], includeOperationalGates: false });
    expect(requirementInput.scope.providerParticipation).toBeUndefined();
    expect(fixture.planImport).toHaveBeenCalledTimes(2);
    expect(fixture.deniedFetch).not.toHaveBeenCalled();
    expectNoAdapterCalls(fixture.tcgplayerCalls);
  });

  it("blocks the entire selection when an accepted mapping loses its required coordinate", async () => {
    const fixture = await magicFixture();
    fixture.mappings = fixture.mappings.map((mapping) =>
      mapping.unit_key === MTGJSON_MTG_SET_REFERENCE_DATA_UNIT_KEY ? { ...mapping, set_name: null } : mapping,
    );
    const { preview, plans } = await fixture.resolve();
    expect(preview).toMatchObject({
      confirmAllowed: false,
      counts: { scopes: 1, readyScopes: 0, blockedScopes: 1, providerUnits: 5 },
    });
    expect(plans[0]!.participationPreview.units.map((unit) => unit.unitKey).sort()).toEqual(fixture.unitKeys);
    expect(preview.blockers).toContainEqual(
      expect.objectContaining({ code: "scope-planning-blocked", providerKey: "mtgjson" }),
    );
    expect(fixture.deniedFetch).not.toHaveBeenCalled();
  });

  it("retains a second blocked active Magic scope rather than confirming a ready subset", async () => {
    const fixture = await magicFixture();
    fixture.records.push({
      ...scopeRecord("scope_synthetic_magic_unmapped"),
      reference_record_id: "ref_synthetic_magic_unmapped",
      reference_record_key: "synthetic_unmapped",
      name: "Synthetic unmapped Magic set",
      official_set_code: null,
    });
    const { preview, plans } = await fixture.resolve();
    expect(preview).toMatchObject({ confirmAllowed: false, counts: { scopes: 2, readyScopes: 1, blockedScopes: 1 } });
    expect(plans.map((plan) => plan.scopeRecordId)).toEqual(fixture.records.map((record) => record.scope_record_id));
    expect(plans[1]!.participationPreview.units).toHaveLength(3);
    expect(plans[1]!.scope.providerParticipation?.selectedUnitKeys).toEqual([]);
    expect(preview.blockers).toContainEqual(
      expect.objectContaining({ code: "mapping-missing", scopeRecordId: fixture.records[1]!.scope_record_id }),
    );
    expect(fixture.deniedFetch).not.toHaveBeenCalled();
  });

  it("refuses confirmation after removing an accepted mapping instead of dropping its unit", async () => {
    const fixture = await magicFixture();
    const baseline = await fixture.resolve();
    expect(baseline.preview.confirmAllowed).toBe(true);
    const requiredMapping = fixture.mappings.find(
      (mapping) => mapping.unit_key === "scryfall:mtg:single-card:reference-data",
    )!;
    expect(requiredMapping).toBeDefined();
    expect(baseline.plans[0]!.participationPreview.units).toContainEqual(
      expect.objectContaining({ unitKey: requiredMapping.unit_key, selected: true, requirement: "required" }),
    );
    fixture.mappings = fixture.mappings.filter((mapping) => mapping !== requiredMapping);
    const { preview, plans } = await fixture.resolve();
    expect(fixture.deniedFetch).not.toHaveBeenCalled();
    expect(preview).toMatchObject({
      confirmAllowed: false,
      counts: { scopes: 1, readyScopes: 0, blockedScopes: 1, providerUnits: 5 },
    });
    expect(plans[0]!.participationPreview.units).toContainEqual(
      expect.objectContaining({ unitKey: requiredMapping.unit_key, selected: true, requirement: "required" }),
    );
    expect(preview.blockers).toContainEqual(
      expect.objectContaining({ code: "scope-planning-blocked", providerKey: "scryfall" }),
    );
    expect(plans[0]!.participationPreview.units.map((unit) => unit.unitKey).sort()).toEqual(fixture.unitKeys);
  });
});

describe("no-provider-work scopes", () => {
  const noEquivalentReason = "duplicate of the seeded scope, see #12666";

  // Two ready copies of the mapped Magic scope plus extra scopes whose mappings
  // are no-equivalent dispositions for the given unit keys.
  async function mixedFixture(dispositions: Readonly<Record<string, readonly string[]>>) {
    const fixture = await magicFixture();
    const template = fixture.mappings;
    const ready = ["scope_synthetic_magic_tsp", "scope_synthetic_magic_tsp_b"];
    fixture.records = [...ready, ...Object.keys(dispositions)].map((id) => ({
      ...scopeRecord(id),
      reference_record_id: `ref_${id}`,
    }));
    fixture.mappings = [
      ...ready.flatMap((scopeRecordId) =>
        template.map((mapping) => ({
          ...mapping,
          mapping_id: `${mapping.mapping_id}-${scopeRecordId}`,
          scope_record_id: scopeRecordId,
        })),
      ),
      ...Object.entries(dispositions).flatMap(([scopeRecordId, unitKeys]) =>
        unitKeys.map((unitKey): ProviderScopeMappingRow => {
          const mapping = template.find((candidate) => candidate.unit_key === unitKey)!;
          return {
            ...mapping,
            mapping_id: `no-equivalent-${unitKey}-${scopeRecordId}`,
            scope_record_id: scopeRecordId,
            product_line_id: null,
            series_id: null,
            set_id: null,
            set_name: null,
            disposition: "no-equivalent",
            disposition_reason: noEquivalentReason,
          };
        }),
      ),
    ];
    return fixture;
  }

  it("excludes two all-no-equivalent scopes with a reason and keeps two ready scopes confirmable", async () => {
    const fixture = await mixedFixture({
      scope_synthetic_magic_duplicate_a: [...(await magicFixture()).unitKeys],
      scope_synthetic_magic_duplicate_b: [...(await magicFixture()).unitKeys],
    });
    const { preview, plans } = await fixture.resolve();
    expect(fixture.deniedFetch).not.toHaveBeenCalled();
    expect(preview).toMatchObject({
      status: "ready",
      confirmAllowed: true,
      counts: { scopes: 2, readyScopes: 2, blockedScopes: 0, providerUnits: 10 },
      blockers: [],
    });
    expect(preview.providerUnitTotals).toEqual({ mtgjson: 4, scryfall: 2, tcgplayer: 4 });
    // Enqueue creates one unit per plan, so the excluded scopes are never enqueued or settled.
    expect(plans.map((plan) => plan.scopeRecordId)).toEqual([
      "scope_synthetic_magic_tsp",
      "scope_synthetic_magic_tsp_b",
    ]);
    expect(preview.samples.map((sample) => sample.scopeRecordId)).toEqual([
      "scope_synthetic_magic_tsp",
      "scope_synthetic_magic_tsp_b",
    ]);
    expect(preview.excludedScopes).toEqual(
      ["scope_synthetic_magic_duplicate_a", "scope_synthetic_magic_duplicate_b"].map((scopeRecordId) => ({
        scopeRecordId,
        scopeRecordVersion: timestamp,
        reason: "no-provider-work",
        message: expect.stringContaining("no-equivalent disposition"),
        noEquivalentUnitKeys: fixture.unitKeys,
        mappingVersions: fixture.unitKeys.map((unitKey) => ({
          mappingId: `no-equivalent-${unitKey}-${scopeRecordId}`,
          version: timestamp,
          reviewStatus: "accepted",
        })),
      })),
    );

    // The same two ready scopes alone keep their own fingerprint shape; the
    // exclusions are part of what the operator confirms.
    const readyOnly = await mixedFixture({});
    const readyOnlyResult = await readyOnly.resolve();
    expect(readyOnlyResult.preview).not.toHaveProperty("excludedScopes");
    expect(readyOnlyResult.preview.planFingerprint).not.toBe(preview.planFingerprint);
    const dropped = await mixedFixture({
      scope_synthetic_magic_duplicate_a: [...fixture.unitKeys],
      scope_synthetic_magic_duplicate_b: [...fixture.unitKeys],
    });
    dropped.mappings = dropped.mappings.map((mapping) =>
      mapping.mapping_id.startsWith("no-equivalent-") && mapping.scope_record_id.endsWith("_b")
        ? { ...mapping, updated_at: "2026-10-15T00:00:00.000Z" }
        : mapping,
    );
    expect((await dropped.resolve()).preview.planFingerprint).not.toBe(preview.planFingerprint);
  });

  it("still blocks a scope when one required unit lacks a no-equivalent disposition", async () => {
    const probe = await magicFixture();
    const required = (await probe.resolve()).plans[0]!.participationPreview.units.filter(
      (unit) => unit.requirement === "required",
    ).map((unit) => unit.unitKey);
    expect(required.length).toBeGreaterThan(0);
    const fixture = await mixedFixture({
      scope_synthetic_magic_duplicate_a: probe.unitKeys.filter((unitKey) => unitKey !== required[0]),
    });
    const { preview, plans } = await fixture.resolve();
    expect(preview).toMatchObject({
      status: "blocked",
      confirmAllowed: false,
      counts: { scopes: 3, readyScopes: 2, blockedScopes: 1 },
    });
    expect(preview).not.toHaveProperty("excludedScopes");
    expect(plans.map((plan) => plan.scopeRecordId)).toContain("scope_synthetic_magic_duplicate_a");
    expect(preview.blockers).toContainEqual(
      expect.objectContaining({ code: "scope-planning-blocked", scopeRecordId: "scope_synthetic_magic_duplicate_a" }),
    );
  });

  it("does not exclude a scope that also carries a positive accepted mapping", async () => {
    const probe = await magicFixture();
    const fixture = await mixedFixture({ scope_synthetic_magic_duplicate_a: probe.unitKeys });
    const positive = probe.mappings[0]!;
    fixture.mappings = fixture.mappings.map((mapping) =>
      mapping.scope_record_id === "scope_synthetic_magic_duplicate_a" && mapping.unit_key === positive.unit_key
        ? { ...positive, mapping_id: mapping.mapping_id, scope_record_id: mapping.scope_record_id }
        : mapping,
    );
    const { preview, plans } = await fixture.resolve();
    expect(preview).not.toHaveProperty("excludedScopes");
    const plan = plans.find((candidate) => candidate.scopeRecordId === "scope_synthetic_magic_duplicate_a")!;
    expect(plan.participationPreview.units).toContainEqual(
      expect.objectContaining({ unitKey: positive.unit_key, selected: true }),
    );
  });

  it("reports an all-excluded selection as empty and not confirmable", async () => {
    const probe = await magicFixture();
    const fixture = await mixedFixture({ scope_synthetic_magic_duplicate_a: probe.unitKeys });
    fixture.records = fixture.records.filter(
      (record) => record.scope_record_id === "scope_synthetic_magic_duplicate_a",
    );
    const { preview, plans } = await fixture.resolve();
    expect(plans).toEqual([]);
    expect(preview).toMatchObject({
      status: "empty",
      confirmAllowed: false,
      counts: { scopes: 0, readyScopes: 0, blockedScopes: 0, providerUnits: 0 },
      excludedScopes: [expect.objectContaining({ scopeRecordId: "scope_synthetic_magic_duplicate_a" })],
    });
  });
});

describe("Pokemon English preview regression", () => {
  it("keeps the selected ids, units, and fingerprint stable for English records", async () => {
    const record = scopeRecord("scope_synthetic_pokemon_en");
    const pokemonRecord = {
      ...record,
      product_domain: "pokemon" as const,
      scope_kind: "expansion" as const,
      reference_type_key: "expansion",
      language_editions: ["en"],
    };
    const db: PgQueryable = {
      async query<Row>(sql: string, values?: readonly unknown[]) {
        if (sql.includes("FROM catalog_scope_records")) {
          expect(values).toEqual(["pokemon", "expansion", "en"]);
          expect(sql).toContain("language_editions ? $3");
          return { rows: [pokemonRecord] as Row[] };
        }
        return { rows: [] as Row[] };
      },
    };
    const planner = createScopeSyncBatchPlanner({
      db,
      now: () => timestamp,
      previewCatalogSyncScope: async (input) => ({
        previewVersion: "catalog-sync-provider-participation-preview-v1",
        scope: input.scope,
        status: "ready",
        startAllowed: true,
        units: [],
        estimate: {
          totalEstimatedRequestCount: 0,
          estimateState: "estimated",
          estimateReason: null,
          creditConsumingProviders: [],
        },
        blockers: [],
        explanation: "synthetic",
      }),
    });
    const { preview, plans } = await planner.resolve({
      selection: {
        mode: "matching-scope",
        query: { productDomain: "pokemon", scopeKind: "expansion", languageCode: "en" },
      },
      context,
    });
    expect(plans.map((plan) => plan.scopeRecordId)).toEqual(["scope_synthetic_pokemon_en"]);
    expect(preview.counts).toMatchObject({ scopes: 1, providerUnits: 0 });
    expect(preview.planFingerprint).toBe("05021260c31ac09ab2c1485a2581ae9adab1e527c2c3941f16faae35dbd13c68");
  });

  it("plans an accepted English mapping with its selected unit and child scope", async () => {
    const record = scopeRecord("scope_synthetic_pokemon_en");
    const pokemonRecord = {
      ...record,
      product_domain: "pokemon" as const,
      scope_kind: "expansion" as const,
      reference_type_key: "expansion",
      language_editions: ["en"],
    };
    const pokemonProfile = catalogProviderIntegrationProfileVersions.find(
      (profile) => profile.providerKey === "tcgdex" && profile.profileKey === "pokemon-tcg",
    );
    expect(pokemonProfile).toBeDefined();
    const pokemonUnitKey = unitKeyForCatalogProviderProfileVersion(pokemonProfile!);
    const pokemonMapping: ProviderScopeMappingRow = {
      mapping_id: `mapping_tcgdex_${pokemonUnitKey}`,
      scope_record_id: pokemonRecord.scope_record_id,
      provider_key: "tcgdex",
      unit_key: pokemonUnitKey,
      product_line_id: null,
      series_id: "base",
      set_id: "base1",
      set_name: null,
      language_coordinates: { languageCode: "en" },
      confidence: "exact",
      review_status: "accepted",
      provenance: {},
      evidence: {},
      last_actor: null,
      last_reason: null,
      policy_version: "synthetic",
      proposed_at: timestamp,
      reviewed_at: timestamp,
      updated_at: timestamp,
    };
    const db: PgQueryable = {
      async query<Row>(sql: string, values?: readonly unknown[]) {
        if (sql.includes("FROM catalog_scope_records")) {
          expect(values).toEqual(["pokemon", "expansion", "en"]);
          expect(sql).toContain("language_editions ? $3");
          return { rows: [pokemonRecord] as Row[] };
        }
        expect(sql).toContain("FROM catalog_provider_scope_mappings");
        return { rows: [pokemonMapping] as Row[] };
      },
    };
    const pokemonAdapter = createTcgdexProviderAdapter({ loadActiveProfileVersion: async () => pokemonProfile! });
    const planner = createScopeSyncBatchPlanner({
      db,
      now: () => timestamp,
      previewCatalogSyncScope: (input) =>
        previewCatalogSyncProviderParticipation({
          ...input,
          acceptedScopeMappings: input.acceptedScopeMappings ?? [],
          providerProfileVersions: [pokemonProfile!],
          providerAdapterRegistry: new ProviderAdapterRegistry([pokemonAdapter]),
        }),
    });
    const { preview, plans } = await planner.resolve({
      selection: {
        mode: "matching-scope",
        query: { productDomain: "pokemon", scopeKind: "expansion", languageCode: "en" },
      },
      context,
    });
    expect(plans.map((plan) => plan.scopeRecordId)).toEqual(["scope_synthetic_pokemon_en"]);
    expect(preview.counts).toMatchObject({ scopes: 1, providerUnits: 1 });
    expect(plans[0]!.participationPreview.units).toEqual([
      expect.objectContaining({
        unitKey: pokemonUnitKey,
        eligibility: "eligible",
        selected: true,
        childExecutionScope: expect.objectContaining({ language: "en", setId: "base1" }),
      }),
    ]);
    expect(preview.planFingerprint).toBe("3e39874934036e493e867174029e2d4f92585dd14fc42cade069e85a43633ab2");
  });
});

describe("held-set batch required participation", () => {
  it("retains each game's required server units, including YGOPRODeck for Yu-Gi-Oh! singles", async () => {
    const domains = [
      ["magic", "mtg", "set", "1"],
      ["pokemon", "pokemon", "expansion", "3"],
      ["yugioh", "yugioh", "set", "2"],
      ["one-piece", "one-piece", "set", "68"],
    ] as const;
    const records = domains.map(([productDomain, , kind]) => ({
      ...scopeRecord(`scope_synthetic_held_${productDomain}`),
      product_domain: productDomain,
      scope_kind: kind,
      reference_record_id: `ref_synthetic_held_${productDomain}`,
      reference_record_key: `synthetic_held_${productDomain}`,
      name: `Synthetic ${productDomain} held set`,
      official_set_code: null,
    }));
    const fixture = await magicFixture();
    const tcgplayerMapping = fixture.mappings.find(
      (mapping) => mapping.unit_key === "tcgplayer:mtg:single-card:source-observation-import",
    )!;
    const mappings = domains.map(([domain, unitDomain, , productLineId]) => ({
      ...tcgplayerMapping,
      mapping_id: `mapping_synthetic_held_${domain}`,
      scope_record_id: `scope_synthetic_held_${domain}`,
      unit_key: `tcgplayer:${unitDomain}:single-card:source-observation-import`,
      product_line_id: productLineId,
    }));
    const db: PgQueryable = {
      async query<Row>(sql: string, values?: readonly unknown[]) {
        const scopeRecordIds = values?.[0] as readonly string[];
        const rows: readonly { scope_record_id: string }[] = sql.includes("FROM catalog_scope_records")
          ? records
          : mappings;
        return { rows: rows.filter((row) => scopeRecordIds.includes(row.scope_record_id)) as Row[] };
      },
    };
    const tcgplayer = realTcgplayerAdapter();
    const planner = createScopeSyncBatchPlanner({
      db,
      now: () => timestamp,
      previewCatalogSyncScope: (input) =>
        previewCatalogSyncProviderParticipation({
          ...input,
          acceptedScopeMappings: input.acceptedScopeMappings ?? [],
          providerProfileVersions: catalogProviderIntegrationProfileVersions,
          providerAdapterRegistry: new ProviderAdapterRegistry([tcgplayer.adapter]),
        }),
    });
    const { preview, plans } = await planner.resolve({
      selection: { mode: "ids", scopeRecordIds: records.map((record) => record.scope_record_id) },
      context,
    });
    expect(plans.map((plan) => plan.participationPreview.units.map((unit) => unit.unitKey).sort())).toEqual([
      ["scryfall:mtg:single-card:reference-data", "tcgplayer:mtg:single-card:source-observation-import"],
      [
        "tcgdex:pokemon:single-card:source-observation-import",
        "tcgplayer:pokemon:single-card:source-observation-import",
      ],
      ["tcgplayer:yugioh:single-card:source-observation-import", "ygoprodeck:yugioh:single-card:reference-data"],
      [
        "scrydex:one-piece:sealed-product:source-observation-import",
        "scrydex:one-piece:single-card:source-observation-import",
        "tcgplayer:one-piece:single-card:source-observation-import",
      ],
    ]);
    expect(
      plans.every((plan) =>
        plan.participationPreview.units.every(
          (unit) =>
            unit.selected &&
            (unit.providerKey === "tcgplayer"
              ? unit.requirement === "optional" && unit.childExecutionScope?.execution === "extension-set-names"
              : unit.requirement === "required"),
        ),
      ),
    ).toBe(true);
    // YGOPRODeck authors Yu-Gi-Oh! singles, so a held Yu-Gi-Oh! set needs its Set mapping like every other game.
    expect(plans[2]!.blockers).toContainEqual(
      expect.objectContaining({
        code: "scope-planning-blocked",
        providerKey: "ygoprodeck",
        message: expect.stringContaining(
          "ygoprodeck:yugioh:single-card:reference-data has no accepted provider scope mapping",
        ),
      }),
    );
    expect(plans[2]!.blockers.every((blocker) => blocker.providerKey !== "tcgplayer")).toBe(true);
    expect(preview).toMatchObject({
      confirmAllowed: false,
      counts: { scopes: 4, readyScopes: 0, blockedScopes: 4, providerUnits: 9 },
    });
    expect(preview.providerUnitTotals).toEqual({ scrydex: 2, scryfall: 1, tcgdex: 1, tcgplayer: 4, ygoprodeck: 1 });

    const yugiohOnly = await planner.resolve({
      selection: { mode: "ids", scopeRecordIds: ["scope_synthetic_held_yugioh"] },
      context,
    });
    expect(yugiohOnly.preview).toMatchObject({
      status: "blocked",
      confirmAllowed: false,
      counts: { scopes: 1, readyScopes: 0, blockedScopes: 1, providerUnits: 2 },
    });
    expectNoAdapterCalls(tcgplayer.calls);
  });
});

describe("product-line set-names refresh", () => {
  it("plans only the browser SetNames refresh when the product line also carries a sealed mapping", async () => {
    const record: CatalogScopeRecordRow = {
      ...scopeRecord("scope_synthetic_pokemon_product_line"),
      product_domain: "pokemon",
      scope_kind: "product-line",
      reference_type_key: "pokemon-product-line",
      reference_record_id: "ref_synthetic_pokemon_product_line",
      reference_record_key: "pokemon",
      name: "Synthetic Pokemon product line",
      official_set_code: null,
      release_date: null,
    };
    const fixture = await magicFixture();
    const template = fixture.mappings.find(
      (mapping) => mapping.unit_key === "tcgplayer:mtg:single-card:source-observation-import",
    )!;
    const mappings = ["single-card", "sealed-product"].map((form) => ({
      ...template,
      mapping_id: `mapping_synthetic_pokemon_product_line_${form}`,
      scope_record_id: record.scope_record_id,
      unit_key: `tcgplayer:pokemon:${form}:source-observation-import`,
      product_line_id: "3",
      set_name: null,
    }));
    const db: PgQueryable = {
      async query<Row>(sql: string) {
        return { rows: (sql.includes("FROM catalog_scope_records") ? [record] : mappings) as Row[] };
      },
    };
    const tcgplayer = realTcgplayerAdapter();
    const planner = createScopeSyncBatchPlanner({
      db,
      now: () => timestamp,
      previewCatalogSyncScope: (input) =>
        previewCatalogSyncProviderParticipation({
          ...input,
          acceptedScopeMappings: input.acceptedScopeMappings ?? [],
          providerProfileVersions: catalogProviderIntegrationProfileVersions,
          providerAdapterRegistry: new ProviderAdapterRegistry([tcgplayer.adapter]),
        }),
    });
    const { preview, plans } = await planner.resolve({
      selection: {
        mode: "matching-scope",
        query: { productDomain: "pokemon", scopeKind: "product-line", languageCode: null },
      },
      context,
    });
    expect(preview).toMatchObject({
      status: "ready",
      confirmAllowed: true,
      counts: { scopes: 1, readyScopes: 1, blockedScopes: 0, providerUnits: 1 },
      blockers: [],
    });
    expect(plans[0]!.scope.providerParticipation?.selectedUnitKeys).toEqual([
      "tcgplayer:pokemon:single-card:source-observation-import",
    ]);
    expect(plans[0]!.participationPreview.units).toEqual([
      expect.objectContaining({
        unitKey: "tcgplayer:pokemon:single-card:source-observation-import",
        eligibility: "eligible",
        selected: true,
        childExecutionScope: expect.objectContaining({ execution: "extension-set-names", productLineId: "3" }),
      }),
    ]);
    expectNoAdapterCalls(tcgplayer.calls);
  });
});
async function magicFixture(providerProfiles: readonly CatalogProviderIntegrationProfileVersionRecord[] = profiles) {
  expect(profiles).toHaveLength(5);
  const {
    items: [option],
  } = await createMtgjsonValidationProviderAdapter().listOptions({
    unitKey: MTGJSON_MTG_SET_REFERENCE_DATA_UNIT_KEY,
    optionKind: "sets",
  });
  expect(option).toMatchObject({ value: "TSP", label: "Time Spiral" });
  const deniedFetch = vi.fn<typeof fetch>(async () => {
    throw new Error("Live fetch denied.");
  });
  const adapter = createMtgjsonProviderAdapter({ fetch: deniedFetch });
  const planImport = vi.spyOn(adapter, "planImport");
  const scryfall = offlineAdapter("scryfall");
  const tcgplayer = realTcgplayerAdapter();
  const planningCalls = [planImport, vi.spyOn(scryfall, "planImport")];
  const fixture = {
    deniedFetch,
    planImport,
    tcgplayerCalls: tcgplayer.calls,
    previewCatalogSyncScope: vi.fn<Parameters<typeof createScopeSyncBatchPlanner>[0]["previewCatalogSyncScope"]>(
      async (input) => {
        const callsBefore = planningCalls.map((call) => call.mock.calls.length);
        const result = await previewCatalogSyncProviderParticipation({
          ...input,
          acceptedScopeMappings: (input.acceptedScopeMappings ?? []).map((mapping) =>
            mapping.unitKey === "tcgplayer:mtg:sealed-product:source-observation-import"
              ? { ...mapping, sealedCoordinates: { productLineId: 1, setNameId: 321, searchName: "Time Spiral" } }
              : mapping,
          ),
          providerProfileVersions: providerProfiles,
          providerAdapterRegistry: new ProviderAdapterRegistry([adapter, scryfall, tcgplayer.adapter]),
        });
        if (input.acceptedScopeMappings?.length === 0) {
          expect(planningCalls.map((call) => call.mock.calls.length)).toEqual(callsBefore);
          expect(result.units.every((unit) => unit.childExecutionScope === null)).toBe(true);
        }
        return result;
      },
    ),
    unitKeys: profiles.map(unitKeyForCatalogProviderProfileVersion).sort(),
    records: [scopeRecord("scope_synthetic_magic_tsp")],
    mappings: profiles.map(
      (profile): ProviderScopeMappingRow => ({
        mapping_id: `synthetic-${profile.profileKey}`,
        scope_record_id: "scope_synthetic_magic_tsp",
        provider_key: profile.providerKey,
        unit_key: unitKeyForCatalogProviderProfileVersion(profile),
        product_line_id: profile.providerKey === "tcgplayer" ? "1" : null,
        series_id: null,
        set_id: null,
        set_name:
          profile.providerKey === "mtgjson"
            ? option!.value
            : profile.providerKey === "scryfall"
              ? option!.value.toLowerCase()
              : option!.label,
        language_coordinates: {},
        confidence: "exact",
        review_status: "accepted",
        provenance: {},
        evidence: {},
        last_actor: null,
        last_reason: null,
        policy_version: "synthetic",
        proposed_at: timestamp,
        reviewed_at: timestamp,
        updated_at: timestamp,
      }),
    ),
    resolve: () => planner.resolve({ selection, budget: { creditedProviderRequestLimits: { scrydex: 0 } }, context }),
  };
  const db: PgQueryable = {
    async query<Row>(sql: string, values?: readonly unknown[]) {
      if (sql.includes("FROM catalog_scope_records")) {
        expect(sql).toContain("lifecycle_status = 'active'");
        expect(sql).toContain("LIMIT 5001");
        expect(sql).not.toContain("scope_record_id = ANY");
        expect(values).toEqual(["magic", "set"]);
        return { rows: fixture.records as Row[] };
      }
      expect(sql).toContain("FROM catalog_provider_scope_mappings");
      expect(sql).toContain("review_status IN ('accepted', 'auto-accepted')");
      expect(values).toEqual([fixture.records.map((record) => record.scope_record_id)]);
      return { rows: fixture.mappings as Row[] };
    },
  };
  const planner = createScopeSyncBatchPlanner({
    db,
    now: () => timestamp,
    previewCatalogSyncScope: fixture.previewCatalogSyncScope,
  });
  return fixture;
}

// The production TCGplayer adapter, which declares no server import planning,
// with every transport-facing method spied so planning can prove it never calls one.
function realTcgplayerAdapter() {
  const adapter = createTcgplayerProviderAdapter({
    loadProfileVersions: async () =>
      catalogProviderIntegrationProfileVersions.filter((version) => version.providerKey === "tcgplayer"),
  });
  const methods = [
    "planImport",
    "listOptions",
    "fetchPayloads",
    "getCredentialReadiness",
    "getTransportDiagnostics",
  ] as const;
  return { adapter, calls: methods.map((method) => [method, vi.spyOn(adapter, method)] as const) };
}

function expectNoAdapterCalls(calls: ReturnType<typeof realTcgplayerAdapter>["calls"]) {
  for (const [method, spy] of calls) {
    expect(spy, method).not.toHaveBeenCalled();
  }
}

function offlineAdapter(providerKey: string): ProviderAdapter {
  return {
    providerKey,
    capabilities: { supportsOptionQueries: true, supportsImportPlanning: true, supportsPayloadFetch: true },
    listIntegrationUnits: async () => [],
    listOptions: async () => ({ items: [] }),
    planImport: async (scope) => ({
      unitKey: scope.unitKey,
      planKey: `synthetic:${scope.unitKey}`,
      scope,
      estimatedPayloads: 1,
      transportSteps: [],
    }),
    fetchPayloads: async function* () {
      throw new Error("Payload fetch denied.");
    },
    getCredentialReadiness: async () => [],
    getTransportDiagnostics: async () => [],
  };
}

function scopeRecord(id: string): CatalogScopeRecordRow {
  return {
    scope_record_id: id,
    product_domain: "magic",
    scope_kind: "set",
    reference_type_key: "magic-set",
    reference_record_id: "ref_synthetic_tsp",
    reference_record_key: "TSP",
    name_i18n: {},
    name: "Time Spiral",
    parent_scope_record_id: null,
    product_line_scope_record_id: null,
    series_scope_record_id: null,
    release_date: "2006-10-06",
    official_set_code: "TSP",
    language_editions: [],
    attributes: {},
    relationships: {},
    lifecycle_status: "active",
    updated_at: timestamp,
  };
}
