import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createPolicyResolver } from "@chase-sets/platform-policy/resolver";
import { moneyToCents } from "@chase-sets/primitives/money";
import type { PostagePolicy } from "@chase-sets/product-measures";
import { getActivePolicy } from "../../postage-policies/api/runtime";
import { ORDER_PROTECTION_PERCENTAGE_BPS } from "../domain/policies";
import { shippingRatesPolicy } from "../domain/shipping-rates";

/** What a standard order costs to ship and protect now, for working out what a seller keeps from a sale. */
export type OrderSaleTerms = Readonly<{
  orderProtectionBps: number;
  letterMinor: number;
  parcelMinor: number;
  parcelIncludedOunces: number;
  parcelExtraOunceMinor: number;
  postagePolicy: PostagePolicy;
}>;

export function createOrderSaleTermsReader(db: PgQueryable): () => Promise<OrderSaleTerms> {
  const policies = createPolicyResolver({ db });
  return async () => {
    const [{ value: rates }, postagePolicy] = await Promise.all([
      policies.resolvePolicy(shippingRatesPolicy),
      getActivePolicy(db),
    ]);
    return {
      orderProtectionBps: ORDER_PROTECTION_PERCENTAGE_BPS,
      letterMinor: Number(moneyToCents(rates.letterAmount)),
      parcelMinor: Number(moneyToCents(rates.standardParcelAmount)),
      parcelIncludedOunces: rates.parcelIncludedOunces,
      parcelExtraOunceMinor: Number(moneyToCents(rates.parcelAdditionalOunceAmount)),
      postagePolicy,
    };
  };
}
