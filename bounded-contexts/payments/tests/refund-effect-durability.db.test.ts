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
import { ProviderDefinitiveRefusalError } from "@chase-sets/http/provider-errors";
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
import { refundIdForCancelledOrder, refundIdForSupportRequest } from "../features/refunds/domain/causation";

const databaseUrl = process.env.TEST_DATABASE_URL;
const contextNames = ["payments", "ordering", "fulfillment", "platform-operations", "settlement"] as const;
const cancellationKey = "payments-order-cancellation-refund-effect:ordering:v1";
const capturedPaymentKey = "payments-order-cancellation-refund-effect:payments:v1";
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
  /** What the processor says it holds when asked about a payment's refunds; null when it cannot say. */
  let heldByProcessor: ProcessorPaymentRefunds | null;
  let reports: PaymentProcessorWebhookEvent[];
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
      retrievePaymentRefunds: async () => heldByProcessor,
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

  /**
   * One order with a captured Payment: the Payment's own events, and the read models Payments keeps
   * of both. With `captureRead` off, the capture is in the Payment's events and not yet in its read
   * model; the returned function applies it.
   */
  async function prepareOrder(orderId: string, total: string, captureRead = true) {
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
    const captured: JsonObject = {
      paymentId,
      orderIds: [orderId],
      marketplaceCheckoutFeeAmount: "0.00",
      orderRefundCaps: [{ orderId, amount: total }],
      processorStatus: "succeeded",
      capturedAt: now,
    };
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
    const result = await pools.payments.query<{ status: string; outcome: string; code: string | null }>(
      `SELECT status, summary->>'outcome' AS outcome, summary->>'code' AS code
       FROM payments_reconciliation_runs
       WHERE kind = 'refund-resume'
       ORDER BY started_at, completed_at`,
    );
    return result.rows;
  }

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

  /** Runs the scheduled Payment reconciliation pass as it stands, submitting only what is due. */
  const scan = (services: PaymentsServices) =>
    services.payments.scanPaymentsNeedingReconciliation({ limit: 10, claimOwnerId: "wrk_synthetic_refunds" }, context);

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

  it("keeps submitting the same request, later each time, while the processor cannot be reached", async () => {
    const orderId = "ord_synthetic_outage";
    const refundId = refundIdForCancelledOrder(orderId);
    await prepareOrder(orderId, "10.00");
    const { runner, services } = mount();
    answer = noAnswer;
    await cancelOrder(orderId);
    await drainSubscriptionRunners([runner(cancellationKey)]);

    const first = await schedule(refundId);
    expect(first).toMatchObject({ attempts: 1, last_error: "The payment processor did not answer." });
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
    const resume = () => services.refunds.resumeParkedRefund(refundId, context);

    // The processor cannot say what it holds.
    heldByProcessor = null;
    expect(await resume()).toMatchObject({ outcome: "refused", code: "refund_processor_state_unknown" });
    // The processor has refunded money on this payment that is not recorded here.
    heldByProcessor = { refunds: [], refundedAmount: "3.00" };
    expect(await resume()).toMatchObject({ outcome: "refused", code: "refund_processor_unrecorded_refunds" });
    expect(await operation(refundId)).toMatchObject({ status: "failed", idempotency_key: operationKeyFor(refundId) });
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "manual-review" });
    expect(sends).toHaveLength(1);

    heldByProcessor = { refunds: [], refundedAmount: "0.00" };
    const resumed = await resume();

    // The first request is past the time its key can be repeated, so a new key is recorded for it.
    expect(resumed).toMatchObject({ outcome: "resumed", refundId, amount: "10.00", newIdempotencyKey: true });
    const resumedKey = (resumed as { idempotencyKey: string }).idempotencyKey;
    expect(resumedKey.startsWith(`${operationKeyFor(refundId)}:resumed:`)).toBe(true);
    expect(await operation(refundId)).toMatchObject({ status: "pending", idempotency_key: resumedKey });
    expect(await cancellationEffect(orderId)).toMatchObject({ status: "processing", requested_amount: "10.00" });
    // Resuming sends nothing itself, and a second resume finds nothing parked.
    expect(sends).toHaveLength(1);
    expect(await resume()).toEqual({ outcome: "not-parked", refundId, status: "pending" });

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
      { status: "attention-required", outcome: "refused", code: "refund_processor_state_unknown" },
      { status: "attention-required", outcome: "refused", code: "refund_processor_unrecorded_refunds" },
      { status: "completed", outcome: "resumed", code: null },
    ]);
  });

  it("closes a parked refund the processor already holds instead of sending it again", async () => {
    const orderId = "ord_synthetic_held";
    const { services, refundId } = await parkUnanswered(orderId);

    heldByProcessor = {
      refunds: [{ processorRefundReference: "re_synthetic_held", amount: "4.00", processorStatus: "succeeded" }],
      refundedAmount: "4.00",
    };
    expect(await services.refunds.resumeParkedRefund(refundId, context)).toMatchObject({
      outcome: "refused",
      code: "refund_processor_mismatch",
    });
    expect(await operation(refundId)).toMatchObject({ status: "failed" });

    heldByProcessor = {
      refunds: [{ processorRefundReference: "re_synthetic_held", amount: "10.00", processorStatus: "succeeded" }],
      refundedAmount: "10.00",
    };
    expect(await services.refunds.resumeParkedRefund(refundId, context)).toEqual({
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
    heldByProcessor = { refunds: [], refundedAmount: "0.00" };
    const resumed = await services.refunds.resumeParkedRefund(refundId, context);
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
    expect(await services.refunds.resumeParkedRefund(refundId, context)).toEqual({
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
    const { runner } = mount();

    // The capture is delivered again later, so a failed pass is expected here and is not an error of the test.
    await drainSubscriptionRunners([runner(capturedPaymentKey)]).catch(() => undefined);

    expect(sends).toEqual([]);
    expect(await cancellationEffect(orderId)).toBeUndefined();
    expect(await operation(refundId)).toBeUndefined();
    expect(await eventTypes(`payments.refund-${refundId}`)).toEqual([]);
    expect(await errors(capturedPaymentKey)).toEqual({ poison: [], blocked: [] });

    await applyCapture();
    await drainSubscriptionRunners([runner(capturedPaymentKey)]);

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
