import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  lazyPolicyConsoleWritePort,
  type PolicyConsoleCrossContextSource,
  type PolicyConsoleWritePort,
} from "@chase-sets/platform-policy/runtime";
import { betaWavePolicy } from "../../features/waitlist/domain/wave-policy";

export function createPublicPresencePolicyConsoleSource(
  db: PgQueryable | undefined,
  getPolicies: () => PolicyConsoleWritePort | undefined,
): PolicyConsoleCrossContextSource | undefined {
  if (!db) return undefined;
  return {
    contextName: "public-presence",
    db,
    definitions: [betaWavePolicy],
    write: lazyPolicyConsoleWritePort(getPolicies),
  };
}
