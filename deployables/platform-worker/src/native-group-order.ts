import type { BcApiMount, BcReadFreshnessDependency } from "@chase-sets/bounded-context-module";
import type { ContextProjectionGroup } from "@chase-sets/bounded-context-runtime";
import { CRITICAL_READ_CONSISTENCY_ROUTE_TUNING } from "@chase-sets/platform-runtime/critical-read-routes";
import { NATIVE_SHARED_GROUPS, type NativeSharedGroupName } from "./native-shared-groups";

type ReadContext = Readonly<{ contextName: string; module: Readonly<{ apiMounts: readonly BcApiMount[] }> }>;

/**
 * Reactions that a read waits for without declaring it: what they append reaches the read through
 * the group named here, so each takes its first turn right before that group. That group may be such a
 * reaction itself.
 */
const SHOWN_BY: Partial<Record<NativeSharedGroupName, NativeSharedGroupName>> = {
  // Checkout's confirm asks Payments again and again until its copy of the order has its stock reserved: Inventory holds
  // the stock, Ordering records that, and Payments copies the order.
  "order-reserve": "reserve-outcome",
  "reserve-outcome": "payment-orders",
  // The buyer's and the seller's order pages then say that the order is paid.
  "payment-capture": "order-page",
};

/**
 * What a changed stock or price goes through until it is queued for a sales channel. No read waits for it, but until
 * then that channel goes on selling at the old one, so these come right after the groups that reads wait for.
 */
const SENT_TO_CHANNELS: readonly NativeSharedGroupName[] = ["channel-stock", "channel-listing", "desired-state"];

/**
 * Orders the groups for their first turns after a start, when each needs a full pass and the host
 * runs one at a time: first those a critical read waits for, by the order of the critical routes,
 * then those that any other read waits for, then `SENT_TO_CHANNELS`, then the rest. Otherwise the order is as listed,
 * with the reactions of `SHOWN_BY` before the group that shows what they did.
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
  const sent = critical.size + 1;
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
    return Math.min(SENT_TO_CHANNELS.includes(name) ? sent : sent + 1, ...waiting.map(({ rank }) => rank));
  };
  const ranked = names.map((name, listed) => {
    let shown = name;
    let steps = 0;
    for (let next = SHOWN_BY[shown]; next !== undefined; next = SHOWN_BY[shown]) {
      shown = next;
      steps += 1;
    }
    const shownAt = names.indexOf(shown);
    const ranked = rank(shown);
    const place = ranked === sent ? SENT_TO_CHANNELS.indexOf(shown) : shownAt < 0 ? listed : shownAt;
    return { name, rank: ranked, place, steps };
  });
  return ranked.sort((a, b) => a.rank - b.rank || a.place - b.place || b.steps - a.steps).map(({ name }) => name);
}
