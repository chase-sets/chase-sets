import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryResult } from "@chase-sets/event-core-postgres";
import { expect, it } from "vitest";
import { buildDiscoverySearchItemProjectionHandlers } from "./projection";

const item = "catalog.item-item-2";
const blueprint = "catalog.blueprint-bp";
const dimension = "catalog.dimension-dim";
const reference = "catalog.reference-record-ref";
const category = "catalog.category-cat";
const other = "unrelated-stream";
const line = {
  lineId: "l",
  containerCatalogItemId: "outer",
  containerProductId: "edition",
  containedCatalogItemId: "inner",
  containedProductId: null,
  contentTypeId: "part",
  resolutionStatus: "resolved",
};

const cases: [string, string, Record<string, unknown>][] = [
  [
    "catalog-item.created",
    other,
    {
      itemId: "item",
      title: { defaultLocale: "de", values: { de: "Zwei", en: " Café & Foil " }, extra: true },
      subtitle: "  ",
      description: [1, null, [false, {}]],
      languageCode: null,
    },
  ],
  ["catalog-item.created", other, { itemId: "empty", title: null, subtitle: false, languageCode: "" }],
  [
    "catalog-item.created",
    other,
    {
      itemId: "i",
      title: 1e-7,
      subtitle: { defaultLocale: "en", values: {} },
      description: { defaultLocale: "fr", values: { en: null, fr: "French" } },
    },
  ],
  ["catalog-item.blueprint-assigned", item, { blueprintId: "bp", itemId: "ignored" }],
  ["catalog-item.field-value-set", item, { fieldId: "f", value: { record: ["ref", null] } }],
  ["catalog-item.field-value-set", item, { fieldId: "f", value: null }],
  ["catalog-item.field-value-set", item, { fieldId: "f" }],
  ["catalog-item.field-value-cleared", item, { fieldId: "f" }],
  ["catalog-item.category-assigned", item, { categoryId: "cat" }],
  ["catalog-item.category-removed", item, { categoryId: "cat" }],
  ["catalog-item.published", item, {}],
  [
    "catalog-item.display-identity-resolved",
    other,
    { catalogItemId: "sku", title: " Café ", subtitle: "\ufeff  Foil\u2029", badges: [{ code: "x" }] },
  ],
  ["catalog-item.display-identity-resolved", other, { catalogItemId: "sku", title: "", subtitle: "  ", badges: {} }],
  [
    "catalog-item.aliases-resolved",
    other,
    { catalogItemId: "sku", aliasLanguageCode: "ja", aliases: [{ text: "alias" }] },
  ],
  ["catalog-item.aliases-resolved", other, { catalogItemId: "sku", aliasLanguageCode: "ja", aliases: false }],
  [
    "product-contents.resolved",
    other,
    {
      containerCatalogItemId: "box",
      containerProductId: null,
      lines: [
        { resolutionStatus: "unresolved" },
        { ...line, containedCatalogItemId: "" },
        { ...line, contentTypeDiscoverySearchWeight: 2 },
        { ...line, contentTypeDiscoverySearchWeight: -1 },
        { ...line, lineId: "m", contentTypeDiscoverySearchWeight: "0.7" },
        { ...line, lineId: "n", contentTypeDiscoverySearchWeight: 0.65 },
      ],
    },
  ],
  [
    "catalog-item.metadata-revised",
    item,
    { description: { defaultLocale: "es", values: { de: "first", fr: "last" } } },
  ],
  ["catalog-item.metadata-revised", item, { description: false }],
  ["catalog-item.tags-set", item, { tags: ["A", "a", "A"] }],
  ["catalog-item.image-urls-set", item, { imageUrls: ["img"] }],
  ["catalog-item.product-asset-sets-set", item, { productAssetSets: [{ id: "asset" }] }],
  ["catalog-item.product-asset-sets-set", item, { productAssetSets: 42 }],
  ["catalog-item.image-fallback-set", item, { imageFallback: { kind: "parent" } }],
  ["catalog-item.image-fallback-cleared", item, {}],
  ["catalog-item.retired", item, {}],
  ["catalog-item.archived", item, {}],
  [
    "blueprint.created",
    other,
    { blueprintId: "bp", name: { defaultLocale: "en", values: { fr: "first", "9": "nine", "2": "two" } } },
  ],
  ["blueprint.revised", blueprint, { name: { key: "raw" } }],
  [
    "blueprint.dimensions-set",
    blueprint,
    {
      dimensionRules: [
        { dimensionId: "a", required: false },
        { dimensionId: "b", allowedOptionIds: "oops", appliesWhen: false },
        { dimensionId: "a", required: "false", allowedOptionIds: ["x", 1, "z"], appliesWhen: [{}] },
      ],
    },
  ],
  ["field.created", other, { fieldId: "f", name: true, key: null, valueType: null }],
  [
    "field.configured",
    "catalog.field-f",
    { key: "k", valueType: "", behavior: { filterable: [], searchable: 0, sortable: {} } },
  ],
  [
    "reference-record.created",
    other,
    { referenceRecordId: "ref", typeKey: "set", key: "A & B", attributes: null, relationships: {} },
  ],
  [
    "reference-record.revised",
    reference,
    { typeKey: "expansion", key: "Édition", name: "display", attributes: { a: 1 }, relationships: [{ id: "x" }] },
  ],
  ["reference-record.revised", reference, { typeKey: "other", key: "non-browsable" }],
  ["reference-record.published", reference, {}],
  ["reference-record.deprecated", reference, {}],
  ["reference-record.archived", reference, {}],
  ["dimension.created", other, { dimensionId: "dim", name: "Size", valueKind: null }],
  ["dimension.revised", dimension, { dimensionId: "ignored", valueKind: "numeric" }],
  ["dimension.option-added", dimension, { optionId: "x", code: null, displayOrder: null, status: null }],
  ["dimension.option-added", dimension, { optionId: "y", numericValue: 1 }],
  [
    "dimension.option-revised",
    dimension,
    { optionId: "x", code: "xl", label: 123, displayOrder: -3, numericValue: 1.5, status: "inactive" },
  ],
  [
    "dimension.option-added",
    dimension,
    { optionId: "z", appliesWhen: [{ dimensionId: "form", optionIds: ["slab"] }, { dimensionId: "lang" }] },
  ],
  ["dimension.option-revised", dimension, { optionId: "z", appliesWhen: [] }],
  ["dimension.option-revised", dimension, { optionId: "z", appliesWhen: null }],
  ["dimension.options-reordered", dimension, { optionIds: ["x", "y", "x"] }],
  ["category.created", other, { categoryId: "cat", name: "A" }],
  ["category.revised", category, { categoryId: "ignored", name: "Changed" }],
  ["category.published", category, {}],
  ["category.deprecated", category, {}],
  ["category.archived", category, {}],
];

// Record actual helper binds, not a second implementation of the decoder.
// Reads return an old slug but no dependent items. Discard document work
// (including its wall clock) after the mirror mutations.
it("pins every incumbent search mirror mutation for the Rust planner", async () => {
  const writes: unknown[][] = [];
  const handlers = buildDiscoverySearchItemProjectionHandlers({
    async query<Row>(sql: string, values: readonly unknown[] = []): Promise<PgQueryResult<Row>> {
      if (sql.startsWith("SELECT slug FROM")) return { rows: [{ slug: "before" } as Row] };
      const match =
        /^(INSERT INTO|UPDATE|DELETE FROM) discovery_(search_catalog_\w+|search_product_contents|slug_redirects)\b/u.exec(
          sql.trim(),
        );
      if (match && !sql.startsWith("UPDATE discovery_search_product_contents")) {
        const column = match[1] === "UPDATE" ? /SET\s+(\w+)/u.exec(sql)?.[1] : undefined;
        const target = [match[2], column].filter(Boolean).join(".");
        // The two text binds are built from a contained item's document, not the fact.
        const params =
          match[2] === "search_product_contents" && match[1] === "INSERT INTO"
            ? [...values.slice(0, 7), values[9]]
            : values;
        writes.push([target, ...params]);
      }
      return { rows: [], rowCount: 1 };
    },
  });
  expect([...new Set(cases.map(([name]) => "catalog." + name))].sort()).toEqual(Object.keys(handlers).sort());
  const records: string[] = [];
  for (const [name, streamId, data] of cases) {
    const type = "catalog." + name;
    const event = buildTransportEvent(type, data, {
      streamId,
      globalPosition: "9007199254740993",
      timing: { occurredAt: "2025-01-01T00:00:00Z", recordedAt: "2026-01-01T00:00:00Z" },
    });
    await handlers[type]!(event);
    expect(writes.length, type).toBeGreaterThan(0);
    records.push(
      JSON.stringify({
        type,
        streamId,
        data,
        timing: { recordedAt: event.timing.recordedAt },
        globalPosition: event.globalPosition,
        writes,
      }),
    );
    writes.length = 0;
  }
  await expect(records.join("\n") + "\n").toMatchFileSnapshot("./search-projection-backend/handler-binds.ndjson");
});

it.each([
  ["blueprint.dimensions-set", blueprint, { dimensionRules: {} }],
  ["dimension.options-reordered", dimension, { optionIds: null }],
  ["catalog-item.display-identity-resolved", other, { catalogItemId: "i", title: "x", subtitle: false }],
  ["catalog-item.published", category, {}],
] as const)("rejects malformed %s at the incumbent boundary", async (kind, streamId, data) => {
  const handlers = buildDiscoverySearchItemProjectionHandlers({ query: async () => ({ rows: [] }) });
  const type = "catalog." + kind;
  await expect(handlers[type]!(buildTransportEvent(type, data, { streamId }))).rejects.toThrow();
});
