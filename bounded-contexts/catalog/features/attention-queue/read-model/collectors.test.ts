import { describe, expect, it } from "vitest";
import { translationCatalogs } from "@chase-sets/localization";
import type { TranslationCatalog } from "@chase-sets/localization/core";
import type { CatalogAliasCandidateRow } from "../../alias-equivalence/read-model/queries";
import type { ProviderScopeMappingRow } from "../../provider-scope-mapping/read-model/queries";
import type { CatalogScopeRecordRow } from "../../scope-registry/read-model/queries";
import type { CatalogMergeCandidateAttentionRow } from "../../source-observations/read-model/queries";
import type { CatalogIntegrationControlPlaneUnitReadiness } from "../../source-observations/api/runtime";
import type { CatalogIntegrationUnitActivity } from "../../source-observations/api/admin-control-plane-overview";
import { catalogAttentionQueueEnglishTranslations } from "../ui/localization/locales/en";
import { t } from "../ui/localization/translator";
import type { CatalogAttentionItem } from "./attention-item";
import {
  collectAliasCandidateItems,
  collectImportJobItems,
  collectMergeConflictItems,
  collectMissingRequiredFieldItems,
  collectProviderHealthItems,
  collectStaleScopeSyncItems,
  collectUnmappedScopeItems,
} from "./collectors";
import type { CatalogMissingFieldAttentionRow } from "./missing-field-queries";

function scopeMapping(overrides: Partial<ProviderScopeMappingRow>): ProviderScopeMappingRow {
  return {
    mapping_id: "map-1",
    scope_record_id: "scope-1",
    provider_key: "tcgplayer",
    unit_key: "pokemon-sealed",
    product_line_id: null,
    series_id: null,
    set_id: "sv1",
    set_name: "Scarlet & Violet",
    language_coordinates: {},
    confidence: "candidate",
    review_status: "proposed",
    provenance: {},
    evidence: {},
    last_actor: null,
    last_reason: null,
    policy_version: "v1",
    proposed_at: "2026-07-01T00:00:00.000Z",
    reviewed_at: null,
    updated_at: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("collectUnmappedScopeItems", () => {
  it("surfaces only proposed mappings as warning items", () => {
    const items = collectUnmappedScopeItems([
      scopeMapping({ mapping_id: "m1", review_status: "proposed" }),
      scopeMapping({ mapping_id: "m2", review_status: "accepted" }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]!.itemKey).toBe("unmapped-scope:m1");
    expect(items[0]!.severity).toBe("warning");
    expect(items[0]!.resolution.mode).toBe("drawer");
  });

  it("carries the exact scope destination identity", () => {
    const item = collectUnmappedScopeItems([
      scopeMapping({ mapping_id: "mapped-1", scope_record_id: "scope/one" }),
    ])[0]!;
    expect(item.itemKey).toBe("unmapped-scope:mapped-1");
    expect(item.resolution.fields).toMatchObject({ mappingId: "mapped-1", scopeRecordId: "scope/one" });
    expect(item.resolution.href).toBe("/catalog/scopes/scope%2Fone");
  });
});

function mergeCandidate(overrides: Partial<CatalogMergeCandidateAttentionRow>): CatalogMergeCandidateAttentionRow {
  return {
    candidate_id: "cand-1",
    scope_record_id: null,
    status: "has-conflicts",
    status_reason: null,
    blocking_conflict_count: 0,
    created_at: "2026-07-01T00:00:00.000Z",
    updated_at: "2026-07-02T00:00:00.000Z",
    stale_at: null,
    observation_count: 3,
    ...overrides,
  };
}

describe("collectMergeConflictItems", () => {
  it("maps has-conflicts to critical and stale to warning; skips resolved statuses", () => {
    const items = collectMergeConflictItems([
      mergeCandidate({
        candidate_id: "c1",
        status: "has-conflicts",
        blocking_conflict_count: 1,
      }),
      mergeCandidate({ candidate_id: "c2", status: "stale", stale_at: "2026-07-03T00:00:00.000Z" }),
      mergeCandidate({ candidate_id: "c3", status: "ready" }),
      mergeCandidate({ candidate_id: "c4", status: "promoted" }),
    ]);
    expect(items.map((entry) => entry.itemKey)).toEqual(["merge-conflict:c1", "merge-conflict:c2"]);
    expect(items[0]!.severity).toBe("critical");
    expect(items[0]!.titleParams).toEqual({ candidate: "c1", conflicts: 1 });
    expect(items[0]!.detailParams).toEqual({ reason: "", observations: 3 });
    expect(items[1]!.severity).toBe("warning");
    expect(items[1]!.observedAt).toBe("2026-07-03T00:00:00.000Z");
  });

  it("carries the scope destination and marks a conflict without scope identity unavailable", () => {
    const [mapped, unavailable] = collectMergeConflictItems([
      mergeCandidate({ candidate_id: "mapped", scope_record_id: "scope-1" }),
      mergeCandidate({ candidate_id: "missing" }),
    ]);
    expect(mapped!.resolution.href).toBe("/catalog/scopes/scope-1");
    expect(unavailable!.resolution.unavailable).toBe(true);
    expect(unavailable!.resolution.href).toBeUndefined();
  });
});

function unitReadiness(
  overrides: Partial<CatalogIntegrationControlPlaneUnitReadiness>,
): CatalogIntegrationControlPlaneUnitReadiness {
  return {
    unitKey: "pokemon-sealed",
    providerKey: "tcgplayer",
    displayName: "Pokémon Sealed",
    productDomain: "pokemon",
    productForm: "sealed",
    ingestionPurpose: null,
    profileVersion: "v1",
    semanticReadiness: "ready",
    credentialReadiness: "ready",
    credentialReadinessState: "configured",
    credentialRequirement: "required",
    credentialDiagnosticCode: null,
    transportReadiness: "ready",
    fixtureValidationStatus: "ready",
    dryRunStatus: "completed",
    observationFacts: 0,
    diagnosticCounts: { info: 0, warning: 0, error: 0 },
    diagnostics: [],
    latestDiagnosticText: null,
    dryRunEvidence: [],
    ...overrides,
  };
}

describe("collectProviderHealthItems", () => {
  it("flags blocked / error-severity units as critical and ignores ready units", () => {
    const items = collectProviderHealthItems(
      [
        unitReadiness({ unitKey: "u1", credentialReadiness: "blocked", credentialReadinessState: "expired" }),
        unitReadiness({ unitKey: "u2", transportReadiness: "blocked" }),
        unitReadiness({ unitKey: "u3", diagnosticCounts: { info: 0, warning: 0, error: 2 } }),
        unitReadiness({ unitKey: "u4" }),
      ],
      { generatedAt: "2026-07-09T00:00:00.000Z" },
    );
    expect(items.map((entry) => entry.detailParams.blocker)).toEqual(["credential", "transport", "diagnostic"]);
    expect(items.every((entry) => entry.severity === "critical")).toBe(true);
  });

  it("carries the provider and unit destination", () => {
    const item = collectProviderHealthItems(
      [unitReadiness({ providerKey: "tcgdex", unitKey: "tcgdex:card", credentialReadiness: "blocked" })],
      { generatedAt: "2026-07-09T00:00:00.000Z" },
    )[0]!;
    expect(item.itemKey).toBe("provider-health:tcgdex:tcgdex:card");
    expect(item.resolution.href).toBe("/catalog/providers/tcgdex?unitKey=tcgdex%3Acard");
  });
});

function unitActivity(
  overrides: Partial<CatalogIntegrationUnitActivity["recentJobs"][number]>,
): CatalogIntegrationUnitActivity {
  return {
    unitKey: "pokemon-sealed" as CatalogIntegrationUnitActivity["unitKey"],
    recentJobs: [
      {
        jobId: "job-1",
        syncRunId: null,
        action: "import",
        operatorStatus: "failed",
        phase: "failed",
        completed: 0,
        total: 10,
        unitKey: "pokemon-sealed" as CatalogIntegrationUnitActivity["unitKey"],
        providerKey: "tcgplayer",
        importScope: "en:pokemon:sv1",
        profileVersion: "v1",
        profileSnapshot: null,
        reapplyProfileMode: null,
        result: null,
        startedAt: "2026-07-08T00:00:00.000Z",
        createdAt: "2026-07-08T00:00:00.000Z",
        summary: "failed import",
        ...overrides,
      },
    ],
  };
}

describe("collectImportJobItems", () => {
  it("maps failed jobs to critical and partial/stale to warning; skips completed", () => {
    const items = collectImportJobItems([
      unitActivity({ jobId: "j-failed", operatorStatus: "failed" }),
      unitActivity({ jobId: "j-partial", operatorStatus: "partial" }),
      unitActivity({ jobId: "j-stale", operatorStatus: "stale" }),
      unitActivity({ jobId: "j-ok", operatorStatus: "completed" }),
    ]);
    expect(items.map((entry) => `${entry.itemKey}:${entry.severity}`)).toEqual([
      "import-job:j-failed:critical",
      "import-job:j-partial:warning",
      "import-job:j-stale:warning",
    ]);
  });

  it("carries the selected job destination identity", () => {
    const item = collectImportJobItems([
      unitActivity({ jobId: "job/failed", providerKey: "tcgdex", unitKey: "tcgdex:card" }),
    ])[0]!;
    expect(item.resolution.fields).toMatchObject({
      jobId: "job/failed",
      providerKey: "tcgdex",
      unitKey: "tcgdex:card",
    });
    expect(item.resolution.href).toBe("/catalog/providers/tcgdex?jobId=job%2Ffailed");
  });
});

function aliasCandidate(overrides: Partial<CatalogAliasCandidateRow>): CatalogAliasCandidateRow {
  return {
    alias_hash: "hash-1",
    target_kind: "catalog-item",
    target_id: "item-1",
    target_key: "item-1",
    alias_text: "Charizard",
    normalized_alias_text: "charizard",
    alias_language_code: "en",
    source_language_code: null,
    alias_type: "printed-name" as CatalogAliasCandidateRow["alias_type"],
    confidence: "candidate",
    review_status: "pending",
    provider_key: "tcgplayer",
    observation_id: null,
    source_category: "import",
    source_profile_key: "profile",
    source_profile_version: "v1",
    mapping_fingerprint: "fp",
    evidence: {},
    first_observed_at: "2026-07-06T00:00:00.000Z",
    updated_at: "2026-07-06T00:00:00.000Z",
    ...overrides,
  };
}

describe("collectAliasCandidateItems", () => {
  it("never offers row or bulk commands for unresolved item or reference aliases", () => {
    expect(
      collectAliasCandidateItems([
        aliasCandidate({ target_id: null }),
        aliasCandidate({ target_kind: "reference-record", target_id: null }),
      ]),
    ).toEqual([]);
  });

  it("surfaces pending candidates as info with inline accept + reject", () => {
    const items = collectAliasCandidateItems([
      aliasCandidate({ alias_hash: "h1", review_status: "pending" }),
      aliasCandidate({ alias_hash: "h2", review_status: "auto-accepted" }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]!.severity).toBe("info");
    expect(items[0]!.resolution.intent).toBe("alias.accept");
    expect(items[0]!.secondaryResolutions[0]!.intent).toBe("alias.reject");
    expect(items[0]!.secondaryResolutions[0]!.requiresReason).toBe(true);
  });

  it("keeps alias metadata compatible while the mounted form submits entity-scoped ids", () => {
    const item = collectAliasCandidateItems([aliasCandidate({ alias_hash: "h1" })])[0]!;
    expect(item.resolution.intent).toBe("alias.accept");
    expect(item.secondaryResolutions[0]!.intent).toBe("alias.reject");
    expect(item.resolution.fields).toEqual({
      aliasHashes: "h1",
      targetKind: "catalog-item",
      targetId: "item-1",
      targetKey: "item-1",
    });
    expect(item.secondaryResolutions[0]!.fields).toEqual(item.resolution.fields);
  });

  it("renders the alias type in the detail through the real translator", () => {
    const item = collectAliasCandidateItems([
      aliasCandidate({
        alias_text: "Elsa",
        alias_type: "printed-name" as CatalogAliasCandidateRow["alias_type"],
        provider_key: "tcgplayer",
        confidence: "0.92",
      }),
    ])[0]!;
    const detail = t(item.detailKey, item.detailParams);

    expect(item.titleParams).toEqual({ alias: "Elsa" });
    expect(item.detailParams).toEqual({ provider: "tcgplayer", type: "printed-name", confidence: "0.92" });
    expect(detail).toBe("tcgplayer · printed-name · confidence 0.92");
    expect(detail).not.toContain("{type}");
  });
});

function scopeRecord(overrides: Partial<CatalogScopeRecordRow>): CatalogScopeRecordRow {
  return {
    scope_record_id: "scope-1",
    product_domain: "pokemon",
    scope_kind: "set",
    reference_type_key: "pokemon-set",
    reference_record_id: "ref-1",
    reference_record_key: "sv1",
    name_i18n: {},
    name: "Scarlet & Violet",
    parent_scope_record_id: null,
    product_line_scope_record_id: null,
    series_scope_record_id: null,
    release_date: null,
    official_set_code: null,
    language_editions: [],
    attributes: {},
    relationships: [],
    lifecycle_status: "active",
    updated_at: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("collectStaleScopeSyncItems", () => {
  it("flags active scope records past the freshness window", () => {
    const items = collectStaleScopeSyncItems(
      [
        scopeRecord({ scope_record_id: "s-old", updated_at: "2026-06-01T00:00:00.000Z", lifecycle_status: "active" }),
        scopeRecord({ scope_record_id: "s-fresh", updated_at: "2026-07-09T00:00:00.000Z", lifecycle_status: "active" }),
        scopeRecord({ scope_record_id: "s-draft", updated_at: "2026-06-01T00:00:00.000Z", lifecycle_status: "draft" }),
      ],
      { now: "2026-07-09T00:00:00.000Z", stalenessThresholdMs: 7 * 24 * 60 * 60 * 1000 },
    );
    expect(items.map((entry) => entry.itemKey)).toEqual(["stale-scope-sync:s-old"]);
    expect(items[0]!.severity).toBe("warning");
    expect(items[0]!.resolution.href).toBe("/catalog/scopes/s-old");
  });
});

function missingField(overrides: Partial<CatalogMissingFieldAttentionRow> = {}): CatalogMissingFieldAttentionRow {
  return {
    blueprint_id: "bp_card",
    blueprint_name: "Trading Card",
    set_id: "rr_sv1",
    set_name: "Scarlet & Violet",
    field_id: "fld_rarity",
    field_name: "Rarity",
    item_count: 412,
    set_name_finds_items: true,
    observed_at: "2026-07-07T00:00:00.000Z",
    ...overrides,
  };
}

describe("collectMissingRequiredFieldItems", () => {
  it("names the field and the set, counts the drafts, and is one warning per set, blueprint and field", () => {
    const [inSet, withoutSet] = collectMissingRequiredFieldItems([
      missingField(),
      missingField({ set_id: null, set_name: null, item_count: 1 }),
    ]);
    expect(inSet).toMatchObject({
      itemKey: "missing-required-field:bp_card:rr_sv1:fld_rarity",
      severity: "warning",
      titleParams: { field: "Rarity", set: "Scarlet & Violet" },
      detailParams: { blueprint: "Trading Card", count: 412 },
      observedAt: "2026-07-07T00:00:00.000Z",
    });
    expect(withoutSet).toMatchObject({
      itemKey: "missing-required-field:bp_card:no-set:fld_rarity",
      titleParams: { field: "Rarity" },
      resolution: { fields: { setId: "" } },
    });
  });

  it("narrows its link to the set's name only when that search finds every counted draft", () => {
    const list = "/catalog/catalog-items?status=draft&missingRequiredFields=true&hasSourceReferences=true";
    const [found, notFound, withoutSet] = collectMissingRequiredFieldItems([
      missingField(),
      missingField({ set_name_finds_items: false }),
      missingField({ set_id: null, set_name: null, set_name_finds_items: false }),
    ]);
    expect(found!.resolution.href).toBe(`${list}&blueprintId=bp_card&search=Scarlet+%26+Violet`);
    expect(notFound!.resolution.href).toBe(`${list}&blueprintId=bp_card`);
    expect(withoutSet!.resolution.href).toBe(`${list}&blueprintId=bp_card`);
  });
});

describe("attention destination matrix", () => {
  it("defines one exact destination or explicit unavailable state for every source kind", () => {
    const unmapped = collectUnmappedScopeItems([scopeMapping({ mapping_id: "m", scope_record_id: "s" })])[0]!;
    const mappedConflict = collectMergeConflictItems([mergeCandidate({ candidate_id: "c", scope_record_id: "s" })])[0]!;
    const unavailableConflict = collectMergeConflictItems([mergeCandidate({ candidate_id: "missing" })])[0]!;
    const health = collectProviderHealthItems(
      [unitReadiness({ providerKey: "tcgdex", unitKey: "unit", transportReadiness: "blocked" })],
      { generatedAt: "2026-07-09T00:00:00.000Z" },
    )[0]!;
    const job = collectImportJobItems([unitActivity({ jobId: "job", providerKey: "tcgdex" })])[0]!;
    const alias = collectAliasCandidateItems([aliasCandidate({ alias_hash: "alias" })])[0]!;
    const stale = collectStaleScopeSyncItems(
      [scopeRecord({ scope_record_id: "stale", updated_at: "2026-06-01T00:00:00.000Z" })],
      { now: "2026-07-09T00:00:00.000Z", stalenessThresholdMs: 7 * 24 * 60 * 60 * 1000 },
    )[0]!;
    const missing = collectMissingRequiredFieldItems([missingField({ set_name_finds_items: false })])[0]!;

    expect([
      unmapped.resolution.href,
      mappedConflict.resolution.href,
      health.resolution.href,
      job.resolution.href,
      stale.resolution.href,
      missing.resolution.href,
    ]).toEqual([
      "/catalog/scopes/s",
      "/catalog/scopes/s",
      "/catalog/providers/tcgdex?unitKey=unit",
      "/catalog/providers/tcgdex?jobId=job",
      "/catalog/scopes/stale",
      "/catalog/catalog-items?status=draft&missingRequiredFields=true&hasSourceReferences=true&blueprintId=bp_card",
    ]);
    expect(unavailableConflict.resolution).toMatchObject({ unavailable: true });
    expect(unavailableConflict.resolution.href).toBeUndefined();
    expect(alias.resolution.intent).toBe("alias.accept");
    expect(alias.secondaryResolutions[0]!.intent).toBe("alias.reject");
  });
});

// Reads placeholders from the canonical English message with the same token
// pattern the translator substitutes; a placeholder counts only when that
// message's own params supply a value the translator would substitute.
function missingMessageArguments(key: string, params: CatalogAttentionItem["titleParams"]): string[] {
  const templates: TranslationCatalog = catalogAttentionQueueEnglishTranslations;
  const template = templates[key];
  if (template === undefined) {
    return [`missing message ${key}`];
  }
  return [...template.matchAll(/\{([A-Za-z0-9_.-]+)\}/g)]
    .map((match) => match[1]!)
    .filter((token) => params[token] === undefined || params[token] === null);
}

describe("attention item messages", () => {
  const items = [
    ...collectUnmappedScopeItems([scopeMapping({})]),
    ...collectMergeConflictItems([
      mergeCandidate({
        candidate_id: "conflicted",
        status: "has-conflicts",
        status_reason: "title mismatch",
        blocking_conflict_count: 1,
      }),
      mergeCandidate({ candidate_id: "stale", status: "stale", status_reason: "source refreshed" }),
    ]),
    ...collectProviderHealthItems(
      [unitReadiness({ credentialReadiness: "blocked", credentialDiagnosticCode: "credential-expired" })],
      { generatedAt: "2026-07-09T00:00:00.000Z" },
    ),
    ...collectImportJobItems([unitActivity({})]),
    ...collectAliasCandidateItems([aliasCandidate({ alias_text: "Elsa", confidence: "0.92" })]),
    ...collectStaleScopeSyncItems([scopeRecord({})], {
      now: "2026-07-09T00:00:00.000Z",
      stalenessThresholdMs: 7 * 24 * 60 * 60 * 1000,
    }),
    ...collectMissingRequiredFieldItems([missingField(), missingField({ set_id: null, set_name: null })]),
  ];
  const messages = items.flatMap((item) => [
    { key: item.titleKey, params: item.titleParams },
    { key: item.detailKey, params: item.detailParams },
  ]);

  it("covers every canonical attention item message, including each kind's variants", () => {
    const canonicalItemKeys = Object.keys(translationCatalogs.en).filter((key) =>
      key.startsWith("catalog.features.attentionQueue.item."),
    );

    expect([...new Set(messages.map((message) => message.key))].sort()).toEqual(canonicalItemKeys.sort());
  });

  it("supplies every placeholder on that message's own params", () => {
    const uncovered = messages
      .map((message) => ({ key: message.key, missing: missingMessageArguments(message.key, message.params) }))
      .filter((entry) => entry.missing.length > 0);

    expect(uncovered).toEqual([]);
  });

  it("detects a detail placeholder missing from the detail params", () => {
    const alias = items.find((item) => item.kind === "alias-candidate")!;
    const detailWithoutType = Object.fromEntries(
      Object.entries(alias.detailParams).filter(([name]) => name !== "type"),
    );

    expect(missingMessageArguments(alias.detailKey, detailWithoutType)).toEqual(["type"]);
    expect(t(alias.detailKey, detailWithoutType)).toContain("{type}");
  });

  it("renders every kind's title and detail through the real translator", () => {
    expect(items.map((item) => [t(item.titleKey, item.titleParams), t(item.detailKey, item.detailParams)])).toEqual([
      ["Map Scarlet & Violet for tcgplayer", "Unit pokemon-sealed · confidence candidate"],
      ["Resolve 1 blocking conflicts on conflicted", "3 observations · title mismatch"],
      ["Refresh stale merge candidate stale", "3 observations · source refreshed"],
      ["Unblock Pokémon Sealed on tcgplayer", "Blocked by credential · credential-expired"],
      ["Import job job-1 is failed", "tcgplayer · import · en:pokemon:sv1"],
      ["Review alias Elsa", "tcgplayer · printed-name · confidence 0.92"],
      ["Re-sync Scarlet & Violet (pokemon)", "set · last refreshed 2026-06-01T00:00:00.000Z"],
      ["Rarity is missing in Scarlet & Violet", "Trading Card · drafts that can't be published: 412"],
      ["Rarity is missing on drafts without a set", "Trading Card · drafts that can't be published: 412"],
    ]);
  });

  it("resolves every computed action label through the Attention Queue translator", () => {
    const labels = new Set(
      items.flatMap((item) => [item.resolution, ...item.secondaryResolutions].map(({ labelKey }) => t(labelKey))),
    );
    expect(labels).toEqual(
      new Set([
        "Review mapping",
        "Resolve conflict",
        "Review health",
        "Review job",
        "Accept",
        "Reject",
        "Review scope",
        "Review drafts",
      ]),
    );
  });
});
