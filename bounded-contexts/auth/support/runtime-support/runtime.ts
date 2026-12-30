import {
  AUTH_GUEST_CHECKOUT_COOKIE_NAME,
  GUEST_CHECKOUT_SESSION_ID_PREFIX,
  LINKED_PLATFORM_SESSION_ID_PREFIX,
  normalizeAgentOAuthScopes,
  resolveRolePermissions,
  type PermissionKey,
  type ResolvedActor,
} from "@chase-sets/auth-context";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { readAuthSessionToken, readCookie } from "../auth-support/http";
import type { AuthServices, AuthSessionActorServices } from "./services";
import { createAuthBootstrapContext as createAuthBootstrapEventContext } from "../auth-support/identity-projection";
import { getGuestCheckoutTokenByHash, getSessionByTokenHash } from "../auth-support/store";
import {
  resolveActorFromSessionId,
  resolveAdminActorFromSessionId,
  restrictPermissionsForUnverifiedEmail,
} from "./services";
import { resolveUcpScopedPermissions } from "../ucp-support/oauth";
export { readAuthSessionToken } from "../auth-support/http";

export const AUTH_GUEST_CHECKOUT_USER_ID = "usr_guest_checkout" as const;
export const AUTH_GUEST_CHECKOUT_ROLE_KEY = "guest-buyer" as const;
export const AUTH_GUEST_CHECKOUT_PERMISSIONS = ["guest-checkout.manage"] as const satisfies readonly PermissionKey[];

const UCP_ACCESS_TOKEN_PREFIX = "ucp_at_";

export type AuthLinkedPlatformAuthorization = Readonly<{
  authorization_id: string;
  platform_profile_url: string;
  user_id: string;
  account_id: string;
  scopes: readonly string[];
}>;

export type AuthLinkedPlatformAuthorizationResolver = Readonly<{
  resolveAccessToken: (accessTokenHash: string) => Promise<AuthLinkedPlatformAuthorization | null>;
}>;

export type AuthRequestActorResolverOptions = Readonly<{
  linkedPlatformAuthorizations?: AuthLinkedPlatformAuthorizationResolver | null;
}>;

type AuthSessionTokenServices = Pick<AuthServices, "db"> &
  Readonly<{
    auth: Pick<AuthServices["auth"], "hashSecret">;
  }>;
type GuestCheckoutActorServices = Readonly<{
  identity: Pick<AuthServices["identity"], "bootstrapTenantId">;
}>;
type AuthRequestActorServices = AuthSessionTokenServices & AuthSessionActorServices & GuestCheckoutActorServices;

export function createAuthBootstrapContext(_services: AuthServices): EventStoreContext {
  return createAuthBootstrapEventContext();
}

export async function resolveActorFromSessionToken(
  services: AuthSessionTokenServices & AuthSessionActorServices,
  sessionToken: string,
): Promise<ResolvedActor | null> {
  const sessionId = await resolveSessionTokenId(services, sessionToken);
  return sessionId ? resolveActorFromSessionId(services, sessionId) : null;
}

export async function resolveAdminActorFromRequest(services: AuthServices, request: Request) {
  if (readBearerToken(request)?.startsWith("cc_")) return null;
  const sessionToken = readAuthSessionToken(request);
  if (!sessionToken) return null;
  const sessionId = await resolveSessionTokenId(services, sessionToken);
  return sessionId ? resolveAdminActorFromSessionId(services, sessionId) : null;
}

/**
 * The live Session a request's own token names, whether or not its person can still act in the Account: whoever holds
 * the token may always end that Session.
 */
export async function resolveOwnSessionToEnd(services: AuthServices, request: Request) {
  if (readBearerToken(request)?.startsWith("cc_")) return null;
  const sessionToken = readAuthSessionToken(request);
  const sessionId = sessionToken ? await resolveSessionTokenId(services, sessionToken) : null;
  const session = sessionId ? (await services.sessions.readAuthenticatedSession(sessionId))?.state : null;
  if (!sessionId || session?.status !== "active" || !session.userId || !session.accountId) return null;
  if (!session.expiresAt || new Date(session.expiresAt).getTime() <= Date.now()) return null;
  const context: EventStoreContext = {
    tenantId: services.identity.bootstrapTenantId as EventStoreContext["tenantId"],
    audit: { performedByUserId: session.userId, forAccountId: session.accountId },
    trace: {},
  };
  return { sessionId, context };
}

async function resolveSessionTokenId(services: AuthSessionTokenServices, sessionToken: string) {
  const tokenRecord = await getSessionByTokenHash(services.db, services.auth.hashSecret(sessionToken));

  if (!tokenRecord || new Date(tokenRecord.expires_at).getTime() <= Date.now()) {
    return null;
  }

  return tokenRecord.session_id;
}

export function isGuestCheckoutActor(actor: ResolvedActor | null | undefined): actor is ResolvedActor {
  return actor?.roleKey === AUTH_GUEST_CHECKOUT_ROLE_KEY;
}

export function createGuestCheckoutActor(
  services: GuestCheckoutActorServices,
  tokenRecord: Readonly<{ token_id: string; account_id: string }>,
): ResolvedActor {
  return {
    sessionId: `${GUEST_CHECKOUT_SESSION_ID_PREFIX}${tokenRecord.token_id}`,
    sessionProvenance: "guest-checkout",
    tenantId: services.identity.bootstrapTenantId,
    userId: AUTH_GUEST_CHECKOUT_USER_ID,
    accountId: tokenRecord.account_id,
    membershipId: `guest:${tokenRecord.token_id}`,
    roleKey: AUTH_GUEST_CHECKOUT_ROLE_KEY,
    permissions: AUTH_GUEST_CHECKOUT_PERMISSIONS,
  };
}

export async function resolveGuestCheckoutActor(
  services: AuthSessionTokenServices & GuestCheckoutActorServices,
  request: Request,
): Promise<ResolvedActor | null> {
  const guestToken = readCookie(request, AUTH_GUEST_CHECKOUT_COOKIE_NAME);
  if (!guestToken) {
    return null;
  }

  const tokenRecord = await getGuestCheckoutTokenByHash(services.db, services.auth.hashSecret(guestToken));
  if (!tokenRecord || new Date(tokenRecord.expires_at).getTime() <= Date.now()) {
    return null;
  }

  return createGuestCheckoutActor(services, tokenRecord);
}

export async function resolveActorFromRequest(
  services: AuthRequestActorServices,
  request: Request,
  options: AuthRequestActorResolverOptions = {},
): Promise<ResolvedActor | null> {
  if (readBearerToken(request)?.startsWith("cc_")) return null;
  const linkedActor = await resolveLinkedPlatformActor(services, request, options.linkedPlatformAuthorizations ?? null);
  if (linkedActor) {
    return linkedActor;
  }

  const sessionToken = readAuthSessionToken(request);
  if (!sessionToken) {
    return resolveGuestCheckoutActor(services, request);
  }

  return (
    (await resolveActorFromSessionToken(services, sessionToken)) ?? (await resolveGuestCheckoutActor(services, request))
  );
}

function readBearerToken(request: Request) {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return null;
  }

  return authorization.slice("Bearer ".length).trim() || null;
}

async function resolveLinkedPlatformActor(
  services: AuthRequestActorServices,
  request: Request,
  linkedPlatformAuthorizations: AuthLinkedPlatformAuthorizationResolver | null,
): Promise<ResolvedActor | null> {
  if (!linkedPlatformAuthorizations) {
    return null;
  }

  const token = readBearerToken(request);
  if (!token?.startsWith(UCP_ACCESS_TOKEN_PREFIX)) {
    return null;
  }

  const linked = await linkedPlatformAuthorizations.resolveAccessToken(services.auth.hashSecret(token));
  if (!linked) {
    return null;
  }

  const membership = await services.identity.getActiveMembershipForUserAccount(linked.user_id, linked.account_id);
  if (!membership) {
    return null;
  }

  const current = await linkedPlatformAuthorizations.resolveAccessToken(services.auth.hashSecret(token));
  if (
    !current ||
    current.authorization_id !== linked.authorization_id ||
    current.account_id !== linked.account_id ||
    current.user_id !== linked.user_id
  )
    return null;

  // An agent never reaches further than the person it acts for.
  const { permissions: rolePermissions } = restrictPermissionsForUnverifiedEmail(
    resolveRolePermissions(membership.role_key),
    await services.identity.getUser(linked.user_id),
  );
  const scopes = normalizeAgentOAuthScopes(linked.scopes);

  return {
    sessionId: `${LINKED_PLATFORM_SESSION_ID_PREFIX}${linked.authorization_id}`,
    sessionProvenance: "linked-platform",
    tenantId: services.identity.bootstrapTenantId,
    userId: linked.user_id,
    accountId: linked.account_id,
    membershipId: membership.membership_id,
    roleKey: membership.role_key,
    permissions: resolveUcpScopedPermissions(scopes, rolePermissions),
    agentGrant: {
      grantId: linked.authorization_id,
      platformProfileUrl: linked.platform_profile_url,
      scopes,
      rolePermissions,
    },
  };
}
