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
import { module as authModule } from "../../index";
import {
  buildAuthIdentityMembershipProjectionHandlers,
  buildAuthIdentityUserProjectionHandlers,
  insertCreatedAuthIdentityAccountMirror,
} from "../auth-support/identity-projection";
import {
  getAccountSelectionTokenByHash,
  insertAccountSelectionToken,
  insertChallenge,
  upsertPasskeyCredential,
  upsertPasswordCredential,
} from "../auth-support/store";
import { resolveActorFromRequest } from "../runtime-support/runtime";
import {
  createAuthServices,
  resolveActorFromSessionId,
  startInteractiveAuth,
  type AuthServices,
} from "../runtime-support/services";
import { registerPasskeyRoutes } from "./passkey-routes";
import type { AuthApiEnv } from "./support";

const { identity, verifyAuthenticationResponse } = vi.hoisted(() => ({
  identity: {
    disablePasskeySignIn: vi.fn(async () => ({ ok: true })),
    readContactProof: vi.fn(async () => ({
      proven: true,
      contactMethods: [],
      switchedOffAuthMethods: [] as readonly string[],
    })),
    registerPasskeyCredential: vi.fn(async () => ({ ok: true })),
    resolveSocialLoginSubject: vi.fn(),
  },
  verifyAuthenticationResponse: vi.fn(),
}));
vi.mock("@chase-sets/identity/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/identity/server")>()),
  createIdentityAuthRequestClient: () => identity,
}));
vi.mock("@simplewebauthn/server", () => ({ verifyAuthenticationResponse, verifyRegistrationResponse: vi.fn() }));

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

const ORIGIN = "https://synthetic.test";
const USER = "usr_synthetic_passkey";
const OTHER_USER = "usr_synthetic_bystander";
const PHONE = "crd_synthetic_phone";
const LAPTOP = "crd_synthetic_laptop";
const REMOVED = {
  to: `${USER}@synthetic.test`,
  title: "A passkey was removed from your Chase Sets account",
  criticality: "security",
};

describeDb("removing a passkey against the real Auth store", () => {
  let pool: PgTransactionalPool;
  let pools: Readonly<Record<"auth", PgTransactionalPool>> | undefined;
  let services: AuthServices;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["auth"], "auth_passkey_removal");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.auth;
  });
  beforeEach(async () => {
    for (const mock of Object.values(identity)) mock.mockClear();
    identity.resolveSocialLoginSubject.mockResolvedValue({ status: "unclaimed" });
    identity.readContactProof.mockResolvedValue({ proven: true, contactMethods: [], switchedOffAuthMethods: [] });
    await resetMultiContextTestSchemas({ auth: pool });
    await bootstrapContextDatabase(authModule, pool);
    services = createAuthServices(pool, { socialLoginProviders: [{ providerName: "google" } as never] });
    for (const userId of [USER, OTHER_USER]) await projectPerson(userId);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  it("lists only the person's own passkeys, by our id, with when each was added and last used", async () => {
    await storePasskey(PHONE);
    await storePasskey(LAPTOP);
    await storePasskey("crd_synthetic_theirs", OTHER_USER);
    await pool.query(
      `UPDATE identity_passkey_credentials
       SET created_at = CASE credential_id WHEN $1 THEN '2026-11-01T10:00:00Z' ELSE '2026-11-02T10:00:00Z' END::timestamptz,
           updated_at = CASE credential_id WHEN $1 THEN '2026-11-05T10:00:00Z' ELSE '2026-11-02T10:00:00Z' END::timestamptz`,
      [PHONE],
    );
    const here = await signIn(USER);

    const response = await list(here.sessionToken);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({
      items: [
        { id: LAPTOP, addedAt: "2026-11-02T10:00:00.000Z", lastUsedAt: null },
        { id: PHONE, addedAt: "2026-11-01T10:00:00.000Z", lastUsedAt: "2026-11-05T10:00:00.000Z" },
      ],
      otherWays: ["passkey"],
      canRemove: true,
    });
  });

  it("removes one, keeps this session, ends the person's others and refuses it at sign-in", async () => {
    await storePasskey(PHONE);
    await storePasskey(LAPTOP);
    const here = await signIn(USER);
    const elsewhere = await signIn(USER);
    const bystander = await signIn(OTHER_USER);
    await selectionToken("acct_unfinished", USER);

    const response = await remove(here.sessionToken, PHONE);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ endedSessionCount: 1 });
    expect(await resolveActorFromSessionId(services, here.sessionId)).toMatchObject({ userId: USER });
    expect(await resolveActorFromSessionId(services, elsewhere.sessionId)).toBeNull();
    expect(await resolveActorFromSessionId(services, bystander.sessionId)).toMatchObject({ userId: OTHER_USER });
    expect(await getAccountSelectionTokenByHash(pool, services.auth.hashSecret("acct_unfinished"))).toBeNull();
    expect(await storedPasskeys()).toEqual([LAPTOP]);
    expect(await lookups()).toEqual([LAPTOP]);
    expect(identity.disablePasskeySignIn).not.toHaveBeenCalled();
    expect(await notices()).toEqual([REMOVED]);

    const refused = await passkeySignIn(PHONE);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({
      error: { code: "passkey_unknown", message: "Unknown passkey credential." },
    });
    expect((await passkeySignIn(LAPTOP)).status).toBe(200);
  });

  it("does nothing more when the same removal is sent again", async () => {
    await verifyEmail();
    await storePasskey(PHONE);
    const here = await signIn(USER);

    expect((await remove(here.sessionToken, PHONE)).status).toBe(200);
    const again = await remove(here.sessionToken, PHONE);

    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ endedSessionCount: 0 });
    expect(identity.disablePasskeySignIn.mock.calls).toEqual([[{ userId: USER }], [{ userId: USER }]]);
    expect(await resolveActorFromSessionId(services, here.sessionId)).toMatchObject({ userId: USER });
    expect(await notices()).toEqual([REMOVED]);
  });

  it("leaves somebody else's passkey alone and answers as for one that is gone", async () => {
    await storePasskey(PHONE);
    await storePasskey("crd_synthetic_theirs", OTHER_USER);
    const here = await signIn(USER);

    const theirs = await remove(here.sessionToken, "crd_synthetic_theirs");
    const none = await remove(here.sessionToken, "crd_synthetic_never");

    expect([theirs.status, none.status]).toEqual([200, 200]);
    expect(await theirs.json()).toEqual(await none.json());
    expect(await storedPasskeys(OTHER_USER)).toEqual(["crd_synthetic_theirs"]);
    expect(await storedPasskeys()).toEqual([PHONE]);
    expect(await notices()).toEqual([]);
  });

  describe("the only passkey", () => {
    async function removeOnly() {
      await storePasskey(PHONE);
      const here = await signIn(USER);
      const elsewhere = await signIn(USER);
      const { canRemove, otherWays } = (await (await list(here.sessionToken)).json()) as {
        canRemove: boolean;
        otherWays: readonly string[];
      };
      const response = await remove(here.sessionToken, PHONE);
      return { canRemove, otherWays, response, elsewhere };
    }

    it("stays when nothing else is known to sign the person in", async () => {
      const { canRemove, otherWays, response, elsewhere } = await removeOnly();

      expect(canRemove).toBe(false);
      expect(otherWays).toEqual([]);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "last_sign_in_method" } });
      expect(await storedPasskeys()).toEqual([PHONE]);
      expect(await resolveActorFromSessionId(services, elsewhere.sessionId)).toMatchObject({ userId: USER });
      expect(identity.disablePasskeySignIn).not.toHaveBeenCalled();
      expect(await notices()).toEqual([]);
    });

    it("stays when somebody else has the password or the confirmed email", async () => {
      await storePassword(OTHER_USER);
      await verifyEmail(OTHER_USER);
      expect((await removeOnly()).response.status).toBe(409);
    });

    it("stays when the linked login belongs to somebody else or its provider is off", async () => {
      await linkGoogle();
      identity.resolveSocialLoginSubject.mockResolvedValue({ status: "repair-required" });
      expect((await removeOnly()).response.status).toBe(409);

      identity.resolveSocialLoginSubject.mockResolvedValue({ status: "owned", userId: USER });
      services = createAuthServices(pool);
      expect((await removeOnly()).response.status).toBe(409);
    });

    it.each([
      { name: "a password", ways: ["password"], arrange: () => storePassword() },
      { name: "a confirmed email", ways: ["magic-link"], arrange: () => verifyEmail() },
      {
        name: "a password or a confirmed email",
        ways: ["password", "magic-link"],
        arrange: async () => {
          await storePassword();
          await verifyEmail();
        },
      },
      {
        name: "a linked login",
        ways: ["google"],
        arrange: async () => {
          await linkGoogle();
          identity.resolveSocialLoginSubject.mockResolvedValue({ status: "owned", userId: USER });
        },
      },
    ])("goes when $name still signs the person in, and Identity is told", async ({ arrange, ways }) => {
      await arrange();
      const { canRemove, otherWays, response } = await removeOnly();

      expect(canRemove).toBe(true);
      expect(otherWays).toEqual(ways);
      expect(response.status).toBe(200);
      expect(await storedPasskeys()).toEqual([]);
      expect(identity.disablePasskeySignIn).toHaveBeenCalledWith({ userId: USER });
    });

    it("stays when every other way was switched off", async () => {
      await storePassword();
      await verifyEmail();
      await linkGoogle();
      identity.resolveSocialLoginSubject.mockResolvedValue({ status: "owned", userId: USER });
      const switchedOffAuthMethods = ["password", "magic-link", "social-login"];
      identity.readContactProof.mockResolvedValue({ proven: true, contactMethods: [], switchedOffAuthMethods });
      const { canRemove, otherWays, response } = await removeOnly();

      expect({ canRemove, otherWays, status: response.status }).toEqual({
        canRemove: false,
        otherWays: [],
        status: 409,
      });
      expect(await storedPasskeys()).toEqual([PHONE]);
    });

    it("turns the method back on when a passkey arrived while it was turned off", async () => {
      await verifyEmail();
      identity.disablePasskeySignIn.mockImplementationOnce(async () => {
        await storePasskey(LAPTOP);
        return { ok: true };
      });
      expect((await removeOnly()).response.status).toBe(200);
      expect(identity.registerPasskeyCredential).toHaveBeenCalledWith({ userId: USER, credentialId: LAPTOP });
    });
  });

  it("keeps one of two passkeys removed at once when they are the only ways in", async () => {
    const here = await signIn(USER);
    for (let round = 0; round < 10; round += 1) {
      await pool.query("DELETE FROM identity_passkey_credentials");
      await storePasskey(PHONE);
      await storePasskey(LAPTOP);

      const responses = await Promise.all([remove(here.sessionToken, PHONE), remove(here.sessionToken, LAPTOP)]);

      expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
      expect(await storedPasskeys()).toHaveLength(1);
    }
  });

  it("ends a sign-in that had checked the passkey before it was removed", async () => {
    await verifyEmail();
    await storePasskey(PHONE);
    const here = await signIn(USER);
    const listMemberships = services.identity.listActiveMembershipsForUser;
    const removeMeanwhile = async (userId: string) => {
      expect((await remove(here.sessionToken, PHONE)).status).toBe(200);
      return listMemberships(userId);
    };
    const racing = { ...services, identity: { ...services.identity, listActiveMembershipsForUser: removeMeanwhile } };

    const response = await passkeySignIn(PHONE, racing);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: { code: "passkey_unknown", message: "Unknown passkey credential." },
    });
    const live = await pool.query<{ session_id: string }>(
      "SELECT session_id FROM identity_session_tokens WHERE expires_at > now()",
    );
    const active = await Promise.all(live.rows.map((row) => resolveActorFromSessionId(services, row.session_id)));
    expect(active.filter(Boolean)).toHaveLength(1);
    expect(await resolveActorFromSessionId(services, here.sessionId)).toMatchObject({ userId: USER });
  });

  function buildApp(using: AuthServices) {
    const app = new Hono<AuthApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", await resolveActorFromRequest(using, c.req.raw));
      c.set("context", contextFor(USER));
      await next();
    });
    registerPasskeyRoutes(app, using);
    return app;
  }
  function post(path: string, body: unknown, headers: Record<string, string> = {}, using = services) {
    return buildApp(using).request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, ...headers },
      body: JSON.stringify(body),
    });
  }
  const cookie = (sessionToken: string) => ({ cookie: `${AUTH_SESSION_COOKIE_NAME}=${sessionToken}` });
  const list = async (sessionToken: string) =>
    buildApp(services).request(`${ORIGIN}/passkeys`, { headers: cookie(sessionToken) });
  const remove = async (sessionToken: string, id: string) => post(`/passkeys/${id}/remove`, {}, cookie(sessionToken));
  async function passkeySignIn(credentialId: string, using = services) {
    const challengeId = `cmd_${Math.random().toString(36).slice(2)}`;
    await insertChallenge(pool, {
      challengeId,
      purpose: "passkey-sign-in",
      email: `${USER}@synthetic.test`,
      userId: USER,
      challengeValue: "challenge",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const external = `external_${credentialId}`;
    verifyAuthenticationResponse.mockResolvedValue({
      verified: true,
      authenticationInfo: {
        credentialID: external,
        newCounter: 1,
        credentialDeviceType: "multiDevice",
        credentialBackedUp: true,
      },
    });
    const webauthnResponse = JSON.stringify({
      id: external,
      rawId: external,
      type: "public-key",
      response: { clientDataJSON: "e30", authenticatorData: "data", signature: "signature" },
      clientExtensionResults: {},
    });
    return post("/passkeys/sign-in", { challengeId, challenge: "challenge", webauthnResponse }, {}, using);
  }
  async function notices() {
    const rows = await pool.query<{ message: { title: string; criticality: string }; to: string }>(
      `SELECT message_json::jsonb AS message, channel_json::jsonb #>> '{to,0,email}' AS "to"
       FROM notification_outbox ORDER BY outbox_id`,
    );
    return rows.rows.map(({ message, to }) => ({ to, title: message.title, criticality: message.criticality }));
  }
  async function storePasskey(credentialId: string, userId = USER) {
    await upsertPasskeyCredential(pool, {
      credentialId,
      userId,
      externalCredentialId: `external_${credentialId}`,
      label: "Passkey",
      publicKey: "AQID",
      signCount: 0,
      credentialDeviceType: "multiDevice",
      credentialBackedUp: true,
    });
  }
  async function storedPasskeys(userId = USER) {
    const rows = await pool.query<{ credential_id: string }>(
      "SELECT credential_id FROM identity_passkey_credentials WHERE user_id = $1 ORDER BY credential_id",
      [userId],
    );
    return rows.rows.map((row) => row.credential_id);
  }
  async function lookups() {
    const rows = await pool.query<{ credential_id: string }>("SELECT credential_id FROM identity_passkey_lookup");
    return rows.rows.map((row) => row.credential_id);
  }
  async function storePassword(userId = USER) {
    await upsertPasswordCredential(pool, { credentialId: `crd_password_${userId}`, userId, secretHash: "hash" });
  }
  async function verifyEmail(userId = USER) {
    await project(userId, "identity.user.contact-method-verified", {
      contactMethodId: `${userId}-primary-email`,
      verifiedAt: "2026-11-01T10:00:00.000Z",
    });
  }
  async function linkGoogle() {
    await project(USER, "identity.user.social-login-linked", {
      providerName: "google",
      providerSubject: "synthetic-subject",
      email: `${USER}@synthetic.test`,
      linkedAt: "2026-11-01T10:00:00.000Z",
    });
  }
  async function signIn(userId: string) {
    const result = await startInteractiveAuth(services, {
      evidence: { since: null },
      userId,
      authenticationMethod: "magic-link",
      context: contextFor(userId),
    });
    if (result.type !== "session-started") throw new Error("Synthetic fixture must start a Session");
    return result;
  }
  async function selectionToken(token: string, userId: string) {
    await insertAccountSelectionToken(pool, {
      tokenId: token,
      userId,
      authenticationMethod: "passkey",
      tokenHash: services.auth.hashSecret(token),
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    });
  }
  async function project(userId: string, type: string, data: Record<string, unknown>) {
    await buildAuthIdentityUserProjectionHandlers(pool)[type]!(
      buildTransportEvent(type, data, { streamId: `identity.user-${userId}` }),
    );
  }
  async function projectPerson(userId: string) {
    const accountId = userId.replace("usr_", "acc_");
    await project(userId, "identity.user.created", {
      userId,
      displayName: "Synthetic",
      givenName: "",
      familyName: "",
      primaryEmail: `${userId}@synthetic.test`,
    });
    await insertCreatedAuthIdentityAccountMirror(pool, { accountId, displayName: "Synthetic" });
    const membershipId = userId.replace("usr_", "mbr_");
    await buildAuthIdentityMembershipProjectionHandlers(pool)["identity.membership.granted"]!(
      buildTransportEvent(
        "identity.membership.granted",
        { membershipId, accountId, userId, roleKey: "owner" },
        { streamId: `identity.membership-${membershipId}` },
      ),
    );
  }
});

function contextFor(userId: string) {
  return {
    tenantId: "tnt_synthetic_passkey" as never,
    audit: { performedByUserId: userId as never, forAccountId: userId.replace("usr_", "acc_") as never },
  };
}
