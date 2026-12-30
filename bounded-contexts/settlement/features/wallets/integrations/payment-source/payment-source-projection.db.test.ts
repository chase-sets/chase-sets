import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
  createSubscriptionRunner,
  drainSubscriptionRunners,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { module as paymentsModule } from "@chase-sets/payments";
import { module as settlementModule } from "../../../../index";
import { buildProtectionCoverageProjectionHandlers } from "../../../protection-coverage/read-model/protection-coverage-projection";
import type { WalletServices } from "../../api/runtime";
import { buildWalletProjectionHandlers } from "../../read-model/projection";
import { getAccountActiveSupportHoldAmount, listPendingCreditEntriesMaturedBy } from "../../read-model/queries";
import { buildSettlementSupportHoldProjectionHandlers } from "../support-source/support-source-projection";
import { buildSettlementPaymentInputProjectionHandlers } from "./payment-source-projection";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl) throw new Error("TEST_DATABASE_URL is required for seller capture credit database tests.");
const contextNames = ["payments", "settlement"] as const;
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
};
const credit: Parameters<WalletServices["creditSellerCapture"]>[0] = {
  accountId: "acc_seller" as never,
  paymentId: "pay_capture" as never,
  orderId: "ord_capture" as never,
  kind: "sale",
  amount: "20.00",
  currencyCode: "usd",
  postedAt: "2026-05-01T00:00:00.000Z",
};
const runContext = { ownerId: "seller-capture-test", fencingToken: "1", throwIfLeaseLost: () => undefined };

describe("seller capture credit real event store", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "seller_capture_credit");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(paymentsModule, pools.payments);
    await bootstrapContextDatabase(settlementModule, pools.settlement);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  function runtime() {
    const services = settlementModule.createServices(createProjectionAwarePool(pools.settlement), {});
    const subscription = settlementModule.buildSubscriptions!(services).find(
      (candidate) => candidate.projectionName === "settlement-payment-input-projection",
    );
    if (!subscription) throw new Error("Settlement payment-input subscription is missing.");
    return {
      db: services.db,
      wallets: services.wallets,
      subscription,
      runner: createSubscriptionRunner("settlement", pools.settlement, pools.payments, subscription),
    };
  }
  async function appendCapture() {
    const sellerPayouts = [
      {
        orderId: credit.orderId,
        sellerAccountId: credit.accountId,
        sellerItemNetAmount: "20.01",
        protectionAllowanceAmount: "0.01",
        protectionAmount: "0.01",
        protectionOverageAmount: "0.00",
        shippingAllowanceAmount: "3.00",
        sellerShippingPayoutAmount: "3.00",
        sellerPayoutAmount: "23.00",
      },
    ];
    const store = createPostgresEventStore({ pool: pools.payments });
    const events = await store.appendToStream({
      streamId: `payments.payment-${credit.paymentId}`,
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventId: "evt_capture_created" as never,
          eventType: "payments.payment-created",
          occurredAt: credit.postedAt as never,
          payload: {
            paymentId: credit.paymentId,
            buyerAccountId: "acc_buyer",
            orderIds: [credit.orderId],
            sellerPayouts,
            amount: "23.01",
            balanceCreditAmount: "0.00",
            processorAmount: "23.01",
            marketplaceSalesFeeAmount: "0.00",
            currencyCode: "usd",
            processorName: "stripe",
            processorPaymentReference: "pi_synthetic_capture",
            processorStatus: "requires_capture",
            createdAt: credit.postedAt,
          },
        },
        {
          eventId: "evt_capture_captured" as never,
          eventType: "payments.payment-captured",
          occurredAt: credit.postedAt as never,
          payload: {
            paymentId: credit.paymentId,
            buyerAccountId: "acc_buyer",
            balanceCreditAmount: "0.00",
            currencyCode: "usd",
            processorStatus: "succeeded",
            capturedAt: credit.postedAt,
            sellerPayouts,
          },
        },
      ],
    });
    return toTransportEvent(events[1]!);
  }
  async function debit(wallets: WalletServices, amount = "15.00") {
    await wallets.postEntry(
      {
        accountId: credit.accountId,
        ledgerEntryId: "led_capture_debit" as never,
        kind: "refund",
        direction: "debit",
        amount,
        fundsStatus: "available",
        allowNegativeBalance: true,
      },
      context,
    );
  }
  async function walletHistory() {
    return createPostgresEventStore({ pool: pools.settlement }).readStream({
      streamId: `settlement.wallet-${credit.accountId}`,
    });
  }

  async function reserveFacts() {
    const result = await pools.settlement.query<{
      fact_id: string;
      fact_kind: string;
      order_id: string;
      payment_id: string;
      payment_stream_version: number;
      protection_amount: string;
      allowance_amount: string;
      overage_amount: string;
      recorded_at: Date;
    }>(`SELECT fact_id, fact_kind, order_id, payment_id, payment_stream_version,
               protection_amount::text, allowance_amount::text, overage_amount::text, recorded_at
        FROM settlement_protection_reserve_facts ORDER BY fact_id`);
    return result.rows;
  }

  it("converges overlapping captured-payment deliveries to one unchanged reserve contribution", async () => {
    const captured = await appendCapture();
    const first = runtime();
    const second = runtime();
    let arrivals = 0;
    let releaseInserts!: () => void;
    const bothAtInsert = new Promise<void>((resolve) => {
      releaseInserts = resolve;
    });
    function deliverWithCoordinatedInsert(candidate: ReturnType<typeof runtime>) {
      const db: PgQueryable = {
        query: async <Row = Record<string, unknown>>(sql: string, values?: readonly unknown[]) => {
          if (sql.includes("INSERT INTO settlement_protection_reserve_facts")) {
            arrivals += 1;
            if (arrivals === 2) releaseInserts();
            await bothAtInsert;
          }
          return candidate.db.query<Row>(sql, values);
        },
      };
      return buildSettlementPaymentInputProjectionHandlers(db, candidate.wallets)["payments.payment-captured"]!(
        captured,
      );
    }
    await Promise.all([deliverWithCoordinatedInsert(first), deliverWithCoordinatedInsert(second)]);
    expect(arrivals).toBe(2);
    expect(await reserveFacts()).toEqual([
      {
        fact_id: "protection_contribution_pay_capture_ord_capture",
        fact_kind: "contribution",
        order_id: "ord_capture",
        payment_id: "pay_capture",
        payment_stream_version: 2,
        protection_amount: "0.01",
        allowance_amount: "0.01",
        overage_amount: "0.00",
        recorded_at: new Date(credit.postedAt),
      },
    ]);
  });

  it.each([
    ["order key", "protection_contribution_pay_other_ord_capture", "ord_capture", "pay_other", "0.01", "0.01", "0.00"],
    [
      "fact primary key",
      "protection_contribution_pay_capture_ord_capture",
      "ord_other",
      "pay_capture",
      "0.01",
      "0.01",
      "0.00",
    ],
    [
      "amounts",
      "protection_contribution_pay_capture_ord_capture",
      "ord_capture",
      "pay_capture",
      "0.02",
      "0.01",
      "0.01",
    ],
  ])(
    "classifies a mismatched reserve contribution at the %s without replacing it",
    async (_key, factId, orderId, paymentId, amount, allowance, overage) => {
      await pools.settlement.query(
        `INSERT INTO settlement_protection_reserve_facts
         (fact_id, fact_kind, order_id, payment_id, payment_stream_version,
          protection_amount, allowance_amount, overage_amount, recorded_at)
       VALUES ($1, 'contribution', $2, $3, 2, $4, $5, $6, $7)`,
        [factId, orderId, paymentId, amount, allowance, overage, credit.postedAt],
      );
      const before = await reserveFacts();
      const captured = await appendCapture();
      const { subscription } = runtime();
      await expect(subscription.handlers["payments.payment-captured"]!(captured)).rejects.toThrow(
        /reserve contribution.*operator review required/,
      );
      expect(await reserveFacts()).toEqual(before);
      const creditedOnce = await walletHistory();
      await expect(subscription.handlers["payments.payment-captured"]!(captured)).rejects.toThrow(
        /reserve contribution.*operator review required/,
      );
      expect(await walletHistory()).toEqual(creditedOnce);
      expect(await reserveFacts()).toEqual(before);
    },
  );

  it("seller capture credit survives balance changes and subscription reset", async () => {
    const first = runtime();
    const captured = await appendCapture();
    await drainSubscriptionRunners([first.runner], runContext);
    expect(first.runner.getStatus().poisonEventCount).toBe(0);
    const original = await first.wallets.loadWalletState(credit.accountId);
    expect(original.totalCreditedAmount).toBe("23.00");
    expect(original.entries.map((entry) => [entry.ledgerEntryId, entry.amount, entry.currencyCode])).toEqual([
      ["led_sale_pay_capture_ord_capture", "20.00", "usd"],
      ["led_shipping_allowance_pay_capture_ord_capture", "3.00", "usd"],
    ]);
    await debit(first.wallets);
    const before = await walletHistory();
    // Direct duplicate delivery bypasses the application ledger; reset then removes that ledger too.
    await first.subscription.handlers["payments.payment-captured"]!(captured);
    await first.runner.reset(runContext);
    const applications = await pools.settlement.query(
      "SELECT event_id FROM event_subscription_applications WHERE projection_key = $1",
      [first.runner.checkpointKey],
    );
    expect(applications.rows).toEqual([]);
    const rebooted = runtime();
    await drainSubscriptionRunners([rebooted.runner], runContext);
    expect(rebooted.runner.getStatus().poisonEventCount).toBe(0);
    expect(await walletHistory()).toEqual(before);
    const replayed = await rebooted.wallets.loadWalletState(credit.accountId);
    expect(replayed.totalCreditedAmount).toBe("23.00");
    expect(replayed.availableBalanceAmount).toBe("-15.00");
    expect(replayed.pendingBalanceAmount).toBe("23.00");
  });

  it("seller capture credit atomicity and legacy convergence: database rollback and concurrent delivery", async () => {
    const first = runtime();
    await debit(first.wallets);
    const before = await walletHistory();
    await pools.settlement.query(`CREATE FUNCTION reject_capture_offset() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.payload->>'ledgerEntryId' = 'led_sale_pay_capture_ord_capture' THEN
          RAISE EXCEPTION 'injected seller capture offset failure';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER reject_capture_offset BEFORE INSERT ON event_store_events
      FOR EACH ROW EXECUTE FUNCTION reject_capture_offset();`);
    await expect(first.wallets.creditSellerCapture(credit, context)).rejects.toThrow();
    expect(await walletHistory()).toEqual(before);
    expect((await first.wallets.loadWalletState(credit.accountId)).totalCreditedAmount).toBe("0.00");
    await pools.settlement.query(
      "DROP TRIGGER reject_capture_offset ON event_store_events; DROP FUNCTION reject_capture_offset();",
    );
    const captured = await appendCapture();
    const second = runtime();
    await Promise.all([
      first.subscription.handlers["payments.payment-captured"]!(captured),
      second.subscription.handlers["payments.payment-captured"]!(captured),
    ]);
    const state = await first.wallets.loadWalletState(credit.accountId);
    expect(state.totalCreditedAmount).toBe("23.00");
    expect(state.availableBalanceAmount).toBe("0.00");
    expect(state.pendingBalanceAmount).toBe("8.00");
    expect(
      state.entries
        .filter((entry) => entry.direction === "credit")
        .map((entry) => entry.ledgerEntryId)
        .sort(),
    ).toEqual([
      "led_sale_pay_capture_ord_capture",
      "led_sale_pay_capture_ord_capture_pending",
      "led_shipping_allowance_pay_capture_ord_capture",
    ]);
    const complete = await walletHistory();
    await drainSubscriptionRunners([first.runner], runContext);
    expect(first.runner.getStatus().poisonEventCount).toBe(0);
    expect(await walletHistory()).toEqual(complete);
  });

  it("makes mismatched legacy evidence operator-visible without further money", async () => {
    const { wallets, runner } = runtime();
    await wallets.postEntry(
      {
        ...credit,
        ledgerEntryId: "led_sale_pay_capture_ord_capture" as never,
        direction: "credit",
        fundsStatus: "pending",
        amount: "19.99",
      },
      context,
    );
    const before = await walletHistory();
    await appendCapture();
    await drainSubscriptionRunners([runner], runContext);
    expect(runner.getStatus().poisonEventCount).toBe(1);
    const failure = await pools.settlement.query<{ error_message: string }>(
      "SELECT error_message FROM event_subscription_applications WHERE projection_key = $1 AND status = 'poison'",
      [runner.checkpointKey],
    );
    expect(failure.rows).toHaveLength(1);
    expect(failure.rows[0]!.error_message).toContain("led_sale_pay_capture_ord_capture");
    expect(failure.rows[0]!.error_message).toContain("operator review required");
    expect(await walletHistory()).toEqual(before);
  });

  type SoldOrder = Readonly<{ orderId: string; seller: string; item: string; shipping: string; paid: string }>;
  type Sale = Readonly<{ paymentId: string; orders: readonly SoldOrder[] }>;
  const soldAt = "2026-12-01T00:00:00.000Z";
  const refundedAt = "2026-12-01T01:00:00.000Z";
  // Before any clearance window has passed, and after all of them have.
  const soon = "2026-12-01T02:00:00.000Z";
  const muchLater = "2026-12-20T00:00:00.000Z";
  const saleA: Sale = {
    paymentId: "pay_a",
    orders: [{ orderId: "ord_a", seller: "acc_seller", item: "47.00", shipping: "3.00", paid: "55.00" }],
  };
  const saleB: Sale = {
    paymentId: "pay_b",
    orders: [{ orderId: "ord_b", seller: "acc_seller", item: "75.00", shipping: "5.00", paid: "88.00" }],
  };
  const creditsOf = (paymentId: string, orderId: string) => [
    `led_sale_${paymentId}_${orderId}`,
    `led_shipping_allowance_${paymentId}_${orderId}`,
  ];

  /** Sales, refunds and holds as Payments states them, and the wallets they leave behind. */
  function sellerFunds() {
    const services = settlementModule.createServices(createProjectionAwarePool(pools.settlement), {});
    const settlementStore = createPostgresEventStore({ pool: pools.settlement });
    const paymentsStore = createPostgresEventStore({ pool: pools.payments });
    const paymentHandlers = [
      buildSettlementPaymentInputProjectionHandlers(services.db, services.wallets, services.protectionCoverage),
      buildSettlementSupportHoldProjectionHandlers(services.db),
    ];
    const ownHandlers = {
      ...buildWalletProjectionHandlers(pools.settlement),
      ...buildProtectionCoverageProjectionHandlers(pools.settlement),
    };
    const projected = new Map<string, number>();
    let facts = 0;

    async function project() {
      const streams = await pools.settlement.query<{ stream_id: string }>(
        "SELECT stream_id FROM event_store_streams ORDER BY stream_id",
      );
      for (const { stream_id: streamId } of streams.rows) {
        const history = await settlementStore.readStream({ streamId });
        for (const event of history.slice(projected.get(streamId) ?? 0))
          await ownHandlers[event.eventType]?.(toTransportEvent(event));
        projected.set(streamId, history.length);
      }
    }
    async function deliver(paymentId: string, eventType: string, payload: Record<string, unknown>) {
      const events = await paymentsStore.appendToStream({
        streamId: `payments.payment-${paymentId}`,
        expectedVersion: "any",
        context,
        events: [{ eventId: `evt_funds_${++facts}` as never, eventType, payload: payload as never }],
      });
      const event = toTransportEvent(events[0]!);
      for (const handlers of paymentHandlers) await handlers[eventType]?.(event);
      await project();
    }
    const paid = (sale: Sale) => sale.orders.reduce((sum, order) => sum + Number(order.paid), 0).toFixed(2);
    const about = (sale: Sale) => ({
      paymentId: sale.paymentId,
      buyerAccountId: "acc_buyer",
      orderIds: sale.orders.map((order) => order.orderId),
      currencyCode: "usd",
      sellerPayouts: sale.orders.map((order) => ({
        orderId: order.orderId,
        sellerAccountId: order.seller,
        sellerItemNetAmount: order.item,
        protectionAllowanceAmount: "0.00",
        protectionAmount: "0.00",
        protectionOverageAmount: "0.00",
        shippingAllowanceAmount: order.shipping,
        sellerShippingPayoutAmount: order.shipping,
        sellerPayoutAmount: (Number(order.item) + Number(order.shipping)).toFixed(2),
      })),
    });

    return {
      wallets: services.wallets,
      settlementStore,
      project,
      async sell(sale: Sale) {
        await deliver(sale.paymentId, "payments.payment-created", {
          ...about(sale),
          amount: paid(sale),
          balanceCreditAmount: "0.00",
          processorAmount: paid(sale),
          marketplaceSalesFeeAmount: "0.00",
          processorName: "stripe",
          processorPaymentReference: `pi_${sale.paymentId}`,
          processorStatus: "requires_capture",
          createdAt: soldAt,
        });
        await deliver(sale.paymentId, "payments.payment-captured", {
          ...about(sale),
          balanceCreditAmount: "0.00",
          processorStatus: "succeeded",
          capturedAt: soldAt,
        });
      },
      warnOfFraud: (sale: Sale) =>
        deliver(sale.paymentId, "payments.payment-fraud-warning-received", {
          ...about(sale),
          earlyFraudWarningId: `issfr_${sale.paymentId}`,
          receivedAt: soldAt,
        }),
      dispute: (sale: Sale) =>
        deliver(sale.paymentId, "payments.payment-disputed", {
          ...about(sale),
          providerDisputeId: `dp_${sale.paymentId}`,
          amount: paid(sale),
          processorStatus: "disputed",
          disputeStatus: "needs_response",
          disputeMessage: null,
          disputeLifecycleState: "opened",
          disputedAt: refundedAt,
        }),
      /** Refunds `amount` more of one order, which makes `total` of it so far. */
      refund: (sale: Sale, orderId: string, amount: string, total = amount, refundId: string | null = null) =>
        deliver(sale.paymentId, "payments.payment-refunded", {
          ...about(sale),
          refundId,
          amount,
          refundedAmount: total,
          processorStatus: "refunded",
          refundedAt,
          orderRefundAmounts: [{ orderId, amount }],
          refundedOrderAmounts: [{ orderId, amount: total }],
          orderRefundCaps: sale.orders.map((order) => ({ orderId: order.orderId, amount: order.paid })),
        }),
      /** A refund Support authorized, `platform` of it paid from the protection reserve. */
      async authorize(sale: Sale, refundId: string, seller: string, platform: string) {
        await pools.settlement.query(
          `INSERT INTO settlement_protection_reserve_facts
             (fact_id, fact_kind, order_id, payment_id, payment_stream_version,
              protection_amount, allowance_amount, overage_amount, recorded_at)
           VALUES ('fact_pool', 'contribution', 'ord_pool', 'pay_pool', 1, 500, 500, 0, $1)`,
          [soldAt],
        );
        const coverage = {
          coverageId: "cov_01JZ6DKP7S7Z4AZ5N5E6K7M8N9",
          remedyId: "rmd_01JZ6DKP7S7Z4AZ5N5E6K7M8NA",
        };
        await expect(
          services.protectionCoverage.reserve(
            {
              ...coverage,
              supportRequestId: "sup_01JZ6DKP7S7Z4AZ5N5E6K7M8NB",
              requestedAmount: platform,
              currencyCode: "usd",
              policyVersion: "coverage-policy-2026-07",
              reasonCode: "fault-indeterminate",
            },
            context,
          ),
        ).resolves.toMatchObject({ outcome: "reserved" });
        await deliver(sale.paymentId, "payments.refund-requested", {
          ...about(sale),
          refundId,
          amount: (Number(seller) + Number(platform)).toFixed(2),
          reason: "support",
          processorName: "stripe",
          requestedAt: refundedAt,
          causation: {
            ...coverage,
            allocation: {
              sellerFundedAmount: seller,
              platformFundedAmount: platform,
              currencyCode: "usd",
              fundingKind: Number(seller) === 0 ? "platform-funded" : "split",
            },
          },
        });
      },
      async deliverOrder(orderId: string) {
        await pools.settlement.query(
          `INSERT INTO settlement_order_fulfillment_sources
             (shipment_id, order_id, buyer_account_id, seller_account_id, status, created_at, updated_at, delivered_at)
           VALUES ($1, $2, 'acc_buyer', 'acc_seller', 'delivered', $3, $3, $3)`,
          [`shp_${orderId}`, orderId, soldAt],
        );
      },
      async release(now: string, claimOwnerId?: string) {
        const result = await services.wallets.releaseMaturePendingSaleCredits(
          { now, claimOwnerId, claimTtlMs: claimOwnerId ? 120_000 : undefined },
          context,
        );
        await project();
        return result;
      },
      /** What the job would release, which must not depend on whether it claims. */
      async due(now: string) {
        const window = { now, baseClearanceDays: 2, extendedClearanceDays: 7, highValueThresholdAmount: "250.00" };
        const ids = async (claim: object) =>
          (await listPendingCreditEntriesMaturedBy(pools.settlement, { ...window, ...claim }))
            .map((entry) => entry.ledger_entry_id)
            .sort();
        const unclaimed = await ids({});
        expect(await ids({ claimOwnerId: "worker-due", claimTtlMs: 120_000 })).toEqual(unclaimed);
        await pools.settlement.query("DELETE FROM settlement_work_claims");
        return unclaimed;
      },
      async cleared() {
        return (await walletHistory())
          .filter((event) => event.eventType === "settlement.wallet.ledger-entry-available-recorded")
          .map((event) => (event.payload as { ledgerEntryId: string }).ledgerEntryId)
          .sort();
      },
      async balances(account = "acc_seller") {
        const { rows } = await pools.settlement.query<{ pending: string; available: string }>(
          `SELECT pending_balance_amount::text AS pending, available_balance_amount::text AS available
           FROM settlement_wallet_pages WHERE account_id = $1`,
          [account],
        );
        const state = await services.wallets.loadWalletState(account as never);
        expect(rows).toEqual([{ pending: state.pendingBalanceAmount, available: state.availableBalanceAmount }]);
        return rows[0]!;
      },
      held: () => getAccountActiveSupportHoldAmount(pools.settlement, "acc_seller"),
    };
  }

  it.each([
    ["without a fraud warning", false],
    ["with a fraud warning", true],
  ])("a sale refunded in full before delivery costs the seller no other sale, %s", async (_case, warned) => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    if (warned) await funds.warnOfFraud(saleA);
    expect(await funds.due(muchLater)).toEqual([]);
    await funds.refund(saleA, "ord_a", "55.00");
    expect(await funds.balances()).toEqual({ pending: "50.00", available: "-50.00" });

    // The refund decides, not delivery, the clearance window or the hold.
    expect(await funds.due(soon)).toEqual(creditsOf("pay_a", "ord_a"));
    await funds.release(soon, "worker-a");
    expect(await funds.balances()).toEqual({ pending: "0.00", available: "0.00" });
    expect(await funds.held()).toBe("0.00");

    await funds.sell(saleB);
    await funds.deliverOrder("ord_b");
    expect(await funds.due(soon)).toEqual([]);
    await funds.release(muchLater, "worker-a");
    expect(await funds.balances()).toEqual({ pending: "0.00", available: "80.00" });

    // Another run finds nothing and posts nothing.
    const before = await walletHistory();
    expect(await funds.release(muchLater, "worker-a")).toEqual({ released: 0, skipped: 0 });
    expect(await walletHistory()).toEqual(before);
  });

  it("repairs a wallet whose later sale already paid for an earlier refund", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.warnOfFraud(saleA);
    await funds.refund(saleA, "ord_a", "55.00");
    // The next sale is split: 50.00 of it pays the debt, and the rest cleared as usual.
    await funds.sell(saleB);
    for (const [ledgerEntryId, amount] of [
      ["led_sale_pay_b_ord_b_pending", "25.00"],
      ["led_shipping_allowance_pay_b_ord_b", "5.00"],
    ] as const)
      await funds.settlementStore.appendToStream({
        streamId: "settlement.wallet-acc_seller",
        expectedVersion: "any",
        context,
        events: [
          {
            eventId: `evt_released_${ledgerEntryId}` as never,
            eventType: "settlement.wallet.ledger-entry-available-recorded",
            payload: { accountId: "acc_seller", ledgerEntryId, amount, availableAt: soon },
          },
        ],
      });
    await funds.project();
    expect(await funds.balances()).toEqual({ pending: "50.00", available: "30.00" });

    await funds.release(muchLater);
    expect(await funds.balances()).toEqual({ pending: "0.00", available: "80.00" });
    const before = await walletHistory();
    await funds.release(muchLater);
    expect(await walletHistory()).toEqual(before);
  });

  it("clears a refunded sale whose own proceeds had partly paid an earlier debt", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.refund(saleA, "ord_a", "55.00");
    await funds.sell(saleB);
    await funds.refund(saleB, "ord_b", "88.00");
    expect(await funds.balances()).toEqual({ pending: "80.00", available: "-80.00" });
    expect(await funds.due(soon)).toEqual(
      [...creditsOf("pay_a", "ord_a"), "led_sale_pay_b_ord_b_pending", "led_shipping_allowance_pay_b_ord_b"].sort(),
    );
    await funds.release(soon);
    expect(await funds.balances()).toEqual({ pending: "0.00", available: "0.00" });
  });

  it("does not withhold a refunded sale whose proceeds were already available", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.sell(saleB);
    await funds.deliverOrder("ord_a");
    await funds.deliverOrder("ord_b");
    await funds.release(muchLater);
    await funds.warnOfFraud(saleA);
    expect(await funds.held()).toBe("50.00");

    // Partly refunded, what is left of it stays withheld.
    await funds.refund(saleA, "ord_a", "22.00");
    expect(await funds.balances()).toEqual({ pending: "0.00", available: "110.00" });
    expect(await funds.held()).toBe("30.00");
    await funds.refund(saleA, "ord_a", "33.00", "55.00");
    expect(await funds.balances()).toEqual({ pending: "0.00", available: "80.00" });
    expect(await funds.held()).toBe("0.00");

    // One order's refund never lowers what is withheld for another.
    await funds.warnOfFraud(saleB);
    expect(await funds.held()).toBe("80.00");
  });

  it("keeps a partly refunded sale pending until its refunds add up to all of it", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.warnOfFraud(saleA);
    await funds.refund(saleA, "ord_a", "18.33");
    await funds.refund(saleA, "ord_a", "36.66", "54.99");
    expect(await funds.due(muchLater)).toEqual([]);
    await funds.release(muchLater);
    expect(await funds.cleared()).toEqual([]);
    await funds.refund(saleA, "ord_a", "0.01", "55.00");
    await funds.release(soon);
    expect(await funds.cleared()).toEqual(creditsOf("pay_a", "ord_a"));
    expect(await funds.balances()).toEqual({ pending: "0.00", available: "0.00" });
  });

  it.each([
    ["all of", "0.00", "55.00", "0.00"],
    ["part of", "20.00", "35.00", "-20.00"],
  ])("keeps proceeds pending when the platform paid %s the refund", async (_case, seller, platform, available) => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.authorize(saleA, "rfd_1", seller, platform);
    await funds.refund(saleA, "ord_a", "55.00", "55.00", "rfd_1");
    expect((await pools.settlement.query("SELECT status FROM settlement_protection_coverage")).rows).toEqual([
      { status: "settled" },
    ]);
    expect(await funds.due(muchLater)).toEqual([]);
    expect(await funds.balances()).toEqual({ pending: "50.00", available });
    // It clears as any other sale does.
    await funds.deliverOrder("ord_a");
    expect(await funds.due(soon)).toEqual([]);
    expect(await funds.due(muchLater)).toEqual(creditsOf("pay_a", "ord_a"));
  });

  it("never costs a seller more than a cancellation when the platform pays part of a full refund", async () => {
    const funds = sellerFunds();
    await funds.sell(saleB);
    await funds.sell(saleA);
    await funds.refund(saleB, "ord_b", "88.00");
    expect(await funds.balances()).toEqual({ pending: "130.00", available: "-80.00" });

    // 5.00 of the 55.00 the buyer paid never reached the seller, so 52.00 is more than the sale brought in.
    await funds.authorize(saleA, "rfd_1", "52.00", "3.00");
    await funds.refund(saleA, "ord_a", "55.00", "55.00", "rfd_1");
    expect(await funds.balances()).toEqual({ pending: "130.00", available: "-130.00" });
    expect(
      (
        await pools.settlement.query(
          `SELECT reconciliation_status AS status, seller_posted_amount::text AS seller,
                  platform_settled_amount::text AS platform
           FROM settlement_refund_liability_allocations`,
        )
      ).rows,
    ).toEqual([{ status: "reconciled", seller: "50.00", platform: "3.00" }]);
  });

  it("charges a shared refund only to the seller whose order was refunded", async () => {
    const funds = sellerFunds();
    const shared: Sale = {
      paymentId: "pay_shared",
      orders: [
        { orderId: "ord_1", seller: "acc_seller", item: "47.00", shipping: "3.00", paid: "55.00" },
        { orderId: "ord_2", seller: "acc_other", item: "47.00", shipping: "3.00", paid: "55.00" },
      ],
    };
    await funds.sell(shared);
    await funds.authorize(shared, "rfd_1", "20.00", "35.00");
    await funds.refund(shared, "ord_1", "55.00", "55.00", "rfd_1");
    expect(await funds.balances()).toEqual({ pending: "50.00", available: "-20.00" });
    expect(await funds.balances("acc_other")).toEqual({ pending: "50.00", available: "0.00" });
  });

  it("clears only the refunded order of a payment to two sellers", async () => {
    const funds = sellerFunds();
    const shared: Sale = {
      paymentId: "pay_shared",
      orders: [
        { orderId: "ord_1", seller: "acc_seller", item: "47.00", shipping: "3.00", paid: "55.00" },
        { orderId: "ord_2", seller: "acc_other", item: "47.00", shipping: "3.00", paid: "55.00" },
      ],
    };
    await funds.sell(shared);
    await funds.sell(saleA);
    await funds.refund(shared, "ord_1", "55.00");
    expect(await funds.due(muchLater)).toEqual(creditsOf("pay_shared", "ord_1"));
    await funds.release(soon);
    expect(await funds.balances()).toEqual({ pending: "50.00", available: "0.00" });
    expect(await funds.balances("acc_other")).toEqual({ pending: "50.00", available: "0.00" });
  });

  it("counts neither a chargeback nor a refund of something else as this sale's refund", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.dispute(saleA);
    for (const [id, about] of [
      ["payment", { orderId: "ord_a", paymentId: "pay_other" }],
      ["order", { orderId: "ord_other", paymentId: "pay_a" }],
      ["unnamed", { orderId: null, paymentId: null }],
    ] as const)
      await funds.wallets.postEntry(
        {
          accountId: credit.accountId,
          ledgerEntryId: `led_refund_${id}` as never,
          kind: "refund",
          direction: "debit",
          amount: "50.00",
          fundsStatus: "available",
          allowNegativeBalance: true,
          ...(about as object),
        },
        context,
      );
    await funds.project();
    expect(await funds.due(muchLater)).toEqual([]);

    // Its own refund clears it, and the chargeback's debit stays as it was.
    await funds.refund(saleA, "ord_a", "55.00");
    await funds.release(soon);
    expect(await funds.balances()).toEqual({ pending: "0.00", available: "-200.00" });
  });

  it("clears each refunded credit once when release jobs overlap", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.refund(saleA, "ord_a", "55.00");
    const runs = await Promise.allSettled(
      ["worker-a", "worker-b", undefined, undefined].map((claimOwnerId) =>
        funds.wallets.releaseMaturePendingSaleCredits(
          { now: soon, claimOwnerId, claimTtlMs: claimOwnerId ? 120_000 : undefined },
          context,
        ),
      ),
    );
    // A run that loses the wallet's version stops, and leaves the rest to the next.
    for (const run of runs)
      if (run.status === "rejected") expect(run.reason).toMatchObject({ code: "concurrency_conflict" });
    await funds.project();
    await funds.release(soon);
    expect(await funds.cleared()).toEqual(creditsOf("pay_a", "ord_a"));
    expect(await funds.balances()).toEqual({ pending: "0.00", available: "0.00" });
  });
});
