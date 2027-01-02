import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { EMPTY_QUERY_VOCABULARY } from "../domain/query-vocabulary-policy";
import { searchDiscoveryItems, type DiscoverySearchParams } from "./queries";
import type { SearchFacetCache, SearchFacets } from "./search-facet-cache";

/**
 * Names the statements that count an unfiltered search, and the shape of what they answer.
 * Counts stored under another name are never read, so a change to either takes a new name.
 */
export const UNFILTERED_COUNTING_RULE = "2027-01-01";

// Stored counts this old are not shown: the request counts instead.
const SHOWN_FOR_SECONDS = 86_400;
// Stored counts this old are counted again, behind the answer that showed them.
const RECOUNTED_AFTER_SECONDS = 600;
// A process reads the stored counts again after this long.
const HELD_FOR_MS = 60_000;

const READ_SQL = `SELECT counts, EXTRACT(EPOCH FROM now() - counted_at)::float8 AS age_seconds
  FROM discovery_search_unfiltered_counts WHERE counting_rule = $1`;
const LOCK_SQL = `SELECT pg_try_advisory_xact_lock(hashtextextended('discovery_search_unfiltered_counts', 0)) AS locked`;
// now() is when the transaction began, which is before it counted.
const WRITE_SQL = `INSERT INTO discovery_search_unfiltered_counts AS stored (counting_rule, counts, counted_at)
  VALUES ($1, $2::jsonb, now())
  ON CONFLICT (counting_rule) DO UPDATE SET counts = EXCLUDED.counts, counted_at = EXCLUDED.counted_at
    WHERE stored.counted_at < EXCLUDED.counted_at`;

type StoredCounts = Readonly<{ counts: SearchFacets; age_seconds: number }>;

/**
 * Whether a search has no words, no filter and no price order, so that it counts every active item.
 * A parameter this does not name is taken as a filter, whatever its value.
 */
export function isUnfilteredSearch(params: DiscoverySearchParams = {}): boolean {
  const {
    limit: _limit,
    offset: _offset,
    cursor: _cursor,
    includeTotal: _total,
    interpreted: _marker,
    ...scope
  } = params;
  const { sort, status = "active", inStock = false, ...filters } = scope;
  const { categories = [], fieldFilters = [], referenceFilters = [], dimensionFilters = [], ...others } = filters;
  return (
    sort !== "price_asc" &&
    sort !== "price_desc" &&
    status === "active" &&
    !inStock &&
    [categories, fieldFilters, referenceFilters, dimensionFilters].every((selected) => selected.length === 0) &&
    Object.values(others).every((value) => value === undefined)
  );
}
/** Counts every active item, with the statements any unfiltered search sends. */
async function countUnfiltered(db: PgQueryable): Promise<SearchFacets> {
  const options = { queryVocabulary: EMPTY_QUERY_VOCABULARY, loadMarketSummaries: false };
  const { facets, category_counts } = await searchDiscoveryItems(db, { limit: 1 }, options);
  return { facets, category_counts };
}

/**
 * The filter counts of an unfiltered search, answered from one row the database keeps. Counting
 * reads every active item, which takes longer than a page waits and holds a connection meanwhile.
 * So a process reads the row, at most once a minute, and shows counts up to a day old. A row over
 * ten minutes old is counted again behind the answer, by one transaction in the whole database at
 * a time. Only without a usable row does a request wait for a count, as it did before there was a
 * row. Reading or writing the row never fails a search.
 */
export function storedUnfilteredCounts(
  pool: PgTransactionalPool,
  options: Readonly<{ onFailure?: (error: unknown) => void; now?: () => number }> = {},
): SearchFacetCache {
  const { onFailure, now = () => performance.now() } = options;
  let held: Readonly<{ counts: SearchFacets; until: number }> | undefined;
  let reading: Promise<SearchFacets> | undefined;
  let recounting: Promise<SearchFacets | undefined> | undefined;
  const failed = (error: unknown): undefined => {
    try {
      onFailure?.(error);
    } catch {
      // Telling of a failure must not become one.
    }
  };

  const stored = async (db: PgQueryable): Promise<StoredCounts | undefined> => {
    const result = await db.query<{ counts: Partial<SearchFacets> | null; age_seconds: number }>(READ_SQL, [
      UNFILTERED_COUNTING_RULE,
    ]);
    const row = result.rows[0];
    const usable = Array.isArray(row?.counts?.facets) && Array.isArray(row.counts.category_counts);
    return usable ? (row as StoredCounts) : undefined;
  };

  // Answers nothing when another transaction is counting, or when it could not get as far as counting. What it
  // counted still answers when only the write or the commit failed. A count that fails, fails as it always did.
  const recount = () => {
    let counting = false;
    let counted: SearchFacets | undefined;
    recounting ??= withPgTransaction(pool, async (tx) => {
      const lock = await tx.query<{ locked: boolean }>(LOCK_SQL);
      if (!lock.rows[0]?.locked) return undefined;
      const row = await stored(tx);
      if (row && row.age_seconds < RECOUNTED_AFTER_SECONDS) return row.counts;
      counting = true;
      counted = await countUnfiltered(tx);
      await tx.query(WRITE_SQL, [UNFILTERED_COUNTING_RULE, JSON.stringify(counted)]);
      return counted;
    })
      .catch((error: unknown) => {
        if (counting && !counted) throw error;
        failed(error);
        return counted;
      })
      .finally(() => (recounting = undefined));
    return recounting;
  };

  const read = async (): Promise<SearchFacets> => {
    const row = await stored(pool).catch(failed);
    if (row && row.age_seconds < SHOWN_FOR_SECONDS) {
      if (row.age_seconds >= RECOUNTED_AFTER_SECONDS) void recount().catch(failed);
      return row.counts;
    }
    return (await recount()) ?? countUnfiltered(pool);
  };

  return {
    async read() {
      if (held && now() < held.until) return held.counts;
      reading ??= read()
        .then((counts) => (held = { counts, until: now() + HELD_FOR_MS }).counts)
        .finally(() => (reading = undefined));
      return reading;
    },
  };
}
