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
import {
  ProviderAdapterError,
  ProviderDefinitiveRefusalError,
  ProviderIdempotencyConflictError,
} from "@chase-sets/http/provider-errors";
import type {
  CreateProcessorRefundInput,
  PaymentProcessorWebhookEvent,
  ProcessorPaymentRefunds,
} from "@chase-sets/payment-processing";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as paymentsModule } from "../index";
import { buildPaymentsOrderInputProjectionHandlers } from "../features/payments/integrations/order-input/order-input-projection";
import { buildPaymentProjectionHandlers } from "../features/payments/read-model/projection";
import { listParkedRefundEffectOperations, reservePaymentCreation } from "../features/payments/read-model/queries";
import { refundIdForCancelledOrder, refundIdForSupportRequest } from "../features/refunds/domain/causation";
import { buildPaymentsSupportRefundEffectHandlers } from "../features/refunds/integrations/support/support-refund-effect-projection";
import { subtractMoney } from "../support/runtime-support/common";

const databaseUrl = process.env.TEST_DATABASE_URL;
const contextNames = ["payments", "ordering", "fulfillment", "platform-operations", "settlement"] as const;
const orderInputKey = "payments-order-input-projection:ordering:v3";
const paymentPageProjection = "payments-payment-projection";
const cancellationKey = "payments-order-cancellation-refund-effect:ordering:v1";
const capturedPaymentKey = "payments-order-cancellation-refund-effect:payments:v1";
const supportKey = "payments-support-refund-effect:platform-operations:v1";
const now = "2026-10-04T12:00:00.000Z";
const resumeReason = "Checked with the processor before resuming (synthetic).";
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
  /** What the processor says it holds when asked about a payment's refunds; null when it cannot say. */
  let heldByProcessor: ProcessorPaymentRefunds | null;
  let reports: PaymentProcessorWebhookEvent[];
  /** Runs before the processor says what it holds, so a test can hold the answer back. */
  let beforeProcessorAnswers: () => Promise<void>;
  const noAnswer = async () => {
    throw new Error("The payment processor did not answer.");
  };
  const refuse = async () => {
    throw new ProviderDefinitiveRefusalError("Charge has already been refunded.", 400, "charge_already_refunded");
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
    heldByProcessor = null;
    reports = [];
    beforeProcessorAnswers = async () => {};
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
      retrievePaymentRefunds: async () => {
        await beforeProcessorAnswers();
        return heldByProcessor;
      },
      parseWebhook: async () => reports.shift() ?? null,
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
    const runner = (key: string) => runtime.subscriptionRunners.find((candidate) => candidate.checkpointKey === key)!;
    const readers = {
      "order-input": runner(orderInputKey),
      "payment-page": runtime.subscriptionRunners.find(
        (candidate) => candidate.projectionName === paymentPageProjection,
      )!,
      capture: runner(capturedPaymentKey),
      cancellation: runner(cancellationKey),
      support: runner(supportKey),
    };
    return {
      services: runtime.services.payments as PaymentsServices,
      runner,
      /** The reader that keeps the page of each refund, which no refund effect decides from. */
      refundPage: runtime.subscriptionRunners.find(
        (candidate) => candidate.projectionName === "payments-refund-projection",
      )!,
      /**
       * One pass of each named reader, in the order given, as the worker runs them: a pass that asks
       * for its event again is tried again later and does not stop the readers after it.
       */
      pass: async (...names: (keyof typeof readers)[]) => {
        for (const name of names) await readers[name].runOnce().catch(() => undefined);
      },
      /** Every reader, a few times over, until what one writes has been read by the others. */
      settle: async () => {
        for (let round = 0; round < 3; round += 1) {
          for (const reader of Object.values(readers)) await reader.runOnce().catch(() => undefined);
        }
      },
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

  const orderStream = (orderId: string) => `ordering.order-${orderId.replace(/^ord_/, "")}`;
  const orderCreated = (orderId: string, total: string): JsonObject => ({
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
  });
  const paymentCreated = (orderId: string, total: string, walletPart = "0.00"): JsonObject => ({
    paymentId: paymentIdFor(orderId),
    buyerAccountId: "acc_synthetic_buyer",
    orderIds: [orderId],
    orderRefundCaps: [{ orderId, amount: total }],
    amount: total,
    balanceCreditAmount: walletPart,
    processorAmount: subtractMoney(total, walletPart),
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
  });
  const paymentCaptured = (orderId: string, total: string): JsonObject => ({
    paymentId: paymentIdFor(orderId),
    orderIds: [orderId],
    marketplaceCheckoutFeeAmount: "0.00",
    orderRefundCaps: [{ orderId, amount: total }],
    processorStatus: "succeeded",
    capturedAt: now,
  });
  /** The record made when a payment is created, before its first event. */
  const reservePayment = (orderId: string) =>
    reservePaymentCreation(pools.payments, {
      paymentId: paymentIdFor(orderId),
      buyerAccountId: "acc_synthetic_buyer",
      orderIds: [orderId],
      createdAt: now,
    });

  /**
   * One order with a captured Payment: the Payment's own events, and the read models Payments keeps
   * of both. With `captureRead` off, the capture is in the Payment's events and not yet in its read
   * model; the returned function applies it. `walletPart` is what checkout paid from wallet balance.
   */
  async function prepareOrder(orderId: string, total: string, captureRead = true, walletPart = "0.00") {
    await buildPaymentsOrderInputProjectionHandlers(pools.payments)["ordering.order.created"]!({
      data: orderCreated(orderId, total),
      timing: { recordedAt: now },
    } as never);
    const paymentId = paymentIdFor(orderId);
    const created = paymentCreated(orderId, total, walletPart);
    const captured = paymentCaptured(orderId, total);
    await reservePayment(orderId);
    await append("payments", `payments.payment-${paymentId}`, [
      { eventType: "payments.payment-created", payload: created },
      { eventType: "payments.payment-captured", payload: captured },
    ]);
    const handlers = buildPaymentProjectionHandlers(pools.payments);
    await handlers["payments.payment-created"]!({ streamVersion: 1, data: created } as never);
    const applyCapture = () => handlers["payments.payment-captured"]!({ streamVersion: 2, data: captured } as never);
    if (captureRead) await applyCapture();
    return applyCapture;
  }

  /**
   * One order as its events record it, with nothing read yet: every read model of it is written
   * only when its reader runs. `payment` says how far the order's payment got; the returned function
   * records the capture of a payment that was only started.
   */
  async function recordOrder(orderId: string, total: string, payment: "captured" | "started" | "none" = "captured") {
    await append("ordering", orderStream(orderId), [
      { eventType: "ordering.order.created", payload: orderCreated(orderId, total) },
    ]);
    const paymentStream = `payments.payment-${paymentIdFor(orderId)}`;
    const capture = () =>
      append("payments", paymentStream, [
        { eventType: "payments.payment-captured", payload: paymentCaptured(orderId, total) },
      ]);
    if (payment === "none") return capture;
    await reservePayment(orderId);
    await append("payments", paymentStream, [
      { eventType: "payments.payment-created", payload: paymentCreated(orderId, total) },
    ]);
    if (payment === "captured") await capture();
    return capture;
  }

  /** Records the order's cancellation. Nothing has read it yet. */
  const recordCancellation = (orderId: string, reason = "seller-cannot-fulfill") =>
    append("ordering", orderStream(orderId), [
      {
        eventType: "ordering.order.cancelled",
        payload: { orderId, reason, cancelledAt: now },
      },
    ]);

  /** Records the order's cancellation, which Payments has read by the time the refund is decided. */
  async function cancelOrder(orderId: string, reason?: string) {
    await recordCancellation(orderId, reason);
    await buildPaymentsOrderInputProjectionHandlers(pools.payments)["ordering.order.cancelled"]!({
      data: { orderId, cancelledAt: now },
    } as never);
  }

  const resolveSupportRequest = (supportRequestId: string, orderId: string, refundAmount: string | null = null) =>
    append("platform-operations", `support.support-request-${supportRequestId.replace(/^sup_/, "")}`, [
      {
        eventType: "support.support-request.resolved",
        payload: {
          supportRequestId,
          orderId,
          resolution: {
            resolutionType: refundAmount === null ? "full-refund" : "partial-refund",
            refundAmount,
            summary: "Synthetic resolution",
            resolvedAt: now,
          },
        },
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
  const supportEffect = (orderId: string) => effect("payments_support_refund_effects", orderId);

  /** How many events an order's effect is keeping until it can decide them, and why the first still waits. */
  async function waitingOn(table: string, orderId: string) {
    const result = await pools.payments.query<{ status: string; waiting: number; reason: string | null }>(
      `SELECT status,
              COALESCE(jsonb_array_length(waiting_events), 0)::int AS waiting,
              waiting_events->0->>'reason' AS reason
       FROM ${table}
       WHERE order_id = $1`,
      [orderId],
    );
    return result.rows[0];
  }

  /** Makes a waiting decision look as if it had waited longer than a read model normally takes. */
  const ageWait = (table: string, orderId: string) =>
    pools.payments.query(
      `UPDATE ${table}
       SET waiting_events = jsonb_set(waiting_events, '{0,since}', to_jsonb($2::text))
       WHERE order_id = $1`,
      [orderId, new Date(Date.now() - 11 * 60 * 1000).toISOString()],
    );

  async function operation(refundId: string) {
    const result = await pools.payments.query(
      `SELECT status, idempotency_key, error_message FROM payments_provider_operations WHERE operation_key = $1`,
      [operationKeyFor(refundId)],
    );
    return result.rows[0];
  }

  /** How the operation is marked, what it points at, and when it is next due to be submitted. */
  async function schedule(refundId: string) {
    const result = await pools.payments.query<{
      creation_protocol: string | null;
      provider_object_reference: string | null;
      attempts: number;
      last_error: string | null;
      minutes: string;
    }>(
      `SELECT operation.creation_protocol,
              operation.provider_object_reference,
              claim.attempts,
              claim.last_error,
              (EXTRACT(EPOCH FROM (claim.claim_expires_at - now())) / 60)::text AS minutes
       FROM payments_provider_operations AS operation
       JOIN payments_work_claims AS claim
         ON claim.work_kind = 'payment-webhook-effect'
        AND claim.entity_id = operation.operation_key
       WHERE operation.operation_key = $1`,
      [operationKeyFor(refundId)],
    );
    const row = result.rows[0];
    return row ? { ...row, minutes: Number(row.minutes) } : undefined;
  }

  async function resumeRuns() {
    const result = await pools.payments.query<{
      status: string;
      outcome: string;
      code: string | null;
      operator_reason: string | null;
    }>(
      `SELECT status,
              summary->>'outcome' AS outcome,
              summary->>'code' AS code,
              summary->>'operator_reason' AS operator_reason
       FROM payments_reconciliation_runs
       WHERE kind = 'refund-resume'
       ORDER BY started_at, completed_at`,
    );
    return result.rows;
  }

  /** The records left when the processor reports that a refund it accepted did not reach the buyer. */
  async function processorFailureRuns() {
    const result = await pools.payments.query<{
      status: string;
      refund_id: string;
      recorded_as: string;
      parked: string;
    }>(
      `SELECT status,
              summary->>'refund_id' AS refund_id,
              summary->>'recorded_as' AS recorded_as,
              summary->>'parked' AS parked
       FROM payments_reconciliation_runs
       WHERE kind = 'refund-processor-failure'
       ORDER BY started_at, completed_at`,
    );
    return result.rows;
  }

  const resume = (services: PaymentsServices, refundId: string) =>
    services.refunds.resumeParkedRefund({ refundId, reason: resumeReason }, context);
  const held = (
    refundId: string | null,
    processorRefundReference: string,
    amount: string,
    currencyCode: string | null = "usd",
  ) => ({
    refundId,
    processorRefundReference,
    amount,
    currencyCode,
    processorStatus: "succeeded",
  });
  const deliver = (services: PaymentsServices, report: PaymentProcessorWebhookEvent) => {
    reports.push(report);
    return services.payments.processWebhook({ rawBody: "{}", signatureHeader: "sig_synthetic" }, context);
  };

  /** Makes the request look as old as one the processor no longer keeps an idempotency key for. */
  const ageRequest = (refundId: string) =>
    pools.payments.query(
      `UPDATE payments_provider_operations SET created_at = now() - interval '24 hours' WHERE operation_key = $1`,
      [operationKeyFor(refundId)],
    );

  /** A cancelled order whose refund was sent once without an answer and has since grown too old to repeat. */
  async function parkUnanswered(orderId: string) {
    const refundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00");
    const mounted = mount();
    answer = noAnswer;
    await cancelOrder(orderId);
    await drainSubscriptionRunners([mounted.runner(cancellationKey)]);
    await ageRequest(refundId);
    const parked = await reconcile(mounted.services, refundId);
    answer = async () => {};
    return { ...mounted, refundId, parked };
  }

  const parkedAttention = (refundId: string) =>
    expect.objectContaining({ kind: "provider-operation", operation_key: operationKeyFor(refundId) });

  function processorReport(orderId: string, refundId: string, amount: string): PaymentProcessorWebhookEvent {
    return {
      eventId: `evt_synthetic_${refundId}`,
      kind: "payment-refunded",
      processorName: "stripe",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: `pi_synthetic_${orderId}`,
      processorRefundReference: `re_reported_${refundId}`,
      internalPaymentId: paymentIdFor(orderId) as never,
      refundId,
      orderIds: [orderId] as never,
      amount,
      currencyCode: "usd",
      processorStatus: "succeeded",
      occurredAt: now,
      failureCode: null,
      failureMessage: null,
    };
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
    return scan(services);
  }

  /** Runs the scheduled refund decisions and then the Payment reconciliation pass, submitting only what is due. */
  const scan = async (services: PaymentsServices, claimOwnerId = "wrk_synthetic_refunds") => {
    await services.takeUpWaitingRefundDecisions();
    return services.payments.scanPaymentsNeedingReconciliation({ limit: 10, claimOwnerId }, context);
  };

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
    // The mark keeps a release that cannot submit this operation from selecting it.
    expect(await schedule(refundId)).toMatchObject({ creation_protocol: "reserve-before-send" });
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
      failure_message: "The request to the payment processor did not complete (request-failed).",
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

  it("keeps submitting the same request, later each time, while the processor cannot be reached", async () => {
    const orderId = "ord_synthetic_outage";
    const refundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00");
    const { runner, services } = mount();
    answer = noAnswer;
    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);

    const first = await schedule(refundId);
    expect(first).toMatchObject({
      attempts: 1,
      last_error: "The request to the payment processor did not complete (request-failed).",
    });
    expect(first!.minutes).toBeGreaterThan(4);
    expect(first!.minutes).toBeLessThanOrEqual(5);

    // A pass that comes before the next submission is due leaves the refund alone.
    expect(await scan(services)).toMatchObject({ provider_operations_checked: 0 });
    expect(sends).toHaveLength(1);

    const retried = await reconcile(services, refundId);
    expect(retried).toMatchObject({ provider_operations_checked: 1, provider_operations_resolved: 0 });
    expect(sends).toHaveLength(2);
    const second = await schedule(refundId);
    expect(second).toMatchObject({ attempts: 2 });
    expect(second!.minutes).toBeGreaterThan(9);
    expect(second!.minutes).toBeLessThanOrEqual(10);
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "processing", attempts: 2 });
    expect(await operation(refundId)).toMatchObject({ status: "pending", idempotency_key: operationKeyFor(refundId) });
    // No outcome is known, so none is recorded and the buyer is told nothing.
    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual(["payments.refund-requested"]);

    answer = async () => {};
    expect(await reconcile(services, refundId)).toMatchObject({ provider_operations_resolved: 1 });

    expect(sends).toHaveLength(3);
    for (const send of sends) expect(send).toEqual(sends[0]);
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(await operation(refundId)).toMatchObject({ status: "succeeded" });
    expect(await errors(cancellationKey)).toEqual({ poison: [], blocked: [] });
  });

  it("ends a refund the processor refuses for good and keeps it in front of an operator", async () => {
    const orderId = "ord_synthetic_refused";
    const refundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00");
    const { runner, services } = mount();
    answer = refuse;
    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);

    expect(sends).toHaveLength(1);
    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual([
      "payments.refund-requested",
      "payments.refund-failed",
    ]);
    const parked = await cancellationEffect(orderId);
    expect(parked).toMatchObject({ refund_id: refundId, requested_amount: "10.00", status: "manual-review" });
    expect(parked?.failure_message).toContain("was refused by the payment processor");
    expect(await operation(refundId)).toMatchObject({ status: "failed", idempotency_key: operationKeyFor(refundId) });
    // The Payment keeps the amount reserved against any other refund of the order.
    expect(await eventTypes(`payments.payment-${paymentIdFor(orderId)}`)).toEqual([
      "payments.payment-created",
      "payments.payment-captured",
      "payments.payment-refund-requested",
    ]);

    answer = async () => {};
    for (const pass of [await reconcile(services, refundId), await scan(services)]) {
      expect(pass).toMatchObject({ provider_operations_checked: 0 });
      expect(pass.attention_items).toContainEqual(parkedAttention(refundId));
    }
    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);
    expect(sends).toHaveLength(1);
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "manual-review" });
    expect(await errors(cancellationKey)).toEqual({ poison: [], blocked: [] });
  });

  it("stops repeating a request that is too old to repeat safely, without recording an outcome", async () => {
    const orderId = "ord_synthetic_parked";
    const { runner, services, refundId, parked } = await parkUnanswered(orderId);

    expect(parked).toMatchObject({ provider_operations_checked: 1, provider_operations_resolved: 1 });
    expect(parked.attention_items).toContainEqual({
      kind: "provider-operation",
      operation_key: operationKeyFor(refundId),
      reason: expect.stringContaining("beyond the safe processor retry window"),
    });
    expect(sends).toHaveLength(1);
    const effectRow = await cancellationEffect(orderId);
    expect(effectRow).toMatchObject({ requested_amount: "10.00", status: "manual-review", attempts: 1 });
    expect(effectRow?.failure_message).toContain("needs manual review");
    expect(await operation(refundId)).toMatchObject({ status: "failed" });
    // Without an answer the refund may still have gone through, so it is not recorded as failed.
    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual(["payments.refund-requested"]);

    // It stays in every pass's attention, and nothing submits it until an operator resumes it.
    for (const pass of [await reconcile(services, refundId), await scan(services)]) {
      expect(pass).toMatchObject({ provider_operations_checked: 0 });
      expect(pass.attention_items).toContainEqual(parkedAttention(refundId));
    }
    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);
    expect(sends).toHaveLength(1);
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "manual-review" });
    expect(await errors(cancellationKey)).toEqual({ poison: [], blocked: [] });
  });

  it("resumes a parked refund for the same amount only once the processor confirms it holds none", async () => {
    const orderId = "ord_synthetic_resumed";
    const { services, refundId } = await parkUnanswered(orderId);
    const resumeIt = () => resume(services, refundId);

    // The processor cannot say what it holds.
    heldByProcessor = null;
    expect(await resumeIt()).toMatchObject({ outcome: "refused", code: "refund_processor_state_unknown" });
    // The processor holds a refund on this payment that is not recorded here.
    heldByProcessor = { refunds: [held(null, "re_synthetic_unrecorded", "3.00")] };
    expect(await resumeIt()).toMatchObject({ outcome: "refused", code: "refund_processor_unrecorded_refunds" });
    expect(await operation(refundId)).toMatchObject({ status: "failed", idempotency_key: operationKeyFor(refundId) });
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "manual-review" });
    expect(sends).toHaveLength(1);

    heldByProcessor = { refunds: [] };
    const resumed = await resumeIt();

    // The first request is past the time its key can be repeated, so a new key is recorded for it.
    expect(resumed).toMatchObject({ outcome: "resumed", refundId, amount: "10.00", newIdempotencyKey: true });
    const resumedKey = (resumed as { idempotencyKey: string }).idempotencyKey;
    expect(resumedKey.startsWith(`${operationKeyFor(refundId)}:resumed:`)).toBe(true);
    expect(await operation(refundId)).toMatchObject({ status: "pending", idempotency_key: resumedKey });
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "processing", requested_amount: "10.00" });
    // Resuming sends nothing itself, and a second resume finds nothing parked.
    expect(sends).toHaveLength(1);
    expect(await resumeIt()).toEqual({ outcome: "not-parked", refundId, status: "pending" });

    expect(await scan(services)).toMatchObject({ provider_operations_checked: 1, provider_operations_resolved: 1 });

    expect(sends).toHaveLength(2);
    expect(sends[1]).toEqual({ ...sends[0], idempotencyKey: resumedKey });
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(await operation(refundId)).toMatchObject({ status: "succeeded" });
    expect(
      (await eventsOf(`payments.payment-${paymentIdFor(orderId)}`)).filter(
        (event) => event.event_type === "payments.payment-refund-requested",
      ),
    ).toEqual([{ event_type: "payments.payment-refund-requested", amount: "10.00" }]);
    expect(await resumeRuns()).toEqual([
      {
        status: "attention-required",
        outcome: "refused",
        code: "refund_processor_state_unknown",
        operator_reason: resumeReason,
      },
      {
        status: "attention-required",
        outcome: "refused",
        code: "refund_processor_unrecorded_refunds",
        operator_reason: resumeReason,
      },
      { status: "completed", outcome: "resumed", code: null, operator_reason: resumeReason },
    ]);
  });

  it("closes a parked refund the processor already holds instead of sending it again", async () => {
    const orderId = "ord_synthetic_held";
    const { services, refundId } = await parkUnanswered(orderId);

    heldByProcessor = { refunds: [held(refundId, "re_synthetic_held", "4.00")] };
    expect(await resume(services, refundId)).toMatchObject({
      outcome: "refused",
      code: "refund_processor_mismatch",
    });
    expect(await operation(refundId)).toMatchObject({ status: "failed" });

    // A refund in another currency, or in none that can be read, is not taken for this one.
    for (const currencyCode of ["eur", null]) {
      heldByProcessor = { refunds: [held(refundId, "re_synthetic_held", "10.00", currencyCode)] };
      expect(await resume(services, refundId)).toMatchObject({
        outcome: "refused",
        code: "refund_processor_state_unknown",
      });
      expect(await operation(refundId)).toMatchObject({ status: "failed" });
      expect(await cancellationEffect(orderId)).toMatchObject({ status: "manual-review" });
      expect((await scan(services)).attention_items).toContainEqual(parkedAttention(refundId));
    }

    heldByProcessor = { refunds: [held(refundId, "re_synthetic_held", "10.00")] };
    expect(await resume(services, refundId)).toEqual({
      outcome: "at-processor",
      refundId,
      processorRefundReference: "re_synthetic_held",
    });

    expect(sends).toHaveLength(1);
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(await operation(refundId)).toMatchObject({ status: "succeeded" });
    expect(await schedule(refundId)).toMatchObject({ provider_object_reference: "re_synthetic_held" });
    const later = await reconcile(services, refundId);
    expect(later).toMatchObject({ provider_operations_checked: 0 });
    expect(later.attention_items).not.toContainEqual(parkedAttention(refundId));
    expect(sends).toHaveLength(1);
  });

  it("sends a refused refund again under a new recorded key once an operator resumes it", async () => {
    const orderId = "ord_synthetic_refused_resumed";
    const refundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00");
    const { runner, services } = mount();
    answer = refuse;
    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);
    expect(await operation(refundId)).toMatchObject({ status: "failed" });

    answer = async () => {};
    heldByProcessor = { refunds: [] };
    const resumed = await resume(services, refundId);
    expect(resumed).toMatchObject({ outcome: "resumed", amount: "10.00", newIdempotencyKey: true });
    expect(await scan(services)).toMatchObject({ provider_operations_resolved: 1 });

    expect(sends).toHaveLength(2);
    expect(sends[1]).toEqual({ ...sends[0], idempotencyKey: (resumed as { idempotencyKey: string }).idempotencyKey });
    expect(sends[1]!.idempotencyKey).not.toBe(sends[0]!.idempotencyKey);
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(await operation(refundId)).toMatchObject({ status: "succeeded" });

    reports.push(processorReport(orderId, refundId, "10.00"));
    await services.payments.processWebhook({ rawBody: "{}", signatureHeader: "sig_synthetic" }, context);
    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual([
      "payments.refund-requested",
      "payments.refund-failed",
      "payments.refund-issued",
    ]);
  });

  it("sends neither of two parked refunds of one amount while the processor holds a refund recorded for neither", async () => {
    const orderId = "ord_synthetic_pair";
    const supportRequestId = "sup_synthetic_pair";
    const supportRefundId = refundIdForSupportRequest(supportRequestId);
    const cancellationRefundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00");
    const { runner, services } = mount();
    answer = noAnswer;
    await append("platform-operations", "support.support-request-synthetic_pair", [
      {
        eventType: "support.support-request.resolved",
        payload: {
          supportRequestId,
          orderId,
          resolution: { resolutionType: "partial-refund", refundAmount: "5.00", summary: "Half back", resolvedAt: now },
        },
      },
    ]);
    await drainSubscriptionRunners([runner(supportKey)]);
    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);
    expect(sends.map((send) => [send.refundId, send.amount])).toEqual([
      [supportRefundId, "5.00"],
      [cancellationRefundId, "5.00"],
    ]);
    await ageRequest(supportRefundId);
    await ageRequest(cancellationRefundId);
    await reconcile(services, supportRefundId);
    await reconcile(services, cancellationRefundId);
    answer = async () => {};
    expect(await operation(supportRefundId)).toMatchObject({ status: "failed" });
    expect(await operation(cancellationRefundId)).toMatchObject({ status: "failed" });

    // A capped list of parked refunds says how many it left out.
    expect(await listParkedRefundEffectOperations(pools.payments, 1)).toEqual({
      listed: [expect.objectContaining({ payment_id: paymentIdFor(orderId) })],
      unlisted: {
        payment_id: null,
        operation_key: null,
        reason: "1 more parked refund is waiting for an operator and is not listed here.",
      },
    });
    expect((await listParkedRefundEffectOperations(pools.payments)).unlisted).toBeNull();

    // The processor holds one refund of that amount, and it carries neither request's refund id.
    heldByProcessor = { refunds: [held(null, "re_synthetic_other", "5.00")] };
    for (const refundId of [supportRefundId, cancellationRefundId]) {
      expect(await resume(services, refundId)).toMatchObject({
        outcome: "refused",
        code: "refund_processor_unrecorded_refunds",
      });
      expect(await operation(refundId)).toMatchObject({ status: "failed", idempotency_key: operationKeyFor(refundId) });
    }
    expect(sends).toHaveLength(2);

    // A refund that carries one request's id is that request's: it is closed, and the other is sent.
    heldByProcessor = { refunds: [held(supportRefundId, "re_synthetic_support", "5.00")] };
    expect(await resume(services, cancellationRefundId)).toMatchObject({ outcome: "resumed", amount: "5.00" });
    expect(await resume(services, supportRefundId)).toEqual({
      outcome: "at-processor",
      refundId: supportRefundId,
      processorRefundReference: "re_synthetic_support",
    });
    expect(await scan(services)).toMatchObject({ provider_operations_checked: 1, provider_operations_resolved: 1 });

    expect(sends).toHaveLength(3);
    expect(sends[2]).toMatchObject({ refundId: cancellationRefundId, amount: "5.00" });
    expect(await operation(supportRefundId)).toMatchObject({ status: "succeeded" });
    expect(await operation(cancellationRefundId)).toMatchObject({ status: "succeeded" });
  });

  it("gives the processor only the support request a refund belongs to", async () => {
    const orderId = "ord_synthetic_reason";
    const supportRequestId = "sup_synthetic_reason";
    const summary = "The buyer wrote at length about what arrived. ".repeat(40).trim();
    await prepareOrder(orderId, "10.00");
    const { runner } = mount();

    await append("platform-operations", "support.support-request-synthetic_reason", [
      {
        eventType: "support.support-request.resolved",
        payload: {
          supportRequestId,
          orderId,
          resolution: { resolutionType: "partial-refund", refundAmount: "4.00", summary, resolvedAt: now },
        },
      },
    ]);
    await drainSubscriptionRunners([runner(supportKey)]);

    expect(sends.map((send) => [send.refundId, send.amount, send.reason])).toEqual([
      [refundIdForSupportRequest(supportRequestId), "4.00", `Support ${supportRequestId}`],
    ]);
    expect(await errors(supportKey)).toEqual({ poison: [], blocked: [] });
  });

  it("parks a refund whose key the processor holds for a different request, and resumes it under a new key", async () => {
    const orderId = "ord_synthetic_key";
    const refundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00");
    const { runner, services } = mount();
    answer = async () => {
      throw new ProviderIdempotencyConflictError("The key was first used for a different request.", 400);
    };
    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);

    expect(await operation(refundId)).toMatchObject({
      status: "failed",
      idempotency_key: operationKeyFor(refundId),
      error_message: expect.stringContaining("holds its request key for a different request"),
    });
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "manual-review", attempts: 1 });
    // What the first request did is not known, so the refund is not recorded as failed.
    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual(["payments.refund-requested"]);
    expect(await errors(cancellationKey)).toEqual({ poison: [], blocked: [] });

    answer = async () => {};
    heldByProcessor = { refunds: [] };
    const resumed = await resume(services, refundId);
    expect(resumed).toMatchObject({ outcome: "resumed", amount: "10.00", newIdempotencyKey: true });
    expect(await scan(services)).toMatchObject({ provider_operations_resolved: 1 });

    expect(sends).toHaveLength(2);
    expect(sends[1]).toEqual({ ...sends[0], idempotencyKey: (resumed as { idempotencyKey: string }).idempotencyKey });
    expect(sends[1]!.idempotencyKey).not.toBe(operationKeyFor(refundId));
    expect(await operation(refundId)).toMatchObject({ status: "succeeded" });
  });

  it("parks a refund the processor accepted and then reports as failed, and sends it again only once resumed", async () => {
    const orderId = "ord_synthetic_bounced";
    const refundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00");
    const { runner, services } = mount();
    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);
    expect(await operation(refundId)).toMatchObject({ status: "succeeded" });
    const failed: PaymentProcessorWebhookEvent = {
      ...processorReport(orderId, refundId, "10.00"),
      eventId: `evt_synthetic_failed_${refundId}`,
      processorRefundReference: `re_synthetic_${refundId}`,
      processorStatus: "failed",
      failureCode: "lost_or_stolen_card",
    };

    // A report about some other processor refund of this request changes nothing.
    await deliver(services, {
      ...failed,
      eventId: "evt_synthetic_other",
      processorRefundReference: "re_synthetic_other",
    });
    expect(await operation(refundId)).toMatchObject({ status: "succeeded" });

    await deliver(services, failed);
    // The processor may report one failure more than once.
    await deliver(services, { ...failed, eventId: `evt_synthetic_failed_again_${refundId}` });

    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual([
      "payments.refund-requested",
      "payments.refund-failed",
    ]);
    const parked = await cancellationEffect(orderId);
    expect(parked).toMatchObject({ status: "manual-review", requested_amount: "10.00" });
    expect(parked?.failure_message).toContain("which then failed it (lost_or_stolen_card)");
    expect(await operation(refundId)).toMatchObject({ status: "failed", idempotency_key: operationKeyFor(refundId) });
    // The operation points at the payment again, so a resumed submission is sent against the payment.
    const target = await pools.payments.query(
      "SELECT provider_object_reference FROM payments_provider_operations WHERE operation_key = $1",
      [operationKeyFor(refundId)],
    );
    expect(target.rows).toEqual([{ provider_object_reference: `pi_synthetic_${orderId}` }]);
    expect(await processorFailureRuns()).toEqual([
      { status: "attention-required", refund_id: refundId, recorded_as: "failed", parked: "true" },
    ]);
    const pass = await scan(services);
    expect(pass).toMatchObject({ provider_operations_checked: 0 });
    expect(pass.attention_items).toContainEqual(parkedAttention(refundId));
    expect(sends).toHaveLength(1);

    heldByProcessor = { refunds: [] };
    const resumed = await resume(services, refundId);
    expect(resumed).toMatchObject({ outcome: "resumed", amount: "10.00", newIdempotencyKey: true });
    expect(await scan(services)).toMatchObject({ provider_operations_resolved: 1 });

    expect(sends).toHaveLength(2);
    expect(sends[1]).toEqual({ ...sends[0], idempotencyKey: (resumed as { idempotencyKey: string }).idempotencyKey });
    await deliver(services, processorReport(orderId, refundId, "10.00"));
    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual([
      "payments.refund-requested",
      "payments.refund-failed",
      "payments.refund-issued",
    ]);
    expect(
      (await eventsOf(`payments.payment-${paymentIdFor(orderId)}`)).filter(
        (event) => event.event_type === "payments.payment-refunded",
      ),
    ).toEqual([{ event_type: "payments.payment-refunded", amount: "10.00" }]);
  });

  it("keeps a refund recorded as issued when the processor then reports it failed, and does not send it again", async () => {
    const orderId = "ord_synthetic_issued_failed";
    const refundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00");
    const { runner, services } = mount();
    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);
    const issued = processorReport(orderId, refundId, "10.00");
    await deliver(services, issued);
    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual([
      "payments.refund-requested",
      "payments.refund-issued",
    ]);

    await deliver(services, {
      ...issued,
      eventId: `evt_synthetic_failed_${refundId}`,
      processorStatus: "failed",
      failureCode: "declined",
    });

    // What was recorded stands; the refund is put in front of an operator.
    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual([
      "payments.refund-requested",
      "payments.refund-issued",
    ]);
    expect(await eventTypes(`payments.payment-${paymentIdFor(orderId)}`)).toEqual([
      "payments.payment-created",
      "payments.payment-captured",
      "payments.payment-refund-requested",
      "payments.payment-refunded",
    ]);
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "manual-review" });
    expect(await operation(refundId)).toMatchObject({
      status: "failed",
      error_message: expect.stringContaining("was recorded as issued and the payment processor then failed it"),
    });
    expect(await processorFailureRuns()).toEqual([
      { status: "attention-required", refund_id: refundId, recorded_as: "issued", parked: "true" },
    ]);
    expect((await scan(services)).attention_items).toContainEqual(parkedAttention(refundId));

    heldByProcessor = { refunds: [] };
    expect(await resume(services, refundId)).toMatchObject({ outcome: "refused", code: "refund_failed_after_issue" });
    expect(await operation(refundId)).toMatchObject({ status: "failed" });
    expect(await scan(services)).toMatchObject({ provider_operations_checked: 0 });
    expect(sends).toHaveLength(1);
  });

  it("closes what was waiting on a parked refund when the processor reports it", async () => {
    const orderId = "ord_synthetic_reported";
    const { services, refundId } = await parkUnanswered(orderId);

    reports.push(processorReport(orderId, refundId, "10.00"));
    await services.payments.processWebhook({ rawBody: "{}", signatureHeader: "sig_synthetic" }, context);

    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual([
      "payments.refund-requested",
      "payments.refund-issued",
    ]);
    expect(await eventTypes(`payments.payment-${paymentIdFor(orderId)}`)).toEqual([
      "payments.payment-created",
      "payments.payment-captured",
      "payments.payment-refund-requested",
      "payments.payment-refunded",
    ]);
    expect(await cancellationEffect(orderId)).toMatchObject({
      status: "refund-requested",
      requested_amount: "10.00",
      failure_message: null,
    });
    expect(await operation(refundId)).toMatchObject({ status: "succeeded", error_message: null });
    expect(await schedule(refundId)).toMatchObject({ provider_object_reference: `re_reported_${refundId}` });
    expect(await resume(services, refundId)).toEqual({
      outcome: "not-parked",
      refundId,
      status: "succeeded",
    });
    const later = await reconcile(services, refundId);
    expect(later.attention_items).not.toContainEqual(parkedAttention(refundId));
    expect(sends).toHaveLength(1);
  });

  it("reserves nothing until the payment's capture is recorded, then refunds the cancelled order", async () => {
    const orderId = "ord_synthetic_early";
    const refundId = refundIdForCancelledOrder(orderId);
    const applyCapture = await prepareOrder(orderId, "10.00", false);
    await pools.payments.query("UPDATE payments_order_inputs SET status = 'cancelled' WHERE order_id = $1", [orderId]);
    const { runner, services } = mount();

    // The capture is kept waiting, so the pass ends normally with nothing decided.
    await drainSubscriptionRunners([runner(capturedPaymentKey)]);

    expect(sends).toEqual([]);
    expect(await cancellationEffect(orderId)).toMatchObject({
      refund_id: null,
      requested_amount: null,
      status: "awaiting-source",
    });
    expect(await operation(refundId)).toBeUndefined();
    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual([]);
    expect(await errors(capturedPaymentKey)).toEqual({ poison: [], blocked: [] });

    await applyCapture();
    await scan(services);

    expect(sends).toEqual([
      expect.objectContaining({ refundId, amount: "10.00", idempotencyKey: operationKeyFor(refundId) }),
    ]);
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(await errors(capturedPaymentKey)).toEqual({ poison: [], blocked: [] });
  });

  it("stops the order's events for an operator when its refund can never be reserved as asked", async () => {
    const orderId = "ord_synthetic_invalid";
    const refundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00");
    await pools.payments.query(
      "UPDATE payments_payment_pages SET processor_payment_reference = NULL WHERE payment_id = $1",
      [paymentIdFor(orderId)],
    );
    const { runner } = mount();

    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]).catch(() => undefined);

    // Nothing half-recorded is left behind, and the event is held instead of being passed over.
    expect(sends).toEqual([]);
    expect(await cancellationEffect(orderId)).toBeUndefined();
    expect(await operation(refundId)).toBeUndefined();
    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual([]);
    const held = await errors(cancellationKey);
    expect(held.poison.length + held.blocked.length).toBeGreaterThan(0);
  });

  it.each([
    ["the stated amount", "58.70", "58.70"],
    ["everything left when no amount is stated", null, "58.70"],
    ["the smaller amount an earlier decision stated", "48.00", "48.00"],
    ["no more than was paid", "60.00", "58.70"],
  ])("refunds an order with its checkout fee: %s", async (_case, stated, refunded) => {
    // The order came to 57.20, and the buyer paid 1.50 of the checkout fee with it.
    await prepareOrder("ord_fee", "58.70");
    await pools.payments.query("UPDATE payments_order_inputs SET total_amount = 57.20 WHERE order_id = 'ord_fee'");
    await append("platform-operations", "support.support-request-fee", [
      {
        eventType: "support.support-request.resolved",
        payload: {
          supportRequestId: "sup_fee",
          orderId: "ord_fee",
          resolution: {
            resolutionType: "full-refund",
            refundAmount: stated,
            summary: "Synthetic resolution",
            resolvedAt: now,
          },
        },
      },
    ]);
    await mount().pass("support");
    expect(await supportEffect("ord_fee")).toMatchObject({ requested_amount: refunded });
  });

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

  it("refunds nothing more when an order is closed because it was refunded in full", async () => {
    const orderId = "ord_synthetic_closed";
    await prepareOrder(orderId, "10.00");
    const { runner } = mount();
    await resolveSupportRequest("sup_synthetic_closed", orderId);
    await drainSubscriptionRunners([runner(supportKey)]);
    expect(sends.map((send) => send.amount)).toEqual(["10.00"]);

    await cancelOrder(orderId, "support-cancel-order");
    await drainSubscriptionRunners([runner(cancellationKey)]);
    expect(sends).toHaveLength(1);
    expect((await cancellationEffect(orderId))?.status).toBe("skipped");
    expect(await errors(cancellationKey)).toEqual({ poison: [], blocked: [] });
  });

  describe("support's decision on a return its seller objected to", () => {
    const orderId = "ord_synthetic_return_decided";
    const supportRequestId = "sup_synthetic_return_decided";
    const refundId = refundIdForSupportRequest(supportRequestId);
    const later = "2026-10-06T12:00:00.000Z";
    const report = (type: string, payload: JsonObject) =>
      append("platform-operations", "support.support-request-synthetic_return_decided", [
        { eventType: `support.support-request.${type}`, payload: { supportRequestId, orderId, ...payload } },
      ]);
    const decided = (outcome: string, refundAmount: JsonObject[string]) =>
      report("return-decided", {
        outcome,
        refundAmount,
        reason: "The photos show a new crease.",
        decidedAt: later,
        decidedByAccountId: "acc_synthetic_support",
      });
    const sent = () => sends.map((send) => [send.refundId, send.amount]);

    /** A return for refund of a 20.00 order that came back, with what the buyer pays for its label. */
    async function returned(buyerPostageCents = 0, objected = true) {
      await prepareOrder(orderId, "20.00");
      const mounted = mount();
      await report("resolved", {
        resolution: { resolutionType: "return-for-refund", refundAmount: null, summary: "Return it.", resolvedAt: now },
      });
      await mounted.pass("support");
      const returnShipmentId = "rsh_synthetic_return_decided";
      await append("fulfillment", "fulfillment.return-shipment-synthetic_return_decided", [
        {
          eventType: "fulfillment.return-shipment.requested.v2",
          payload: { returnShipmentId, supportRequestId, costPayer: "buyer", requestedAt: now },
        },
        {
          eventType: "fulfillment.return-shipment.label-ready.v1",
          payload: {
            returnShipmentId,
            postageAmountCents: buyerPostageCents,
            postageCurrency: "usd",
            readyAt: now,
          },
        },
      ]);
      await mounted.runner("payments-support-refund-effect:fulfillment:v1").runOnce();
      await report("return-delivered", { deliveredAt: now, returnRefundReleaseDueAt: later });
      if (objected) await report("return-condition-disputed", { disputedAt: now, reason: "It came back creased." });
      await mounted.pass("support");
      return mounted;
    }

    it.each([
      ["what support decided, postage included", "7.50", "7.50"],
      ["no more than the return can pay after the buyer's label", "19.00", "16.00"],
    ])("sends the buyer %s", async (_what, amount, expected) => {
      const { pass } = await returned(400);
      await decided("part", amount);
      await pass("support");
      expect(sent()).toEqual([[refundId, expected]]);
      expect(await supportEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: expected });

      // The decision again, and the refund of a release that comes after it, send nothing more.
      await decided("part", amount);
      await report("return-refund-released", { releasedAt: later });
      await pass("support");
      expect(sent()).toHaveLength(1);
      expect(await errors(supportKey)).toEqual({ poison: [], blocked: [] });
    });

    it("leaves a full refund to the release that comes with it", async () => {
      const { pass } = await returned(400);
      await decided("full", "16.00");
      await pass("support");
      expect(sent()).toEqual([]);
      await report("return-refund-released", { releasedAt: later });
      await pass("support");
      expect(sent()).toEqual([[refundId, "16.00"]]);
    });

    it("refunds nothing when support decides against a refund, whatever comes after it", async () => {
      const { pass } = await returned();
      await decided("none", null);
      await decided("none", null);
      await report("return-refund-released", { releasedAt: later });
      await pass("support");
      expect(sent()).toEqual([]);
      expect(await supportEffect(orderId)).toMatchObject({ status: "declined", failure_message: null });
      expect(await errors(supportKey)).toEqual({ poison: [], blocked: [] });
    });

    it.each([
      ["part", null],
      ["part", "0.00"],
      ["part", "-3.00"],
      ["part", "seven"],
      ["half", "7.50"],
    ])("asks an operator instead of refunding for %s of %s", async (outcome, amount) => {
      const { pass } = await returned();
      await decided(outcome, amount);
      await pass("support");
      expect(sent()).toEqual([]);
      expect(await supportEffect(orderId)).toMatchObject({
        status: "manual-review",
        failure_message: "Support's decision on the return names no amount that can be refunded.",
      });
      expect(await errors(supportKey)).toEqual({ poison: [], blocked: [] });
    });

    it("still refunds a remedy after support decided against a refund", async () => {
      const { pass } = await returned();
      await decided("none", null);
      const release = remedyReleased("rmd_synthetic_declined", supportRequestId);
      await report("refund-released.v1", release.payload);
      await pass("support");
      expect(sent()).toEqual([["rfd_synthetic_declined", "10.00"]]);
      expect(await supportEffect(orderId)).toMatchObject({
        refund_id: "rfd_synthetic_declined",
        status: "refund-requested",
      });
      expect(await remedyAttention()).toEqual([]);
      expect(await errors(supportKey)).toEqual({ poison: [], blocked: [] });
    });

    it("never adds a remedy to the part support decided, and tells an operator", async () => {
      const { pass } = await returned();
      await decided("part", "7.50");
      await pass("support");
      const effect = await supportEffect(orderId);
      await report("refund-released.v1", remedyReleased("rmd_synthetic_topup", supportRequestId).payload);
      await pass("support");
      expect(sent()).toEqual([[refundId, "7.50"]]);
      expect(await supportEffect(orderId)).toEqual(effect);
      expect((await remedyAttention()).map(({ summary }) => summary)).toEqual([
        expect.objectContaining({
          refund_id: refundId,
          reason: "The remedy's refund was not made, because its support request already has another refund.",
        }),
      ]);
      expect(await errors(supportKey)).toEqual({ poison: [], blocked: [] });
    });

    it("ignores a decision on a refund that was already released", async () => {
      const { pass } = await returned(0, false);
      await report("return-refund-released", { releasedAt: later });
      await decided("none", null);
      await decided("part", "3.00");
      await pass("support");
      expect(sent()).toEqual([[refundId, "20.00"]]);
      expect(await supportEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "20.00" });
    });
  });

  /** The refunds recorded on the order's payment, with what each returned to wallet balance. */
  async function recordedRefunds(orderId: string) {
    const result = await pools.payments.query<{ refund_id: string; amount: string; wallet: string | null }>(
      `SELECT payload->>'refundId' AS refund_id,
              payload->>'amount' AS amount,
              payload->>'balanceCreditRefundAmount' AS wallet
       FROM event_store_events
       WHERE stream_id = $1
         AND event_type = 'payments.payment-refunded'
       ORDER BY stream_version`,
      [`payments.payment-${paymentIdFor(orderId)}`],
    );
    return result.rows;
  }

  it("asks the processor only for what it charged when a cancelled order was partly paid from wallet balance", async () => {
    const orderId = "ord_synthetic_split";
    const refundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00", true, "4.00");
    const { runner, services } = mount();

    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);

    expect(sends.map((send) => [send.refundId, send.amount])).toEqual([[refundId, "6.00"]]);
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    // The wallet part waits for the processor's own part.
    expect(await recordedRefunds(orderId)).toEqual([]);

    await expect(deliver(services, processorReport(orderId, refundId, "6.00"))).resolves.toMatchObject({
      received: true,
    });
    expect(await recordedRefunds(orderId)).toEqual([{ refund_id: refundId, amount: "10.00", wallet: "4.00" }]);
    expect(await errors(cancellationKey)).toEqual({ poison: [], blocked: [] });
  });

  it("completes the refund of a cancelled order paid only from wallet balance without the processor", async () => {
    const orderId = "ord_synthetic_wallet";
    const refundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00", true, "10.00");
    const { runner, services } = mount();

    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);
    await scan(services);

    expect(sends).toEqual([]);
    expect(await operation(refundId)).toBeUndefined();
    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual([
      "payments.refund-requested",
      "payments.refund-issued",
    ]);
    expect(await recordedRefunds(orderId)).toEqual([{ refund_id: refundId, amount: "10.00", wallet: "10.00" }]);
    expect(await cancellationEffect(orderId)).toMatchObject({
      refund_id: refundId,
      status: "refund-requested",
      requested_amount: "10.00",
      failure_message: null,
    });
    expect(await errors(cancellationKey)).toEqual({ poison: [], blocked: [] });
  });

  const refundedOnce = (refundId: string) => [
    expect.objectContaining({ refundId, amount: "10.00", idempotencyKey: operationKeyFor(refundId) }),
  ];
  const noneHeld = { poison: [], blocked: [] };

  it("refunds a cancelled order whose capture was decided first and is not on the payment page yet", async () => {
    const orderId = "ord_synthetic_page_behind";
    const refundId = refundIdForCancelledOrder(orderId);
    await recordOrder(orderId, "10.00");
    const { pass, services } = mount();

    // The capture is decided while the order is not cancelled. The cancellation is then delivered
    // after Payments has read it, and before the payment page has the capture.
    await pass("order-input", "capture");
    await recordCancellation(orderId);
    await pass("order-input", "cancellation");

    expect(await cancellationEffect(orderId)).toMatchObject({ refund_id: null, status: "awaiting-source" });
    expect(sends).toEqual([]);
    expect(await errors(cancellationKey)).toEqual(noneHeld);

    await pass("payment-page", "cancellation", "capture");
    await scan(services);

    expect(sends).toEqual(refundedOnce(refundId));
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(await errors(cancellationKey)).toEqual(noneHeld);
    expect(await errors(capturedPaymentKey)).toEqual(noneHeld);
  });

  it("refunds a cancelled order whose cancellation is delivered before Payments has read it", async () => {
    const orderId = "ord_synthetic_cancellation_unread";
    const refundId = refundIdForCancelledOrder(orderId);
    await recordOrder(orderId, "10.00");
    const { pass, services } = mount();

    // The cancellation is delivered while Payments has read neither it nor the capture. The capture
    // is then delivered while the order still reads as not cancelled, and waits behind it.
    await pass("order-input");
    await recordCancellation(orderId);
    await pass("cancellation");
    expect(await waitingOn("payments_order_cancellation_refund_effects", orderId)).toMatchObject({
      status: "awaiting-source",
      waiting: 1,
    });
    await pass("payment-page", "capture");
    expect(await waitingOn("payments_order_cancellation_refund_effects", orderId)).toMatchObject({
      status: "awaiting-source",
      waiting: 2,
    });
    expect(sends).toEqual([]);

    await pass("order-input", "cancellation", "capture");
    await scan(services);

    expect(sends).toEqual(refundedOnce(refundId));
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(await errors(cancellationKey)).toEqual(noneHeld);
  });

  it("refunds a cancelled order that Payments had not read at all when its cancellation was delivered", async () => {
    const orderId = "ord_synthetic_order_unread";
    const refundId = refundIdForCancelledOrder(orderId);
    await recordOrder(orderId, "10.00");
    await recordCancellation(orderId);
    const { pass, services } = mount();

    await pass("payment-page", "capture", "cancellation");
    expect(await cancellationEffect(orderId)).toMatchObject({ refund_id: null, status: "awaiting-source" });
    expect(sends).toEqual([]);

    await pass("order-input", "cancellation", "capture");
    await scan(services);

    expect(sends).toEqual(refundedOnce(refundId));
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(await errors(cancellationKey)).toEqual(noneHeld);
    expect(await errors(capturedPaymentKey)).toEqual(noneHeld);
  });

  it("decides an order's cancellation only once another refund effect deciding on that order has finished", async () => {
    const orderId = "ord_synthetic_in_turn";
    const refundId = refundIdForCancelledOrder(orderId);
    await recordOrder(orderId, "10.00");
    const { pass, settle } = mount();
    await settle();
    await recordCancellation(orderId);
    await pass("order-input");

    // Another refund effect is deciding on the order and has not committed yet.
    const other = await pools.payments.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `payments:order-refund-effect:${orderId}`,
      ]);
      let decided = false;
      const deciding = pass("cancellation").then(() => {
        decided = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 750));
      expect(decided).toBe(false);
      expect(await cancellationEffect(orderId)).toBeUndefined();
      expect(sends).toEqual([]);

      await other.query("COMMIT");
      await deciding;
    } finally {
      await other.query("ROLLBACK").catch(() => undefined);
      other.release();
    }

    expect(sends).toEqual(refundedOnce(refundId));
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(await errors(cancellationKey)).toEqual(noneHeld);
  });

  it("ends the cancellation of an order that was never paid without a refund, and goes on to the next order", async () => {
    const unpaid = "ord_synthetic_never_paid";
    const started = "ord_synthetic_payment_started";
    const paid = "ord_synthetic_paid_after";
    await recordOrder(unpaid, "10.00", "none");
    await recordOrder(started, "10.00", "started");
    await recordOrder(paid, "10.00");
    const { settle } = mount();
    await recordCancellation(unpaid);
    await recordCancellation(started);
    await recordCancellation(paid);

    await settle();

    for (const orderId of [unpaid, started]) {
      expect(await cancellationEffect(orderId)).toMatchObject({
        refund_id: null,
        requested_amount: null,
        status: "skipped",
        failure_message: "Captured payment was not found for self-service cancellation.",
      });
    }
    // Neither order holds back the cancellation recorded after it.
    expect(sends).toEqual(refundedOnce(refundIdForCancelledOrder(paid)));
    expect(await cancellationEffect(paid)).toMatchObject({ status: "refund-requested" });
    expect(await errors(cancellationKey)).toEqual(noneHeld);
  });

  it("refunds a payment captured after its order's cancellation was decided, also while the order is read again", async () => {
    const orderId = "ord_synthetic_late_capture";
    const refundId = refundIdForCancelledOrder(orderId);
    const capture = await recordOrder(orderId, "10.00", "started");
    const { pass, settle } = mount();
    await recordCancellation(orderId);
    await settle();
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "skipped" });

    // Reading the order again from its first event shows it as not cancelled until its cancellation is read again.
    await pools.payments.query(
      "UPDATE payments_order_inputs SET status = 'pending-reservation', cancelled_at = NULL WHERE order_id = $1",
      [orderId],
    );
    await capture();
    await pass("payment-page", "capture");

    expect(sends).toEqual(refundedOnce(refundId));
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(await errors(capturedPaymentKey)).toEqual(noneHeld);
  });

  it("refunds a support resolution delivered before the payment page has the capture", async () => {
    const orderId = "ord_synthetic_support_page_behind";
    const supportRequestId = "sup_synthetic_page_behind";
    const refundId = refundIdForSupportRequest(supportRequestId);
    await recordOrder(orderId, "10.00");
    const { pass, services } = mount();
    await pass("order-input");
    await resolveSupportRequest(supportRequestId, orderId);

    await pass("support");
    expect(await supportEffect(orderId)).toMatchObject({ refund_id: null, status: "awaiting-source" });
    expect(sends).toEqual([]);
    expect(await errors(supportKey)).toEqual(noneHeld);

    await pass("payment-page", "support");
    await scan(services);

    expect(sends).toEqual(refundedOnce(refundId));
    expect(await supportEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(await errors(supportKey)).toEqual(noneHeld);
  });

  it("refunds a support resolution delivered before Payments has read the order", async () => {
    const orderId = "ord_synthetic_support_order_unread";
    const supportRequestId = "sup_synthetic_order_unread";
    const refundId = refundIdForSupportRequest(supportRequestId);
    await recordOrder(orderId, "10.00");
    const { pass, services } = mount();
    await pass("payment-page");
    await resolveSupportRequest(supportRequestId, orderId);

    await pass("support");
    expect(await supportEffect(orderId)).toMatchObject({ refund_id: null, status: "awaiting-source" });
    expect(sends).toEqual([]);

    await pass("order-input", "support");
    await scan(services);

    expect(sends).toEqual(refundedOnce(refundId));
    expect(await supportEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(await errors(supportKey)).toEqual(noneHeld);
  });

  const remedyReleased = (remedyId: string, request: string) => ({
    eventType: "support.support-request.refund-released.v1",
    payload: {
      factSchemaVersion: 1,
      supportRequestId: request,
      remedyId,
      idempotencyKey: `release-${remedyId}`,
      causationId: "fct_trigger",
      policyVersion: "policy_1",
      occurredAt: now,
      coverageId: "cov_1",
      refundAmount: "10.00",
      currencyCode: "usd",
      allocation: {
        sellerFundedAmount: "4.00",
        platformFundedAmount: "6.00",
        currencyCode: "usd",
        fundingKind: "split",
      },
      refundTrigger: "immediate",
    },
  });
  const resolvedForReturn = (request: string, order: string) => ({
    eventType: "support.support-request.resolved",
    payload: {
      supportRequestId: request,
      orderId: order,
      resolution: {
        resolutionType: "return-for-refund",
        refundAmount: null,
        summary: "Synthetic return",
        resolvedAt: now,
      },
    },
  });
  const remedyAttention = async () => {
    const result = await pools.payments.query(
      `SELECT reconciliation_run_id, attention_count, status, summary
       FROM payments_reconciliation_runs
       WHERE kind = 'support-remedy-refund-not-made'`,
    );
    return result.rows;
  };
  const returnRefundReleased = (supportRequestId: string, orderId: string) => [
    {
      eventType: "support.support-request.return-delivered",
      payload: { supportRequestId, orderId, deliveredAt: now, returnRefundReleaseDueAt: now },
    },
    {
      eventType: "support.support-request.return-refund-released",
      payload: { supportRequestId, orderId, releasedAt: now, releasedByAccountId: null, releasedByRole: "support" },
    },
  ];

  it.each(["the return's", "the remedy's own"] as const)(
    "leaves %s parked refund alone when the remedy is released during a dispute and told again after it",
    async (parked) => {
      const orderId = "ord_synthetic_remedy_parked";
      const supportRequestId = "sup_synthetic_remedy_parked";
      const stream = "support.support-request-synthetic_remedy_parked";
      const release = remedyReleased("rmd_synthetic_parked", supportRequestId);
      const ofReturn = parked === "the return's";
      const refundId = ofReturn ? refundIdForSupportRequest(supportRequestId) : "rfd_synthetic_parked";
      const paymentStatus = (status: string) =>
        pools.payments.query("UPDATE payments_payment_pages SET status = $2 WHERE payment_id = $1", [
          paymentIdFor(orderId),
          status,
        ]);
      await prepareOrder(orderId, "10.00");
      const { runner, services } = mount();
      const tell = async (...events: Parameters<typeof append>[2][number][]) => {
        await append("platform-operations", stream, events);
        await drainSubscriptionRunners([runner(supportKey)]);
      };
      answer = refuse;
      await tell(
        resolvedForReturn(supportRequestId, orderId),
        ...(ofReturn ? returnRefundReleased(supportRequestId, orderId) : [release]),
      );
      await reconcile(services, refundId);
      const before = await supportEffect(orderId);
      expect(before).toMatchObject({ refund_id: refundId, status: "manual-review" });

      await paymentStatus("disputed");
      await tell(release);
      await paymentStatus("captured");
      await tell(release);

      expect(await errors(supportKey)).toEqual({ poison: [], blocked: [] });
      expect(await supportEffect(orderId)).toEqual(before);
      expect((await remedyAttention()).map(({ summary }) => summary)).toEqual(
        ofReturn
          ? [
              expect.objectContaining({
                refund_id: refundId,
                effect_status: "manual-review",
                reason: "The remedy's refund was not made, because its support request's refund had already ended.",
              }),
            ]
          : [],
      );
    },
  );

  // A release before this rule could leave the return's refund on a failed effect.
  it("does not take a failed effect that holds another refund for a remedy", async () => {
    const orderId = "ord_synthetic_remedy_failed";
    const supportRequestId = "sup_synthetic_remedy_failed";
    const stream = "support.support-request-synthetic_remedy_failed";
    await prepareOrder(orderId, "10.00");
    const { runner } = mount();
    await append("platform-operations", stream, [
      resolvedForReturn(supportRequestId, orderId),
      ...returnRefundReleased(supportRequestId, orderId),
    ]);
    await drainSubscriptionRunners([runner(supportKey)]);
    await pools.payments.query(
      "UPDATE payments_support_refund_effects SET status = 'failed' WHERE support_request_id = $1",
      [supportRequestId],
    );
    await append("platform-operations", stream, [remedyReleased("rmd_synthetic_failed", supportRequestId)]);
    await drainSubscriptionRunners([runner(supportKey)]);

    expect(await errors(supportKey)).toEqual({ poison: [], blocked: [] });
    expect(await supportEffect(orderId)).toMatchObject({
      refund_id: refundIdForSupportRequest(supportRequestId),
      status: "failed",
    });
    expect(await remedyAttention()).toHaveLength(1);
    expect(sends).toHaveLength(1);
  });

  it("asks for attention when a remedy is released after another refund took its case", async () => {
    const orderId = "ord_synthetic_remedy_taken";
    const supportRequestId = "sup_synthetic_remedy_taken";
    const stream = `support.support-request-${supportRequestId.replace(/^sup_/, "")}`;
    await prepareOrder(orderId, "10.00");
    const { runner } = mount();
    await append("platform-operations", stream, [
      resolvedForReturn(supportRequestId, orderId),
      {
        eventType: "support.support-request.return-delivered",
        payload: { supportRequestId, orderId, deliveredAt: now, returnRefundReleaseDueAt: now },
      },
      {
        eventType: "support.support-request.return-refund-released",
        payload: { supportRequestId, orderId, releasedAt: now, releasedByAccountId: null, releasedByRole: "support" },
      },
    ]);
    await drainSubscriptionRunners([runner(supportKey)]);
    const taken = await supportEffect(orderId);
    expect(taken).toMatchObject({ refund_id: refundIdForSupportRequest(supportRequestId), status: "refund-requested" });

    // Told twice, it is one matter for an operator. The refund that was made stays as it is.
    await append("platform-operations", stream, [
      remedyReleased("rmd_synthetic_late", supportRequestId),
      remedyReleased("rmd_synthetic_late", supportRequestId),
    ]);
    await drainSubscriptionRunners([runner(supportKey)]);
    expect(await remedyAttention()).toEqual([
      {
        reconciliation_run_id: "rec_remedy_synthetic_late",
        attention_count: 1,
        status: "attention-required",
        summary: {
          support_request_id: supportRequestId,
          order_id: orderId,
          remedy_id: "rmd_synthetic_late",
          coverage_id: "cov_1",
          refund_amount: "10.00",
          seller_funded_amount: "4.00",
          platform_funded_amount: "6.00",
          currency_code: "usd",
          refund_id: refundIdForSupportRequest(supportRequestId),
          effect_status: "refund-requested",
          reason: "The remedy's refund was not made, because its support request already has another refund.",
        },
      },
    ]);
    expect(await supportEffect(orderId)).toEqual(taken);
    expect(sends).toHaveLength(1);
    expect(await errors(supportKey)).toEqual({ poison: [], blocked: [] });

    // A remedy whose own refund was made, told again, is nothing to look at.
    const own = "sup_synthetic_remedy_own";
    await prepareOrder("ord_synthetic_remedy_own", "10.00");
    await append("platform-operations", "support.support-request-synthetic_remedy_own", [
      resolvedForReturn(own, "ord_synthetic_remedy_own"),
      remedyReleased("rmd_synthetic_own", own),
      remedyReleased("rmd_synthetic_own", own),
    ]);
    await drainSubscriptionRunners([runner(supportKey)]);
    expect(await supportEffect("ord_synthetic_remedy_own")).toMatchObject({
      refund_id: "rfd_synthetic_own",
      status: "refund-requested",
    });
    expect(sends).toHaveLength(2);
    expect(await remedyAttention()).toHaveLength(1);
  });

  it("ends a support refund for an order with no captured payment, and goes on to the next request", async () => {
    const unpaid = "ord_synthetic_support_unpaid";
    const paid = "ord_synthetic_support_paid";
    await recordOrder(unpaid, "10.00", "started");
    await recordOrder(paid, "10.00");
    const { settle } = mount();
    await resolveSupportRequest("sup_synthetic_unpaid", unpaid);
    await resolveSupportRequest("sup_synthetic_paid", paid);

    await settle();

    expect(await supportEffect(unpaid)).toMatchObject({
      refund_id: null,
      status: "skipped",
      failure_message: "Captured payment was not found for support refund.",
    });
    expect(sends).toEqual(refundedOnce(refundIdForSupportRequest("sup_synthetic_paid")));
    expect(await supportEffect(paid)).toMatchObject({ status: "refund-requested" });
    expect(await errors(supportKey)).toEqual(noneHeld);
  });

  it.each([
    {
      name: "order cancellation",
      key: cancellationKey,
      ask: (orderId: string) => recordCancellation(orderId),
      refundId: (orderId: string) => refundIdForCancelledOrder(orderId),
      effectOf: (orderId: string) => cancellationEffect(orderId),
    },
    {
      name: "support resolution",
      key: supportKey,
      ask: (orderId: string) => resolveSupportRequest(orderId.replace(/^ord_/, "sup_"), orderId),
      refundId: (orderId: string) => refundIdForSupportRequest(orderId.replace(/^ord_/, "sup_")),
      effectOf: (orderId: string) => supportEffect(orderId),
    },
  ])("lets the next buyer's refund through when the processor refuses one: $name", async (source) => {
    const refused = "ord_synthetic_one_refused";
    const next = "ord_synthetic_next_buyer";
    await recordOrder(refused, "10.00");
    await recordOrder(next, "10.00");
    const { settle, services } = mount();
    await settle();
    answer = async (input) => {
      if (input.orderIds[0] === refused) await refuse();
    };

    await source.ask(refused);
    await source.ask(next);
    await settle();

    expect(sends.map((send) => send.refundId)).toEqual([source.refundId(refused), source.refundId(next)]);
    expect(await source.effectOf(next)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    // The refused one waits for an operator, who can see it and resume it; no later request waits behind it.
    expect(await source.effectOf(refused)).toMatchObject({ status: "manual-review", requested_amount: "10.00" });
    expect(await errors(source.key)).toEqual(noneHeld);
    expect((await scan(services)).attention_items).toContainEqual(parkedAttention(source.refundId(refused)));
  });

  it.each([
    ["a server error", new ProviderAdapterError("provider_unavailable", "Try again.", 500)],
    ["a rejected API key", new ProviderAdapterError("authentication", "Invalid API Key.", 401)],
    ["a key without permission", new ProviderAdapterError("authentication", "Not permitted.", 403)],
    [
      "a processor balance that is too low for now",
      new ProviderAdapterError("balance_insufficient", "Insufficient funds.", 400, false, "balance_insufficient"),
    ],
  ])("tries again with the same refund after %s, without ending or parking it", async (_case, failure) => {
    const orderId = "ord_synthetic_passing_fault";
    const refundId = refundIdForCancelledOrder(orderId);
    await recordOrder(orderId, "10.00");
    const { settle, services } = mount();
    await settle();
    answer = async () => {
      throw failure;
    };

    await recordCancellation(orderId);
    await settle();
    const retried = await reconcile(services, refundId);

    expect(sends.length).toBeGreaterThan(1);
    // The pass says the refund is still being tried; it is not handed to an operator.
    const noted = retried.attention_items.filter((item) => item.operation_key === operationKeyFor(refundId));
    expect(noted.map((item) => item.reason)).toEqual([
      "Webhook provider operation is still pending and will be retried.",
    ]);
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "processing", requested_amount: "10.00" });
    expect(await operation(refundId)).toMatchObject({ status: "pending", idempotency_key: operationKeyFor(refundId) });
    // No outcome is known, so none is recorded and the buyer is told nothing.
    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual(["payments.refund-requested"]);
    expect(await errors(cancellationKey)).toEqual(noneHeld);

    answer = async () => {};
    await reconcile(services, refundId);

    for (const send of sends) expect(send).toEqual(sends[0]);
    expect(sends[0]).toMatchObject({ refundId, amount: "10.00", idempotencyKey: operationKeyFor(refundId) });
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(await operation(refundId)).toMatchObject({ status: "succeeded" });
  });

  /** Where a refund is asked for, with the reader that decides it and the table its effect is kept in. */
  const refundSources = [
    {
      name: "order cancellation",
      key: cancellationKey,
      reader: "cancellation",
      table: "payments_order_cancellation_refund_effects",
      ask: (orderId: string) => cancelOrder(orderId),
      refundId: (orderId: string) => refundIdForCancelledOrder(orderId),
    },
    {
      name: "support resolution",
      key: supportKey,
      reader: "support",
      table: "payments_support_refund_effects",
      ask: (orderId: string) => resolveSupportRequest(orderId.replace(/^ord_/, "sup_"), orderId),
      refundId: (orderId: string) => refundIdForSupportRequest(orderId.replace(/^ord_/, "sup_")),
    },
  ] as const;
  const waitingAttention = (orderId: string) => expect.objectContaining({ kind: "refund-effect", order_id: orderId });

  /**
   * Two paid orders whose refunds are asked for one after the other. The payment page never gets
   * the capture of the first one's payment unless the returned function applies it.
   */
  async function oneBehindOneCurrent(source: (typeof refundSources)[number]) {
    const behind = "ord_synthetic_page_stuck";
    const current = "ord_synthetic_page_current";
    const applyCapture = await prepareOrder(behind, "10.00", false);
    await prepareOrder(current, "10.00");
    await source.ask(behind);
    await source.ask(current);
    return { behind, current, applyCapture };
  }

  it.each(refundSources)(
    "refunds the next buyer while an earlier refund waits on a payment page that does not catch up: $name",
    async (source) => {
      const { behind, current } = await oneBehindOneCurrent(source);
      const { pass, services } = mount();

      // The delivery keeps the event that waits and goes on to the next one.
      await pass(source.reader);

      expect(sends.map((send) => send.refundId)).toEqual([source.refundId(current)]);
      expect(await effect(source.table, current)).toMatchObject({ status: "refund-requested" });
      // The waiting refund is kept as undecided: it is not recorded as skipped, failed or refunded.
      expect(await effect(source.table, behind)).toMatchObject({
        refund_id: null,
        requested_amount: null,
        status: "awaiting-source",
      });
      expect(await waitingOn(source.table, behind)).toMatchObject({
        waiting: 1,
        reason: `payments-payment-projection has not applied the capture of payment ${paymentIdFor(behind)} yet.`,
      });
      expect(await operation(source.refundId(behind))).toBeUndefined();
      expect(await eventTypes(`payments.refund-${source.refundId(behind)}`)).toEqual([]);
      expect(await errors(source.key)).toEqual(noneHeld);

      // A wait this short is not an operator's concern yet. One that goes on is listed on every pass, with why.
      expect((await scan(services)).attention_items).not.toContainEqual(waitingAttention(behind));
      await ageWait(source.table, behind);
      for (let round = 0; round < 2; round += 1) {
        await pass(source.reader);
        const listed = (await scan(services)).attention_items.filter((item) => item.kind === "refund-effect");
        expect(listed).toEqual([
          {
            kind: "refund-effect",
            order_id: behind,
            payment_id: null,
            reason: expect.stringMatching(
              new RegExp(
                `^The refund decision for order ${behind} has been waiting since .+: payments-payment-projection has not applied the capture of payment ${paymentIdFor(behind)} yet\\.$`,
              ),
            ),
          },
        ]);
      }
      expect(sends.map((send) => send.refundId)).toEqual([source.refundId(current)]);
      expect(await effect(source.table, behind)).toMatchObject({ refund_id: null, status: "awaiting-source" });
    },
  );

  it.each(refundSources)(
    "refunds a waiting order without a person once the payment page has caught up: $name",
    async (source) => {
      const { behind, current, applyCapture } = await oneBehindOneCurrent(source);
      const { pass, services } = mount();
      await pass(source.reader);
      await ageWait(source.table, behind);
      expect((await scan(services)).attention_items).toContainEqual(waitingAttention(behind));

      await applyCapture();
      const taken = await scan(services);

      const refundId = source.refundId(behind);
      expect(sends.map((send) => [send.refundId, send.amount, send.idempotencyKey])).toEqual([
        [source.refundId(current), "10.00", operationKeyFor(source.refundId(current))],
        [refundId, "10.00", operationKeyFor(refundId)],
      ]);
      expect(await effect(source.table, behind)).toMatchObject({
        refund_id: refundId,
        requested_amount: "10.00",
        status: "refund-requested",
      });
      expect(await waitingOn(source.table, behind)).toMatchObject({ waiting: 0, reason: null });
      expect(await operation(refundId)).toMatchObject({ status: "succeeded" });
      expect(taken.attention_items).not.toContainEqual(waitingAttention(behind));

      // Nothing is left to take up, and the event is not decided a second time.
      await pass(source.reader);
      await scan(services);
      expect(sends).toHaveLength(2);
      expect(await errors(source.key)).toEqual(noneHeld);
    },
  );

  it("ends a release's projection sync normally while refund decisions still wait", async () => {
    const behind = "ord_synthetic_sync_page_stuck";
    const unread = "ord_synthetic_sync_order_unread";
    const supported = "ord_synthetic_sync_support";
    await prepareOrder(behind, "10.00", false);
    await cancelOrder(behind);
    // A captured payment whose order Payments has not read yet.
    await recordOrder(unread, "10.00");
    await prepareOrder(supported, "10.00", false);
    await resolveSupportRequest("sup_synthetic_sync", supported);
    const { runner, pass, services } = mount();
    const sync = () =>
      drainSubscriptionRunners([runner(cancellationKey), runner(capturedPaymentKey), runner(supportKey)]);

    await expect(sync()).resolves.toBeUndefined();

    expect(sends).toEqual([]);
    expect(await waitingOn("payments_order_cancellation_refund_effects", behind)).toMatchObject({
      status: "awaiting-source",
    });
    // The capture of an order that is not known to be cancelled decides nothing and keeps nothing.
    expect(await cancellationEffect(unread)).toBeUndefined();
    expect(await waitingOn("payments_support_refund_effects", supported)).toMatchObject({
      status: "awaiting-source",
      waiting: 1,
    });
    for (const key of [cancellationKey, capturedPaymentKey, supportKey]) expect(await errors(key)).toEqual(noneHeld);

    // A second sync has nothing left to deliver and ends normally too.
    await expect(sync()).resolves.toBeUndefined();
    expect(sends).toEqual([]);

    // The order that was only unread was never cancelled: reading it leaves nothing to refund.
    await pass("order-input");
    await scan(services);
    expect(await cancellationEffect(unread)).toBeUndefined();
    expect(sends).toEqual([]);
  });

  it.each([
    ["ready", "2.75"],
    ["voided", "0.00"],
  ] as const)(
    "keeps the buyer's return postage right when the label is reported %s while the return is being decided",
    async (reported, deduction) => {
      const orderId = "ord_synthetic_label_race";
      const supportRequestId = "sup_synthetic_label_race";
      const label = { returnShipmentId: "rsh_synthetic_label_race" };
      await prepareOrder(orderId, "10.00");
      const { services } = mount();
      const event = { id: "evt_synthetic_label_race", ...context, trace: undefined, timing: { recordedAt: now } };
      const deliver = (
        db: Parameters<typeof buildPaymentsSupportRefundEffectHandlers>[0],
        type: string,
        data: object,
      ) => buildPaymentsSupportRefundEffectHandlers(db, services.refunds)[type]!({ ...event, type, data } as never);
      const labelReady = { ...label, postageAmountCents: 275, postageCurrency: "usd", readyAt: now };
      await deliver(pools.payments, "fulfillment.return-shipment.requested.v2", {
        ...label,
        supportRequestId,
        costPayer: "buyer",
        requestedAt: now,
      });

      const deciding = await pools.payments.connect();
      const reporting = await pools.payments.connect();
      try {
        if (reported === "voided") {
          await reporting.query("BEGIN");
          await deliver(reporting, "fulfillment.return-shipment.label-ready.v1", labelReady);
          await reporting.query("COMMIT");
        }
        await deciding.query("BEGIN");
        await deliver(deciding, "support.support-request.resolved", {
          supportRequestId,
          orderId,
          resolution: {
            resolutionType: "return-for-refund",
            refundAmount: null,
            summary: "Synthetic",
            resolvedAt: now,
          },
        });

        // The label is reported before the decision has committed.
        await reporting.query("BEGIN");
        const report =
          reported === "ready"
            ? deliver(reporting, "fulfillment.return-shipment.label-ready.v1", labelReady)
            : deliver(reporting, "fulfillment.return-shipment.label-voided.v1", {
                ...label,
                refundStatus: "refunded",
                voidedAt: now,
              });
        await new Promise((resolve) => setTimeout(resolve, 250));
        await deciding.query("COMMIT");
        await report;
        await reporting.query("COMMIT");
      } finally {
        for (const client of [deciding, reporting]) {
          await client.query("ROLLBACK").catch(() => undefined);
          client.release();
        }
      }

      const row = await pools.payments.query(
        `SELECT status, return_shipping_deduction_amount::text AS deduction
         FROM payments_support_refund_effects
         WHERE support_request_id = $1`,
        [supportRequestId],
      );
      expect(row.rows).toEqual([{ status: "awaiting-return", deduction }]);
    },
  );

  it("says that deciding a waiting refund failed, moves it to the back and still decides the others", async () => {
    const broken = "ord_synthetic_take_up_broken";
    const waiting = "ord_synthetic_take_up_waiting";
    const table = "payments_support_refund_effects";
    const applyBroken = await prepareOrder(broken, "10.00", false);
    const applyWaiting = await prepareOrder(waiting, "10.00", false);
    await resolveSupportRequest("sup_synthetic_take_up_broken", broken);
    await resolveSupportRequest("sup_synthetic_take_up_waiting", waiting);
    const { pass, services } = mount();
    await pass("support");
    await applyBroken();
    await applyWaiting();
    // An event that cannot be read any more, which no read model catching up can cure.
    await pools.payments.query(
      `UPDATE ${table} SET waiting_events = jsonb_set(waiting_events, '{0,data}', '{}'::jsonb), updated_at = $2 WHERE order_id = $1`,
      [broken, "2026-01-01T00:00:00.000Z"],
    );

    await scan(services);

    expect(sends.map((send) => send.refundId)).toEqual([refundIdForSupportRequest("sup_synthetic_take_up_waiting")]);
    expect(await waitingOn(table, broken)).toEqual({
      status: "awaiting-source",
      waiting: 1,
      reason: "Deciding the refund failed unexpectedly (TypeError). It is tried again on every run.",
    });
    const moved = await pools.payments.query<{ moved: boolean }>(
      `SELECT updated_at > '2026-06-01' AS moved FROM ${table} WHERE order_id = $1`,
      [broken],
    );
    expect(moved.rows).toEqual([{ moved: true }]);
    await ageWait(table, broken);
    expect((await scan(services)).attention_items).toContainEqual(
      expect.objectContaining({ order_id: broken, reason: expect.stringContaining("failed unexpectedly") }),
    );
  });

  it("refunds a waiting order once when two workers take it up at the same time", async () => {
    const source = refundSources[0];
    const { behind, current, applyCapture } = await oneBehindOneCurrent(source);
    const first = mount();
    const second = mount();
    await first.pass(source.reader);
    expect(await waitingOn(source.table, behind)).toMatchObject({ status: "awaiting-source", waiting: 1 });
    await applyCapture();

    await Promise.all([first, second].map(({ services }, worker) => scan(services, `wrk_synthetic_refunds_${worker}`)));
    await scan(first.services);

    const refundId = source.refundId(behind);
    expect(sends.map((send) => send.refundId).sort()).toEqual([source.refundId(current), refundId].sort());
    expect(await effect(source.table, behind)).toMatchObject({
      refund_id: refundId,
      requested_amount: "10.00",
      status: "refund-requested",
    });
    expect(await waitingOn(source.table, behind)).toMatchObject({ waiting: 0 });
    expect(
      (await eventsOf(`payments.payment-${paymentIdFor(behind)}`))
        .filter((event) => event.event_type === "payments.payment-refund-requested")
        .map((event) => event.amount),
    ).toEqual(["10.00"]);
  });

  it.each([
    ["holds no refund for it", false, "resumed"],
    ["already holds it", true, "at-processor"],
  ] as const)(
    "lets only one of two operators who resume a parked refund at the same time decide it, when the processor %s",
    async (_case, heldAlready, outcome) => {
      const orderId = "ord_synthetic_two_resumes";
      const { services, refundId } = await parkUnanswered(orderId);
      heldByProcessor = { refunds: heldAlready ? [held(refundId, `re_synthetic_${refundId}`, "10.00")] : [] };
      // Both operators have the processor's answer before either takes a decision.
      let asked = 0;
      let answerBoth!: () => void;
      const both = new Promise<void>((resolve) => {
        answerBoth = resolve;
      });
      beforeProcessorAnswers = async () => {
        asked += 1;
        if (asked === 2) answerBoth();
        await both;
      };

      const outcomes = await Promise.all([resume(services, refundId), resume(services, refundId)]);
      beforeProcessorAnswers = async () => {};

      expect(outcomes.map((decision) => decision.outcome).sort()).toEqual([outcome, "not-parked"].sort());
      expect(await resumeRuns()).toEqual([expect.objectContaining({ status: "completed", outcome })]);
      if (heldAlready) {
        expect(await operation(refundId)).toMatchObject({ status: "succeeded" });
        expect(sends).toHaveLength(1);
        return;
      }
      // One new key was recorded, and the refund is sent once more under it.
      const reopened = await operation(refundId);
      expect(reopened).toMatchObject({ status: "pending" });
      expect(reopened?.idempotency_key).toMatch(new RegExp(`^${operationKeyFor(refundId)}:resumed:\\d+$`));
      await reconcile(services, refundId);
      expect(sends.map((send) => send.idempotencyKey)).toEqual([operationKeyFor(refundId), reopened?.idempotency_key]);
      expect(await operation(refundId)).toMatchObject({ status: "succeeded" });
    },
  );

  it("lists a refund the processor was handed when its completion is never reported", async () => {
    const orderId = "ord_synthetic_unreported";
    const refundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00");
    const { runner, refundPage, services } = mount();
    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey), refundPage]);
    expect(await operation(refundId)).toMatchObject({ status: "succeeded" });
    const unreported = async () =>
      (await scan(services)).attention_items.filter((item) => item.operation_key === operationKeyFor(refundId));

    // The processor's report normally follows within moments, so nobody is asked this soon.
    heldByProcessor = { refunds: [] };
    expect(await unreported()).toEqual([]);

    await pools.payments.query(
      `UPDATE payments_provider_operations SET completed_at = now() - interval '2 hours' WHERE operation_key = $1`,
      [operationKeyFor(refundId)],
    );
    expect(await unreported()).toEqual([
      expect.objectContaining({
        kind: "provider-operation",
        reason: expect.stringContaining("no longer holds it, so it did not reach the buyer"),
      }),
    ]);

    heldByProcessor = {
      refunds: [{ ...held(refundId, `re_synthetic_${refundId}`, "10.00"), processorStatus: "pending" }],
    };
    expect(await unreported()).toEqual([]);

    heldByProcessor = { refunds: [held(refundId, `re_synthetic_${refundId}`, "10.00")] };
    expect(await unreported()).toEqual([
      expect.objectContaining({ reason: expect.stringContaining("is not recorded as issued here") }),
    ]);

    // Listed as completed in another currency, it is asked about again and listed after a day.
    heldByProcessor = { refunds: [held(refundId, `re_synthetic_${refundId}`, "10.00", "eur")] };
    expect(await unreported()).toEqual([]);
    await pools.payments.query(
      `UPDATE payments_provider_operations SET completed_at = now() - interval '25 hours' WHERE operation_key = $1`,
      [operationKeyFor(refundId)],
    );
    expect(await unreported()).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining("does not list it in the currency recorded here"),
      }),
    ]);

    // Asking sends nothing and records nothing as issued.
    expect(sends).toHaveLength(1);
    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual(["payments.refund-requested"]);
  });

  /** One report of a dispute of an order's payment, as Payments records it from the processor. */
  const reportDispute = (
    orderId: string,
    state: "created" | "updated" | "won" | "lost",
    options: Readonly<{ amount?: string; providerStatus?: string; reportedAt?: string }> = {},
  ) =>
    append("payments", `payments.payment-${paymentIdFor(orderId)}`, [
      {
        eventType: "payments.payment-disputed",
        payload: {
          paymentId: paymentIdFor(orderId),
          orderIds: [orderId],
          amount: options.amount ?? "10.00",
          providerEventId: null,
          providerDisputeId: `dp_synthetic_${orderId}`,
          processorStatus: "synthetic",
          disputeStatus: `charge.dispute.${state}`,
          disputeMessage: options.providerStatus ?? (state === "won" || state === "lost" ? state : "needs_response"),
          disputeLifecycleState: state,
          sellerPayouts: [],
          disputedAt:
            options.reportedAt ??
            (state === "won" || state === "lost" ? "2026-10-06T12:00:00.000Z" : "2026-10-05T12:00:00.000Z"),
        },
      },
    ]);
  async function lostDisputeRuns() {
    const { rows } = await pools.payments.query<{ status: string; not_returned: string }>(
      `SELECT status, summary->>'not_returned_amount' AS not_returned
       FROM payments_reconciliation_runs WHERE kind = 'refund-after-lost-dispute'`,
    );
    return rows;
  }

  it("refunds an order cancelled during a dispute once, when the dispute is won", async () => {
    const orderId = "ord_synthetic_dispute_won";
    const table = "payments_order_cancellation_refund_effects";
    await recordOrder(orderId, "10.00");
    await reportDispute(orderId, "created");
    const { services, settle } = mount();
    // The capture is read before the cancellation, so only the cancellation waits.
    await settle();
    await recordCancellation(orderId);
    await settle();

    expect(await waitingOn(table, orderId)).toEqual({
      status: "awaiting-source",
      waiting: 1,
      reason: expect.stringContaining("once the bank has decided the dispute"),
    });
    await ageWait(table, orderId);
    const open = await scan(services);
    expect(open.attention_items.filter((item) => item.kind === "refund-effect")).toEqual([]);
    expect(sends).toEqual([]);

    await reportDispute(orderId, "won");
    await scan(services);
    await scan(services);
    await settle();

    expect(sends).toEqual(refundedOnce(refundIdForCancelledOrder(orderId)));
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(await errors(cancellationKey)).toEqual(noneHeld);
  });

  it.each(["won", "warning_closed"])(
    "refunds an order cancelled after its dispute ended as %s, whatever older report comes in late",
    async (providerStatus) => {
      const orderId = `ord_synthetic_dispute_${providerStatus}`;
      await recordOrder(orderId, "10.00");
      await reportDispute(orderId, "created");
      await reportDispute(orderId, "won", { providerStatus });
      await reportDispute(orderId, "updated");
      const { services, settle } = mount();
      await recordCancellation(orderId);
      await settle();
      await scan(services);

      expect(sends).toEqual(refundedOnce(refundIdForCancelledOrder(orderId)));
      expect(await errors(cancellationKey)).toEqual(noneHeld);
    },
  );

  it("refunds a cancelled order in full while the bank only asks about it, and only once when a dispute follows", async () => {
    const orderId = "ord_synthetic_inquiry_full";
    await recordOrder(orderId, "10.00");
    await reportDispute(orderId, "created", { providerStatus: "warning_needs_response" });
    const { services, settle } = mount();
    await recordCancellation(orderId);
    await settle();
    expect(sends).toEqual(refundedOnce(refundIdForCancelledOrder(orderId)));

    await reportDispute(orderId, "updated", { reportedAt: "2026-10-06T12:00:00.000Z" });
    await scan(services);
    await settle();
    await reportDispute(orderId, "won", { reportedAt: "2026-10-07T12:00:00.000Z" });
    await scan(services);
    await settle();
    expect(sends).toEqual(refundedOnce(refundIdForCancelledOrder(orderId)));
    expect(await errors(cancellationKey)).toEqual(noneHeld);
  });

  it("waits with one of two orders while the bank asks about their payment, and refunds it once that is closed", async () => {
    const [cancelled, kept] = ["ord_synthetic_inquiry_part", "ord_synthetic_inquiry_kept"];
    const amounts = { [cancelled]: "10.00", [kept]: "15.00" };
    const orderRefundCaps = Object.entries(amounts).map(([orderId, amount]) => ({ orderId, amount }));
    const shared = { orderIds: [cancelled, kept], orderRefundCaps };
    for (const [orderId, total] of Object.entries(amounts))
      await append("ordering", orderStream(orderId), [
        { eventType: "ordering.order.created", payload: orderCreated(orderId, total) },
      ]);
    await append("payments", `payments.payment-${paymentIdFor(cancelled)}`, [
      { eventType: "payments.payment-created", payload: { ...paymentCreated(cancelled, "25.00"), ...shared } },
      { eventType: "payments.payment-captured", payload: { ...paymentCaptured(cancelled, "25.00"), ...shared } },
    ]);
    await reportDispute(cancelled, "created", { amount: "25.00", providerStatus: "warning_needs_response" });
    const { services, settle } = mount();
    await recordCancellation(cancelled);
    await settle();
    expect(sends).toEqual([]);

    await reportDispute(cancelled, "won", { amount: "25.00", providerStatus: "warning_closed" });
    await scan(services);
    await scan(services);
    await settle();
    expect(sends.map(({ refundId, amount }) => [refundId, amount])).toEqual([
      [refundIdForCancelledOrder(cancelled), "10.00"],
    ]);
  });

  it("waits for a dispute that the payment page does not show yet, and for a page that is empty", async () => {
    const [behind, empty] = ["ord_synthetic_dispute_behind", "ord_synthetic_dispute_empty"];
    await recordOrder(behind, "10.00");
    const { services, pass, settle } = mount();
    await pass("payment-page");
    await reportDispute(behind, "created");
    await recordOrder(empty, "10.00");
    await reportDispute(empty, "created");
    for (const orderId of [behind, empty]) await recordCancellation(orderId);
    await pass("order-input", "cancellation");

    for (const orderId of [behind, empty]) {
      expect(await cancellationEffect(orderId)).toMatchObject({ refund_id: null, status: "awaiting-source" });
      await reportDispute(orderId, "won");
    }
    await settle();
    await scan(services);
    await scan(services);

    expect(sends.map((send) => send.refundId).sort()).toEqual([behind, empty].map(refundIdForCancelledOrder).sort());
  });

  it("never refunds an order whose dispute is lost", async () => {
    const orderId = "ord_synthetic_dispute_lost";
    await recordOrder(orderId, "10.00");
    await reportDispute(orderId, "created");
    const { services, settle } = mount();
    await recordCancellation(orderId);
    await settle();
    await reportDispute(orderId, "lost");
    await scan(services);
    await settle();

    expect(sends).toEqual([]);
    expect(await cancellationEffect(orderId)).toMatchObject({
      status: "skipped",
      failure_message: expect.stringContaining("The bank returned this payment"),
    });
    expect(await waitingOn("payments_order_cancellation_refund_effects", orderId)).toMatchObject({ waiting: 0 });
    expect(await lostDisputeRuns()).toEqual([]);
  });

  it("tells an operator when a lost dispute returned only a part of the payment", async () => {
    const orderId = "ord_synthetic_dispute_part";
    await prepareOrder(orderId, "10.00", true, "4.00");
    await reportDispute(orderId, "lost", { amount: "6.00" });
    const { services, pass } = mount();
    await cancelOrder(orderId);
    await pass("cancellation");
    await scan(services);

    expect(sends).toEqual([]);
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "skipped" });
    expect(await lostDisputeRuns()).toEqual([{ status: "attention-required", not_returned: "4.00" }]);
  });

  it("refunds each cancelled order of a payment once when its dispute is won", async () => {
    const [first, second] = ["ord_synthetic_dispute_first", "ord_synthetic_dispute_second"];
    const amounts = { [first]: "10.00", [second]: "15.00" };
    const orderRefundCaps = Object.entries(amounts).map(([orderId, amount]) => ({ orderId, amount }));
    const shared = { orderIds: [first, second], orderRefundCaps };
    for (const [orderId, total] of Object.entries(amounts))
      await append("ordering", orderStream(orderId), [
        { eventType: "ordering.order.created", payload: orderCreated(orderId, total) },
      ]);
    await append("payments", `payments.payment-${paymentIdFor(first)}`, [
      { eventType: "payments.payment-created", payload: { ...paymentCreated(first, "25.00"), ...shared } },
      { eventType: "payments.payment-captured", payload: { ...paymentCaptured(first, "25.00"), ...shared } },
    ]);
    await reportDispute(first, "created", { amount: "25.00" });
    const { services, settle } = mount();
    await recordCancellation(first);
    await recordCancellation(second);
    await settle();
    expect(sends).toEqual([]);

    await reportDispute(first, "won", { amount: "25.00" });
    await scan(services);
    await scan(services);
    await settle();

    expect(sends.map(({ refundId, amount }) => [refundId, amount]).sort()).toEqual(
      Object.entries(amounts).map(([orderId, amount]) => [refundIdForCancelledOrder(orderId), amount]),
    );
  });

  it("refunds a support resolution made during a dispute once the dispute is won", async () => {
    const orderId = "ord_synthetic_dispute_support";
    const supportRequestId = "sup_synthetic_dispute";
    await recordOrder(orderId, "10.00");
    await reportDispute(orderId, "created");
    const { services, settle } = mount();
    await resolveSupportRequest(supportRequestId, orderId);
    await settle();
    expect(await supportEffect(orderId)).toMatchObject({ refund_id: null, status: "awaiting-source" });

    await reportDispute(orderId, "won");
    await scan(services);
    await scan(services);

    expect(sends).toEqual(refundedOnce(refundIdForSupportRequest(supportRequestId)));
    expect(await supportEffect(orderId)).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(await errors(supportKey)).toEqual(noneHeld);
  });
});
