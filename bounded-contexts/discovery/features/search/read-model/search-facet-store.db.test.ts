import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPgPool, type PgPoolClient, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as discoveryModule } from "../../../index";
import { createDiscoveryServices } from "../../../support/runtime-support/services";
import { discoveryItemSearchRoutes } from "../api/route";
import { createSearchFacetCache, type SearchFacets } from "./search-facet-cache";
import { UNFILTERED_COUNTING_RULE } from "./search-facet-store";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const STORE = "discovery_search_unfiltered_counts";
const SUMMARIES = "'field'::text AS kind";
const CATEGORIES = "SELECT category_slug AS slug, COUNT(*)::integer AS count";
const LOCK = "pg_try_advisory_xact_lock";
// Roles are the server's, not the database's, so each run names its own.
const READER = `stored_counts_reader_${randomBytes(8).toString("hex")}`;

// A test that waits for an answer that does not come fails soon, and lets go of what it holds.
vi.setConfig({ testTimeout: 30_000 });

type Answer = SearchFacets & Readonly<{ total: number | null; count: number }>;
type Sent = Readonly<{ on: "pool" | "transaction"; sql: string }>;

describe("stored counts of an unfiltered search, in PostgreSQL", () => {
  // What the tests arrange and inspect with.
  let pool: PgTransactionalPool;
  // What every API process searches with: two connections in all, as production's Discovery pool has.
  let two: PgTransactionalPool;
  // The same for a role that may read every table and write none.
  let reader: PgTransactionalPool;
  let readerCreated = false;
  const failures = vi.fn();
  // A test that fails while it holds counts must not leave a transaction open for the ones after it.
  const releases: (() => void)[] = [];

  /** One API process: its own counts in memory over the shared two connections, and every statement it sends. */
  function startProcess(searchPool = two) {
    const sent: Sent[] = [];
    let held: Promise<void> | undefined;
    let release = () => {};
    const watch = <Target extends { query: PgTransactionalPool["query"] }>(target: Target, on: Sent["on"]): Target =>
      new Proxy(target, {
        get(inner, property) {
          if (property === "query")
            return async (...statement: Parameters<PgTransactionalPool["query"]>) => {
              const [first] = statement as unknown[];
              const sql = typeof first === "string" ? first : String((first as { text?: string }).text);
              sent.push({ on, sql });
              if (held && (sql.includes(SUMMARIES) || sql.includes(CATEGORIES))) await held;
              return inner.query(...statement);
            };
          if (property === "connect" && on === "pool")
            return async () =>
              watch((await (inner as unknown as PgTransactionalPool).connect()) as PgPoolClient, "transaction");
          const value: unknown = Reflect.get(inner, property);
          return typeof value === "function" ? (value as (...values: unknown[]) => unknown).bind(inner) : value;
        },
      });
    const services = createDiscoveryServices(watch(searchPool, "pool"), {
      searchFacetCache: createSearchFacetCache(),
      searchTelemetry: { recordSearchRetrievalFailure: failures },
    });
    const app = discoveryItemSearchRoutes(services.items.search);
    const sqlOf = (on: Sent["on"]) => sent.filter((statement) => statement.on === on).map(({ sql }) => sql);
    return {
      sent,
      sqlOf,
      counted: (on: Sent["on"]) =>
        [SUMMARIES, CATEGORIES].map((part) => sqlOf(on).filter((sql) => sql.includes(part)).length),
      /** Counts begun from now on do not end before `releaseCounts`. */
      holdCounts() {
        held = new Promise<void>((resolve) => (release = resolve));
        releases.push(() => release());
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
  const finishFoil = (count: number) => [
    {
      id: "finish",
      kind: "dimension",
      label: "Finish",
      values: [{ id: "foil", label: "Foil", count, selected: false }],
    },
  ];
  let items = 0;

  async function addItem() {
    items += 1;
    await pool.query(
      `INSERT INTO discovery_search_items
         (catalog_item_id, slug, title, status, category_names, category_slugs, dimension_filter_values,
          search_text, search_text_simple)
       VALUES ($1, $1, $1, 'active', '["A"]'::jsonb, '["A"]'::jsonb,
               '[{"dimensionId":"finish","optionId":"foil","label":"Finish","optionLabel":"Foil"}]'::jsonb,
               to_tsvector('english', 'stored'), to_tsvector('simple', 'stored'))`,
      [`item-${items}`],
    );
  }

  async function stored(rule = UNFILTERED_COUNTING_RULE) {
    const result = await pool.query<{ counts: SearchFacets; age: number; counted_at: Date }>(
      `SELECT counts, counted_at, EXTRACT(EPOCH FROM now() - counted_at)::float8 AS age
         FROM ${STORE} WHERE counting_rule = $1`,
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

  /** The search connections that are inside a transaction right now. */
  async function openTransactions() {
    const result = await pool.query<{ open: number }>(
      `SELECT count(*)::integer AS open FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'`,
    );
    return result.rows[0]!.open;
  }

  /** Holds a process's recount of an old row open, inside its transaction and holding the lock. */
  async function heldRecount(process: ReturnType<typeof startProcess>) {
    process.holdCounts();
    expect((await process.search()).category_counts).toEqual(categoryA(99));
    await vi.waitFor(() => expect(process.counted("transaction")).toEqual([1, 0]));
    await vi.waitFor(async () => expect(await openTransactions()).toBe(1));
  }

  /** Roles belong to the server, which the database's own role may not change. */
  async function asAdmin(work: (admin: PgTransactionalPool) => Promise<unknown>) {
    const admin = createPgPool(databaseBaseUrl!, { max: 1 });
    try {
      await work(admin);
    } finally {
      await closeMultiContextTestPools({ admin });
    }
  }

  beforeAll(async () => {
    if (!databaseBaseUrl) throw new Error("TEST_DATABASE_URL is required for the stored search counts DB lane.");
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl, ["discovery"], "stored_search_counts");
    await ensureMultiContextTestDatabases(databaseBaseUrl, databaseUrls);
    const pools = createMultiContextTestPools(databaseUrls);
    pool = pools.discovery;
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(discoveryModule, pool);
    two = createPgPool(databaseUrls.discovery, { max: 2 });
    const readerUrl = new URL(databaseUrls.discovery);
    readerUrl.username = READER;
    readerUrl.password = randomBytes(24).toString("hex");
    await asAdmin((admin) => admin.query(`CREATE ROLE ${READER} LOGIN PASSWORD '${readerUrl.password}'`));
    readerCreated = true;
    await pool.query(
      `GRANT USAGE ON SCHEMA public TO ${READER}; GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${READER}`,
    );
    reader = createPgPool(readerUrl.toString(), { max: 2 });
    for (let count = 0; count < 3; count += 1) await addItem();
  }, 120_000);

  beforeEach(async () => {
    failures.mockClear();
    await pool.query(`DELETE FROM ${STORE}`);
  });

  afterEach(async () => {
    for (const release of releases.splice(0)) release();
    await vi.waitFor(async () => expect(await openTransactions()).toBe(0), { timeout: 10_000 });
  });

  afterAll(async () => {
    if (reader) await closeMultiContextTestPools({ reader });
    if (two) await closeMultiContextTestPools({ two });
    try {
      if (readerCreated) {
        await pool.query(
          `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${READER}; REVOKE ALL ON SCHEMA public FROM ${READER}`,
        );
        await asAdmin((admin) => admin.query(`DROP ROLE ${READER}`));
      }
    } finally {
      if (pool) await closeMultiContextTestPools({ discovery: pool });
    }
  });

  it("keeps the table unlogged, so a restored database starts without counts", async () => {
    const result = await pool.query<{ relpersistence: string }>(
      `SELECT relpersistence FROM pg_class WHERE oid = '${STORE}'::regclass`,
    );
    expect(result.rows).toEqual([{ relpersistence: "u" }]);
  });

  it("counts once without a row, in the transaction that stores it, and answers the next process from the row", async () => {
    const first = startProcess();
    const counted = await first.search();
    expect(counted.category_counts).toEqual(categoryA(items));
    expect(counted.facets).toEqual(finishFoil(items));
    expect([first.counted("transaction"), first.counted("pool")]).toEqual([
      [1, 1],
      [0, 0],
    ]);
    expect((await stored())?.counts).toEqual(countsOf(counted));

    await addItem();
    const second = startProcess();
    const answers = await Promise.all([second.search(), second.search(), second.search()]);
    for (const answer of answers) {
      // The counts are the stored ones. The total and the items are read anew.
      expect(countsOf(answer)).toEqual(countsOf(counted));
      expect([answer.total, answer.count]).toEqual([items, items]);
    }
    // Three answers and a fourth in the same minute read the row once, and nothing else of the counts.
    await second.search();
    expect(second.sent.filter(({ sql }) => sql.includes(STORE))).toHaveLength(1);
    expect(second.sent.some(({ sql }) => sql.includes(SUMMARIES) || sql.includes(CATEGORIES) || sql === "BEGIN")).toBe(
      false,
    );
    expect(failures).not.toHaveBeenCalled();
  });

  it("answers from the row while a recount holds one of the two connections, and starts no second count", async () => {
    await store({ facets: [], category_counts: categoryA(99) }, "11 minutes");
    const first = startProcess();
    await heldRecount(first);
    const before = (await pool.query<{ now: Date }>("SELECT now()")).rows[0]!.now;

    await addItem();
    const second = startProcess();
    const answers = await Promise.all([second.search(), second.search(), second.search(), second.search()]);
    for (const answer of answers) {
      expect(answer.category_counts).toEqual(categoryA(99));
      expect([answer.total, answer.count]).toEqual([items, items]);
    }
    // The second process asked for the lock, did not get it, and ended its transaction without counting.
    await vi.waitFor(() => expect(second.sqlOf("transaction").at(-1)).toBe("COMMIT"));
    expect(second.sqlOf("transaction")).toEqual(["BEGIN", expect.stringContaining(LOCK), "COMMIT"]);
    expect([second.counted("transaction"), second.counted("pool")]).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(await openTransactions()).toBe(1);

    first.releaseCounts();
    await vi.waitFor(async () => expect((await stored())?.counts.category_counts).toEqual(categoryA(items)));
    expect(first.counted("transaction")).toEqual([1, 1]);
    // The count's time is when its transaction began, not when it was written.
    expect((await stored())!.counted_at.getTime()).toBeLessThan(before.getTime());
    await vi.waitFor(async () => expect(await openTransactions()).toBe(0));
    expect(failures).not.toHaveBeenCalled();
  });

  it("never lets an older count replace a newer one", async () => {
    await store({ facets: [], category_counts: categoryA(99) }, "11 minutes");
    const process = startProcess();
    await heldRecount(process);
    // A count that began after this one is stored while this one still runs.
    await store({ facets: [], category_counts: categoryA(55) }, "0 seconds");
    process.releaseCounts();
    await vi.waitFor(() => expect(process.sqlOf("transaction").at(-1)).toBe("COMMIT"));
    expect(process.sqlOf("transaction").some((sql) => sql.startsWith("INSERT"))).toBe(true);
    expect((await stored())?.counts.category_counts).toEqual(categoryA(55));
  });

  it("counts on the other connection without a row while another process counts", async () => {
    const first = startProcess();
    first.holdCounts();
    const waiting = first.search();
    await vi.waitFor(() => expect(first.counted("transaction")).toEqual([1, 0]));

    const second = startProcess();
    expect((await second.search()).category_counts).toEqual(categoryA(items));
    expect([second.counted("transaction"), second.counted("pool")]).toEqual([
      [0, 0],
      [1, 1],
    ]);
    expect(await stored()).toBeUndefined();

    first.releaseCounts();
    expect((await waiting).category_counts).toEqual(categoryA(items));
    expect((await stored())?.counts.category_counts).toEqual(categoryA(items));
  });

  it("counts before it answers when the row is a day old", async () => {
    await store({ facets: [], category_counts: categoryA(99) }, "24 hours 1 second");
    const process = startProcess();
    expect((await process.search()).category_counts).toEqual(categoryA(items));
    const row = await stored();
    expect(row?.counts.category_counts).toEqual(categoryA(items));
    expect(row?.age).toBeLessThan(60);
  });

  it("counts before it answers when the row cannot be read as counts, and leaves other rules' rows alone", async () => {
    await store({ facets: "none", category_counts: categoryA(99) }, "1 second");
    await store({ facets: [], category_counts: categoryA(98) }, "1 second", "an-earlier-rule");
    const process = startProcess();
    expect((await process.search()).category_counts).toEqual(categoryA(items));
    expect((await stored())?.counts).toEqual({ facets: finishFoil(items), category_counts: categoryA(items) });
    expect((await stored("an-earlier-rule"))?.counts.category_counts).toEqual(categoryA(98));
    expect(failures).not.toHaveBeenCalled();
  });

  it("answers a search although the table can be neither read nor written, and says so", async () => {
    await pool.query(`ALTER TABLE ${STORE} RENAME TO ${STORE}_away`);
    try {
      const process = startProcess();
      const answer = await process.search();
      expect(answer.category_counts).toEqual(categoryA(items));
      expect(answer.total).toBe(items);
      expect(failures).toHaveBeenCalledTimes(2);
      for (const [failure] of failures.mock.calls as [{ error: { code?: string } }][])
        expect(failure.error.code).toBe("42P01");
      expect(process.counted("pool")).toEqual([1, 1]);
    } finally {
      await pool.query(`ALTER TABLE ${STORE}_away RENAME TO ${STORE}`);
    }
    expect(await openTransactions()).toBe(0);
  });

  it("answers with the one count it made when it may read the row but not write it, and says so", async () => {
    const process = startProcess(reader);
    const answer = await process.search();
    expect(answer.category_counts).toEqual(categoryA(items));
    expect(answer.facets).toEqual(finishFoil(items));
    expect(answer.total).toBe(items);
    // The count ran once, in the transaction whose write was refused. Nothing counted again after it.
    expect([process.counted("transaction"), process.counted("pool")]).toEqual([
      [1, 1],
      [0, 0],
    ]);
    expect(process.sqlOf("transaction").slice(-2)).toEqual([
      expect.stringContaining(`INSERT INTO ${STORE}`),
      "ROLLBACK",
    ]);
    expect((failures.mock.calls as [{ error: { code?: string } }][]).map(([failure]) => failure.error.code)).toEqual([
      "42501",
    ]);
    expect(await stored()).toBeUndefined();

    // The process holds what it counted, so its next answer in the same minute counts nothing.
    expect((await process.search()).category_counts).toEqual(categoryA(items));
    expect(process.counted("transaction")).toEqual([1, 1]);
    expect(process.counted("pool")).toEqual([0, 0]);
  });

  it("never touches the row or the lock for a filtered or price-ordered search", async () => {
    await store({ facets: [], category_counts: categoryA(99) }, "11 minutes");
    const process = startProcess();
    for (const query of ["category=A", "search=stored", "inStock=true", "sort=price_asc", "dimension.finish=foil"]) {
      const answer = await process.search(query);
      expect(answer.category_counts.every(({ count }) => count !== 99)).toBe(true);
    }
    expect(process.sent.filter(({ sql }) => sql.includes(STORE) || sql.includes(LOCK) || sql === "BEGIN")).toEqual([]);
    expect((await stored())?.counts.category_counts).toEqual(categoryA(99));
  });
});
