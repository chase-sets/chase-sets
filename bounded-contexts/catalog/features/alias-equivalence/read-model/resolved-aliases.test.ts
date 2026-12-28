import { describe, expect, it } from "vitest";
import { ALIAS_RESOLVER_VERSION, resolveAliases, storeResolvedAliases } from "./resolved-aliases";

function publishableCatalogItemAliasRow(overrides: Record<string, unknown> = {}) {
  return {
    alias_hash: "hash-fr-1",
    catalog_item_id: "cat_1",
    target_field: "name",
    alias_text: "Dracaufeu",
    normalized_alias_text: "dracaufeu",
    alias_language_code: "fr",
    source_language_code: "en",
    alias_type: "official-equivalent",
    confidence: "high",
    review_status: "accepted",
    provider_key: "tcgdex",
    observation_id: "obs_1",
    source_category: "provider-same-id-localized-endpoint",
    source_profile_key: "pokemon-tcg",
    source_profile_version: "2026.06.03",
    mapping_fingerprint: "fp-1",
    evidence: {},
    last_actor: "usr_1",
    last_reason: null,
    policy_version: "alias-source-governance-v1",
    proposed_at: "2026-06-16T00:00:00.000Z",
    reviewed_at: "2026-06-16T00:00:00.000Z",
    updated_at: "2026-06-16T00:00:00.000Z",
    ...overrides,
  };
}

function resolverDb(options: { publishableRows?: Record<string, unknown>[]; fanOut?: number }) {
  return {
    async query<T>(sql: string): Promise<{ rows: T[] }> {
      if (sql.includes("COUNT(DISTINCT catalog_item_id)")) {
        return { rows: [{ count: String(options.fanOut ?? 1) }] as T[] };
      }
      if (sql.includes("FROM catalog_item_aliases") && sql.includes("review_status = ANY")) {
        return { rows: (options.publishableRows ?? []) as T[] };
      }
      if (sql.includes("FROM catalog_reference_record_aliases") && sql.includes("review_status = ANY")) {
        return { rows: (options.publishableRows ?? []) as T[] };
      }
      return { rows: [] };
    },
  };
}

describe("resolved alias facts", () => {
  it("folds publishable aliases into one fact per language with a deterministic hash", async () => {
    const db = resolverDb({
      publishableRows: [
        publishableCatalogItemAliasRow(),
        publishableCatalogItemAliasRow({
          alias_hash: "hash-ja-1",
          alias_text: "リザードン",
          normalized_alias_text: "リザードン",
          alias_language_code: "ja",
          alias_type: "provider-localized-name",
        }),
      ],
      fanOut: 1,
    });

    const resolved = await resolveAliases(db, "catalog-item", "cat_1", []);

    expect(resolved.map((fact) => fact.aliasLanguageCode).sort()).toEqual(["fr", "ja"]);
    const fr = resolved.find((fact) => fact.aliasLanguageCode === "fr");
    expect(fr?.aliases).toEqual([
      expect.objectContaining({ aliasHash: "hash-fr-1", aliasText: "Dracaufeu", broad: false }),
    ]);
    expect(fr?.resolverVersion).toBe(ALIAS_RESOLVER_VERSION);
    expect(fr?.resolvedAliasHash).toMatch(/^[0-9a-f]{64}$/);

    // The fact hash is stable across re-resolution of identical evidence.
    const again = await resolveAliases(db, "catalog-item", "cat_1", []);
    expect(again.find((fact) => fact.aliasLanguageCode === "fr")?.resolvedAliasHash).toBe(fr?.resolvedAliasHash);
  });

  it("marks an alias text broad when it fans out to multiple Catalog Items", async () => {
    const db = resolverDb({
      publishableRows: [
        publishableCatalogItemAliasRow({
          alias_hash: "hash-pikachu",
          alias_text: "Pikachu",
          normalized_alias_text: "pikachu",
          alias_language_code: "en",
          alias_type: "species-name",
        }),
      ],
      fanOut: 7,
    });

    const resolved = await resolveAliases(db, "catalog-item", "cat_1", []);
    expect(resolved[0]?.aliases[0]?.broad).toBe(true);
  });

  it("retracts a published language that has no publishable alias left, and only that one", async () => {
    const published = await resolveAliases(
      resolverDb({ publishableRows: [publishableCatalogItemAliasRow({ alias_language_code: "ja" })] }),
      "catalog-item",
      "cat_1",
      [],
    );

    const resolved = await resolveAliases(
      resolverDb({ publishableRows: [publishableCatalogItemAliasRow()] }),
      "catalog-item",
      "cat_1",
      ["fr", "ja"],
    );

    expect(resolved.map((fact) => [fact.aliasLanguageCode, fact.aliases.length])).toEqual([
      ["fr", 1],
      ["ja", 0],
    ]);
    // The empty fact carries its own hash, so it differs from the published one.
    expect(resolved[1]?.resolvedAliasHash).toMatch(/^[0-9a-f]{64}$/);
    expect(resolved[1]?.resolvedAliasHash).not.toBe(published[0]?.resolvedAliasHash);
  });

  it("resolves to nothing when no alias is publishable and none was published", async () => {
    await expect(resolveAliases(resolverDb({}), "catalog-item", "cat_1", [])).resolves.toEqual([]);
  });

  it("stores each fact as JSON keyed by target and language, and drops the other languages", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    const facts = await resolveAliases(
      resolverDb({ publishableRows: [publishableCatalogItemAliasRow()] }),
      "catalog-item",
      "cat_1",
      [],
    );
    const db = {
      async query(sql: string, params?: readonly unknown[]) {
        calls.push({ sql, params: params ?? [] });
        return { rows: [] };
      },
    };

    await storeResolvedAliases(db, "catalog-item", "cat_1", facts, "2026-06-16T00:00:00.000Z");

    expect(calls).toHaveLength(2);
    expect(calls[0]?.sql).toContain("DELETE FROM catalog_item_resolved_aliases");
    expect(calls[0]?.params).toEqual(["cat_1", ["fr"]]);
    expect(calls[1]?.sql).toContain("INSERT INTO catalog_item_resolved_aliases");
    expect(calls[1]?.params.slice(0, 2)).toEqual(["cat_1", "fr"]);
    expect(JSON.parse(calls[1]?.params[2] as string)).toEqual([expect.objectContaining({ aliasHash: "hash-fr-1" })]);
  });
  it("resolves reference-record set-equivalent aliases into a fact", async () => {
    const db = resolverDb({
      publishableRows: [
        publishableCatalogItemAliasRow({
          alias_hash: "hash-set-1",
          alias_text: "トリプレットビート",
          normalized_alias_text: "トリプレットビート",
          alias_language_code: "ja",
          alias_type: "set-equivalent",
        }),
      ],
    });

    const resolved = await resolveAliases(db, "reference-record", "ref_1", []);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]?.targetId).toBe("ref_1");
    expect(resolved[0]?.aliases[0]?.aliasType).toBe("set-equivalent");
  });
});
