import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  lazyPolicyConsoleWritePort,
  type PolicyConsoleCrossContextSource,
  type PolicyConsoleWritePort,
} from "@chase-sets/platform-policy/runtime";
import { identityTermsOfServicePolicy } from "../../features/consents/domain/terms-of-service-policy";

export function createIdentityPolicyConsoleSource(
  db: PgQueryable | undefined,
  getPolicies: () => PolicyConsoleWritePort | undefined,
): PolicyConsoleCrossContextSource | undefined {
  if (!db) return undefined;
  return {
    contextName: "identity",
    db,
    definitions: [identityTermsOfServicePolicy],
    write: lazyPolicyConsoleWritePort(getPolicies),
  };
}
