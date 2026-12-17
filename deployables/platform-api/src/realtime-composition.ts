import { isTransactionPooledPgPool } from "@chase-sets/event-core-postgres";
import type { ApiHostRuntime } from "@chase-sets/platform-runtime/api";
import { composeRealtimeTopicPolicyManifest, type RealtimeContextOwner } from "@chase-sets/platform-runtime/realtime";
import { apiContextRegistry } from "./context-registry";

const owners = new Map<string, RealtimeContextOwner>(
  apiContextRegistry.flatMap(({ contextName, module }) =>
    "realtime" in module ? [[contextName, module.realtime] as const] : [],
  ),
);

export function composePlatformApiRealtimeTopicPolicies() {
  // Registry order fixes policy precedence even when a profile omits its store.
  return composeRealtimeTopicPolicyManifest(
    [...owners.values()].flatMap(({ topicPolicy }) => (topicPolicy ? [topicPolicy] : [])),
  );
}

export function bindRealtimeRouteStores(mountedContexts: ApiHostRuntime["mountedContexts"]) {
  return mountedContexts.flatMap(({ contextName, pool }) => {
    const owner = owners.get(contextName);
    return owner ? [{ ...owner.store, contextName, db: pool }] : [];
  });
}

export function bindRealtimeLiveStores(mountedContexts: ApiHostRuntime["mountedContexts"]) {
  return mountedContexts.flatMap(({ contextName, pool, notificationWaiterPool }) =>
    owners.get(contextName)?.wakeAndMaintenance
      ? [{ contextName, db: pool, notificationWaiterPool: notificationWaiterPool ?? pool }]
      : [],
  );
}

/**
 * Realtime wake listeners need direct connections. A context whose waiter pool
 * is transaction-pooled (one without a `DATABASE_URL_<CONTEXT>_WAITER`, such as
 * Platform Operations) gets no listener; its SSE streams keep their bounded
 * poll, and its replay and maintenance still use the query pool.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12534
 */
export function selectRealtimeWakeListenerPools(stores: ReturnType<typeof bindRealtimeLiveStores>) {
  const pooled = stores.filter((store) => isTransactionPooledPgPool(store.notificationWaiterPool));
  return {
    listenerPools: [...new Set(stores.map((store) => store.notificationWaiterPool))].filter(
      (pool) => !isTransactionPooledPgPool(pool),
    ),
    pollingContextNames: pooled.map((store) => store.contextName),
  };
}
