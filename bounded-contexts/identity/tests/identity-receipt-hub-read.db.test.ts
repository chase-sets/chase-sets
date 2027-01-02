import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { BcApiModule } from "@chase-sets/bounded-context-module";
import {
  attachReadConsistencyMiddleware,
  attachWriteConsistencyMiddleware,
  bootstrapContextDatabase,
  createProjectionAwarePool,
  resolveModuleProjectionGroups,
  resolveModuleSubscriptions,
  syncContextProjectionGroups,
  type MountedContextRuntimeEntry,
  type ReadConsistencyAuditRecord,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  CHASE_SETS_COMMIT_RECEIPT_HEADER,
  CHASE_SETS_READ_AFTER_WRITE_HEADER,
  decodeCommitReceipt,
  encodeFreshWriteReceipt,
} from "@chase-sets/http/responses";
import type { ResolvedActor } from "@chase-sets/platform-runtime/auth";
import {
  bootstrapPlatformControlPlane,
  createPostgresPlatformControlPlane,
} from "@chase-sets/platform-runtime/control-plane";
import {
  createProjectionGroupRunnerLeaseName,
  createProjectionGroupWorkerRunner,
  tryRunWithRenewedLease,
} from "@chase-sets/platform-runtime/worker";
import { parseTypedId } from "@chase-sets/primitives/typed-ids";
import { module as identityModule } from "..";
import { buildIdentityApi, type IdentityApiEnv } from "../api";
import { DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY } from "../features/account-capabilities/api/authority";
import { createIdentityServices } from "../support/runtime-support/services";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for the Identity receipted hub read proof in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;

const contextNames = ["identity", "marketplace", "platform-operations", "control"] as const;
const actor: ResolvedActor = {
  tenantId: parseTypedId("tnt_receipthub", "tnt"),
  userId: parseTypedId("usr_receipthubowner", "usr"),
  accountId: parseTypedId("acc_receipthub", "acc"),
  membershipId: parseTypedId("mbr_receipthubowner", "mbr"),
  sessionId: parseTypedId("ses_receipthubowner", "ses"),
  roleKey: "owner",
  permissions: ["accounts.view", "memberships.view", "memberships.manage", "security.manage"],
};
const context: EventStoreContext = {
  tenantId: parseTypedId(actor.tenantId, "tnt"),
  audit: { performedByUserId: parseTypedId(actor.userId, "usr"), forAccountId: parseTypedId(actor.accountId, "acc") },
};
const invitationId = "ivt_receipthubinvite";
const marketplaceModule: BcApiModule<Record<string, never>, PgTransactionalPool, Record<string, never>> = {
  contextName: "marketplace",
  routePrefix: "/api/marketplace",
  streamPrefix: "marketplace.",
  schemaSql: "",
  apiMounts: [],
  createServices: () => ({}),
  buildApis: () => [],
};
const platformOperationsSourceModule: BcApiModule<Record<string, never>, PgTransactionalPool, Record<string, never>> = {
  contextName: "platform-operations",
  routePrefix: "/api/platform-operations",
  streamPrefix: "platform-operations.",
  schemaSql: "",
  apiMounts: [],
  createServices: () => ({}),
  buildApis: () => [],
};

describeDb("Identity receipted access workspace read", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "identity_receipt_hub_read");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapPlatformControlPlane(pools.control);
    await bootstrapContextDatabase(identityModule, pools.identity);
    await bootstrapContextDatabase(marketplaceModule, pools.marketplace);
    await bootstrapContextDatabase(platformOperationsSourceModule, pools["platform-operations"]);
  });

  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  // Nothing wakes a worker for a read, so the read is fresh only because an ordinary worker pass
  // applied the write and also saved the projections the write did not change.
  it("reads the write once an ordinary worker pass has applied it and saved idle tails", async () => {
    const services = createIdentityServices(createProjectionAwarePool(pools.identity), {
      capabilityAdministrationAuthority: DENY_ALL_CAPABILITY_ADMINISTRATION_AUTHORITY,
    });
    const mountedContexts: readonly MountedContextRuntimeEntry[] = [
      {
        contextName: "marketplace",
        module: marketplaceModule,
        pool: pools.marketplace,
        services: {},
        projectionHandlerSets: [],
        mountRole: "source-only",
      },
      {
        contextName: "platform-operations",
        module: platformOperationsSourceModule,
        pool: pools["platform-operations"],
        services: {},
        projectionHandlerSets: [],
        mountRole: "source-only",
      },
      {
        contextName: "identity",
        module: identityModule,
        pool: pools.identity,
        services,
        projectionHandlerSets: identityModule.projectionHandlerSets?.(services) ?? [],
      },
    ];
    const subscriptions = resolveModuleSubscriptions(mountedContexts);
    const projectionGroups = resolveModuleProjectionGroups(mountedContexts, subscriptions);
    await syncContextProjectionGroups({ mountedContexts, projectionGroups }, "identity");
    const controlPlane = createPostgresPlatformControlPlane(pools.control);
    const workers = projectionGroups.map((group) => ({ group, runner: createProjectionGroupWorkerRunner(group) }));

    // Leased worker passes to applicable-work quiescence. An ordinary pass also
    // saves the checkpoint of a projection with no applicable event; "apply only"
    // leaves those where they were.
    const drain = async (mode: "ordinary pass" | "apply only") => {
      let processed: number;
      do {
        processed = 0;
        for (const { group, runner } of workers) {
          const outcome = await tryRunWithRenewedLease(
            controlPlane,
            {
              leaseName: createProjectionGroupRunnerLeaseName(group),
              ownerId: "receipt-hub-ordinary-worker",
              ttlMs: 30_000,
              renewIntervalMs: 10_000,
            },
            async (runContext) =>
              runner.runOnce(mode === "ordinary pass" ? runContext : { ...runContext, settleIdleCheckpoints: false }),
          );
          if (!outcome.acquired) throw new Error(`Fixture worker could not acquire ${runner.name}.`);
          processed += outcome.result.processed;
        }
      } while (processed > 0);
    };
    const seed = (streamId: string, eventType: string, payload: Record<string, unknown>) =>
      services.eventStore!.appendToStream({
        streamId,
        expectedVersion: "no_stream",
        context,
        events: [{ eventType, payload: payload as never }],
      });
    await seed(`identity.account-${actor.accountId}`, "identity.account.created", {
      accountId: actor.accountId,
      name: "Receipt Hub LLC",
      displayName: "Receipt Hub",
      accountType: "business",
    });
    await seed(`identity.user-${actor.userId}`, "identity.user.created", {
      userId: actor.userId,
      displayName: "Receipt Owner",
      givenName: "Receipt",
      familyName: "Owner",
      primaryEmail: "receipt-owner@example.test",
    });
    await seed(`identity.membership-${actor.membershipId}`, "identity.membership.granted", {
      membershipId: actor.membershipId,
      userId: actor.userId,
      accountId: actor.accountId,
      roleKey: "owner",
    });
    await drain("apply only");

    const mounts = identityModule.apiMounts.map((mount) => ({ ...mount, contextName: "identity" }));
    const audits: ReadConsistencyAuditRecord[] = [];
    const app = new Hono<IdentityApiEnv>();
    app.use("/api/identity/*", async (c, next) => {
      c.set("actor", actor);
      c.set("context", context);
      await next();
    });
    attachWriteConsistencyMiddleware(app, mounts, projectionGroups, { enabled: false });
    attachReadConsistencyMiddleware(app, mounts, projectionGroups, {
      recordReadConsistencyAudit: (audit) => audits.push(audit),
    });
    app.use("/api/identity/*", async (c, next) => {
      await next();
      if (c.req.method === "POST" && c.res.status < 400) await drain("ordinary pass");
    });
    app.route("/api/identity", buildIdentityApi(services));
    const checkpoints = async () =>
      (
        await pools.identity.query<{ checkpoint_key: string; last_global_position: string }>(
          "SELECT checkpoint_key, last_global_position::text FROM event_subscription_checkpoints ORDER BY checkpoint_key",
        )
      ).rows;

    const invite = await app.request("/api/identity/invitations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        invitationId,
        accountId: actor.accountId,
        email: "receipt-invitee@example.test",
        roleKey: "viewer",
        expiresAt: "2099-01-01T00:00:00Z",
      }),
    });
    expect(invite.status, await invite.clone().text()).toBe(201);
    const sources = decodeCommitReceipt(invite.headers.get(CHASE_SETS_COMMIT_RECEIPT_HEADER));
    expect(sources).toEqual([expect.objectContaining({ sourceContextName: "identity" })]);
    const token = encodeFreshWriteReceipt({ observedAtMs: Date.now(), sources });
    const beforeRead = await checkpoints();
    const hubPath = `/api/identity/access-hub/accounts/${actor.accountId}`;
    const read = async (receipted: boolean) => {
      const readStartedAt = performance.now();
      const response = await app.request(
        hubPath,
        receipted ? { headers: { [CHASE_SETS_READ_AFTER_WRITE_HEADER]: token } } : {},
      );
      return { status: response.status, elapsedMs: performance.now() - readStartedAt, body: await response.json() };
    };
    const hub = await read(true);
    const afterRead = await checkpoints();
    console.info(
      JSON.stringify({
        proof: "identity-receipt-hub-read",
        sources,
        hub: { status: hub.status, elapsedMs: hub.elapsedMs, body: hub.body },
        beforeRead,
        afterRead,
        audits,
      }),
    );

    expect(hub.status, JSON.stringify(hub.body)).toBe(200);
    expect(hub.elapsedMs).toBeLessThan(2_500);
    expect(hub.body).toMatchObject({
      account: expect.objectContaining({ account_id: actor.accountId }),
      invitations: [expect.objectContaining({ invitation_id: invitationId, status: "pending" })],
    });
    const receiptAudits = audits.filter((audit) => audit.readAfterWriteHeaderPresent);
    expect(receiptAudits[0]).toMatchObject({ outcome: "fresh" });
    expect(afterRead).toEqual(beforeRead);
  });
});
