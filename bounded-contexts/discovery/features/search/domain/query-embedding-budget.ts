import { createInMemoryRateLimiter, resolveRateLimitRule } from "@chase-sets/http/rate-limit";

/** `CHASE_SETS_RATE_LIMIT_DISCOVERY_SEARCH_QUERY_EMBEDDING_*` tunes the limit per minute. */
export const QUERY_EMBEDDING_RATE_LIMIT_SURFACE = "discovery.search.query-embedding";
export const QUERY_EMBEDDING_MAX_PER_MINUTE = 60;
export const QUERY_EMBEDDING_MAX_CONCURRENT = 8;

/**
 * How many query embeddings one process asks its provider for, whoever is searching. A search over
 * the limit is answered from its text results at once; it never waits for a place.
 */
export type QueryEmbeddingBudget = Readonly<{
  /** Takes a place for one provider request and returns how to give it back, or null when none is left. */
  take: () => (() => void) | null;
}>;

export function createQueryEmbeddingBudget(
  options: Readonly<{ env?: Readonly<Record<string, string | undefined>>; now?: () => number }> = {},
): QueryEmbeddingBudget {
  const rule = resolveRateLimitRule(
    QUERY_EMBEDDING_RATE_LIMIT_SURFACE,
    { max: QUERY_EMBEDDING_MAX_PER_MINUTE, windowMs: 60_000 },
    options.env,
  );
  const perMinute = createInMemoryRateLimiter({ ...rule, maxBuckets: 1, now: options.now });
  let running = 0;

  return {
    take() {
      // Checked first, so a search refused for want of a place does not use up the minute.
      if (running >= QUERY_EMBEDDING_MAX_CONCURRENT) return null;
      if (perMinute.check(QUERY_EMBEDDING_RATE_LIMIT_SURFACE).limited) return null;
      running += 1;
      let held = true;
      return () => {
        if (held) running -= 1;
        held = false;
      };
    },
  };
}
