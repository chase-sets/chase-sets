import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createFreshPolicyWindowSource } from "@chase-sets/platform-policy/resolver";
import { rateLimitPolicy } from "../../features/rate-limit-policy/domain/rate-limit-policy";
import { supportDeadlinePublicPolicy } from "../../features/support-requests/domain/support-deadline-policy";

export function createPlatformOperationsPublicPolicySources(db?: PgQueryable) {
  if (!db) return [];
  return [
    createFreshPolicyWindowSource(db, rateLimitPolicy),
    createFreshPolicyWindowSource(db, supportDeadlinePublicPolicy),
  ];
}
