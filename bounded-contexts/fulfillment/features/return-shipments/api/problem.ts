import { FulfillmentDomainError } from "../domain/common";

/** One return shipment a pass could not settle. It is tried again on the next pass. */
export type ReturnShipmentPassProblem = Readonly<{ returnShipmentId: string; detail: string }>;

/** Fulfillment's own refusals say what is missing. Any other message could carry an address or a provider's text. */
export function problemOf(error: unknown): string {
  if (error instanceof FulfillmentDomainError) {
    // `assertNever` puts the whole value in its message, and a value here can hold an address.
    return error.message.startsWith("Unhandled variant") ? "unhandled variant" : error.message;
  }
  return error instanceof Error ? error.name : "unknown";
}
