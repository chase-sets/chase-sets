import type { BcApiMount, BcReadFreshnessDependency } from "@chase-sets/bounded-context-module";
import type { ContextProjectionGroup } from "@chase-sets/bounded-context-runtime";
import { CRITICAL_READ_CONSISTENCY_ROUTE_TUNING } from "@chase-sets/platform-runtime/critical-read-routes";
import { NATIVE_SHARED_GROUPS, type NativeSharedGroupName } from "./native-shared-groups";

type ReadContext = Readonly<{ contextName: string; module: Readonly<{ apiMounts: readonly BcApiMount[] }> }>;

/**
 * Orders the groups for their first turns after a start, when each needs a full pass and the host
 * runs one at a time: first those a critical read waits for, by the order of the critical routes,
 * then those that any other read waits for, then the rest. Within each the order is as listed.
 * It only orders: every group is returned, also one that no declaration names.
 */
export function readsFirst(
  names: readonly NativeSharedGroupName[],
  groups: readonly Pick<ContextProjectionGroup, "targetContextName" | "projectionName" | "ownedTables">[],
  contexts: readonly ReadContext[],
): readonly NativeSharedGroupName[] {
  const critical = new Map(
    CRITICAL_READ_CONSISTENCY_ROUTE_TUNING.map(({ mountPath, routePath }, i) => [mountPath + routePath, i]),
  );
  const reads = contexts.flatMap(({ contextName, module }) =>
    module.apiMounts.flatMap(({ mountPath, readFreshnessRoutes = [] }) =>
      readFreshnessRoutes.map(({ routePath, dependencies }) => ({
        contextName,
        dependencies,
        rank: critical.get(mountPath + routePath) ?? critical.size,
      })),
    ),
  );
  const rank = (name: NativeSharedGroupName) => {
    const binding = NATIVE_SHARED_GROUPS[name];
    const group = groups.find(
      (group) =>
        group.targetContextName === binding.targetContextName && group.projectionName === binding.projectionName,
    );
    const waitsForIt = (contextName: string, dependency: BcReadFreshnessDependency) =>
      group !== undefined &&
      (dependency.targetContextName ?? contextName) === group.targetContextName &&
      (dependency.readModelTable === undefined
        ? dependency.projectionName === group.projectionName
        : group.ownedTables?.includes(dependency.readModelTable) === true);
    const waiting = reads.filter(({ contextName, dependencies }) =>
      dependencies.some((dependency) => waitsForIt(contextName, dependency)),
    );
    return Math.min(critical.size + 1, ...waiting.map(({ rank }) => rank));
  };
  const ranked = names.map((name) => ({ name, rank: rank(name) }));
  return ranked.sort((a, b) => a.rank - b.rank).map(({ name }) => name);
}
