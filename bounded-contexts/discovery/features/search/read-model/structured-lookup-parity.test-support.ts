import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { retrieveDiscoveryItems } from "./hybrid-retrieval";
import type { DiscoverySearchItemRow, DiscoverySearchParams } from "./queries";

type Key = readonly [setCode: string, cardNumber: string];
type Statement = { sql: string; bindings: readonly unknown[] };

interface Case {
  name: string;
  request: DiscoverySearchParams;
  key: Key | null;
  hit: boolean;
}

function probe(name: string, search: string, key: Key | null, request: DiscoverySearchParams = {}, hit = true): Case {
  return { name, request: { ...request, search }, key, hit };
}

const before = Buffer.from(JSON.stringify({ id: "cat_before", title: "Previous" })).toString("base64url");
const relevantBefore = Buffer.from(
  JSON.stringify({
    v: 2,
    tier: 1,
    rank: 0.125,
    baseMatch: true,
    id: "cat_before",
    title: "Previous",
  }),
).toString("base64url");
const cases: readonly Case[] = [
  probe("printed total is discarded", "SV04 123/182", ["sv04", "123"]),
  probe("hyphenated identifier preserves no numeric leading zeroes", "OP01-001", ["op01", "1"]),
  probe("variant suffix preserves significant padding", "SWSH3 007A", ["swsh3", "007a"]),
  probe("JS trim includes BOM and nonbreaking space", "\uFEFF A1--\u00a00007 /\u202f700 \uFEFF", ["a1", "7"]),
  probe("all digits zero normalize to one zero", "SV04 0000", ["sv04", "0"]),
  probe("nonnumeric set token can fall through on miss", "Pikachu 4", ["pikachu", "4"], {}, false),
  probe("mixed filters and page limit preserve binds", "OP01-001", ["op01", "1"], {
    status: "active",
    categories: ["singles", "cards", "singles"],
    language: "ja",
    sort: "price_desc",
    offset: 18,
    limit: 2.9,
    priceMin: "12.25",
    priceCurrency: "CAD",
    marketActivity: "any",
    dimensionFilters: [{ dimensionId: "form", optionId: "raw" }],
    fieldFilters: [{ fieldId: "condition", value: "NM" }],
    referenceFilters: [{ typeKey: "set", referenceId: "OP01" }],
  }),
  probe("upper limit clamps without looking ahead", "SV04 123", ["sv04", "123"], { limit: 999 }),
  probe("lower limit clamps without looking ahead", "SV04 123", ["sv04", "123"], { limit: -1 }),
  probe("valid keyset skips structured even with an exact-looking query", "SV04 123", null, {
    sort: "title_asc",
    cursor: before,
  }),
  probe("valid relevance cursor skips structured", "SV04 123", null, { cursor: relevantBefore }),
  probe("rejected relevance cursor restarts on structured", "SV04 123", ["sv04", "123"], {
    cursor: "invalid",
    offset: 2,
  }),
  probe("blank cursor is treated as a fresh query", "SV04 123", ["sv04", "123"], { cursor: "" }),
  probe("route truncates before parsing", "SV04" + " ".repeat(251) + "7 remainder", ["sv04", "7"]),
  probe("bare year and number are not a natural key", "2024 12", null),
  probe("fullwidth collector number is not the ASCII shape", "SV04 １２３", null),
  probe("C1 NEXT LINE is not JS whitespace", "SV04\u0085123", null),
  probe("typed slash without separator is not a natural key", "SV04/123", null),
  probe("suffix and total must terminate the whole query", "SV04 123A/182 several", null),
];

const hitRow = {
  catalog_item_id: "cat_hit",
  slug: "hit",
  title: "Hit",
  category_slugs: [],
  subtitle: null,
} as DiscoverySearchItemRow;

function canonical(statement: Statement | null) {
  if (statement === null) return null;
  // Keep spaces and escapes inside SQL string literals unchanged.
  const sql = statement.sql.replace(/'(?:''|[^'])*'|\s+/g, (part) => (part.startsWith("'") ? part : " ")).trim();
  return { sql, bindings: statement.bindings };
}

async function incumbent(input: Case) {
  const points: Statement[] = [];
  let ordinarySearches = 0;
  const db: PgQueryable = {
    async query<Row>(sql: string, bindings: readonly unknown[] = []): Promise<{ rows: Row[] }> {
      if (sql.startsWith("SELECT candidate.set_code FROM unnest(")) return { rows: [] };
      if (sql.startsWith("WITH startable_listing AS (")) return { rows: [] };
      assert(sql.startsWith("SELECT catalog_item_id,") && sql.includes("card_number = $"), input.name);
      points.push({ sql, bindings });
      return { rows: input.hit ? [hitRow as Row] : [] };
    },
  };
  const result = await retrieveDiscoveryItems(
    {
      db,
      rescueEnabled: false,
      queryVocabulary: { expansions: {} },
      searchLexical: async () => {
        ordinarySearches++;
        return { items: [hitRow], facets: [], category_counts: [], total: 1, nextCursor: null };
      },
    },
    input.request,
  );
  assert.equal(points.length, input.key === null ? 0 : 1, input.name);
  const point = points[0] ?? null;
  if (point) {
    assert.deepEqual(point.bindings.slice(-3, -1), input.key, input.name);
    assert(!point.sql.includes("@@"), input.name);
    assert(!point.sql.includes(" OFFSET "), input.name);
  }
  const hit = input.key !== null && input.hit;
  assert.equal(result.retrievalMode, hit ? "structured" : "lexical", input.name);
  assert.equal(ordinarySearches, hit ? 0 : 1, input.name);
  return canonical(point);
}

export function incumbentStructuredLookups() {
  return Promise.all(cases.map(incumbent));
}

export async function compareStructuredLookups(binary: string) {
  assert(isAbsolute(binary), "Expected an absolute path to the locked Rust point-lookup example.");
  const output = execFileSync(binary, [], {
    input: JSON.stringify(cases.map(({ request }) => request)),
    encoding: "utf8",
    env: {},
    timeout: 5_000,
    maxBuffer: 512 * 1024,
  });
  const candidate = JSON.parse(output) as (Statement | null)[];
  const expected = await incumbentStructuredLookups();
  assert.equal(candidate.length, expected.length);
  for (const [index, point] of candidate.entries()) {
    assert.deepEqual(canonical(point), expected[index], cases[index]?.name);
  }
  return expected.length;
}
