import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createAdminTestActor,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  createTestEventStoreContext,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { composeModuleSchemaSql } from "@chase-sets/bounded-context-runtime";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as identityModule } from "../../../index";
import { buildMembershipProjectionHandlers } from "./projection";
import { createIdentityUserAccountsReader, membershipCheckpointKey } from "./user-accounts";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for the user accounts database proof in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["identity"] as const;

describeDb("the accounts a person belongs to", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "identity_user_accounts");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.identity.query(composeModuleSchemaSql(identityModule));
    await grant("mbr_1", "usr_operator", "acc_platform");
    await grant("mbr_2", "usr_operator", "acc_shop");
    await grant("mbr_3", "usr_operator", "acc_left");
    await grant("mbr_4", "usr_other", "acc_other");
    await record("mbr_3", "identity.membership.revoked", {});
    await replay();
    await caughtUp();
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  it("are all of theirs, without the ones they left and without other people's", async () => {
    expect(await reader().listAccountIdsForUser("usr_operator")).toEqual(["acc_platform", "acc_shop"]);
    expect(await reader().listAccountIdsForUser("usr_nobody")).toEqual([]);
  });

  it("are not told halfway through a rebuild, when only the signed-in account's membership is back", async () => {
    await pools.identity.query(
      "UPDATE event_projection_group_generations SET state = 'rebuilding', rebuilding_generation = active_generation + 1",
    );
    await pools.identity.query("TRUNCATE identity_memberships, identity_user_memberships");
    await replay(1);
    const rows = await pools.identity.query("SELECT account_id FROM identity_user_memberships");
    expect(rows.rows).toEqual([{ account_id: "acc_platform" }]);
    await expect(reader().listAccountIdsForUser("usr_operator")).rejects.toThrow("cannot be read completely");

    await replay();
    await caughtUp();
    expect(await reader().listAccountIdsForUser("usr_operator")).toEqual(["acc_platform", "acc_shop"]);
  });

  it.each([
    ["before the first replay ended", "DELETE FROM event_projection_group_generations"],
    ["after a crash emptied the rows", "DELETE FROM event_projection_recovery_markers"],
  ])("are not told %s", async (_, change) => {
    await pools.identity.query(change);
    await expect(reader().listAccountIdsForUser("usr_operator")).rejects.toThrow("cannot be read completely");
  });

  it("are not told while one of the person's memberships is stopped, which stops nobody else", async () => {
    await pools.identity.query(
      `INSERT INTO event_projection_blocked_streams (
         projection_key, stream_id, first_blocked_global_position, first_blocked_stream_version,
         last_seen_global_position, state, updated_at
       )
       SELECT $1, stream_id, min(global_position), 1, max(global_position), 'blocked', now()
       FROM event_store_events WHERE stream_id = 'identity.membership-mbr_2' GROUP BY stream_id`,
      [membershipCheckpointKey],
    );
    await expect(reader().listAccountIdsForUser("usr_operator")).rejects.toThrow("cannot be read completely");
    expect(await reader().listAccountIdsForUser("usr_other")).toEqual(["acc_other"]);
  });

  const reader = () => createIdentityUserAccountsReader(pools.identity);
  const store = () => createPostgresEventStore({ pool: pools.identity });

  async function record(membershipId: string, eventType: string, payload: Record<string, string>) {
    const streamId = `identity.membership-${membershipId}`;
    const expectedVersion = (await store().readStream({ streamId })).length || ("no_stream" as const);
    await store().appendToStream({
      streamId,
      expectedVersion,
      context: createTestEventStoreContext(createAdminTestActor()) as never,
      events: [{ eventType, payload }],
    });
  }
  const grant = (membershipId: string, userId: string, accountId: string) =>
    record(membershipId, "identity.membership.granted", { membershipId, userId, accountId, roleKey: "owner" });

  /** Applies the stored events in order, or only the first `limit` of them. */
  async function replay(limit = 100) {
    const handlers = buildMembershipProjectionHandlers(pools.identity);
    for (const event of await store().readAll({ limit })) await handlers[event.eventType]!(toTransportEvent(event));
  }

  /** What the worker leaves behind once the projection has applied everything. */
  async function caughtUp() {
    for (const statement of [
      `INSERT INTO event_subscription_checkpoints (
         checkpoint_key, projection_name, source_context_name, subscription_version, last_global_position, updated_at
       ) SELECT '${membershipCheckpointKey}', 'identity-membership-projection', 'identity', 1, max(global_position), now()
         FROM event_store_events
       ON CONFLICT (checkpoint_key) DO UPDATE SET last_global_position = EXCLUDED.last_global_position`,
      `INSERT INTO event_projection_recovery_markers (projection_kind, projection_key, last_global_position, updated_at)
       SELECT 'subscription', '${membershipCheckpointKey}', max(global_position), now() FROM event_store_events
       ON CONFLICT (projection_kind, projection_key)
       DO UPDATE SET last_global_position = EXCLUDED.last_global_position`,
      `INSERT INTO event_projection_group_generations (target_context_name, projection_name, state, updated_at)
       VALUES ('identity', 'identity-membership-projection', 'active', now())
       ON CONFLICT (target_context_name, projection_name) DO UPDATE SET state = 'active', rebuilding_generation = NULL`,
    ])
      await pools.identity.query(statement);
  }
});
