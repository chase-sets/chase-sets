import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { normalizeSimpleSearchText } from "../domain/normalization";
import { searchDiscoveryItems, type DiscoverySearchParams } from "./queries";

type Terms = { english: string; simple: string; expanded: boolean; hasIdentityText: boolean };
type Input = {
  name: string;
  request: DiscoverySearchParams;
  terms?: Terms;
  protectedQuery?: string;
  allowFacets?: boolean;
};

const cursor = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
const relevance = cursor({ v: 2, tier: 1, baseMatch: true, rank: 0.125, title: "Pikachu", id: "cat_before" });
const selectedPrice = cursor({ pv: 2, id: "cat_before", lowestPriceAmount: "7.25" });
const dimensions = [
  { dimensionId: " form ", optionId: "raw" },
  { dimensionId: "form", optionId: "graded " },
  { dimensionId: "form", optionId: "raw" },
  { dimensionId: " grading ", optionId: "PSA10" },
  { dimensionId: "none", optionId: "\uFEFF" },
] as const;

export function sample(
  name: string,
  request: DiscoverySearchParams,
  preparedText?: readonly [english: string, simple: string, expanded: boolean],
  protectedQuery?: string,
): Input {
  const terms = preparedText
    ? {
        english: preparedText[0],
        simple: preparedText[1],
        expanded: preparedText[2],
        hasIdentityText: Boolean(normalizeSimpleSearchText(request.search ?? "")),
      }
    : undefined;
  return { name, request, terms, protectedQuery };
}

const cases = [
  sample("bare list", {}),
  sample("first-page explicit count does not see paging bindings", { includeTotal: true, limit: 12 }),
  sample("offset includes total without lookahead", { offset: 10, limit: 50, status: "draft" }),
  sample("one literal category and tag use bound JSON", {
    category: `Cat's \"Singles\"`,
    tag: "cards &(rare)",
    blueprintId: "bp_public",
    language: "ja",
    includeTotal: true,
  }),
  sample("category set uses UTF-16 order and overrides single category", {
    category: "discarded",
    categories: ["\uE000", "  sports  ", "𐐷", "", "sports", "\uFEFF"],
    includeTotal: true,
  }),
  sample("empty category set falls back to single category", { category: "one", categories: ["", "\uFEFF"] }),
  sample("projected price bounds have a currency bypass", {
    priceMin: "5.25",
    priceMax: "20",
    priceCurrency: "USD",
    inStock: true,
    includeTotal: true,
  }),
  sample("currency without a bound has no binding", { priceCurrency: "USD", marketActivity: "any" }),
  sample("group field and reference values in first-seen order", {
    fieldFilters: [
      { fieldId: " style ", value: " ÉLITE " },
      { fieldId: "style", value: "élite" },
      { fieldId: "style", value: " Standard " },
      { fieldId: "\uFEFF", value: "discarded" },
    ],
    referenceFilters: [
      { typeKey: " Series ", referenceId: "PACK A " },
      { typeKey: " Series", referenceId: "PACK B" },
      { typeKey: " Set ", referenceId: "ΟΣ" },
    ],
    includeTotal: true,
  }),
  sample("unaggregated listings require a startable listing and matching options", {
    dimensionFilters: dimensions,
    marketActivity: "listings",
    includeTotal: true,
  }),
  sample("unaggregated offers preserve buyer standing and share option slots", {
    dimensionFilters: dimensions,
    marketActivity: "offers",
  }),
  sample("unaggregated either activity shares both branches' values", {
    dimensionFilters: dimensions,
    marketActivity: "any",
  }),
  sample("selected-market listings do not repeat the option values", {
    dimensionFilters: dimensions,
    marketActivity: "listings",
    inStock: true,
    priceMin: "5",
    includeTotal: true,
  }),
  sample("selected-market any uses separate offer and listing slots", {
    dimensionFilters: dimensions,
    marketActivity: "any",
    sort: "price_desc",
    cursor: selectedPrice,
    includeTotal: true,
    priceCurrency: "CAD",
    priceMax: "50.00",
    inStock: true,
  }),
  sample("selected-market offers keep count slots independent", {
    dimensionFilters: dimensions,
    marketActivity: "offers",
    sort: "price_asc",
    includeTotal: true,
  }),
  sample(
    "unexpanded relevance reserves exact identity slot after base",
    {
      search: "ピカチュー",
      category: "singles",
      includeTotal: true,
      limit: 9,
    },
    ["ピカチュー", "ピカ カチ チュ ュー", false],
  ),
  sample(
    "expanded relevance continues through the full keyset",
    {
      search: "pika",
      language: "en",
      cursor: relevance,
      includeTotal: true,
      dimensionFilters: dimensions,
      marketActivity: "any",
      inStock: true,
    },
    ["pika | pikachu", "pika | pikachu", true],
    "sv4 & 123",
  ),
  sample(
    "punctuation-only search uses empty exact identity",
    {
      search: "!?",
      includeTotal: true,
      cursor: "broken",
      offset: 33,
    },
    ["!?", "", false],
  ),
  sample(
    "explicit sort keeps lexical filters but not the ranking subquery",
    {
      search: "pika",
      sort: "newest",
      includeTotal: true,
      referenceFilters: [{ typeKey: "set", referenceId: "SV04" }],
    },
    ["pika | pikachu", "pika | pikachu", true],
    "sv4",
  ),
  sample(
    "protected expression with no text is a base condition",
    { sort: "title_desc", includeTotal: true },
    undefined,
    "name & 7",
  ),
];

type Statement = { sql: string; bindings: readonly unknown[] };
type Plan = { list: Statement; count: Statement | null; category_counts: Statement | null };

function canonicalSql(sql: string) {
  // Drop SQL layout only: preserve quoted text, including spaces and escapes.
  return sql.replace(/'(?:''|[^'])*'|\s+/g, (part) => (part.startsWith("'") ? part : " ")).trim();
}

async function incumbent(input: Input) {
  const queries: Statement[] = [];
  const db: PgQueryable = {
    async query<Row>(sql: string, bindings: readonly unknown[] = []): Promise<{ rows: Row[] }> {
      queries.push({ sql, bindings });
      return { rows: [] };
    },
  };
  await searchDiscoveryItems(db, input.request, {
    queryVocabulary: { expansions: {} },
    searchQueries: input.terms,
    protectedQuery: input.protectedQuery,
    loadMarketSummaries: false,
    loadFacets: input.allowFacets ?? false,
  });
  return queries;
}

function plansFor(binary: string, inputs: readonly Input[]) {
  assert(isAbsolute(binary), "Use an absolute path to the locked Rust lexical example.");
  const out = execFileSync(binary, [], {
    input: JSON.stringify(inputs),
    encoding: "utf8",
    env: {},
    timeout: 5_000,
    maxBuffer: 512 * 1024,
  });
  const plans = JSON.parse(out) as Plan[];
  assert.equal(plans.length, inputs.length);
  return plans;
}

async function checkedStatements(binary: string, inputs: readonly Input[]) {
  const plans = plansFor(binary, inputs);
  type QueryKind = "list" | "total" | "categories";
  const checked: Array<{ oracle: Statement; candidate: Statement; kind: QueryKind; name: string }> = [];
  for (const [index, input] of inputs.entries()) {
    const plan = plans[index];
    assert(plan, input.name);
    const candidate: Array<{ kind: QueryKind; statement: Statement }> = [];
    if (plan.count !== null) candidate.push({ kind: "total", statement: plan.count });
    candidate.push({ kind: "list", statement: plan.list });
    if (plan.category_counts !== null) candidate.push({ kind: "categories", statement: plan.category_counts });
    const oracle = (await incumbent(input)).filter(({ sql }) => {
      // The recording port returns no facet groups. The incumbent still issues
      // the summary SELECT, but that separate facet pipeline is not ported yet.
      return !canonicalSql(sql).startsWith("SELECT * FROM ( SELECT 'field'::text AS kind,");
    });
    assert.equal(candidate.length, oracle.length, input.name);
    for (const [position, { kind, statement }] of candidate.entries()) {
      const actual = oracle[position];
      assert(actual, input.name);
      const sql = canonicalSql(statement.sql);
      assert.equal(sql, canonicalSql(actual.sql), input.name);
      assert.deepEqual(statement.bindings, actual.bindings, input.name);
      // Never send the unchecked child output to a query port. This is the
      // same SELECT as the actual incumbent, with only layout changed.
      assert(sql.startsWith("SELECT ") && !/[;]|--|\/\*/.test(sql), input.name);
      checked.push({
        oracle: actual,
        candidate: { sql, bindings: statement.bindings },
        kind,
        name: input.name,
      });
    }
  }
  return checked;
}

export async function compareLexicalStatements(binary: string) {
  await checkedStatements(binary, cases);
  return cases.length;
}

const selectedCategories = {
  category: "singles",
  categories: ["singles", "sealed"],
  tag: "featured",
  language: "ja",
  fieldFilters: [{ fieldId: "material", value: "GLOSS" }],
  referenceFilters: [{ typeKey: "set", referenceId: "SV4" }],
} as const;
const categoryCases = [
  { ...sample("first page", {}), allowFacets: true },
  {
    ...sample(
      "categorized protected text still counts the other categories",
      { ...selectedCategories, search: "pika", limit: 12, offset: 3 },
      ["pika | pikachu", "pika | pikachu", true],
      "1 & sv4",
    ),
    allowFacets: true,
  },
  {
    ...sample("selected price and offers retain their correlated item", {
      ...selectedCategories,
      sort: "price_asc",
      priceMin: "18.99",
      priceCurrency: "CAD",
      inStock: true,
      marketActivity: "any",
      dimensionFilters: dimensions,
    }),
    allowFacets: true,
  },
  { ...sample("rejected cursor starts with category counts", { cursor: "%?", offset: 8 }), allowFacets: true },
  {
    ...sample("valid cursor omits category counts", { cursor: relevance, search: "pika" }, ["pika", "pika", false]),
    allowFacets: true,
  },
  { ...sample("facet suppression omits category counts", selectedCategories), allowFacets: false },
] as const;

export async function incumbentCategoryCountStatements() {
  return Promise.all(
    categoryCases.map(async (input, index) => {
      const queries = await incumbent(input);
      const counts = queries.filter(({ sql }) => sql.startsWith("SELECT category_slug AS slug,"));
      assert.equal(counts.length, index < 4 ? 1 : 0, input.name);
      const statement = counts[0];
      if (!statement) return null;
      const sql = canonicalSql(statement.sql);
      assert(sql.startsWith("SELECT category_slug AS slug, COUNT(*)::integer AS count FROM "), input.name);
      assert(sql.endsWith("ORDER BY category_slug ASC"), input.name);
      assert(!sql.includes("item.category_names"), input.name);
      // The counts are never paged. The walk over the dimension lists takes one row a step.
      assert(!sql.includes(" OFFSET ") && !/ LIMIT (?!1\b)/.test(sql), input.name);
      assert(!statement.bindings.includes("1 & sv4"), input.name);
      if (index === 2) {
        assert(sql.includes("selected_market.catalog_catalog_item_id = item.catalog_item_id"), input.name);
        assert(sql.includes("offer.catalog_catalog_item_id = item.catalog_item_id"), input.name);
        assert(statement.bindings.includes("CAD"), input.name);
      }
      return { sql, bindings: statement.bindings };
    }),
  );
}

export async function compareCategoryCountStatements(binary: string) {
  const expected = await incumbentCategoryCountStatements();
  const plans = plansFor(binary, categoryCases);
  for (const [index, plan] of plans.entries()) {
    const statement = plan.category_counts;
    const candidate = statement === null ? null : { sql: canonicalSql(statement.sql), bindings: statement.bindings };
    assert.deepEqual(candidate, expected[index], categoryCases[index]?.name);
  }
  return expected.length;
}

export type LexicalProbe = Readonly<{
  input: ReturnType<typeof sample>;
  // Raw list rows include the lookahead row.
  itemIds: readonly string[];
  total: number | null;
  // Omitted means no query; an empty array means a query with no matches.
  categoryCounts?: readonly { slug: string; count: number }[];
}>;

/** Execute only after all candidate statements and bindings pass the real-source oracle. */
export async function compareLexicalDatabase(binary: string, reader: PgQueryable, probes: readonly LexicalProbe[]) {
  const checked = await checkedStatements(
    binary,
    probes.map((probe) => probe.input),
  );
  const byName = new Map(probes.map((probe) => [probe.input.name, probe]));
  assert.equal(byName.size, probes.length);
  const seenCounts = new Set<string>();
  const seenCategories = new Set<string>();
  let listCount = 0;
  for (const pair of checked) {
    const probe = byName.get(pair.name);
    assert(probe);
    const actual = await reader.query(pair.oracle.sql, pair.oracle.bindings);
    const candidate = await reader.query(pair.candidate.sql, pair.candidate.bindings);
    assert.deepEqual(candidate.rows, actual.rows, pair.name);
    if (pair.kind === "total") {
      assert.notEqual(probe.total, null, pair.name);
      assert.deepEqual(candidate.rows, [{ count: String(probe.total) }], pair.name);
      seenCounts.add(pair.name);
    } else if (pair.kind === "categories") {
      assert(probe.categoryCounts, pair.name);
      assert.deepEqual(candidate.rows, probe.categoryCounts, pair.name);
      seenCategories.add(pair.name);
    } else {
      assert.deepEqual(
        candidate.rows.map((row) => row.catalog_item_id),
        probe.itemIds,
        pair.name,
      );
      listCount++;
    }
  }
  assert.equal(listCount, probes.length);
  assert.deepEqual(
    seenCounts,
    new Set(probes.filter((probe) => probe.total !== null).map((probe) => probe.input.name)),
  );
  assert.deepEqual(
    seenCategories,
    new Set(probes.filter((probe) => probe.categoryCounts !== undefined).map((probe) => probe.input.name)),
  );
  return checked.length;
}
