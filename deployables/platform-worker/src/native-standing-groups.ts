import { isDeclaredNativeHostGroup } from "@chase-sets/platform-runtime/native-host-projections";

type Group = Readonly<{ subscriptionRunners?: readonly Readonly<{ nativeHost?: boolean }>[]; nativeHost?: boolean }>;

/** The groups only the native host can run and it did not take: nothing applies them until it does. */
export function standingGroups<T extends Group>(
  groups: readonly T[],
  dispatches: readonly Readonly<{ group: unknown }>[],
): readonly T[] {
  return groups.filter(
    (group) => isDeclaredNativeHostGroup(group) && !dispatches.some((dispatch) => dispatch.group === group),
  );
}

/**
 * What the worker's status says of a group listed for the host. `confirmed` once this worker's own host has applied
 * a pass of it, or was at its recovery, since the worker started: a rebuild can take longer than a release waits, and
 * one that a blocked stream holds open does not end. A release waits for it (scripts/native-only-groups-check.mjs).
 */
export function nativeGroupStatus(
  group: Readonly<{ dispatched: boolean; confirmed: boolean; standing: boolean }>,
): Readonly<Record<string, unknown>> {
  if (group.dispatched) return { mode: "native", confirmed: group.confirmed };
  return { mode: "off", ...(group.standing ? { standing: true } : { fallback: true }) };
}
