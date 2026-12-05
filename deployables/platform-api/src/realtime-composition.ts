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
