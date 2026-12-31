import { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_SESSION_COOKIE_NAME } from "@chase-sets/auth-context";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestSnapshots,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { createPgPool, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as authModule } from "../../../index";
import { buildAuthApi } from "../../../api";
import { module as identityModule } from "../../../../identity/index";
import { buildIdentityApi, type IdentityApiEnv } from "../../../../identity/api";
import { createIdentityBootstrapContext } from "../../../../identity/support/runtime-support/bootstrap-context";
import { createIdentityServices } from "../../../../identity/support/runtime-support/services";
import { DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY } from "../../../../identity/features/account-capabilities/api/authority";
import type { AuthApiEnv } from "../../../support/api-support/support";
import {
  buildAuthIdentityAccountProjectionHandlers,
  buildAuthIdentityInvitationProjectionHandlers,
  buildAuthIdentityMembershipProjectionHandlers,
  buildAuthIdentityUserProjectionHandlers,
  createAuthBootstrapContext,
} from "../../../support/auth-support/identity-projection";
import {
  insertAccountSelectionToken,
  insertChallenge,
  insertGuestCheckoutClaimToken,
  upsertPasskeyCredential,
} from "../../../support/auth-support/store";
import { resolveActorFromRequest } from "../../../support/runtime-support/runtime";
import { createAuthServices, type AuthServices } from "../../../support/runtime-support/services";

const { verifyAuthenticationResponse } = vi.hoisted(() => ({ verifyAuthenticationResponse: vi.fn() }));
vi.mock("@simplewebauthn/server", () => ({ verifyAuthenticationResponse, verifyRegistrationResponse: vi.fn() }));
vi.mock("../../invitation-acceptance/api/rollout", () => ({
  invitationAttemptRollout: { active: true, requireAttempt: false },
}));

/**
 * A person proves an email or phone that somebody else set a User up with, over
 * the real Auth and Identity APIs and databases. Identity answers through a
 * stubbed fetch, and Auth's copies of Identity follow it by its own handlers.
 */
const base = process.env.TEST_DATABASE_URL;
if (!base && process.env.CI) throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");

const EARLIER = "Earlier synthetic password 1";
const CHOSEN = "Chosen synthetic password 2";
const AGENT_TOKEN = "ucp_at_synthetic_earlier";

/** What these journeys read from an answer; an answer without a body reads as null. */
type AnswerBody = Readonly<{
  userId: string;
  accountId: string;
  sessionToken?: string;
  tokenId: string;
  permissions: readonly string[];
  firstProof?: boolean;
  session: Readonly<{ account_id: string }>;
}>;
type Answer = Readonly<{ status: number; body: AnswerBody; location: string | null; session: string | null }>;

(base ? describe : describe.skip)("the first contact method a person proves", () => {
  let snapshots: MultiContextTestSnapshots<"identity" | "auth"> | undefined;
  let pools: Readonly<Record<"identity" | "auth", PgTransactionalPool>>;
  let locks: PgTransactionalPool;
  let auth: AuthServices;
  let identity: ReturnType<typeof createIdentityServices>;
  let app: Hono<AuthApiEnv>;
  let failIdentity: RegExp | null;
  /** Holds Auth's copies of Identity back, as a projection that has not caught up does. */
  let lagging: boolean;
  /** Lets another request run to its end right after the first Auth query or Identity call that matches. */
  let overtake: Readonly<{ after: RegExp; by: () => Promise<unknown> }> | null;
  let provider: Readonly<{ providerSubject: string; email: string; emailVerified: boolean }>;
  let address = 0;
  let person = 0;
  // Requests are limited by address, so every test has a person of its own.
  let EMAIL: string;
  let PHONE: string;

  beforeAll(async () => {
    snapshots = await createMultiContextTestSnapshots(base!, "auth_first_proof", {
      identity: (pool) => bootstrapContextDatabase(identityModule, pool),
      auth: (pool) => bootstrapContextDatabase(authModule, pool),
    });
  });
  beforeEach(async () => {
    pools = await snapshots!.restore();
    locks = createPgPool(snapshots!.databaseUrls.auth, { max: 2 });
    failIdentity = null;
    lagging = false;
    overtake = null;
    person += 1;
    EMAIL = `person-${person}@example.test`;
    PHONE = `+155555501${String(person).padStart(2, "0")}`;
    identity = createIdentityServices(pools.identity, {
      capabilityAdministrationAuthority: DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY,
    });
    const identityApp = new Hono<IdentityApiEnv>();
    identityApp.use("*", async (c, next) => {
      c.set("context", createIdentityBootstrapContext());
      await next();
    });
    identityApp.route("/api/identity", buildIdentityApi(identity));
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (failIdentity?.test(String(input))) return new Response("{}", { status: 503 });
      const response = await identityApp.request(String(input), init);
      await sync();
      await overtaken(String(input));
      return response;
    });
    const pool: PgTransactionalPool = {
      connect: () => pools.auth.connect(),
      query: async <Row>(text: string, values?: readonly unknown[]) => {
        const result = await pools.auth.query<Row>(text, values);
        await overtaken(text);
        return result;
      },
    };
    auth = createAuthServices(pool, {
      pendingRegistrationLocks: locks,
      registrationAdmission: { mode: "open", disposableEmailMode: "enforce", disposableEmailDomains: [] },
      socialLoginProviders: [
        {
          providerName: "google",
          createAuthorizationUrl: ({ state }) => `https://provider.test/?state=${state}`,
          exchangeCallback: async () => ({ providerName: "google" as const, displayName: null, ...provider }),
        },
      ],
    });
    app = new Hono<AuthApiEnv>();
    app.onError((error, c) => {
      if (!failIdentity) console.error(error);
      return c.text("failed", 500);
    });
    app.use("*", async (c, next) => {
      c.set(
        "actor",
        await resolveActorFromRequest(auth, c.req.raw, {
          linkedPlatformAuthorizations: identity.linkedPlatformAuthorizations,
        }),
      );
      c.set("context", createAuthBootstrapContext());
      await next();
    });
    app.get("/actor", (c) =>
      c.json(c.var.actor && { userId: c.var.actor.userId, permissions: c.var.actor.permissions }),
    );
    app.route("/", buildAuthApi(auth));
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await closeMultiContextTestPools({ locks });
  });
  afterAll(async () => snapshots?.close());

  async function overtaken(step: string) {
    if (!overtake?.after.test(step)) return;
    const { by } = overtake;
    overtake = null;
    await by();
  }

  /** Takes the person out of Auth's copies, as if Identity had only just created them. */
  async function forgetInAuth(userId: string) {
    lagging = true;
    for (const table of ["auth_identity_users", "auth_identity_user_emails", "auth_identity_user_phones"])
      await pools.auth.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId]);
  }
  async function catchUp() {
    lagging = false;
    await sync();
  }

  /** Auth's copies of Identity, brought up to date by replaying what Identity stored. */
  async function sync() {
    if (lagging) return;
    const handlers = {
      ...buildAuthIdentityAccountProjectionHandlers(pools.auth),
      ...buildAuthIdentityUserProjectionHandlers(pools.auth),
      ...buildAuthIdentityMembershipProjectionHandlers(pools.auth),
      ...buildAuthIdentityInvitationProjectionHandlers(pools.auth),
    };
    for (const event of await identity.eventStore!.readAll({ limit: 500 }))
      await handlers[event.eventType]?.(toTransportEvent(event));
  }

  async function send(
    method: string,
    path: string,
    options: { body?: unknown; session?: string; bearer?: string; key?: string } = {},
  ) {
    address += 1;
    const response = await app.request(`http://localhost${path}`, {
      method,
      headers: {
        Origin: "http://localhost",
        "Sec-Fetch-Site": "same-origin",
        ...(options.key ? { "Idempotency-Key": options.key } : {}),
        "x-forwarded-for": `198.51.${Math.floor(address / 250)}.${address % 250}`,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(options.session ? { cookie: `${AUTH_SESSION_COOKIE_NAME}=${options.session}` } : {}),
        ...(options.bearer ? { authorization: `Bearer ${options.bearer}` } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    });
    const text = await response.text();
    const cookie = response.headers.get("set-cookie")?.match(new RegExp(`${AUTH_SESSION_COOKIE_NAME}=([^;]+)`));
    const json = response.headers.get("content-type")?.includes("json");
    const body = JSON.parse(json ? text : "null") as AnswerBody;
    return {
      status: response.status,
      body,
      location: response.headers.get("location"),
      session: body?.sessionToken ?? (cookie ? decodeURIComponent(cookie[1]!) : null),
    } satisfies Answer;
  }
  const post = (path: string, body: unknown, session?: string) => send("POST", path, { body, session });
  const passwordSignIn = (password: string, email = EMAIL) => post("/password-sign-in", { email, password });
  const actor = async (session: string) => (await send("GET", "/actor", { session })).body;

  async function link(email: string, session?: string) {
    expect((await post("/magic-link/request", { email })).status).toBe(200);
    const sent = await pools.auth.query<{ delivery_token: string }>(
      "SELECT delivery_token FROM identity_magic_link_tokens WHERE email = $1 ORDER BY created_at DESC LIMIT 1",
      [email],
    );
    return post("/magic-link/consume", { token: sent.rows[0]!.delivery_token }, session);
  }
  async function phoneCode(phone: string) {
    const { tokenId } = (await post("/phone-code/request", { phone })).body;
    const sent = await pools.auth.query<{ delivery_code: string }>(
      "SELECT delivery_code FROM identity_phone_code_tokens WHERE token_id = $1",
      [tokenId],
    );
    return post("/phone-code/consume", { tokenId, phone, code: sent.rows[0]!.delivery_code });
  }
  async function social() {
    const start = await send("GET", "/social/google/start?returnTo=/account/purchases");
    const state = new URL(start.location!).searchParams.get("state");
    return send("GET", `/social/google/callback?state=${state}&code=synthetic`);
  }

  /** Somebody registers with an address they never proved, and sets up every way back in. */
  async function registeredEarlier() {
    const consent = (await send("GET", "/registration-consent")).body;
    const registered = await post("/register", {
      email: EMAIL,
      password: EARLIER,
      displayName: "Earlier person",
      registrationConsent: { resolution: consent, affirmed: true },
    });
    expect(registered.status).toBe(201);
    const { userId, accountId } = registered.body;
    const sessionToken = registered.session!;
    await sync();
    await upsertPasskeyCredential(pools.auth, {
      credentialId: "crd_earlier_passkey",
      userId,
      externalCredentialId: "earlier-handle",
      label: "Earlier",
      publicKey: "synthetic",
      signCount: 0,
      credentialDeviceType: "singleDevice",
      credentialBackedUp: false,
    });
    const command = (body: Parameters<typeof identity.users.commandHandler>[0]["command"]) =>
      identity.users.commandHandler({
        streamId: `identity.user-${userId}`,
        command: body,
        context: createIdentityBootstrapContext(),
      });
    await command({ type: "EnableAuthMethod", authMethod: "passkey" });
    await command({ type: "RegisterPasskeyCredential", credentialId: "crd_earlier_passkey" });
    await command({
      type: "AddContactMethod",
      contactMethodId: "ctm_earlier_phone",
      contactMethodType: "phone",
      value: PHONE,
    } as never);
    await sync();
    provider = { providerSubject: "earlier-subject", email: "earlier@other.test", emailVerified: true };
    const start = await send("GET", "/social/google/start?journey=link", { session: sessionToken });
    const state = new URL(start.location!).searchParams.get("state");
    await send("GET", `/social/google/callback?state=${state}&code=synthetic`, { session: sessionToken });
    await identity.linkedPlatformAuthorizations.grant({
      authorizationId: "lpa_earlier",
      platformProfileUrl: "https://agent.test/profile",
      clientId: "https://agent.test/client",
      userId,
      accountId,
      scopes: ["catalog:read", "account:manage"],
      accessTokenHash: auth.auth.hashSecret(AGENT_TOKEN),
      refreshTokenHash: null,
      accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      grantedAt: new Date().toISOString(),
    });
    const second = await passwordSignIn(EARLIER);
    expect((await social()).session).not.toBeNull();
    expect((await send("GET", "/actor", { bearer: AGENT_TOKEN })).body).toMatchObject({ userId });
    return { userId, accountId, sessions: [sessionToken, second.session!] };
  }
  type Earlier = Awaited<ReturnType<typeof registeredEarlier>>;

  /** Nothing from before signs in or acts, and the person who proved the address goes on as the owner. */
  async function expectOwned(earlier: Earlier, proven: Answer, passwordStatus = "needs-confirmation") {
    expect(proven).toMatchObject({ status: 200, body: { firstProof: true, userId: earlier.userId } });
    for (const session of earlier.sessions) expect(await actor(session)).toBeNull();
    expect((await send("GET", "/actor", { bearer: AGENT_TOKEN })).body).toBeNull();
    provider = { providerSubject: "earlier-subject", email: "earlier@other.test", emailVerified: true };
    expect(await social()).toMatchObject({
      session: null,
      location: expect.stringContaining("socialLoginError=authentication_required"),
    });
    expect(
      (
        await pools.auth.query(
          "SELECT 1 FROM identity_passkey_credentials WHERE user_id = $1 AND credential_id = 'crd_earlier_passkey'",
          [earlier.userId],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (await pools.auth.query("SELECT 1 FROM identity_passkey_lookup WHERE external_credential_id = 'earlier-handle'"))
        .rows,
    ).toEqual([]);
    expect((await passwordSignIn(EARLIER)).session).toBeNull();
    expect(await actor(proven.session!)).toMatchObject({ userId: earlier.userId });
    expect((await send("GET", "/password", { session: proven.session! })).body).toEqual({ status: passwordStatus });
  }

  it("ends what was set up before an emailed link, and the person carries on with their own password", async () => {
    const earlier = await registeredEarlier();
    expect((await actor(earlier.sessions[0]!)).permissions).not.toContain("memberships.manage");
    // An agent reaches no further than the person who linked it.
    const agent = (await send("GET", "/actor", { bearer: AGENT_TOKEN })).body;
    expect(agent.permissions).toContain("accounts.manage");
    expect(agent.permissions).not.toContain("memberships.manage");

    const proven = await link(EMAIL);
    await expectOwned(earlier, proven);
    expect((await actor(proven.session!)).permissions).toEqual(
      expect.arrayContaining(["memberships.manage", "listings.manage"]),
    );

    // Knowing the earlier password is what brings it back; the person who does not know it chooses one.
    expect(await passwordSignIn(EARLIER)).toMatchObject({
      status: 403,
      body: { error: { code: "password_needs_confirmation" } },
    });
    expect((await post("/password/confirm", { password: "not it" }, proven.session!)).status).toBe(403);
    expect((await post("/password", { newPassword: CHOSEN }, proven.session!)).status).toBe(200);
    expect((await send("GET", "/password", { session: proven.session! })).body).toEqual({ status: "active" });
    expect((await passwordSignIn(CHOSEN)).status).toBe(200);
    expect((await passwordSignIn(EARLIER)).status).toBe(401);

    // The phone the earlier person entered does not reach the User, and a later link ends nothing more.
    expect((await phoneCode(PHONE)).status).toBe(403);
    expect((await link(EMAIL)).body).not.toHaveProperty("firstProof");
    expect(await actor(proven.session!)).toMatchObject({ userId: earlier.userId });
  });

  it("keeps the password of a person who opens their own link on another device and confirms it", async () => {
    const earlier = await registeredEarlier();
    const proven = await link(EMAIL);
    await expectOwned(earlier, proven);
    expect(await post("/password/confirm", { password: EARLIER }, proven.session!)).toMatchObject({
      status: 200,
      body: { status: "active" },
    });
    expect((await passwordSignIn(EARLIER)).status).toBe(200);
  });

  it("limits how often a password can be tried for confirmation", async () => {
    await registeredEarlier();
    const proven = await link(EMAIL);
    const answers: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1)
      answers.push((await post("/password/confirm", { password: `guess ${attempt}` }, proven.session!)).status);
    expect(answers).toEqual([403, 403, 403, 403, 403, 429]);
  });

  it("ends nothing when the link is opened where the person is signed in", async () => {
    const earlier = await registeredEarlier();
    const proven = await link(EMAIL, earlier.sessions[0]);
    expect(proven.status).toBe(200);
    expect(proven.body).not.toHaveProperty("firstProof");
    for (const session of earlier.sessions) expect(await actor(session)).toMatchObject({ userId: earlier.userId });
    expect((await send("GET", "/actor", { bearer: AGENT_TOKEN })).body).toMatchObject({ userId: earlier.userId });
    expect((await passwordSignIn(EARLIER)).status).toBe(200);
    // Proven now, so the next link is an ordinary sign-in anywhere.
    expect((await link(EMAIL)).body).not.toHaveProperty("firstProof");
    expect((await passwordSignIn(EARLIER)).status).toBe(200);
  });

  it("does the same for a code sent to a phone, and the unproven email no longer signs in", async () => {
    const earlier = await registeredEarlier();
    await expectOwned(earlier, await phoneCode(PHONE));
    expect((await link(EMAIL)).status).toBe(403);
    expect((await phoneCode(PHONE)).body).not.toHaveProperty("firstProof");
  });

  it("does the same for a provider that says the address is verified", async () => {
    const earlier = await registeredEarlier();
    provider = { providerSubject: "owner-subject", email: EMAIL, emailVerified: true };
    const answer = await social();
    expect(answer.location).toBe("/account/check-details?returnTo=%2Faccount%2Fpurchases");
    await expectOwned(earlier, {
      ...answer,
      status: 200,
      body: { ...answer.body, firstProof: true, userId: earlier.userId } as AnswerBody,
    });
    provider = { providerSubject: "owner-subject", email: EMAIL, emailVerified: true };
    expect(await social()).toMatchObject({ location: "/account/purchases", session: expect.any(String) });
  });

  it("does the same for an emailed guest claim, and the order joins the person's accounts", async () => {
    const earlier = await registeredEarlier();
    const guest = (await post("/guest-checkout/start", {})).body;
    await insertGuestCheckoutClaimToken(pools.auth, {
      tokenId: "cmd_claim",
      accountId: guest.accountId,
      paymentId: "pay_synthetic",
      email: EMAIL,
      displayName: "Person",
      tokenHash: auth.auth.hashSecret("claim-token"),
      continuationHash: auth.auth.hashSecret("claim-continuation"),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const proven = await post("/guest-checkout/claim-with-continuation", {
      paymentId: "pay_synthetic",
      continuation: "claim-continuation",
    });
    await expectOwned(earlier, proven);
    expect(proven.body.session.account_id).toBe(guest.accountId);
    expect((await link(EMAIL)).body).not.toHaveProperty("firstProof");
  });

  /** An invitation to the address, and what accepting it answers. */
  async function invited(asAttempt: boolean) {
    const invitationId = `ivt_synthetic_${person}`;
    const context = createIdentityBootstrapContext();
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
    await identity.accounts.commandHandler({
      streamId: "identity.account-acc_inviting",
      command: {
        type: "CreateAccount",
        accountId: "acc_inviting",
        accountType: "business",
        name: "Shop",
        displayName: "Shop",
      } as never,
      context,
    });
    await identity.eventStore!.appendToStream({
      streamId: `identity.invitation-${invitationId}`,
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventType: "identity.invitation.created",
          payload: {
            invitationId,
            accountId: "acc_inviting",
            roleKey: "viewer",
            email: EMAIL,
            expiresAt,
          },
        },
        {
          eventType: "identity.invitation.acceptance-token-issued",
          payload: { tokenHash: auth.auth.hashSecret("invite-token"), expiresAt },
        },
      ],
    });
    await sync();
    return (password: string) => {
      const body = { invitationId, token: "invite-token", password };
      const attemptId = "01c9f50d-cb3e-42ac-a0a8-8b5f887a01ea";
      return asAttempt
        ? send("POST", "/invitations/accept", { body: { ...body, attemptId }, key: attemptId })
        : post("/invitations/accept", body);
    };
  }

  describe.each([true, false])("an invitation (as one attempt: %s)", (asAttempt) => {
    it.each([
      ["another password, which takes the place of the earlier one", CHOSEN],
      ["the earlier password, which stays", EARLIER],
    ])("accepted with %s", async (_label, password) => {
      const earlier = await registeredEarlier();
      const proven = await (await invited(asAttempt))(password);
      expect(proven).toMatchObject({ status: 200 });
      expect(proven.body.session.account_id).toBe("acc_inviting");
      if (password === CHOSEN) await expectOwned(earlier, proven, "active");
      expect((await passwordSignIn(password)).status).toBe(200);
      if (password === CHOSEN) expect((await passwordSignIn(EARLIER)).status).toBe(401);
    });
  });

  it.each([true, false])(
    "does not let an invitation replace the earlier password with one that is easy to guess (as one attempt: %s)",
    async (asAttempt) => {
      const earlier = await registeredEarlier();
      const accept = await invited(asAttempt);
      for (const [weak, code] of [
        ["short", "password_too_short"],
        ["password123456", "password_too_common"],
      ] as const) {
        expect(await accept(weak)).toMatchObject({ status: 400, body: { error: { code } }, session: null });
        expect((await passwordSignIn(weak)).session).toBeNull();
      }
      await expectOwned(earlier, await accept(CHOSEN), "active");
      expect((await passwordSignIn(CHOSEN)).status).toBe(200);
    },
  );

  it.each([true, false])(
    "limits how often an invitation can guess at the earlier password (as one attempt: %s)",
    async (asAttempt) => {
      await registeredEarlier();
      const accept = await invited(asAttempt);
      const statuses: number[] = [];
      for (let guess = 0; guess < 6; guess += 1) statuses.push((await accept(`guess ${guess}`)).status);
      expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
    },
  );

  describe("a sign-in method that an operator switched off", () => {
    type Method = "password" | "magic-link" | "sms-code" | "social-login";
    const operator = createIdentityBootstrapContext();
    const byOperator = async (userId: string, type: "EnableAuthMethod" | "SwitchOffAuthMethod", authMethod: Method) => {
      await identity.users.commandHandler({
        streamId: `identity.user-${userId}`,
        command: { type, authMethod },
        context: { ...operator, audit: { ...operator.audit, performedByUserId: "usr_operator" as never } },
      });
      await sync();
    };
    const enabled = async (userId: string) => (await identity.users.getUserState(userId))!.authMethods;
    const signIn = (method: Method) => {
      switch (method) {
        case "password":
          return passwordSignIn(EARLIER);
        case "magic-link":
          return link(EMAIL);
        case "sms-code":
          return phoneCode(PHONE);
        case "social-login":
          provider = { providerSubject: "earlier-subject", email: "earlier@other.test", emailVerified: true };
          return social();
      }
    };
    /** Somebody whose email and phone are proven and who can sign in every way. */
    async function person() {
      const earlier = await registeredEarlier();
      expect((await link(EMAIL, earlier.sessions[0])).status).toBe(200);
      expect((await phoneCode(PHONE)).status).toBe(200);
      return earlier;
    }

    it.each<Method>(["password", "magic-link", "sms-code", "social-login"])(
      "%s signs nobody in and stays off until the operator turns it on",
      async (method) => {
        const { userId, sessions } = await person();
        // Also an email link, which was never recorded as enabled.
        await byOperator(userId, "SwitchOffAuthMethod", method);
        // Auth's copy still says otherwise, which must not matter.
        expect((await signIn(method)).session).toBeNull();
        expect(await enabled(userId)).not.toContain(method);
        expect(await actor(sessions[0]!)).toMatchObject({ userId });

        await byOperator(userId, "EnableAuthMethod", method);
        expect((await signIn(method)).session).not.toBeNull();
      },
    );

    it("refuses the password of somebody Auth does not know yet who registers again", async () => {
      const { userId } = await registeredEarlier();
      await byOperator(userId, "SwitchOffAuthMethod", "password");
      const consent = (await send("GET", "/registration-consent")).body;
      await forgetInAuth(userId);
      expect(
        await post("/register", {
          email: EMAIL,
          password: EARLIER,
          displayName: "Earlier person",
          registrationConsent: { resolution: consent, affirmed: true },
        }),
      ).toMatchObject({ status: 409, body: { error: { code: "email_already_taken" } }, session: null });
    });

    it("refuses the phone code of somebody Auth does not know yet", async () => {
      const { userId } = (await phoneCode(PHONE)).body;
      await byOperator(userId, "SwitchOffAuthMethod", "sms-code");
      await forgetInAuth(userId);
      expect(await phoneCode(PHONE)).toMatchObject({ status: 401, session: null });
      expect(await enabled(userId)).not.toContain("sms-code");
    });

    it("does not come back with an invitation or another login of the same kind", async () => {
      const { userId } = await person();
      await byOperator(userId, "SwitchOffAuthMethod", "password");
      expect((await (await invited(true))(EARLIER)).status).toBe(403);
      await byOperator(userId, "SwitchOffAuthMethod", "social-login");
      provider = { providerSubject: "another-subject", email: EMAIL, emailVerified: true };
      expect((await social()).session).toBeNull();
      expect(await enabled(userId)).not.toEqual(expect.arrayContaining(["password"]));
      expect(await enabled(userId)).not.toEqual(expect.arrayContaining(["social-login"]));
    });

    it("comes back when the person adds it anew, signed in another way", async () => {
      const { userId, sessions } = await person();
      await byOperator(userId, "SwitchOffAuthMethod", "password");
      expect(await post("/password", { currentPassword: EARLIER, newPassword: CHOSEN }, sessions[0])).toMatchObject({
        status: 403,
        body: { error: { code: "recent_sign_in_required" } },
      });
      expect(await enabled(userId)).not.toContain("password");

      const linked = await link(EMAIL);
      expect((await post("/password", { newPassword: CHOSEN }, linked.session!)).status).toBe(200);
      expect(await enabled(userId)).toContain("password");
      expect((await passwordSignIn(CHOSEN)).status).toBe(200);
    });
  });

  describe("contact methods that an operator confirmed", () => {
    const email = (userId: string) => `${userId}-primary-email`;
    const phone = "ctm_earlier_phone";
    async function confirm(userId: string, contactMethodId: string, performedByUserId = "usr_operator") {
      const context = createIdentityBootstrapContext();
      await identity.users.commandHandler({
        streamId: `identity.user-${userId}`,
        command: { type: "VerifyContactMethod", contactMethodId, verifiedAt: new Date().toISOString() },
        context: { ...context, audit: { ...context.audit, performedByUserId: performedByUserId as never } },
      });
      await sync();
    }
    /** Somebody registered earlier, and an operator confirmed both their email and their phone. */
    async function confirmedEarlier() {
      const earlier = await registeredEarlier();
      await confirm(earlier.userId, email(earlier.userId));
      await confirm(earlier.userId, phone);
      return earlier;
    }
    async function ownerSocial() {
      provider = { providerSubject: "owner-subject", email: EMAIL, emailVerified: true };
      const answer = await social();
      const firstProof = answer.location === "/account/check-details?returnTo=%2Faccount%2Fpurchases";
      return { ...answer, status: 200, body: { ...answer.body, firstProof } as AnswerBody };
    }
    async function passkeySignIn(userId: string) {
      await insertChallenge(pools.auth, {
        challengeId: `cmd_passkey_${(address += 1)}`,
        purpose: "passkey-sign-in",
        email: EMAIL,
        userId,
        challengeValue: "challenge",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      const credentialID = "earlier-handle";
      verifyAuthenticationResponse.mockResolvedValue({
        verified: true,
        authenticationInfo: {
          credentialID,
          newCounter: 1,
          credentialDeviceType: "singleDevice",
          credentialBackedUp: false,
        },
      });
      const webauthnResponse = JSON.stringify({
        id: credentialID,
        rawId: credentialID,
        type: "public-key",
        response: { clientDataJSON: "e30", authenticatorData: "data", signature: "signature" },
        clientExtensionResults: {},
      });
      return post("/passkeys/sign-in", {
        challengeId: `cmd_passkey_${address}`,
        challenge: "challenge",
        webauthnResponse,
      });
    }

    it.each([
      ["an emailed link", () => link(EMAIL), "needs-confirmation"],
      ["a phone code", () => phoneCode(PHONE), "needs-confirmation"],
      ["a provider that says the address is verified", ownerSocial, "needs-confirmation"],
      ["an invitation", async () => (await invited(false))(CHOSEN), "active"],
      ["an invitation as one attempt", async () => (await invited(true))(CHOSEN), "active"],
    ])("leave the first proof to the person: %s", async (_label, prove, password) => {
      const earlier = await confirmedEarlier();
      const proven = await prove();
      await expectOwned(earlier, { ...proven, body: { ...proven.body, userId: earlier.userId } }, password);
      expect((await link(EMAIL)).body).not.toHaveProperty("firstProof");
      expect(await actor(proven.session!)).toMatchObject({ userId: earlier.userId });
    });

    it("leave it to the person when only another one was confirmed", async () => {
      const earlier = await registeredEarlier();
      await confirm(earlier.userId, phone);
      await expectOwned(earlier, await link(EMAIL));
    });

    it("leave it to the person when the operator is that person", async () => {
      const earlier = await registeredEarlier();
      await confirm(earlier.userId, email(earlier.userId), earlier.userId);
      await expectOwned(earlier, await link(EMAIL));
    });

    it("leave it to the person after a passkey sign-in, which proves none, and the passkey then ends", async () => {
      const earlier = await confirmedEarlier();
      const before = await passkeySignIn(earlier.userId);
      expect(before).toMatchObject({ status: 200, session: expect.any(String) });
      await expectOwned({ ...earlier, sessions: [...earlier.sessions, before.session!] }, await link(EMAIL));
      expect(await passkeySignIn(earlier.userId)).toMatchObject({ status: 401, session: null });
    });

    it("end nothing when the person proves one where they are signed in, then or later", async () => {
      const earlier = await confirmedEarlier();
      expect((await link(EMAIL, earlier.sessions[0])).body).not.toHaveProperty("firstProof");
      expect((await link(EMAIL)).body).not.toHaveProperty("firstProof");
      expect((await phoneCode(PHONE)).body).not.toHaveProperty("firstProof");
      for (const session of earlier.sessions) expect(await actor(session)).toMatchObject({ userId: earlier.userId });
      expect((await passwordSignIn(EARLIER)).status).toBe(200);
    });

    it("do not sign in after a first proof of another one until they are confirmed again", async () => {
      const earlier = await confirmedEarlier();
      const proven = await link(EMAIL);
      await expectOwned(earlier, proven);
      expect(await phoneCode(PHONE)).toMatchObject({ status: 403, session: null });
      await confirm(earlier.userId, phone);
      expect(await phoneCode(PHONE)).toMatchObject({ status: 200, session: expect.any(String) });
      expect(await actor(proven.session!)).toMatchObject({ userId: earlier.userId });
    });

    it("change nothing for a person who proved one before proofs were recorded", async () => {
      const earlier = await registeredEarlier();
      await confirm(earlier.userId, email(earlier.userId), createIdentityBootstrapContext().audit.performedByUserId);
      await confirm(earlier.userId, phone);
      for (const proven of [await link(EMAIL), await phoneCode(PHONE), await ownerSocial()]) {
        expect(proven.session).not.toBeNull();
        expect(proven.body?.firstProof ?? false).toBe(false);
      }
      for (const session of earlier.sessions) expect(await actor(session)).toMatchObject({ userId: earlier.userId });
      expect((await passwordSignIn(EARLIER)).status).toBe(200);
    });

    it("change nothing for a person who registered with a phone code", async () => {
      const registered = await phoneCode(PHONE);
      await confirm(
        registered.body.userId,
        (await identity.users.getUserState(registered.body.userId))!.contactMethods[0]!.contactMethodId,
      );
      expect((await phoneCode(PHONE)).body).not.toHaveProperty("firstProof");
      expect(await actor(registered.session!)).toMatchObject({ userId: registered.body.userId });
    });
  });

  it("finishes with the next link when ending what came before failed part way", async () => {
    const earlier = await registeredEarlier();
    failIdentity = /agent-grants\/end/;
    expect((await link(EMAIL)).status).toBe(500);
    // Already recorded, so nothing Auth keeps works in between.
    expect((await passwordSignIn(EARLIER)).status).toBe(403);
    expect(await actor(earlier.sessions[1]!)).toBeNull();
    failIdentity = null;
    await expectOwned(earlier, await link(EMAIL));
  });

  it("tells the person with the next link when the first one failed after everything had ended", async () => {
    const earlier = await registeredEarlier();
    failIdentity = /email-verification/;
    expect((await link(EMAIL)).status).toBe(500);
    failIdentity = null;
    await expectOwned(earlier, await link(EMAIL));
  });

  it("refuses another address from before while ending what came before is unfinished", async () => {
    const earlier = await registeredEarlier();
    failIdentity = /agent-grants\/end/;
    expect((await link(EMAIL)).status).toBe(500);
    failIdentity = null;
    expect((await phoneCode(PHONE)).status).toBe(403);
    await expectOwned(earlier, await link(EMAIL));
  });

  it("lets one of two first proofs through when both are under way", async () => {
    const earlier = await registeredEarlier();
    let first: Answer | undefined;
    overtake = { after: /contact-proof/, by: async () => (first = await link(EMAIL)) };
    expect((await phoneCode(PHONE)).status).toBe(403);
    await expectOwned(earlier, first!);
  });

  it("tells the person when an invitation attempt is finished later", async () => {
    const earlier = await registeredEarlier();
    const accept = await invited(true);
    failIdentity = /invitations\/ivt_\w+\/accept$/;
    expect((await accept(CHOSEN)).status).toBe(503);
    failIdentity = null;
    await expectOwned(earlier, await accept(CHOSEN), "active");
  });

  describe("a sign-in that began before the proof and finishes after it", () => {
    it.each([
      [
        "a password",
        async () => {
          overtake = { after: /FROM identity_password_credentials/, by: () => link(EMAIL) };
          return passwordSignIn(EARLIER);
        },
      ],
      [
        "a chosen account",
        async (earlier: Earlier) => {
          await insertAccountSelectionToken(pools.auth, {
            tokenId: "cmd_selection",
            userId: earlier.userId,
            authenticationMethod: "password",
            tokenHash: auth.auth.hashSecret("selection-token"),
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          });
          overtake = { after: /FROM identity_account_selection_tokens/, by: () => link(EMAIL) };
          return post("/account-selection/complete", {
            selectionToken: "selection-token",
            accountId: earlier.accountId,
          });
        },
      ],
      [
        "a linked login",
        async () => {
          provider = { providerSubject: "earlier-subject", email: "earlier@other.test", emailVerified: true };
          overtake = { after: /FROM auth_first_contact_proofs/, by: () => link(EMAIL) };
          return social();
        },
      ],
    ])("ends: %s", async (_label, signIn) => {
      const earlier = await registeredEarlier();
      const late = await signIn(earlier);
      expect(overtake).toBeNull();
      expect(late.session).toBeNull();
      expect(late.status === 401 || late.location?.includes("socialLoginError=")).toBe(true);
    });

    it("does not leave a login linked from there able to sign in", async () => {
      const earlier = await registeredEarlier();
      provider = { providerSubject: "late-subject", email: "late@other.test", emailVerified: true };
      const session = earlier.sessions[0]!;
      const start = await send("GET", "/social/google/start?journey=link", { session });
      const state = new URL(start.location!).searchParams.get("state");
      overtake = { after: /UPDATE identity_social_login_states/, by: () => link(EMAIL) };
      await send("GET", `/social/google/callback?state=${state}&code=synthetic`, { session });
      expect(overtake).toBeNull();
      // The login belongs to nobody, so it makes a person of its own.
      expect(await actor((await social()).session!)).not.toMatchObject({ userId: earlier.userId });
    });
  });

  describe("a person Auth's own copy does not have yet", () => {
    it.each([
      ["an emailed link", () => link(EMAIL)],
      [
        "a provider that says the address is verified",
        async () => {
          provider = { providerSubject: "owner-subject", email: EMAIL, emailVerified: true };
          return social();
        },
      ],
    ])("is not taken for a new one by %s", async (_label, prove) => {
      const earlier = await registeredEarlier();
      await forgetInAuth(earlier.userId);
      const proven = await prove();
      await catchUp();
      expect(proven.body?.firstProof ?? proven.location?.includes("check-details")).toBe(true);
      await expectOwned(earlier, {
        ...proven,
        status: 200,
        body: { ...proven.body, firstProof: true, userId: earlier.userId },
      });
    });

    it.each([true, false])("is not taken for a new one by an invitation (as one attempt: %s)", async (asAttempt) => {
      const earlier = await registeredEarlier();
      const accept = await invited(asAttempt);
      await forgetInAuth(earlier.userId);
      const proven = await accept(CHOSEN);
      await catchUp();
      await expectOwned(earlier, proven, "active");
    });

    it("keeps their password when somebody registers the address again", async () => {
      const earlier = await registeredEarlier();
      const consent = (await send("GET", "/registration-consent")).body;
      const register = (password: string) =>
        post("/register", {
          email: EMAIL,
          password,
          displayName: "Later person",
          registrationConsent: { resolution: consent, affirmed: true },
        });
      await forgetInAuth(earlier.userId);
      expect(await register(CHOSEN)).toMatchObject({
        status: 409,
        body: { error: { code: "email_already_taken" } },
        session: null,
      });
      await catchUp();
      expect((await passwordSignIn(EARLIER)).status).toBe(200);
      expect((await passwordSignIn(CHOSEN)).status).toBe(401);

      // After the first proof not even the earlier password gets somebody in this way.
      await expectOwned(earlier, await link(EMAIL));
      await forgetInAuth(earlier.userId);
      expect(await register(EARLIER)).toMatchObject({ status: 409, session: null });
    });

    it("has proven nothing", async () => {
      const earlier = await registeredEarlier();
      const proven = await link(EMAIL);
      expect((await actor(proven.session!)).permissions).toContain("memberships.manage");
      await forgetInAuth(earlier.userId);
      expect((await actor(proven.session!)).permissions).not.toContain("memberships.manage");
    });
  });

  it("refuses a password or passkey written by a sign-in that the proof ended", async () => {
    const { userId } = await registeredEarlier();
    const before = new Date().toISOString();
    await link(EMAIL);
    const store = await import("../../../support/auth-support/store");
    expect(await store.isEndedByFirstProof(pools.auth, userId, before)).toBe(true);
    expect(await store.isEndedByFirstProof(pools.auth, userId, new Date(Date.now() + 60_000).toISOString())).toBe(
      false,
    );
    const stored = (await store.getPasswordCredentialByUserId(pools.auth, userId))!;
    const replace = (signedInAt: string) =>
      store.replacePasswordCredential(pools.auth, {
        userId,
        verifiedHash: stored.secret_hash,
        credentialId: stored.credential_id,
        secretHash: "synthetic",
        signedInAt,
      });
    expect(await replace(before)).toBe(false);
    expect(await store.getPasswordCredentialByUserId(pools.auth, userId)).toEqual(stored);
  });
});
