import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryResult } from "@chase-sets/event-core-postgres";
import { expect, it, vi } from "vitest";
import { buildDiscoverySearchItemProjectionHandlers } from "./projection";

const base = {
  catalog_item_id: "box",
  slug: "box-1",
  language_code: "ja",
  title: "  Café ΟΣ ガラム 日 ",
  subtitle: "Édition",
  title_i18n: { defaultLocale: "ja", values: { ja: "ガラム", en: "Cafe\u0301", "10": "十", "2": "二" } },
  subtitle_i18n: { defaultLocale: "en", values: { en: "Édition", fr: "Édition" } },
  display_badges: [{ code: "first", value: 1e-7 }],
  description: "  Printed in 日本語  ",
  description_i18n: { defaultLocale: "en", values: { en: "Printed", fr: "Imprimé" } },
  blueprint_id: "bp",
  status: "active",
  category_ids: ["z", "a", "z", "absent"],
  tags: ["Foil", "Foil", " "],
  image_urls: ["first", "first"],
  product_asset_sets: [{ urls: ["one", "two"] }],
  image_fallback: { kind: "parent" },
  updated_at: "2026-01-01T00:00:00Z",
  field_values: [
    { fieldId: "card", value: " 000042 " },
    { fieldId: "release_year", value: "2024" },
    { fieldId: "n", value: "-001.20" },
    { fieldId: "n", value: 1e-7 },
    { fieldId: "n", value: "1e3" },
    { fieldId: "set", value: { reference_record_id: "SÉT" } },
    { fieldId: "other", value: { referenceId: "SÉT" } },
    { fieldId: "set", value: { referenceId: "unavailable" } },
    { fieldId: "text", value: { values: { fr: "", en: " İSTANBUL ", ja: "東京" } } },
    { fieldId: "text", value: false },
    { fieldId: "text", value: ["A", null, true] },
    { fieldId: "text" },
    { fieldId: "text", value: null },
  ],
  resolved_aliases: {
    ja: [
      { aliasHash: "a", aliasType: "species-name", broad: true, aliasText: " Shared " },
      { aliasHash: "b", aliasType: "series-equivalent", confidence: "exact", aliasText: "シリーズ" },
      { aliasHash: "c", aliasType: "generated-translation", aliasText: "Slow" },
    ],
    en: [
      { aliasHash: "a", aliasType: "official-equivalent", aliasText: "Duplicate hash" },
      { aliasHash: "d", aliasType: "official-equivalent", aliasText: "Shared" },
      { aliasHash: "e", aliasType: "official-equivalent", broad: true, aliasText: "Broad" },
      { aliasHash: "f", aliasType: "provider-localized-name", aliasText: "Ｆｏｉｌ" },
      { aliasHash: "g", aliasType: "official-equivalent", confidence: "generated", aliasText: "Generated" },
      { aliasText: "Embedding only" },
      null,
    ],
  },
};
const ref = (id: string, type: string, links: string[], attributes: unknown = {}) => ({
  reference_record_id: id,
  type_key: type,
  key: id,
  name: "Name " + id,
  attributes,
  status: "draft",
  relationships: links.map((referenceId) => ({ relationshipType: "in-" + referenceId, referenceId })),
});
const dimension = {
  dimension_id: "d",
  dimension_name: "Size",
  value_kind: "numeric",
  blueprint_display_order: 3,
  option_display_order: 7,
};
const rows = {
  fields: [
    ["card", "card-number", "Card", "string"],
    ["release_year", "issued", "Published", "string"],
    ["n", "price", "Price", "number"],
    ["set", "set", "Set", "reference"],
    ["text", "text", "Text", "string"],
    ["json", "finish", "Finish", "json"],
  ].map(([field_id, key, name, value_type]) => ({ field_id, key, name, value_type, filterable: true })),
  references: [
    ref("SÉT", "expansion", ["b", "d"], {
      "release-date": "2023-02-31",
      code: " ",
      "p-set-code": " ÉX ",
      abbreviation: "other",
      nested: [{ x: true }, 1e-7],
    }),
    ref("b", "tcg-game", ["SÉT", "c"]),
    ref("c", "product_line", ["d"]),
    ref("d", "brand", ["e"]),
    ref("e", "series", ["f"]),
    ref("f", "year", ["g"]),
    ref("g", "four", ["outside"]),
    ref("outside", "five", []),
    // A release and the gallery printed with it are records of one type.
    ref("gallery", "expansion", ["era", "release"]),
    ref("release", "expansion", ["era"]),
    ref("era", "series", []),
  ],
  dimensions: [
    { ...dimension, option_id: "z", option_label: "Z", numeric_value: "002.500" },
    { ...dimension, option_id: "a", option_label: "A", numeric_value: null },
    { ...dimension, option_id: "b", option_label: "B", numeric_value: "-0" },
    { ...dimension, option_id: "c", option_label: "C", numeric_value: 42 },
    { ...dimension, option_id: "d", option_label: "D", numeric_value: " 2.50 " },
  ],
  blueprints: [{ id: "bp", name: "Blüeprint" }],
  categories: [
    { category_id: "a", name: "Apple", slug: "apple" },
    { category_id: "z", name: "Éclair", slug: "eclair" },
  ],
};
const lines = [0, 1.5, -1, 0.65, null].map((weight, i) => ({
  lineId: "line-" + i,
  containerCatalogItemId: "box",
  containerProductId: null,
  containedCatalogItemId: ["child", "child", "draft", "missing", "alt"][i],
  containedProductId: null,
  contentTypeId: "part",
  resolutionStatus: "resolved",
  contentTypeDiscoverySearchWeight: weight,
}));
const children = [
  {
    ...base,
    catalog_item_id: "child",
    title: "Café",
    subtitle: "猫",
    title_i18n: { values: { en: "Café", fr: "Chat" } },
    subtitle_i18n: null,
  },
  { ...base, catalog_item_id: "draft", status: "draft" },
  { ...base, catalog_item_id: "alt", title: "東京駅", subtitle: null, title_i18n: null, subtitle_i18n: null },
];

type Item = Omit<
  typeof base,
  | "field_values"
  | "resolved_aliases"
  | "blueprint_id"
  | "title_i18n"
  | "subtitle_i18n"
  | "description_i18n"
  | "image_fallback"
  | "subtitle"
> & {
  field_values: unknown[];
  resolved_aliases: unknown;
  blueprint_id: string | null;
  title_i18n: unknown;
  subtitle_i18n: unknown;
  description_i18n: unknown;
  image_fallback: unknown;
  subtitle: string | null;
};

async function record(item: Item, enabled: boolean) {
  vi.stubEnv("DISCOVERY_ALIAS_SEARCH", enabled ? "on" : "off");
  const contents: { content_search_text: unknown; content_search_text_simple: unknown }[] = [];
  const writes: unknown[][] = [];
  const handlers = buildDiscoverySearchItemProjectionHandlers({
    async query<Row>(sql: string, values: readonly unknown[] = []): Promise<PgQueryResult<Row>> {
      const read = (result: unknown[]) => ({ rows: result as Row[] });
      const q = sql.trim();
      if (q.startsWith("DELETE FROM discovery_search_product_contents")) return read([]);
      // The item's market signal lock and refresh around the live write are not document binds.
      if (q.includes("pg_advisory_xact_lock") || q.startsWith("UPDATE discovery_search_items AS item")) return read([]);
      if (q.startsWith("INSERT INTO discovery_search_product_contents")) {
        contents.push({ content_search_text: values[7], content_search_text_simple: values[8] });
        writes.push(["contents", values[3], ...values.slice(6, 9)]);
      } else if (q.startsWith("SELECT * FROM discovery_search_catalog_items")) {
        return read([item, ...children].filter((row) => row.catalog_item_id === values[0]));
      } else if (q.includes("FROM discovery_search_catalog_fields")) return read(rows.fields);
      else if (q.includes("FROM discovery_search_catalog_reference_records"))
        return read(rows.references.filter((row) => (values[0] as string[]).includes(row.reference_record_id)));
      else if (q.includes("FROM discovery_search_catalog_blueprint_dimensions")) return read(rows.dimensions);
      else if (q.includes("FROM discovery_search_catalog_blueprints")) return read(rows.blueprints);
      else if (q.includes("FROM discovery_search_catalog_categories")) return read(rows.categories);
      else if (q.includes("FROM discovery_search_product_contents")) return read(contents);
      else if (q.startsWith("UPDATE discovery_search_catalog_items")) writes.push(["categories", ...values]);
      else if (q.startsWith("INSERT INTO discovery_search_items")) {
        // Record the UTF-8 text binds, not JS strings containing unpaired
        // surrogates. Facets have already gone through JSON.stringify here.
        const encoded = values.map((value) =>
          typeof value === "string" ? Buffer.from(value, "utf8").toString() : value,
        );
        writes.push(["document", ...encoded]);
      } else if (q.includes("INSERT INTO discovery_search_item_identity_terms")) writes.push(["terms", ...values]);
      else throw new Error("Unexpected search document statement: " + q);
      return { rows: [], rowCount: 1 };
    },
  });
  const type = "catalog.product-contents.resolved";
  const event = buildTransportEvent(
    type,
    { containerCatalogItemId: "box", containerProductId: null, lines },
    { streamId: "contents" },
  );
  await handlers[type]!(event);
  expect(writes.at(-1)?.[0]).toBe("terms");
  return { item, enabled, writes };
}

it("records the incumbent search document, identity and product content binds from mirror reads", async () => {
  try {
    const enabled = await record(base, true);
    const disabled = await record(base, false);
    const switched = await record(
      { ...base, resolved_aliases: { en: base.resolved_aliases.en, ja: base.resolved_aliases.ja } },
      true,
    );
    const sparse = await record(
      {
        ...base,
        status: "draft",
        subtitle: null,
        title_i18n: null,
        subtitle_i18n: null,
        description_i18n: null,
        blueprint_id: null,
        category_ids: [],
        field_values: [
          { fieldId: "card", value: " 00A " },
          { fieldId: "other", value: 1e21 },
        ],
        resolved_aliases: null,
        image_fallback: null,
      },
      true,
    );
    const document = (result: typeof enabled) => result.writes.find(([target]) => target === "document")!;
    expect(document(enabled)[34]).toBe(document(disabled)[34]);
    expect(document(enabled)[34]).toBe(document(switched)[34]);
    expect(document(enabled)[26]).not.toBe(document(disabled)[26]);
    expect(document(enabled)[17]).toContain("Name g");
    expect(document(enabled)[17]).not.toContain("Name outside");
    // The first route to d exhausts the depth budget at e. The shorter
    // second route reaches g in text, but filters stop at the repeated d.
    expect(document(enabled)[19]).not.toContain("Name f");
    expect(document(enabled)[26]).not.toBe(document(switched)[26]);
    expect(document(enabled).slice(24, 26)).toEqual(["éx", "42"]);
    expect(document(sparse)[25]).toBe("00a");
    const options = JSON.parse(String(document(enabled)[20])) as { numericValue: number | null }[];
    expect(options.map((option) => option.numericValue)).toEqual([2.5, null, 0, 42, 2.5]);
    const records = [{ ...rows, children, lines }, enabled, disabled, switched, sparse];
    const fieldItem = { ...base, blueprint_id: null, category_ids: [], resolved_aliases: {}, tags: [], image_urls: [] };
    for (const [fieldId, values, text, label] of [
      ["json", ["Foil", 2], "Foil 2", "Foil"],
      ["json", "AB", "A B", "A"],
      ["json", "A😀B", "A \ufffd \ufffd B", "A"],
      ["json", "😀", "\ufffd \ufffd", "\ud83d"],
      ["json", " 😀", "  \ufffd \ufffd", "\ud83d"],
      ["json", ["😀"], "😀", "😀"],
      // The filterable-only definition query returns no row for this field.
      ["unfiltered", "😀", "\ufffd \ufffd", null],
    ] as const) {
      const result = await record({ ...fieldItem, field_values: [{ fieldId, value: { values } }] }, true);
      const binds = document(result);
      expect(binds[17]).toBe(text);
      expect(binds[18]).toBe(
        JSON.stringify(
          label === null
            ? []
            : [
                {
                  fieldId,
                  label: "Finish",
                  value: label.toLowerCase(),
                  valueLabel: label,
                  valueType: "json",
                  sortKind: null,
                  sortValue: null,
                },
              ],
        ),
      );
      const plain = await record({ ...fieldItem, field_values: [{ fieldId, value: text }] }, true);
      // English C, simple C and the embedding hash all consume field text.
      for (const index of [28, 32, 34]) expect(binds[index]).toBe(document(plain)[index]);
      if (values === "A😀B") expect(binds[34]).toBe("b88d02b7ca12fff6fbc5173a74dc14c1da56505a1c82e0f02aae4cef928ae4b6");
      records.push(result);
    }
    const gallery = await record(
      { ...fieldItem, field_values: [{ fieldId: "set", value: { referenceId: "gallery" } }] },
      true,
    );
    const sets = JSON.parse(String(document(gallery)[18])) as { fieldId: string; label: string; value: string }[];
    expect(sets.map(({ fieldId, label, value }) => [fieldId, label, value])).toEqual([
      ["set", "Set", "gallery"],
      ["set:series", "Set Series", "era"],
      ["set", "Set", "release"],
    ]);
    records.push(gallery);
    await expect(records.map((row) => JSON.stringify(row)).join("\n") + "\n").toMatchFileSnapshot(
      "./search-projection-backend/document-binds.ndjson",
    );
  } finally {
    vi.unstubAllEnvs();
  }
});
