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
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { module as platformOperationsModule } from "../../../..";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl) throw new Error("TEST_DATABASE_URL is required for inventory collision wait database tests.");
const contextNames = ["inventory", "platform-operations"] as const;
const context = {
  tenantId: "tnt_wait" as never,
  audit: { performedByUserId: "usr_wait" as never, forAccountId: "acc_wait" as never },
};

describe("support inventory collision waits through the reaction subscription", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;
  const inventoryModulePath = new URL("../../../../../inventory/index.ts", import.meta.url).href;
  const loadInventoryModule = async () => (await import(inventoryModulePath)).module;
  let inventoryModule: Awaited<ReturnType<typeof loadInventoryModule>>;
  beforeAll(async () => {
    inventoryModule = await loadInventoryModule();
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl, contextNames, "inventory_collision_facts_wait");
    await ensureMultiContextTestDatabases(databaseBaseUrl, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    await bootstrapContextDatabase(platformOperationsModule, pools["platform-operations"]);
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  function runner() {
    const services = platformOperationsModule.createServices(
      createProjectionAwarePool(pools["platform-operations"]),
      {},
    );
    const subscription = platformOperationsModule.buildSubscriptions!(services).find(
      (candidate) => candidate.subscriptionName === "platform-operations.support-inventory-hold-collision",
    );
    if (!subscription) throw new Error("Support inventory collision subscription is missing.");
    return createSubscriptionRunner("platform-operations", pools["platform-operations"], pools.inventory, subscription);
  }

  async function appendRelease(id: string, releasedAt: string) {
    return createPostgresEventStore({ pool: pools.inventory }).appendToStream({
      streamId: `inventory.reservation-${id}`,
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventId: `evt_release_${id}` as never,
          eventType: "inventory.reservation.released",
          occurredAt: releasedAt as never,
          payload: {
            orderId: `ord_${id}`,
            reservationRequestId: `rr_${id}`,
            holdId: `hld_${id}`,
            sellerAccountId: "acc_seller",
            releasedAt,
            releaseReason: "hold-collision",
          },
        },
      ],
    });
  }

  it("waits for a missing support order source", async () => {
    const now = new Date().toISOString();
    await appendRelease("wait", now);
    await expect(runner().runOnce()).rejects.toSatisfy(isTransientProjectionError);
    const deferred = await pools["platform-operations"].query(
      "SELECT 1 FROM event_store_events WHERE stream_id = 'inventory.reservation-wait'",
    );
    expect(deferred.rows).toHaveLength(0);
  });

  it("poisons an old collision whose support order source is still absent", async () => {
    const old = new Date(Date.now() - 16 * 60 * 1000).toISOString();
    await appendRelease("old", old);
    await pools.inventory.query(
      "UPDATE event_store_events SET occurred_at = $1, recorded_at = $1 WHERE event_id = $2",
      [old, "evt_release_old"],
    );
    await expect(runner().runOnce()).resolves.toMatchObject({ processed: expect.any(Number) });
  });
});
