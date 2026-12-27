import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderTimeoutError } from "@chase-sets/http/provider-errors";
import { STRIPE_REQUEST_TIMEOUT_MS } from "@chase-sets/stripe-config";
import { createStripePaymentProcessorGateway } from "./index";

const gateway = () =>
  createStripePaymentProcessorGateway({
    secretKey: "sk_test_synthetic",
    publishableKey: "pk_test_synthetic",
    webhookSecret: "whsec_synthetic",
    apiBaseUrl: "https://stripe.synthetic.test",
  });

/** Like `fetch` to a provider that accepts the request and never answers. */
const neverAnswers = () =>
  vi.fn<typeof globalThis.fetch>(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      }),
  );

/** What the request has settled to once the timeout has passed, or "still waiting". */
async function afterTimeout(request: Promise<unknown>) {
  let outcome: unknown = "still waiting";
  void request.then(
    (value) => (outcome = value),
    (error: unknown) => (outcome = error),
  );
  await vi.advanceTimersByTimeAsync(STRIPE_REQUEST_TIMEOUT_MS);
  return outcome;
}

const refund = {
  refundId: "rfd_1" as never,
  paymentId: "pay_1" as never,
  processorPaymentReference: "pi_1",
  orderIds: ["ord_1" as never],
  amount: "10.00",
  currencyCode: "usd" as const,
  reason: "Order cancelled.",
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Stripe payment requests that get no answer", () => {
  it("ends a read as an unavailable provider", async () => {
    vi.stubGlobal("fetch", neverAnswers());

    const outcome = await afterTimeout(gateway().retrieveSavedPaymentMethod("pm_1"));

    expect(outcome).toBeInstanceOf(ProviderTimeoutError);
    expect(outcome).toMatchObject({ category: "provider_unavailable" });
  });

  it("ends a write without a provider answer and repeats it with the same idempotency key", async () => {
    const fetch = neverAnswers();
    vi.stubGlobal("fetch", fetch);

    const outcome = await afterTimeout(gateway().createRefund(refund));
    expect(outcome).toBeInstanceOf(ProviderTimeoutError);
    expect((outcome as ProviderTimeoutError).providerStatus).toBeUndefined();

    fetch.mockResolvedValueOnce(Response.json({ id: "re_1", status: "succeeded" }));
    await expect(gateway().createRefund(refund)).resolves.toMatchObject({ processorRefundReference: "re_1" });
    const [first, second] = fetch.mock.calls.map(([, init]) => ({
      key: new Headers(init?.headers).get("Idempotency-Key"),
      body: String(init?.body),
    }));
    expect(first?.key).toBe("payments:refund:rfd_1");
    expect(second).toEqual(first);
  });

  it("does not take a stalled refusal for a refusal", async () => {
    const stalled = Response.json({}, { status: 402 });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async (_url, init) => {
        stalled.json = () =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          });
        return stalled;
      }),
    );

    const outcome = await afterTimeout(gateway().createRefund(refund));

    expect(outcome).toBeInstanceOf(ProviderTimeoutError);
    expect((outcome as ProviderTimeoutError).providerStatus).toBeUndefined();
  });
});
