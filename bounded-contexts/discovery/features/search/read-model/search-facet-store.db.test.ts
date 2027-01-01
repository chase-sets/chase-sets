import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as discoveryModule } from "../../../index";
import { createDiscoveryServices } from "../../../support/runtime-support/services";
import { discoveryItemSearchRoutes } from "../api/route";
import { createSearchFacetCache, type SearchFacets } from "./search-facet-cache";
import { answerUnfilteredCountsFromStore, UNFILTERED_COUNTING_RULE } from "./search-facet-store";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const STORE = "discovery_search_unfiltered_counts";
const SUMMARIES = "'field'::text AS kind";
const CATEGORIES = "COUNT(DISTINCT item.catalog_item_id)";
const ALL = JSON.stringify([[["status", "active"]], false, null]);

type Answer = SearchFacets & Readonly<{ total: number | null; count: number }>;

describe("stored counts of an unfiltered search, in PostgreSQL", () => {
  let pool: PgTransactionalPool;
  const failures = vi.fn();

  /** One API process: its own facet cache over the shared database, and every statement it sends. */
  function startProcess() {
    const sent: string[] = [];
    let held: Promise<void> | undefined;
    let release = () => {};
    const query = async (...statement: Parameters<PgTransactionalPool["query"]>) => {
      const [first] = statement as unknown[];
      const sql = typeof first === "string" ? first : String((first as { text?: string }).text);
      sent.push(sql);
      if (held && (sql.includes(SUMMARIES) || sql.includes(CATEGORIES))) await held;
      return pool.query(...statement);
    };
    const watched = new Proxy(pool, {
      get(target, property) {
        if (property === "query") return query;
        const value: unknown = Reflect.get(target, property);
        return typeof value === "function" ? (value as (...values: unknown[]) => unknown).bind(target) : value;
      },
    });
    const services = createDiscoveryServices(watched, {
      searchFacetCache: createSearchFacetCache(),
      searchTelemetry: { recordSearchRetrievalFailure: failures },
    });
    const app = discoveryItemSearchRoutes(services.items.search);
    return {
      sent,
      counted: (statement: string) => sent.filter((sql) => sql.includes(statement)).length,
      /** Counts begun from now on do not end before `release`. */
      holdCounts() {
        held = new Promise<void>((resolve) => (release = resolve));
      },
      releaseCounts() {
        release();
        held = undefined;
      },
      async search(query = "limit=24&includeTotal=true"): Promise<Answer> {
        const response = await app.request(`/?${query}`);
        expect(response.status).toBe(200);
        return (await response.json()) as Answer;
      },
    };
  }

  const countsOf = ({ facets, category_counts }: SearchFacets): SearchFacets => ({ facets, category_counts });
  const categoryA = (count: number) => [{ slug: "A", count }];

  async function addItem(id: string) {
    await pool.query(
      `INSERT INTO discovery_search_items
         (catalog_item_id, slug, title, status, category_names, category_slugs, dimension_filter_values,
          search_text, search_text_simple)
       VALUES ($1, $1, $1, 'active', '["A"]'::jsonb, '["A"]'::jsonb,
               '[{"dimensionId":"finish","optionId":"foil","label":"Finish","optionLabel":"Foil"}]'::jsonb,
               to_tsvector('english', 'stored'), to_tsvector('simple', 'stored'))`,
      [id],
    );
  }

  async function stored(rule = UNFILTERED_COUNTING_RULE) {
    const result = await pool.query<{ counts: unknown; age: number }>(
      `SELECT counts, EXTRACT(EPOCH FROM now() - counted_at)::float8 AS age FROM ${STORE} WHERE counting_rule = $1`,
      [rule],
    );
    return result.rows[0];
  }

  async function store(counts: unknown, age: string, rule = UNFILTERED_COUNTING_RULE) {
    await pool.query(
      `INSERT INTO ${STORE} (counting_rule, counts, counted_at) VALUES ($1, $2::jsonb, now() - $3::interval)
       ON CONFLICT (counting_rule) DO UPDATE SET counts = EXCLUDED.counts, counted_at = EXCLUDED.counted_at`,
      [rule, JSON.stringify(counts), age],
    );
  }

  beforeAll(async () => {
    if (!databaseBaseUrl) throw new Error("TEST_DATABASE_URL is required for the stored search counts DB lane.");
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl, ["discovery"], "stored_search_counts");
    await ensureMultiContextTestDatabases(databaseBaseUrl, databaseUrls);
    const pools = createMultiContextTestPools(databaseUrls);
    pool = pools.discovery;
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(discoveryModule, pool);
    for (const id of ["one", "two", "three"]) await addItem(id);
  }, 120_000);

  beforeEach(async () => {
    failures.mockClear();
    await pool.query(`DELETE FROM ${STORE}`);
  });

  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ discovery: pool });
  });

  it("keeps the table unlogged, so a restored database starts without counts", async () => {
    const result = await pool.query<{ relpersistence: string }>(
      `SELECT relpersistence FROM pg_class WHERE oid = '${STORE}'::regclass`,
    );
    expect(result.rows).toEqual([{ relpersistence: "u" }]);
  });

  it("answers a new process from the stored counts before its own count has ended", async () => {
    const first = startProcess();
    const counted = await first.search();
    expect(counted.category_counts).toEqual(categoryA(3));
    expect(counted.facets).toEqual([
      {
        id: "finish",
        kind: "dimension",
        label: "Finish",
        values: [{ id: "foil", label: "Foil", count: 3, selected: false }],
      },
    ]);
    expect([first.counted(SUMMARIES), first.counted(CATEGORIES)]).toEqual([1, 1]);
    await vi.waitFor(async () => expect((await stored())?.counts).toEqual(countsOf(counted)));

    await addItem("four");
    const second = startProcess();
    second.holdCounts();
    const answers = await Promise.all([second.search(), second.search(), second.search()]);
    for (const answer of answers) {
      // The counts are the stored ones. The total and the items are read anew.
      expect(countsOf(answer)).toEqual(countsOf(counted));
      expect([answer.total, answer.count]).toEqual([4, 4]);
    }
    // One count began behind the three answers and has not ended: its second statement was never sent.
    expect([second.counted(SUMMARIES), second.counted(CATEGORIES)]).toEqual([1, 0]);

    second.releaseCounts();
    await vi.waitFor(async () => expect((await second.search()).category_counts).toEqual(categoryA(4)));
    expect([second.counted(SUMMARIES), second.counted(CATEGORIES)]).toEqual([1, 1]);
    // The stored counts are under a minute old, so this count did not replace them.
    expect((await stored())?.counts).toEqual(countsOf(counted));
    expect(failures).not.toHaveBeenCalled();
  });

  it("replaces stored counts that are over a minute old with what it counted", async () => {
    await store({ facets: [], category_counts: categoryA(99) }, "2 minutes");
    const process = startProcess();
    expect((await process.search()).category_counts).toEqual(categoryA(99));
    await vi.waitFor(async () => {
      const row = await stored();
      expect((row?.counts as SearchFacets).category_counts).toEqual(categoryA(4));
      expect(row?.age).toBeLessThan(60);
    });
    expect((await process.search()).category_counts).toEqual(categoryA(4));
  });

  it("counts before it answers when the stored counts are a day old", async () => {
    await store({ facets: [], category_counts: categoryA(99) }, "24 hours 1 second");
    const process = startProcess();
    process.holdCounts();
    const waiting = process.search();
    await vi.waitFor(() => expect(process.counted(SUMMARIES)).toBe(1));
    expect(process.sent.some((sql) => sql.includes(STORE) && sql.startsWith("SELECT"))).toBe(true);
    process.releaseCounts();
    expect((await waiting).category_counts).toEqual(categoryA(4));
    await vi.waitFor(async () =>
      expect(((await stored())?.counts as SearchFacets).category_counts).toEqual(categoryA(4)),
    );
  });

  it("counts before it answers without a row of this counting rule, and leaves other rules' rows alone", async () => {
    await store({ facets: [], category_counts: categoryA(99) }, "1 second", "an-earlier-rule");
    const process = startProcess();
    expect((await process.search()).category_counts).toEqual(categoryA(4));
    await vi.waitFor(async () =>
      expect(((await stored())?.counts as SearchFacets).category_counts).toEqual(categoryA(4)),
    );
    expect(((await stored("an-earlier-rule"))?.counts as SearchFacets).category_counts).toEqual(categoryA(99));
  });

  it("counts before it answers when the stored counts cannot be read as counts", async () => {
    await store({ facets: "none", category_counts: categoryA(99) }, "1 second");
    const process = startProcess();
    expect((await process.search()).category_counts).toEqual(categoryA(4));
    expect(failures).not.toHaveBeenCalled();
  });

  it("answers a search although the table can be neither read nor written, and says so", async () => {
    await pool.query(`ALTER TABLE ${STORE} RENAME TO ${STORE}_away`);
    try {
      const process = startProcess();
      const answer = await process.search();
      expect(answer.category_counts).toEqual(categoryA(4));
      expect(answer.total).toBe(4);
      await vi.waitFor(() => expect(failures).toHaveBeenCalledTimes(2));
      for (const [failure] of failures.mock.calls as [{ error: { code?: string } }][])
        expect(failure.error.code).toBe("42P01");
    } finally {
      await pool.query(`ALTER TABLE ${STORE}_away RENAME TO ${STORE}`);
    }
  });

  it("never touches the stored counts for a filtered or price-ordered search", async () => {
    await store({ facets: [], category_counts: categoryA(99) }, "1 second");
    const process = startProcess();
    for (const query of ["category=A", "search=one", "inStock=true", "sort=price_asc", "dimension.finish=foil"]) {
      const answer = await process.search(query);
      expect(answer.category_counts.every(({ count }) => count !== 99)).toBe(true);
    }
    expect(process.sent.filter((sql) => sql.includes(STORE))).toEqual([]);
    expect(((await stored())?.counts as SearchFacets).category_counts).toEqual(categoryA(99));
  });

  it("lets the count that began last win, and only when it began a minute after the stored one", async () => {
    const write = async (count: number, beganSecondsAgo: number) => {
      // The process's clock says how long ago the count began. The database's clock says when that was.
      let time = 0;
      let done = () => {};
      const written = new Promise<void>((resolve) => (done = resolve));
      const db = {
        query: async (...statement: Parameters<PgTransactionalPool["query"]>) => {
          try {
            return await pool.query(...statement);
          } finally {
            if (String(statement[0]).startsWith("INSERT")) done();
          }
        },
      } as PgQueryable;
      const cache = answerUnfilteredCountsFromStore(createSearchFacetCache(), db, { now: () => time });
      await cache.read(ALL, async () => {
        time = beganSecondsAgo * 1_000;
        return { facets: [], category_counts: categoryA(count) };
      });
      await written;
    };
    const kept = async () => ((await stored())?.counts as SearchFacets | undefined)?.category_counts;

    await store({ facets: [], category_counts: categoryA(1) }, "10 minutes");
    // Began three minutes ago: seven minutes after the stored count.
    await write(2, 180);
    expect(await kept()).toEqual(categoryA(2));
    expect((await stored())?.age).toBeGreaterThan(179);
    // Began four minutes ago: before the stored count. An older count never replaces a newer one.
    await write(3, 240);
    expect(await kept()).toEqual(categoryA(2));
    // Began twenty seconds after the stored count: too soon to be worth a write.
    await write(4, 160);
    expect(await kept()).toEqual(categoryA(2));
    // Began over a minute after it.
    await write(5, 100);
    expect(await kept()).toEqual(categoryA(5));
    expect(failures).not.toHaveBeenCalled();
  });
});
