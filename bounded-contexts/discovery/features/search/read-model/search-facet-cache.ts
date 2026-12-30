import type { DiscoveryCategoryCount, DiscoveryFacetGroup } from "./queries";

export type SearchFacets = Readonly<{
  facets: DiscoveryFacetGroup[];
  category_counts: DiscoveryCategoryCount[];
}>;

export type SearchFacetCache = Readonly<{
  read: (key: string, load: () => Promise<SearchFacets>) => Promise<SearchFacets>;
}>;

type Entry = { value?: SearchFacets; loadedAt: number; loading?: Promise<SearchFacets> };

/**
 * Shares filter counts between the requests of one process. Counting reads every matching
 * item, so requests for the same filters wait for one count, and a count older than
 * `freshMs` is still answered while one request's replacement is counted. Only the counts
 * can be that old: the items of a page are always read anew.
 */
export function createSearchFacetCache(
  options: Readonly<{ maxEntries?: number; freshMs?: number; staleMs?: number; now?: () => number }> = {},
): SearchFacetCache {
  const { maxEntries = 200, freshMs = 60_000, staleMs = 600_000, now = () => performance.now() } = options;
  const entries = new Map<string, Entry>();

  const refresh = (key: string, entry: Entry, load: () => Promise<SearchFacets>) => {
    entry.loading ??= load()
      .then((value) => {
        entry.value = value;
        entry.loadedAt = now();
        return value;
      })
      .catch((error: unknown) => {
        if (entry.value === undefined && entries.get(key) === entry) entries.delete(key);
        throw error;
      })
      .finally(() => {
        entry.loading = undefined;
      });
    return entry.loading;
  };

  return {
    async read(key, load) {
      const entry: Entry = entries.get(key) ?? { loadedAt: 0 };
      // The most recently read key is kept longest.
      entries.delete(key);
      entries.set(key, entry);
      for (const oldest of entries.keys()) {
        if (entries.size <= maxEntries) break;
        entries.delete(oldest);
      }

      if (entry.value === undefined) return refresh(key, entry, load);
      const age = now() - entry.loadedAt;
      if (age < freshMs) return entry.value;
      const refreshed = refresh(key, entry, load);
      if (age >= staleMs) return refreshed;
      // The request that needs these counts next reports a failure that lasts.
      refreshed.catch(() => undefined);
      return entry.value;
    },
  };
}
