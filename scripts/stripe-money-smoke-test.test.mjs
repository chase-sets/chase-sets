import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  envReport,
  resolveStripeKeyMode,
  runEdgeCheck,
  runSellerFlow,
  runWalletFundingProbe,
  validateStripeDeliveredWebhookProofForRun,
  validateStripeKeyModeForRun,
} from "./stripe-money-smoke-test.mjs";
import { buildPlatformHelmPreviewValues } from "./render-platform-helm-values.mjs";

describe("wallet funding optional staging smoke", () => {
  it("stays off without an amount and refuses live mode before requests", async () => {
    const fetchImpl = async () => {
      throw new Error("unexpected request");
    };
    expect(await runWalletFundingProbe("https://synthetic.test", { env: {}, fetchImpl })).toBe("skipped");
    await expect(
      runWalletFundingProbe("https://synthetic.test", {
        env: {
          STAGING_SMOKE_WALLET_FUNDING_AMOUNT: "10.00",
          STRIPE_SECRET_KEY: "sk_live_synthetic",
          STRIPE_PUBLISHABLE_KEY: "pk_live_synthetic",
        },
        fetchImpl,
      }),
    ).rejects.toThrow("test mode");
  });
  it("quotes and creates through the application without reporting a client secret or unobserved proof", async () => {
    const calls = [];
    const result = await runWalletFundingProbe("https://synthetic.test", {
      env: {
        STAGING_SMOKE_WALLET_FUNDING_AMOUNT: "10.00",
        STRIPE_SECRET_KEY: "sk_test_synthetic",
        STRIPE_PUBLISHABLE_KEY: "pk_test_synthetic",
      },
      headers: new Headers({ Authorization: "Bearer synthetic" }),
      fetchImpl: async (url, init) => {
        calls.push({ url, body: JSON.parse(init.body) });
        const quote = {
          quote_fingerprint: "synthetic-fingerprint",
          marketplace_checkout_fee_amount: "0.61",
          processor_amount: "10.61",
        };
        return calls.length === 1
          ? jsonResponse({ fundingId: "wfp_synthetic", outcome: "quoted", quote })
          : jsonResponse(
              {
                fundingId: "wfp_synthetic",
                outcome: "created",
                quote,
                processorClientSecret: "SYNTHETIC-SECRET-MARKER",
                funding: { processorPaymentReference: "pi_synthetic" },
              },
              201,
            );
      },
    });
    expect(calls).toHaveLength(2);
    expect(calls.every((call) => call.url.endsWith("/api/marketplace/account/wallet-fundings"))).toBe(true);
    expect(calls[1].body.quoteFingerprint).toBe("synthetic-fingerprint");
    expect(result).toMatchObject({
      create: "observed",
      capture: "requires-client-confirmation",
      integratedRefundProof: "owed-by-7813",
    });
    expect(JSON.stringify(result)).not.toContain("SYNTHETIC-SECRET-MARKER");
  });
});

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

const platformAdminEnv = {
  PLATFORM_ADMIN_EMAIL: "admin@example.test",
  PLATFORM_ADMIN_PASSWORD: "correct horse battery staple",
};

function createSmokeFetch(calls, { sellerBearer, terms = [] } = {}) {
  const platformReads = new Set([
    "/api/settlement/provider-health",
    "/api/settlement/payouts/provider-idempotency",
    "/api/settlement/payouts/platform-balance-forecast",
  ]);
  const sellerRoutes = new Set([
    "/api/settlement/account-status",
    "/api/settlement/payout-readiness",
    "/api/marketplace/account/marketplace-checkout-fee-policy",
    "/account/payouts/setup",
    "/api/marketplace/account/checkout/status",
    "/api/marketplace/account/payments",
    "/api/settlement/payout-setup/embedded-session",
    "/api/settlement/payout-setup/refresh",
    "/api/settlement/payouts/preview",
    "/api/settlement/payouts",
  ]);
  return async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const path = new URL(String(url)).pathname;
    const expectedBearer = platformReads.has(path)
      ? "Bearer session_admin"
      : sellerRoutes.has(path)
        ? sellerBearer
        : null;
    if (sellerBearer && expectedBearer && new Headers(init.headers).get("Authorization") !== expectedBearer) {
      return jsonResponse({ error: { code: "authorization_forbidden", message: "Forbidden." } }, 403);
    }

    if (path === "/api/health") {
      return jsonResponse({ ok: true });
    }
    if (path === "/api/auth/password-sign-in") {
      const body = JSON.parse(init.body ?? "{}");
      if (body.email === "stripe-smoke@example.test") {
        return jsonResponse({ type: "session-started", sessionToken: "session_seller_login" });
      }
      if (
        body.email === platformAdminEnv.PLATFORM_ADMIN_EMAIL &&
        body.password === platformAdminEnv.PLATFORM_ADMIN_PASSWORD
      ) {
        return jsonResponse({ type: "session-started", sessionToken: "session_admin" });
      }
      return jsonResponse({ error: { code: "authentication_failed" } }, 401);
    }
    if (path === "/api/identity/current-actor-display") {
      return jsonResponse({ account: { account_id: "acc_platform_admin" } });
    }
    if (path === "/api/identity/invitations") {
      return jsonResponse({ invitationId: "ivt_stripe_money_smoke_test" }, 201, {
        "chase-sets-commit-receipt": encodeURIComponent(
          JSON.stringify([
            {
              sourceContextName: "identity",
              maxGlobalPosition: "42",
              eventIds: ["evt_identity_invitation"],
            },
          ]),
        ),
      });
    }
    if (path === "/api/platform/projections/refresh") {
      return jsonResponse({
        projectionGroups: [
          {
            targetContextName: "auth",
            projectionName: "auth-identity-invitation-projection",
            subscriptions: [{ sourceContextName: "identity", lastGlobalPosition: "42" }],
          },
        ],
      });
    }
    if (path === "/api/auth/registration-consent") {
      return jsonResponse({
        bundleKey: "registration",
        requirements: terms,
        resolvedAt: "2026-07-25T00:00:00.000Z",
        signature: "server-minted-test-signature",
      });
    }
    if (path === "/api/auth/register") {
      if (terms.length > 0 && JSON.parse(init.body).registrationConsent.affirmed !== true) {
        return jsonResponse({ error: { code: "registration_consent_affirmation_required" } }, 400);
      }
      return jsonResponse(
        {
          type: "session-started",
          sessionToken: "session_seller",
          accountId: "acc_smoke_seller",
        },
        201,
      );
    }
    if (path === "/api/payments/provider/webhooks") {
      if (
        !String(init.headers?.["Stripe-Signature"] ?? init.headers?.get?.("Stripe-Signature") ?? "").includes("invalid")
      ) {
        return jsonResponse({ received: true, ignored: true });
      }
      return jsonResponse({ error: { code: "validation_failed" } }, 400);
    }
    if (path === "/api/settlement/provider/money-movement/webhooks") {
      if (
        !String(init.headers?.["Stripe-Signature"] ?? init.headers?.get?.("Stripe-Signature") ?? "").includes("invalid")
      ) {
        return jsonResponse({ received: true, ignored: true });
      }
      return jsonResponse({ error: { code: "validation_failed" } }, 400);
    }
    if (path === "/api/settlement/account-status") {
      return jsonResponse({
        wallet: {
          can_use_balance_credit: true,
          available_balance_amount: "25.00",
        },
      });
    }
    if (path === "/api/settlement/payout-readiness") {
      return jsonResponse({ status: "ready" });
    }
    if (path === "/api/marketplace/account/marketplace-checkout-fee-policy") {
      return jsonResponse({ policy_version: "marketplace-checkout-fee-v1" });
    }
    if (path === "/api/settlement/provider-health") {
      return jsonResponse({ provider_name: "stripe" });
    }
    if (path === "/api/settlement/payouts/provider-idempotency") {
      return jsonResponse({ items: [], total: 0, count: 0 });
    }
    if (path === "/api/settlement/payouts/platform-balance-forecast") {
      return jsonResponse({ currency_code: "usd", available_amount: "100.00" });
    }
    if (path === "/account/payouts/setup") {
      return new Response("<html><body>Payout setup</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    }
    if (path === "/api/marketplace/account/checkout/status") {
      return jsonResponse({
        can_start_payment: true,
        wallet_credit: {
          applied_amount: "10.00",
        },
        marketplace_checkout_fee: {
          quote_fingerprint: "quote-1",
          processor_amount: "0.00",
        },
      });
    }
    if (path === "/api/marketplace/account/payments") {
      return jsonResponse(
        {
          payment_id: "pay_smoke",
          processor_payment_kind: "balance-credit",
        },
        201,
      );
    }
    if (path === "/api/settlement/payout-setup/embedded-session") {
      return jsonResponse(
        {
          providerReference: "acct_embedded_smoke",
          clientSecret: "acs_embedded_smoke_secret",
          expiresAt: "2026-06-01T15:00:00.000Z",
          components: ["payout-setup"],
        },
        201,
      );
    }
    if (path === "/api/settlement/payout-setup/refresh") {
      return jsonResponse({
        account_id: "acc_smoke_seller",
        status: "ready",
        provider_reference: "acct_embedded_smoke",
        payout_account_dashboard: "none",
        losses_collector: "application",
        fees_collector: "application",
        requirements_collector: "application",
        requirements: [],
      });
    }
    if (path === "/api/settlement/payouts/preview") {
      return jsonResponse({ can_request: true });
    }
    if (path === "/api/settlement/payouts") {
      return jsonResponse({ id: "po_smoke", status: "requested" }, 201);
    }

    return jsonResponse({ error: { code: "not_found", path } }, 404);
  };
}

describe("stripe money smoke test", () => {
  it("retains rows 5 and 6 as exact unrestricted matching pairs", () => {
    expect(resolveStripeKeyMode({ STRIPE_SECRET_KEY: "sk_test_123", STRIPE_PUBLISHABLE_KEY: "pk_test_123" })).toBe(
      "test",
    );
    expect(resolveStripeKeyMode({ STRIPE_SECRET_KEY: "sk_live_123", STRIPE_PUBLISHABLE_KEY: "pk_live_123" })).toBe(
      "live",
    );
    for (const pair of [
      ["rk_test_123", "pk_test_123"],
      ["rk_live_123", "pk_live_123"],
      ["sk_test123", "pk_test123"],
      ["sk_live123", "pk_live123"],
      ["sk_test_123", "pk_live_123"],
    ]) {
      expect(resolveStripeKeyMode({ STRIPE_SECRET_KEY: pair[0], STRIPE_PUBLISHABLE_KEY: pair[1] })).toBe("unknown");
    }
  });

  it("reports required env and checks Stripe test-mode key shapes", () => {
    expect(envReport({})).toMatchObject({
      missing: [
        "PLATFORM_API_BASE_URL",
        "STRIPE_SECRET_KEY",
        "STRIPE_PUBLISHABLE_KEY",
        "STRIPE_WEBHOOK_SECRET",
        "STRIPE_CONNECT_WEBHOOK_SECRET",
      ],
      readinessErrors: [
        "Missing required environment: PLATFORM_API_BASE_URL.",
        "Missing required environment: STRIPE_SECRET_KEY.",
        "Missing required environment: STRIPE_PUBLISHABLE_KEY.",
        "Missing required environment: STRIPE_WEBHOOK_SECRET.",
        "Missing required environment: STRIPE_CONNECT_WEBHOOK_SECRET.",
      ],
      testModeKeysLikely: false,
    });

    expect(
      envReport({
        PLATFORM_API_BASE_URL: "https://api.preview.test",
        STRIPE_SECRET_KEY: "sk_test_123",
        STRIPE_PUBLISHABLE_KEY: "pk_test_123",
        STRIPE_WEBHOOK_SECRET: "whsec_test",
        STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_connect_test",
      }),
    ).toMatchObject({
      missing: [],
      readinessErrors: [],
      stripeKeyMode: "test",
      smokeEnvironment: "unspecified",
      testModeKeysLikely: true,
      liveModeKeysLikely: false,
      stripeDeliveredWebhookProof: {
        required: false,
        status: "not-provided",
        paymentWebhookDeliveryEventId: null,
        connectWebhookDeliveryEventId: null,
        evidenceReference: null,
      },
    });
  });

  it("requires an explicit Stripe-delivered webhook evidence reference when staging demands provider delivery proof", () => {
    const stagingEnv = {
      PLATFORM_API_BASE_URL: "https://marketplace.staging.chasesets.com",
      STRIPE_SECRET_KEY: "sk_test_123",
      STRIPE_PUBLISHABLE_KEY: "pk_test_123",
      STRIPE_WEBHOOK_SECRET: "whsec_test",
      STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_connect_test",
      STRIPE_MONEY_SMOKE_ENVIRONMENT: "staging",
      STRIPE_MONEY_SMOKE_REQUIRE_DELIVERED_WEBHOOKS: "true",
    };

    expect(envReport(stagingEnv)).toMatchObject({
      smokeEnvironment: "staging",
      stripeDeliveredWebhookProof: {
        required: true,
        status: "missing-required-proof",
      },
      readinessErrors: [
        "Set STRIPE_WEBHOOK_DELIVERY_EVIDENCE_REFERENCE before running a smoke test that requires Stripe-delivered webhook proof. Raw Stripe evt_ identifiers belong in the private evidence record, not GitHub Environment configuration.",
      ],
    });
    expect(() => validateStripeDeliveredWebhookProofForRun(stagingEnv)).toThrow(
      /STRIPE_WEBHOOK_DELIVERY_EVIDENCE_REFERENCE/,
    );

    expect(
      envReport({
        ...stagingEnv,
        STRIPE_WEBHOOK_DELIVERY_EVIDENCE_REFERENCE: "STAGING-STRIPE-WEBHOOKS-2026-06-01",
      }),
    ).toMatchObject({
      readinessErrors: [],
      stripeDeliveredWebhookProof: {
        required: true,
        status: "provided",
        paymentWebhookDeliveryEventId: null,
        connectWebhookDeliveryEventId: null,
        evidenceReference: "STAGING-STRIPE-WEBHOOKS-2026-06-01",
      },
    });
  });

  it("requires an explicit production proof reference before live-key smoke runs", () => {
    const liveEnv = {
      PLATFORM_API_BASE_URL: "https://chasesets.com",
      STRIPE_SECRET_KEY: "sk_live_123",
      STRIPE_PUBLISHABLE_KEY: "pk_live_123",
      STRIPE_WEBHOOK_SECRET: "whsec_live",
      STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_connect_live",
    };

    expect(envReport(liveEnv)).toMatchObject({
      stripeKeyMode: "live",
      testModeKeysLikely: false,
      liveModeKeysLikely: true,
      liveModeAllowed: false,
      readinessErrors: ["Set STRIPE_MONEY_SMOKE_ALLOW_LIVE=true before running this smoke test with Stripe live keys."],
    });
    expect(() => validateStripeKeyModeForRun(liveEnv)).toThrow(/STRIPE_MONEY_SMOKE_ALLOW_LIVE=true/);
    expect(() =>
      validateStripeKeyModeForRun({
        ...liveEnv,
        STRIPE_MONEY_SMOKE_ALLOW_LIVE: "true",
      }),
    ).toThrow(/PRODUCTION_STRIPE_MONEY_OPERATIONS_REFERENCE/);
    expect(() =>
      validateStripeKeyModeForRun({
        ...liveEnv,
        STRIPE_MONEY_SMOKE_ALLOW_LIVE: "true",
        PRODUCTION_STRIPE_MONEY_OPERATIONS_REFERENCE: "STRIPE-LIVE-PROOF-2026-05-30",
      }),
    ).not.toThrow();
  });

  it("reports check-env readiness errors for live keys until all production proof safeguards are present", () => {
    const liveReadyEnv = {
      PLATFORM_API_BASE_URL: "https://marketplace.chasesets.com",
      STRIPE_SECRET_KEY: "sk_live_123",
      STRIPE_PUBLISHABLE_KEY: "pk_live_123",
      STRIPE_WEBHOOK_SECRET: "whsec_live",
      STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_connect_live",
      STRIPE_MONEY_SMOKE_ALLOW_LIVE: "true",
      PRODUCTION_MARKETPLACE_PROOF_REFERENCE: "PRODUCTION-PROOF-2026-05-30",
    };

    expect(envReport(liveReadyEnv)).toMatchObject({
      missing: [],
      readinessErrors: [],
      stripeKeyMode: "live",
      liveModeAllowed: true,
    });

    expect(
      envReport({
        ...liveReadyEnv,
        STRIPE_SECRET_KEY: "sk_live_123",
        STRIPE_PUBLISHABLE_KEY: "pk_test_123",
      }).readinessErrors,
    ).toContain("This smoke test requires matching Stripe test keys or matching Stripe live keys.");
  });

  it("rejects unsigned payment and money movement webhooks in edge checks", async () => {
    const calls = [];
    await expect(
      runEdgeCheck("https://api.preview.test", {
        fetchImpl: createSmokeFetch(calls),
      }),
    ).resolves.toEqual({
      health: "ok",
      unsignedPaymentWebhookRejected: true,
      unsignedMoneyMovementWebhookRejected: true,
      signedPaymentWebhookAccepted: false,
      signedMoneyMovementWebhookAccepted: false,
      webhookChecks: {
        signedProbe: {
          unsignedPaymentWebhookRejected: true,
          unsignedMoneyMovementWebhookRejected: true,
          signedPaymentWebhookAccepted: false,
          signedMoneyMovementWebhookAccepted: false,
        },
        stripeDelivered: {
          required: false,
          status: "not-provided",
          paymentWebhookDeliveryEventId: null,
          connectWebhookDeliveryEventId: null,
          evidenceReference: null,
        },
      },
    });

    expect(calls.map((call) => new URL(call.url).pathname)).toContain("/api/payments/provider/webhooks");
    expect(calls.map((call) => new URL(call.url).pathname)).toContain(
      "/api/settlement/provider/money-movement/webhooks",
    );
  });

  it("accepts correctly signed payment and money movement webhook probes in edge checks", async () => {
    const calls = [];
    await expect(
      runEdgeCheck("https://api.preview.test", {
        fetchImpl: createSmokeFetch(calls),
        env: {
          STRIPE_WEBHOOK_SECRET: "whsec_payment_test",
          STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_connect_test",
        },
      }),
    ).resolves.toMatchObject({
      signedPaymentWebhookAccepted: true,
      signedMoneyMovementWebhookAccepted: true,
    });

    const paymentWebhookCalls = calls.filter(
      (call) => new URL(call.url).pathname === "/api/payments/provider/webhooks",
    );
    const moneyMovementWebhookCalls = calls.filter(
      (call) => new URL(call.url).pathname === "/api/settlement/provider/money-movement/webhooks",
    );
    expect(paymentWebhookCalls).toHaveLength(2);
    expect(moneyMovementWebhookCalls).toHaveLength(2);
    expect(JSON.parse(paymentWebhookCalls[1].init.body)).toMatchObject({
      type: "product.created",
    });
    expect(JSON.parse(moneyMovementWebhookCalls[1].init.body)).toMatchObject({
      type: "product.created",
    });
  });

  it("covers seller health, balance-credit checkout, embedded setup, preview, and requested payout", async () => {
    const calls = [];
    const result = await runSellerFlow("https://api.preview.test", {
      fetchImpl: createSmokeFetch(calls),
      env: {
        ...platformAdminEnv,
        PLATFORM_API_AUTHORIZATION: "Bearer preview",
        SMOKE_ORDER_IDS: "ord_1,ord_2",
        SMOKE_BALANCE_CREDIT_AMOUNT: "10.00",
        SMOKE_CREATE_PAYMENT: "true",
        SMOKE_REQUEST_PAYOUT: "true",
      },
    });

    expect(result).toMatchObject({
      walletBalanceCreditAvailable: true,
      settlementProviderHealth: "ok",
      providerIdempotencySurfaces: "ok",
      checkout: {
        createPayment: "ok",
        paymentId: "pay_smoke",
        processorPaymentKind: "balance-credit",
      },
      setupPage: {
        status: "ok",
        statusCode: 200,
      },
      embeddedSetupSession: {
        status: "created",
        providerReference: "acct_embedded_smoke",
        clientSecretPresent: true,
        components: ["payout-setup"],
        expiresAt: "2026-06-01T15:00:00.000Z",
      },
      readinessRefresh: {
        status: "ok",
        readinessStatus: "ready",
        providerReference: "acct_embedded_smoke",
        payoutAccountDashboard: "none",
        lossesCollector: "application",
        feesCollector: "application",
        requirementsCollector: "application",
        requirementsCount: 0,
      },
      embeddedDashboardNone: {
        status: "verified",
        providerReference: "acct_embedded_smoke",
        accountSessionCreated: true,
        component: "payout-setup",
        payoutAccountDashboard: "none",
        lossesCollector: "application",
        feesCollector: "application",
        requirementsCollector: "application",
      },
      payoutPreview: {
        status: "available",
        canRequest: true,
      },
      payoutRequest: {
        status: "ok",
        payoutId: "po_smoke",
      },
    });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual(
      expect.arrayContaining([
        "/api/settlement/account-status",
        "/api/marketplace/account/checkout/status",
        "/api/marketplace/account/payments",
        "/api/settlement/payout-setup/embedded-session",
        "/api/settlement/payouts",
      ]),
    );
    const refreshCall = calls.find((call) => new URL(call.url).pathname === "/api/settlement/payout-setup/refresh");
    expect(JSON.parse(refreshCall.init.body)).toMatchObject({
      providerReference: "acct_embedded_smoke",
    });
    expect(JSON.stringify(result)).not.toContain("acs_embedded_smoke_secret");
  });

  it("fails seller flow when embedded setup refresh reports Express dashboard posture", async () => {
    const calls = [];
    await expect(
      runSellerFlow("https://api.preview.test", {
        fetchImpl: async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path === "/api/settlement/payout-setup/refresh") {
            return jsonResponse({
              account_id: "acc_smoke_seller",
              status: "pending",
              provider_reference: "acct_embedded_smoke",
              payout_account_dashboard: "express",
              losses_collector: "application",
              fees_collector: "application",
              requirements_collector: "stripe",
              requirements: ["external_account"],
            });
          }
          return createSmokeFetch(calls)(url, init);
        },
        env: {
          ...platformAdminEnv,
          PLATFORM_API_AUTHORIZATION: "Bearer preview",
          SMOKE_PAYOUT_READINESS_ATTEMPTS: "1",
        },
      }),
    ).rejects.toThrow(/dashboard posture to be none, got express/);
  });

  it("fails seller flow when embedded setup refresh does not match the Account Session provider reference", async () => {
    const calls = [];
    await expect(
      runSellerFlow("https://api.preview.test", {
        fetchImpl: async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path === "/api/settlement/payout-setup/refresh") {
            return jsonResponse({
              account_id: "acc_smoke_seller",
              status: "ready",
              provider_reference: "acct_stale_readiness",
              payout_account_dashboard: "none",
              losses_collector: "application",
              fees_collector: "application",
              requirements_collector: "application",
              requirements: [],
            });
          }
          return createSmokeFetch(calls)(url, init);
        },
        env: {
          ...platformAdminEnv,
          PLATFORM_API_AUTHORIZATION: "Bearer preview",
          SMOKE_PAYOUT_READINESS_ATTEMPTS: "1",
        },
      }),
    ).rejects.toThrow(/to match embedded Account Session providerReference acct_embedded_smoke/);
  });

  it("fails seller flow when embedded setup refresh reports Stripe-owned requirements collection", async () => {
    const calls = [];
    await expect(
      runSellerFlow("https://api.preview.test", {
        fetchImpl: async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path === "/api/settlement/payout-setup/refresh") {
            return jsonResponse({
              account_id: "acc_smoke_seller",
              status: "pending",
              provider_reference: "acct_embedded_smoke",
              payout_account_dashboard: "none",
              losses_collector: "application",
              fees_collector: "application",
              requirements_collector: "stripe",
              requirements: ["external_account"],
            });
          }
          return createSmokeFetch(calls)(url, init);
        },
        env: {
          ...platformAdminEnv,
          PLATFORM_API_AUTHORIZATION: "Bearer preview",
          SMOKE_PAYOUT_READINESS_ATTEMPTS: "1",
        },
      }),
    ).rejects.toThrow(/requirements collector to be application, got stripe/);
  });

  it("retries payout setup refresh until embedded dashboard-none readiness is projected", async () => {
    const calls = [];
    let refreshAttempts = 0;
    const result = await runSellerFlow("https://api.preview.test", {
      fetchImpl: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/settlement/payout-setup/refresh") {
          refreshAttempts += 1;
          if (refreshAttempts === 1) {
            return jsonResponse({
              account_id: "acc_smoke_seller",
              status: "not-started",
              provider_reference: null,
              payout_account_dashboard: "unknown",
              losses_collector: "unknown",
              fees_collector: "unknown",
              requirements_collector: "unknown",
              requirements: [],
            });
          }
        }
        return createSmokeFetch(calls)(url, init);
      },
      env: {
        ...platformAdminEnv,
        PLATFORM_API_AUTHORIZATION: "Bearer preview",
        SMOKE_PAYOUT_READINESS_ATTEMPTS: "2",
        SMOKE_PAYOUT_READINESS_RETRY_DELAY_MS: "1",
      },
    });

    expect(refreshAttempts).toBe(2);
    expect(calls.filter((call) => new URL(call.url).pathname === "/api/settlement/payout-setup/refresh")).toHaveLength(
      1,
    );
    expect(result.embeddedDashboardNone).toMatchObject({
      status: "verified",
      providerReference: "acct_embedded_smoke",
      payoutAccountDashboard: "none",
      lossesCollector: "application",
      feesCollector: "application",
      requirementsCollector: "application",
    });
  });

  it("fails seller flow when the payout setup page route does not load", async () => {
    const calls = [];
    await expect(
      runSellerFlow("https://marketplace.preview.test", {
        fetchImpl: async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path === "/account/payouts/setup") {
            return jsonResponse({ error: { code: "not_found" } }, 404);
          }
          return createSmokeFetch(calls)(url, init);
        },
        env: {
          ...platformAdminEnv,
          PLATFORM_API_AUTHORIZATION: "Bearer preview",
        },
      }),
    ).rejects.toThrow(/payout setup page/);
  });

  it("skips only the payout setup page when the workflow says there is no marketplace web app", async () => {
    const calls = [];
    const pages = [];
    const result = await runSellerFlow("https://marketplace.preview.test", {
      fetchImpl: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/account/payouts/setup") {
          pages.push(path);
          return jsonResponse({ error: { code: "not_found" } }, 404);
        }
        return createSmokeFetch(calls)(url, init);
      },
      env: {
        ...platformAdminEnv,
        PLATFORM_API_AUTHORIZATION: "Bearer preview",
        STRIPE_MONEY_SMOKE_MARKETPLACE_WEB: "absent",
      },
    });

    expect(pages).toEqual([]);
    expect(result.setupPage).toEqual({ status: "skipped", reason: "STRIPE_MONEY_SMOKE_MARKETPLACE_WEB=absent" });
    // Every API and Stripe leg still runs.
    expect(result.embeddedSetupSession).toBeTruthy();
    expect(result.readinessRefresh).toBeTruthy();
    expect(result.checkout).toBeTruthy();
    expect(result.walletFunding).toBeTruthy();
  });

  it("refuses any other STRIPE_MONEY_SMOKE_MARKETPLACE_WEB value instead of skipping the page", async () => {
    const calls = [];
    await expect(
      runSellerFlow("https://marketplace.preview.test", {
        fetchImpl: createSmokeFetch(calls),
        env: {
          ...platformAdminEnv,
          PLATFORM_API_AUTHORIZATION: "Bearer preview",
          STRIPE_MONEY_SMOKE_MARKETPLACE_WEB: "absnet",
        },
      }),
    ).rejects.toThrow(/must be "absent" or unset/);
  });

  it("reports safe payout preview blocking reasons without requesting a payout", async () => {
    const calls = [];
    const result = await runSellerFlow("https://marketplace.preview.test", {
      fetchImpl: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/settlement/payouts/preview") {
          return jsonResponse({
            can_request: false,
            unavailable_reasons: ["payout-setup-incomplete"],
            unavailable_reason_details: [
              {
                code: "payout-setup-incomplete",
                message: "Finish payout setup before requesting payouts.",
              },
            ],
          });
        }
        return createSmokeFetch(calls)(url, init);
      },
      env: {
        ...platformAdminEnv,
        PLATFORM_API_AUTHORIZATION: "Bearer preview",
        SMOKE_REQUEST_PAYOUT: "false",
      },
    });

    expect(result.payoutPreview).toMatchObject({
      status: "blocked",
      canRequest: false,
      unavailableReasons: ["payout-setup-incomplete"],
      unavailableReasonDetails: [
        {
          code: "payout-setup-incomplete",
          message: "Finish payout setup before requesting payouts.",
        },
      ],
    });
    expect(calls.map((call) => new URL(call.url).pathname)).not.toContain("/api/settlement/payouts");
  });

  it("can sign in with preview admin credentials when no bearer or cookie is supplied", async () => {
    const calls = [];
    const result = await runSellerFlow("https://marketplace.preview.test", {
      fetchImpl: createSmokeFetch(calls),
      env: {
        PLATFORM_AUTH_BASE_URL: "https://admin.preview.test",
        PLATFORM_ADMIN_EMAIL: "admin@example.test",
        PLATFORM_ADMIN_PASSWORD: "correct horse battery staple",
      },
    });

    expect(result.accountStatus).toBe("ok");
    expect(calls[0]).toMatchObject({
      url: "https://admin.preview.test/api/auth/password-sign-in",
    });
    const accountStatusCall = calls.find(
      (call) => call.url === "https://marketplace.preview.test/api/settlement/account-status",
    );
    expect(accountStatusCall.init.headers.get("Authorization")).toBe("Bearer session_admin");
  });

  it("uses platform admin bearer only for reconcile reads and the registered seller bearer for seller operations", async () => {
    const calls = [];
    const result = await runSellerFlow("https://marketplace.preview.test", {
      fetchImpl: createSmokeFetch(calls, { sellerBearer: "Bearer session_seller" }),
      env: {
        PLATFORM_AUTH_BASE_URL: "https://marketplace.preview.test",
        PLATFORM_ADMIN_EMAIL: "admin@example.test",
        PLATFORM_ADMIN_PASSWORD: "correct horse battery staple",
        SMOKE_REGISTER_SELLER: "true",
        SMOKE_SELLER_EMAIL: "stripe-smoke@example.test",
        SMOKE_ORDER_IDS: "ord_1",
        SMOKE_CREATE_PAYMENT: "true",
        SMOKE_REQUEST_PAYOUT: "true",
      },
    });

    expect(result).toMatchObject({
      accountStatus: "ok",
      readiness: "ok",
      settlementProviderHealth: "ok",
      providerIdempotencySurfaces: "ok",
      platformBalanceForecast: "ok",
      checkout: { createPayment: "ok" },
      setupPage: { status: "ok" },
      embeddedDashboardNone: { status: "verified" },
      payoutPreview: { status: "available" },
      payoutRequest: { status: "ok" },
    });
    expect(
      calls
        .filter(
          ({ url, init }) =>
            !new URL(url).pathname.startsWith("/api/identity/") &&
            !new URL(url).pathname.startsWith("/api/platform/") &&
            new Headers(init.headers).get("Authorization") === "Bearer session_admin",
        )
        .map(({ url }) => new URL(url).pathname),
    ).toEqual([
      "/api/settlement/provider-health",
      "/api/settlement/payouts/provider-idempotency",
      "/api/settlement/payouts/platform-balance-forecast",
    ]);
  });

  it("can register a throwaway preview seller before running the seller flow", async () => {
    const calls = [];
    const result = await runSellerFlow("https://marketplace.preview.test", {
      fetchImpl: createSmokeFetch(calls),
      env: {
        PLATFORM_AUTH_BASE_URL: "https://marketplace.preview.test",
        PLATFORM_ADMIN_EMAIL: "admin@example.test",
        PLATFORM_ADMIN_PASSWORD: "correct horse battery staple",
        SMOKE_REGISTER_SELLER: "true",
        SMOKE_SELLER_EMAIL: "stripe-smoke@example.test",
      },
    });

    expect(result.accountStatus).toBe("ok");
    expect(calls.slice(0, 6).map((call) => new URL(call.url).pathname)).toEqual([
      "/api/auth/password-sign-in",
      "/api/identity/current-actor-display",
      "/api/identity/invitations",
      "/api/platform/projections/refresh",
      "/api/auth/registration-consent",
      "/api/auth/register",
    ]);
    const invitationBody = JSON.parse(calls[2].init.body);
    expect(invitationBody).toMatchObject({
      accountId: "acc_platform_admin",
      email: "stripe-smoke@example.test",
      roleKey: "viewer",
    });
    expect(invitationBody.invitationId).toMatch(/^ivt_stripe_money_smoke_/);
    // The smoke test submits the resolution it was handed and names no policy
    // version of its own -- the recorded versions come from the mint alone.
    const registrationBody = JSON.parse(calls[5].init.body);
    expect(registrationBody).toMatchObject({
      email: "stripe-smoke@example.test",
      displayName: "Stripe Preview Smoke stripe smoke",
      registrationConsent: {
        affirmed: false,
        resolution: {
          bundleKey: "registration",
          requirements: [],
          signature: "server-minted-test-signature",
        },
      },
    });
    expect(registrationBody).not.toHaveProperty("consents");
    const sellerSignInCall = calls.find((call) => {
      if (call.url !== "https://marketplace.preview.test/api/auth/password-sign-in") {
        return false;
      }
      return JSON.parse(call.init.body).email === "stripe-smoke@example.test";
    });
    expect(sellerSignInCall).toBeUndefined();
    const accountStatusCall = calls.find(
      (call) => call.url === "https://marketplace.preview.test/api/settlement/account-status",
    );
    expect(accountStatusCall.init.headers.get("Authorization")).toBe("Bearer session_seller");
  });

  it("agrees to the registration terms the server asks for, as it was shown them", async () => {
    const calls = [];
    const terms = [
      { policyKey: "terms-of-service", version: "v2", href: "/terms" },
      { policyKey: "privacy-policy", version: "v1", href: "/legal/privacy-notice" },
    ];
    const result = await runSellerFlow("https://marketplace.preview.test", {
      fetchImpl: createSmokeFetch(calls, { terms }),
      env: {
        PLATFORM_AUTH_BASE_URL: "https://marketplace.preview.test",
        PLATFORM_ADMIN_EMAIL: "admin@example.test",
        PLATFORM_ADMIN_PASSWORD: "correct horse battery staple",
        SMOKE_REGISTER_SELLER: "true",
        SMOKE_SELLER_EMAIL: "stripe-smoke@example.test",
        SMOKE_SELLER_PASSWORD: "preview smoke password",
      },
    });

    expect(result.accountStatus).toBe("ok");
    const registration = calls.find((call) => new URL(call.url).pathname === "/api/auth/register");
    expect(JSON.parse(registration.init.body).registrationConsent).toEqual({
      affirmed: true,
      resolution: {
        bundleKey: "registration",
        requirements: terms,
        resolvedAt: "2026-07-25T00:00:00.000Z",
        signature: "server-minted-test-signature",
      },
    });
  });

  it("waits for throwaway seller invitation projection catch-up before registration", async () => {
    const calls = [];
    let refreshCount = 0;
    const fetchImpl = async (url, init = {}) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/platform/projections/refresh") {
        refreshCount += 1;
        calls.push({ url: String(url), init });
        return jsonResponse({
          projectionGroups: [
            {
              targetContextName: "auth",
              projectionName: "auth-identity-invitation-projection",
              subscriptions: [{ sourceContextName: "identity", lastGlobalPosition: refreshCount === 1 ? "41" : "42" }],
            },
          ],
        });
      }
      return createSmokeFetch(calls)(url, init);
    };

    const result = await runSellerFlow("https://marketplace.preview.test", {
      fetchImpl,
      env: {
        PLATFORM_AUTH_BASE_URL: "https://marketplace.preview.test",
        PLATFORM_ADMIN_EMAIL: "admin@example.test",
        PLATFORM_ADMIN_PASSWORD: "correct horse battery staple",
        SMOKE_REGISTER_SELLER: "true",
        SMOKE_SELLER_EMAIL: "stripe-smoke@example.test",
        SMOKE_INVITATION_PROJECTION_TIMEOUT_MS: "1000",
        SMOKE_INVITATION_PROJECTION_POLL_MS: "1",
      },
    });

    expect(result.accountStatus).toBe("ok");
    expect(calls.slice(0, 7).map((call) => new URL(call.url).pathname)).toEqual([
      "/api/auth/password-sign-in",
      "/api/identity/current-actor-display",
      "/api/identity/invitations",
      "/api/platform/projections/refresh",
      "/api/platform/projections/refresh",
      "/api/auth/registration-consent",
      "/api/auth/register",
    ]);
  });

  it("uses Terraform admin credential fallbacks when registering a throwaway seller", async () => {
    const calls = [];
    const result = await runSellerFlow("https://marketplace.preview.test", {
      fetchImpl: createSmokeFetch(calls, { sellerBearer: "Bearer session_seller" }),
      env: {
        PLATFORM_AUTH_BASE_URL: "https://marketplace.preview.test",
        TF_VAR_platform_admin_email: "admin@example.test",
        TF_VAR_platform_admin_password: "correct horse battery staple",
        SMOKE_REGISTER_SELLER: "true",
        SMOKE_SELLER_EMAIL: "stripe-smoke@example.test",
      },
    });

    expect(result.accountStatus).toBe("ok");
    expect(calls.slice(0, 6).map((call) => new URL(call.url).pathname)).toEqual([
      "/api/auth/password-sign-in",
      "/api/identity/current-actor-display",
      "/api/identity/invitations",
      "/api/platform/projections/refresh",
      "/api/auth/registration-consent",
      "/api/auth/register",
    ]);
  });

  it("requires platform admin credentials even when a seller bearer is already supplied", async () => {
    const calls = [];
    await expect(
      runSellerFlow("https://marketplace.preview.test", {
        fetchImpl: createSmokeFetch(calls),
        env: { PLATFORM_API_AUTHORIZATION: "Bearer session_seller" },
      }),
    ).rejects.toThrow(
      "Missing PLATFORM_ADMIN_EMAIL or TF_VAR_platform_admin_email, PLATFORM_ADMIN_PASSWORD or TF_VAR_platform_admin_password.",
    );
    expect(calls).toEqual([]);
  });

  it("fails before seller registration when invitation admin credentials are missing", async () => {
    const calls = [];

    await expect(
      runSellerFlow("https://marketplace.preview.test", {
        fetchImpl: createSmokeFetch(calls),
        env: {
          PLATFORM_AUTH_BASE_URL: "https://marketplace.preview.test",
          SMOKE_REGISTER_SELLER: "true",
          SMOKE_SELLER_EMAIL: "stripe-smoke@example.test",
        },
      }),
    ).rejects.toThrow(
      "Missing PLATFORM_ADMIN_EMAIL or TF_VAR_platform_admin_email, PLATFORM_ADMIN_PASSWORD or TF_VAR_platform_admin_password.",
    );

    expect(calls.map((call) => new URL(call.url).pathname)).not.toContain("/api/auth/register");
  });

  it("names the internal secret when the registration consent cannot be resolved", async () => {
    const answers = createSmokeFetch([], { sellerBearer: "Bearer session_seller" });

    await expect(
      runSellerFlow("https://marketplace.preview.test", {
        fetchImpl: async (url, init) =>
          new URL(url).pathname === "/api/auth/registration-consent" ? jsonResponse({}, 500) : answers(url, init),
        env: {
          PLATFORM_AUTH_BASE_URL: "https://marketplace.preview.test",
          TF_VAR_platform_admin_email: "admin@example.test",
          TF_VAR_platform_admin_password: "correct horse battery staple",
          SMOKE_REGISTER_SELLER: "true",
          SMOKE_SELLER_EMAIL: "stripe-smoke@example.test",
          SMOKE_SELLER_PASSWORD: "preview smoke password",
        },
      }),
    ).rejects.toThrow("PLATFORM_INTERNAL_AUTH_SECRET that is missing or the known development value");
  });
});

describe("marketplace web opt-out", () => {
  it("is set only by the workflows whose marketplace host routes only the API", () => {
    const workflows = readdirSync(".github/workflows").filter((name) => /\.ya?ml$/.test(name));
    const setting = workflows.filter((name) =>
      readFileSync(`.github/workflows/${name}`, "utf8").includes("STRIPE_MONEY_SMOKE_MARKETPLACE_WEB"),
    );
    // Staging (platform-production.yml's staging smoke and the representative commerce state)
    // and production keep loading the payout setup page from the Corten marketplace.
    expect(setting.sort()).toEqual(["platform-ephemeral-verification.yml", "platform-pr.yml"]);
    for (const name of setting) {
      const source = readFileSync(`.github/workflows/${name}`, "utf8");
      expect(source.match(/STRIPE_MONEY_SMOKE_MARKETPLACE_WEB: (\S+)/g)).toEqual([
        "STRIPE_MONEY_SMOKE_MARKETPLACE_WEB: absent",
      ]);
    }
  });
});

describe("offer pause probe", () => {
  const path = "/api/marketplace/account/offers/submitted/off_preview_smoke_missing/pause";
  const run = async (answers, env = { SMOKE_OFFER_PAUSE: "true" }) => {
    const calls = [];
    const others = createSmokeFetch(calls);
    const asked = [];
    const result = await runSellerFlow("https://marketplace.preview.test", {
      fetchImpl: async (url, init) => {
        if (new URL(String(url)).pathname !== path) return others(url, init);
        const [status, code, message = "words nobody should print"] =
          answers[Math.min(asked.length, answers.length - 1)];
        asked.push(init);
        return jsonResponse({ error: { code, message } }, status);
      },
      env: {
        ...platformAdminEnv,
        ...env,
        SMOKE_OFFER_PAUSE_RETRY_MS: "1",
        PLATFORM_AUTH_BASE_URL: "https://marketplace.preview.test",
        PLATFORM_API_AUTHORIZATION: "Bearer session_seller",
      },
    }).then(
      (value) => ({ offerPause: value.offerPause }),
      (error) => ({ error: error.message }),
    );
    return { ...result, asked, calls };
  };

  it("asks with the session the smoke already has, and again while no worker has reported in", async () => {
    const { offerPause, asked, calls } = await run([
      [503, "offer_lifecycle_closed"],
      [404, "not_found", "Submitted offer not found."],
    ]);
    expect(offerPause).toEqual({ status: "ok", attempts: 2 });
    expect(asked.map(({ method }) => method)).toEqual(["POST", "POST"]);
    expect(asked[0].headers.get("Authorization")).toBe("Bearer session_seller");
    const signIns = calls.filter(({ url }) => url.endsWith("/api/auth/password-sign-in"));
    expect(signIns).toHaveLength(1);
    expect(JSON.parse(signIns[0].init.body).email).toBe(platformAdminEnv.PLATFORM_ADMIN_EMAIL);
  });

  it.each([
    [500, "internal_error", 1],
    [404, "not_found", 1],
    [503, "service_unavailable", 1],
    [503, "offer_lifecycle_closed", 12],
  ])("fails with the status and code alone for %s %s", async (status, code, times) => {
    const { error, asked } = await run([[status, code]]);
    expect(error).toBe(`Expected to be told that the Offer to pause does not exist, got ${status} ${code}.`);
    expect(asked).toHaveLength(times);
  });

  it("runs only in pull request previews", async () => {
    const { offerPause, asked } = await run([[500, "internal_error"]], {});
    expect(offerPause).toBe("skipped");
    expect(asked).toHaveLength(0);
    const workflows = readdirSync(".github/workflows").filter((name) => /\.ya?ml$/.test(name));
    const setting = workflows.filter((name) =>
      readFileSync(`.github/workflows/${name}`, "utf8").includes("SMOKE_OFFER_PAUSE"),
    );
    expect(setting).toEqual(["platform-pr.yml"]);
    // Where the change is closed no API reaches the database it asks.
    const { envOverrides } = buildPlatformHelmPreviewValues().components["platform-api"];
    expect(envOverrides.CHASE_SETS_OFFER_LIFECYCLE_OPEN).toBe("true");
  });
});

describe("seller change probe", () => {
  const pause = "/api/marketplace/account/offers/submitted/off_preview_smoke_missing/pause";
  const limit = "/api/marketplace/account/order-capacity";
  const session = "/api/auth/session";
  const user = "/api/identity/users/usr_smoke_seller";
  const suspend = `${user}/suspend`;
  const verify = `${user}/contact-methods/usr_smoke_seller-primary-email/verify`;
  const register = "/api/auth/register";
  const host = "https://marketplace.staging.chasesets.com";
  const email = "stripe-staging+1-1@chasesets.test";
  const staging = {
    STRIPE_MONEY_SMOKE_ENVIRONMENT: "staging",
    SMOKE_REGISTER_SELLER: "true",
    SMOKE_SELLER_CHANGES: "warn",
    SMOKE_SELLER_CHANGES_STOP: "true",
    SMOKE_SELLER_EMAIL: email,
  };
  /** The seller this run registers. */
  const itself = {
    actor: { userId: "usr_smoke_seller", accountId: "acc_smoke_seller" },
    contact: { contactMethodId: "usr_smoke_seller-primary-email", type: "email", value: email, verifiedAt: null },
  };
  /** The one it registers to try again. Its ids begin like the first one's. */
  const second = {
    session: "Bearer session_seller_2",
    actor: { userId: "usr_smoke_seller_2", accountId: "acc_smoke_seller_2" },
    contact: {
      contactMethodId: "usr_smoke_seller_2-primary-email",
      type: "email",
      value: "stripe-staging+1-1-again@chasesets.test",
      verifiedAt: null,
    },
  };
  const ofSecond = (path) => path.replaceAll("usr_smoke_seller", "usr_smoke_seller_2");
  /** A seller whose page and permissions show a change only when they are read a second time. */
  const authorization = (init) => new Headers(init?.headers).get("Authorization");
  const run = async (env = {}, refuse = () => null, { baseUrl = host, seller = itself } = {}) => {
    const asked = [];
    const calls = [];
    const others = createSmokeFetch(calls);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let [stored, shown] = [null, null];
    let [confirmed, allowed] = [false, false];
    const identify = (pathname, init) => {
      const isSecond = pathname.startsWith(ofSecond(user)) || authorization(init) === second.session;
      const one = isSecond ? second : seller;
      const ids = isSecond ? ofSecond : (path) => path;
      if (pathname === ids(user)) {
        return jsonResponse({ user_id: ids("usr_smoke_seller"), contact_methods: [one.contact] }, 200);
      }
      if (pathname === ids(suspend)) {
        return jsonResponse({ id: ids("usr_smoke_seller"), version: 3, status: "suspended" }, 200);
      }
      if (pathname === ids(verify)) {
        confirmed = true;
        return jsonResponse({ id: ids("usr_smoke_seller"), version: 2, status: "active" }, 200);
      }
      const permissions = allowed ? ["listings.view", "listings.manage"] : ["listings.view"];
      allowed = confirmed;
      return jsonResponse({ actor: { ...one.actor, permissions } }, 200);
    };
    const registerAgain = () => {
      [stored, shown, confirmed, allowed] = [null, null, false, false];
      const { accountId } = second.actor;
      return jsonResponse({ type: "session-started", sessionToken: "session_seller_2", accountId }, 201);
    };
    const answer = (init) => {
      if (init.method === "GET") {
        const told = shown;
        shown = stored;
        return jsonResponse({ account_id: "acc_seller", max_open_orders: told }, 200);
      }
      stored = init.method === "POST" ? JSON.parse(init.body).maxOpenOrders : null;
      return jsonResponse({ accountId: "acc_seller", version: 1, maxOpenOrders: stored }, 200);
    };
    const result = await runSellerFlow(baseUrl, {
      fetchImpl: async (url, init) => {
        const { pathname } = new URL(String(url));
        const isUser = pathname.startsWith("/api/identity/users");
        const isOther = ![pause, limit, session].includes(pathname) && !isUser;
        if (!isOther) asked.push({ pathname, method: init.method, headers: init.headers });
        const refused = refuse(pathname, init?.method, init);
        if (refused === "unanswered") throw new TypeError("fetch failed");
        if (refused) {
          const [status, code] = refused;
          return jsonResponse({ error: { code, message: "words nobody should print" } }, status);
        }
        if (isOther) {
          const isRegisteredAgain = pathname === register && calls.some((one) => one.url.endsWith(register));
          const told = await others(url, init);
          return isRegisteredAgain ? registerAgain() : told;
        }
        if (pathname === session || isUser) return identify(pathname, init);
        return pathname === pause
          ? jsonResponse({ error: { code: "not_found", message: "Submitted offer not found." } }, 404)
          : answer(init);
      },
      env: {
        ...platformAdminEnv,
        ...staging,
        SMOKE_SELLER_CHANGES_RETRY_MS: "1",
        SMOKE_OFFER_PAUSE_RETRY_MS: "1",
        PLATFORM_AUTH_BASE_URL: baseUrl,
        ...env,
      },
    }).then(
      (value) => ({ told: JSON.stringify(value), ...value }),
      (error) => ({ told: error.message, error: error.message }),
    );
    const warnings = warn.mock.calls.map(([line]) => line);
    warn.mockRestore();
    return { ...result, asked, calls, stored, warnings };
  };

  it("confirms its own seller's email, sets the open order limit, reads it back and clears it", async () => {
    const { sellerChanges, sellerSuspension, asked: all, stored, warnings } = await run();
    expect(sellerChanges).toEqual({
      status: "ok",
      offerPause: { status: "ok", attempts: 1 },
      emailConfirmation: { status: "ok", readsUntilAllowed: 2 },
      orderLimit: { status: "ok", readsUntilSet: 2, readsUntilCleared: 2 },
    });
    const by = authorization;
    expect(all.slice(0, 6).map((one) => [one.method, one.pathname, by(one)])).toEqual([
      ["POST", pause, "Bearer session_seller"],
      ["GET", session, "Bearer session_seller"],
      ["GET", user, "Bearer session_admin"],
      ["POST", verify, "Bearer session_admin"],
      ["GET", session, "Bearer session_seller"],
      ["GET", session, "Bearer session_seller"],
    ]);
    expect(all.slice(-2).map((one) => [one.method, one.pathname, by(one)])).toEqual([
      ["GET", session, "Bearer session_seller"],
      ["POST", suspend, "Bearer session_admin"],
    ]);
    expect(sellerSuspension).toEqual({ status: "ok" });
    expect(warnings).toEqual([]);
    const asked = all.slice(6, -2);
    expect(asked.every((one) => one.pathname === limit && by(one) === "Bearer session_seller")).toBe(true);
    expect(asked.map(({ method }) => method)).toEqual(["POST", "GET", "GET", "DELETE", "GET", "GET"]);
    expect(stored).toBeNull();
    const names = asked.map(({ headers }) => headers.get("Idempotency-Key")).filter(Boolean);
    expect(new Set(names).size).toBe(2);
    for (const name of names) expect(name).toMatch(/^[A-Za-z0-9_-]{22,128}$/);
  });

  const outside = "Refusing to confirm the email of a seller outside staging.";
  const unowned = "Refusing to confirm the email of a seller this run did not register.";
  const unknown = "Refusing to confirm an email the registered seller does not have.";
  const kept = (reason) => [
    `::warning title=Staging smoke seller not suspended::Refusing to suspend a seller ${reason}`,
  ];
  const elsewhere = kept("outside staging.");
  const others = kept("this run did not register.");
  it.each([
    ["production", { baseUrl: "https://marketplace.chasesets.com" }, {}, outside, [], elsewhere],
    ["a preview", { baseUrl: "https://pr-1-marketplace.preview.chasesets.com" }, {}, outside, [], elsewhere],
    ["a host that only looks like it", { baseUrl: `${host}.example.com` }, {}, outside, [], elsewhere],
    ["staging without TLS", { baseUrl: "http://marketplace.staging.chasesets.com" }, {}, outside, [], elsewhere],
    [
      "an address somebody may read",
      {},
      { SMOKE_SELLER_EMAIL: "someone.test@example.com" },
      "Refusing to confirm the email of a seller whose email does not end in .test.",
      [],
      kept("whose email does not end in .test."),
    ],
    [
      "another account's user",
      { seller: { ...itself, actor: { userId: "usr_other", accountId: "acc_other" } } },
      {},
      unowned,
      [session, session],
      others,
    ],
    [
      "nobody",
      { seller: { ...itself, actor: { accountId: "acc_smoke_seller" } } },
      {},
      unowned,
      [session, session],
      others,
    ],
    [
      "another address",
      { seller: { ...itself, contact: { ...itself.contact, value: "other@chasesets.test" } } },
      {},
      unknown,
      [session, user, session, suspend],
      [],
    ],
  ])("confirms nothing for %s, and names no user", async (_, more, env, reason, after, told) => {
    const { error, asked, warnings } = await run(env, () => null, more);
    expect(error).toBe(reason);
    expect(asked.map(({ pathname }) => pathname)).toEqual([pause, ...after]);
    expect(warnings).toEqual(told);
  });

  it.each([session, user, verify])("tells a refusal of %s by its status and code alone", async (path) => {
    const { error } = await run({}, (asked) =>
      [path, ofSecond(path)].includes(asked) ? [500, "internal_error"] : null,
    );
    const step = "Expected [a-z' ]+ to return 200, got 500 internal_error\\.";
    const twice = "The staging seller changes failed for two new sellers\\.";
    expect(error).toMatch(new RegExp(`^${twice} First: ${step} Second: ${step}$`));
    expect(error).not.toMatch(/usr_|@|words nobody/);
  });

  const setting = (path, method) => path === limit && method === "POST";
  const reason = "Expected setting the open order limit to return 200, got 500 internal_error.";
  const warning = `::warning title=Staging seller changes::${reason}`;
  const suspended = ({ asked }) => asked.map(({ pathname }) => pathname).filter((path) => path.endsWith("/suspend"));
  const registered = ({ calls }) => calls.filter(({ url }) => url.endsWith(register));

  it("only warns where it is not told to stop the release, and tries once", async () => {
    const refuse = (...asked) => (setting(...asked) ? [500, "internal_error"] : null);
    for (const stop of ["", "false"]) {
      const ran = await run({ SMOKE_SELLER_CHANGES_STOP: stop }, refuse);
      expect(ran.sellerChanges).toEqual({ status: "failed", reason });
      expect(ran.warnings).toEqual([warning]);
      expect(registered(ran)).toHaveLength(1);
      expect(suspended(ran)).toEqual([suspend]);
    }
  });

  it("stops the release when a second new seller fails too, and suspends both", async () => {
    const ran = await run({}, (...asked) => (setting(...asked) ? [500, "internal_error"] : null));
    expect(ran.error).toBe(`The staging seller changes failed for two new sellers. First: ${reason} Second: ${reason}`);
    expect(ran.warnings).toEqual([warning]);
    expect(registered(ran)).toHaveLength(2);
    expect(suspended(ran)).toEqual([ofSecond(suspend), suspend]);
  });

  it.each([
    ["a refusal", [500, "internal_error"], reason],
    ["no answer", "unanswered", "No answer to POST /api/marketplace/account/order-capacity."],
  ])("goes on after %s when a second new seller makes every change", async (_, refusal, told) => {
    let refusals = 0;
    const ran = await run({}, (...asked) => (setting(...asked) && ++refusals === 1 ? refusal : null));
    expect(ran.error).toBeUndefined();
    expect(ran.sellerChanges).toMatchObject({
      status: "ok",
      orderLimit: { status: "ok" },
      firstTry: { status: "failed", reason: told },
      sellerSuspension: { status: "ok" },
    });
    expect(ran.warnings).toEqual([`::warning title=Staging seller changes::${told}`]);
    // The second seller does everything from the start. Nothing is sent again for the first.
    const changes = ran.asked.filter(({ method }) => method !== "GET");
    expect(changes.map((one) => [one.method, one.pathname, authorization(one)])).toEqual([
      ["POST", pause, "Bearer session_seller"],
      ["POST", verify, "Bearer session_admin"],
      ["POST", limit, "Bearer session_seller"],
      ["POST", pause, second.session],
      ["POST", ofSecond(verify), "Bearer session_admin"],
      ["POST", limit, second.session],
      ["DELETE", limit, second.session],
      ["POST", ofSecond(suspend), "Bearer session_admin"],
      ["POST", suspend, "Bearer session_admin"],
    ]);
    const emails = registered(ran).map(({ init }) => JSON.parse(init.body).email);
    expect(emails).toEqual([email, second.contact.value]);
  });

  it.each([
    ["at another host", {}, { baseUrl: "https://marketplace.chasesets.com" }],
    ["where it would register at another host", { PLATFORM_AUTH_BASE_URL: "https://marketplace.chasesets.com" }, {}],
    ["for an address somebody may read", { SMOKE_SELLER_EMAIL: "someone@example.com" }, {}],
  ])("registers no second seller %s", async (_, env, more) => {
    const ran = await run(env, (path) => (path === pause ? [500, "internal_error"] : null), more);
    expect(ran.error).toBe("Expected to be told that the Offer to pause does not exist, got 500 internal_error.");
    expect(registered(ran)).toHaveLength(1);
  });

  it("names the request that got no answer, and no user", async () => {
    const ran = await run({}, (path) => ([verify, ofSecond(verify)].includes(path) ? "unanswered" : null));
    const told = "No answer to POST /api/identity/users/:id/contact-methods/:id/verify.";
    expect(ran.error).toBe(`The staging seller changes failed for two new sellers. First: ${told} Second: ${told}`);
  });

  it.each([
    ["a refusal", [429, "rate_limited"], "POST /api/auth/register returned 429."],
    ["no answer", "unanswered", "No answer to POST /api/auth/register."],
  ])("tells of a second registration with %s only the request and the status", async (_, refusal, told) => {
    let registrations = 0;
    const ran = await run({}, (path, method) => {
      if (path === register && ++registrations === 2) return refusal;
      return setting(path, method) ? [500, "internal_error"] : null;
    });
    expect(ran.error).toBe(
      `The staging seller changes failed for two new sellers. First: ${reason} Second: Another seller could not be registered. Its last request: ${told}`,
    );
    expect(suspended(ran)).toEqual([suspend]);
  });

  it("gives each try a time limit, after which it asks nothing more", async () => {
    const ran = await run({ SMOKE_SELLER_CHANGES_TIMEOUT_MS: "500", SMOKE_OFFER_PAUSE_RETRY_MS: "2000" }, (path) =>
      path === pause ? [503, "offer_lifecycle_closed"] : null,
    );
    const told = `No answer to POST ${pause} in time.`;
    expect(ran.error).toBe(`The staging seller changes failed for two new sellers. First: ${told} Second: ${told}`);
    expect(ran.asked.filter(({ pathname }) => pathname === pause)).toHaveLength(2);
    expect(suspended(ran)).toEqual([ofSecond(suspend), suspend]);
  });

  it("goes on when the second seller is not suspended either, and says so", async () => {
    let refusals = 0;
    const ran = await run({}, (path, method) => {
      if (path.endsWith("/suspend")) return [500, "internal_error"];
      return setting(path, method) && ++refusals === 1 ? [500, "internal_error"] : null;
    });
    expect(ran.error).toBeUndefined();
    const unsuspended =
      "::warning title=Staging smoke seller not suspended::Expected suspending the registered seller to return 200, got 500 internal_error.";
    expect(ran.warnings).toEqual([warning, unsuspended, unsuspended]);
  });

  it.each([
    ["the first check", "/api/settlement/account-status"],
    ["the confirmation", verify],
    ["a check after the changes", "/api/settlement/payout-setup/embedded-session"],
  ])("suspends the seller when %s fails, and still fails", async (_, path) => {
    const { error, asked, warnings } = await run({}, (pathname) =>
      [path, ofSecond(path)].includes(pathname) ? [500, "internal_error"] : null,
    );
    expect(error).toContain("500");
    expect(error).not.toContain("suspend");
    expect(asked.at(-1)).toMatchObject({ pathname: suspend, method: "POST" });
    expect(asked.filter(({ pathname }) => pathname === suspend)).toHaveLength(1);
    expect(warnings.join()).not.toContain("not suspended");
  });

  it("suspends a seller it registered on staging also when it changes nothing", async () => {
    const { sellerChanges, sellerSuspension, asked } = await run({ SMOKE_SELLER_CHANGES: "" });
    expect(sellerChanges).toBe("skipped");
    expect(sellerSuspension).toEqual({ status: "ok" });
    expect(asked.map(({ pathname }) => pathname)).toEqual([session, suspend]);
  });

  it("only warns when the suspension fails, and names no user", async () => {
    const reason = "Expected suspending the registered seller to return 200, got 500 internal_error.";
    const refuse = (path) => (path === suspend ? [500, "internal_error"] : null);
    const { sellerChanges, sellerSuspension, warnings } = await run({}, refuse);
    expect(sellerChanges.status).toBe("ok");
    expect(sellerSuspension).toEqual({ status: "failed", reason });
    expect(warnings).toEqual([`::warning title=Staging smoke seller not suspended::${reason}`]);
  });

  it("lists a card only as a seller whose own changes passed at the first try", async () => {
    const disable = "/api/marketplace/account/listing-availability/disable";
    const env = { SMOKE_LISTING_CHANGES: "warn" };
    const isAsked = ({ calls }) => calls.some(({ url }) => url.endsWith(disable));
    // The API of these tests knows no listings, so the first change is asked for and fails.
    const ran = await run(env);
    expect(isAsked(ran)).toBe(true);
    expect(ran.listingChanges.status).toBe("failed");
    expect(ran.sellerSuspension).toEqual({ status: "ok" });

    let times = 0;
    const once = (path, method) => (path === limit && method === "POST" && times++ === 0 ? [502, "bad_gateway"] : null);
    const again = await run(env, once);
    expect(again.sellerChanges).toMatchObject({ status: "ok", firstTry: { status: "failed" } });
    expect(again.listingChanges.status).toBe("skipped");
    expect(isAsked(again)).toBe(false);
  });

  it("registers with a new random password each run and tells it nowhere", async () => {
    const passwords = [];
    for (const refuse of [() => null, (path) => (path === suspend ? [500, "internal_error"] : null)]) {
      const { calls, told, warnings } = await run({ SMOKE_SELLER_PASSWORD: "one from the settings" }, refuse);
      const sent = calls.filter(({ init }) => String(init.body ?? "").includes('"password"'));
      const registering = sent.filter(({ url }) => url.endsWith("/api/auth/register"));
      expect(registering).toHaveLength(1);
      const { password } = JSON.parse(registering[0].init.body);
      expect(password).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(sent.filter(({ init }) => init.body.includes(password))).toEqual(registering);
      expect([told, ...warnings].join()).not.toContain(password);
      passwords.push(password);
    }
    expect(new Set(passwords).size).toBe(2);
    const workflows = readdirSync(".github/workflows").filter((name) => /\.ya?ml$/.test(name));
    for (const name of workflows) {
      expect(readFileSync(`.github/workflows/${name}`, "utf8")).not.toContain("SMOKE_SELLER_PASSWORD");
    }
  });

  it("changes nothing outside staging or for a seller that was there before", async () => {
    for (const env of [
      { STRIPE_MONEY_SMOKE_ENVIRONMENT: "production" },
      { STRIPE_MONEY_SMOKE_ENVIRONMENT: "" },
      { PLATFORM_API_AUTHORIZATION: "Bearer session_seller" },
    ]) {
      const { sellerChanges, sellerSuspension, asked } = await run(env);
      expect(sellerChanges).toBe("skipped");
      expect(sellerSuspension).toBe("skipped");
      expect(asked).toHaveLength(0);
    }
    const workflows = readdirSync(".github/workflows").filter((name) => /\.ya?ml$/.test(name));
    const settings = workflows.flatMap((name) => {
      const source = readFileSync(`.github/workflows/${name}`, "utf8");
      return [...source.matchAll(/SMOKE_SELLER_CHANGES(?:_STOP)?: .+/g)].map(({ 0: line, index }) => [
        name,
        line,
        source.lastIndexOf("STRIPE_MONEY_SMOKE_ENVIRONMENT: staging", index) >
          source.lastIndexOf("STRIPE_MONEY_SMOKE_ENVIRONMENT: production", index),
      ]);
    });
    expect(settings).toEqual([
      ["platform-production.yml", "SMOKE_SELLER_CHANGES: warn", true],
      ["platform-production.yml", 'SMOKE_SELLER_CHANGES_STOP: "true"', true],
    ]);
  });
});
