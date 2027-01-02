import type { DiscoveryRuntimeDeps } from "../../../support/runtime-support";
import { getDiscoveryBrowseSetPageBySlug, type DiscoveryBrowseSetPageRow } from "../read-model/queries";
import { readSetDirectory, type DiscoverySetSummary } from "../read-model/set-directory";

/** Counting reads every item, so everybody shares what was counted less than a minute ago. */
const SETS_FRESH_MS = 60_000;

export type DiscoveryBrowseServices = Readonly<{
  getSetBySlug: (slug: string, editionKey: string | null) => Promise<DiscoveryBrowseSetPageRow | null>;
  listSets: () => Promise<readonly DiscoverySetSummary[]>;
}>;

export function createDiscoveryBrowseRuntime(deps: DiscoveryRuntimeDeps): DiscoveryBrowseServices {
  let counted: Readonly<{ at: number; sets: Promise<readonly DiscoverySetSummary[]> }> | null = null;
  return {
    getSetBySlug: (slug, editionKey) => getDiscoveryBrowseSetPageBySlug(deps.db, slug, editionKey),
    listSets() {
      if (counted && performance.now() - counted.at < SETS_FRESH_MS) return counted.sets;
      const counting = { at: performance.now(), sets: readSetDirectory(deps.db) };
      counted = counting;
      counting.sets.catch(() => {
        if (counted === counting) counted = null;
      });
      return counting.sets;
    },
  };
}
