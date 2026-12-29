import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createQueryEmbeddingCache, type QueryEmbeddingCache } from "../domain/query-embedding-cache";
import type { DiscoveryEmbeddingProvider } from "../integrations/voyage-embedding-provider";
import { retrieveDiscoveryItems, type DiscoverySearchResult } from "./hybrid-retrieval";
import type { DiscoverySearchItemRow, DiscoverySearchParams, ListResult } from "./queries";

const dimensions = 1024;
const vector = Array.from({ length: dimensions }, (_, i) => [1, -0.03125, 1e-7][i] ?? 0);
const row = (id: string): DiscoverySearchItemRow => ({
  catalog_item_id: id,
  slug: id,
  language_code: "en",
  title_i18n: {},
  title: id,
  subtitle_i18n: null,
  subtitle: null,
  display_badges: [],
  card_variant: null,
  description_i18n: {},
  description: "",
  blueprint_id: null,
  blueprint_name: null,
  status: "active",
  category_names: [],
  category_slugs: [],
  tags: [],
  image_urls: [],
  product_asset_sets: [],
  image_fallback: null,
  market_summary: null,
  updated_at: "2026-07-10T00:00:00.000Z",
});
const hit = (id: string, similarity = "0.90") => {
  const { market_summary: _marketSummary, ...item } = row(id);
  return { ...item, semantic_similarity: similarity };
};
const lexical: ListResult<DiscoverySearchItemRow> = {
  items: [row("held")],
  facets: [
    { id: "rarity", kind: "field", label: "Rarity", values: [{ id: "rare", label: "Rare", count: 4, selected: true }] },
  ],
  category_counts: [{ slug: "singles", count: 4 }],
  total: 4,
  nextCursor: "preserve-unless-rescued",
};

const rows = [hit("held"), hit("related"), ...Array.from({ length: 24 }, (_, i) => hit("extra_" + i))];
const summaries = [
  {
    catalog_catalog_item_id: "related",
    lowest_price_amount: "7.50",
    lowest_price_currency_code: "USD",
    active_listing_count: 1,
    total_visible_quantity: 2,
  },
];

type Fixture = {
  name: string;
  request: DiscoverySearchParams;
  eligibility: { rescueEnabled: boolean; embeddingAvailable: boolean; protected: boolean; interpreted: boolean };
  lexical: ListResult<DiscoverySearchItemRow>;
  vector: number[] | null;
  candidates: ReturnType<typeof hit>[];
  summaries: typeof summaries;
  vectorReadFails: boolean;
  summaryReadFails: boolean;
};

function fixture(name: string, overrides: Omit<Partial<Fixture>, "name"> = {}): Fixture {
  const request = overrides.request ?? { search: "dragon" };
  return {
    name,
    eligibility: {
      rescueEnabled: true,
      embeddingAvailable: true,
      protected: false,
      interpreted: request.interpreted === true,
    },
    lexical,
    vector,
    candidates: rows,
    summaries,
    vectorReadFails: false,
    summaryReadFails: false,
    ...overrides,
    request,
  };
}

const validCursor = Buffer.from(
  JSON.stringify({ v: 2, tier: 0, baseMatch: true, rank: 0.3, title: "held", id: "held" }),
).toString("base64url");

const fixtures = [
  fixture("filters, threshold, item identity and bounded ordered rescue", {
    request: {
      search: "dragon",
      categories: ["singles", "sealed", "singles"],
      tag: "featured",
      priceMin: "5.00",
      priceCurrency: "USD",
      inStock: true,
      dimensionFilters: [{ dimensionId: "finish", optionId: "foil" }],
      marketActivity: "offers",
      fieldFilters: [{ fieldId: "rarity", value: "Rare" }],
      referenceFilters: [{ typeKey: "illustrator", referenceId: "art-1" }],
    },
  }),
  fixture("a semantic copy of the lexical row is not a rescue", { candidates: [hit("held")] }),
  fixture("a failed vector read keeps all lexical metadata", { vectorReadFails: true }),
  fixture("invalid vector length does not reach Postgres", { vector: [1] }),
  fixture("three lexical hits do not start embedding", {
    lexical: { ...lexical, items: [row("a"), row("b"), row("c")] },
  }),
  fixture("explicit non-relevance sort does not start embedding", {
    request: { search: "dragon", sort: "title_asc" },
  }),
  fixture("interpreted queries do not start embedding", {
    request: { search: "dragon", interpreted: true },
  }),
  fixture("wrong old cursor restarts; null lexical total is preserved on rescue", {
    request: { search: "dragon", cursor: "eyJraW5kIjoiaHlicmlkIiwib2Zmc2V0IjoyNH0", offset: 80, category: "singles" },
    lexical: { ...lexical, total: null },
    candidates: [hit("related")],
  }),
  fixture("valid lexical cursor does not start embedding", {
    request: { search: "dragon", cursor: validCursor },
  }),
  fixture("provider failure keeps lexical metadata", { vector: null }),
  fixture("a literal collector number suppresses rescue", {
    request: { search: "dragon 4/102" },
    eligibility: { rescueEnabled: true, embeddingAvailable: true, protected: true, interpreted: false },
  }),
  fixture("all-zero vector does not reach Postgres", { vector: Array<number>(dimensions).fill(0) }),
  fixture("a failed summary read cannot publish partially hydrated rows", { summaryReadFails: true }),
  fixture("no vector hits do not need a summary read", { candidates: [] }),
  fixture("the cache sees trimmed original text bounded by code points", {
    request: { search: "\uFEFF dragon " + "界".repeat(300) },
  }),
];

type Statement = { sql: string; bindings: readonly unknown[] };
type SemanticRescueOutput = DiscoverySearchResult & {
  embeddingAttempted: boolean;
  embeddingQuery: string | null;
  vectorRead: Statement | null;
  summaryRead: Statement | null;
};

function canonical({ sql, bindings }: Statement): Statement {
  return { sql: sql.replace(/'(?:''|[^'])*'|\s+/g, (part) => (part.startsWith("'") ? part : " ")).trim(), bindings };
}

async function incumbent(input: Fixture): Promise<SemanticRescueOutput> {
  let embeddingAttempted = false;
  let embeddingQuery: string | null = null;
  let vectorRead: Statement | null = null;
  let summaryRead: Statement | null = null;
  const queryCache = createQueryEmbeddingCache();
  const cache: QueryEmbeddingCache = {
    ...queryCache,
    getOrLoad(input, load) {
      assert.equal(embeddingQuery, null);
      embeddingQuery = input.query;
      return queryCache.getOrLoad(input, load);
    },
  };
  const provider: DiscoveryEmbeddingProvider = {
    model: "synthetic-fixture",
    dimensions,
    async embed(_texts, type) {
      assert(!embeddingAttempted && type === "query", input.name);
      embeddingAttempted = true;
      if (input.vector === null) throw new Error("synthetic embedding refusal");
      return { vectors: [input.vector], totalTokens: 1 };
    },
  };
  const db: PgQueryable = {
    async query<Row>(sql: string, bindings: readonly unknown[] = []): Promise<{ rows: Row[] }> {
      if (sql.includes("unnest($1::text[])") && sql.includes("candidate.set_code")) {
        return { rows: [] };
      }
      if (sql.includes("::halfvec(1024)")) {
        assert.equal(vectorRead, null, input.name);
        vectorRead = canonical({ sql, bindings });
        if (input.vectorReadFails) throw new Error("synthetic vector refusal");
        return { rows: input.candidates as Row[] };
      }
      assert(sql.startsWith("WITH startable_listing AS ("), input.name);
      assert.equal(summaryRead, null, input.name);
      summaryRead = canonical({ sql, bindings });
      if (input.summaryReadFails) throw new Error("synthetic summary refusal");
      return { rows: input.summaries as Row[] };
    },
  };
  const page = await retrieveDiscoveryItems(
    {
      db,
      provider: input.eligibility.embeddingAvailable ? provider : undefined,
      cache,
      rescueEnabled: input.eligibility.rescueEnabled,
      queryVocabulary: { expansions: {} },
      searchLexical: async () => input.lexical,
      searchNaturalKey: async () => ({ items: [], total: 0, facets: [], category_counts: [], nextCursor: null }),
    },
    input.request,
  );
  return { embeddingAttempted, embeddingQuery, vectorRead, summaryRead, ...page };
}

export async function incumbentSemanticRescue() {
  return Promise.all(fixtures.map(incumbent));
}

export async function compareSemanticRescue(binary: string) {
  assert(isAbsolute(binary), "Expected an absolute path to the locked Rust semantic rescue comparator.");
  const actual: SemanticRescueOutput[] = JSON.parse(
    execFileSync(binary, [], {
      input: JSON.stringify(fixtures),
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 2_000_000,
    }),
  );
  assert(Array.isArray(actual));
  const expected = await incumbentSemanticRescue();
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) {
    const { vectorRead, summaryRead, ...page } = actual[i];
    assert.deepEqual(
      {
        ...page,
        vectorRead: vectorRead === null ? null : canonical(vectorRead),
        summaryRead: summaryRead === null ? null : canonical(summaryRead),
      },
      expected[i],
      fixtures[i]?.name,
    );
  }
  return expected.length;
}
