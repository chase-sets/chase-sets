import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  lazyPolicyConsoleWritePort,
  type PolicyConsoleCrossContextSource,
  type PolicyConsoleWritePort,
} from "@chase-sets/platform-policy/runtime";
import { shippingRatesPolicy } from "../../features/orders/domain/shipping-rates";

export function createOrderingPolicyConsoleSource(
  db: PgQueryable | undefined,
  getPolicies: () => PolicyConsoleWritePort | undefined,
): PolicyConsoleCrossContextSource | undefined {
  if (!db) return undefined;
  return {
    contextName: "ordering",
    db,
    definitions: [shippingRatesPolicy],
    write: lazyPolicyConsoleWritePort(getPolicies),
  };
}
