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
function planWithRules(
  order: ChannelOrderFulfillmentAcceptedPayload,
  ports: Partial<ChannelPackagePlanPorts>,
  { preferences, letterCards }: PackageRules,
) {
  const policy = ports.postagePolicyResolver;
  if (!policy) return planChannelRecord(order, ports);
  const postagePolicyResolver = async () => preferredPolicy(await policy(), preferences, letterCards);
  return planChannelRecord(order, { ...ports, postagePolicyResolver });
}

/** The same read, asked once for each set of arguments. A read that fails is asked again. */
function once<A extends readonly unknown[], R>(read: (...args: A) => Promise<R>) {
  const asked = new Map<string, Promise<R>>();
  return (...args: A) => {
    const key = JSON.stringify(args);
    const known = asked.get(key);
    if (known) return known;
    const answer = read(...args);
    asked.set(key, answer);
    answer.catch(() => asked.delete(key));
    return answer;
  };
}

/**
 * What one request plans packages with. The postage policy and each stock location are read once for
 * all its orders, so every package of one review is planned with the same rules and addresses.
 */
export function packageSources(ports: Partial<ChannelPackagePlanPorts>) {
  const policy = ports.postagePolicyResolver && once(ports.postagePolicyResolver);
  const shipFrom = ports.storageLocationShipFromResolver && once(ports.storageLocationShipFromResolver);
  const shared: Partial<ChannelPackagePlanPorts> = {
    ...ports,
    ...(policy ? { postagePolicyResolver: policy } : {}),
    ...(shipFrom ? { storageLocationShipFromResolver: shipFrom } : {}),
  };
  return {
    policy,
    shipFrom,
    plan: (order: ChannelOrderFulfillmentAcceptedPayload, rules: PackageRules) => planWithRules(order, shared, rules),
  };
}
