import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bootstrapContextDatabase,
  composeModuleSchemaSql,
  createProjectionAwarePool,
  createSubscriptionRunner,
  resolveModuleProjectionGroups,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as settlementModule } from "../../../index";
import { createSettlementServices } from "../../../support/runtime-support/services";
import { createSettlementSellerFundsReleaseRunners } from "../../../support/runtime-support/worker-jobs";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const PROJECTION = "settlement-support-hold-projection";
const contextNames = ["settlement", "payments", "platform-operations"] as const;
type Pools = Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;
const freeSeller = "acc_synthetic_free_seller";
const heldSeller = "acc_synthetic_held_seller";
const context = {
  tenantId: "tnt_synthetic_release" as const,
  audit: { performedByUserId: "usr_synthetic" as const, forAccountId: "acc_synthetic" as const },
};

describeDb("seller funds release while the support hold projection is behind", () => {
  let pools: Pools | undefined;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "seller_funds_release_hold");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools!);
    await bootstrapContextDatabase(settlementModule, pools!.settlement);
    for (const source of ["payments", "platform-operations"] as const) {
      await pools![source].query(composeModuleSchemaSql({ schemaSql: "" }));
    }
    for (const accountId of [freeSeller, heldSeller]) await seedMatureSale(pools!.settlement, accountId);
  });

  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  it("releases nothing while another seller's payment stream blocks the projection, then only what has no hold", async () => {
    // A payment fact the projection cannot store for now. It stops the group before the support requests after it.
    await pools!.settlement.query(
      `ALTER TABLE settlement_support_holds
       ADD CONSTRAINT synthetic_refusal CHECK (seller_account_id <> 'acc_synthetic_third_seller')`,
    );
    await append("payments", "payments.payment-pay_third", "payments.payment-fraud-warning-received", {
      earlyFraudWarningId: "issfr_third",
      orderIds: ["ord_third"],
      buyerAccountId: "acc_synthetic_buyer",
      sellerPayouts: [{ orderId: "ord_third", sellerAccountId: "acc_synthetic_third_seller" }],
      receivedAt: daysAgo(1),
    });
    await openSupportRequest();
    await runProjection();
    // The request is recorded and Settlement has not heard of it: the release would pay it out.
    expect(await activeHolds()).toEqual([]);

    const info = vi.fn();
    expect(await runRelease(info)).toBe(0);
    expect(info.mock.calls).toEqual([
      [
        "Seller funds release held: the support hold projection is not current.",
        {
          type: "settlement.funds-release",
          result: {
            released: 0,
            skipped: 0,
            held:
              "payments: 1 blocked stream(s), 0 event(s) not applied; " +
              "platform-operations: 0 blocked stream(s), 1 event(s) not applied",
          },
        },
      ],
    ]);
    expect(await fundsStatus(freeSeller)).toBe("pending");
    expect(await fundsStatus(heldSeller)).toBe("pending");

    await pools!.settlement.query("ALTER TABLE settlement_support_holds DROP CONSTRAINT synthetic_refusal");
    const payments = projectionGroup().subscriptionRunners.find((runner) => runner.sourceContextName === "payments")!;
    await payments.retryBlockedStream("payments.payment-pay_third");
    await runProjection();
    expect(await activeHolds()).toEqual([heldSeller, "acc_synthetic_third_seller"]);

    expect(await runRelease(info)).toBe(1);
    expect(await fundsStatus(freeSeller)).toBe("available");
    expect(await fundsStatus(heldSeller)).toBe("pending");
  });

  it("waits for a support request that is recorded and not applied yet", async () => {
    await runProjection();
    await openSupportRequest();
    expect(await runRelease()).toBe(0);
    expect(await fundsStatus(heldSeller)).toBe("pending");
    expect(await fundsStatus(freeSeller)).toBe("pending");

    await runProjection();
    expect(await runRelease()).toBe(1);
    expect(await fundsStatus(heldSeller)).toBe("pending");
    expect(await fundsStatus(freeSeller)).toBe("available");
  });

  it("does not wait for events the projection does not read", async () => {
    await runProjection();
    await append("payments", "payments.payment-pay_other", "payments.payment-synthetic-other", {});
    expect(await runRelease()).toBe(2);
  });

  /** The group as a worker mounts it, new each time so nothing is remembered from an earlier run. */
  function projectionGroup() {
    const target = pools!.settlement;
    const services = settlementModule.createServices(createProjectionAwarePool(target), {});
    const runners = settlementModule.buildSubscriptions!(services)
      .filter((subscription) => subscription.projectionName === PROJECTION)
      .map((subscription) =>
        createSubscriptionRunner(
          "settlement",
          target,
          pools![subscription.sourceContextName as keyof Pools],
          subscription,
        ),
      );
    const [group] = resolveModuleProjectionGroups(
      [
        {
          contextName: "settlement",
          pool: target,
          services,
          projectionHandlerSets: [],
          module: {
            ...settlementModule,
            eventSubscriptions: settlementModule.eventSubscriptions?.filter((s) => s.projectionName === PROJECTION),
            projectionGroups: settlementModule.projectionGroups?.filter((g) => g.projectionName === PROJECTION),
          },
        },
      ],
      runners,
    );
    expect(group?.subscriptionRunners).toHaveLength(3);
    return group!;
  }

  const runProjection = () => createProjectionGroupWorkerRunner(projectionGroup()).runOnce();

  async function runRelease(info: (...args: unknown[]) => void = () => {}) {
    const [runner] = createSettlementSellerFundsReleaseRunners({
      services: { settlement: createSettlementServices(pools!.settlement) },
      config: { sellerFundsReleaseIntervalMs: 60_000, workerId: "worker_synthetic", leaseTtlMs: 30_000 },
      controlPlane: {
        claimScheduledRunner: async () => true,
        recordScheduledRunnerCompleted: async () => undefined,
      },
      logger: { info },
      runtime: { projectionGroups: [projectionGroup()] },
    } as unknown as Parameters<typeof createSettlementSellerFundsReleaseRunners>[0]);
    return (await runner!.runOnce()).processed;
  }

  async function append(source: keyof Pools, streamId: string, eventType: string, payload: JsonObject) {
    await createPostgresEventStore({ pool: pools![source] }).appendToStream({
      streamId,
      expectedVersion: "any",
      context,
      events: [{ eventType, payload }],
    });
  }

  const openSupportRequest = () =>
    append("platform-operations", "support.support-request-sup_held", "support.support-request.opened", {
      supportRequestId: "sup_held",
      orderId: `ord_${heldSeller}`,
      buyerAccountId: "acc_synthetic_buyer",
      sellerAccountId: heldSeller,
      flowType: "item-not-received",
      status: "opened",
      openedAt: daysAgo(1),
    });

  async function activeHolds() {
    const { rows } = await pools!.settlement.query<{ seller_account_id: string }>(
      "SELECT seller_account_id FROM settlement_support_holds WHERE active ORDER BY seller_account_id",
    );
    return rows.map((row) => row.seller_account_id);
  }

  async function fundsStatus(accountId: string) {
    const services = createSettlementServices(pools!.settlement);
    return (await services.wallets.loadWalletState(accountId as never)).entries[0]?.fundsStatus;
  }
});

/** A sale delivered long enough ago that only a hold can keep it pending. */
async function seedMatureSale(pool: PgTransactionalPool, accountId: string) {
  const ledgerEntryId = `led_${accountId}`;
  const orderId = `ord_${accountId}`;
  const paymentId = `pay_${accountId}`;
  const deliveredAt = daysAgo(60);
  await createSettlementServices(pool).wallets.postEntry(
    {
      accountId: accountId as never,
      ledgerEntryId: ledgerEntryId as never,
      kind: "sale",
      direction: "credit",
      amount: "40.00",
      currencyCode: "usd",
      fundsStatus: "pending",
      orderId: orderId as never,
      paymentId: paymentId as never,
      postedAt: deliveredAt,
    },
    context,
  );
  await pool.query(
    `INSERT INTO settlement_wallet_pages (
       account_id, currency_code, pending_balance_amount, available_balance_amount,
       total_credited_amount, total_debited_amount, opened_at, updated_at
     ) VALUES ($1, 'USD', 40.00, 0, 40.00, 0, $2, $2)`,
    [accountId, deliveredAt],
  );
  await pool.query(
    `INSERT INTO settlement_ledger_entry_pages (
       ledger_entry_id, account_id, kind, direction, amount, currency_code, funds_status,
       order_id, payment_id, payout_id, description, posted_at, available_at, updated_at
     ) VALUES ($1, $2, 'sale', 'credit', 40.00, 'USD', 'pending', $3, $4, NULL, NULL, $5, NULL, $5)`,
    [ledgerEntryId, accountId, orderId, paymentId, deliveredAt],
  );
  await pool.query(
    `INSERT INTO settlement_order_fulfillment_sources (
       shipment_id, order_id, buyer_account_id, seller_account_id, status,
       created_at, updated_at, dispatched_at, delivered_at, last_stream_version
     ) VALUES ($1, $2, 'acc_synthetic_buyer', $3, 'delivered', $4, $4, $4, $4, 1)`,
    [`shp_${accountId}`, orderId, accountId, deliveredAt],
  );
}

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}
