import type { OfferOrderAdmissionCapability } from "../domain/order-admission";

/** For tests that accept Offers without Ordering. A runtime without a capability accepts nothing. */
export const uncheckedOfferOrderAdmission: OfferOrderAdmissionCapability = {
  kind: "available",
  port: { admit: async () => ({ status: "admitted" }), cancel: async () => undefined },
};
