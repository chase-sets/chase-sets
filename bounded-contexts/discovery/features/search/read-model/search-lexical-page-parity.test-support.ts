import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { searchDiscoveryItems, type DiscoverySearchParams } from "./queries";

const row = (suffix: string) => ({
  catalog_item_id: `cat_${suffix}`,
  title: `Charizard ${suffix}`,
  updated_at: "2026-01-01T00:00:00.123Z",
  subtitle: null,
  title_i18n: { defaultLocale: "en", values: { en: `Charizard ${suffix}` } },
  lowest_price_amount: "5.00",
  lowest_price_currency_code: "USD",
  visible_quantity: 2,
  search_rank: "0.125",
  search_base_match: true,
  search_exact_tier: 1,
  search_title_identity: "charizard",
});

const first = row("a");
const second = { ...row("b"), lowest_price_amount: null };
const lookahead = row("z");
const rows = [first, second, lookahead];
const summaries = [
  {
    catalog_catalog_item_id: first.catalog_item_id,
    lowest_price_amount: "5.00",
    lowest_price_currency_code: "USD",
    active_listing_count: 1,
    total_visible_quantity: 2,
  },
  {
    catalog_catalog_item_id: lookahead.catalog_item_id,
    lowest_price_amount: null,
    lowest_price_currency_code: null,
    active_listing_count: 2,
    total_visible_quantity: 3,
  },
];
const selected = [
  { dimensionId: " form ", optionId: "raw" },
  { dimensionId: "form", optionId: "raw" },
  { dimensionId: "form", optionId: "graded" },
  { dimensionId: "company", optionId: "PSA" },
];

const categoryRows: readonly { slug: string; count: string | number }[] = [
  { slug: "sealed", count: "4" },
  { slug: "singles", count: 5 },
];

interface Fixture {
  name: string;
  request: DiscoverySearchParams;
  rows: readonly (typeof rows)[number][];
  count: string | null;
  summaries: typeof summaries;
  loadMarket: boolean;
  loadFacets: boolean;
  categoryRows: typeof categoryRows;
  expectCategoryRead: boolean;
}

function fixture(name: string, request: DiscoverySearchParams, extra: Partial<Omit<Fixture, "name" | "request">> = {}) {
  return {
    name,
    request,
    rows,
    count: "12",
    summaries,
    loadMarket: true,
    loadFacets: false,
    categoryRows,
    expectCategoryRead: false,
    ...extra,
  };
}

const fixtures = [
  fixture(
    "relevance lookahead and an unmatched summary with first-page category counts",
    { search: "Charizard", limit: 2, includeTotal: true, category: "singles" },
    { loadFacets: true, expectCategoryRead: true },
  ),
  fixture("selected price cursor keeps the null boundary", {
    sort: "price_asc",
    limit: 2,
    dimensionFilters: selected,
  }),
  fixture(
    "positive offset does not emit a cursor",
    { sort: "title_desc", offset: 3, limit: 2 },
    { rows: rows.slice(0, 2) },
  ),
  fixture(
    "counts are not loaded on a keyset continuation",
    {
      cursor: Buffer.from(JSON.stringify({ id: "cat_0", title: "Charizard 0" })).toString("base64url"),
      limit: 2,
      includeTotal: true,
    },
    { loadFacets: true },
  ),
  fixture("summary read disabled", { limit: 2 }, { loadMarket: false }),
  fixture(
    "empty page has no summary lookup",
    { includeTotal: true },
    { rows: [], count: "0", loadFacets: true, expectCategoryRead: true, categoryRows: [] },
  ),
] satisfies Fixture[];

type Statement = { sql: string; bindings: readonly unknown[] };

function canonicalSummary(statement: Statement | null) {
  if (statement === null) return null;
  return { ...statement, sql: statement.sql.replace(/\s+/g, " ").trim() };
}

async function incumbent(input: Fixture) {
  let summary: Statement | null = null;
  let categoryReadCount = 0;
  const db: PgQueryable = {
    async query<Row>(sql: string, bindings: readonly unknown[] = []): Promise<{ rows: Row[] }> {
      if (sql.startsWith("SELECT COUNT(*) AS count")) {
        assert(input.count !== null, input.name);
        return { rows: [{ count: input.count }] as Row[] };
      }
      if (sql.startsWith("WITH startable_listing AS (")) {
        assert.equal(summary, null, input.name);
        summary = { sql, bindings };
        assert.deepEqual(
          bindings[0],
          input.rows.slice(0, input.request.limit).map(({ catalog_item_id }) => catalog_item_id),
          input.name,
        );
        return { rows: input.summaries as Row[] };
      }
      if (sql.startsWith("SELECT category_slug AS slug,")) {
        categoryReadCount++;
        return { rows: [...input.categoryRows] as Row[] };
      }
      if (sql.trim().replace(/\s+/g, " ").startsWith("SELECT * FROM ( SELECT 'field'::text AS kind,")) {
        return { rows: [] };
      }
      assert(sql.startsWith("SELECT ") && sql.includes("ORDER BY "), input.name);
      return { rows: [...input.rows] as Row[] };
    },
  };
  const { items, category_counts, total, nextCursor } = await searchDiscoveryItems(db, input.request, {
    queryVocabulary: { expansions: {} },
    searchQueries: input.request.search ? { english: "Charizard", simple: "Charizard", expanded: false } : undefined,
    loadFacets: input.loadFacets,
    loadMarketSummaries: input.loadMarket,
  });
  assert.equal(categoryReadCount, input.expectCategoryRead ? 1 : 0, input.name);
  assert.deepEqual(
    category_counts,
    input.expectCategoryRead ? input.categoryRows.map(({ slug, count }) => ({ slug, count: Number(count) })) : [],
    input.name,
  );
  return { summary: canonicalSummary(summary), page: { items, category_counts, total, nextCursor } };
}

export async function incumbentLexicalPages() {
  return Promise.all(fixtures.map(incumbent));
}

export async function compareLexicalPages(binary: string) {
  assert(isAbsolute(binary), "Use an absolute path to the locked Rust lexical page example.");
  const output = execFileSync(binary, [], {
    input: JSON.stringify(fixtures),
    encoding: "utf8",
    env: {},
    timeout: 5_000,
    maxBuffer: 512 * 1024,
  });
  const actual = JSON.parse(output) as Array<{ summary: Statement | null; page: unknown }>;
  const expected = await incumbentLexicalPages();
  assert.equal(actual.length, expected.length);
  for (const [index, result] of actual.entries()) {
    assert.deepEqual({ ...result, summary: canonicalSummary(result.summary) }, expected[index], fixtures[index]?.name);
  }
  return expected.length;
}
