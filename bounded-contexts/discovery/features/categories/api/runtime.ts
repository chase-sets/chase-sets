import type { ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { DiscoveryRuntimeDeps } from "../../../support/runtime-support";
import { getDiscoveryCategoryBySlug, listDiscoveryCategories, type DiscoveryCategoryRow } from "../read-model/queries";

export type DiscoveryCategoryServices = Readonly<{
  listCategories: (params?: { parentCategoryId?: string; status?: string }) => Promise<DiscoveryCategoryRow[]>;
  getCategoryBySlug: (slug: string) => Promise<DiscoveryCategoryRow | null>;
  projectors: readonly ProjectionHandlerSet[];
}>;

// The category projection has no TypeScript handlers: only the native Discovery host applies it.
export function createDiscoveryCategoryRuntime(deps: DiscoveryRuntimeDeps): DiscoveryCategoryServices {
  return {
    listCategories: (params = {}) => listDiscoveryCategories(deps.db, params),
    getCategoryBySlug: (slug) => getDiscoveryCategoryBySlug(deps.db, slug),
    projectors: [],
  };
}
