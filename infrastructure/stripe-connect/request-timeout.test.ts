import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderTimeoutError } from "@chase-sets/http/provider-errors";
import { STRIPE_REQUEST_TIMEOUT_MS } from "@chase-sets/stripe-config";
import { createStripeConnectMoneyMovementGateway } from "./index";

const gateway = () =>
  createStripeConnectMoneyMovementGateway({
    secretKey: "sk_test_synthetic",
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

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Stripe Connect requests that get no answer", () => {
  it("ends a read as an unavailable provider", async () => {
    vi.stubGlobal("fetch", neverAnswers());

    const outcome = await afterTimeout(
      gateway().retrieveConnectedAccountPayout({ providerReference: "acct_1", providerPayoutReference: "po_1" }),
    );

    expect(outcome).toBeInstanceOf(ProviderTimeoutError);
    expect(outcome).toMatchObject({ category: "provider_unavailable" });
  });

  it("ends a transfer without a provider answer and keeps its idempotency key", async () => {
    const fetch = neverAnswers();
    vi.stubGlobal("fetch", fetch);

    const outcome = await afterTimeout(
      gateway().transferPlatformBalanceToConnectedAccount({
        accountId: "acc_1" as never,
        payoutId: "pyt_1" as never,
        providerReference: "acct_1",
        amount: "10.00",
        currencyCode: "usd",
        idempotencyKey: "payout_1_transfer",
      }),
    );

    expect(outcome).toBeInstanceOf(ProviderTimeoutError);
    expect((outcome as ProviderTimeoutError).providerStatus).toBeUndefined();
    expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("Idempotency-Key")).toBe("payout_1_transfer");
  });

  it("still lets a caller stop its own read sooner", async () => {
    vi.stubGlobal("fetch", neverAnswers());
    const caller = new AbortController();
    const reason = new Error("The probe ran out of time.");

    const read = gateway().retrieveConnectedAccountPayout(
      { providerReference: "acct_1", providerPayoutReference: "po_1" },
      { signal: caller.signal },
    );
    caller.abort(reason);

    await expect(read).rejects.toBe(reason);
  });
});
