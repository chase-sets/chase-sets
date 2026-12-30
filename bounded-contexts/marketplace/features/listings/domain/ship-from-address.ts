import { normalizeAddressSnapshot, type AddressSnapshot } from "@chase-sets/primitives/address-snapshot";
import { ListingShipFromAddressError } from "./listing-error";

export type { AddressSnapshot };

/** The address a new Listing ships from. An incomplete one is the seller's to complete, so it has its own error. */
export function normalizeShipFromAddress(address: AddressSnapshot | null | undefined): AddressSnapshot {
  try {
    return normalizeAddressSnapshot(address, "Ship-from address");
  } catch (cause) {
    throw new ListingShipFromAddressError(cause instanceof Error ? cause.message : "Ship-from address is invalid.");
  }
}
