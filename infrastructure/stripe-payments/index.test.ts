import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStripePaymentProcessorGateway } from ".";
import { STRIPE_API_VERSION } from "@chase-sets/stripe-config";
import { testPaymentProcessorGatewayContract } from "@chase-sets/payment-processing/gateway-contract";
import { DeferredPaymentNotSent } from "@chase-sets/payment-processing";
import {
  ProviderAdapterError,
  ProviderDefinitiveRefusalError,
  ProviderIdempotencyConflictError,
} from "@chase-sets/http/provider-errors";

function signature(rawBody: string, secret: string, timestamp: number) {
  const digest = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return `t=${timestamp},v1=${digest}`;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((finish, fail) => {
    resolve = finish;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function formSnapshot(body: BodyInit | null | undefined) {
  const form = new URLSearchParams(String(body));
  expect(
    [...form.keys()].some((key) => key === "payment_method_types" || key.startsWith("payment_method_types[")),
  ).toBe(false);
  return Object.fromEntries(form.entries());
}

const syntheticSetupReferenceA = "seti_SYNTHETIC_6732_A";
const syntheticSetupReferenceB = "seti_SYNTHETIC_6732_B";
const syntheticSetupCancellationKeyA =
  "payments:setup-intent-cancel:v1:5d6f7dc35331f6fc22f97064baca7be1bd0fc3b6df178944dd93e942d6f4e851";
const syntheticSetupCancellationKeyB =
  "payments:setup-intent-cancel:v1:222f8bf9de2e3a05eb232016d8e67c19a5ec98c92367af6adb0e666e53cbdaba";

function stripeGateway(
  apiBaseUrl = "https://stripe.test",
  currentOpenWindow: NonNullable<
    Parameters<typeof createStripePaymentProcessorGateway>[0]["evidenceWindowCorrelation"]
  >["currentOpenWindow"] = async () => null,
) {
  return createStripePaymentProcessorGateway({
    secretKey: "sk_test",
    publishableKey: "pk_test",
    webhookSecret: "whsec_test",
    apiBaseUrl,
    evidenceWindowCorrelation: { currentOpenWindow },
  });
}

function stripeResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function requestIdempotencyKey(init: RequestInit | undefined) {
  return new Headers(init?.headers).get("Idempotency-Key");
}

function containsForbiddenSetupCancellationEvidenceMarker(value: string) {
  return /seti_|sk_(?:test|live)_|whsec_/i.test(value);
}

const contractWebhookSecret = "whsec_gateway_contract";
let contractFetchMock = vi.fn();

testPaymentProcessorGatewayContract(
  () =>
    createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: contractWebhookSecret,
      apiBaseUrl: "https://stripe.contract.test",
    }),
  {
    prepare: () => {
      let setupStatus = "requires_payment_method";
      contractFetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/v1/setup_intents/seti_gateway_contract")) {
          if (init?.method === "POST") {
            setupStatus = "canceled";
          }
          return Response.json({ id: "seti_gateway_contract", status: setupStatus });
        }
        if (url.includes("/v1/payment_intents/")) {
          return Response.json({ id: "pi_gateway_contract", status: "requires_payment_method", payment_method: null });
        }
        return Response.json({
          id: "cs_gateway_contract",
          object: "checkout.session",
          status: "open",
          payment_status: "unpaid",
          url: "https://checkout.contract.test/session",
        });
      });
      vi.stubGlobal("fetch", contractFetchMock);
    },
    cleanup: () => vi.unstubAllGlobals(),
    assertIdempotency: () => {
      expect(contractFetchMock).toHaveBeenCalledTimes(2);
      for (const [, init] of contractFetchMock.mock.calls as unknown as [string, RequestInit][]) {
        expect((init.headers as Headers).get("Idempotency-Key")).toBe("payments:contract:payment");
      }
    },
    createWebhookInput: (kind) => {
      const timestamp = Math.floor(Date.now() / 1000);
      const rawBody = JSON.stringify({
        id: `evt_${kind}`,
        type: kind === "payment-captured" ? "payment_intent.succeeded" : "payment_intent.payment_failed",
        created: timestamp,
        data: {
          object: {
            id: `pi_${kind}`,
            status: kind === "payment-captured" ? "succeeded" : "requires_payment_method",
            metadata: { payment_id: "pay_gateway_contract" },
            ...(kind === "payment-failed"
              ? { last_payment_error: { code: "card_declined", message: "Declined" } }
              : {}),
          },
        },
      });
      return {
        rawBody,
        signatureHeader: signature(rawBody, contractWebhookSecret, timestamp),
      };
    },
  },
);

describe("Stripe payment processor gateway", () => {
  it("pins Endive exactly", () => {
    expect(STRIPE_API_VERSION).toBe("2026-10-28.endive");
  });

  it.each([
    ["a captured intent", { status: "succeeded" }, null, "13.97"],
    ["an intent that waits on the buyer", { status: "requires_action" }, null, "15.00"],
    ["the captured intent of a session", { status: "succeeded" }, "paid", "13.97"],
    ["a paid session without an intent", null, "paid", "12.34"],
    ["an unpaid session", { status: "requires_payment_method" }, "unpaid", "12.34"],
  ])("reports the amount and currency of %s", async (_, state, paymentStatus, amount) => {
    const intent = state && {
      id: "pi_amount",
      object: "payment_intent",
      amount: 15_00,
      amount_received: state.status === "succeeded" ? 13_97 : 0,
      currency: "USD",
      ...state,
    };
    const session = {
      id: "cs_amount",
      object: "checkout.session",
      status: paymentStatus === "paid" ? "complete" : "open",
      payment_status: paymentStatus,
      payment_intent: intent?.id ?? null,
      amount_total: 12_34,
      currency: "usd",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => Response.json(url.includes("/checkout/sessions/") ? session : intent)),
    );
    await expect(
      stripeGateway().retrievePaymentResult(paymentStatus ? "cs_amount" : "pi_amount"),
    ).resolves.toMatchObject({ amount, currencyCode: "usd" });
  });

  it.each([
    ["nothing", { amount_refunded: 0, refunded: false, disputed: false }, undefined],
    ["a part", { amount_refunded: 100, refunded: false, disputed: false }, "some"],
    ["everything", { amount_refunded: 2606, refunded: true, disputed: false }, "all"],
    ["a dispute", { amount_refunded: 0, refunded: false, disputed: true }, "some"],
    ["a dispute after a refund", { amount_refunded: 2606, refunded: true, disputed: true }, "some"],
  ])("says how much captured money went back after %s", async (_, facts, returnedMoney) => {
    const intent = {
      id: "pi_returned",
      status: "succeeded",
      amount_received: 2606,
      currency: "usd",
      latest_charge: "ch_returned",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        Response.json(
          url.includes("/charges/")
            ? { id: "ch_returned", ...facts }
            : url.includes("/checkout/sessions/")
              ? { id: "cs_returned", object: "checkout.session", payment_status: "paid", payment_intent: "pi_returned" }
              : intent,
        ),
      ),
    );
    const gateway = stripeGateway();
    for (const reference of ["pi_returned", "cs_returned"]) {
      const result = await gateway.retrievePaymentResult(reference);
      expect(result).toMatchObject({ outcome: "captured", amount: "26.06" });
      expect(result?.returnedMoney).toBe(returnedMoney);
    }
    const created = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_returned",
      type: "payment_intent.succeeded",
      created,
      data: { object: intent },
    });
    const event = await gateway.parseWebhook({ rawBody, signatureHeader: signature(rawBody, "whsec_test", created) });
    expect(event?.kind).toBe("payment-captured");
    expect(event?.returnedMoney).toBe(returnedMoney);
  });

  it.each([
    ["two amounts", {}, { depositType: "amounts" }],
    ["one deposit with a code", { microdeposit_type: "descriptor_code" }, { depositType: "descriptor-code" }],
    ["no arrival date", { arrival_date: null }, { arrivesAt: null }],
    ["no page to confirm them on", { hosted_verification_url: null }, null],
    ["a page without https", { hosted_verification_url: "http://payments.stripe.test/m" }, null],
    ["deposits that were confirmed", { status: "processing" }, null],
  ] as const)("says that a typed-in bank account waits for its deposits: %s", async (_, change, expected) => {
    const { status = "requires_action", ...deposits }: Record<string, unknown> = change;
    const url = "https://payments.stripe.test/microdeposit/synthetic";
    const intent = {
      id: "pi_bank",
      status,
      amount: 2606,
      currency: "usd",
      next_action: {
        type: "verify_with_microdeposits",
        verify_with_microdeposits: {
          arrival_date: 1_767_600_000,
          hosted_verification_url: url,
          microdeposit_type: "amounts",
          ...deposits,
        },
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (address: string) =>
        Response.json(
          address.includes("/checkout/sessions/")
            ? {
                id: "cs_bank",
                object: "checkout.session",
                status: "complete",
                payment_status: "unpaid",
                payment_intent: "pi_bank",
              }
            : intent,
        ),
      ),
    );
    for (const reference of ["pi_bank", "cs_bank"]) {
      const result = await stripeGateway().retrievePaymentResult(reference);
      expect(result?.buyerAction).toEqual(
        expected
          ? {
              kind: "confirm-bank-deposits",
              depositType: "amounts",
              arrivesAt: new Date(1_767_600_000_000).toISOString(),
              url,
              ...expected,
            }
          : undefined,
      );
    }
  });

  it.each([
    ["data_share_only", "not-shifted"],
    ["authenticated", "shifted"],
    ["attempt_acknowledged", "attempted"],
  ])("retains %s authentication facts in reconciliation and signed webhooks", async (result, status) => {
    const charge = {
      id: "ch_endive",
      payment_intent: "pi_endive",
      metadata: { payment_id: "pay_endive", three_d_secure_requested: "any" },
      payment_method_details: { card: { three_d_secure: { result } } },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        Response.json(
          url.includes("/charges/")
            ? charge
            : {
                id: "pi_endive",
                status: "succeeded",
                latest_charge: charge,
                metadata: charge.metadata,
              },
        ),
      ),
    );
    const gateway = stripeGateway();
    const expected = { status, authenticationResult: result, threeDSecureRequested: "any" };
    await expect(gateway.retrievePaymentResult("pi_endive")).resolves.toMatchObject({
      liabilityShiftOutcome: expected,
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_endive",
      type: "payment_intent.succeeded",
      created: timestamp,
      api_version: STRIPE_API_VERSION,
      data: { object: { id: "pi_endive", status: "succeeded", latest_charge: "ch_endive", metadata: charge.metadata } },
    });
    await expect(
      gateway.parseWebhook({ rawBody, signatureHeader: signature(rawBody, "whsec_test", timestamp) }),
    ).resolves.toMatchObject({ liabilityShiftOutcome: expected });
  });

  it("identifies a page-limit rejection without submitting or retrying different evidence", async () => {
    const fetch = vi.fn(async (_url: string, init: RequestInit) =>
      init.method === "GET"
        ? stripeResponse({ id: "dp_endive", evidence_details: { submission_count: 0 } })
        : stripeResponse(
            {
              error: {
                code: "dispute_evidence_page_limit_exceeded",
                message: "Evidence exceeds page limit.",
              },
            },
            400,
          ),
    );
    vi.stubGlobal("fetch", fetch);
    await expect(
      stripeGateway().submitDisputeEvidence!({
        paymentId: "pay_endive" as never,
        providerDisputeId: "dp_endive",
        processorPaymentReference: "pi_endive",
        evidence: { uncategorizedText: "Test evidence" },
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("dispute_evidence_page_limit_exceeded"),
      providerStatus: 400,
      providerCode: "dispute_evidence_page_limit_exceeded",
    });
    expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["POST", "GET"]);
  });

  describe("when Stripe's answer to dispute evidence does not say whether it has any", () => {
    const refused = { error: { type: "idempotency_error", message: "Synthetic." } };
    const send = () =>
      stripeGateway().submitDisputeEvidence!({
        paymentId: "pay_1" as never,
        providerDisputeId: "dp_1",
        processorPaymentReference: "pi_1",
        evidence: { uncategorizedText: "Test evidence" },
      });
    const stripeAnswers = (sent: () => Response, dispute: () => Response) => {
      const fetch = vi.fn(async (_url: string, init: RequestInit) => (init.method === "GET" ? dispute() : sent()));
      vi.stubGlobal("fetch", fetch);
      return () => fetch.mock.calls.map(([url, init]) => `${init.method} ${new URL(url).pathname}`);
    };

    it.each([
      [400, refused],
      [500, { error: { type: "api_error", message: "Synthetic." } }],
    ])("takes evidence the dispute already has as sent after a %i", async (status, body) => {
      const calls = stripeAnswers(
        () => stripeResponse(body, status),
        () => stripeResponse({ id: "dp_1", status: "under_review", evidence_details: { submission_count: 1 } }),
      );
      await expect(send()).resolves.toMatchObject({
        outcome: "submitted",
        providerDisputeId: "dp_1",
        processorStatus: "under_review",
      });
      expect(calls()).toEqual(["POST /v1/disputes/dp_1", "GET /v1/disputes/dp_1"]);
    });

    it.each([
      [400, "lost", { submission_count: 0 }],
      [400, "won", null],
      [500, "warning_closed", undefined],
      [400, "prevented", { submission_count: 0 }],
    ])("says after a %i that a %s dispute closed without evidence", async (status, disputeStatus, evidence_details) => {
      stripeAnswers(
        () => stripeResponse(refused, status),
        () => stripeResponse({ id: "dp_1", status: disputeStatus, evidence_details }),
      );
      await expect(send()).resolves.toEqual({
        outcome: "closed-without-evidence",
        providerDisputeId: "dp_1",
        processorStatus: disputeStatus,
      });
    });

    it("takes evidence a closed dispute has as sent", async () => {
      stripeAnswers(
        () => stripeResponse(refused, 400),
        () => stripeResponse({ id: "dp_1", status: "lost", evidence_details: { submission_count: 1 } }),
      );
      await expect(send()).resolves.toMatchObject({ outcome: "submitted", processorStatus: "lost" });
    });

    it.each([{ submission_count: 0 }, null, undefined])(
      "keeps Stripe's first answer when the dispute shows no evidence: %j",
      async (evidence_details) => {
        stripeAnswers(
          () => stripeResponse(refused, 400),
          () => stripeResponse({ id: "dp_1", status: "needs_response", evidence_details }),
        );
        await expect(send()).rejects.toMatchObject({ providerStatus: 400, providerCode: "idempotency_error" });
      },
    );

    it("reports the lookup's own failure, which a later attempt can clear", async () => {
      stripeAnswers(
        () => stripeResponse(refused, 400),
        () => stripeResponse({ error: { message: "Synthetic." } }, 503),
      );
      await expect(send()).rejects.toMatchObject({ providerStatus: 503 });
    });

    it.each([401, 429, 503])("does not look after a %i", async (status) => {
      const calls = stripeAnswers(
        () => stripeResponse({ error: { message: "Synthetic." } }, status),
        () => stripeResponse({ id: "dp_1", evidence_details: { submission_count: 1 } }),
      );
      await expect(send()).rejects.toMatchObject({ providerStatus: status });
      expect(calls()).toEqual(["POST /v1/disputes/dp_1"]);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("rejects statement descriptor suffixes outside Stripe's constraints", () => {
    expect(() =>
      createStripePaymentProcessorGateway({
        secretKey: "sk_test",
        publishableKey: "pk_test",
        webhookSecret: "whsec_test",
        statementDescriptorSuffix: "TOO-LONG-SUFFIX",
      }),
    ).toThrow("Stripe statement descriptor suffix must be 1-10 characters");
  });

  it("submits dispute evidence with Stripe evidence fields and idempotency", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "dp_123", status: "under_review" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    const result = await gateway.submitDisputeEvidence!({
      paymentId: "pay_123" as never,
      providerDisputeId: "dp_123",
      providerChargeReference: "ch_123",
      processorPaymentReference: "pi_123",
      idempotencyKey: "payments:dispute:dp_123:evidence",
      evidence: {
        customerEmailAddress: "buyer@example.test",
        customerName: "Buyer Example",
        productDescription: "1 x Test card",
        shippingAddress: "Buyer Example\n123 Test St\nChicago, IL 60601\nUS",
        shippingCarrier: "USPS",
        shippingDate: "2026-07-02",
        shippingTrackingNumber: "940000000000000000",
        uncategorizedText: "Delivery confirmed at 2026-07-04T15:00:00.000Z.",
      },
    });

    expect(result).toMatchObject({
      outcome: "submitted",
      processorName: "stripe",
      providerDisputeId: "dp_123",
      processorStatus: "under_review",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://stripe.test/v1/disputes/dp_123",
      expect.objectContaining({ method: "POST", headers: expect.any(Headers) }),
    );
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Headers).get("Idempotency-Key")).toBe("payments:dispute:dp_123:evidence");
    expect(formSnapshot(init.body)).toMatchObject({
      "evidence[customer_email_address]": "buyer@example.test",
      "evidence[customer_name]": "Buyer Example",
      "evidence[product_description]": "1 x Test card",
      "evidence[shipping_address]": "Buyer Example\n123 Test St\nChicago, IL 60601\nUS",
      "evidence[shipping_carrier]": "USPS",
      "evidence[shipping_date]": "2026-07-02",
      "evidence[shipping_tracking_number]": "940000000000000000",
      "evidence[uncategorized_text]": "Delivery confirmed at 2026-07-04T15:00:00.000Z.",
      "metadata[payment_id]": "pay_123",
      "metadata[provider_charge_reference]": "ch_123",
      "metadata[processor_payment_reference]": "pi_123",
      submit: "true",
    });

    vi.unstubAllGlobals();
  });

  it("creates Checkout Sessions through Stripe with API version, managed Elements, and metadata", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "cs_123",
            object: "checkout.session",
            client_secret: "cs_123_secret",
            status: "open",
            payment_status: "unpaid",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });
    const payment = await gateway.createPaymentSession({
      paymentId: "pay_123" as never,
      buyerAccountId: "acc_buyer" as never,
      orderIds: ["ord_123" as never],
      amount: "12.34",
      currencyCode: "usd",
      paymentMethodCategory: "card",
      description: "Test payment",
      providerCustomerReference: "cus_123",
      returnUrl: "https://marketplace.test/account/payments/pay_123",
      marketplaceRiskMetadata: {
        seller_account_ids: "acc_seller",
        seller_account_count: 1,
        high_dollar_order: true,
        fulfillment_required: true,
      },
    });

    expect(payment.processorPaymentReference).toBe("cs_123");
    expect(gateway.getPublicConfiguration().dynamicPaymentMethods).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://stripe.test/v1/checkout/sessions",
      expect.objectContaining({
        method: "POST",
        headers: expect.any(Headers),
      }),
    );
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Headers).get("Stripe-Version")).toBe(STRIPE_API_VERSION);
    expect((init.headers as Headers).get("Idempotency-Key")).toBe("payments:payment:pay_123:create");
    expect(String(init.body)).toContain("ui_mode=elements");
    expect(String(init.body)).toContain("mode=payment");
    expect(String(init.body)).toContain("return_url=https%3A%2F%2Fmarketplace.test%2Faccount%2Fpayments%2Fpay_123");
    expect(String(init.body)).toContain("metadata%5Bpayment_id%5D=pay_123");
    expect(formSnapshot(init.body)).toMatchObject({
      mode: "payment",
      ui_mode: "elements",
      return_url: "https://marketplace.test/account/payments/pay_123",
      client_reference_id: "pay_123",
      customer: "cus_123",
      "allowed_payment_method_types[0]": "card",
      "allowed_payment_method_types[1]": "link",
      "payment_intent_data[statement_descriptor_suffix]": "CHASESETS",
      "line_items[0][price_data][product_data][name]": "Test payment",
      "metadata[funds_strategy]": "platform-held",
      "metadata[explicit_payment_method_selection]": "true",
      "metadata[seller_account_ids]": "acc_seller",
      "metadata[high_dollar_order]": "true",
      "payment_intent_data[metadata][seller_account_count]": "1",
      "payment_intent_data[metadata][explicit_payment_method_selection]": "true",
      "payment_intent_data[transfer_group]": "payment:pay_123",
    });
    expect(formSnapshot(init.body)).not.toHaveProperty("payment_intent_data[transfer_data][destination]");
    expect(formSnapshot(init.body)).not.toHaveProperty("payment_intent_data[on_behalf_of]");
    expect(formSnapshot(init.body)).not.toHaveProperty("description");
    expect(formSnapshot(init.body)).not.toHaveProperty(
      "payment_intent_data[payment_method_options][card][request_three_d_secure]",
    );

    vi.unstubAllGlobals();
  });

  it("offers card-rail wallets and Link to guests without creating a Stripe Customer", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "cs_guest",
            object: "checkout.session",
            client_secret: "cs_guest_secret",
            status: "open",
            payment_status: "unpaid",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    await gateway.createPaymentSession({
      paymentId: "pay_guest" as never,
      buyerAccountId: "acc_guest" as never,
      orderIds: ["ord_guest" as never],
      amount: "12.34",
      currencyCode: "usd",
      paymentMethodCategory: "card",
      description: "Guest payment",
      returnUrl: "https://marketplace.test/checkout/payments/pay_guest",
    });

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(formSnapshot(init.body)).toMatchObject({
      "allowed_payment_method_types[0]": "card",
      "allowed_payment_method_types[1]": "link",
    });
    expect(Object.keys(formSnapshot(init.body)).join()).not.toContain("us_bank_account");
    expect(formSnapshot(init.body)).not.toHaveProperty("customer");

    vi.unstubAllGlobals();
  });

  it("keeps bank-category Checkout Sessions isolated from card-rail methods", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "cs_bank",
            object: "checkout.session",
            client_secret: "cs_bank_secret",
            status: "open",
            payment_status: "unpaid",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    await gateway.createPaymentSession({
      paymentId: "pay_bank" as never,
      buyerAccountId: "acc_buyer" as never,
      orderIds: ["ord_bank" as never],
      amount: "12.34",
      currencyCode: "usd",
      paymentMethodCategory: "bank-account",
      description: "Bank payment",
      providerCustomerReference: "cus_123",
    });

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(formSnapshot(init.body)).toMatchObject({
      customer: "cus_123",
      "allowed_payment_method_types[0]": "us_bank_account",
    });
    expect(formSnapshot(init.body)).not.toHaveProperty("allowed_payment_method_types[1]");
    // An order never waits for the small deposits of a typed-in account.
    expect(formSnapshot(init.body)).toMatchObject({
      "payment_method_options[us_bank_account][verification_method]": "instant",
    });

    vi.unstubAllGlobals();
  });

  it.each([
    { category: "card", types: ["card", "link"] },
    { category: "bank-account", types: ["us_bank_account"] },
    // Recorded before the category was: sent again exactly as it was sent the first time.
    { category: undefined, types: [] },
  ] as const)("names the types a saved method can have: $category", async ({ category, types }) => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ id: "pi_saved", object: "payment_intent", status: "processing" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    await gateway.createPaymentSession({
      paymentId: "pay_saved" as never,
      buyerAccountId: "acc_buyer" as never,
      orderIds: ["ord_saved" as never],
      amount: "12.34",
      currencyCode: "usd",
      paymentMethodCategory: category ?? "bank-account",
      description: "Saved payment",
      savedCheckoutInstrument: {
        instrumentId: "sci_saved",
        providerReference: "pm_saved",
        providerCustomerReference: "cus_123",
        confirmationExperience: "trusted-payment-step",
        ...(category ? { paymentMethodCategory: category } : {}),
      },
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://stripe.test/v1/payment_intents");
    const form = formSnapshot(init.body);
    expect(form).toMatchObject({ payment_method: "pm_saved", confirm: "true" });
    expect(Object.entries(form).filter(([name]) => name.includes("payment_method_types"))).toEqual(
      types.map((type, index) => [`allowed_payment_method_types[${index}]`, type]),
    );
    vi.unstubAllGlobals();
  });

  it("bounds order id metadata for many-order Checkout Session create requests", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "cs_many_orders",
            object: "checkout.session",
            client_secret: "cs_many_orders_secret",
            status: "open",
            payment_status: "unpaid",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });
    const orderIds = Array.from({ length: 50 }, (_, index) => `ord_${String(index + 1).padStart(26, "0")}` as never);

    await gateway.createPaymentSession({
      paymentId: "pay_many_orders" as never,
      buyerAccountId: "acc_buyer_many" as never,
      orderIds,
      amount: "123.45",
      currencyCode: "usd",
      paymentMethodCategory: "card",
      description: "Many-order payment",
      returnUrl: "https://marketplace.test/account/payments/pay_many_orders",
    });

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const snapshot = formSnapshot(init.body);
    const metadataEntries = Object.entries(snapshot).filter(
      ([key]) => key.startsWith("metadata[") || key.startsWith("payment_intent_data[metadata]"),
    );

    expect(metadataEntries.length).toBeGreaterThan(0);
    for (const [key, value] of metadataEntries) {
      expect(value.length, key).toBeLessThanOrEqual(500);
    }
    expect(snapshot).toMatchObject({
      "metadata[payment_id]": "pay_many_orders",
      "metadata[buyer_account_id]": "acc_buyer_many",
      "metadata[order_count]": "50",
      "metadata[order_ids_truncated]": "true",
      "payment_intent_data[metadata][payment_id]": "pay_many_orders",
      "payment_intent_data[metadata][buyer_account_id]": "acc_buyer_many",
      "payment_intent_data[metadata][order_count]": "50",
      "payment_intent_data[metadata][order_ids_truncated]": "true",
    });
    expect(snapshot["metadata[order_ids]"]?.split(",")).toEqual(
      snapshot["payment_intent_data[metadata][order_ids]"]?.split(","),
    );
    expect(snapshot["metadata[order_ids]"]?.split(",").length).toBeLessThan(orderIds.length);

    vi.unstubAllGlobals();
  });

  it("Checkout Session step-up uses Stripe's top-level 3DS option", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "cs_3ds",
            object: "checkout.session",
            client_secret: "cs_3ds_secret",
            status: "open",
            payment_status: "unpaid",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });
    await gateway.createPaymentSession({
      paymentId: "pay_3ds" as never,
      buyerAccountId: "acc_buyer" as never,
      orderIds: ["ord_3ds" as never],
      amount: "250.00",
      currencyCode: "usd",
      paymentMethodCategory: "card",
      description: "3DS payment",
      returnUrl: "https://marketplace.test/account/payments/pay_3ds",
      cardAuthentication: {
        requestThreeDSecure: "any",
        reasonCodes: ["high-payment-amount"],
      },
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://stripe.test/v1/checkout/sessions");
    expect(new Headers(init.headers).get("Stripe-Version")).toBe(STRIPE_API_VERSION);
    expect(requestIdempotencyKey(init)).toBe("payments:payment:pay_3ds:create");
    const snapshot = formSnapshot(init.body);
    expect(
      Object.keys(snapshot).filter((key) => key.startsWith("payment_intent_data[payment_method_options]")),
    ).toEqual([]);
    expect(
      Object.keys(snapshot)
        .filter((key) => key.includes("three_d_secure"))
        .sort(),
    ).toMatchInlineSnapshot(`
      [
        "metadata[three_d_secure_reason_codes]",
        "metadata[three_d_secure_requested]",
        "payment_intent_data[metadata][three_d_secure_reason_codes]",
        "payment_intent_data[metadata][three_d_secure_requested]",
        "payment_method_options[card][request_three_d_secure]",
      ]
    `);
    expect(snapshot).toMatchObject({
      "payment_method_options[card][request_three_d_secure]": "any",
      "payment_intent_data[metadata][three_d_secure_requested]": "any",
      "payment_intent_data[metadata][three_d_secure_reason_codes]": "high-payment-amount",
      "metadata[three_d_secure_requested]": "any",
      "metadata[three_d_secure_reason_codes]": "high-payment-amount",
    });

    vi.unstubAllGlobals();
  });

  it("retrieves payment reconciliation state by local payment metadata", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                id: "pi_orphan",
                status: "succeeded",
                metadata: { payment_id: "pay_orphan" },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(gateway.retrievePaymentResultByPaymentId?.("pay_orphan" as never)).resolves.toMatchObject({
      processorName: "stripe",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: "pi_orphan",
      processorStatus: "succeeded",
      outcome: "captured",
      internalPaymentId: "pay_orphan",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("https://stripe.test/v1/payment_intents/search?"),
      expect.objectContaining({ method: "GET" }),
    );
    const [url] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(decodeURIComponent(url)).toContain("metadata['payment_id']:'pay_orphan'");

    vi.unstubAllGlobals();
  });

  it.each([
    ["holds no such payment", { object: "search_result", data: [] }, null],
    ["sends no list", { object: "search_result" }, "could not be read"],
    ["sends an empty answer", null, "could not be read"],
    ["lists an empty item", { data: [null] }, "could not be read"],
    ["lists something that is not a payment", { data: [{ id: "ch_other", status: "succeeded" }] }, "could not be read"],
  ])("says there is no payment only when Stripe says so: Stripe %s", async (_, body, refusal) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(body)),
    );
    try {
      const gateway = createStripePaymentProcessorGateway({
        secretKey: "sk_test",
        publishableKey: "pk_test",
        webhookSecret: "whsec_test",
        apiBaseUrl: "https://stripe.test",
      });
      const found = gateway.retrievePaymentResultByPaymentId!("pay_missing" as never);
      if (refusal) await expect(found).rejects.toThrow(refusal);
      else await expect(found).resolves.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe("looking up the Checkout Session created for a payment", () => {
    const created = { from: new Date("2026-12-25T10:00:00.000Z"), until: new Date("2026-12-25T10:25:00.900Z") };
    const own = { id: "cs_own", client_reference_id: "pay_own", metadata: { payment_id: "pay_own" } };
    const other = { id: "cs_other", client_reference_id: "pay_other", metadata: { payment_id: "pay_other" } };
    const lookup = async (pages: readonly Readonly<{ data: readonly unknown[]; has_more: boolean }>[]) => {
      const lists: URLSearchParams[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string) => {
          const url = new URL(input);
          if (url.pathname !== "/v1/checkout/sessions") throw new Error(`Unexpected read ${url.pathname}`);
          lists.push(url.searchParams);
          return Response.json(pages[Math.min(lists.length, pages.length) - 1]);
        }),
      );
      try {
        const gateway = createStripePaymentProcessorGateway({
          secretKey: "sk_test",
          publishableKey: "pk_test",
          webhookSecret: "whsec_test",
          apiBaseUrl: "https://stripe.test",
        });
        return { found: await gateway.findCheckoutSessionReferenceByPaymentId?.("pay_own" as never, created), lists };
      } finally {
        vi.unstubAllGlobals();
      }
    };

    it("reads every page of the time range and returns the only match", async () => {
      const { found, lists } = await lookup([
        { data: [own, other], has_more: true },
        { data: [{ ...other, id: "cs_last" }], has_more: false },
      ]);

      expect(found).toBe("cs_own");
      expect(lists.map((query) => Object.fromEntries(query))).toEqual([
        { "created[gte]": "1798192800", "created[lte]": "1798194301", limit: "100" },
        { "created[gte]": "1798192800", "created[lte]": "1798194301", limit: "100", starting_after: "cs_other" },
      ]);
    });

    it.each([
      ["no session matches", [{ data: [other], has_more: false }]],
      ["two sessions match", [{ data: [own, { ...own, id: "cs_twin" }], has_more: false }]],
      ["the list does not end", [{ data: [own], has_more: true }]],
    ])("returns nothing when %s", async (_, pages) => {
      const { found, lists } = await lookup(pages);
      expect(found).toBeNull();
      expect(lists.length).toBeLessThanOrEqual(10);
    });
  });

  it("creates Stripe customers and hosted_page setup sessions for saved payment methods", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "cus_123" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "cs_setup_123",
            url: "https://checkout.stripe.com/c/setup/cs_setup_123",
            status: "open",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });
    const customer = await gateway.createCustomer({
      accountId: "acc_buyer" as never,
      displayName: "Buyer",
      email: "buyer@example.com",
    });
    const setup = await gateway.createSetupSession({
      accountId: "acc_buyer" as never,
      providerCustomerReference: customer.providerCustomerReference,
      currencyCode: "usd",
      returnUrl: "https://marketplace.test/account/payment-methods?setupReferenceId=scs_1",
      consentId: "consent_1",
      consentText: "Save for future checkout.",
    });

    expect(customer.providerCustomerReference).toBe("cus_123");
    expect(setup.processorSetupReference).toBe("cs_setup_123");
    expect(setup.processorRedirectUrl).toBe("https://checkout.stripe.com/c/setup/cs_setup_123");
    const [customerUrl, customerInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(customerUrl).toBe("https://stripe.test/v1/customers");
    expect(formSnapshot(customerInit.body)).toMatchObject({
      name: "Buyer",
      email: "buyer@example.com",
      "metadata[account_id]": "acc_buyer",
    });
    const [setupUrl, setupInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(setupUrl).toBe("https://stripe.test/v1/checkout/sessions");
    expect((setupInit.headers as Headers).get("Stripe-Version")).toBe(STRIPE_API_VERSION);
    expect(formSnapshot(setupInit.body)).toMatchObject({
      mode: "setup",
      ui_mode: "hosted_page",
      customer: "cus_123",
      success_url: "https://marketplace.test/account/payment-methods?setupReferenceId=scs_1",
      "metadata[saved_payment_consent_id]": "consent_1",
      "metadata[saved_payment_consent_text]": "Save for future checkout.",
    });

    vi.unstubAllGlobals();
  });

  it.each([
    {
      name: "Apple Pay",
      paymentMethod: {
        id: "pm_apple_pay",
        type: "card",
        customer: "cus_123",
        card: { brand: "visa", last4: "4242", fingerprint: "fp_apple", wallet: { type: "apple_pay" } },
      },
      expectedLabel: "Apple Pay •••• 4242",
      expectedFingerprint: "fp_apple",
    },
    {
      name: "Google Pay",
      paymentMethod: {
        id: "pm_google_pay",
        type: "card",
        customer: "cus_123",
        card: { brand: "visa", last4: "4242", fingerprint: "fp_google", wallet: { type: "google_pay" } },
      },
      expectedLabel: "Google Pay •••• 4242",
      expectedFingerprint: "fp_google",
    },
    {
      name: "Link",
      paymentMethod: {
        id: "pm_link",
        type: "link",
        customer: "cus_123",
        link: { email: "buyer@example.com" },
      },
      expectedLabel: "Link",
      expectedFingerprint: null,
    },
  ])(
    "maps $name to the card fee category with a receipt-safe label",
    async ({ paymentMethod, expectedLabel, expectedFingerprint }) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify(paymentMethod), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
        ),
      );
      const gateway = createStripePaymentProcessorGateway({
        secretKey: "sk_test",
        publishableKey: "pk_test",
        webhookSecret: "whsec_test",
        apiBaseUrl: "https://stripe.test",
      });

      await expect(gateway.retrieveSavedPaymentMethod?.(paymentMethod.id)).resolves.toMatchObject({
        paymentMethodCategory: "card",
        displayLabel: expectedLabel,
        paymentMethodFingerprint: expectedFingerprint,
      });

      vi.unstubAllGlobals();
    },
  );
  it("creates an embedded SetupIntent attached to the Stripe Customer", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "seti_123",
            client_secret: "seti_123_secret",
            status: "requires_payment_method",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });
    const setup = await gateway.createSetupSession({
      accountId: "acc_buyer" as never,
      providerCustomerReference: "cus_123",
      currencyCode: "usd",
      uiMode: "embedded",
      returnUrl: "https://marketplace.test/account/payment-methods",
      consentId: "consent_1",
      consentText: "Save for future checkout.",
    });

    expect(setup).toMatchObject({
      processorSetupKind: "setup-intent",
      processorSetupReference: "seti_123",
      processorClientSecret: "seti_123_secret",
      processorRedirectUrl: null,
      processorStatus: "requires_payment_method",
    });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://stripe.test/v1/setup_intents");
    expect(formSnapshot(init.body)).toMatchObject({
      customer: "cus_123",
      usage: "off_session",
      "allowed_payment_method_types[0]": "card",
      "allowed_payment_method_types[1]": "us_bank_account",
      // A typed-in account would wait days for small deposits while the page says it takes seconds.
      "payment_method_options[us_bank_account][verification_method]": "instant",
      "metadata[account_id]": "acc_buyer",
      "metadata[saved_payment_consent_id]": "consent_1",
      "metadata[saved_payment_consent_text]": "Save for future checkout.",
    });
    expect(formSnapshot(init.body)).not.toHaveProperty("ui_mode");
    expect(Object.keys(formSnapshot(init.body))).not.toContain("automatic_payment_methods[enabled]");

    vi.unstubAllGlobals();
  });

  it("offers only cards and US bank accounts on Stripe's own setup page", async () => {
    const fetchMock = vi.fn(async () => stripeResponse({ id: "cs_123", url: "https://stripe.test/s", status: "open" }));
    vi.stubGlobal("fetch", fetchMock);
    await stripeGateway().createSetupSession({
      accountId: "acc_buyer" as never,
      providerCustomerReference: "cus_123",
      currencyCode: "usd",
      uiMode: "hosted",
      returnUrl: "https://marketplace.test/account/payment-methods",
      consentId: "consent_1",
      consentText: "Save for future checkout.",
    });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const form = formSnapshot(init.body);
    expect(form).toMatchObject({
      mode: "setup",
      customer: "cus_123",
      "payment_method_options[us_bank_account][verification_method]": "instant",
    });
    expect(Object.entries(form).filter(([name]) => name.startsWith("allowed_payment_method_types"))).toEqual([
      ["allowed_payment_method_types[0]", "card"],
      ["allowed_payment_method_types[1]", "us_bank_account"],
    ]);
    vi.unstubAllGlobals();
  });

  it.each([
    ["card", "card"],
    ["link", "card"],
    ["us_bank_account", "bank-account"],
    ["cashapp", null],
    ["klarna", null],
    ["a_type_from_next_year", null],
  ])("saves a %s from a finished setup as %s", async (type, category) => {
    const method = { id: "pm_123", type, customer: "cus_123" };
    for (const paymentMethod of ["pm_123", method]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) =>
          stripeResponse(
            url.includes("/setup_intents/")
              ? { id: "seti_123", status: "succeeded", payment_method: paymentMethod }
              : method,
          ),
        ),
      );
      const result = await stripeGateway().retrieveSetupSessionResult("seti_123");
      expect(result.processorStatus).toBe("succeeded");
      expect(result.savedPaymentMethod?.paymentMethodCategory ?? null).toBe(category);
    }
    vi.unstubAllGlobals();
  });

  it.each(["requires_action", "processing", "requires_payment_method", "canceled"])(
    "saves nothing while a setup is %s",
    async (status) => {
      const method = { id: "pm_123", type: "us_bank_account", customer: "cus_123" };
      for (const paymentMethod of ["pm_123", method]) {
        vi.stubGlobal(
          "fetch",
          vi.fn(async (url: string) =>
            stripeResponse(
              url.includes("/setup_intents/")
                ? { id: "seti_123", status, payment_method: paymentMethod }
                : url.includes("/checkout/sessions/")
                  ? { id: "cs_123", status: "complete", setup_intent: "seti_123" }
                  : method,
            ),
          ),
        );
        for (const reference of ["seti_123", "cs_123"])
          await expect(stripeGateway().retrieveSetupSessionResult(reference)).resolves.toMatchObject({
            savedPaymentMethod: null,
          });
      }
      vi.unstubAllGlobals();
    },
  );

  // Stripe attaches a method to the customer once its setup succeeds. Until then it reports no customer.
  it.each([
    [null, { readiness: "setup-required", removed: true, providerCustomerReference: null }],
    ["cus_123", { readiness: "ready", removed: false, providerCustomerReference: "cus_123" }],
  ])("only calls a bank account ready once it belongs to a customer (%s)", async (customer, expected) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => stripeResponse({ id: "pm_123", type: "us_bank_account", customer })),
    );
    await expect(stripeGateway().retrieveSavedPaymentMethod("pm_123")).resolves.toMatchObject(expected);
    vi.unstubAllGlobals();
  });

  it("still detaches a method of a type it no longer saves", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => stripeResponse({ id: "pm_123", type: "cashapp", customer: null })),
    );
    await expect(stripeGateway().detachSavedPaymentMethod("pm_123")).resolves.toMatchObject({
      providerReference: "pm_123",
      removed: true,
    });
    vi.unstubAllGlobals();
  });

  it("reconciles an embedded SetupIntent through its saved payment method", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "seti_123", status: "succeeded", payment_method: "pm_123" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "pm_123",
            type: "card",
            customer: "cus_123",
            allow_redisplay: "always",
            card: { brand: "visa", last4: "4242", fingerprint: "fingerprint_123" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(gateway.retrieveSetupSessionResult("seti_123")).resolves.toMatchObject({
      processorSetupReference: "seti_123",
      processorStatus: "succeeded",
      setupIntentReference: "seti_123",
      savedPaymentMethod: {
        providerReference: "pm_123",
        providerCustomerReference: "cus_123",
        displayLabel: "Visa ending in 4242",
      },
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://stripe.test/v1/setup_intents/seti_123");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://stripe.test/v1/payment_methods/pm_123");

    vi.unstubAllGlobals();
  });

  describe("SetupIntent cancellation convergence", () => {
    it.each(["pi_payment", "cs_session", "", "   ", "customer_123"])(
      "refuses non-SetupIntent reference %j before any network call",
      async (reference) => {
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        await expect(stripeGateway().cancelSetupSession(reference, { kind: "ungoverned" })).resolves.toStrictEqual({
          outcome: "refused",
          reason: "invalid-reference",
          httpStatus: null,
        });
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it.each(["requires_payment_method", "requires_confirmation", "requires_action"])(
      "cancels eligible initial status %s with one keyed write",
      async (status) => {
        const fetchMock = vi
          .fn()
          .mockResolvedValueOnce(stripeResponse({ id: syntheticSetupReferenceA, status }))
          .mockResolvedValueOnce(stripeResponse({ id: syntheticSetupReferenceA, status: "canceled" }));
        vi.stubGlobal("fetch", fetchMock);

        await expect(
          stripeGateway().cancelSetupSession(syntheticSetupReferenceA, { kind: "ungoverned" }),
        ).resolves.toStrictEqual({
          outcome: "cancelled",
          processorStatus: "canceled",
        });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const [readUrl, readInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        const [writeUrl, writeInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
        expect([readInit.method, writeInit.method]).toStrictEqual(["GET", "POST"]);
        expect(readUrl).toBe(`https://stripe.test/v1/setup_intents/${syntheticSetupReferenceA}`);
        expect(writeUrl).toBe(`https://stripe.test/v1/setup_intents/${syntheticSetupReferenceA}/cancel`);
        expect(requestIdempotencyKey(readInit)).toBeNull();
        expect(requestIdempotencyKey(writeInit)).toBe(syntheticSetupCancellationKeyA);
      },
    );

    it.each([
      [syntheticSetupReferenceA, syntheticSetupCancellationKeyA],
      [syntheticSetupReferenceB, syntheticSetupCancellationKeyB],
      [`  ${syntheticSetupReferenceA}\t`, syntheticSetupCancellationKeyA],
    ])("emits the fixed known-answer key for %j across gateway instances", async (reference, expectedKey) => {
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
        stripeResponse({
          id: reference.trim(),
          status: init?.method === "POST" ? "canceled" : "requires_payment_method",
        }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const results = await Promise.all([
        stripeGateway().cancelSetupSession(reference, { kind: "ungoverned" }),
        stripeGateway().cancelSetupSession(reference, { kind: "ungoverned" }),
      ]);

      expect(results).toStrictEqual([
        { outcome: "cancelled", processorStatus: "canceled" },
        { outcome: "cancelled", processorStatus: "canceled" },
      ]);
      const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
      const reads = calls.filter(([, init]) => init.method === "GET");
      const writes = calls.filter(([, init]) => init.method === "POST");
      expect(reads).toHaveLength(2);
      expect(writes).toHaveLength(2);
      expect(reads.every(([, init]) => requestIdempotencyKey(init) === null)).toBe(true);
      expect(writes.map(([, init]) => requestIdempotencyKey(init))).toStrictEqual([expectedKey, expectedKey]);
      expect(writes.every(([url]) => !url.includes("%20") && url.endsWith(`/${reference.trim()}/cancel`))).toBe(true);
      expect(expectedKey).toHaveLength(96);
      expect(expectedKey).toMatch(/^payments:setup-intent-cancel:v1:[0-9a-f]{64}$/);
      expect(expectedKey).not.toContain(reference.trim());
    });

    it("kills missing, nondeterministic, raw-reference, wrong-domain, input-encoding, digest, and case key mutants", () => {
      const mutantKeys = [
        null,
        `${syntheticSetupCancellationKeyA}:nonce`,
        syntheticSetupReferenceA,
        syntheticSetupCancellationKeyA.replace("v1:", "v2:"),
        "payments:setup-intent-cancel:v1:e2678ce3fb3748d88f2bcc963524cfb129f11530b05f76ec48f916733ab11e5f",
        `payments:setup-intent-cancel:v1:${createHash("sha512")
          .update(syntheticSetupReferenceA, "utf8")
          .digest("hex")}`,
        syntheticSetupCancellationKeyA.toUpperCase(),
      ];

      for (const mutantKey of mutantKeys) {
        expect(mutantKey).not.toBe(syntheticSetupCancellationKeyA);
      }
    });

    it("rejects raw-reference and credential-marker acceptance artifacts", () => {
      expect(
        containsForbiddenSetupCancellationEvidenceMarker(
          JSON.stringify({ idempotencyKey: syntheticSetupCancellationKeyA, outcome: "cancelled" }),
        ),
      ).toBe(false);
      for (const marker of [syntheticSetupReferenceA, "sk_test_PLANTED", "sk_live_PLANTED", "whsec_PLANTED"]) {
        expect(containsForbiddenSetupCancellationEvidenceMarker(JSON.stringify({ marker }))).toBe(true);
      }
    });

    it.each([
      ["canceled", { outcome: "already-terminal", processorStatus: "canceled" }],
      ["succeeded", { outcome: "already-terminal", processorStatus: "succeeded" }],
      ["processing", { outcome: "refused", reason: "unexpected-status", httpStatus: 200 }],
      [null, { outcome: "refused", reason: "unexpected-status", httpStatus: 200 }],
      ["unrecognized", { outcome: "refused", reason: "unexpected-status", httpStatus: 200 }],
    ])("performs one read and zero writes for initial status %j", async (status, expected) => {
      const fetchMock = vi.fn(async () =>
        stripeResponse({ id: syntheticSetupReferenceA, ...(status === null ? {} : { status }) }),
      );
      vi.stubGlobal("fetch", fetchMock);

      await expect(
        stripeGateway().cancelSetupSession(syntheticSetupReferenceA, { kind: "ungoverned" }),
      ).resolves.toStrictEqual(expected);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [[, init]] = fetchMock.mock.calls as unknown as [string, RequestInit][];
      expect(init.method).toBe("GET");
      expect(requestIdempotencyKey(init)).toBeNull();
    });

    it.each([
      [404, { outcome: "not-found" }],
      [401, { outcome: "refused", reason: "provider-rejected", httpStatus: 401 }],
      [503, { outcome: "refused", reason: "provider-rejected", httpStatus: 503 }],
    ])("bounds initial HTTP failure %i without attempting a write", async (status, expected) => {
      const fetchMock = vi.fn(async () => stripeResponse({ error: { message: "PLANTED_PROVIDER_BODY" } }, status));
      vi.stubGlobal("fetch", fetchMock);

      await expect(
        stripeGateway().cancelSetupSession(syntheticSetupReferenceA, { kind: "ungoverned" }),
      ).resolves.toStrictEqual(expected);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("bounds an initial transport failure without exposing its exception", async () => {
      const marker = "PLANTED_TRANSPORT_SECRET_seti_DO_NOT_LEAK";
      const fetchMock = vi.fn(async () => {
        throw new Error(marker);
      });
      vi.stubGlobal("fetch", fetchMock);

      const result = await stripeGateway().cancelSetupSession(syntheticSetupReferenceA, { kind: "ungoverned" });

      expect(result).toStrictEqual({ outcome: "refused", reason: "transport-failure", httpStatus: null });
      expect(JSON.stringify(result)).not.toContain(marker);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it.each([
      {
        name: "initial read",
        responses: [null],
        requestCount: 1,
      },
      {
        name: "write response",
        responses: [
          { id: syntheticSetupReferenceA, status: "requires_payment_method" },
          null,
          {
            id: syntheticSetupReferenceA,
            status: "requires_action",
          },
        ],
        requestCount: 3,
      },
      {
        name: "reconciliation read",
        responses: [
          { id: syntheticSetupReferenceA, status: "requires_payment_method" },
          { id: syntheticSetupReferenceA, status: "processing" },
          null,
        ],
        requestCount: 3,
      },
    ])("fails closed for a null JSON $name body", async ({ responses, requestCount }) => {
      const queue = [...responses];
      const fetchMock = vi.fn(async () => stripeResponse(queue.shift()));
      vi.stubGlobal("fetch", fetchMock);

      await expect(
        stripeGateway().cancelSetupSession(syntheticSetupReferenceA, { kind: "ungoverned" }),
      ).resolves.toStrictEqual({
        outcome: "refused",
        reason: "unexpected-status",
        httpStatus: 200,
      });
      expect(fetchMock).toHaveBeenCalledTimes(requestCount);
    });

    type ReconciliationAction =
      | Readonly<{ kind: "response"; status?: string | null; httpStatus?: number }>
      | Readonly<{ kind: "transport" }>;
    type ReconciliationCase = Readonly<{
      name: string;
      write: ReconciliationAction;
      reconciliation: ReconciliationAction;
      expected: unknown;
    }>;

    const reconciliationCases: readonly ReconciliationCase[] = [
      {
        name: "successful non-canceled write reconciles canceled",
        write: { kind: "response", status: "requires_confirmation" },
        reconciliation: { kind: "response", status: "canceled" },
        expected: { outcome: "already-terminal", processorStatus: "canceled" },
      },
      {
        name: "successful non-canceled write reconciles succeeded",
        write: { kind: "response", status: "processing" },
        reconciliation: { kind: "response", status: "succeeded" },
        expected: { outcome: "already-terminal", processorStatus: "succeeded" },
      },
      {
        name: "reconciliation 404 wins",
        write: { kind: "response", status: "processing" },
        reconciliation: { kind: "response", httpStatus: 404 },
        expected: { outcome: "not-found" },
      },
      {
        name: "reconciliation HTTP failure wins",
        write: { kind: "response", status: "processing" },
        reconciliation: { kind: "response", httpStatus: 429 },
        expected: { outcome: "refused", reason: "provider-rejected", httpStatus: 429 },
      },
      {
        name: "reconciliation transport failure wins",
        write: { kind: "response", status: "processing" },
        reconciliation: { kind: "transport" },
        expected: { outcome: "refused", reason: "transport-failure", httpStatus: null },
      },
      {
        name: "reconciled processing fails closed",
        write: { kind: "response", status: "processing" },
        reconciliation: { kind: "response", status: "processing" },
        expected: { outcome: "refused", reason: "unexpected-status", httpStatus: 200 },
      },
      {
        name: "reconciled missing status fails closed",
        write: { kind: "response", status: "processing" },
        reconciliation: { kind: "response", status: null },
        expected: { outcome: "refused", reason: "unexpected-status", httpStatus: 200 },
      },
      {
        name: "reconciled unknown status fails closed",
        write: { kind: "response", status: "processing" },
        reconciliation: { kind: "response", status: "new_status" },
        expected: { outcome: "refused", reason: "unexpected-status", httpStatus: 200 },
      },
      {
        name: "successful write still eligible is unexpected",
        write: { kind: "response", status: "requires_confirmation" },
        reconciliation: { kind: "response", status: "requires_action" },
        expected: { outcome: "refused", reason: "unexpected-status", httpStatus: 200 },
      },
      {
        name: "write rejection survives eligible reconciliation",
        write: { kind: "response", httpStatus: 409 },
        reconciliation: { kind: "response", status: "requires_payment_method" },
        expected: { outcome: "refused", reason: "provider-rejected", httpStatus: 409 },
      },
      {
        name: "write ambiguity survives eligible reconciliation",
        write: { kind: "transport" },
        reconciliation: { kind: "response", status: "requires_confirmation" },
        expected: { outcome: "refused", reason: "transport-failure", httpStatus: null },
      },
      {
        name: "terminal reconciliation wins over write rejection",
        write: { kind: "response", httpStatus: 409 },
        reconciliation: { kind: "response", status: "canceled" },
        expected: { outcome: "already-terminal", processorStatus: "canceled" },
      },
      {
        name: "terminal reconciliation wins over write ambiguity",
        write: { kind: "transport" },
        reconciliation: { kind: "response", status: "canceled" },
        expected: { outcome: "already-terminal", processorStatus: "canceled" },
      },
    ];

    it.each(reconciliationCases)(
      "uses the total post-write table: $name",
      async ({ write, reconciliation, expected }) => {
        const actions: ReconciliationAction[] = [
          { kind: "response", status: "requires_payment_method" },
          write,
          reconciliation,
        ];
        const fetchMock = vi.fn(async () => {
          const action = actions.shift();
          if (!action || action.kind === "transport") {
            throw new Error("PLANTED_AMBIGUOUS_WRITE_OR_READ");
          }
          if (action.httpStatus) {
            return stripeResponse({ error: { message: "PLANTED_PROVIDER_REJECTION" } }, action.httpStatus);
          }
          return stripeResponse({
            id: syntheticSetupReferenceA,
            ...(action.status === null ? {} : { status: action.status }),
          });
        });
        vi.stubGlobal("fetch", fetchMock);

        await expect(
          stripeGateway().cancelSetupSession(syntheticSetupReferenceA, { kind: "ungoverned" }),
        ).resolves.toStrictEqual(expected);
        expect(fetchMock).toHaveBeenCalledTimes(3);
        const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
        expect(calls.map(([, init]) => init.method)).toStrictEqual(["GET", "POST", "GET"]);
        expect(calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
        expect(requestIdempotencyKey(calls[0]?.[1])).toBeNull();
        expect(requestIdempotencyKey(calls[1]?.[1])).toBe(syntheticSetupCancellationKeyA);
        expect(requestIdempotencyKey(calls[2]?.[1])).toBeNull();
      },
    );

    async function runConcurrentCancellation(mode: "replay" | "conflict") {
      let setupStatus = "requires_payment_method";
      let effectiveCancellations = 0;
      let preReads = 0;
      let releasePreReads!: () => void;
      const bothPreReadsStarted = new Promise<void>((resolve) => {
        releasePreReads = resolve;
      });
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "GET" && preReads < 2) {
          preReads += 1;
          if (preReads === 2) {
            releasePreReads();
          }
          await bothPreReadsStarted;
          return stripeResponse({ id: syntheticSetupReferenceA, status: "requires_payment_method" });
        }
        if (init?.method === "POST") {
          if (setupStatus !== "canceled") {
            effectiveCancellations += 1;
            setupStatus = "canceled";
            return stripeResponse({ id: syntheticSetupReferenceA, status: "canceled" });
          }
          return mode === "replay"
            ? stripeResponse({ id: syntheticSetupReferenceA, status: "canceled" })
            : stripeResponse({ error: { message: "PLANTED_SAME_KEY_CONFLICT" } }, 409);
        }
        return stripeResponse({ id: syntheticSetupReferenceA, status: setupStatus });
      });
      vi.stubGlobal("fetch", fetchMock);

      const results = await Promise.all([
        stripeGateway("https://stripe-a.test").cancelSetupSession(syntheticSetupReferenceA, { kind: "ungoverned" }),
        stripeGateway("https://stripe-b.test").cancelSetupSession(syntheticSetupReferenceA, { kind: "ungoverned" }),
      ]);
      return { effectiveCancellations, fetchMock, results, setupStatus };
    }

    it.each([
      ["replay" as const, ["cancelled", "cancelled"]],
      ["conflict" as const, ["already-terminal", "cancelled"]],
    ])("converges concurrent same-key callers through provider %s", async (mode, expectedOutcomes) => {
      const { effectiveCancellations, fetchMock, results, setupStatus } = await runConcurrentCancellation(mode);
      const outcomes = results.map((result) => result.outcome).sort();
      const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
      const writes = calls.filter(([, init]) => init.method === "POST");
      const reconciliationReads = calls.slice(2).filter(([, init]) => init.method === "GET");

      expect(outcomes).toStrictEqual(expectedOutcomes);
      expect(effectiveCancellations).toBe(1);
      expect(setupStatus).toBe("canceled");
      expect(writes).toHaveLength(2);
      expect(writes.map(([, init]) => requestIdempotencyKey(init))).toStrictEqual([
        syntheticSetupCancellationKeyA,
        syntheticSetupCancellationKeyA,
      ]);
      expect(reconciliationReads).toHaveLength(mode === "conflict" ? 1 : 0);
      for (const host of ["stripe-a.test", "stripe-b.test"]) {
        const hostCalls = calls.filter(([url]) => new URL(url).host === host);
        expect(hostCalls.length).toBeLessThanOrEqual(3);
        expect(hostCalls.filter(([, init]) => init.method === "GET").length).toBeLessThanOrEqual(2);
        expect(hostCalls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
      }
    });

    it("requires reconciliation after a losing concurrent write", async () => {
      const { results } = await runConcurrentCancellation("conflict");
      const reconciled = results.find((result) => result.outcome === "already-terminal");
      const reconciliationDeletedMutant = {
        outcome: "refused",
        reason: "provider-rejected",
        httpStatus: 409,
      };

      expect(reconciled).toStrictEqual({ outcome: "already-terminal", processorStatus: "canceled" });
      expect(reconciliationDeletedMutant).not.toStrictEqual(reconciled);
    });

    it("keeps provider bodies, exception messages, secrets, and references out of results and logs", async () => {
      const markers = [
        "PLANTED_BODY_SECRET_6732",
        "PLANTED_EXCEPTION_SECRET_6732",
        syntheticSetupReferenceA,
        "sk_test_PLANTED_SECRET_6732",
      ];
      const logs: string[] = [];
      for (const level of ["error", "warn", "info", "log"] as const) {
        vi.spyOn(console, level).mockImplementation((...values: unknown[]) => {
          logs.push(values.map(String).join(" "));
        });
      }
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(stripeResponse({ id: syntheticSetupReferenceA, status: "requires_payment_method" }))
        .mockResolvedValueOnce(stripeResponse({ error: { message: markers[0] } }, 409))
        .mockRejectedValueOnce(new Error(markers[1]));
      vi.stubGlobal("fetch", fetchMock);

      const result = await createStripePaymentProcessorGateway({
        secretKey: markers[3]!,
        publishableKey: "pk_test",
        webhookSecret: "whsec_test",
        apiBaseUrl: "https://stripe.test",
      }).cancelSetupSession(syntheticSetupReferenceA, { kind: "ungoverned" });
      const retainedText = `${JSON.stringify(result)}\n${logs.join("\n")}`;

      expect(result).toStrictEqual({ outcome: "refused", reason: "transport-failure", httpStatus: null });
      for (const marker of markers) {
        expect(retainedText).not.toContain(marker);
      }
    });

    type RecordedRequest = Readonly<{
      responseSequence: number;
      kind: "read" | "cancel";
      idempotencyKey: string | null;
      httpStatus: number;
    }>;

    function classifyOverlappingCancellation(
      calls: readonly Readonly<{ requests: readonly RecordedRequest[]; reconciliationReadCount: number }>[],
    ) {
      let rejected = false;
      for (const call of calls) {
        for (const request of call.requests) {
          if (request.kind !== "cancel" || (request.httpStatus >= 200 && request.httpStatus < 300)) {
            continue;
          }
          rejected = true;
          const reconciliationReads = call.requests.filter(
            (read) => read.kind === "read" && read.responseSequence > request.responseSequence,
          );
          if (
            call.reconciliationReadCount !== 1 ||
            reconciliationReads.length !== 1 ||
            reconciliationReads[0]?.httpStatus !== 200
          ) {
            throw new Error(
              "Rejected overlapping cancellation requires exactly one authoritative reconciliation read.",
            );
          }
        }
      }
      return rejected ? "rejected-then-reconciled" : "replayed-canceled";
    }

    function syntheticOverlappingCancellationCalls(firstStatus: number, secondStatus: number) {
      return [firstStatus, secondStatus].map((httpStatus, index) => ({
        reconciliationReadCount: httpStatus < 200 || httpStatus >= 300 ? 1 : 0,
        requests: [
          { responseSequence: index + 1, kind: "read", idempotencyKey: null, httpStatus: 200 },
          {
            responseSequence: index + 3,
            kind: "cancel",
            idempotencyKey: syntheticSetupCancellationKeyA,
            httpStatus,
          },
          ...(httpStatus < 200 || httpStatus >= 300
            ? [{ responseSequence: 5, kind: "read", idempotencyKey: null, httpStatus: 200 } as const]
            : []),
        ] satisfies RecordedRequest[],
      }));
    }

    it.each([
      [200, 200, "replayed-canceled"],
      [409, 200, "rejected-then-reconciled"],
      [200, 409, "rejected-then-reconciled"],
      [200, 299, "replayed-canceled"],
      [199, 200, "rejected-then-reconciled"],
      [200, 300, "rejected-then-reconciled"],
    ] as const)("classifies overlapping cancel responses [%i,%i] as %s", (firstStatus, secondStatus, expected) => {
      const calls = syntheticOverlappingCancellationCalls(firstStatus, secondStatus);
      const rawCalls = structuredClone(calls);

      expect(classifyOverlappingCancellation(calls)).toBe(expected);
      expect(classifyOverlappingCancellation([...calls].reverse())).toBe(expected);
      expect(calls).toStrictEqual(rawCalls);
    });

    it.each([
      [409, 200],
      [200, 409],
    ])("requires the rejected call's authoritative reconciliation for [%i,%i]", (firstStatus, secondStatus) => {
      for (const defect of ["missing", "duplicate", "other-call", "before-write", "failed", "count"] as const) {
        const calls = syntheticOverlappingCancellationCalls(firstStatus, secondStatus);
        const rejectedCall = calls.find((call) => call.reconciliationReadCount === 1)!;
        const successfulCall = calls.find((call) => call.reconciliationReadCount === 0)!;
        const reconciliation = rejectedCall.requests.pop()!;
        if (defect === "other-call") {
          successfulCall.requests.push(reconciliation);
          successfulCall.reconciliationReadCount = 1;
        } else if (defect !== "missing") {
          rejectedCall.requests.push({
            ...reconciliation,
            responseSequence: defect === "before-write" ? 0 : 5,
            httpStatus: defect === "failed" ? 503 : 200,
          });
          if (defect === "duplicate") {
            rejectedCall.requests.push({ ...reconciliation, responseSequence: 6 });
          }
        }
        if (defect === "count") {
          rejectedCall.reconciliationReadCount = 2;
        }

        expect(() => classifyOverlappingCancellation(calls), defect).toThrow(
          "Rejected overlapping cancellation requires exactly one authoritative reconciliation read.",
        );
      }
    });

    it.skipIf(process.env["CHASE_SETS_6732_STRIPE_OPERATOR_WINDOW"] !== "confirmed-test-mode")(
      "accepts SetupIntent cancellation in bounded Stripe test mode",
      async () => {
        const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
        const artifactDirectory = fileURLToPath(new URL("../../artifacts/", import.meta.url));
        const artifactPath = fileURLToPath(new URL("../../artifacts/6732-setup-intent-cancel.json", import.meta.url));
        const temporaryArtifactPath = `${artifactPath}.${process.pid}.tmp`;
        await mkdir(artifactDirectory, { recursive: true });
        await rm(artifactPath, { force: true });
        await rm(temporaryArtifactPath, { force: true });

        const secretKey = process.env["STRIPE_SECRET_KEY"]?.trim() ?? "";
        if (!secretKey.startsWith("sk_test_") || secretKey.startsWith("sk_live_")) {
          throw new Error("AC09 requires a separately confirmed Stripe test-mode secret key.");
        }

        type TestModeSetupIntent = Readonly<{ id: string; status: string; livemode: false }>;
        type AcceptancePayload = Readonly<{
          schemaVersion: "setup-intent-cancel-acceptance/v1";
          apiVersion: string;
          candidateHead: string;
          startedAt: string;
          completedAt: string;
          sequential: readonly Readonly<{
            initialStatus: string;
            firstOutcome: unknown;
            repeatOutcome: unknown;
            terminalStatus: string;
            firstCall: unknown;
            repeatCall: unknown;
          }>[];
          overlapping: Readonly<{
            initialStatus: "requires_payment_method";
            outcomes: readonly unknown[];
            terminalStatus: string;
            calls: readonly unknown[];
            secondWriteDisposition: "replayed-canceled" | "rejected-then-reconciled";
          }>;
          redaction: Readonly<{
            rawSetupReferenceMatches: 0;
            credentialMarkerMatches: 0;
          }>;
        }>;

        const startedAt = new Date().toISOString();
        const candidateHead = execFileSync("git", ["rev-parse", "HEAD"], {
          cwd: repositoryRoot,
          encoding: "utf8",
        }).trim();
        if (process.env["CHASE_SETS_6732_CANDIDATE_HEAD"]?.trim() !== candidateHead) {
          throw new Error("AC09 requires an explicit candidate-head confirmation for this exact commit.");
        }
        const providerFetch = globalThis.fetch.bind(globalThis);
        const createdReferences: string[] = [];
        const requestContext = new AsyncLocalStorage<string>();
        const requestsByCall = new Map<string, RecordedRequest[]>();
        let responseSequence = 0;
        let overlappingReference: string | null = null;
        let overlappingPreReads = 0;
        let releaseOverlappingReads!: () => void;
        const bothOverlappingReadsStarted = new Promise<void>((resolve) => {
          releaseOverlappingReads = resolve;
        });

        const providerRequest = async (
          operation: string,
          path: string,
          init: RequestInit,
        ): Promise<TestModeSetupIntent> => {
          let response: Response;
          try {
            response = await providerFetch(`https://api.stripe.com${path}`, {
              ...init,
              headers: {
                Authorization: `Basic ${Buffer.from(`${secretKey}:`).toString("base64")}`,
                "Content-Type": "application/x-www-form-urlencoded",
                "Stripe-Version": STRIPE_API_VERSION,
                ...Object.fromEntries(new Headers(init.headers).entries()),
              },
            });
          } catch {
            throw new Error(`Stripe test-mode ${operation} had a transport failure.`);
          }
          const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
          if (!response.ok) {
            throw new Error(`Stripe test-mode ${operation} failed with HTTP ${response.status}.`);
          }
          if (!body || typeof body.id !== "string" || typeof body.status !== "string" || body.livemode !== false) {
            throw new Error(`Stripe test-mode ${operation} returned an invalid or non-test-mode object.`);
          }
          return { id: body.id, status: body.status, livemode: false };
        };

        const createSetupIntentAt = async (targetStatus: string) => {
          const form = new URLSearchParams({
            usage: "off_session",
            "allowed_payment_method_types[0]": "card",
            "metadata[acceptance_case]": `issue-6732-${targetStatus}`,
          });
          if (targetStatus === "requires_confirmation") {
            form.set("payment_method", "pm_card_visa");
          } else if (targetStatus === "requires_action") {
            form.set("payment_method", "pm_card_threeDSecure2Required");
            form.set("confirm", "true");
            form.set("return_url", "https://example.test/issue-6732/return");
          }
          const setupIntent = await providerRequest("create", "/v1/setup_intents", {
            method: "POST",
            body: form,
          });
          createdReferences.push(setupIntent.id);
          if (setupIntent.status !== targetStatus) {
            throw new Error(`Stripe test-mode create did not reach required status ${targetStatus}.`);
          }
          return setupIntent.id;
        };

        const retrieveSetupIntent = (reference: string) =>
          providerRequest("terminal read", `/v1/setup_intents/${encodeURIComponent(reference)}`, {
            method: "GET",
          });

        const cleanupSetupIntent = async (reference: string) => {
          const observed = await retrieveSetupIntent(reference);
          if (observed.status !== "canceled" && observed.status !== "succeeded") {
            const cleanupKey = `payments:setup-intent-cancel:v1:${createHash("sha256")
              .update(reference, "utf8")
              .digest("hex")}`;
            await providerRequest("cleanup cancel", `/v1/setup_intents/${encodeURIComponent(reference)}/cancel`, {
              method: "POST",
              body: new URLSearchParams(),
              headers: { "Idempotency-Key": cleanupKey },
            });
          }
          const terminal = await retrieveSetupIntent(reference);
          return terminal.status === "canceled" || terminal.status === "succeeded";
        };

        vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
          const callLabel = requestContext.getStore();
          const requestUrl = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
          const isSetupIntentRequest = requestUrl.pathname.startsWith("/v1/setup_intents/");
          const kind = requestUrl.pathname.endsWith("/cancel") ? "cancel" : "read";
          const isOverlappingInitialRead =
            callLabel?.startsWith("overlap-") &&
            isSetupIntentRequest &&
            kind === "read" &&
            overlappingReference &&
            requestUrl.pathname.endsWith(`/${overlappingReference}`) &&
            !requestsByCall.get(callLabel)?.length;

          const response = await providerFetch(input, init);
          if (callLabel && isSetupIntentRequest) {
            const requests = requestsByCall.get(callLabel) ?? [];
            requests.push({
              responseSequence: ++responseSequence,
              kind,
              idempotencyKey: requestIdempotencyKey(init),
              httpStatus: response.status,
            });
            requestsByCall.set(callLabel, requests);
          }
          if (isOverlappingInitialRead) {
            overlappingPreReads += 1;
            if (overlappingPreReads === 2) {
              releaseOverlappingReads();
            }
            await bothOverlappingReadsStarted;
          }
          return response;
        });

        const createLiveGateway = () =>
          createStripePaymentProcessorGateway({
            secretKey,
            publishableKey: "pk_test_operator_only",
            webhookSecret: "whsec_test_operator_only",
          });
        const runCancellation = (callLabel: string, reference: string) =>
          requestContext.run(callLabel, () =>
            createLiveGateway().cancelSetupSession(reference, { kind: "ungoverned" }),
          );
        const summarizeCall = (callLabel: string) => {
          const requests = requestsByCall.get(callLabel) ?? [];
          return {
            requestCount: requests.length,
            preReadCount: requests[0]?.kind === "read" ? 1 : 0,
            writeCount: requests.filter((request) => request.kind === "cancel").length,
            reconciliationReadCount: Math.max(0, requests.filter((request) => request.kind === "read").length - 1),
            requests,
          };
        };

        let payload: AcceptancePayload | null = null;
        let failedPhase: string | null = null;
        let cleanupFailed = false;
        try {
          const sequential = [];
          for (const initialStatus of [
            "requires_payment_method",
            "requires_confirmation",
            "requires_action",
          ] as const) {
            const reference = await createSetupIntentAt(initialStatus);
            const firstLabel = `sequential-${initialStatus}-first`;
            const repeatLabel = `sequential-${initialStatus}-repeat`;
            const firstOutcome = await runCancellation(firstLabel, reference);
            const repeatOutcome = await runCancellation(repeatLabel, reference);
            const terminal = await retrieveSetupIntent(reference);
            if (
              firstOutcome.outcome !== "cancelled" ||
              repeatOutcome.outcome !== "already-terminal" ||
              repeatOutcome.processorStatus !== "canceled" ||
              terminal.status !== "canceled"
            ) {
              throw new Error(`Sequential ${initialStatus} acceptance did not converge.`);
            }
            sequential.push({
              initialStatus,
              firstOutcome,
              repeatOutcome,
              terminalStatus: terminal.status,
              firstCall: summarizeCall(firstLabel),
              repeatCall: summarizeCall(repeatLabel),
            });
          }

          overlappingReference = await createSetupIntentAt("requires_payment_method");
          const overlappingOutcomes = await Promise.all([
            runCancellation("overlap-a", overlappingReference),
            runCancellation("overlap-b", overlappingReference),
          ]);
          const terminal = await retrieveSetupIntent(overlappingReference);
          const sortedOutcomes = overlappingOutcomes.map((outcome) => outcome.outcome).sort();
          const allowedMultiset =
            JSON.stringify(sortedOutcomes) === JSON.stringify(["cancelled", "cancelled"]) ||
            JSON.stringify(sortedOutcomes) === JSON.stringify(["already-terminal", "cancelled"]);
          const overlappingCalls = [summarizeCall("overlap-a"), summarizeCall("overlap-b")];
          const writes = overlappingCalls
            .flatMap((call) => call.requests)
            .filter((request) => request.kind === "cancel")
            .sort((left, right) => left.responseSequence - right.responseSequence);
          const expectedKey = `payments:setup-intent-cancel:v1:${createHash("sha256")
            .update(overlappingReference, "utf8")
            .digest("hex")}`;
          if (
            !allowedMultiset ||
            terminal.status !== "canceled" ||
            writes.length !== 2 ||
            writes.some((write) => write.idempotencyKey !== expectedKey) ||
            overlappingCalls.some(
              (call) =>
                call.requestCount > 3 ||
                call.preReadCount !== 1 ||
                call.writeCount !== 1 ||
                call.reconciliationReadCount > 1 ||
                call.requests.some(
                  (request) =>
                    (request.kind === "read" && request.idempotencyKey !== null) ||
                    (request.kind === "cancel" && request.idempotencyKey !== expectedKey),
                ),
            )
          ) {
            throw new Error("Overlapping Stripe test-mode acceptance did not converge within the call budget.");
          }
          const secondWriteDisposition = classifyOverlappingCancellation(overlappingCalls);

          payload = {
            schemaVersion: "setup-intent-cancel-acceptance/v1",
            apiVersion: STRIPE_API_VERSION,
            candidateHead,
            startedAt,
            completedAt: new Date().toISOString(),
            sequential,
            overlapping: {
              initialStatus: "requires_payment_method",
              outcomes: overlappingOutcomes,
              terminalStatus: terminal.status,
              calls: overlappingCalls,
              secondWriteDisposition,
            },
            redaction: {
              rawSetupReferenceMatches: 0,
              credentialMarkerMatches: 0,
            },
          };
        } catch {
          failedPhase = "provider lifecycle or convergence assertions";
        } finally {
          for (const reference of createdReferences) {
            try {
              cleanupFailed = !(await cleanupSetupIntent(reference)) || cleanupFailed;
            } catch {
              cleanupFailed = true;
            }
          }
        }

        if (failedPhase || cleanupFailed || !payload) {
          await rm(temporaryArtifactPath, { force: true });
          await rm(artifactPath, { force: true });
          throw new Error(
            cleanupFailed
              ? "AC09 failed its cleanup and terminal checks; no receipt was published."
              : `AC09 failed during ${failedPhase ?? "receipt construction"}; no receipt was published.`,
          );
        }

        const digest = createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
        const artifactText = `${JSON.stringify({ ...payload, digest }, null, 2)}\n`;
        if (containsForbiddenSetupCancellationEvidenceMarker(artifactText)) {
          throw new Error("AC09 receipt redaction marker scan failed; no receipt was published.");
        }
        await writeFile(temporaryArtifactPath, artifactText, { encoding: "utf8", flag: "wx" });
        await rename(temporaryArtifactPath, artifactPath);

        expect(JSON.parse(artifactText)).toMatchObject({
          candidateHead,
          apiVersion: STRIPE_API_VERSION,
          redaction: { rawSetupReferenceMatches: 0, credentialMarkerMatches: 0 },
          digest,
        });
      },
    );

    it("keeps cancelPayment restricted to PaymentIntent references", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      await expect(stripeGateway().cancelPayment(syntheticSetupReferenceA, { kind: "ungoverned" })).rejects.toThrow(
        "Only direct payment intents can be cancelled",
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it.each(["requires_action", "succeeded"])("confirms one deferred PaymentIntent (%s)", async (status) => {
    const authenticationUrl = status === "requires_action" ? "https://hooks.stripe.test/auth" : null;
    const fetchMock = vi
      .fn<(url: string, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(stripeResponse({ payment_method_preview: { type: "card" }, use_stripe_sdk: true }))
      .mockResolvedValueOnce(
        stripeResponse({
          id: "pi_deferred_fixture",
          client_secret: "pi_deferred_fixture_secret_not_for_browser",
          status,
          amount: 2605,
          amount_received: status === "succeeded" ? 2600 : 0,
          currency: "usd",
          metadata: { payment_id: "pay_deferred_fixture" },
          next_action: authenticationUrl
            ? { type: "redirect_to_url", redirect_to_url: { url: authenticationUrl } }
            : null,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const claim = vi.fn(async () => {
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        "https://stripe.test/v1/confirmation_tokens/ctoken_fixture",
        expect.objectContaining({ method: "GET" }),
      );
      return Infinity;
    });
    const payment = await stripeGateway().createPaymentSession({
      paymentId: "pay_deferred_fixture" as never,
      buyerAccountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      amount: "26.05",
      currencyCode: "usd",
      paymentMethodCategory: "card",
      description: "Deferred payment",
      confirmationTokenId: "ctoken_fixture",
      creationDispatch: { claim },
      returnUrl: "http://localhost/account/payments/pay_deferred_fixture",
      cardAuthentication: { requestThreeDSecure: "any", reasonCodes: ["fixture"] },
      savePaymentMethod: {
        providerCustomerReference: "cus_fixture",
        consentId: "consent_fixture",
        consentText: "Save this card",
      },
    });

    expect(fetchMock.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ["https://stripe.test/v1/confirmation_tokens/ctoken_fixture", "GET"],
      ["https://stripe.test/v1/payment_intents", "POST"],
    ]);
    expect(claim).toHaveBeenCalledOnce();
    const init = fetchMock.mock.calls[1]![1];
    expect(init?.redirect).toBe("error");
    expect(formSnapshot(init?.body)).toMatchObject({
      amount: "2605",
      currency: "usd",
      capture_method: "automatic",
      confirm: "true",
      confirmation_token: "ctoken_fixture",
      use_stripe_sdk: "false",
      return_url: "http://localhost/account/payments/pay_deferred_fixture",
      customer: "cus_fixture",
      setup_future_usage: "off_session",
      transfer_group: "payment:pay_deferred_fixture",
      "payment_method_options[card][request_three_d_secure]": "any",
      "metadata[payment_id]": "pay_deferred_fixture",
      "metadata[saved_payment_consent_id]": "consent_fixture",
    });
    expect(new Headers(init?.headers).get("Stripe-Version")).toBe(STRIPE_API_VERSION);
    expect(payment).toMatchObject({
      processorPaymentKind: "payment-intent",
      processorPaymentReference: "pi_deferred_fixture",
      processorStatus: status,
      processorRedirectUrl: authenticationUrl,
      processorClientSecret: null,
      internalPaymentId: "pay_deferred_fixture",
      outcome: status === "succeeded" ? "captured" : "pending",
      amount: status === "succeeded" ? "26.00" : "26.05",
      currencyCode: "usd",
    });
  });

  it("does not widen a deferred card quote to non-card settlement methods", async () => {
    const fetchMock = vi.fn(async () => stripeResponse({ payment_method_preview: { type: "us_bank_account" } }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      stripeGateway().createPaymentSession({
        paymentId: "pay_deferred_fixture" as never,
        buyerAccountId: "acc_buyer" as never,
        orderIds: ["ord_1" as never],
        amount: "26.05",
        currencyCode: "usd",
        paymentMethodCategory: "card",
        description: "Deferred payment",
        confirmationTokenId: "ctoken_fixture",
        creationDispatch: { claim: async () => Infinity },
        returnUrl: "http://localhost/account/payments/pay_deferred_fixture",
      }),
    ).rejects.toThrow("Check your payment details");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  const inlineCreation = {
    paymentId: "pay_synthetic_inline" as never,
    buyerAccountId: "acc_synthetic_inline" as never,
    orderIds: ["ord_synthetic_inline" as never],
    amount: "10.00",
    currencyCode: "usd",
    paymentMethodCategory: "card",
    description: "Synthetic inline payment",
    confirmationTokenId: "ctoken_synthetic_inline",
    returnUrl: "http://localhost/account/payments/pay_synthetic_inline",
    evidenceWindow: null,
  } as const;

  it.each([
    { form: "a form that offered only cards", metadata: { allowed_payment_method_types: "card" }, allowed: "card" },
    { form: "a form from before", metadata: {}, allowed: null },
    { form: "a token without metadata", metadata: null, allowed: null },
    { form: "a list it does not know", metadata: { allowed_payment_method_types: "card,klarna" }, allowed: null },
  ])("asks for the methods the buyer's card form had: $form", async ({ metadata, allowed }) => {
    const sent: URLSearchParams[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        if (url.includes("/confirmation_tokens/"))
          return stripeResponse({ payment_method_preview: { type: "card" }, metadata });
        sent.push(new URLSearchParams(String(init.body)));
        return stripeResponse({
          id: "pi_synthetic_inline",
          status: "processing",
          metadata: { payment_id: inlineCreation.paymentId },
        });
      }),
    );
    await stripeGateway().createPaymentSession({
      ...inlineCreation,
      creationDispatch: { claim: async () => Infinity },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.getAll("allowed_payment_method_types[0]")).toEqual(allowed ? [allowed] : []);
    expect([...sent[0]!.keys()].filter((key) => key.includes("payment_method_types"))).toHaveLength(allowed ? 1 : 0);
  });

  it.each(["deadline equality", "window opened", "window unavailable"])(
    "refuses inline transport after an acknowledged grant on %s",
    async (failure) => {
      const reached = deferred();
      const acknowledge = deferred<number>();
      let now = 100;
      vi.spyOn(Date, "now").mockImplementation(() => now);
      let acknowledged = false;
      const current = vi.fn(async () => {
        if (!acknowledged || failure === "deadline equality") return null;
        if (failure === "window unavailable") throw new Error("Synthetic registration unavailable");
        return { windowId: "synthetic-open", expiresAt: new Date(1000).toISOString() };
      });
      const fetchMock = vi.fn(async () => stripeResponse({ payment_method_preview: { type: "card" } }));
      vi.stubGlobal("fetch", fetchMock);
      const create = stripeGateway(undefined, current).createPaymentSession({
        ...inlineCreation,
        creationDispatch: {
          claim: async () => {
            reached.resolve();
            return acknowledge.promise;
          },
        },
      });
      const outcome = expect(create).rejects.not.toBeInstanceOf(DeferredPaymentNotSent);
      await reached.promise;
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("/v1/confirmation_tokens/"),
        expect.objectContaining({ method: "GET" }),
      );
      if (failure === "deadline equality") now = 200;
      acknowledged = true;
      acknowledge.resolve(200);
      await outcome;
      expect(current).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      vi.restoreAllMocks();
    },
  );

  it.each([
    [404, 1],
    [503, 2],
    [200, 1],
  ])(
    "does not turn a token lookup miss or error (%s) into positive no-send proof, and reads it %s time(s)",
    async (status, reads) => {
      const fetchMock = vi.fn(async () => stripeResponse({}, status));
      vi.stubGlobal("fetch", fetchMock);
      const claim = vi.fn(async () => Infinity);
      await expect(
        stripeGateway().createPaymentSession({ ...inlineCreation, creationDispatch: { claim } }),
      ).rejects.not.toBeInstanceOf(DeferredPaymentNotSent);
      expect(claim).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(reads);
    },
  );

  it.each(["dropped connection", "server error"])(
    "reads the card token again after one %s, then sends once",
    async (fault) => {
      const paths: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          paths.push(new URL(url).pathname);
          if (paths.length === 1) {
            if (fault === "dropped connection") throw new TypeError("synthetic dropped connection");
            return stripeResponse({}, 503);
          }
          return stripeResponse(
            url.includes("/confirmation_tokens/")
              ? { payment_method_preview: { type: "card" } }
              : { id: "pi_synthetic_inline", status: "processing", metadata: { payment_id: inlineCreation.paymentId } },
          );
        }),
      );
      const claim = vi.fn(async () => Infinity);
      await expect(
        stripeGateway().createPaymentSession({ ...inlineCreation, creationDispatch: { claim } }),
      ).resolves.toMatchObject({ processorPaymentReference: "pi_synthetic_inline" });
      const tokenPath = "/v1/confirmation_tokens/ctoken_synthetic_inline";
      expect(paths).toEqual([tokenPath, tokenPath, "/v1/payment_intents"]);
      expect(claim).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["inline", "agentic", "saved", "session"] as const)(
    "does not follow a %s create 307 or report definite non-execution",
    async (branch) => {
      const requests: string[] = [];
      const server = createServer((req, res) => {
        requests.push(`${req.method} ${req.url}`);
        req.resume();
        if (req.url === "/v1/payment_intents" || req.url === "/v1/checkout/sessions")
          res.writeHead(307, { Location: "/redirect-target" }).end();
        else
          res
            .writeHead(200, { "Content-Type": "application/json" })
            .end(
              JSON.stringify(
                req.url === "/redirect-target"
                  ? { id: "pi_synthetic_redirect" }
                  : { payment_method_preview: { type: "card" } },
              ),
            );
      });
      const ready = deferred();
      server.once("error", ready.reject);
      server.listen(0, "127.0.0.1", () => ready.resolve());
      try {
        await ready.promise;
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Expected a loopback socket");
        const claim = vi.fn(async () => Infinity);
        const gateway = stripeGateway(`http://127.0.0.1:${address.port}`);
        const { confirmationTokenId, ...base } = inlineCreation;
        const input = { ...base, creationDispatch: { claim } };
        const creating =
          branch === "inline"
            ? gateway.createPaymentSession({ ...input, confirmationTokenId })
            : branch === "agentic"
              ? gateway.createAgenticPaymentSession!({
                  ...input,
                  agenticPayment: { kind: "stripe-shared-payment-token", sharedPaymentGrantedToken: "spt_synthetic" },
                })
              : gateway.createPaymentSession({
                  ...input,
                  ...(branch === "saved"
                    ? {
                        savedCheckoutInstrument: {
                          instrumentId: "sci_synthetic",
                          providerReference: "pm_synthetic",
                          confirmationExperience: "off-session-token",
                        },
                      }
                    : {}),
                });
        await expect(creating).rejects.not.toBeInstanceOf(DeferredPaymentNotSent);
        expect(claim).toHaveBeenCalledTimes(1);
        expect(requests).toEqual([
          ...(branch === "inline" ? ["GET /v1/confirmation_tokens/ctoken_synthetic_inline"] : []),
          branch === "session" ? "POST /v1/checkout/sessions" : "POST /v1/payment_intents",
        ]);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it.each([
    { id: "pi_wrong", object: "payment_intent" },
    { id: "cs_wrong", object: "payment_intent" },
    { id: "pi_wrong", object: "checkout.session" },
    { id: "cs_wrong" },
  ])("refuses a Checkout Session response with invalid id or object: %j", async (body) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => stripeResponse({ ...body, payment_status: "paid" })),
    );
    const { confirmationTokenId: _token, ...request } = inlineCreation;
    await expect(stripeGateway().createPaymentSession(request)).rejects.toThrow(
      "Stripe did not return a Checkout Session.",
    );
  });

  it("charges selected Stripe saved payment methods with customer and payment method references", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "pi_saved", client_secret: "pi_saved_secret", status: "succeeded" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });
    const payment = await gateway.createPaymentSession({
      paymentId: "pay_saved" as never,
      buyerAccountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      amount: "26.05",
      currencyCode: "usd",
      paymentMethodCategory: "card",
      description: "Saved payment",
      savedCheckoutInstrument: {
        instrumentId: "sci_card_1",
        providerCustomerReference: "cus_123",
        providerReference: "pm_123",
        confirmationExperience: "off-session-token",
        displayLabel: "Visa ending in 4242",
      },
      cardAuthentication: {
        requestThreeDSecure: "any",
        reasonCodes: ["stripe-fraud-flag"],
      },
    });

    expect(payment.processorPaymentKind).toBe("payment-intent");
    expect(payment.processorPaymentReference).toBe("pi_saved");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://stripe.test/v1/payment_intents");
    expect(formSnapshot(init.body)).toMatchObject({
      amount: "2605",
      currency: "usd",
      customer: "cus_123",
      statement_descriptor_suffix: "CHASESETS",
      payment_method: "pm_123",
      confirm: "true",
      off_session: "true",
      "payment_method_options[card][request_three_d_secure]": "any",
      "metadata[saved_checkout_instrument_id]": "sci_card_1",
      "metadata[three_d_secure_requested]": "any",
    });
    expect(formSnapshot(init.body)).not.toHaveProperty("transfer_data[destination]");
    expect(formSnapshot(init.body)).not.toHaveProperty("on_behalf_of");

    vi.unstubAllGlobals();
  });

  it("surfaces the hosted 3DS challenge URL when an off-session saved-instrument charge requires action", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "pi_saved_3ds",
            client_secret: "pi_saved_3ds_secret",
            status: "requires_action",
            next_action: {
              type: "redirect_to_url",
              redirect_to_url: { url: "https://hooks.stripe.test/3ds/pi_saved_3ds" },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });
    const payment = await gateway.createPaymentSession({
      paymentId: "pay_saved_3ds" as never,
      buyerAccountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      amount: "26.05",
      currencyCode: "usd",
      paymentMethodCategory: "card",
      description: "Saved payment needing 3DS",
      savedCheckoutInstrument: {
        instrumentId: "sci_card_1",
        providerCustomerReference: "cus_123",
        providerReference: "pm_123",
        confirmationExperience: "off-session-token",
        displayLabel: "Visa ending in 4242",
      },
    });

    expect(payment.processorStatus).toBe("requires_action");
    expect(payment.processorRedirectUrl).toBe("https://hooks.stripe.test/3ds/pi_saved_3ds");

    vi.unstubAllGlobals();
  });

  it("does not surface a challenge URL when an off-session saved-instrument charge succeeds", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "pi_saved_ok", client_secret: "pi_saved_ok_secret", status: "succeeded" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });
    const payment = await gateway.createPaymentSession({
      paymentId: "pay_saved_ok" as never,
      buyerAccountId: "acc_buyer" as never,
      orderIds: ["ord_1" as never],
      amount: "26.05",
      currencyCode: "usd",
      paymentMethodCategory: "card",
      description: "Saved payment",
      savedCheckoutInstrument: {
        instrumentId: "sci_card_1",
        providerCustomerReference: "cus_123",
        providerReference: "pm_123",
        confirmationExperience: "off-session-token",
        displayLabel: "Visa ending in 4242",
      },
    });

    expect(payment.processorStatus).toBe("succeeded");
    expect(payment.processorRedirectUrl).toBeNull();

    vi.unstubAllGlobals();
  });

  it("creates agentic PaymentIntents with a Stripe shared payment token", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "pi_agentic",
            client_secret: "pi_agentic_secret",
            status: "succeeded",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });
    const payment = await gateway.createAgenticPaymentSession?.({
      paymentId: "pay_agentic" as never,
      buyerAccountId: "acc_buyer" as never,
      orderIds: ["ord_agentic" as never],
      amount: "20.00",
      currencyCode: "usd",
      paymentMethodCategory: "card",
      description: "Agentic payment",
      providerCustomerReference: "cus_123",
      idempotencyKey: "idem_agentic",
      agenticPayment: {
        kind: "stripe-shared-payment-token",
        sharedPaymentGrantedToken: "spt_123",
      },
      marketplaceRiskMetadata: {
        seller_account_ids: "acc_seller",
        high_dollar_order: false,
      },
    });

    expect(payment?.processorPaymentKind).toBe("payment-intent");
    expect(payment?.processorPaymentReference).toBe("pi_agentic");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://stripe.test/v1/payment_intents",
      expect.objectContaining({ method: "POST" }),
    );
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Headers).get("Stripe-Version")).toBe(STRIPE_API_VERSION);
    expect((init.headers as Headers).get("Idempotency-Key")).toBe("idem_agentic");
    const submitted = formSnapshot(init.body);
    expect(Object.keys(submitted).filter((key) => key.includes("mandate"))).toEqual([]);
    expect(submitted).toMatchObject({
      amount: "2000",
      currency: "usd",
      shared_payment_granted_token: "spt_123",
      confirm: "true",
      customer: "cus_123",
      statement_descriptor_suffix: "CHASESETS",
      "metadata[payment_id]": "pay_agentic",
      "metadata[order_ids]": "ord_agentic",
      "metadata[ucp_payment_handler]": "stripe-shared-payment-token",
      "metadata[seller_account_ids]": "acc_seller",
      "metadata[high_dollar_order]": "false",
    });

    vi.unstubAllGlobals();
  });

  it("sends the durable detach obligation key as Stripe idempotency", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ id: "pm_synthetic_revoked", type: "card", customer: null }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const gateway = createStripePaymentProcessorGateway({
        secretKey: "sk_test",
        publishableKey: "pk_test",
        webhookSecret: "whsec_test",
        apiBaseUrl: "https://stripe.test",
      });
      const key = "payments:revoked-grant-detach:pm_synthetic_revoked";
      await expect(gateway.detachSavedPaymentMethod("pm_synthetic_revoked", key)).resolves.toMatchObject({
        removed: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe("https://stripe.test/v1/payment_methods/pm_synthetic_revoked/detach");
      expect(new Headers(init.headers).get("Idempotency-Key")).toBe(key);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses the local refund id for Stripe refund idempotency", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "re_123", status: "succeeded" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    await gateway.createRefund({
      refundId: "rfd_first",
      paymentId: "pay_123" as never,
      processorPaymentReference: "pi_123",
      orderIds: ["ord_1" as never],
      amount: "4.00",
      currencyCode: "usd",
      reason: "First partial refund",
    });
    await gateway.createRefund({
      refundId: "rfd_second",
      paymentId: "pay_123" as never,
      processorPaymentReference: "pi_123",
      orderIds: ["ord_2" as never],
      amount: "4.00",
      currencyCode: "usd",
      reason: "Second partial refund",
    });

    const [, firstInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const [, secondInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect((firstInit.headers as Headers).get("Idempotency-Key")).toBe("payments:refund:rfd_first");
    expect((secondInit.headers as Headers).get("Idempotency-Key")).toBe("payments:refund:rfd_second");
    expect(formSnapshot(firstInit.body)).toMatchObject({
      payment_intent: "pi_123",
      amount: "400",
      "metadata[payment_id]": "pay_123",
      "metadata[refund_id]": "rfd_first",
    });

    vi.unstubAllGlobals();
  });

  it("sends a refund of many orders within Stripe's limit and says when it reads the list back that it is cut short", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: "re_many", status: "pending" })));
    vi.stubGlobal("fetch", fetchMock);
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });
    const orderIds = (count: number) =>
      Array.from({ length: count }, (_, index) => `ord_${String(index + 1).padStart(26, "0")}` as never);
    const sent = async (count: number) => {
      fetchMock.mockClear();
      await gateway.createRefund({
        refundId: "rfd_many",
        paymentId: "pay_many_orders" as never,
        processorPaymentReference: "pi_many",
        orderIds: orderIds(count),
        amount: "4.00",
        currencyCode: "usd",
        reason: "Many-order refund",
      });
      const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      const metadata = Object.entries(formSnapshot(init.body)).flatMap(([key, value]) =>
        key.startsWith("metadata[") ? [[key.slice("metadata[".length, -1), value] as const] : [],
      );
      return Object.fromEntries(metadata) as Record<string, string>;
    };
    const reported = async (metadata: Record<string, string>) => {
      const created = Math.floor(Date.now() / 1000);
      const object = { id: "re_many", status: "succeeded", payment_intent: "pi_many", amount: 400, currency: "usd" };
      const rawBody = JSON.stringify({
        id: "evt_many",
        type: "refund.updated",
        created,
        data: { object: { ...object, metadata } },
      });
      return gateway.parseWebhook({ rawBody, signatureHeader: signature(rawBody, "whsec_test", created) });
    };

    const whole = await sent(16);
    expect(whole).toEqual({
      payment_id: "pay_many_orders",
      refund_id: "rfd_many",
      order_ids: orderIds(16).join(","),
      refund_reason: "Many-order refund",
    });
    const report = await reported(whole);
    expect(report).toMatchObject({ refundId: "rfd_many", orderIds: orderIds(16) });
    expect(report).not.toHaveProperty("orderIdsTruncated");

    const cut = await sent(17);
    for (const [key, value] of Object.entries(cut)) expect(value.length, key).toBeLessThanOrEqual(500);
    expect(cut).toMatchObject({ order_ids: orderIds(16).join(","), order_ids_truncated: "true" });
    await expect(reported(cut)).resolves.toMatchObject({
      refundId: "rfd_many",
      orderIds: orderIds(16),
      orderIdsTruncated: true,
    });

    vi.unstubAllGlobals();
  });

  describe("refund answers and lookups", () => {
    const refundInput = {
      refundId: "rfd_synthetic",
      paymentId: "pay_synthetic" as never,
      processorPaymentReference: "pi_synthetic",
      orderIds: ["ord_synthetic" as never],
      amount: "4.00",
      currencyCode: "usd",
      reason: "Synthetic refund",
    } as const;
    function gatewayAnswering(...answers: Response[]) {
      const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => answers.shift()!);
      vi.stubGlobal("fetch", fetchMock);
      const gateway = createStripePaymentProcessorGateway({
        secretKey: "sk_test",
        publishableKey: "pk_test",
        webhookSecret: "whsec_test",
        apiBaseUrl: "https://stripe.test",
      });
      return { gateway, fetchMock };
    }
    const refused = (status: number, code?: string) =>
      Response.json({ error: { message: "Synthetic refusal.", ...(code ? { code } : {}) } }, { status });

    it.each([
      "charge_already_refunded",
      "charge_disputed",
      "charge_not_refundable",
      "refund_disputed_payment",
      "amount_too_large",
    ])("reports %s as a refusal of that refund that will not change", async (code) => {
      const { gateway } = gatewayAnswering(refused(400, code));
      try {
        const failure = await gateway.createRefund(refundInput).then(
          () => null,
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(ProviderDefinitiveRefusalError);
        expect(failure).toMatchObject({ providerStatus: 400, providerCode: code, message: "Synthetic refusal." });
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it.each([
      [400, "parameter_invalid_integer"],
      [400, "balance_insufficient"],
      [400, undefined],
      [401, "api_key_expired"],
      [402, "charge_already_refunded"],
      [403, "charge_disputed"],
      [408, undefined],
      [424, "charge_not_refundable"],
      [429, "rate_limit"],
      [500, "charge_already_refunded"],
    ] as const)("does not report an answer of %s %s as a refusal of that refund", async (status, code) => {
      const { gateway } = gatewayAnswering(refused(status, code));
      try {
        const failure = await gateway.createRefund(refundInput).then(
          () => null,
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(ProviderAdapterError);
        expect(failure).not.toBeInstanceOf(ProviderDefinitiveRefusalError);
        expect(failure).toMatchObject({ providerStatus: status });
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it.each([
      [404, "resource_missing"],
      [400, "charge_already_refunded"],
    ] as const)(
      "does not report an answer of %s %s to the checkout session lookup as a refusal of the refund",
      async (status, code) => {
        const { gateway, fetchMock } = gatewayAnswering(refused(status, code));
        try {
          const failure = await gateway
            .createRefund({ ...refundInput, processorPaymentReference: "cs_synthetic" })
            .then(
              () => null,
              (error: unknown) => error,
            );
          expect(failure).toBeInstanceOf(ProviderAdapterError);
          expect(failure).not.toBeInstanceOf(ProviderDefinitiveRefusalError);
          // Only the lookup was sent, so no refund was asked for.
          expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
            "https://stripe.test/v1/checkout/sessions/cs_synthetic",
          ]);
        } finally {
          vi.unstubAllGlobals();
        }
      },
    );

    const refund = (id: string, amount: number, status: string, metadata: Record<string, string> = {}) => ({
      id,
      amount,
      status,
      currency: "usd",
      payment_intent: "pi_synthetic",
      metadata,
    });
    const lookup = {
      refundId: "rfd_synthetic",
      paymentId: "pay_synthetic" as never,
      processorPaymentReference: "pi_synthetic",
    };
    const own = { refund_id: "rfd_synthetic", payment_id: "pay_synthetic" };

    it("reports a key Stripe holds for a request with other contents as a conflict, not as a refusal of the refund", async () => {
      const { gateway } = gatewayAnswering(
        Response.json(
          { error: { type: "idempotency_error", message: "Keys can only be used with the same parameters." } },
          { status: 400 },
        ),
      );
      try {
        const failure = await gateway.createRefund(refundInput).then(
          () => null,
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(ProviderIdempotencyConflictError);
        expect(failure).not.toBeInstanceOf(ProviderDefinitiveRefusalError);
        expect(failure).toMatchObject({ providerStatus: 400, providerCode: "idempotency_conflict" });
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it.each([
      [409, { type: "idempotency_error", code: "idempotency_key_in_use", message: "In use." }],
      [400, { type: "invalid_request_error", message: "Bad request." }],
      [500, { type: "idempotency_error", message: "Try again." }],
    ] as const)("does not report an answer of %s %o as a key conflict", async (status, error) => {
      const { gateway } = gatewayAnswering(Response.json({ error }, { status }));
      try {
        const failure = await gateway.createRefund(refundInput).then(
          () => null,
          (thrown: unknown) => thrown,
        );
        expect(failure).toBeInstanceOf(ProviderAdapterError);
        expect(failure).not.toBeInstanceOf(ProviderIdempotencyConflictError);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it.each([
      [
        { id: "re_made", status: "pending" },
        { processorStatus: "pending", failureReason: null },
      ],
      [
        { id: "re_made", status: "succeeded", failure_reason: "unknown" },
        { processorStatus: "succeeded", failureReason: null },
      ],
      [
        { id: "re_made", status: "failed", failure_reason: "insufficient_funds" },
        { processorStatus: "failed", failureReason: "insufficient_funds" },
      ],
      [
        { id: "re_made", status: "canceled" },
        { processorStatus: "canceled", failureReason: null },
      ],
    ] as const)("answers a created refund %o with its status and failure reason", async (body, expected) => {
      const { gateway } = gatewayAnswering(Response.json(body));
      try {
        await expect(gateway.createRefund(refundInput)).resolves.toEqual({
          processorName: "stripe",
          processorRefundReference: "re_made",
          ...expected,
        });
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("lists every refund the processor holds on the payment with the refund id each carries, leaving out failed refunds", async () => {
      const { gateway, fetchMock } = gatewayAnswering(
        Response.json({
          has_more: true,
          data: [
            {
              ...refund("re_other", 150, "succeeded", { refund_id: "rfd_other", payment_id: "pay_synthetic" }),
              currency: "eur",
            },
            refund("re_failed", 400, "failed", own),
          ],
        }),
        Response.json({
          has_more: false,
          data: [
            refund("re_own", 400, "pending", own),
            refund("re_cancelled", 400, "canceled", own),
            { ...refund("re_bare", 25, "succeeded"), currency: undefined },
          ],
        }),
      );
      try {
        await expect(gateway.retrievePaymentRefunds!(lookup)).resolves.toEqual({
          refunds: [
            {
              refundId: "rfd_other",
              processorRefundReference: "re_other",
              amount: "1.50",
              currencyCode: "eur",
              processorStatus: "succeeded",
            },
            {
              refundId: "rfd_synthetic",
              processorRefundReference: "re_own",
              amount: "4.00",
              currencyCode: "usd",
              processorStatus: "pending",
            },
            {
              refundId: null,
              processorRefundReference: "re_bare",
              amount: "0.25",
              currencyCode: null,
              processorStatus: "succeeded",
            },
          ],
        });
        expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
          "https://stripe.test/v1/refunds?payment_intent=pi_synthetic&limit=100",
          "https://stripe.test/v1/refunds?payment_intent=pi_synthetic&limit=100&starting_after=re_failed",
        ]);
        for (const [, init] of fetchMock.mock.calls) expect(init?.method).toBe("GET");
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("looks a Checkout Session payment up by its payment intent", async () => {
      const { gateway, fetchMock } = gatewayAnswering(
        Response.json({ id: "cs_synthetic", payment_intent: "pi_synthetic" }),
        Response.json({ has_more: false, data: [] }),
      );
      try {
        await expect(
          gateway.retrievePaymentRefunds!({ ...lookup, processorPaymentReference: "cs_synthetic" }),
        ).resolves.toEqual({ refunds: [] });
        expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
          "https://stripe.test/v1/checkout/sessions/cs_synthetic",
          "https://stripe.test/v1/refunds?payment_intent=pi_synthetic&limit=100",
        ]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it.each([
      ["a list it cannot read", { has_more: false }],
      ["a refund without an amount", { has_more: false, data: [{ id: "re_bad", status: "succeeded" }] }],
      ["a refund without a status", { has_more: false, data: [{ id: "re_bad", amount: 100 }] }],
      [
        "this refund id on another payment",
        {
          has_more: false,
          data: [refund("re_own", 400, "pending", { refund_id: "rfd_synthetic", payment_id: "pay_other" })],
        },
      ],
      ["a page that does not advance", { has_more: true, data: [] }],
    ])("says it cannot tell when the processor returns %s", async (_case, body) => {
      const { gateway } = gatewayAnswering(Response.json(body));
      try {
        await expect(gateway.retrievePaymentRefunds!(lookup)).resolves.toBeNull();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    const dispute = (id: string, status: string, patch: Record<string, unknown> = {}) => ({
      id,
      amount: 1061,
      currency: "usd",
      status,
      payment_intent: "pi_synthetic",
      balance_transactions: [{ fee: 1500, currency: "usd" }],
      ...patch,
    });

    describe("dispute reports of a time range", () => {
      const range = { from: new Date("2026-12-01T00:00:00Z"), until: new Date("2026-12-30T23:45:00Z") };
      const reported = (id: string, change: string, status: string, created: number) => ({
        id,
        type: `charge.dispute.${change}`,
        created,
        data: { object: { ...dispute("dp_synthetic", status), object: "dispute", charge: "ch_synthetic" } },
      });

      it("reads every page and lists the oldest report first, as the webhook would read each one", async () => {
        const { gateway, fetchMock } = gatewayAnswering(
          Response.json({ has_more: true, data: [reported("evt_3", "closed", "won", 1_796_000_003)] }),
          Response.json({
            has_more: false,
            data: [
              reported("evt_2", "updated", "under_review", 1_796_000_002),
              reported("evt_1", "created", "needs_response", 1_796_000_001),
            ],
          }),
        );
        try {
          const listed = await gateway.listDisputeReports!(range);
          expect(listed?.complete).toBe(true);
          expect(listed?.reports).toEqual(
            (
              [
                ["evt_1", "created", 1_796_000_001],
                ["evt_2", "updated", 1_796_000_002],
                ["evt_3", "won", 1_796_000_003],
              ] as const
            ).map(([eventId, disputeLifecycleState, created]) =>
              expect.objectContaining({
                eventId,
                kind: "payment-disputed",
                disputeLifecycleState,
                occurredAt: new Date(created * 1000).toISOString(),
                processorPaymentReference: "pi_synthetic",
              }),
            ),
          );
          const queries = fetchMock.mock.calls.map(([url]) => new URL(String(url)));
          expect(queries.map(({ pathname }) => pathname)).toEqual(["/v1/events", "/v1/events"]);
          expect(queries[0]!.searchParams.getAll("types[]")).toEqual([
            "charge.dispute.created",
            "charge.dispute.updated",
            "charge.dispute.closed",
          ]);
          expect(queries[0]!.searchParams.get("created[gte]")).toBe(String(range.from.getTime() / 1000));
          expect(queries[0]!.searchParams.get("created[lte]")).toBe(String(range.until.getTime() / 1000));
          expect(queries.map(({ searchParams }) => searchParams.get("starting_after"))).toEqual([null, "evt_3"]);
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it("stops after five pages and says that the list is not complete", async () => {
        const { gateway, fetchMock } = gatewayAnswering(
          ...[9, 8, 7, 6, 5, 4].map((n) =>
            Response.json({ has_more: true, data: [reported(`evt_${n}`, "updated", "under_review", n)] }),
          ),
        );
        try {
          const listed = await gateway.listDisputeReports!(range);
          expect(listed?.complete).toBe(false);
          expect(listed?.reports.map(({ eventId }) => eventId)).toEqual(["evt_5", "evt_6", "evt_7", "evt_8", "evt_9"]);
          expect(fetchMock).toHaveBeenCalledTimes(5);
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it.each([
        ["no list", { has_more: false }],
        ["no word on more pages", { data: [] }],
        ["a page that does not advance", { has_more: true, data: [] }],
      ])("says it cannot tell when the processor returns %s", async (_case, body) => {
        const { gateway } = gatewayAnswering(Response.json(body));
        try {
          await expect(gateway.listDisputeReports!(range)).resolves.toBeNull();
        } finally {
          vi.unstubAllGlobals();
        }
      });
    });

    it("lists the disputes of a payment as the webhook would report each one", async () => {
      const disputes = [
        dispute("dp_open", "needs_response"),
        dispute("dp_inquiry", "warning_needs_response", { balance_transactions: [] }),
        dispute("dp_won", "won"),
        dispute("dp_dropped", "warning_closed", { balance_transactions: [] }),
        dispute("dp_lost", "lost"),
        dispute("dp_prevented", "prevented"),
      ];
      const { gateway, fetchMock } = gatewayAnswering(Response.json({ has_more: false, data: disputes }));
      try {
        const listed = await gateway.retrievePaymentDisputes!({ processorPaymentReference: "pi_synthetic" });
        expect(listed).toEqual(
          (
            [
              ["dp_open", "updated", "15.00"],
              ["dp_inquiry", "updated", "0.00"],
              ["dp_won", "won", "15.00"],
              ["dp_dropped", "won", "0.00"],
              ["dp_lost", "lost", "15.00"],
              ["dp_prevented", "lost", "15.00"],
            ] as const
          ).map(([providerDisputeId, lifecycleState, feeAmount]) => ({
            providerDisputeId,
            amount: "10.61",
            currencyCode: "usd",
            feeAmount,
            lifecycleState,
          })),
        );
        expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
          "https://stripe.test/v1/disputes?payment_intent=pi_synthetic&limit=100",
        ]);
        expect(fetchMock.mock.calls[0]![1]?.method).toBe("GET");
        for (const [index, object] of disputes.entries()) {
          const timestamp = Math.floor(Date.now() / 1000);
          const open = ["needs_response", "warning_needs_response"].includes(object.status);
          const rawBody = JSON.stringify({
            id: `evt_${object.id}`,
            type: open ? "charge.dispute.updated" : "charge.dispute.closed",
            created: timestamp,
            data: { object },
          });
          const { providerDisputeId, amount, currencyCode, feeAmount, lifecycleState } = listed![index]!;
          await expect(
            webhookGateway().parseWebhook({ rawBody, signatureHeader: signature(rawBody, "whsec_test", timestamp) }),
          ).resolves.toMatchObject({
            providerObjectReference: providerDisputeId,
            amount,
            currencyCode,
            disputeFeeAmount: feeAmount,
            disputeFundsWithdrawn: object.balance_transactions.length > 0,
            disputeLifecycleState: lifecycleState,
          });
        }
      } finally {
        vi.unstubAllGlobals();
      }
    });
    it.each([
      ["nothing was", [], false],
      ["only a fee was", [{ amount: 0, fee: 1500, currency: "usd" }], false],
      ["the money was", [{ amount: -1061, fee: 1500, currency: "usd" }], true],
      ["the money was, and came back", [{ amount: -1061 }, { amount: 1061 }], true],
      ["something without an amount was", [{ fee: 1500, currency: "usd" }], true],
      ["it does not say what was", null, undefined],
    ])("reports of a dispute that %s withdrawn", async (_case, balanceTransactions, withdrawn) => {
      const timestamp = Math.floor(Date.now() / 1000);
      const rawBody = JSON.stringify({
        id: "evt_withdrawal",
        type: "charge.dispute.updated",
        created: timestamp,
        data: { object: dispute("dp_withdrawal", "needs_response", { balance_transactions: balanceTransactions }) },
      });
      const report = await webhookGateway().parseWebhook({
        rawBody,
        signatureHeader: signature(rawBody, "whsec_test", timestamp),
      });
      expect(report?.disputeFundsWithdrawn).toBe(withdrawn);
    });
    it("does not guess where a dispute stands whose status it does not know", async () => {
      const { gateway } = gatewayAnswering(
        Response.json({
          has_more: false,
          data: [dispute("dp_review", "under_review"), dispute("dp_new", "synthetic_new_status")],
        }),
      );
      try {
        const listed = await gateway.retrievePaymentDisputes!({ processorPaymentReference: "pi_synthetic" });
        expect(listed?.map(({ lifecycleState }) => lifecycleState)).toEqual(["updated", null]);
      } finally {
        vi.unstubAllGlobals();
      }
    });
    it("leaves out of a listed dispute what the processor did not say", async () => {
      const { gateway } = gatewayAnswering(
        Response.json({
          has_more: false,
          data: [dispute("dp_bare", "lost", { amount: null, currency: "eur", balance_transactions: null })],
        }),
      );
      try {
        await expect(gateway.retrievePaymentDisputes!({ processorPaymentReference: "pi_synthetic" })).resolves.toEqual([
          {
            providerDisputeId: "dp_bare",
            amount: null,
            currencyCode: null,
            feeAmount: null,
            lifecycleState: "lost",
          },
        ]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it.each([
      ["a list it cannot read", { has_more: false }],
      ["more disputes than one list holds", { has_more: true, data: [dispute("dp_first", "lost")] }],
      ["a dispute without an id", { has_more: false, data: [{ status: "lost" }] }],
      ["a dispute without a status", { has_more: false, data: [{ id: "dp_bad" }] }],
      [
        "a dispute of another payment",
        { has_more: false, data: [dispute("dp_other", "lost", { payment_intent: "pi_other" })] },
      ],
    ])("does not say which disputes a payment has for %s", async (_case, body) => {
      const { gateway } = gatewayAnswering(Response.json(body));
      try {
        await expect(
          gateway.retrievePaymentDisputes!({ processorPaymentReference: "pi_synthetic" }),
        ).resolves.toBeNull();
      } finally {
        vi.unstubAllGlobals();
      }
    });
    const refundEvent = (type: string, status: string, patch: Record<string, unknown> = {}) => {
      const timestamp = Math.floor(Date.now() / 1000);
      const rawBody = JSON.stringify({
        id: "evt_synthetic",
        type,
        created: timestamp,
        data: {
          object: {
            ...refund("re_synthetic", 400, status, { ...own, order_ids: "ord_synthetic" }),
            ...patch,
          },
        },
      });
      return { rawBody, signatureHeader: signature(rawBody, "whsec_test", timestamp) };
    };
    const webhookGateway = () =>
      createStripePaymentProcessorGateway({
        secretKey: "sk_test",
        publishableKey: "pk_test",
        webhookSecret: "whsec_test",
        apiBaseUrl: "https://stripe.test",
        webhookToleranceSeconds: 1_000,
      });

    it.each([
      ["refund.updated", "failed", "insufficient_funds"],
      ["refund.failed", "failed", "lost_or_stolen_card"],
      ["refund.updated", "canceled", "merchant_request"],
    ])(
      "reports a refund of an order payment that ended as %s %s, with its own ids and the processor's reason",
      async (type, status, reason) => {
        const event = await webhookGateway().parseWebhook(refundEvent(type, status, { failure_reason: reason }));

        expect(event).toMatchObject({
          eventId: "evt_synthetic",
          kind: "payment-refunded",
          processorPaymentReference: "pi_synthetic",
          processorRefundReference: "re_synthetic",
          refundId: "rfd_synthetic",
          internalPaymentId: "pay_synthetic",
          amount: "4.00",
          processorStatus: status,
          failureCode: reason,
          failureMessage: null,
        });
      },
    );

    it("carries no reason for a refund that has not failed, or a reason that is not a plain code", async () => {
      await expect(
        webhookGateway().parseWebhook(refundEvent("refund.updated", "succeeded", { failure_reason: "declined" })),
      ).resolves.toMatchObject({ processorStatus: "succeeded", failureCode: null });
      await expect(
        webhookGateway().parseWebhook(refundEvent("refund.failed", "failed", { failure_reason: "Card was closed." })),
      ).resolves.toMatchObject({ processorStatus: "failed", failureCode: null });
      await expect(webhookGateway().parseWebhook(refundEvent("refund.failed", "failed"))).resolves.toMatchObject({
        processorStatus: "failed",
        failureCode: null,
      });
    });
  });

  it.each([
    [
      "setup",
      {
        kind: "saved-payment-setup-failed",
        processorSetupReference: "cs_expired",
        internalPaymentId: null,
        processorStatus: "expired",
        failureMessage: "Payment method setup expired before confirmation.",
        savedPaymentConsentId: "consent_expired",
        savedPaymentMethod: null,
      },
    ],
    [
      "payment",
      {
        kind: "payment-cancelled",
        internalPaymentId: "pay_expired",
        processorStatus: "unpaid",
        failureMessage: "Payment session expired before confirmation.",
      },
    ],
  ])("reports an expired Checkout Session in %s mode as what it was for", async (mode, expected) => {
    const now = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_expired",
      type: "checkout.session.expired",
      created: now,
      data: {
        object: {
          id: "cs_expired",
          mode,
          status: "expired",
          payment_status: mode === "setup" ? "no_payment_required" : "unpaid",
          metadata: mode === "setup" ? { saved_payment_consent_id: "consent_expired" } : { payment_id: "pay_expired" },
        },
      },
    });
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
    });

    await expect(
      gateway.parseWebhook({ rawBody, signatureHeader: signature(rawBody, "whsec_test", now) }),
    ).resolves.toMatchObject({
      eventId: "evt_expired",
      processorPaymentKind: "checkout-session",
      processorPaymentReference: "cs_expired",
      ...expected,
    });
  });

  it("captures synchronous paid Checkout Session completion webhooks", async () => {
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      webhookToleranceSeconds: 1_000,
    });
    const now = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_checkout_paid",
      type: "checkout.session.completed",
      created: now,
      data: {
        object: {
          id: "cs_paid",
          mode: "payment",
          status: "complete",
          payment_status: "paid",
          amount_total: 2605,
          currency: "usd",
          metadata: { payment_id: "pay_123" },
        },
      },
    });

    await expect(
      gateway.parseWebhook({
        rawBody,
        signatureHeader: signature(rawBody, "whsec_test", now),
      }),
    ).resolves.toMatchObject({
      eventId: "evt_checkout_paid",
      kind: "payment-captured",
      processorPaymentKind: "checkout-session",
      processorPaymentReference: "cs_paid",
      internalPaymentId: "pay_123",
      processorStatus: "paid",
      amount: "26.05",
      currencyCode: "usd",
    });
  });

  it("records unpaid Checkout Session completion webhooks as authorization without capture", async () => {
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      webhookToleranceSeconds: 1_000,
    });
    const now = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_checkout_unpaid",
      type: "checkout.session.completed",
      created: now,
      data: {
        object: {
          id: "cs_unpaid",
          mode: "payment",
          status: "complete",
          payment_status: "unpaid",
          metadata: { payment_id: "pay_ach" },
        },
      },
    });

    await expect(
      gateway.parseWebhook({
        rawBody,
        signatureHeader: signature(rawBody, "whsec_test", now),
      }),
    ).resolves.toMatchObject({
      eventId: "evt_checkout_unpaid",
      kind: "payment-authorized",
      processorPaymentKind: "checkout-session",
      processorPaymentReference: "cs_unpaid",
      internalPaymentId: "pay_ach",
      processorStatus: "unpaid",
    });
  });

  it("captures delayed Checkout Session payments only after async success", async () => {
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      webhookToleranceSeconds: 1_000,
    });
    const now = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_checkout_async_succeeded",
      type: "checkout.session.async_payment_succeeded",
      created: now,
      data: {
        object: {
          id: "cs_ach",
          mode: "payment",
          status: "complete",
          payment_status: "paid",
          metadata: { payment_id: "pay_ach" },
        },
      },
    });

    await expect(
      gateway.parseWebhook({
        rawBody,
        signatureHeader: signature(rawBody, "whsec_test", now),
      }),
    ).resolves.toMatchObject({
      eventId: "evt_checkout_async_succeeded",
      kind: "payment-captured",
      processorPaymentKind: "checkout-session",
      processorPaymentReference: "cs_ach",
      internalPaymentId: "pay_ach",
      processorStatus: "paid",
    });
  });

  it("parses signed Stripe checkout failure webhooks into provider-neutral events", async () => {
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      webhookToleranceSeconds: 1_000,
    });
    const now = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_123",
      type: "checkout.session.async_payment_failed",
      created: now,
      data: {
        object: {
          id: "cs_123",
          status: "open",
          payment_status: "unpaid",
          last_payment_error: {
            code: "card_declined",
            message: "The card was declined.",
          },
        },
      },
    });

    await expect(
      gateway.parseWebhook({
        rawBody,
        signatureHeader: signature(rawBody, "whsec_test", now),
      }),
    ).resolves.toMatchObject({
      eventId: "evt_123",
      kind: "payment-failed",
      processorPaymentReference: "cs_123",
      failureCode: "card_declined",
    });
  });

  it("ignores aggregate charge refunds and correlates refund and dispute webhooks through PaymentIntent references", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "ch_123",
            payment_intent: "pi_123",
            amount_refunded: 400,
            metadata: { payment_id: "pay_123" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
      webhookToleranceSeconds: 1_000,
    });
    const now = Math.floor(Date.now() / 1000);
    const chargeRefundBody = JSON.stringify({
      id: "evt_charge_refund",
      type: "charge.refunded",
      created: now,
      data: {
        object: {
          id: "ch_123",
          status: "succeeded",
          payment_intent: "pi_123",
          amount_refunded: 400,
          currency: "usd",
          metadata: { payment_id: "pay_123" },
        },
      },
    });
    const refundBody = JSON.stringify({
      id: "evt_refund",
      type: "refund.updated",
      created: now,
      data: {
        object: {
          id: "re_123",
          status: "succeeded",
          payment_intent: "pi_123",
          charge: "ch_123",
          amount: 400,
          currency: "usd",
          metadata: {
            payment_id: "pay_123",
            refund_id: "rfd_123",
            order_ids: "ord_1",
          },
        },
      },
    });
    const disputeBody = JSON.stringify({
      id: "evt_dispute",
      type: "charge.dispute.created",
      created: now,
      data: {
        object: {
          id: "dp_123",
          status: "needs_response",
          reason: "fraudulent",
          evidence_details: { due_by: 1_785_801_600 },
          charge: "ch_123",
          payment_intent: "pi_123",
          metadata: { payment_id: "pay_123" },
        },
      },
    });

    await expect(
      gateway.parseWebhook({
        rawBody: chargeRefundBody,
        signatureHeader: signature(chargeRefundBody, "whsec_test", now),
      }),
    ).rejects.toThrow("Stripe webhook event type is not supported.");
    await expect(
      gateway.parseWebhook({
        rawBody: refundBody,
        signatureHeader: signature(refundBody, "whsec_test", now),
      }),
    ).resolves.toMatchObject({
      eventId: "evt_refund",
      kind: "payment-refunded",
      processorPaymentReference: "pi_123",
      providerObjectReference: "re_123",
      processorRefundReference: "re_123",
      refundId: "rfd_123",
      orderIds: ["ord_1"],
      internalPaymentId: "pay_123",
      amount: "4.00",
      refundedAmount: "4.00",
    });
    await expect(
      gateway.parseWebhook({
        rawBody: disputeBody,
        signatureHeader: signature(disputeBody, "whsec_test", now),
      }),
    ).resolves.toMatchObject({
      eventId: "evt_dispute",
      kind: "payment-disputed",
      processorPaymentReference: "pi_123",
      providerObjectReference: "dp_123",
      internalPaymentId: "pay_123",
      failureCode: "charge.dispute.created",
      failureMessage: "needs_response",
      providerChargeReference: "ch_123",
      disputeLifecycleState: "created",
      disputeStatus: "needs_response",
      disputeReason: "fraudulent",
      disputeEvidenceDueAt: "2026-08-04T00:00:00.000Z",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://stripe.test/v1/charges/ch_123",
      expect.objectContaining({ method: "GET" }),
    );
    vi.unstubAllGlobals();
  });

  it("does not default charge refund webhooks into payment refund facts", async () => {
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      webhookToleranceSeconds: 1_000,
    });
    const now = Math.floor(Date.now() / 1000);
    const refundBody = JSON.stringify({
      id: "evt_refund_missing_amount",
      type: "charge.refunded",
      created: now,
      data: {
        object: {
          id: "ch_123",
          status: "succeeded",
          payment_intent: "pi_123",
          amount: 1000,
          currency: "usd",
          metadata: { payment_id: "pay_123" },
        },
      },
    });

    await expect(
      gateway.parseWebhook({
        rawBody: refundBody,
        signatureHeader: signature(refundBody, "whsec_test", now),
      }),
    ).rejects.toThrow("Stripe webhook event type is not supported.");
  });

  it("maps early fraud warnings through charge enrichment", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        id: "ch_123",
        payment_intent: "pi_123",
        disputed: false,
        metadata: { payment_id: "pay_123" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
      webhookToleranceSeconds: 1_000,
    });
    const now = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_efw",
      type: "radar.early_fraud_warning.created",
      created: "2026-07-06T12:00:00.000Z",
      data: {
        object: {
          id: "issfr_123",
          charge: "ch_123",
          fraud_type: "card_never_received",
        },
      },
    });

    await expect(
      gateway.parseWebhook({
        rawBody,
        signatureHeader: signature(rawBody, "whsec_test", now),
      }),
    ).resolves.toMatchObject({
      eventId: "evt_efw",
      kind: "payment-early-fraud-warning",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: "pi_123",
      providerObjectReference: "issfr_123",
      providerChargeReference: "ch_123",
      internalPaymentId: "pay_123",
      chargeDisputed: false,
      fraudType: "card_never_received",
      occurredAt: "2026-07-06T12:00:00.000Z",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://stripe.test/v1/charges/ch_123",
      expect.objectContaining({ method: "GET" }),
    );
    vi.unstubAllGlobals();
  });

  it("maps Radar review closed approvals with RFC3339 event timestamps", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        id: "ch_123",
        payment_intent: "pi_123",
        disputed: false,
        metadata: { payment_id: "pay_123" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
      webhookToleranceSeconds: 1_000,
    });
    const now = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_review_closed",
      type: "review.closed",
      created: "2026-07-06T12:05:00.000Z",
      data: {
        object: {
          id: "prv_123",
          charge: "ch_123",
          reason: "rule",
          status: "closed",
          closed_reason: "approved",
        },
      },
    });

    await expect(
      gateway.parseWebhook({
        rawBody,
        signatureHeader: signature(rawBody, "whsec_test", now),
      }),
    ).resolves.toMatchObject({
      eventId: "evt_review_closed",
      kind: "payment-fraud-review-closed",
      processorPaymentReference: "pi_123",
      providerObjectReference: "prv_123",
      providerChargeReference: "ch_123",
      internalPaymentId: "pay_123",
      fraudReviewReason: "rule",
      fraudReviewOutcome: "approved",
      occurredAt: "2026-07-06T12:05:00.000Z",
    });
    vi.unstubAllGlobals();
  });

  it("maps PaymentIntent 3DS liability shift outcomes through charge enrichment", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        id: "ch_3ds",
        payment_intent: "pi_3ds",
        metadata: { payment_id: "pay_3ds", three_d_secure_requested: "any" },
        outcome: { risk_level: "normal" },
        payment_method_details: {
          card: {
            three_d_secure: { result: "authenticated" },
          },
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
      webhookToleranceSeconds: 1_000,
    });
    const now = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_pi_3ds",
      type: "payment_intent.succeeded",
      created: now,
      data: {
        object: {
          id: "pi_3ds",
          status: "succeeded",
          amount: 2605,
          amount_received: 2600,
          currency: "cad",
          latest_charge: "ch_3ds",
          metadata: { payment_id: "pay_3ds", three_d_secure_requested: "any" },
        },
      },
    });

    await expect(
      gateway.parseWebhook({
        rawBody,
        signatureHeader: signature(rawBody, "whsec_test", now),
      }),
    ).resolves.toMatchObject({
      eventId: "evt_pi_3ds",
      kind: "payment-captured",
      processorPaymentReference: "pi_3ds",
      amount: "26.00",
      currencyCode: null,
      liabilityShiftOutcome: {
        threeDSecureRequested: "any",
        status: "shifted",
        authenticationResult: "authenticated",
        radarRiskLevel: "normal",
      },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://stripe.test/v1/charges/ch_3ds",
      expect.objectContaining({ method: "GET" }),
    );
    vi.unstubAllGlobals();
  });

  it("maps failed 3DS authentication from PaymentIntent failures", async () => {
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      webhookToleranceSeconds: 1_000,
    });
    const now = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_pi_3ds_failed",
      type: "payment_intent.payment_failed",
      created: now,
      data: {
        object: {
          id: "pi_3ds_failed",
          status: "requires_payment_method",
          metadata: { payment_id: "pay_3ds_failed", three_d_secure_requested: "any" },
          outcome: { risk_level: "elevated" },
          last_payment_error: {
            code: "authentication_required",
            message: "3DS authentication failed.",
          },
        },
      },
    });

    await expect(
      gateway.parseWebhook({
        rawBody,
        signatureHeader: signature(rawBody, "whsec_test", now),
      }),
    ).resolves.toMatchObject({
      eventId: "evt_pi_3ds_failed",
      kind: "payment-failed",
      processorPaymentReference: "pi_3ds_failed",
      liabilityShiftOutcome: {
        threeDSecureRequested: "any",
        status: "authentication-failed",
        authenticationResult: "failed",
        radarRiskLevel: "elevated",
      },
    });
  });

  it("maps Stripe Shared Payment Token lifecycle webhooks to acknowledged inbox events", async () => {
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      webhookToleranceSeconds: 1_000,
    });
    const now = Math.floor(Date.now() / 1000);
    const usedBody = JSON.stringify({
      id: "evt_spt_used",
      type: "shared_payment.granted_token.used",
      created: now,
      data: {
        object: {
          id: "spt_123",
          status: "used",
          payment_intent: "pi_agentic",
          metadata: { payment_id: "pay_agentic" },
        },
      },
    });
    const deactivatedBody = JSON.stringify({
      id: "evt_spt_deactivated",
      type: "shared_payment.granted_token.deactivated",
      created: now,
      data: {
        object: {
          id: "spt_123",
          status: "deactivated",
        },
      },
    });

    await expect(
      gateway.parseWebhook({
        rawBody: usedBody,
        signatureHeader: signature(usedBody, "whsec_test", now),
      }),
    ).resolves.toMatchObject({
      eventId: "evt_spt_used",
      kind: "shared-payment-token-used",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: "pi_agentic",
      providerObjectReference: "spt_123",
      internalPaymentId: "pay_agentic",
      processorStatus: "used",
    });
    await expect(
      gateway.parseWebhook({
        rawBody: deactivatedBody,
        signatureHeader: signature(deactivatedBody, "whsec_test", now),
      }),
    ).resolves.toMatchObject({
      eventId: "evt_spt_deactivated",
      kind: "shared-payment-token-deactivated",
      processorPaymentReference: "spt_123",
      providerObjectReference: "spt_123",
      processorStatus: "deactivated",
    });
  });

  it("verifies every v1 signature and accepts configured previous secrets during rotation", async () => {
    const now = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_rotated",
      type: "payment_intent.succeeded",
      created: now,
      data: { object: { id: "pi_rotated", status: "canceled", metadata: { payment_id: "pay_rotated" } } },
    });
    const currentDigest = signature(rawBody, "whsec_current", now).split("v1=")[1];
    const previousDigest = signature(rawBody, "whsec_previous", now).split("v1=")[1];
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_current",
      previousWebhookSecrets: ["whsec_previous"],
    });

    await expect(
      gateway.parseWebhook({
        rawBody,
        signatureHeader: `t=${now},v1=${"0".repeat(64)},v1=${previousDigest},v1=${currentDigest}`,
      }),
    ).resolves.toMatchObject({ eventId: "evt_rotated" });
  });

  it("rejects webhook signatures created with a different secret", async () => {
    const now = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({ id: "evt_wrong_secret", type: "payment_intent.succeeded", data: {} });
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_current",
    });

    await expect(
      gateway.parseWebhook({ rawBody, signatureHeader: signature(rawBody, "whsec_different", now) }),
    ).rejects.toThrow("Stripe webhook signature verification failed.");
  });

  it("rejects malformed webhook signature headers", async () => {
    const now = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({ id: "evt_malformed_signature", type: "payment_intent.succeeded", data: {} });
    const validSignature = signature(rawBody, "whsec_test", now);
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
    });

    await expect(
      gateway.parseWebhook({ rawBody, signatureHeader: validSignature.replace(/^t=[^,]+,/, "") }),
    ).rejects.toThrow("Stripe webhook signature is malformed.");
  });

  it("rejects webhook signatures outside the configured timestamp tolerance", async () => {
    const now = Math.floor(Date.now() / 1000);
    const staleTimestamp = now - 301;
    const rawBody = JSON.stringify({ id: "evt_stale_signature", type: "payment_intent.succeeded", data: {} });
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      webhookToleranceSeconds: 300,
    });

    await expect(
      gateway.parseWebhook({ rawBody, signatureHeader: signature(rawBody, "whsec_test", staleTimestamp) }),
    ).rejects.toThrow("Stripe webhook signature timestamp is outside tolerance.");
  });

  it("maps direct PaymentIntent cancellations and supports outbound PaymentIntent cancellation", async () => {
    const now = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_pi_cancelled",
      type: "payment_intent.canceled",
      created: now,
      data: {
        object: {
          id: "pi_cancelled",
          status: "canceled",
          amount: 2605,
          currency: "usd",
          metadata: { payment_id: "pay_cancelled" },
        },
      },
    });
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ id: "pi_cancelled", status: "canceled", metadata: { payment_id: "pay_cancelled" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      gateway.parseWebhook({ rawBody, signatureHeader: signature(rawBody, "whsec_test", now) }),
    ).resolves.toMatchObject({
      eventId: "evt_pi_cancelled",
      kind: "payment-cancelled",
      processorPaymentKind: "payment-intent",
      processorPaymentReference: "pi_cancelled",
      internalPaymentId: "pay_cancelled",
      amount: "26.05",
      currencyCode: "usd",
    });
    await expect(gateway.cancelPayment("pi_cancelled", { kind: "ungoverned" })).resolves.toMatchObject({
      processorPaymentReference: "pi_cancelled",
      processorStatus: "canceled",
      outcome: "cancelled",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://stripe.test/v1/payment_intents/pi_cancelled/cancel",
      expect.objectContaining({ method: "POST" }),
    );
    await expect(gateway.cancelPayment("cs_session", { kind: "ungoverned" })).rejects.toThrow(
      "Only direct payment intents can be cancelled",
    );
    vi.unstubAllGlobals();
  });

  describe("closing a payment", () => {
    const intent = (status: string, error?: string) => ({
      id: "pi_deadline",
      object: "payment_intent",
      status,
      metadata: { payment_id: "pay_deadline" },
      ...(error ? { last_payment_error: { code: error, message: "Declined" } } : {}),
    });
    const session = (status: string, paymentIntent: string | null = null) => ({
      id: "cs_deadline",
      object: "checkout.session",
      status,
      payment_status: "unpaid",
      payment_intent: paymentIntent,
      metadata: { payment_id: "pay_deadline" },
    });

    type Processor = { intent?: ReturnType<typeof intent>; session?: ReturnType<typeof session> };

    /** Answers reads with the processor's present state; a write moves it to `written` or is refused. */
    function processor(state: Processor, written: Processor | null, refuse = false) {
      const writes: string[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          if (init?.method === "POST") {
            writes.push(new URL(url).pathname);
            state = written ?? state;
            if (refuse) return stripeResponse({ error: { type: "invalid_request_error" } }, 400);
          }
          return stripeResponse(url.includes("/checkout/sessions/") ? state.session : state.intent);
        }),
      );
      return writes;
    }

    afterEach(() => vi.unstubAllGlobals());

    const cancelIntent = "/v1/payment_intents/pi_deadline/cancel";
    const expireSession = "/v1/checkout/sessions/cs_deadline/expire";

    it.each([
      ["requires_payment_method", undefined],
      ["requires_payment_method", "card_declined"],
      ["requires_confirmation", undefined],
      ["requires_action", undefined],
    ])("cancels an intent that waits on the buyer (%s, last error %s)", async (status, error) => {
      const writes = processor({ intent: intent(status, error) }, { intent: intent("canceled") });
      await expect(stripeGateway().closePayment("pi_deadline")).resolves.toMatchObject({
        closed: true,
        result: { processorPaymentReference: "pi_deadline", outcome: "cancelled", internalPaymentId: "pay_deadline" },
      });
      expect(writes).toEqual([cancelIntent]);
    });

    it.each([
      ["processing", "pending"],
      ["requires_capture", "authorized"],
      ["succeeded", "captured"],
    ])("leaves an intent that is %s alone", async (status, outcome) => {
      const writes = processor({ intent: intent(status) }, null);
      await expect(stripeGateway().closePayment("pi_deadline")).resolves.toMatchObject({
        closed: false,
        result: { outcome },
      });
      expect(writes).toEqual([]);
    });

    it.each([
      ["processing", false, "pending"],
      ["succeeded", false, "captured"],
      ["canceled", true, "cancelled"],
    ])("reports what the processor holds after a refused cancel (%s)", async (status, closed, outcome) => {
      const writes = processor({ intent: intent("requires_action") }, { intent: intent(status) }, true);
      await expect(stripeGateway().closePayment("pi_deadline")).resolves.toMatchObject({ closed, result: { outcome } });
      expect(writes).toEqual([cancelIntent]);
    });

    it("expires an open session", async () => {
      const writes = processor(
        { session: session("open", "pi_deadline"), intent: intent("requires_payment_method", "card_declined") },
        { session: session("expired", "pi_deadline"), intent: intent("canceled") },
      );
      await expect(stripeGateway().closePayment("cs_deadline")).resolves.toMatchObject({
        closed: true,
        result: {
          processorPaymentKind: "checkout-session",
          processorPaymentReference: "cs_deadline",
          outcome: "cancelled",
        },
      });
      expect(writes).toEqual([expireSession]);
    });

    it.each([
      ["expired", null, true, "cancelled"],
      ["expired", "processing", false, "cancelled"],
      ["complete", "processing", false, "authorized"],
      ["complete", "requires_action", false, "authorized"],
      ["complete", "canceled", true, "cancelled"],
      ["complete", "requires_payment_method", true, "failed"],
    ])("only reads an ended session (%s, intent %s)", async (status, intentStatus, closed, outcome) => {
      const writes = processor(
        {
          session: session(status, intentStatus && "pi_deadline"),
          intent: intent(intentStatus ?? "", outcome === "failed" ? "bank_account_unverified" : undefined),
        },
        null,
      );
      await expect(stripeGateway().closePayment("cs_deadline")).resolves.toMatchObject({ closed, result: { outcome } });
      expect(writes).toEqual([]);
    });

    it("changes nothing at the processor while an evidence window is open", async () => {
      for (const [reference, state] of [
        ["pi_deadline", { intent: intent("requires_action") }],
        ["cs_deadline", { session: session("open") }],
      ] as const) {
        const writes = processor(state, null);
        const gateway = stripeGateway("https://stripe.test", async () => ({
          windowId: "a".repeat(32),
          expiresAt: "2099-01-01T00:00:00Z",
        }));
        await expect(gateway.closePayment(reference)).resolves.toMatchObject({ closed: false });
        expect(writes).toEqual([]);
      }
    });

    it("answers for no other object than the one it was asked about", async () => {
      const writes = processor({ intent: { ...intent("requires_action"), id: "pi_other" } }, null);
      await expect(stripeGateway().closePayment("pi_deadline")).resolves.toBeNull();
      expect(writes).toEqual([]);
    });
  });

  it("rejects tampered webhook payloads even when the original payload was signed", async () => {
    const now = Math.floor(Date.now() / 1000);
    const originalBody = JSON.stringify({ id: "evt_original", type: "payment_intent.succeeded", data: {} });
    const gateway = createStripePaymentProcessorGateway({
      secretKey: "sk_test",
      publishableKey: "pk_test",
      webhookSecret: "whsec_test",
    });

    await expect(
      gateway.parseWebhook({
        rawBody: `${originalBody} `,
        signatureHeader: signature(originalBody, "whsec_test", now),
      }),
    ).rejects.toThrow("Stripe webhook signature verification failed.");
  });

  describe("payment amount validation", () => {
    function gatewayForAmountValidation() {
      const fetchMock = vi.fn(async () =>
        Response.json({ id: "cs_amount", object: "checkout.session", status: "open", payment_status: "unpaid" }),
      );
      vi.stubGlobal("fetch", fetchMock);
      return {
        fetchMock,
        gateway: createStripePaymentProcessorGateway({
          secretKey: "sk_test",
          publishableKey: "pk_test",
          webhookSecret: "whsec_test",
          apiBaseUrl: "https://stripe.test",
        }),
      };
    }

    function paymentSessionInput(amount: string) {
      return {
        paymentId: "pay_amount" as never,
        buyerAccountId: "acc_buyer" as never,
        orderIds: ["ord_amount" as never],
        amount,
        currencyCode: "usd",
        paymentMethodCategory: "card",
        description: "Amount validation test payment",
        providerCustomerReference: "cus_amount",
        returnUrl: "https://marketplace.test/account/payments/pay_amount",
      } as const;
    }

    it("rejects a zero payment amount", async () => {
      const { gateway } = gatewayForAmountValidation();
      await expect(gateway.createPaymentSession(paymentSessionInput("0.00"))).rejects.toThrow(
        "Payment amount must be greater than zero.",
      );
      vi.unstubAllGlobals();
    });

    it("rejects a negative payment amount", async () => {
      const { gateway } = gatewayForAmountValidation();
      await expect(gateway.createPaymentSession(paymentSessionInput("-5.00"))).rejects.toThrow(
        "Payment amount must be a valid decimal.",
      );
      vi.unstubAllGlobals();
    });

    it("rejects a payment amount with more than two decimal places", async () => {
      const { gateway } = gatewayForAmountValidation();
      await expect(gateway.createPaymentSession(paymentSessionInput("12.999"))).rejects.toThrow(
        "Payment amount must be a valid decimal.",
      );
      vi.unstubAllGlobals();
    });

    it("rejects a malformed payment amount", async () => {
      const { gateway } = gatewayForAmountValidation();
      await expect(gateway.createPaymentSession(paymentSessionInput("abc"))).rejects.toThrow(
        "Payment amount must be a valid decimal.",
      );
      vi.unstubAllGlobals();
    });

    it("rejects a payment amount above the canonical money bound", async () => {
      const { gateway } = gatewayForAmountValidation();
      await expect(gateway.createPaymentSession(paymentSessionInput("10000000000.00"))).rejects.toThrow(
        "Payment amount must be a valid decimal.",
      );
      vi.unstubAllGlobals();
    });

    it("normalizes a payment amount with a trailing single decimal digit to minor units", async () => {
      const { gateway, fetchMock } = gatewayForAmountValidation();
      await gateway.createPaymentSession(paymentSessionInput("12.3"));
      const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(formSnapshot(init.body)).toMatchObject({ "line_items[0][price_data][unit_amount]": "1230" });
      vi.unstubAllGlobals();
    });

    it("rejects a zero refund amount", async () => {
      const fetchMock = vi.fn(async () => Response.json({ id: "re_amount", status: "succeeded" }));
      vi.stubGlobal("fetch", fetchMock);
      const gateway = createStripePaymentProcessorGateway({
        secretKey: "sk_test",
        publishableKey: "pk_test",
        webhookSecret: "whsec_test",
        apiBaseUrl: "https://stripe.test",
      });

      await expect(
        gateway.createRefund({
          refundId: "rfd_amount",
          paymentId: "pay_amount" as never,
          processorPaymentReference: "pi_amount",
          orderIds: ["ord_amount" as never],
          amount: "0.00",
          currencyCode: "usd",
          reason: "Zero amount refund",
        }),
      ).rejects.toThrow("Refund amount must be greater than zero.");
      vi.unstubAllGlobals();
    });
  });
});
