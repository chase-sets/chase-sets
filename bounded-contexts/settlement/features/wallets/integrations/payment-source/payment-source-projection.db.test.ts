import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
  createSubscriptionRunner,
  drainSubscriptionRunners,
  rebuildProjectionGroup,
  resolveModuleProjectionGroups,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import { toTransportEvent, type TransportEvent } from "@chase-sets/event-core/transport";
import { module as paymentsModule } from "@chase-sets/payments";
import { createProjectionGroupWorkerRunner } from "@chase-sets/platform-runtime/worker";
import { parseIsoUtcTimestamp } from "@chase-sets/primitives/iso-utc-timestamp";
import { module as settlementModule } from "../../../../index";
import { buildProtectionCoverageProjectionHandlers } from "../../../protection-coverage/read-model/protection-coverage-projection";
import type { WalletServices } from "../../api/runtime";
import { buildWalletProjectionHandlers } from "../../read-model/projection";
import { getAccountActiveSupportHoldAmount, listPendingCreditEntriesMaturedBy } from "../../read-model/queries";
import { buildSettlementSupportHoldReleaseProjectionHandlers } from "../support-source/support-hold-release-projection";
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
  const coveredRequest = "sup_01JZ6DKP7S7Z4AZ5N5E6K7M8NB";
  type HoldSource = "payments" | "support" | "settlement";
  const holdSourceOrders: readonly (readonly HoldSource[])[] = [
    ["payments", "support", "settlement"],
    ["payments", "settlement", "support"],
    ["support", "payments", "settlement"],
    ["support", "settlement", "payments"],
    ["settlement", "payments", "support"],
    ["settlement", "support", "payments"],
  ];
  /** The two groups that decide a hold, and the tables each of them owns. */
  const holdTables = {
    "settlement-support-hold-projection": "settlement_support_holds",
    "settlement-support-hold-release-projection":
      "settlement_support_hold_releases, settlement_support_hold_operator_releases, settlement_support_hold_release_waits, settlement_support_hold_release_facts",
  } as const;
  type HoldGroup = keyof typeof holdTables;
  const holdGroups = Object.keys(holdTables) as HoldGroup[];
  const creditsOf = (paymentId: string, orderId: string) => [
    `led_sale_${paymentId}_${orderId}`,
    `led_shipping_allowance_${paymentId}_${orderId}`,
  ];
  /** The ids of the refund debits one payment left in the seller's wallet, in the order they were posted. */
  const refundsOf = async (paymentId: string) =>
    (await walletHistory())
      .map(({ payload }) => (payload as { ledgerEntryId?: string }).ledgerEntryId ?? "")
      .filter((id, index, ids) => id.startsWith(`led_refund_${paymentId}_`) && ids.indexOf(id) === index);

  /**
   * Sales, refunds and holds as Payments states them, and the wallets they leave behind.
   * The holds follow each fact at once, or only when a test runs their workers.
   */
  function sellerFunds(holdsFollow: "each fact" | "their workers" = "each fact") {
    let operatorAccounts: readonly string[] | Error = [];
    const services = settlementModule.createServices(createProjectionAwarePool(pools.settlement), {
      operatorAccounts: {
        async listAccountIdsForUser(userId: string) {
          if (operatorAccounts instanceof Error) throw operatorAccounts;
          return userId === "usr_operator" ? operatorAccounts : [];
        },
      },
    });
    const settlementStore = createPostgresEventStore({ pool: pools.settlement });
    const paymentsStore = createPostgresEventStore({ pool: pools.payments });
    const paymentHandlers = buildSettlementPaymentInputProjectionHandlers(
      services.db,
      services.wallets,
      services.protectionCoverage,
    );
    const holdHandlers: Readonly<Record<HoldGroup, ProjectorHandlerMap>> = {
      "settlement-support-hold-projection": buildSettlementSupportHoldProjectionHandlers(services.db),
      "settlement-support-hold-release-projection": buildSettlementSupportHoldReleaseProjectionHandlers(services.db),
    };
    const ownHandlers = {
      ...buildWalletProjectionHandlers(pools.settlement),
      ...buildProtectionCoverageProjectionHandlers(pools.settlement),
    };
    const projected = new Map<string, number>();
    const holdFacts: { source: HoldSource; event: TransportEvent }[] = [];
    const requestOrders = new Map<string, string>();
    let facts = 0;

    async function hold(source: HoldSource, event: TransportEvent) {
      if (holdsFollow !== "each fact") return;
      holdFacts.push({ source, event });
      for (const group of holdGroups) await holdHandlers[group][event.type]?.(event);
    }
    async function redeliverHoldFacts(group: HoldGroup, source?: HoldSource) {
      for (const fact of holdFacts)
        if (!source || fact.source === source) await holdHandlers[group][fact.event.type]?.(fact.event);
    }

    async function project() {
      const streams = await pools.settlement.query<{ stream_id: string }>(
        "SELECT stream_id FROM event_store_streams ORDER BY stream_id",
      );
      for (const { stream_id: streamId } of streams.rows) {
        const history = await settlementStore.readStream({ streamId });
        for (const stored of history.slice(projected.get(streamId) ?? 0)) {
          const event = toTransportEvent(stored);
          await ownHandlers[event.type]?.(event);
          await hold("settlement", event);
        }
        projected.set(streamId, history.length);
      }
    }
    async function append(streamId: string, eventType: string, payload: Record<string, unknown>) {
      const events = await paymentsStore.appendToStream({
        streamId,
        expectedVersion: "any",
        context,
        events: [{ eventId: `evt_funds_${++facts}` as never, eventType, payload: payload as never }],
      });
      await pools.payments.query("UPDATE event_store_events SET recorded_at = occurred_at WHERE event_id = $1", [
        events[0]!.eventId,
      ]);
      const event = toTransportEvent(events[0]!);
      const sourceTime = [
        payload.refundedAt,
        payload.capturedAt,
        payload.createdAt,
        payload.requestedAt,
        payload.receivedAt,
      ].find((value): value is string => typeof value === "string");
      return sourceTime
        ? {
            ...event,
            timing: {
              ...event.timing,
              occurredAt: parseIsoUtcTimestamp(sourceTime),
              recordedAt: parseIsoUtcTimestamp(sourceTime),
            },
          }
        : event;
    }
    async function deliver(paymentId: string, eventType: string, payload: Record<string, unknown>) {
      const event = await append(`payments.payment-${paymentId}`, eventType, payload);
      await paymentHandlers[eventType]?.(event);
      await hold("payments", event);
      await project();
    }
    async function support(supportRequestId: string, name: string, payload: Record<string, unknown>) {
      const event = await append(`support.support-request-${supportRequestId}`, `support.support-request.${name}`, {
        supportRequestId,
        ...payload,
      });
      await hold("support", event);
    }
    /** Every hold ever placed: what placed it, and that it still holds or why it let go. */
    async function holds() {
      const { rows } = await pools.settlement.query<{ hold: string }>(
        `SELECT hold.flow_type || ': '
                || COALESCE(
                  ended.release_reason,
                  CASE WHEN NOT hold.active THEN hold.release_reason
                       WHEN by_operator.release_reason IS NOT NULL THEN 'operator: ' || by_operator.release_reason
                       ELSE 'held' END
                ) AS hold
         FROM settlement_support_holds hold
         LEFT JOIN settlement_support_hold_releases ended USING (support_request_id)
         LEFT JOIN settlement_support_hold_operator_releases by_operator
           ON by_operator.support_request_id = hold.support_request_id
           AND by_operator.hold_stream_version = hold.last_stream_version`,
      );
      return rows.map((row) => row.hold).sort();
    }
    const holdRows = async () => [
      ...(await pools.settlement.query("SELECT * FROM settlement_support_holds ORDER BY support_request_id")).rows,
      ...(await pools.settlement.query("SELECT * FROM settlement_support_hold_releases ORDER BY support_request_id"))
        .rows,
      ...(
        await pools.settlement.query(
          "SELECT * FROM settlement_support_hold_operator_releases ORDER BY support_request_id, hold_stream_version",
        )
      ).rows,
    ];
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
      /** What the provider says of a dispute, which Payments reads as created, updated, won or lost. */
      dispute: (
        sale: Sale,
        status = "needs_response",
        providerDisputeId = `dp_${sale.paymentId}`,
        {
          amount = paid(sale),
          at = refundedAt,
          fundsWithdrawn,
        }: Readonly<{ amount?: string; at?: string; fundsWithdrawn?: false }> = {},
      ) =>
        deliver(sale.paymentId, "payments.payment-disputed", {
          ...about(sale),
          providerDisputeId,
          amount,
          processorStatus: "disputed",
          disputeStatus: "charge.dispute.updated",
          disputeMessage: status,
          disputeLifecycleState: status === "warning_closed" ? "won" : /^(won|lost)$/.test(status) ? status : "updated",
          disputedAt: at,
          ...(fundsWithdrawn === false ? { fundsWithdrawn } : {}),
        }),
      askSupport: (supportRequestId: string, sale: Sale) => {
        requestOrders.set(supportRequestId, sale.orders[0]!.orderId);
        return support(supportRequestId, "opened", {
          orderId: sale.orders[0]!.orderId,
          buyerAccountId: "acc_buyer",
          sellerAccountId: sale.orders[0]!.seller,
          flowType: "item-not-received",
          status: "open",
          openedAt: refundedAt,
        });
      },
      resolveSupport: (supportRequestId: string, resolutionType: string) =>
        support(supportRequestId, "resolved", {
          orderId: requestOrders.get(supportRequestId),
          resolution: { resolutionType, resolvedAt: refundedAt },
        }),
      releaseRemedy: (supportRequestId: string, remedyId: string, coverageId: string | null) =>
        support(supportRequestId, "refund-released.v1", { remedyId, coverageId }),
      closeSupport: (supportRequestId: string) => support(supportRequestId, "closed", { closedAt: refundedAt }),
      holds,
      holdRows,
      operatorHolds: async () => (await services.supportHoldOperatorRelease.list("acc_seller")).items,
      /** An operator's release of a hold as they saw it, and what follows from its event. */
      async operatorRelease(
        seen: Readonly<{ support_request_id: string; hold_version: number }>,
        reason = "checked",
        forAccountId = "acc_platform",
        belongsTo: readonly string[] | Error = [forAccountId],
      ) {
        operatorAccounts = belongsTo;
        const result = await services.supportHoldOperatorRelease.release(
          {
            accountId: "acc_seller",
            supportRequestId: seen.support_request_id,
            holdVersion: seen.hold_version,
            reason,
          },
          { ...context, audit: { performedByUserId: "usr_operator" as never, forAccountId: forAccountId as never } },
        );
        await project();
        return result;
      },
      /**
       * The holds as they stand, which neither a second delivery of every fact nor a
       * rebuild of either group, reading the three sources in any order, changes.
       */
      async settledHolds() {
        const settled = await holds();
        const rows = await holdRows();
        for (const group of holdGroups) await redeliverHoldFacts(group);
        expect(await holdRows()).toEqual(rows);
        for (const group of holdGroups)
          for (const order of holdSourceOrders) {
            await pools.settlement.query(`TRUNCATE ${holdTables[group]}`);
            for (const source of order) await redeliverHoldFacts(group, source);
            expect(await holds(), `${group}: ${order.join(", then ")}`).toEqual(settled);
          }
        return settled;
      },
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
      /** What an earlier release left: the seller's whole part taken, and the sale's own credits still pending. */
      async refundBefore(sale: Sale, amount: string) {
        const { orderId, seller } = sale.orders[0]!;
        const state = await services.wallets.loadWalletState(seller as never);
        const balanceAmount = (Number(state.availableBalanceAmount) - Number(amount)).toFixed(2);
        await settlementStore.appendToStream({
          streamId: `settlement.wallet-${seller}`,
          expectedVersion: "any",
          context,
          events: [
            {
              eventId: `evt_refund_${sale.paymentId}` as never,
              eventType: "settlement.wallet.ledger-entry-posted",
              payload: {
                accountId: seller,
                ledgerEntryId: `led_refund_${sale.paymentId}_${orderId}_1`,
                kind: "refund",
                direction: "debit",
                amount,
                currencyCode: "usd",
                fundsStatus: "available",
                orderId,
                paymentId: sale.paymentId,
                payoutId: null,
                description: "Refund debit",
                postedAt: refundedAt,
              },
            },
            ...(Number(balanceAmount) < 0 && state.negativeBalanceStatus === "in-good-standing"
              ? [
                  {
                    eventId: `evt_negative_${sale.paymentId}` as never,
                    eventType: "settlement.wallet.negative-balance-entered",
                    payload: { accountId: seller, balanceAmount, enteredAt: refundedAt },
                  },
                ]
              : []),
          ],
        });
        await project();
      },
      /** A refund Support authorized, `platform` of it paid from the protection reserve. */
      async authorize(sale: Sale, refundId: string, seller: string, platform: string, reserved = true) {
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
        if (reserved)
          await expect(
            services.protectionCoverage.reserve(
              {
                ...coverage,
                supportRequestId: coveredRequest,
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
      post: (entry: Readonly<Record<string, unknown>>) => services.wallets.postEntry(entry as never, context),
      /** What earlier releases already took for an inquiry. */
      async debitDispute(sale: Sale, amount: string) {
        const { orderId, seller } = sale.orders[0]!;
        await services.wallets.postEntry(
          {
            accountId: seller as never,
            ledgerEntryId: `led_chargeback_dp_${sale.paymentId}_${orderId}` as never,
            kind: "adjustment",
            direction: "debit",
            amount,
            currencyCode: "usd",
            fundsStatus: "available",
            orderId: orderId as never,
            paymentId: sale.paymentId as never,
            description: "Chargeback clawback",
            postedAt: soldAt,
            allowNegativeBalance: true,
          },
          context,
        );
      },
      async disputeEntries(sale: Sale) {
        const { entries } = await services.wallets.loadWalletState(sale.orders[0]!.seller as never);
        return entries
          .filter((entry) => entry.ledgerEntryId.startsWith("led_chargeback_"))
          .map((entry) => `${entry.direction} ${entry.amount}`);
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
  ])("a full refund before delivery is paid from its own sale at once, %s", async (_case, warned) => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    if (warned) await funds.warnOfFraud(saleA);
    await funds.refund(saleA, "ord_a", "55.00");
    expect(await funds.balances()).toEqual({ pending: "0.00", available: "0.00" });
    expect(await funds.held()).toBe("0.00");
    expect(await funds.cleared()).toEqual(creditsOf("pay_a", "ord_a"));
    expect((await walletHistory()).filter((event) => event.eventType.includes("negative-balance"))).toEqual([]);

    // The release job finds nothing left to do.
    expect(await funds.due(muchLater)).toEqual([]);
    const before = await walletHistory();
    expect(await funds.release(muchLater, "worker-a")).toEqual({ released: 0, skipped: 0 });
    expect(await walletHistory()).toEqual(before);
  });

  it.each([
    ["without a fraud warning", false],
    ["with a fraud warning", true],
  ])("a full refund an earlier release posted costs the seller no other sale, %s", async (_case, warned) => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    if (warned) await funds.warnOfFraud(saleA);
    expect(await funds.due(muchLater)).toEqual([]);
    await funds.refundBefore(saleA, "50.00");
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
    await funds.refundBefore(saleA, "50.00");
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
    await funds.refundBefore(saleA, "50.00");
    await funds.sell(saleB);
    await funds.refundBefore(saleB, "80.00");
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
    expect(await funds.cleared()).toEqual(
      [...creditsOf("pay_a", "ord_a"), ...(await refundsOf("pay_a")).slice(0, 2)].sort(),
    );
    expect(await funds.balances()).toEqual({ pending: "0.00", available: "0.00" });
  });

  it("clears a pending partial refund with its sale, on the page as in the wallet", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.sell(saleB);
    await funds.warnOfFraud(saleA);
    await funds.refund(saleA, "ord_a", "19.80");
    expect(await funds.balances()).toEqual({ pending: "112.00", available: "0.00" });

    // Neither the refund nor delivery frees money that a case still withholds.
    await funds.deliverOrder("ord_a");
    expect(await funds.due(muchLater)).toEqual([]);
    await pools.settlement.query("DELETE FROM settlement_support_holds");
    expect(await funds.due(muchLater)).toEqual(creditsOf("pay_a", "ord_a"));
    // Two credits are due. The first one clears the order, and the second finds nothing left to do.
    await funds.release(muchLater, "worker-a");
    const [refundId] = await refundsOf("pay_a");
    expect(await funds.cleared()).toEqual([...creditsOf("pay_a", "ord_a"), refundId].sort());
    expect(await funds.balances()).toEqual({ pending: "80.00", available: "32.00" });
    expect((await walletHistory()).filter((event) => event.eventType.includes("negative-balance"))).toEqual([]);

    const before = await walletHistory();
    expect(await funds.release(muchLater, "worker-a")).toEqual({ released: 0, skipped: 0 });
    expect(await walletHistory()).toEqual(before);
  });

  it("completes a refund whose first part is still pending", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.refund(saleA, "ord_a", "22.00");
    expect(await funds.balances()).toEqual({ pending: "30.00", available: "0.00" });
    await funds.refund(saleA, "ord_a", "33.00", "55.00");
    const [first] = await refundsOf("pay_a");
    expect(await funds.cleared()).toEqual([...creditsOf("pay_a", "ord_a"), first].sort());
    expect(await funds.balances()).toEqual({ pending: "0.00", available: "0.00" });
  });

  it("takes only the rest of a partial refund from available balance, and posts it once", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.refundBefore(saleA, "50.00");
    // 50.00 of this sale pays the debt at once, and 30.00 of it is pending.
    await funds.sell(saleB);
    expect(await funds.balances()).toEqual({ pending: "80.00", available: "0.00" });
    await funds.refund(saleB, "ord_b", "44.00");
    const history = (await walletHistory()).slice(-3).map(({ eventType, payload }) => {
      const { ledgerEntryId = "", amount = "", fundsStatus = "" } = payload as Record<string, string>;
      return [eventType.replace("settlement.wallet.", ""), ledgerEntryId, amount, fundsStatus];
    });
    const id = history[1]![1]!;
    expect(history).toEqual([
      ["ledger-entry-posted", `${id}_pending`, "30.00", "pending"],
      ["ledger-entry-posted", id, "10.00", "available"],
      ["negative-balance-entered", "", "", ""],
    ]);
    expect(await refundsOf("pay_b")).toEqual([`${id}_pending`, id]);
    expect(await funds.balances()).toEqual({ pending: "50.00", available: "-10.00" });

    const before = await walletHistory();
    await expect(
      funds.post({
        accountId: "acc_seller",
        ledgerEntryId: id,
        kind: "refund",
        direction: "debit",
        amount: "40.00",
        currencyCode: "usd",
        orderId: "ord_b",
        paymentId: "pay_b",
        postedAt: refundedAt,
        allowNegativeBalance: true,
      }),
    ).rejects.toThrow("Ledger entry has already been posted.");
    expect(await walletHistory()).toEqual(before);
  });

  it("says what it posted under the refund's own id when it splits the refund", async () => {
    const funds = sellerFunds();
    const entry = {
      accountId: "acc_seller",
      currencyCode: "usd",
      orderId: "ord_s",
      paymentId: "pay_s",
      postedAt: soldAt,
    };
    const post = (more: Readonly<Record<string, unknown>>) => funds.post({ ...entry, ...more });
    await post({ ledgerEntryId: "led_s", kind: "sale", direction: "credit", amount: "9.00", fundsStatus: "available" });
    await post({ ledgerEntryId: "led_r", kind: "rebate", direction: "credit", amount: "1.04", fundsStatus: "pending" });
    const refund = await post({ ledgerEntryId: "led_f", kind: "refund", direction: "debit", amount: "3.00" });
    expect(refund.entry).toMatchObject({ ledger_entry_id: "led_f", amount: "1.96", funds_status: "available" });
  });

  it.each(["before", "after"])("leaves the same money when the sale clears %s its partial refund", async (clears) => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.deliverOrder("ord_a");
    if (clears === "before") await funds.release(muchLater, "worker-a");
    await funds.refund(saleA, "ord_a", "19.80");
    if (clears === "after") await funds.release(muchLater, "worker-a");
    expect(await funds.balances()).toEqual({ pending: "0.00", available: "32.00" });
    expect(await refundsOf("pay_a")).toHaveLength(1);
  });

  it.each([
    ["all of", "0.00", "55.00", "50.00"],
    ["part of", "20.00", "35.00", "30.00"],
  ])("keeps proceeds pending when the platform paid %s the refund", async (_case, seller, platform, pending) => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.authorize(saleA, "rfd_1", seller, platform);
    await funds.refund(saleA, "ord_a", "55.00", "55.00", "rfd_1");
    expect((await pools.settlement.query("SELECT status FROM settlement_protection_coverage")).rows).toEqual([
      { status: "settled" },
    ]);
    expect(await funds.due(muchLater)).toEqual([]);
    expect(await funds.balances()).toEqual({ pending, available: "0.00" });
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
    expect(await funds.balances()).toEqual({ pending: "50.00", available: "0.00" });

    // 5.00 of the 55.00 the buyer paid never reached the seller, so 52.00 is more than the sale brought in.
    await funds.authorize(saleA, "rfd_1", "52.00", "3.00");
    await funds.refund(saleA, "ord_a", "55.00", "55.00", "rfd_1");
    expect(await funds.balances()).toEqual({ pending: "0.00", available: "0.00" });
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
    expect(await funds.balances()).toEqual({ pending: "30.00", available: "0.00" });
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
    expect(await funds.cleared()).toEqual(creditsOf("pay_shared", "ord_1"));
    expect(await funds.due(muchLater)).toEqual([]);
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
    await funds.refundBefore(saleA, "50.00");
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

  const warningHold = "stripe-early-fraud-warning";
  const disputeHold = "stripe-chargeback";
  const supportHold = "item-not-received";

  it.each([
    ["before the dispute", ["warn", "needs_response", "won"]],
    ["while the dispute is open", ["needs_response", "warn", "won"]],
    ["after the win", ["needs_response", "won", "warn"]],
    ["before a win that is the first word of the dispute", ["warn", "won"]],
    ["after a win that is the first word of the dispute", ["won", "warn"]],
  ])("a won dispute frees the sale of a fraud warning received %s", async (_case, steps) => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.sell(saleB);
    await funds.warnOfFraud(saleB);
    for (const step of steps) await (step === "warn" ? funds.warnOfFraud(saleA) : funds.dispute(saleA, step));
    // Another sale's warning keeps holding that sale. A dispute first heard of as won never held.
    expect(await funds.settledHolds()).toEqual([
      ...(steps.includes("needs_response") ? [`${disputeHold}: stripe-chargeback-won`] : []),
      `${warningHold}: held`,
      `${warningHold}: stripe-dispute-won`,
    ]);
    await funds.deliverOrder("ord_a");
    await funds.deliverOrder("ord_b");
    expect(await funds.due(muchLater)).toEqual(creditsOf("pay_a", "ord_a"));
    await funds.release(muchLater);
    expect(await funds.balances()).toEqual({ pending: "80.00", available: "50.00" });
  });

  it.each([
    ["while the sale is pending", ["needs_response", "won", "refund"]],
    ["after the win freed the sale", ["needs_response", "won", "clear", "refund"]],
    ["when the win is the first word of the dispute", ["won", "refund"]],
    ["before the win is told again", ["needs_response", "won", "refund", "won"]],
  ])("takes the seller's part back when a won dispute's order is refunded %s", async (_case, steps) => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.warnOfFraud(saleA);
    await funds.deliverOrder("ord_a");
    for (const step of steps) {
      if (step === "refund") await funds.refund(saleA, "ord_a", "55.00", "55.00", "rfd_cancelled_a");
      else if (step === "clear") await funds.release(muchLater);
      else await funds.dispute(saleA, step);
    }
    await funds.release(muchLater);
    expect(await funds.balances()).toEqual({ pending: "0.00", available: "0.00" });
    expect(await funds.held()).toBe("0.00");
  });

  it("holds the sale again when a won dispute reopens, until that ends too", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.warnOfFraud(saleA);
    await funds.dispute(saleA);
    await funds.dispute(saleA, "won");
    await funds.dispute(saleA, "under_review");
    expect(await funds.settledHolds()).toEqual([`${disputeHold}: held`, `${warningHold}: stripe-dispute-won`]);
    await funds.deliverOrder("ord_a");
    expect(await funds.due(muchLater)).toEqual([]);
    await funds.dispute(saleA, "won");
    expect(await funds.due(muchLater)).toEqual(creditsOf("pay_a", "ord_a"));
  });

  it("keeps the sale held for a second dispute that is still open or lost", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.warnOfFraud(saleA);
    await funds.dispute(saleA);
    await funds.dispute(saleA, "needs_response", "dp_second");
    await funds.dispute(saleA, "won");
    await funds.deliverOrder("ord_a");
    for (const status of ["under_review", "lost"]) {
      await funds.dispute(saleA, status, "dp_second");
      expect(await funds.settledHolds()).toEqual([
        `${disputeHold}: held`,
        `${disputeHold}: stripe-chargeback-won`,
        `${warningHold}: stripe-dispute-won`,
      ]);
      expect(await funds.due(muchLater)).toEqual([]);
    }
  });

  it.each([
    ["22.00", "55.00", "debit 20.00", "credit 20.00"],
    ["55.00", "22.00", "debit 50.00", "credit 50.00"],
  ])("a won dispute gives back what was taken when it was first reported at %s and then at %s", async (...reported) => {
    const [first, last, ...entries] = reported;
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.dispute(saleA, "needs_response", undefined, { amount: first });
    await funds.dispute(saleA, "won", undefined, { amount: last });
    expect(await funds.disputeEntries(saleA)).toEqual(entries);
    expect(await funds.balances()).toEqual({ pending: "50.00", available: "0.00" });
  });

  describe("an inquiry, for which the processor withdraws nothing", () => {
    const sold = { pending: "50.00", available: "0.00" };
    const taken = { pending: "50.00", available: "-50.00" };
    const inquiry = ["warning_needs_response", "warning_under_review"];

    it("moves no money while it is open or when it closes", async () => {
      const funds = sellerFunds();
      await funds.sell(saleA);
      for (const status of [...inquiry, "warning_closed", "warning_needs_response"]) {
        await funds.dispute(saleA, status);
        expect(await funds.balances()).toEqual(sold);
      }
      expect(await funds.disputeEntries(saleA)).toEqual([]);
    });

    it.each([
      ["won", sold],
      ["lost", taken],
    ])("is debited once when it becomes a real dispute, which is then %s", async (outcome, left) => {
      const funds = sellerFunds();
      await funds.sell(saleA);
      for (const status of inquiry) await funds.dispute(saleA, status);
      expect(await funds.balances()).toEqual(sold);
      for (const status of ["needs_response", "warning_under_review", "under_review"]) {
        await funds.dispute(saleA, status);
        expect(await funds.balances()).toEqual(taken);
      }
      await funds.dispute(saleA, outcome);
      await funds.dispute(saleA, outcome);
      expect(await funds.balances()).toEqual(left);
    });

    it.each(["needs_response", "lost"])(
      "keeps the debit of a real dispute (%s) when its close is read late",
      async (real) => {
        const funds = sellerFunds();
        await funds.sell(saleA);
        await funds.dispute(saleA, "warning_needs_response", undefined, { at: soldAt });
        await funds.dispute(saleA, real);
        await funds.dispute(saleA, "warning_closed", undefined, { at: "2026-12-01T00:30:00.000Z" });
        expect(await funds.balances()).toEqual(taken);
      },
    );

    it.each(["won", "lost"])(
      "takes nothing more from the seller when it was refunded in full and still becomes a dispute, which is %s",
      async (outcome) => {
        const nothing = { fundsWithdrawn: false } as const;
        const funds = sellerFunds();
        await funds.sell(saleA);
        await funds.dispute(saleA, "warning_needs_response");
        await funds.refund(saleA, "ord_a", "55.00");
        const refunded = await funds.balances();
        for (const status of ["needs_response", "under_review", outcome, outcome])
          await funds.dispute(saleA, status, undefined, nothing);
        expect(await funds.balances()).toEqual(refunded);
        expect(await funds.disputeEntries(saleA)).toEqual([]);
      },
    );

    it.each([
      ["gives the debit back once when a later report says nothing was withdrawn", { fundsWithdrawn: false } as const],
      ["keeps the one debit when a later report does not say so", {}],
    ])("is debited after a full refund while a withdrawal is not ruled out, and %s", async (_case, later) => {
      const funds = sellerFunds();
      await funds.sell(saleA);
      await funds.dispute(saleA, "warning_needs_response");
      await funds.refund(saleA, "ord_a", "55.00");
      const refunded = await funds.balances();
      await funds.dispute(saleA, "needs_response");
      expect(await funds.disputeEntries(saleA)).toEqual(["debit 50.00"]);
      for (const status of ["under_review", "lost", "lost"]) await funds.dispute(saleA, status, undefined, later);
      const givenBack = "fundsWithdrawn" in later;
      expect(await funds.disputeEntries(saleA)).toEqual(givenBack ? ["debit 50.00", "credit 50.00"] : ["debit 50.00"]);
      if (givenBack) expect(await funds.balances()).toEqual(refunded);
      else expect(await funds.balances()).not.toEqual(refunded);
    });

    it("keeps a debit that an older report, from before the money was taken, comes in after", async () => {
      const funds = sellerFunds();
      await funds.sell(saleA);
      await funds.dispute(saleA, "needs_response");
      await funds.dispute(saleA, "needs_response", undefined, { at: soldAt, fundsWithdrawn: false });
      expect(await funds.balances()).toEqual(taken);
    });

    it("gives a dispute's debit back when the refund that came before it is reported later", async () => {
      const funds = sellerFunds();
      await funds.sell(saleA);
      await funds.dispute(saleA, "warning_needs_response");
      await funds.dispute(saleA, "needs_response");
      expect(await funds.balances()).toEqual(taken);
      // The refund is paid from the sale's own pending money, so only the dispute's debit is left.
      await funds.refund(saleA, "ord_a", "55.00");
      expect(await funds.balances()).toEqual({ pending: "0.00", available: "-50.00" });
      for (const status of ["under_review", "lost"])
        await funds.dispute(saleA, status, undefined, { fundsWithdrawn: false });
      expect(await funds.disputeEntries(saleA)).toEqual(["debit 50.00", "credit 50.00"]);
      expect(await funds.balances()).toEqual({ pending: "0.00", available: "0.00" });
    });

    it.each([
      [["warning_closed", "warning_closed"], sold, ["debit 50.00", "credit 50.00"]],
      [["needs_response", "lost"], taken, ["debit 50.00"]],
      [["needs_response", "won"], sold, ["debit 50.00", "credit 50.00"]],
    ])("still balances when an earlier release had debited it: %s", async (statuses, left, entries) => {
      const funds = sellerFunds();
      await funds.sell(saleA);
      await funds.debitDispute(saleA, "50.00");
      await funds.dispute(saleA, "warning_under_review");
      expect(await funds.balances()).toEqual(taken);
      for (const status of statuses) await funds.dispute(saleA, status);
      expect(await funds.balances()).toEqual(left);
      expect(await funds.disputeEntries(saleA)).toEqual(entries);
    });
  });

  it.each([
    ["is lost", "lost", "held"],
    ["was an inquiry that closed", "warning_closed", "stripe-chargeback-won"],
  ])("keeps a fraud warning's hold when the dispute %s", async (_case, status, dispute) => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.warnOfFraud(saleA);
    await funds.dispute(saleA);
    await funds.dispute(saleA, status);
    expect(await funds.settledHolds()).toEqual([`${disputeHold}: ${dispute}`, `${warningHold}: held`]);
  });

  it.each([
    ["full-refund", "rfd_support_a", "55.00", "0.00"],
    ["partial-refund", "rfd_support_a", "22.00", "30.00"],
    ["return-for-refund", "rfd_support_a", "55.00", "0.00"],
    ["cancel-order", "rfd_support_a", "55.00", "0.00"],
    ["cancel-order", "rfd_cancelled_a", "55.00", "0.00"],
  ])("a support hold ends once its %s (%s) is posted", async (resolution, refundId, amount, left) => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.deliverOrder("ord_a");
    await funds.release(muchLater);
    await funds.askSupport("sup_a", saleA);
    await funds.resolveSupport("sup_a", resolution);
    await funds.closeSupport("sup_a");
    expect(await funds.settledHolds()).toEqual([`${supportHold}: held`]);
    expect(await funds.held()).toBe("50.00");

    await funds.refund(saleA, "ord_a", amount, amount, refundId);
    expect(await funds.settledHolds()).toEqual([`${supportHold}: support-refund-posted`]);
    // What was not refunded is the seller's to pay out.
    expect(await funds.held()).toBe("0.00");
    expect(await funds.balances()).toEqual({ pending: "0.00", available: left });
  });

  it("lets the unrefunded part of a sale that is still pending clear as usual", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.askSupport("sup_a", saleA);
    await funds.resolveSupport("sup_a", "partial-refund");
    await funds.deliverOrder("ord_a");
    expect(await funds.due(muchLater)).toEqual([]);
    await funds.refund(saleA, "ord_a", "22.00", "22.00", "rfd_support_a");
    expect(await funds.due(soon)).toEqual([]);
    await funds.release(muchLater);
    expect(await funds.balances()).toEqual({ pending: "0.00", available: "30.00" });
  });

  it("ends a support hold only for its own refund, and only once the request is resolved", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.refund(saleA, "ord_a", "5.00", "5.00", "rfd_cancelled_a");
    await funds.askSupport("sup_a", saleA);
    expect(await funds.settledHolds()).toEqual([`${supportHold}: held`]);
    await funds.resolveSupport("sup_a", "partial-refund");
    await funds.refund(saleA, "ord_a", "5.00", "10.00", "rfd_support_b");
    await funds.refund(saleA, "ord_a", "5.00", "15.00");
    expect(await funds.settledHolds()).toEqual([`${supportHold}: held`]);
    await funds.refund(saleA, "ord_a", "5.00", "20.00", "rfd_support_a");
    expect(await funds.settledHolds()).toEqual([`${supportHold}: support-refund-posted`]);
  });

  it("holds the sale until every reason for holding it has ended", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.warnOfFraud(saleA);
    await funds.askSupport("sup_a", saleA);
    await funds.askSupport("sup_b", saleA);
    await funds.resolveSupport("sup_a", "partial-refund");
    await funds.deliverOrder("ord_a");
    await funds.refund(saleA, "ord_a", "22.00", "22.00", "rfd_support_a");
    expect(await funds.settledHolds()).toEqual([
      `${supportHold}: held`,
      `${supportHold}: support-refund-posted`,
      `${warningHold}: held`,
    ]);
    await funds.dispute(saleA, "won");
    expect(await funds.due(muchLater)).toEqual([]);
    await funds.resolveSupport("sup_b", "no-action");
    expect(await funds.due(muchLater)).toEqual(creditsOf("pay_a", "ord_a"));
  });

  it("ends the hold of a remedy the seller pays for once its refund is posted", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.askSupport("sup_a", saleA);
    await funds.resolveSupport("sup_a", "partial-refund");
    await funds.releaseRemedy("sup_a", "rmd_a", null);
    expect(await funds.settledHolds()).toEqual([`${supportHold}: held`]);
    await funds.refund(saleA, "ord_a", "22.00", "22.00", "rfd_a");
    expect(await funds.settledHolds()).toEqual([`${supportHold}: support-refund-posted`]);
  });

  it.each([
    ["all of", "0.00", "55.00"],
    ["part of", "20.00", "35.00"],
  ])("ends the hold of a remedy the platform paid %s once its coverage settles", async (_case, seller, platform) => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.askSupport(coveredRequest, saleA);
    await funds.resolveSupport(coveredRequest, "full-refund");
    await funds.releaseRemedy(coveredRequest, "rmd_a", "cov_a");
    await funds.authorize(saleA, "rfd_a", seller, platform);
    expect(await funds.settledHolds()).toEqual([`${supportHold}: held`]);
    await funds.refund(saleA, "ord_a", "55.00", "55.00", "rfd_a");
    expect(await funds.settledHolds()).toEqual([`${supportHold}: coverage-reconciled`]);
  });

  it("keeps the hold when Settlement could not tell who pays for the refund", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.askSupport(coveredRequest, saleA);
    await funds.resolveSupport(coveredRequest, "full-refund");
    await funds.releaseRemedy(coveredRequest, "rmd_a", "cov_a");
    await funds.authorize(saleA, "rfd_a", "20.00", "35.00", false);
    await funds.refund(saleA, "ord_a", "55.00", "55.00", "rfd_a");
    expect(await funds.balances()).toEqual({ pending: "50.00", available: "0.00" });
    expect(await funds.settledHolds()).toEqual([`${supportHold}: held`]);
  });

  type Funds = ReturnType<typeof sellerFunds>;
  const released = (hold: string) => `${hold}: operator: checked`;

  it.each<[string, (funds: Funds) => Promise<unknown>, string]>([
    ["a fraud warning with no dispute", (funds) => funds.warnOfFraud(saleA), warningHold],
    [
      "a fraud warning whose inquiry only closed",
      async (funds) => {
        await funds.warnOfFraud(saleA);
        await funds.dispute(saleA, "warning_closed");
      },
      warningHold,
    ],
    [
      "a lost dispute",
      async (funds) => {
        await funds.dispute(saleA);
        await funds.dispute(saleA, "lost");
      },
      disputeHold,
    ],
    [
      "a request refunded without a refund id",
      async (funds) => {
        await funds.askSupport("sup_a", saleA);
        await funds.resolveSupport("sup_a", "partial-refund");
        await funds.refund(saleA, "ord_a", "22.00");
        await funds.closeSupport("sup_a");
      },
      supportHold,
    ],
    [
      "a request whose refund posted no debit",
      async (funds) => {
        await funds.askSupport(coveredRequest, saleA);
        await funds.resolveSupport(coveredRequest, "partial-refund");
        await funds.releaseRemedy(coveredRequest, "rmd_a", "cov_a");
        await funds.authorize(saleA, "rfd_a", "20.00", "35.00", false);
        await funds.refund(saleA, "ord_a", "55.00", "55.00", "rfd_a");
        await funds.closeSupport(coveredRequest);
      },
      supportHold,
    ],
  ])("an operator ends the hold of %s, which pays nothing out by itself", async (_case, place, hold) => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await place(funds);
    const [seen, ...others] = await funds.operatorHolds();
    expect(others).toEqual([]);
    expect(seen).toMatchObject({ order_id: "ord_a", releasable: true });
    const before = await funds.balances();

    expect(await funds.operatorRelease(seen!)).toMatchObject({ outcome: "released", hold_version: seen!.hold_version });
    expect(await funds.settledHolds()).toContain(released(hold));
    expect(await funds.operatorHolds()).toEqual([]);
    // The sale is not delivered, so nothing moves yet.
    expect(await funds.due(muchLater)).toEqual([]);
    expect(await funds.balances()).toEqual(before);
    await funds.deliverOrder("ord_a");
    expect(await funds.due(soon)).toEqual([]);
    expect(await funds.due(muchLater)).toEqual(creditsOf("pay_a", "ord_a"));
  });

  it("records an operator's release once, with who released it and why", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.warnOfFraud(saleA);
    const [seen] = await funds.operatorHolds();
    const answers = await Promise.all([
      funds.operatorRelease(seen!, "  checked  "),
      funds.operatorRelease(seen!, "twice"),
    ]);
    expect(answers.map((answer) => answer.outcome).sort()).toEqual(["already-released", "released"]);
    expect(await funds.operatorRelease(seen!, "later")).toMatchObject({ outcome: "already-released" });
    const history = await funds.settlementStore.readStream({
      streamId: `settlement.support-hold-operator-release-${seen!.support_request_id}`,
    });
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      eventType: "settlement.support-hold-operator-release.recorded",
      performedByUserId: "usr_operator",
      payload: {
        supportRequestId: seen!.support_request_id,
        holdVersion: seen!.hold_version,
        orderId: "ord_a",
        sellerAccountId: "acc_seller",
        flowType: warningHold,
        holdStatus: "opened",
      },
    });
    expect(["checked", "twice"]).toContain(history[0]!.payload.reason);
  });

  it("holds the sale again when a dispute an operator released changes, until they release it as it is then", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.deliverOrder("ord_a");
    await funds.dispute(saleA);
    await funds.dispute(saleA, "lost");
    const [lost] = await funds.operatorHolds();
    await funds.operatorRelease(lost!);
    expect(await funds.due(muchLater)).toEqual(creditsOf("pay_a", "ord_a"));

    for (const status of ["won", "under_review"]) await funds.dispute(saleA, status);
    expect(await funds.settledHolds()).toEqual([`${disputeHold}: held`]);
    expect(await funds.due(muchLater)).toEqual([]);
    const [reopened] = await funds.operatorHolds();
    expect(reopened).toMatchObject({ support_request_id: lost!.support_request_id, releasable: false });
    expect(await funds.operatorRelease(lost!)).toEqual({ outcome: "refused", reason: "stale" });
    expect(await funds.operatorRelease(reopened!)).toEqual({ outcome: "refused", reason: "in-progress" });

    await funds.dispute(saleA, "lost");
    expect(await funds.due(muchLater)).toEqual([]);
    const [lostAgain] = await funds.operatorHolds();
    expect(await funds.operatorRelease(lostAgain!)).toMatchObject({ outcome: "released" });
    expect(await funds.settledHolds()).toEqual([released(disputeHold)]);
    expect(await funds.due(muchLater)).toEqual(creditsOf("pay_a", "ord_a"));
  });

  it("does not let a release made before Settlement read a change outlive that change", async () => {
    const funds = sellerFunds("their workers");
    const services = settlementModule.createServices(createProjectionAwarePool(pools.settlement), {});
    const holds = buildSettlementSupportHoldProjectionHandlers(services.db)["payments.payment-disputed"]!;
    const releases = buildSettlementSupportHoldReleaseProjectionHandlers(services.db);
    await funds.sell(saleA);
    await funds.deliverOrder("ord_a");
    await funds.dispute(saleA, "lost");
    await funds.dispute(saleA, "under_review");
    const stream = await createPostgresEventStore({ pool: pools.payments }).readStream({
      streamId: "payments.payment-pay_a",
    });
    const [lost, reopened] = stream.slice(-2).map(toTransportEvent);
    await holds(lost!);
    const [seen] = await funds.operatorHolds();
    expect(await funds.operatorRelease(seen!)).toMatchObject({ outcome: "released" });
    const recorded = await funds.settlementStore.readStream({
      streamId: `settlement.support-hold-operator-release-${seen!.support_request_id}`,
    });
    for (const event of recorded.map(toTransportEvent)) await releases[event.type]!(event);
    expect(await funds.due(muchLater)).toEqual(creditsOf("pay_a", "ord_a"));
    await holds(reopened!);
    expect(await funds.due(muchLater)).toEqual([]);
  });

  it("ends only the hold an operator names", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.deliverOrder("ord_a");
    await funds.warnOfFraud(saleA);
    await funds.dispute(saleA);
    await funds.askSupport("sup_a", saleA);
    const seen = await funds.operatorHolds();
    expect(seen.map((hold) => [hold.flow_type, hold.releasable]).sort()).toEqual([
      [supportHold, false],
      [disputeHold, false],
      [warningHold, true],
    ]);
    for (const hold of seen)
      expect((await funds.operatorRelease(hold)).outcome).toBe(hold.releasable ? "released" : "refused");
    expect(await funds.settledHolds()).toEqual([`${supportHold}: held`, `${disputeHold}: held`, released(warningHold)]);
    expect(await funds.due(muchLater)).toEqual([]);
  });

  it("refuses an operator's release without a reason, of an ended hold, or by a party to the sale", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.warnOfFraud(saleA);
    const [seen] = await funds.operatorHolds();
    for (const reason of ["", "   ", "x".repeat(501)])
      await expect(funds.operatorRelease(seen!, reason)).rejects.toThrow(/reason/);
    for (const account of ["acc_seller", "acc_buyer"])
      expect(await funds.operatorRelease(seen!, "checked", account)).toEqual({
        outcome: "refused",
        reason: "own-sale",
      });
    for (const account of ["acc_seller", "acc_buyer"])
      expect(await funds.operatorRelease(seen!, "checked", "acc_platform", ["acc_platform", account])).toEqual({
        outcome: "refused",
        reason: "own-sale",
      });
    // An answer that lacks the account they are signed in to, or none, says nothing about the others.
    for (const unread of [[], ["acc_other"], new Error("Identity cannot be read.")])
      expect(await funds.operatorRelease(seen!, "checked", "acc_platform", unread)).toEqual({
        outcome: "refused",
        reason: "accounts-unread",
      });
    expect((await funds.operatorHolds()).map((hold) => hold.support_request_id)).toEqual([seen!.support_request_id]);
    expect(await funds.operatorRelease({ support_request_id: "sup_none", hold_version: 1 })).toEqual({
      outcome: "refused",
      reason: "not-found",
    });
    await funds.dispute(saleA, "won");
    expect(await funds.operatorRelease(seen!)).toEqual({ outcome: "refused", reason: "not-held" });
    expect(await funds.settledHolds()).toEqual([`${warningHold}: stripe-dispute-won`]);
  });

  it("lets an operator who belongs to other accounts release a hold on a sale none of them is part of", async () => {
    const funds = sellerFunds();
    await funds.sell(saleA);
    await funds.warnOfFraud(saleA);
    const [seen] = await funds.operatorHolds();
    expect(await funds.operatorRelease(seen!, "checked", "acc_platform", ["acc_other", "acc_platform"])).toMatchObject({
      outcome: "released",
    });
  });

  it("keeps placing holds under a worker of the previous release, and loses and frees none", async () => {
    const saleC: Sale = { paymentId: "pay_c", orders: [{ ...saleB.orders[0]!, orderId: "ord_c" }] };
    const saleD: Sale = { paymentId: "pay_d", orders: [{ ...saleB.orders[0]!, orderId: "ord_d" }] };
    const funds = sellerFunds("their workers");
    const services = settlementModule.createServices(createProjectionAwarePool(pools.settlement), {});
    /** One worker's groups. A release before this one has only the first, defined as it is here. */
    function worker(names: readonly HoldGroup[]) {
      const has = (candidate: Readonly<{ projectionName: string }>) =>
        names.includes(candidate.projectionName as never);
      // This file keeps Support's facts in the Payments store.
      const runners = settlementModule.buildSubscriptions!(services)
        .filter(has)
        .map((subscription) =>
          createSubscriptionRunner(
            "settlement",
            pools.settlement,
            subscription.sourceContextName === "settlement" ? pools.settlement : pools.payments,
            subscription,
          ),
        );
      const module = {
        ...settlementModule,
        eventSubscriptions: settlementModule.eventSubscriptions?.filter(has),
        projectionGroups: settlementModule.projectionGroups?.filter(has),
      };
      const groups = resolveModuleProjectionGroups(
        [{ contextName: "settlement", pool: pools.settlement, services, projectionHandlerSets: [], module }],
        runners,
      );
      expect(groups.map((group) => group.projectionName).sort()).toEqual([...names].sort());
      const jobs = groups.map((group) => createProjectionGroupWorkerRunner(group, { revisionStaleBehavior: "reject" }));
      return {
        groups,
        async catchUp() {
          for (const job of jobs)
            for (let pass = 0; ; pass += 1) {
              const { state } = await job.runOnce(runContext);
              if (state === "caught-up") break;
              if (pass === 10) throw new Error(`${job.name} is still ${state}.`);
            }
        },
      };
    }
    const revisions = async () =>
      (
        await pools.settlement.query(
          `SELECT projection_name, projection_revision, state, rebuilding_generation
           FROM event_projection_group_generations JOIN event_projection_group_revisions
             USING (target_context_name, projection_name)
           WHERE projection_name = ANY($1) ORDER BY projection_name`,
          [holdGroups],
        )
      ).rows;
    const settledRevisions = holdGroups.map((projection_name) => ({
      projection_name,
      projection_revision: 1,
      state: "active",
      rebuilding_generation: null,
    }));
    for (const sale of [saleA, saleB, saleC, saleD]) {
      await funds.sell(sale);
      await funds.deliverOrder(sale.orders[0]!.orderId);
    }

    // The new worker replays everything and frees two sales.
    await funds.warnOfFraud(saleA);
    await funds.dispute(saleA);
    await funds.dispute(saleA, "won");
    await funds.askSupport("sup_b", saleB);
    await funds.resolveSupport("sup_b", "partial-refund");
    await funds.refund(saleB, "ord_b", "22.00", "22.00", "rfd_support_b");
    const current = worker(holdGroups);
    for (const group of current.groups) await rebuildProjectionGroup(group, runContext);
    await current.catchUp();
    expect(await funds.holds()).toEqual([
      `${supportHold}: support-refund-posted`,
      `${disputeHold}: stripe-chargeback-won`,
      `${warningHold}: stripe-dispute-won`,
    ]);
    expect(await revisions()).toEqual(settledRevisions);
    // The rows a previous release reads still hold both, so it frees nothing early.
    const active = async () =>
      (
        await pools.settlement.query<{ order_id: string }>(
          "SELECT order_id FROM settlement_support_holds WHERE active ORDER BY order_id",
        )
      ).rows.map((row) => row.order_id);
    expect(await active()).toEqual(["ord_a", "ord_b"]);

    // The previous release takes over: it does not refuse the group, and holds the new warnings.
    const previous = worker(["settlement-support-hold-projection"]);
    await funds.warnOfFraud(saleC);
    await funds.warnOfFraud(saleD);
    await previous.catchUp();
    await funds.dispute(saleC, "won");
    await previous.catchUp();
    expect(await active()).toEqual(["ord_a", "ord_b", "ord_c", "ord_d"]);
    expect(await revisions()).toEqual(settledRevisions);

    // This release returns: it frees what was won meanwhile and still holds the other warning.
    const returned = worker(holdGroups);
    await returned.catchUp();
    const settled = [
      `${supportHold}: support-refund-posted`,
      `${disputeHold}: stripe-chargeback-won`,
      `${warningHold}: held`,
      `${warningHold}: stripe-dispute-won`,
      `${warningHold}: stripe-dispute-won`,
    ];
    expect(await funds.holds()).toEqual(settled);
    expect(await revisions()).toEqual(settledRevisions);
    const due = [...creditsOf("pay_a", "ord_a"), ...creditsOf("pay_b", "ord_b"), ...creditsOf("pay_c", "ord_c")].sort();
    expect(await funds.due(muchLater)).toEqual(due);

    // Rebuilding either group alone, or replaying the holds under the previous release, changes nothing.
    const rows = await funds.holdRows();
    for (const group of [...returned.groups, ...previous.groups]) {
      await rebuildProjectionGroup(group, runContext);
      expect(await funds.holdRows()).toEqual(rows);
    }
    expect(await funds.holds()).toEqual(settled);
    expect(await funds.due(muchLater)).toEqual(due);
  });
});
