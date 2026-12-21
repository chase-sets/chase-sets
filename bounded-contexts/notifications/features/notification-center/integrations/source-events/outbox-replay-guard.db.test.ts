import { expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createIsolatedPostgresTestSchema } from "@chase-sets/event-core-postgres/postgres-db-test-support";
import {
  REPLAYED_AFTER_RETENTION_LAST_ERROR,
  createPostgresNotificationOutbox,
  notificationOutboxSchemaSql,
} from "@chase-sets/notification-outbox";
import type { NotificationMessage } from "@chase-sets/outbound-messaging";

const DAY_MS = 24 * 60 * 60 * 1000;
const occurredAt = "2026-09-02T00:00:00.000Z";

function message(key: string): NotificationMessage {
  return {
    messageType: "ordering.order.created",
    criticality: "commerce",
    title: "Order confirmed",
    body: `Order ${key} is confirmed.`,
    actionHref: null,
    templateId: "order_confirmed",
    templateVersion: 1,
    locale: "en",
    templateData: { orderId: key },
    channels: [{ channel: "email", to: [{ email: "buyer@example.test" }] }],
    idempotencyKey: `synthetic:order_confirmed:${key}`,
    correlationId: `req_${key}`,
    actor: { userId: null, accountId: null },
  };
}

// A projection replay past the shared retention sweep finds no sent row for a
// delivery id and inserts a new pending one. The claim fails such a row instead
// of sending the email again; a first apply, which happens soon after its fact,
// is claimed as before, even when its delivery is scheduled for later.
it("fails a delivery replayed after the outbox sweep instead of sending it again", async () => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required for the outbox replay guard proof");
  const databaseUrls = createMultiContextTestDatabaseUrls(databaseUrl, ["notifications"], "outbox_replay_guard");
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
    schema = await createIsolatedPostgresTestSchema(databaseUrls.notifications, "notifications_replay_guard");
    const { pool } = schema;
    await pool.query(notificationOutboxSchemaSql);
    let clock = Date.parse(occurredAt);
    const at = (days: number) => new Date(Date.parse(occurredAt) + days * DAY_MS).toISOString();
    const outbox = createPostgresNotificationOutbox({ db: pool, now: () => new Date(clock) });
    let position = 0;
    async function enqueue(key: string, availableAt?: string) {
      position += 1;
      await outbox.enqueueNotification({
        message: message(key),
        source: {
          sourceEventId: `evt_${key}`,
          sourceGlobalPosition: String(position),
          occurredAt,
          projectionName: "synthetic-order-email-projection",
        },
        ...(availableAt ? { availableAt } : {}),
      });
    }
    async function claim(now: string) {
      const claimed = await outbox.claimPendingNotificationDeliveries({
        limit: 50,
        claimOwnerId: "worker_1",
        claimTtlMs: 60_000,
        now,
      });
      return claimed.map((delivery) => String(delivery.message.templateData?.orderId)).sort();
    }
    async function rows() {
      const result = await pool.query<{
        order_id: string;
        status: string;
        attempt_count: number;
        last_error: string | null;
      }>(
        `SELECT message_json::jsonb #>> '{templateData,orderId}' AS order_id, status, attempt_count, last_error
         FROM notification_outbox ORDER BY order_id`,
      );
      return result.rows;
    }
    async function send(key: string, now: string) {
      const [delivery] = (
        await pool.query<{ delivery_id: string }>(
          "SELECT delivery_id FROM notification_outbox WHERE message_json::jsonb #>> '{templateData,orderId}' = $1",
          [key],
        )
      ).rows;
      await outbox.markNotificationDeliverySent({
        deliveryId: delivery!.delivery_id,
        receipt: {
          channel: "email",
          providerName: "synthetic_email",
          providerMessageId: `receipt_${key}`,
          acceptedAt: now,
          attemptCount: 1,
        },
        now,
      });
    }

    // First applies: one due now, one scheduled two weeks out.
    await enqueue("ord_first");
    await enqueue("ord_scheduled", at(14));
    expect(await claim(at(0))).toEqual(["ord_first"]);
    await send("ord_first", at(0));
    expect(await claim(at(14))).toEqual(["ord_scheduled"]);
    await send("ord_scheduled", at(14));

    // A replay while the sent rows exist keeps them sent and claims nothing.
    clock = Date.parse(at(20));
    await enqueue("ord_first");
    await enqueue("ord_scheduled", at(14));
    expect(await claim(at(20))).toEqual([]);

    // A fact first applied just inside the horizon is still claimed.
    clock = Date.parse(at(30)) - 60_000;
    await enqueue("ord_late");
    expect(await claim(new Date(clock).toISOString())).toEqual(["ord_late"]);
    await send("ord_late", new Date(clock).toISOString());

    // The sweep removes the terminal rows; the replay inserts them again as
    // pending, and the claim fails them without sending.
    await pool.query("DELETE FROM notification_outbox WHERE status = 'sent'");
    clock = Date.parse(at(60));
    await enqueue("ord_first");
    await enqueue("ord_scheduled", at(14));
    await enqueue("ord_late");
    expect(await claim(at(60))).toEqual([]);
    expect(await rows()).toEqual([
      { order_id: "ord_first", status: "failed", attempt_count: 0, last_error: REPLAYED_AFTER_RETENTION_LAST_ERROR },
      { order_id: "ord_late", status: "failed", attempt_count: 0, last_error: REPLAYED_AFTER_RETENTION_LAST_ERROR },
      {
        order_id: "ord_scheduled",
        status: "failed",
        attempt_count: 0,
        last_error: REPLAYED_AFTER_RETENTION_LAST_ERROR,
      },
    ]);

    // A later replay over the failed rows leaves them failed and unsent.
    await enqueue("ord_first");
    expect(await claim(at(61))).toEqual([]);
    expect((await rows()).map((row) => row.status)).toEqual(["failed", "failed", "failed"]);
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
