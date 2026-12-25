import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { expect, it } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  searchDiscoveryItems,
  type DiscoveryFacetKind,
  type DiscoveryFacetValue,
  type DiscoverySearchParams,
} from "./queries";
import { sample } from "./search-lexical-parity.test-support";

const dimensions = [
  { dimensionId: " form ", optionId: " RAW " },
  { dimensionId: "form", optionId: "RAW" },
  { dimensionId: "grade", optionId: "PSA10" },
  { dimensionId: "grade", optionId: "BGS10" },
] as const;
const scoped = {
  categories: ["singles", "sealed"],
  tag: "featured",
  fieldFilters: [
    { fieldId: " material ", value: " GLOSS " },
    { fieldId: "material", value: "gloss" },
    { fieldId: "rarity", value: "Standard" },
  ],
  referenceFilters: [
    { typeKey: " set ", referenceId: " SV4 " },
    { typeKey: "series", referenceId: "Series A" },
  ],
  dimensionFilters: dimensions,
} satisfies DiscoverySearchParams;

function probe(
  name: string,
  request: DiscoverySearchParams,
  kind: DiscoveryFacetKind,
  id: string,
  selected: readonly string[],
) {
  const idColumn = { field: "value", reference: "reference_id", dimension: "option_id" }[kind];
  const rows = [
    { id: selected[0] ?? "not-selected", label: "One", count: 0 },
    { id: "other", label: null, count: 14 },
  ];
  return {
    ...sample(name, request, request.search ? ["pika | pikachu", "pika | pikachu", true] : undefined, "sv4 & 123"),
    idColumn,
    kind,
    id,
    selected,
    rows,
  };
}

const cases = [
  probe("field omits only the current field", { ...scoped, search: "pika" }, "field", "material", ["gloss"]),
  probe(
    "reference retains market restrictions",
    { ...scoped, inStock: true, priceCurrency: "CAD", priceMin: "4.25", marketActivity: "offers" },
    "reference",
    "set",
    ["sv4"],
  ),
  probe("unselected group has an empty selected array", scoped, "field", "finish", []),
  probe(
    "sort-only dimension scope keeps the other selected-market filter",
    { ...scoped, sort: "price_asc" },
    "dimension",
    "form",
    ["RAW"],
  ),
  probe(
    "listings count, bounded prices and stock",
    {
      ...scoped,
      marketActivity: "listings",
      inStock: true,
      priceMin: "1.20",
      priceMax: "40",
      priceCurrency: "USD",
      sort: "price_desc",
    },
    "dimension",
    "form",
    ["RAW"],
  ),
  probe(
    "offers count with no inferred currency",
    { ...scoped, marketActivity: "offers", priceCurrency: "CAD" },
    "dimension",
    "form",
    ["RAW"],
  ),
  probe("any counts both listing and offer activity", { ...scoped, marketActivity: "any" }, "dimension", "grade", [
    "PSA10",
    "BGS10",
  ]),
  probe("price-only counts qualifying catalog options", { ...scoped, priceMax: "7" }, "dimension", "form", ["RAW"]),
  probe(
    "stock only, with every dimension group removed from the activity source",
    { inStock: true, dimensionFilters: dimensions.filter(({ dimensionId }) => dimensionId.trim() === "form") },
    "dimension",
    "form",
    ["RAW"],
  ),
];
// Two selected field and reference values, few enough to ask their indexes.
const small = {
  fieldFilters: [{ fieldId: " material ", value: " GLOSS " }],
  referenceFilters: [{ typeKey: " set ", referenceId: " SV4 " }],
  dimensionFilters: dimensions,
} satisfies DiscoverySearchParams;
cases.push(
  probe("a small selection asks the sibling reference index", small, "field", "material", ["gloss"]),
  probe("a small selection asks both indexes around a dimension", small, "dimension", "form", ["RAW"]),
);
type Case = (typeof cases)[number];
type Statement = { sql: string; bindings: readonly unknown[] };
type Result = {
  read: { statement: Statement; id_column: string; selected: readonly string[] };
  values: readonly DiscoveryFacetValue[];
};

function canonicalSql(sql: string) {
  return sql.replace(/'(?:''|[^'])*'|\s+/g, (part) => (part.startsWith("'") ? part : " ")).trim();
}

async function observe(input: Case): Promise<Result> {
  const statements: Statement[] = [];
  const db: PgQueryable = {
    async query<Row>(sql: string, bindings: readonly unknown[] = []): Promise<{ rows: Row[] }> {
      const canonical = canonicalSql(sql);
      if (canonical.startsWith("SELECT * FROM ( SELECT 'field'::text AS kind,")) {
        return { rows: [{ kind: input.kind, id: input.id, label: "Group", coverage: 3, distinct_count: 2 }] as Row[] };
      }
      if (/^WITH (facet_values|catalog_options) AS /.test(canonical)) {
        statements.push({ sql: canonical, bindings });
        return {
          rows: input.rows.map(({ id, label, count }) => ({ [input.idColumn]: id, label, count })) as Row[],
        };
      }
      return { rows: [] };
    },
  };
  const result = await searchDiscoveryItems(db, input.request, {
    queryVocabulary: { expansions: {} },
    searchQueries: input.terms,
    protectedQuery: input.protectedQuery,
    loadFacets: true,
    loadMarketSummaries: false,
  });
  assert.equal(statements.length, 1, input.name);
  assert.equal(result.facets.length, 1, input.name);
  const [statement] = statements;
  const [group] = result.facets;
  assert(statement && group, input.name);
  assert.equal(group.kind, input.kind);
  assert.equal(group.id, input.id);
  return { read: { statement, id_column: input.idColumn, selected: input.selected }, values: group.values };
}

async function incumbentValues() {
  return await Promise.all(cases.map(observe));
}

function compare(actual: readonly Result[], expected: readonly Result[]) {
  assert.equal(actual.length, expected.length);
  for (const [index, item] of actual.entries()) {
    const { read, values } = item;
    const { statement } = read;
    assert.deepEqual(
      { read: { ...read, statement: { ...statement, sql: canonicalSql(statement.sql) } }, values },
      expected[index],
      cases[index]?.name,
    );
  }
}

it("keeps sibling filters, selections, ordering and market counts on real incumbent SQL", async () => {
  const oracle = await incumbentValues();
  const [field, reference, empty, sortOnly, listings, offers, any, price, stock] = oracle;
  assert(field && reference && empty && sortOnly && listings && offers && any && price && stock);
  const sql = (item: Result) => item.read.statement.sql;
  const bindings = (item: Result) => item.read.statement.bindings;
  expect(bindings(field).slice(-2)).toEqual(["material", ["gloss"]]);
  expect(bindings(field).filter((value) => value === "material")).toHaveLength(1);
  expect(bindings(field)).toContain("rarity");
  expect(sql(field)).toContain("CASE WHEN sort_kind = 'date-desc' THEN sort_value END");
  expect(bindings(reference).slice(-2)).toEqual(["set", ["sv4"]]);
  expect(bindings(reference)).toContain("series");
  expect(sql(reference)).toContain("selected_market.total_visible_quantity > 0");
  expect(bindings(empty).slice(-2)).toEqual(["finish", []]);
  expect(sql(sortOnly)).toContain("selected_market.catalog_catalog_item_id = item.catalog_item_id");
  expect(sql(sortOnly)).toContain("COUNT(DISTINCT item.catalog_item_id)::integer AS count");
  expect(sql(listings)).toContain("SUM(market.listing_count)::integer");
  expect(sql(listings)).toContain("WHERE market.visible_quantity > 0 AND");
  expect(sql(listings)).toContain("WHERE selected OR (count > 0 AND facet_rank <= 50)");
  const optionSlots = (alias: string) =>
    [...sql(listings).matchAll(/(listing|offer)\.selected_options @> (\$\d+)::jsonb/g)]
      .filter((match) => match[1] === alias)
      .map((match) => match[2]);
  expect(optionSlots("listing")).toHaveLength(2);
  expect(optionSlots("offer")).toEqual(optionSlots("listing"));
  expect(bindings(listings).slice(-7)).toEqual([
    "form",
    ["RAW"],
    '[{"dimensionId":"grade","optionId":"PSA10"}]',
    '[{"dimensionId":"grade","optionId":"BGS10"}]',
    "USD",
    "1.20",
    "40",
  ]);
  expect(sql(offers)).toContain("SUM(market.offer_count)::integer");
  expect(bindings(offers)).not.toContain("CAD");
  expect(sql(any)).toContain("SUM(market.listing_count + market.offer_count)::integer");
  expect(sql(price)).toContain("SUM(1)::integer");
  expect(sql(stock)).not.toContain("listing.selected_options @>");
  expect(listings.values).toEqual([
    { id: "RAW", label: "One", count: 0, selected: true },
    { id: "other", label: null, count: 14, selected: false },
  ]);

  const [smallField, smallDimension] = oracle.slice(9);
  assert(smallField && smallDimension);
  expect(bindings(smallField)).toEqual([
    "active",
    '[{"typeKey":"set","referenceId":"sv4"}]',
    "form",
    ["RAW"],
    "grade",
    ["PSA10", "BGS10"],
    "material",
    ["gloss"],
  ]);
  expect(sql(smallField)).toContain("(item.reference_filter_values @> $2::jsonb)");
  expect(bindings(smallDimension)).toEqual([
    "active",
    '[{"fieldId":"material","value":"gloss"}]',
    '[{"typeKey":"set","referenceId":"sv4"}]',
    "grade",
    ["PSA10", "BGS10"],
    "form",
    ["RAW"],
  ]);
  expect(sql(smallDimension)).toContain(
    "(item.field_filter_values @> $2::jsonb) AND (item.reference_filter_values @> $3::jsonb)",
  );
  // Larger selections and dimension filters never ask an index.
  for (const item of oracle) expect(sql(item)).not.toContain("dimension_filter_values @>");
  for (const item of oracle.slice(0, 9)) expect(sql(item)).not.toContain("_filter_values @>");
});

it("refuses market-unit, option-slot, sibling-scope, limit and selected-value changes", async () => {
  const oracle = await incumbentValues();
  compare(oracle, oracle);
  const wrong = (index: number, mutate: (result: Result) => void) => {
    const candidate = structuredClone(oracle);
    const result = candidate[index];
    assert(result);
    mutate(result);
    assert.throws(() => compare(candidate, oracle));
  };
  wrong(4, ({ read }) => {
    read.statement.sql = read.statement.sql.replace("SUM(market.listing_count)", "SUM(1)");
  });
  wrong(4, ({ read }) => {
    read.statement.sql = read.statement.sql.replace(
      /offer\.selected_options @> \$\d+::jsonb/,
      "offer.selected_options @> $1::jsonb",
    );
  });
  wrong(0, ({ read }) => {
    read.statement.bindings = read.statement.bindings.filter((value) => value !== "rarity");
  });
  wrong(3, ({ read }) => {
    read.statement.sql = read.statement.sql.replace("facet_rank <= 50", "facet_rank <= 49");
  });
  wrong(4, (result) => {
    result.values = result.values.map((value) => ({ ...value, selected: false }));
  });
});

const binary = process.env.DISCOVERY_SEARCH_FACET_VALUE_PARITY_BINARY;

it.skipIf(!binary)("compiles the exact incumbent value SQL/bindings and renders identical rows", async () => {
  assert(binary && isAbsolute(binary), "Use the absolute path to the locked Rust example.");
  const output = execFileSync(binary, [], {
    input: JSON.stringify(cases),
    encoding: "utf8",
    env: {},
    timeout: 5_000,
    maxBuffer: 512 * 1024,
  });
  compare(JSON.parse(output) as Result[], await incumbentValues());
});
