import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { describe, expect, it, vi } from "vitest";
import type { ProviderScopeMappingRow } from "../../../../provider-scope-mapping/read-model/queries";
import { listPlacingProviderScopeMappings } from "./placing-scope-mappings";

const sealedUnit = "tcgplayer:mtg:sealed-product:source-observation-import";
const singleUnit = "tcgplayer:mtg:single-card:source-observation-import";

function mapping(id: string, setName: string, unitKey = sealedUnit): ProviderScopeMappingRow {
  return {
    mapping_id: id,
    scope_record_id: `ref_${id}`,
    provider_key: "tcgplayer",
    unit_key: unitKey,
    product_line_id: "1",
    series_id: null,
    set_id: null,
    set_name: setName,
    language_coordinates: { languageCode: "en" },
    review_status: "accepted",
    updated_at: "2026-12-27T00:00:00.000Z",
  } as ProviderScopeMappingRow;
}

function listedSet(clean: string, label: string, id: string) {
  return { unit_key: sealedUnit, external_id: clean, label, product_line_id: "1", set_name_id: id };
}

function database(mappings: readonly ProviderScopeMappingRow[], sets: readonly ReturnType<typeof listedSet>[]) {
  const query = vi.fn(async (sql: string) => {
    const rows = sql.includes("FROM catalog_provider_scope_mappings") ? mappings : sets;
    return { rows, rowCount: rows.length };
  });
  return { query, db: { query } as unknown as PgQueryable };
}

describe("the mappings that place Source Observations", () => {
  it("adds the listed set's id to a sealed mapping that holds the clean set name", async () => {
    const m11 = mapping("m11", "Magic 2011 M11");
    const eoe = mapping("eoe", "Edge of Eternities");
    const { db, query } = database(
      [m11, eoe],
      [
        listedSet("Magic 2011 M11", "Magic 2011 (M11)", "69"),
        listedSet("Edge of Eternities", "Edge of Eternities", "24233"),
      ],
    );

    await expect(listPlacingProviderScopeMappings(db, ["tcgplayer"])).resolves.toEqual([
      m11,
      eoe,
      { ...m11, set_id: "69", set_name: null },
      { ...eoe, set_id: "24233", set_name: null },
    ]);
    // Both sets are read at once, and an import locks none of them.
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]![0]).not.toContain("FOR SHARE");
  });

  it.each([
    ["is not listed", []],
    ["names two listed sets", [listedSet("Beta", "Limited", "1"), listedSet("Limited", "Alpha", "2")]],
    ["has no usable id", [listedSet("Limited", "Alpha", "")]],
  ])("adds nothing when the name %s", async (_case, sets) => {
    const row = mapping("limited", "Limited");
    const { db } = database([row], sets);
    await expect(listPlacingProviderScopeMappings(db, ["tcgplayer"])).resolves.toEqual([row]);
  });

  it("reads no set names for mappings of single cards", async () => {
    const row = mapping("m11", "Magic 2011 M11", singleUnit);
    const { db, query } = database([row], []);
    await expect(listPlacingProviderScopeMappings(db, ["tcgplayer"])).resolves.toEqual([row]);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
