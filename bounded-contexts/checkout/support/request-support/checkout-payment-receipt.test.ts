import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHASE_SETS_READ_AFTER_WRITE_HEADER,
  CHASE_SETS_READ_TARGET_CONTEXT_HEADER,
  decodeFreshWriteReceipt,
} from "@chase-sets/http/responses";
import { CHASE_SETS_INTERNAL_API_ORIGIN_ENV } from "@chase-sets/platform-runtime/http";
import { createCheckoutPaymentThroughPayments } from "./checkout-confirmation";

// Payments' own request client, down to the wire: checkout-confirmation.test.ts replaces it.

const orderCreationWriteResult = {
  orderIds: ["ord_1"],
  commandReceipt: {
    mode: "eventual",
    commitPosition: "42",
    commitEventIds: ["evt_order_created"],
    commitPositions: [{ sourceContextName: "ordering", maxGlobalPosition: "42", eventIds: ["evt_order_created"] }],
  },
};

const feeQuote = {
  payment_method_category: "card",
  external_basis_amount: "24.99",
  marketplace_checkout_fee_amount: "1.06",
  marketplace_checkout_fee_reduction_amount: "0.00",
  total_amount: "26.05",
  processor_amount: "26.05",
  policy_version: "marketplace-checkout-fee-v1",
  quote_fingerprint: "quote_1",
  quoted_at: "2026-04-01T00:00:00.000Z",
};

const checkoutStatus = {
  order_ids: ["ord_1"],
  currency_code: "usd",
  amount: "24.99",
  marketplace_checkout_fee: feeQuote,
  payment_method_quotes: [feeQuote],
  wallet_credit: { requested_amount: "0.00", applied_amount: "0.00", external_amount: "24.99" },
  can_start_payment: true,
  unavailable_reasons: [],
  unavailable_reason_details: [],
};

const payment = {
  payment_id: "pay_1",
  buyer_account_id: "acc_buyer",
  order_ids: ["ord_1"],
  amount: "24.99",
  balance_credit_amount: "0.00",
  processor_amount: "24.99",
  marketplace_checkout_fee_amount: "1.06",
  marketplace_checkout_fee_policy_version: "marketplace-checkout-fee-v1",
  marketplace_checkout_fee_quote_fingerprint: "quote_1",
  payment_method_category: "card",
  saved_checkout_instrument_id: null,
  currency_code: "usd",
  processor_name: "stripe",
  processor_payment_kind: "payment-intent",
  processor_payment_reference: "pi_1",
  processor_client_secret: null,
  processor_redirect_url: null,
  processor_status: "requires_payment_method",
  source_context: "checkout",
  source_reference_id: "chk_1",
  status: "pending-confirmation",
  failure_code: null,
  failure_message: null,
  created_at: "2026-04-01T00:00:00.000Z",
  updated_at: "2026-04-01T00:00:00.000Z",
  captured_at: null,
  failed_at: null,
  cancelled_at: null,
  processor_publishable_key: "pk_test_1",
  provider_events: [],
};

/** What Payments answers while its copy of the order is behind the receipt (`api-mounts.ts`). */
const held = () => Response.json({ error: { code: "projection_freshness_timeout" } }, { status: 503 });

const payNow = (options?: Parameters<typeof createCheckoutPaymentThroughPayments>[11]) =>
  createCheckoutPaymentThroughPayments(
    new Request("https://checkout.test/account/checkout-sessions/chk_1/confirm"),
    "chk_1",
    ["ord_1"],
    null,
    "card",
    "quote_1",
    null,
    false,
    "/account/payments/:paymentId",
    null,
    orderCreationWriteResult,
    options,
  );

describe("checkout payment start after creating the orders", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();

  beforeEach(() => {
    fetch.mockReset();
    vi.stubEnv(CHASE_SETS_INTERNAL_API_ORIGIN_ENV, "https://api.internal.test");
    vi.stubGlobal("fetch", fetch);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("checkout confirmation payments read carries the receipt through a freshness hold", async () => {
    fetch
      .mockResolvedValueOnce(held())
      .mockResolvedValueOnce(Response.json(checkoutStatus))
      .mockResolvedValueOnce(Response.json(payment, { status: 201 }));

    await expect(payNow({ maxAttempts: 3, delayMs: 0 })).resolves.toMatchObject({ payment_id: "pay_1" });

    expect(fetch.mock.calls.map(([url, init]) => [init?.method, new URL(String(url)).pathname])).toEqual([
      ["GET", "/api/marketplace/account/checkout/status"],
      ["GET", "/api/marketplace/account/checkout/status"],
      ["POST", "/api/marketplace/account/payments"],
    ]);
    for (const [, init] of fetch.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get(CHASE_SETS_READ_TARGET_CONTEXT_HEADER)).toBe("payments");
      expect(decodeFreshWriteReceipt(headers.get(CHASE_SETS_READ_AFTER_WRITE_HEADER))).toMatchObject({
        commitPosition: "42",
        sources: [{ sourceContextName: "ordering", maxGlobalPosition: "42", eventIds: ["evt_order_created"] }],
      });
    }
  });

  it("stops asking after fifteen seconds when every read is held, and starts no payment", async () => {
    vi.useFakeTimers();
    fetch.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      return held();
    });

    const startedAt = Date.now();
    const answer = payNow().then(
      () => null,
      (error: unknown) => error,
    );
    await vi.runAllTimersAsync();

    await expect(answer).resolves.toMatchObject({ status: 503 });
    expect(Date.now() - startedAt).toBeLessThanOrEqual(18_000);
    expect(fetch.mock.calls.map(([, init]) => init?.method)).not.toContain("POST");
  });
});
