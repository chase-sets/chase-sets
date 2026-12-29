import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { expect, it } from "vitest";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  canonical,
  mountedSearchResponse,
  phaseOf,
  type Phase,
  type Trace,
} from "../api/search-response-parity.test-support";
import { buildSimpleSearchQuery, foldSearchDiacritics, normalizeSimpleSearchText } from "../domain/normalization";
import { classifyProtectedSearchTokens } from "../domain/protected-search-tokens";
import { createQueryEmbeddingCache, type QueryEmbeddingCache } from "../domain/query-embedding-cache";
import { buildSearchSynonymQueries } from "../domain/search-synonyms";
import type { SearchCorrectionTerms } from "../domain/spelling-correction";
import { retrieveDiscoveryItems, type DiscoverySearchResult } from "./hybrid-retrieval";
import {
  searchDiscoveryItems,
  searchDiscoveryItemsByNaturalKey,
  searchDiscoveryCorrectedItems,
  type DiscoveryFacetKind,
  type DiscoverySearchParams,
} from "./queries";
import { sample } from "./search-lexical-parity.test-support";
import {
  compareDatabaseSearchPages,
  compareDatabaseSearchResponse,
  verifySearchReplay,
} from "./search-response-postgres.test-support";

const item = (suffix: string) => ({
  catalog_item_id: "cat_" + suffix,
  title: "Pikachu " + suffix,
  updated_at: "2026-01-01T00:00:00.123Z",
  lowest_price_amount: "3.50",
  lowest_price_currency_code: "USD",
  visible_quantity: 2,
  search_rank: "0.125",
  search_base_match: true,
  search_exact_tier: 1,
  search_title_identity: "pikachu",
});

const ids = [item("a"), item("b"), item("z")];
type MarketFixtureRow = {
  catalog_catalog_item_id: string;
  lowest_price_amount: string | null;
  lowest_price_currency_code: string | null;
  active_listing_count: number;
  total_visible_quantity: number;
};
const projected = ids.map<MarketFixtureRow>(({ catalog_item_id }) => ({
  catalog_catalog_item_id: catalog_item_id,
  lowest_price_amount: "3.50",
  lowest_price_currency_code: "USD",
  active_listing_count: 1,
  total_visible_quantity: 2,
}));
const facet = (kind: DiscoveryFacetKind, id: string, label: string) => ({
  kind,
  id,
  label,
  coverage: 2,
  distinct_count: 2,
  top_values: [{ id: "summarized", label: "Summarized", count: 2 }],
});
const facetSummaries = [facet("reference", "set", "Series"), facet("field", "finish", "Finish")];
const data = {
  list: ids,
  count: "3",
  market: projected,
  facetSummaries,
  facetValues: facetSummaries.map(({ kind, id }) => ({
    kind,
    id,
    rows: [{ id: "selected", label: "Selected", count: 1 }],
  })),
  categories: [{ slug: "singles", count: 9 }],
};
type FixtureRow = Record<string, unknown>;
type Options = {
  rows?: Omit<typeof data, "list"> & {
    list: FixtureRow[];
    point?: FixtureRow[];
    recoveryLists?: FixtureRow[][];
    semantic?: FixtureRow[];
    setCodes?: string[];
  };
  loadMarket?: boolean;
  loadFacets?: boolean;
  failure?: Phase;
  naturalKey?: { setCode: string; cardNumber: string };
  initial?: boolean;
  correctionTerms?: Record<string, SearchCorrectionTerms>;
  recovery?: { interpreted: boolean };
  hybrid?: boolean;
};

function fixture(
  name: string,
  request: DiscoverySearchParams,
  {
    rows = data,
    loadMarket = true,
    loadFacets = true,
    failure,
    naturalKey,
    initial = false,
    correctionTerms,
    recovery,
    hybrid = false,
  }: Options = {},
) {
  return {
    ...sample(
      name,
      request,
      request.search ? ["pika | pikachu", "pika | pikachu", true] : undefined,
      request.search ? "sv4 & 123" : undefined,
    ),
    rows,
    loadMarket,
    loadFacets,
    failure,
    naturalKey,
    initial,
    correctionTerms,
    recovery,
    hybrid,
  };
}

const naturalKey = { setCode: "sv04", cardNumber: "7" };
const pointRequest = {
  search: "SV04 0007/198",
  offset: 20,
  limit: 3,
  dimensionFilters: [{ dimensionId: "form", optionId: "raw" }],
};
const pointRows = {
  ...data,
  list: [
    { catalog_item_id: "cat_a", title: "Pikachu A", category_slugs: ["z", "é", "z", null, "", "e\u0301", "a"] },
    { catalog_item_id: "cat_b", title: "Pikachu B", category_slugs: ["a"] },
    { catalog_item_id: "cat_z", title: "Pikachu Z", category_slugs: null },
  ],
  market: projected.slice(0, 1),
};
const titleCursor = Buffer.from(JSON.stringify({ id: "cat_0", title: "Pikachu 0" })).toString("base64url");
const correctionRequest = { search: "charzard 004/102", limit: 200, includeTotal: true };
const correctionTerms = { charzard: { prefix: false, literal: false, candidates: ["charizard"] } };
const correctedRows = Array.from({ length: 51 }, (_, i) => item(String(i).padStart(2, "0")));
const recoveryRequest = {
  search: "charzard PSA 10",
  limit: 1,
  dimensionFilters: [{ dimensionId: "dim_finish", optionId: "foil" }],
};
const { condition, gradingCompany, grade } = catalogSeedIds.dimensions;
const vocabularyRows = [
  {
    dimension_id: gradingCompany.dimensionId,
    option_id: "psa",
    code: "PSA",
    label: "Professional Sports Authenticator",
    numeric_value: null,
  },
  { dimension_id: grade.dimensionId, option_id: "gem", code: "gem", label: "Gem Mint", numeric_value: "10.00" },
];
const underRecovery = (recoveryLists: FixtureRow[][], interpreted = false): Options => ({
  recovery: { interpreted },
  rows: { ...data, recoveryLists, facetSummaries: [], categories: [] },
  correctionTerms,
});

const hybridRequest = { ...recoveryRequest, search: "charzard english" };
const vector = Array.from({ length: 1_024 }, (_, i) => (i === 0 ? 1 : 0));
const hybridLists = (lists: FixtureRow[][]): Options => ({
  hybrid: true,
  correctionTerms,
  rows: {
    ...data,
    count: "0",
    recoveryLists: lists,
    facetSummaries: [],
    categories: [],
    market: [],
    semantic: [{ catalog_item_id: "cat_rescued", title: "Rescued", semantic_similarity: "0.90" }],
  },
});

const cases = [
  fixture("first page keeps every envelope field and reads only the visible items", {
    limit: 2,
    includeTotal: true,
    search: "pika",
    fieldFilters: [{ fieldId: "finish", value: " Selected " }],
  }),
  fixture("continuation keeps market summaries but never count or facets", {
    limit: 2,
    includeTotal: true,
    cursor: Buffer.from(JSON.stringify({ id: "cat_0", title: "Pikachu 0" })).toString("base64url"),
  }),
  fixture("invalid cursor restarts and restores facets", { limit: 2, cursor: "%?", offset: 14 }),
  fixture(
    "positive offset still gets total with facets and market disabled",
    { limit: 2, offset: 1 },
    {
      rows: { ...data, list: ids.slice(0, 2) },
      loadMarket: false,
      loadFacets: false,
    },
  ),
  fixture(
    "empty visible rows skip market but still ask for facets and categories",
    { includeTotal: true },
    {
      rows: { ...data, list: [], count: "0", facetSummaries: [], categories: [] },
    },
  ),
  fixture(
    "a failed facet-value read aborts before categories",
    { limit: 2, referenceFilters: [{ typeKey: "set", referenceId: "selected" }] },
    {
      rows: { ...data, facetSummaries: facetSummaries.slice(0, 1) },
      failure: "facet-value",
    },
  ),
  fixture("structured hit keeps all rows and counts only their category slugs", pointRequest, {
    naturalKey,
    rows: pointRows,
  }),
  fixture("structured miss can fall through without a second read", pointRequest, {
    naturalKey,
    rows: { ...pointRows, list: [] },
  }),
  fixture("structured hit can omit market hydration and still return categories", pointRequest, {
    naturalKey,
    rows: pointRows,
    loadMarket: false,
    loadFacets: false,
  }),
  fixture("structured query failures are not misses", pointRequest, {
    naturalKey,
    rows: pointRows,
    failure: "point",
  }),
  fixture("structured market failures are not misses", pointRequest, {
    naturalKey,
    rows: pointRows,
    failure: "market",
  }),
  fixture("initial point hit skips lexical work and its observation", pointRequest, {
    initial: true,
    rows: { ...data, point: pointRows.list },
  }),
  fixture(
    "initial point miss restores first-page count and facets on a rejected cursor",
    { ...pointRequest, cursor: "%?" },
    { initial: true },
  ),
  fixture(
    "initial point miss observes a zero once",
    { ...pointRequest, includeTotal: true },
    { initial: true, rows: { ...data, list: [], count: "0" } },
  ),
  fixture(
    "initial valid continuation ignores a possible point hit",
    { ...pointRequest, sort: "title_asc", cursor: titleCursor, offset: undefined },
    { initial: true, rows: { ...data, point: pointRows.list } },
  ),
  fixture("initial point failure cannot fall through", pointRequest, { initial: true, failure: "point" }),
  fixture("initial lexical failure after a miss makes no observation", pointRequest, {
    initial: true,
    failure: "list",
  }),
  fixture("correction caps visible results and does not hydrate its lookahead", correctionRequest, {
    correctionTerms,
    rows: { ...data, list: correctedRows },
  }),
  fixture("correction without a candidate only reads terms", correctionRequest, { correctionTerms: {} }),
  fixture("a rewritten query may still return an empty corrected page", correctionRequest, {
    correctionTerms,
    rows: { ...data, list: [] },
  }),
  fixture("a spelling-term failure is not a correction miss", correctionRequest, {
    correctionTerms,
    failure: "term",
  }),
  fixture("the interpreted lexical winner is not a pageable result", recoveryRequest, underRecovery([ids.slice(0, 2)])),
  fixture("the remainder can be corrected before falling back", recoveryRequest, underRecovery([[], ids.slice(0, 1)])),
  fixture(
    "a miss strips inferred filters before correcting the original",
    recoveryRequest,
    underRecovery([[], [], ids.slice(0, 1)]),
  ),
  fixture(
    "a marked query can correct but cannot be interpreted again",
    recoveryRequest,
    underRecovery([ids.slice(0, 1)], true),
  ),
  fixture(
    "a rejected raw cursor is not a fresh recovery attempt",
    { ...recoveryRequest, cursor: "%?" },
    underRecovery([]),
  ),
  fixture("a required term read failure aborts before literal fallback", recoveryRequest, {
    ...underRecovery([[]]),
    failure: "term",
  }),
  fixture("a required Catalog vocabulary read failure stops before correction", recoveryRequest, {
    ...underRecovery([]),
    failure: "vocabulary",
  }),
  fixture(
    "set-code classification precedes the structured hit, which bypasses lexical recovery and embedding",
    {
      ...pointRequest,
      search: "SV 0007/198",
    },
    {
      hybrid: true,
      rows: { ...pointRows, point: pointRows.list, setCodes: ["sv"] },
    },
  ),
  fixture(
    "an explicit zero offset allows interpretation, which wins before semantic rescue",
    { ...hybridRequest, offset: 0 },
    hybridLists([[], ids.slice(0, 1)]),
  ),
  fixture(
    "empty interpreted and corrected attempts give semantic rescue only the original query and filters",
    hybridRequest,
    hybridLists([[], [], [], []]),
  ),
  fixture(
    "a rejected raw cursor restarts for rescue, not for interpretation or correction",
    { ...hybridRequest, cursor: "%?", offset: 12 },
    hybridLists([[]]),
  ),
  fixture(
    "a raw offset skips lexical recovery but still permits rescue",
    { ...hybridRequest, offset: 2 },
    hybridLists([[]]),
  ),
  fixture("a required recovery failure forbids rescue", hybridRequest, {
    ...hybridLists([[], []]),
    failure: "term",
  }),
  fixture(
    "a failed optional vector read leaves the completed lexical result intact",
    { ...hybridRequest, includeTotal: true },
    {
      ...hybridLists([[], [], [], []]),
      failure: "vector",
    },
  ),
];
type Case = (typeof cases)[number];
type Output = {
  trace: Trace[];
  page: Awaited<ReturnType<typeof searchDiscoveryItems>> | null;
  initial: { retrievalMode: "structured" | "lexical"; lexicalCount: number | null } | null;
  recovery: Pick<DiscoverySearchResult, "retrievalMode" | "lexicalCount" | "interpretation"> | null;
  hybrid: Pick<DiscoverySearchResult, "retrievalMode" | "lexicalCount" | "cursorState" | "interpretation"> | null;
  recoveryEvents: string[];
  observations: boolean[];
  error: string | null;
};

function recordingDb(input: Case, trace: Trace[], recoveryEvents: string[], sentinel: Error): PgQueryable {
  const recoveryLists = input.rows.recoveryLists?.slice();
  return {
    async query<Row>(sql: string, bindings: readonly unknown[] = []): Promise<{ rows: Row[] }> {
      // Non-hybrid fixtures isolate lower-level reads with prepared text.
      if (!input.hybrid && sql.startsWith("SELECT candidate.set_code FROM unnest(")) return { rows: [] };
      const normalized = canonical(sql);
      const phase = phaseOf(normalized);
      trace.push({ phase, statement: { sql: normalized, bindings } });
      if (phase === "vocabulary") recoveryEvents.push("vocabulary");
      if (phase === input.failure) throw sentinel;
      const data = input.rows;
      switch (phase) {
        case "set-code":
          return { rows: (data.setCodes ?? []).map((set_code) => ({ set_code })) as Row[] };
        case "vocabulary":
          return { rows: vocabularyRows as Row[] };
        case "vector":
          return { rows: (data.semantic ?? []) as Row[] };
        case "count":
          return { rows: [{ count: data.count }] as Row[] };
        case "list":
          if (recoveryLists) {
            const next = recoveryLists.shift();
            assert(next, input.name);
            return { rows: next as Row[] };
          }
          return { rows: data.list as Row[] };
        case "point":
          return { rows: (data.point ?? (input.naturalKey ? data.list : [])) as Row[] };
        case "term": {
          const key = bindings[0];
          assert(typeof key === "string", input.name);
          const term = input.correctionTerms?.[key];
          return { rows: (term ? [term] : []) as Row[] };
        }
        case "market":
          return { rows: data.market as Row[] };
        case "facet-summary":
          return { rows: data.facetSummaries as Row[] };
        case "categories":
          return { rows: data.categories as Row[] };
        case "facet-value": {
          const id = bindings.at(-2);
          const group = data.facetValues.find((value) => value.id === id);
          assert(group, input.name);
          const column = { field: "value", reference: "reference_id", dimension: "option_id" }[group.kind];
          return {
            rows: group.rows.map(({ id: value, label, count }) => ({ [column]: value, label, count })) as Row[],
          };
        }
      }
    },
  };
}

async function observe(input: Case): Promise<Output> {
  const trace: Trace[] = [];
  const observations: boolean[] = [];
  const recoveryEvents: string[] = [];
  const empty = { initial: null, recovery: null, hybrid: null, recoveryEvents, observations };
  const sentinel = new Error(`fixture ${input.failure} refusal`);
  const db = recordingDb(input, trace, recoveryEvents, sentinel);
  const searchLexical: typeof searchDiscoveryItems = (db, request, options) =>
    searchDiscoveryItems(db, request, {
      ...options,
      // This fixture compares scheduling and assembly over the same prepared terms.
      searchQueries: input.terms,
      protectedQuery: input.protectedQuery,
      loadMarketSummaries: input.loadMarket,
      loadFacets: input.loadFacets,
    });
  try {
    if (input.hybrid) {
      const queryCache = createQueryEmbeddingCache();
      const cache: QueryEmbeddingCache = {
        ...queryCache,
        getOrLoad(input, load) {
          recoveryEvents.push(`embedding:${input.query}`);
          return queryCache.getOrLoad(input, load);
        },
      };
      const result = await retrieveDiscoveryItems(
        {
          db,
          rescueEnabled: true,
          provider: {
            model: "synthetic-hybrid-vector",
            dimensions: vector.length,
            async embed() {
              return { vectors: [vector], totalTokens: 1 };
            },
          },
          cache,
          queryVocabulary: { expansions: {} },
          onLexicalObservation: (zero) => observations.push(zero),
        },
        { ...input.request, interpreted: input.recovery?.interpreted },
      );
      assert(!input.failure || input.failure === "vector", input.name);
      const {
        retrievalMode,
        lexicalCount,
        cursorState,
        interpretation,
        items,
        facets,
        category_counts,
        total,
        nextCursor,
      } = result;
      return {
        ...empty,
        trace,
        hybrid: { retrievalMode, lexicalCount, cursorState, ...(interpretation ? { interpretation } : {}) },
        page: { items, facets, category_counts, total, nextCursor },
        error: null,
      };
    }
    if (input.recovery) {
      let initial = true;
      const result = await retrieveDiscoveryItems(
        {
          db,
          rescueEnabled: false,
          queryVocabulary: { expansions: {} },
          async searchLexical(db, request, options) {
            if (initial) {
              initial = false;
              return { items: [], facets: [], category_counts: [], total: null, nextCursor: null };
            }
            recoveryEvents.push(`remainder:${request.search}`);
            return searchDiscoveryItems(db, request, options);
          },
        },
        { ...input.request, interpreted: input.recovery.interpreted },
      );
      assert(!input.failure, input.name);
      if (result.items.length === 0) return { ...empty, trace, page: null, error: null };
      const { retrievalMode, lexicalCount, interpretation, items, facets, category_counts, total, nextCursor } = result;
      const recovery = { retrievalMode, lexicalCount, ...(interpretation ? { interpretation } : {}) };
      return { ...empty, trace, recovery, page: { items, facets, category_counts, total, nextCursor }, error: null };
    }
    if (input.correctionTerms) {
      const tokens = await classifyProtectedSearchTokens(input.request.search ?? "", async () => new Set());
      const page = await searchDiscoveryCorrectedItems(db, input.request, tokens, { expansions: {} });
      assert(!input.failure, input.name);
      return { ...empty, trace, page, error: null };
    }
    if (input.initial) {
      const result = await retrieveDiscoveryItems(
        {
          db,
          rescueEnabled: false,
          queryVocabulary: { expansions: {} },
          searchLexical,
          onLexicalObservation: (zero) => observations.push(zero),
        },
        input.request,
      );
      assert(!input.failure, input.name);
      const { retrievalMode, lexicalCount, items, facets, category_counts, total, nextCursor } = result;
      assert(retrievalMode === "structured" || retrievalMode === "lexical", input.name);
      return {
        ...empty,
        trace,
        page: { items, facets, category_counts, total, nextCursor },
        initial: { retrievalMode, lexicalCount },
        error: null,
      };
    }
    const page = input.naturalKey
      ? await searchDiscoveryItemsByNaturalKey(db, input.naturalKey, input.request, {
          loadMarketSummaries: input.loadMarket,
        })
      : await searchLexical(db, input.request, { queryVocabulary: { expansions: {} } });
    assert(!input.failure, input.name);
    return {
      ...empty,
      trace,
      page: input.naturalKey && page.items.length === 0 ? null : page,
      error: null,
    };
  } catch (error) {
    if (error !== sentinel) throw error;
    return { ...empty, trace, page: null, error: sentinel.message };
  }
}

function collation(input: Case) {
  const groupLabels = input.rows.facetSummaries.flatMap(({ id, label }) => [id, label]);
  const slugs = [...input.rows.list, ...(input.rows.point ?? [])].flatMap(({ category_slugs: slugs }) =>
    Array.isArray(slugs) ? slugs.filter((slug): slug is string => typeof slug === "string" && slug !== "") : [],
  );
  const labels = [...new Set([...groupLabels, ...slugs])].sort((a, b) => a.localeCompare(b));
  let rank = 0;
  return Object.fromEntries(
    labels.map((text, i) => {
      const previous = labels[i - 1];
      if (previous !== undefined && previous.localeCompare(text) !== 0) rank++;
      return [text, rank];
    }),
  );
}

async function incumbent() {
  return await Promise.all(cases.map(observe));
}

async function binaryCase(input: Case) {
  let correction;
  let recovery;
  if (input.correctionTerms && !input.hybrid) {
    const classified = await classifyProtectedSearchTokens(input.request.search ?? "", async () => new Set());
    const tokens = classified.map(({ raw, protected: protectedToken }) => {
      const key = normalizeSimpleSearchText(raw).toLowerCase();
      return { key, protected: protectedToken, latinWord: /^\p{Script=Latin}{3,}$/u.test(key) };
    });
    const words = [
      ...tokens.map(({ key }) => key),
      ...Object.values(input.correctionTerms).flatMap((term) => term.candidates),
    ];
    const expression = (value: string) => value.toLowerCase().split(" ").join(" <-> ");
    const expressions = Object.fromEntries(
      words.map((value) => [
        value,
        [expression(normalizeSimpleSearchText(value)), expression(buildSimpleSearchQuery(value))],
      ]),
    );
    correction = { tokens, expressions };
    if (input.recovery) {
      const query = "charzard";
      const remainder = await buildSearchSynonymQueries(query, async () => new Set(), { expansions: {} });
      const words = classified.map(({ raw, protected: protectedToken }) => ({
        raw,
        key: foldSearchDiacritics(raw).toLowerCase(),
        identifier: protectedToken && !/\p{N}/u.test(raw),
      }));
      recovery = {
        interpreted: input.recovery.interpreted,
        fresh: !input.request.cursor && !input.request.offset,
        words,
        vocabulary: vocabularyRows,
        remainder: {
          query,
          terms: { ...remainder, hasIdentityText: normalizeSimpleSearchText(query) !== "" },
          tokens: tokens.filter(({ key }) => key === query),
        },
      };
    }
  }
  return {
    ...input,
    hybrid: input.hybrid
      ? { vector, vocabulary: vocabularyRows, interpreted: input.recovery?.interpreted ?? false }
      : undefined,
    terms: input.hybrid ? undefined : input.terms,
    protectedQuery: input.hybrid ? undefined : input.protectedQuery,
    mode: input.hybrid
      ? "hybrid"
      : recovery
        ? "recovery"
        : correction
          ? "correction"
          : input.initial
            ? "initial"
            : input.naturalKey
              ? "structured"
              : "lexical",
    rows: {
      ...input.rows,
      point: input.naturalKey ? input.rows.list : input.rows.point,
      correctionTerms: input.correctionTerms,
    },
    collation: collation(input),
    correction,
    recovery,
  };
}

function compare(actual: readonly Output[], expected: readonly Output[]) {
  assert.equal(actual.length, expected.length);
  for (const [index, output] of actual.entries()) {
    assert.deepEqual(
      {
        ...output,
        trace: output.trace.map(({ phase, statement }) => ({
          phase,
          statement: { ...statement, sql: canonical(statement.sql) },
        })),
      },
      expected[index],
      cases[index]?.name,
    );
  }
}

it("keeps the complete response and the incumbent page-phase boundaries", async () => {
  const [first, continued, restarted, offset, empty, refused] = await incumbent();
  assert(first?.page && continued?.page && restarted?.page && offset?.page && empty?.page && refused);
  const phases = (result: Output) => result.trace.map(({ phase }) => phase);
  expect(phases(first)).toEqual(["count", "list", "market", "facet-summary", "facet-value", "categories"]);
  expect(first.page.items.map(({ catalog_item_id }) => catalog_item_id)).toEqual(["cat_a", "cat_b"]);
  expect(first.trace.find(({ phase }) => phase === "market")?.statement.bindings).toEqual([["cat_a", "cat_b"]]);
  expect(first.page.facets.map(({ id }) => id)).toEqual(["set", "finish"]);
  // The summary carries the values of the group without a selection.
  expect(first.page.facets.map(({ values }) => values[0]?.id)).toEqual(["summarized", "selected"]);
  expect(first.page.facets[1]?.values[0]?.selected).toBe(true);
  expect(first.page.category_counts).toEqual([{ slug: "singles", count: 9 }]);
  assert(first.page.nextCursor);
  expect(phases(continued)).toEqual(["list", "market"]);
  expect(continued.page.facets).toEqual([]);
  expect(continued.page.total).toBeNull();
  expect(restarted.page.facets).toHaveLength(2);
  expect(phases(offset)).toEqual(["count", "list"]);
  expect(offset.page.nextCursor).toBeNull();
  expect(phases(empty)).toEqual(["count", "list", "facet-summary", "categories"]);
  expect(empty.page.total).toBe(0);
  expect(refused.error).toBe("fixture facet-value refusal");
  expect(phases(refused)).toEqual(["list", "market", "facet-summary", "facet-value"]);
  expect(refused.page).toBeNull();
});

it("rejects lookahead hydration, missing category reads, lost facets, and swallowed read errors", async () => {
  const expected = await incumbent();
  compare(expected, expected);
  const wrong = (index: number, mutate: (output: Output) => void) => {
    const candidate = structuredClone(expected);
    const target = candidate[index];
    assert(target);
    mutate(target);
    assert.throws(() => compare(candidate, expected));
  };
  wrong(0, ({ trace }) => {
    const market = trace.find(({ phase }) => phase === "market");
    assert(market);
    market.statement.bindings = [["cat_a", "cat_b", "cat_z"]];
  });
  wrong(4, (output) => {
    output.trace = output.trace.filter(({ phase }) => phase !== "categories");
  });
  wrong(0, ({ page }) => {
    assert(page);
    page.facets.length = 0;
  });
  wrong(5, (output) => {
    output.error = null;
  });
  wrong(6, ({ page }) => {
    assert(page);
    page.category_counts.reverse();
  });
  wrong(7, (output) => {
    output.error = "fixture point refusal";
  });
  wrong(9, (output) => {
    output.error = null;
  });
  wrong(11, (output) => {
    output.observations.push(false);
  });
  wrong(12, (output) => {
    output.initial = { retrievalMode: "lexical", lexicalCount: null };
  });
  wrong(16, (output) => {
    output.observations.push(true);
  });
  wrong(17, ({ page }) => {
    assert(page);
    page.nextCursor = "cursor-from-the-uncorrected-result-set";
  });
  wrong(17, ({ page }) => {
    assert(page);
    page.total = 51;
  });
  wrong(21, (output) => {
    output.recoveryEvents.reverse();
  });
  wrong(23, ({ trace }) => {
    const lastList = trace.filter(({ phase }) => phase === "list").at(-1);
    assert(lastList);
    lastList.statement.bindings = [...lastList.statement.bindings, grade.dimensionId];
  });
  wrong(24, (output) => {
    output.recoveryEvents.push("vocabulary");
  });
  wrong(cases.length - 8, ({ trace }) => {
    const vocabulary = trace.find(({ phase }) => phase === "vocabulary");
    assert(vocabulary);
    vocabulary.statement.sql = vocabulary.statement.sql.replace(" AND status = 'active'", "");
  });
  wrong(cases.length - 7, ({ trace }) => {
    const [setCode, point] = trace;
    assert(setCode && point);
    trace.splice(0, 2, point, setCode);
  });
  wrong(cases.length - 5, ({ trace }) => {
    const vector = trace.find(({ phase }) => phase === "vector");
    assert(vector);
    vector.statement.bindings = [...vector.statement.bindings, "en"];
  });
  wrong(cases.length - 4, (output) => {
    output.recoveryEvents.unshift("vocabulary");
  });
  wrong(cases.length - 1, (output) => {
    output.observations = [];
  });
});

it("observes only a successful initial lexical read, never the structured result or a retry", async () => {
  const outcomes = await incumbent();
  const [hit, restarted, zero, continued, pointFailure, listFailure] = outcomes.slice(11);
  assert(hit?.page && restarted?.page && zero?.page && continued?.page && pointFailure && listFailure);
  const phases = ({ trace }: Output) => trace.map(({ phase }) => phase);
  expect(hit.initial).toEqual({ retrievalMode: "structured", lexicalCount: null });
  expect(hit.observations).toEqual([]);
  expect(phases(hit)).toEqual(["point", "market"]);
  expect(restarted.initial).toEqual({ retrievalMode: "lexical", lexicalCount: 3 });
  expect(restarted.observations).toEqual([false]);
  expect(phases(restarted)).toEqual(["point", "count", "list", "market", "facet-summary", "categories"]);
  expect(zero.initial).toEqual({ retrievalMode: "lexical", lexicalCount: 0 });
  expect(zero.observations).toEqual([true]);
  expect(continued.initial).toEqual({ retrievalMode: "lexical", lexicalCount: null });
  expect(continued.observations).toEqual([false]);
  expect(phases(continued)).toEqual(["list", "market"]);
  expect(pointFailure.observations).toEqual([]);
  expect(pointFailure.error).toBe("fixture point refusal");
  expect(phases(pointFailure)).toEqual(["point"]);
  expect(listFailure.observations).toEqual([]);
  expect(listFailure.error).toBe("fixture list refusal");
  expect(phases(listFailure)).toEqual(["point", "count", "list"]);

  const [point, interpreted, rescued, restartedRescue, offsetRescue, requiredFailure, optionalFailure] =
    outcomes.slice(-7);
  assert(
    point?.page &&
      interpreted?.page &&
      rescued?.page &&
      restartedRescue?.page &&
      offsetRescue?.page &&
      requiredFailure &&
      optionalFailure?.page,
  );
  expect(point.hybrid).toEqual({ retrievalMode: "structured", lexicalCount: null, cursorState: "fresh" });
  expect(point.observations).toEqual([]);
  expect(point.recoveryEvents).toEqual([]);
  expect(phases(point)).toEqual(["set-code", "point", "market"]);
  expect(point.trace[0]?.statement.bindings).toEqual([["sv"]]);
  expect(interpreted.hybrid).toMatchObject({
    retrievalMode: "lexical",
    interpretation: { remainingQuery: "charzard", applied: [{ param: "language", language: "en", label: "English" }] },
  });
  expect(interpreted.recoveryEvents).toEqual(["vocabulary"]);
  expect(interpreted.observations).toEqual([true]);
  expect(rescued.hybrid).toEqual({ retrievalMode: "rescue", lexicalCount: null, cursorState: "fresh" });
  expect(rescued.recoveryEvents).toEqual(["vocabulary", "embedding:charzard english"]);
  expect(rescued.page.items.map(({ catalog_item_id }) => catalog_item_id)).toEqual(["cat_rescued"]);
  const reads = rescued.trace.filter(({ phase }) => phase === "list" || phase === "vector");
  expect(reads.map(({ phase }) => phase)).toEqual(["list", "list", "list", "list", "vector"]);
  expect(reads[1]?.statement.bindings).toContain("en");
  expect(reads[2]?.statement.bindings).toContain("en");
  expect(reads[3]?.statement.bindings).not.toContain("en");
  expect(reads[4]?.statement.bindings).not.toContain("en");
  expect(reads[4]?.statement.bindings).toContain("dim_finish");
  expect(restartedRescue.hybrid).toEqual({ retrievalMode: "rescue", lexicalCount: 0, cursorState: "restarted" });
  expect(restartedRescue.recoveryEvents).toEqual(["embedding:charzard english"]);
  expect(offsetRescue.hybrid).toMatchObject({ retrievalMode: "rescue", cursorState: "fresh" });
  expect(offsetRescue.recoveryEvents).toEqual(["embedding:charzard english"]);
  expect(requiredFailure.error).toBe("fixture term refusal");
  expect(requiredFailure.page).toBeNull();
  expect(requiredFailure.observations).toEqual([true]);
  expect(requiredFailure.recoveryEvents).toEqual(["vocabulary"]);
  expect(optionalFailure.hybrid).toEqual({ retrievalMode: "lexical", lexicalCount: 0, cursorState: "fresh" });
  expect(optionalFailure.page.items).toEqual([]);
  expect(optionalFailure.observations).toEqual([true]);
  expect(phases(optionalFailure).at(-1)).toBe("vector");
});

it("keeps the structured hit, miss and error behavior distinct", async () => {
  const [, , , , , , hit, miss, noMarket, refused, marketRefused] = await incumbent();
  assert(hit?.page && miss && noMarket?.page && refused && marketRefused);
  expect(hit.page.total).toBe(3);
  expect(hit.page.nextCursor).toBeNull();
  expect(hit.page.facets).toEqual([]);
  expect(hit.page.category_counts).toEqual([
    { slug: "a", count: 2 },
    { slug: "é", count: 1 },
    { slug: "e\u0301", count: 1 },
    { slug: "z", count: 2 },
  ]);
  expect(hit.page.items.map(({ catalog_item_id }) => catalog_item_id)).toEqual(["cat_a", "cat_b", "cat_z"]);
  expect(hit.page.items.map(({ market_summary }) => market_summary?.active_listing_count ?? null)).toEqual([
    1,
    null,
    null,
  ]);
  expect(hit.trace.map(({ phase }) => phase)).toEqual(["point", "market"]);
  expect(hit.trace[1]?.statement.bindings).toEqual([
    ["cat_a", "cat_b", "cat_z"],
    '[{"dimensionId":"form","optionId":"raw"}]',
  ]);
  expect(noMarket.trace.map(({ phase }) => phase)).toEqual(["point"]);
  expect(noMarket.page.category_counts).toEqual(hit.page.category_counts);
  expect(noMarket.page.items.every(({ market_summary }) => market_summary === null)).toBe(true);
  expect(miss).toMatchObject({ page: null, error: null, trace: [{ phase: "point" }] });
  expect(refused).toMatchObject({ page: null, error: "fixture point refusal", trace: [{ phase: "point" }] });
  expect(marketRefused).toMatchObject({
    page: null,
    error: "fixture market refusal",
    trace: [{ phase: "point" }, { phase: "market" }],
  });
});

const binary = process.env.DISCOVERY_SEARCH_EXECUTION_PARITY_BINARY;

it("returns a bounded corrected page without a second count, cursor or facets", async () => {
  const [hit, noRewrite, empty, failed] = (await incumbent()).slice(17);
  assert(hit?.page && noRewrite && empty?.page && failed);
  const phases = ({ trace }: Output) => trace.map(({ phase }) => phase);
  expect(phases(hit)).toEqual(["term", "list", "market"]);
  expect(hit.trace[0]?.statement.bindings).toEqual(["charzard", "charzard%"]);
  expect(hit.trace[1]?.statement.bindings.at(-1)).toBe(51);
  expect(hit.trace[1]?.statement.bindings).toContain("((004 <-> 102) | (4 <-> 102))");
  expect(hit.trace[2]?.statement.bindings).toEqual([
    correctedRows.slice(0, 50).map(({ catalog_item_id }) => catalog_item_id),
  ]);
  expect(hit.page.items).toHaveLength(50);
  expect(hit.page.total).toBe(50);
  expect(hit.page.nextCursor).toBeNull();
  expect(hit.page.facets).toEqual([]);
  expect(hit.page.category_counts).toEqual([]);
  expect(phases(noRewrite)).toEqual(["term"]);
  expect(noRewrite.page).toBeNull();
  expect(phases(empty)).toEqual(["term", "list"]);
  expect(empty.page.total).toBe(0);
  expect(phases(failed)).toEqual(["term"]);
  expect(failed.error).toBe("fixture term refusal");
});

it("keeps interpretation local, spends one correction budget, and gates recovery on the raw request", async () => {
  const [lexical, interpreted, original, marked, restarted, refused, vocabularyRefused] = (await incumbent()).slice(21);
  assert(
    lexical?.page && interpreted?.page && original?.page && marked?.page && restarted && refused && vocabularyRefused,
  );
  const interpretedEvents = ["vocabulary", "remainder:charzard"];
  expect(lexical.recoveryEvents).toEqual(interpretedEvents);
  expect(lexical.recovery).toEqual({
    retrievalMode: "lexical",
    lexicalCount: null,
    interpretation: {
      remainingQuery: "charzard",
      applied: [
        {
          param: `dimension.${gradingCompany.dimensionId}`,
          optionId: "psa",
          label: "Professional Sports Authenticator",
        },
        { param: `dimension.${grade.dimensionId}`, optionId: "gem", label: "Gem Mint" },
      ],
    },
  });
  expect(lexical.page.nextCursor).toBeNull();
  expect(interpreted.recovery).toMatchObject({
    retrievalMode: "corrected",
    lexicalCount: 0,
    interpretation: { remainingQuery: "charzard" },
  });
  expect(original.recovery).toEqual({ retrievalMode: "corrected", lexicalCount: 0 });
  expect(original.recoveryEvents).toEqual(interpretedEvents);
  expect(original.trace.filter(({ phase }) => phase === "term").map(({ statement }) => statement.bindings[0])).toEqual([
    "charzard",
    "psa",
  ]);
  const lists = original.trace.filter(({ phase }) => phase === "list");
  expect(lists).toHaveLength(3);
  const bindings = (index: number) => JSON.stringify(lists[index]?.statement.bindings);
  expect(bindings(0)).toContain(grade.dimensionId);
  expect(bindings(1)).toContain(grade.dimensionId);
  expect(bindings(2)).not.toContain(grade.dimensionId);
  expect(bindings(2)).toContain("dim_finish");
  expect(marked.recoveryEvents).toEqual([]);
  expect(marked.recovery).toEqual(original.recovery);
  expect(restarted.recoveryEvents).toEqual([]);
  expect(restarted.trace).toEqual([]);
  expect(restarted.recovery).toBeNull();
  expect(refused.error).toBe("fixture term refusal");
  expect(refused.trace.map(({ phase }) => phase)).toEqual([
    "vocabulary",
    "list",
    "facet-summary",
    "categories",
    "term",
  ]);
  expect(vocabularyRefused.error).toBe("fixture vocabulary refusal");
  expect(vocabularyRefused.recoveryEvents).toEqual(["vocabulary"]);
  expect(vocabularyRefused.trace.map(({ phase }) => phase)).toEqual(["vocabulary"]);
  expect(vocabularyRefused.trace[0]?.statement.bindings).toEqual([
    [condition.dimensionId, gradingCompany.dimensionId, grade.dimensionId],
  ]);
  expect(vocabularyRefused.trace[0]?.statement.sql).toContain(
    "status = 'active' ORDER BY dimension_id, display_order, option_id",
  );
});

it.skipIf(!binary)("compares Rust page reads and results with the incumbent through the recording port", async () => {
  assert(binary && isAbsolute(binary), "Use the absolute path to the locked Rust example.");
  const output = execFileSync(binary, [], {
    input: JSON.stringify(await Promise.all(cases.map(binaryCase))),
    encoding: "utf8",
    env: {},
    timeout: 5_000,
    maxBuffer: 1024 * 1024,
  });
  compare(JSON.parse(output) as Output[], await incumbent());
});

const responseFixtures = (() => {
  const search = "search=Pok%C3%A9mon+%CE%9F%CE%A3+%E3%81%8C&limit=2&category=singles&field.finish=foil";
  const queries = [
    `${search}&includeTotal=true`,
    `${search}&cursor=invalid%3F&offset=7&includeTotal=false`,
    `${search}&interpreted=false`,
    `sort=title_asc&limit=2&cursor=${titleCursor}`,
    "search=SV+0007%2F198&limit=2&dimension.form=raw",
  ];
  const successes = queries.map((query, i) => ({
    rawQuery: query,
    input: fixture(
      query,
      {},
      {
        hybrid: true,
        rows: i === 4 ? { ...pointRows, point: pointRows.list.slice(0, 2), setCodes: ["sv"] } : data,
      },
    ),
  }));
  const rankBoundary = [
    ["incumbent decimal rank", 0.1],
    ["raw float4 widened to float8", Math.fround(0.1)],
  ] as const;
  const failedQuery =
    "search=Private+query&sort=custom-sort&category=singles&tag=private-tag&blueprintId=private-id&language=ja" +
    "&marketActivity=listings&priceMin=1.25&priceMax=7&inStock=true&field.finish=foil&reference.set=sv" +
    "&dimension.form=raw&cursor=invalid%3F";
  return [
    ...successes,
    {
      rawQuery: failedQuery,
      input: fixture("required list failure on a restarted read", {}, { hybrid: true, rows: data, failure: "list" }),
    },
    ...rankBoundary.map(([label, rank]) => ({
      rawQuery: search,
      input: fixture(
        label,
        {},
        {
          hybrid: true,
          rows: { ...data, list: data.list.map((row) => ({ ...row, search_rank: rank })) },
        },
      ),
    })),
  ];
})();

async function incumbentResponses() {
  return await Promise.all(
    responseFixtures.map(async ({ rawQuery, input }) => {
      const trace: Trace[] = [];
      const error = new Error("fixture list refusal");
      const db = recordingDb(input, trace, [], error);
      return { trace, ...(await mountedSearchResponse(rawQuery, db, input.failure ? error : undefined)) };
    }),
  );
}

it("exercises distinct lexical, restart, continuation and structured responses on the mounted route", async () => {
  const [fresh, restarted, interpreted, continued, structured, failure, rankText, rankWidened] =
    await incumbentResponses();
  assert(fresh && restarted && interpreted && continued && structured && failure && rankText && rankWidened);
  assert(fresh.trace.some(({ phase }) => phase === "count"));
  assert(restarted.trace.some(({ phase }) => phase === "count"));
  assert(!continued.trace.some(({ phase }) => phase === "count"));
  assert(structured.trace.some(({ phase }) => phase === "point"));
  expect(fresh.response).toMatchObject({ count: 2, retrievalMode: "lexical" });
  expect(restarted.response).toMatchObject({ cursorRestarted: true, total: 3 });
  assert(typeof interpreted.response === "object" && interpreted.response !== null);
  assert(!Object.hasOwn(interpreted.response, "cursorRestarted"));
  expect(structured.response).toMatchObject({ count: 2, retrievalMode: "structured" });
  expect(failure.observation).toMatchObject({
    filterState:
      "category,tag,blueprint,language,status,market-activity,price-min,price-max,in-stock,field,reference,dimension",
    sortOrder: "other",
    cursorState: "restarted",
    resultCount: null,
    total: null,
    zeroResults: null,
    lexicalZero: null,
    interpretation: "unknown",
    retrievalMode: null,
    outcome: "failure",
  });
  expect(failure.response).toBeNull();
  expect(JSON.stringify(failure.observation)).not.toMatch(
    /Private query|private-tag|private-id|custom-sort|fixture list refusal/,
  );

  function emittedCursor(response: unknown) {
    assert(response && typeof response === "object" && "nextCursor" in response);
    assert(typeof response.nextCursor === "string");
    return Buffer.from(response.nextCursor, "base64url").toString("utf8");
  }
  const decimal = emittedCursor(rankText.response);
  const widened = emittedCursor(rankWidened.response);
  expect(JSON.parse(decimal)).toMatchObject({ id: "cat_b", rank: 0.1 });
  expect(JSON.parse(widened)).toMatchObject({ id: "cat_b", rank: Math.fround(0.1) });
  assert.notEqual(decimal, widened);
});

it("refuses a database replay if any candidate phase, statement or binding differs", () => {
  const oracle = [
    {
      phase: "count",
      statement: { sql: "SELECT COUNT(*) AS count FROM items WHERE status = $1", bindings: ["active"] },
      rows: [],
    },
    {
      phase: "list",
      statement: { sql: "SELECT id FROM items WHERE status = $1 ORDER BY id LIMIT $2", bindings: ["active", 2] },
      rows: [],
    },
  ] satisfies Array<Trace & { rows: unknown[] }>;
  const [count, list] = oracle;
  assert(count && list);
  const accepted = { ...list, statement: { ...list.statement, sql: "\n  " + list.statement.sql } };
  assert.deepEqual(
    verifySearchReplay(oracle, [count, accepted]).map(({ statement }) => statement),
    [count.statement, accepted.statement],
  );
  for (const invalid of [
    [count],
    [list, count],
    [count, { ...list, statement: { ...list.statement, bindings: ["active", 3] } }],
    [count, { ...list, statement: { ...list.statement, sql: list.statement.sql.replace("items", "other") } }],
    [count, { ...list, statement: { ...list.statement, sql: list.statement.sql + "; SELECT 1" } }],
  ]) {
    assert.throws(() => verifySearchReplay(oracle, invalid));
  }
});

it("admits only the exact relevance rank transport delta for a mounted continuation", async () => {
  const first = responseFixtures[0];
  assert(first);
  const sentinel = new Error("fixture list refusal");
  const { response } = await mountedSearchResponse(first.rawQuery, recordingDb(first.input, [], [], sentinel));
  assert(
    response && typeof response === "object" && "nextCursor" in response && typeof response.nextCursor === "string",
  );
  const query = new URLSearchParams(first.rawQuery);
  query.set("cursor", response.nextCursor);
  const trace: Trace[] = [];
  await mountedSearchResponse(query.toString(), recordingDb(first.input, trace, [], sentinel));
  const original = trace.find(({ phase }) => phase === "list")?.statement;
  assert(original && original.sql.includes("::real)"));
  const projection =
    "catalog_item_id, slug, language_code, title_i18n, title, subtitle_i18n, subtitle, display_badges, description_i18n, description, blueprint_id, blueprint_name, status, category_names, category_slugs, tags, image_urls, product_asset_sets, image_fallback, lowest_price_amount, lowest_price_currency_code, visible_quantity, updated_at, candidate.search_rank::text AS search_rank, search_base_match, search_title_identity, search_exact_tier";
  const sql = canonical(original.sql)
    .replace(/^SELECT \*, /, `SELECT ${projection}, `)
    .replace("search_base_match DESC, search_rank DESC", "search_base_match DESC, candidate.search_rank DESC");
  const oracle = [{ phase: "list", statement: original, rows: [] }] satisfies Array<Trace & { rows: unknown[] }>;
  const withSql = (sql: string) => [{ phase: "list" as const, statement: { ...original, sql } }];
  assert.equal(verifySearchReplay(oracle, withSql(sql), { textRank: true })[0]?.statement.sql, sql);
  assert.throws(() => verifySearchReplay(oracle, withSql(sql)));
  for (const mutant of [
    original.sql,
    sql.replace("candidate.search_rank DESC", "search_rank DESC"),
    sql.replace("search_base_match::integer, search_rank)", "search_base_match::integer, search_rank::text)"),
    sql.replace("FROM discovery_search_items WHERE", "FROM another_table WHERE"),
    sql.replace("FROM discovery_search_items AS printed", "FROM another_table AS printed"),
    sql.replace("title ASC", "title DESC"),
    sql.replace(/LIMIT (\$\d+)$/, "LIMIT ($1 + 1)"),
  ]) {
    assert.notEqual(mutant, sql);
    assert.throws(() => verifySearchReplay(oracle, withSql(mutant), { textRank: true }));
  }
});

it("admits only a decimal text projection for the mounted market hydration statement", async () => {
  const first = (await incumbentResponses())[0];
  const original = first?.trace.find(({ phase }) => phase === "market")?.statement;
  assert(original);
  const sql = canonical(original.sql);
  const native = sql.replace("END AS lowest_price_amount,", "END::text AS lowest_price_amount,");
  assert.notEqual(native, sql);
  const oracle = [{ phase: "market", statement: original, rows: [] }] satisfies Array<Trace & { rows: unknown[] }>;
  const candidate = (sql: string) => [{ phase: "market" as const, statement: { ...original, sql } }];
  assert.equal(verifySearchReplay(oracle, candidate(native), { textMarketPrice: true })[0]?.statement.sql, native);
  assert.throws(() => verifySearchReplay(oracle, candidate(native)));
  for (const mutant of [
    sql,
    native.replace("END::text", "END::float8"),
    native.replace("COUNT(*)::integer", "COUNT(*)::bigint"),
    native.replace("MIN(price_amount::numeric)", "MAX(price_amount::numeric)"),
    native.replace("discovery_market_listings", "another_relation"),
  ]) {
    assert.notEqual(mutant, native);
    assert.throws(() => verifySearchReplay(oracle, candidate(mutant), { textMarketPrice: true }));
  }
});

it.skipIf(!binary)("replays Rust search reads and rejects rows that changed", async () => {
  assert(binary && isAbsolute(binary), "Use the absolute path to the locked Rust example.");
  const executable = binary;
  const rawQuery = "sort=title_asc&limit=2&includeTotal=true";
  const phases: readonly Phase[] = ["count", "list", "facet-summary", "categories"];

  function fixtureReader(changeCountOnReplay: boolean) {
    const calls: Trace[] = [];
    const reader: PgQueryable = {
      async query<R>(sql: string, bindings: readonly unknown[] = []) {
        const phase = phaseOf(canonical(sql));
        assert.equal(phase, phases[calls.length % phases.length]);
        const replay = calls.length >= phases.length;
        calls.push({ phase, statement: { sql: canonical(sql), bindings } });
        const rows = phase === "count" ? [{ count: replay && changeCountOnReplay ? "1" : "0" }] : [];
        return { rows: rows as R[] };
      },
    };
    return { reader, calls };
  }

  const same = fixtureReader(false);
  const compared = await compareDatabaseSearchResponse(executable, rawQuery, same.reader);
  assert.deepEqual(compared.phases, phases);
  expect(compared.response).toMatchObject({ count: 0, total: 0, retrievalMode: "lexical" });
  assert.deepEqual(same.calls.slice(phases.length), same.calls.slice(0, phases.length));

  const constrained = fixture(
    "market-constrained dimension replay",
    {},
    {
      rows: {
        ...data,
        list: [],
        count: "0",
        facetSummaries: [facet("dimension", "form", "Form")],
        facetValues: [{ kind: "dimension", id: "form", rows: [{ id: "raw", label: "Raw", count: 0 }] }],
      },
    },
  );
  const constrainedCalls: Trace[] = [];
  const constrainedResult = await compareDatabaseSearchResponse(
    executable,
    "marketActivity=any&dimension.form=raw&sort=price_asc&limit=1&includeTotal=true",
    recordingDb(constrained, constrainedCalls, [], new Error("unexpected dimension error")),
  );
  assert.deepEqual(constrainedResult.phases, ["count", "list", "facet-summary", "facet-value", "categories"]);
  assert.deepEqual(
    constrainedCalls.slice(constrainedResult.phases.length),
    constrainedCalls.slice(0, constrainedResult.phases.length),
  );

  const changed = fixtureReader(true);
  await assert.rejects(compareDatabaseSearchResponse(executable, rawQuery, changed.reader), (error: unknown) => {
    assert(error instanceof assert.AssertionError);
    assert.deepEqual(error.actual, [{ count: "1" }]);
    assert.deepEqual(error.expected, [{ count: "0" }]);
    return true;
  });
  assert.equal(changed.calls.length, phases.length + 1);

  const pointQuery = "search=SV+0007%2F198&limit=3";
  const mixedCurrency = {
    lowest_price_amount: null,
    lowest_price_currency_code: null,
    active_listing_count: 2,
    total_visible_quantity: 3,
  };
  const pointInput = fixture(
    "point replay",
    {},
    {
      hybrid: true,
      rows: {
        ...pointRows,
        point: pointRows.list,
        market: [...pointRows.market, { catalog_catalog_item_id: "cat_b", ...mixedCurrency }],
        setCodes: ["sv"],
      },
    },
  );
  const pointPhases = ["set-code", "point", "market"];
  const pointCalls: Trace[] = [];
  const point = await compareDatabaseSearchResponse(
    executable,
    pointQuery,
    recordingDb(pointInput, pointCalls, [], new Error("unexpected point error")),
    "structured",
  );
  assert.deepEqual(point.phases, pointPhases);
  assert.deepEqual(pointCalls.slice(pointPhases.length), pointCalls.slice(0, pointPhases.length));
  expect(point.response).toMatchObject({
    items: [
      { catalog_item_id: "cat_a", market_summary: { lowest_price_amount: "3.50", lowest_price_currency_code: "USD" } },
      { catalog_item_id: "cat_b", market_summary: mixedCurrency },
      { catalog_item_id: "cat_z", market_summary: null },
    ],
    count: 3,
    total: 3,
    retrievalMode: "structured",
    lexicalCount: null,
    nextCursor: null,
  });
  const textMarket = await compareDatabaseSearchResponse(
    executable,
    pointQuery,
    recordingDb(pointInput, [], [], new Error("unexpected point error")),
    "structured",
    { textMarketPrice: true },
  );
  assert.deepEqual(textMarket.response, point.response);

  const wrongPathCalls: Trace[] = [];
  await assert.rejects(
    compareDatabaseSearchResponse(
      executable,
      pointQuery,
      recordingDb(pointInput, wrongPathCalls, [], new Error("unexpected point error")),
    ),
    /Unexpected retrieval path in the lexical response fixture/,
  );
  assert.deepEqual(
    wrongPathCalls.map(({ phase }) => phase),
    pointPhases,
  );
});

it.skipIf(!binary)("keeps newest cursor bytes and both SQL boundary fields across a timestamp tie", async () => {
  assert(binary && isAbsolute(binary), "Use the absolute path to the locked Rust example.");
  const shared = "2026-01-01T00:00:00.234Z";
  const items = (
    [
      ["d", "2026-01-02T00:00:00.103Z"],
      ["c", shared],
      ["b", shared],
      ["a", "2025-12-31T00:00:00.105Z"],
    ] as const
  ).map(([id, stamp]) => ({
    ...item(id),
    // node-postgres returns a Date for timestamptz on the incumbent path.
    updated_at: new Date(stamp),
  }));
  const boundaries: string[][] = [];
  const reader: PgQueryable = {
    async query<Row>(sql: string, bindings: readonly unknown[] = []) {
      const text = canonical(sql);
      const phase = phaseOf(text);
      if (phase === "count") return { rows: [{ count: String(items.length) }] as Row[] };
      if (["market", "facet-summary", "categories"].includes(phase)) return { rows: [] };
      assert.equal(phase, "list");
      assert(text.includes("ORDER BY updated_at DESC, catalog_item_id DESC"));
      const key = /\(updated_at, catalog_item_id\) < \(\$(\d+)::timestamptz, \$(\d+)\)/.exec(text);
      if (!key) return { rows: items.slice(0, 3) as Row[] };
      const at = bindings[Number(key[1]) - 1];
      const id = bindings[Number(key[2]) - 1];
      assert(typeof at === "string" && typeof id === "string");
      boundaries.push([at, id]);
      const next = items.filter((row) => {
        const rowAt = row.updated_at.toISOString();
        return rowAt < at || (rowAt === at && row.catalog_item_id < id);
      });
      return { rows: next.slice(0, 3) as Row[] };
    },
  };
  await compareDatabaseSearchPages(binary, "sort=newest&limit=2&includeTotal=true", reader, [
    ["cat_d", "cat_c"],
    ["cat_b", "cat_a"],
  ]);
  assert.deepEqual(boundaries, [
    [shared, "cat_c"],
    [shared, "cat_c"],
  ]);
});

it.skipIf(!binary)("matches mounted item-search responses and their SQL traces in Rust", async () => {
  assert(binary && isAbsolute(binary), "Use the absolute path to the locked Rust example.");
  const expected = await incumbentResponses();
  const requests = await Promise.all(
    responseFixtures.map(async ({ rawQuery, input }) => ({
      ...(await binaryCase(input)),
      mode: "http",
      rawQuery,
    })),
  );
  const output = execFileSync(binary, [], {
    input: JSON.stringify(requests),
    encoding: "utf8",
    env: {},
    timeout: 5_000,
    maxBuffer: 1024 * 1024,
  });
  const actual = JSON.parse(output) as (Output & { response: unknown; observation: unknown })[];
  assert.equal(actual.length, responseFixtures.length);
  expected.forEach(({ trace, observations, observation, response }, index) => {
    const candidate = actual[index];
    const label = responseFixtures[index]?.input.name;
    assert(candidate, label);
    assert.equal(candidate.error, response === null ? "fixture list refusal" : null, label);
    assert.deepEqual(candidate.response ?? null, response, label);
    assert.deepEqual(candidate.observation, observation, label);
    assert.deepEqual(candidate.observations, observations, label);
    assert.deepEqual(
      candidate.trace.map(({ phase, statement }) => ({
        phase,
        statement: { ...statement, sql: canonical(statement.sql) },
      })),
      trace,
      label,
    );
  });
});

it.skipIf(!binary)("replays correction terms and both lists before accepting the corrected response", async () => {
  assert(binary && isAbsolute(binary), "Use the absolute path to the locked Rust example.");
  const rawQuery = "search=charzard&limit=2&includeTotal=true";
  const input = fixture(
    "one typo with a corrected hit",
    { search: "charzard", limit: 2, includeTotal: true },
    {
      hybrid: true,
      correctionTerms,
      rows: { ...data, count: "0", recoveryLists: [[], ids.slice(0, 1)] },
    },
  );
  const trace: Trace[] = [];
  const sentinel = new Error("unexpected correction fixture refusal");
  const expected = await mountedSearchResponse(rawQuery, recordingDb(input, trace, [], sentinel));
  expect(expected.response).toMatchObject({ count: 1, retrievalMode: "corrected", lexicalCount: 0 });
  const phases = trace.map(({ phase }) => phase);
  expect(phases.filter((phase) => phase === "term" || phase === "list")).toEqual(["list", "term", "list"]);

  function readerForReplay(changeTerm: boolean) {
    const reads: Phase[] = [];
    const passes = [recordingDb(input, [], [], sentinel), recordingDb(input, [], [], sentinel)];
    const reader: PgQueryable = {
      async query<R>(sql: string, bindings: readonly unknown[] = []) {
        const replay = reads.length >= phases.length;
        const db = passes[replay ? 1 : 0];
        assert(db);
        const phase = phaseOf(canonical(sql));
        reads.push(phase);
        const result = await db.query<R>(sql, bindings);
        if (changeTerm && replay && phase === "term") return { rows: [] as R[] };
        return result;
      },
    };
    return { reader, reads };
  }

  const good = readerForReplay(false);
  const corrected = await compareDatabaseSearchResponse(binary, rawQuery, good.reader, "corrected");
  assert.deepEqual(corrected.response, expected.response);
  assert.deepEqual(good.reads, [...phases, ...phases]);

  const mutant = readerForReplay(true);
  await assert.rejects(compareDatabaseSearchResponse(binary, rawQuery, mutant.reader, "corrected"), {
    code: "ERR_ASSERTION",
  });
  assert.deepEqual(mutant.reads, [...phases, ...phases.slice(0, phases.indexOf("term") + 1)]);
});
