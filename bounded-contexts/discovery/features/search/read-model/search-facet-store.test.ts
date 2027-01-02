import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { EMPTY_QUERY_VOCABULARY } from "../domain/query-vocabulary-policy";
import { searchDiscoveryItems, type DiscoverySearchParams } from "./queries";
import type { SearchFacets } from "./search-facet-cache";
import { isUnfilteredSearch, storedUnfilteredCounts, UNFILTERED_COUNTING_RULE } from "./search-facet-store";

const STORE = "discovery_search_unfiltered_counts";
const SUMMARIES = "'field'::text AS kind";
const CATEGORIES = "SELECT category_slug AS slug, COUNT(*)::integer AS count";
const LOCK = "pg_try_advisory_xact_lock";
const KEY = "the key and the loader of a filtered search are not used";
const neverLoaded = () => Promise.reject(new Error("the cache's own loader must not run"));

const counts = (count: number): SearchFacets => ({ facets: [], category_counts: [{ slug: "singles", count }] });

type Sent = Readonly<{ on: "pool" | "transaction"; sql: string; values: readonly unknown[] }>;

/**
 * The database as one process sees it: the one row, the lock, and a count that finds `items`
 * items. Statements are answered in the order sent, and `sent` says which connection took each.
 */
function database(row?: { counts: unknown; age: number }) {
  const sent: Sent[] = [];
  const state = {
    row,
    items: 4,
    lockFree: true,
    fail: undefined as ((statement: Sent) => boolean) | undefined,
    connects: true,
    /** Set to hold every count statement until the returned function is called. */
    held: undefined as Promise<void> | undefined,
  };
  const answer = async (on: Sent["on"], sql: string, values: readonly unknown[] = []) => {
    const statement = { on, sql, values };
    sent.push(statement);
    if (state.fail?.(statement)) throw new Error(`refused: ${sql.slice(0, 40)}`);
    if (sql.includes(LOCK)) return { rows: [{ locked: state.lockFree }] };
    if (sql.includes(STORE) && sql.startsWith("SELECT"))
      return { rows: state.row ? [{ counts: state.row.counts, age_seconds: state.row.age }] : [] };
    if (sql.includes(STORE)) {
      state.row = { counts: JSON.parse(String(values[1])), age: 0 };
      return { rows: [] };
    }
    if (sql.includes(SUMMARIES) || sql.includes(CATEGORIES)) await state.held;
    if (sql.includes(CATEGORIES)) return { rows: [{ slug: "singles", count: state.items }] };
    return { rows: [], command: sql === "COMMIT" ? "COMMIT" : undefined };
  };
  const pool = {
    query: (sql: string, values?: readonly unknown[]) => answer("pool", sql, values),
    connect: async () => {
      if (!state.connects) throw new Error("no connection");
      return {
        query: (sql: string, values?: readonly unknown[]) => answer("transaction", sql, values),
        release: () => undefined,
      };
    },
  } as unknown as PgTransactionalPool;
  const sqlOf = (on: Sent["on"]) => sent.filter((statement) => statement.on === on).map(({ sql }) => sql);
  return {
    pool,
    state,
    sent,
    sqlOf,
    counted: (on: Sent["on"]) => sqlOf(on).filter((sql) => sql.includes(CATEGORIES)).length,
    rowReads: (on: Sent["on"]) => sqlOf(on).filter((sql) => sql.includes(STORE) && sql.startsWith("SELECT")).length,
    holdCounts() {
      let release = () => {};
      state.held = new Promise<void>((resolve) => (release = resolve));
      return () => {
        state.held = undefined;
        release();
      };
    },
  };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("stored counts of an unfiltered search", () => {
  it("answers from a row under ten minutes old with one statement and no count", async () => {
    const db = database({ counts: counts(99), age: 599 });
    const store = storedUnfilteredCounts(db.pool);
    expect(await store.read(KEY, neverLoaded)).toEqual(counts(99));
    await settled();
    expect(db.sent).toHaveLength(1);
    expect(db.sent[0]).toMatchObject({ on: "pool", values: [UNFILTERED_COUNTING_RULE] });
    expect(db.sent[0]!.sql).toContain(STORE);
  });

  it("reads the row at most once a minute in one process, however many requests ask", async () => {
    let time = 1_000;
    const db = database({ counts: counts(99), age: 5 });
    const store = storedUnfilteredCounts(db.pool, { now: () => time });
    await Promise.all([store.read(KEY, neverLoaded), store.read(KEY, neverLoaded), store.read(KEY, neverLoaded)]);
    time += 59_999;
    await store.read(KEY, neverLoaded);
    expect(db.rowReads("pool")).toBe(1);

    db.state.row = { counts: counts(7), age: 5 };
    time += 1;
    expect(await store.read(KEY, neverLoaded)).toEqual(counts(7));
    expect(db.rowReads("pool")).toBe(2);
    expect(db.sent).toHaveLength(2);
  });

  it("counts a row over ten minutes old again behind the answer, in one transaction that holds the lock", async () => {
    const db = database({ counts: counts(99), age: 600 });
    const release = db.holdCounts();
    const store = storedUnfilteredCounts(db.pool);
    // The answer does not wait for the count.
    expect(await store.read(KEY, neverLoaded)).toEqual(counts(99));
    await settled();
    expect(db.state.row?.counts).toEqual(counts(99));
    release();
    await vi.waitFor(() => expect(db.sqlOf("transaction").at(-1)).toBe("COMMIT"));

    const inTransaction = db.sqlOf("transaction");
    expect(inTransaction[0]).toBe("BEGIN");
    expect(inTransaction[1]).toContain(LOCK);
    expect(inTransaction[2]).toContain(`FROM ${STORE}`);
    expect(inTransaction.at(-2)).toContain(`INSERT INTO ${STORE}`);
    expect(inTransaction.at(-2)).toContain("now()");
    // Every count statement went over the transaction's connection, and only the row read over the pool.
    expect([db.counted("transaction"), db.counted("pool")]).toEqual([1, 0]);
    expect(db.sqlOf("pool")).toHaveLength(1);
    expect(db.state.row?.counts).toEqual(counts(4));
    const write = db.sent.find(({ sql }) => sql.startsWith("INSERT"))!;
    expect(write.values).toEqual([UNFILTERED_COUNTING_RULE, JSON.stringify(counts(4))]);
  });

  it("starts one recount for many answers from an old row", async () => {
    let time = 0;
    const db = database({ counts: counts(99), age: 900 });
    const release = db.holdCounts();
    const store = storedUnfilteredCounts(db.pool, { now: () => time });
    await store.read(KEY, neverLoaded);
    await settled();
    db.state.row = { counts: counts(99), age: 960 };
    time = 60_000;
    await store.read(KEY, neverLoaded);
    await settled();
    expect(db.sqlOf("transaction").filter((sql) => sql === "BEGIN")).toHaveLength(1);
    release();
    await vi.waitFor(() => expect(db.state.row?.counts).toEqual(counts(4)));
  });

  it("does not count when another transaction holds the lock", async () => {
    const db = database({ counts: counts(99), age: 3_600 });
    db.state.lockFree = false;
    const store = storedUnfilteredCounts(db.pool);
    expect(await store.read(KEY, neverLoaded)).toEqual(counts(99));
    await vi.waitFor(() => expect(db.sqlOf("transaction").at(-1)).toBe("COMMIT"));
    expect(db.sqlOf("transaction")).toHaveLength(3);
    expect([db.counted("transaction"), db.counted("pool")]).toEqual([0, 0]);
    expect(db.state.row?.counts).toEqual(counts(99));
  });

  it("does not count when the row turned out new once it held the lock", async () => {
    const db = database({ counts: counts(99), age: 700 });
    const store = storedUnfilteredCounts(db.pool);
    db.state.fail = ({ sql }) => {
      // Another process wrote the row between this one's read and its lock.
      if (sql.includes(LOCK)) db.state.row = { counts: counts(5), age: 1 };
      return false;
    };
    expect(await store.read(KEY, neverLoaded)).toEqual(counts(99));
    await vi.waitFor(() => expect(db.sqlOf("transaction").at(-1)).toBe("COMMIT"));
    expect(db.counted("transaction")).toBe(0);
    expect(db.sent.some(({ sql }) => sql.startsWith("INSERT"))).toBe(false);
  });

  it.each([
    ["no row", undefined],
    ["a row a day old", { counts: counts(99), age: 86_400 }],
    ["a row that is not counts", { counts: { facets: "none", category_counts: [] }, age: 1 }],
    ["a row without category counts", { counts: { facets: [] }, age: 1 }],
    ["a row of another shape", { counts: "counts", age: 1 }],
    ["an empty row", { counts: null, age: 1 }],
  ])("waits for one count with %s, and stores it", async (_name, row) => {
    const db = database(row);
    const release = db.holdCounts();
    const store = storedUnfilteredCounts(db.pool);
    const answers = [store.read(KEY, neverLoaded), store.read(KEY, neverLoaded), store.read(KEY, neverLoaded)];
    await settled();
    release();
    for (const answer of await Promise.all(answers)) expect(answer).toEqual(counts(4));
    expect([db.counted("transaction"), db.counted("pool")]).toEqual([1, 0]);
    expect(db.rowReads("pool")).toBe(1);
    expect(db.state.row).toEqual({ counts: counts(4), age: 0 });
    // The next request in this process is answered from what it holds.
    const statements = db.sent.length;
    expect(await store.read(KEY, neverLoaded)).toEqual(counts(4));
    expect(db.sent).toHaveLength(statements);
  });

  it("counts as before, on the pool, without a row while another transaction holds the lock", async () => {
    const db = database();
    db.state.lockFree = false;
    const store = storedUnfilteredCounts(db.pool);
    expect(await store.read(KEY, neverLoaded)).toEqual(counts(4));
    expect([db.counted("transaction"), db.counted("pool")]).toEqual([0, 1]);
    expect(db.state.row).toBeUndefined();
  });

  it.each<[string, (db: ReturnType<typeof database>) => void, number]>([
    ["the row cannot be read", (db) => (db.state.fail = ({ sql }) => sql.startsWith("SELECT counts")), 2],
    ["the lock cannot be asked for", (db) => (db.state.fail = ({ sql }) => sql.includes(LOCK)), 1],
    ["the transaction cannot begin", (db) => (db.state.fail = ({ sql }) => sql === "BEGIN"), 1],
    ["no connection is to be had for the transaction", (db) => (db.state.connects = false), 1],
  ])("counts as before, on the pool, when %s, and says so", async (_name, arrange, told) => {
    const onFailure = vi.fn();
    const db = database();
    arrange(db);
    const store = storedUnfilteredCounts(db.pool, { onFailure });
    expect(await store.read(KEY, neverLoaded)).toEqual(counts(4));
    expect(onFailure).toHaveBeenCalledTimes(told);
    expect([db.counted("transaction"), db.counted("pool")]).toEqual([0, 1]);
  });

  it.each<[string, (statement: Sent) => boolean, string]>([
    ["the row cannot be written", ({ sql }) => sql.startsWith("INSERT"), "ROLLBACK"],
    ["the transaction cannot commit", ({ sql }) => sql === "COMMIT", "ROLLBACK"],
  ])("answers with the one count it made when %s, and says so", async (_name, fail, last) => {
    const onFailure = vi.fn();
    const db = database();
    db.state.fail = fail;
    const store = storedUnfilteredCounts(db.pool, { onFailure });
    const answers = await Promise.all([store.read(KEY, neverLoaded), store.read(KEY, neverLoaded)]);
    for (const answer of answers) expect(answer).toEqual(counts(4));
    expect(onFailure).toHaveBeenCalledTimes(1);
    // One count, in the transaction, and none after it on the pool.
    expect([db.counted("transaction"), db.counted("pool")]).toEqual([1, 0]);
    expect(db.sqlOf("transaction").at(-1)).toBe(last);
    // This process holds what it counted, like any other count.
    const statements = db.sent.length;
    expect(await store.read(KEY, neverLoaded)).toEqual(counts(4));
    expect(db.sent).toHaveLength(statements);
  });
  it("answers from a row it can read although it cannot be counted again", async () => {
    const onFailure = vi.fn();
    const db = database({ counts: counts(99), age: 7_200 });
    db.state.fail = ({ on, sql }) => on === "transaction" && sql.includes(SUMMARIES);
    const store = storedUnfilteredCounts(db.pool, { onFailure });
    expect(await store.read(KEY, neverLoaded)).toEqual(counts(99));
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledTimes(1));
    expect(db.sqlOf("transaction").at(-1)).toBe("ROLLBACK");
    expect(db.state.row?.counts).toEqual(counts(99));
  });

  it("answers a search although a failure cannot even be told", async () => {
    const db = database();
    db.state.fail = ({ sql }) => sql.includes(STORE);
    const store = storedUnfilteredCounts(db.pool, {
      onFailure: () => {
        throw new Error("the log is gone");
      },
    });
    expect(await store.read(KEY, neverLoaded)).toEqual(counts(4));
  });

  it("fails as before when nothing is stored and the count fails, and counts again for the next request", async () => {
    const db = database();
    db.state.fail = ({ sql }) => sql.includes(SUMMARIES);
    const store = storedUnfilteredCounts(db.pool);
    await expect(store.read(KEY, neverLoaded)).rejects.toThrow("refused");
    // The count failed once, in the transaction. It was not tried again on the pool.
    expect(db.sent.filter(({ sql }) => sql.includes(SUMMARIES)).map(({ on }) => on)).toEqual(["transaction"]);
    expect(db.sqlOf("transaction").at(-1)).toBe("ROLLBACK");
    db.state.fail = undefined;
    expect(await store.read(KEY, neverLoaded)).toEqual(counts(4));
  });
});

describe("the searches that take the stored counts", () => {
  const route: DiscoverySearchParams = {
    search: undefined,
    category: undefined,
    tag: undefined,
    blueprintId: undefined,
    language: undefined,
    marketActivity: undefined,
    priceMin: undefined,
    priceMax: undefined,
    inStock: false,
    sort: undefined,
    status: "active",
    limit: undefined,
    offset: undefined,
    cursor: undefined,
    includeTotal: false,
    interpreted: undefined,
    fieldFilters: [],
    referenceFilters: [],
    dimensionFilters: [],
  };
  const unfiltered: [string, DiscoverySearchParams | undefined][] = [
    ["no parameters", undefined],
    ["nothing", {}],
    ["a page and an order", { limit: 3, offset: 6, sort: "newest", includeTotal: true }],
    ["what the route reads from an address without a query", route],
    ["an interpretation marker", { status: "active", interpreted: true }],
    ["an empty category set", { categories: [] }],
  ];

  it.each(unfiltered)("takes a search with %s as unfiltered", (_name, params) => {
    expect(isUnfilteredSearch(params)).toBe(true);
  });

  it.each<[string, DiscoverySearchParams]>([
    ["words", { search: "pikachu" }],
    ["empty words", { search: "" }],
    ["a category", { category: "singles" }],
    ["a category set", { categories: ["singles"] }],
    ["a tag", { tag: "featured" }],
    ["a blueprint", { blueprintId: "bp_card" }],
    ["a language", { language: "ja" }],
    ["another status", { status: "draft" }],
    ["market activity", { marketActivity: "listings" }],
    ["a lowest price", { priceMin: "5" }],
    ["a highest price", { priceMax: "5" }],
    ["a price currency", { priceCurrency: "EUR" }],
    ["stock only", { inStock: true }],
    ["a field value", { fieldFilters: [{ fieldId: "rarity", value: "rare" }] }],
    ["a reference", { referenceFilters: [{ typeKey: "set", referenceId: "one" }] }],
    ["a dimension option", { dimensionFilters: [{ dimensionId: "form", optionId: "raw" }] }],
    ["a price order", { sort: "price_asc" }],
    ["the other price order", { sort: "price_desc" }],
    ["a parameter this does not know", { ...route, madeUp: "later" } as DiscoverySearchParams],
    ["an empty list this does not know", { madeUp: [] } as DiscoverySearchParams],
  ])("takes a search with %s as filtered", (_name, params) => {
    expect(isUnfilteredSearch(params)).toBe(false);
    expect(isUnfilteredSearch({ ...route, ...params })).toBe(false);
  });

  const countStatements = (sent: readonly Sent[]) =>
    sent
      .filter(({ sql }) => sql.includes(SUMMARIES) || sql.includes(CATEGORIES))
      .map(({ sql, values }) => ({ sql, values }));

  it("counts with the statements every unfiltered search sends, under a name that changes with them", async () => {
    const db = database();
    await storedUnfilteredCounts(db.pool).read(KEY, neverLoaded);
    const stored = countStatements(db.sent);
    expect(stored).toHaveLength(2);

    for (const [name, params] of unfiltered) {
      const sent: Sent[] = [];
      const plain = {
        query: async (sql: string, values: readonly unknown[] = []) => {
          sent.push({ on: "pool", sql, values });
          return { rows: [] };
        },
      } as unknown as PgQueryable;
      await searchDiscoveryItems(plain, params ?? {}, { queryVocabulary: EMPTY_QUERY_VOCABULARY });
      expect(countStatements(sent), name).toEqual(stored);
    }

    const counting = createHash("sha256").update(JSON.stringify(stored)).digest("hex");
    expect(
      { rule: UNFILTERED_COUNTING_RULE, counting },
      "The statements that count an unfiltered search changed, so stored counts no longer mean what a new count " +
        "means. Give UNFILTERED_COUNTING_RULE a new name in the same change, then take the digest shown here.",
    ).toEqual({
      rule: "2027-01-02",
      counting: "39055bddff1d09065cfb14be4374b483c8663a7743571054de7278724c96ac66",
    });
  });
});
