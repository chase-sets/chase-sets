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
import { module as settlementModule } from "../../../index";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl) throw new Error("TEST_DATABASE_URL is required for recovery coverage fact database tests.");
const contextNames = ["inventory", "settlement"] as const;
const context = {
  tenantId: "tnt_wait" as never,
  audit: { performedByUserId: "usr_wait" as never, forAccountId: "acc_wait" as never },
};

describe("settlement recovery coverage fact waits through the subscription", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;
  const inventoryModulePath = new URL("../../../../inventory/index.ts", import.meta.url).href;
  const loadInventoryModule = async () => (await import(inventoryModulePath)).module;
  let inventoryModule: Awaited<ReturnType<typeof loadInventoryModule>>;
  beforeAll(async () => {
    inventoryModule = await loadInventoryModule();
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl, contextNames, "recovery_coverage_facts_wait");
    await ensureMultiContextTestDatabases(databaseBaseUrl, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    await bootstrapContextDatabase(settlementModule, pools.settlement);
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  function runner() {
    const services = settlementModule.createServices(createProjectionAwarePool(pools.settlement), {});
    const subscription = settlementModule.buildSubscriptions!(services).find(
      (candidate) => candidate.subscriptionName === "settlement.inventory-recovery-workflow",
    );
    if (!subscription) throw new Error("Settlement recovery subscription is missing.");
    return createSubscriptionRunner("settlement", pools.settlement, pools.inventory, subscription);
  }

  async function appendValue(id: string, remedyId: string, recordedAt: string) {
    return createPostgresEventStore({ pool: pools.inventory }).appendToStream({
      streamId: `inventory.recovered-item-${id}`,
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventId: `evt_value_${id}` as never,
          eventType: "inventory.recovered-item.value-reported.v1",
          occurredAt: recordedAt as never,
          payload: {
            factSchemaVersion: 1,
            recoveredItemId: `rcv_${id}`,
            returnShipmentId: `rsh_${id}`,
            remedyId,
            recoveryId: `recovery_${id}`,
            recoveryType: "liquidation-proceeds",
            grossAmount: "50.00",
            costAmount: "8.00",
            currencyCode: "usd",
            policyVersion: "returns-2026-07",
            evidenceReferences: [`evt_value_${id}`],
            recordedAt,
          },
        },
      ],
    });
  }

  async function settleCoverage(coverageId: string, remedyId: string, now: string) {
    await pools.settlement.query(
      `INSERT INTO settlement_protection_coverage (
         coverage_id, remedy_id, support_request_id, currency_code, reserved_amount,
         status, refund_id, policy_version, reserved_at, updated_at, last_stream_version
       ) VALUES ($1, $2, $3, 'usd', 42, 'settled', 'rfd_recovery', 'coverage-1', $4, $4, 2)`,
      [coverageId, remedyId, `sup_${coverageId}`, now],
    );
    await createPostgresEventStore({ pool: pools.settlement }).appendToStream({
      streamId: "settlement.protection-reserve-usd",
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventId: `evt_reserved_${coverageId}` as never,
          eventType: "settlement.protection-coverage.reserved.v1",
          occurredAt: now as never,
          payload: {
            coverageId,
            remedyId,
            supportRequestId: `sup_${coverageId}`,
            reservedAmount: "42.00",
            currencyCode: "usd",
            policyVersion: "coverage-1",
            occurredAt: now,
          },
        },
        {
          eventId: `evt_settled_${coverageId}` as never,
          eventType: "settlement.protection-coverage.settled.v1",
          occurredAt: now as never,
          payload: {
            coverageId,
            refundId: "rfd_recovery",
            allocation: { platformFundedAmount: "42.00" },
            occurredAt: now,
          },
        },
      ],
    });
  }

  it("waits for missing coverage, then records one recovery after the row arrives", async () => {
    const now = new Date().toISOString();
    await appendValue("wait", "rmd_wait", now);
    const subscriptionRunner = runner();
    await expect(subscriptionRunner.runOnce()).rejects.toSatisfy(isTransientProjectionError);
    await settleCoverage("cov_wait", "rmd_wait", now);
    await expect(subscriptionRunner.runOnce()).resolves.toMatchObject({ processed: expect.any(Number) });
    const recoveries = await pools.settlement.query(
      `SELECT 1
       FROM event_store_events
       WHERE stream_id = 'settlement.protection-reserve-usd'
         AND event_type = 'settlement.protection-coverage.recovery-posted.v1'
         AND payload->>'recoveryId' = 'recovery_wait'`,
    );
    expect(recoveries.rows).toHaveLength(1);
  });

  it("does not wait for an old missing coverage row", async () => {
    const old = new Date(Date.now() - 16 * 60 * 1000).toISOString();
    await appendValue("old", "rmd_old", old);
    await pools.inventory.query(
      "UPDATE event_store_events SET occurred_at = $1, recorded_at = $1 WHERE event_id = $2",
      [old, "evt_value_old"],
    );
    await expect(runner().runOnce()).resolves.toMatchObject({ processed: expect.any(Number) });
  });
});
