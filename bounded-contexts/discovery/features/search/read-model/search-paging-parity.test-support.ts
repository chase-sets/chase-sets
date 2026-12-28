import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { discoverySearchCursorState, searchDiscoveryItems, type DiscoverySearchParams } from "./queries";

const row = {
  id: "cat_lástrank",
  title: 'ポケモン "Electric"',
  updatedAt: "2026-01-02T03:04:05.123Z",
  rank: 0.0000001,
  baseMatch: true,
  tier: 1,
  lowestPriceAmount: "3.25",
} as const;
const rows = [row, { ...row, id: "cat_lookahead", lowestPriceAmount: null }];
const cursor = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
const relevanceFields = { v: 2, tier: 1, baseMatch: true, rank: 0.125, title: "Pikachu", id: "cat_before" };
const relevance = cursor(relevanceFields);
const objectWithNumberKey = (value: number) => ({ "$serde_json::private::Number": String(value) });
const legacy = cursor({ ...row, id: "cat_before", title: "Before" });
const selected = cursor({ pv: 2, id: "cat_before", lowestPriceAmount: "8.125" });
const selectedNull = cursor({ pv: 2, id: "cat_before", lowestPriceAmount: null });
const dimensions = [{ dimensionId: " form ", optionId: " raw " }] as const;
const absentDimensions = [{ dimensionId: "\uFEFF", optionId: "raw" }] as const;

type Case = {
  name: string;
  request: DiscoverySearchParams;
  baseParameterCount: number;
  allowFacets: boolean;
  rows: ReadonlyArray<Omit<typeof row, "id" | "lowestPriceAmount"> & { id: string; lowestPriceAmount: string | null }>;
};

function sample(
  name: string,
  request: DiscoverySearchParams,
  baseParameterCount: number,
  returned: Case["rows"] = rows,
  allowFacets = true,
): Case {
  return { name, request, baseParameterCount, allowFacets, rows: returned };
}

const cases = [
  sample("fresh title fallback", { limit: 1, includeTotal: true }, 1),
  sample("empty cursor is fresh", { cursor: "", limit: 1 }, 1),
  sample("title asc legacy continuation", { sort: "title_asc", cursor: legacy, limit: 1, includeTotal: true }, 1),
  sample("title desc legacy continuation", { sort: "title_desc", cursor: legacy, limit: 1 }, 1),
  sample("newest continues with a timestamp", { sort: "newest", cursor: legacy, limit: 1 }, 1),
  sample("regular ascending price", { sort: "price_asc", cursor: legacy, limit: 1 }, 1),
  sample(
    "regular descending price excludes whitespace-only dimension",
    {
      sort: "price_desc",
      cursor: legacy,
      limit: 1,
      dimensionFilters: absentDimensions,
    },
    1,
  ),
  sample(
    "selected ascending price includes base selected-market bindings",
    {
      sort: "price_asc",
      cursor: selected,
      limit: 1,
      dimensionFilters: dimensions,
    },
    4,
  ),
  sample(
    "selected descending null price continues by ID only",
    {
      sort: "price_desc",
      cursor: selectedNull,
      limit: 1,
      dimensionFilters: dimensions,
    },
    4,
    [{ ...row, lowestPriceAmount: null }, rows[1]!],
  ),
  sample(
    "old selected price cursor restarts and discards offset",
    {
      sort: "price_desc",
      cursor: legacy,
      offset: 8,
      limit: 1,
      includeTotal: true,
      dimensionFilters: dimensions,
    },
    4,
  ),
  sample(
    "selected price rejects signed amount",
    {
      sort: "price_asc",
      cursor: cursor({ pv: 2, id: "cat_before", lowestPriceAmount: "-1" }),
      limit: 1,
      dimensionFilters: dimensions,
    },
    4,
  ),
  sample(
    "selected price restarts when the version is an object",
    {
      sort: "price_asc",
      cursor: cursor({ pv: objectWithNumberKey(2), id: "cat_before", lowestPriceAmount: "8.125" }),
      offset: 8,
      limit: 1,
      dimensionFilters: dimensions,
    },
    4,
  ),
  sample("relevance before cursor", { search: "pikachu", limit: 1, includeTotal: true }, 3),
  sample(
    "relevance mixed directions and exact identity binding",
    { search: "pikachu", cursor: relevance, limit: 1 },
    3,
  ),
  sample(
    "unknown sort uses relevance when text is present",
    { search: "pikachu", sort: "unknown", cursor: relevance, limit: 1 },
    3,
  ),
  sample(
    "old relevance cursor restarts with facets not offset",
    {
      search: "pikachu",
      cursor: legacy,
      offset: 3,
      limit: 1,
    },
    3,
  ),
  sample(
    "relevance refuses incomplete v2",
    {
      search: "pikachu",
      cursor: cursor({ v: 2, id: "cat_before", rank: 0 }),
      limit: 1,
    },
    3,
  ),
  ...(["v", "tier", "rank"] as const).map((field) =>
    sample(
      `relevance restarts when ${field} is an object`,
      {
        search: "pikachu",
        cursor: cursor({ ...relevanceFields, [field]: objectWithNumberKey(relevanceFields[field]) }),
        offset: 8,
        limit: 1,
      },
      3,
    ),
  ),
  sample(
    "explicit title sort suppresses relevance",
    { search: "pikachu", sort: "title_asc", cursor: legacy, limit: 1 },
    3,
  ),
  sample("category consumes a binding before paging", { category: "pokemon", cursor: legacy, limit: 1 }, 2),
  sample("legacy offset suppresses keyset and still reads count", { offset: 13, limit: 1 }, 1),
  sample(
    "offset plus valid cursor preserves legacy mixed request behavior",
    {
      offset: 13,
      cursor: legacy,
      limit: 1,
      includeTotal: true,
    },
    1,
  ),
  sample("broken base64 is a restart", { cursor: "%?", offset: 3, limit: 1 }, 1),
  sample("Buffer accepts spaces and padding", { cursor: `\n ${legacy}== trailing`, limit: 1 }, 1),
  sample(
    "legacy cursor coerces null, arrays, and large numeric fields",
    {
      cursor: cursor({ id: 1e21, title: ["x", null, {}], updatedAt: null }),
      limit: 1,
    },
    1,
  ),
  sample(
    "legacy keyset preserves coercion failure",
    {
      cursor: cursor({ id: { toString: 0 } }),
      limit: 1,
    },
    1,
  ),
  sample("nonfinite limits default and no rows end the page", { offset: Number.NaN, limit: Infinity }, 1, [], false),
  sample("bounds are clamped", { offset: 1_500.9, limit: -8.9 }, 1, [], false),
  sample("fractional limit truncates", { limit: 1.9 }, 1),
] satisfies Case[];

type Query = { text: string; values: readonly unknown[] };

// The page's list statement, by relevance or in another order.
const isPage = (text: string) =>
  /^SELECT (?:catalog_item_id, slug,|\*, \(SELECT [^;]*?\) AS card_variant FROM \(\s*SELECT \*,)/.test(text);

async function read(input: Case, request = input.request) {
  const calls: Query[] = [];
  const db: PgQueryable = {
    async query<Row>(text: string, values: readonly unknown[] = []) {
      calls.push({ text, values });
      const found = text.startsWith("SELECT COUNT(*) AS count")
        ? [{ count: "19" }]
        : isPage(text)
          ? input.rows.map((record) => ({
              catalog_item_id: record.id,
              title: record.title,
              updated_at: record.updatedAt,
              search_rank: record.rank,
              search_base_match: record.baseMatch,
              search_exact_tier: record.tier,
              lowest_price_amount: record.lowestPriceAmount,
            }))
          : [];
      return { rows: found as Row[] };
    },
  };
  const result = await searchDiscoveryItems(db, request, {
    queryVocabulary: { expansions: {} },
    searchQueries: request.search ? { english: request.search, simple: request.search, expanded: false } : undefined,
    loadMarketSummaries: false,
    loadFacets: input.allowFacets,
  });
  const page = calls.find(({ text }) => isPage(text));
  assert(page, input.name);
  const orderAt = page.text.lastIndexOf("\n    ORDER BY ");
  assert.notEqual(orderAt, -1, input.name);
  return {
    page,
    result,
    prefix: page.text.slice(0, orderAt),
    orderAndLimit: page.text.slice(orderAt).trim().replace(/\s+/g, " "),
    count: calls.find(({ text }) => text.startsWith("SELECT COUNT(*) AS count")),
    facets: calls.filter(
      ({ text }) => text.includes(") AS summaries") || text.startsWith("SELECT category_slug AS slug"),
    ),
  };
}

type Plan = {
  cursorState: string;
  orderBy: string;
  cursorCondition: string | null;
  exactQueryParameter: number | null;
  pagination: string;
  listBindings: unknown[];
  loadTotal: boolean;
  loadFacets: boolean;
};

export async function compareSearchPaging(binary: string) {
  assert(isAbsolute(binary), "Use an absolute path to the locked Rust paging example.");
  const output = execFileSync(binary, [], {
    input: JSON.stringify(cases),
    encoding: "utf8",
    env: {},
    timeout: 5_000,
    maxBuffer: 256 * 1024,
  });
  const candidate = JSON.parse(output) as Array<{ plan: Plan | null; visibleCount: number; nextCursor: string | null }>;
  assert.equal(candidate.length, cases.length);
  for (const [index, input] of cases.entries()) {
    const result = candidate[index];
    assert(result, input.name);
    const { plan, visibleCount, nextCursor } = result;
    if (!plan) {
      assert.equal(input.name, "legacy keyset preserves coercion failure");
      await assert.rejects(read(input), TypeError);
      continue;
    }
    const incumbent = await read(input);
    const withoutCursor = await read(input, { ...input.request, cursor: undefined });
    assert.equal(plan.cursorState, discoverySearchCursorState(input.request), input.name);
    assert.equal(incumbent.orderAndLimit, `ORDER BY ${plan.orderBy} ${plan.pagination}`, input.name);
    const baseCount = input.baseParameterCount;
    const relevanceBase = plan.exactQueryParameter === null ? 0 : 1;
    if (relevanceBase) {
      assert.equal(plan.exactQueryParameter, baseCount + 1, input.name);
      assert.equal(incumbent.page.values[baseCount], input.request.search, input.name);
    }
    assert.deepEqual(incumbent.page.values.slice(baseCount + relevanceBase), plan.listBindings, input.name);
    assert.equal(
      incumbent.prefix,
      withoutCursor.prefix +
        (plan.cursorCondition ? `${relevanceBase ? "WHERE " : " AND "}${plan.cursorCondition}` : ""),
      input.name,
    );
    assert.equal(incumbent.result.items.length, visibleCount, input.name);
    assert.equal(incumbent.result.nextCursor, nextCursor, input.name);
    assert.equal(incumbent.result.total, plan.loadTotal ? 19 : null, input.name);
    assert.equal(Boolean(incumbent.count), plan.loadTotal, input.name);
    if (incumbent.count) {
      assert.deepEqual(incumbent.count.values, incumbent.page.values.slice(0, baseCount), input.name);
    }
    assert.equal(incumbent.facets.length, plan.loadFacets ? 2 : 0, input.name);
  }
  return cases.length;
}
