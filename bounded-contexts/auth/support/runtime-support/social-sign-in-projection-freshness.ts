import type { ReadConsistencyWorkSignalGateway } from "@chase-sets/bounded-context-runtime";
import {
  createIdentityProjectionFreshnessWaiter,
  type IdentityProjectionFreshnessWaiter,
} from "./identity-projection-freshness";

/** What a signed-in page reads about the person: their account, their verified email and their role. */
export const SOCIAL_SIGN_IN_PROJECTIONS = [
  "auth-identity-account-projection",
  "auth-identity-user-projection",
  "auth-identity-membership-projection",
] as const;

/**
 * Lets Auth catch up to what a social sign-in wrote in Identity before the callback redirects.
 * The ingress sends the callback straight to Auth, so no web app can wait for it.
 */
export function createSocialSignInProjectionFreshnessWaiter(
  input: Readonly<{
    readProjectionPosition: (projectionName: string) => Promise<string>;
    workSignalGateway?: ReadConsistencyWorkSignalGateway;
    timeoutMs?: number;
    pollIntervalMs?: number;
  }>,
): IdentityProjectionFreshnessWaiter {
  return createIdentityProjectionFreshnessWaiter({
    ...input,
    projectionNames: SOCIAL_SIGN_IN_PROJECTIONS,
    routePath: "/api/auth/social/:provider/callback",
  });
}
