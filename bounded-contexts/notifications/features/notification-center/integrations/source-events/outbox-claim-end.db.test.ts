import { expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createIsolatedPostgresTestSchema } from "@chase-sets/event-core-postgres/postgres-db-test-support";
import {
  createNotificationOutboxDispatcher,
  createPostgresNotificationOutbox,
  notificationOutboxSchemaSql,
} from "@chase-sets/notification-outbox";

const MINUTE_MS = 60_000;
const start = Date.parse("2026-09-02T00:00:00.000Z");

// A worker can hear from the mail provider only after its claim ran out and another took the delivery over.
it("records a late answer only as far as it holds, so that no email goes out once more", async () => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required for the outbox claim proof");
  const databaseUrls = createMultiContextTestDatabaseUrls(databaseUrl, ["notifications"], "outbox_claim_end");
  const ownedDatabase = new URL(databaseUrls.notifications);
  const databaseName = ownedDatabase.pathname.slice(1);
  const roleName = ownedDatabase.username;
  if (!/^[a-z0-9_]+$/.test(databaseName) || !/^[a-z0-9_]+$/.test(roleName)) {
    throw new Error("Expected generated test database identifiers");
  }
  const adminPools = createMultiContextTestPools({ admin: databaseUrl });
  let schema: Awaited<ReturnType<typeof createIsolatedPostgresTestSchema>> | undefined;
  try {
    await ensureMultiContextTestDatabases(databaseUrl, databaseUrls);
    schema = await createIsolatedPostgresTestSchema(databaseUrls.notifications, "notifications_claim_end");
    const { pool } = schema;
    await pool.query(notificationOutboxSchemaSql);
    let clock = start;
    const now = () => new Date(clock);
    const outbox = createPostgresNotificationOutbox({ db: pool, now });
    const enqueue = (key: string) =>
      outbox.enqueueNotification({
        message: {
          messageType: "ordering.order.created",
          criticality: "commerce",
          title: "Order confirmed",
          body: "Your order is confirmed.",
          actionHref: null,
          templateId: "order_confirmed",
          templateVersion: 1,
          locale: "en",
          templateData: {},
          channels: [{ channel: "email", to: [{ email: "buyer@example.test" }] }],
          idempotencyKey: key,
          correlationId: key,
          actor: { userId: null, accountId: null },
        },
        source: {
          sourceEventId: "evt_" + key,
          sourceGlobalPosition: "1",
          occurredAt: now().toISOString(),
          projectionName: "synthetic-order-email-projection",
        },
      });
    const sends: string[] = [];
    const dispatcher = (claimOwnerId: string, name: string, answer: () => Promise<void> = async () => {}) =>
      createNotificationOutboxDispatcher({
        outbox,
        claimOwnerId,
        claimTtlMs: MINUTE_MS,
        now,
        preferenceResolver: { listPreferences: async () => [] },
        adapters: [
          {
            channel: "email",
            sendNotificationChannel: async () => {
              sends.push(name);
              await answer();
              return {
                channel: "email",
                providerName: "synthetic_email",
                providerMessageId: name,
                acceptedAt: now().toISOString(),
                attemptCount: 1,
              };
            },
          },
        ],
      });
    const rows = async () =>
      (
        await pool.query(
          "SELECT status, attempt_count, claim_owner_id, provider_message_id, last_error FROM notification_outbox",
        )
      ).rows;
    const runOut = () => {
      clock += MINUTE_MS;
    };
    const sent = (attempt_count: number, provider_message_id: string) => [
      { status: "sent", attempt_count, claim_owner_id: null, provider_message_id, last_error: null },
    ];

    // The first is refused once the second has sent the email, be it another worker or a later pass of its own.
    for (const second of ["worker_2", "worker_1"]) {
      await enqueue("refused_" + second);
      await dispatcher("worker_1", "first", async () => {
        runOut();
        await dispatcher(second, "second").runOnce();
        throw new Error("The provider did not answer.");
      }).runOnce();
      expect(await rows(), second).toEqual(sent(2, "second"));
      clock += 60 * MINUTE_MS;
      await dispatcher("worker_3", "third").runOnce();
      expect(sends.splice(0), second).toEqual(["first", "second"]);
      await pool.query("DELETE FROM notification_outbox");
    }

    // Nor does it end the claim of a worker that is still at it.
    await enqueue("held");
    await dispatcher("worker_1", "first", async () => {
      runOut();
      await outbox.claimPendingNotificationDeliveries({
        limit: 1,
        claimOwnerId: "worker_2",
        claimTtlMs: MINUTE_MS,
      });
      throw new Error("The provider did not answer.");
    }).runOnce();
    expect(await rows()).toEqual([
      {
        status: "sending",
        attempt_count: 2,
        claim_owner_id: "worker_2",
        provider_message_id: null,
        last_error: null,
      },
    ]);
    await pool.query("DELETE FROM notification_outbox");
    sends.length = 0;

    // An email that did go out is recorded, and the worker that took it over but has not begun does not send it.
    await enqueue("taken");
    await dispatcher("worker_1", "first", async () => {
      runOut();
      await outbox.claimPendingNotificationDeliveries({
        limit: 1,
        claimOwnerId: "worker_2",
        claimTtlMs: MINUTE_MS,
      });
    }).runOnce();
    expect(await rows()).toEqual(sent(2, "first"));
    const [delivery] = (await pool.query<{ delivery_id: string }>("SELECT delivery_id FROM notification_outbox")).rows;
    const renewal = { deliveryId: delivery!.delivery_id, claimOwnerId: "worker_2", claimTtlMs: MINUTE_MS };
    expect(await outbox.renewClaimedNotificationDelivery(renewal)).toBe(false);
    expect(sends).toEqual(["first"]);
  } finally {
    try {
      await schema?.close();
    } finally {
      try {
        await adminPools.admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
        await adminPools.admin.query(`DROP ROLE IF EXISTS "${roleName}"`);
      } finally {
        await closeMultiContextTestPools(adminPools);
      }
    }
  }
});
