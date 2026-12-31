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
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as authModule } from "../../index";
import { toSessionStreamId } from "../../features/sessions/domain/auth-flow";
import { buildSessionProjectionHandlers } from "../../features/sessions/read-model/projection";
import {
  buildAuthIdentityMembershipProjectionHandlers,
  buildAuthIdentityUserProjectionHandlers,
  insertCreatedAuthIdentityAccountMirror,
} from "../auth-support/identity-projection";
import {
  getAccountSelectionTokenByHash,
  getPasswordCredentialByUserId,
  insertAccountSelectionToken,
  replacePasswordCredential,
  upgradePasswordCredentialHash,
  upsertPasswordCredential,
} from "../auth-support/store";
import { resolveActorFromRequest } from "../runtime-support/runtime";
import {
  createAuthServices,
  resolveActorFromSessionId,
  startInteractiveAuth,
  type AuthServices,
} from "../runtime-support/services";
import { registerPasswordRoutes } from "./password-routes";
import type { AuthApiEnv } from "./support";

const { enablePasswordCredential } = vi.hoisted(() => ({
  enablePasswordCredential: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@chase-sets/identity/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/identity/server")>()),
  createIdentityAuthRequestClient: () => ({
    enablePasswordCredential,
    readContactProof: async () => ({ proven: true, contactMethods: [] }),
  }),
}));

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

const ORIGIN = "https://synthetic.test";
const USER = "usr_synthetic_password";
const OTHER_USER = "usr_synthetic_bystander";
const OLD = "old synthetic password";
const NEW = "new synthetic password";

describeDb("changing a password against the real Auth store", () => {
  let pool: PgTransactionalPool;
  let pools: Readonly<Record<"auth", PgTransactionalPool>> | undefined;
  let services: AuthServices;
  let address = 0;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["auth"], "auth_password_change");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.auth;
  });
  beforeEach(async () => {
    enablePasswordCredential.mockClear();
    await resetMultiContextTestSchemas({ auth: pool });
    await bootstrapContextDatabase(authModule, pool);
    services = createAuthServices(pool);
    for (const userId of [USER, OTHER_USER]) await projectPerson(userId);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  it("changes the password, keeps this session and ends the person's others, projected or not", async () => {
    await storePassword("crd_synthetic_password", OLD);
    const here = await signIn(USER);
    const projected = await signIn(USER);
    await projectSession(projected.sessionId);
    const unprojected = await signIn(USER);
    const bystander = await signIn(OTHER_USER);
    await selectionToken("acct_unfinished", USER);
    await selectionToken("acct_bystander", OTHER_USER);

    const response = await change(here.sessionToken, { currentPassword: OLD, newPassword: NEW });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ endedSessionCount: 2 });
    expect(await resolveActorFromSessionId(services, here.sessionId)).toMatchObject({ userId: USER });
    expect(await resolveActorFromSessionId(services, projected.sessionId)).toBeNull();
    expect(await resolveActorFromSessionId(services, unprojected.sessionId)).toBeNull();
    expect(await resolveActorFromSessionId(services, bystander.sessionId)).toMatchObject({ userId: OTHER_USER });
    expect(await getAccountSelectionTokenByHash(pool, services.auth.hashSecret("acct_unfinished"))).toBeNull();
    expect(await getAccountSelectionTokenByHash(pool, services.auth.hashSecret("acct_bystander"))).not.toBeNull();
    expect((await passwordSignIn(OLD)).status).toBe(401);
    expect((await passwordSignIn(NEW)).status).toBe(200);

    expect(await notices()).toEqual([
      { to: `${USER}@synthetic.test`, title: "Your Chase Sets password was changed", criticality: "security" },
    ]);
    const recorded = await pool.query<{ text: string }>(
      `SELECT payload::text || metadata::text AS text FROM event_store_events
       UNION ALL SELECT message_json::text || channel_json::text FROM notification_outbox`,
    );
    for (const { text } of recorded.rows) {
      expect(text).not.toContain(OLD);
      expect(text).not.toContain(NEW);
    }
  });

  it("sets a first password once, and the same request again changes nothing it should not", async () => {
    const here = await signIn(USER);

    expect((await change(here.sessionToken, { newPassword: NEW })).status).toBe(200);
    const stored = await getPasswordCredentialByUserId(pool, USER);
    expect((await change(here.sessionToken, { currentPassword: OLD, newPassword: NEW })).status).toBe(200);

    expect(await getPasswordCredentialByUserId(pool, USER)).toEqual(stored);
    expect(enablePasswordCredential.mock.calls).toEqual([
      [{ userId: USER, credentialId: stored?.credential_id }],
      [{ userId: USER, credentialId: stored?.credential_id }],
    ]);
    expect((await passwordSignIn(NEW)).status).toBe(200);
    expect(await notices()).toEqual([
      {
        to: `${USER}@synthetic.test`,
        title: "A password was added to your Chase Sets account",
        criticality: "security",
      },
    ]);
  });

  it("tells every address the person confirmed, and nobody when the change is refused", async () => {
    await storePassword("crd_synthetic_password", OLD);
    await pool.query(
      `INSERT INTO auth_identity_user_emails (email, user_id, contact_method_id, is_verified)
       VALUES ('second@synthetic.test', $1, 'ctm_second', true), ('typo@synthetic.test', $1, 'ctm_typo', false)`,
      [USER],
    );
    const here = await signIn(USER);

    expect((await change(here.sessionToken, { currentPassword: "a guess", newPassword: NEW })).status).toBe(403);
    expect(await notices()).toEqual([]);

    expect((await change(here.sessionToken, { currentPassword: OLD, newPassword: NEW })).status).toBe(200);
    expect((await notices()).map(({ to }) => to)).toEqual(["second@synthetic.test", `${USER}@synthetic.test`]);
  });

  it("keeps the old password when the email about it cannot be recorded", async () => {
    await storePassword("crd_synthetic_password", OLD);
    const here = await signIn(USER);
    await pool.query("ALTER TABLE notification_outbox ADD CONSTRAINT synthetic_fault CHECK (false) NOT VALID");

    expect((await change(here.sessionToken, { currentPassword: OLD, newPassword: NEW })).status).toBe(500);

    expect((await passwordSignIn(OLD)).status).toBe(200);
  });

  it("writes only over the password it verified", async () => {
    await storePassword("crd_synthetic_password", OLD);
    await storePassword("crd_synthetic_second", OLD);
    const verified = (await getPasswordCredentialByUserId(pool, USER))!;
    const replace = (verifiedHash: string | null, secretHash: string) =>
      replacePasswordCredential(pool, { userId: USER, verifiedHash, credentialId: "crd_unused", secretHash });

    expect(await replace(null, "hash_first")).toBe(false);
    expect(await replace("hash_stale", "hash_first")).toBe(false);
    expect(await replace(verified.secret_hash, "hash_first")).toBe(true);
    expect(await replace(verified.secret_hash, "hash_second")).toBe(false);
    // A sign-in that verified the old password cannot put it back either.
    await upgradePasswordCredentialHash(pool, {
      credentialId: verified.credential_id,
      verifiedHash: verified.secret_hash,
      upgradedHash: "hash_old_upgraded",
    });
    const rows = await pool.query("SELECT secret_hash FROM identity_password_credentials WHERE user_id = $1", [USER]);
    expect(rows.rows).toEqual([{ secret_hash: "hash_first" }, { secret_hash: "hash_first" }]);
  });

  it("adds one credential when two first passwords arrive together", async () => {
    const here = await signIn(USER);
    const responses = await Promise.all([
      change(here.sessionToken, { newPassword: NEW }),
      change(here.sessionToken, { newPassword: `${NEW} too` }),
    ]);
    const statuses = responses.map((response) => response.status).sort();
    // Whichever is second either finds the first one's write or replaces a password it read after it.
    expect([
      [200, 200],
      [200, 409],
    ]).toContainEqual(statuses);
    const rows = await pool.query("SELECT credential_id FROM identity_password_credentials WHERE user_id = $1", [USER]);
    expect(rows.rows).toHaveLength(1);
  });

  function buildApp() {
    const app = new Hono<AuthApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", await resolveActorFromRequest(services, c.req.raw));
      c.set("context", contextFor(USER));
      await next();
    });
    registerPasswordRoutes(app, services);
    return app;
  }
  function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    address += 1;
    return buildApp().request(`${ORIGIN}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: ORIGIN,
        "x-forwarded-for": `198.51.100.${address}`,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }
  const change = (sessionToken: string, body: unknown) =>
    post("/password", body, { cookie: `${AUTH_SESSION_COOKIE_NAME}=${sessionToken}` });
  const passwordSignIn = (password: string) => post("/password-sign-in", { email: `${USER}@synthetic.test`, password });
  async function notices() {
    const rows = await pool.query<{ message: { title: string; criticality: string }; to: string }>(
      `SELECT message_json::jsonb AS message, channel_json::jsonb #>> '{to,0,email}' AS "to"
       FROM notification_outbox ORDER BY outbox_id`,
    );
    return rows.rows.map(({ message, to }) => ({ to, title: message.title, criticality: message.criticality }));
  }
  async function storePassword(credentialId: string, password: string) {
    await upsertPasswordCredential(pool, {
      credentialId,
      userId: USER,
      secretHash: await services.auth.hashPassword(password),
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
      authenticationMethod: "password",
      tokenHash: services.auth.hashSecret(token),
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    });
  }
  async function projectSession(sessionId: string) {
    for (const event of await services.eventStore.readStream({ streamId: toSessionStreamId(sessionId) })) {
      const transport = toTransportEvent(event);
      await buildSessionProjectionHandlers(pool)[transport.type]!(transport);
    }
  }
  async function projectPerson(userId: string) {
    const accountId = userId.replace("usr_", "acc_");
    await buildAuthIdentityUserProjectionHandlers(pool)["identity.user.created"]!(
      buildTransportEvent(
        "identity.user.created",
        { userId, displayName: "Synthetic", givenName: "", familyName: "", primaryEmail: `${userId}@synthetic.test` },
        { streamId: `identity.user-${userId}` },
      ),
    );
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
    tenantId: "tnt_synthetic_password" as never,
    audit: { performedByUserId: userId as never, forAccountId: userId.replace("usr_", "acc_") as never },
  };
}
