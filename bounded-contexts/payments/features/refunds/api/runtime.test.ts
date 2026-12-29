import { describe, expect, it, vi } from "vitest";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type {
  AppendToStreamInput,
  GlobalPosition,
  ReadAllInput,
  ReadStreamInput,
} from "@chase-sets/event-core/storage";
import { ZERO_GLOBAL_POSITION, type StoredEvent } from "@chase-sets/event-core/storage";
import type { JsonObject } from "@chase-sets/primitives/json";
import {
  ProviderAdapterError,
  ProviderDefinitiveRefusalError,
  ProviderIdempotencyConflictError,
  ProviderTimeoutError,
} from "@chase-sets/http/provider-errors";
import type {
  CreatedProcessorRefund,
  PaymentProcessorWebhookEvent,
  ProcessorPaymentRefunds,
} from "@chase-sets/payment-processing";
import { PaymentsDomainError, subtractMoney } from "../../../support/runtime-support/common";
import { refundFailedAtProcessor } from "../integrations/refund-effect-retry";
import { createRefundRuntime as createRuntime, refundAggregate, submitRefundEffectOperation } from "./runtime";

function createRefundRuntime(deps: Omit<Parameters<typeof createRuntime>[0], "runPaymentTransaction" | "handlers">) {
  return createRuntime({
    ...deps,
    runPaymentTransaction: (work) => work({ db: deps.db, eventStore: deps.eventStore, lock: async () => {} }),
  });
}

function storedEvent(input: {
  streamId: string;
  streamVersion: number;
  globalPosition: number;
  eventType: string;
  payload: JsonObject;
}): StoredEvent {
  return {
    eventId: `evt_${input.globalPosition}` as never,
    streamId: input.streamId,
    streamVersion: input.streamVersion,
    globalPosition: String(input.globalPosition) as GlobalPosition,
    tenantId: "tnt_test" as never,
    eventType: input.eventType,
    payload: input.payload,
    metadata: {},
    occurredAt: "2026-06-01T00:00:00.000Z" as never,
    recordedAt: "2026-06-01T00:00:00.000Z" as never,
    performedByUserId: "usr_test" as never,
    forAccountId: "acc_buyer" as never,
  };
}

function createEventStore(events: readonly StoredEvent[]): EventStore {
  return {
    appendToStream: vi.fn(async (_input: AppendToStreamInput) => {
      throw new Error("Existing issued refund retry must not append events.");
    }),
    readStream: vi.fn(async (input: ReadStreamInput) =>
      events.filter((event) => event.streamId === input.streamId && event.streamVersion >= (input.fromVersion ?? 1)),
    ),
    readAll: vi.fn(async (_input?: ReadAllInput) => events),
  };
}

function createCheckpointStore(): ProjectionCheckpointStore {
  return {
    loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
    saveCheckpoint: vi.fn(async () => {}),
  };
}

function capturedPaymentRow() {
  return {
    payment_id: "pay_1",
    buyer_account_id: "acc_buyer",
    order_ids: ["ord_1"],
    amount: "10.00",
    balance_credit_amount: "0.00",
    processor_amount: "10.00",
    marketplace_sales_fee_amount: "0.00",
    marketplace_checkout_fee_amount: "0.00",
    marketplace_checkout_fee_policy_version: null,
    marketplace_checkout_fee_quote_fingerprint: null,
    payment_method_category: "card",
    saved_checkout_instrument_id: null,
    seller_net_amount: "10.00",
    seller_payout_amount: "10.00",
    seller_payouts: [],
    currency_code: "usd",
    processor_name: "stripe",
    processor_payment_kind: "payment-intent",
    processor_payment_reference: "pi_1",
    processor_client_secret: "pi_1_secret",
    processor_redirect_url: null,
    processor_status: "succeeded",
    source_context: "checkout",
    source_reference_id: "chk_1",
    status: "partially-refunded",
    failure_code: null,
    failure_message: null,
    created_at: "2026-06-01T00:00:00.000Z",
    updated_at: "2026-06-01T00:00:00.000Z",
    captured_at: "2026-06-01T00:00:00.000Z",
    failed_at: null,
    cancelled_at: null,
    refunded_at: "2026-06-01T00:01:00.000Z",
    refunded_amount: "10.00",
    disputed_at: null,
  };
}

describe("refund runtime", () => {
  it("returns an existing issued refund retry without creating another provider refund", async () => {
    const streamId = "payments.refund-rfd_retry";
    const events = [
      storedEvent({
        streamId,
        streamVersion: 1,
        globalPosition: 1,
        eventType: "payments.refund-requested",
        payload: {
          refundId: "rfd_retry",
          paymentId: "pay_1",
          orderIds: ["ord_1"],
          amount: "10.00",
          currencyCode: "usd",
          reason: "Support sup_1: refund approved",
          processorName: "stripe",
          requestedAt: "2026-06-01T00:00:00.000Z",
        },
      }),
      storedEvent({
        streamId,
        streamVersion: 2,
        globalPosition: 2,
        eventType: "payments.refund-issued",
        payload: {
          refundId: "rfd_retry",
          paymentId: "pay_1",
          orderIds: ["ord_1"],
          amount: "10.00",
          currencyCode: "usd",
          reason: "Support sup_1: refund approved",
          processorName: "stripe",
          processorRefundReference: "re_retry",
          processorStatus: "succeeded",
          issuedAt: "2026-06-01T00:01:00.000Z",
        },
      }),
    ];
    const createRefund = vi.fn(async () => {
      throw new Error("Existing issued refund retry must not call the processor.");
    });
    const services = createRefundRuntime({
      eventStore: createEventStore(events),
      checkpointStore: createCheckpointStore(),
      db: {
        query: vi.fn(async () => ({ rows: [capturedPaymentRow()] })),
      } as never,
      processorGateway: {
        createRefund,
      } as never,
    });

    await expect(
      services.issueRefund(
        {
          refundId: "rfd_retry" as never,
          paymentId: "pay_1" as never,
          orderIds: ["ord_1"],
          amount: "10.00",
          reason: "Support sup_1: refund approved",
        },
        {
          tenantId: "tnt_test" as never,
          audit: {
            performedByUserId: "usr_test" as never,
            forAccountId: "acc_buyer" as never,
          },
        },
      ),
    ).resolves.toEqual({ outcome: "requested", refundId: "rfd_retry", version: 2, amount: "10.00" });
    expect(createRefund).not.toHaveBeenCalled();
  });
});

function capturedPaymentRowFresh() {
  return {
    ...capturedPaymentRow(),
    status: "captured",
    refunded_amount: "0.00",
    refunded_at: null,
    order_refund_caps: [{ orderId: "ord_1", amount: "10.00" }],
    order_refunded_amounts: [],
  };
}

/** The captured 10.00 payment, with the given part of it paid from wallet balance. */
function paymentCreatedPayload(balanceCreditAmount = "0.00"): JsonObject {
  return {
    paymentId: "pay_1",
    buyerAccountId: "acc_buyer",
    orderIds: ["ord_1"],
    amount: "10.00",
    balanceCreditAmount,
    processorAmount: subtractMoney("10.00", balanceCreditAmount),
    marketplaceSalesFeeAmount: "0.00",
    authenticityFeeAmount: "0.00",
    marketplaceCheckoutFeeAmount: "0.00",
    marketplaceCheckoutFeePolicyVersion: null,
    marketplaceCheckoutFeeQuoteFingerprint: null,
    paymentMethodCategory: "card",
    savedCheckoutInstrumentId: null,
    sellerNetAmount: "10.00",
    sellerPayoutAmount: "10.00",
    sellerPayouts: [],
    orderRefundCaps: [{ orderId: "ord_1", amount: "10.00" }],
    currencyCode: "usd",
    processorName: "stripe",
    processorPaymentKind: "payment-intent",
    processorPaymentReference: "pi_1",
    processorClientSecret: "pi_1_secret",
    processorRedirectUrl: null,
    processorStatus: "succeeded",
    sourceContext: "checkout",
    sourceReferenceId: "chk_1",
    threeDSecureRequest: null,
    threeDSecureReasonCodes: [],
    createdAt: "2026-06-01T00:00:00.000Z",
  };
}

/** In-memory event store honouring optimistic-concurrency append, so issueRefund exercises real aggregate state. */
function createInMemoryEventStore(seed: readonly StoredEvent[]): EventStore {
  const events: StoredEvent[] = [...seed];
  let globalCounter = events.length;
  return {
    appendToStream: vi.fn(async (input: AppendToStreamInput) => {
      const currentVersion = events.filter((event) => event.streamId === input.streamId).length;
      if (input.expectedVersion === "no_stream") {
        if (currentVersion !== 0) {
          throw new Error(`Stream ${input.streamId} already exists.`);
        }
      } else if (input.expectedVersion !== "any" && Number(input.expectedVersion) !== currentVersion) {
        throw new Error(
          `Version conflict on ${input.streamId}: expected ${input.expectedVersion}, got ${currentVersion}.`,
        );
      }
      const appended = input.events.map((record, index) => {
        globalCounter += 1;
        return storedEvent({
          streamId: input.streamId,
          streamVersion: currentVersion + index + 1,
          globalPosition: globalCounter,
          eventType: record.eventType,
          payload: record.payload,
        });
      });
      events.push(...appended);
      return appended;
    }),
    readStream: vi.fn(async (input: ReadStreamInput) =>
      events.filter((event) => event.streamId === input.streamId && event.streamVersion >= (input.fromVersion ?? 1)),
    ),
    readAll: vi.fn(async (_input?: ReadAllInput) => events),
  };
}

function capturedPaymentEvents(balanceCreditAmount?: string): StoredEvent[] {
  return [
    storedEvent({
      streamId: "payments.payment-pay_1",
      streamVersion: 1,
      globalPosition: 1,
      eventType: "payments.payment-created",
      payload: paymentCreatedPayload(balanceCreditAmount),
    }),
    storedEvent({
      streamId: "payments.payment-pay_1",
      streamVersion: 2,
      globalPosition: 2,
      eventType: "payments.payment-captured",
      payload: { paymentId: "pay_1", processorStatus: "succeeded", capturedAt: "2026-06-01T00:00:30.000Z" },
    }),
  ];
}

const refundContext = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_buyer" as never },
};

type OperationRow = {
  operation_key: string;
  provider_name: string;
  operation_kind: string;
  account_id: string | null;
  payment_id: string | null;
  idempotency_key: string;
  status: "pending" | "succeeded" | "failed";
  provider_object_reference: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  creation_protocol: string | null;
};

type EffectRow = {
  table: "payments_order_cancellation_refund_effects" | "payments_support_refund_effects";
  order_id: string;
  refund_id: string;
  status: string;
  attempts: number;
  requested_amount: string | null;
  failure_message: string | null;
};

/**
 * Keeps the provider operations, refund effect rows, work claims and reconciliation runs the refund
 * runtime writes, and answers every other read with the payment.
 */
function createRefundDb(effects: EffectRow[] = [], options: { payment?: () => Record<string, unknown> | null } = {}) {
  const operations = new Map<string, OperationRow>();
  const delays: string[] = [];
  const delayReasons: string[] = [];
  const runs: Array<{ kind: string; summary: Record<string, unknown> }> = [];
  const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
    if (sql.includes("INSERT INTO payments_provider_operations")) {
      const key = String(params[0]);
      if (!operations.has(key)) {
        const now = new Date().toISOString();
        operations.set(key, {
          operation_key: key,
          provider_name: String(params[1]),
          operation_kind: String(params[2]),
          account_id: params[3] as string | null,
          payment_id: params[4] as string | null,
          idempotency_key: key,
          status: "pending",
          provider_object_reference: params[5] as string | null,
          error_message: null,
          created_at: now,
          updated_at: now,
          completed_at: null,
          creation_protocol: (params[6] as string | null | undefined) ?? null,
        });
      }
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO payments_reconciliation_runs")) {
      runs.push({ kind: String(params[1]), summary: JSON.parse(String(params[5])) });
      return { rows: [] };
    }
    if (sql.includes("UPDATE payments_work_claims")) {
      if (sql.includes("power(2")) {
        delays.push(String(params[0]));
        delayReasons.push(String(params[1]));
      }
      return { rows: [] };
    }
    if (sql.includes("SELECT status FROM payments_provider_operations")) {
      const operation = operations.get(String(params[0]));
      return { rows: operation ? [{ status: operation.status }] : [] };
    }
    if (sql.includes("WITH candidates AS")) {
      const operation = operations.get(String(params[3]));
      return { rows: operation?.status === "pending" ? [{ ...operation }] : [] };
    }
    if (sql.includes("UPDATE payments_provider_operations")) {
      const operation = operations.get(String(params[0]));
      if (!operation) return { rows: [] };
      if (sql.includes("SET status = 'pending'")) {
        if (operation.status !== "failed") return { rows: [] };
        operation.status = "pending";
        operation.idempotency_key = String(params[1]);
        operation.error_message = null;
        return { rows: [{ operation_key: operation.operation_key }] };
      }
      if (sql.includes("SET status = 'succeeded'")) {
        if (operation.status === "pending" || sql.includes("status IN ('pending', 'failed')")) {
          operation.status = "succeeded";
          operation.provider_object_reference = String(params[1]);
          operation.error_message = null;
        }
      } else if (sql.includes("SET status = 'failed'") && sql.includes("AND status = 'succeeded'")) {
        if (operation.status === "succeeded") {
          operation.status = "failed";
          operation.provider_object_reference = String(params[1]);
          operation.error_message = String(params[2]);
        }
      } else if (sql.includes("SET status = 'failed'") && operation.status === "pending") {
        operation.status = "failed";
        operation.error_message = String(params[1]);
      }
      return { rows: [] };
    }
    if (sql.includes("FROM payments_provider_operations")) {
      const operation = operations.get(String(params[0]));
      return { rows: operation?.operation_kind === "refund-effect" ? [{ ...operation }] : [] };
    }
    const effectTable = /UPDATE (payments_(?:order_cancellation|support)_refund_effects)/.exec(sql)?.[1];
    if (effectTable) {
      const from = sql.includes("SET status = 'processing'")
        ? ["manual-review"]
        : sql.includes("status IN ('processing', 'manual-review')")
          ? ["processing", "manual-review"]
          : sql.includes("status IN ('processing', 'refund-requested')")
            ? ["processing", "refund-requested"]
            : ["processing"];
      const rows = effects.filter(
        (effect) =>
          effect.table === effectTable &&
          effect.order_id === params[0] &&
          effect.refund_id === params[1] &&
          from.includes(effect.status),
      );
      for (const row of rows) {
        if (sql.includes("attempts = attempts + 1")) {
          row.attempts += 1;
          row.failure_message = String(params[2]);
        } else if (sql.includes("SET status = 'processing'")) {
          row.status = "processing";
          row.failure_message = null;
        } else if (sql.includes("status = 'refund-requested'")) {
          row.status = "refund-requested";
          row.requested_amount = String(params[2]);
          row.failure_message = null;
        } else {
          row.status = "manual-review";
          row.failure_message = String(params[2]);
        }
      }
      return { rows: sql.includes("RETURNING attempts") ? rows.map((row) => ({ attempts: row.attempts })) : [] };
    }
    const payment = options.payment ? options.payment() : capturedPaymentRowFresh();
    return { rows: payment ? [payment] : [] };
  });
  return { db: { query } as never, operations, effects, delays, delayReasons, runs };
}

function refundParams(refundId: string, amount = "10.00") {
  return {
    refundId: refundId as never,
    paymentId: "pay_1" as never,
    orderIds: ["ord_1"],
    amount,
    reason: "Support sup_1: refund approved",
    capToRemainingRefundable: true,
  };
}

function processingEffect(refundId: string): EffectRow {
  return {
    table: "payments_support_refund_effects",
    order_id: "ord_1",
    refund_id: refundId,
    status: "processing",
    attempts: 0,
    requested_amount: "10.00",
    failure_message: null,
  };
}

const created: CreatedProcessorRefund = {
  processorName: "stripe",
  processorRefundReference: "re_1",
  processorStatus: "pending",
};

describe("refund runtime money safety", () => {
  it("keeps a refund the processor did not confirm reserved instead of reporting it sent", async () => {
    const createRefund = vi.fn(async () => {
      throw new Error("processor timeout");
    });
    const { db, operations } = createRefundDb();
    const services = createRefundRuntime({
      eventStore: createInMemoryEventStore(capturedPaymentEvents()),
      checkpointStore: createCheckpointStore(),
      db,
      processorGateway: { createRefund } as never,
    });

    const result = await services.issueRefund(refundParams("rfd_fail"), refundContext);

    expect(result).toEqual({ outcome: "reserved", refundId: "rfd_fail", version: 1, amount: "10.00" });
    expect(createRefund).toHaveBeenCalledTimes(1);
    expect(operations.get("payments:refund:rfd_fail")).toMatchObject({
      operation_kind: "refund-effect",
      status: "pending",
      payment_id: "pay_1",
      idempotency_key: "payments:refund:rfd_fail",
      provider_object_reference: "pi_1",
    });
  });

  it.each([
    ["no answer", new ProviderTimeoutError(10_000)],
    ["a request already in progress", new ProviderAdapterError("unknown", "In progress.", 409)],
    ["a server error", new ProviderAdapterError("provider_unavailable", "Try again.", 500)],
    ["a refusal", new ProviderAdapterError("provider_declined", "Refused.", 400)],
  ])("records no refund failure while the same request can still be submitted again: %s", async (_case, failure) => {
    const eventStore = createInMemoryEventStore(capturedPaymentEvents());
    const { db, operations } = createRefundDb();
    const services = createRefundRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db,
      processorGateway: { createRefund: vi.fn().mockRejectedValue(failure) } as never,
    });

    const result = await services.issueRefund(refundParams("rfd_outcome"), refundContext);

    expect(result).toMatchObject({ outcome: "reserved", amount: "10.00" });
    expect(operations.get("payments:refund:rfd_outcome")?.status).toBe("pending");
    const events = await eventStore.readStream({ streamId: "payments.refund-rfd_outcome" as never });
    expect(events.map((event) => event.eventType)).toEqual(["payments.refund-requested"]);
  });

  it("submits the same reserved request again after an unanswered attempt and refunds exactly once", async () => {
    const createRefund = vi
      .fn(async (_input: { refundId: string; amount: string; idempotencyKey?: string }) => created)
      .mockRejectedValueOnce(new ProviderTimeoutError(10_000));
    const eventStore = createInMemoryEventStore(capturedPaymentEvents());
    const { db, operations } = createRefundDb();
    const deps = { eventStore, db, processorGateway: { createRefund } as never };
    const services = createRefundRuntime({ ...deps, checkpointStore: createCheckpointStore() });

    const first = await services.issueRefund(refundParams("rfd_retry_once"), refundContext);
    expect(first.outcome).toBe("reserved");

    await expect(
      submitRefundEffectOperation(deps, operations.get("payments:refund:rfd_retry_once")!, refundContext),
    ).resolves.toBeNull();
    expect(operations.get("payments:refund:rfd_retry_once")).toMatchObject({
      status: "succeeded",
      provider_object_reference: "re_1",
    });

    const replay = await services.issueRefund(refundParams("rfd_retry_once"), refundContext);
    expect(replay).toMatchObject({ outcome: "requested", refundId: "rfd_retry_once", amount: "10.00" });

    // The identical request both times, so the processor's idempotency key dedupes a real double-submit.
    expect(createRefund).toHaveBeenCalledTimes(2);
    for (const [input] of createRefund.mock.calls) {
      expect(input).toMatchObject({
        refundId: "rfd_retry_once",
        amount: "10.00",
        idempotencyKey: "payments:refund:rfd_retry_once",
      });
    }
    // Exactly one reservation on the payment stream -> no double refund.
    const appended = await eventStore.readStream({ streamId: "payments.payment-pay_1" as never });
    const reservations = appended.filter((event) => event.eventType === "payments.payment-refund-requested");
    expect(reservations).toHaveLength(1);
  });

  it("caps cumulatively per order: a second full refund on the same order is not-refundable", async () => {
    const createRefund = vi.fn(async () => ({
      processorName: "stripe",
      processorRefundReference: "re_1",
      processorStatus: "pending",
    }));
    const services = createRefundRuntime({
      eventStore: createInMemoryEventStore(capturedPaymentEvents()),
      checkpointStore: createCheckpointStore(),
      db: createRefundDb().db,
      processorGateway: { createRefund } as never,
    });

    const first = await services.issueRefund(
      {
        refundId: "rfd_support_a" as never,
        paymentId: "pay_1" as never,
        orderIds: ["ord_1"],
        amount: "10.00",
        reason: "Support sup_a: refund approved",
        capToRemainingRefundable: true,
      },
      refundContext,
    );
    expect(first.outcome).toBe("requested");

    const second = await services.issueRefund(
      {
        refundId: "rfd_support_b" as never,
        paymentId: "pay_1" as never,
        orderIds: ["ord_1"],
        amount: "10.00",
        reason: "Support sup_b: refund approved",
        capToRemainingRefundable: true,
      },
      refundContext,
    );
    // The first refund has not completed, so the answer names it as what still has to finish.
    expect(second).toEqual({
      outcome: "not-refundable",
      refundId: "rfd_support_b",
      reason: "Order has no remaining refundable amount while refund rfd_support_a has not completed.",
    });
    expect(createRefund).toHaveBeenCalledTimes(1);
  });

  it("clamps a partial second refund to the order's remaining refundable", async () => {
    const createRefund = vi.fn(async (_input: { refundId: string; amount: string }) => ({
      processorName: "stripe",
      processorRefundReference: "re_1",
      processorStatus: "pending",
    }));
    const services = createRefundRuntime({
      eventStore: createInMemoryEventStore(capturedPaymentEvents()),
      checkpointStore: createCheckpointStore(),
      db: createRefundDb().db,
      processorGateway: { createRefund } as never,
    });

    await services.issueRefund(
      {
        refundId: "rfd_partial_a" as never,
        paymentId: "pay_1" as never,
        orderIds: ["ord_1"],
        amount: "6.00",
        reason: "Support sup_a",
        capToRemainingRefundable: true,
      },
      refundContext,
    );
    const second = await services.issueRefund(
      {
        refundId: "rfd_partial_b" as never,
        paymentId: "pay_1" as never,
        orderIds: ["ord_1"],
        amount: "6.00",
        reason: "Support sup_b",
        capToRemainingRefundable: true,
      },
      refundContext,
    );
    // Only 4.00 remained; the request is clamped rather than rejected or over-refunded.
    expect(second).toMatchObject({ outcome: "requested", amount: "4.00" });
    expect(createRefund).toHaveBeenLastCalledWith(expect.objectContaining({ amount: "4.00" }));
  });
});

function durabilityRuntime(
  options: {
    effects?: EffectRow[];
    defer?: boolean;
    payment?: () => Record<string, unknown> | null;
    balanceCreditAmount?: string;
  } = {},
) {
  const createRefund = vi.fn(
    async (_input: {
      refundId: string;
      amount: string;
      reason: string;
      processorPaymentReference: string;
      idempotencyKey?: string;
    }) => created,
  );
  const retrievePaymentRefunds = vi.fn(async (): Promise<ProcessorPaymentRefunds | null> => null);
  const eventStore = createInMemoryEventStore(capturedPaymentEvents(options.balanceCreditAmount));
  const { db, operations, effects, delays, delayReasons, runs } = createRefundDb(options.effects, {
    payment: options.payment,
  });
  const deps = { eventStore, db, processorGateway: { createRefund, retrievePaymentRefunds } as never };
  const deferred: Array<(retrying: boolean) => Promise<void>> = [];
  const services = createRefundRuntime({
    ...deps,
    checkpointStore: createCheckpointStore(),
    ...(options.defer
      ? {
          pool: {
            deferUntilBackendReleased: (_key: string, work: (retrying: boolean) => Promise<void>) => {
              deferred.push(work);
              return true;
            },
          },
        }
      : {}),
  });
  const submit = (refundId: string) =>
    submitRefundEffectOperation(deps, operations.get(`payments:refund:${refundId}`)!, refundContext);
  const refundEvents = async (refundId: string) =>
    (await eventStore.readStream({ streamId: `payments.refund-${refundId}` as never })).map((event) => event.eventType);
  return {
    createRefund,
    retrievePaymentRefunds,
    eventStore,
    db,
    operations,
    effects,
    delays,
    delayReasons,
    runs,
    deferred,
    services,
    submit,
    refundEvents,
  };
}

describe("refund reservation durability", () => {
  const runtime = durabilityRuntime;

  it("calls the processor only after the transaction that reserved the refund has ended", async () => {
    const { createRefund, operations, deferred, services } = runtime({ defer: true });

    const result = await services.issueRefund(refundParams("rfd_deferred"), refundContext);

    // Inside the reserving transaction: recorded, nothing sent.
    expect(result).toEqual({ outcome: "reserved", refundId: "rfd_deferred", version: 1, amount: "10.00" });
    expect(createRefund).not.toHaveBeenCalled();
    expect(operations.get("payments:refund:rfd_deferred")?.status).toBe("pending");
    expect(deferred).toHaveLength(1);

    // The transaction rolled back and will run again: still nothing to send.
    await deferred[0]!(true);
    expect(createRefund).not.toHaveBeenCalled();

    // The transaction committed.
    await deferred[0]!(false);
    expect(createRefund).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        refundId: "rfd_deferred",
        amount: "10.00",
        idempotencyKey: "payments:refund:rfd_deferred",
        processorPaymentReference: "pi_1",
      }),
    );
    expect(operations.get("payments:refund:rfd_deferred")).toMatchObject({
      status: "succeeded",
      provider_object_reference: "re_1",
    });
  });

  it("sends nothing for a reservation whose transaction did not commit", async () => {
    const { createRefund, operations, deferred, services } = runtime({ defer: true });
    await services.issueRefund(refundParams("rfd_rolled_back"), refundContext);

    operations.clear();
    await deferred[0]!(false);

    expect(createRefund).not.toHaveBeenCalled();
  });

  it("submits nothing while the reservation is visible only inside its own transaction", async () => {
    const createRefund = vi.fn(async () => created);
    const { db, operations } = createRefundDb();
    const committedReads = vi.fn(async () => ({ rows: [] }));
    const services = createRefundRuntime({
      eventStore: createInMemoryEventStore(capturedPaymentEvents()),
      checkpointStore: createCheckpointStore(),
      db,
      processorGateway: { createRefund } as never,
      pool: { deferUntilBackendReleased: () => false, independentConnectionPool: { query: committedReads } as never },
    });

    const result = await services.issueRefund(refundParams("rfd_uncommitted"), refundContext);

    expect(result).toMatchObject({ outcome: "reserved", refundId: "rfd_uncommitted", amount: "10.00" });
    expect(committedReads).toHaveBeenCalledOnce();
    expect(createRefund).not.toHaveBeenCalled();
    expect(operations.get("payments:refund:rfd_uncommitted")?.status).toBe("pending");
  });

  it("keeps the amount and idempotency key fixed when the amount to refund changes before the outcome is known", async () => {
    const { createRefund, services, submit, eventStore } = runtime();
    createRefund.mockRejectedValueOnce(new ProviderTimeoutError(10_000));

    const first = await services.issueRefund(refundParams("rfd_fixed", "10.00"), refundContext);
    expect(first).toMatchObject({ outcome: "reserved", amount: "10.00" });

    // The same effect is delivered again after its order total changed.
    createRefund.mockRejectedValueOnce(new ProviderTimeoutError(10_000));
    const second = await services.issueRefund(refundParams("rfd_fixed", "4.00"), refundContext);
    expect(second).toMatchObject({ outcome: "reserved", amount: "10.00" });
    await expect(submit("rfd_fixed")).resolves.toBeNull();

    expect(createRefund).toHaveBeenCalledTimes(3);
    for (const [input] of createRefund.mock.calls) {
      expect(input).toMatchObject({ amount: "10.00", idempotencyKey: "payments:refund:rfd_fixed" });
    }
    const { state } = await refundAggregate(eventStore).repository.load("payments.refund-rfd_fixed");
    expect(state.amount).toBe("10.00");
  });

  it("keeps submitting a refund the processor has not answered, later each time, without ending it", async () => {
    const { createRefund, operations, effects, delays, services, submit, refundEvents } = runtime({
      effects: [processingEffect("rfd_unanswered")],
      defer: true,
    });
    createRefund.mockRejectedValue(new ProviderTimeoutError(10_000));
    await services.issueRefund(refundParams("rfd_unanswered"), refundContext);

    for (let attempt = 1; attempt <= 40; attempt += 1) {
      await expect(submit("rfd_unanswered")).rejects.toBeInstanceOf(ProviderTimeoutError);
      expect(effects[0]).toMatchObject({ status: "processing", attempts: attempt });
      expect(operations.get("payments:refund:rfd_unanswered")?.status).toBe("pending");
    }

    // Every submission that did not complete put the next one off.
    expect(delays).toEqual(Array.from({ length: 40 }, () => "payments:refund:rfd_unanswered"));
    expect(createRefund).toHaveBeenCalledTimes(40);
    for (const [input] of createRefund.mock.calls) {
      expect(input).toMatchObject({ amount: "10.00", idempotencyKey: "payments:refund:rfd_unanswered" });
    }
    expect(await refundEvents("rfd_unanswered")).toEqual(["payments.refund-requested"]);
  });

  it.each([
    ["an authentication fault", new ProviderAdapterError("authentication", "Invalid API key.", 401)],
    ["a permission fault", new ProviderAdapterError("authentication", "Not permitted.", 403)],
    ["a rate limit", new ProviderAdapterError("provider_unavailable", "Too many requests.", 429)],
    ["a server error", new ProviderAdapterError("provider_unavailable", "Try again.", 500)],
    ["an outage", new ProviderAdapterError("provider_unavailable", "Unavailable.", 503)],
    ["a refusal that is not about this refund", new ProviderAdapterError("configuration", "Bad request.", 400)],
    [
      "a processor balance that is too low for now",
      new ProviderAdapterError("balance_insufficient", "Insufficient funds.", 400, false, "balance_insufficient"),
    ],
    ["a request the processor timed out", new ProviderAdapterError("unknown", "Request timed out.", 408)],
    ["a request that failed on something it depends on", new ProviderAdapterError("unknown", "Dependency.", 424)],
  ])("keeps a refund in progress through %s", async (_case, failure) => {
    const { createRefund, operations, effects, delays, services, submit, refundEvents } = runtime({
      effects: [processingEffect("rfd_fault")],
      defer: true,
    });
    createRefund.mockRejectedValue(failure);
    await services.issueRefund(refundParams("rfd_fault"), refundContext);

    for (let attempt = 1; attempt <= 30; attempt += 1) {
      await expect(submit("rfd_fault")).rejects.toBe(failure);
    }

    expect(effects[0]).toMatchObject({ status: "processing", attempts: 30 });
    expect(operations.get("payments:refund:rfd_fault")?.status).toBe("pending");
    expect(delays).toHaveLength(30);
    expect(await refundEvents("rfd_fault")).toEqual(["payments.refund-requested"]);
  });

  it("ends a refund as failed only when the processor refuses that refund for good, and parks it", async () => {
    const { createRefund, eventStore, operations, effects, delays, services, submit, refundEvents } = runtime({
      effects: [processingEffect("rfd_refused")],
      defer: true,
    });
    createRefund.mockRejectedValue(
      new ProviderDefinitiveRefusalError("Charge has already been refunded.", 400, "charge_already_refunded"),
    );
    await services.issueRefund(refundParams("rfd_refused"), refundContext);

    const reason = await submit("rfd_refused");

    const recorded =
      "The payment processor refused this refund (processor-refused, processor code charge_already_refunded).";
    expect(reason).toBe(`Refund rfd_refused was refused by the payment processor and needs manual review: ${recorded}`);
    expect(effects[0]).toMatchObject({ status: "manual-review", attempts: 1, failure_message: reason });
    expect(operations.get("payments:refund:rfd_refused")).toMatchObject({ status: "failed", error_message: reason });
    expect(delays).toEqual([]);
    expect(await refundEvents("rfd_refused")).toEqual(["payments.refund-requested", "payments.refund-failed"]);
    const { state } = await refundAggregate(eventStore).repository.load("payments.refund-rfd_refused");
    expect(state).toMatchObject({
      status: "failed",
      failureCode: "charge_already_refunded",
      failureMessage: recorded,
      amount: "10.00",
    });

    // A later delivery reports the parked refund and sends nothing.
    await expect(services.issueRefund(refundParams("rfd_refused"), refundContext)).resolves.toEqual({
      outcome: "parked",
      refundId: "rfd_refused",
      version: 2,
      amount: "10.00",
      reason: "Refund rfd_refused is parked until an operator resumes it.",
    });
    expect(createRefund).toHaveBeenCalledTimes(1);
  });

  it("does not send a refund already recorded as refused again under the key it was refused with", async () => {
    const { createRefund, operations, effects, services, submit, refundEvents } = runtime({
      effects: [processingEffect("rfd_refused_once")],
      defer: true,
    });
    createRefund.mockRejectedValueOnce(
      new ProviderDefinitiveRefusalError("Charge has already been refunded.", 400, "charge_already_refunded"),
    );
    await services.issueRefund(refundParams("rfd_refused_once"), refundContext);
    await submit("rfd_refused_once");
    // The refusal is recorded on the refund, and the submission ended before it was parked.
    const operation = operations.get("payments:refund:rfd_refused_once")!;
    operation.status = "pending";
    operation.error_message = null;
    effects[0]!.status = "processing";

    const reason = await submit("rfd_refused_once");

    expect(reason).toMatch(/^Refund rfd_refused_once was refused by the payment processor and needs manual review: /);
    expect(createRefund).toHaveBeenCalledTimes(1);
    expect(operations.get("payments:refund:rfd_refused_once")).toMatchObject({
      status: "failed",
      idempotency_key: "payments:refund:rfd_refused_once",
      error_message: reason,
    });
    expect(effects[0]).toMatchObject({ status: "manual-review", failure_message: reason });
    expect(await refundEvents("rfd_refused_once")).toEqual(["payments.refund-requested", "payments.refund-failed"]);
  });

  it.each([
    [
      "is not answered in time",
      new ProviderTimeoutError(10_000),
      "The payment processor did not answer in time (processor-no-answer).",
    ],
    [
      "meets a rejected API key",
      new ProviderAdapterError("authentication", "Invalid API Key provided for account acct_synthetic.", 401),
      "The payment processor did not accept our access to it (processor-access).",
    ],
    [
      "meets a balance that is too low",
      new ProviderAdapterError(
        "balance_insufficient",
        "Insufficient funds in account acct_synthetic.",
        400,
        false,
        "balance_insufficient",
      ),
      "The balance at the payment processor could not cover the refund (processor-balance, processor code balance_insufficient).",
    ],
    [
      "meets an outage",
      new ProviderAdapterError("provider_unavailable", "An error occurred with our connection to ch_synthetic.", 503),
      "The payment processor could not take the request (processor-unavailable).",
    ],
    [
      "is rejected with a reason that is not a code",
      new ProviderAdapterError(
        "configuration",
        "No such charge: ch_synthetic",
        400,
        false,
        "No such charge: ch_synthetic",
      ),
      "The payment processor rejected the request (processor-rejected).",
    ],
    [
      "never reaches the processor",
      new Error("connect ECONNREFUSED 10.0.0.1:443"),
      "The request to the payment processor did not complete (request-failed).",
    ],
  ])(
    "records its own reason and none of the processor's wording when a submission %s",
    async (_case, failure, recorded) => {
      const { createRefund, effects, delayReasons, services, submit } = runtime({
        effects: [processingEffect("rfd_reason_kept")],
        defer: true,
      });
      createRefund.mockRejectedValueOnce(failure);
      await services.issueRefund(refundParams("rfd_reason_kept"), refundContext);

      await expect(submit("rfd_reason_kept")).rejects.toBe(failure);

      expect(effects[0]).toMatchObject({ status: "processing", attempts: 1, failure_message: recorded });
      expect(delayReasons).toEqual([recorded]);
    },
  );

  it("gives the processor the support request a refund belongs to, and keeps what was written on the refund", async () => {
    const { createRefund, eventStore, deferred, services } = runtime({ defer: true });
    const written = `Support sup_1: ${"The buyer wrote at length about the order. ".repeat(60).trim()}`;
    expect(written.length).toBeGreaterThan(500);

    await services.issueRefund({ ...refundParams("rfd_reason"), reason: written }, refundContext);
    await deferred[0]!(false);

    expect(createRefund).toHaveBeenCalledTimes(1);
    expect(createRefund.mock.calls[0]![0].reason).toBe("Support sup_1");
    const { state } = await refundAggregate(eventStore).repository.load("payments.refund-rfd_reason");
    expect(state.reason).toBe(written);
  });

  it("sends the same reason every time one refund is submitted", async () => {
    const { createRefund, services, submit } = runtime({ effects: [processingEffect("rfd_same")], defer: true });
    createRefund.mockRejectedValueOnce(new ProviderTimeoutError(10_000));
    await services.issueRefund(refundParams("rfd_same"), refundContext);

    await expect(submit("rfd_same")).rejects.toBeInstanceOf(ProviderTimeoutError);
    await expect(submit("rfd_same")).resolves.toBeNull();

    expect(createRefund.mock.calls.map(([input]) => [input.reason, input.idempotencyKey])).toEqual([
      ["Support sup_1", "payments:refund:rfd_same"],
      ["Support sup_1", "payments:refund:rfd_same"],
    ]);
  });

  it("parks a refund whose key the processor holds for a different request, and sends it again only under a new key", async () => {
    const { createRefund, retrievePaymentRefunds, operations, effects, delays, services, submit, refundEvents } =
      runtime({ effects: [processingEffect("rfd_key")], defer: true });
    createRefund.mockRejectedValueOnce(
      new ProviderIdempotencyConflictError(
        "Keys for idempotent requests can only be used with the same parameters.",
        400,
      ),
    );
    await services.issueRefund(refundParams("rfd_key"), refundContext);

    const reason = await submit("rfd_key");

    expect(reason).toBe(
      "Refund rfd_key could not be submitted because the payment processor holds its request key for a different request. It needs manual review.",
    );
    expect(effects[0]).toMatchObject({ status: "manual-review", attempts: 1, failure_message: reason });
    expect(operations.get("payments:refund:rfd_key")).toMatchObject({ status: "failed", error_message: reason });
    expect(delays).toEqual([]);
    // What the first request did is not known, so the refund is not recorded as failed.
    expect(await refundEvents("rfd_key")).toEqual(["payments.refund-requested"]);

    // The request is young enough to repeat, but never under the key the processor would not take.
    retrievePaymentRefunds.mockResolvedValue({ refunds: [] });
    const resumed = await services.resumeParkedRefund(
      { refundId: "rfd_key", reason: "The processor holds no refund for this request." },
      refundContext,
    );
    expect(resumed).toMatchObject({ outcome: "resumed", amount: "10.00", newIdempotencyKey: true });
    await expect(submit("rfd_key")).resolves.toBeNull();

    expect(createRefund).toHaveBeenCalledTimes(2);
    const resumedKey = operations.get("payments:refund:rfd_key")!.idempotency_key;
    expect(resumedKey).toMatch(/^payments:refund:rfd_key:resumed:\d+$/);
    expect(createRefund.mock.calls[1]![0]).toMatchObject({ amount: "10.00", idempotencyKey: resumedKey });
  });

  it.each([
    ["failed", "failed"],
    ["canceled", "cancelled"],
  ])(
    "records a refund the processor made and %s in the same answer as failed, parks it and does not send it again",
    async (processorStatus, outcome) => {
      const { createRefund, retrievePaymentRefunds, eventStore, operations, effects, services, submit, refundEvents } =
        runtime({ effects: [processingEffect("rfd_dead")], defer: true });
      createRefund.mockResolvedValueOnce({
        ...created,
        processorRefundReference: "re_dead",
        processorStatus,
        failureReason: "insufficient_funds",
      });
      await services.issueRefund(refundParams("rfd_dead"), refundContext);

      const reason = await submit("rfd_dead");

      expect(reason).toBe(
        `Refund rfd_dead was accepted by the payment processor, which then ${outcome} it (insufficient_funds). It did not reach the buyer and needs manual review.`,
      );
      expect(effects[0]).toMatchObject({ status: "manual-review", failure_message: reason });
      // The operation still points at the payment, so a resumed submission is sent against it.
      expect(operations.get("payments:refund:rfd_dead")).toMatchObject({
        status: "failed",
        error_message: reason,
        provider_object_reference: "pi_1",
      });
      expect(await refundEvents("rfd_dead")).toEqual(["payments.refund-requested", "payments.refund-failed"]);
      const { state } = await refundAggregate(eventStore).repository.load("payments.refund-rfd_dead");
      expect(state).toMatchObject({ status: "failed", failureCode: "insufficient_funds", amount: "10.00" });

      await expect(services.issueRefund(refundParams("rfd_dead"), refundContext)).resolves.toMatchObject({
        outcome: "parked",
        amount: "10.00",
      });
      expect(createRefund).toHaveBeenCalledTimes(1);

      // The processor lists only refunds that moved money, so a resume sends this one under a new key.
      retrievePaymentRefunds.mockResolvedValue({ refunds: [] });
      await expect(
        services.resumeParkedRefund(
          { refundId: "rfd_dead", reason: "The first refund did not go through." },
          refundContext,
        ),
      ).resolves.toMatchObject({ outcome: "resumed", amount: "10.00", newIdempotencyKey: true });
      await expect(submit("rfd_dead")).resolves.toBeNull();
      expect(createRefund).toHaveBeenCalledTimes(2);
      expect(operations.get("payments:refund:rfd_dead")).toMatchObject({
        status: "succeeded",
        provider_object_reference: "re_1",
      });
    },
  );

  it("parks a refund that is too old to repeat safely without calling the processor or recording a failure", async () => {
    const { createRefund, operations, effects, services, submit, refundEvents } = runtime({
      effects: [processingEffect("rfd_stale")],
      defer: true,
    });
    await services.issueRefund(refundParams("rfd_stale"), refundContext);
    operations.get("payments:refund:rfd_stale")!.created_at = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    await expect(submit("rfd_stale")).resolves.toMatch(/unresolved beyond the safe processor retry window/);

    expect(createRefund).not.toHaveBeenCalled();
    expect(effects[0]).toMatchObject({ status: "manual-review" });
    expect(operations.get("payments:refund:rfd_stale")?.status).toBe("failed");
    // The outcome is unknown, so the refund is not recorded as failed and nobody is told it failed.
    expect(await refundEvents("rfd_stale")).toEqual(["payments.refund-requested"]);
    await expect(services.issueRefund(refundParams("rfd_stale"), refundContext)).resolves.toMatchObject({
      outcome: "parked",
      amount: "10.00",
    });
    expect(createRefund).not.toHaveBeenCalled();
  });

  it("records refund operations so that only a release that submits them can select them", async () => {
    const { operations, services } = runtime({ defer: true });

    await services.issueRefund(refundParams("rfd_protocol"), refundContext);

    expect(operations.get("payments:refund:rfd_protocol")).toMatchObject({
      operation_kind: "refund-effect",
      creation_protocol: "reserve-before-send",
    });
  });

  it("completes a refund the processor already reported without sending it again", async () => {
    const { createRefund, eventStore, operations, effects, services, submit } = runtime({
      effects: [processingEffect("rfd_reported")],
      defer: true,
    });
    await services.issueRefund(refundParams("rfd_reported"), refundContext);
    await refundAggregate(eventStore).commandHandler({
      streamId: "payments.refund-rfd_reported",
      command: {
        type: "RecordRefundIssued",
        processorRefundReference: "re_reported",
        processorStatus: "succeeded",
        issuedAt: "2026-06-01T00:02:00.000Z",
      },
      context: refundContext,
    });

    await expect(submit("rfd_reported")).resolves.toBeNull();

    expect(createRefund).not.toHaveBeenCalled();
    expect(effects[0]).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(operations.get("payments:refund:rfd_reported")).toMatchObject({
      status: "succeeded",
      provider_object_reference: "re_reported",
    });
  });

  it("marks the waiting effect once the processor has the refund, for the amount that was sent", async () => {
    const effect = { ...processingEffect("rfd_sent"), requested_amount: "12.00", attempts: 3 };
    const { effects, deferred, services } = runtime({ effects: [effect], defer: true });
    await services.issueRefund(refundParams("rfd_sent", "12.00"), refundContext);

    await deferred[0]!(false);

    // Only 10.00 was refundable, so 10.00 was reserved and sent.
    expect(effects[0]).toMatchObject({ status: "refund-requested", requested_amount: "10.00", attempts: 3 });
  });

  it("treats a request with no pending submission as already at the processor", async () => {
    const { createRefund, operations, services } = runtime();
    await services.issueRefund(refundParams("rfd_earlier"), refundContext);
    expect(createRefund).toHaveBeenCalledTimes(1);

    // A request recorded before submissions were tracked has no operation of its own.
    operations.clear();
    const replay = await services.issueRefund(refundParams("rfd_earlier"), refundContext);

    expect(replay).toMatchObject({ outcome: "requested", amount: "10.00" });
    expect(createRefund).toHaveBeenCalledTimes(1);
    expect(operations.size).toBe(0);
  });

  it("ends a partial refund followed by a full one at the order total, whichever is confirmed first", async () => {
    const { createRefund, services, submit } = runtime();
    createRefund.mockRejectedValueOnce(new ProviderTimeoutError(10_000));

    const partial = await services.issueRefund(refundParams("rfd_partial", "6.00"), refundContext);
    const rest = await services.issueRefund(
      { ...refundParams("rfd_rest", "10.00"), reason: "Self-service purchase cancellation for order ord_1." },
      refundContext,
    );
    await expect(submit("rfd_partial")).resolves.toBeNull();

    expect(partial).toMatchObject({ outcome: "reserved", amount: "6.00" });
    expect(rest).toMatchObject({ outcome: "requested", amount: "4.00" });
    const sent = new Map(createRefund.mock.calls.map(([input]) => [input.idempotencyKey, input.amount]));
    expect([...sent.entries()]).toEqual([
      ["payments:refund:rfd_partial", "6.00"],
      ["payments:refund:rfd_rest", "4.00"],
    ]);
  });
});

describe("resuming a parked refund", () => {
  const operator = {
    tenantId: "tnt_test" as never,
    audit: { performedByUserId: "usr_operator" as never, forAccountId: "acc_platform" as never },
  };
  const resumeReason = "Checked with the processor: no refund is held for this request.";
  const nothingAtProcessor = { refunds: [] } as const;
  const atProcessor = (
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

  async function refused(refundId: string) {
    const harness = durabilityRuntime({ effects: [processingEffect(refundId)], defer: true });
    harness.createRefund.mockRejectedValueOnce(
      new ProviderDefinitiveRefusalError("This charge is disputed.", 400, "charge_disputed"),
    );
    await harness.services.issueRefund(refundParams(refundId), refundContext);
    await harness.submit(refundId);
    expect(harness.operations.get(`payments:refund:${refundId}`)?.status).toBe("failed");
    return harness;
  }

  async function unanswered(refundId: string) {
    const harness = durabilityRuntime({ effects: [processingEffect(refundId)], defer: true });
    await harness.services.issueRefund(refundParams(refundId), refundContext);
    harness.operations.get(`payments:refund:${refundId}`)!.created_at = new Date(
      Date.now() - 24 * 60 * 60 * 1000,
    ).toISOString();
    await harness.submit(refundId);
    expect(harness.operations.get(`payments:refund:${refundId}`)?.status).toBe("failed");
    return harness;
  }

  it("sends a refused refund again for the same amount under a new recorded key once the processor confirms it holds none", async () => {
    const { createRefund, retrievePaymentRefunds, operations, effects, runs, services, submit, refundEvents } =
      await refused("rfd_resume");
    retrievePaymentRefunds.mockResolvedValue(nothingAtProcessor);

    const result = await services.resumeParkedRefund({ refundId: "rfd_resume", reason: resumeReason }, operator);

    const operation = operations.get("payments:refund:rfd_resume")!;
    expect(operation).toMatchObject({ status: "pending", error_message: null });
    expect(operation.idempotency_key).toMatch(/^payments:refund:rfd_resume:resumed:\d+$/);
    expect(result).toEqual({
      outcome: "resumed",
      refundId: "rfd_resume",
      amount: "10.00",
      idempotencyKey: operation.idempotency_key,
      newIdempotencyKey: true,
    });
    expect(retrievePaymentRefunds).toHaveBeenCalledExactlyOnceWith({
      refundId: "rfd_resume",
      paymentId: "pay_1",
      processorPaymentReference: "pi_1",
    });
    expect(effects[0]).toMatchObject({ status: "processing", attempts: 1, failure_message: null });
    expect(runs).toEqual([
      {
        kind: "refund-resume",
        summary: expect.objectContaining({
          refund_id: "rfd_resume",
          outcome: "resumed",
          operator_user_id: "usr_operator",
          operator_reason: resumeReason,
          idempotency_key: operation.idempotency_key,
        }),
      },
    ]);
    // Resuming sends nothing itself.
    expect(createRefund).toHaveBeenCalledTimes(1);

    // A redelivery for another amount still resolves to the recorded one.
    await services.issueRefund(refundParams("rfd_resume", "4.00"), refundContext);
    await expect(submit("rfd_resume")).resolves.toBeNull();

    expect(createRefund).toHaveBeenCalledTimes(2);
    expect(createRefund.mock.calls[1]![0]).toMatchObject({
      refundId: "rfd_resume",
      amount: "10.00",
      idempotencyKey: operation.idempotency_key,
    });
    expect(operations.get("payments:refund:rfd_resume")).toMatchObject({
      status: "succeeded",
      provider_object_reference: "re_1",
    });
    expect(effects[0]).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(await refundEvents("rfd_resume")).toEqual(["payments.refund-requested", "payments.refund-failed"]);
  });

  it("keeps trying a resumed refund under its new key for a full retry window", async () => {
    const { createRefund, retrievePaymentRefunds, operations, services, submit } = await unanswered("rfd_window");
    retrievePaymentRefunds.mockResolvedValue(nothingAtProcessor);

    await services.resumeParkedRefund({ refundId: "rfd_window", reason: resumeReason }, operator);
    createRefund.mockRejectedValueOnce(new ProviderTimeoutError(10_000));

    // The first request is still older than the window; the resumed key is not.
    await expect(submit("rfd_window")).rejects.toBeInstanceOf(ProviderTimeoutError);
    expect(operations.get("payments:refund:rfd_window")?.status).toBe("pending");
    await expect(submit("rfd_window")).resolves.toBeNull();
    const keys = createRefund.mock.calls.map(([input]) => input.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^payments:refund:rfd_window:resumed:\d+$/);
    expect(keys[1]).toBe(keys[0]);
  });

  it("keeps the same key when the first request was not refused and is still young enough to repeat", async () => {
    const { retrievePaymentRefunds, operations, services } = durabilityRuntime({
      effects: [{ ...processingEffect("rfd_same_key"), status: "manual-review" }],
      defer: true,
    });
    await services.issueRefund(refundParams("rfd_same_key"), refundContext);
    operations.get("payments:refund:rfd_same_key")!.status = "failed";
    retrievePaymentRefunds.mockResolvedValue(nothingAtProcessor);

    const result = await services.resumeParkedRefund({ refundId: "rfd_same_key", reason: resumeReason }, operator);

    expect(result).toMatchObject({
      outcome: "resumed",
      idempotencyKey: "payments:refund:rfd_same_key",
      newIdempotencyKey: false,
    });
    expect(operations.get("payments:refund:rfd_same_key")).toMatchObject({
      status: "pending",
      idempotency_key: "payments:refund:rfd_same_key",
    });
  });

  it("records a refund the processor already holds instead of sending another", async () => {
    const { createRefund, retrievePaymentRefunds, operations, effects, services } = await unanswered("rfd_held");
    retrievePaymentRefunds.mockResolvedValue({ refunds: [atProcessor("rfd_held", "re_held", "10.00")] });

    const result = await services.resumeParkedRefund({ refundId: "rfd_held", reason: resumeReason }, operator);

    expect(result).toEqual({ outcome: "at-processor", refundId: "rfd_held", processorRefundReference: "re_held" });
    expect(operations.get("payments:refund:rfd_held")).toMatchObject({
      status: "succeeded",
      provider_object_reference: "re_held",
      idempotency_key: "payments:refund:rfd_held",
    });
    expect(effects[0]).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(createRefund).not.toHaveBeenCalled();
  });

  const heldInFull = (refundId: string) => ({ refunds: [atProcessor(refundId, "re_held", "10.00")] });

  it("changes nothing when the processor holds a refund it refused under the same key", async () => {
    const { retrievePaymentRefunds, operations, services } = await refused("rfd_refused_held");
    retrievePaymentRefunds.mockResolvedValue(heldInFull("rfd_refused_held"));

    await expect(
      services.resumeParkedRefund({ refundId: "rfd_refused_held", reason: resumeReason }, operator),
    ).resolves.toMatchObject({
      outcome: "refused",
      code: "refund_processor_mismatch",
    });
    expect(operations.get("payments:refund:rfd_refused_held")?.status).toBe("failed");
  });

  it("records a refused refund the processor holds after it was sent again under a resumed key", async () => {
    const { createRefund, retrievePaymentRefunds, operations, effects, services, submit } =
      await refused("rfd_resent_held");
    retrievePaymentRefunds.mockResolvedValue(nothingAtProcessor);
    await services.resumeParkedRefund({ refundId: "rfd_resent_held", reason: resumeReason }, operator);
    createRefund.mockRejectedValueOnce(new ProviderTimeoutError(10_000));
    await expect(submit("rfd_resent_held")).rejects.toBeInstanceOf(ProviderTimeoutError);
    // The resumed request was never answered and has grown too old to repeat, so it is parked again.
    operations.get("payments:refund:rfd_resent_held")!.idempotency_key =
      `payments:refund:rfd_resent_held:resumed:${Date.now() - 24 * 60 * 60 * 1000}`;
    await submit("rfd_resent_held");
    expect(operations.get("payments:refund:rfd_resent_held")?.status).toBe("failed");
    expect(createRefund).toHaveBeenCalledTimes(2);

    retrievePaymentRefunds.mockResolvedValue(heldInFull("rfd_resent_held"));
    const result = await services.resumeParkedRefund({ refundId: "rfd_resent_held", reason: resumeReason }, operator);

    expect(result).toEqual({
      outcome: "at-processor",
      refundId: "rfd_resent_held",
      processorRefundReference: "re_held",
    });
    expect(operations.get("payments:refund:rfd_resent_held")).toMatchObject({
      status: "succeeded",
      provider_object_reference: "re_held",
    });
    expect(effects[0]).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(createRefund).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["cannot say what it holds", null, "refund_processor_state_unknown"],
    [
      "holds this refund in another currency",
      { refunds: [atProcessor("rfd_blocked", "re_other", "10.00", "eur")] },
      "refund_processor_state_unknown",
    ],
    [
      "does not say in which currency it holds this refund",
      { refunds: [atProcessor("rfd_blocked", "re_other", "10.00", null)] },
      "refund_processor_state_unknown",
    ],
    [
      "holds another refund on the payment in another currency",
      { refunds: [atProcessor(null, "re_by_hand", "3.00", "eur")] },
      "refund_processor_state_unknown",
    ],
    [
      "holds this refund for another amount",
      { refunds: [atProcessor("rfd_blocked", "re_other", "4.00")] },
      "refund_processor_mismatch",
    ],
    [
      "holds more than one refund for it",
      { refunds: [atProcessor("rfd_blocked", "re_a", "10.00"), atProcessor("rfd_blocked", "re_b", "10.00")] },
      "refund_processor_mismatch",
    ],
    [
      "holds a refund on the payment that carries no refund id",
      { refunds: [atProcessor(null, "re_by_hand", "3.00")] },
      "refund_processor_unrecorded_refunds",
    ],
    [
      "holds a refund on the payment under a refund id that is not recorded here",
      { refunds: [atProcessor("rfd_elsewhere", "re_elsewhere", "3.00")] },
      "refund_processor_unrecorded_refunds",
    ],
  ])("changes nothing when the processor %s", async (_case, held, code) => {
    const { createRefund, retrievePaymentRefunds, operations, effects, runs, services } = await refused("rfd_blocked");
    const before = { ...operations.get("payments:refund:rfd_blocked")! };
    retrievePaymentRefunds.mockResolvedValue(held);

    const result = await services.resumeParkedRefund({ refundId: "rfd_blocked", reason: resumeReason }, operator);

    expect(result).toMatchObject({ outcome: "refused", refundId: "rfd_blocked", code });
    expect(operations.get("payments:refund:rfd_blocked")).toEqual(before);
    expect(effects[0]).toMatchObject({ status: "manual-review" });
    expect(createRefund).toHaveBeenCalledTimes(1);
    expect(runs).toEqual([
      {
        kind: "refund-resume",
        summary: expect.objectContaining({
          refund_id: "rfd_blocked",
          outcome: "refused",
          code,
          operator_reason: resumeReason,
        }),
      },
    ]);
  });

  it("changes nothing when asking the processor fails", async () => {
    const { retrievePaymentRefunds, operations, services } = await refused("rfd_lookup_failed");
    retrievePaymentRefunds.mockRejectedValue(new ProviderTimeoutError(10_000));

    await expect(
      services.resumeParkedRefund({ refundId: "rfd_lookup_failed", reason: resumeReason }, operator),
    ).resolves.toMatchObject({
      outcome: "refused",
      code: "refund_processor_state_unknown",
    });
    expect(operations.get("payments:refund:rfd_lookup_failed")?.status).toBe("failed");
  });

  it("takes another refund of the payment that is still on its way as recorded, by its refund id and amount", async () => {
    const { retrievePaymentRefunds, operations, deferred, services } = durabilityRuntime({
      effects: [{ ...processingEffect("rfd_second"), status: "manual-review" }],
      defer: true,
    });
    // 4.00 went to the processor and has not been reported back; 6.00 is parked.
    await services.issueRefund(refundParams("rfd_first", "4.00"), refundContext);
    await deferred[0]!(false);
    expect(operations.get("payments:refund:rfd_first")?.status).toBe("succeeded");
    await services.issueRefund(refundParams("rfd_second", "6.00"), refundContext);
    const park = () => (operations.get("payments:refund:rfd_second")!.status = "failed");
    const resume = () => services.resumeParkedRefund({ refundId: "rfd_second", reason: resumeReason }, operator);

    park();
    retrievePaymentRefunds.mockResolvedValue({ refunds: [atProcessor("rfd_first", "re_1", "4.00")] });
    await expect(resume()).resolves.toMatchObject({ outcome: "resumed", amount: "6.00" });

    // The same refund id for another amount, or held twice, is not the recorded refund.
    for (const refunds of [
      [atProcessor("rfd_first", "re_1", "4.01")],
      [atProcessor("rfd_first", "re_1", "4.00"), atProcessor("rfd_first", "re_again", "4.00")],
      [atProcessor("rfd_first", "re_1", "4.00"), atProcessor(null, "re_by_hand", "0.01")],
    ]) {
      park();
      retrievePaymentRefunds.mockResolvedValue({ refunds });
      await expect(resume()).resolves.toMatchObject({
        outcome: "refused",
        code: "refund_processor_unrecorded_refunds",
      });
      expect(operations.get("payments:refund:rfd_second")?.status).toBe("failed");
    }
  });

  it("does not send a parked refund while the processor holds a refund that only matches another parked request in amount", async () => {
    const { createRefund, retrievePaymentRefunds, operations, effects, services } = durabilityRuntime({
      effects: [
        { ...processingEffect("rfd_a"), status: "manual-review" },
        { ...processingEffect("rfd_b"), status: "manual-review" },
      ],
      defer: true,
    });
    // Two requests for the same amount, both parked. Neither reached the processor.
    await services.issueRefund(refundParams("rfd_a", "5.00"), refundContext);
    await services.issueRefund(refundParams("rfd_b", "5.00"), refundContext);
    operations.get("payments:refund:rfd_a")!.status = "failed";
    operations.get("payments:refund:rfd_b")!.status = "failed";
    const before = { ...operations.get("payments:refund:rfd_a")! };

    // The processor holds one refund of that amount that carries neither request's id.
    retrievePaymentRefunds.mockResolvedValue({ refunds: [atProcessor(null, "re_by_hand", "5.00")] });
    for (const refundId of ["rfd_a", "rfd_b"]) {
      await expect(services.resumeParkedRefund({ refundId, reason: resumeReason }, operator)).resolves.toMatchObject({
        outcome: "refused",
        code: "refund_processor_unrecorded_refunds",
      });
    }
    expect(operations.get("payments:refund:rfd_a")).toEqual(before);
    expect(effects.map((effect) => effect.status)).toEqual(["manual-review", "manual-review"]);
    expect(createRefund).not.toHaveBeenCalled();

    // A refund carrying the other request's id is that request's, so this one may still be sent.
    retrievePaymentRefunds.mockResolvedValue({ refunds: [atProcessor("rfd_b", "re_b", "5.00")] });
    await expect(
      services.resumeParkedRefund({ refundId: "rfd_a", reason: resumeReason }, operator),
    ).resolves.toMatchObject({ outcome: "resumed", refundId: "rfd_a", amount: "5.00" });
  });

  it("takes an issued refund as recorded only by the processor reference it was issued under", async () => {
    const { retrievePaymentRefunds, eventStore, operations, services } = durabilityRuntime({
      effects: [{ ...processingEffect("rfd_parked"), status: "manual-review" }],
      defer: true,
    });
    await eventStore.appendToStream({
      streamId: "payments.payment-pay_1" as never,
      expectedVersion: "any" as never,
      context: refundContext,
      events: [
        {
          eventType: "payments.payment-refunded",
          payload: {
            paymentId: "pay_1",
            refundId: "rfd_issued",
            orderIds: ["ord_1"],
            processorStatus: "succeeded",
            processorRefundReference: "re_issued",
            amount: "4.00",
            refundedAmount: "4.00",
            orderRefundAmounts: [{ orderId: "ord_1", amount: "4.00" }],
            refundedAt: "2026-06-01T00:01:00.000Z",
          },
        },
      ],
    } as never);
    await services.issueRefund(refundParams("rfd_parked", "6.00"), refundContext);
    const park = () => (operations.get("payments:refund:rfd_parked")!.status = "failed");
    const resume = () => services.resumeParkedRefund({ refundId: "rfd_parked", reason: resumeReason }, operator);

    park();
    retrievePaymentRefunds.mockResolvedValue({ refunds: [atProcessor("rfd_issued", "re_issued", "4.00")] });
    await expect(resume()).resolves.toMatchObject({ outcome: "resumed", amount: "6.00" });

    // Another processor refund under the issued refund's id is not the one that was recorded.
    park();
    retrievePaymentRefunds.mockResolvedValue({
      refunds: [atProcessor("rfd_issued", "re_issued", "4.00"), atProcessor("rfd_issued", "re_second", "4.00")],
    });
    await expect(resume()).resolves.toMatchObject({ outcome: "refused", code: "refund_processor_unrecorded_refunds" });
  });

  it("answers plainly for a refund that is recorded without a submission to resume", async () => {
    const { retrievePaymentRefunds, eventStore, operations, runs, services } = await refused("rfd_no_submission");
    // A refund that failed before submissions were recorded has no provider operation.
    operations.clear();

    await expect(
      services.resumeParkedRefund({ refundId: "rfd_no_submission", reason: resumeReason }, operator),
    ).resolves.toEqual({
      outcome: "refused",
      refundId: "rfd_no_submission",
      code: "refund_not_resumable",
      reason: expect.stringContaining("no parked submission to put back in line"),
    });
    expect(retrievePaymentRefunds).not.toHaveBeenCalled();
    expect(runs).toEqual([
      {
        kind: "refund-resume",
        summary: expect.objectContaining({ refund_id: "rfd_no_submission", code: "refund_not_resumable" }),
      },
    ]);
    // A redelivery says the same thing instead of promising a resume.
    await expect(services.issueRefund(refundParams("rfd_no_submission"), refundContext)).resolves.toMatchObject({
      outcome: "parked",
      reason: "Refund rfd_no_submission failed and has no recorded submission to resume. It needs manual review.",
    });
    const { state } = await refundAggregate(eventStore).repository.load("payments.refund-rfd_no_submission");
    expect(state.status).toBe("failed");
  });

  it.each(["", "   ", "x".repeat(501)])("resumes nothing without a usable reason: %j", async (reason) => {
    const { retrievePaymentRefunds, operations, runs, services } = await refused("rfd_no_reason");
    retrievePaymentRefunds.mockResolvedValue(nothingAtProcessor);

    await expect(services.resumeParkedRefund({ refundId: "rfd_no_reason", reason }, operator)).rejects.toMatchObject({
      name: "PaymentsDomainError",
      code: "validation_failed",
    });
    expect(operations.get("payments:refund:rfd_no_reason")?.status).toBe("failed");
    expect(retrievePaymentRefunds).not.toHaveBeenCalled();
    expect(runs).toEqual([]);
  });

  it("leaves a refund that is not parked alone, and does not know a refund it never reserved", async () => {
    const { createRefund, retrievePaymentRefunds, operations, services } = durabilityRuntime({ defer: true });
    await services.issueRefund(refundParams("rfd_in_flight"), refundContext);

    await expect(
      services.resumeParkedRefund({ refundId: "rfd_in_flight", reason: resumeReason }, operator),
    ).resolves.toEqual({
      outcome: "not-parked",
      refundId: "rfd_in_flight",
      status: "pending",
    });
    await expect(
      services.resumeParkedRefund({ refundId: "rfd_unknown", reason: resumeReason }, operator),
    ).resolves.toMatchObject({
      outcome: "refused",
      code: "refund_not_found",
    });
    expect(operations.get("payments:refund:rfd_in_flight")?.status).toBe("pending");
    expect(retrievePaymentRefunds).not.toHaveBeenCalled();
    expect(createRefund).not.toHaveBeenCalled();
  });

  it("closes a parked refund the processor has since reported as issued", async () => {
    const { createRefund, retrievePaymentRefunds, eventStore, operations, effects, services } =
      await unanswered("rfd_reported_late");
    await refundAggregate(eventStore).commandHandler({
      streamId: "payments.refund-rfd_reported_late",
      command: {
        type: "RecordRefundIssued",
        processorRefundReference: "re_late",
        processorStatus: "succeeded",
        issuedAt: "2026-06-01T00:02:00.000Z",
      },
      context: refundContext,
    });

    // Closed only once the processor confirms it still holds the refund under that reference.
    await expect(
      services.resumeParkedRefund({ refundId: "rfd_reported_late", reason: resumeReason }, operator),
    ).resolves.toMatchObject({ outcome: "refused", code: "refund_processor_state_unknown" });
    for (const currencyCode of ["eur", null]) {
      retrievePaymentRefunds.mockResolvedValue({
        refunds: [atProcessor("rfd_reported_late", "re_late", "10.00", currencyCode)],
      });
      await expect(
        services.resumeParkedRefund({ refundId: "rfd_reported_late", reason: resumeReason }, operator),
      ).resolves.toMatchObject({ outcome: "refused", code: "refund_processor_state_unknown" });
      expect(operations.get("payments:refund:rfd_reported_late")).toMatchObject({ status: "failed" });
    }
    retrievePaymentRefunds.mockResolvedValue({ refunds: [atProcessor("rfd_reported_late", "re_late", "10.00")] });

    await expect(
      services.resumeParkedRefund({ refundId: "rfd_reported_late", reason: resumeReason }, operator),
    ).resolves.toEqual({
      outcome: "completed",
      refundId: "rfd_reported_late",
      processorRefundReference: "re_late",
    });
    expect(operations.get("payments:refund:rfd_reported_late")).toMatchObject({
      status: "succeeded",
      provider_object_reference: "re_late",
    });
    expect(effects[0]).toMatchObject({ status: "refund-requested" });
    expect(retrievePaymentRefunds).toHaveBeenCalledTimes(4);
    expect(createRefund).not.toHaveBeenCalled();
  });
});

describe("a refund that returns part of its amount to wallet balance", () => {
  const operator = {
    tenantId: "tnt_test" as never,
    audit: { performedByUserId: "usr_operator" as never, forAccountId: "acc_platform" as never },
  };
  const held = (refundId: string, processorRefundReference: string, amount: string) => ({
    refundId,
    processorRefundReference,
    amount,
    currencyCode: "usd",
    processorStatus: "succeeded",
  });

  /** Records a refund request that names the given wallet part, whatever the Payment would plan, and reserves it. */
  async function reserved(
    harness: ReturnType<typeof durabilityRuntime>,
    refundId: string,
    amount: string,
    balanceCreditRefundAmount: string,
  ) {
    await harness.eventStore.appendToStream({
      streamId: "payments.payment-pay_1" as never,
      expectedVersion: "any" as never,
      context: refundContext,
      events: [
        {
          eventType: "payments.payment-refund-requested",
          payload: {
            paymentId: "pay_1",
            refundId,
            orderIds: ["ord_1"],
            amount,
            balanceCreditRefundAmount,
            requestedAt: "2026-06-02T00:00:00.000Z",
          },
        },
      ],
    } as never);
    await expect(harness.services.issueRefund(refundParams(refundId, amount), refundContext)).resolves.toMatchObject({
      outcome: "reserved",
      refundId,
      amount,
    });
  }

  it("asks the processor only for its own part, on the first submission and on every repeat", async () => {
    const harness = durabilityRuntime({ effects: [processingEffect("rfd_split")], defer: true });
    await reserved(harness, "rfd_split", "10.00", "3.00");
    harness.createRefund.mockRejectedValueOnce(new ProviderTimeoutError(10_000));

    await expect(harness.submit("rfd_split")).rejects.toBeInstanceOf(ProviderTimeoutError);
    await expect(harness.submit("rfd_split")).resolves.toBeNull();

    expect(harness.createRefund.mock.calls.map(([input]) => [input.amount, input.idempotencyKey])).toEqual([
      ["7.00", "payments:refund:rfd_split"],
      ["7.00", "payments:refund:rfd_split"],
    ]);
    // What waits on the refund is told the whole of it.
    expect(harness.effects[0]).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
  });

  it("takes only the processor's own part as the refund an operator resumes", async () => {
    const harness = durabilityRuntime({ effects: [processingEffect("rfd_split")], defer: true });
    await reserved(harness, "rfd_split", "10.00", "3.00");
    const operation = harness.operations.get("payments:refund:rfd_split")!;
    operation.status = "failed";
    harness.effects[0]!.status = "manual-review";
    const resume = () => harness.services.resumeParkedRefund({ refundId: "rfd_split", reason: "Checked." }, operator);

    harness.retrievePaymentRefunds.mockResolvedValue({ refunds: [held("rfd_split", "re_split", "10.00")] });
    await expect(resume()).resolves.toMatchObject({ outcome: "refused", code: "refund_processor_mismatch" });
    expect(operation.status).toBe("failed");

    harness.retrievePaymentRefunds.mockResolvedValue({ refunds: [held("rfd_split", "re_split", "7.00")] });
    await expect(resume()).resolves.toMatchObject({ outcome: "at-processor", processorRefundReference: "re_split" });
    expect(operation.status).toBe("succeeded");
    expect(harness.effects[0]).toMatchObject({ status: "refund-requested", requested_amount: "10.00" });
    expect(harness.createRefund).not.toHaveBeenCalled();
  });

  it("takes other refunds of the payment as recorded by the processor's part of them", async () => {
    const harness = durabilityRuntime({
      effects: [{ ...processingEffect("rfd_parked"), status: "manual-review" }],
      defer: true,
      balanceCreditAmount: "3.00",
    });
    await harness.eventStore.appendToStream({
      streamId: "payments.payment-pay_1" as never,
      expectedVersion: "any" as never,
      context: refundContext,
      events: [
        {
          eventType: "payments.payment-refunded",
          payload: {
            paymentId: "pay_1",
            refundId: "rfd_issued",
            orderIds: ["ord_1"],
            processorStatus: "succeeded",
            processorRefundReference: "re_issued",
            amount: "4.00",
            balanceCreditRefundAmount: "1.00",
            refundedAmount: "4.00",
            orderRefundAmounts: [{ orderId: "ord_1", amount: "4.00" }],
            refundedAt: "2026-06-01T00:01:00.000Z",
          },
        },
      ],
    } as never);
    await reserved(harness, "rfd_open", "4.00", "2.00");
    await harness.services.issueRefund(refundParams("rfd_parked", "2.00"), refundContext);
    const resume = () => {
      harness.operations.get("payments:refund:rfd_parked")!.status = "failed";
      return harness.services.resumeParkedRefund({ refundId: "rfd_parked", reason: "Checked." }, operator);
    };

    for (const [issued, open] of [
      ["4.00", "2.00"],
      ["3.00", "4.00"],
    ] as const) {
      harness.retrievePaymentRefunds.mockResolvedValue({
        refunds: [held("rfd_issued", "re_issued", issued), held("rfd_open", "re_open", open)],
      });
      await expect(resume()).resolves.toMatchObject({ code: "refund_processor_unrecorded_refunds" });
    }

    harness.retrievePaymentRefunds.mockResolvedValue({
      refunds: [held("rfd_issued", "re_issued", "3.00"), held("rfd_open", "re_open", "2.00")],
    });
    await expect(resume()).resolves.toMatchObject({ outcome: "resumed", amount: "2.00" });
  });

  const paymentEvents = async (harness: ReturnType<typeof durabilityRuntime>, eventType: string) =>
    (await harness.eventStore.readStream({ streamId: "payments.payment-pay_1" as never }))
      .filter((event) => event.eventType === eventType)
      .map((event) => event.payload);

  it("plans the split when the refund is requested and sends the processor only what it charged", async () => {
    const harness = durabilityRuntime({ balanceCreditAmount: "3.00" });

    await expect(harness.services.issueRefund(refundParams("rfd_all"), refundContext)).resolves.toMatchObject({
      outcome: "requested",
      amount: "10.00",
    });
    // The same request again keeps its split and sends nothing more.
    await expect(harness.services.issueRefund(refundParams("rfd_all"), refundContext)).resolves.toMatchObject({
      outcome: "requested",
      amount: "10.00",
    });

    expect(harness.createRefund.mock.calls.map(([input]) => input.amount)).toEqual(["7.00"]);
    expect(await paymentEvents(harness, "payments.payment-refund-requested")).toEqual([
      expect.objectContaining({ refundId: "rfd_all", amount: "10.00", balanceCreditRefundAmount: "3.00" }),
    ]);
    // Nothing is refunded until the processor confirms its part.
    expect(await paymentEvents(harness, "payments.payment-refunded")).toEqual([]);
    expect(await harness.refundEvents("rfd_all")).toEqual(["payments.refund-requested"]);
  });

  it("sends the processor the whole refund while it can still return it", async () => {
    const harness = durabilityRuntime({ balanceCreditAmount: "3.00" });

    await harness.services.issueRefund(refundParams("rfd_part", "7.00"), refundContext);

    expect(harness.createRefund.mock.calls.map(([input]) => input.amount)).toEqual(["7.00"]);
    const [requested] = await paymentEvents(harness, "payments.payment-refund-requested");
    expect(requested).not.toHaveProperty("balanceCreditRefundAmount");
  });

  it("completes a refund of a payment made only from wallet balance without the processor", async () => {
    const harness = durabilityRuntime({ balanceCreditAmount: "10.00" });

    // A repeated call for a completed refund answers the same way and records nothing more.
    for (const amount of ["4.00", "4.00"]) {
      await expect(harness.services.issueRefund(refundParams("rfd_some", amount), refundContext)).resolves.toEqual({
        outcome: "requested",
        refundId: "rfd_some",
        version: 2,
        amount: "4.00",
      });
    }
    // What is left is less than asked for, so the refund is capped at it.
    await expect(harness.services.issueRefund(refundParams("rfd_rest"), refundContext)).resolves.toMatchObject({
      outcome: "requested",
      amount: "6.00",
    });

    expect(harness.createRefund).not.toHaveBeenCalled();
    expect(harness.operations.size).toBe(0);
    expect(await harness.refundEvents("rfd_rest")).toEqual(["payments.refund-requested", "payments.refund-issued"]);
    const { state } = await refundAggregate(harness.eventStore).repository.load("payments.refund-rfd_rest");
    expect(state).toMatchObject({
      status: "issued",
      processorRefundReference: "balance-credit-refund:rfd_rest",
      processorStatus: "balance-credit-refunded",
    });
    expect(await paymentEvents(harness, "payments.payment-refunded")).toEqual([
      expect.objectContaining({ refundId: "rfd_some", amount: "4.00", balanceCreditRefundAmount: "4.00" }),
      expect.objectContaining({
        refundId: "rfd_rest",
        amount: "6.00",
        balanceCreditRefundAmount: "6.00",
        refundedAmount: "10.00",
        processorRefundReference: "balance-credit-refund:rfd_rest",
      }),
    ]);
  });

  it("completes a later refund from wallet balance while an earlier one still holds all the processor charged", async () => {
    const harness = durabilityRuntime({ balanceCreditAmount: "3.00", defer: true });
    await harness.services.issueRefund(refundParams("rfd_card", "7.00"), refundContext);

    await expect(harness.services.issueRefund(refundParams("rfd_wallet"), refundContext)).resolves.toMatchObject({
      outcome: "requested",
      amount: "3.00",
    });

    expect([...harness.operations.keys()]).toEqual(["payments:refund:rfd_card"]);
    expect(await paymentEvents(harness, "payments.payment-refunded")).toEqual([
      expect.objectContaining({ refundId: "rfd_wallet", amount: "3.00", balanceCreditRefundAmount: "3.00" }),
    ]);
    await expect(harness.submit("rfd_card")).resolves.toBeNull();
    expect(harness.createRefund.mock.calls.map(([input]) => input.amount)).toEqual(["7.00"]);
  });
});

describe("a refund the processor reports as failed after accepting it", () => {
  const operator = {
    tenantId: "tnt_test" as never,
    audit: { performedByUserId: "usr_operator" as never, forAccountId: "acc_platform" as never },
  };
  const resumeReason = "The processor reported that the first refund did not go through.";

  /** A refund the processor accepted as `re_1`: its operation has ended and its effect is marked as handed over. */
  async function accepted(refundId: string) {
    const harness = durabilityRuntime({ effects: [processingEffect(refundId)], defer: true });
    await harness.services.issueRefund(refundParams(refundId), refundContext);
    await harness.submit(refundId);
    expect(harness.operations.get(`payments:refund:${refundId}`)).toMatchObject({
      status: "succeeded",
      provider_object_reference: "re_1",
    });
    return harness;
  }

  function report(
    harness: Pick<ReturnType<typeof durabilityRuntime>, "db" | "eventStore">,
    refundId: string,
    overrides: Partial<PaymentProcessorWebhookEvent> = {},
  ) {
    const lock = vi.fn(async (_key: string) => {});
    const event: PaymentProcessorWebhookEvent = {
      eventId: "evt_refund_failed",
      kind: "payment-refunded",
      processorName: "stripe",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: "pi_1",
      refundId,
      processorRefundReference: "re_1",
      amount: "10.00",
      currencyCode: "usd",
      internalPaymentId: "pay_1" as never,
      processorStatus: "failed",
      failureCode: "lost_or_stolen_card",
      failureMessage: null,
      occurredAt: "2026-06-01T00:05:00.000Z",
      ...overrides,
    };
    return {
      lock,
      result: refundFailedAtProcessor(
        { db: harness.db, eventStore: harness.eventStore, lock },
        refundAggregate(harness.eventStore),
        event,
        refundContext,
      ),
    };
  }

  it("records the refund as failed, parks it with attention and sends it again only once an operator resumes it", async () => {
    const harness = await accepted("rfd_bounced");
    const { createRefund, retrievePaymentRefunds, eventStore, operations, effects, runs, services, submit } = harness;

    const { lock, result } = report(harness, "rfd_bounced");

    await expect(result).resolves.toEqual({ received: true, ignored: false });
    expect(lock).toHaveBeenCalledExactlyOnceWith("payment:pay_1");
    const reason =
      "Refund rfd_bounced was accepted by the payment processor, which then failed it (lost_or_stolen_card). It did not reach the buyer and needs manual review.";
    const { state } = await refundAggregate(eventStore).repository.load("payments.refund-rfd_bounced");
    expect(state).toMatchObject({
      status: "failed",
      failureCode: "lost_or_stolen_card",
      failureMessage: reason,
      amount: "10.00",
    });
    expect(effects[0]).toMatchObject({ status: "manual-review", failure_message: reason });
    // The operation points at the payment again, not at the refund that failed.
    expect(operations.get("payments:refund:rfd_bounced")).toMatchObject({
      status: "failed",
      error_message: reason,
      provider_object_reference: "pi_1",
    });
    expect(runs).toEqual([
      {
        kind: "refund-processor-failure",
        summary: {
          refund_id: "rfd_bounced",
          payment_id: "pay_1",
          processor_refund_reference: "re_1",
          processor_status: "failed",
          failure_reason: "lost_or_stolen_card",
          recorded_as: "failed",
          parked: true,
          reason,
        },
      },
    ]);
    // Nothing is sent by the report, or by a later delivery of the refund's request.
    await expect(services.issueRefund(refundParams("rfd_bounced"), refundContext)).resolves.toMatchObject({
      outcome: "parked",
    });
    expect(createRefund).toHaveBeenCalledTimes(1);

    retrievePaymentRefunds.mockResolvedValue({ refunds: [] });
    await expect(
      services.resumeParkedRefund({ refundId: "rfd_bounced", reason: resumeReason }, operator),
    ).resolves.toMatchObject({ outcome: "resumed", amount: "10.00", newIdempotencyKey: true });
    createRefund.mockResolvedValueOnce({ ...created, processorRefundReference: "re_2" });
    await expect(submit("rfd_bounced")).resolves.toBeNull();

    expect(createRefund).toHaveBeenCalledTimes(2);
    expect(createRefund.mock.calls[1]![0]).toMatchObject({
      amount: "10.00",
      processorPaymentReference: "pi_1",
      idempotencyKey: operations.get("payments:refund:rfd_bounced")!.idempotency_key,
    });
    expect(createRefund.mock.calls[1]![0].idempotencyKey).not.toBe("payments:refund:rfd_bounced");
    expect(operations.get("payments:refund:rfd_bounced")).toMatchObject({
      status: "succeeded",
      provider_object_reference: "re_2",
    });
  });

  it("keeps a processor failure reason only when it is a machine-readable code", async () => {
    const harness = await accepted("rfd_worded");

    await report(harness, "rfd_worded", { failureCode: "The card ending 4242 was reported lost." }).result;

    const reason =
      "Refund rfd_worded was accepted by the payment processor, which then failed it. It did not reach the buyer and needs manual review.";
    const { state } = await refundAggregate(harness.eventStore).repository.load("payments.refund-rfd_worded");
    expect(state).toMatchObject({ status: "failed", failureCode: null, failureMessage: reason });
    expect(harness.effects[0]).toMatchObject({ status: "manual-review", failure_message: reason });
    expect(harness.runs[0]!.summary).toMatchObject({ failure_reason: null, reason });
  });

  it("takes a cancelled refund the same way, and a second report of the same refund changes nothing", async () => {
    const harness = await accepted("rfd_cancelled");

    await expect(
      report(harness, "rfd_cancelled", { processorStatus: "canceled", failureCode: null }).result,
    ).resolves.toEqual({
      received: true,
      ignored: false,
    });
    await expect(
      report(harness, "rfd_cancelled", { eventId: "evt_again", processorStatus: "canceled", failureCode: null }).result,
    ).resolves.toEqual({ received: true, ignored: true });

    expect(harness.operations.get("payments:refund:rfd_cancelled")).toMatchObject({
      status: "failed",
      error_message:
        "Refund rfd_cancelled was accepted by the payment processor, which then cancelled it. It did not reach the buyer and needs manual review.",
    });
    expect(await harness.refundEvents("rfd_cancelled")).toEqual([
      "payments.refund-requested",
      "payments.refund-failed",
    ]);
    expect(harness.runs).toHaveLength(1);
  });

  it("asks for the report again while the refund's submission has not settled", async () => {
    const harness = durabilityRuntime({ effects: [processingEffect("rfd_unsettled")], defer: true });
    await harness.services.issueRefund(refundParams("rfd_unsettled"), refundContext);

    await expect(report(harness, "rfd_unsettled").result).rejects.toMatchObject({
      name: "PaymentsDomainError",
      code: "payment_webhook_target_not_ready",
    });

    expect(harness.operations.get("payments:refund:rfd_unsettled")?.status).toBe("pending");
    expect(harness.effects[0]).toMatchObject({ status: "processing" });
    expect(await harness.refundEvents("rfd_unsettled")).toEqual(["payments.refund-requested"]);
    expect(harness.runs).toEqual([]);
  });

  it.each([
    [
      "is about an earlier processor refund than the one this refund is known by",
      { processorRefundReference: "re_old" },
    ],
    ["does not say the refund failed", { processorStatus: "pending" }],
    ["has a status this system does not know", { processorStatus: "requires_action" }],
    ["names no refund id", { refundId: null }],
    ["names a refund that is not recorded here", { refundId: "rfd_unknown" }],
    ["names another payment", { internalPaymentId: "pay_other" as never }],
  ])("changes nothing when the report %s", async (_case, overrides) => {
    const harness = await accepted("rfd_kept");

    await expect(report(harness, "rfd_kept", overrides).result).resolves.toEqual({ received: true, ignored: true });

    expect(harness.operations.get("payments:refund:rfd_kept")).toMatchObject({
      status: "succeeded",
      provider_object_reference: "re_1",
    });
    expect(harness.effects[0]).toMatchObject({ status: "refund-requested" });
    expect(await harness.refundEvents("rfd_kept")).toEqual(["payments.refund-requested"]);
    expect(harness.runs).toEqual([]);
  });

  it("changes nothing for a refund that is already parked", async () => {
    const harness = durabilityRuntime({ effects: [processingEffect("rfd_parked")], defer: true });
    harness.createRefund.mockRejectedValueOnce(
      new ProviderDefinitiveRefusalError("This charge is disputed.", 400, "charge_disputed"),
    );
    await harness.services.issueRefund(refundParams("rfd_parked"), refundContext);
    await harness.submit("rfd_parked");
    const before = { ...harness.operations.get("payments:refund:rfd_parked")! };

    await expect(report(harness, "rfd_parked").result).resolves.toEqual({ received: true, ignored: true });

    expect(harness.operations.get("payments:refund:rfd_parked")).toEqual(before);
    expect(harness.runs).toEqual([]);
  });

  it("keeps a refund already recorded as issued as it is, parks it with attention and does not offer to send it again", async () => {
    const harness = await accepted("rfd_issued");
    const { createRefund, retrievePaymentRefunds, eventStore, operations, effects, runs, services } = harness;
    await refundAggregate(eventStore).commandHandler({
      streamId: "payments.refund-rfd_issued",
      command: {
        type: "RecordRefundIssued",
        processorRefundReference: "re_1",
        processorStatus: "succeeded",
        issuedAt: "2026-06-01T00:02:00.000Z",
      },
      context: refundContext,
    });

    // A report about some other processor refund is not about this one.
    await expect(report(harness, "rfd_issued", { processorRefundReference: "re_other" }).result).resolves.toEqual({
      received: true,
      ignored: true,
    });
    await expect(report(harness, "rfd_issued").result).resolves.toEqual({ received: true, ignored: false });

    const reason =
      "Refund rfd_issued was recorded as issued and the payment processor then failed it (lost_or_stolen_card). It did not reach the buyer and needs manual review.";
    expect(await harness.refundEvents("rfd_issued")).toEqual(["payments.refund-requested", "payments.refund-issued"]);
    expect(effects[0]).toMatchObject({ status: "manual-review", failure_message: reason });
    expect(operations.get("payments:refund:rfd_issued")).toMatchObject({ status: "failed", error_message: reason });
    expect(runs).toEqual([
      {
        kind: "refund-processor-failure",
        summary: expect.objectContaining({ refund_id: "rfd_issued", recorded_as: "issued", parked: true, reason }),
      },
    ]);

    // Its money movements here were made, so it is never put back in line to be sent.
    const resume = () => services.resumeParkedRefund({ refundId: "rfd_issued", reason: resumeReason }, operator);
    await expect(resume()).resolves.toMatchObject({ outcome: "refused", code: "refund_processor_state_unknown" });
    retrievePaymentRefunds.mockResolvedValue({ refunds: [] });
    await expect(resume()).resolves.toMatchObject({ outcome: "refused", code: "refund_failed_after_issue" });
    expect(operations.get("payments:refund:rfd_issued")?.status).toBe("failed");
    expect(createRefund).toHaveBeenCalledTimes(1);

    // If the processor still holds it after all, the refund is closed as issued.
    retrievePaymentRefunds.mockResolvedValue({
      refunds: [
        {
          refundId: "rfd_issued",
          processorRefundReference: "re_1",
          amount: "10.00",
          currencyCode: "usd",
          processorStatus: "succeeded",
        },
      ],
    });
    await expect(resume()).resolves.toEqual({
      outcome: "completed",
      refundId: "rfd_issued",
      processorRefundReference: "re_1",
    });
    expect(operations.get("payments:refund:rfd_issued")).toMatchObject({
      status: "succeeded",
      provider_object_reference: "re_1",
    });
    expect(createRefund).toHaveBeenCalledTimes(1);
  });

  it("records a requested refund that has no submission of its own as failed, once", async () => {
    const harness = await accepted("rfd_plain");
    // A refund requested before submissions were recorded has no provider operation.
    harness.operations.clear();

    await expect(report(harness, "rfd_plain").result).resolves.toEqual({ received: true, ignored: false });
    await expect(report(harness, "rfd_plain", { eventId: "evt_again" }).result).resolves.toEqual({
      received: true,
      ignored: true,
    });

    expect(await harness.refundEvents("rfd_plain")).toEqual(["payments.refund-requested", "payments.refund-failed"]);
    expect(harness.runs).toEqual([
      {
        kind: "refund-processor-failure",
        summary: expect.objectContaining({ refund_id: "rfd_plain", recorded_as: "failed", parked: false }),
      },
    ]);
  });
});

describe("reserving a refund against a payment that cannot take one", () => {
  it.each([
    ["is not recorded yet", null],
    ["is not captured yet", { ...capturedPaymentRowFresh(), status: "pending-confirmation" }],
    ["is still being created", { ...capturedPaymentRowFresh(), status: "provider-pending" }],
  ])("asks to be tried again while the payment %s", async (_case, payment) => {
    const { createRefund, operations, services } = durabilityRuntime({ payment: () => payment });

    const attempt = services.issueRefund(refundParams("rfd_early"), refundContext);

    await expect(attempt).rejects.toBeInstanceOf(PaymentsDomainError);
    await expect(attempt).rejects.toMatchObject({ code: "refund_payment_not_ready" });
    expect(operations.size).toBe(0);
    expect(createRefund).not.toHaveBeenCalled();
  });

  it.each(["disputed", "failed", "cancelled"])("refuses a refund of a %s payment as invalid", async (status) => {
    const { createRefund, operations, services } = durabilityRuntime({
      payment: () => ({ ...capturedPaymentRowFresh(), status }),
    });

    await expect(services.issueRefund(refundParams("rfd_invalid"), refundContext)).rejects.toMatchObject({
      name: "PaymentsDomainError",
      code: "validation_failed",
      message: "Only captured payments can be refunded.",
    });
    expect(operations.size).toBe(0);
    expect(createRefund).not.toHaveBeenCalled();
  });

  it("skips a capped refund once the payment is fully refunded", async () => {
    let status = "captured";
    const { createRefund, services } = durabilityRuntime({
      payment: () => ({ ...capturedPaymentRowFresh(), status }),
    });
    await services.issueRefund(refundParams("rfd_all"), refundContext);
    status = "refunded";

    await expect(services.issueRefund(refundParams("rfd_more"), refundContext)).resolves.toMatchObject({
      outcome: "not-refundable",
      refundId: "rfd_more",
    });
    await expect(
      services.issueRefund({ ...refundParams("rfd_exact"), capToRemainingRefundable: false }, refundContext),
    ).rejects.toThrow("Only captured payments can be refunded.");
    expect(createRefund).toHaveBeenCalledTimes(1);
  });
});
