import type { ReadConsistencyWorkSignalGateway } from "@chase-sets/bounded-context-runtime";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  createIdentityProjectionFreshnessWaiter,
  readIdentityProjectionPosition,
  type IdentityProjectionFreshness,
  type IdentityProjectionFreshnessWaiter,
} from "./identity-projection-freshness";

// Auth projects Identity invitation facts into its own read model through this
// projection group. The recipient acceptance-link step reads that read model to
// issue the email, so a forwarded fresh-write receipt from the Identity
// invitation command must be allowed to settle before that read.
export const AUTH_IDENTITY_INVITATION_PROJECTION = "auth-identity-invitation-projection";

export type InvitationProjectionFreshness = IdentityProjectionFreshness;

export type InvitationProjectionFreshnessWaiter = IdentityProjectionFreshnessWaiter;

export type InvitationProjectionPositionReader = () => Promise<string>;

/**
 * Reads the durable last-applied global position of Auth's invitation
 * projection checkpoint (sourced from Identity) from Auth's own database.
 */
export function createAuthIdentityInvitationProjectionPositionReader(
  db: PgQueryable,
): InvitationProjectionPositionReader {
  return () => readIdentityProjectionPosition(db, AUTH_IDENTITY_INVITATION_PROJECTION);
}

/**
 * Lets Auth's invitation projection catch up to a forwarded fresh-write receipt
 * before the acceptance-link handler reads the invitation. `behind` lets the
 * handler tell an invitation the projection has not reached yet from one that is
 * unavailable.
 */
export function createInvitationProjectionFreshnessWaiter(
  input: Readonly<{
    readInvitationProjectionPosition: InvitationProjectionPositionReader;
    workSignalGateway?: ReadConsistencyWorkSignalGateway;
    timeoutMs?: number;
    pollIntervalMs?: number;
    nowMs?: () => number;
  }>,
): InvitationProjectionFreshnessWaiter {
  const { readInvitationProjectionPosition, ...options } = input;
  return createIdentityProjectionFreshnessWaiter({
    ...options,
    projectionNames: [AUTH_IDENTITY_INVITATION_PROJECTION],
    routePath: "/api/auth/invitations/acceptance-link/request",
    readProjectionPosition: readInvitationProjectionPosition,
  });
}
