import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { BcApiModule } from "@chase-sets/bounded-context-module";
import { bootstrapContextDatabase, drainSubscriptionRunners } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMountedContextTestRuntime,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { CreateProcessorRefundInput } from "@chase-sets/payment-processing";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as paymentsModule } from "../index";
import { buildPaymentsOrderInputProjectionHandlers } from "../features/payments/integrations/order-input/order-input-projection";
import { buildPaymentProjectionHandlers } from "../features/payments/read-model/projection";
import { refundIdForCancelledOrder, refundIdForSupportRequest } from "../features/refunds/domain/causation";
import { MAX_REFUND_EFFECT_ATTEMPTS } from "../features/refunds/integrations/refund-effect-retry";

const databaseUrl = process.env.TEST_DATABASE_URL;
const contextNames = ["payments", "ordering", "fulfillment", "platform-operations", "settlement"] as const;
const cancellationKey = "payments-order-cancellation-refund-effect:ordering:v1";
const supportKey = "payments-support-refund-effect:platform-operations:v1";
const now = "2026-10-04T12:00:00.000Z";
const context: EventStoreContext = {
  tenantId: "tnt_synthetic_refunds" as never,
  audit: { performedByUserId: "usr_synthetic_refunds" as never, forAccountId: "acc_synthetic_buyer" as never },
};

type PaymentsServices = ReturnType<typeof paymentsModule.createServices>;

function sourceModule(contextName: string) {
  return {
    contextName,
    routePrefix: `/api/${contextName}`,
    streamPrefix: `${contextName}.`,
    schemaSql: "",
    apiMounts: [],
    createServices: () => ({}),
    buildApis: () => [],
  } satisfies BcApiModule<Record<string, never>, PgTransactionalPool, Record<string, never>>;
}

const paymentIdFor = (orderId: string) => `pay_synthetic_${orderId}`;
const operationKeyFor = (refundId: string) => `payments:refund:${refundId}`;

describe("refund reservations survive a processor that fails or does not answer (synthetic isolated fixtures)", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;
  let sends: CreateProcessorRefundInput[];
  let answer: (input: CreateProcessorRefundInput) => Promise<void>;
  const noAnswer = async () => {
    throw new Error("The payment processor did not answer.");
  };

  beforeAll(async () => {
    if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required; skipped tests are not durability proof.");
    const urls = createMultiContextTestDatabaseUrls(databaseUrl, contextNames, "payments_refund_durability");
    await ensureMultiContextTestDatabases(databaseUrl, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    sends = [];
    answer = async () => {};
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(paymentsModule, pools.payments);
    for (const name of contextNames.filter((name) => name !== "payments")) {
      await bootstrapContextDatabase(sourceModule(name), pools[name]);
    }
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  function mount() {
    const processorGateway = {
      ...createFakePaymentProcessorGateway(),
      createRefund: async (input: CreateProcessorRefundInput) => {
        sends.push(input);
        await answer(input);
        return {
          processorName: "stripe" as const,
          processorRefundReference: `re_synthetic_${input.refundId}`,
          processorStatus: "pending",
        };
      },
    };
    const module = {
      ...paymentsModule,
      createServices: (pool: PgTransactionalPool) => paymentsModule.createServices(pool, { processorGateway }),
    };
    const runtime = createMountedContextTestRuntime([
      { contextName: "payments", module, pool: pools.payments, ports: {} },
      ...contextNames
        .filter((name) => name !== "payments")
        .map((name) => ({
          contextName: name,
          mountRole: "source-only" as const,
          module: sourceModule(name),
          pool: pools[name],
          ports: {},
        })),
    ]);
    return {
      services: runtime.services.payments as PaymentsServices,
      runner: (key: string) => runtime.subscriptionRunners.find((runner) => runner.checkpointKey === key)!,
    };
  }

  async function append(
    source: (typeof contextNames)[number],
    streamId: string,
    events: readonly Readonly<{ eventType: string; payload: JsonObject }>[],
  ) {
    await createPostgresEventStore({ pool: pools[source] }).appendToStream({
      streamId,
      expectedVersion: "any",
      context,
      events: [...events],
    });
  }

  /** One order with a captured Payment: the Payment's own events, and the read models Payments keeps of both. */
  async function prepareOrder(orderId: string, total: string) {
    await buildPaymentsOrderInputProjectionHandlers(pools.payments)["ordering.order.created"]!({
      data: {
        orderId,
        sourceType: "cart-checkout",
        sourceReferenceId: null,
        buyerAccountId: "acc_synthetic_buyer",
        sellerAccountId: "acc_synthetic_seller",
        totalAmount: total,
        commercialTermsSnapshot: {
          marketplaceSalesFeeAmount: "0.00",
          sellerNetAmount: total,
          termsScheduleId: null,
          termsAgreementId: null,
          termsResolvedAt: now,
        },
      },
      timing: { recordedAt: now },
    } as never);
    const paymentId = paymentIdFor(orderId);
    const created: JsonObject = {
      paymentId,
      buyerAccountId: "acc_synthetic_buyer",
      orderIds: [orderId],
      orderRefundCaps: [{ orderId, amount: total }],
      amount: total,
      balanceCreditAmount: "0.00",
      processorAmount: total,
      marketplaceSalesFeeAmount: "0.00",
      marketplaceCheckoutFeeAmount: "0.00",
      sellerNetAmount: total,
      sellerPayoutAmount: total,
      sellerPayouts: [],
      currencyCode: "usd",
      processorName: "stripe",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: `pi_synthetic_${orderId}`,
      processorClientSecret: null,
      processorStatus: "succeeded",
      sourceContext: null,
      sourceReferenceId: null,
      createdAt: now,
    };
    const captured: JsonObject = { paymentId, processorStatus: "succeeded", capturedAt: now };
    await append("payments", `payments.payment-${paymentId}`, [
      { eventType: "payments.payment-created", payload: created },
      { eventType: "payments.payment-captured", payload: captured },
    ]);
    const handlers = buildPaymentProjectionHandlers(pools.payments);
    await handlers["payments.payment-created"]!({ streamVersion: 1, data: created } as never);
    await handlers["payments.payment-captured"]!({ streamVersion: 2, data: captured } as never);
  }

  const cancelOrder = (orderId: string) =>
    append("ordering", `ordering.order-${orderId.replace(/^ord_/, "")}`, [
      {
        eventType: "ordering.order.cancelled",
        payload: { orderId, reason: "seller-cannot-fulfill", cancelledAt: now },
      },
    ]);

  async function effect(table: string, orderId: string) {
    const result = await pools.payments.query(
      `SELECT refund_id, requested_amount::text AS requested_amount, status, attempts, failure_message
       FROM ${table}
       WHERE order_id = $1`,
      [orderId],
    );
    return result.rows[0];
  }
  const cancellationEffect = (orderId: string) => effect("payments_order_cancellation_refund_effects", orderId);

  async function operation(refundId: string) {
    const result = await pools.payments.query(
      `SELECT status, idempotency_key, error_message FROM payments_provider_operations WHERE operation_key = $1`,
      [operationKeyFor(refundId)],
    );
    return result.rows[0];
  }

  async function eventsOf(streamId: string) {
    const result = await pools.payments.query<{ event_type: string; amount: string | null }>(
      `SELECT event_type, payload->>'amount' AS amount
       FROM event_store_events
       WHERE stream_id = $1
       ORDER BY stream_version`,
      [streamId],
    );
    return result.rows;
  }
  const eventTypes = async (streamId: string) => (await eventsOf(streamId)).map((event) => event.event_type);

  async function errors(key: string) {
    const poison = await pools.payments.query(
      "SELECT event_id FROM event_projection_poison_events WHERE projection_key = $1",
      [key],
    );
    const blocked = await pools.payments.query(
      "SELECT stream_id FROM event_projection_blocked_streams WHERE projection_key = $1",
      [key],
    );
    return { poison: poison.rows, blocked: blocked.rows };
  }

  /** Runs the scheduled Payment reconciliation pass once its claim on the refund has lapsed. */
  async function reconcile(services: PaymentsServices, refundId: string) {
    await pools.payments.query(
      `UPDATE payments_work_claims
       SET claim_expires_at = now() - interval '1 minute'
       WHERE work_kind = 'payment-webhook-effect'
         AND entity_id = $1`,
      [operationKeyFor(refundId)],
    );
    return services.payments.scanPaymentsNeedingReconciliation(
      { limit: 10, claimOwnerId: "wrk_synthetic_refunds" },
      context,
    );
  }

  it("commits the reservation before the processor is asked", async () => {
    const orderId = "ord_synthetic_commit";
    const refundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00");
    const { runner } = mount();
    let committedAtSend: unknown;
    // These reads use their own connections, so they see only what has already committed.
    answer = async () => {
      committedAtSend = {
        effect: await cancellationEffect(orderId),
        operation: await operation(refundId),
        refund: await eventTypes(`payments.refund-${refundId}`),
        payment: await eventTypes(`payments.payment-${paymentIdFor(orderId)}`),
      };
    };

    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);

    expect(committedAtSend).toEqual({
      effect: {
        refund_id: refundId,
        requested_amount: "10.00",
        status: "processing",
        attempts: 0,
        failure_message: null,
      },
      operation: { status: "pending", idempotency_key: operationKeyFor(refundId), error_message: null },
      refund: ["payments.refund-requested"],
      payment: ["payments.payment-created", "payments.payment-captured", "payments.payment-refund-requested"],
    });
    expect(sends).toEqual([
      expect.objectContaining({ refundId, amount: "10.00", idempotencyKey: operationKeyFor(refundId) }),
    ]);
    expect(await cancellationEffect(orderId)).toMatchObject({
      status: "refund-requested",
      requested_amount: "10.00",
      attempts: 0,
    });
    expect(await operation(refundId)).toMatchObject({ status: "succeeded" });
    expect(await errors(cancellationKey)).toEqual({ poison: [], blocked: [] });
  });

  it("repeats the same request after a send that was never answered", async () => {
    const orderId = "ord_synthetic_unanswered";
    const refundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00");
    const { runner, services } = mount();
    answer = noAnswer;

    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);

    // The event is applied and the reservation kept: nothing is retried by replaying the event.
    expect(await errors(cancellationKey)).toEqual({ poison: [], blocked: [] });
    expect(sends).toHaveLength(1);
    expect(await cancellationEffect(orderId)).toEqual({
      refund_id: refundId,
      requested_amount: "10.00",
      status: "processing",
      attempts: 1,
      failure_message: "The payment processor did not answer.",
    });
    expect(await operation(refundId)).toMatchObject({ status: "pending" });
    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual(["payments.refund-requested"]);

    answer = async () => {};
    const result = await reconcile(services, refundId);

    expect(result).toMatchObject({ provider_operations_checked: 1, provider_operations_resolved: 1 });
    expect(sends).toHaveLength(2);
    expect(sends[1]).toEqual(sends[0]);
    expect(sends[1]).toMatchObject({ amount: "10.00", idempotencyKey: operationKeyFor(refundId) });
    expect(await cancellationEffect(orderId)).toMatchObject({
      status: "refund-requested",
      requested_amount: "10.00",
      attempts: 1,
      failure_message: null,
    });
    expect(await operation(refundId)).toMatchObject({ status: "succeeded" });
    expect(await eventTypes(`payments.payment-${paymentIdFor(orderId)}`)).toEqual([
      "payments.payment-created",
      "payments.payment-captured",
      "payments.payment-refund-requested",
    ]);
  });

  it("keeps the reserved amount and key when the order's amount changes before the outcome is known", async () => {
    const orderId = "ord_synthetic_changed";
    const refundId = refundIdForCancelledOrder(orderId);
    const paymentId = paymentIdFor(orderId);
    await prepareOrder(orderId, "10.00");
    const { runner, services } = mount();
    answer = noAnswer;
    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);
    expect(sends).toHaveLength(1);

    // The same cancellation is delivered again after the amount it would compute has changed.
    await pools.payments.query("UPDATE payments_order_inputs SET total_amount = 4.00 WHERE order_id = $1", [orderId]);
    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);
    expect(sends).toHaveLength(1);
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "processing", requested_amount: "10.00" });

    // A direct request for a different amount under the same refund is answered with the reservation.
    const repeated = await services.refunds.issueRefund(
      {
        refundId: refundId as never,
        paymentId: paymentId as never,
        orderIds: [orderId],
        amount: "4.00",
        reason: `Self-service purchase cancellation for order ${orderId}.`,
        capToRemainingRefundable: true,
      },
      context,
    );
    expect(repeated).toMatchObject({ outcome: "reserved", refundId, amount: "10.00" });

    answer = async () => {};
    await reconcile(services, refundId);

    expect(sends.length).toBeGreaterThanOrEqual(2);
    for (const send of sends) expect(send).toEqual(sends[0]);
    expect(sends[0]).toMatchObject({ amount: "10.00", idempotencyKey: operationKeyFor(refundId) });
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(
      (await eventsOf(`payments.payment-${paymentId}`)).filter(
        (event) => event.event_type === "payments.payment-refund-requested",
      ),
    ).toEqual([{ event_type: "payments.payment-refund-requested", amount: "10.00" }]);
    expect(await errors(cancellationKey)).toEqual({ poison: [], blocked: [] });
  });

  it("parks the refund for an operator after the attempt limit and sends nothing more", async () => {
    const orderId = "ord_synthetic_parked";
    const refundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00");
    const { runner, services } = mount();
    answer = noAnswer;
    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);

    let last = await reconcile(services, refundId);
    for (let attempt = 3; attempt <= MAX_REFUND_EFFECT_ATTEMPTS; attempt += 1) {
      expect(await cancellationEffect(orderId)).toMatchObject({ status: "processing", attempts: attempt - 1 });
      last = await reconcile(services, refundId);
    }

    expect(sends).toHaveLength(MAX_REFUND_EFFECT_ATTEMPTS);
    for (const send of sends) expect(send).toEqual(sends[0]);
    const parked = await cancellationEffect(orderId);
    expect(parked).toMatchObject({
      refund_id: refundId,
      requested_amount: "10.00",
      status: "manual-review",
      attempts: MAX_REFUND_EFFECT_ATTEMPTS,
    });
    expect(parked?.failure_message).toContain("needs manual review");
    const parkedOperation = await operation(refundId);
    expect(parkedOperation).toMatchObject({ status: "failed" });
    expect(parkedOperation?.error_message).toContain("needs manual review");
    expect(last.attention_items).toContainEqual({
      kind: "provider-operation",
      operation_key: operationKeyFor(refundId),
      reason: expect.stringContaining(`after ${MAX_REFUND_EFFECT_ATTEMPTS} attempts`),
    });
    // Without an answer the refund may still have gone through, so it is not recorded as failed
    // and the Payment keeps the amount reserved against any later refund of the order.
    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual(["payments.refund-requested"]);

    answer = async () => {};
    const after = await reconcile(services, refundId);
    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);

    expect(after).toMatchObject({ provider_operations_checked: 0 });
    expect(sends).toHaveLength(MAX_REFUND_EFFECT_ATTEMPTS);
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "manual-review" });
    expect(await errors(cancellationKey)).toEqual({ poison: [], blocked: [] });
  }, 120_000);

  it("ends at the order total when a partial refund is followed by a refund of the rest", async () => {
    const orderId = "ord_synthetic_partial";
    const supportRequestId = "sup_synthetic_partial";
    const supportRefundId = refundIdForSupportRequest(supportRequestId);
    const cancellationRefundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00");
    const { runner } = mount();

    await append("platform-operations", "support.support-request-synthetic_partial", [
      {
        eventType: "support.support-request.resolved",
        payload: {
          supportRequestId,
          orderId,
          resolution: {
            resolutionType: "partial-refund",
            refundAmount: "4.00",
            summary: "Part of the order arrived damaged",
            resolvedAt: now,
          },
        },
      },
    ]);
    await drainSubscriptionRunners([runner(supportKey)]);
    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);

    expect(sends.map((send) => [send.refundId, send.amount, send.idempotencyKey])).toEqual([
      [supportRefundId, "4.00", operationKeyFor(supportRefundId)],
      [cancellationRefundId, "6.00", operationKeyFor(cancellationRefundId)],
    ]);
    expect(await effect("payments_support_refund_effects", orderId)).toMatchObject({
      refund_id: supportRefundId,
      requested_amount: "4.00",
      status: "refund-requested",
    });
    expect(await cancellationEffect(orderId)).toMatchObject({
      refund_id: cancellationRefundId,
      requested_amount: "6.00",
      status: "refund-requested",
    });
    expect(
      (await eventsOf(`payments.payment-${paymentIdFor(orderId)}`))
        .filter((event) => event.event_type === "payments.payment-refund-requested")
        .map((event) => event.amount),
    ).toEqual(["4.00", "6.00"]);
    expect(await errors(supportKey)).toEqual({ poison: [], blocked: [] });
    expect(await errors(cancellationKey)).toEqual({ poison: [], blocked: [] });
  });
});
