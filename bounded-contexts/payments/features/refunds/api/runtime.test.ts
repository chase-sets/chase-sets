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
import { ProviderAdapterError, ProviderTimeoutError } from "@chase-sets/http/provider-errors";
import { MAX_REFUND_EFFECT_ATTEMPTS } from "../integrations/refund-effect-retry";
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

function paymentCreatedPayload(): JsonObject {
  return {
    paymentId: "pay_1",
    buyerAccountId: "acc_buyer",
    orderIds: ["ord_1"],
    amount: "10.00",
    balanceCreditAmount: "0.00",
    processorAmount: "10.00",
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

function capturedPaymentEvents(): StoredEvent[] {
  return [
    storedEvent({
      streamId: "payments.payment-pay_1",
      streamVersion: 1,
      globalPosition: 1,
      eventType: "payments.payment-created",
      payload: paymentCreatedPayload(),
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

/** Keeps the provider operations and refund effect rows the refund runtime writes, and answers every other read with the captured payment. */
function createRefundDb(effects: EffectRow[] = []) {
  const operations = new Map<string, OperationRow>();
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
        });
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
      if (operation && sql.includes("status = 'succeeded'")) {
        operation.status = "succeeded";
        operation.provider_object_reference = String(params[1]);
      } else if (operation?.status === "pending") {
        operation.status = "failed";
        operation.error_message = String(params[1]);
      }
      return { rows: [] };
    }
    const effectTable = /UPDATE (payments_(?:order_cancellation|support)_refund_effects)/.exec(sql)?.[1];
    if (effectTable) {
      const rows = effects.filter(
        (effect) =>
          effect.table === effectTable &&
          effect.order_id === params[0] &&
          effect.refund_id === params[1] &&
          effect.status === "processing",
      );
      for (const row of rows) {
        if (sql.includes("attempts = attempts + 1")) {
          row.attempts += 1;
          row.failure_message = String(params[2]);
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
    return { rows: [capturedPaymentRowFresh()] };
  });
  return { db: { query } as never, operations, effects };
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

const created = { processorName: "stripe", processorRefundReference: "re_1", processorStatus: "pending" } as const;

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
    expect(second.outcome).toBe("not-refundable");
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

describe("refund reservation durability", () => {
  function runtime(options: { effects?: EffectRow[]; defer?: boolean } = {}) {
    const createRefund = vi.fn(
      async (_input: { refundId: string; amount: string; idempotencyKey?: string }) => created,
    );
    const eventStore = createInMemoryEventStore(capturedPaymentEvents());
    const { db, operations, effects } = createRefundDb(options.effects);
    const deps = { eventStore, db, processorGateway: { createRefund } as never };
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
      (await eventStore.readStream({ streamId: `payments.refund-${refundId}` as never })).map(
        (event) => event.eventType,
      );
    return { createRefund, eventStore, operations, effects, deferred, services, submit, refundEvents };
  }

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

  it("counts every submission that did not complete and parks the refund at the limit", async () => {
    const { createRefund, operations, effects, services, submit, refundEvents } = runtime({
      effects: [processingEffect("rfd_parked")],
      defer: true,
    });
    createRefund.mockRejectedValue(new ProviderTimeoutError(10_000));
    await services.issueRefund(refundParams("rfd_parked"), refundContext);

    for (let attempt = 1; attempt < MAX_REFUND_EFFECT_ATTEMPTS; attempt += 1) {
      await expect(submit("rfd_parked")).rejects.toBeInstanceOf(ProviderTimeoutError);
      expect(effects[0]).toMatchObject({ status: "processing", attempts: attempt });
      expect(operations.get("payments:refund:rfd_parked")?.status).toBe("pending");
    }
    const reason = await submit("rfd_parked");

    expect(reason).toMatch(/^Refund rfd_parked was not completed after 24 attempts and needs manual review: /);
    expect(effects[0]).toMatchObject({ status: "manual-review", attempts: MAX_REFUND_EFFECT_ATTEMPTS });
    expect(effects[0]!.failure_message).toBe(reason);
    expect(operations.get("payments:refund:rfd_parked")).toMatchObject({ status: "failed", error_message: reason });
    expect(createRefund).toHaveBeenCalledTimes(MAX_REFUND_EFFECT_ATTEMPTS);
    for (const [input] of createRefund.mock.calls) {
      expect(input).toMatchObject({ amount: "10.00", idempotencyKey: "payments:refund:rfd_parked" });
    }
    // The outcome is unknown, so the refund is not recorded as failed: the processor may still report it.
    expect(await refundEvents("rfd_parked")).toEqual(["payments.refund-requested"]);

    // A parked refund is never submitted again, and a later delivery fails loudly instead of passing silently.
    await expect(services.issueRefund(refundParams("rfd_parked"), refundContext)).rejects.toThrow(
      "Refund rfd_parked was not completed and needs manual review.",
    );
    expect(createRefund).toHaveBeenCalledTimes(MAX_REFUND_EFFECT_ATTEMPTS);
  });

  it("records the refund as failed when the processor still refuses it at the limit", async () => {
    const effect = { ...processingEffect("rfd_refused"), attempts: MAX_REFUND_EFFECT_ATTEMPTS - 1 };
    const { createRefund, operations, effects, services, submit, refundEvents } = runtime({
      effects: [effect],
      defer: true,
    });
    createRefund.mockRejectedValue(new ProviderAdapterError("provider_declined", "Refused.", 400));
    await services.issueRefund(refundParams("rfd_refused"), refundContext);

    await expect(submit("rfd_refused")).resolves.toMatch(/needs manual review: Refused\.$/);

    expect(effects[0]).toMatchObject({ status: "manual-review", attempts: MAX_REFUND_EFFECT_ATTEMPTS });
    expect(operations.get("payments:refund:rfd_refused")?.status).toBe("failed");
    expect(await refundEvents("rfd_refused")).toEqual(["payments.refund-requested", "payments.refund-failed"]);
  });

  it("parks a refund that is too old to repeat safely without calling the processor", async () => {
    const { createRefund, operations, effects, services, submit } = runtime({
      effects: [processingEffect("rfd_stale")],
      defer: true,
    });
    await services.issueRefund(refundParams("rfd_stale"), refundContext);
    operations.get("payments:refund:rfd_stale")!.created_at = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    await expect(submit("rfd_stale")).resolves.toMatch(/unresolved beyond the safe processor retry window/);

    expect(createRefund).not.toHaveBeenCalled();
    expect(effects[0]).toMatchObject({ status: "manual-review" });
    expect(operations.get("payments:refund:rfd_stale")?.status).toBe("failed");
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
