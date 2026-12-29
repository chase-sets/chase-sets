import { normalizeAddressSnapshot, type AddressSnapshot } from "@chase-sets/primitives/address-snapshot";

/**
 * One end of an Order, as accepted Offers and cart lines are grouped by it: two spellings of an address are the
 * same Order. Whoever counts Orders before they exist (`offer-order-admission.ts`) has to group with this too.
 * Throws for an address that an Order cannot have.
 */
export function orderAddressKey(address: AddressSnapshot, label: "Shipping origin" | "Shipping destination"): string {
  return JSON.stringify(normalizeAddressSnapshot(address, label));
}
