import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { AUTH_SESSION_COOKIE_NAME } from "@chase-sets/auth-context";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as authModule } from "../../../index";
import { buildAuthApi } from "../../../api";
import type { AuthApiEnv } from "../../../support/api-support/support";
import {
  buildAuthIdentityMembershipProjectionHandlers,
  buildAuthIdentityUserProjectionHandlers,
  insertCreatedAuthIdentityAccountMirror,
} from "../../../support/auth-support/identity-projection";
import {
  insertAccountSelectionToken,
  insertChallenge,
  lockSignInCredentials,
  upsertPasskeyCredential,
  upsertPasswordCredential,
} from "../../../support/auth-support/store";
import { resolveActorFromRequest } from "../../../support/runtime-support/runtime";
import {
  createAuthServices,
  revokeSession,
  startInteractiveAuth,
  type AuthServices,
} from "../../../support/runtime-support/services";

const { identity, verifyRegistrationResponse } = vi.hoisted(() => ({
  identity: {
    disablePasskeySignIn: vi.fn(async () => ({ ok: true })),
    enablePasswordCredential: vi.fn(async () => ({ ok: true })),
    readContactProof: vi.fn(async () => ({ proven: true, contactMethods: [] })),
    registerPasskeyCredential: vi.fn(async () => ({ ok: true })),
  },
  verifyRegistrationResponse: vi.fn(),
}));
vi.mock("@chase-sets/identity/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/identity/server")>()),
  createIdentityAuthRequestClient: () => identity,
}));
vi.mock("@simplewebauthn/server", () => ({ verifyAuthenticationResponse: vi.fn(), verifyRegistrationResponse }));

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

const ORIGIN = "http://localhost";
const USER = "usr_synthetic_change";
const ACCOUNT = "acc_synthetic_first";
const FIRST = "first synthetic password";
const CHOSEN = "chosen synthetic password";
const LATE = "late synthetic password";
const PHONE = "crd_synthetic_phone";
const LAPTOP = "crd_synthetic_laptop";
const context = {
  tenantId: "tnt_synthetic_change" as never,
  audit: { performedByUserId: USER as never, forAccountId: ACCOUNT as never },
};

type Step = () => Promise<unknown>;
/** `meanwhile` runs once the request is let in and before its body has arrived. */
type Options = Readonly<{ session?: string; meanwhile?: Step; using?: AuthServices }>;

describeDb("changing how a person signs in while their sign-ins end", () => {
  let pool: PgTransactionalPool;
  let pools: Readonly<Record<"auth", PgTransactionalPool>> | undefined;
  let services: AuthServices;
  let address = 0;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["auth"], "auth_sign_in_changes");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.auth;
  });
  beforeEach(async () => {
    verifyRegistrationResponse.mockResolvedValue({
      verified: true,
      registrationInfo: {
        credential: { id: "external_new", publicKey: new Uint8Array([1, 2, 3]), counter: 0 },
        credentialDeviceType: "multiDevice",
        credentialBackedUp: true,
      },
    });
    await resetMultiContextTestSchemas({ auth: pool });
    await bootstrapContextDatabase(authModule, pool);
    services = createAuthServices(pool);
    await projectPerson();
    const secretHash = await services.auth.hashPassword(FIRST);
    await upsertPasswordCredential(pool, { credentialId: "crd_synthetic_password", userId: USER, secretHash });
    for (const id of [PHONE, LAPTOP]) await storePasskey(id);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  const setPassword = (newPassword: string, options: Options) => post("/password", { newPassword }, options);
  const removePasskey = (id: string, options: Options) => post(`/passkeys/${id}/remove`, {}, options);

  describe.each<[string, (options: Options) => Promise<Response>]>([
    ["a new password", (options) => setPassword(LATE, options)],
    ["a password confirmed", (options) => post("/password/confirm", { password: FIRST }, options)],
    ["a passkey added", (options) => addPasskey(options)],
    ["a passkey removed", (options) => removePasskey(LAPTOP, options)],
  ])("%s", (_label, change) => {
    beforeEach(() => pool.query("UPDATE identity_password_credentials SET set_aside_at = now()"));

    it("counts while the Session that asks is signed in", async () => {
      const before = await credentials();
      const response = await change({ session: (await signIn()).sessionToken });
      expect(response.ok).toBe(true);
      expect(await credentials()).not.toEqual(before);
    });

    it.each<
      [string, (late: SignedIn, here: SignedIn, send: (meanwhile: Step) => Promise<Response>) => Promise<Response>]
    >([
      [
        "was signed out",
        (late, _here, send) => send(() => revokeSession(services, { sessionId: late.sessionId, context })),
      ],
      [
        "was ended by a change made elsewhere",
        (_late, here, send) => send(() => removePasskey(PHONE, { session: here.sessionToken })),
      ],
      [
        "is about to be ended by a change made elsewhere",
        async (late, here, send) => {
          let elsewhere: Promise<Response> | undefined;
          const answer: Promise<Response> = send(
            () =>
              new Promise<void>((changed) => {
                const using = beforeCommand("RevokeSession", late.sessionId, async () => {
                  changed();
                  await answer;
                });
                elsewhere = removePasskey(PHONE, { session: here.sessionToken, using });
              }),
          );
          await answer;
          expect((await elsewhere!).status).toBe(200);
          return answer;
        },
      ],
    ])("is refused as for anybody signed out when the Session %s", async (_when, end) => {
      const here = await signIn();
      const late = await signIn();
      let left: unknown;

      const response = await end(late, here, (meanwhile) =>
        change({
          session: late.sessionToken,
          meanwhile: async () => {
            await meanwhile();
            left = await credentials();
          },
        }),
      );

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({
        error: { code: "authentication_required", message: expect.any(String) },
      });
      expect(await credentials()).toEqual(left);
      expect(await isSignedIn(here)).toBe(true);
      expect(await isSignedIn(late)).toBe(false);
    });
  });

  it("keeps the password somebody chose when an earlier request for another one arrives late", async () => {
    const here = await signIn();
    const late = await signIn();
    const response = await setPassword(LATE, {
      session: late.sessionToken,
      meanwhile: async () => expect((await setPassword(CHOSEN, { session: here.sessionToken })).status).toBe(200),
    });

    expect(response.status).toBe(401);
    expect(await isSignedIn(here)).toBe(true);
    expect((await passwordSignIn(LATE)).status).toBe(401);
    expect((await passwordSignIn(CHOSEN)).status).toBe(200);
  });

  it("finishes ending the others when the first try stopped after the change", async () => {
    const here = await signIn();
    const other = await signIn();
    const using = beforeCommand("RevokeSession", other.sessionId, async () => {
      throw new Error("Synthetic fault");
    });
    const body = { currentPassword: FIRST, newPassword: CHOSEN };

    expect((await post("/password", body, { session: here.sessionToken, using })).status).toBe(500);
    // The change is stored, and with it the other Session signs nobody in.
    expect(await isSignedIn(other)).toBe(false);

    const again = await post("/password", body, { session: here.sessionToken });
    expect(await again.json()).toEqual({ endedSessionCount: 1 });
    expect((await services.sessions.getSessionState(other.sessionId))?.status).toBe("revoked");
    expect(await isSignedIn(here)).toBe(true);
  });

  it("lets a sign-out and two changes made at once each finish", async () => {
    const here = await signIn();
    const elsewhere = await signIn();
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await lockSignInCredentials(holder, USER);
      const first = setPassword(CHOSEN, { session: here.sessionToken });
      await waiting(1);
      const second = setPassword(LATE, { session: elsewhere.sessionToken });
      await waiting(2);
      const signOut = revokeSession(services, { sessionId: here.sessionId, context });
      await waiting(3);
      await holder.query("COMMIT");

      expect((await first).status).toBe(200);
      expect((await second).status).toBe(401);
      await signOut;
    } finally {
      holder.release();
    }
    expect((await passwordSignIn(CHOSEN)).status).toBe(200);
    for (const session of [here, elsewhere]) expect(await isSignedIn(session)).toBe(false);
  });

  describe("an Account that is still being chosen", () => {
    it.each(["before its Session starts", "after its Session started"])(
      "signs nobody in when the password changes %s",
      async (when) => {
        const here = await signIn();
        const token = await selection();
        const change = async () => expect((await setPassword(CHOSEN, { session: here.sessionToken })).status).toBe(200);
        const using =
          when === "before its Session starts"
            ? beforeCommand("StartSession", null, change)
            : afterCommand("StartSession", change);

        const response = await complete(token, { using });

        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: { code: "sign_in_ended", message: expect.any(String) } });
        expect(await activeSessionIds()).toEqual([here.sessionId]);
        expect((await complete(token)).status).toBe(401);
      },
    );

    it("signs in once when it is sent twice at once", async () => {
      const token = await selection();
      const responses = await Promise.all([complete(token), complete(token)]);
      expect(responses.map(({ status }) => status).sort()).toEqual([200, 401]);
      expect(await activeSessionIds()).toHaveLength(1);
      expect((await complete(token)).status).toBe(401);
    });

    it("can be chosen again after the Session Token could not be stored", async () => {
      const token = await selection();
      await pool.query("ALTER TABLE identity_session_tokens ADD CONSTRAINT synthetic_fault CHECK (false) NOT VALID");
      expect((await complete(token)).status).toBe(500);
      await pool.query("ALTER TABLE identity_session_tokens DROP CONSTRAINT synthetic_fault");
      expect((await complete(token)).status).toBe(200);
      expect((await complete(token)).status).toBe(401);
    });

    it("can be chosen again after an Account that is not theirs was refused", async () => {
      const token = await selection();
      expect((await complete(token, { accountId: "acc_synthetic_other" })).ok).toBe(false);
      expect(await activeSessionIds()).toEqual([]);
      expect((await complete(token)).status).toBe(200);
    });
  });

  type SignedIn = Awaited<ReturnType<typeof signIn>>;

  function post(path: string, body: unknown, { session, meanwhile, using = services }: Options = {}) {
    const app = new Hono<AuthApiEnv>();
    app.onError((_error, c) => c.text("failed", 500));
    app.use("*", async (c, next) => {
      c.set("actor", await resolveActorFromRequest(services, c.req.raw));
      c.set("context", context);
      if (meanwhile) expect(c.var.actor).toMatchObject({ userId: USER });
      await meanwhile?.();
      await next();
    });
    app.route("/", buildAuthApi(using));
    address += 1;
    return Promise.resolve(
      app.request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: ORIGIN,
          "x-forwarded-for": `198.51.100.${address % 250}`,
          ...(session ? { cookie: `${AUTH_SESSION_COOKIE_NAME}=${session}` } : {}),
        },
        body: JSON.stringify(body),
      }),
    );
  }
  const passwordSignIn = (password: string) =>
    post("/password-sign-in", { email: `${USER}@synthetic.test`, password, accountId: ACCOUNT });
  const complete = (
    selectionToken: string,
    { accountId = ACCOUNT, ...options }: Options & { accountId?: string } = {},
  ) => post("/account-selection/complete", { selectionToken, accountId }, options);

  /** Services that run a step once around the first matching Session command. */
  function aroundCommand(type: string, sessionId: string | null, before: Step | null, after: Step | null) {
    let done = false;
    const commandHandler: AuthServices["sessions"]["commandHandler"] = async (input) => {
      const matches = !done && input.command.type === type && (!sessionId || input.streamId.endsWith(sessionId));
      if (matches) done = true;
      if (matches) await before?.();
      const result = await services.sessions.commandHandler(input);
      if (matches) await after?.();
      return result;
    };
    return { ...services, sessions: { ...services.sessions, commandHandler } };
  }
  const beforeCommand = (type: string, sessionId: string | null, step: Step) =>
    aroundCommand(type, sessionId, step, null);
  const afterCommand = (type: string, step: Step) => aroundCommand(type, null, null, step);

  /** Waits until this many statements on this database wait for a lock. */
  async function waiting(count: number) {
    await vi.waitFor(
      async () => {
        const rows = await pool.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        expect(rows.rows[0]!.waiting).toBe(count);
      },
      { timeout: 10_000, interval: 20 },
    );
  }

  async function addPasskey(options: Options) {
    await insertChallenge(pool, {
      challengeId: "cmd_synthetic_add",
      purpose: "passkey-register",
      email: `${USER}@synthetic.test`,
      userId: USER,
      challengeValue: "challenge",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const webauthnResponse = JSON.stringify({
      id: "external_new",
      rawId: "external_new",
      type: "public-key",
      response: { clientDataJSON: "e30", attestationObject: "attestation", transports: ["internal"] },
      clientExtensionResults: {},
    });
    const body = {
      addToSignedInUser: true,
      challengeId: "cmd_synthetic_add",
      challenge: "challenge",
      webauthnResponse,
    };
    return post("/passkeys/register", { ...body, externalCredentialId: "external_new", label: "New" }, options);
  }

  async function signIn() {
    const result = await startInteractiveAuth(services, {
      evidence: { since: null },
      userId: USER,
      accountId: ACCOUNT,
      authenticationMethod: "magic-link",
      context,
    });
    if (result.type !== "session-started") throw new Error("Synthetic fixture must start a Session");
    return result;
  }
  async function isSignedIn({ sessionToken }: SignedIn) {
    const headers = { cookie: `${AUTH_SESSION_COOKIE_NAME}=${sessionToken}` };
    return (await resolveActorFromRequest(services, new Request(ORIGIN, { headers }))) !== null;
  }
  async function activeSessionIds() {
    const rows = await pool.query<{ id: string }>(
      `SELECT payload->>'sessionId' AS id FROM event_store_events WHERE event_type = 'auth.session.started' ORDER BY 1`,
    );
    const states = await Promise.all(rows.rows.map(({ id }) => services.sessions.getSessionState(id)));
    return states.flatMap((state) => (state?.status === "active" ? [String(state.id)] : []));
  }
  /** Everything stored that signs the person in. */
  async function credentials() {
    const passwords = await pool.query("SELECT secret_hash, set_aside_at FROM identity_password_credentials");
    const passkeys = await pool.query("SELECT credential_id FROM identity_passkey_credentials ORDER BY credential_id");
    return { passwords: passwords.rows, passkeys: passkeys.rows };
  }
  async function selection() {
    await insertAccountSelectionToken(pool, {
      tokenId: "cmd_synthetic_selection",
      userId: USER,
      authenticationMethod: "password",
      tokenHash: services.auth.hashSecret("selection-token"),
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    });
    return "selection-token";
  }
  async function storePasskey(credentialId: string) {
    await upsertPasskeyCredential(pool, {
      credentialId,
      userId: USER,
      externalCredentialId: `external_${credentialId}`,
      label: "Passkey",
      publicKey: "AQID",
      signCount: 0,
      credentialDeviceType: "multiDevice",
      credentialBackedUp: true,
    });
  }
  async function projectPerson() {
    const user = buildAuthIdentityUserProjectionHandlers(pool);
    const primaryEmail = `${USER}@synthetic.test`;
    for (const [type, data] of [
      [
        "identity.user.created",
        { userId: USER, displayName: "Synthetic", givenName: "", familyName: "", primaryEmail },
      ],
      [
        "identity.user.contact-method-verified",
        { contactMethodId: `${USER}-primary-email`, verifiedAt: "2026-11-01T10:00:00.000Z" },
      ],
    ] as const)
      await user[type]!(buildTransportEvent(type, data, { streamId: `identity.user-${USER}` }));
    for (const accountId of [ACCOUNT, "acc_synthetic_second"]) {
      await insertCreatedAuthIdentityAccountMirror(pool, { accountId, displayName: "Synthetic" });
      const membershipId = accountId.replace("acc_", "mbr_");
      await buildAuthIdentityMembershipProjectionHandlers(pool)["identity.membership.granted"]!(
        buildTransportEvent(
          "identity.membership.granted",
          { membershipId, accountId, userId: USER, roleKey: "owner" },
          { streamId: `identity.membership-${membershipId}` },
        ),
      );
    }
  }
});
