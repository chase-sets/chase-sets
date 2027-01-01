import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type {
  AppendToStreamInput,
  GlobalPosition,
  ReadAllInput,
  ReadStreamInput,
  StoredEvent,
} from "@chase-sets/event-core/storage";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import {
  PaymentDeclineLimitUnavailableError,
  PaymentsRateLimitExceededError,
  createPaymentRuntime as createRuntime,
  type BuyerPaymentRow,
} from "./runtime";
import { createPaymentTransactionRunner, createPaymentWebhookRunner } from "./webhook-transaction";
import { PaymentWebhookInvariant } from "./webhook-errors";
import { paymentAggregate } from "./creation-recovery";
import { createPaymentProcessorWebhookRoutes } from "./route";
import {
  createPostgresEventStore,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import {
  ProviderAdapterError,
  ProviderTimeoutError,
  ProviderWebhookError,
  type ProviderWebhookTelemetryEvent,
} from "@chase-sets/http/provider-errors";
import type {
  CreateProcessorPaymentInput,
  PaymentProcessorGateway,
  PaymentProcessorWebhookEvent,
  ProcessorPaymentReconciliationResult,
} from "@chase-sets/payment-processing";
import { createStripePaymentProcessorGateway } from "@chase-sets/stripe-payments";
import { STRIPE_REQUEST_TIMEOUT_MS } from "@chase-sets/stripe-config";
import { PaymentCreateRejected } from "@chase-sets/platform-runtime/evidence-window-provider-write-executor";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "@chase-sets/typescript-compiler-api";
import * as money from "@chase-sets/primitives/money";
import type { AccountId, OrderId, PaymentId } from "@chase-sets/primitives/typed-ids";
import {
  PaymentsDomainError,
  type RefundId,
  normalizeMoneyAmount as normalizeDomainMoneyAmount,
} from "../../../support/runtime-support/common";
import { MarketplaceCheckoutFeePolicyUnavailableError } from "./marketplace-checkout-fee-policy";
import { createWalletFundingRuntime } from "../../wallet-funding/api/runtime";
import { refundAggregate } from "../../refunds/api/runtime";
import { cardAuthenticationPolicy, type CardAuthenticationPolicyValue } from "../domain/card-authentication-policy";
import {
  checkoutProcessingFeePolicyResolverFor,
  quotedCheckoutProcessingFeePolicyValue,
} from "../../../tests/test-support/checkout-processing-fee-policy";

// The high-value allocation witness cannot enter checkout: its combined payment
// exceeds the payment maximum even though each resulting order cap is in range.
// Execute the actual private declarations, without adding production exports.
function privateMoneyFunctions(file: URL, names: readonly string[], bindings: Record<string, unknown> = {}) {
  const source = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const declarations = source.statements.filter(
    (statement) => ts.isFunctionDeclaration(statement) && statement.name && names.includes(statement.name.text),
  );
  expect(declarations).toHaveLength(names.length);
  const code = ts.transpileModule(declarations.map((node) => node.getText(source)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  return runInNewContext(`${code}\n({ ${names.join(",")} })`, {
    ...money,
    ...bindings,
    exports: {},
  }) as Record<string, (...args: unknown[]) => unknown>;
}

describe("payments money consolidation", () => {
  const api = privateMoneyFunctions(new URL("./runtime.ts", import.meta.url), ["buildOrderRefundCaps"]);
  const cancellation = privateMoneyFunctions(
    new URL("../../refunds/integrations/ordering/order-cancellation-refund-effect-projection.ts", import.meta.url),
    ["orderMoneyAmount", "remainingRefundableOrderAmount", "orderTotalsFromInputs", "allocateCheckoutFeeCents"],
  );
  const support = privateMoneyFunctions(
    new URL("../../refunds/integrations/support/support-refund-effect-projection.ts", import.meta.url),
    ["compareMoney", "minMoney", "clampMoneyDifference", "orderMoneyAmount", "remainingRefundableOrderAmount"],
  );
  const domain = privateMoneyFunctions(
    new URL("../domain/domain.ts", import.meta.url),
    [
      "moneyForOrder",
      "refundableCapsForState",
      "requestedAmountForOrder",
      "remainingRefundableAmountForOrder",
      "remainingRefundableAmountForOrders",
      "allocateRefundAmountToOrders",
      "normalizeOrderMoneyAmounts",
      "mergeRefundedOrderAmounts",
    ],
    {
      normalizeMoneyAmount: normalizeDomainMoneyAmount,
      normalizeRequiredText: (value: string) => value,
      assert: (condition: boolean, message: string) => {
        if (!condition) throw new Error(message);
      },
    },
  );

  it("maps every domain sum, merge, allocation and unsigned comparison to an in-range value witness", () => {
    const state = {
      orderRefundCaps: [
        { orderId: "ord_synthetic_a", amount: "1.00" },
        { orderId: "ord_synthetic_b", amount: "0.30" },
      ],
      refundedOrderAmounts: [{ orderId: "ord_synthetic_a", amount: "0.10" }],
      refundRequests: [
        { refundId: "rfd_synthetic_a", orderIds: ["ord_synthetic_a"], amount: "0.20" },
        { refundId: "rfd_synthetic_b", orderIds: ["ord_synthetic_a"], amount: "0.30" },
      ],
    };
    expect(domain.requestedAmountForOrder!(state, "ord_synthetic_a")).toBe("0.50");
    expect(domain.remainingRefundableAmountForOrder!(state, "ord_synthetic_a")).toBe("0.40");
    expect(domain.remainingRefundableAmountForOrders!(state, ["ord_synthetic_a", "ord_synthetic_b"])).toBe("0.70");
    expect(domain.allocateRefundAmountToOrders!(state, ["ord_synthetic_a", "ord_synthetic_b"], "1.20")).toEqual([
      { orderId: "ord_synthetic_a", amount: "0.90" },
      { orderId: "ord_synthetic_b", amount: "0.30" },
    ]);
    expect(() =>
      domain.mergeRefundedOrderAmounts!(
        [{ orderId: "ord_synthetic_a", amount: "9999999999.99" }],
        [{ orderId: "ord_synthetic_a", amount: "0.01" }],
      ),
    ).toThrow();
    expect(domain.normalizeOrderMoneyAmounts!([{ orderId: "ord_synthetic_a", amount: " 01.00 " }], "cap")).toEqual([
      { orderId: "ord_synthetic_a", amount: "1.00" },
    ]);
    expect(support.compareMoney!("01.00", "1.00")).toBe(0);
    expect(support.compareMoney!("1.00", "2.00")).toBe(-1);
    expect(support.compareMoney!("2.00", "1.00")).toBe(1);
    expect(support.minMoney!("01.00", "2.00")).toBe("1.00");
  });

  it("payments money consolidation preserves in-range results, clamps every subtraction schedule at zero, and preserves both proportional allocation schedules", () => {
    const orders = [
      { order_id: "ord_synthetic_a", total_amount: "3318766959.20" },
      { order_id: "ord_synthetic_b", total_amount: "360965323.97" },
    ];
    expect(api.buildOrderRefundCaps!(orders, "7112467809.87")).toEqual([
      { orderId: "ord_synthetic_a", amount: "9733533401.24" },
      { orderId: "ord_synthetic_b", amount: "1058666691.80" },
    ]);
    const totals = cancellation.orderTotalsFromInputs!(new Map(orders.map((order) => [order.order_id, order])));
    expect(
      orders.map((order) =>
        cancellation.allocateCheckoutFeeCents!({
          orderId: order.order_id,
          paymentOrderIds: orders.map((row) => row.order_id),
          orderTotals: totals,
          checkoutFeeCents: 711246780987,
        }),
      ),
    ).toEqual([641476644204, 69770136783]);
    for (const [cap, refunded, expected] of [
      ["1.00", "2.00", "0.00"],
      ["12.99", "1.00", "11.99"],
      ["1.00", "1.00", "0.00"],
    ]) {
      const payment = {
        order_refund_caps: [{ orderId: "ord_synthetic_a", amount: cap }],
        order_refunded_amounts: [{ orderId: "ord_synthetic_a", amount: refunded }],
      };
      expect(cancellation.remainingRefundableOrderAmount!(payment, "ord_synthetic_a", cap)).toBe(expected);
      expect(support.remainingRefundableOrderAmount!(payment, "ord_synthetic_a", cap)).toBe(expected);
      expect(support.clampMoneyDifference!(cap, refunded)).toBe(expected);
      const state = {
        orderRefundCaps: [{ orderId: "ord_synthetic_a", amount: cap }],
        refundedOrderAmounts: [{ orderId: "ord_synthetic_a", amount: refunded }],
        refundRequests: [],
      };
      expect(domain.remainingRefundableAmountForOrder!(state, "ord_synthetic_a")).toBe(expected);
      if (expected === "0.00") {
        expect(() => domain.allocateRefundAmountToOrders!(state, ["ord_synthetic_a"], "0.01")).toThrow(
          "Refund amount cannot exceed",
        );
      } else {
        expect(domain.allocateRefundAmountToOrders!(state, ["ord_synthetic_a"], "1.00")).toEqual([
          { orderId: "ord_synthetic_a", amount: "1.00" },
        ]);
      }
    }
    const reserved = {
      orderRefundCaps: [{ orderId: "ord_synthetic_a", amount: "1.00" }],
      refundedOrderAmounts: [],
      refundRequests: [{ refundId: "rfd_synthetic", orderIds: ["ord_synthetic_a"], amount: "2.00" }],
    };
    expect(domain.remainingRefundableAmountForOrder!(reserved, "ord_synthetic_a")).toBe("0.00");
    expect(
      domain.normalizeOrderMoneyAmounts!(
        [
          { orderId: "ord_synthetic_a", amount: "12.99" },
          { orderId: "ord_synthetic_a", amount: "0.01" },
        ],
        "cap",
      ),
    ).toEqual([{ orderId: "ord_synthetic_a", amount: "13.00" }]);
    expect(
      domain.mergeRefundedOrderAmounts!(
        [{ orderId: "ord_synthetic_a", amount: "12.99" }],
        [{ orderId: "ord_synthetic_a", amount: "0.01" }],
      ),
    ).toEqual([{ orderId: "ord_synthetic_a", amount: "13.00" }]);
  });

  it("payments money consolidation applies the ruled rejection behavior per module class", () => {
    for (const amount of ["1.001", "-1.00", "10000000000.00", "", "not-money", "1e2", "+1.00"]) {
      expect(() =>
        api.buildOrderRefundCaps!([{ order_id: "ord_synthetic_a", total_amount: amount }], "0.00"),
      ).toThrow();
      expect(() =>
        api.buildOrderRefundCaps!([{ order_id: "ord_synthetic_a", total_amount: "1.00" }], amount),
      ).toThrow();
      expect(() => domain.normalizeOrderMoneyAmounts!([{ orderId: "ord_synthetic_a", amount }], "cap")).toThrow();
      expect(() =>
        cancellation.orderTotalsFromInputs!(
          new Map([["ord_synthetic_a", { order_id: "ord_synthetic_a", total_amount: amount }]]),
        ),
      ).toThrow();
      expect(() => support.compareMoney!(amount, "0.00")).toThrow();
      expect(() => support.minMoney!("1.00", amount)).toThrow();
    }
    expect(() =>
      api.buildOrderRefundCaps!([{ order_id: "ord_synthetic_a", total_amount: "9999999999.99" }], "0.01"),
    ).toThrow();
    expect(() =>
      api.buildOrderRefundCaps!(
        [
          { order_id: "ord_synthetic_a", total_amount: "0.02" },
          { order_id: "ord_synthetic_b", total_amount: "0.02" },
          { order_id: "ord_synthetic_c", total_amount: "-0.01" },
        ],
        "0.01",
      ),
    ).toThrow("Money amount must be a non-negative decimal");
    expect(() =>
      domain.normalizeOrderMoneyAmounts!(
        [
          { orderId: "ord_synthetic_a", amount: "9999999999.99" },
          { orderId: "ord_synthetic_a", amount: "0.01" },
        ],
        "cap",
      ),
    ).toThrow();
  });
});

// Every runtime built here quotes against `quotedCheckoutProcessingFeePolicyValue` unless the test
// wires its own resolver. A test of the unwired case passes the resolver as `undefined`.
function createPaymentRuntime(
  deps: Omit<
    Parameters<typeof createRuntime>[0],
    "runWebhookTransaction" | "runPaymentTransaction" | "cardDeclineStore"
  > &
    Partial<Pick<Parameters<typeof createRuntime>[0], "cardDeclineStore">>,
  pool: PgTransactionalPool = {
    query: deps.db.query,
    connect: async () => ({ query: deps.db.query, release: () => undefined }),
  },
) {
  const store: PostgresEventStore = {
    ...deps.eventStore,
    readStreamInTransaction: (_client, input) => deps.eventStore.readStream(input),
    appendToStreamInTransaction: (_client, input) => deps.eventStore.appendToStream(input),
    appendToStreamsInTransaction: (_client, inputs) => deps.eventStore.appendToStreams!(inputs),
  };
  return createRuntime({
    cardDeclineStore: { check: vi.fn(async () => null), record: vi.fn(async () => undefined) },
    checkoutProcessingFeePolicyResolver: checkoutProcessingFeePolicyResolverFor(quotedCheckoutProcessingFeePolicyValue),
    ...deps,
    runWebhookTransaction: createPaymentWebhookRunner(pool, store),
    runPaymentTransaction: createPaymentTransactionRunner(pool, store),
  });
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });

  return { promise, resolve, reject };
}

function createUnusedEventStore(): EventStore {
  return {
    appendToStream: vi.fn(async () => {
      throw new Error("Payment creation should be idempotent.");
    }),
    readStream: vi.fn(async () => []),
    readAll: vi.fn(async () => []),
  };
}

function createCheckpointStore(): ProjectionCheckpointStore {
  return {
    loadCheckpoint: vi.fn(async () => ZERO_GLOBAL_POSITION),
    saveCheckpoint: vi.fn(async (_projectionName: string, _checkpoint: GlobalPosition) => {}),
  };
}

/** Every payment field a buyer reads. A new column fails the typecheck here until someone decides whose it is. */
const buyerPaymentFields = {
  payment_id: true,
  buyer_account_id: true,
  order_ids: true,
  order_refund_caps: true,
  amount: true,
  balance_credit_amount: true,
  processor_amount: true,
  marketplace_checkout_fee_amount: true,
  marketplace_checkout_fee_policy_version: true,
  marketplace_checkout_fee_quote_fingerprint: true,
  payment_method_category: true,
  saved_checkout_instrument_id: true,
  currency_code: true,
  processor_name: true,
  processor_payment_kind: true,
  processor_payment_reference: true,
  processor_client_secret: true,
  processor_redirect_url: true,
  processor_status: true,
  source_context: true,
  source_reference_id: true,
  status: true,
  failure_code: true,
  failure_message: true,
  created_at: true,
  updated_at: true,
  captured_at: true,
  failed_at: true,
  cancelled_at: true,
  refunded_at: true,
  refunded_amount: true,
  order_refunded_amounts: true,
  disputed_at: true,
  dispute_state: true,
  dispute_ended_at: true,
  processor_publishable_key: true,
  provider_events: true,
  buyer_action: true,
} satisfies Record<keyof BuyerPaymentRow, true>;

function existingPaymentRow() {
  return {
    payment_id: "pay_existing",
    buyer_account_id: "acc_buyer",
    order_ids: ["ord_1"],
    amount: "24.99",
    balance_credit_amount: "0.00",
    processor_amount: "24.99",
    marketplace_sales_fee_amount: "1.00",
    marketplace_checkout_fee_amount: "0.50",
    marketplace_checkout_fee_policy_version: "marketplace-checkout-fee-v1",
    marketplace_checkout_fee_quote_fingerprint: "quote_1",
    payment_method_category: "card",
    saved_checkout_instrument_id: null,
    seller_net_amount: "23.49",
    seller_payout_amount: "24.49",
    seller_payouts: [],
    currency_code: "usd",
    processor_name: "stripe",
    processor_payment_kind: "payment-intent",
    processor_payment_reference: "pi_existing",
    processor_client_secret: "pi_existing_secret",
    processor_redirect_url: null,
    processor_status: "requires_payment_method",
    three_d_secure_request: null,
    three_d_secure_reason_codes: [],
    liability_shift_status: null,
    liability_shift_authentication_result: null,
    liability_shift_radar_risk_level: null,
    liability_shift_recorded_at: null,
    source_context: "checkout",
    source_reference_id: "chk_1",
    status: "pending-confirmation",
    failure_code: null,
    failure_message: null,
    created_at: "2026-04-29T00:00:00.000Z",
    updated_at: "2026-04-29T00:00:00.000Z",
    captured_at: null,
    failed_at: null,
    cancelled_at: null,
    refunded_at: null,
    refunded_amount: "0.00",
    disputed_at: null,
  };
}

function createProcessorGateway() {
  return {
    getPublicConfiguration: vi.fn(() => ({
      processorName: "stripe" as const,
      publishableKey: "pk_test_123",
      confirmationExperience: "processor-managed-form" as const,
      dynamicPaymentMethods: true,
      sensitivePaymentDetailsHandledByProcessor: true,
    })),
    createPaymentSession: vi.fn<PaymentProcessorGateway["createPaymentSession"]>(async (input) => {
      if (input.confirmationTokenId) await input.creationDispatch!.claim(input.idempotencyKey!, null);
      const intent = input.savedCheckoutInstrument || input.confirmationTokenId;
      return {
        processorName: "stripe",
        processorPaymentKind: intent ? "payment-intent" : "checkout-session",
        processorPaymentReference: `${intent ? "pi" : "cs"}_${input.paymentId}`,
        processorClientSecret: `secret_${input.paymentId}`,
        processorRedirectUrl: null,
        processorStatus: "requires_payment_method",
        internalPaymentId: input.paymentId,
        outcome: "pending",
      };
    }),
    createCustomer: vi.fn(async () => ({
      processorName: "stripe" as const,
      providerCustomerReference: "cus_buyer",
    })),
    createSetupSession: vi.fn(async () => ({
      processorName: "stripe" as const,
      processorSetupKind: "checkout-setup-session" as const,
      processorSetupReference: "cs_setup",
      processorClientSecret: null,
      processorRedirectUrl: "https://checkout.stripe.test/setup",
      processorStatus: "open",
    })),
    retrieveSetupSessionResult: vi.fn(async () => ({
      processorName: "stripe" as const,
      processorSetupReference: "cs_setup",
      processorStatus: "complete",
      setupIntentReference: "seti_setup",
      savedPaymentMethod: null,
    })),
    cancelSetupSession: vi.fn(async () => ({
      outcome: "already-terminal" as const,
      processorStatus: "canceled" as const,
    })),
    retrieveSavedPaymentMethod: vi.fn<PaymentProcessorGateway["retrieveSavedPaymentMethod"]>(async () => null),
    detachSavedPaymentMethod: vi.fn(async () => null),
    cancelPayment: vi.fn(async (processorPaymentReference: string) => ({
      processorName: "stripe" as const,
      processorPaymentKind: "payment-intent" as const,
      processorPaymentReference,
      processorStatus: "canceled",
      outcome: "cancelled" as const,
      occurredAt: "2026-07-12T00:00:00.000Z",
    })),
    retrievePaymentResult: vi.fn<PaymentProcessorGateway["retrievePaymentResult"]>(async () => null),
    closePayment: vi.fn<PaymentProcessorGateway["closePayment"]>(async () => null),
    retrievePaymentResultByPaymentId: vi.fn(async () => null),
    createRefund: vi.fn<PaymentProcessorGateway["createRefund"]>(async () => {
      throw new Error("Refunds are not part of this test.");
    }),
    parseWebhook: vi.fn(async () => null),
  };
}

/** The account risk read always answers with one row, defaulted when the account has none. */
function accountRiskRead(params: readonly unknown[] | undefined, risk?: Record<string, unknown>) {
  return {
    rows: [
      {
        account_id: params?.[0],
        source_incomplete: false,
        manual_payout_review: false,
        stripe_fraud_flag: false,
        stripe_review_open_count: 0,
        ...risk,
      },
    ],
  };
}

function createWebhookOperationJournal() {
  const operations = new Map<string, Record<string, unknown>>();
  return (sql: string, params?: readonly unknown[]) => {
    const key = String(params?.[0]);
    if (sql.includes("INSERT INTO payments_provider_operations") && sql.includes("DO NOTHING")) {
      if (!operations.has(key)) {
        operations.set(key, {
          operation_key: key,
          provider_name: params?.[1],
          operation_kind: params?.[2],
          account_id: params?.[3],
          payment_id: params?.[4],
          idempotency_key: key,
          provider_object_reference: params?.[5],
          created_at: new Date().toISOString(),
          status: "pending",
        });
      }
      return { rows: [] };
    }
    if (sql.includes("payment-webhook-effect") && params?.[3]) {
      const operation = operations.get(String(params[3]));
      return { rows: operation?.status === "pending" ? [operation] : [] };
    }
    if (sql.includes("UPDATE payments_provider_operations") && operations.has(key)) operations.delete(key);
    return null;
  };
}

function createOrderInputDb(
  options: Readonly<{
    savedCheckoutInstrumentRows?: readonly Record<string, unknown>[];
    accountRiskRows?: readonly Record<string, unknown>[];
    orderInputOverrides?: Readonly<Record<string, unknown>>;
    orderIds?: readonly string[] | undefined;
  }> = {},
) {
  const reservations = new Map<string, Record<string, unknown>>();
  const creations = new Map<string, Record<string, unknown>>();
  const creationClaims = new Map<string, { owner: unknown; expires: number }>();
  const webhookOperationQuery = createWebhookOperationJournal();
  const savedCheckoutInstrumentRows = [...(options.savedCheckoutInstrumentRows ?? [])].map((row) => ({ ...row }));
  const accountRiskRows = [...(options.accountRiskRows ?? [])].map((row) => ({ ...row }));
  const savedCheckoutSetupSessions = new Map<string, Record<string, unknown>>();
  const revokedAgentGrants = new Map<string, Record<string, unknown>>();
  const providerCustomers = new Map<string, Record<string, unknown>>();
  const sourceReservationKey = (sourceContext: unknown, sourceReferenceId: unknown) =>
    typeof sourceContext === "string" && typeof sourceReferenceId === "string"
      ? `${sourceContext}:${sourceReferenceId}`
      : null;
  const orderReservationKey = (buyerAccountId: unknown, orderSetKey: unknown) =>
    typeof buyerAccountId === "string" && typeof orderSetKey === "string" ? `${buyerAccountId}:${orderSetKey}` : null;
  const reservationRow = (
    paymentId: unknown,
    buyerAccountId: unknown,
    orderSetKey: unknown,
    orderIds: unknown,
    sourceContext: unknown,
    sourceReferenceId: unknown,
    createdAt: unknown,
  ) => ({
    payment_id: paymentId,
    buyer_account_id: buyerAccountId,
    order_set_key: orderSetKey,
    order_ids: typeof orderIds === "string" ? JSON.parse(orderIds) : [],
    source_context: sourceContext,
    source_reference_id: sourceReferenceId,
    status: "active",
    created_at: createdAt,
    updated_at: createdAt,
  });
  const sortSavedCheckoutInstrumentRows = (rows: readonly Record<string, unknown>[]) =>
    [...rows].sort((left, right) => {
      if (Boolean(left.is_default) !== Boolean(right.is_default)) {
        return Boolean(left.is_default) ? -1 : 1;
      }
      const readiness = String(left.readiness).localeCompare(String(right.readiness));
      if (readiness !== 0) {
        return readiness;
      }
      const updated = String(right.updated_at).localeCompare(String(left.updated_at));
      if (updated !== 0) {
        return updated;
      }
      return String(left.instrument_id).localeCompare(String(right.instrument_id));
    });
  const savedCheckoutInstrumentRow = (params: readonly unknown[]) => ({
    instrument_id: params[0],
    account_id: params[1],
    agent_grant_id: params[2] ?? null,
    payment_method_category: params[3],
    provider: params[4],
    provider_customer_reference: params[5],
    provider_reference: params[6],
    provider_fingerprint: params[7] ?? null,
    display_label: params[8],
    confirmation_experience: params[9],
    readiness: params[10],
    allow_redisplay: params[11],
    consent_id: params[12],
    consent_text: params[13],
    is_default: Boolean(params[14]),
    removed_at: params[15],
    created_at: params[16],
    updated_at: params[16],
  });

  return {
    query: vi.fn(async (sql: string, params?: readonly unknown[]) => {
      const effect = webhookOperationQuery(sql, params);
      if (effect) return effect;
      const key = String(params?.[0]);
      if (sql.includes("INSERT INTO payments_provider_operations") && params?.[7] === "record-before-send") {
        creations.set(key, {
          operation_key: key,
          provider_name: params[1],
          operation_kind: params[2],
          payment_id: params[4],
          idempotency_key: params[5],
          status: "pending",
          inline_dispatched_at: null,
          creation_failures: 0,
        });
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO payments_work_claims") && sql.includes("'payment-creation'")) {
        creationClaims.set(key, { owner: params?.[1], expires: Date.now() + 60_000 });
        return { rows: [] };
      }
      if (sql.includes("SELECT operation.operation_key, operation.payment_id")) {
        const claim = creationClaims.get(key);
        const creation = creations.get(key);
        return {
          rows:
            claim && claim.owner === params?.[1] && claim.expires > Date.now() && creation?.status === "pending"
              ? [{ ...creation, owner_id: claim.owner, claim_expires_at: new Date(claim.expires) }]
              : [],
        };
      }
      if (sql.includes("SELECT operation.operation_key") && sql.includes("'payment-creation'")) {
        const rows = [];
        for (const [operation, claim] of creationClaims) {
          if (rows.length === Number(params?.[1])) break;
          if ((params?.[3] as readonly string[] | undefined)?.includes(operation)) continue;
          if (claim.expires <= Date.now() && creations.get(operation)?.status === "pending") {
            creationClaims.set(operation, { owner: params?.[0], expires: Date.now() + Number(params?.[2]) });
            rows.push(creations.get(operation));
          }
        }
        return { rows };
      }
      if (sql.includes("SET inline_dispatched_at =")) {
        const creation = creations.get(key);
        if (!creation || creation.inline_dispatched_at) return { rows: [] };
        creation.inline_dispatched_at = new Date();
        return { rows: [creation] };
      }
      if (sql.includes("RETURNING creation_failures")) {
        const creation = creations.get(key);
        if (!creation) return { rows: [] };
        if (params?.[1] === "retry") creation.creation_failures = Math.min(3, Number(creation.creation_failures) + 1);
        else creation.status = params?.[1];
        return { rows: [creation] };
      }
      if (sql.includes("UPDATE payments_work_claims SET claim_expires_at") && sql.includes("'payment-creation'")) {
        const claim = creationClaims.get(key);
        if (claim) claim.expires = Date.now();
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO payments_provider_customers")) {
        const key = `${params?.[0]}:${params?.[1]}`;
        const existing = providerCustomers.get(key);
        const row = {
          account_id: params?.[0],
          provider: params?.[1],
          provider_customer_reference: params?.[2],
          display_name: params?.[3] ?? existing?.display_name ?? null,
          email: params?.[4] ?? existing?.email ?? null,
          created_at: existing?.created_at ?? params?.[5],
          updated_at: params?.[5],
        };
        providerCustomers.set(key, row);
        return { rows: [row] };
      }

      if (sql.includes("FROM payments_provider_customers")) {
        return { rows: [providerCustomers.get(`${params?.[0]}:${params?.[1]}`)].filter(Boolean) };
      }

      if (sql.includes("INSERT INTO payments_revoked_agent_grants")) {
        const key = `${params?.[0]}:${params?.[1]}`;
        revokedAgentGrants.set(key, {
          account_id: params?.[0],
          agent_grant_id: params?.[1],
          revoked_at: params?.[2],
        });
        return { rows: [] };
      }

      if (sql.includes("FROM payments_revoked_agent_grants")) {
        return { rows: [revokedAgentGrants.get(`${params?.[0]}:${params?.[1]}`)].filter(Boolean) };
      }

      if (sql.includes("INSERT INTO payments_saved_checkout_setup_sessions")) {
        const row = {
          setup_reference_id: params?.[0],
          account_id: params?.[1],
          agent_grant_id: params?.[2] ?? null,
          provider: params?.[3],
          provider_customer_reference: params?.[4],
          processor_setup_reference: params?.[5],
          processor_client_secret: params?.[6],
          processor_redirect_url: params?.[7],
          processor_status: params?.[8],
          consent_id: params?.[9],
          consent_text: params?.[10],
          completed_at: null,
          created_at: params?.[11],
          updated_at: params?.[11],
        };
        savedCheckoutSetupSessions.set(String(row.setup_reference_id), row);
        return { rows: [row] };
      }

      if (sql.includes("FROM payments_saved_checkout_setup_sessions")) {
        const row = [...savedCheckoutSetupSessions.values()].find((session) =>
          sql.includes("processor_setup_reference = $1")
            ? session.processor_setup_reference === params?.[0]
            : session.setup_reference_id === params?.[0],
        );
        return { rows: row ? [row] : [] };
      }

      if (sql.includes("UPDATE payments_saved_checkout_setup_sessions")) {
        for (const session of savedCheckoutSetupSessions.values()) {
          if (session.processor_setup_reference === params?.[0]) {
            session.processor_status = params?.[1];
            session.completed_at ??= params?.[2];
            session.updated_at = params?.[2];
          }
        }
        return { rows: [] };
      }

      if (sql.includes("INSERT INTO payments_saved_checkout_instruments")) {
        if (params?.[14] === true) {
          for (const row of savedCheckoutInstrumentRows) {
            if (row.account_id === params[1]) {
              row.is_default = false;
              row.updated_at = params[16];
            }
          }
        }
        const existing = savedCheckoutInstrumentRows.find(
          (row) => row.provider === params?.[4] && row.provider_reference === params?.[6],
        );
        if (existing) {
          Object.assign(existing, {
            account_id: params?.[1],
            agent_grant_id: params?.[2] ?? null,
            payment_method_category: params?.[3],
            provider_customer_reference: params?.[5],
            provider_fingerprint: params?.[7] ?? existing.provider_fingerprint ?? null,
            display_label: params?.[8],
            confirmation_experience: params?.[9],
            readiness: params?.[10],
            allow_redisplay: params?.[11],
            consent_id: params?.[12] ?? existing.consent_id,
            consent_text: params?.[13] ?? existing.consent_text,
            is_default: Boolean(params?.[14]),
            removed_at: params?.[15],
            updated_at: params?.[16],
          });
          return { rows: [existing] };
        }
        const row = savedCheckoutInstrumentRow(params ?? []);
        savedCheckoutInstrumentRows.push(row);
        return { rows: [row] };
      }

      if (sql.includes("UPDATE payments_saved_checkout_instruments") && sql.includes("is_default = instrument_id")) {
        for (const row of savedCheckoutInstrumentRows) {
          if (row.account_id === params?.[0] && row.readiness !== "removed") {
            row.is_default = row.instrument_id === params?.[1];
            row.updated_at = params?.[2];
          }
        }
        return { rows: [] };
      }

      if (sql.includes("UPDATE payments_saved_checkout_instruments") && sql.includes("readiness = 'removed'")) {
        const removed = [];
        for (const row of savedCheckoutInstrumentRows) {
          if (row.account_id === params?.[0] && row.instrument_id === params?.[1]) {
            if (
              sql.includes("WITH removed AS") &&
              (row.agent_grant_id !== params?.[3] ||
                (row.readiness === "removed" &&
                  row.removed_at !== params?.[2] &&
                  !(row.removed_at === null && row.is_default)))
            )
              continue;
            row.readiness = "removed";
            row.is_default = false;
            row.removed_at = sql.includes("COALESCE(removed_at") ? (row.removed_at ?? params?.[2]) : params?.[2];
            row.updated_at = params?.[2];
            removed.push({ instrument_id: row.instrument_id });
          }
        }
        return { rows: sql.includes("WITH removed AS") ? removed : [] };
      }

      if (sql.includes("INSERT INTO payments_saved_checkout_instrument_audit")) {
        return { rows: [] };
      }

      if (sql.includes("FROM payments_saved_checkout_instruments")) {
        if (sql.includes("WHERE provider = $1")) {
          return {
            rows: savedCheckoutInstrumentRows.filter(
              (row) => row.provider === params?.[0] && row.provider_reference === params?.[1],
            ),
          };
        }
        const accountRows = savedCheckoutInstrumentRows.filter((row) => row.account_id === params?.[0]);
        if (sql.includes("agent_grant_id = $2")) {
          if (sql.includes("LIMIT 500"))
            return {
              rows: accountRows
                .filter(
                  (row) =>
                    row.agent_grant_id === params?.[1] &&
                    (row.readiness !== "removed" ||
                      row.removed_at === params?.[2] ||
                      (row.removed_at === null && row.is_default)) &&
                    String(row.instrument_id) > String(params?.[3]),
                )
                .sort((a, b) => String(a.instrument_id).localeCompare(String(b.instrument_id)))
                .slice(0, 500),
            };
          return {
            rows: accountRows.filter((row) => row.agent_grant_id === params?.[1] && row.readiness !== "removed"),
          };
        }
        if (sql.includes("instrument_id = $2")) {
          return { rows: accountRows.filter((row) => row.instrument_id === params?.[1]) };
        }
        return { rows: sortSavedCheckoutInstrumentRows(accountRows) };
      }

      if (sql.includes("JOIN payments_account_risk_sources")) {
        return accountRiskRead(
          params,
          accountRiskRows.find((row) => row.account_id === params?.[0]),
        );
      }

      if (sql.includes("INSERT INTO payments_payment_creation_reservations")) {
        const sourceKey = sourceReservationKey(params?.[4], params?.[5]);
        const orderKey = orderReservationKey(params?.[1], params?.[2]);
        if (
          (sourceKey && reservations.has(`source:${sourceKey}`)) ||
          (orderKey && reservations.has(`order:${orderKey}`))
        ) {
          return { rows: [] };
        }
        const row = reservationRow(
          params?.[0],
          params?.[1],
          params?.[2],
          params?.[3],
          params?.[4],
          params?.[5],
          params?.[6],
        );
        reservations.set(`id:${params?.[0]}`, row);
        if (sourceKey) {
          reservations.set(`source:${sourceKey}`, row);
        }
        if (orderKey) {
          reservations.set(`order:${orderKey}`, row);
        }
        return { rows: [row] };
      }

      if (sql.includes("FROM payments_payment_creation_reservations") && sql.includes("source_context = $1")) {
        const sourceKey = sourceReservationKey(params?.[0], params?.[1]);
        const row = sourceKey && reservations.get(`source:${sourceKey}`);
        return {
          rows:
            row && (row.status === "active" || (params?.[2] && creations.has(`payment:${row.payment_id}:create`)))
              ? [row]
              : [],
        };
      }

      if (sql.includes("FROM payments_payment_creation_reservations") && sql.includes("buyer_account_id = $1")) {
        const orderKey = orderReservationKey(params?.[0], params?.[1]);
        return { rows: orderKey ? [reservations.get(`order:${orderKey}`)].filter(Boolean) : [] };
      }

      if (sql.includes("UPDATE payments_payment_creation_reservations")) {
        const row = reservations.get(`id:${params?.[0]}`);
        if (sql.includes("SET hold_intent_at")) {
          if (!row || row.status !== "active") return { rows: [] };
          row.hold_intent_at = params?.[1];
          return { rows: [row] };
        }
        if (sql.includes("SET release_pending")) return { rows: [] };
        if (sql.includes("SET status = 'active'")) {
          const orderKey = row && orderReservationKey(row.buyer_account_id, row.order_set_key);
          if (row?.status === "failed" && orderKey && !reservations.has(`order:${orderKey}`)) {
            row.status = "active";
            reservations.set(`order:${orderKey}`, row);
          }
          return { rows: [] };
        }
        if (row) row.status = params?.[1] === "released" ? "released" : "failed";
        for (const [key, reservation] of reservations) {
          if (reservation.payment_id === params?.[0] && key.startsWith("order:")) reservations.delete(key);
        }
        return {
          rows:
            row && sql.includes("RETURNING release_pending") ? [{ release_pending: Boolean(row.hold_intent_at) }] : [],
        };
      }

      if (sql.includes("FROM payments_payment_creation_reservations") && sql.includes("FOR UPDATE")) {
        return { rows: [reservations.get(`id:${params?.[0]}`)].filter(Boolean) };
      }

      if (sql.includes("FROM payments_order_inputs")) {
        expect(params).toEqual(["acc_buyer", options.orderIds ?? ["ord_1"]]);
        return {
          rows: (options.orderIds ?? ["ord_1"]).map((order_id) => ({
            order_id,
            buyer_account_id: "acc_buyer",
            buyer_email: "buyer@example.com",
            seller_account_id: "acc_seller",
            sales_tax_amount: "1.57",
            total_amount: "24.99",
            marketplace_sales_fee_amount: "1.00",
            marketplace_checkout_fee_amount: "0.50",
            seller_net_amount: "23.49",
            seller_item_net_amount: "23.49",
            shipping_allowance_amount: "1.00",
            shipping_overage_amount: "3.99",
            seller_shipping_payout_amount: "1.00",
            seller_payout_amount: "24.49",
            shipping_allowance_percentage_bps: 500,
            terms_schedule_id: null,
            terms_agreement_id: null,
            terms_resolved_at: "2026-04-29T00:00:00.000Z",
            status: "pending-payment",
            ...options.orderInputOverrides,
          })),
        };
      }

      return { rows: [] };
    }),
    readSavedCheckoutInstruments: () => sortSavedCheckoutInstrumentRows(savedCheckoutInstrumentRows),
  };
}

function createReconciliationDb(options: {
  paymentsNeedingReconciliation?: () => readonly Record<string, unknown>[];
  providerOperationsNeedingReconciliation?: () => readonly Record<string, unknown>[];
  parkedRefundOperations?: () => readonly Record<string, unknown>[];
  unconfirmedRefundOperations?: () => readonly Record<string, unknown>[];
  paymentById?: (paymentId: string) => Record<string, unknown> | null;
  activePaymentIdsForOrder?: () => readonly string[] | Promise<readonly string[]>;
  otherReservations?: () => readonly Record<string, unknown>[];
  orderIds?: readonly string[];
}) {
  const reconciliationSummaries: unknown[] = [];
  const succeededProviderOperations: readonly unknown[][] = [];
  const failedProviderOperations: readonly unknown[][] = [];
  const providerIdempotencyKeys: readonly unknown[][] = [];
  const webhookEvents: unknown[][] = [];
  let pendingWebhook: unknown[] | null = null;
  const processedWebhookEventIds = new Set<string>();
  const orderInputDb = createOrderInputDb({ orderIds: options.orderIds });
  const webhookOperationQuery = createWebhookOperationJournal();

  const db = {
    query: vi.fn(async (sql: string, params?: readonly unknown[]) => {
      const effect = webhookOperationQuery(sql, params);
      if (effect) return effect;
      if (sql.includes("FROM payments_saved_checkout_instruments")) {
        return { rows: [] };
      }

      if (sql.includes("JOIN payments_account_risk_sources")) {
        return accountRiskRead(params);
      }

      if (sql.includes("order_ids ? $1")) {
        expect(params?.slice(0, 2)).toEqual([expect.toBeOneOf([...(options.orderIds ?? ["ord_1"])]), "acc_buyer"]);
        const paymentIds = (await options.activePaymentIdsForOrder?.()) ?? [];
        return { rows: paymentIds.map((payment_id) => ({ payment_id })) };
      }

      if (sql.includes("SELECT other.payment_id")) {
        return { rows: [...(options.otherReservations?.() ?? [])] };
      }

      if (
        sql.includes("payments_payment_creation_reservations") ||
        sql.includes("'payment-creation'") ||
        (sql.includes("INSERT INTO payments_provider_operations") && params?.[7] === "record-before-send") ||
        sql.includes("SET inline_dispatched_at") ||
        sql.includes("RETURNING creation_failures")
      ) {
        return orderInputDb.query(sql, params);
      }

      if (sql.includes("FROM payments_order_inputs")) {
        return orderInputDb.query(sql, params);
      }

      if (sql.includes("FROM payments_provider_webhook_events")) {
        const providerEventId = String(params?.[0] ?? "");
        return {
          rows: processedWebhookEventIds.has(providerEventId) ? [{ provider_event_id: providerEventId }] : [],
          rowCount: processedWebhookEventIds.has(providerEventId) ? 1 : 0,
        };
      }

      if (sql.includes("INSERT INTO payments_provider_webhook_events")) {
        if (processedWebhookEventIds.has(String(params?.[0]))) return { rows: [], rowCount: 0 };
        pendingWebhook = [...(params ?? [])];
        return { rows: [], rowCount: 1 };
      }

      if (sql === "COMMIT" && pendingWebhook) {
        webhookEvents.push(pendingWebhook);
        processedWebhookEventIds.add(String(pendingWebhook[0]));
        pendingWebhook = null;
      }
      if (sql === "ROLLBACK") pendingWebhook = null;

      if (sql.includes("UPDATE payments_work_claims")) {
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes("JOIN payments_refund_pages refund")) {
        return { rows: [...(options.unconfirmedRefundOperations?.() ?? [])] };
      }

      if (sql.includes("FROM payments_provider_operations") && sql.includes("WHERE status = 'failed'")) {
        return { rows: [...(options.parkedRefundOperations?.() ?? [])] };
      }

      if (sql.includes("payment-provider-operation-reconciliation")) {
        return { rows: [...(options.providerOperationsNeedingReconciliation?.() ?? [])] };
      }

      if (sql.includes("FROM payments_provider_operations") && sql.includes("WHERE status = 'pending'")) {
        return { rows: [...(options.providerOperationsNeedingReconciliation?.() ?? [])] };
      }

      if (sql.includes("payment-reconciliation")) {
        return { rows: [...(options.paymentsNeedingReconciliation?.() ?? [])] };
      }

      if (sql.includes("FROM payments_payment_pages") && sql.includes("status = 'pending-confirmation'")) {
        return { rows: [...(options.paymentsNeedingReconciliation?.() ?? [])] };
      }

      if (sql.includes("WHERE payment_id = $1") && params?.[0]) {
        const payment = options.paymentById?.(String(params[0])) ?? null;
        return { rows: payment ? [payment] : [] };
      }

      if (sql.includes("INSERT INTO payments_reconciliation_runs")) {
        reconciliationSummaries.push(JSON.parse(String(params?.[5] ?? "{}")));
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("UPDATE payments_provider_operations") && sql.includes("status = 'succeeded'")) {
        (succeededProviderOperations as unknown[][]).push([...(params ?? [])]);
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("UPDATE payments_provider_operations") && sql.includes("status = 'failed'")) {
        (failedProviderOperations as unknown[][]).push([...(params ?? [])]);
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("INSERT INTO payments_provider_idempotency_keys")) {
        (providerIdempotencyKeys as unknown[][]).push([...(params ?? [])]);
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("INSERT INTO payments_provider_operations")) {
        return { rows: [], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    }),
  };

  return {
    db,
    reconciliationSummaries,
    succeededProviderOperations,
    failedProviderOperations,
    providerIdempotencyKeys,
    webhookEvents,
  };
}

const context = {
  tenantId: "tnt_identity" as never,
  audit: {
    performedByUserId: "usr_1" as never,
    forAccountId: "acc_buyer" as never,
  },
};

const attachedCreationEvents = [
  "payments.payment.creation-recorded.v1",
  "payments.payment.provider-session-attached.v1",
  "payments.payment-created",
];

describe("payment runtime", () => {
  it.each(["commit", "savepoint rollback", "commit failure"])(
    "runs webhook settlement only after a successful commit and release: %s",
    async (outcome) => {
      const steps: string[] = [];
      const query: PgTransactionalPool["query"] = async (sql: string) => {
        if (sql === "COMMIT") {
          if (outcome === "commit failure") throw new Error("synthetic commit failure");
          steps.push("commit");
        }
        return { rows: [], rowCount: 1 };
      };
      const pool: PgTransactionalPool = {
        query,
        connect: async () => ({ query, release: () => steps.push("release") }),
      };
      const run = createPaymentWebhookRunner(pool, createPostgresEventStore({ pool }));
      const result = run(
        {
          tableName: "payments_provider_webhook_events",
          providerName: "stripe",
          providerEventId: "evt_synthetic",
          eventKind: "payment-refunded",
        },
        async ({ afterCommit }) => {
          afterCommit(async () => {
            steps.push("settle");
          });
          if (outcome === "savepoint rollback")
            throw new PaymentWebhookInvariant("RecordPaymentCapture:validation_failed");
          return { received: true, ignored: false };
        },
      );
      if (outcome === "commit failure") await expect(result).rejects.toThrow("synthetic commit failure");
      else await result;
      expect(steps).toEqual(
        outcome === "commit"
          ? ["commit", "release", "settle"]
          : outcome === "savepoint rollback"
            ? ["commit", "release"]
            : ["release"],
      );
    },
  );

  it.each([
    { name: "checkout PaymentIntent", internalId: "metadata", target: true, ignored: false },
    { name: "reference-only checkout PaymentIntent", internalId: null, target: true, ignored: false },
    { name: "unrelated PaymentIntent", internalId: null, target: false, ignored: true },
  ])("handles a succeeded $name with one Payments database backend", async ({ internalId, target, ignored }) => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    let paymentRow: Record<string, unknown> | undefined;
    const { db, webhookEvents } = createReconciliationDb({
      paymentById: (id) => (paymentRow?.payment_id === id ? paymentRow : null),
    });
    const clientQuery = vi.fn(async (sql: string, params?: readonly unknown[]) => {
      if (
        paymentRow &&
        sql.includes("AND processor_payment_reference = $2") &&
        paymentRow.processor_payment_reference === params?.[1]
      ) {
        return { rows: [paymentRow] };
      }
      return db.query(sql, params);
    });
    let checkedOut = false;
    const pool: PgTransactionalPool = {
      query: (async (sql: string, params?: readonly unknown[]) => {
        if (checkedOut) throw Object.assign(new Error("synthetic idle-in-transaction termination"), { code: "25P03" });
        return db.query(sql, params);
      }) as PgTransactionalPool["query"],
      connect: async () => {
        expect(checkedOut).toBe(false);
        checkedOut = true;
        return {
          query: clientQuery as PgTransactionalPool["query"],
          release: () => {
            checkedOut = false;
          },
        };
      },
    };
    const signals: ProviderWebhookTelemetryEvent[] = [];
    const runtime = createPaymentRuntime(
      {
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: pool,
        processorGateway,
        walletFunding: createWalletFundingRuntime({ pool, eventStore, processorGateway }),
        webhookTelemetry: { record: (signal) => signals.push(signal) },
      },
      pool,
    );
    if (target) {
      const status = await runtime.getCheckoutStatus({
        buyerUserId: "usr_1",
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "card",
      });
      paymentRow = await runtime.createAccountPayment(
        {
          accountId: "acc_buyer" as never,
          orderIds: ["ord_1" as never],
          paymentMethodCategory: "card",
          isGuestCheckout: true,
          sourceContext: "checkout",
          sourceReferenceId: "chk_synthetic",
          confirmationTokenId: "ctoken_synthetic",
          marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
        },
        context,
      );
    }
    processorGateway.parseWebhook.mockResolvedValue({
      eventId: "evt_synthetic_succeeded",
      kind: "payment-captured",
      processorName: "stripe",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: paymentRow?.processor_payment_reference ?? "pi_synthetic_unrelated",
      internalPaymentId: internalId ? paymentRow?.payment_id : null,
      processorStatus: "succeeded",
      failureCode: null,
      failureMessage: null,
      occurredAt: "2026-04-29T00:10:00.000Z",
    } as never);
    const app = createPaymentProcessorWebhookRoutes(runtime);
    const deliver = () =>
      app.request("/webhooks", { method: "POST", body: "{}", headers: { "Stripe-Signature": "sig" } });
    const response = await deliver();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      received: true,
      ignored,
      ...(ignored ? { failure_class: "unknown-event" } : {}),
    });
    const duplicate = await deliver();
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({
      received: true,
      ignored: true,
      failure_class: "inbox-conflict",
    });
    expect(clientQuery.mock.calls.some(([sql]) => sql.includes("FROM payments_wallet_funding_pages"))).toBe(true);
    expect(webhookEvents).toHaveLength(1);
    expect(readAllEvents().map((item) => item.eventType)).toEqual(
      target ? [...attachedCreationEvents, "payments.payment-captured"] : [],
    );
    expect(signals[0]).toMatchObject({ statusCode: 200, outcome: ignored ? "ignored" : "processed" });
  });

  it.each([
    { code: "25P03", causeCode: "postgres_idle_transaction_timeout" },
    { code: "57P05", causeCode: "Error" },
    { code: "SYNTHETIC_UNSAFE_CODE", causeCode: "Error" },
  ])("logs only the allowlisted handler cause $causeCode", async ({ code, causeCode }) => {
    const processorGateway = createProcessorGateway();
    const signals: ProviderWebhookTelemetryEvent[] = [];
    const error = Object.assign(new Error("SYNTHETIC_UNSAFE_MESSAGE"), { name: "SYNTHETIC_UNSAFE_NAME", code });
    const db = {
      query: vi.fn(async () => {
        throw error;
      }),
    };
    processorGateway.parseWebhook.mockResolvedValue({
      eventId: "evt_synthetic_failure",
      kind: "payment-captured",
      processorName: "stripe",
      processorPaymentReference: "pi_synthetic_failure",
    } as never);
    const runtime = createPaymentRuntime({
      eventStore: createUnusedEventStore(),
      checkpointStore: createCheckpointStore(),
      db,
      processorGateway,
      webhookTelemetry: { record: (signal) => signals.push(signal) },
    });
    const response = await createPaymentProcessorWebhookRoutes(runtime).request("/webhooks", {
      method: "POST",
      body: "{}",
    });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toMatchObject({ error: { failure_class: "handler-failure", retryable: true } });
    expect(signals).toMatchObject([{ failureClass: "handler-failure", eventKind: "payment-captured", causeCode }]);
    expect(JSON.stringify({ body, signals })).not.toContain("SYNTHETIC_UNSAFE");
  });

  it("invariant violations are acknowledged as ignored", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const { db, webhookEvents } = createReconciliationDb({ paymentById: () => existingPaymentRow() });
    const gateway = createProcessorGateway();
    gateway.parseWebhook.mockResolvedValue({
      eventId: "evt_invariant",
      kind: "payment-failed",
      processorName: "stripe",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: "pi_existing",
      internalPaymentId: "pay_existing",
      processorStatus: "failed",
      failureCode: null,
      failureMessage: "SECRET_SYNTHETIC",
      occurredAt: "2026-09-29T00:00:00.000Z",
    } as never);
    const signals: ProviderWebhookTelemetryEvent[] = [];
    const runtime = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway: gateway,
      webhookTelemetry: {
        record: (signal) => {
          signals.push(signal);
        },
      },
    });
    // Empty authoritative history rejects the command inside decidePayment, not in read/decode.
    expect(await runtime.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).toEqual({
      received: true,
      ignored: true,
      failure_class: "handler-failure",
    });
    expect(signals).toEqual([
      expect.objectContaining({
        failureClass: "handler-failure",
        outcome: "ignored",
        statusCode: 200,
        retryable: false,
        invariantCode: "RecordPaymentFailure:validation_failed",
      }),
    ]);
    await runtime.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context);
    expect(signals.filter((signal) => signal.invariantCode)).toHaveLength(1);
    expect(webhookEvents).toHaveLength(1);
    expect(readAllEvents()).toEqual([]);
    expect(JSON.stringify(signals)).not.toContain("SECRET_SYNTHETIC");
  });

  it("signature failures stay retryable without claiming an inbox row", async () => {
    const gateway = createProcessorGateway();
    gateway.parseWebhook.mockRejectedValueOnce(new ProviderWebhookError("signature-invalid", "Invalid signature."));
    const db = { query: vi.fn(async () => ({ rows: [], rowCount: 1 })) };
    const runtime = createPaymentRuntime({
      eventStore: createUnusedEventStore(),
      checkpointStore: createCheckpointStore(),
      db,
      processorGateway: gateway,
    });
    await expect(runtime.processWebhook({ rawBody: "{}", signatureHeader: "wrong" }, context)).rejects.toMatchObject({
      failureClass: "signature-invalid",
      retryable: true,
    });
    expect(db.query).not.toHaveBeenCalled();
    gateway.parseWebhook.mockResolvedValueOnce({
      eventId: "evt_corrected",
      kind: "shared-payment-token-used",
      processorName: "stripe",
      processorPaymentReference: "pi_corrected",
    } as never);
    expect(await runtime.processWebhook({ rawBody: "{}", signatureHeader: "corrected" }, context)).toEqual({
      received: true,
      ignored: true,
    });
    expect(db.query).toHaveBeenCalled();
  });

  it("classification ignores message text and telemetry failures cannot alter acknowledgements", async () => {
    const gateway = createProcessorGateway();
    gateway.parseWebhook.mockRejectedValueOnce(new Error("signature webhook secret SECRET_SYNTHETIC"));
    const runtime = createPaymentRuntime({
      eventStore: createUnusedEventStore(),
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [], rowCount: 1 })) },
      processorGateway: gateway,
      webhookTelemetry: {
        record: () => {
          throw new Error("telemetry unavailable");
        },
      },
    });
    await expect(runtime.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).rejects.toMatchObject({
      failureClass: "handler-failure",
      retryable: true,
      message: "Provider webhook handler failed.",
    });
    gateway.parseWebhook.mockResolvedValueOnce({
      eventId: "evt_telemetry",
      kind: "shared-payment-token-used",
      processorName: "stripe",
      processorPaymentReference: "pi_telemetry",
    } as never);
    expect(await runtime.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).toEqual({
      received: true,
      ignored: true,
    });
  });

  it("turns a duplicate command with a stale expected version into a typed conflict", async () => {
    const { eventStore } = createInMemoryEventStore();
    const input = {
      streamId: "payments.payment-conflict",
      expectedVersion: "no_stream" as const,
      context,
      events: [{ eventType: "payments.payment-created", payload: {} }],
    };

    await eventStore.appendToStream(input);
    await expect(eventStore.appendToStream(input)).rejects.toMatchObject({
      code: "concurrency_conflict",
      details: { currentVersion: 1 },
    });
  });

  it("returns account order overlays from Payments order inputs", async () => {
    const services = createPaymentRuntime({
      eventStore: createUnusedEventStore(),
      checkpointStore: createCheckpointStore(),
      db: createOrderInputDb() as never,
      processorGateway: createProcessorGateway(),
    });

    const orders = await services.listAccountOrderInputs({
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
    });

    expect(orders).toEqual([
      expect.objectContaining({
        order_id: "ord_1",
        buyer_email: "buyer@example.com",
        sales_tax_amount: "1.57",
        total_amount: "24.99",
        seller_payout_amount: "24.49",
      }),
    ]);
  });

  it.each(["payment-refunded", "payment-captured"])(
    "keeps a %s webhook retryable when its owned target is not ready",
    async (kind) => {
      const processorGateway = createProcessorGateway();
      processorGateway.parseWebhook.mockResolvedValue({
        eventId: "evt_refund_before_payment",
        processorName: "stripe",
        kind,
        processorPaymentKind: "payment-intent",
        processorPaymentReference: "pi_missing",
        internalPaymentId: kind === "payment-captured" ? "pay_missing" : null,
        processorRefundReference: "re_missing",
        processorStatus: "succeeded",
        amount: "12.50",
        occurredAt: "2026-04-29T00:10:00.000Z",
      } as never);
      const db = {
        query: vi.fn(async (sql: string) => {
          if (sql.includes("FROM payments_provider_webhook_events")) {
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes("FROM payments_payment_pages")) {
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes("INSERT INTO payments_provider_webhook_events")) {
            return { rows: [], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        }),
      };
      const services = createPaymentRuntime({
        eventStore: createUnusedEventStore(),
        checkpointStore: createCheckpointStore(),
        db: db as never,
        processorGateway,
      });

      await expect(services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).rejects.toThrow(
        "Provider webhook handler failed.",
      );
      expect(db.query.mock.calls.some(([sql]) => String(sql) === "ROLLBACK")).toBe(true);
    },
  );

  it("records Shared Payment Token provider events as acknowledged ignored inbox rows", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const { db, webhookEvents } = createReconciliationDb({});
    processorGateway.parseWebhook.mockResolvedValue({
      eventId: "evt_spt_used",
      processorName: "stripe",
      kind: "shared-payment-token-used",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: "pi_agentic",
      providerObjectReference: "spt_123",
      internalPaymentId: "pay_agentic",
      processorStatus: "used",
      failureCode: null,
      failureMessage: null,
      occurredAt: "2026-04-29T00:10:00.000Z",
    } as never);
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });

    await expect(services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).resolves.toEqual({
      received: true,
      ignored: true,
    });
    await expect(services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).resolves.toEqual({
      received: true,
      ignored: true,
      failure_class: "inbox-conflict",
    });

    expect(webhookEvents).toHaveLength(1);
    expect(webhookEvents[0]).toEqual([
      "evt_spt_used",
      "stripe",
      "shared-payment-token-used",
      "spt_123",
      expect.any(String),
    ]);
    expect(readAllEvents()).toEqual([]);
  });

  /**
   * With `balance`, the payment applies that much wallet balance and the request is for the whole
   * payment, naming that balance as its wallet part.
   */
  async function refundWebhookFixture(reserve: boolean, balance?: string, orderIds = ["ord_1" as OrderId]) {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const { db } = createReconciliationDb({ orderIds });
    const parseWebhook = vi.fn<PaymentProcessorGateway["parseWebhook"]>();
    const writes = (table: string) =>
      db.query.mock.calls
        .filter(([sql]) => String(sql).includes(`UPDATE ${table}`))
        .map(([sql, values]) => [String(sql), values] as const);
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway: {
        ...createProcessorGateway(),
        parseWebhook,
        retrieveCheckoutSessionPaymentIntentReference: async (session) =>
          session === `cs_${payment.payment_id}` ? "pi_linked" : null,
      },
      ...(balance
        ? {
            balanceCreditResolver: {
              resolveBalanceCredit: async ({ orderTotalAmount }) => ({
                requestedAmount: balance,
                appliedAmount: balance,
                remainingExternalAmount: money.centsToMoneyAmount(
                  money.moneyToCents(orderTotalAmount) - money.moneyToCents(balance),
                ),
                blockedReason: null,
              }),
            },
          }
        : {}),
    });
    const input = {
      accountId: "acc_buyer" as AccountId,
      orderIds,
      paymentMethodCategory: "card" as const,
      ...(balance ? { requestedBalanceCreditAmount: balance } : {}),
    };
    const quote = await services.getCheckoutStatus({ ...input, buyerUserId: "usr_1" });
    const payment = await services.createAccountPayment(
      {
        ...input,
        currencyCode: "usd",
        marketplaceCheckoutFeeQuoteFingerprint: quote.marketplace_checkout_fee.quote_fingerprint,
      },
      context,
    );
    const streamId = `payments.payment-${payment.payment_id}`;
    const at = "2026-07-06T12:00:00.000Z";
    await services.commandHandler({
      streamId,
      command: { type: "RecordPaymentCapture", processorStatus: "succeeded", capturedAt: at },
      context,
    });
    const refundId = "rfd_synthetic_webhook" as RefundId;
    const request = { refundId, orderIds: input.orderIds, amount: balance ? payment.amount : "3.00", requestedAt: at };
    if (reserve) {
      if (balance) {
        // A request that names its wallet part, as a later release records it.
        await eventStore.appendToStream({
          streamId,
          expectedVersion: (await paymentAggregate(eventStore).repository.load(streamId)).version,
          events: [
            {
              eventType: "payments.payment-refund-requested",
              payload: { paymentId: payment.payment_id, ...request, balanceCreditRefundAmount: balance },
            },
          ],
          context,
        } as never);
      } else {
        await services.commandHandler({ streamId, command: { type: "RequestPaymentRefund", ...request }, context });
      }
      await refundAggregate(eventStore).commandHandler({
        streamId: `payments.refund-${refundId}`,
        command: {
          type: "RequestRefund",
          ...request,
          paymentId: payment.payment_id as PaymentId,
          currencyCode: "usd",
          reason: "Synthetic refund",
          processorName: "stripe",
        },
        context,
      });
    }
    let sequence = 0;
    return {
      writes,
      /** The reconciliation records left for a refund the processor accepted and then failed. */
      processorFailureRuns: () =>
        db.query.mock.calls.filter(
          ([sql, values]) =>
            String(sql).includes("INSERT INTO payments_reconciliation_runs") &&
            values?.[1] === "refund-processor-failure",
        ),
      // The provider operation of a refund, as distinct from the one that created the payment.
      refundOperationWrites: () =>
        writes("payments_provider_operations").filter(([, values]) =>
          String(values?.[0]).startsWith("payments:refund:"),
        ),
      deliver: (overrides: Partial<PaymentProcessorWebhookEvent> = {}) => {
        parseWebhook.mockResolvedValueOnce({
          eventId: `evt_refund_${++sequence}`,
          kind: "payment-refunded",
          processorName: "stripe",
          processorPaymentKind: "payment-intent",
          processorPaymentReference: "pi_linked",
          processorRefundReference: "re_synthetic_webhook",
          internalPaymentId: payment.payment_id as PaymentId,
          refundId: reserve ? refundId : null,
          orderIds: request.orderIds,
          amount: request.amount,
          currencyCode: "usd",
          processorStatus: "succeeded",
          occurredAt: at,
          failureCode: null,
          failureMessage: null,
          ...overrides,
        });
        return services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context);
      },
      state: async () => (await paymentAggregate(eventStore).repository.load(streamId)).state,
      refundState: async () => (await refundAggregate(eventStore).repository.load(`payments.refund-${refundId}`)).state,
      facts: () =>
        readAllEvents()
          .map(({ eventType }) => eventType)
          .filter((type) => type === "payments.refund-issued" || type === "payments.payment-refunded"),
    };
  }

  it("only applies a successful linked refund without an internal ID once across distinct deliveries", async () => {
    const { deliver, state, facts } = await refundWebhookFixture(false);
    for (const processorStatus of ["pending", "failed", "unknown"]) {
      await deliver({ processorStatus });
      expect((await state()).refundedAmount).toBe("0.00");
    }
    await deliver({ processorPaymentReference: "pi_unrelated" });
    await deliver({ currencyCode: null });
    expect(facts()).toEqual([]);
    await deliver();
    await deliver();
    expect((await state()).refundedAmount).toBe("3.00");
    expect(facts()).toEqual(["payments.payment-refunded"]);
  });

  it.each(["3.00", "7.00"])(
    "retries the same refund event after a conflicting cumulative total of %s",
    async (refundedAmount) => {
      const { deliver, state, refundState, facts } = await refundWebhookFixture(true);
      await deliver({ refundId: null, processorRefundReference: "re_earlier", refundedAmount: "3.00" });
      const eventId = "evt_refund_retry";
      await expect(deliver({ eventId, refundedAmount })).rejects.toMatchObject({
        failureClass: "handler-failure",
        retryable: true,
      });
      expect(await refundState()).toMatchObject({ status: "requested" });
      expect(await state()).toMatchObject({ refundedAmount: "3.00", refundRequests: [{ amount: "3.00" }] });
      expect(facts()).toEqual(["payments.payment-refunded"]);

      await expect(deliver({ eventId, refundedAmount: "6.00" })).resolves.toMatchObject({ ignored: false });
      await expect(deliver({ eventId, refundedAmount: "6.00" })).resolves.toMatchObject({
        failure_class: "inbox-conflict",
      });
      await expect(deliver({ refundedAmount: "6.00" })).resolves.toMatchObject({ ignored: true });
      expect(await refundState()).toMatchObject({ status: "issued" });
      expect(await state()).toMatchObject({ refundedAmount: "6.00", refundRequests: [] });
      expect(facts()).toEqual(["payments.payment-refunded", "payments.refund-issued", "payments.payment-refunded"]);
    },
  );

  it.each([
    ["pending", { processorStatus: "pending" }],
    ["wrong amount", { amount: "2.00" }],
    ["unsupported currency", { currencyCode: null }],
    ["wrong orders", { orderIds: ["ord_other" as OrderId] }],
  ] as const)("preserves both refund streams on %s until matching success", async (_, overrides) => {
    const { deliver, state, facts } = await refundWebhookFixture(true);
    await expect(deliver(overrides)).resolves.toMatchObject({ ignored: true });
    expect(facts()).toEqual([]);
    expect(await state()).toMatchObject({ refundedAmount: "0.00", refundRequests: [{ amount: "3.00" }] });
    await deliver();
    await deliver();
    expect(await state()).toMatchObject({ refundedAmount: "3.00", refundRequests: [] });
    expect(facts()).toEqual(["payments.refund-issued", "payments.payment-refunded"]);
  });

  it("takes the orders of a refund from its request when the processor could hold only the first of them", async () => {
    const orderIds = ["ord_1", "ord_2", "ord_3"] as OrderId[];
    const { deliver, state, refundState, facts } = await refundWebhookFixture(true, undefined, orderIds);
    const cut = { orderIds: orderIds.slice(0, 2), orderIdsTruncated: true };

    await expect(deliver({ orderIds: cut.orderIds })).resolves.toMatchObject({ ignored: true });
    await expect(deliver({ ...cut, orderIds: orderIds.slice(1) })).resolves.toMatchObject({ ignored: true });
    await expect(deliver({ ...cut, refundId: null })).resolves.toMatchObject({ ignored: true });
    expect(facts()).toEqual([]);

    await expect(deliver(cut)).resolves.toMatchObject({ ignored: false });
    expect(await refundState()).toMatchObject({ status: "issued", orderIds });
    const refunded = await state();
    expect(refunded).toMatchObject({ refundedAmount: "3.00", refundRequests: [] });
    expect(refunded.issuedRefunds).toMatchObject([{ orderIds }]);
    expect(facts()).toEqual(["payments.refund-issued", "payments.payment-refunded"]);
  });

  it("completes a refund of a payment that used wallet balance from the processor's own share", async () => {
    const { deliver, state, refundState, facts } = await refundWebhookFixture(true, "10.00");
    const { amount } = await state();
    const processorShare = money.centsToMoneyAmount(money.moneyToCents(amount!) - 1000n);
    expect(await state()).toMatchObject({
      balanceCreditAmount: "10.00",
      processorAmount: processorShare,
      refundRequests: [{ amount, balanceCreditRefundAmount: "10.00" }],
    });
    // An amount that is neither the whole request nor the processor's share is not this refund.
    await expect(deliver({ amount: "1.00" })).resolves.toMatchObject({ ignored: true });
    expect(facts()).toEqual([]);

    await deliver({ amount: processorShare, refundedAmount: processorShare });
    await deliver({ amount: processorShare, refundedAmount: processorShare });

    expect(await refundState()).toMatchObject({ status: "issued", amount });
    expect(await state()).toMatchObject({
      status: "refunded",
      refundedAmount: amount,
      balanceCreditRefundedAmount: "10.00",
      refundRequests: [],
    });
    expect(facts()).toEqual(["payments.refund-issued", "payments.payment-refunded"]);
  });

  it("counts only the processor's own refunds against its cumulative total", async () => {
    const { deliver, state } = await refundWebhookFixture(false, "10.00");
    await deliver({ amount: "2.00", refundedAmount: "2.00" });
    await deliver({ processorRefundReference: "re_second", amount: "3.00", refundedAmount: "5.00" });
    expect(await state()).toMatchObject({ refundedAmount: "5.00", balanceCreditRefundedAmount: "0.00" });
  });

  it("records a requested refund the processor reports as failed, keeps its hold and still takes a matching success", async () => {
    const { deliver, state, refundState, facts, processorFailureRuns } = await refundWebhookFixture(true);
    const failed = { processorStatus: "failed", failureCode: "declined" } as const;

    await expect(deliver(failed)).resolves.toMatchObject({ ignored: false });

    expect(await refundState()).toMatchObject({ status: "failed", failureCode: "declined", amount: "3.00" });
    expect(facts()).toEqual([]);
    expect(await state()).toMatchObject({ refundedAmount: "0.00", refundRequests: [{ amount: "3.00" }] });
    // It is put in front of an operator once, however often the processor reports it.
    await expect(deliver(failed)).resolves.toMatchObject({ ignored: true });
    expect(processorFailureRuns()).toHaveLength(1);

    await deliver();
    await deliver();
    expect(await state()).toMatchObject({ refundedAmount: "3.00", refundRequests: [] });
    expect(facts()).toEqual(["payments.refund-issued", "payments.payment-refunded"]);
  });

  it("closes the effect and the provider operation waiting on a refund when the processor reports it", async () => {
    const { deliver, refundState, writes, refundOperationWrites } = await refundWebhookFixture(true);
    const refundId = "rfd_synthetic_webhook";

    await expect(deliver()).resolves.toMatchObject({ ignored: false });

    expect(await refundState()).toMatchObject({ status: "issued" });
    // Whether it was still being submitted or had been parked, nothing is left waiting on it.
    for (const table of ["payments_order_cancellation_refund_effects", "payments_support_refund_effects"]) {
      const effects = writes(table);
      expect(effects).toHaveLength(1);
      expect(effects[0]![0]).toContain("status = 'refund-requested'");
      expect(effects[0]![0]).toContain("AND status IN ('processing', 'manual-review')");
      expect(effects[0]![1]?.slice(0, 3)).toEqual(["ord_1", refundId, "3.00"]);
    }
    const operations = refundOperationWrites();
    expect(operations).toHaveLength(1);
    expect(operations[0]![0]).toContain("SET status = 'succeeded'");
    expect(operations[0]![0]).toContain("AND operation_kind = 'refund-effect'");
    expect(operations[0]![0]).toContain("AND status IN ('pending', 'failed')");
    expect(operations[0]![1]?.slice(0, 2)).toEqual([`payments:refund:${refundId}`, "re_synthetic_webhook"]);
  });

  it("writes nothing for a reported refund that is not applied", async () => {
    const { deliver, writes, refundOperationWrites } = await refundWebhookFixture(true);

    await expect(deliver({ amount: "2.00" })).resolves.toMatchObject({ ignored: true });

    expect(writes("payments_support_refund_effects")).toEqual([]);
    expect(refundOperationWrites()).toEqual([]);
  });

  it("asks for redelivery of a refund whose request is not recorded yet", async () => {
    const { deliver, state, facts } = await refundWebhookFixture(false);
    const refundId = "rfd_synthetic_webhook" as RefundId;

    await expect(deliver({ refundId })).rejects.toMatchObject({ failureClass: "handler-failure", retryable: true });

    expect(facts()).toEqual([]);
    expect((await state()).refundedAmount).toBe("0.00");
  });

  it("commits the early fraud refund reservation before submitting and ignores redelivery", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const paymentsById = new Map<string, Record<string, unknown>>();
    const { db, webhookEvents } = createReconciliationDb({
      paymentById: (paymentId) => paymentsById.get(paymentId) ?? null,
    });
    let submittedAfterCommit = false;
    processorGateway.createRefund.mockImplementation(async () => {
      submittedAfterCommit = db.query.mock.calls.at(-2)?.[0] === "COMMIT";
      return { processorName: "stripe", processorRefundReference: "re_synthetic_fraud", processorStatus: "pending" };
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });
    const payment = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        currencyCode: "usd",
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
      },
      context,
    );
    await services.commandHandler({
      streamId: `payments.payment-${payment.payment_id}`,
      command: {
        type: "RecordPaymentCapture",
        processorStatus: "succeeded",
        capturedAt: "2026-07-06T12:00:00.000Z",
      },
      context,
    });
    paymentsById.set(payment.payment_id, {
      ...payment,
      status: "captured",
      processor_status: "succeeded",
      captured_at: "2026-07-06T12:00:00.000Z",
      seller_payouts: [
        {
          orderId: "ord_1",
          sellerAccountId: "acc_seller",
          sellerItemNetAmount: "22.99",
          shippingAllowanceAmount: "1.50",
          sellerShippingPayoutAmount: "1.50",
          sellerPayoutAmount: "24.49",
        },
      ],
    });
    processorGateway.parseWebhook.mockResolvedValue({
      eventId: "evt_efw",
      kind: "payment-early-fraud-warning",
      processorName: "stripe",
      processorPaymentKind: payment.processor_payment_kind,
      processorPaymentReference: payment.processor_payment_reference,
      providerObjectReference: "issfr_123",
      providerChargeReference: "ch_123",
      internalPaymentId: payment.payment_id,
      processorStatus: "early_fraud_warning",
      failureCode: "card_never_received",
      failureMessage: null,
      fraudType: "card_never_received",
      chargeDisputed: false,
      occurredAt: "2026-07-06T12:05:00.000Z",
    } as never);

    await expect(services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).resolves.toEqual({
      received: true,
      ignored: false,
    });
    await expect(services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).resolves.toEqual({
      received: true,
      ignored: true,
      failure_class: "inbox-conflict",
    });

    expect(readAllEvents().map((event) => event.eventType)).toContain("payments.payment-fraud-warning-received");
    expect(
      readAllEvents().filter((event) => event.eventType === "payments.payment-fraud-warning-received"),
    ).toHaveLength(1);
    expect(processorGateway.createRefund).toHaveBeenCalledTimes(1);
    expect(submittedAfterCommit).toBe(true);
    expect(processorGateway.createRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        refundId: "rfd_fraud_issfr_123",
        paymentId: payment.payment_id,
        orderIds: ["ord_1"],
        amount: "26.05",
      }),
    );
    expect(webhookEvents).toHaveLength(1);
  });

  it("records Stripe dispute lifecycle metadata once across webhook redelivery", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const paymentsById = new Map<string, Record<string, unknown>>();
    const { db, webhookEvents } = createReconciliationDb({
      paymentById: (paymentId) => paymentsById.get(paymentId) ?? null,
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });
    const payment = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        currencyCode: "usd",
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
      },
      context,
    );
    await services.commandHandler({
      streamId: `payments.payment-${payment.payment_id}`,
      command: {
        type: "RecordPaymentCapture",
        processorStatus: "succeeded",
        capturedAt: "2026-07-06T12:00:00.000Z",
      },
      context,
    });
    paymentsById.set(payment.payment_id, {
      ...payment,
      status: "captured",
      processor_status: "succeeded",
      captured_at: "2026-07-06T12:00:00.000Z",
      seller_payouts: [
        {
          orderId: "ord_1",
          sellerAccountId: "acc_seller",
          sellerItemNetAmount: "22.99",
          shippingAllowanceAmount: "1.50",
          sellerShippingPayoutAmount: "1.50",
          sellerPayoutAmount: "24.49",
        },
      ],
    });
    processorGateway.parseWebhook.mockResolvedValue({
      eventId: "evt_dispute_created",
      kind: "payment-disputed",
      processorName: "stripe",
      processorPaymentKind: payment.processor_payment_kind,
      processorPaymentReference: payment.processor_payment_reference,
      providerObjectReference: "dp_123",
      providerChargeReference: "ch_123",
      internalPaymentId: payment.payment_id,
      processorStatus: "needs_response",
      failureCode: "charge.dispute.created",
      failureMessage: "needs_response",
      disputeLifecycleState: "created",
      disputeStatus: "needs_response",
      disputeReason: "fraudulent",
      disputeEvidenceDueAt: "2026-08-04T00:00:00.000Z",
      amount: "10.00",
      currencyCode: "usd",
      occurredAt: "2026-07-06T12:05:00.000Z",
    } as never);

    await expect(services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).resolves.toEqual({
      received: true,
      ignored: false,
    });
    await expect(services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).resolves.toEqual({
      received: true,
      ignored: true,
      failure_class: "inbox-conflict",
    });

    const disputeEvents = readAllEvents().filter((event) => event.eventType === "payments.payment-disputed");
    expect(disputeEvents).toHaveLength(1);
    expect(disputeEvents[0]?.payload).toMatchObject({
      providerEventId: "evt_dispute_created",
      providerDisputeId: "dp_123",
      providerChargeReference: "ch_123",
      disputeLifecycleState: "created",
      disputeReason: "fraudulent",
      disputeEvidenceDueAt: "2026-08-04T00:00:00.000Z",
      sellerPayouts: [expect.objectContaining({ sellerAccountId: "acc_seller" })],
    });
    expect(webhookEvents).toHaveLength(1);

    const read = () => services.getAccountPayment(payment.payment_id, "acc_buyer");
    await expect(read()).resolves.toMatchObject({ dispute_state: null, dispute_ended_at: null });
    paymentsById.set(payment.payment_id, {
      ...paymentsById.get(payment.payment_id),
      status: "disputed",
      disputed_at: "2026-07-06T12:05:00.000Z",
    });
    await expect(read()).resolves.toMatchObject({ dispute_state: "open", dispute_ended_at: null });

    // How much of the payment lost disputes took, for whoever decides about its unshipped orders.
    const coverage = (orderId = "ord_1") =>
      services.readLostPaymentCoverage({ orderId, paymentId: payment.payment_id });
    const lose = async (providerObjectReference: string, amount: string) => {
      processorGateway.parseWebhook.mockResolvedValue({
        eventId: `evt_lost_${providerObjectReference}`,
        kind: "payment-disputed",
        processorName: "stripe",
        processorPaymentKind: payment.processor_payment_kind,
        processorPaymentReference: payment.processor_payment_reference,
        providerObjectReference,
        providerChargeReference: "ch_123",
        internalPaymentId: payment.payment_id,
        processorStatus: "lost",
        failureCode: "charge.dispute.closed",
        failureMessage: "lost",
        disputeLifecycleState: "lost",
        disputeStatus: "lost",
        disputeReason: "fraudulent",
        disputeEvidenceDueAt: null,
        amount,
        currencyCode: "usd",
        occurredAt: "2026-07-20T12:05:00.000Z",
      } as never);
      await services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context);
    };
    await expect(coverage()).resolves.toBe("not-lost");
    await lose("dp_123", "10.00");
    await expect(coverage()).resolves.toBe("part");
    await expect(coverage("ord_of_another_payment")).resolves.toBe("not-lost");
    await lose("dp_124", String(Number(payment.amount) - 10));
    await expect(coverage()).resolves.toBe("whole");
  });

  it.each(["pending-confirmation", "captured", "failed"] as const)(
    "same-source retry returns current %s stream state rather than the lagging projection",
    async (status) => {
      const processorGateway = {
        getPublicConfiguration: vi.fn(() => ({
          processorName: "stripe" as const,
          publishableKey: "pk_test_123",
          confirmationExperience: "processor-managed-form" as const,
          dynamicPaymentMethods: true,
          sensitivePaymentDetailsHandledByProcessor: true,
        })),
        createPaymentSession: vi.fn(async () => {
          throw new Error("Processor payment should not be recreated.");
        }),
        createCustomer: vi.fn(async () => ({
          processorName: "stripe" as const,
          providerCustomerReference: "cus_buyer",
        })),
        createSetupSession: vi.fn(async () => ({
          processorName: "stripe" as const,
          processorSetupKind: "checkout-setup-session" as const,
          processorSetupReference: "cs_setup",
          processorClientSecret: null,
          processorRedirectUrl: "https://checkout.stripe.test/setup",
          processorStatus: "open",
        })),
        retrieveSetupSessionResult: vi.fn(async () => ({
          processorName: "stripe" as const,
          processorSetupReference: "cs_setup",
          processorStatus: "complete",
          setupIntentReference: "seti_setup",
          savedPaymentMethod: null,
        })),
        cancelSetupSession: vi.fn(async () => {
          throw new Error("Setup-session cancellation is not part of this test.");
        }),
        retrieveSavedPaymentMethod: vi.fn(async () => null),
        detachSavedPaymentMethod: vi.fn(async () => null),
        cancelPayment: vi.fn(async () => {
          throw new Error("Payment cancellation is not part of this test.");
        }),
        retrievePaymentResult: vi.fn(async () => null),
        closePayment: vi.fn(async () => null),
        retrievePaymentResultByPaymentId: vi.fn(async () => null),
        createRefund: vi.fn(async () => {
          throw new Error("Refunds are not part of this test.");
        }),
        parseWebhook: vi.fn(async () => null),
      };
      const db = {
        query: vi.fn(async (sql: string, params?: readonly unknown[]) => {
          if (!sql.includes("payments_payment_pages")) return { rows: [] };
          if (sql.includes("source_context = $1")) expect(params).toEqual(["checkout", "chk_1", "acc_buyer"]);
          return { rows: [existingPaymentRow()] };
        }),
      };
      const services = createPaymentRuntime({
        eventStore: createInMemoryEventStore().eventStore,
        checkpointStore: createCheckpointStore(),
        db: db as never,
        processorGateway,
      });

      const streamId = "payments.payment-pay_existing";
      await services.commandHandler({
        streamId,
        context,
        command: {
          type: "CreatePayment",
          paymentId: "pay_existing" as never,
          buyerAccountId: "acc_buyer" as never,
          orderIds: ["ord_1" as never],
          sourceContext: "checkout",
          sourceReferenceId: "chk_1",
          paymentMethodCategory: "card",
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
          amount: "24.99",
          marketplaceSalesFeeAmount: "1.00",
          marketplaceCheckoutFeeAmount: "0.50",
          sellerNetAmount: "23.49",
          currencyCode: "usd",
          processorName: "stripe",
          processorPaymentKind: "payment-intent",
          processorPaymentReference: "pi_existing",
          processorClientSecret: "synthetic_confirmation",
          processorRedirectUrl: "https://processor.test/confirm",
          processorStatus: "requires_payment_method",
          createdAt: "2026-04-29T00:00:00.000Z",
        },
      });
      if (status === "captured")
        await services.commandHandler({
          streamId,
          context,
          command: {
            type: "RecordPaymentCapture",
            processorStatus: "succeeded",
            capturedAt: "2026-04-29T00:01:00.000Z",
          },
        });
      if (status === "failed")
        await services.commandHandler({
          streamId,
          context,
          command: {
            type: "RecordPaymentFailure",
            processorStatus: "failed",
            failureCode: null,
            failureMessage: null,
            failedAt: "2026-04-29T00:01:00.000Z",
          },
        });

      const result = await services.createAccountPayment(
        {
          accountId: "acc_buyer" as never,
          orderIds: ["ord_1" as never],
          sourceContext: "checkout",
          sourceReferenceId: "chk_1",
          paymentMethodCategory: "card",
          marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
        },
        {
          tenantId: "tnt_identity" as never,
          audit: {
            performedByUserId: "usr_1" as never,
            forAccountId: "acc_buyer" as never,
          },
        },
      );

      expect(result).toMatchObject({
        payment_id: "pay_existing",
        source_context: "checkout",
        source_reference_id: "chk_1",
        status,
        processor_payment_reference: "pi_existing",
        processor_client_secret: status === "pending-confirmation" ? "synthetic_confirmation" : null,
        processor_redirect_url: status === "pending-confirmation" ? "https://processor.test/confirm" : null,
        processor_publishable_key: status === "pending-confirmation" ? "pk_test_123" : null,
      });
      expect(processorGateway.createPaymentSession).not.toHaveBeenCalled();
    },
  );

  it("possible send does not resend after an empty provider search and an explicit replay", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    processorGateway.createPaymentSession.mockImplementation(async (input) => {
      await input.creationDispatch!.claim(input.idempotencyKey!, null);
      throw new Error("create response lost");
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createOrderInputDb() as never,
      processorGateway,
    });
    const accountId = "acc_buyer" as never;
    const orderIds = ["ord_1" as never];
    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId,
      orderIds,
      paymentMethodCategory: "card",
    });
    const input = {
      accountId,
      orderIds,
      paymentMethodCategory: "card",
      isGuestCheckout: true,
      sourceContext: "checkout",
      sourceReferenceId: "chk_1",
      confirmationTokenId: "ctoken_first",
      marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
    };
    await expect(services.createAccountPayment(input, context)).rejects.toMatchObject({
      code: "payment_start_ambiguous",
    });
    await expect(services.getCheckoutPaymentStart("chk_1", accountId)).resolves.toEqual({ state: "ambiguous" });
    await expect(
      services.createAccountPayment({ ...input, confirmationTokenId: "ctoken_new" }, context),
    ).rejects.toMatchObject({ code: "payment_start_ambiguous" });
    expect(processorGateway.createPaymentSession).toHaveBeenCalledTimes(1);
    expect(processorGateway.retrievePaymentResultByPaymentId).not.toHaveBeenCalled();
  });

  it.each([
    { scenario: "unqualified 402", providerStatus: 402, hit: null },
    {
      scenario: "failed PI",
      providerStatus: 502,
      hit: { processorStatus: "requires_payment_method", outcome: "failed" },
    },
    { scenario: "cancelled PI", providerStatus: 502, hit: { processorStatus: "canceled", outcome: "cancelled" } },
    { scenario: "pending PI", providerStatus: 502, hit: { processorStatus: "requires_action", outcome: "pending" } },
    { scenario: "missing PI", providerStatus: 429, hit: null },
  ] as const)("payment-create-inline-response-loss: sends once for $scenario", async ({ providerStatus, hit }) => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = {
      ...createProcessorGateway(),
      retrievePaymentResultByPaymentId: vi.fn(
        async (paymentId: PaymentId): Promise<ProcessorPaymentReconciliationResult | null> =>
          hit
            ? {
                ...hit,
                processorName: "stripe",
                processorPaymentKind: "payment-intent",
                processorPaymentReference: "pi_synthetic_recovered",
                internalPaymentId: paymentId,
                occurredAt: new Date().toISOString(),
              }
            : null,
      ),
    };
    processorGateway.createPaymentSession.mockImplementationOnce(async (input) => {
      expect(readAllEvents().map((event) => event.eventType)).toEqual(["payments.payment.creation-recorded.v1"]);
      await input.creationDispatch!.claim(input.idempotencyKey!, null);
      throw new ProviderAdapterError("provider_unavailable", "Synthetic lost response", providerStatus);
    });
    const balanceCreditResolver = {
      resolveBalanceCredit: async () => ({
        requestedAmount: "10.00",
        appliedAmount: "10.00",
        remainingExternalAmount: "14.99",
      }),
      placeSpendHold: vi.fn(async () => ({ heldAmount: "10.00" })),
      releaseSpendHold: vi.fn(async () => undefined),
      setSpendHoldExpiry: vi.fn(async () => undefined),
    };
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createOrderInputDb() as never,
      processorGateway,
      balanceCreditResolver,
    });
    const input = {
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      requestedBalanceCreditAmount: "10.00",
      paymentMethodCategory: "card" as const,
      isGuestCheckout: true,
      sourceContext: "checkout",
      sourceReferenceId: "chk_1",
      confirmationTokenId: "ctoken_first",
    };
    const status = await services.getCheckoutStatus({ ...input, buyerUserId: "usr_1" });
    const paymentInput = {
      ...input,
      marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
    };
    await expect(services.createAccountPayment(paymentInput, context)).rejects.toMatchObject({
      code: "payment_start_ambiguous",
    });
    await expect(services.getCheckoutPaymentStart("chk_1", input.accountId)).resolves.toEqual({ state: "ambiguous" });
    await expect(
      services.createAccountPayment({ ...paymentInput, confirmationTokenId: "ctoken_second" }, context),
    ).rejects.toMatchObject({ code: "payment_start_ambiguous" });
    const original = processorGateway.createPaymentSession.mock.calls[0]![0];
    expect(JSON.stringify(readAllEvents())).not.toMatch(/ctoken_first|ctoken_second|providerRequestDigest":"[a-f0-9]/);
    expect(balanceCreditResolver.placeSpendHold).toHaveBeenCalledExactlyOnceWith(
      {
        paymentId: original.paymentId,
        buyerAccountId: input.accountId,
        currencyCode: "usd",
        requestedAmount: "10.00",
        expiresAt: null,
      },
      context,
    );
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
    try {
      await services.scanPaymentsNeedingReconciliation(undefined, context);
      expect(processorGateway.retrievePaymentResultByPaymentId).toHaveBeenCalledExactlyOnceWith(original.paymentId);
      if (hit?.outcome === "pending") {
        await expect(services.createAccountPayment(paymentInput, context)).resolves.toMatchObject({
          payment_id: original.paymentId,
          processor_payment_reference: "pi_synthetic_recovered",
          status: "pending-confirmation",
        });
        expect(balanceCreditResolver.setSpendHoldExpiry).toHaveBeenCalledOnce();
      } else if (hit) {
        await expect(services.createAccountPayment(paymentInput, context)).resolves.toMatchObject({
          payment_id: original.paymentId,
          processor_payment_reference: "pi_synthetic_recovered",
          processor_client_secret: null,
          status: hit.outcome,
        });
        await expect(services.getCheckoutPaymentStart("chk_1", input.accountId)).resolves.toEqual({
          state: "recorded",
          paymentId: original.paymentId,
        });
      } else {
        expect(readAllEvents()).toHaveLength(1);
        expect(balanceCreditResolver.setSpendHoldExpiry).not.toHaveBeenCalled();
      }
      expect(processorGateway.createPaymentSession).toHaveBeenCalledOnce();
      // Settlement releases the hold of a payment that ended, from the payment's own event.
      expect(balanceCreditResolver.releaseSpendHold).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("claims each unresolved creation when its turn comes, once in a pass", async () => {
    const db = createOrderInputDb();
    for (const id of ["1", "2", "3"]) {
      await db.query("INSERT INTO payments_provider_operations", [
        `op_${id}`,
        "stripe",
        "payment-session-create",
        null,
        `pay_${id}`,
        `key_${id}`,
        null,
        "record-before-send",
      ]);
      await db.query("INSERT INTO payments_work_claims 'payment-creation'", [`op_${id}`, "request"]);
    }
    const claimed = () =>
      db.query.mock.calls.filter(([sql]) => sql.includes("WITH candidates") && sql.includes("'payment-creation'"))
        .length;
    const turns: [string, number][] = [];
    const { eventStore } = createInMemoryEventStore();
    const services = createPaymentRuntime({
      eventStore: {
        ...eventStore,
        readStream: async (input) => {
          turns.push([input.streamId, claimed()]);
          return eventStore.readStream(input);
        },
      },
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway: createProcessorGateway(),
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      await expect(services.scanPaymentsNeedingReconciliation({ limit: 2 }, context)).resolves.toMatchObject({
        provider_operations_checked: 2,
      });
    } finally {
      clock.mockRestore();
    }
    expect(turns).toEqual([
      ["payments.payment-pay_1", 1],
      ["payments.payment-pay_2", 2],
    ]);
  });

  it("exposes a projected Payment with no processor reference or kind without a provider lookup", async () => {
    const row = { ...existingPaymentRow(), processor_payment_kind: null, processor_payment_reference: null };
    const processorGateway = createProcessorGateway();
    const services = createPaymentRuntime({
      eventStore: createUnusedEventStore(),
      checkpointStore: createCheckpointStore(),
      db: {
        query: vi.fn(async (sql: string) => ({ rows: sql.includes("payments_payment_pages") ? [row] : [] })),
      } as never,
      processorGateway,
    });
    await expect(services.getAccountPayment("pay_existing", "acc_buyer", true)).resolves.toMatchObject({
      processor_payment_kind: null,
      processor_payment_reference: null,
    });
    expect(processorGateway.retrievePaymentResult).not.toHaveBeenCalled();
  });

  it("reads a recorded deferred intent on the status surface without exposing its old authentication link", async () => {
    const recorded = {
      ...existingPaymentRow(),
      processor_client_secret: null,
      processor_status: "requires_action",
      processor_redirect_url: "https://hooks.stripe.test/old",
    };
    const db = {
      query: vi.fn(async (sql: string) => ({ rows: sql.includes("payments_payment_pages") ? [recorded] : [] })),
    };
    const retrievePaymentResult = vi.fn(async () => ({
      processorName: "stripe" as const,
      processorPaymentKind: "payment-intent" as const,
      processorPaymentReference: "pi_existing",
      internalPaymentId: "pay_existing" as never,
      processorStatus: "succeeded",
      outcome: "captured" as const,
      occurredAt: "2026-11-20T00:00:00.000Z",
    }));
    const processorGateway = { ...createProcessorGateway(), retrievePaymentResult };
    const services = createPaymentRuntime({
      eventStore: createUnusedEventStore(),
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });

    await expect(services.getAccountPayment("pay_existing", "acc_buyer", true)).resolves.toMatchObject({
      payment_id: "pay_existing",
      processor_status: "succeeded",
      processor_client_secret: null,
      processor_redirect_url: null,
      status: "pending-confirmation",
    });
    expect(retrievePaymentResult).toHaveBeenCalledExactlyOnceWith("pi_existing");
    expect(processorGateway.createPaymentSession).not.toHaveBeenCalled();
  });

  it.each([
    { name: "says what an open bank payment waits for", asked: true, told: true },
    { name: "asks nothing without a status read", readStatus: false, asked: false, told: false },
    { name: "asks nothing once the money is taken", row: { status: "captured" }, asked: false, told: false },
    { name: "asks nothing for a card", row: { payment_method_category: "card" }, asked: false, told: false },
    { name: "ignores the answer for another payment", found: "pay_other", asked: true, told: false },
    { name: "still shows the payment when the processor is away", found: null, asked: true, told: false },
  ])("bank deposits: $name", async ({ readStatus = true, row = {}, found = "pay_existing", asked, told }) => {
    const recorded = {
      ...existingPaymentRow(),
      payment_method_category: "bank-account",
      processor_payment_kind: "checkout-session",
      processor_payment_reference: "cs_existing",
      processor_client_secret: "cs_existing_secret",
      processor_status: "open",
      source_context: "checkout",
      ...row,
    };
    const url = "https://payments.stripe.test/microdeposit/synthetic";
    const retrievePaymentResult = vi.fn(async () => {
      if (!found) throw new Error("synthetic outage");
      return {
        processorName: "stripe" as const,
        processorPaymentKind: "checkout-session" as const,
        processorPaymentReference: "cs_existing",
        internalPaymentId: found as never,
        processorStatus: "unpaid",
        outcome: "authorized" as const,
        occurredAt: "2026-11-20T00:00:00.000Z",
        buyerAction: {
          kind: "confirm-bank-deposits" as const,
          depositType: "amounts" as const,
          arrivesAt: "2026-11-23T08:00:00.000Z",
          url,
        },
      };
    });
    const services = createPaymentRuntime({
      eventStore: createUnusedEventStore(),
      checkpointStore: createCheckpointStore(),
      db: {
        query: vi.fn(async (sql: string) => ({ rows: sql.includes("payments_payment_pages") ? [recorded] : [] })),
      } as never,
      processorGateway: { ...createProcessorGateway(), retrievePaymentResult },
    });

    const payment = await services.getAccountPayment("pay_existing", "acc_buyer", readStatus);

    expect(payment).toMatchObject({ payment_id: "pay_existing", processor_status: "open" });
    expect(payment?.buyer_action).toEqual(
      told
        ? { kind: "confirm-bank-deposits", deposit_type: "amounts", arrives_at: "2026-11-23T08:00:00.000Z", url }
        : undefined,
    );
    expect(retrievePaymentResult).toHaveBeenCalledTimes(asked ? 1 : 0);
  });

  it.each([false, true])("gives a buyer only the buyer's side of a Payment (status read: %s)", async (readStatus) => {
    const recorded = {
      ...existingPaymentRow(),
      processor_client_secret: null,
      processor_status: "requires_action",
      three_d_secure_request: "any",
      three_d_secure_reason_codes: ["manual-payout-review"],
    };
    const services = createPaymentRuntime({
      eventStore: createUnusedEventStore(),
      checkpointStore: createCheckpointStore(),
      db: {
        query: vi.fn(async (sql: string) => ({ rows: sql.includes("payments_payment_pages") ? [recorded] : [] })),
      } as never,
      processorGateway: { ...createProcessorGateway(), retrievePaymentResult: vi.fn(async () => null) } as never,
    });

    const payment = await services.getAccountPayment("pay_existing", "acc_buyer", readStatus);

    expect(payment).toMatchObject({ amount: "24.99", marketplace_checkout_fee_amount: "0.50" });
    expect(Object.keys(payment ?? {}).filter((key) => !Object.hasOwn(buyerPaymentFields, key))).toEqual([]);
  });

  it("lists a payment's history in order when the database driver reads its times as dates", async () => {
    const recorded = {
      ...existingPaymentRow(),
      created_at: new Date("2026-04-29T00:00:00.000Z"),
      captured_at: new Date("2026-04-29T00:02:00.000Z"),
      refunded_at: new Date("2026-04-30T00:00:00.000Z"),
    };
    const providerEvent = {
      provider_event_id: "evt_1",
      event_kind: "payment-captured",
      received_at: new Date("2026-04-29T00:01:00.000Z"),
    };
    const services = createPaymentRuntime({
      eventStore: createUnusedEventStore(),
      checkpointStore: createCheckpointStore(),
      db: {
        query: vi.fn(async (sql: string) => ({
          rows: sql.includes("payments_payment_pages")
            ? [recorded]
            : sql.includes("payments_provider_webhook_events")
              ? [providerEvent]
              : [],
        })),
      } as never,
      processorGateway: createProcessorGateway(),
    });

    const timeline = await services.getPaymentMoneyTimeline({ paymentId: "pay_existing", accountId: "acc_buyer" });

    expect(timeline?.items.map(({ occurred_at, label }) => [occurred_at, label])).toEqual([
      ["2026-04-29T00:00:00.000Z", "Payment started"],
      ["2026-04-29T00:01:00.000Z", "Provider event received"],
      ["2026-04-29T00:02:00.000Z", "Payment captured"],
      ["2026-04-30T00:00:00.000Z", "Payment refunded"],
    ]);
  });

  const checkoutSource = { sourceContext: "checkout", sourceReferenceId: "chk_1" };
  it.each([
    ["checkout-sourced", checkoutSource, checkoutSource],
    ["source-less", {}, {}],
    ["mixed-source", checkoutSource, {}],
  ] as const)("single-flights concurrent %s payment creation", async (_label, firstSource, retrySource) => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const releaseProviderSession = createDeferred();
    const providerSessionEntered = new Promise<void>((resolve) => {
      processorGateway.createPaymentSession.mockImplementation(async (input) => {
        resolve();
        await releaseProviderSession.promise;
        return {
          processorName: "stripe" as const,
          processorPaymentKind: "checkout-session",
          processorPaymentReference: `cs_${input.paymentId}`,
          processorClientSecret: `secret_${input.paymentId}`,
          processorRedirectUrl: null,
          processorStatus: "requires_payment_method",
          internalPaymentId: input.paymentId,
          outcome: "pending",
        };
      });
    });
    const db = createOrderInputDb();
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });
    const input = {
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
      marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
    };

    const first = services.createAccountPayment({ ...input, ...firstSource }, context);
    await providerSessionEntered;
    await expect(services.createAccountPayment({ ...input, ...retrySource }, context)).rejects.toMatchObject({
      code: "payment_creation_in_progress",
    });
    releaseProviderSession.resolve();
    const firstPayment = await first;
    const secondPayment = await services.createAccountPayment({ ...input, ...retrySource }, context);

    expect(firstPayment.payment_id).toBe(secondPayment.payment_id);
    expect(firstPayment.processor_payment_reference).toBe(secondPayment.processor_payment_reference);
    expect(processorGateway.createPaymentSession).toHaveBeenCalledTimes(1);
    expect(readAllEvents().filter((event) => event.eventType === "payments.payment-created")).toHaveLength(1);
  });

  it("rejects the same order set with a different source while a payment is active", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const releaseProviderSession = createDeferred();
    const providerSessionEntered = new Promise<void>((resolve) => {
      processorGateway.createPaymentSession.mockImplementation(async (input) => {
        resolve();
        await releaseProviderSession.promise;
        return {
          processorName: "stripe" as const,
          processorPaymentKind: "checkout-session",
          processorPaymentReference: `cs_${input.paymentId}`,
          processorClientSecret: `secret_${input.paymentId}`,
          processorRedirectUrl: null,
          processorStatus: "requires_payment_method",
          internalPaymentId: input.paymentId,
          outcome: "pending",
        };
      });
    });
    const db = createOrderInputDb();
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });
    const first = services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
        sourceContext: "checkout",
        sourceReferenceId: "chk_1",
      },
      context,
    );
    await providerSessionEntered;

    await expect(
      services.createAccountPayment(
        {
          accountId: "acc_buyer" as never,
          orderIds: ["ord_1" as never],
          paymentMethodCategory: "card",
          marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
          sourceContext: "checkout",
          sourceReferenceId: "chk_2",
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "active_payment_exists_for_order_set" });

    releaseProviderSession.resolve();
    await first;
    expect(processorGateway.createPaymentSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: "processor amount at threshold", amount: "250.00", reasonCodes: ["high-payment-amount"] },
    { name: "processor amount above threshold", amount: "250.01", reasonCodes: ["high-payment-amount"] },
    {
      name: "seller exposure at threshold",
      amount: "300.00",
      balance: "275.00",
      sellerPayout: "250.00",
      reasonCodes: ["high-dollar-seller-exposure"],
    },
    { name: "fraud flag", risk: { stripe_fraud_flag: true }, reasonCodes: ["stripe-fraud-flag"] },
    { name: "open fraud review", risk: { stripe_review_open_count: 1 }, reasonCodes: ["stripe-fraud-review-open"] },
    { name: "active payout review hold", risk: { manual_payout_review: true }, reasonCodes: ["manual-payout-review"] },
    { name: "released payout review hold", risk: { manual_payout_review: false }, reasonCodes: [] },
    {
      name: "risk source being rebuilt",
      risk: { source_incomplete: true },
      reasonCodes: ["account-risk-incomplete"],
    },
    { name: "automatic below threshold", amount: "249.99", reasonCodes: [] },
    { name: "direct saved intent", risk: { stripe_fraud_flag: true }, saved: true, reasonCodes: ["stripe-fraud-flag"] },
  ])("existing 3DS assessments reach a schema-valid Checkout Session: $name", async (scenario) => {
    const requests: { url: string; form: URLSearchParams }[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const form = new URLSearchParams(String(init?.body));
      requests.push({ url, form });
      if (url.endsWith("/v1/customers")) {
        return Response.json({ id: "cus_SYNTHETIC_6708" });
      }
      if ([...form.keys()].some((key) => key.startsWith("payment_intent_data[payment_method_options]"))) {
        return Response.json(
          { error: { message: "Received unknown parameter: payment_intent_data[payment_method_options]" } },
          { status: 400 },
        );
      }
      const metadata = { payment_id: form.get("metadata[payment_id]") };
      return url.endsWith("/v1/payment_intents")
        ? Response.json({
            id: "pi_SYNTHETIC_6708",
            status: "succeeded",
            amount_received: Number(form.get("amount")),
            currency: form.get("currency"),
            metadata,
          })
        : Response.json({
            id: "cs_SYNTHETIC_6708",
            object: "checkout.session",
            status: "open",
            payment_status: "unpaid",
            metadata,
          });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { eventStore } = createInMemoryEventStore();
      const amount = scenario.amount ?? "24.99";
      const balance = scenario.balance ?? "0.00";
      const services = createPaymentRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: createOrderInputDb({
          orderInputOverrides: { total_amount: amount, seller_payout_amount: scenario.sellerPayout ?? "24.49" },
          accountRiskRows: [
            {
              account_id: "acc_buyer",
              manual_payout_review: false,
              stripe_fraud_flag: false,
              stripe_review_open_count: 0,
              ...scenario.risk,
            },
          ],
          savedCheckoutInstrumentRows: scenario.saved
            ? [
                {
                  instrument_id: "sci_SYNTHETIC_6708",
                  account_id: "acc_buyer",
                  payment_method_category: "card",
                  provider: "stripe",
                  provider_customer_reference: "cus_SYNTHETIC_6708",
                  provider_reference: "pm_SYNTHETIC_6708",
                  display_label: "Synthetic card",
                  confirmation_experience: "off-session-token",
                  readiness: "ready",
                  allow_redisplay: "always",
                  consent_id: "consent_SYNTHETIC_6708",
                  consent_text: "Save for future checkout.",
                  removed_at: null,
                  is_default: true,
                },
              ]
            : [],
        }) as never,
        processorGateway: createStripePaymentProcessorGateway({
          secretKey: "sk_test_SYNTHETIC_6708",
          publishableKey: "pk_test_SYNTHETIC_6708",
          webhookSecret: "whsec_SYNTHETIC_6708",
          apiBaseUrl: "https://stripe.synthetic.test",
          evidenceWindowCorrelation: { currentOpenWindow: async () => null },
        }),
        checkoutProcessingFeePolicyResolver: {
          resolveCheckoutProcessingFeePolicy: async () => ({
            value: {
              enabledJurisdictions: ["US"],
              base: { percentageBps: 0, fixedAmount: "0.00" },
              methodAdjustments: [],
            },
            source: "policy" as const,
            documentId: "pol_SYNTHETIC_6708",
            effectiveFrom: "2026-01-01T00:00:00.000Z",
            resolvedAt: "2026-01-01T00:00:00.000Z",
          }),
        },
        ...(scenario.balance
          ? {
              balanceCreditResolver: {
                resolveBalanceCredit: async () => ({
                  requestedAmount: balance,
                  appliedAmount: balance,
                  remainingExternalAmount: "25.00",
                }),
                placeSpendHold: async () => ({ heldAmount: balance }),
                releaseSpendHold: async () => undefined,
              },
            }
          : {}),
      });
      const input = {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "card" as const,
        requestedBalanceCreditAmount: balance,
      };
      const status = await services.getCheckoutStatus({ ...input, buyerUserId: "usr_1" });
      const payment = await services.createAccountPayment(
        {
          ...input,
          marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
          ...(scenario.saved ? { savedCheckoutInstrumentId: "sci_SYNTHETIC_6708" } : {}),
        },
        context,
      );
      const request = requests.find(({ url }) =>
        url.endsWith(scenario.saved ? "/v1/payment_intents" : "/v1/checkout/sessions"),
      );
      expect(request).toBeDefined();
      const form = request!.form;
      const stepUp = scenario.reasonCodes.length > 0;
      expect(form.get("payment_method_options[card][request_three_d_secure]")).toBe(stepUp ? "any" : null);
      expect(form.get("metadata[three_d_secure_requested]")).toBe(stepUp ? "any" : "automatic");
      expect(form.get("metadata[three_d_secure_reason_codes]")).toBe(stepUp ? scenario.reasonCodes.join(",") : null);
      expect([...form.keys()].filter((key) => key.startsWith("payment_intent_data[payment_method_options]"))).toEqual(
        [],
      );
      if (!scenario.saved) {
        expect(form.get("payment_intent_data[metadata][three_d_secure_reason_codes]")).toBe(
          stepUp ? scenario.reasonCodes.join(",") : null,
        );
        expect(form.get("line_items[0][price_data][unit_amount]")).toBe(
          scenario.balance ? "2500" : amount.replace(".", ""),
        );
      }
      expect(payment.processor_payment_kind).toBe(scenario.saved ? "payment-intent" : "checkout-session");
      expect(payment.three_d_secure_reason_codes).toEqual(scenario.reasonCodes);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("requests 3DS step-up for card payments when account risk warrants it", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const db = createOrderInputDb({
      accountRiskRows: [
        {
          account_id: "acc_buyer",
          manual_payout_review: true,
          stripe_fraud_flag: true,
          stripe_fraud_flagged_at: "2026-07-06T12:00:00.000Z",
          stripe_fraud_signal_count: 1,
          stripe_review_open_count: 1,
          updated_at: "2026-07-06T12:00:00.000Z",
        },
      ],
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });

    const payment = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
      },
      context,
    );

    expect(processorGateway.createPaymentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        providerCustomerReference: "cus_buyer",
        cardAuthentication: {
          requestThreeDSecure: "any",
          reasonCodes: ["stripe-fraud-flag", "stripe-fraud-review-open", "manual-payout-review"],
        },
      }),
    );
    expect(payment).toMatchObject({
      three_d_secure_request: "any",
      three_d_secure_reason_codes: ["stripe-fraud-flag", "stripe-fraud-review-open", "manual-payout-review"],
    });
    expect(readAllEvents()[0]?.payload).toMatchObject({
      threeDSecureRequest: "any",
      threeDSecureReasonCodes: ["stripe-fraud-flag", "stripe-fraud-review-open", "manual-payout-review"],
    });
  });

  it("keeps ordinary low-risk card payments on automatic 3DS", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createOrderInputDb() as never,
      processorGateway,
    });
    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });

    const payment = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
      },
      context,
    );

    expect(processorGateway.createPaymentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cardAuthentication: {
          requestThreeDSecure: "automatic",
          reasonCodes: [],
        },
      }),
    );
    expect(payment).toMatchObject({
      three_d_secure_request: "automatic",
      three_d_secure_reason_codes: [],
    });
    expect(readAllEvents()[0]?.payload).toMatchObject({
      threeDSecureRequest: "automatic",
      threeDSecureReasonCodes: [],
    });
  });

  describe("Card Authentication Policy amounts", () => {
    type CardAuthenticationScenario = Readonly<{
      cardCharge?: string;
      largestSellerPayout?: string;
      risk?: Readonly<Record<string, unknown>>;
      paymentMethodCategory?: "card" | "bank-account";
      resolveCardAuthenticationPolicy?: () => Promise<CardAuthenticationPolicyValue>;
    }>;
    type ExpectedAssessment = Readonly<{ reasonCodes: readonly string[]; highDollarOrder: boolean }>;
    const allRiskFlags = { stripe_fraud_flag: true, stripe_review_open_count: 1, manual_payout_review: true };
    const riskFlagReasonCodes = ["stripe-fraud-flag", "stripe-fraud-review-open", "manual-payout-review"];

    // One $500.00 order with no checkout fee. Balance credit sets the amount
    // charged to the card apart from the seller payout, so each amount rule
    // can be moved across its boundary while the other stays below its own.
    function prepareCardAuthenticationScenario(scenario: CardAuthenticationScenario) {
      const orderTotal = "500.00";
      const cardCharge = scenario.cardCharge ?? "25.00";
      const largestSellerPayout = scenario.largestSellerPayout ?? "24.49";
      const balance = money.subtractMoneyAmounts(orderTotal, cardCharge);
      const { eventStore, readAllEvents } = createInMemoryEventStore();
      const processorGateway = createProcessorGateway();
      const db = createOrderInputDb({
        orderInputOverrides: { total_amount: orderTotal, seller_payout_amount: largestSellerPayout },
        accountRiskRows: [
          {
            account_id: "acc_buyer",
            manual_payout_review: false,
            stripe_fraud_flag: false,
            stripe_review_open_count: 0,
            ...scenario.risk,
          },
        ],
      });
      const placeSpendHold = vi.fn(async () => ({ heldAmount: balance }));
      const services = createPaymentRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: db as never,
        processorGateway,
        checkoutProcessingFeePolicyResolver: checkoutProcessingFeePolicyResolverFor({
          enabledJurisdictions: ["US"],
          base: { percentageBps: 0, fixedAmount: "0.00" },
          methodAdjustments: [],
        }),
        balanceCreditResolver: {
          resolveBalanceCredit: async () => ({
            requestedAmount: balance,
            appliedAmount: balance,
            remainingExternalAmount: cardCharge,
          }),
          placeSpendHold,
          releaseSpendHold: async () => undefined,
        },
        ...(scenario.resolveCardAuthenticationPolicy
          ? { resolveCardAuthenticationPolicy: scenario.resolveCardAuthenticationPolicy }
          : {}),
      });
      const input = {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: scenario.paymentMethodCategory ?? ("card" as const),
        requestedBalanceCreditAmount: balance,
      };
      const createPayment = async () => {
        const status = await services.getCheckoutStatus({ ...input, buyerUserId: "usr_1" });
        return services.createAccountPayment(
          { ...input, marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint },
          context,
        );
      };
      return { cardCharge, largestSellerPayout, createPayment, db, processorGateway, placeSpendHold, readAllEvents };
    }

    async function expectCardAssessment(scenario: CardAuthenticationScenario, expected: ExpectedAssessment) {
      const prepared = prepareCardAuthenticationScenario(scenario);
      const payment = await prepared.createPayment();
      const request = expected.reasonCodes.length > 0 ? "any" : "automatic";

      expect(prepared.processorGateway.createPaymentSession).toHaveBeenCalledTimes(1);
      expect(prepared.processorGateway.createPaymentSession).toHaveBeenCalledWith(
        expect.objectContaining({
          amount: prepared.cardCharge,
          cardAuthentication: { requestThreeDSecure: request, reasonCodes: expected.reasonCodes },
          marketplaceRiskMetadata: expect.objectContaining({
            max_seller_order_amount: prepared.largestSellerPayout,
            high_dollar_order: expected.highDollarOrder,
          }),
        }),
      );
      expect(payment).toMatchObject({
        three_d_secure_request: request,
        three_d_secure_reason_codes: expected.reasonCodes,
      });
      expect(prepared.readAllEvents()[0]?.payload).toMatchObject({
        threeDSecureRequest: request,
        threeDSecureReasonCodes: expected.reasonCodes,
      });
    }

    function revisedTo(value: CardAuthenticationPolicyValue) {
      return vi.fn(async () => value);
    }

    const paymentAmountOnly: ExpectedAssessment = { reasonCodes: ["high-payment-amount"], highDollarOrder: false };
    const sellerExposureOnly: ExpectedAssessment = {
      reasonCodes: ["high-dollar-seller-exposure"],
      highDollarOrder: true,
    };
    const neither: ExpectedAssessment = { reasonCodes: [], highDollarOrder: false };

    const defaultBoundaryCases: readonly (CardAuthenticationScenario & ExpectedAssessment & { name: string })[] = [
      { name: "a $249.99 card charge", cardCharge: "249.99", ...neither },
      { name: "a $250.00 card charge", cardCharge: "250.00", ...paymentAmountOnly },
      { name: "a $250.01 card charge", cardCharge: "250.01", ...paymentAmountOnly },
      { name: "a $249.99 largest seller payout", largestSellerPayout: "249.99", ...neither },
      { name: "a $250.00 largest seller payout", largestSellerPayout: "250.00", ...sellerExposureOnly },
      { name: "a $250.01 largest seller payout", largestSellerPayout: "250.01", ...sellerExposureOnly },
      {
        name: "a $250.00 card charge and a $250.00 largest seller payout",
        cardCharge: "250.00",
        largestSellerPayout: "250.00",
        reasonCodes: ["high-payment-amount", "high-dollar-seller-exposure"],
        highDollarOrder: true,
      },
    ];

    it.each(defaultBoundaryCases)(
      "decides $name as before when no resolver is wired",
      async ({ name: _name, reasonCodes, highDollarOrder, ...scenario }) => {
        await expectCardAssessment(scenario, { reasonCodes, highDollarOrder });
      },
    );

    it.each(defaultBoundaryCases)(
      "decides $name as before when the resolver answers with the policy default",
      async ({ name: _name, reasonCodes, highDollarOrder, ...scenario }) => {
        const resolveCardAuthenticationPolicy = revisedTo(cardAuthenticationPolicy.defaultValue);
        await expectCardAssessment({ ...scenario, resolveCardAuthenticationPolicy }, { reasonCodes, highDollarOrder });
        expect(resolveCardAuthenticationPolicy).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      {
        name: "lowered to $100.00",
        policy: { highPaymentAmount: "100.00", highSellerExposureAmount: "250.00" },
        cases: [
          { cardCharge: "99.99", ...neither },
          { cardCharge: "100.00", ...paymentAmountOnly },
          { largestSellerPayout: "100.00", ...neither },
          { largestSellerPayout: "249.99", ...neither },
          { largestSellerPayout: "250.00", ...sellerExposureOnly },
        ],
      },
      {
        name: "raised to $400.00",
        policy: { highPaymentAmount: "400.00", highSellerExposureAmount: "250.00" },
        cases: [
          { cardCharge: "250.00", ...neither },
          { cardCharge: "399.99", ...neither },
          { cardCharge: "400.00", ...paymentAmountOnly },
          { largestSellerPayout: "249.99", ...neither },
          { largestSellerPayout: "250.00", ...sellerExposureOnly },
        ],
      },
    ])("moves only high-payment-amount when highPaymentAmount is $name", async ({ policy, cases }) => {
      for (const { reasonCodes, highDollarOrder, ...scenario } of cases) {
        const resolveCardAuthenticationPolicy = revisedTo(policy);
        await expectCardAssessment({ ...scenario, resolveCardAuthenticationPolicy }, { reasonCodes, highDollarOrder });
        expect(resolveCardAuthenticationPolicy).toHaveBeenCalledTimes(1);
      }
    });

    it.each([
      {
        name: "lowered to $100.00",
        policy: { highPaymentAmount: "250.00", highSellerExposureAmount: "100.00" },
        cases: [
          { largestSellerPayout: "99.99", ...neither },
          { largestSellerPayout: "100.00", ...sellerExposureOnly },
          { cardCharge: "100.00", ...neither },
          { cardCharge: "249.99", ...neither },
          { cardCharge: "250.00", ...paymentAmountOnly },
        ],
      },
      {
        name: "raised to $400.00",
        policy: { highPaymentAmount: "250.00", highSellerExposureAmount: "400.00" },
        cases: [
          { largestSellerPayout: "250.00", ...neither },
          { largestSellerPayout: "399.99", ...neither },
          { largestSellerPayout: "400.00", ...sellerExposureOnly },
          { cardCharge: "249.99", ...neither },
          { cardCharge: "250.00", ...paymentAmountOnly },
        ],
      },
    ])(
      "moves only high_dollar_order and high-dollar-seller-exposure when highSellerExposureAmount is $name",
      async ({ policy, cases }) => {
        for (const { reasonCodes, highDollarOrder, ...scenario } of cases) {
          const resolveCardAuthenticationPolicy = revisedTo(policy);
          await expectCardAssessment(
            { ...scenario, resolveCardAuthenticationPolicy },
            { reasonCodes, highDollarOrder },
          );
          expect(resolveCardAuthenticationPolicy).toHaveBeenCalledTimes(1);
        }
      },
    );

    const riskFlagPolicies: readonly Readonly<{
      name: string;
      policy: CardAuthenticationPolicyValue;
      amountReasonCodes: readonly string[];
    }>[] = [
      {
        name: "both amounts at the lowest value",
        policy: { highPaymentAmount: "0.01", highSellerExposureAmount: "0.01" },
        amountReasonCodes: ["high-payment-amount", "high-dollar-seller-exposure"],
      },
      { name: "the policy default", policy: cardAuthenticationPolicy.defaultValue, amountReasonCodes: [] },
      {
        name: "both amounts at the highest value",
        policy: { highPaymentAmount: "99999999.99", highSellerExposureAmount: "99999999.99" },
        amountReasonCodes: [],
      },
    ];

    it.each(riskFlagPolicies)(
      "keeps the account risk reason codes under $name",
      async ({ policy, amountReasonCodes }) => {
        const highDollarOrder = amountReasonCodes.includes("high-dollar-seller-exposure");
        const riskCases = [
          { risk: {}, reasonCodes: [] },
          { risk: { stripe_fraud_flag: true }, reasonCodes: ["stripe-fraud-flag"] },
          { risk: { stripe_review_open_count: 1 }, reasonCodes: ["stripe-fraud-review-open"] },
          { risk: { manual_payout_review: true }, reasonCodes: ["manual-payout-review"] },
          { risk: allRiskFlags, reasonCodes: riskFlagReasonCodes },
        ];
        for (const { risk, reasonCodes } of riskCases) {
          await expectCardAssessment(
            { risk, resolveCardAuthenticationPolicy: revisedTo(policy) },
            { reasonCodes: [...reasonCodes, ...amountReasonCodes], highDollarOrder },
          );
        }
      },
    );

    it("gives a bank-account payment no assessment whatever the amounts and risk flags are", async () => {
      const prepared = prepareCardAuthenticationScenario({
        paymentMethodCategory: "bank-account",
        cardCharge: "300.00",
        largestSellerPayout: "300.00",
        risk: allRiskFlags,
        resolveCardAuthenticationPolicy: revisedTo({ highPaymentAmount: "0.01", highSellerExposureAmount: "0.01" }),
      });

      const payment = await prepared.createPayment();

      expect(prepared.processorGateway.createPaymentSession).toHaveBeenCalledWith(
        expect.objectContaining({ paymentMethodCategory: "bank-account", amount: "300.00", cardAuthentication: null }),
      );
      expect(payment).toMatchObject({ three_d_secure_request: null, three_d_secure_reason_codes: [] });
    });

    it("gives a card payment fully covered by balance credit no assessment", async () => {
      const prepared = prepareCardAuthenticationScenario({
        cardCharge: "0.00",
        largestSellerPayout: "300.00",
        risk: allRiskFlags,
        resolveCardAuthenticationPolicy: revisedTo({ highPaymentAmount: "0.01", highSellerExposureAmount: "0.01" }),
      });

      const payment = await prepared.createPayment();

      expect(prepared.processorGateway.createPaymentSession).not.toHaveBeenCalled();
      expect(payment).toMatchObject({
        processor_amount: "0.00",
        three_d_secure_request: null,
        three_d_secure_reason_codes: [],
      });
    });

    it("rejects payment creation before any reservation, spend hold or processor call when the policy cannot be resolved", async () => {
      const reservationInserts = (db: ReturnType<typeof createOrderInputDb>) =>
        db.query.mock.calls.filter(([sql]) => sql.includes("INSERT INTO payments_payment_creation_reservations"));

      const failure = new Error("synthetic policy read failure");
      const rejecting = prepareCardAuthenticationScenario({
        cardCharge: "250.00",
        resolveCardAuthenticationPolicy: vi.fn(async (): Promise<CardAuthenticationPolicyValue> => {
          throw failure;
        }),
      });

      await expect(rejecting.createPayment()).rejects.toBe(failure);

      expect(reservationInserts(rejecting.db)).toEqual([]);
      expect(rejecting.placeSpendHold).not.toHaveBeenCalled();
      expect(rejecting.processorGateway.createCustomer).not.toHaveBeenCalled();
      expect(rejecting.processorGateway.createPaymentSession).not.toHaveBeenCalled();
      expect(rejecting.readAllEvents()).toEqual([]);

      // The same payment with a readable policy does reach each of those steps.
      const resolving = prepareCardAuthenticationScenario({
        cardCharge: "250.00",
        resolveCardAuthenticationPolicy: revisedTo(cardAuthenticationPolicy.defaultValue),
      });
      await resolving.createPayment();
      expect(reservationInserts(resolving.db)).toHaveLength(1);
      expect(resolving.placeSpendHold).toHaveBeenCalledTimes(1);
      expect(resolving.processorGateway.createCustomer).toHaveBeenCalledTimes(1);
      expect(resolving.processorGateway.createPaymentSession).toHaveBeenCalledTimes(1);
    });

    it("leaves no compiled 3DS amount in the payment runtime", () => {
      const source = readFileSync(new URL("./runtime.ts", import.meta.url), "utf8");
      expect(source).not.toContain("250.00");
      expect(source).not.toContain("THREE_D_SECURE_PAYMENT_AMOUNT_THRESHOLD");
    });
  });

  it("keeps guest payments customer-less", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createOrderInputDb() as never,
      processorGateway,
    });
    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });

    await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        isGuestCheckout: true,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
      },
      context,
    );

    expect(processorGateway.createCustomer).not.toHaveBeenCalled();
    expect(processorGateway.createPaymentSession).toHaveBeenCalledWith(
      expect.objectContaining({ providerCustomerReference: null }),
    );
  });

  it("reuses the account provider customer mapping on payment retries", async () => {
    const processorGateway = createProcessorGateway();
    const services = createPaymentRuntime({
      eventStore: createUnusedEventStore(),
      checkpointStore: createCheckpointStore(),
      db: createOrderInputDb() as never,
      processorGateway,
    });

    await expect(services.ensureProviderCustomer({ accountId: "acc_buyer" as never })).resolves.toMatchObject({
      provider_customer_reference: "cus_buyer",
    });
    await expect(services.ensureProviderCustomer({ accountId: "acc_buyer" as never })).resolves.toMatchObject({
      provider_customer_reference: "cus_buyer",
    });

    expect(processorGateway.createCustomer).toHaveBeenCalledTimes(1);
    expect(processorGateway.createCustomer).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "payments:account:acc_buyer:stripe:customer" }),
    );
  });

  it("applies available balance credit and creates an external payment for the remainder", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const balanceCreditResolver = {
      resolveBalanceCredit: vi.fn(async () => ({
        requestedAmount: "10.00",
        appliedAmount: "10.00",
        remainingExternalAmount: "14.99",
      })),
    };
    const db = createOrderInputDb();
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
      balanceCreditResolver,
    });

    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      requestedBalanceCreditAmount: "10.00",
      paymentMethodCategory: "card",
    });
    const result = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        requestedBalanceCreditAmount: "10.00",
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
        sourceContext: "checkout",
        sourceReferenceId: "chk_1",
      },
      context,
    );

    expect(balanceCreditResolver.resolveBalanceCredit).toHaveBeenCalledWith({
      buyerAccountId: "acc_buyer",
      buyerUserId: "usr_1",
      currencyCode: "usd",
      requestedAmount: "10.00",
      orderTotalAmount: "24.99",
    });
    expect(processorGateway.createPaymentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: "15.75",
        paymentMethodCategory: "card",
      }),
    );
    const providerOperationCall = db.query.mock.calls.find(([sql]) =>
      String(sql).includes("INSERT INTO payments_provider_operations"),
    );
    expect(providerOperationCall).toBeTruthy();
    expect(String(providerOperationCall![0])).not.toContain("request_json");
    const providerOperationParams = providerOperationCall![1] as readonly unknown[];
    expect(providerOperationParams).toHaveLength(8);
    expect(JSON.stringify(providerOperationParams)).not.toContain("clientRiskContext");
    expect(JSON.stringify(providerOperationParams)).not.toContain("savedCheckoutInstrument");
    expect(db.query.mock.invocationCallOrder[db.query.mock.calls.indexOf(providerOperationCall!)]).toBeLessThan(
      processorGateway.createPaymentSession.mock.invocationCallOrder[0],
    );
    expect(result).toMatchObject({
      amount: "25.75",
      balance_credit_amount: "10.00",
      processor_amount: "15.75",
      marketplace_checkout_fee_amount: "0.76",
      seller_payout_amount: "24.49",
      seller_payouts: [
        {
          orderId: "ord_1",
          sellerAccountId: "acc_seller",
          sellerItemNetAmount: "23.49",
          shippingAllowanceAmount: "1.00",
          sellerShippingPayoutAmount: "1.00",
          sellerPayoutAmount: "24.49",
        },
      ],
      status: "pending-confirmation",
    });
    expect(readAllEvents()[0]?.payload).toMatchObject({
      sellerPayoutAmount: "24.49",
      sellerPayouts: [
        {
          orderId: "ord_1",
          sellerAccountId: "acc_seller",
          sellerItemNetAmount: "23.49",
          shippingAllowanceAmount: "1.00",
          sellerShippingPayoutAmount: "1.00",
          sellerPayoutAmount: "24.49",
        },
      ],
    });
    expect(readAllEvents().map((event) => event.eventType)).toEqual(attachedCreationEvents);
  });

  it("rejects a checkout that loses the concurrent race for its applied balance and releases the partial hold", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const retireSpendHold = vi.fn(async () => "released" as const);
    const balanceCreditResolver = {
      resolveBalanceCredit: vi.fn(async () => ({
        requestedAmount: "10.00",
        appliedAmount: "10.00",
        remainingExternalAmount: "14.99",
      })),
      // A rival checkout already reserved the balance: only 4.00 of the quoted
      // 10.00 could be held. The payment must not proceed applying 10.00.
      placeSpendHold: vi.fn(async () => ({ heldAmount: "4.00" })),
      retireSpendHold,
    };
    const db = createOrderInputDb();
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
      balanceCreditResolver,
    });

    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      requestedBalanceCreditAmount: "10.00",
      paymentMethodCategory: "card",
    });

    await expect(
      services.createAccountPayment(
        {
          accountId: "acc_buyer" as never,
          orderIds: ["ord_1" as never],
          requestedBalanceCreditAmount: "10.00",
          paymentMethodCategory: "card",
          marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
          sourceContext: "checkout",
          sourceReferenceId: "chk_1",
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "balance_credit_reserved_concurrently" });

    // No payment is created and the processor is never touched: the same $10
    // cannot be spent by this checkout.
    expect(processorGateway.createPaymentSession).not.toHaveBeenCalled();
    expect(readAllEvents().filter((event) => event.eventType === "payments.payment-created")).toHaveLength(0);
    // The partial hold we placed is released so it does not leak.
    expect(retireSpendHold).toHaveBeenCalledWith(
      expect.objectContaining({ buyerAccountId: "acc_buyer", reason: "payment-cancelled" }),
      context,
    );
  });

  it("surfaces a wallet-terms-not-accepted reason on preview without blocking the overall checkout", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const balanceCreditResolver = {
      resolveBalanceCredit: vi.fn(async () => ({
        requestedAmount: "10.00",
        appliedAmount: "0.00",
        remainingExternalAmount: "24.99",
        blockedReason: "wallet-terms-not-accepted",
      })),
    };
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createOrderInputDb() as never,
      processorGateway,
      balanceCreditResolver,
    });

    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      requestedBalanceCreditAmount: "10.00",
      paymentMethodCategory: "card",
    });

    expect(status.wallet_credit.applied_amount).toBe("0.00");
    expect(status.can_start_payment).toBe(true);
    expect(status.unavailable_reasons).toContain("wallet-terms-not-accepted");
    expect(status.unavailable_reason_details).toContainEqual(
      expect.objectContaining({
        code: "wallet-terms-not-accepted",
        message: expect.stringContaining("Your agreements"),
      }),
    );
  });

  it("does not surface a wallet-terms reason when the buyer did not request balance credit", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const balanceCreditResolver = {
      resolveBalanceCredit: vi.fn(async () => ({
        requestedAmount: "0.00",
        appliedAmount: "0.00",
        remainingExternalAmount: "24.99",
        blockedReason: null,
      })),
    };
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createOrderInputDb() as never,
      processorGateway,
      balanceCreditResolver,
    });

    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });

    expect(status.unavailable_reasons).toEqual([]);
  });

  it("emits only native facts when balance credit covers the full amount", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createOrderInputDb() as never,
      processorGateway,
      balanceCreditResolver: {
        resolveBalanceCredit: vi.fn(async () => ({
          requestedAmount: "24.99",
          appliedAmount: "24.99",
          remainingExternalAmount: "0.00",
        })),
      },
    });

    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      requestedBalanceCreditAmount: "24.99",
      paymentMethodCategory: "platform-credit",
    });
    const result = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        requestedBalanceCreditAmount: "24.99",
        paymentMethodCategory: "platform-credit",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
      },
      context,
    );

    expect(processorGateway.createPaymentSession).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      amount: "24.99",
      balance_credit_amount: "24.99",
      processor_amount: "0.00",
      processor_status: "balance-credit-captured",
      seller_payout_amount: "24.49",
      status: "captured",
    });
    expect(readAllEvents().at(-1)?.payload).toMatchObject({
      sellerPayoutAmount: "24.49",
      sellerPayouts: [
        expect.objectContaining({
          orderId: "ord_1",
          shippingAllowanceAmount: "1.00",
          sellerShippingPayoutAmount: "1.00",
        }),
      ],
    });
    expect(readAllEvents().map((event) => event.eventType)).toEqual([
      ...attachedCreationEvents,
      "payments.payment-captured",
    ]);
    expect(readAllEvents().at(-1)).toMatchObject({
      eventType: "payments.payment-captured",
      payload: { paymentId: result.payment_id, buyerAccountId: "acc_buyer", sourceContext: null },
    });
  });

  it("resolves the checkout processing-fee policy from the injected resolver and re-quotes stale fees after a mid-session revision", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    let policy = {
      value: {
        enabledJurisdictions: ["US"],
        base: { percentageBps: 290, fixedAmount: "0.30" },
        methodAdjustments: [
          { paymentMethodCategory: "card" as const, percentageBpsDelta: 0, fixedAmountDelta: "0.00" },
          { paymentMethodCategory: "bank-account" as const, percentageBpsDelta: -240, fixedAmountDelta: "-0.30" },
          { paymentMethodCategory: "platform-credit" as const, percentageBpsDelta: -290, fixedAmountDelta: "-0.30" },
        ],
      },
      source: "policy" as const,
      documentId: "pol_checkout_fee_1",
      effectiveFrom: "2026-01-01T00:00:00.000Z",
      resolvedAt: "2026-01-01T00:00:00.000Z",
    };
    const checkoutProcessingFeePolicyResolver = {
      resolveCheckoutProcessingFeePolicy: vi.fn(async () => policy),
    };
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createOrderInputDb() as never,
      processorGateway,
      checkoutProcessingFeePolicyResolver,
    });

    const statusBeforeRevision = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });
    expect(statusBeforeRevision.marketplace_checkout_fee).toMatchObject({
      marketplace_checkout_fee_amount: "1.06",
      total_amount: "26.05",
    });
    expect(checkoutProcessingFeePolicyResolver.resolveCheckoutProcessingFeePolicy).toHaveBeenCalled();

    // An admin revises the checkout processing-fee policy mid-session.
    policy = {
      ...policy,
      value: {
        enabledJurisdictions: ["US"],
        base: { percentageBps: 350, fixedAmount: "0.35" },
        methodAdjustments: [
          { paymentMethodCategory: "card" as const, percentageBpsDelta: 0, fixedAmountDelta: "0.00" },
          { paymentMethodCategory: "bank-account" as const, percentageBpsDelta: -300, fixedAmountDelta: "-0.35" },
          { paymentMethodCategory: "platform-credit" as const, percentageBpsDelta: -350, fixedAmountDelta: "-0.35" },
        ],
      },
      documentId: "pol_checkout_fee_2",
    };

    // Paying with the pre-revision fingerprint is rejected as stale -- the
    // 409 `fee_quote_stale` flow the checkout route already maps to a
    // re-quote-required response.
    await expect(
      services.createAccountPayment(
        {
          accountId: "acc_buyer" as never,
          orderIds: ["ord_1" as never],
          currencyCode: "usd",
          paymentMethodCategory: "card",
          marketplaceCheckoutFeeQuoteFingerprint: statusBeforeRevision.marketplace_checkout_fee.quote_fingerprint,
        },
        context,
      ),
    ).rejects.toThrow(/^fee_quote_stale:/);

    // Re-quoting picks up the revised policy...
    const statusAfterRevision = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });
    expect(statusAfterRevision.marketplace_checkout_fee).toMatchObject({
      marketplace_checkout_fee_amount: "1.27",
      total_amount: "26.26",
    });
    expect(statusAfterRevision.marketplace_checkout_fee.quote_fingerprint).not.toBe(
      statusBeforeRevision.marketplace_checkout_fee.quote_fingerprint,
    );

    // ...and paying with the fresh fingerprint succeeds.
    const payment = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        currencyCode: "usd",
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: statusAfterRevision.marketplace_checkout_fee.quote_fingerprint,
      },
      context,
    );
    expect(payment.amount).toBe("26.26");

    const publishedPolicy = await services.getMarketplaceCheckoutFeePolicy();
    expect(publishedPolicy).toMatchObject({
      base: { percentage_bps: 350, fixed_amount: "0.35" },
      effective_at: "2026-01-01T00:00:00.000Z",
    });
  });

  it("falls back to the compiled checkout processing-fee policy when the resolver reports no active document", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const checkoutProcessingFeePolicyResolver = {
      resolveCheckoutProcessingFeePolicy: vi.fn(async () => ({
        value: {
          enabledJurisdictions: ["US"],
          base: { percentageBps: 290, fixedAmount: "0.30" },
          methodAdjustments: [
            { paymentMethodCategory: "card" as const, percentageBpsDelta: 0, fixedAmountDelta: "0.00" },
            { paymentMethodCategory: "bank-account" as const, percentageBpsDelta: -240, fixedAmountDelta: "-0.30" },
            { paymentMethodCategory: "platform-credit" as const, percentageBpsDelta: -290, fixedAmountDelta: "-0.30" },
          ],
        },
        source: "fallback" as const,
        documentId: null,
        effectiveFrom: null,
        resolvedAt: "2026-01-01T00:00:00.000Z",
      })),
    };
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createOrderInputDb() as never,
      processorGateway,
      checkoutProcessingFeePolicyResolver,
    });

    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });

    // Byte-identical to the compiled defaults: an empty policy table (no
    // active document) never breaks the checkout hot path.
    expect(status.marketplace_checkout_fee).toMatchObject({
      marketplace_checkout_fee_amount: "1.06",
      total_amount: "26.05",
      quote_fingerprint: "marketplace-checkout-fee-v1|card|24.99|0.00|24.99|1.06|26.05|26.05",
    });

    const publishedPolicy = await services.getMarketplaceCheckoutFeePolicy();
    expect(publishedPolicy).toMatchObject({
      base: { percentage_bps: 290, fixed_amount: "0.30" },
      effective_at: "2026-05-03T00:00:00.000Z",
    });
  });

  it("quotes checkout status, payment creation and the published policy from the wired resolver's value", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createOrderInputDb() as never,
      processorGateway,
      checkoutProcessingFeePolicyResolver: checkoutProcessingFeePolicyResolverFor(
        quotedCheckoutProcessingFeePolicyValue,
      ),
    });

    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });
    expect(status.marketplace_checkout_fee).toMatchObject({
      marketplace_checkout_fee_amount: "1.06",
      total_amount: "26.05",
      quote_fingerprint: "marketplace-checkout-fee-v1|card|24.99|0.00|24.99|1.06|26.05|26.05",
    });
    expect(status.payment_method_quotes.map((quote) => quote.quote_fingerprint)).toEqual([
      "marketplace-checkout-fee-v1|card|24.99|0.00|24.99|1.06|26.05|26.05",
      "marketplace-checkout-fee-v1|bank-account|24.99|0.00|24.99|0.13|25.12|25.12",
      "marketplace-checkout-fee-v1|platform-credit|24.99|0.00|24.99|0.00|24.99|24.99",
    ]);

    const preview = await services.previewCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      amount: "24.99",
      paymentMethodCategory: "card",
    });
    expect(preview.marketplace_checkout_fee.quote_fingerprint).toBe(
      "marketplace-checkout-fee-v1|card|24.99|0.00|24.99|1.06|26.05|26.05",
    );

    const payment = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        currencyCode: "usd",
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
      },
      context,
    );
    expect(payment.amount).toBe("26.05");
    expect(processorGateway.createPaymentSession).toHaveBeenCalledWith(expect.objectContaining({ amount: "26.05" }));

    await expect(services.getMarketplaceCheckoutFeePolicy()).resolves.toMatchObject({
      policy_version: "marketplace-checkout-fee-v1",
      effective_at: "2026-01-01T00:00:00.000Z",
      base: { percentage_bps: 290, fixed_amount: "0.30" },
      method_adjustments: [
        { payment_method_category: "card", resulting_percentage_bps: 290, resulting_fixed_amount: "0.30" },
        { payment_method_category: "bank-account", resulting_percentage_bps: 50, resulting_fixed_amount: "0.00" },
        { payment_method_category: "platform-credit", resulting_percentage_bps: 0, resulting_fixed_amount: "0.00" },
      ],
    });
  });

  it("refuses every Marketplace Checkout Fee quote when no policy resolver is wired and creates no payment", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createOrderInputDb() as never,
      processorGateway,
      checkoutProcessingFeePolicyResolver: undefined,
    });
    const quotingOperations: readonly (() => Promise<unknown>)[] = [
      () =>
        services.getCheckoutStatus({
          buyerUserId: "usr_1",
          accountId: "acc_buyer" as never,
          orderIds: ["ord_1" as never],
          paymentMethodCategory: "card",
        }),
      () =>
        services.previewCheckoutStatus({
          buyerUserId: "usr_1",
          accountId: "acc_buyer" as never,
          amount: "24.99",
          paymentMethodCategory: "card",
        }),
      () => services.getMarketplaceCheckoutFeePolicy(),
      () =>
        services.createAccountPayment(
          {
            accountId: "acc_buyer" as never,
            orderIds: ["ord_1" as never],
            currencyCode: "usd",
            paymentMethodCategory: "card",
            marketplaceCheckoutFeeQuoteFingerprint:
              "marketplace-checkout-fee-v1|card|24.99|0.00|24.99|1.06|26.05|26.05",
          },
          context,
        ),
    ];

    for (const quote of quotingOperations) {
      const error = await quote().then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(MarketplaceCheckoutFeePolicyUnavailableError);
      expect(error).toBeInstanceOf(PaymentsDomainError);
      expect(error).toMatchObject({ code: "marketplace_checkout_fee_policy_unavailable" });
    }
    expect(processorGateway.createPaymentSession).not.toHaveBeenCalled();
    expect(readAllEvents()).toEqual([]);
  });

  it("uses an explicit relative return path for processor payment sessions", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createOrderInputDb() as never,
      processorGateway,
    });

    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "bank-account",
    });
    const result = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "bank-account",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
        returnUrlBase: "https://market.test",
        returnUrlPath: "/checkout/payments/:paymentId",
      },
      context,
    );

    expect(processorGateway.createPaymentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentMethodCategory: "bank-account",
        returnUrl: `https://market.test/checkout/payments/${result.payment_id}`,
      }),
    );
  });

  it("validates and passes a saved checkout instrument to the processor", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const db = createOrderInputDb({
      savedCheckoutInstrumentRows: [
        {
          instrument_id: "sci_card_1",
          account_id: "acc_buyer",
          payment_method_category: "card",
          provider: "stripe",
          provider_customer_reference: "cus_buyer",
          provider_reference: "pm_card_1",
          display_label: "Visa ending in 4242",
          confirmation_experience: "off-session-token",
          readiness: "ready",
          allow_redisplay: "always",
          consent_id: "consent_1",
          consent_text: "Save for future checkout.",
          removed_at: null,
          is_default: true,
          created_at: "2026-04-29T00:00:00.000Z",
          updated_at: "2026-04-29T00:00:00.000Z",
        },
      ],
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });

    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });
    const result = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
        savedCheckoutInstrumentId: "sci_card_1",
      },
      context,
    );

    expect(processorGateway.createPaymentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        savedCheckoutInstrument: {
          instrumentId: "sci_card_1",
          providerCustomerReference: "cus_buyer",
          providerReference: "pm_card_1",
          confirmationExperience: "off-session-token",
          paymentMethodCategory: "card",
        },
      }),
    );
    expect(result.saved_checkout_instrument_id).toBe("sci_card_1");
    expect(readAllEvents()[0]?.payload).toMatchObject({
      savedCheckoutInstrumentId: "sci_card_1",
    });
  });

  it.each(["setup-required", "removed"])(
    "refuses to pay for an order with a stored bank account that is %s",
    async (readiness) => {
      const { eventStore, readAllEvents } = createInMemoryEventStore();
      const processorGateway = createProcessorGateway();
      const services = createPaymentRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: createOrderInputDb({
          savedCheckoutInstrumentRows: [
            {
              instrument_id: "sci_bank_1",
              account_id: "acc_buyer",
              payment_method_category: "bank-account",
              provider: "stripe",
              provider_customer_reference: "cus_buyer",
              provider_reference: "pm_bank_1",
              confirmation_experience: "off-session-token",
              readiness,
            },
          ],
        }) as never,
        processorGateway,
      });
      const input = {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "bank-account" as const,
      };
      const status = await services.getCheckoutStatus({ ...input, buyerUserId: "usr_1" });
      await expect(
        services.createAccountPayment(
          {
            ...input,
            marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
            savedCheckoutInstrumentId: "sci_bank_1",
          },
          context,
        ),
      ).rejects.toThrow("Saved checkout instrument is not ready for checkout.");
      expect(processorGateway.createPaymentSession).not.toHaveBeenCalled();
      expect(readAllEvents()).toEqual([]);
    },
  );

  it.each(["lost-reply", "definite-rejection"])(
    "keeps the original saved-card Payment and key after %s",
    async (outcome) => {
      const { eventStore, readAllEvents } = createInMemoryEventStore();
      const gateway = createProcessorGateway();
      gateway.createPaymentSession.mockImplementationOnce(async () => {
        if (outcome === "lost-reply") throw new Error("Synthetic acceptance with lost response");
        throw new PaymentCreateRejected({
          status: 402,
          type: "card_error",
          code: "card_declined",
          paymentIntentId: "pi_synthetic_rejected",
          paymentIntentStatus: "requires_payment_method",
        });
      });
      const db = createOrderInputDb({
        savedCheckoutInstrumentRows: [
          {
            instrument_id: "sci_synthetic_card",
            account_id: "acc_buyer",
            payment_method_category: "card",
            provider: "stripe",
            provider_customer_reference: "cus_synthetic_card",
            provider_reference: "pm_synthetic_card",
            confirmation_experience: "off-session-token",
            readiness: "ready",
            consent_id: "consent_synthetic_card",
            removed_at: null,
          },
        ],
      });
      const balanceCreditResolver = {
        resolveBalanceCredit: async () => ({
          requestedAmount: "10.00",
          appliedAmount: "10.00",
          remainingExternalAmount: "14.99",
        }),
        placeSpendHold: vi.fn(async () => ({ heldAmount: "10.00" })),
        releaseSpendHold: vi.fn(async () => undefined),
        setSpendHoldExpiry: vi.fn(async () => undefined),
      };
      const services = createPaymentRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: db as never,
        processorGateway: gateway,
        balanceCreditResolver,
      });
      const input = {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        requestedBalanceCreditAmount: "10.00",
        paymentMethodCategory: "card" as const,
        savedCheckoutInstrumentId: "sci_synthetic_card",
      };
      const status = await services.getCheckoutStatus({ ...input, buyerUserId: "usr_1" });
      const request = {
        ...input,
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
      };
      await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
        code: outcome === "lost-reply" ? "payment_creation_in_progress" : "payment_creation_rejected",
      });
      const first = gateway.createPaymentSession.mock.calls[0]![0];
      expect(readAllEvents()[0]?.payload).toMatchObject({ paymentId: first.paymentId, wireKey: first.idempotencyKey });
      if (outcome === "definite-rejection") {
        expect(readAllEvents()[1]?.payload).toMatchObject({ processorPaymentReference: "pi_synthetic_rejected" });
        expect(balanceCreditResolver.releaseSpendHold).toHaveBeenCalledOnce();
        const second = await services.createAccountPayment(request, context);
        expect(second.payment_id).not.toBe(first.paymentId);
        expect(gateway.createPaymentSession.mock.calls[1]![0].idempotencyKey).not.toBe(first.idempotencyKey);
        return;
      }
      await expect(services.createAccountPayment(request, context)).rejects.toMatchObject({
        code: "payment_creation_in_progress",
      });
      expect(balanceCreditResolver.placeSpendHold).toHaveBeenCalledOnce();
      expect(balanceCreditResolver.releaseSpendHold).not.toHaveBeenCalled();
      expect(gateway.createPaymentSession).toHaveBeenCalledOnce();
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
      try {
        await services.scanPaymentsNeedingReconciliation(undefined, context);
        await expect(services.createAccountPayment(request, context)).resolves.toMatchObject({
          payment_id: first.paymentId,
        });
        expect(gateway.createPaymentSession).toHaveBeenCalledTimes(2);
        expect(gateway.createPaymentSession.mock.calls[1]![0]).toEqual(first);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("uses the buyer's chosen default saved checkout instrument for fast-path payment creation", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const db = createOrderInputDb({
      savedCheckoutInstrumentRows: [
        {
          instrument_id: "sci_card_1",
          account_id: "acc_buyer",
          payment_method_category: "card",
          provider: "stripe",
          provider_customer_reference: "cus_buyer",
          provider_reference: "pm_card_1",
          display_label: "Visa ending in 4242",
          confirmation_experience: "off-session-token",
          readiness: "ready",
          allow_redisplay: "always",
          consent_id: "consent_1",
          consent_text: "Save for future checkout.",
          removed_at: null,
          is_default: false,
          created_at: "2026-04-29T00:00:00.000Z",
          updated_at: "2026-04-29T00:00:00.000Z",
        },
        {
          instrument_id: "sci_card_2",
          account_id: "acc_buyer",
          payment_method_category: "card",
          provider: "stripe",
          provider_customer_reference: "cus_buyer",
          provider_reference: "pm_card_2",
          display_label: "Mastercard ending in 4444",
          confirmation_experience: "off-session-token",
          readiness: "ready",
          allow_redisplay: "always",
          consent_id: "consent_2",
          consent_text: "Save for future checkout.",
          removed_at: null,
          is_default: true,
          created_at: "2026-04-30T00:00:00.000Z",
          updated_at: "2026-04-30T00:00:00.000Z",
        },
      ],
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });

    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });
    await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
        savedCheckoutInstrumentId: "sci_card_2",
      },
      context,
    );

    expect(processorGateway.createPaymentSession).toHaveBeenCalledWith(
      expect.objectContaining({
        savedCheckoutInstrument: expect.objectContaining({
          instrumentId: "sci_card_2",
          providerReference: "pm_card_2",
        }),
      }),
    );
  });

  it.each(["limited", "unavailable"] as const)(
    "prevents saved-card gateway calls when the shared decline store is %s",
    async (outcome) => {
      const check = vi.fn(async () => {
        if (outcome === "unavailable") throw new Error("synthetic private database detail");
        return { retryAfterSeconds: 42 };
      });
      const creationGateway = createProcessorGateway();
      const creationRuntime = createPaymentRuntime({
        cardDeclineStore: { check, record: vi.fn(async () => undefined) },
        eventStore: createInMemoryEventStore().eventStore,
        checkpointStore: createCheckpointStore(),
        db: createOrderInputDb({
          savedCheckoutInstrumentRows: [
            {
              instrument_id: "sci_declined_card",
              account_id: "acc_buyer",
              payment_method_category: "card",
              provider: "stripe",
              provider_customer_reference: "cus_buyer",
              provider_reference: "pm_declined_saved",
              provider_fingerprint: "fp_declined_card",
              display_label: "Visa ending in 0002",
              confirmation_experience: "off-session-token",
              readiness: "ready",
              allow_redisplay: "always",
              consent_id: "consent_declined",
              consent_text: "Save for future checkout.",
              removed_at: null,
              is_default: true,
              created_at: "2026-04-29T00:00:00.000Z",
              updated_at: "2026-04-29T00:00:00.000Z",
            },
          ],
        }) as never,
        processorGateway: creationGateway,
      });
      const status = await creationRuntime.getCheckoutStatus({
        buyerUserId: "usr_1",
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "card",
      });

      await expect(
        creationRuntime.createAccountPayment(
          {
            accountId: "acc_buyer" as never,
            orderIds: ["ord_1" as never],
            paymentMethodCategory: "card",
            marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
            savedCheckoutInstrumentId: "sci_declined_card",
          },
          context,
        ),
      ).rejects.toBeInstanceOf(
        outcome === "limited" ? PaymentsRateLimitExceededError : PaymentDeclineLimitUnavailableError,
      );
      expect(check).toHaveBeenCalledWith("fp_declined_card");
      expect(creationGateway.createPaymentSession).not.toHaveBeenCalled();
      expect(creationGateway.createCustomer).not.toHaveBeenCalled();
    },
  );

  it("makes the first consent-saved checkout instrument default", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    processorGateway.retrieveSetupSessionResult.mockResolvedValue({
      processorName: "stripe",
      processorSetupReference: "cs_setup",
      processorStatus: "complete",
      setupIntentReference: "seti_setup",
      savedPaymentMethod: {
        processorName: "stripe",
        providerCustomerReference: "cus_buyer",
        providerReference: "pm_card_1",
        paymentMethodCategory: "card",
        displayLabel: "Visa ending in 4242",
        readiness: "ready",
        allowRedisplay: "always",
        removed: false,
      },
    } as never);
    const db = createOrderInputDb();
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const setupSession = await services.createSavedCheckoutSetupSession(
      {
        accountId: "acc_buyer" as never,
        attemptId: "9a1d3c6e-2b4f-4e8a-8c1d-0f2e3a4b5c61",
        returnUrlBase: "https://app.test",
      },
      context,
    );

    const instrument = await services.reconcileSavedCheckoutSetupSession(
      {
        accountId: "acc_buyer" as never,
        setupReference: setupSession.setup_reference_id,
      },
      context,
    );

    expect(instrument).toMatchObject({
      provider_reference: "pm_card_1",
      is_default: true,
    });
    expect(db.readSavedCheckoutInstruments()).toEqual([
      expect.objectContaining({ provider_reference: "pm_card_1", is_default: true }),
    ]);
  });

  it("preserves the existing default when a second checkout instrument is consent-saved", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    processorGateway.retrieveSetupSessionResult
      .mockResolvedValueOnce({
        processorName: "stripe",
        processorSetupReference: "cs_setup",
        processorStatus: "complete",
        setupIntentReference: "seti_setup",
        savedPaymentMethod: {
          processorName: "stripe",
          providerCustomerReference: "cus_buyer",
          providerReference: "pm_card_1",
          paymentMethodCategory: "card",
          displayLabel: "Visa ending in 4242",
          readiness: "ready",
          allowRedisplay: "always",
          removed: false,
        },
      } as never)
      .mockResolvedValueOnce({
        processorName: "stripe",
        processorSetupReference: "cs_setup",
        processorStatus: "complete",
        setupIntentReference: "seti_setup",
        savedPaymentMethod: {
          processorName: "stripe",
          providerCustomerReference: "cus_buyer",
          providerReference: "pm_card_2",
          paymentMethodCategory: "card",
          displayLabel: "Mastercard ending in 4444",
          readiness: "ready",
          allowRedisplay: "always",
          removed: false,
        },
      } as never);
    const db = createOrderInputDb();
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const firstSetupSession = await services.createSavedCheckoutSetupSession(
      {
        accountId: "acc_buyer" as never,
        attemptId: "9a1d3c6e-2b4f-4e8a-8c1d-0f2e3a4b5c62",
        returnUrlBase: "https://app.test",
      },
      context,
    );
    await services.reconcileSavedCheckoutSetupSession(
      {
        accountId: "acc_buyer" as never,
        setupReference: firstSetupSession.setup_reference_id,
      },
      context,
    );
    const secondSetupSession = await services.createSavedCheckoutSetupSession(
      {
        accountId: "acc_buyer" as never,
        attemptId: "9a1d3c6e-2b4f-4e8a-8c1d-0f2e3a4b5c63",
        returnUrlBase: "https://app.test",
      },
      context,
    );

    const secondInstrument = await services.reconcileSavedCheckoutSetupSession(
      {
        accountId: "acc_buyer" as never,
        setupReference: secondSetupSession.setup_reference_id,
      },
      context,
    );

    expect(secondInstrument).toMatchObject({
      provider_reference: "pm_card_2",
      is_default: false,
    });
    expect(db.readSavedCheckoutInstruments()).toEqual([
      expect.objectContaining({ provider_reference: "pm_card_1", is_default: true }),
      expect.objectContaining({ provider_reference: "pm_card_2", is_default: false }),
    ]);
  });

  it.each([false, true])(
    "payments-cleanup preserves dormant detach and makes owner cleanup local (owner=%s)",
    async (owner) => {
      const { eventStore, readAllEvents } = createInMemoryEventStore();
      const processorGateway = createProcessorGateway();
      const db = createOrderInputDb({
        savedCheckoutInstrumentRows: [
          {
            instrument_id: "sci_agent_card",
            account_id: "acc_buyer",
            agent_grant_id: "lpa_1",
            payment_method_category: "card",
            provider: "stripe",
            provider_customer_reference: "cus_buyer",
            provider_reference: "pm_agent_card",
            provider_fingerprint: "fp_agent",
            display_label: "Visa ending in 4242",
            confirmation_experience: "off-session-token",
            readiness: "ready",
            allow_redisplay: "always",
            consent_id: "consent_1",
            consent_text: "Save this payment method",
            is_default: true,
            removed_at: null,
            created_at: "2026-07-09T00:00:00.000Z",
            updated_at: "2026-07-09T00:00:00.000Z",
          },
          {
            instrument_id: "sci_other_card",
            account_id: "acc_buyer",
            agent_grant_id: "lpa_2",
            payment_method_category: "card",
            provider: "stripe",
            provider_customer_reference: "cus_buyer",
            provider_reference: "pm_other_card",
            provider_fingerprint: "fp_other",
            display_label: "Visa ending in 1881",
            confirmation_experience: "off-session-token",
            readiness: "ready",
            allow_redisplay: "always",
            consent_id: "consent_2",
            consent_text: "Save this payment method",
            is_default: false,
            removed_at: null,
            created_at: "2026-07-09T00:00:00.000Z",
            updated_at: "2026-07-09T00:00:00.000Z",
          },
        ],
      });
      const services = createPaymentRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: db as never,
        processorGateway,
      });

      const result = await services.revokeSavedCheckoutInstrumentsForAgentGrant(
        {
          accountId: "acc_buyer" as never,
          agentGrantId: "lpa_1",
          revokedAt: "2026-07-09T01:00:00.000Z",
          ...(owner ? { operationId: "9dd29df4-7442-4f0b-9270-d3b1fd66ce32" } : {}),
        },
        context,
      );
      const replay = await services.revokeSavedCheckoutInstrumentsForAgentGrant(
        {
          accountId: "acc_buyer" as never,
          agentGrantId: "lpa_1",
          revokedAt: "2026-07-09T01:00:00.000Z",
          ...(owner ? { operationId: "9dd29df4-7442-4f0b-9270-d3b1fd66ce32" } : {}),
        },
        context,
      );

      expect(result).toEqual({ detached: owner ? 0 : 1, alreadyRemoved: 0, instrumentIds: ["sci_agent_card"] });
      expect(replay).toEqual({ detached: 0, alreadyRemoved: 0, instrumentIds: [] });
      expect(processorGateway.detachSavedPaymentMethod).toHaveBeenCalledTimes(owner ? 0 : 1);
      if (!owner) expect(processorGateway.detachSavedPaymentMethod).toHaveBeenCalledWith("pm_agent_card");
      const publication = expect.objectContaining({
        eventType: "payments.checkout-affordances-published",
        payload: expect.objectContaining({
          accountId: "acc_buyer",
          savedCheckoutInstruments: expect.arrayContaining([
            expect.objectContaining({ instrumentId: "sci_agent_card", readiness: "removed" }),
          ]),
        }),
      });
      // Owner cleanup records its completion with the publication. Without one, a repeat publishes again,
      // because the earlier run may have stopped before it did.
      expect(readAllEvents().filter((event) => event.eventType !== "payments.agent-grant-cleanup.completed")).toEqual(
        owner ? [publication] : [publication, publication],
      );
      expect(db.readSavedCheckoutInstruments()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            instrument_id: "sci_agent_card",
            readiness: "removed",
            is_default: false,
            removed_at: "2026-07-09T01:00:00.000Z",
          }),
          expect.objectContaining({
            instrument_id: "sci_other_card",
            readiness: "ready",
          }),
        ]),
      );
    },
  );

  it.each(["foreign", "partial", "default", "501"])(
    "payments-cleanup preserves foreign T1 and repairs complete eligible pages: %s",
    async (scenario) => {
      const revokedAt = "2026-07-09T01:00:00.000Z";
      const prior = "2026-07-01T00:00:00.000Z";
      const rows = Array.from({ length: scenario === "501" ? 501 : 1 }, (_, index) => ({
        instrument_id: `sci_${String(index).padStart(4, "0")}`,
        account_id: "acc_buyer",
        agent_grant_id: "lpa_1",
        payment_method_category: "card",
        provider: "stripe",
        provider_customer_reference: "synthetic-customer",
        provider_reference: `synthetic-method-${index}`,
        provider_fingerprint: null,
        display_label: "Synthetic card",
        confirmation_experience: "off-session-token",
        readiness: scenario === "501" ? "ready" : "removed",
        allow_redisplay: "always",
        consent_id: "synthetic-consent",
        consent_text: "Synthetic consent",
        is_default: scenario === "default",
        removed_at: scenario === "foreign" ? prior : scenario === "501" ? null : revokedAt,
        created_at: prior,
        updated_at: prior,
      }));
      const { eventStore, readAllEvents } = createInMemoryEventStore();
      const processorGateway = createProcessorGateway();
      const db = createOrderInputDb({ savedCheckoutInstrumentRows: rows });
      const services = createPaymentRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: db as never,
        processorGateway,
      });
      const result = await services.revokeSavedCheckoutInstrumentsForAgentGrant(
        {
          accountId: "acc_buyer" as never,
          agentGrantId: "lpa_1",
          revokedAt,
          operationId: "9dd29df4-7442-4f0b-9270-d3b1fd66ce32",
        },
        context,
      );
      expect(result.instrumentIds).toHaveLength(scenario === "foreign" ? 0 : rows.length);
      expect(result.alreadyRemoved).toBe(["partial", "default"].includes(scenario) ? 1 : 0);
      expect(processorGateway.detachSavedPaymentMethod).not.toHaveBeenCalled();
      expect(db.readSavedCheckoutInstruments()).toEqual(
        rows.map((row) =>
          expect.objectContaining({
            instrument_id: row.instrument_id,
            readiness: "removed",
            is_default: false,
            removed_at: scenario === "foreign" ? prior : revokedAt,
          }),
        ),
      );
      const removals = db.query.mock.calls.filter(([sql]) => sql.includes("WITH removed AS"));
      expect(removals).toHaveLength(scenario === "foreign" ? 0 : rows.length);
      // 501 methods do not fit in one event, so they are published in several, each method once.
      const publications = readAllEvents().slice(0, -1);
      expect(publications).toHaveLength(scenario === "501" ? 3 : 1);
      expect(publications.every((event) => event.eventType === "payments.checkout-affordances-published")).toBe(true);
      expect(
        publications.flatMap((event) =>
          (
            event.payload as unknown as { savedCheckoutInstruments: { instrumentId: string }[] }
          ).savedCheckoutInstruments.map((instrument) => instrument.instrumentId),
        ),
      ).toEqual(rows.map((row) => row.instrument_id));
      expect(readAllEvents().at(-1)?.eventType).toBe("payments.agent-grant-cleanup.completed");
      if (scenario === "501") expect(db.query.mock.calls.filter(([sql]) => sql.includes("LIMIT 500"))).toHaveLength(2);
    },
  );

  it("payments-cleanup refuses absent atomic publication wiring before local effects", async () => {
    const memory = createInMemoryEventStore();
    const db = createOrderInputDb();
    const services = createPaymentRuntime({
      eventStore: { ...memory.eventStore, appendToStreams: undefined },
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway: createProcessorGateway(),
    });
    await expect(
      services.revokeSavedCheckoutInstrumentsForAgentGrant(
        {
          accountId: "acc_buyer" as never,
          agentGrantId: "lpa_1",
          revokedAt: "2026-07-09T01:00:00.000Z",
          operationId: "9dd29df4-7442-4f0b-9270-d3b1fd66ce32",
        },
        context,
      ),
    ).rejects.toThrow("agent_grant_cleanup_wiring_missing");
    expect(db.query).not.toHaveBeenCalled();
  });

  it("detaches a late setup result instead of saving it when the agent grant was already revoked", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    processorGateway.retrieveSetupSessionResult.mockResolvedValue({
      processorName: "stripe",
      processorSetupReference: "cs_setup",
      processorStatus: "complete",
      setupIntentReference: "seti_setup",
      savedPaymentMethod: {
        processorName: "stripe",
        providerCustomerReference: "cus_buyer",
        providerReference: "pm_late_agent_card",
        paymentMethodCategory: "card",
        displayLabel: "Visa ending in 4242",
        readiness: "ready",
        allowRedisplay: "always",
        removed: false,
      },
    } as never);
    processorGateway.retrieveSavedPaymentMethod.mockImplementation(
      async () => (await processorGateway.retrieveSetupSessionResult()).savedPaymentMethod,
    );
    const db = createOrderInputDb();
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });

    const setup = await services.createSavedCheckoutSetupSession(
      {
        accountId: "acc_buyer" as never,
        attemptId: "9a1d3c6e-2b4f-4e8a-8c1d-0f2e3a4b5c64",
        returnUrlBase: "https://app.test",
        agentGrantId: "lpa_1",
      },
      context,
    );
    await services.revokeSavedCheckoutInstrumentsForAgentGrant(
      {
        accountId: "acc_buyer" as never,
        agentGrantId: "lpa_1",
        revokedAt: "2026-07-09T01:00:00.000Z",
      },
      context,
    );
    const instrument = await services.reconcileSavedCheckoutSetupSession(
      { accountId: "acc_buyer" as never, setupReference: setup.setup_reference_id },
      context,
    );

    expect(processorGateway.detachSavedPaymentMethod).toHaveBeenCalledWith(
      "pm_late_agent_card",
      "payments:revoked-grant-detach:pm_late_agent_card",
    );
    expect(instrument).toMatchObject({
      provider_reference: "pm_late_agent_card",
      agent_grant_id: "lpa_1",
      readiness: "removed",
      removed_at: "2026-07-09T01:00:00.000Z",
    });
    expect(db.readSavedCheckoutInstruments()).toEqual([
      expect.objectContaining({
        provider_reference: "pm_late_agent_card",
        readiness: "removed",
      }),
    ]);
  });

  it.each([false, true])(
    "orders a save and a revocation on one account, so a method saved for a revoked grant ends removed (owner=%s)",
    async (owner) => {
      const { eventStore } = createInMemoryEventStore();
      const processorGateway = createProcessorGateway();
      processorGateway.retrieveSetupSessionResult.mockResolvedValue({
        processorName: "stripe",
        processorSetupReference: "cs_setup",
        processorStatus: "complete",
        setupIntentReference: "seti_setup",
        savedPaymentMethod: {
          processorName: "stripe",
          providerCustomerReference: "cus_buyer",
          providerReference: "pm_concurrent_agent_card",
          paymentMethodCategory: "card",
          displayLabel: "Visa ending in 4242",
          readiness: "ready",
          allowRedisplay: "always",
          removed: false,
        },
      } as never);
      const db = createOrderInputDb();
      const query = db.query as PgTransactionalPool["query"];
      // The advisory lock excludes here as it does in PostgreSQL: one holder per key until its
      // transaction ends.
      const held = new Map<string, Promise<void>>();
      const grantRead = createDeferred();
      const lockWaited = createDeferred();
      const saveMayContinue = createDeferred();
      const services = createPaymentRuntime(
        { eventStore, checkpointStore: createCheckpointStore(), db: db as never, processorGateway },
        {
          query,
          async connect() {
            const releases: Array<() => void> = [];
            return {
              async query<Row>(sql: string, values?: readonly unknown[]) {
                if (sql.includes("pg_advisory_xact_lock")) {
                  const key = String(values?.[0]);
                  while (held.has(key)) {
                    lockWaited.resolve();
                    await held.get(key);
                  }
                  const release = createDeferred();
                  held.set(key, release.promise);
                  releases.push(() => {
                    held.delete(key);
                    release.resolve();
                  });
                }
                if (sql === "COMMIT" || sql === "ROLLBACK") for (const release of releases.splice(0)) release();
                const result = await query<Row>(sql, values);
                if (sql.includes("FROM payments_revoked_agent_grants")) {
                  grantRead.resolve();
                  await saveMayContinue.promise;
                }
                return result;
              },
              release: () => undefined,
            };
          },
        },
      );
      const setup = await services.createSavedCheckoutSetupSession(
        {
          accountId: "acc_buyer" as never,
          attemptId: "9a1d3c6e-2b4f-4e8a-8c1d-0f2e3a4b5c65",
          returnUrlBase: "https://app.test",
          agentGrantId: "lpa_1",
        },
        context,
      );

      const saving = services.reconcileSavedCheckoutSetupSession(
        { accountId: "acc_buyer" as never, setupReference: setup.setup_reference_id },
        context,
      );
      // The save has read the grant as active and has not stored the method yet.
      await grantRead.promise;
      const revoking = services.revokeSavedCheckoutInstrumentsForAgentGrant(
        {
          accountId: "acc_buyer" as never,
          agentGrantId: "lpa_1",
          revokedAt: "2026-07-09T01:00:00.000Z",
          ...(owner ? { operationId: "9dd29df4-7442-4f0b-9270-d3b1fd66ce33" } : {}),
        },
        context,
      );
      await Promise.race([revoking, lockWaited.promise]);
      saveMayContinue.resolve();
      await saving;
      await revoking;

      expect(db.readSavedCheckoutInstruments()).toEqual([
        expect.objectContaining({
          provider_reference: "pm_concurrent_agent_card",
          agent_grant_id: "lpa_1",
          readiness: "removed",
          removed_at: "2026-07-09T01:00:00.000Z",
        }),
      ]);
    },
  );

  it("refreshing saved methods keeps each method's agent grant and leaves one removed meanwhile as removed", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const row = (id: string, agentGrantId: string) => ({
      instrument_id: `sci_${id}`,
      account_id: "acc_buyer",
      agent_grant_id: agentGrantId,
      payment_method_category: "card",
      provider: "stripe",
      provider_customer_reference: "cus_buyer",
      provider_reference: `pm_${id}`,
      provider_fingerprint: null,
      display_label: "Saved card",
      confirmation_experience: "off-session-token",
      readiness: "ready",
      allow_redisplay: "always",
      consent_id: "consent_1",
      consent_text: "Save this payment method",
      is_default: false,
      removed_at: null,
      created_at: "2026-07-09T00:00:00.000Z",
      updated_at: "2026-07-09T00:00:00.000Z",
    });
    const db = createOrderInputDb({ savedCheckoutInstrumentRows: [row("kept", "lpa_2"), row("revoked", "lpa_1")] });
    const askedProcessor = createDeferred();
    const processorAnswers = createDeferred();
    processorGateway.retrieveSavedPaymentMethod.mockImplementation((async (providerReference: string) => {
      askedProcessor.resolve();
      await processorAnswers.promise;
      return {
        processorName: "stripe",
        providerCustomerReference: "cus_buyer",
        providerReference,
        paymentMethodCategory: "card",
        displayLabel: "Visa ending in 4242",
        readiness: "ready",
        allowRedisplay: "always",
        removed: false,
      };
    }) as never);
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });

    const refreshing = services.reconcileSavedCheckoutInstruments({ accountId: "acc_buyer" as never }, context);
    await askedProcessor.promise;
    await services.revokeSavedCheckoutInstrumentsForAgentGrant(
      {
        accountId: "acc_buyer" as never,
        agentGrantId: "lpa_1",
        revokedAt: "2026-07-09T01:00:00.000Z",
        operationId: "9dd29df4-7442-4f0b-9270-d3b1fd66ce34",
      },
      context,
    );
    processorAnswers.resolve();

    await expect(refreshing).resolves.toEqual({ checked: 2, updated: 1, removed: 0 });
    const rows = new Map(db.readSavedCheckoutInstruments().map((entry) => [entry.instrument_id, entry]));
    expect(rows.get("sci_revoked")).toMatchObject({
      agent_grant_id: "lpa_1",
      readiness: "removed",
      removed_at: "2026-07-09T01:00:00.000Z",
    });
    expect(rows.get("sci_kept")).toMatchObject({
      agent_grant_id: "lpa_2",
      readiness: "ready",
      display_label: "Visa ending in 4242",
    });
  });

  it("publishes support-safe checkout affordance facts after saved instrument changes", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createOrderInputDb({
        savedCheckoutInstrumentRows: [
          {
            instrument_id: "sci_card_1",
            account_id: "acc_buyer",
            payment_method_category: "card",
            provider: "stripe",
            provider_customer_reference: "cus_buyer",
            provider_reference: "pm_card_1",
            display_label: "Visa ending in 4242",
            confirmation_experience: "off-session-token",
            readiness: "ready",
            allow_redisplay: "always",
            consent_id: "consent_1",
            consent_text: "Save for future checkout.",
            removed_at: null,
            is_default: false,
            created_at: "2026-04-29T00:00:00.000Z",
            updated_at: "2026-04-29T00:00:00.000Z",
          },
        ],
      }) as never,
      processorGateway: createProcessorGateway(),
    });

    await services.setSavedCheckoutInstrumentDefault(
      {
        accountId: "acc_buyer" as never,
        instrumentId: "sci_card_1",
        attemptId: "9a1d3c6e-2b4f-4e8a-8c1d-0f2e3a4b5c65",
      },
      context,
    );

    const published = readAllEvents().find((event) => event.eventType === "payments.checkout-affordances-published");
    expect(published?.streamId).toBe("payments.checkout-affordances-acc_buyer");
    expect(published?.payload).toMatchObject({
      accountId: "acc_buyer",
      savedCheckoutInstruments: [
        {
          instrumentId: "sci_card_1",
          paymentMethodCategory: "card",
          displayLabel: "Visa ending in 4242",
          confirmationExperience: "off-session-token",
          readiness: "ready",
          checkoutEligible: true,
          isDefault: true,
          removedAt: null,
        },
      ],
    });
    expect(JSON.stringify(published?.payload)).not.toContain("provider_reference");
    expect(JSON.stringify(published?.payload)).not.toContain("providerReference");
    expect(JSON.stringify(published?.payload)).not.toContain("provider_customer_reference");
    expect(JSON.stringify(published?.payload)).not.toContain("providerCustomerReference");
    expect(JSON.stringify(published?.payload)).not.toContain("consent");
  });

  it("records authentication-failed liability shift outcomes from provider failures", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const paymentsById = new Map<string, Record<string, unknown>>();
    const { db } = createReconciliationDb({
      paymentById: (paymentId) => paymentsById.get(paymentId) ?? null,
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });
    const payment = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
      },
      context,
    );
    paymentsById.set(payment.payment_id, payment);
    processorGateway.parseWebhook.mockResolvedValue({
      eventId: "evt_auth_failed",
      kind: "payment-failed",
      processorName: "stripe",
      processorPaymentKind: payment.processor_payment_kind,
      processorPaymentReference: payment.processor_payment_reference,
      internalPaymentId: payment.payment_id,
      processorStatus: "requires_payment_method",
      failureCode: "authentication_required",
      failureMessage: "3DS authentication failed.",
      occurredAt: "2026-04-29T00:10:00.000Z",
      liabilityShiftOutcome: {
        threeDSecureRequested: "any",
        status: "authentication-failed",
        authenticationResult: "failed",
        radarRiskLevel: "elevated",
      },
    } as never);

    await expect(services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).resolves.toEqual({
      received: true,
      ignored: false,
    });

    expect(readAllEvents().map((event) => event.eventType)).toEqual([
      ...attachedCreationEvents,
      "payments.payment-failed",
      "payments.payment-liability-shift-recorded",
    ]);
    expect(readAllEvents().at(-1)?.payload).toMatchObject({
      providerEventId: "evt_auth_failed",
      threeDSecureRequested: "any",
      status: "authentication-failed",
      authenticationResult: "failed",
      radarRiskLevel: "elevated",
    });
  });

  it("records shifted liability outcomes once across webhook redelivery", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const paymentsById = new Map<string, Record<string, unknown>>();
    const { db, webhookEvents } = createReconciliationDb({
      paymentById: (paymentId) => paymentsById.get(paymentId) ?? null,
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });
    const payment = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
      },
      context,
    );
    paymentsById.set(payment.payment_id, payment);
    processorGateway.parseWebhook.mockResolvedValue({
      eventId: "evt_3ds_shifted",
      kind: "payment-captured",
      processorName: "stripe",
      processorPaymentKind: payment.processor_payment_kind,
      processorPaymentReference: payment.processor_payment_reference,
      internalPaymentId: payment.payment_id,
      processorStatus: "succeeded",
      failureCode: null,
      failureMessage: null,
      occurredAt: "2026-04-29T00:10:00.000Z",
      liabilityShiftOutcome: {
        threeDSecureRequested: "any",
        status: "shifted",
        authenticationResult: "authenticated",
        radarRiskLevel: "normal",
      },
    } as never);

    await expect(services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).resolves.toEqual({
      received: true,
      ignored: false,
    });
    await expect(services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).resolves.toEqual({
      received: true,
      ignored: true,
      failure_class: "inbox-conflict",
    });

    expect(readAllEvents().map((event) => event.eventType)).toEqual([
      ...attachedCreationEvents,
      "payments.payment-captured",
      "payments.payment-liability-shift-recorded",
    ]);
    expect(readAllEvents().at(-1)?.payload).toMatchObject({
      providerEventId: "evt_3ds_shifted",
      threeDSecureRequested: "any",
      status: "shifted",
      authenticationResult: "authenticated",
      radarRiskLevel: "normal",
    });
    const outcomeFacts = readAllEvents().filter((event) => event.eventType === "payments.csat-outcome-fact.v1");
    expect(outcomeFacts).toHaveLength(0);
    expect(readAllEvents().find((event) => event.eventType === "payments.payment-captured")?.payload).toMatchObject({
      paymentId: payment.payment_id,
      sourceContext: null,
    });
    expect(webhookEvents).toHaveLength(1);
  });

  it("repairs a stale pending payment captured by the provider and ignores a late duplicate webhook", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const paymentsById = new Map<string, Record<string, unknown>>();
    let stalePayments: Record<string, unknown>[] = [];
    const { db, reconciliationSummaries, webhookEvents } = createReconciliationDb({
      paymentsNeedingReconciliation: () => stalePayments,
      paymentById: (paymentId) => paymentsById.get(paymentId) ?? null,
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });
    const payment = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
      },
      context,
    );
    paymentsById.set(payment.payment_id, payment);
    stalePayments = [payment];
    processorGateway.retrievePaymentResult.mockResolvedValue({
      processorName: "stripe",
      processorPaymentKind: payment.processor_payment_kind,
      processorPaymentReference: payment.processor_payment_reference,
      processorStatus: "succeeded",
      outcome: "captured",
      amount: payment.processor_amount,
      currencyCode: payment.currency_code,
      occurredAt: "2026-04-29T00:10:00.000Z",
      internalPaymentId: payment.payment_id,
    } as never);

    const result = await services.scanPaymentsNeedingReconciliation({ limit: 10 }, context);

    expect(result).toMatchObject({
      checked: 1,
      repaired: 1,
      attention: 0,
      provider_operations_checked: 0,
    } as never);
    expect(reconciliationSummaries.at(-1)).toMatchObject({
      repaired: 1,
      attention_items: [],
    });
    expect(readAllEvents().map((event) => event.eventType)).toEqual([
      ...attachedCreationEvents,
      "payments.payment-captured",
    ]);
    expect(readAllEvents().at(-1)?.payload).toMatchObject({ paymentId: payment.payment_id, sourceContext: null });

    processorGateway.parseWebhook.mockResolvedValue({
      eventId: "evt_late_capture",
      kind: "payment-captured",
      processorName: "stripe",
      processorPaymentKind: payment.processor_payment_kind,
      processorPaymentReference: payment.processor_payment_reference,
      internalPaymentId: payment.payment_id,
      processorStatus: "succeeded",
      failureCode: null,
      failureMessage: null,
      occurredAt: "2026-04-29T00:11:00.000Z",
    } as never);

    await expect(services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).resolves.toEqual({
      received: true,
      ignored: false,
    });
    expect(readAllEvents().map((event) => event.eventType)).toEqual([
      ...attachedCreationEvents,
      "payments.payment-captured",
    ]);
    expect(readAllEvents().filter((event) => event.eventType === "payments.csat-outcome-fact.v1")).toHaveLength(0);
    expect(webhookEvents).toHaveLength(1);
  });

  it("records who bears a dispute again only when the processor's answer changes", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const payments: Record<string, unknown>[] = [];
    const { db } = createReconciliationDb({
      paymentsNeedingReconciliation: () => payments,
      paymentById: () => payments[0] ?? null,
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const input = {
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card" as const,
    };
    const status = await services.getCheckoutStatus({ ...input, buyerUserId: "usr_1" });
    const payment = await services.createAccountPayment(
      { ...input, marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint },
      context,
    );
    payments.push(payment);
    const pass = (minute: string, authenticationResult: string) => {
      processorGateway.retrievePaymentResult.mockResolvedValue({
        processorName: "stripe",
        processorPaymentKind: payment.processor_payment_kind,
        processorPaymentReference: payment.processor_payment_reference,
        processorStatus: "requires_payment_method",
        outcome: "failed",
        failureCode: "payment_intent_authentication_failure",
        occurredAt: `2026-04-29T00:${minute}:00.000Z`,
        internalPaymentId: payment.payment_id,
        liabilityShiftOutcome: {
          threeDSecureRequested: "any",
          status: "authentication-failed",
          authenticationResult,
          radarRiskLevel: null,
        },
      } as never);
      return services.scanPaymentsNeedingReconciliation({ limit: 10 }, context);
    };
    const recorded = () =>
      readAllEvents()
        .filter((event) => event.eventType === "payments.payment-liability-shift-recorded")
        .map((event) => (event.payload as { authenticationResult: string }).authenticationResult);

    await expect(pass("10", "failed")).resolves.toMatchObject({ repaired: 1, attention: 0 });
    expect(recorded()).toEqual(["failed"]);
    await expect(pass("20", "failed")).resolves.toMatchObject({ repaired: 0, attention: 0 });
    expect(recorded()).toEqual(["failed"]);
    await expect(pass("30", "rejected")).resolves.toMatchObject({ repaired: 1, attention: 0 });
    await expect(pass("40", "failed")).resolves.toMatchObject({ repaired: 1, attention: 0 });
    expect(recorded()).toEqual(["failed", "rejected", "failed"]);
  });

  const differentCapture = "Provider reports a different captured amount or currency for the payment.";
  it.each([
    ["a smaller amount", { amount: "0.01", currencyCode: "usd" }, differentCapture],
    ["another currency", { currencyCode: "cad" }, differentCapture],
    ["no amount", { amount: null }, differentCapture],
    [
      "money returned",
      { returnedMoney: "all" },
      "Provider returned some or all of the captured money before the capture was recorded.",
    ],
  ])("does not record a capture the processor reports with %s", async (_, held, reason) => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const payments: Record<string, unknown>[] = [];
    const { db } = createReconciliationDb({
      paymentsNeedingReconciliation: () => payments,
      paymentById: () => payments[0] ?? null,
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const input = {
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card" as const,
    };
    const status = await services.getCheckoutStatus({ ...input, buyerUserId: "usr_1" });
    const payment = await services.createAccountPayment(
      { ...input, marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint },
      context,
    );
    payments.push(payment);
    processorGateway.retrievePaymentResult.mockResolvedValue({
      processorName: "stripe",
      processorPaymentKind: payment.processor_payment_kind,
      processorPaymentReference: payment.processor_payment_reference,
      processorStatus: "succeeded",
      outcome: "captured",
      amount: payment.processor_amount,
      currencyCode: payment.currency_code,
      ...held,
      occurredAt: "2026-04-29T00:10:00.000Z",
      internalPaymentId: payment.payment_id,
    } as never);

    await expect(services.scanPaymentsNeedingReconciliation({ limit: 10 }, context)).resolves.toMatchObject({
      repaired: 0,
      attention_items: [
        {
          payment_id: payment.payment_id,
          reason,
        },
      ],
    });
    // The order is kept: the processor holds money for it.
    await expect(
      services.reconcileOrderPaymentBeforeDeadline(
        { orderId: "ord_1", buyerAccountId: "acc_buyer", paymentId: payment.payment_id },
        context,
      ),
    ).resolves.toBe("capture-not-recorded");
    expect(readAllEvents().map((event) => event.eventType)).toEqual(attachedCreationEvents);
  });

  it.each([
    ["another amount", { amount: "1.00" }],
    ["another currency", { currencyCode: "cad" }],
  ])("does not record a cancellation the processor reports with %s", async (_, held) => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const payments: Record<string, unknown>[] = [];
    const { db } = createReconciliationDb({
      paymentsNeedingReconciliation: () => payments,
      paymentById: () => payments[0] ?? null,
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const input = {
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card" as const,
    };
    const status = await services.getCheckoutStatus({ ...input, buyerUserId: "usr_1" });
    const payment = await services.createAccountPayment(
      { ...input, marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint },
      context,
    );
    payments.push(payment);
    const cancelled = {
      processorName: "stripe",
      processorPaymentKind: payment.processor_payment_kind,
      processorPaymentReference: payment.processor_payment_reference,
      processorStatus: "canceled",
      outcome: "cancelled",
      amount: payment.processor_amount,
      currencyCode: payment.currency_code,
      occurredAt: "2026-04-29T00:10:00.000Z",
      internalPaymentId: payment.payment_id,
    };
    processorGateway.retrievePaymentResult.mockResolvedValue({ ...cancelled, ...held } as never);
    await expect(services.scanPaymentsNeedingReconciliation({ limit: 10 }, context)).resolves.toMatchObject({
      repaired: 0,
      attention_items: [
        {
          payment_id: payment.payment_id,
          reason: "Provider reports a different amount or currency for the cancelled payment.",
        },
      ],
    });
    expect(readAllEvents().map((event) => event.eventType)).toEqual(attachedCreationEvents);

    processorGateway.retrievePaymentResult.mockResolvedValue(cancelled as never);
    await expect(services.scanPaymentsNeedingReconciliation({ limit: 10 }, context)).resolves.toMatchObject({
      repaired: 1,
      attention_items: [],
    });
    expect(readAllEvents().at(-1)?.eventType).toBe("payments.payment-cancelled");
  });

  it.each([
    ["no webhook or projected Payment", "never"],
    ["webhook after reconciliation", "after"],
    ["webhook before reconciliation", "before"],
    ["a recorded capture after an unverifiable reservation", "before-with-unverifiable-attempt"],
    ["a recorded linked capture while reservation lookup is unavailable", "before-with-unavailable-lookup"],
    ["webhook during lookup despite a stale unpaid response", "during-pending"],
    ["webhook during lookup with a captured response", "during-captured"],
    ["webhook while the order's payments are listed again", "during-recheck"],
    ["webhook winning the concurrent capture append", "during-append"],
    ["a confirmed capture whose first append fails", "failed-append"],
  ] as const)("records one deadline capture with %s", async (_, delivery) => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    let beforeCaptureAppend: (() => Promise<void>) | undefined;
    let projectedPayment: Record<string, unknown> | null = null;
    let activePaymentIds: string[] = [];
    let created = false;
    let paymentLists = 0;
    const { db } = createReconciliationDb({
      paymentById: () => projectedPayment,
      activePaymentIdsForOrder: async () => {
        if (!created) return [];
        if (delivery === "before-with-unavailable-lookup") throw new Error("payment lookup unavailable");
        paymentLists += 1;
        if (delivery === "during-recheck" && paymentLists === 2) await deliverCapture();
        return activePaymentIds;
      },
    });
    const services = createPaymentRuntime({
      eventStore: {
        ...eventStore,
        async appendToStream(input) {
          if (input.events.some((event) => event.eventType === "payments.payment-captured")) {
            const deliver = beforeCaptureAppend;
            beforeCaptureAppend = undefined;
            await deliver?.();
          }
          return eventStore.appendToStream(input);
        },
      },
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const orderIds = ["ord_1" as never];
    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds,
      paymentMethodCategory: "card",
    });
    const payment = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds,
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
      },
      context,
    );
    const result = {
      processorName: "stripe",
      processorPaymentKind: payment.processor_payment_kind,
      processorPaymentReference: payment.processor_payment_reference,
      processorStatus: "succeeded",
      internalPaymentId: payment.payment_id,
      amount: payment.processor_amount,
      currencyCode: payment.currency_code,
      occurredAt: "2026-04-29T01:00:00.000Z",
    };
    created = true;
    if (delivery === "never") activePaymentIds = [payment.payment_id];
    else projectedPayment = payment;

    const deliverCapture = async () => {
      processorGateway.parseWebhook.mockResolvedValue({
        ...result,
        eventId: "evt_deadline_capture",
        kind: "payment-captured",
        failureCode: null,
        failureMessage: null,
      } as never);
      await expect(services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).resolves.toEqual({
        received: true,
        ignored: false,
      });
    };
    const captureAlreadyRecorded = delivery.startsWith("before");
    if (delivery === "before-with-unverifiable-attempt") activePaymentIds = ["pay_missing"];
    if (captureAlreadyRecorded) await deliverCapture();
    if (delivery === "during-append") beforeCaptureAppend = deliverCapture;
    processorGateway.retrievePaymentResult.mockImplementation(async () => {
      if (delivery === "during-pending" || delivery === "during-captured") await deliverCapture();
      return (
        delivery === "during-pending" || delivery === "during-recheck"
          ? { ...result, processorStatus: "requires_confirmation", outcome: "pending" }
          : { ...result, outcome: "captured" }
      ) as never;
    });

    const order = {
      orderId: "ord_1",
      buyerAccountId: "acc_buyer",
      ...(delivery === "never" ? {} : { paymentId: payment.payment_id }),
    };
    if (delivery === "never") {
      processorGateway.retrievePaymentResult
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...result, internalPaymentId: "pay_unrelated", outcome: "captured" } as never)
        .mockResolvedValueOnce({ ...result, processorStatus: "requires_confirmation", outcome: "pending" } as never);
      await expect(services.reconcileOrderPaymentBeforeDeadline(order, context)).rejects.toThrow("not yet verifiable");
      await expect(services.reconcileOrderPaymentBeforeDeadline(order, context)).rejects.toThrow("not yet verifiable");
      // Ordering has not seen this new payment, whose method can still move the order's deadline.
      await expect(services.reconcileOrderPaymentBeforeDeadline(order, context)).rejects.toThrow("not yet verifiable");
      expect(processorGateway.closePayment).not.toHaveBeenCalled();
      expect(readAllEvents().map((event) => event.eventType)).toEqual(attachedCreationEvents);
      processorGateway.retrievePaymentResult.mockClear();
    }
    if (delivery === "failed-append") {
      beforeCaptureAppend = async () => {
        throw new Error("capture append unavailable");
      };
      await expect(services.reconcileOrderPaymentBeforeDeadline(order, context)).resolves.toBe("capture-not-recorded");
      expect(readAllEvents().map((event) => event.eventType)).toEqual(attachedCreationEvents);
      processorGateway.retrievePaymentResult.mockClear();
    }
    await expect(services.reconcileOrderPaymentBeforeDeadline(order, context)).resolves.toBe("captured");
    if (delivery === "after") await deliverCapture();
    await expect(services.reconcileOrderPaymentBeforeDeadline(order, context)).resolves.toBe("captured");

    expect(readAllEvents().map((event) => event.eventType)).toEqual([
      ...attachedCreationEvents,
      "payments.payment-captured",
    ]);
    expect(readAllEvents().at(-1)?.payload).toMatchObject({ paymentId: payment.payment_id, orderIds });
    if (captureAlreadyRecorded) expect(processorGateway.retrievePaymentResult).not.toHaveBeenCalled();
    else
      expect(processorGateway.retrievePaymentResult).toHaveBeenCalledExactlyOnceWith(
        payment.processor_payment_reference,
      );
    expect(processorGateway.createRefund).not.toHaveBeenCalled();
  });

  it.each([
    ["waits on the buyer", { closed: true, outcome: "cancelled" }, "not-captured", ["payments.payment-cancelled"]],
    ["failed for good", { closed: true, outcome: "failed" }, "not-captured", ["payments.payment-failed"]],
    [
      "was declined and can be tried again",
      { closed: true, outcome: "cancelled", declined: true },
      "not-captured",
      ["payments.payment-failed", "payments.payment-cancelled"],
    ],
    ["is processing", { closed: false, outcome: "pending" }, "payment-open", []],
    ["is authorized", { closed: false, outcome: "authorized" }, "payment-open", []],
    ["is paid just then", { closed: false, outcome: "captured" }, "captured", ["payments.payment-captured"]],
    ["gets an answer about another payment", { closed: true, outcome: "cancelled", other: true }, null, []],
    ["does not close", null, null, []],
    ["cannot be reached", { unreachable: new ProviderTimeoutError(10_000) }, "processor-unreachable", []],
    [
      "gets a server error",
      { unreachable: new ProviderAdapterError("configuration", "Unavailable", 503) },
      "processor-unreachable",
      [],
    ],
    ["loses its connection", { unreachable: new TypeError("fetch failed") }, "processor-unreachable", []],
    [
      "is refused by itself",
      { unreachable: new ProviderAdapterError("configuration", "No such payment", 404) },
      null,
      [],
    ],
  ] as const)("ends an unpaid payment at the deadline: one that %s", async (_, closing, decision, recorded) => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    let projectedPayment: Record<string, unknown> | null = null;
    const { db } = createReconciliationDb({ paymentById: () => projectedPayment });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const orderIds = ["ord_1" as never];
    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds,
      paymentMethodCategory: "card",
    });
    const payment = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds,
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
      },
      context,
    );
    projectedPayment = payment;
    const result = {
      processorName: "stripe" as const,
      processorPaymentKind: payment.processor_payment_kind as "checkout-session",
      processorPaymentReference: payment.processor_payment_reference!,
      processorStatus: "unpaid",
      internalPaymentId: payment.payment_id as never,
      amount: payment.processor_amount,
      currencyCode: payment.currency_code,
      occurredAt: "2026-04-29T01:00:00.000Z",
    };
    if (closing && "declined" in closing) {
      processorGateway.parseWebhook.mockResolvedValue({
        ...result,
        eventId: "evt_declined",
        kind: "payment-failed",
        failureCode: "card_declined",
        failureMessage: "Declined",
      } as never);
      await services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context);
    }
    processorGateway.retrievePaymentResult.mockResolvedValue({ ...result, outcome: "pending" } as never);
    processorGateway.closePayment.mockImplementation(async () => {
      if (!closing) throw new Error("processor unavailable");
      if ("unreachable" in closing) throw closing.unreachable;
      return {
        closed: closing.closed,
        result: {
          ...result,
          outcome: closing.outcome,
          ...("other" in closing ? { internalPaymentId: "pay_unrelated" as never } : {}),
        },
      };
    });

    const order = { orderId: "ord_1", buyerAccountId: "acc_buyer", paymentId: payment.payment_id };
    const answer = services.reconcileOrderPaymentBeforeDeadline(order, context);
    if (decision) await expect(answer).resolves.toBe(decision);
    else await expect(answer).rejects.toThrow("not yet verifiable");

    expect(processorGateway.closePayment).toHaveBeenCalledExactlyOnceWith(payment.processor_payment_reference);
    expect(readAllEvents().map((event) => event.eventType)).toEqual([...attachedCreationEvents, ...recorded]);
    if (closing && "outcome" in closing && closing.outcome === "cancelled" && decision) {
      await expect(services.reconcileOrderPaymentBeforeDeadline(order, context)).resolves.toBe("not-captured");
      expect(processorGateway.closePayment).toHaveBeenCalledTimes(1);
    }
  });

  describe("a payment the processor captures after it failed", () => {
    async function declinedPayment({ declined = true } = {}) {
      const { eventStore, readAllEvents } = createInMemoryEventStore();
      const processorGateway = createProcessorGateway();
      const paymentsById = new Map<string, Record<string, unknown>>();
      let paymentIds: string[] = [];
      let toReconcile: Record<string, unknown>[] = [];
      const outside = { reservations: [] as Record<string, unknown>[], listingFails: false };
      const { db } = createReconciliationDb({
        paymentById: (paymentId) => paymentsById.get(paymentId) ?? null,
        activePaymentIdsForOrder: () => {
          if (outside.listingFails) throw new Error("connection lost");
          return paymentIds;
        },
        paymentsNeedingReconciliation: () => toReconcile,
        otherReservations: () => outside.reservations,
      });
      const services = createPaymentRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: db as never,
        processorGateway,
      });
      const input = {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "card" as const,
      };
      const status = await services.getCheckoutStatus({ ...input, buyerUserId: "usr_1" });
      const start = async () => {
        // Leaves an earlier declined payment open, as a release that did not close it could.
        const earlier = paymentIds;
        paymentIds = [];
        const payment = await services.createAccountPayment(
          { ...input, marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint },
          context,
        );
        paymentIds = earlier;
        paymentsById.set(payment.payment_id, payment);
        if (!paymentIds.includes(payment.payment_id)) paymentIds.push(payment.payment_id);
        return payment;
      };
      const provider = (payment: Awaited<ReturnType<typeof start>>, processorStatus: string) => ({
        processorName: "stripe",
        processorPaymentKind: payment.processor_payment_kind,
        processorPaymentReference: payment.processor_payment_reference,
        internalPaymentId: payment.payment_id,
        processorStatus,
        amount: payment.processor_amount,
        currencyCode: payment.currency_code,
        occurredAt: "2026-04-29T01:00:00.000Z",
      });
      const webhook = async (event: Record<string, unknown>) => {
        processorGateway.parseWebhook.mockResolvedValue(event as never);
        return services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context);
      };
      const payment = await start();
      toReconcile = [payment];
      if (declined) {
        await webhook({
          ...provider(payment, "requires_payment_method"),
          eventId: "evt_declined",
          kind: "payment-failed",
          failureCode: "card_declined",
          failureMessage: "Declined",
        });
      }
      const captured: Record<string, unknown> = provider(payment, "succeeded");
      processorGateway.retrievePaymentResult.mockImplementation(async (reference) =>
        reference === payment.processor_payment_reference ? ({ ...captured, outcome: "captured" } as never) : null,
      );
      return {
        payment,
        captured,
        outside,
        services,
        start,
        provider,
        webhook,
        processorGateway,
        captureWebhook: async () => webhook({ ...captured, eventId: "evt_captured", kind: "payment-captured" }),
        scan: () => services.scanPaymentsNeedingReconciliation({ limit: 10 }, context),
        events: () => readAllEvents().map((event) => [event.eventType, event.payload.paymentId]),
      };
    }

    it.each(["webhook", "reconciliation"] as const)(
      "is recorded once from a %s and holds its orders again",
      async (source) => {
        const { payment, start, captureWebhook, scan, events } = await declinedPayment();

        if (source === "webhook") {
          await expect(captureWebhook()).resolves.toEqual({ received: true, ignored: false });
        } else {
          await expect(scan()).resolves.toMatchObject({ checked: 1, repaired: 1, attention: 0 });
        }

        await expect(scan()).resolves.toMatchObject({ checked: 1, repaired: 0, attention: 0 });
        expect(events().slice(-2)).toEqual([
          ["payments.payment-failed", payment.payment_id],
          ["payments.payment-captured", payment.payment_id],
        ]);
        await expect(start()).resolves.toMatchObject({ payment_id: payment.payment_id });
      },
    );

    it.each([
      ["all", []],
      ["some", [{ reason: "Provider returned some or all of the captured money before the capture was recorded." }]],
    ] as const)("is not recorded once the processor returned %s of its money", async (returnedMoney, attention) => {
      const { payment, captured, services, captureWebhook, scan, events } = await declinedPayment();
      captured.returnedMoney = returnedMoney;
      const before = events();

      await expect(captureWebhook()).resolves.toMatchObject({ failure_class: "handler-failure" });
      await expect(scan()).resolves.toMatchObject({
        checked: 1,
        repaired: 0,
        attention: attention.length,
        attention_items: attention,
      });
      // With all of it returned nothing was paid, so the order can end.
      await expect(
        services.reconcileOrderPaymentBeforeDeadline(
          { orderId: "ord_1", buyerAccountId: "acc_buyer", paymentId: payment.payment_id },
          context,
        ),
      ).resolves.toBe(returnedMoney === "all" ? "not-captured" : "capture-not-recorded");
      expect(events()).toEqual(before);
    });

    it.each(["all", "some"] as const)(
      "is recorded from a webhook without a failure unless all of its money went back (%s)",
      async (returnedMoney) => {
        const { payment, captured, captureWebhook, events } = await declinedPayment({ declined: false });
        captured.returnedMoney = returnedMoney;
        const before = events();

        await expect(captureWebhook()).resolves.toMatchObject(
          returnedMoney === "all" ? { ignored: true, failure_class: "handler-failure" } : { ignored: false },
        );
        // A dispute of part of the money can only follow a recorded capture.
        expect(events()).toEqual(
          returnedMoney === "all" ? before : [...before, ["payments.payment-captured", payment.payment_id]],
        );
      },
    );

    it("stays recorded when the processor returns its money later", async () => {
      const { captured, captureWebhook, scan, events } = await declinedPayment();
      await captureWebhook();
      captured.returnedMoney = "all";
      const before = events();

      await expect(captureWebhook()).resolves.toMatchObject({ received: true });
      expect(events()).toEqual(before);
      await expect(scan()).resolves.toMatchObject({ checked: 1, repaired: 0, attention: 0 });
      expect(events()).toEqual(before);
    });

    it("is not recorded when another payment reserves its orders meanwhile", async () => {
      const { payment, outside, captureWebhook, scan, events } = await declinedPayment();
      outside.reservations = [{ payment_id: "pay_other" }];
      const before = events();

      await expect(captureWebhook()).resolves.toMatchObject({ failure_class: "handler-failure" });
      await expect(scan()).resolves.toMatchObject({
        repaired: 0,
        attention_items: [
          {
            payment_id: payment.payment_id,
            reason: "This payment was captured after it failed and its orders have another payment.",
          },
        ],
      });
      expect(events()).toEqual(before);
    });

    it("is tried again when its orders' other payments cannot be read", async () => {
      const { payment, outside, captureWebhook, events } = await declinedPayment();
      outside.listingFails = true;
      const before = events();
      await expect(captureWebhook()).rejects.toMatchObject({
        failureClass: "handler-failure",
        retryable: true,
        causeError: expect.objectContaining({ message: "connection lost" }),
      });
      expect(events()).toEqual(before);

      outside.listingFails = false;
      await expect(captureWebhook()).resolves.toEqual({ received: true, ignored: false });
      expect(events().at(-1)).toEqual(["payments.payment-captured", payment.payment_id]);
    });

    it("waits for an operator while its orders have another payment", async () => {
      const { payment, start, captureWebhook, scan, events } = await declinedPayment();
      const next = await start();
      expect(next.payment_id).not.toBe(payment.payment_id);
      const before = events();

      await expect(captureWebhook()).resolves.toEqual({
        received: true,
        ignored: true,
        failure_class: "handler-failure",
      });
      await expect(scan()).resolves.toMatchObject({
        repaired: 0,
        attention_items: [
          {
            payment_id: payment.payment_id,
            reason: "This payment was captured after it failed and its orders have another payment.",
          },
        ],
      });
      expect(events()).toEqual(before);
    });

    it("is recorded at the deadline after the other payment ends", async () => {
      const { payment, services, start, provider, processorGateway, events } = await declinedPayment();
      const next = await start();
      const waiting = { ...provider(next, "requires_payment_method"), outcome: "pending" };
      const lookUp = processorGateway.retrievePaymentResult.getMockImplementation()!;
      processorGateway.retrievePaymentResult.mockImplementation(async (reference) =>
        reference === next.processor_payment_reference ? (waiting as never) : lookUp(reference),
      );
      processorGateway.closePayment.mockResolvedValue({
        closed: true,
        result: { ...waiting, processorStatus: "canceled", outcome: "cancelled" },
      } as never);

      await expect(
        services.reconcileOrderPaymentBeforeDeadline(
          { orderId: "ord_1", buyerAccountId: "acc_buyer", paymentId: next.payment_id },
          context,
        ),
      ).resolves.toBe("captured");
      expect(events().slice(-2)).toEqual([
        ["payments.payment-cancelled", next.payment_id],
        ["payments.payment-captured", payment.payment_id],
      ]);
      expect(processorGateway.closePayment).toHaveBeenCalledExactlyOnceWith(next.processor_payment_reference);
    });
  });

  it("ends a payment Ordering never learned of once it had time to", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    let paymentIds: string[] = [];
    let projectedPayment: Record<string, unknown> | null = null;
    const { db } = createReconciliationDb({
      paymentById: () => projectedPayment,
      activePaymentIdsForOrder: () => paymentIds,
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const orderIds = ["ord_1" as never];
    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds,
      paymentMethodCategory: "card",
    });
    const payment = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds,
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
      },
      context,
    );
    paymentIds = [payment.payment_id];
    projectedPayment = payment;
    const result = {
      processorName: "stripe",
      processorPaymentKind: payment.processor_payment_kind,
      processorPaymentReference: payment.processor_payment_reference,
      processorStatus: "unpaid",
      occurredAt: "2026-04-29T01:00:00.000Z",
    };
    processorGateway.retrievePaymentResult.mockResolvedValue({ ...result, outcome: "pending" } as never);
    processorGateway.closePayment.mockResolvedValue({
      closed: true,
      result: { ...result, outcome: "cancelled" },
    } as never);

    const order = { orderId: "ord_1", buyerAccountId: "acc_buyer" };
    const createdAt = Date.parse(payment.created_at);
    vi.useFakeTimers({ now: createdAt + 15 * 60 * 1000 - 1, toFake: ["Date"] });
    try {
      await expect(services.reconcileOrderPaymentBeforeDeadline(order, context)).rejects.toThrow("not yet verifiable");
      expect(processorGateway.closePayment).not.toHaveBeenCalled();
      vi.setSystemTime(createdAt + 15 * 60 * 1000);
      await expect(services.reconcileOrderPaymentBeforeDeadline(order, context)).resolves.toBe("not-captured");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not answer for an order whose next payment starts while its payments are checked", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const listed = [[], ["pay_started"], [], []];
    const { db } = createReconciliationDb({ activePaymentIdsForOrder: () => listed.shift() ?? [] });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const order = { orderId: "ord_1", buyerAccountId: "acc_buyer" };

    await expect(services.reconcileOrderPaymentBeforeDeadline(order, context)).rejects.toThrow("not yet verifiable");
    await expect(services.reconcileOrderPaymentBeforeDeadline(order, context)).resolves.toBe("not-captured");
    expect(processorGateway.retrievePaymentResult).not.toHaveBeenCalled();
  });

  it.each([
    ["before the deadline", "2026-04-29T01:00:00.001Z", [], true],
    ["at the deadline", "2026-04-29T01:00:00.000Z", [], false],
    ["after the deadline", new Date("2026-04-29T00:59:00.000Z"), [], false],
    // An earlier payment can have given the order more time, which only Ordering knows.
    ["after the deadline of an order paid for before", "2026-04-29T00:59:00.000Z", ["pay_earlier"], true],
    ["for an order without a deadline", null, [], true],
  ] as const)("starts a payment %s only while the order can still be paid", async (_, deadline, earlier, starts) => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const orderInputDb = createOrderInputDb({ orderInputOverrides: { payment_deadline_at: deadline } });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: {
        query: async (sql: string, params?: readonly unknown[]) =>
          sql.includes("order_ids ? $1")
            ? { rows: earlier.map((payment_id) => ({ payment_id })) }
            : orderInputDb.query(sql, params),
      } as never,
      processorGateway,
    });
    const input = {
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card" as const,
    };
    vi.useFakeTimers({ now: Date.parse("2026-04-29T01:00:00.000Z"), toFake: ["Date"] });
    try {
      const status = await services.getCheckoutStatus({ ...input, buyerUserId: "usr_1" });
      const payment = services.createAccountPayment(
        { ...input, marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint },
        context,
      );
      if (starts) await expect(payment).resolves.toMatchObject({ order_ids: ["ord_1"] });
      else {
        await expect(payment).rejects.toThrow("The time to pay for this order has passed.");
        expect(processorGateway.createPaymentSession).not.toHaveBeenCalled();
        expect(readAllEvents()).toEqual([]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels direct PaymentIntent payments from Stripe webhooks and ignores session-owned intent cancellations", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const paymentsById = new Map<string, Record<string, unknown>>();
    const { db, webhookEvents } = createReconciliationDb({
      paymentById: (paymentId) => paymentsById.get(paymentId) ?? null,
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });
    const status = await services.getCheckoutStatus({
      buyerUserId: "usr_1",
      accountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      paymentMethodCategory: "card",
    });
    const payment = await services.createAccountPayment(
      {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "card",
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
        sourceContext: "checkout",
        sourceReferenceId: "chk_synthetic_cancel",
        isGuestCheckout: true,
        confirmationTokenId: "ctoken_synthetic_cancel",
      },
      context,
    );
    paymentsById.set(payment.payment_id, payment);
    processorGateway.parseWebhook.mockResolvedValue({
      eventId: "evt_pi_cancelled",
      kind: "payment-cancelled",
      processorName: "stripe",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: payment.processor_payment_reference,
      internalPaymentId: payment.payment_id,
      processorStatus: "canceled",
      failureCode: null,
      failureMessage: null,
      occurredAt: "2026-07-12T00:00:00.000Z",
    } as never);

    await expect(services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).resolves.toEqual({
      received: true,
      ignored: false,
    });
    expect(readAllEvents().map((event) => event.eventType)).toEqual([
      ...attachedCreationEvents,
      "payments.payment-cancelled",
    ]);
    expect(webhookEvents).toHaveLength(1);

    const sessionPayment = { ...payment, payment_id: "pay_session", processor_payment_kind: "checkout-session" };
    paymentsById.set("pay_session", sessionPayment);
    processorGateway.parseWebhook.mockResolvedValue({
      eventId: "evt_session_pi_cancelled",
      kind: "payment-cancelled",
      processorName: "stripe",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: "pi_session_owned",
      internalPaymentId: "pay_session",
      processorStatus: "canceled",
      failureCode: null,
      failureMessage: null,
      occurredAt: "2026-07-12T00:01:00.000Z",
    } as never);
    await expect(services.processWebhook({ rawBody: "{}", signatureHeader: "sig" }, context)).resolves.toEqual({
      received: true,
      ignored: true,
    });
    expect(readAllEvents().map((event) => event.eventType)).toEqual([
      ...attachedCreationEvents,
      "payments.payment-cancelled",
    ]);
    expect(webhookEvents).toHaveLength(2);
  });

  it.each([
    ["failed", false, "failed"],
    ["cancelled", false, "released"],
    ["failed", true, "failed"],
    ["cancelled", true, "released"],
  ] as const)(
    "retires a reconciled %s Payment reservation (already terminal: %s) before a fresh source-less create",
    async (outcome, alreadyTerminal, reservationStatus) => {
      const { eventStore, readAllEvents } = createInMemoryEventStore();
      const processorGateway = createProcessorGateway();
      const paymentsById = new Map<string, Record<string, unknown>>();
      let stalePayments: Record<string, unknown>[] = [];
      const { db } = createReconciliationDb({
        paymentsNeedingReconciliation: () => stalePayments,
        paymentById: (paymentId) => paymentsById.get(paymentId) ?? null,
      });
      const clientQueries: Array<readonly [string, readonly unknown[] | undefined]> = [];
      const query = db.query as PgTransactionalPool["query"];
      const services = createPaymentRuntime(
        { eventStore, checkpointStore: createCheckpointStore(), db: db as never, processorGateway },
        {
          query,
          async connect() {
            return {
              query<Row>(sql: string, values?: readonly unknown[]) {
                clientQueries.push([sql, values]);
                return query<Row>(sql, values);
              },
              release: () => undefined,
            };
          },
        },
      );
      const status = await services.getCheckoutStatus({
        buyerUserId: "usr_1",
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "card",
      });
      const request = {
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        paymentMethodCategory: "card" as const,
        marketplaceCheckoutFeeQuoteFingerprint: status.marketplace_checkout_fee.quote_fingerprint,
      };
      const payment = await services.createAccountPayment(request, context);
      paymentsById.set(payment.payment_id, payment);
      stalePayments = [payment];
      const occurredAt = new Date().toISOString();
      const processorStatus = outcome === "failed" ? "requires_payment_method" : "canceled";
      if (alreadyTerminal) {
        await services.commandHandler({
          streamId: `payments.payment-${payment.payment_id}`,
          command:
            outcome === "failed"
              ? {
                  type: "RecordPaymentFailure",
                  processorStatus,
                  failureCode: null,
                  failureMessage: null,
                  failedAt: occurredAt,
                }
              : { type: "CancelPayment", cancelledAt: occurredAt },
          context,
        });
      }
      processorGateway.retrievePaymentResult.mockResolvedValue({
        processorName: "stripe",
        processorPaymentKind: "payment-intent",
        processorPaymentReference: payment.processor_payment_reference,
        processorStatus,
        outcome,
        occurredAt,
        internalPaymentId: payment.payment_id,
      } as never);

      const firstScanQuery = clientQueries.length;
      await expect(services.scanPaymentsNeedingReconciliation({ limit: 10 }, context)).resolves.toMatchObject({
        checked: 1,
        repaired: alreadyTerminal ? 0 : 1,
        attention: 0,
      });
      expect(readAllEvents().map((event) => event.eventType)).toEqual([
        ...attachedCreationEvents,
        `payments.payment-${outcome}`,
      ]);
      const scanQueries = clientQueries.slice(firstScanQuery);
      const paymentLock = scanQueries.findIndex(
        ([sql, values]) =>
          sql.includes("pg_advisory_xact_lock") && values?.[0] === `payments:payment:${payment.payment_id}`,
      );
      const reservationWrite = scanQueries.findIndex(([sql]) =>
        sql.includes("UPDATE payments_payment_creation_reservations"),
      );
      const accountLock = scanQueries.findIndex(
        ([sql, values]) => sql.includes("pg_advisory_xact_lock") && values?.[0] === "payments:account:acc_buyer",
      );
      expect(scanQueries[0]?.[0]).toBe("BEGIN");
      expect(paymentLock).toBeGreaterThan(0);
      expect(accountLock).toBeGreaterThan(paymentLock);
      expect(reservationWrite).toBeGreaterThan(accountLock);
      expect(reservationWrite).toBeLessThan(scanQueries.findIndex(([sql]) => sql === "COMMIT"));
      expect(scanQueries[reservationWrite]?.[1]).toEqual([payment.payment_id, reservationStatus, occurredAt]);

      const fresh = await services.createAccountPayment(request, context);
      expect(fresh.payment_id).not.toBe(payment.payment_id);
      expect(processorGateway.createPaymentSession).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["stale Payment", "create operation with a Payment", "create operation without a Payment"] as const)(
    "reports a throwing %s lookup without stranding claimed refund and detach effects",
    async (lookup) => {
      const { eventStore } = createInMemoryEventStore();
      const processorGateway = createProcessorGateway();
      const payment = {
        ...existingPaymentRow(),
        payment_id: "pay_synthetic_lookup",
        processor_payment_reference: "pi_synthetic_lookup",
      };
      const otherPayment = {
        ...existingPaymentRow(),
        payment_id: "pay_synthetic_later",
        processor_payment_reference: "pi_synthetic_later",
      };
      const refundId = "rfd_synthetic_pending";
      const refundPaymentId = "pay_synthetic_refund";
      const refundKey = `payments:refund:${refundId}`;
      const detachReference = "pm_synthetic_revoked";
      const detachKey = `payments:revoked-grant-detach:${detachReference}`;
      const createKey = `payment:${payment.payment_id}:create`;
      const occurredAt = new Date().toISOString();
      const operation = (key: string, kind: string, paymentId: string | null, reference: string | null) => ({
        operation_key: key,
        provider_name: "stripe",
        operation_kind: kind,
        account_id: "acc_buyer",
        payment_id: paymentId,
        idempotency_key: key,
        provider_object_reference: reference,
        status: "pending",
        created_at: occurredAt,
      });
      const { db, reconciliationSummaries, failedProviderOperations, succeededProviderOperations } =
        createReconciliationDb({
          paymentsNeedingReconciliation: () => (lookup === "stale Payment" ? [payment, otherPayment] : []),
          paymentById: () => (lookup === "create operation with a Payment" ? payment : null),
          providerOperationsNeedingReconciliation: () => [
            ...(lookup === "stale Payment"
              ? []
              : [operation(createKey, "payment-session-create", payment.payment_id, null)]),
            operation(refundKey, "early-fraud-refund", refundPaymentId, "pi_synthetic_refund"),
            operation(detachKey, "revoked-grant-detach", null, detachReference),
          ],
        });
      await refundAggregate(eventStore).commandHandler({
        streamId: `payments.refund-${refundId}`,
        command: {
          type: "RequestRefund",
          refundId: refundId as never,
          paymentId: refundPaymentId as never,
          orderIds: ["ord_1" as never],
          amount: "24.99",
          currencyCode: "usd" as never,
          reason: "Early fraud warning",
          processorName: "stripe",
          requestedAt: occurredAt,
        },
        context,
      });
      const privateError = "synthetic provider exception body";
      processorGateway.retrievePaymentResult.mockRejectedValueOnce(new Error(privateError));
      processorGateway.retrievePaymentResultByPaymentId.mockRejectedValueOnce(new Error(privateError));
      processorGateway.createRefund.mockResolvedValue({
        processorName: "stripe",
        processorRefundReference: "re_synthetic_pending",
        processorStatus: "pending",
      });
      processorGateway.retrieveSavedPaymentMethod.mockResolvedValue({
        processorName: "stripe",
        providerCustomerReference: null,
        providerReference: detachReference,
        paymentMethodCategory: "card",
        displayLabel: "Synthetic card",
        readiness: "ready",
        allowRedisplay: "unspecified",
        removed: false,
      });
      const services = createPaymentRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: db as never,
        processorGateway,
      });

      const result = await services.scanPaymentsNeedingReconciliation({ claimOwnerId: "synthetic_worker" }, context);

      expect(result).toMatchObject({ provider_operations_resolved: 2 });
      expect(result.attention_items).toContainEqual(
        expect.objectContaining({
          kind: lookup === "stale Payment" ? "payment" : "provider-operation",
          payment_id: payment.payment_id,
          reason: "Provider payment lookup failed.",
        }),
      );
      expect(reconciliationSummaries).toEqual([result]);
      expect(JSON.stringify(reconciliationSummaries)).not.toContain(privateError);
      if (lookup === "stale Payment")
        expect(processorGateway.retrievePaymentResult).toHaveBeenNthCalledWith(
          2,
          otherPayment.processor_payment_reference,
        );
      expect(failedProviderOperations).toEqual([]);
      expect(succeededProviderOperations.map((values) => values[0])).toEqual([refundKey, detachKey]);
      expect(processorGateway.createRefund).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          paymentId: refundPaymentId,
          amount: "24.99",
          idempotencyKey: refundKey,
        }),
      );
      expect(processorGateway.detachSavedPaymentMethod).toHaveBeenCalledExactlyOnceWith(detachReference, detachKey);
    },
  );

  it("submits a reserved effect refund again unchanged and reports one that is parked for an operator", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const paymentId = "pay_synthetic_refund";
    const reservedAt = new Date().toISOString();
    const operation = (refundId: string, createdAt: string) => ({
      operation_key: `payments:refund:${refundId}`,
      provider_name: "stripe",
      operation_kind: "refund-effect",
      account_id: "acc_buyer",
      payment_id: paymentId,
      idempotency_key: `payments:refund:${refundId}`,
      provider_object_reference: "pi_synthetic_refund",
      status: "pending",
      created_at: createdAt,
    });
    const { db, failedProviderOperations, succeededProviderOperations } = createReconciliationDb({
      providerOperationsNeedingReconciliation: () => [
        operation("rfd_synthetic_waiting", reservedAt),
        operation("rfd_synthetic_old", new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()),
      ],
    });
    for (const [refundId, amount] of [
      ["rfd_synthetic_waiting", "7.25"],
      ["rfd_synthetic_old", "3.00"],
    ] as const) {
      await refundAggregate(eventStore).commandHandler({
        streamId: `payments.refund-${refundId}`,
        command: {
          type: "RequestRefund",
          refundId: refundId as never,
          paymentId: paymentId as never,
          orderIds: ["ord_1" as never],
          amount,
          currencyCode: "usd" as never,
          reason: "Self-service purchase cancellation for order ord_1.",
          processorName: "stripe",
          requestedAt: reservedAt,
        },
        context,
      });
    }
    processorGateway.createRefund.mockResolvedValue({
      processorName: "stripe",
      processorRefundReference: "re_synthetic_waiting",
      processorStatus: "pending",
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });

    const result = await services.scanPaymentsNeedingReconciliation({ claimOwnerId: "synthetic_worker" }, context);

    expect(result).toMatchObject({ provider_operations_checked: 2, provider_operations_resolved: 2 });
    expect(processorGateway.createRefund).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        refundId: "rfd_synthetic_waiting",
        paymentId,
        amount: "7.25",
        idempotencyKey: "payments:refund:rfd_synthetic_waiting",
      }),
    );
    expect(succeededProviderOperations.map((values) => values[0])).toEqual(["payments:refund:rfd_synthetic_waiting"]);
    expect(failedProviderOperations.map((values) => values[0])).toEqual(["payments:refund:rfd_synthetic_old"]);
    expect(result.attention_items).toEqual([
      {
        kind: "provider-operation",
        operation_key: "payments:refund:rfd_synthetic_old",
        reason: expect.stringContaining("needs manual review"),
      },
    ]);
    const parked = db.query.mock.calls.filter(([sql]) => String(sql).includes("SET status = 'manual-review'"));
    expect(parked.map(([, values]) => values?.slice(0, 2))).toEqual([
      ["ord_1", "rfd_synthetic_old"],
      ["ord_1", "rfd_synthetic_old"],
    ]);
  });

  it("reports every parked refund on each pass until an operator resumes it", async () => {
    const parked = {
      operation_key: "payments:refund:rfd_synthetic_parked",
      payment_id: "pay_synthetic_refund",
      error_message: "Refund rfd_synthetic_parked was refused by the payment processor and needs manual review: no.",
    };
    const { db, reconciliationSummaries } = createReconciliationDb({ parkedRefundOperations: () => [parked] });
    const services = createPaymentRuntime({
      eventStore: createUnusedEventStore(),
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway: createProcessorGateway(),
    });

    const first = await services.scanPaymentsNeedingReconciliation({ claimOwnerId: "synthetic_worker" }, context);
    const second = await services.scanPaymentsNeedingReconciliation({ claimOwnerId: "synthetic_worker" }, context);

    for (const result of [first, second]) {
      expect(result).toMatchObject({ provider_operations_checked: 0, attention: 1 });
      expect(result.attention_items).toEqual([
        {
          kind: "provider-operation",
          payment_id: "pay_synthetic_refund",
          operation_key: "payments:refund:rfd_synthetic_parked",
          reason: parked.error_message,
        },
      ]);
    }
    expect(reconciliationSummaries).toEqual([first, second]);
  });

  it("says how many parked refunds a pass could not list", async () => {
    const parked = {
      operation_key: "payments:refund:rfd_synthetic_parked",
      payment_id: "pay_synthetic_refund",
      error_message: "Refund rfd_synthetic_parked is parked.",
      total: "103",
    };
    const { db } = createReconciliationDb({ parkedRefundOperations: () => [parked] });
    const services = createPaymentRuntime({
      eventStore: createUnusedEventStore(),
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway: createProcessorGateway(),
    });

    const result = await services.scanPaymentsNeedingReconciliation({ claimOwnerId: "synthetic_worker" }, context);

    expect(result).toMatchObject({ attention: 2 });
    expect(result.attention_items).toEqual([
      {
        kind: "provider-operation",
        payment_id: "pay_synthetic_refund",
        operation_key: "payments:refund:rfd_synthetic_parked",
        reason: parked.error_message,
      },
      {
        kind: "provider-operation",
        payment_id: null,
        operation_key: null,
        reason: "102 more parked refunds are waiting for an operator and are not listed here.",
      },
    ]);
  });

  describe("a refund handed to the processor whose completion was never recorded", () => {
    const handedOver = (age: number) => ({
      operation_key: "payments:refund:rfd_synthetic_unreported",
      refund_id: "rfd_synthetic_unreported",
      payment_id: "pay_synthetic_refund",
      amount: "10.00",
      currency_code: "usd",
      processor_payment_reference: "pi_synthetic_refund",
      completed_at: new Date(Date.now() - age).toISOString(),
    });
    const hours = 60 * 60 * 1000;
    const atProcessor = (amount: string, processorStatus: string, currencyCode: string | null = "usd") => ({
      refunds: [
        {
          refundId: "rfd_synthetic_unreported",
          processorRefundReference: "re_synthetic",
          amount,
          currencyCode,
          processorStatus,
        },
      ],
    });

    async function pass(
      age: number,
      answer: () => Promise<unknown>,
      row: Record<string, unknown> = {},
      eventStore: EventStore = createUnusedEventStore(),
    ) {
      const { db, succeededProviderOperations } = createReconciliationDb({
        unconfirmedRefundOperations: () => [{ ...handedOver(age), ...row }],
      });
      const retrievePaymentRefunds = vi.fn(answer);
      const processorGateway = { ...createProcessorGateway(), retrievePaymentRefunds };
      const services = createPaymentRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: db as never,
        processorGateway: processorGateway as never,
      });
      const result = await services.scanPaymentsNeedingReconciliation({ claimOwnerId: "synthetic_worker" }, context);
      return { result, retrievePaymentRefunds, processorGateway, checked: succeededProviderOperations };
    }

    it.each([
      ["no longer holds it", async () => ({ refunds: [] }), /no longer holds it, so it did not reach the buyer/],
      [
        "holds it for another amount",
        async () => atProcessor("4.00", "succeeded"),
        /for an amount other than the one recorded/,
      ],
      [
        "has completed it",
        async () => atProcessor("10.00", "succeeded"),
        /is completed at the payment processor and is not recorded as issued/,
      ],
    ])("lists it for an operator when the processor %s", async (_case, answer, reason) => {
      const { result, retrievePaymentRefunds, processorGateway, checked } = await pass(2 * hours, answer);

      expect(retrievePaymentRefunds).toHaveBeenCalledExactlyOnceWith({
        refundId: "rfd_synthetic_unreported",
        paymentId: "pay_synthetic_refund",
        processorPaymentReference: "pi_synthetic_refund",
      });
      expect(result.attention_items).toEqual([
        {
          kind: "provider-operation",
          payment_id: "pay_synthetic_refund",
          operation_key: "payments:refund:rfd_synthetic_unreported",
          reason: expect.stringMatching(reason),
        },
      ]);
      // Asking is all the pass does: nothing is sent, and the refund is only noted as checked.
      expect(processorGateway.createRefund).not.toHaveBeenCalled();
      expect(checked.map((values) => values[0])).toEqual(["payments:refund:rfd_synthetic_unreported"]);
    });

    it("compares a refund that also returns wallet balance by the processor's part of it", async () => {
      const { eventStore } = createInMemoryEventStore();
      await eventStore.appendToStream({
        streamId: "payments.payment-pay_synthetic_refund" as never,
        expectedVersion: "any" as never,
        context,
        events: [
          {
            eventType: "payments.payment-refund-requested",
            payload: {
              paymentId: "pay_synthetic_refund",
              refundId: "rfd_synthetic_unreported",
              orderIds: ["ord_1"],
              amount: "10.00",
              balanceCreditRefundAmount: "4.00",
              requestedAt: "2026-06-02T00:00:00.000Z",
            },
          },
        ],
      } as never);

      const under = await pass(2 * hours, async () => atProcessor("6.00", "pending"), {}, eventStore);
      expect(under.result).toMatchObject({ attention: 0, attention_items: [] });

      const whole = await pass(2 * hours, async () => atProcessor("10.00", "pending"), {}, eventStore);
      expect(whole.result.attention_items).toEqual([
        expect.objectContaining({ reason: expect.stringMatching(/for an amount other than the one recorded/) }),
      ]);
    });

    it("does not list it while the processor is still carrying it out", async () => {
      const { result } = await pass(2 * hours, async () => atProcessor("10.00", "pending"));

      expect(result).toMatchObject({ attention: 0, attention_items: [] });
    });

    it.each([
      ["did not answer", async () => Promise.reject(new Error("The payment processor did not answer.")), {}],
      ["could not be asked", async () => null, {}],
      ["has no payment to be asked about", async () => ({ refunds: [] }), { processor_payment_reference: null }],
    ])("waits a day before listing it when the processor %s", async (_case, answer, row) => {
      const early = await pass(2 * hours, answer, row);
      expect(early.result).toMatchObject({ attention: 0, attention_items: [] });

      const late = await pass(25 * hours, answer, row);
      expect(late.result.attention_items).toEqual([
        expect.objectContaining({
          kind: "provider-operation",
          operation_key: "payments:refund:rfd_synthetic_unreported",
          reason: expect.stringMatching(/more than a day ago and is not recorded as issued/),
        }),
      ]);
    });

    it.each([
      ["another currency", "10.00", "eur"],
      ["no currency it can read", "10.00", null],
      ["another currency and amount", "4.00", "eur"],
    ])("does not take a completed refund in %s as this one", async (_case, amount, currencyCode) => {
      const answer = async () => atProcessor(amount, "succeeded", currencyCode);

      // The answer is not clear, so the refund is asked about again before anyone is told.
      const early = await pass(2 * hours, answer);
      expect(early.result).toMatchObject({ attention: 0, attention_items: [] });
      expect(early.checked.map((values) => values[0])).toEqual(["payments:refund:rfd_synthetic_unreported"]);

      const late = await pass(25 * hours, answer);
      expect(late.result.attention_items).toEqual([
        {
          kind: "provider-operation",
          payment_id: "pay_synthetic_refund",
          operation_key: "payments:refund:rfd_synthetic_unreported",
          reason:
            "Refund rfd_synthetic_unreported was handed to the payment processor more than a day ago and is not recorded as issued. The processor does not list it in the currency recorded here; look it up there.",
        },
      ]);
      expect(late.processorGateway.createRefund).not.toHaveBeenCalled();
    });

    it("says how many it did not check in the pass", async () => {
      const { result } = await pass(2 * hours, async () => atProcessor("10.00", "pending"), { total: "13" });

      expect(result.attention_items).toEqual([
        {
          kind: "provider-operation",
          reason:
            "12 more refunds handed to the payment processor are not recorded as issued and were not checked in this pass.",
        },
      ]);
    });
  });

  describe("refund decisions that wait on a read model", () => {
    const waiting = {
      order_id: "ord_synthetic_waiting",
      payment_id: null,
      reason: "The refund decision for order ord_synthetic_waiting has been waiting since 2026-10-04T12:00:00.000Z.",
    };
    const unlisted = { order_id: null, payment_id: null, reason: "3 more refund decisions are waiting." };

    it("lists the ones that have waited too long on every pass", async () => {
      const { db } = createReconciliationDb({ providerOperationsNeedingReconciliation: () => [] });
      const services = createPaymentRuntime({
        eventStore: createUnusedEventStore(),
        checkpointStore: createCheckpointStore(),
        db: db as never,
        processorGateway: createProcessorGateway(),
        refundEffectWaits: { listOverdue: async () => ({ listed: [waiting], unlisted }) },
      });

      for (let pass = 0; pass < 2; pass += 1) {
        const result = await services.scanPaymentsNeedingReconciliation({ claimOwnerId: "synthetic_worker" }, context);
        expect(result).toMatchObject({ attention: 2 });
        expect(result.attention_items).toEqual([
          { kind: "refund-effect", ...waiting },
          { kind: "refund-effect", ...unlisted },
        ]);
      }
    });
  });

  it("reports a refund once on the pass that parks it", async () => {
    const { eventStore } = createInMemoryEventStore();
    const refundId = "rfd_synthetic_old";
    const old = {
      operation_key: `payments:refund:${refundId}`,
      provider_name: "stripe",
      operation_kind: "refund-effect",
      account_id: "acc_buyer",
      payment_id: "pay_synthetic_refund",
      idempotency_key: `payments:refund:${refundId}`,
      provider_object_reference: "pi_synthetic_refund",
      status: "pending",
      created_at: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    };
    let reason: unknown = null;
    const { db } = createReconciliationDb({
      providerOperationsNeedingReconciliation: () => [old],
      parkedRefundOperations: () =>
        reason ? [{ operation_key: old.operation_key, payment_id: old.payment_id, error_message: reason }] : [],
    });
    await refundAggregate(eventStore).commandHandler({
      streamId: `payments.refund-${refundId}`,
      command: {
        type: "RequestRefund",
        refundId: refundId as never,
        paymentId: old.payment_id as never,
        orderIds: ["ord_1" as never],
        amount: "3.00",
        currencyCode: "usd" as never,
        reason: "Self-service purchase cancellation for order ord_1.",
        processorName: "stripe",
        requestedAt: old.created_at,
      },
      context,
    });
    const query = db.query.getMockImplementation()!;
    db.query.mockImplementation(async (sql: string, params?: readonly unknown[]) => {
      if (sql.includes("UPDATE payments_provider_operations") && sql.includes("SET status = 'failed'")) {
        reason = params?.[1];
      }
      return query(sql, params);
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway: createProcessorGateway(),
    });

    const result = await services.scanPaymentsNeedingReconciliation({ claimOwnerId: "synthetic_worker" }, context);

    expect(result.attention_items).toEqual([
      {
        kind: "provider-operation",
        operation_key: old.operation_key,
        reason: expect.stringContaining("unresolved beyond the safe processor retry window"),
      },
    ]);
  });

  it("stops submitting before its claims lapse and hands the rest back for the next pass", async () => {
    const { eventStore } = createInMemoryEventStore();
    const processorGateway = createProcessorGateway();
    const paymentId = "pay_synthetic_refund";
    const reservedAt = new Date().toISOString();
    const refundIds = ["rfd_synthetic_a", "rfd_synthetic_b", "rfd_synthetic_c"];
    const { db } = createReconciliationDb({
      providerOperationsNeedingReconciliation: () =>
        refundIds.map((refundId) => ({
          operation_key: `payments:refund:${refundId}`,
          provider_name: "stripe",
          operation_kind: "refund-effect",
          account_id: "acc_buyer",
          payment_id: paymentId,
          idempotency_key: `payments:refund:${refundId}`,
          provider_object_reference: "pi_synthetic_refund",
          status: "pending",
          created_at: reservedAt,
        })),
    });
    for (const refundId of refundIds) {
      await refundAggregate(eventStore).commandHandler({
        streamId: `payments.refund-${refundId}`,
        command: {
          type: "RequestRefund",
          refundId: refundId as never,
          paymentId: paymentId as never,
          orderIds: ["ord_1" as never],
          amount: "2.00",
          currencyCode: "usd" as never,
          reason: "Self-service purchase cancellation for order ord_1.",
          processorName: "stripe",
          requestedAt: reservedAt,
        },
        context,
      });
    }
    // The first answer takes longer than the claim leaves room for.
    processorGateway.createRefund.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return { processorName: "stripe", processorRefundReference: "re_synthetic_a", processorStatus: "pending" };
    });
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });

    const result = await services.scanPaymentsNeedingReconciliation(
      { claimOwnerId: "synthetic_worker", claimTtlMs: 400 },
      context,
    );

    expect(result).toMatchObject({ provider_operations_checked: 1, provider_operations_resolved: 1 });
    expect(processorGateway.createRefund).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ refundId: "rfd_synthetic_a" }),
    );
    const released = db.query.mock.calls.filter(
      ([sql]) => String(sql).includes("UPDATE payments_work_claims") && String(sql).includes("owner_id = $2"),
    );
    expect(released.map(([, values]) => values)).toEqual([
      [["payments:refund:rfd_synthetic_b", "payments:refund:rfd_synthetic_c"], "synthetic_worker"],
    ]);
  });

  it("marks an orphaned pending provider operation failed when support-safe provider lookup finds nothing", async () => {
    const processorGateway = createProcessorGateway();
    const { db, failedProviderOperations } = createReconciliationDb({
      providerOperationsNeedingReconciliation: () => [
        {
          operation_key: "payment:pay_orphan:create",
          provider_name: "stripe",
          operation_kind: "payment-session-create",
          account_id: "acc_buyer",
          payment_id: "pay_orphan",
          idempotency_key: "payments:payment:pay_orphan:create",
          status: "pending",
          provider_object_reference: null,
          error_message: null,
          created_at: "2026-04-29T00:00:00.000Z",
          updated_at: "2026-04-29T00:00:00.000Z",
          completed_at: null,
        },
      ],
      paymentById: () => null,
    });
    const services = createPaymentRuntime({
      eventStore: createUnusedEventStore(),
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });

    const result = await services.scanPaymentsNeedingReconciliation({ limit: 10 }, context);

    expect(result).toMatchObject({
      checked: 0,
      provider_operations_checked: 1,
      provider_operations_resolved: 1,
      attention: 0,
    });
    expect(failedProviderOperations).toHaveLength(1);
    expect(failedProviderOperations[0]?.[0]).toBe("payment:pay_orphan:create");
    expect(String(failedProviderOperations[0]?.[1])).toContain("Provider payment was not found");
  });

  it("resolves a provider-created orphan operation to operator attention when the local payment aggregate is missing", async () => {
    const processorGateway = createProcessorGateway();
    processorGateway.retrievePaymentResultByPaymentId.mockResolvedValue({
      processorName: "stripe",
      processorPaymentKind: "checkout-session",
      processorPaymentReference: "cs_orphan",
      processorStatus: "paid",
      outcome: "captured",
      occurredAt: "2026-04-29T00:10:00.000Z",
      internalPaymentId: "pay_orphan",
    } as never);
    const { db, reconciliationSummaries, succeededProviderOperations, providerIdempotencyKeys } =
      createReconciliationDb({
        providerOperationsNeedingReconciliation: () => [
          {
            operation_key: "payment:pay_orphan:create",
            provider_name: "stripe",
            operation_kind: "payment-session-create",
            account_id: "acc_buyer",
            payment_id: "pay_orphan",
            idempotency_key: "payments:payment:pay_orphan:create",
            status: "pending",
            provider_object_reference: null,
            error_message: null,
            created_at: "2026-04-29T00:00:00.000Z",
            updated_at: "2026-04-29T00:00:00.000Z",
            completed_at: null,
          },
        ],
        paymentById: () => null,
      });
    const services = createPaymentRuntime({
      eventStore: createUnusedEventStore(),
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway,
    });

    const result = await services.scanPaymentsNeedingReconciliation({ limit: 10 }, context);

    expect(result).toMatchObject({
      checked: 0,
      provider_operations_checked: 1,
      provider_operations_resolved: 1,
      attention: 1,
    });
    expect(succeededProviderOperations[0]?.[0]).toBe("payment:pay_orphan:create");
    expect(succeededProviderOperations[0]?.[1]).toBe("cs_orphan");
    expect(providerIdempotencyKeys).toHaveLength(1);
    expect(reconciliationSummaries.at(-1)).toMatchObject({
      attention_items: [
        expect.objectContaining({
          kind: "provider-operation",
          operation_key: "payment:pay_orphan:create",
          processor_payment_reference: "cs_orphan",
        }),
      ],
    });
  });
});

describe("reading many Stripe objects while one gets no answer", () => {
  const answers = new Map<string, unknown>();
  const requested: string[] = [];
  const stripe = createStripePaymentProcessorGateway({
    secretKey: "sk_test_synthetic",
    publishableKey: "pk_test_synthetic",
    webhookSecret: "whsec_synthetic",
    apiBaseUrl: "https://stripe.synthetic.test",
  });

  beforeEach(() => {
    vi.useFakeTimers();
    answers.clear();
    requested.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>((url, init) => {
        const reference = new URL(String(url)).pathname.split("/").at(-1)!;
        requested.push(reference);
        if (answers.has(reference)) return Promise.resolve(Response.json(answers.get(reference)));
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      }),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function afterTimeout(work: Promise<unknown>) {
    let outcome: unknown = "still waiting";
    void work.then(
      (value) => (outcome = value),
      (error: unknown) => (outcome = error),
    );
    await vi.advanceTimersByTimeAsync(STRIPE_REQUEST_TIMEOUT_MS);
    return outcome;
  }

  it("goes on to the next payment and leaves the unanswered one for the next run", async () => {
    const payment = (id: string) => ({
      ...existingPaymentRow(),
      payment_id: `pay_${id}`,
      processor_payment_reference: `pi_${id}`,
    });
    const { db, reconciliationSummaries } = createReconciliationDb({
      paymentsNeedingReconciliation: () => [payment("silent"), payment("answers")],
    });
    answers.set("pi_answers", {
      id: "pi_answers",
      status: "requires_payment_method",
      metadata: { payment_id: "pay_answers" },
    });
    const services = createPaymentRuntime({
      eventStore: createUnusedEventStore(),
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway: stripe,
    });

    const outcome = await afterTimeout(services.scanPaymentsNeedingReconciliation({ limit: 10 }, context));

    expect(outcome).toMatchObject({ checked: 2, repaired: 0 });
    expect(requested).toEqual(["pi_silent", "pi_answers"]);
    expect(reconciliationSummaries.at(-1)).toMatchObject({
      attention_items: [
        { payment_id: "pay_silent", reason: "Provider payment lookup failed." },
        { payment_id: "pay_answers", reason: expect.not.stringContaining("lookup failed") },
      ],
    });
  });

  it("refreshes the other saved payment methods, then says the refresh was not complete", async () => {
    const instrument = (id: string) => ({
      instrument_id: `sci_${id}`,
      account_id: "acc_buyer",
      payment_method_category: "card",
      provider: "stripe",
      provider_customer_reference: "cus_buyer",
      provider_reference: `pm_${id}`,
      display_label: "Saved card",
      confirmation_experience: "off-session-token",
      readiness: "ready",
      allow_redisplay: "always",
      consent_id: "consent_1",
      consent_text: "Save for future checkout.",
      removed_at: null,
      is_default: false,
      created_at: "2026-04-29T00:00:00.000Z",
      updated_at: "2026-04-29T00:00:00.000Z",
    });
    const db = createOrderInputDb({ savedCheckoutInstrumentRows: [instrument("a_silent"), instrument("b_answers")] });
    answers.set("pm_b_answers", {
      id: "pm_b_answers",
      type: "card",
      customer: "cus_buyer",
      allow_redisplay: "always",
      card: { brand: "visa", last4: "4242" },
    });
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const services = createPaymentRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: db as never,
      processorGateway: stripe,
    });

    const outcome = await afterTimeout(
      services.reconcileSavedCheckoutInstruments({ accountId: "acc_buyer" as never }, context),
    );

    expect(outcome).toBeInstanceOf(ProviderTimeoutError);
    const rows = new Map(db.readSavedCheckoutInstruments().map((row) => [row.instrument_id, row]));
    expect(rows.get("sci_a_silent")).toMatchObject({ readiness: "ready", display_label: "Saved card" });
    expect(rows.get("sci_b_answers")?.display_label).not.toBe("Saved card");
    expect(readAllEvents().map((event) => event.eventType)).toEqual(["payments.checkout-affordances-published"]);
  });
});
