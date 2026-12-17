// Projection groups that a deployed worker applies only on the native Discovery host. Where the
// host is required, nothing else may apply them: seed drains and operator commands leave them to
// the host and wait for it instead of running the TypeScript handlers, which a deployed worker
// runs only after a handback.
export const nativeHostProjectionGroups = Object.freeze([
  Object.freeze({ targetContextName: "discovery", projectionName: "discovery-category-projection" }),
  Object.freeze({ targetContextName: "discovery", projectionName: "discovery-search-item-projection" }),
]);

const NATIVE_HOST_ENVIRONMENTS: readonly string[] = ["production", "staging", "preview"];

/** Deployed environments run the native host everywhere except the landing profile. */
export function discoveryNativeHostRequired(
  deploymentEnvironment: string | null | undefined,
  runtimeProfile: string | null | undefined,
): boolean {
  return runtimeProfile !== "landing" && NATIVE_HOST_ENVIRONMENTS.includes(deploymentEnvironment ?? "");
}

type ProjectionGroupKey = Readonly<{ targetContextName: string; projectionName: string }>;

export function isNativeHostProjectionGroup(
  group: ProjectionGroupKey,
  owned: readonly ProjectionGroupKey[] = nativeHostProjectionGroups,
): boolean {
  return owned.some(
    (owned) => owned.targetContextName === group.targetContextName && owned.projectionName === group.projectionName,
  );
}

type ScopableRuntime = Readonly<{
  projectionGroups: readonly Readonly<{ targetContextName: string; projectionName: string }>[];
  subscriptionRunners: readonly Readonly<{ targetContextName: string; projectionName: string }>[];
  mountedContexts: readonly Readonly<{
    contextName: string;
    projectionHandlerSets?: readonly Readonly<{ projectionName: string }>[];
  }>[];
}>;

/**
 * The runtime without the native host's groups, their subscriptions or their handler sets. A
 * runtime that mounts none of them is returned as is.
 */
export function withoutNativeHostProjections<T extends ScopableRuntime>(
  runtime: T,
  owned: readonly ProjectionGroupKey[] = nativeHostProjectionGroups,
): T {
  const ownedHandlerSet = (contextName: string, set: Readonly<{ projectionName: string }>) =>
    isNativeHostProjectionGroup({ targetContextName: contextName, projectionName: set.projectionName }, owned);
  const mountsOwned =
    runtime.projectionGroups.some((group) => isNativeHostProjectionGroup(group, owned)) ||
    runtime.subscriptionRunners.some((runner) => isNativeHostProjectionGroup(runner, owned)) ||
    runtime.mountedContexts.some((entry) =>
      (entry.projectionHandlerSets ?? []).some((set) => ownedHandlerSet(entry.contextName, set)),
    );
  if (!mountsOwned) return runtime;
  return {
    ...runtime,
    projectionGroups: runtime.projectionGroups.filter((group) => !isNativeHostProjectionGroup(group, owned)),
    subscriptionRunners: runtime.subscriptionRunners.filter((runner) => !isNativeHostProjectionGroup(runner, owned)),
    mountedContexts: runtime.mountedContexts.map((entry) =>
      entry.projectionHandlerSets === undefined
        ? entry
        : {
            ...entry,
            projectionHandlerSets: entry.projectionHandlerSets.filter(
              (set) => !ownedHandlerSet(entry.contextName, set),
            ),
          },
    ),
  };
}
