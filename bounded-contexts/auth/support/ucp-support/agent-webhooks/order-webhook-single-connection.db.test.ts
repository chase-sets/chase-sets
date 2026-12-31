import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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
  createPgPool,
  createPostgresEventStore,
  eventCorePostgresSchemaSql,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { module as identityModule } from "@chase-sets/identity";
import { module as authModule } from "../../../index";
import { createAgentWebhookOrderResolvers } from "../../runtime-support/worker-jobs";
import { AGENT_ORDER_WEBHOOK_PROJECTION as projection, AGENT_WEBHOOK_ORDER_SCOPE as orderRead } from "./index";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for the single-connection agent order webhook test.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const names = ["auth", "identity", "ordering"] as const;
const context = {
  tenantId: "tnt_agent_updates",
  audit: { performedByUserId: "usr_agent_updates", forAccountId: "acc_agent_updates" },
} as unknown as EventStoreContext;
const closePool = async (pool: PgTransactionalPool | undefined) =>
  (pool as unknown as { end(): Promise<void> } | undefined)?.end();

// One client connection stands in for a context whose worker pool holds a single server connection. The
// projection's transaction holds that connection while it reads the buyer's agent platforms.
describeDb("agent order updates with one Auth connection", () => {
  let pools: Readonly<Record<(typeof names)[number], PgTransactionalPool>>;
  let authUrl: string;
  let single: PgTransactionalPool | undefined;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, names, "agent_webhook_single_connection");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    authUrl = urls.auth;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(authModule, pools.auth);
    await bootstrapContextDatabase(identityModule, pools.identity);
    await pools.ordering.query(eventCorePostgresSchemaSql);
  });
  afterAll(async () => {
    await closePool(single);
    if (pools) await closeMultiContextTestPools(pools);
  });

  it("queues the update without waiting for a second connection", async () => {
    await pools.auth.query(
      `INSERT INTO identity_ucp_oauth_clients (client_id, platform_profile_url, webhook_callback_url, webhook_signing_secret)
       VALUES ('agent_a', 'https://agent.example.test/profile', 'https://agent.example.test/updates', 'synthetic')`,
    );
    await pools.identity.query(
      `INSERT INTO identity_linked_platform_authorizations (authorization_id, platform_profile_url, client_id, user_id,
         account_id, scopes, status, access_token_hash, access_token_expires_at, granted_at)
       VALUES ('grant_a', 'https://agent.example.test/profile', 'agent_a', 'usr_buyer', 'acc_linked',
         $1::jsonb, 'active', 'hash_a', now(), now())`,
      [JSON.stringify([orderRead])],
    );
    await createPostgresEventStore({ pool: pools.ordering }).appendToStream({
      streamId: "ordering.order-ord_1",
      expectedVersion: "no_stream",
      context,
      events: [{ eventType: "ordering.order.created", payload: { orderId: "ord_1", buyerAccountId: "acc_linked" } }],
    });

    single = createPgPool(authUrl, { max: 1, connectionTimeoutMillis: 3_000 });
    // The worker host wraps each context pool before building its services, and hands its other ports the plain pool.
    const services = authModule.createServices(createProjectionAwarePool(single), {
      agentWebhookOrderResolvers: createAgentWebhookOrderResolvers({
        ordering: { resolveOrderRecipient: async () => "acc_linked", resolveShipmentOrderId: async () => null },
        linkedAuthorizations: pools.identity,
        oauthClients: single,
      }),
    });
    const subscription = authModule.buildSubscriptions!(services).find(
      (candidate) => candidate.projectionName === projection && candidate.sourceContextName === "ordering",
    );
    await createSubscriptionRunner("auth", single, pools.ordering, subscription!).runOnce();

    const { rows } = await pools.auth.query(
      "SELECT client_id, order_id, order_status FROM identity_agent_webhook_deliveries",
    );
    expect(rows).toEqual([{ client_id: "agent_a", order_id: "ord_1", order_status: "created" }]);
  });
});
