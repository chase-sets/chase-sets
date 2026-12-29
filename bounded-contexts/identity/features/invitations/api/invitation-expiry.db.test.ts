import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
} from "@chase-sets/bounded-context-runtime";
import {
  createInternalSystemTestActor,
  createTestEventStoreContext,
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { IdentityApiEnv } from "../../../api";
import { module as identityModule } from "../../../index";
import { DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY } from "../../account-capabilities/api/authority";
import { invitationRoutes } from "./route";

const base = process.env.TEST_DATABASE_URL;
if (!base && process.env.CI) throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");

const projectionName = "identity-invitation-projection";
const context = createTestEventStoreContext(
  createInternalSystemTestActor({ userId: "usr_inviting", accountId: "acc_inviting" }),
);

(base ? describe : describe.skip)("the expiry an invitation is stored with", () => {
  let pools: Readonly<Record<"identity", PgTransactionalPool>>;
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(base!, ["identity"], "invitation_expiry");
    await ensureMultiContextTestDatabases(base!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.identity;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ identity: pool });
    await pool.query(composeModuleSchemaSql(identityModule));
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  function host() {
    const services = identityModule.createServices(createProjectionAwarePool(pool), {
      capabilityAdministrationAuthority: DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY,
    });
    const app = new Hono<IdentityApiEnv>();
    app.use("*", async (c, next) => {
      c.set("context", context);
      await next();
    });
    app.route("/", invitationRoutes(services.invitations, { getAccountForRead: async () => ({}) }));
    const set = identityModule.projectionHandlerSets!(services).find((s) => s.projectionName === projectionName)!;
    const runner = createSubscriptionRunner("identity", pool, pool, {
      subscriptionName: `identity.${projectionName}`,
      handlerKind: "projection",
      sourceContextName: "identity",
      projectionName,
      subscriptionVersion: 1,
      handlers: set.handlers,
      inlineApply: false,
      eventTypes: set.eventTypes,
      streamPrefixes: ["identity."],
      errorPolicy: set.errorPolicy,
      order: 0,
    });
    return { app, runner };
  }

  const post = (app: Hono<IdentityApiEnv>, path: string, body: unknown) =>
    app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const invitation = (invitationId: string, expiresAt: string) => ({
    invitationId,
    accountId: createId("acc"),
    email: "member@example.com",
    roleKey: "viewer",
    expiresAt,
  });
  const stored = async (table: string, columns: string) =>
    (await pool.query(`SELECT ${columns} FROM ${table} ORDER BY 1`)).rows;

  it.each(["2026-02-30T00:00:00Z", "2026", "2026-12-01T00:00:00+16:00"])(
    "refuses %s instead of recording a time no reader can store",
    async (expiresAt) => {
      const { app, runner } = host();
      const kept = createId("ivt");
      expect((await post(app, "/", invitation(createId("ivt"), expiresAt))).status).toBe(400);
      expect((await post(app, "/", invitation(kept, "2026-12-01T00:00:00Z"))).status).toBe(201);
      await runner.runOnce();
      expect((await post(app, `/${kept}/resend`, { expiresAt })).status).toBe(400);
      expect((await post(app, `/${kept}/resend`, { expiresAt: "2026-12-08T00:00:00.000Z" })).status).toBe(200);
      await runner.runOnce();

      expect(await stored("event_store_events", "event_type")).toEqual([
        { event_type: "identity.invitation.created" },
        { event_type: "identity.invitation.resent" },
      ]);
      expect(await stored("identity_invitations", "invitation_id, expires_at")).toEqual([
        { invitation_id: kept, expires_at: new Date("2026-12-08T00:00:00Z") },
      ]);
      expect(await stored("event_projection_blocked_streams", "stream_id")).toEqual([]);
    },
  );
});
