import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { SearchFacetCache, SearchFacets } from "./search-facet-cache";

/**
 * Names the statements that count a search nobody filtered, and the shape of what they answer.
 * Counts stored under another name are never read, so a change to either takes a new name.
 */
export const UNFILTERED_COUNTING_RULE = "2027-01-01";

// A count this old or older is counted again before it is shown.
const STORED_COUNTS_SHOWN_FOR_SECONDS = 86_400;
// A stored count is replaced once a count begun this much later is known.
const STORED_COUNTS_KEPT_FOR_SECONDS = 60;

const READ_STORED_COUNTS_SQL = `SELECT counts
  FROM discovery_search_unfiltered_counts
  WHERE counting_rule = $1 AND counted_at > now() - make_interval(secs => $2)`;

// The time of a count is when it began, on the database's clock. A count begun earlier than the
// stored one, or less than the kept time after it, changes nothing.
const WRITE_STORED_COUNTS_SQL = `INSERT INTO discovery_search_unfiltered_counts AS stored (counting_rule, counts, counted_at)
  VALUES ($1, $2::jsonb, now() - make_interval(secs => $3))
  ON CONFLICT (counting_rule) DO UPDATE
    SET counts = EXCLUDED.counts, counted_at = EXCLUDED.counted_at
    WHERE stored.counted_at < EXCLUDED.counted_at - make_interval(secs => $4)`;

const WAITING = Symbol("waiting");
const noCounts = () => undefined;

/**
 * Answers a search nobody filtered from the counts the database keeps, when this process would
 * otherwise make the request wait for a count: after a start, or when its own count is too old.
 * The count still runs, once, behind the answer, and every count is written back. Counting that
 * search reads every active item, which takes longer than a page waits for its answer.
 *
 * Only these counts can be old, up to a day for the first answer. Filtered searches, and a
 * database without a readable row, count as before. Reading or writing the row never fails a search.
 */
export function answerUnfilteredCountsFromStore(
  cache: SearchFacetCache,
  db: PgQueryable,
  options: Readonly<{ onFailure?: (error: unknown) => void; now?: () => number }> = {},
): SearchFacetCache {
  const { onFailure, now = () => performance.now() } = options;
  const tell = (error: unknown) => {
    try {
      onFailure?.(error);
    } catch {
      // Telling of a failure must not become one.
    }
  };
  const told = new WeakSet<object>();
  // A count that fails behind an answer reaches no request, so it is told here, once.
  const tellOnce = (error: unknown) => {
    if (typeof error === "object" && error !== null) {
      if (told.has(error)) return;
      told.add(error);
    }
    tell(error);
  };

  const stored = async (): Promise<SearchFacets | undefined> => {
    try {
      const result = await db.query<{ counts: unknown }>(READ_STORED_COUNTS_SQL, [
        UNFILTERED_COUNTING_RULE,
        STORED_COUNTS_SHOWN_FOR_SECONDS,
      ]);
      return readableCounts(result.rows[0]?.counts);
    } catch (error) {
      tell(error);
      return undefined;
    }
  };

  const store = async (counts: SearchFacets, beganAt: number): Promise<void> => {
    try {
      await db.query(WRITE_STORED_COUNTS_SQL, [
        UNFILTERED_COUNTING_RULE,
        JSON.stringify(counts),
        Math.max(0, now() - beganAt) / 1_000,
        STORED_COUNTS_KEPT_FOR_SECONDS,
      ]);
    } catch (error) {
      tell(error);
    }
  };

  return {
    async read(key, load) {
      if (!countsEverySearchableItem(key)) return cache.read(key, load);
      const counted = cache.read(key, async () => {
        const beganAt = now();
        const counts = await load();
        void store(counts, beganAt);
        return counts;
      });
      // The cache answers at once from a count it holds. Otherwise this request would wait for one.
      const held = await Promise.race<SearchFacets | typeof WAITING>([counted, WAITING]);
      if (held !== WAITING) return held;
      const kept = await Promise.race([stored(), counted.then(noCounts, noCounts)]);
      if (!kept) return counted;
      counted.catch(tellOnce);
      return kept;
    },
  };
}

const EMPTY_FILTER_LISTS = new Set(["categories", "fieldFilters", "referenceFilters", "dimensionFilters"]);

/**
 * Whether a facet cache key is that of a search over every active item: no words, no filter and
 * no price order. A key this does not know is taken as filtered, so it is counted as before.
 */
export function countsEverySearchableItem(key: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(key);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) return false;
  const [scope, priceOrder, words] = parsed as unknown[];
  if (!Array.isArray(scope) || priceOrder !== false || words !== null) return false;
  return scope.every((entry: unknown) => {
    if (!Array.isArray(entry) || entry.length !== 2) return false;
    const [name, value] = entry as [unknown, unknown];
    if (name === "status") return value === "active";
    if (name === "inStock") return value === false;
    if (name === "interpreted") return typeof value === "boolean";
    return typeof name === "string" && EMPTY_FILTER_LISTS.has(name) && Array.isArray(value) && value.length === 0;
  });
}

const FACET_KINDS = new Set(["field", "reference", "dimension"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** The stored counts, when they have the shape a search answers with; otherwise nothing. */
function readableCounts(value: unknown): SearchFacets | undefined {
  if (!isRecord(value) || !Array.isArray(value.facets) || !Array.isArray(value.category_counts)) return undefined;
  const facets = value.facets.every(
    (group: unknown) =>
      isRecord(group) &&
      typeof group.id === "string" &&
      typeof group.kind === "string" &&
      FACET_KINDS.has(group.kind) &&
      typeof group.label === "string" &&
      Array.isArray(group.values) &&
      group.values.every(
        (entry: unknown) =>
          isRecord(entry) &&
          typeof entry.id === "string" &&
          typeof entry.label === "string" &&
          isCount(entry.count) &&
          typeof entry.selected === "boolean",
      ),
  );
  const categories = value.category_counts.every(
    (entry: unknown) => isRecord(entry) && typeof entry.slug === "string" && isCount(entry.count),
  );
  return facets && categories ? (value as SearchFacets) : undefined;
}
