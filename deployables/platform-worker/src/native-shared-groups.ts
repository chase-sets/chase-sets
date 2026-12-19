/**
 * The projection groups the native host serves through the shared runner's
 * endpoints (a source, a target and the control plane), by the name its socket,
 * verbs and owner carry. The names must match the host's registry in
 * native/src/projections/shared.rs; each group's replay contract comes from the
 * worker's own subscription, and the host's fingerprint must attest the same.
 */
export const NATIVE_SHARED_GROUPS = Object.freeze({
  allocation: Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-channel-stock-allocation-projection",
    sourceContextName: "inventory",
  }),
  hold: Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-hold-projection",
    sourceContextName: "inventory",
  }),
  "hold-collision": Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-hold-collision-projection",
    sourceContextName: "inventory",
  }),
  item: Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-item-projection",
    sourceContextName: "inventory",
  }),
  "item-ledger": Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-item-ledger-projection",
    sourceContextName: "inventory",
  }),
  "recovered-item": Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-recovered-item-projection",
    sourceContextName: "inventory",
  }),
  reservation: Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-reservation-projection",
    sourceContextName: "inventory",
  }),
  "restock-decision": Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-restock-decision-projection",
    sourceContextName: "inventory",
  }),
  "storage-location": Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-storage-location-projection",
    sourceContextName: "inventory",
  }),
  turnaround: Object.freeze({
    targetContextName: "inventory",
    projectionName: "inventory-turnaround-projection",
    sourceContextName: "inventory",
  }),
  authenticity: Object.freeze({
    targetContextName: "authenticity",
    projectionName: "authenticity-case-projection",
    sourceContextName: "authenticity",
  }),
  dismissal: Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-attention-dismissal-projection",
    sourceContextName: "catalog",
  }),
  "scope-mapping": Object.freeze({
    targetContextName: "catalog",
    projectionName: "catalog-provider-scope-mapping-projection",
    sourceContextName: "catalog",
  }),
  cart: Object.freeze({
    targetContextName: "checkout",
    projectionName: "checkout.cart-projection",
    sourceContextName: "checkout",
  }),
  "checkout-session": Object.freeze({
    targetContextName: "checkout",
    projectionName: "checkout.session-projection",
    sourceContextName: "checkout",
  }),
  "shared-page": Object.freeze({
    targetContextName: "collections",
    projectionName: "collections.saved-list-shared-page-projection",
    sourceContextName: "collections",
  }),
  "api-key": Object.freeze({
    targetContextName: "identity",
    projectionName: "identity-api-key-projection",
    sourceContextName: "identity",
  }),
  invitation: Object.freeze({
    targetContextName: "identity",
    projectionName: "identity-invitation-projection",
    sourceContextName: "identity",
  }),
  "user-preferences": Object.freeze({
    targetContextName: "identity",
    projectionName: "identity-user-preferences-projection",
    sourceContextName: "identity",
  }),
  "shipping-address": Object.freeze({
    targetContextName: "identity",
    projectionName: "identity-shipping-address-projection",
    sourceContextName: "identity",
  }),
  "postage-policy": Object.freeze({
    targetContextName: "ordering",
    projectionName: "ordering-postage-policy-projection",
    sourceContextName: "ordering",
  }),
  economics: Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-economics-overrides-projection",
    sourceContextName: "pricing",
  }),
  "market-estimate": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-market-price-estimate-projection",
    sourceContextName: "pricing",
  }),
  "repricing-halt": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-repricing-halt-projection",
    sourceContextName: "pricing",
  }),
  "repricing-policy": Object.freeze({
    targetContextName: "pricing",
    projectionName: "pricing-repricing-policy-projection",
    sourceContextName: "pricing",
  }),
  waitlist: Object.freeze({
    targetContextName: "public-presence",
    projectionName: "public-presence-waitlist-projection",
    sourceContextName: "public-presence",
  }),
  "payout-readiness": Object.freeze({
    targetContextName: "settlement",
    projectionName: "settlement-payout-readiness-projection",
    sourceContextName: "settlement",
  }),
} as const);

export type NativeSharedGroupName = keyof typeof NATIVE_SHARED_GROUPS;
export type NativeSharedGroup = (typeof NATIVE_SHARED_GROUPS)[NativeSharedGroupName];

export function isNativeSharedGroupName(name: string): name is NativeSharedGroupName {
  return Object.hasOwn(NATIVE_SHARED_GROUPS, name);
}

// The bindings every host holds: Catalog, Discovery and the control plane.
const BASE_CONTEXTS: readonly string[] = ["catalog", "discovery", "control"];

/**
 * The contexts the picker (Collections) and these groups bind beyond Catalog,
 * Discovery and control, each once, in a stable order.
 */
export function hostContexts(picker: boolean, groups: readonly NativeSharedGroupName[]): string[] {
  const contexts: string[] = picker ? ["collections"] : [];
  for (const name of groups) {
    const group = NATIVE_SHARED_GROUPS[name];
    for (const context of [group.sourceContextName, group.targetContextName]) {
      if (!BASE_CONTEXTS.includes(context) && !contexts.includes(context)) contexts.push(context);
    }
  }
  return contexts;
}

/** Every context the host could bind beyond Catalog, Discovery and control. */
export const NATIVE_HOST_CONTEXTS: readonly string[] = Object.freeze(
  hostContexts(true, Object.keys(NATIVE_SHARED_GROUPS) as NativeSharedGroupName[]),
);

/** A context's token in environment names: `inventory`, `commercial-terms` -> `INVENTORY`, `COMMERCIAL_TERMS`. */
export function contextEnvironmentToken(context: string) {
  return context.toUpperCase().replaceAll("-", "_");
}

/** The host's environment variable for a group's socket. */
export function sharedGroupSocketVariable(name: NativeSharedGroupName) {
  return `NATIVE_HOST_${contextEnvironmentToken(name)}_SOCKET`;
}

/**
 * The shared groups a worker hands to the native host: a comma-separated list of
 * registered names, empty by default. They ride the category host's process, so
 * they need that host.
 */
export function loadNativeProjectionGroups(
  value: string | undefined,
  categoryHost: "off" | "native",
): readonly NativeSharedGroupName[] {
  const names = (value ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  for (const [i, name] of names.entries()) {
    if (!isNativeSharedGroupName(name) || names.indexOf(name) !== i)
      throw new Error("WORKER_NATIVE_PROJECTION_GROUPS must list registered native groups, each once.");
  }
  if (names.length > 0 && categoryHost !== "native")
    throw new Error("WORKER_NATIVE_PROJECTION_GROUPS requires WORKER_DISCOVERY_CATEGORY_HOST=native.");
  return Object.freeze(names as NativeSharedGroupName[]);
}
