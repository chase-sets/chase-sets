import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import {
  EMAIL_VERIFICATION_RESTRICTED_PERMISSIONS,
  resolveRolePermissions,
  type ResolvedActor,
} from "@chase-sets/auth-context";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createActorEventStoreContext } from "@chase-sets/platform-runtime/auth";
import { module as authModule } from "../../index";
import { listAccountSelectionMemberships } from "../../features/account-selection/read-model/queries";
import { toSessionStreamId } from "../../features/sessions/domain/auth-flow";
import { buildSessionProjectionHandlers } from "../../features/sessions/read-model/projection";
import { registerAccountSelectionRoutes } from "../api-support/account-selection-routes";
import { registerGuestCheckoutRoutes } from "../api-support/guest-checkout-routes";
import { registerInvitationRoutes } from "../api-support/invitation-routes";
import { registerMagicLinkRoutes } from "../api-support/magic-link-routes";
import { registerPasskeyRoutes } from "../api-support/passkey-routes";
import { registerPasswordRoutes } from "../api-support/password-routes";
import { registerPhoneCodeRoutes } from "../api-support/phone-code-routes";
import { registerRegistrationRoutes } from "../api-support/register-routes";
import { registerSocialLoginRoutes } from "../api-support/social-login-routes";
import type { AuthApiEnv } from "../api-support/support";
import {
  buildAuthIdentityAccountProjectionHandlers,
  buildAuthIdentityMembershipProjectionHandlers,
  buildAuthIdentityUserProjectionHandlers,
  insertCreatedAuthIdentityAccountMirror,
} from "../auth-support/identity-projection";
import {
  insertAccountSelectionToken,
  insertChallenge,
  insertGuestCheckoutClaimToken,
  insertMagicLinkToken,
  insertPhoneCodeToken,
  upsertGuestCheckoutToken,
  upsertPasskeyCredential,
  upsertPasswordCredential,
} from "../auth-support/store";
import { AUTH_GUEST_CHECKOUT_USER_ID, resolveActorFromRequest, resolveAdminActorFromRequest } from "./runtime";
import { createAuthServices, resolveActorFromSessionId, startInteractiveAuth, type AuthServices } from "./services";

// Only upstream mutation/provider boundaries are controlled. Account/Membership
// projections, SQL, Auth routes, Session aggregates and tokens are real.
const { upstream, verifyRegistration, verifyAuthentication } = vi.hoisted(() => ({
  upstream: {
    createPersonalIdentity: vi.fn(),
    resolveRegistrationConsent: vi.fn(async () => ({ synthetic: true })),
    verifyPhoneContactMethod: vi.fn(async () => ({ ok: true })),
    readContactProof: vi.fn(async () => ({ proven: true, contactMethods: [] })),
    verifyEmailContactMethod: vi.fn(async () => ({ ok: true })),
    enablePasswordCredential: vi.fn(async () => ({ ok: true })),
    enableSmsCode: vi.fn(async () => ({ ok: true })),
    registerPasskeyCredential: vi.fn(async () => ({ ok: true })),
    readInvitationAcceptanceAuthority: vi.fn(),
    acceptInvitationForUser: vi.fn(),
    claimGuestAccount: vi.fn(),
    linkSocialLogin: vi.fn(async () => ({ ok: true })),
    resolveSocialLoginSubject: vi.fn(async () => ({ status: "unclaimed" })),
  },
  verifyRegistration: vi.fn(),
  verifyAuthentication: vi.fn(),
}));

vi.mock("@chase-sets/identity/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/identity/server")>()),
  createIdentityAuthRequestClient: () => upstream,
}));
vi.mock("@simplewebauthn/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@simplewebauthn/server")>()),
  verifyRegistrationResponse: verifyRegistration,
  verifyAuthenticationResponse: verifyAuthentication,
}));

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const USER = "usr_synthetic_lifecycle";
const ACCOUNT = "acc_synthetic_lifecycle";
const OTHER = "acc_synthetic_unrelated";
const MEMBERSHIP = "mbr_synthetic_lifecycle";
const EMAIL = "synthetic@chasesets.com";
const PHONE = "+15555550177";
const PASSWORD = "Synthetic-Password-123!";
const SIGN_INS = [
  "password",
  "magic link",
  "phone code",
  "passkey",
  "account selection",
  "invitation",
  "guest claim",
] as const;
const REGISTRATIONS = ["register", "magic-link", "phone-code", "passkey", "social"] as const;
const future = () => new Date(Date.now() + 60 * 60_000).toISOString();
const context = {
  tenantId: "tnt_synthetic_lifecycle" as never,
  audit: { performedByUserId: USER as never, forAccountId: ACCOUNT as never },
};

describeDb("Account lifecycle at Auth authorization boundaries", () => {
  let pool: PgTransactionalPool;
  let services: AuthServices;
  let pools: Readonly<Record<"auth", PgTransactionalPool>> | undefined;
  let providerEmail = EMAIL;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["auth"], "auth_account_lifecycle");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.auth;
  });
  beforeEach(async () => {
    vi.clearAllMocks();
    providerEmail = EMAIL;
    await resetMultiContextTestSchemas({ auth: pool });
    await bootstrapContextDatabase(authModule, pool);
    services = boot();
    await projectUser(USER, EMAIL);
    await projectAccount(ACCOUNT);
    await projectAccount(OTHER);
    await projectMembership(MEMBERSHIP, ACCOUNT);
    await projectMembership("mbr_synthetic_unrelated", OTHER);
    upstream.createPersonalIdentity.mockResolvedValue({
      userId: "usr_synthetic_created",
      accountId: "acc_synthetic_created",
      membershipId: "mbr_synthetic_created",
    });
    upstream.acceptInvitationForUser.mockResolvedValue({ membershipId: MEMBERSHIP });
    upstream.claimGuestAccount.mockResolvedValue({ membershipId: MEMBERSHIP });
    upstream.readInvitationAcceptanceAuthority.mockResolvedValue({
      accountId: ACCOUNT,
      email: EMAIL,
      roleKey: "owner",
      accepted: true,
      tokenExpired: false,
      user: {
        userId: USER,
        emailVerified: true,
        authMethods: ["password"],
        passwordCredentialId: "crd_synthetic_password",
        passkeyCredentialIds: [],
      },
    });
    verifyRegistration.mockResolvedValue({
      verified: true,
      registrationInfo: {
        credential: { id: "synthetic-credential", publicKey: new Uint8Array([1, 2, 3]), counter: 0 },
        credentialDeviceType: "multiDevice",
        credentialBackedUp: true,
      },
    });
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  it("selection removes only the inactive Account and reactivation restores its display and role", async () => {
    const initial = await listAccountSelectionMemberships(pool, USER);
    expect(initial).toHaveLength(2);
    const choice = initial.find((item) => item.accountId === ACCOUNT);
    expect(choice).toMatchObject({ accountId: ACCOUNT, accountName: ACCOUNT, roleLabel: expect.any(String) });
    for (const status of ["suspended", "active", "closed"] as const) {
      await lifecycle(status);
      for (const current of [services, boot()]) {
        const app = buildApp(current);
        const token = await selectionToken();
        const response = await app.request("/account-selection/resolve", post({ selectionToken: token }));
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.memberships).toEqual(
          expect.arrayContaining([{ ...initial.find((item) => item.accountId === OTHER) }]),
        );
        if (status === "active") expect(body.memberships).toContainEqual(choice);
        else expect(body.memberships).toHaveLength(1);
        const before = await writeCounts();
        const complete = await app.request(
          "/account-selection/complete",
          post({ selectionToken: token, accountId: ACCOUNT }),
        );
        if (status === "active") {
          expect(complete.status).toBe(200);
          expect(await complete.json()).toMatchObject({ type: "session-started", session: { account_id: ACCOUNT } });
        } else {
          expect(complete.ok).toBe(false);
          expect(await writeCounts()).toEqual(before);
        }
      }
    }
  });

  it("default start chooses the remaining active Account and new starts resume after reactivation", async () => {
    await lifecycle("suspended");
    const result = await startInteractiveAuth(services, {
      evidence: { since: null },
      userId: USER,
      authenticationMethod: "password",
      context,
    });
    expect(result).toMatchObject({ type: "session-started", session: { account_id: OTHER } });
    await lifecycle("active");
    expect(await start(ACCOUNT)).toMatchObject({ type: "session-started", session: { account_id: ACCOUNT } });
  });

  it.each(["suspended", "closed", "missing"] as const)(
    "default, explicit and override starts deny %s authority before Session/token writes",
    async (status) => {
      const memberships = await services.identity.listActiveMembershipsForUser(USER);
      await setAccountStatus(status);
      const before = await writeCounts();
      await expect(
        startInteractiveAuth(services, {
          evidence: { since: null },
          userId: USER,
          accountId: ACCOUNT,
          authenticationMethod: "password",
          context,
        }),
      ).rejects.toThrow("Selected account is not available");
      await expect(
        startInteractiveAuth(services, {
          evidence: { since: null },
          userId: USER,
          accountId: ACCOUNT,
          authenticationMethod: "password",
          context,
          membershipsOverride: memberships,
        }),
      ).rejects.toThrow("Selected account is not available");
      await pool.query("DELETE FROM auth_identity_user_memberships WHERE account_id = $1", [OTHER]);
      await expect(
        startInteractiveAuth(services, {
          evidence: { since: null },
          userId: USER,
          authenticationMethod: "password",
          context,
        }),
      ).rejects.toThrow("no active memberships");
      await expect(
        startInteractiveAuth(services, {
          evidence: { since: null },
          userId: USER,
          authenticationMethod: "password",
          context,
          membershipsOverride: memberships.filter((membership) => membership.accountId === ACCOUNT),
        }),
      ).rejects.toThrow("no active memberships");
      expect(await writeCounts()).toEqual(before);
      expect(
        (await pool.query("SELECT status FROM auth_identity_memberships WHERE membership_id = $1", [MEMBERSHIP])).rows,
      ).toEqual([{ status: "active" }]);
    },
  );

  it.each([
    ["primary", true],
    ["primary", false],
    ["fallback", true],
    ["fallback", false],
  ] as const)(
    "Session and linked actors use Account authority on %s membership / projection hit=%s",
    async (table, hit) => {
      const session = await start(ACCOUNT);
      const unrelated = await start(OTHER);
      if (hit) await projectSession(session.sessionId);
      if (table === "fallback") await pool.query("DELETE FROM auth_identity_user_memberships");
      expect(await services.sessions.getSession(session.sessionId)).toEqual(hit ? expect.any(Object) : null);
      for (const status of ["active", "suspended", "active", "closed", "missing"] as const) {
        await setAccountStatus(status);
        for (const current of [services, boot()]) {
          const actor = await resolveActorFromSessionId(current, session.sessionId);
          const cookieActor = await resolveActorFromRequest(
            current,
            new Request("https://synthetic.test/session", {
              headers: { cookie: `chase_sets_session=${session.sessionToken}` },
            }),
          );
          const linkedActor = await linked(current, ACCOUNT);
          if (status === "active") {
            expect(actor).toMatchObject({
              userId: USER,
              accountId: ACCOUNT,
              membershipId: MEMBERSHIP,
              roleKey: "owner",
            });
            expect(actor?.permissions).not.toContain("support.evidence.any-case");
            expect(cookieActor).toEqual(actor);
            expect(linkedActor).toMatchObject({
              accountId: ACCOUNT,
              membershipId: MEMBERSHIP,
              roleKey: "owner",
              // This User has not verified their email, and an agent reaches no further than its person.
              agentGrant: {
                rolePermissions: resolveRolePermissions("owner").filter(
                  (permission) =>
                    !(EMAIL_VERIFICATION_RESTRICTED_PERMISSIONS as readonly string[]).includes(permission),
                ),
              },
            });
            expect(linkedActor?.permissions).toEqual(["inventory.view"]);
            expect(linkedActor?.permissions).not.toContain("catalog.view");
            expect(linkedActor?.permissions).not.toContain("payouts.request");
          } else {
            expect(actor).toBeNull();
            expect(cookieActor).toBeNull();
            expect(linkedActor).toBeNull();
          }
          expect(await resolveActorFromSessionId(current, unrelated.sessionId)).toMatchObject({ accountId: OTHER });
          expect(await linked(current, OTHER)).toMatchObject({ accountId: OTHER });
          expect((await current.sessions.readAuthenticatedSession(session.sessionId))?.state.status).toBe("active");
          expect(
            (await pool.query("SELECT status FROM auth_identity_memberships WHERE membership_id = $1", [MEMBERSHIP]))
              .rows,
          ).toEqual([{ status: "active" }]);
        }
      }
    },
  );

  it("role changes and Membership revocation remain independent after Account reactivation", async () => {
    const session = await start(ACCOUNT);
    await lifecycle("suspended");
    await projectMembershipEvent("identity.membership.role-changed", { roleKey: "viewer" });
    await lifecycle("active");
    expect(await resolveActorFromSessionId(boot(), session.sessionId)).toMatchObject({ roleKey: "viewer" });
    await projectMembershipEvent("identity.membership.revoked", {});
    await lifecycle("suspended");
    await lifecycle("active");
    expect(await resolveActorFromSessionId(boot(), session.sessionId)).toBeNull();
    expect(await linked(boot(), ACCOUNT)).toBeNull();
  });

  it.each(["RevokeSession", "ExpireSession"] as const)(
    "reactivation never revives %s behind an active projection",
    async (type) => {
      const session = await start(ACCOUNT);
      await projectSession(session.sessionId);
      await lifecycle("suspended");
      await services.sessions.commandHandler({
        streamId: toSessionStreamId(session.sessionId),
        command: { type },
        context,
      });
      await lifecycle("active");
      expect((await services.sessions.getSession(session.sessionId))?.status).toBe("active");
      for (const current of [services, boot()])
        expect(await resolveActorFromSessionId(current, session.sessionId)).toBeNull();
    },
  );

  it.each([
    [500, "auth.session.revoked"],
    [501, "auth.session.revoked"],
    [500, "auth.session.expired"],
    [501, "auth.session.expired"],
  ] as const)("reactivation cannot hide a terminal Session event at position %s (%s)", async (position, eventType) => {
    const session = await start(ACCOUNT);
    await projectSession(session.sessionId);
    await lifecycle("suspended");
    // Persist a complete synthetic stream, not a readStream double. Alternating
    // account switches keep the entire pre-terminal history independently valid.
    await services.eventStore.appendToStream({
      streamId: toSessionStreamId(session.sessionId),
      expectedVersion: 1,
      context,
      events: [
        ...Array.from({ length: position - 2 }, (_, index) => ({
          eventType: "auth.session.account-switched",
          payload: { accountId: index % 2 === 0 ? OTHER : ACCOUNT },
        })),
        { eventType, payload: {} },
      ],
    });
    await lifecycle("active");
    expect(
      (
        await pool.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM event_store_events WHERE stream_id = $1",
          [toSessionStreamId(session.sessionId)],
        )
      ).rows[0]?.count,
    ).toBe(position);
    expect((await services.sessions.getSession(session.sessionId))?.status).toBe("active");
    for (const current of [services, boot()])
      expect(await resolveActorFromSessionId(current, session.sessionId)).toBeNull();
  });

  it("reactivation cannot revive an elapsed authoritative Session expiry", async () => {
    const sessionId = "ses_synthetic_elapsed";
    await services.sessions.commandHandler({
      streamId: toSessionStreamId(sessionId),
      context,
      command: {
        type: "StartSession",
        sessionId: sessionId as never,
        userId: USER as never,
        accountId: ACCOUNT as never,
        availableAccountIds: [ACCOUNT],
        authenticationMethod: "password",
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      },
    });
    await projectSession(sessionId);
    await pool.query("UPDATE identity_sessions SET expires_at = $2 WHERE session_id = $1", [sessionId, future()]);
    await lifecycle("suspended");
    await lifecycle("active");
    for (const current of [services, boot()]) expect(await resolveActorFromSessionId(current, sessionId)).toBeNull();
  });

  it.each(["invitation", "guest claim", "admin social"] as const)(
    "%s composed override obeys active, suspended, closed and missing Account facts",
    async (journey) => {
      if (journey === "admin social")
        await projectMembershipEvent("identity.membership.role-changed", { roleKey: "platform-admin" });
      for (const status of ["active", "suspended", "closed", "missing"] as const) {
        await setAccountStatus(status);
        const before = await writeCounts();
        const response = await overrideRequest(journey);
        const after = await writeCounts();
        if (status === "active") {
          expect(response.status).toBe(journey === "admin social" ? 302 : 200);
          expect(after.sessions).toBe(before.sessions + 1);
          expect(after.tokens).toBe(before.tokens + 1);
        } else {
          expect(after).toEqual(before);
          expect(response.headers.getSetCookie().join(";")).not.toContain("chase_sets_session=");
        }
      }
    },
  );

  it.each(REGISTRATIONS)(
    "%s registration exposes its created Account before the first Session without a worker",
    async (journey) => {
      const app = buildApp(services);
      const email = "created@synthetic.test";
      const accountId = "acc_synthetic_created";
      expect(
        (await pool.query("SELECT account_id FROM auth_identity_accounts WHERE account_id = $1", [accountId])).rows,
      ).toEqual([]);
      const response = await register(app, journey, email);
      if (journey === "social") {
        expect(response.status).toBe(302);
        expect(response.headers.get("Location")).toBe("/account");
        expect(response.headers.getSetCookie().join(";")).toContain("chase_sets_session=");
      } else {
        expect(response.status).toBe(journey === "register" || journey === "passkey" ? 201 : 200);
        const body = await response.json();
        expect(body.authResult ?? body).toMatchObject({ type: "session-started", session: { account_id: accountId } });
      }
      expect(upstream.createPersonalIdentity).toHaveBeenCalledTimes(1);
      expect(
        (await pool.query("SELECT status FROM auth_identity_accounts WHERE account_id = $1", [accountId])).rows,
      ).toEqual([{ status: "active" }]);
      expect(await writeCounts()).toMatchObject({ sessions: 1, tokens: 1 });
    },
  );

  it.each(
    REGISTRATIONS.flatMap((journey) => (["guest", "signed-in person"] as const).map((who) => [journey, who] as const)),
  )("%s registration in the browser of a %s makes a new person and adds nothing to that one", async (journey, who) => {
    let cookie = "chase_sets_guest_checkout=synthetic-guest";
    if (who === "guest") {
      await upsertGuestCheckoutToken(pool, {
        tokenId: "gct_synthetic",
        accountId: ACCOUNT,
        contactEmail: null,
        contactName: null,
        tokenHash: services.auth.hashSecret("synthetic-guest"),
        expiresAt: future(),
      });
    } else {
      const { sessionId, sessionToken } = await start(ACCOUNT);
      await projectSession(sessionId);
      cookie = `chase_sets_session=${sessionToken}`;
    }
    const browser = () =>
      resolveActorFromRequest(services, new Request("https://synthetic.test/register", { headers: { cookie } }));
    const actor = await browser();
    expect(actor).toMatchObject({ userId: who === "guest" ? AUTH_GUEST_CHECKOUT_USER_ID : USER, accountId: ACCOUNT });
    const before = await writeCounts();

    const response = await register(buildApp(services, actor), journey, "created@synthetic.test");

    expect(response.status).toBeLessThan(400);
    expect(upstream.createPersonalIdentity).toHaveBeenCalledTimes(1);
    const started = await pool.query<{ payload: { userId: string; accountId: string } }>(
      "SELECT payload FROM event_store_events WHERE event_type = 'auth.session.started' ORDER BY global_position DESC LIMIT 1",
    );
    expect(started.rows[0]?.payload).toMatchObject({
      userId: "usr_synthetic_created",
      accountId: "acc_synthetic_created",
    });
    expect(await writeCounts()).toMatchObject({ sessions: before.sessions + 1, tokens: before.tokens + 1 });
    const added = [
      upstream.enablePasswordCredential,
      upstream.registerPasskeyCredential,
      upstream.verifyEmailContactMethod,
      upstream.linkSocialLogin,
    ].flatMap((write) => write.mock.calls as unknown as [{ userId: string }][]);
    for (const [{ userId }] of added) expect(userId).toBe("usr_synthetic_created");
    const passkeys = await pool.query("SELECT user_id FROM identity_passkey_credentials");
    expect(passkeys.rows).toEqual(journey === "passkey" ? [{ user_id: "usr_synthetic_created" }] : []);
    expect(upstream.claimGuestAccount).not.toHaveBeenCalled();
    expect(await browser()).toMatchObject({ userId: actor!.userId, accountId: ACCOUNT });
  });

  it.each(["suspended", "closed"] as const)(
    "created-Account mirror cannot overwrite an already projected %s Account",
    async (status) => {
      await lifecycle(status);
      await insertCreatedAuthIdentityAccountMirror(pool, { accountId: ACCOUNT, displayName: "Must not replace" });
      expect(
        (await pool.query("SELECT status, display_name FROM auth_identity_accounts WHERE account_id = $1", [ACCOUNT]))
          .rows,
      ).toEqual([{ status, display_name: ACCOUNT }]);
      await expect(start(ACCOUNT)).rejects.toThrow("not available");
    },
  );

  it.each(SIGN_INS)("%s refuses a suspended User before any write and works again once reactivated", async (way) => {
    await prepareSignIns();
    await userStatus("suspended");
    const before = await writeCounts();

    const refused = await signIn(way);

    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({
      error: { code: "user_unavailable", message: "This user cannot sign in right now." },
    });
    expect(await writeCounts()).toMatchObject({ sessions: before.sessions, tokens: before.tokens });
    for (const write of [
      upstream.verifyEmailContactMethod,
      upstream.enablePasswordCredential,
      upstream.enableSmsCode,
      upstream.registerPasskeyCredential,
      upstream.acceptInvitationForUser,
      upstream.claimGuestAccount,
    ])
      expect(write).not.toHaveBeenCalled();

    await userStatus("active");
    expect((await signIn(way)).status).toBe(200);
  });

  it.each(SIGN_INS)("%s signs nobody in while its method is switched off", async (way) => {
    const methods: Readonly<Record<(typeof SIGN_INS)[number], string>> = {
      password: "password",
      "magic link": "magic-link",
      "phone code": "sms-code",
      passkey: "passkey",
      "account selection": "password",
      invitation: "password",
      "guest claim": "magic-link",
    };
    await prepareSignIns();
    const before = await writeCounts();
    upstream.readContactProof.mockResolvedValue({
      proven: true,
      contactMethods: [],
      switchedOffAuthMethods: [methods[way]],
    } as never);

    try {
      expect((await signIn(way)).status).toBe(way === "invitation" ? 403 : 401);
      upstream.readContactProof.mockRejectedValue(new Error("synthetic Identity outage"));
      expect((await signIn(way)).status).toBeGreaterThanOrEqual(500);
      expect(await writeCounts()).toMatchObject({ sessions: before.sessions, tokens: before.tokens });
      for (const write of [
        upstream.verifyEmailContactMethod,
        upstream.verifyPhoneContactMethod,
        upstream.enablePasswordCredential,
        upstream.enableSmsCode,
        upstream.registerPasskeyCredential,
        upstream.acceptInvitationForUser,
        upstream.claimGuestAccount,
      ])
        expect(write).not.toHaveBeenCalled();
    } finally {
      upstream.readContactProof.mockResolvedValue({ proven: true, contactMethods: [] });
    }
    expect((await signIn(way)).status).toBe(200);
  });

  it("answers a wrong password and a link request alike for a suspended, an active and an unknown email", async () => {
    await prepareSignIns();
    const answers = [];
    for (const [status, email] of [
      ["active", EMAIL],
      ["suspended", EMAIL],
      ["suspended", "nobody@synthetic.test"],
    ] as const) {
      await userStatus(status);
      const app = buildApp(services);
      const wrong = await app.request("/password-sign-in", fromNewAddress({ email, password: "wrong" }));
      const link = await app.request("/magic-link/request", fromNewAddress({ email }));
      answers.push([wrong.status, await wrong.json(), link.status, Object.keys(await link.json())]);
    }
    expect(answers[0]![0]).toBe(401);
    expect(answers[0]![2]).toBe(200);
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  });

  it("neither a Session nor a linked platform acts for a suspended User until it is reactivated", async () => {
    const { sessionId, sessionToken } = await start(ACCOUNT);
    const memberships = await services.identity.listActiveMembershipsForUser(USER);
    const actors = async (current: AuthServices) => {
      const request = new Request("https://synthetic.test/session", {
        headers: { cookie: `chase_sets_session=${sessionToken}` },
      });
      return Promise.all([
        resolveActorFromSessionId(current, sessionId),
        resolveActorFromRequest(current, request),
        resolveAdminActorFromRequest(current, request),
        linked(current, ACCOUNT),
      ]);
    };
    const acting = [1, 2, 3, 4].map(() => expect.objectContaining({ userId: USER, accountId: ACCOUNT }));
    expect(await actors(services)).toEqual(acting);
    await userStatus("suspended");
    for (const current of [services, boot()]) {
      expect(await actors(current)).toEqual([null, null, null, null]);
      await expect(
        startInteractiveAuth(current, {
          evidence: { since: null },
          userId: USER,
          accountId: ACCOUNT,
          authenticationMethod: "password",
          context,
          membershipsOverride: memberships,
        }),
      ).rejects.toThrow("User is not active.");
    }
    await userStatus("active");
    expect(await actors(services)).toEqual(acting);
    // A person just made may not be in Auth's copy yet.
    await pool.query("DELETE FROM auth_identity_users WHERE user_id = $1", [USER]);
    expect(await actors(services)).toEqual(acting);
  });

  let address = 0;
  /** Each request comes from its own synthetic address, so the sign-in limits stay out of the way. */
  function fromNewAddress(body: unknown) {
    address += 1;
    const init = post(body);
    return { ...init, headers: { ...init.headers, "x-forwarded-for": `198.51.100.${address}` } };
  }
  async function userStatus(status: "active" | "suspended") {
    const type = `identity.user.${status === "active" ? "reactivated" : status}`;
    await buildAuthIdentityUserProjectionHandlers(pool)[type]!(
      buildTransportEvent(type, {}, { streamId: `identity.user-${USER}` }),
    );
  }
  /** Somebody who already has a password accepts an invitation, as one new attempt. */
  async function acceptInvitation(app: Hono<AuthApiEnv>, invitationId: string, password: string) {
    await upsertPasswordCredential(pool, {
      credentialId: "crd_synthetic_password",
      userId: USER,
      secretHash: await services.auth.hashPassword(password),
    });
    const attemptId = randomUUID();
    const init = fromNewAddress({ attemptId, invitationId, token: "synthetic-invite", password });
    return app.request("/invitations/accept", {
      ...init,
      headers: { ...init.headers, "Idempotency-Key": attemptId },
    });
  }
  async function prepareSignIns() {
    await buildAuthIdentityUserProjectionHandlers(pool)["identity.user.contact-method-added"]!(
      buildTransportEvent(
        "identity.user.contact-method-added",
        { contactMethodId: "ctm_synthetic_phone", contactMethodType: "phone", value: PHONE },
        { streamId: `identity.user-${USER}` },
      ),
    );
    await upsertPasswordCredential(pool, {
      credentialId: "crd_synthetic_password",
      userId: USER,
      secretHash: await services.auth.hashPassword(PASSWORD),
    });
    await upsertPasskeyCredential(pool, {
      credentialId: "crd_synthetic_passkey",
      userId: USER,
      externalCredentialId: "synthetic-credential",
      label: "Synthetic",
      publicKey: "AQID",
      signCount: 0,
      credentialDeviceType: "multiDevice",
      credentialBackedUp: true,
    });
    verifyAuthentication.mockResolvedValue({
      verified: true,
      authenticationInfo: {
        credentialID: "synthetic-credential",
        newCounter: 1,
        credentialDeviceType: "multiDevice",
        credentialBackedUp: true,
      },
    });
  }
  async function signIn(way: (typeof SIGN_INS)[number]) {
    const app = buildApp(services);
    const id = `cmd_synthetic_sign_in_${address}`;
    const tokenHash = services.auth.hashSecret(id);
    const accountId = ACCOUNT;
    switch (way) {
      case "password":
        return app.request("/password-sign-in", fromNewAddress({ email: EMAIL, password: PASSWORD, accountId }));
      case "magic link":
        await insertMagicLinkToken(pool, {
          tokenId: id,
          userId: USER,
          email: EMAIL,
          tokenHash,
          deliveryToken: id,
          expiresAt: future(),
        });
        return app.request("/magic-link/consume", fromNewAddress({ token: id, accountId }));
      case "phone code":
        await insertPhoneCodeToken(pool, {
          tokenId: id,
          userId: USER,
          phone: PHONE,
          codeHash: services.auth.hashSecret(`${PHONE}:123456`),
          deliveryCode: "123456",
          expiresAt: future(),
        });
        return app.request(
          "/phone-code/consume",
          fromNewAddress({ tokenId: id, phone: PHONE, code: "123456", accountId }),
        );
      case "passkey":
        await insertChallenge(pool, {
          challengeId: id,
          purpose: "passkey-sign-in",
          email: EMAIL,
          userId: USER,
          challengeValue: id,
          expiresAt: future(),
        });
        return app.request(
          "/passkeys/sign-in",
          fromNewAddress({
            challengeId: id,
            challenge: id,
            externalCredentialId: "synthetic-credential",
            webauthnResponse: { id: "synthetic-credential" },
            accountId,
          }),
        );
      case "account selection":
        return app.request(
          "/account-selection/complete",
          fromNewAddress({ selectionToken: await selectionToken(), accountId }),
        );
      case "invitation":
        return acceptInvitation(app, "ivt_synthetic_user_status", PASSWORD);
      case "guest claim":
        await insertGuestCheckoutClaimToken(pool, {
          tokenId: id,
          accountId: ACCOUNT,
          paymentId: "pay_synthetic",
          email: EMAIL,
          displayName: "Synthetic",
          tokenHash,
          continuationHash: tokenHash,
          expiresAt: future(),
        });
        return app.request(
          "/guest-checkout/claim-with-continuation",
          fromNewAddress({ paymentId: "pay_synthetic", continuation: id }),
        );
    }
  }

  async function register(app: Hono<AuthApiEnv>, journey: (typeof REGISTRATIONS)[number], email: string) {
    if (journey === "register") {
      return app.request(
        "/register",
        post({ email, displayName: "Synthetic Created", password: "Synthetic-Password-123!" }),
      );
    } else if (journey === "magic-link") {
      await insertMagicLinkToken(pool, {
        tokenId: "cmd_synthetic_magic",
        userId: null,
        email,
        tokenHash: services.auth.hashSecret("synthetic-magic"),
        deliveryToken: "synthetic-magic",
        expiresAt: future(),
      });
      return app.request("/magic-link/consume", post({ token: "synthetic-magic" }));
    } else if (journey === "phone-code") {
      await insertPhoneCodeToken(pool, {
        tokenId: "cmd_synthetic_phone",
        userId: null,
        phone: "+15555550123",
        codeHash: services.auth.hashSecret("+15555550123:123456"),
        deliveryCode: "123456",
        expiresAt: future(),
      });
      return app.request(
        "/phone-code/consume",
        post({ tokenId: "cmd_synthetic_phone", phone: "+15555550123", code: "123456" }),
      );
    } else if (journey === "social") {
      providerEmail = email;
      const started = await app.request("/social/google/start?journey=registration&returnTo=/account");
      const state = new URL(started.headers.get("Location")!).searchParams.get("state")!;
      return app.request(`/social/google/callback?state=${encodeURIComponent(state)}&code=synthetic-code`);
    } else {
      await insertChallenge(pool, {
        challengeId: "cmd_synthetic_passkey",
        purpose: "passkey-register",
        email,
        userId: null,
        challengeValue: "synthetic-challenge",
        expiresAt: future(),
      });
      return app.request(
        "/passkeys/register",
        post({
          challengeId: "cmd_synthetic_passkey",
          challenge: "synthetic-challenge",
          externalCredentialId: "synthetic-credential",
          webauthnResponse: {
            id: "synthetic-credential",
            rawId: "synthetic-credential",
            type: "public-key",
            response: { clientDataJSON: "e30", attestationObject: "synthetic" },
            clientExtensionResults: {},
          },
        }),
      );
    }
  }
  function boot() {
    return createAuthServices(pool, {
      pendingRegistrationLocks: pool,
      registrationAdmission: { mode: "open", disposableEmailMode: "enforce", disposableEmailDomains: [] },
      adminGoogleWorkspaceSso: { allowedHostedDomains: ["chasesets.com"] },
      socialLoginProviders: [
        {
          providerName: "google",
          createAuthorizationUrl: ({ state }) =>
            `https://synthetic-provider.test/auth?state=${encodeURIComponent(state)}`,
          exchangeCallback: async () => ({
            providerName: "google",
            providerSubject: "synthetic-subject",
            email: providerEmail,
            emailVerified: true,
            hostedDomain: "chasesets.com",
            displayName: "Synthetic",
          }),
        },
      ],
    });
  }
  function buildApp(current: AuthServices, actor: ResolvedActor | null = null) {
    const app = new Hono<AuthApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", actor);
      c.set("context", actor ? createActorEventStoreContext(actor) : context);
      await next();
    });
    for (const register of [
      registerAccountSelectionRoutes,
      registerInvitationRoutes,
      registerGuestCheckoutRoutes,
      registerPasswordRoutes,
      registerRegistrationRoutes,
      registerMagicLinkRoutes,
      registerPhoneCodeRoutes,
      registerPasskeyRoutes,
      registerSocialLoginRoutes,
    ]) {
      register(app, current);
    }
    return app;
  }
  async function projectAccount(accountId: string) {
    await buildAuthIdentityAccountProjectionHandlers(pool)["identity.account.created"]!(
      buildTransportEvent(
        "identity.account.created",
        { accountId, name: accountId, displayName: accountId, accountType: "personal" },
        { streamId: `identity.account-${accountId}` },
      ),
    );
  }
  async function lifecycle(status: "active" | "suspended" | "closed") {
    const type = `identity.account.${status === "active" ? "reactivated" : status}`;
    await buildAuthIdentityAccountProjectionHandlers(pool)[type]!(
      buildTransportEvent(
        type,
        {
          enforcement: {
            version: 1,
            enforcementActionId: "enf_synthetic_lifecycle",
            reason: "operator-other",
            reference: null,
          },
        },
        { streamId: `identity.account-${ACCOUNT}` },
      ),
    );
  }
  async function setAccountStatus(status: "active" | "suspended" | "closed" | "missing") {
    if (status === "missing") await pool.query("DELETE FROM auth_identity_accounts WHERE account_id = $1", [ACCOUNT]);
    else await lifecycle(status);
  }
  async function projectUser(userId: string, email: string) {
    await buildAuthIdentityUserProjectionHandlers(pool)["identity.user.created"]!(
      buildTransportEvent(
        "identity.user.created",
        { userId, displayName: "Synthetic", givenName: "", familyName: "", primaryEmail: email },
        { streamId: `identity.user-${userId}` },
      ),
    );
  }
  async function projectMembership(membershipId: string, accountId: string) {
    await buildAuthIdentityMembershipProjectionHandlers(pool)["identity.membership.granted"]!(
      buildTransportEvent(
        "identity.membership.granted",
        { membershipId, accountId, userId: USER, roleKey: "owner" },
        { streamId: `identity.membership-${membershipId}` },
      ),
    );
  }
  async function projectMembershipEvent(type: string, data: Record<string, string>) {
    await buildAuthIdentityMembershipProjectionHandlers(pool)[type]!(
      buildTransportEvent(type, data, { streamId: `identity.membership-${MEMBERSHIP}` }),
    );
  }
  async function start(accountId: string) {
    const result = await startInteractiveAuth(services, {
      evidence: { since: null },
      userId: USER,
      accountId,
      authenticationMethod: "password",
      context,
    });
    if (result.type !== "session-started") throw new Error("Synthetic fixture must start a Session");
    return result;
  }
  async function projectSession(sessionId: string) {
    const events = await services.eventStore.readStream({ streamId: toSessionStreamId(sessionId) });
    for (const event of events) {
      const transport = toTransportEvent(event);
      await buildSessionProjectionHandlers(pool)[transport.type]!(transport);
    }
  }
  async function linked(current: AuthServices, accountId: string) {
    return resolveActorFromRequest(
      current,
      new Request("https://synthetic.test/session", {
        headers: { authorization: "Bearer ucp_at_synthetic_lifecycle" },
      }),
      {
        linkedPlatformAuthorizations: {
          resolveAccessToken: async () => ({
            authorization_id: "lpa_synthetic_lifecycle",
            platform_profile_url: "https://agent.example/.well-known/ucp",
            user_id: USER,
            account_id: accountId,
            scopes: ["catalog:read", "inventory:read"],
          }),
        },
      },
    );
  }
  async function selectionToken() {
    const token = services.auth.issueOpaqueToken("acct");
    await insertAccountSelectionToken(pool, {
      tokenId: token,
      userId: USER,
      authenticationMethod: "password",
      tokenHash: services.auth.hashSecret(token),
      expiresAt: future(),
    });
    return token;
  }
  async function writeCounts() {
    const result = await pool.query<{ sessions: number; tokens: number; selections: number }>(
      `SELECT (SELECT count(*)::int FROM event_store_events WHERE event_type = 'auth.session.started') AS sessions,
              (SELECT count(*)::int FROM identity_session_tokens) AS tokens,
              (SELECT count(*)::int FROM identity_account_selection_tokens) AS selections`,
    );
    return result.rows[0]!;
  }
  async function overrideRequest(journey: "invitation" | "guest claim" | "admin social") {
    const app = buildApp(services);
    if (journey === "invitation") {
      return acceptInvitation(app, "ivt_synthetic_lifecycle", PASSWORD);
    }
    if (journey === "guest claim") {
      const continuation = services.auth.issueOpaqueToken("claim");
      await insertGuestCheckoutClaimToken(pool, {
        tokenId: continuation,
        accountId: ACCOUNT,
        paymentId: "pay_synthetic",
        email: EMAIL,
        displayName: "Synthetic",
        tokenHash: services.auth.hashSecret(continuation),
        continuationHash: services.auth.hashSecret(continuation),
        expiresAt: future(),
      });
      return app.request("/guest-checkout/claim-with-continuation", post({ paymentId: "pay_synthetic", continuation }));
    }
    const response = await app.request("/social/google/start?journey=admin&returnTo=/support/platform-feedback");
    const state = new URL(response.headers.get("Location")!).searchParams.get("state");
    return app.request(`/social/google/callback?state=${encodeURIComponent(state!)}&code=synthetic-code`);
  }
});

function post(body: unknown) {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}
