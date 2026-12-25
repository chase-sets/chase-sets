import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { expect, it } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { searchDiscoveryItems, type DiscoverySearchParams } from "./queries";
import { sample } from "./search-lexical-parity.test-support";

const starter = "SELECT * FROM ( SELECT 'field'::text AS kind,";
const middle = "UNION ALL SELECT 'reference'::text AS kind,";
const tail = "UNION ALL SELECT 'dimension'::text AS kind,";
const duringRelevance = Buffer.from(
  JSON.stringify({ v: 2, tier: 1, baseMatch: true, rank: 0.125, title: "Pikachu", id: "cat_before" }),
).toString("base64url");
const scopes = {
  categories: ["sealed", "singles", "sealed"],
  tag: "featured",
  blueprintId: "bp_public",
  language: "ja",
  fieldFilters: [
    { fieldId: " material ", value: " GLOSS " },
    { fieldId: "material", value: "MATTE" },
  ],
  referenceFilters: [{ typeKey: "set", referenceId: "SV4" }],
} satisfies DiscoverySearchParams;
const selectedMarket = {
  ...scopes,
  sort: "price_desc",
  priceMin: "5.25",
  priceMax: "42",
  priceCurrency: "CAD",
  inStock: true,
  marketActivity: "any",
  dimensionFilters: [
    { dimensionId: "form", optionId: "raw" },
    { dimensionId: "form", optionId: "graded" },
    { dimensionId: "grade", optionId: "PSA10" },
  ],
} satisfies DiscoverySearchParams;

const cases = [
  { ...sample("bare first page", {}), allowFacets: true, emits: true },
  {
    ...sample(
      "selected market, field and reference scope with expanded lexical text",
      { ...selectedMarket, search: "pika" },
      ["pika | pikachu", "pika | pikachu", true],
      "sv4 & 123",
    ),
    allowFacets: true,
    emits: true,
  },
  {
    ...sample("projected price and offers without selected options", {
      category: "singles",
      priceMin: "12",
      priceCurrency: "USD",
      inStock: true,
      marketActivity: "offers",
    }),
    allowFacets: true,
    emits: true,
  },
  {
    ...sample("sort-only selected market aggregate", {
      sort: "price_asc",
      dimensionFilters: selectedMarket.dimensionFilters,
      offset: 20,
    }),
    allowFacets: true,
    emits: true,
  },
  { ...sample("rejected continuation restarts", { cursor: "%?", offset: 12 }), allowFacets: true, emits: true },
  {
    ...sample("accepted continuation skips the summary", { search: "pika", cursor: duringRelevance }, [
      "pika",
      "pika",
      false,
    ]),
    allowFacets: true,
    emits: false,
  },
  { ...sample("facets suppressed", selectedMarket), allowFacets: false, emits: false },
  {
    ...sample("a selection small enough to ask the field and reference indexes", {
      fieldFilters: [{ fieldId: " material ", value: " GLOSS " }],
      referenceFilters: [{ typeKey: "set", referenceId: "SV4" }],
      dimensionFilters: selectedMarket.dimensionFilters,
    }),
    allowFacets: true,
    emits: true,
  },
];
type Case = (typeof cases)[number];
type Statement = { sql: string; bindings: readonly unknown[] };

function canonicalSql(sql: string) {
  return sql.replace(/'(?:''|[^'])*'|\s+/g, (part) => (part.startsWith("'") ? part : " ")).trim();
}

async function observe(input: Case) {
  const summaries: Statement[] = [];
  const db: PgQueryable = {
    async query<Row>(sql: string, bindings: readonly unknown[] = []): Promise<{ rows: Row[] }> {
      const canonical = canonicalSql(sql);
      if (canonical.startsWith(starter)) summaries.push({ sql: canonical, bindings });
      return { rows: [] };
    },
  };
  await searchDiscoveryItems(db, input.request, {
    queryVocabulary: { expansions: {} },
    searchQueries: input.terms,
    protectedQuery: input.protectedQuery,
    loadMarketSummaries: false,
    loadFacets: input.allowFacets,
  });
  assert.equal(summaries.length, input.emits ? 1 : 0, input.name);
  return summaries[0] ?? null;
}

async function incumbentSummaries() {
  return await Promise.all(cases.map(observe));
}

function compare(candidate: readonly (Statement | null)[], oracle: readonly (Statement | null)[]) {
  assert.equal(candidate.length, oracle.length);
  for (const [index, statement] of candidate.entries()) {
    assert.deepEqual(
      statement === null ? null : { sql: canonicalSql(statement.sql), bindings: statement.bindings },
      oracle[index],
      cases[index]?.name,
    );
  }
}

it("keeps field/reference market scope and a broader, separately bound dimension scope", async () => {
  const oracle = await incumbentSummaries();
  const bare = oracle[0];
  const complex = oracle[1];
  assert(bare && complex);
  expect(oracle.filter((result) => result !== null)).toHaveLength(6);
  expect(bare.bindings).toEqual(["active", "active"]);
  const [field, groupSharesBindings] = complex.sql.split(middle);
  assert(field && groupSharesBindings);
  const [reference, dimension] = groupSharesBindings.split(tail);
  assert(reference && dimension);
  for (const sql of [field, reference]) {
    expect(sql).toContain("item.status = $1");
    expect(sql).toContain("item.category_names ?| $4::text[]");
    expect(sql).toContain("selected_market.total_visible_quantity > 0");
    expect(sql).toContain("offer.catalog_catalog_item_id = item.catalog_item_id");
  }
  // Eleven base-scope bindings follow the first branch's complete market scope;
  // the reference arm reuses that first branch's placeholders, not extra values.
  const dimensionBindings = [
    "active",
    "pika | pikachu",
    "pika | pikachu",
    ["sealed", "singles"],
    '["featured"]',
    "bp_public",
    "ja",
    "material",
    ["gloss", "matte"],
    "set",
    ["sv4"],
  ];
  const dimensionStart = complex.bindings.length - dimensionBindings.length + 1;
  expect(complex.bindings.slice(dimensionStart - 1)).toEqual(dimensionBindings);
  expect(dimension).toContain("item.status = $" + dimensionStart);
  expect(dimension).toContain("item.category_names ?| $" + (dimensionStart + 3) + "::text[]");
  expect(dimension).toContain("facet.value->>'referenceId' = ANY($" + (dimensionStart + 10) + "::text[])");
  expect(dimension).not.toMatch(/selected_market|offer\.|lowest_price|visible_quantity|'optionId' = ANY/);
  expect(complex.bindings).not.toContain("sv4 & 123");

  // Two selected field and reference values: both scopes ask the indexes, and the
  // dimension filter still compares its stored elements.
  const indexed = oracle[7];
  assert(indexed);
  const indexedField = '[{"fieldId":"material","value":"gloss"}]';
  const indexedReference = '[{"typeKey":"set","referenceId":"sv4"}]';
  expect(indexed.bindings).toEqual([
    "active",
    indexedField,
    indexedReference,
    "form",
    ["raw", "graded"],
    "grade",
    ["PSA10"],
    "active",
    indexedField,
    indexedReference,
  ]);
  expect(indexed.sql).toContain(
    "(item.field_filter_values @> $2::jsonb) AND (item.reference_filter_values @> $3::jsonb)",
  );
  expect(indexed.sql).toContain(
    "(item.field_filter_values @> $9::jsonb) AND (item.reference_filter_values @> $10::jsonb)",
  );
  expect(indexed.sql).not.toContain("dimension_filter_values @>");
  expect(complex.sql).not.toContain("_filter_values @>");
});

it("rejects changed offsets, scope and phase decisions in the comparator", async () => {
  const oracle = await incumbentSummaries();
  const bare = oracle[0];
  const complex = oracle[1];
  assert(bare && complex);
  compare(oracle, oracle);
  const change = (index: number, value: Statement | null) =>
    assert.throws(() =>
      compare(
        oracle.map((statement, i) => (i === index ? value : statement)),
        oracle,
      ),
    );
  const tailStart = complex.sql.indexOf(tail);
  assert(tailStart >= 0);
  change(1, {
    ...complex,
    sql:
      complex.sql.slice(0, tailStart) +
      complex.sql.slice(tailStart).replace(/item\.status = \$\d+/, "item.status = $1"),
  });
  change(1, {
    ...complex,
    sql: complex.sql.replace(" AND selected_market.total_visible_quantity > 0", ""),
  });
  change(1, { ...complex, bindings: [...complex.bindings, "CAD"] });
  change(5, bare);
  change(0, null);
});

const binary = process.env.DISCOVERY_SEARCH_FACET_SUMMARY_PARITY_BINARY;

it.skipIf(!binary)("compiles the exact incumbent facet-summary SQL and bindings", async () => {
  assert(binary && isAbsolute(binary), "Use an absolute path to the locked Rust facet summary example.");
  const output = execFileSync(binary, [], {
    input: JSON.stringify(cases),
    encoding: "utf8",
    env: {},
    timeout: 5_000,
    maxBuffer: 512 * 1024,
  });
  compare(JSON.parse(output) as Array<Statement | null>, await incumbentSummaries());
});
