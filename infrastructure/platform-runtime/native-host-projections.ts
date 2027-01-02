// Projection groups that only the native Discovery host applies, in every environment. Nothing
// else may apply them: seed drains and operator commands leave them to the host and wait for it.
// Category is declared nativeHost in Discovery's context.json and has no TypeScript handlers; its
// incumbent handlers remain only as the parity tests' reference. Search still registers its
// TypeScript handlers, which only the parity tests and TypeScript-only harnesses apply.
// A group whose own declaration says nativeHost belongs here without being listed.
export const nativeHostProjectionGroups = Object.freeze([
  Object.freeze({ targetContextName: "discovery", projectionName: "discovery-category-projection" }),
  Object.freeze({ targetContextName: "discovery", projectionName: "discovery-search-item-projection" }),
]);

/**
 * Every worker runs the native host except under the landing profile, which mounts none of its
 * groups. Development, local and test stacks run a host they built, as deployed ones run the image's.
 */
export function discoveryNativeHostRequired(runtimeProfile: string | null | undefined): boolean {
  return runtimeProfile !== "landing";
}

type ProjectionGroupKey = Readonly<{ targetContextName: string; projectionName: string }>;
type Declared = Readonly<{ nativeHost?: boolean }>;
/** A group, one of its subscriptions or its handler set, with what its declaration says. */
type OwnableProjection = ProjectionGroupKey & Declared & Readonly<{ subscriptionRunners?: readonly Declared[] }>;

/** Whether no TypeScript runner can apply the group, because its declaration leaves it to the native host. */
export function isDeclaredNativeHostGroup(group: Declared & Pick<OwnableProjection, "subscriptionRunners">): boolean {
  return group.nativeHost === true || (group.subscriptionRunners ?? []).some((runner) => runner.nativeHost === true);
}

export function isNativeHostProjectionGroup(
  group: OwnableProjection,
  owned: readonly ProjectionGroupKey[] = nativeHostProjectionGroups,
): boolean {
  return (
    isDeclaredNativeHostGroup(group) ||
    owned.some(
      (owned) => owned.targetContextName === group.targetContextName && owned.projectionName === group.projectionName,
    )
  );
}

type ScopableRuntime = Readonly<{
  projectionGroups: readonly OwnableProjection[];
  subscriptionRunners: readonly OwnableProjection[];
  mountedContexts: readonly Readonly<{
    contextName: string;
    projectionHandlerSets?: readonly (Readonly<{ projectionName: string }> & Declared)[];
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
  const ownedHandlerSet = (contextName: string, set: Readonly<{ projectionName: string }> & Declared) =>
    isNativeHostProjectionGroup(
      { targetContextName: contextName, projectionName: set.projectionName, nativeHost: set.nativeHost },
      owned,
    );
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
