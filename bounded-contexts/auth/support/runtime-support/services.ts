import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { AgentGrantRevocations } from "../../features/agent-grants/api/api";
import type { ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  withPgTransaction,
} from "@chase-sets/event-core-postgres";
import { createEventStoreWakeNotificationConfigForSourceContext } from "@chase-sets/platform-runtime/source-context-wake-registry";
import type { NotificationOutbox } from "@chase-sets/outbound-messaging";
import { createPostgresNotificationOutbox } from "@chase-sets/notification-outbox";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  EMAIL_VERIFICATION_RESTRICTED_PERMISSIONS,
  isSocialLoginProviderKey,
  isSyntheticAuthSessionId,
  resolveRolePermissions,
  type AuthBootstrapServices,
  type OperatorAuthority,
  type ResolvedActor,
  type ResolvedActorWithheldPermission,
} from "@chase-sets/auth-context";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { AccountId, SessionId, UserId } from "@chase-sets/primitives/typed-ids";
import { createAuthSecretAdapters } from "../auth-support/adapters";
import {
  authSecurityLifetimesOf,
  createExpiryTimestamp,
  resolveAuthSecurityLifetimesMs,
  type AuthMethod,
  type AuthSecurityLifetimesMs,
  toSessionStreamId,
} from "../../features/sessions/domain/auth-flow";
import { AUTH_BOOTSTRAP_TENANT_ID } from "../auth-support/constants";
import {
  getAuthIdentityInvitation,
  getPendingAuthIdentityInvitationByEmail,
  getAuthIdentityUser,
  getAuthIdentityUserByEmail,
  getAuthIdentityUserByPhone,
  getActingAuthMembershipForUserAccount,
  listActiveAuthAccountIds,
  listActiveAuthMembershipsForUser,
  listGrantedAuthAccountCapabilities,
  normalizeAuthEmail,
} from "../auth-support/identity-projection";
import {
  clearMagicLinkDeliveryToken,
  getMagicLinkDeliveryToken,
  insertAccountSelectionToken,
  requireStandingEvidence,
  SignInEndedError,
  upsertSessionToken,
  upsertSessionTokenOnClient,
  type SignInEvidence,
} from "../auth-support/store";
import { createSessionRuntime } from "../../features/sessions/api/runtime";
import {
  createAuthSessionEpochs,
  createAuthSessionPersistence,
  type AuthSessionEpochs,
  type AuthSessionTopology,
} from "../../features/sessions/api/owner-epochs";
import { createAuthSessionAuthority } from "../../features/sessions/api/session-authority";
import type { SessionRow } from "../../features/sessions/read-model/queries";
import type { SessionState } from "../../features/sessions/domain/domain";
import type { SocialLoginProvider } from "../social-login-support/providers";
import { canReachAdminSocialDestination, type AdminSocialDestination } from "../social-login-support/admin-destination";
import {
  DEFAULT_REGISTRATION_ADMISSION_CONFIG,
  type RegistrationAdmissionConfig,
} from "../api-support/registration-gates";
import {
  createPostgresAgentWebhookOutbox,
  type AgentWebhookOutbox,
  type AgentWebhookTarget,
} from "../ucp-support/agent-webhooks";
import type { ReadConsistencyWorkSignalGateway } from "@chase-sets/bounded-context-runtime";
import {
  createAuthIdentityInvitationProjectionPositionReader,
  createInvitationProjectionFreshnessWaiter,
  type InvitationProjectionFreshnessWaiter,
} from "./invitation-projection-freshness";
import {
  readIdentityProjectionPosition,
  type IdentityProjectionFreshnessWaiter,
} from "./identity-projection-freshness";
import { createSocialSignInProjectionFreshnessWaiter } from "./social-sign-in-projection-freshness";
import { isUserUnavailable, UserUnavailableError } from "./user-availability";

type AuthIdentityReadServices = Readonly<{
  bootstrapTenantId: string;
  normalizeEmail: typeof normalizeAuthEmail;
  getUser: (userId: string) => ReturnType<typeof getAuthIdentityUser>;
  getUserByEmail: (email: string) => ReturnType<typeof getAuthIdentityUserByEmail>;
  getUserByPhone: (phone: string) => ReturnType<typeof getAuthIdentityUserByPhone>;
  listActiveMembershipsForUser: (userId: string) => ReturnType<typeof listActiveAuthMembershipsForUser>;
  getActiveMembershipForUserAccount: (
    userId: string,
    accountId: string,
  ) => ReturnType<typeof getActingAuthMembershipForUserAccount>;
  getInvitation: (invitationId: string) => ReturnType<typeof getAuthIdentityInvitation>;
  findPendingInvitationByEmail: (email: string) => ReturnType<typeof getPendingAuthIdentityInvitationByEmail>;
  /**
   * Current Capability Grants for one Account. Always populated by
   * `createAuthServices`; optional on the type only so unit-test identity
   * doubles keep typechecking. A missing reader projects no grant.
   */
  listGrantedAccountCapabilities?: (
    tenantId: string,
    accountId: string,
  ) => ReturnType<typeof listGrantedAuthAccountCapabilities>;
  /** Identity's aggregate-backed operator authority; absent means every operator check is denied. */
  operatorAuthority?: OperatorAuthority;
}>;

export type RegistrationAdmissionHostConfig = RegistrationAdmissionConfig &
  Readonly<{
    findAdmittedWaitlistSignupByEmail?: (
      email: string,
    ) => Promise<Readonly<{ signup_id: string; beta_invitation_id: string; admitted_wave: number }> | null>;
    screeningObserver?: {
      record: (
        event: Readonly<{
          decision: "blocked" | "log-only";
          emailDomain: string;
          reason: "disposable-email-domain";
        }>,
      ) => void | Promise<void>;
    };
  }>;

export type AuthServices = Readonly<{
  pool: PgTransactionalPool;
  db: PgQueryable;
  eventStore: EventStore;
  auth: ReturnType<typeof createAuthSecretAdapters>;
  identity: AuthIdentityReadServices;
  /**
   * Bounded read-your-write settle for Auth's invitation projection. The
   * acceptance-link handler consumes a forwarded fresh-write receipt through
   * this before reading the invitation so a just-created or resent invitation
   * is observed, and learns whether the projection reached it. Always populated by `createAuthServices`;
   * optional on the type only so unit-test service doubles that stub a handful
   * of fields keep typechecking (a missing waiter degrades to today's
   * no-wait behavior).
   */
  awaitInvitationProjectionFreshness?: InvitationProjectionFreshnessWaiter;
  /**
   * Bounded wait for Auth to show what a social sign-in wrote in Identity, before its redirect.
   * Optional on the type for the same reason as the invitation wait above.
   */
  awaitSocialSignInProjectionFreshness?: IdentityProjectionFreshnessWaiter;
  sessions: ReturnType<typeof createSessionRuntime>;
  sessionEpochs?: AuthSessionEpochs;
  /**
   * Capped direct pool for Auth's session-held locks: a Pending Registration
   * link's row lock and an Invitation Acceptance attempt's advisory lock.
   * Absent, only those consumes and attempts are refused.
   */
  pendingRegistrationLocks?: PgTransactionalPool;
  sessionAuthority?: ReturnType<typeof createAuthSessionAuthority>;
  notificationOutbox: NotificationOutbox;
  agentWebhookOutbox: AgentWebhookOutbox;
  agentWebhookOrderResolvers: AgentWebhookOrderResolvers;
  socialLoginProviders: readonly SocialLoginProvider[];
  adminGoogleWorkspaceSso: AdminGoogleWorkspaceSsoConfig | null;
  registrationAdmission: RegistrationAdmissionHostConfig;
  /** Staging-only SHA-256 verifier for the connector persona sign-in route. */
  stagingPersonaMagicLinkVerifierSha256?: string;
  projectors: readonly ProjectionHandlerSet[];
  /**
   * Bounds-validated session/token lifetimes. Always populated by
   * `createAuthServices`; optional on the type only so unit-test doubles
   * that stub a handful of fields keep typechecking -- see
   * `authSecurityLifetimesOf` for the safe accessor every call site uses.
   */
  securityLifetimes?: AuthSecurityLifetimesMs;
}>;

export function readAuthSessionAuthority(services: unknown): AuthServices["sessionAuthority"] {
  if (!services || typeof services !== "object" || !("sessionAuthority" in services)) return undefined;
  const authority = services.sessionAuthority;
  return isSessionAuthority(authority) ? authority : undefined;
}

function readAuthIdentityServices(services: unknown): unknown {
  return services && typeof services === "object" && "identity" in services ? services.identity : undefined;
}

export function readAuthBootstrapServices(services: unknown): AuthBootstrapServices | undefined {
  const identity = readAuthIdentityServices(services);
  if (!identity || typeof identity !== "object" || !("bootstrapTenantId" in identity)) return undefined;
  const { bootstrapTenantId } = identity;
  return typeof bootstrapTenantId === "string" ? { identity: { bootstrapTenantId } } : undefined;
}

export function readAuthOperatorAuthority(services: unknown): OperatorAuthority | undefined {
  const identity = readAuthIdentityServices(services);
  if (!identity || typeof identity !== "object" || !("operatorAuthority" in identity)) return undefined;
  return isOperatorAuthority(identity.operatorAuthority) ? identity.operatorAuthority : undefined;
}

function isOperatorAuthority(value: unknown): value is OperatorAuthority {
  return typeof value === "function";
}

function isSessionAuthority(value: unknown): value is NonNullable<AuthServices["sessionAuthority"]> {
  return (
    !!value &&
    typeof value === "object" &&
    "registerConsumer" in value &&
    typeof value.registerConsumer === "function" &&
    "capture" in value &&
    typeof value.capture === "function"
  );
}

export type AdminGoogleWorkspaceSsoConfig = Readonly<{
  allowedHostedDomains: readonly string[];
}>;

export type AuthHostPorts = Readonly<{
  sessionConsumers?: AuthSessionTopology;
  notificationOutbox?: NotificationOutbox;
  agentWebhookOrderResolvers?: AgentWebhookOrderResolvers;
  socialLoginProviders?: readonly SocialLoginProvider[];
  adminGoogleWorkspaceSso?: AdminGoogleWorkspaceSsoConfig | null;
  registrationAdmission?: RegistrationAdmissionHostConfig;
  /**
   * Deployable-supplied overrides for security lifetimes, bounds-validated
   * by `resolveAuthSecurityLifetimesMs` at construction. ENV-TIER BY DESIGN:
   * platform-api's config reader is the only sanctioned source -- never wire
   * this from the admin-editable platform-policy machinery. See
   * `bounded-contexts/auth/docs/security-lifetimes.md`.
   */
  securityLifetimes?: Partial<AuthSecurityLifetimesMs>;
  operatorAuthority?: OperatorAuthority;
  /** Staging-only SHA-256 verifier; never the raw bearer secret. */
  stagingPersonaMagicLinkVerifierSha256?: string;
  /**
   * platform-api's separate, capped direct Auth pool. A Pending Registration
   * consume holds its link's row lock on one of these connections through
   * finalization, and an Invitation Acceptance attempt holds its advisory lock
   * on one through the journey, so neither lock rides a transaction-pooled backend.
   */
  pendingRegistrationLocks?: PgTransactionalPool;
  /**
   * The host's projection wake gateway, the one its read-after-write middleware
   * uses, so the acceptance-link wait wakes Auth's invitation projection.
   */
  readConsistencyWorkSignalGateway?: ReadConsistencyWorkSignalGateway;
}>;

export type AgentWebhookOrderResolvers = Readonly<{
  withActiveGrants?: AgentGrantRevocations["withActiveGrants"];
  resolveOrderRecipient: (orderId: string) => Promise<string | null>;
  resolveShipmentOrderId: (shipmentId: string) => Promise<string | null>;
  resolveWebhookTargets: (accountId: string) => Promise<readonly AgentWebhookTarget[]>;
}>;

const noopAgentWebhookOrderResolvers: AgentWebhookOrderResolvers = {
  resolveOrderRecipient: async () => null,
  resolveShipmentOrderId: async () => null,
  resolveWebhookTargets: async () => [],
};

export function createRegistrationAdmissionHostPort({
  configured,
  admittedWaitlistLookup,
}: Readonly<{
  configured: Partial<RegistrationAdmissionHostConfig> | undefined;
  admittedWaitlistLookup:
    | Required<Pick<RegistrationAdmissionHostConfig, "findAdmittedWaitlistSignupByEmail">>
    | undefined;
}>): Partial<RegistrationAdmissionHostConfig> {
  return { ...configured, ...admittedWaitlistLookup };
}

function resolveRegistrationAdmissionConfig(
  config: RegistrationAdmissionHostConfig | undefined,
): RegistrationAdmissionHostConfig {
  return {
    ...DEFAULT_REGISTRATION_ADMISSION_CONFIG,
    ...config,
    findAdmittedWaitlistSignupByEmail: config?.findAdmittedWaitlistSignupByEmail,
    disposableEmailDomains: [
      ...new Set([
        ...DEFAULT_REGISTRATION_ADMISSION_CONFIG.disposableEmailDomains,
        ...(config?.disposableEmailDomains ?? []),
      ]),
    ],
  };
}

export function createAuthServices(pool: PgTransactionalPool, ports: AuthHostPorts = {}): AuthServices {
  // Bounds-validated at host boot -- fails closed before any request is
  // served if a deployable's env override is out of range.
  const securityLifetimes = resolveAuthSecurityLifetimesMs(ports.securityLifetimes);
  const rawEventStore = createPostgresEventStore({
    pool,
    wakeNotifications: createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName: "auth" }),
  });
  const sessionEpochs = createAuthSessionEpochs(pool, ports.sessionConsumers);
  const eventStore = createAuthSessionPersistence(rawEventStore, sessionEpochs);
  const checkpointStore = createPostgresProjectionStore({ db: pool });
  const db = pool as PgQueryable;
  const notificationOutbox = ports.notificationOutbox ?? createPostgresNotificationOutbox({ db });
  const agentWebhookOutbox = createPostgresAgentWebhookOutbox({
    db,
    withActiveGrants: ports.agentWebhookOrderResolvers?.withActiveGrants,
  });
  const sessions = createSessionRuntime({
    eventStore,
    checkpointStore,
    db,
    notificationOutbox,
    magicLinkDeliveryTokens: {
      getMagicLinkDeliveryToken: (tokenId) => getMagicLinkDeliveryToken(db, tokenId),
      clearMagicLinkDeliveryToken: (tokenId) => clearMagicLinkDeliveryToken(db, tokenId),
    },
  });

  return {
    pool,
    db,
    eventStore,
    auth: createAuthSecretAdapters(),
    identity: {
      bootstrapTenantId: AUTH_BOOTSTRAP_TENANT_ID,
      normalizeEmail: normalizeAuthEmail,
      getUser: (userId) => getAuthIdentityUser(db, userId),
      getUserByEmail: (email) => getAuthIdentityUserByEmail(db, email),
      getUserByPhone: (phone) => getAuthIdentityUserByPhone(db, phone),
      listActiveMembershipsForUser: (userId) => listActiveAuthMembershipsForUser(db, userId),
      getActiveMembershipForUserAccount: (userId, accountId) =>
        getActingAuthMembershipForUserAccount(db, userId, accountId),
      getInvitation: (invitationId) => getAuthIdentityInvitation(db, invitationId),
      findPendingInvitationByEmail: (email) => getPendingAuthIdentityInvitationByEmail(db, email),
      listGrantedAccountCapabilities: (tenantId, accountId) =>
        listGrantedAuthAccountCapabilities(db, tenantId, accountId),
      operatorAuthority: ports.operatorAuthority,
    },
    awaitInvitationProjectionFreshness: createInvitationProjectionFreshnessWaiter({
      readInvitationProjectionPosition: createAuthIdentityInvitationProjectionPositionReader(db),
      workSignalGateway: ports.readConsistencyWorkSignalGateway,
    }),
    awaitSocialSignInProjectionFreshness: createSocialSignInProjectionFreshnessWaiter({
      readProjectionPosition: (projectionName) => readIdentityProjectionPosition(db, projectionName),
      workSignalGateway: ports.readConsistencyWorkSignalGateway,
    }),
    sessions,
    sessionEpochs,
    pendingRegistrationLocks: ports.pendingRegistrationLocks,
    sessionAuthority: createAuthSessionAuthority(pool, rawEventStore, sessionEpochs),
    notificationOutbox,
    agentWebhookOutbox,
    agentWebhookOrderResolvers: ports.agentWebhookOrderResolvers ?? noopAgentWebhookOrderResolvers,
    socialLoginProviders: ports.socialLoginProviders ?? [],
    adminGoogleWorkspaceSso: ports.adminGoogleWorkspaceSso ?? null,
    registrationAdmission: resolveRegistrationAdmissionConfig(ports.registrationAdmission),
    stagingPersonaMagicLinkVerifierSha256: ports.stagingPersonaMagicLinkVerifierSha256,
    projectors: [...sessions.projectors],
    securityLifetimes,
  };
}

export type AuthSessionMembership = Awaited<ReturnType<typeof listActiveAuthMembershipsForUser>>[number];

const emailVerificationRestrictedPermissions: ReadonlySet<string> = new Set(EMAIL_VERIFICATION_RESTRICTED_PERMISSIONS);

/** The User's own Contact Method for an email, or none. */
export function findEmailContactMethod(user: Readonly<{ contact_methods?: unknown }>, email: string) {
  const wanted = normalizeAuthEmail(email);
  const contactMethods: readonly unknown[] = Array.isArray(user.contact_methods) ? user.contact_methods : [];
  return contactMethods.find(
    (method): method is { type: string; value: string; verifiedAt: string | null } =>
      Boolean(method) &&
      typeof method === "object" &&
      (method as { type?: unknown }).type === "email" &&
      typeof (method as { value?: unknown }).value === "string" &&
      normalizeAuthEmail((method as { value: string }).value) === wanted,
  );
}

/** Whether an email is one of the User's own and verified. */
export function isEmailVerified(user: Readonly<{ contact_methods?: unknown }>, email: string) {
  return Boolean(findEmailContactMethod(user, email)?.verifiedAt);
}

/**
 * Whether the User's primary email is verified. Only the Contact Method's own verification counts: signing in through
 * a social provider, or having linked one, proves the address only when the provider says so, and Auth then verifies it.
 */
function hasVerifiedEmailForCommerce(user: Awaited<ReturnType<typeof getAuthIdentityUser>> | null) {
  // A User that Auth's copy does not have yet has proven nothing here.
  return user !== null && (!user.primary_email || isEmailVerified(user, user.primary_email));
}

/** The permissions an unverified primary email keeps, and those it withholds with the reason. */
export function restrictPermissionsForUnverifiedEmail(
  permissions: readonly string[],
  user: Awaited<ReturnType<typeof getAuthIdentityUser>> | null,
): Readonly<{ permissions: readonly string[]; withheld: readonly ResolvedActorWithheldPermission[] }> {
  if (hasVerifiedEmailForCommerce(user)) {
    return { permissions, withheld: [] };
  }

  return {
    permissions: permissions.filter((permission) => !emailVerificationRestrictedPermissions.has(permission)),
    withheld: permissions
      .filter((permission) => emailVerificationRestrictedPermissions.has(permission))
      .map((permission) => ({ permission, reason: "email_verification_required" as const })),
  };
}

export type AuthSessionStartResult =
  | Readonly<{
      requiresAccountSelection: true;
      memberships: readonly AuthSessionMembership[];
    }>
  | Readonly<{
      requiresAccountSelection: false;
      sessionId: string;
      session: SessionRow;
      memberships: readonly AuthSessionMembership[];
    }>;

export type InteractiveAuthResult =
  | Readonly<{
      type: "account-selection-required";
      userId: string;
      selectionToken: string;
      selectionExpiresAt: string;
      memberships: readonly AuthSessionMembership[];
    }>
  | Readonly<{
      type: "session-started";
      userId: string;
      sessionId: string;
      sessionToken: string;
      session: SessionRow;
      memberships: readonly AuthSessionMembership[];
    }>;

/**
 * Rehydrates a `SessionRow` from the in-memory aggregate.
 *
 * `startedAt` is supplied by the caller rather than derived here because
 * `SessionState` carries no timestamp: the only authority for a session's
 * moment of authentication is the stored `auth.session.started` event. `null`
 * means that authority was not established, and it is carried through as an
 * ABSENT `started_at` so recent-authentication gates fail closed on it.
 *
 * Read time must never stand in for it. Doing so made every projection-miss
 * read -- including one for a session started days earlier, whenever the
 * projection lagged, was reset, or was rebuilt -- report a brand-new
 * authentication moment, which silently satisfied money-surface step-up gates.
 * `updated_at` may still be approximated: nothing gates on it.
 */
function toSessionRowFromState(
  state: Omit<SessionState, "sessionGeneration"> & Readonly<{ sessionGeneration?: SessionState["sessionGeneration"] }>,
  timestamps: Readonly<{ startedAt: string | null; updatedAt: string }>,
): SessionRow | null {
  if (
    typeof state.id !== "string" ||
    state.id.length === 0 ||
    typeof state.userId !== "string" ||
    state.userId.length === 0 ||
    typeof state.accountId !== "string" ||
    state.accountId.length === 0 ||
    !Array.isArray(state.availableAccountIds) ||
    !state.availableAccountIds.every((accountId) => typeof accountId === "string" && accountId.length > 0) ||
    !state.availableAccountIds.includes(state.accountId) ||
    !isAuthMethod(state.authenticationMethod) ||
    typeof state.expiresAt !== "string" ||
    state.expiresAt.length === 0
  ) {
    return null;
  }

  return {
    session_id: state.id,
    user_id: state.userId,
    user_display_name: null,
    user_primary_email: null,
    account_id: state.accountId,
    account_display_name: null,
    account_name: null,
    available_account_ids: state.availableAccountIds,
    authentication_method: state.authenticationMethod,
    status: state.status,
    expires_at: state.expiresAt,
    ...(timestamps.startedAt === null ? {} : { started_at: timestamps.startedAt }),
    updated_at: timestamps.updatedAt,
  };
}

function isAuthMethod(value: unknown): value is AuthMethod {
  return (
    value === "password" ||
    value === "magic-link" ||
    value === "passkey" ||
    value === "sms-code" ||
    isSocialLoginProviderKey(value)
  );
}

export type AuthSessionActorServices = Readonly<{
  sessions: Pick<AuthServices["sessions"], "readAuthenticatedSession" | "getSession">;
  identity: Pick<
    AuthServices["identity"],
    "getActiveMembershipForUserAccount" | "getUser" | "listGrantedAccountCapabilities"
  >;
}>;

async function getSessionForAuth(
  services: Pick<AuthSessionActorServices, "sessions">,
  sessionId: string,
  requireAdminWorkspaceProof = false,
): Promise<SessionRow | null> {
  // A guest-checkout or linked-platform handle never names a Session stream.
  if (isSyntheticAuthSessionId(sessionId)) {
    return null;
  }
  // The Session stream is the lifecycle and account authority. Consult it
  // before an active projection can grant an actor, and fail closed before
  // identity resolution when the aggregate is absent, malformed, inactive,
  // elapsed, or outside its User's current Session Generation.
  const authenticatedSession = await services.sessions.readAuthenticatedSession(sessionId);
  if (!authenticatedSession || authenticatedSession.state.status !== "active") {
    return null;
  }
  const { authenticationMethod, adminWorkspaceSso } = authenticatedSession.state;
  if (
    requireAdminWorkspaceProof &&
    authenticationMethod &&
    isSocialLoginProviderKey(authenticationMethod) &&
    (authenticationMethod !== "google" || adminWorkspaceSso !== true)
  )
    return null;

  const authoritativeSession = toSessionRowFromState(authenticatedSession.state, {
    startedAt: authenticatedSession.authenticatedAt,
    updatedAt: new Date().toISOString(),
  });
  if (!authoritativeSession || authoritativeSession.session_id !== sessionId) {
    return null;
  }

  const parsedExpiry = new Date(authoritativeSession.expires_at).getTime();
  const now = Date.now();
  if (!Number.isFinite(parsedExpiry) || parsedExpiry <= now) {
    return null;
  }

  // The projection is presentation-only on this path. It can enrich display
  // fields after aggregate authority is established, but it cannot supply or
  // override Session lifecycle, identity, account, method, or timestamps.
  const projectedSession = await services.sessions.getSession(sessionId);
  if (!projectedSession) {
    return authoritativeSession;
  }

  return {
    ...authoritativeSession,
    user_display_name: projectedSession.user_display_name,
    user_primary_email: projectedSession.user_primary_email,
    account_display_name: projectedSession.account_display_name,
    account_name: projectedSession.account_name,
  };
}

async function resolveSessionMemberships(
  services: AuthServices,
  params: Readonly<{ userId: string; membershipsOverride?: readonly AuthSessionMembership[] }>,
): Promise<readonly AuthSessionMembership[]> {
  if (isUserUnavailable(await services.identity.getUser(params.userId))) throw new UserUnavailableError();
  if (!params.membershipsOverride) {
    return services.identity.listActiveMembershipsForUser(params.userId);
  }
  const activeAccountIds = await listActiveAuthAccountIds(
    services.db,
    params.membershipsOverride.map((membership) => membership.accountId),
  );
  return params.membershipsOverride.filter(
    (membership) => membership.status === "active" && activeAccountIds.has(membership.accountId),
  );
}

export class AdminWorkspaceEligibilityError extends Error {}

export async function listEligibleAdminWorkspaceMemberships(
  services: AuthServices,
  userId: string,
  destination: AdminSocialDestination,
) {
  const user = await services.identity.getUser(userId);
  if (user?.status !== "active") return [];
  const memberships = await services.identity.listActiveMembershipsForUser(userId);
  return memberships.filter(
    (membership) => membership.status === "active" && canReachAdminSocialDestination(membership.roleKey, destination),
  );
}

async function startSessionForUser(
  services: AuthServices,
  params: Readonly<{
    userId: string;
    sessionId?: string;
    accountId?: string;
    authenticationMethod: AuthMethod;
    context: EventStoreContext;
    membershipsOverride?: readonly AuthSessionMembership[];
  }>,
  adminDestination?: AdminSocialDestination,
): Promise<AuthSessionStartResult> {
  // Resolve again here, not from the callback/selection-page snapshot, before appending a Session.
  const memberships = adminDestination
    ? await listEligibleAdminWorkspaceMemberships(services, params.userId, adminDestination)
    : await resolveSessionMemberships(services, params);
  if (memberships.length === 0) {
    if (adminDestination) throw new AdminWorkspaceEligibilityError();
    throw new Error("User has no active memberships.");
  }

  const selectedAccountId = params.accountId ?? (memberships.length === 1 ? memberships[0].accountId : undefined);

  if (!selectedAccountId) {
    return {
      requiresAccountSelection: true,
      memberships,
    };
  }

  const availableAccountIds = memberships.map((membership) => membership.accountId);
  if (!availableAccountIds.includes(selectedAccountId)) {
    if (adminDestination) throw new AdminWorkspaceEligibilityError();
    throw new Error("Selected account is not available for this user.");
  }

  const sessionId = (params.sessionId ?? createId("ses")) as SessionId;
  const expiresAt = createExpiryTimestamp(authSecurityLifetimesOf(services).sessionTtlMs);

  const result = await services.sessions.commandHandler({
    streamId: toSessionStreamId(sessionId),
    command: {
      type: "StartSession",
      sessionId,
      userId: params.userId as UserId,
      accountId: selectedAccountId as AccountId,
      availableAccountIds,
      authenticationMethod: params.authenticationMethod,
      ...(adminDestination && adminDestination.surface !== "legacy" ? { adminWorkspaceSso: true } : {}),
      expiresAt,
    },
    context: params.context,
  });

  const storedEvents = result.storedEvents ?? [];
  // The append just wrote this session's `auth.session.started` event, so the
  // last stored event's `recordedAt` IS the authoritative authentication
  // moment on this path -- unchanged by the projection-miss repair above.
  const recordedAt = storedEvents[storedEvents.length - 1]?.recordedAt ?? new Date().toISOString();
  const session = toSessionRowFromState(result.state, { startedAt: recordedAt, updatedAt: recordedAt });
  if (!session) {
    throw new Error("Session state was not available after session start.");
  }

  return {
    requiresAccountSelection: false,
    sessionId,
    session,
    memberships,
  };
}

async function issueSessionToken(
  services: AuthServices,
  params: Readonly<{
    sessionId: string;
    expiresAt: string;
    signIn: Readonly<{ userId: string; evidence: SignInEvidence }>;
  }>,
) {
  const sessionToken = services.auth.issueOpaqueToken("session");
  await upsertSessionToken(
    services.pool,
    {
      sessionId: params.sessionId,
      tokenHash: services.auth.hashSecret(sessionToken),
      expiresAt: params.expiresAt,
      signIn: params.signIn,
    },
    services.sessionEpochs,
  );

  return sessionToken;
}

async function issueAccountSelectionToken(
  services: AuthServices,
  params: Readonly<{
    userId: string;
    authenticationMethod: AuthMethod;
    evidence: SignInEvidence;
    adminDestination?: AdminSocialDestination;
  }>,
  client?: PgQueryable,
) {
  const tokenId = createId("cmd");
  const selectionToken = services.auth.issueOpaqueToken("acct");
  const selectionExpiresAt = createExpiryTimestamp(authSecurityLifetimesOf(services).accountSelectionTtlMs);

  const issue = async (db: PgQueryable) => {
    await requireStandingEvidence(db, params.userId, params.evidence);
    await insertAccountSelectionToken(db, {
      tokenId,
      userId: params.userId,
      authenticationMethod: params.authenticationMethod,
      tokenHash: services.auth.hashSecret(selectionToken),
      expiresAt: selectionExpiresAt,
      adminDestination: params.adminDestination,
    });
  };
  await (client ? issue(client) : withPgTransaction(services.pool, issue, { isolationLevel: "read committed" }));

  return {
    selectionToken,
    selectionExpiresAt,
  };
}

export function startInteractiveAuth(
  services: AuthServices,
  params: Readonly<{
    userId: string;
    /** What the sign-in rests on. A User's first proof ends every sign-in that began before it. */
    evidence: SignInEvidence;
    sessionId?: string;
    accountId?: string;
    authenticationMethod: AuthMethod;
    context: EventStoreContext;
    membershipsOverride?: readonly AuthSessionMembership[];
  }>,
) {
  return startInteractiveAuthForJourney(services, params);
}

// Only a verified Google Workspace callback or its consumed Auth continuation can call this.
export function startAdminWorkspaceAuth(
  services: AuthServices,
  params: Readonly<{
    userId: string;
    evidence: SignInEvidence;
    accountId?: string;
    context: EventStoreContext;
    destination: AdminSocialDestination;
  }>,
) {
  return startInteractiveAuthForJourney(services, { ...params, authenticationMethod: "google" }, params.destination);
}

async function startInteractiveAuthForJourney(
  services: AuthServices,
  params: Parameters<typeof startSessionForUser>[1] & Readonly<{ evidence: SignInEvidence }>,
  adminDestination?: AdminSocialDestination,
): Promise<InteractiveAuthResult> {
  const sessionResult = await startSessionForUser(services, params, adminDestination);

  if (sessionResult.requiresAccountSelection) {
    const selection = await issueAccountSelectionToken(services, {
      userId: params.userId,
      authenticationMethod: params.authenticationMethod,
      evidence: params.evidence,
      adminDestination,
    });

    return {
      type: "account-selection-required",
      userId: params.userId,
      selectionToken: selection.selectionToken,
      selectionExpiresAt: selection.selectionExpiresAt,
      memberships: sessionResult.memberships,
    };
  }

  const { sessionId } = sessionResult;
  let sessionToken: string;
  try {
    sessionToken = await issueSessionToken(services, {
      sessionId,
      expiresAt: sessionResult.session.expires_at,
      signIn: params,
    });
  } catch (error) {
    // Nobody holds this Session, so it must not stay listed as one of the person's own.
    if (error instanceof SignInEndedError) await revokeSession(services, { sessionId, context: params.context });
    throw error;
  }

  return {
    type: "session-started",
    userId: params.userId,
    sessionId: sessionResult.sessionId,
    sessionToken,
    session: sessionResult.session,
    memberships: sessionResult.memberships,
  };
}

/** The caller's open transaction, and the epochs that fence its Session Token write. */
export type ReservedAuthTokenTransaction = Readonly<{
  client: PgQueryable;
  epochs: AuthSessionEpochs;
}>;

/**
 * Interactive sign-in for a reserved Session id (Pending Registration). The id
 * starts at most once, through the generation-guarded start. A retry resumes
 * it only while it is this User's active, unexpired Session in the current
 * Session Generation, keeping its account, method, expiry and authentication
 * moment. Any other started Session returns null so the caller can leave its
 * link retryable. Either bearer it issues, the Session Token or the Account
 * Selection token, is written only on the caller's transaction, so neither
 * outlives a rollback of that transaction.
 */
export async function startOrResumeReservedAuth(
  services: AuthServices,
  params: Readonly<{
    userId: string;
    evidence: SignInEvidence;
    sessionId: string;
    accountId?: string;
    authenticationMethod: AuthMethod;
    context: EventStoreContext;
    membershipsOverride?: readonly AuthSessionMembership[];
  }>,
  tokens: ReservedAuthTokenTransaction,
): Promise<InteractiveAuthResult | null> {
  let sessionResult: AuthSessionStartResult;
  if (await services.sessions.getSessionState(params.sessionId)) {
    const session = await getSessionForAuth(services, params.sessionId);
    if (!session || session.user_id !== params.userId || !session.started_at) {
      return null;
    }
    sessionResult = {
      requiresAccountSelection: false,
      sessionId: session.session_id,
      session,
      memberships: await resolveSessionMemberships(services, params),
    };
  } else {
    sessionResult = await startSessionForUser(services, params);
  }

  if (sessionResult.requiresAccountSelection) {
    const selection = await issueAccountSelectionToken(
      services,
      { userId: params.userId, authenticationMethod: params.authenticationMethod, evidence: params.evidence },
      tokens.client,
    );
    return {
      type: "account-selection-required",
      userId: params.userId,
      selectionToken: selection.selectionToken,
      selectionExpiresAt: selection.selectionExpiresAt,
      memberships: sessionResult.memberships,
    };
  }

  const sessionToken = services.auth.issueOpaqueToken("session");
  await upsertSessionTokenOnClient(
    tokens.client,
    {
      sessionId: sessionResult.sessionId,
      tokenHash: services.auth.hashSecret(sessionToken),
      expiresAt: sessionResult.session.expires_at,
      signIn: params,
    },
    tokens.epochs,
  );
  return {
    type: "session-started",
    userId: params.userId,
    sessionId: sessionResult.sessionId,
    sessionToken,
    session: sessionResult.session,
    memberships: sessionResult.memberships,
  };
}

export async function revokeSession(
  services: Pick<AuthServices, "sessions">,
  params: Readonly<{
    sessionId: string;
    context: EventStoreContext;
  }>,
) {
  const result = await services.sessions.commandHandler({
    streamId: toSessionStreamId(params.sessionId),
    command: { type: "RevokeSession" },
    context: params.context,
  });

  return {
    id: params.sessionId,
    version: result.version,
    status: result.state.status,
  };
}

export async function resolveActorFromSessionId(
  services: AuthSessionActorServices,
  sessionId: string,
): Promise<ResolvedActor | null> {
  const session = await getSessionForAuth(services, sessionId);
  return session ? resolveActorForSession(services, session) : null;
}

export async function resolveAdminActorFromSessionId(services: AuthServices, sessionId: string) {
  const session = await getSessionForAuth(services, sessionId, true);
  return session ? resolveActorForSession(services, session) : null;
}

async function resolveActorForSession(
  services: Pick<AuthSessionActorServices, "identity">,
  session: SessionRow,
): Promise<ResolvedActor | null> {
  const membership = await services.identity.getActiveMembershipForUserAccount(session.user_id, session.account_id);

  if (!membership) {
    return null;
  }
  const user = await services.identity.getUser(session.user_id);
  const { permissions, withheld } = restrictPermissionsForUnverifiedEmail(
    resolveRolePermissions(membership.role_key),
    user,
  );
  // Grants never widen the unverified-email restriction: such an actor carries none.
  const capabilityAssignments = hasVerifiedEmailForCommerce(user)
    ? ((await services.identity.listGrantedAccountCapabilities?.(AUTH_BOOTSTRAP_TENANT_ID, session.account_id)) ?? [])
    : [];

  return {
    sessionId: session.session_id,
    sessionProvenance: "auth-session",
    tenantId: AUTH_BOOTSTRAP_TENANT_ID,
    userId: session.user_id,
    accountId: session.account_id,
    membershipId: membership.membership_id,
    roleKey: membership.role_key,
    permissions,
    authenticatedAt: session.started_at ?? null,
    ...(capabilityAssignments.length > 0 ? { capabilityAssignments } : {}),
    ...(withheld.length > 0 ? { withheldPermissions: withheld } : {}),
  };
}
