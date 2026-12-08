import type { CheckoutSellerCheckoutOwners } from "../../../api";

export function createSellerCheckoutOwners({
  readRisk,
  readFulfillment,
  shipping,
}: Readonly<{
  readRisk: CheckoutSellerCheckoutOwners["readRisk"];
  readFulfillment: CheckoutSellerCheckoutOwners["readFulfillment"];
  shipping: Pick<CheckoutSellerCheckoutOwners, "resolveOrigin" | "invalidateAnonymousOwner">;
}>): CheckoutSellerCheckoutOwners {
  return {
    readRisk,
    readFulfillment,
    resolveOrigin: shipping.resolveOrigin,
    invalidateAnonymousOwner: shipping.invalidateAnonymousOwner,
  };
}
