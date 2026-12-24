import type { ChannelOrderFulfillmentAcceptedPayload } from "@chase-sets/event-core/public-event-payloads";
import { preferredPolicy, type ChannelShippingPreferences } from "../domain/shipping-preferences";
import { planChannelRecord } from "../integrations/observations";
import type { ChannelPackagePlanPorts } from "./package-plan-ports";

/** What a package is planned with besides the active postage policy. */
export type PackageRules = Readonly<{
  preferences?: ChannelShippingPreferences;
  /** Stands in for the seller's letter limit when they chose the package's service themselves. */
  letterCards?: number;
}>;

/** Plans an order with the active postage policy, packed as the seller's own rules say. */
export function planWithRules(
  order: ChannelOrderFulfillmentAcceptedPayload,
  ports: Partial<ChannelPackagePlanPorts>,
  { preferences, letterCards }: PackageRules,
) {
  const policy = ports.postagePolicyResolver;
  if (!policy) return planChannelRecord(order, ports);
  const postagePolicyResolver = async () => preferredPolicy(await policy(), preferences, letterCards);
  return planChannelRecord(order, { ...ports, postagePolicyResolver });
}
