import { isUnhandledVariant } from "@chase-sets/primitives/unhandled-variant";
import { FulfillmentDomainError } from "../domain/common";

/** One return shipment a pass could not settle. It is tried again on the next pass. */
export type ReturnShipmentPassProblem = Readonly<{ returnShipmentId: string; detail: string }>;

/** Fulfillment's own refusals say what is missing. Any other message could carry an address or a provider's text. */
export function problemOf(error: unknown): string {
  if (error instanceof FulfillmentDomainError) {
    return isUnhandledVariant(error) ? "unhandled variant" : error.message;
  }
  return error instanceof Error ? error.name : "unknown";
}
