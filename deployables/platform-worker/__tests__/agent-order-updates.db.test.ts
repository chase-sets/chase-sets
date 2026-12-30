import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { module as authModule } from "@chase-sets/auth";
import { createAgentWebhookOrderResolvers } from "@chase-sets/auth/server";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
  createSubscriptionRunner,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  eventCorePostgresSchemaSql,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { module as identityModule } from "@chase-sets/identity";
import { module as orderingModule } from "@chase-sets/ordering";
import { createAgentWebhookOrderLookups } from "../src/agent-webhook-orders";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for the agent order update DB test in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const names = ["auth", "identity", "ordering", "fulfillment", "payments"] as const;
type Name = (typeof names)[number];
type Pools = Readonly<Record<Name, PgTransactionalPool>>;
const projection = "auth-agent-order-webhook-projection";
const context = {
  tenantId: "tnt_agent_updates",
  audit: { performedByUserId: "usr_agent_updates", forAccountId: "acc_agent_updates" },
} as unknown as EventStoreContext;

// The lookups are the ones the worker binds. No projection of Ordering runs here, so its pages are as empty as
// they are while they rebuild.
describeDb("order updates for agent platforms while Ordering's pages rebuild", () => {
  let pools: Pools;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, names, "agent_order_updates");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(authModule, pools.auth);
    await bootstrapContextDatabase(identityModule, pools.identity);
    await bootstrapContextDatabase(orderingModule, pools.ordering);
    await pools.fulfillment.query(eventCorePostgresSchemaSql);
    await pools.payments.query(eventCorePostgresSchemaSql);
    await pools.auth.query(
      `INSERT INTO identity_ucp_oauth_clients (client_id, platform_profile_url, webhook_callback_url, webhook_signing_secret)
       VALUES ('agent_a', 'https://agent.example.test/profile', 'https://agent.example.test/updates', 'synthetic')`,
    );
    await pools.identity.query(
      `INSERT INTO identity_linked_platform_authorizations (authorization_id, platform_profile_url, client_id, user_id,
         account_id, scopes, status, access_token_hash, access_token_expires_at, granted_at)
       VALUES ('grant_a', 'https://agent.example.test/profile', 'agent_a', 'usr_buyer', 'acc_linked',
         '["dev.ucp.shopping.order:read"]', 'active', 'hash_a', now(), now())`,
    );
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  const append = (source: "ordering" | "fulfillment" | "payments", streamId: string, ...events: [string, object][]) =>
    createPostgresEventStore({ pool: pools[source] }).appendToStream({
      streamId,
      expectedVersion: "no_stream",
      context,
      events: events.map(([eventType, payload]) => ({ eventType, payload: payload as never })),
    });
  const order = (orderId: string, buyerAccountId: string | null, ...later: [string, object][]) =>
    append(
      "ordering",
      `ordering.order-${orderId}`,
      ["ordering.order.created", { orderId, ...(buyerAccountId ? { buyerAccountId } : {}) }],
      ...later,
    );
  const cancelled = (orderId: string): [string, object] => ["ordering.order.cancelled", { orderId, reason: "buyer" }];
  const refund = (refundId: string, ...orderIds: string[]) =>
    append("payments", `payments.payment-${refundId}`, ["payments.refund-issued", { refundId, orderIds }]);

  function runners(read: Pick<Pools, "ordering" | "fulfillment"> = pools) {
    // The worker host wraps each context pool before building its services, and hands its other ports the plain pool.
    const services = authModule.createServices(createProjectionAwarePool(pools.auth), {
      agentWebhookOrderResolvers: createAgentWebhookOrderResolvers({
        ordering: createAgentWebhookOrderLookups(read),
        linkedAuthorizations: pools.identity,
        oauthClients: pools.auth,
      }),
    });
    return authModule.buildSubscriptions!(services)
      .filter((subscription) => subscription.projectionName === projection)
      .map((subscription) =>
        createSubscriptionRunner("auth", pools.auth, pools[subscription.sourceContextName as Name], subscription),
      );
  }
  async function run(read?: Pick<Pools, "ordering" | "fulfillment">) {
    for (const runner of runners(read)) await runner.runOnce();
  }
  const updates = async () =>
    (
      await pools.auth.query<{ update: string }>(
        "SELECT order_id || ' ' || order_status AS update FROM identity_agent_webhook_deliveries ORDER BY outbox_id",
      )
    ).rows.map((row) => row.update);
  const blocked = async () =>
    (await pools.auth.query("SELECT stream_id FROM event_projection_blocked_streams")).rows.length;

  it("queues a cancellation, a refund and a dispatch that names only its shipment", async () => {
    await order("ord_1", "acc_linked", cancelled("ord_1"));
    await order("ord_2", "acc_linked");
    await append(
      "fulfillment",
      "fulfillment.shipment-shp_1",
      ["fulfillment.shipment.created", { shipmentId: "shp_1", orderId: "ord_2" }],
      ["fulfillment.shipment.dispatched", { shipmentId: "shp_1", dispatchedAt: "2026-12-29T00:00:00.000Z" }],
    );
    await refund("ref_1", "ord_1", "ord_2");
    await run();
    expect(await updates()).toEqual([
      "ord_1 created",
      "ord_1 cancelled",
      "ord_2 created",
      "ord_2 shipped",
      "ord_1 refunded",
      "ord_2 refunded",
    ]);
    // Read again, nothing is queued twice.
    await run();
    expect(await updates()).toHaveLength(6);
  });

  it("skips at once an order that is unknown, names no buyer or has a buyer without an agent", async () => {
    await order("ord_alone", "acc_alone", cancelled("ord_alone"));
    await order("ord_nameless", null, cancelled("ord_nameless"));
    await append("fulfillment", "fulfillment.shipment-shp_unknown", [
      "fulfillment.shipment.dispatched",
      { shipmentId: "shp_unknown", dispatchedAt: "2026-12-29T00:00:00.000Z" },
    ]);
    await refund("ref_none", "ord_unknown", "ord_alone", "ord_nameless");
    await order("ord_after", "acc_linked");
    await refund("ref_after", "ord_after");
    await run();
    expect(await updates()).toEqual(["ord_after created", "ord_after refunded"]);
    expect(await blocked()).toBe(0);
  });

  it.each(["ordering", "fulfillment"] as const)(
    "holds its place while %s cannot be read, blocks no stream, and goes on from there",
    async (source) => {
      await order("ord_1", "acc_linked");
      await append(
        "fulfillment",
        "fulfillment.shipment-shp_1",
        ["fulfillment.shipment.created", { shipmentId: "shp_1", orderId: "ord_1" }],
        ["fulfillment.shipment.dispatched", { shipmentId: "shp_1", dispatchedAt: "2026-12-29T00:00:00.000Z" }],
      );
      const refused = async () => {
        throw new Error("timeout exceeded when trying to connect");
      };
      const unreadable = { ...pools[source], query: refused, connect: refused } as PgTransactionalPool;
      await expect(run({ ...pools, [source]: unreadable })).rejects.toThrow("could not be read");
      expect(await updates()).toEqual(["ord_1 created"]);
      expect(await blocked()).toBe(0);
      await run();
      expect(await updates()).toEqual(["ord_1 created", "ord_1 shipped"]);
    },
  );
});
