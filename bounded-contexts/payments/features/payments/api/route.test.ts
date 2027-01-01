import { t } from "@chase-sets/localization";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPaymentsApi } from "../../../api";
import type { PaymentsApiEnv } from "./route";
import { createAccountPaymentRoutes, createPaymentProcessorWebhookRoutes, preflightPaymentStart } from "./route";
import type { PaymentServices } from "./runtime";
import { PaymentDeclineLimitUnavailableError, PaymentsRateLimitExceededError } from "./runtime";
import { MarketplaceCheckoutFeePolicyUnavailableError } from "./marketplace-checkout-fee-policy";
import { PaymentsDomainError } from "../../../support/runtime-support/common";
import { ProviderAdapterError, ProviderTimeoutError, ProviderWebhookError } from "@chase-sets/http/provider-errors";
import { DeferredPaymentNotSent } from "@chase-sets/payment-processing";
import { DEPLOYMENT_ENVIRONMENTS } from "@chase-sets/platform-runtime/config-schema";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { PAYMENT_PROVIDER_DEPLOYMENT_ENVIRONMENTS, parsePaymentProviderModeResponse } from "./contracts";

const limiterChecks = vi.hoisted(() => [] as string[]);
vi.mock("@chase-sets/http/rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/http/rate-limit")>();
  const createConfiguredInMemoryRateLimiter: typeof actual.createConfiguredInMemoryRateLimiter = (...args) => {
    const limiter = actual.createConfiguredInMemoryRateLimiter(...args);
    return {
      ...limiter,
      check: (key) => {
        limiterChecks.push(args[0]);
        return limiter.check(key);
      },
    };
  };
  return { ...actual, createConfiguredInMemoryRateLimiter };
});

describe("payment-start preflight", () => {
  const actor: NonNullable<PaymentsApiEnv["Variables"]["actor"]> = {
    sessionId: "ses_preflight",
    tenantId: "tnt_identity",
    userId: "usr_preflight",
    accountId: "acc_preflight",
    membershipId: "mbr_preflight",
    roleKey: "owner",
    permissions: ["orders.manage"],
  };
  it("checks permission before account before IP, once per reached limiter", () => {
    const request = new Request("https://example.test/account/payments", {
      headers: { "x-forwarded-for": "203.0.113.211" },
    });
    limiterChecks.length = 0;
    expect(preflightPaymentStart({ get: () => null }, request).response?.status).toBe(401);
    expect(preflightPaymentStart({ get: () => ({ ...actor, permissions: [] }) }, request).response?.status).toBe(403);
    expect(limiterChecks).toEqual([]);
    for (let i = 0; i < 10; i++) {
      limiterChecks.length = 0;
      expect(preflightPaymentStart({ get: () => actor }, request)).toEqual({ actor, response: null });
      expect(limiterChecks).toEqual(["payments.payment.create.account", "payments.payment.create.ip"]);
    }
    limiterChecks.length = 0;
    expect(preflightPaymentStart({ get: () => actor }, request).response?.status).toBe(429);
    expect(limiterChecks).toEqual(["payments.payment.create.account"]);
  });

  it("retains configured account/IP overrides on the extracted seam", async () => {
    vi.stubEnv("CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_ACCOUNT_MAX", "1");
    vi.stubEnv("CHASE_SETS_RATE_LIMIT_PAYMENTS_PAYMENT_CREATE_IP_MAX", "2");
    try {
      vi.resetModules();
      const { preflightPaymentStart: configured } = await import("./route");
      const request = new Request("https://example.test/account/payments", {
        headers: { "x-forwarded-for": "203.0.113.212" },
      });
      expect(configured({ get: () => actor }, request).response).toBeNull();
      expect(await configured({ get: () => actor }, request).response?.json()).toMatchObject({
        error: { surface: "payments.payment.create.account" },
      });
      expect(configured({ get: () => ({ ...actor, accountId: "acc_preflight_second" }) }, request).response).toBeNull();
      expect(
        await configured({ get: () => ({ ...actor, accountId: "acc_preflight_third" }) }, request).response?.json(),
      ).toMatchObject({ error: { surface: "payments.payment.create.ip" } });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

const checkoutFeeQuote = {
  payment_method_category: "card" as const,
  external_basis_amount: "24.99",
  marketplace_checkout_fee_amount: "1.06",
  marketplace_checkout_fee_reduction_amount: "0.00",
  total_amount: "26.05",
  processor_amount: "26.05",
  policy_version: "marketplace-checkout-fee-v1",
  quote_fingerprint: "marketplace-checkout-fee-v1|card|24.99|0.00|24.99|1.06|26.05|26.05",
  quoted_at: "2026-04-01T00:00:00.000Z",
};

function buildAccountApp(
  options: Readonly<{
    actor: PaymentsApiEnv["Variables"]["actor"];
    services: PaymentServices;
  }>,
) {
  const app = new Hono<PaymentsApiEnv>();

  app.use("*", async (c, next) => {
    c.set("actor", options.actor);
    c.set(
      "context",
      options.actor
        ? {
            tenantId: "tnt_identity" as never,
            audit: {
              performedByUserId: options.actor.userId as never,
              forAccountId: options.actor.accountId as never,
            },
          }
        : null,
    );
    await next();
  });

  app.route("/account", createAccountPaymentRoutes(options.services));

  return app;
}

function createServices(): PaymentServices {
  return {
    commandHandler: vi.fn(async () => ({
      state: {} as never,
      version: 1,
      newEvents: [],
      storedEvents: [],
    })),
    recoverCheckoutPayment: vi.fn(async () => ({
      payment_id: "pay_recovered",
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
      currency_code: "usd",
      processor_name: "stripe",
      processor_payment_kind: "checkout-session",
      processor_payment_reference: "pi_recovered",
      processor_client_secret: "pi_recovered_secret",
      processor_redirect_url: null,
      processor_status: "requires_payment_method",
      status: "pending-confirmation",
      failure_code: null,
      failure_message: null,
      created_at: "2026-04-01T00:00:00.000Z",
      updated_at: "2026-04-01T00:00:00.000Z",
      captured_at: null,
      failed_at: null,
      cancelled_at: null,
      processor_publishable_key: "pk_test_123",
      provider_events: [],
    })),
    createAccountPayment: vi.fn(async () => ({
      payment_id: "pay_1",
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
      currency_code: "usd",
      processor_name: "stripe",
      processor_payment_kind: "checkout-session",
      processor_payment_reference: "pi_1",
      processor_client_secret: "pi_1_secret_1",
      processor_redirect_url: null,
      processor_status: "requires_payment_method",
      status: "pending-confirmation",
      failure_code: null,
      failure_message: null,
      created_at: "2026-04-01T00:00:00.000Z",
      updated_at: "2026-04-01T00:00:00.000Z",
      captured_at: null,
      failed_at: null,
      cancelled_at: null,
      processor_publishable_key: "pk_test_123",
      provider_events: [],
    })),
    listSavedCheckoutInstruments: vi.fn(async () => [
      {
        instrument_id: "sci_card_1",
        account_id: "acc_buyer",
        payment_method_category: "card",
        provider: "stripe",
        provider_customer_reference: "cus_buyer",
        provider_reference: "pm_1",
        display_label: "Visa ending in 4242",
        confirmation_experience: "trusted-payment-step",
        readiness: "ready",
        allow_redisplay: "always",
        consent_id: "consent_1",
        consent_text: "Save for future checkout.",
        removed_at: null,
        is_default: true,
        created_at: "2026-04-01T00:00:00.000Z",
        updated_at: "2026-04-01T00:00:00.000Z",
      },
    ]),
    ensureProviderCustomer: vi.fn(async () => ({
      account_id: "acc_buyer",
      provider: "stripe",
      provider_customer_reference: "cus_buyer",
      display_name: null,
      email: null,
      created_at: "2026-04-01T00:00:00.000Z",
      updated_at: "2026-04-01T00:00:00.000Z",
    })),
    createSavedCheckoutSetupSession: vi.fn(async () => ({
      setup_reference_id: "scs_1",
      account_id: "acc_buyer",
      provider: "stripe",
      provider_customer_reference: "cus_buyer",
      processor_setup_reference: "cs_setup_1",
      processor_client_secret: "cs_setup_1_secret",
      processor_redirect_url: "https://checkout.stripe.test/setup/cs_setup_1",
      processor_status: "open",
      consent_id: "consent_1",
      consent_text: "Save for future checkout.",
      created_at: "2026-04-01T00:00:00.000Z",
      updated_at: "2026-04-01T00:00:00.000Z",
      completed_at: null,
    })),
    reconcileSavedCheckoutSetupSession: vi.fn(async () => null),
    setSavedCheckoutInstrumentDefault: vi.fn(async () => null),
    removeSavedCheckoutInstrument: vi.fn(async () => null),
    reconcileSavedCheckoutInstruments: vi.fn(async () => ({ checked: 1, updated: 1, removed: 0 })),
    getAccountPayment: vi.fn(async () => null),
    getPaymentMoneyTimeline: vi.fn(async () => null),
    getMarketplaceCheckoutFeePolicy: vi.fn(async () => ({
      policy_version: "marketplace-checkout-fee-v1",
      effective_at: "2026-05-03T00:00:00.000Z",
      enabled_jurisdictions: ["US"],
      base: {
        percentage_bps: 290,
        fixed_amount: "0.30",
      },
      method_adjustments: [
        {
          payment_method_category: "card",
          percentage_bps_delta: 0,
          fixed_amount_delta: "0.00",
          resulting_percentage_bps: 290,
          resulting_fixed_amount: "0.30",
        },
      ],
      unsupported_methods_default: "no-positive-fee",
      quote_audit: {
        confirmation_required: true,
        stale_response_code: 409,
        stale_response_error: "fee_quote_stale",
        snapshot_fields: ["marketplace_checkout_fee_amount"],
      },
    })),
    getCheckoutStatus: vi.fn(async () => ({
      order_ids: ["ord_1"],
      currency_code: "usd",
      amount: "24.99",
      marketplace_checkout_fee: checkoutFeeQuote,
      payment_method_quotes: [checkoutFeeQuote],
      wallet_credit: {
        requested_amount: "0.00",
        applied_amount: "0.00",
        external_amount: "24.99",
      },
      can_start_payment: true,
      unavailable_reasons: [],
      unavailable_reason_details: [],
    })),
    listAccountOrderInputs: vi.fn(async () => [
      {
        order_id: "ord_1",
        buyer_account_id: "acc_buyer",
        buyer_email: "buyer@example.com",
        seller_account_id: "acc_seller",
        sales_tax_amount: "0.00",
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
        shipping_destination_snapshot: null,
        pending_payment_at: "2026-04-29T00:00:00.000Z",
        payment_deadline_at: "2026-04-30T00:00:00.000Z",
        payment_deadline_policy: "standard",
        listing_evidence: [],
      },
    ]),
    getCheckoutRecoveryOptions: vi.fn(async () => ({
      recovery_reference_id: "acc_buyer:ord_1:usd:0.00",
      can_recover: true,
      recommended_action: "start-payment",
      checkout_status: {
        order_ids: ["ord_1"],
        currency_code: "usd",
        amount: "24.99",
        marketplace_checkout_fee: checkoutFeeQuote,
        payment_method_quotes: [checkoutFeeQuote],
        wallet_credit: {
          requested_amount: "0.00",
          applied_amount: "0.00",
          external_amount: "24.99",
        },
        can_start_payment: true,
        unavailable_reasons: [],
        unavailable_reason_details: [],
      },
    })),
    listPaymentsNeedingReconciliation: vi.fn(async () => []),
    scanPaymentsNeedingReconciliation: vi.fn(async () => ({
      checked: 0,
      repaired: 0,
      attention: 0,
      payment_ids: [],
      provider_operations_checked: 0,
      provider_operations_resolved: 0,
      attention_items: [],
    })),
    processWebhook: vi.fn(async () => ({ received: true, ignored: false })),
    publicConfig: {
      processorName: "stripe",
      publishableKey: "pk_test_123",
      confirmationExperience: "processor-managed-form",
      dynamicPaymentMethods: true,
      sensitivePaymentDetailsHandledByProcessor: true,
    },
    projectors: [],
  } as unknown as PaymentServices;
}

describe("payments routes", () => {
  it("creates an account payment for the current account", async () => {
    const services = createServices();
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://payments.test/account/payments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderIds: ["ord_1"] }),
      }),
    );

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      payment_id: "pay_1",
      order_ids: ["ord_1"],
    });
    expect(services.createAccountPayment).toHaveBeenCalledWith(
      {
        accountId: "acc_buyer",
        isGuestCheckout: false,
        orderIds: ["ord_1"],
        currencyCode: "usd",
        requestedBalanceCreditAmount: null,
        paymentMethodCategory: null,
        marketplaceCheckoutFeeQuoteFingerprint: null,
        savedCheckoutInstrumentId: null,
        savePaymentMethodForFuture: false,
        returnUrlBase: "http://payments.test",
        returnUrlPath: null,
        clientRiskContext: {
          ipAddress: null,
          userAgent: null,
        },
      },
      expect.any(Object),
    );
  });

  it.each([
    ["/payments", "createAccountPayment"],
    ["/checkout/recover", "recoverCheckoutPayment"],
  ] as const)("preserves decline-store 503 and existing 429 on %s", async (path, method) => {
    const services = createServices();
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_decline",
        tenantId: "tnt_identity",
        userId: "usr_decline",
        accountId: `acc_decline_${method}`,
        membershipId: "mbr_decline",
        roleKey: "owner",
        permissions: ["orders.manage"],
      },
      services,
    });
    vi.mocked(services[method]).mockRejectedValueOnce(new PaymentDeclineLimitUnavailableError());
    vi.mocked(services[method]).mockRejectedValueOnce(
      new PaymentsRateLimitExceededError("payments.card-decline.fingerprint", 42),
    );
    const request = () =>
      new Request(`http://payments.test/account${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.215" },
        body: JSON.stringify({ orderIds: ["ord_1"] }),
      });
    const unavailable = await app.fetch(request());
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({
      error: {
        code: "payment_decline_limit_unavailable",
        message: "Payment attempts are temporarily unavailable. Please retry later.",
      },
    });
    const limited = await app.fetch(request());
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("42");
    expect(await limited.json()).toMatchObject({
      error: { code: "rate_limited", surface: "payments.card-decline.fingerprint" },
    });
  });

  it("keeps the status, body and headers of every guard reply", async () => {
    const wire = async (response: Response) => ({
      status: response.status,
      headers: [...response.headers.entries()],
      body: await response.json(),
    });
    const post = (path: string, forwardedFor: string) =>
      new Request(`http://payments.test/account${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": forwardedFor },
        body: JSON.stringify({ orderIds: ["ord_1"] }),
      });
    const owner: NonNullable<PaymentsApiEnv["Variables"]["actor"]> = {
      sessionId: "ses_guard",
      tenantId: "tnt_identity",
      userId: "usr_guard",
      accountId: "acc_guard_replies",
      membershipId: "mbr_guard",
      roleKey: "owner",
      permissions: ["orders.view", "orders.manage"],
    };
    const json = [["content-type", "application/json"]];
    const authenticationRequired = {
      status: 401,
      headers: json,
      body: {
        error: {
          code: "authentication_required",
          message: t("payments.features.payments.api.route.authentication.required"),
        },
      },
    };
    const forbidden = {
      status: 403,
      headers: json,
      body: {
        error: { code: "authorization_forbidden", message: t("payments.features.payments.api.route.forbidden") },
      },
    };

    const anonymous = buildAccountApp({ actor: null, services: createServices() });
    expect(await wire(await anonymous.fetch(new Request("http://payments.test/account/checkout/status")))).toEqual(
      authenticationRequired,
    );
    expect(await wire(await anonymous.fetch(post("/payments", "198.51.100.1")))).toEqual(authenticationRequired);

    const unpermitted = buildAccountApp({ actor: { ...owner, permissions: [] }, services: createServices() });
    expect(await wire(await unpermitted.fetch(new Request("http://payments.test/account/payment-methods")))).toEqual(
      forbidden,
    );
    expect(await wire(await unpermitted.fetch(post("/checkout/recover", "198.51.100.2")))).toEqual(forbidden);

    const services = createServices();
    const app = buildAccountApp({ actor: owner, services });
    vi.mocked(services.createAccountPayment).mockRejectedValueOnce(new PaymentDeclineLimitUnavailableError());
    expect(await wire(await app.fetch(post("/payments", "198.51.100.3")))).toEqual({
      status: 503,
      headers: json,
      body: {
        error: {
          code: "payment_decline_limit_unavailable",
          message: "Payment attempts are temporarily unavailable. Please retry later.",
        },
      },
    });
    const declined = new PaymentsRateLimitExceededError("payments.card-decline.fingerprint", 42);
    vi.mocked(services.recoverCheckoutPayment).mockRejectedValueOnce(declined);
    expect(await wire(await app.fetch(post("/checkout/recover", "198.51.100.4")))).toEqual({
      status: 429,
      headers: [...json, ["retry-after", "42"]],
      body: {
        error: {
          code: "rate_limited",
          message: declined.message,
          surface: "payments.card-decline.fingerprint",
          retryAfterSeconds: 42,
        },
      },
    });
    vi.mocked(services.createAccountPayment).mockRejectedValueOnce(
      new Error(`fee_quote_stale:${JSON.stringify(checkoutFeeQuote)}`),
    );
    expect(await wire(await app.fetch(post("/payments", "198.51.100.5")))).toEqual({
      status: 409,
      headers: json,
      body: {
        error: {
          code: "fee_quote_stale",
          message: t("payments.features.payments.api.route.marketplace.checkout.fee.quote.stale"),
        },
        marketplace_checkout_fee: checkoutFeeQuote,
      },
    });

    const limitedApp = buildAccountApp({
      actor: { ...owner, accountId: "acc_guard_creation_limit" },
      services: createServices(),
    });
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      expect((await limitedApp.fetch(post("/payments", `198.51.100.${10 + attempt}`))).status).toBe(201);
    }
    const limited = await wire(await limitedApp.fetch(post("/payments", "198.51.100.30")));
    expect(limited).toEqual({
      status: 429,
      headers: [...json, ["retry-after", String(limited.body.error.retryAfterSeconds)]],
      body: {
        error: {
          code: "rate_limited",
          message: "Too many requests. Please retry after the rate-limit window.",
          surface: "payments.payment.create.account",
          retryAfterSeconds: expect.any(Number),
        },
      },
    });
  });

  it("rate limits repeated account payment creation", async () => {
    const services = createServices();
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_limited_payment_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      },
      services,
    });

    for (let attempt = 1; attempt <= 10; attempt += 1) {
      const response = await app.fetch(
        new Request("http://payments.test/account/payments", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": `203.0.113.${attempt}`,
          },
          body: JSON.stringify({ orderIds: ["ord_1"] }),
        }),
      );
      expect(response.status).toBe(201);
    }

    const limited = await app.fetch(
      new Request("http://payments.test/account/payments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "203.0.113.200",
        },
        body: JSON.stringify({ orderIds: ["ord_1"] }),
      }),
    );

    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBeTruthy();
    await expect(limited.json()).resolves.toMatchObject({
      error: {
        code: "rate_limited",
        surface: "payments.payment.create.account",
      },
    });
  });

  it("preserves temporary order readiness error codes for checkout payment start", async () => {
    const services = createServices();
    vi.mocked(services.createAccountPayment).mockRejectedValue(
      new PaymentsDomainError(
        "Order ord_1 is not eligible for payment in status pending-reservation.",
        "order_not_payment_ready",
      ),
    );
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://payments.test/account/payments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderIds: ["ord_1"] }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "order_not_payment_ready",
        message: "Order ord_1 is not eligible for payment in status pending-reservation.",
      },
    });
  });

  it("answers an unavailable Marketplace Checkout Fee policy with its own code, never as a payment in progress", async () => {
    const services = createServices();
    vi.mocked(services.createAccountPayment)
      .mockRejectedValueOnce(new Error("Synthetic unclassified failure."))
      .mockRejectedValue(new MarketplaceCheckoutFeePolicyUnavailableError());
    vi.mocked(services.getCheckoutStatus).mockRejectedValue(new MarketplaceCheckoutFeePolicyUnavailableError());
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      },
      services,
    });
    const refusal = {
      error: {
        code: "marketplace_checkout_fee_policy_unavailable",
        message: "The Marketplace Checkout Fee policy is unavailable.",
      },
    };

    const startPayment = () =>
      app.fetch(
        new Request("http://payments.test/account/payments", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            orderIds: ["ord_1"],
            paymentMethodCategory: "card",
            sourceContext: "checkout",
            sourceReferenceId: "chk_1",
            confirmationTokenId: "ctoken_synthetic",
            marketplaceCheckoutFeeQuoteFingerprint: checkoutFeeQuote.quote_fingerprint,
          }),
        }),
      );

    // Control: with a confirmation token, a failure that is not a Payments domain error reads as in progress.
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unclassified = await startPayment();
    expect(logged).toHaveBeenCalledOnce();
    logged.mockRestore();
    expect(unclassified.status).toBe(409);
    await expect(unclassified.json()).resolves.toMatchObject({ error: { code: "payment_start_ambiguous" } });

    const payment = await startPayment();
    expect(services.createAccountPayment).toHaveBeenCalledTimes(2);
    expect(services.createAccountPayment).toHaveBeenLastCalledWith(
      expect.objectContaining({ confirmationTokenId: "ctoken_synthetic" }),
      expect.anything(),
    );
    expect(payment.status).toBe(400);
    await expect(payment.json()).resolves.toEqual(refusal);

    const status = await app.fetch(new Request("http://payments.test/account/checkout/status?orderId=ord_1"));
    expect(status.status).toBe(400);
    await expect(status.json()).resolves.toEqual(refusal);
  });

  it.each([
    ["agent", "usr_grantor", "acc_granted"],
    ["guest", "usr_guest_checkout", "acc_guest"],
  ])("uses the %s's authenticated identity for credit, not query fields", async (kind, userId, accountId) => {
    const services = createServices();
    const app = buildAccountApp({
      services,
      actor: {
        sessionId: "ses_checkout",
        tenantId: "tnt_identity",
        userId,
        accountId,
        membershipId: "mbr_1",
        ...(kind === "guest"
          ? { roleKey: "guest-buyer", permissions: ["guest-checkout.manage"] }
          : { roleKey: "owner", permissions: ["orders.view"], agentGrant: { grantId: "grant_1" } }),
      } as never,
    });
    const response = await app.request(
      "/account/checkout/status?orderId=ord_1&buyerUserId=usr_fake&accountId=acc_fake",
    );
    expect(response.status).toBe(200);
    expect(services.getCheckoutStatus).toHaveBeenCalledWith(
      expect.objectContaining({ buyerUserId: userId, accountId }),
    );
  });

  it("passes checkout source metadata into account payment creation", async () => {
    const services = createServices();
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://payments.test/account/payments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderIds: ["ord_1"],
          sourceContext: "checkout",
          sourceReferenceId: "chk_1",
        }),
      }),
    );

    expect(response.status).toBe(201);
    expect(services.createAccountPayment).toHaveBeenCalledWith(
      {
        accountId: "acc_buyer",
        isGuestCheckout: false,
        orderIds: ["ord_1"],
        currencyCode: "usd",
        sourceContext: "checkout",
        sourceReferenceId: "chk_1",
        requestedBalanceCreditAmount: null,
        paymentMethodCategory: null,
        marketplaceCheckoutFeeQuoteFingerprint: null,
        savedCheckoutInstrumentId: null,
        savePaymentMethodForFuture: false,
        returnUrlBase: "http://payments.test",
        returnUrlPath: null,
        clientRiskContext: {
          ipAddress: null,
          userAgent: null,
        },
      },
      expect.any(Object),
    );
  });

  it("passes requested balance credit into account payment creation", async () => {
    const services = createServices();
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://payments.test/account/payments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderIds: ["ord_1"],
          requestedBalanceCreditAmount: "7.25",
        }),
      }),
    );

    expect(response.status).toBe(201);
    expect(services.createAccountPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedBalanceCreditAmount: "7.25",
      }),
      expect.any(Object),
    );
  });

  it("passes a selected saved checkout instrument into account payment creation", async () => {
    const services = createServices();
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://payments.test/account/payments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderIds: ["ord_1"],
          paymentMethodCategory: "card",
          savedCheckoutInstrumentId: "sci_card_1",
        }),
      }),
    );

    expect(response.status).toBe(201);
    expect(services.createAccountPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentMethodCategory: "card",
        savedCheckoutInstrumentId: "sci_card_1",
      }),
      expect.any(Object),
    );
  });

  it("returns saved checkout instruments without processor references", async () => {
    const services = createServices();
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view"],
      },
      services,
    });

    const response = await app.fetch(new Request("http://payments.test/account/checkout/saved-instruments"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      items: [
        {
          instrument_id: "sci_card_1",
          account_id: "acc_buyer",
          payment_method_category: "card",
          provider: "stripe",
          display_label: "Visa ending in 4242",
          confirmation_experience: "trusted-payment-step",
          readiness: "ready",
          is_default: true,
          created_at: "2026-04-01T00:00:00.000Z",
          updated_at: "2026-04-01T00:00:00.000Z",
        },
      ],
    });
    expect(services.listSavedCheckoutInstruments).toHaveBeenCalledWith("acc_buyer");
  });

  it("creates saved payment setup sessions as sanitized command snapshots", async () => {
    const services = createServices();
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://payments.test/account/payment-methods/setup-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountId: "acc_buyer",
          attemptId: "7c1f6a52-3e9b-4d2a-9f0e-5b8c7d6a4e31",
          returnUrlPath: "/account/payment-methods",
        }),
      }),
    );

    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body).toEqual({
      setup_reference_id: "scs_1",
      processor_setup_reference: "cs_setup_1",
      processor_client_secret: "cs_setup_1_secret",
      processor_redirect_url: "https://checkout.stripe.test/setup/cs_setup_1",
      processor_status: "open",
    });
    expect(services.createSavedCheckoutSetupSession).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_buyer",
        attemptId: "7c1f6a52-3e9b-4d2a-9f0e-5b8c7d6a4e31",
        uiMode: "embedded",
      }),
      expect.objectContaining({ tenantId: "tnt_identity" }),
    );
    expect(JSON.stringify(body)).not.toContain("provider_customer_reference");
    expect(JSON.stringify(body)).not.toContain("consent_text");
  });

  it("returns setup reconciliation as a sanitized saved-method snapshot", async () => {
    const services = createServices();
    vi.mocked(services.reconcileSavedCheckoutSetupSession).mockResolvedValueOnce({
      instrument_id: "sci_card_1",
      account_id: "acc_buyer",
      payment_method_category: "card",
      provider: "stripe",
      provider_customer_reference: "cus_buyer",
      provider_reference: "pm_1",
      display_label: "Visa ending in 4242",
      confirmation_experience: "off-session-token",
      readiness: "ready",
      allow_redisplay: "always",
      consent_id: "consent_1",
      consent_text: "Save for future checkout.",
      removed_at: null,
      is_default: true,
      created_at: "2026-04-01T00:00:00.000Z",
      updated_at: "2026-04-01T00:00:00.000Z",
    } as never);
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://payments.test/account/payment-methods/setup-sessions/cs_setup_1/reconcile", {
        method: "POST",
      }),
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      instrument: {
        instrument_id: "sci_card_1",
        account_id: "acc_buyer",
        payment_method_category: "card",
        provider: "stripe",
        display_label: "Visa ending in 4242",
        confirmation_experience: "off-session-token",
        readiness: "ready",
        allow_redisplay: "always",
        is_default: true,
        consent_id: "consent_1",
        removed_at: null,
        created_at: "2026-04-01T00:00:00.000Z",
        updated_at: "2026-04-01T00:00:00.000Z",
      },
    });
    expect(JSON.stringify(body)).not.toContain("provider_reference");
    expect(JSON.stringify(body)).not.toContain("provider_customer_reference");
  });

  it.each([
    ["an agent", { agentGrant: { grantId: "grant_1" } }],
    ["a buyer's browser", {}],
  ])("tells %s in our own words that the provider could not confirm a card setup", async (_name, caller) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const services = createServices();
      const reconcile = vi.mocked(services.reconcileSavedCheckoutSetupSession);
      const app = buildAccountApp({
        actor: {
          sessionId: "ses_1",
          tenantId: "tnt_identity",
          userId: "usr_1",
          accountId: "acc_buyer",
          membershipId: "mbr_1",
          roleKey: "owner",
          permissions: ["orders.view", "orders.manage"],
          ...caller,
        } as never,
        services,
      });
      app.onError(errorHandler);
      const ask = () => app.request("/account/payment-methods/setup-sessions/cs_setup_1/reconcile", { method: "POST" });

      reconcile.mockRejectedValueOnce(
        new ProviderAdapterError("configuration", "No such setupintent: 'seti_1' (seti_1_secret_2)", 404),
      );
      const failed = await ask();
      expect(failed.status).toBe(400);
      expect(await failed.json()).toEqual({
        error: {
          code: "validation_failed",
          message:
            "The payment provider couldn't confirm the card setup. Nothing was charged. Try again in a moment, or start the card setup again.",
        },
      });
      expect(logged).toHaveBeenCalledExactlyOnceWith("A card setup could not be confirmed at the provider:", {
        category: "configuration",
        providerStatus: 404,
        providerCode: undefined,
      });

      reconcile.mockRejectedValueOnce(new PaymentsDomainError("Setup reference is required."));
      const refused = await ask();
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({
        error: { code: "validation_failed", message: "Setup reference is required." },
      });

      reconcile.mockRejectedValueOnce(new Error("relation payments_x does not exist"));
      const broken = await ask();
      expect(broken.status).toBe(500);
      expect(await broken.text()).not.toContain("payments_x");
    } finally {
      logged.mockRestore();
    }
  });

  it("returns saved payment method default and removal snapshots without provider credentials", async () => {
    const services = createServices();
    const updatedInstrument = {
      instrument_id: "sci_card_1",
      account_id: "acc_buyer",
      payment_method_category: "card",
      provider: "stripe",
      provider_customer_reference: "cus_buyer",
      provider_reference: "pm_1",
      display_label: "Visa ending in 4242",
      confirmation_experience: "off-session-token",
      readiness: "ready",
      allow_redisplay: "always",
      consent_id: "consent_1",
      consent_text: "Save for future checkout.",
      removed_at: null,
      is_default: true,
      created_at: "2026-04-01T00:00:00.000Z",
      updated_at: "2026-04-01T00:00:00.000Z",
    };
    vi.mocked(services.setSavedCheckoutInstrumentDefault).mockResolvedValueOnce(updatedInstrument as never);
    vi.mocked(services.removeSavedCheckoutInstrument).mockResolvedValueOnce({
      ...updatedInstrument,
      readiness: "removed",
      removed_at: "2026-04-02T00:00:00.000Z",
      updated_at: "2026-04-02T00:00:00.000Z",
    } as never);
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      },
      services,
    });

    const defaultResponse = await app.fetch(
      new Request("http://payments.test/account/payment-methods/sci_card_1/default", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: "acc_buyer", attemptId: "7c1f6a52-3e9b-4d2a-9f0e-5b8c7d6a4e32" }),
      }),
    );
    const removeResponse = await app.fetch(
      new Request("http://payments.test/account/payment-methods/sci_card_1/remove", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountId: "acc_buyer", attemptId: "7c1f6a52-3e9b-4d2a-9f0e-5b8c7d6a4e33" }),
      }),
    );

    expect(defaultResponse.status).toBe(200);
    expect(removeResponse.status).toBe(200);
    const defaultBody = await defaultResponse.json();
    const removeBody = await removeResponse.json();
    expect(defaultBody).toMatchObject({
      instrument_id: "sci_card_1",
      is_default: true,
      readiness: "ready",
    });
    expect(removeBody).toMatchObject({
      instrument_id: "sci_card_1",
      readiness: "removed",
      removed_at: "2026-04-02T00:00:00.000Z",
    });
    expect(JSON.stringify({ defaultBody, removeBody })).not.toContain("provider_reference");
    expect(JSON.stringify({ defaultBody, removeBody })).not.toContain("provider_customer_reference");
  });

  it("refuses a changed account before any service call and maps attempt outcomes to closed codes", async () => {
    const services = createServices();
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      },
      services,
    });
    const post = (path: string, body: Record<string, unknown>) =>
      app.fetch(
        new Request(`http://payments.test/account/payment-methods/${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const attemptId = "7c1f6a52-3e9b-4d2a-9f0e-5b8c7d6a4e34";

    for (const path of ["setup-sessions", "sci_card_1/default", "sci_card_1/remove"]) {
      const response = await post(path, { accountId: "acc_previous", attemptId });
      expect(response.status).toBe(409);
      expect((await response.json()).error.code).toBe("account_changed");
    }
    expect(services.createSavedCheckoutSetupSession).not.toHaveBeenCalled();
    expect(services.setSavedCheckoutInstrumentDefault).not.toHaveBeenCalled();
    expect(services.removeSavedCheckoutInstrument).not.toHaveBeenCalled();

    vi.mocked(services.removeSavedCheckoutInstrument)
      .mockRejectedValueOnce(Object.assign(new Error("SYNTHETIC_PRIVATE_DETAIL"), { code: "attempt_unconfirmed" }))
      .mockRejectedValueOnce(Object.assign(new Error("SYNTHETIC_PRIVATE_DETAIL"), { code: "attempt_conflict" }));
    const unconfirmed = await post("sci_card_1/remove", { accountId: "acc_buyer", attemptId });
    const conflict = await post("sci_card_1/remove", { accountId: "acc_buyer", attemptId });
    expect([unconfirmed.status, conflict.status]).toEqual([503, 409]);
    const bodies = [await unconfirmed.json(), await conflict.json()];
    expect(bodies.map((body) => body.error.code)).toEqual(["attempt_unconfirmed", "attempt_conflict"]);
    expect(JSON.stringify(bodies)).not.toContain("SYNTHETIC_PRIVATE_DETAIL");

    // Only a pre-send refusal may answer 400 (the caller then mints a fresh id); an unknown
    // failure after `started` must never look refused, echo its text, or reach the framework.
    const unknownFailure = () => Object.assign(new Error("SYNTHETIC_DB_FAILURE"), { code: "23505" });
    vi.mocked(services.createSavedCheckoutSetupSession).mockRejectedValueOnce(unknownFailure());
    vi.mocked(services.setSavedCheckoutInstrumentDefault).mockRejectedValueOnce(unknownFailure());
    vi.mocked(services.removeSavedCheckoutInstrument).mockRejectedValueOnce(unknownFailure());
    for (const path of ["setup-sessions", "sci_card_1/default", "sci_card_1/remove"]) {
      const unknown = await post(path, { accountId: "acc_buyer", attemptId });
      expect(unknown.status).toBe(503);
      const body = await unknown.text();
      expect(JSON.parse(body).error.code).toBe("attempt_unconfirmed");
      expect(body).not.toContain("SYNTHETIC_DB_FAILURE");
      expect(body).not.toContain("23505");
    }
  });

  it("returns payment method reconciliation with the authoritative list snapshot", async () => {
    const services = createServices();
    vi.mocked(services.listSavedCheckoutInstruments).mockResolvedValueOnce([
      {
        instrument_id: "sci_card_1",
        account_id: "acc_buyer",
        payment_method_category: "card",
        provider: "stripe",
        provider_customer_reference: "cus_buyer",
        provider_reference: "pm_1",
        display_label: "Visa ending in 4242",
        confirmation_experience: "off-session-token",
        readiness: "removed",
        allow_redisplay: "always",
        consent_id: "consent_1",
        consent_text: "Save for future checkout.",
        removed_at: "2026-04-02T00:00:00.000Z",
        is_default: false,
        created_at: "2026-04-01T00:00:00.000Z",
        updated_at: "2026-04-02T00:00:00.000Z",
      } as never,
    ]);
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://payments.test/account/payment-methods/reconcile", { method: "POST" }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      checked: 1,
      updated: 1,
      removed: 0,
      items: [
        {
          instrument_id: "sci_card_1",
          account_id: "acc_buyer",
          payment_method_category: "card",
          provider: "stripe",
          display_label: "Visa ending in 4242",
          confirmation_experience: "off-session-token",
          readiness: "removed",
          allow_redisplay: "always",
          is_default: false,
          consent_id: "consent_1",
          removed_at: "2026-04-02T00:00:00.000Z",
          created_at: "2026-04-01T00:00:00.000Z",
          updated_at: "2026-04-02T00:00:00.000Z",
        },
      ],
    });
  });

  it("rejects account payment creation without order permissions", async () => {
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "viewer",
        permissions: ["orders.view"],
      },
      services: createServices(),
    });

    const response = await app.fetch(
      new Request("http://payments.test/account/payments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderIds: ["ord_1"] }),
      }),
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "authorization_forbidden",
        message: "Forbidden.",
      },
    });
  });

  it("accepts provider webhooks without marketplace auth context", async () => {
    const services = createServices();
    const app = new Hono().route("/provider", createPaymentProcessorWebhookRoutes(services));

    const response = await app.fetch(
      new Request("http://payments.test/provider/webhooks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "evt_1" }),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ received: true, ignored: false });
    expect(services.processWebhook).toHaveBeenCalled();
  });

  it("signature failures stay retryable", async () => {
    const services = {
      ...createServices(),
      processWebhook: vi.fn(async () => {
        throw new ProviderWebhookError("signature-invalid", "Invalid signature.", null, null, true);
      }),
    };
    const app = new Hono().route("/provider", createPaymentProcessorWebhookRoutes(services));
    const response = await app.request("/provider/webhooks", { method: "POST", body: "{}" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "provider_webhook_signature_invalid", retryable: true },
    });
  });

  it("classification ignores message text", async () => {
    const services = {
      ...createServices(),
      processWebhook: vi.fn(async () => {
        throw new Error("signature webhook secret SYNTHETIC_SECRET_MARKER");
      }),
    };
    const app = new Hono().route("/provider", createPaymentProcessorWebhookRoutes(services));

    const response = await app.fetch(
      new Request("http://payments.test/provider/webhooks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: "evt_1" }),
      }),
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "provider_webhook_handler_failure",
        message: "Provider webhook handler failed.",
        failure_class: "handler-failure",
        retryable: true,
      },
    });
  });

  it.each([
    ["unknown-event", "Unknown event", "evt_unknown", "checkout.session.async_payment_succeeded"],
    ["schema-mismatch", "Schema mismatch", null, null],
    ["inbox-conflict", "Inbox conflict", "evt_duplicate", "payment_intent.succeeded"],
  ] as const)("acknowledges %s without asking Stripe to retry", async (failureClass, message, eventId, eventKind) => {
    const services = {
      ...createServices(),
      processWebhook: vi.fn(async () => {
        throw new ProviderWebhookError(failureClass, message, eventId, eventKind, false);
      }),
    };
    const app = new Hono().route("/provider", createPaymentProcessorWebhookRoutes(services));

    const response = await app.fetch(
      new Request("http://payments.test/provider/webhooks", {
        method: "POST",
        body: "{}",
      }),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      received: true,
      ignored: true,
      failure_class: failureClass,
    });
  });

  it.each([
    { processor_payment_kind: null, processor_payment_reference: null },
    { processor_payment_kind: "checkout-session" as const, processor_payment_reference: "pi_1" },
  ])("returns the Payment detail processor fields as stored: $processor_payment_kind", async (fields) => {
    const services = createServices();
    const payment = { ...(await services.createAccountPayment({} as never, {} as never)), ...fields };
    const app = buildAccountApp({
      services: { ...services, getAccountPayment: vi.fn(async () => payment) } as PaymentServices,
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view"],
      },
    });
    const response = await app.request("/account/payments/pay_1");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject(fields);
  });

  it.each([
    [
      "/account/payments",
      ["marketplace_sales_fee_amount", "seller_net_amount", "seller_payout_amount", "seller_payouts"],
    ],
    ["/account/checkout/recover", []],
  ])(
    "answers no risk checks from %s, and the seller's money only where Checkout still needs it",
    async (path, kept) => {
      const services = createServices();
      const payment = {
        ...(await services.createAccountPayment({} as never, {} as never)),
        marketplace_sales_fee_amount: "1.00",
        seller_net_amount: "23.49",
        seller_payout_amount: "24.49",
        seller_payouts: [],
        three_d_secure_request: "any" as const,
        three_d_secure_reason_codes: ["manual-payout-review"],
        liability_shift_status: "shifted",
        liability_shift_authentication_result: "authenticated",
        liability_shift_radar_risk_level: "elevated",
        liability_shift_recorded_at: "2026-04-29T00:00:00.000Z",
      };
      vi.mocked(services.createAccountPayment).mockResolvedValue(payment);
      vi.mocked(services.recoverCheckoutPayment).mockResolvedValue(payment);
      const app = buildAccountApp({
        actor: {
          sessionId: "guest:tok_1",
          tenantId: "tnt_identity",
          userId: "usr_guest_checkout",
          accountId: "acc_guest",
          membershipId: "guest:tok_1",
          roleKey: "guest-buyer",
          permissions: ["guest-checkout.manage"],
        },
        services,
      });

      const response = await app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderIds: ["ord_1"], currencyCode: "usd" }),
      });

      expect(response.status).toBe(201);
      const shown = await response.json();
      expect(shown).toMatchObject({ payment_id: payment.payment_id, amount: payment.amount });
      expect(
        Object.keys(shown)
          .filter((key) => /^(seller_|marketplace_sales_fee|three_d_secure|liability_)/.test(key))
          .sort(),
      ).toEqual(kept);
    },
  );

  it("returns checkout recovery options for the current account", async () => {
    const services = createServices();
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view"],
      },
      services,
    });

    const response = await app.fetch(new Request("http://payments.test/account/checkout/recovery?orderIds=ord_1"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      recovery_reference_id: "acc_buyer:ord_1:usd:0.00",
    });
    expect(services.getCheckoutRecoveryOptions).toHaveBeenCalledWith({
      accountId: "acc_buyer",
      buyerUserId: "usr_1",
      orderIds: ["ord_1"],
      currencyCode: "usd",
      requestedBalanceCreditAmount: null,
      paymentMethodCategory: null,
    });
  });

  it("returns Payments-owned order inputs for account payment routes", async () => {
    const services = createServices();
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view"],
      },
      services,
    });

    const response = await app.fetch(new Request("http://payments.test/account/order-inputs?orderIds=ord_1"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      orders: [
        {
          order_id: "ord_1",
          buyer_account_id: "acc_buyer",
          buyer_email: "buyer@example.com",
          shipping_destination_snapshot: null,
          seller_account_id: "acc_seller",
          sales_tax_amount: "0.00",
          total_amount: "24.99",
          marketplace_checkout_fee_amount: "0.50",
          shipping_overage_amount: "3.99",
          status: "pending-payment",
          listing_evidence: [],
        },
      ],
    });
    expect(services.listAccountOrderInputs).toHaveBeenCalledWith({
      accountId: "acc_buyer",
      orderIds: ["ord_1"],
    });
  });

  it("passes an explicit return path into checkout payment recovery", async () => {
    const services = createServices();
    const app = buildAccountApp({
      actor: {
        sessionId: "guest:tok_1",
        tenantId: "tnt_identity",
        userId: "usr_guest_checkout",
        accountId: "acc_guest",
        membershipId: "guest:tok_1",
        roleKey: "guest-buyer",
        permissions: ["guest-checkout.manage"],
      },
      services,
    });

    const response = await app.fetch(
      new Request("http://payments.test/account/checkout/recover", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderIds: ["ord_1"],
          currencyCode: "usd",
          requestedBalanceCreditAmount: "3.25",
          paymentMethodCategory: "bank-account",
          marketplaceCheckoutFeeQuoteFingerprint: "quote_bank_retry",
          savedCheckoutInstrumentId: "sci_bank_1",
          returnUrlPath: "/checkout/payments/:paymentId",
        }),
      }),
    );

    expect(response.status).toBe(201);
    expect(services.recoverCheckoutPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "acc_guest",
        isGuestCheckout: true,
        orderIds: ["ord_1"],
        currencyCode: "usd",
        requestedBalanceCreditAmount: "3.25",
        paymentMethodCategory: "bank-account",
        marketplaceCheckoutFeeQuoteFingerprint: "quote_bank_retry",
        savedCheckoutInstrumentId: "sci_bank_1",
        returnUrlBase: "http://payments.test",
        returnUrlPath: "/checkout/payments/:paymentId",
      }),
      expect.any(Object),
    );
  });

  it("returns the active Marketplace Checkout Fee policy for operators", async () => {
    const services = createServices();
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view"],
      },
      services,
    });

    const response = await app.fetch(new Request("http://payments.test/account/marketplace-checkout-fee-policy"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      policy_version: "marketplace-checkout-fee-v1",
      enabled_jurisdictions: ["US"],
      quote_audit: {
        stale_response_error: "fee_quote_stale",
      },
    });
  });

  it.each([
    ["getCheckoutStatus", "/account/checkout/status?orderId=ord_1", 400],
    ["listAccountOrderInputs", "/account/order-inputs?orderId=ord_1", 404],
    ["previewCheckoutStatus", "/account/checkout/preview-status?amount=24.99", 400],
    ["getCheckoutRecoveryOptions", "/account/checkout/recovery?orderId=ord_1", 400],
  ] as const)("explains a refused %s but not a failed one", async (read, path, refusedStatus) => {
    // Another context's refusal, which Payments only recognizes by its name.
    const foreignRefusal = Object.assign(new Error("Only USD settlement is supported."), {
      name: "SettlementDomainError",
    });
    const answer = vi
      .fn()
      .mockRejectedValueOnce(new PaymentsDomainError("Order ord_1 was not found."))
      .mockRejectedValueOnce(foreignRefusal)
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED 10.0.0.4:5432"));
    const services = { ...createServices(), [read]: answer };
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view"],
      },
      services,
    });
    app.onError(errorHandler);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      const refused = await app.fetch(new Request(`http://payments.test${path}`));
      expect(refused.status).toBe(refusedStatus);
      await expect(refused.json()).resolves.toEqual({
        error: { code: "validation_failed", message: "Order ord_1 was not found." },
      });

      const refusedElsewhere = await app.fetch(new Request(`http://payments.test${path}`));
      expect(refusedElsewhere.status).toBe(400);
      await expect(refusedElsewhere.json()).resolves.toMatchObject({
        error: { message: "Only USD settlement is supported." },
      });

      const failed = await app.fetch(new Request(`http://payments.test${path}`));
      expect(failed.status).toBe(500);
      expect(await failed.text()).not.toContain("ECONNREFUSED");
      expect(logged).toHaveBeenCalledOnce();
    } finally {
      logged.mockRestore();
    }
  });

  it.each([
    ["createAccountPayment", "/account/payments"],
    ["recoverCheckoutPayment", "/account/checkout/recover"],
    ["reconcileSavedCheckoutSetupSession", "/account/payment-methods/setup-sessions/cs_1/reconcile"],
  ] as const)("explains a refused %s but not a failed one", async (command, path) => {
    const answer = vi
      .fn()
      .mockRejectedValueOnce(new PaymentsDomainError("Order ord_1 was not found."))
      .mockRejectedValueOnce(new DeferredPaymentNotSent("Check your payment details and try a new Pay submission."))
      .mockRejectedValueOnce(
        Object.assign(new Error("Only USD settlement is supported."), { name: "SettlementDomainError" }),
      )
      .mockRejectedValueOnce(Object.assign(new Error("connect ECONNREFUSED 10.0.0.4:5432"), { code: "ECONNREFUSED" }));
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: `acc_refused_${command}`,
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      },
      services: { ...createServices(), [command]: answer },
    });
    app.onError(errorHandler);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const send = () =>
      app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.216" },
        body: JSON.stringify({ orderIds: ["ord_1"] }),
      });

    try {
      for (const message of [
        "Order ord_1 was not found.",
        "Check your payment details and try a new Pay submission.",
        "Only USD settlement is supported.",
      ]) {
        const refused = await send();
        expect(refused.status).toBe(400);
        await expect(refused.json()).resolves.toEqual({ error: { code: "validation_failed", message } });
      }
      expect(logged).not.toHaveBeenCalled();

      const failed = await send();
      expect(failed.status).toBe(500);
      expect(await failed.text()).not.toContain("ECONNREFUSED");
      expect(logged).toHaveBeenCalledOnce();
    } finally {
      logged.mockRestore();
    }
  });

  it.each([
    ["createAccountPayment", "/account/payments"],
    ["recoverCheckoutPayment", "/account/checkout/recover"],
  ] as const)("says in our own words that the provider stopped %s", async (command, path) => {
    const answer = vi
      .fn()
      .mockRejectedValueOnce(
        new ProviderAdapterError("configuration", "No such customer: 'cus_1' client_secret=abc", 400, false, "missing"),
      )
      .mockRejectedValueOnce(new ProviderTimeoutError(1000))
      .mockRejectedValueOnce(new PaymentsDomainError("Declined.", "payment_creation_rejected"));
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: `acc_stopped_${command}`,
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      },
      services: { ...createServices(), [command]: answer },
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const send = () =>
      app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.217" },
        body: JSON.stringify({ orderIds: ["ord_1"] }),
      });

    try {
      for (const failure of [
        { category: "configuration", providerStatus: 400, providerCode: "missing" },
        { category: "provider_unavailable", providerStatus: undefined, providerCode: undefined },
      ]) {
        const stopped = await send();
        expect(stopped.status).toBe(400);
        await expect(stopped.json()).resolves.toEqual({
          error: {
            code: "validation_failed",
            message: "The payment provider couldn't start this payment. Try again in a moment.",
          },
        });
        expect(logged).toHaveBeenLastCalledWith("A payment could not be started at the provider:", failure);
      }
      const declined = await send();
      expect(declined.status).toBe(409);
      await expect(declined.json()).resolves.toEqual({
        error: { code: "payment_creation_rejected", message: "Declined." },
      });
      expect(logged).toHaveBeenCalledTimes(2);
    } finally {
      logged.mockRestore();
    }
  });

  it("still calls a payment with new card details unresolved when the provider failed", async () => {
    const services = createServices();
    vi.mocked(services.createAccountPayment).mockRejectedValueOnce(
      new ProviderAdapterError("configuration", "No such customer: 'cus_1'", 400, false, "missing"),
    );
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_unresolved",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      },
      services,
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const response = await app.request("/account/payments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderIds: ["ord_1"], confirmationTokenId: "ctoken_synthetic" }),
      });
      expect(response.status).toBe(409);
      const body = await response.text();
      expect(body).toContain("payment_start_ambiguous");
      expect(body).not.toContain("No such customer");
      expect(logged).toHaveBeenCalledExactlyOnceWith("Payment start failed without an answer:", {
        category: "configuration",
        providerStatus: 400,
        providerCode: "missing",
      });
    } finally {
      logged.mockRestore();
    }
  });

  it("returns payment timelines for the current account", async () => {
    const services = createServices();
    vi.mocked(services.getPaymentMoneyTimeline).mockResolvedValueOnce({
      payment_id: "pay_1",
      account_id: "acc_buyer",
      items: [
        {
          occurred_at: "2026-04-01T00:00:00.000Z",
          kind: "payment-created",
          label: "Payment started",
          reference: "pay_1",
          amount: "24.99",
          currency_code: "usd",
        },
      ],
    });
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view"],
      },
      services,
    });

    const response = await app.fetch(new Request("http://payments.test/account/payments/pay_1/timeline"));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      payment_id: "pay_1",
      items: [expect.objectContaining({ kind: "payment-created" })],
    });
  });

  it("does not expose standalone provider diagnostics to account callers", async () => {
    const app = buildAccountApp({
      actor: {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.manage"],
      },
      services: createServices(),
    });

    const routes = [
      "/account/provider-health",
      "/account/provider-idempotency",
      "/account/provider-events/evt_1",
      "/account/reconciliation/runs",
    ];

    for (const route of routes) {
      const response = await app.fetch(new Request(`http://payments.test${route}`));

      expect(response.status).toBe(404);
    }
  });

  it("does not expose standalone refund creation outside owning recovery facts", async () => {
    const refundServices = {
      issueRefund: vi.fn(),
      projectors: [],
    };
    const app = new Hono<PaymentsApiEnv>();

    app.use("*", async (c, next) => {
      c.set("actor", {
        sessionId: "ses_1",
        tenantId: "tnt_identity",
        userId: "usr_1",
        accountId: "acc_buyer",
        membershipId: "mbr_1",
        roleKey: "owner",
        permissions: ["orders.view", "orders.manage"],
      });
      c.set("context", {
        tenantId: "tnt_identity" as never,
        audit: {
          performedByUserId: "usr_1" as never,
          forAccountId: "acc_buyer" as never,
        },
      });
      await next();
    });
    app.route(
      "/",
      buildPaymentsApi({
        payments: createServices(),
        refunds: refundServices,
      } as never),
    );

    const response = await app.fetch(
      new Request("http://payments.test/account/payments/pay_1/refunds", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          amount: "10.00",
          orderIds: ["ord_1"],
          reason: "Manual refund",
        }),
      }),
    );

    expect(response.status).toBe(404);
    expect(refundServices.issueRefund).not.toHaveBeenCalled();
  });
});

// -------------------------------------------------------------------------------------------------
// Provider mode observation (#7414).
//
// The endpoint reports the locally configured observation the API host loaded once. It is never the
// payment provider's own opinion, and every fixture below is unmistakably synthetic.
// -------------------------------------------------------------------------------------------------

const SYNTHETIC_CONNECT_ONLY_OBSERVATION = {
  mode: "test",
  paymentProcessorKind: "fake",
  moneyMovementKind: "stripe",
  deploymentEnvironment: "dev",
} as const;

const SYNTHETIC_UNCONFIGURED_OBSERVATION = {
  mode: "unconfigured",
  paymentProcessorKind: "fake",
  moneyMovementKind: "fake",
  deploymentEnvironment: "local",
} as const;

const PLANTED_SECRET_MARKER = "sk_test_PLANTEDMARKERMUSTNEVERESCAPE";

function buildProviderModeApp(observation: unknown) {
  const app = new Hono<PaymentsApiEnv>();
  app.route(
    "/",
    buildPaymentsApi({
      payments: createServices(),
      refunds: {},
      publicConfig: {},
      providerModeObservation: observation,
    } as never),
  );
  return app;
}

function withoutMember(value: object | null, member: string): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([key]) => key !== member));
}

async function requestProviderMode(observation: unknown, method = "GET") {
  return buildProviderModeApp(observation).fetch(new Request("http://payments.test/payment-provider-mode", { method }));
}

describe("payments provider mode observation route", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("closes the deployment environment vocabulary against the platform declaration", () => {
    expect(PAYMENT_PROVIDER_DEPLOYMENT_ENVIRONMENTS).toEqual(DEPLOYMENT_ENVIRONMENTS);
  });

  it("serves payment provider mode at the Payments root", async () => {
    const response = await requestProviderMode(SYNTHETIC_CONNECT_ONLY_OBSERVATION);

    expect(response.status).toBe(200);
    const body: unknown = await response.json();
    const parsed = parsePaymentProviderModeResponse(body);
    expect(parsed).not.toBeNull();
    expect(parsed?.mode).toBe("test");
    expect(parsed?.paymentProcessorKind).toBe("fake");
    expect(parsed?.moneyMovementKind).toBe("stripe");
    expect(parsed?.deploymentEnvironment).toBe("dev");

    // A credential-bearing request reaches the same handler and receives the same observation: the
    // endpoint neither inspects nor varies on a request credential.
    const credentialBearing = await buildProviderModeApp(SYNTHETIC_CONNECT_ONLY_OBSERVATION).fetch(
      new Request("http://payments.test/payment-provider-mode", {
        headers: { Authorization: "Bearer synthetic-probe-token", Cookie: "session=synthetic" },
      }),
    );
    expect(credentialBearing.status).toBe(200);
    const credentialBearingBody: unknown = await credentialBearing.json();
    expect(parsePaymentProviderModeResponse(credentialBearingBody)).not.toBeNull();
  });

  it("does not create an account payment provider mode alias", async () => {
    const app = buildProviderModeApp(SYNTHETIC_CONNECT_ONLY_OBSERVATION);

    const aliased = await app.fetch(new Request("http://payments.test/account/payment-provider-mode"));
    expect(aliased.status).toBe(404);

    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const response = await app.fetch(new Request("http://payments.test/payment-provider-mode", { method }));
      expect(response.status, `${method} must not reach the observation handler`).toBe(404);
    }

    // The account router keeps every route it had, and none of them is the observation.
    const accountPaths = createAccountPaymentRoutes(createServices())
      .routes.filter((route) => route.method !== "ALL")
      .map((route) => route.path);
    expect(accountPaths).not.toContain("/payment-provider-mode");
    expect(accountPaths).toContain("/checkout/payment-start/:sessionId");
    expect(new Set(accountPaths).size).toBe(17);
  });

  it("reports the merged 6829 provider test-mode observation without contacting Stripe", async () => {
    const transport = vi.spyOn(globalThis, "fetch");

    const response = await requestProviderMode(SYNTHETIC_CONNECT_ONLY_OBSERVATION);
    const body: unknown = await response.json();

    expect(response.status).toBe(200);
    expect(parsePaymentProviderModeResponse(body)).toMatchObject({
      mode: "test",
      paymentProcessorKind: "fake",
      moneyMovementKind: "stripe",
    });
    expect(transport).not.toHaveBeenCalled();
    transport.mockRestore();
  });

  it("closes payment provider mode observation", () => {
    const candidate = { ...SYNTHETIC_CONNECT_ONLY_OBSERVATION, observedAt: "2026-09-06T04:05:06.007Z" };
    expect(parsePaymentProviderModeResponse(candidate)).toEqual(candidate);
    const numericOffsetCandidate = {
      ...SYNTHETIC_CONNECT_ONLY_OBSERVATION,
      observedAt: "2026-09-06T04:05:06.007+05:30",
    };
    expect(parsePaymentProviderModeResponse(numericOffsetCandidate)).toEqual(numericOffsetCandidate);
    const leapYearCandidate = {
      ...SYNTHETIC_CONNECT_ONLY_OBSERVATION,
      observedAt: "2024-02-29T04:05:06.007Z",
    };
    expect(parsePaymentProviderModeResponse(leapYearCandidate)).toEqual(leapYearCandidate);

    // Connect-only is accepted, both-fake must report `unconfigured`, and every other combination of
    // unknown, missing, extra, malformed instant and contradictory values is refused.
    const unconfiguredCandidate = { ...SYNTHETIC_UNCONFIGURED_OBSERVATION, observedAt: "2026-09-06T04:05:06.007Z" };
    expect(parsePaymentProviderModeResponse(unconfiguredCandidate)).toEqual(unconfiguredCandidate);

    const refusedMutants: readonly (readonly [string, unknown])[] = [
      ["extra member", { ...candidate, extra: "unexpected" }],
      ["planted secret member", { ...candidate, secretKey: PLANTED_SECRET_MARKER }],
      ["missing mode", withoutMember(candidate, "mode")],
      ["missing paymentProcessorKind", withoutMember(candidate, "paymentProcessorKind")],
      ["missing moneyMovementKind", withoutMember(candidate, "moneyMovementKind")],
      ["missing deploymentEnvironment", withoutMember(candidate, "deploymentEnvironment")],
      ["missing observedAt", withoutMember(candidate, "observedAt")],
      ["unknown mode", { ...candidate, mode: "sandbox" }],
      ["unknown processor kind", { ...candidate, paymentProcessorKind: "paypal" }],
      ["unknown money movement kind", { ...candidate, moneyMovementKind: "paypal" }],
      ["unknown deployment environment", { ...candidate, deploymentEnvironment: "prod" }],
      ["nested mode", { ...candidate, mode: { value: "test" } }],
      ["null processor kind", { ...candidate, paymentProcessorKind: null }],
      ["date-only observedAt", { ...candidate, observedAt: "2026-09-06" }],
      ["offset-less observedAt", { ...candidate, observedAt: "2026-09-06T04:05:06.007" }],
      ["unparseable observedAt", { ...candidate, observedAt: "not-an-instant-Z" }],
      ["invalid calendar day observedAt", { ...candidate, observedAt: "2026-02-30T00:00:00Z" }],
      ["invalid non-leap day observedAt", { ...candidate, observedAt: "2025-02-29T00:00:00Z" }],
      ["hour 24 observedAt", { ...candidate, observedAt: "2026-09-06T24:00:00Z" }],
      ["minute 60 observedAt", { ...candidate, observedAt: "2026-09-06T04:60:00Z" }],
      ["second 60 observedAt", { ...candidate, observedAt: "2026-09-06T04:05:60Z" }],
      ["offset hour 24 observedAt", { ...candidate, observedAt: "2026-09-06T04:05:06+24:00" }],
      ["offset minute 60 observedAt", { ...candidate, observedAt: "2026-09-06T04:05:06+00:60" }],
      ["compact offset observedAt", { ...candidate, observedAt: "2026-09-06T04:05:06+0000" }],
      ["contradictory unconfigured", { ...candidate, mode: "unconfigured" }],
      ["contradictory both-fake test", { ...unconfiguredCandidate, mode: "test" }],
      ["not an object", "unconfigured"],
      ["null", null],
    ];

    for (const [label, mutant] of refusedMutants) {
      expect(parsePaymentProviderModeResponse(mutant), `${label} must be refused`).toBeNull();
    }
  });

  it("advances observedAt with the controlled clock", async () => {
    const firstInstant = Date.UTC(2026, 8, 6, 4, 5, 6, 7);
    vi.useFakeTimers();
    vi.setSystemTime(firstInstant);
    const clock = vi.spyOn(Date, "now");

    const app = buildProviderModeApp(SYNTHETIC_CONNECT_ONLY_OBSERVATION);

    const firstBody: unknown = await (
      await app.fetch(new Request("http://payments.test/payment-provider-mode"))
    ).json();
    expect(clock, "the handler must read the clock exactly once per request").toHaveBeenCalledTimes(1);

    vi.setSystemTime(firstInstant + 1_000);
    const secondBody: unknown = await (
      await app.fetch(new Request("http://payments.test/payment-provider-mode"))
    ).json();
    expect(clock, "the handler must read the clock exactly once per request").toHaveBeenCalledTimes(2);

    const first = parsePaymentProviderModeResponse(firstBody);
    const second = parsePaymentProviderModeResponse(secondBody);
    expect(first?.observedAt).toBe(new Date(firstInstant).toISOString());
    expect(second?.observedAt).toBe(new Date(firstInstant + 1_000).toISOString());

    // Only `observedAt` is request-time; the configuration-time members are byte-identical.
    expect(withoutMember(first, "observedAt")).toEqual(withoutMember(second, "observedAt"));

    clock.mockRestore();
  });

  it("repeats the same observedAt under a frozen clock", async () => {
    const frozenInstant = Date.UTC(2026, 8, 6, 4, 5, 6, 7);
    vi.useFakeTimers();
    vi.setSystemTime(frozenInstant);

    const app = buildProviderModeApp(SYNTHETIC_CONNECT_ONLY_OBSERVATION);
    const firstBody: unknown = await (
      await app.fetch(new Request("http://payments.test/payment-provider-mode"))
    ).json();
    const secondBody: unknown = await (
      await app.fetch(new Request("http://payments.test/payment-provider-mode"))
    ).json();

    // Equality is the required pass. The endpoint imposes no uniqueness, monotonicity, counter, cache
    // or per-request state, so two responses served on an unmoved clock report the same instant.
    expect(firstBody).toEqual(secondBody);
    expect(parsePaymentProviderModeResponse(firstBody)?.observedAt).toBe(new Date(frozenInstant).toISOString());

    // A composition-capture or alternate-source mutant would keep reporting the instant captured here
    // after the clock advances; the request-time read must move instead.
    const capturedAtComposition = new Date(Date.now()).toISOString();
    vi.setSystemTime(frozenInstant + 1_000);
    const afterAdvance: unknown = await (
      await app.fetch(new Request("http://payments.test/payment-provider-mode"))
    ).json();
    expect(parsePaymentProviderModeResponse(afterAdvance)?.observedAt).not.toBe(capturedAtComposition);
  });

  it("fails the missing or hostile observation closed without leaking a planted marker", async () => {
    const perFieldMutants: readonly (readonly [string, unknown])[] = [
      ["absent", undefined],
      ["null", null],
      ["empty", {}],
      ["missing mode", withoutMember(SYNTHETIC_CONNECT_ONLY_OBSERVATION, "mode")],
      ["missing paymentProcessorKind", withoutMember(SYNTHETIC_CONNECT_ONLY_OBSERVATION, "paymentProcessorKind")],
      ["missing moneyMovementKind", withoutMember(SYNTHETIC_CONNECT_ONLY_OBSERVATION, "moneyMovementKind")],
      ["missing deploymentEnvironment", withoutMember(SYNTHETIC_CONNECT_ONLY_OBSERVATION, "deploymentEnvironment")],
      ["planted secret member", { ...SYNTHETIC_CONNECT_ONLY_OBSERVATION, secretKey: PLANTED_SECRET_MARKER }],
      ["planted secret mode", { ...SYNTHETIC_CONNECT_ONLY_OBSERVATION, mode: PLANTED_SECRET_MARKER }],
    ];

    for (const [label, mutant] of perFieldMutants) {
      const response = await requestProviderMode(mutant);
      const text = await response.text();

      expect(response.status, `${label} must fail closed`).toBe(500);
      expect(JSON.parse(text), `${label} must report the bounded refusal`).toEqual({
        error: {
          code: "payment_provider_mode_observation_unavailable",
          message: "Request failed.",
        },
      });

      // Never defaults to a mode, a gateway kind or a deployment environment, and never echoes a
      // planted marker in the body or in any response header.
      expect(text).not.toContain("PLANTEDMARKER");
      expect(text).not.toContain("test");
      expect(text).not.toContain("fake");
      expect(text).not.toContain("dev");
      expect(JSON.stringify([...response.headers.entries()])).not.toContain("PLANTEDMARKER");
    }
  });
});
