import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  createSubscriptionRunner,
  localProjectionCheckpointKey,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { IsoUtcTimestamp } from "@chase-sets/primitives/iso-utc-timestamp";
import { module as paymentsModule } from "../../../index";
import { PAYMENTS_FRAUD_ALERT_PROJECTION } from "../integrations/fraud-alerts/fraud-alert-projection";
import { listPaymentFraudSignals } from "./fraud-signals";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

const warning = "payments.payment-fraud-warning-received";
const opened = "payments.payment-fraud-review-opened";
const closed = "payments.payment-fraud-review-closed";
const context = {
  tenantId: "tnt_fraud_signals",
  audit: { performedByUserId: "usr_audit", forAccountId: "acc_buyer" },
} as EventStoreContext;
const window = {
  receivedAfter: "2026-12-10T00:00:00.000Z",
  openReviewAfter: "2026-10-01T00:00:00.000Z",
  perKind: 200,
};

describeDb("payment fraud signals for staff", () => {
  let pools: Readonly<Record<"payments", PgTransactionalPool>>;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["payments"], "payments_fraud_signals");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(paymentsModule, pools.payments);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  const append = async (payment: string, type: string, occurredAt: string, payload: Record<string, unknown> = {}) => {
    const [fact] = await createPostgresEventStore({ pool: pools.payments }).appendToStream({
      streamId: `payments.payment-${payment}`,
      expectedVersion: "any",
      context,
      events: [
        {
          eventType: type,
          occurredAt: occurredAt as IsoUtcTimestamp,
          payload: {
            paymentId: payment,
            orderIds: [`ord_${payment}`],
            buyerAccountId: "acc_buyer",
            providerChargeReference: "ch_private",
            fraudType: "card_never_received",
            reason: "rule",
            ...payload,
          } as never,
        },
      ],
    });
    return fact!.eventId;
  };
  const signals = async (params: Partial<typeof window> = {}) =>
    listPaymentFraudSignals(pools.payments, { ...window, ...params });

  it("returns each kind once with its payment and orders and nothing the provider wrote", async () => {
    const first = await append("pay_1", warning, "2026-12-20T00:00:00.000Z", {
      orderIds: ["ord_1", "ord_2"],
      earlyFraudWarningId: "issfr_1",
    });
    await append("pay_1", "payments.payment-captured", "2026-12-20T00:01:00.000Z");
    const second = await append("pay_2", opened, "2026-12-21T00:00:00.000Z", { providerReviewId: "prv_2" });
    const third = await append("pay_3", closed, "2026-12-22T00:00:00.000Z", { providerReviewId: "prv_3" });

    await expect(signals()).resolves.toEqual({
      items: [
        {
          event_id: third,
          kind: "review-closed",
          payment_id: "pay_3",
          order_ids: ["ord_pay_3"],
          received_at: "2026-12-22T00:00:00.000Z",
        },
        {
          event_id: second,
          kind: "review-opened",
          payment_id: "pay_2",
          order_ids: ["ord_pay_2"],
          received_at: "2026-12-21T00:00:00.000Z",
        },
        {
          event_id: first,
          kind: "warning",
          payment_id: "pay_1",
          order_ids: ["ord_1", "ord_2"],
          received_at: "2026-12-20T00:00:00.000Z",
        },
      ],
      complete: true,
    });
  });

  it("names an event it cannot read, without its content, and still returns the others", async () => {
    await append("pay_1", warning, "2026-12-20T00:00:00.000Z", { earlyFraudWarningId: "issfr_1" });
    const unreadable = [
      await append("pay_2", warning, "2026-12-21T00:00:00.000Z", { orderIds: "ord_secret" }),
      await append("pay_3", opened, "2026-12-21T00:00:00.000Z", { orderIds: ["ord_3", { id: "ord_secret" }] }),
      await append("pay_4", closed, "2026-12-21T00:00:00.000Z", { paymentId: null }),
      await append("pay_5", warning, "2026-12-21T00:00:00.000Z", { paymentId: { id: "pay_secret" } }),
    ];
    const badTime = await append("pay_6", warning, "2026-12-21T00:00:00.000Z");
    await pools.payments.query("UPDATE event_store_events SET occurred_at = '-infinity' WHERE event_id = $1", [
      badTime,
    ]);
    await append("pay_7", warning, "2026-12-22T00:00:00.000Z", { earlyFraudWarningId: "issfr_7" });

    const { items, complete } = await signals();
    expect(complete).toBe(true);
    expect(items.flatMap((item) => (item.kind === "unreadable" ? [] : [item.payment_id]))).toEqual(["pay_7", "pay_1"]);
    expect(
      items.filter(({ kind }) => kind === "unreadable").sort((a, b) => (a.event_id < b.event_id ? -1 : 1)),
    ).toEqual(
      [
        ...unreadable.map((event_id) => ({ event_id, kind: "unreadable", received_at: "2026-12-21T00:00:00.000Z" })),
        { event_id: badTime, kind: "unreadable", received_at: null },
      ].sort((a, b) => (a.event_id < b.event_id ? -1 : 1)),
    );
  });

  it("drops old signals, and keeps an open review until it closes", async () => {
    await append("pay_1", warning, "2026-12-09T23:59:59.000Z", { earlyFraudWarningId: "issfr_1" });
    await append("pay_2", closed, "2026-12-09T23:59:59.000Z", { providerReviewId: "prv_2" });
    await append("pay_3", opened, "2026-09-30T23:59:59.000Z", { providerReviewId: "prv_3" });
    await append("pay_4", opened, "2026-11-01T00:00:00.000Z", { providerReviewId: "prv_4" });
    await append("pay_5", opened, "2026-12-20T00:00:00.000Z", { providerReviewId: "prv_5" });
    await append("pay_5", closed, "2026-12-21T00:00:00.000Z", { providerReviewId: "prv_5" });
    // Another review of the same payment is still open.
    await append("pay_5", opened, "2026-12-19T00:00:00.000Z", { providerReviewId: "prv_6" });

    const all = await signals();
    expect(all.items.map((item) => [item.kind === "unreadable" ? null : item.payment_id, item.kind])).toEqual([
      ["pay_5", "review-opened"],
      ["pay_5", "review-closed"],
      ["pay_4", "review-opened"],
    ]);
    expect(all.complete).toBe(true);
  });

  it("reads a fixed number of each kind, so warnings cannot hide an open review, and says when it stopped early", async () => {
    await append("pay_open", opened, "2026-11-01T00:00:00.000Z", { providerReviewId: "prv_open" });
    // Out of the window, so leaving it unread hides nothing.
    await append("pay_old", warning, "2026-12-01T00:00:00.000Z", { earlyFraudWarningId: "issfr_old" });
    for (const n of [1, 2])
      await append(`pay_${n}`, warning, "2026-12-20T00:00:00.000Z", { earlyFraudWarningId: `issfr_${n}` });
    const seen = async () => {
      const { items, complete } = await signals({ perKind: 2 });
      return [items.map((item) => (item.kind === "unreadable" ? null : item.payment_id)), complete];
    };
    await expect(seen()).resolves.toEqual([["pay_2", "pay_1", "pay_open"], true]);

    await append("pay_3", warning, "2026-12-21T00:00:00.000Z", { earlyFraudWarningId: "issfr_3" });
    await expect(seen()).resolves.toEqual([["pay_3", "pay_2", "pay_open"], false]);
  });

  it("says it stopped early when closed reviews take the places of one that may still be open", async () => {
    await append("pay_open", opened, "2026-11-01T00:00:00.000Z", { providerReviewId: "prv_open" });
    for (const n of [1, 2]) {
      await append(`pay_${n}`, opened, "2026-11-02T00:00:00.000Z", { providerReviewId: `prv_${n}` });
      await append(`pay_${n}`, closed, "2026-11-03T00:00:00.000Z", { providerReviewId: `prv_${n}` });
    }
    await expect(signals({ perKind: 2 })).resolves.toEqual({ items: [], complete: false });
  });

  it("is unchanged by a replay of the fraud alert group, which queues nothing", async () => {
    await append("pay_1", warning, "2026-12-20T00:00:00.000Z", { earlyFraudWarningId: "issfr_1" });
    await append("pay_1", opened, "2026-12-20T00:00:01.000Z", { providerReviewId: "prv_1" });
    await append("pay_1", closed, "2026-12-20T00:00:02.000Z", { providerReviewId: "prv_1" });
    const before = await signals();
    const services = paymentsModule.createServices(pools.payments, {});
    const set = paymentsModule.projectionHandlerSets!(services).find(
      ({ projectionName }) => projectionName === PAYMENTS_FRAUD_ALERT_PROJECTION,
    )!;
    const runner = createSubscriptionRunner("payments", pools.payments, pools.payments, {
      subscriptionName: `payments.${PAYMENTS_FRAUD_ALERT_PROJECTION}`,
      handlerKind: "projection",
      sourceContextName: "payments",
      projectionName: PAYMENTS_FRAUD_ALERT_PROJECTION,
      subscriptionVersion: 1,
      handlers: set.handlers,
      eventTypes: set.eventTypes,
      streamPrefixes: ["payments."],
      order: 0,
    });
    for (let pass = 0; pass < 2; pass++) {
      await expect(runner.runOnce()).resolves.toMatchObject({ processed: 3 });
      await pools.payments.query("DELETE FROM event_subscription_checkpoints WHERE checkpoint_key = $1", [
        localProjectionCheckpointKey("payments", PAYMENTS_FRAUD_ALERT_PROJECTION),
      ]);
      await pools.payments.query("DELETE FROM event_subscription_applications");
    }
    const { rows } = await pools.payments.query("SELECT channel FROM notification_outbox");
    expect(rows).toEqual([]);
    const { rows: blocked } = await pools.payments.query("SELECT stream_id FROM event_projection_blocked_streams");
    expect(blocked).toEqual([]);
    await expect(signals()).resolves.toEqual(before);
  });
});
