import { expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createIsolatedPostgresTestSchema } from "@chase-sets/event-core-postgres/postgres-db-test-support";
import { notificationsSchemaSql } from "../../../../support/runtime-support/schema";
import { createNotificationsServices } from "../../api/services";
import { buildNotificationsPaymentDisputeProjectionHandlers } from "./payment-dispute-notifications";

const first = "ord_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const second = "ord_01ARZ3NDEKTSV4RRFFQ69G5FAW";

it("queues no news of a dispute that its own later news has overtaken, also when it is applied again", async () => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required for the dispute notification proof");
  const databaseUrls = createMultiContextTestDatabaseUrls(databaseUrl, ["notifications"], "dispute_notifications");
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
    schema = await createIsolatedPostgresTestSchema(databaseUrls.notifications, "dispute_notifications");
    const { pool } = schema;
    await pool.query(notificationsSchemaSql);
    const services = createNotificationsServices(pool);
    const handlers = buildNotificationsPaymentDisputeProjectionHandlers(
      services.notificationOutbox,
      services.queuedNotifications,
    );
    const now = new Date().toISOString();
    let position = 0;
    const report = (providerDisputeId: string, state: string, orderIds: readonly string[]) => {
      position += 1;
      return {
        id: `evt_${position}`,
        globalPosition: String(position),
        trace: { traceId: `trace_${position}` },
        timing: { occurredAt: now, recordedAt: now },
        data: {
          paymentId: "pay_1",
          providerDisputeId,
          disputeLifecycleState: state,
          sellerPayouts: orderIds.map((orderId) => ({ orderId, sellerAccountId: "acc_seller" })),
        },
      };
    };
    const reports = [
      report("du_1", "won", [first]),
      report("du_1", "created", [first, second]),
      report("du_2", "created", [first]),
      report("du_2", "lost", [first]),
    ];
    const apply = async () => {
      for (const event of reports) await handlers["payments.payment-disputed"]!(event as never);
      const { rows } = await pool.query<{ idempotency_key: string }>(
        "SELECT idempotency_key FROM notification_outbox ORDER BY outbox_id",
      );
      return rows.map((row) => row.idempotency_key.replace("notifications:payments:dispute_", ""));
    };
    const queued = [`won:du_1:${first}`, `opened:du_1:${second}`, `opened:du_2:${first}`, `lost:du_2:${first}`];
    expect(await apply()).toEqual(queued);
    // A finished delivery still counts.
    await pool.query("UPDATE notification_outbox SET status = 'sent'");
    expect(await apply()).toEqual(queued);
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
