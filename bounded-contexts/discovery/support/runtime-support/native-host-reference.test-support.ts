import { buildEventSubscriptionsFromManifest, type BcEventSubscription } from "@chase-sets/bounded-context-module";
import {
  createProjectionAwarePool,
  createSubscriptionRunner,
  resolveModuleProjectionGroups,
  type ContextProjectionGroup,
  type ContextSubscriptionRunner,
  type MountedContextRuntimeEntry,
} from "@chase-sets/bounded-context-runtime";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import contextManifest from "../../context.json" with { type: "json" };
import { buildDiscoveryCategoryProjectionHandlers } from "../../features/categories/read-model/projection";
import { buildDiscoverySearchItemProjectionHandlers } from "../../features/search/read-model/projection";

// The incumbent TypeScript handlers of groups only the native Discovery host applies. They are
// the parity tests' reference and let TypeScript-only harnesses stand in for the host; no
// runtime registers them.
const referenceHandlers: Readonly<Record<string, (db: PgTransactionalPool) => object>> = {
  "discovery-category-projection": (db) => buildDiscoveryCategoryProjectionHandlers(db),
  "discovery-search-item-projection": (db) => buildDiscoverySearchItemProjectionHandlers(db),
};

/**
 * The subscription as the incumbent declared it: built from the same context.json declaration
 * (checkpoint, events, batching, budgets and order) with the reference handlers on `db`, which
 * should be the target's projection-aware facade so they run on the projection transaction.
 * Subscriptions the native host does not apply are returned as is.
 */
export function nativeHostReferenceSubscription(
  subscription: BcEventSubscription,
  db: PgTransactionalPool,
): BcEventSubscription {
  if (subscription.nativeHost !== true) return subscription;
  const handlers = referenceHandlers[subscription.projectionName];
  const declaration = contextManifest.eventSubscriptions.find(
    (entry) =>
      entry.sourceContextName === subscription.sourceContextName &&
      entry.projectionName === subscription.projectionName,
  );
  if (!handlers || !declaration)
    throw new Error(`No reference handlers for native host projection '${subscription.subscriptionName}'.`);
  const incumbentDeclaration = Object.fromEntries(Object.entries(declaration).filter(([key]) => key !== "nativeHost"));
  const [reference] = buildEventSubscriptionsFromManifest({
    contextName: "discovery",
    manifest: { ...contextManifest, eventSubscriptions: [incumbentDeclaration] } as never,
    handlers: { [`${subscription.sourceContextName}.${subscription.projectionName}`]: () => handlers(db) as never },
  });
  if (
    !reference ||
    reference.subscriptionName !== subscription.subscriptionName ||
    reference.subscriptionVersion !== subscription.subscriptionVersion ||
    reference.order !== subscription.order
  )
    throw new Error(`Reference subscription for '${subscription.subscriptionName}' differs from the declared one.`);
  return reference;
}

/**
 * The runner as the incumbent applied it, for a harness with no native host (see
 * nativeHostReferenceSubscription). Other runners are returned as is.
 */
export function nativeHostReferenceRunner(
  runner: ContextSubscriptionRunner,
  pools: Readonly<{ target: PgTransactionalPool; source: PgTransactionalPool }>,
): ContextSubscriptionRunner {
  if (runner.nativeHost !== true) return runner;
  if (runner.targetContextName !== "discovery")
    throw new Error(`No reference handlers for native host projection '${runner.checkpointKey}'.`);
  const subscription = nativeHostReferenceSubscription(
    {
      subscriptionName: runner.subscriptionName,
      sourceContextName: runner.sourceContextName,
      projectionName: runner.projectionName,
      subscriptionVersion: runner.subscriptionVersion,
      handlers: {},
      order: runner.order,
      nativeHost: true,
    },
    createProjectionAwarePool(pools.target),
  );
  const reference = createSubscriptionRunner("discovery", pools.target, pools.source, subscription);
  if (reference.checkpointKey !== runner.checkpointKey)
    throw new Error(`Reference runner for '${runner.checkpointKey}' would write another checkpoint.`);
  return reference;
}

/**
 * A native host group as the incumbent built it, for a harness that syncs, rebuilds or resets it
 * in place of the host: the runtime's groups are resolved again over reference runners, so the
 * group's status, reset and fences all use them. Pools are the ones the runtime built its runners on.
 */
export function nativeHostReferenceProjectionGroup(
  runtime: Readonly<{
    mountedContexts: readonly MountedContextRuntimeEntry[];
    subscriptionRunners: readonly ContextSubscriptionRunner[];
  }>,
  group: Readonly<{ targetContextName: string; projectionName: string }>,
): ContextProjectionGroup {
  const pool = (contextName: string) => {
    const entry = runtime.mountedContexts.find((context) => context.contextName === contextName);
    if (!entry) throw new Error(`Context '${contextName}' is not mounted.`);
    return entry.pool;
  };
  const runners = runtime.subscriptionRunners.map((runner) =>
    nativeHostReferenceRunner(runner, {
      target: pool(runner.targetContextName),
      source: pool(runner.sourceContextName),
    }),
  );
  const reference = resolveModuleProjectionGroups(runtime.mountedContexts, runners).find(
    (candidate) =>
      candidate.targetContextName === group.targetContextName && candidate.projectionName === group.projectionName,
  );
  if (!reference) throw new Error(`No projection group '${group.targetContextName}.${group.projectionName}'.`);
  return reference;
}
