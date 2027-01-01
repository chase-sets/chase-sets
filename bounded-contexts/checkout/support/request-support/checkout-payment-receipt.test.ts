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

  /** What Payments answers once it has the order, while the order's stock is not held yet. */
  const reserving = () =>
    Response.json({ error: { code: "order_not_payment_ready", message: "Not yet." } }, { status: 400 });

  it.each([
    ["its copy of the order is behind", held, 2_500],
    ["the order's stock is not held yet", reserving, 0],
  ])("starts the payment once Payments is ready after 25 seconds in which %s", async (_name, pending, heldMs) => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    fetch.mockImplementation(async (_url, init) => {
      if (Date.now() - startedAt >= 25_000) {
        return init?.method === "POST" ? Response.json(payment, { status: 201 }) : Response.json(checkoutStatus);
      }
      await new Promise((resolve) => setTimeout(resolve, heldMs));
      return pending();
    });

    const paid = payNow();
    await vi.runAllTimersAsync();

    await expect(paid).resolves.toMatchObject({ payment_id: "pay_1" });
    expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });

  it("stops asking after thirty seconds in which the stock is not held, and starts no payment", async () => {
    vi.useFakeTimers();
    const startedAt = Date.now();
    fetch.mockImplementation(async () => reserving());

    const answer = payNow().then(
      () => null,
      (error: unknown) => error,
    );
    await vi.runAllTimersAsync();

    await expect(answer).resolves.toMatchObject({ status: 400 });
    expect(Date.now() - startedAt).toBe(30_000);
    expect(fetch.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it("stops asking after eleven slow held reads, and starts no payment", async () => {
    vi.useFakeTimers();
    fetch.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      return held();
    });

    const answer = payNow().then(
      () => null,
      (error: unknown) => error,
    );
    await vi.runAllTimersAsync();

    await expect(answer).resolves.toMatchObject({ status: 503 });
    // A read takes 2.5 seconds and the pause after it half a second, so the eleventh starts at thirty and is the last.
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(Array(11).fill("GET"));
  });
});
