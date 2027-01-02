import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStripeConnectMoneyMovementGateway } from "./index";
import { STRIPE_API_VERSION } from "@chase-sets/stripe-config";
import { isDefiniteProviderRefusal } from "@chase-sets/http/provider-errors";
import { createId, type AccountId } from "@chase-sets/primitives/typed-ids";

const originalFetch = globalThis.fetch;

/** A seller who joined just now, so Stripe can't have forgotten the key of an account made for them. */
const newSeller = createId("acc") as AccountId;
/** A seller who joined on 2016-07-30. */
const oldSeller = "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV" as AccountId;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function stripeSignature(rawBody: string, secret: string, timestamp = 1_776_000_000) {
  const signature = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  return `t=${timestamp},v1=${signature}`;
}

/** Answers for an account that has a bank account, so that a test needs only what it is about. */
function withDestination(answer: typeof fetch): typeof fetch {
  return async (input, init) =>
    String(input).endsWith("/external_accounts?limit=100")
      ? Response.json({
          data: [{ id: "ba_1", object: "bank_account", country: "US", currency: "usd", last4: "4242", status: "new" }],
          has_more: false,
        })
      : answer(input, init);
}

describe("money movement adapters", () => {
  it("pins Endive exactly", () => expect(STRIPE_API_VERSION).toBe("2026-10-28.endive"));

  it.each([
    ["invalid_address_cmra_address", "eventually_due", false],
    ["invalid_address_registered_agent_address", "eventually_due", false],
    ["invalid_address_cmra_address", "currently_due", true],
    ["invalid_address_registered_agent_address", "past_due", true],
    ["future_error", undefined, true],
  ])("maps %s with %s by deadline on retrieval and subscribed webhook", async (code, deadline, blocking) => {
    const now = Math.floor(Date.now() / 1000);
    globalThis.fetch = withDestination(
      vi.fn(async () =>
        Response.json({
          id: "acct_endive",
          dashboard: "none",
          requirements: {
            entries: [
              {
                reference: { type: "person", resource: "person_endive" },
                minimum_deadline: deadline ? { status: deadline } : undefined,
                errors: [{ code, description: "Provider verification error" }],
              },
            ],
          },
          configuration: {
            recipient: {
              capabilities: {
                stripe_balance: {
                  stripe_transfers: { status: "active" },
                  payouts: { status: "active" },
                },
              },
            },
          },
        }),
      ),
    );
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });
    const expected = {
      blockingRequirements: blocking ? ["identity_and_business"] : [],
      advisoryRequirements: blocking ? [] : ["identity_and_business"],
      payoutDestinationStatus: blocking ? "pending" : "ready",
    };
    await expect(
      adapter.refreshPayoutReadiness({ accountId: "acc_endive", providerReference: "acct_endive" }),
    ).resolves.toMatchObject(expected);
    const rawBody = JSON.stringify({
      id: "evt_endive",
      type: "v2.core.account[requirements].updated",
      created: new Date(now * 1000).toISOString(),
      related_object: { id: "acct_endive" },
    });
    await expect(
      adapter.parseMoneyMovementWebhook({ rawBody, signatureHeader: stripeSignature(rawBody, "whsec_test", now) }),
    ).resolves.toMatchObject({ readiness: expected });
  });

  it.each(["rejected", "rejected_fraud", "rejected_terms_of_service", "rejected_other"])(
    "keeps %s capabilities inactive without inventing remediable requirements",
    async (code) => {
      const now = Math.floor(Date.now() / 1000);
      globalThis.fetch = withDestination(
        vi.fn(async () =>
          Response.json({
            id: "acct_endive",
            requirements: { entries: [] },
            configuration: {
              recipient: {
                capabilities: {
                  stripe_balance: {
                    stripe_transfers: { status: "rejected", status_details: [{ code, resolution: "provide_info" }] },
                    payouts: { status: "rejected", status_details: [{ code, resolution: "provide_info" }] },
                  },
                },
              },
            },
          }),
        ),
      );
      const adapter = createStripeConnectMoneyMovementGateway({
        secretKey: "sk_test",
        webhookSecret: "whsec_test",
        apiBaseUrl: "https://stripe.test",
      });
      const expected = {
        transferCapabilityStatus: "inactive",
        payoutCapabilityStatus: "inactive",
        payoutDestinationStatus: "pending",
        blockingRequirements: [],
      };
      await expect(
        adapter.refreshPayoutReadiness({ accountId: "acc_endive", providerReference: "acct_endive" }),
      ).resolves.toMatchObject(expected);
      const rawBody = JSON.stringify({
        id: "evt_rejected",
        type: "v2.core.account.updated",
        created: new Date(now * 1000).toISOString(),
        related_object: { id: "acct_endive" },
      });
      await expect(
        adapter.parseMoneyMovementWebhook({ rawBody, signatureHeader: stripeSignature(rawBody, "whsec_test", now) }),
      ).resolves.toMatchObject({ readiness: expected });
    },
  );

  it.each(["rejected.platform_fraud", "rejected.platform_terms_of_service", "rejected.platform_other"])(
    "retains v1 platform rejection %s",
    async (disabled_reason) => {
      globalThis.fetch = vi.fn(async () =>
        Response.json({
          id: "acct_endive",
          payouts_enabled: false,
          capabilities: { transfers: "inactive" },
          requirements: { disabled_reason },
        }),
      );
      const adapter = createStripeConnectMoneyMovementGateway({
        secretKey: "sk_test",
        webhookSecret: "whsec_test",
        accountsApi: "v1",
        apiBaseUrl: "https://stripe.test",
      });
      await expect(
        adapter.refreshPayoutReadiness({ accountId: "acc_endive", providerReference: "acct_endive" }),
      ).resolves.toMatchObject({
        disabledReason: disabled_reason,
        payoutCapabilityStatus: "inactive",
        transferCapabilityStatus: "inactive",
      });
    },
  );
  it.each([
    ["12.34", "1234"],
    ["0.01", "1"],
    ["0.00", "0"],
    ["9999999999.99", "999999999999"],
  ])("sends exact minor units on transfers and payouts: %s", async (amount, expectedMinorUnits) => {
    const calls: Array<{ url: string; amount: string | null }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, amount: new URLSearchParams(String(init?.body)).get("amount") });
      return Response.json({ id: url.endsWith("/transfers") ? "tr_SYNTHETIC" : "po_SYNTHETIC" });
    });
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test_SYNTHETIC",
      webhookSecret: "whsec_SYNTHETIC",
      apiBaseUrl: "https://stripe.test",
    });
    const input = {
      payoutId: "pyo_SYNTHETIC" as never,
      accountId: "acc_SYNTHETIC" as never,
      providerReference: "acct_SYNTHETIC",
      amount,
      currencyCode: "usd" as const,
      idempotencyKey: "synthetic-payout-key",
    };

    await adapter.transferPlatformBalanceToConnectedAccount(input);
    await adapter.createConnectedAccountPayout(input);

    expect(calls).toEqual([
      { url: "https://stripe.test/v1/transfers", amount: expectedMinorUnits },
      { url: "https://stripe.test/v1/balance_settings", amount: null },
      { url: "https://stripe.test/v1/payouts", amount: expectedMinorUnits },
    ]);
    expect(readFileSync(new URL("./index.ts", import.meta.url), "utf8").match(/parseFloat/g)).toBeNull();
  });

  describe.each(["transferPlatformBalanceToConnectedAccount", "createConnectedAccountPayout"] as const)(
    "%s",
    (method) => {
      it.each(["12.505", "12abc", "1e3", "-1.00", "", "10000000000.00"])(
        "rejects non-canonical amounts before calling Stripe: %j",
        async (amount) => {
          const fetchMock = vi.fn(async () => Response.json({ id: "synthetic-provider-id" }));
          globalThis.fetch = fetchMock;
          const adapter = createStripeConnectMoneyMovementGateway({
            secretKey: "sk_test_SYNTHETIC",
            webhookSecret: "whsec_SYNTHETIC",
            apiBaseUrl: "https://stripe.test",
          });

          const error = await adapter[method]({
            payoutId: "pyo_SYNTHETIC" as never,
            accountId: "acc_SYNTHETIC" as never,
            providerReference: "acct_SYNTHETIC",
            amount,
            currencyCode: "usd",
            idempotencyKey: "synthetic-payout-key",
          }).then(
            () => null,
            (error: unknown) => error,
          );

          expect(fetchMock).not.toHaveBeenCalled();
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toBe(
            "Money amount must be a non-negative decimal at or below 9999999999.99.",
          );
        },
      );
    },
  );

  it("Stripe adapter creates Accounts v1 payout accounts with platform-held transfer readiness", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));
      if (String(input) === "https://stripe.test/v1/balance_settings") {
        expect(init?.method).toBe("POST");
        expect(init?.headers).toBeInstanceOf(Headers);
        const headers = init?.headers as Headers;
        expect(headers.get("Stripe-Account")).toBe("acct_v1");
        expect(headers.get("Idempotency-Key")).toBe("account-key:manual-payouts");
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (String(input) === "https://stripe.test/v1/accounts") {
        expect(init?.method).toBe("POST");
        expect(init?.headers).toBeInstanceOf(Headers);
        const headers = init?.headers as Headers;
        expect(headers.get("Stripe-Version")).toBe(STRIPE_API_VERSION);
        expect(headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
        expect(headers.get("Idempotency-Key")).toBe("account-key");
        const body = new URLSearchParams(String(init?.body));
        expect(body.get("country")).toBe("US");
        expect(body.get("email")).toBe("seller@example.test");
        expect(body.get("capabilities[transfers][requested]")).toBe("true");
        expect(body.get("controller[stripe_dashboard][type]")).toBe("none");
        expect(body.get("controller[losses][payments]")).toBe("application");
        expect(body.get("controller[fees][payer]")).toBe("application");
        expect(body.get("controller[requirement_collection]")).toBe("application");
        expect(body.get("metadata[chase_sets_account_id]")).toBe(newSeller);
        expect(body.get("metadata[funds_strategy]")).toBe("platform-held-on-demand-payout");
        expect(body.has("type")).toBe(false);

        return new Response(JSON.stringify({ id: "acct_v1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      expect(String(input)).toBe("https://stripe.test/v1/accounts/acct_v1");
      return new Response(
        JSON.stringify({
          id: "acct_v1",
          controller: {
            stripe_dashboard: { type: "none" },
            losses: { payments: "application" },
            fees: { payer: "application" },
            requirement_collection: "application",
          },
          capabilities: {
            transfers: "active",
          },
          payouts_enabled: true,
          requirements: { currently_due: [] },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    globalThis.fetch = fetchMock as typeof fetch;
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      accountsApi: "v1",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.ensurePayoutAccount({
        accountId: newSeller,
        currencyCode: "usd",
        contactEmail: " seller@example.test ",
        countryCode: "US",
        idempotencyKey: "account-key",
      }),
    ).resolves.toMatchObject({
      providerReference: "acct_v1",
      transferCapabilityStatus: "active",
      payoutCapabilityStatus: "active",
      payoutDestinationStatus: "ready",
      payoutAccountDashboard: "none",
      lossesCollector: "application",
      feesCollector: "application",
      requirementsCollector: "application",
      blockingRequirements: [],
    });
    expect(calls).toEqual([
      "https://stripe.test/v1/accounts",
      "https://stripe.test/v1/accounts/acct_v1",
      "https://stripe.test/v1/balance_settings",
    ]);
  });

  it("treats eventually-due-only requirements as advisory when payout capabilities are active", async () => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "acct_advisory",
            controller: {
              stripe_dashboard: { type: "none" },
              losses: { payments: "application" },
              fees: { payer: "application" },
              requirement_collection: "application",
            },
            capabilities: { transfers: "active" },
            payouts_enabled: true,
            requirements: { eventually_due: ["individual.verification.document"] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    ) as typeof fetch;
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      accountsApi: "v1",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.refreshPayoutReadiness({
        accountId: "acc_seller" as never,
        providerReference: "acct_advisory",
      }),
    ).resolves.toMatchObject({
      onboardingStatus: "complete",
      transferCapabilityStatus: "active",
      payoutCapabilityStatus: "active",
      payoutDestinationStatus: "ready",
      blockingRequirements: [],
      advisoryRequirements: ["individual.verification.document"],
    });
  });

  it("retains blocking requirement reason and deadline", async () => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            id: "acct_overdue",
            controller: {
              stripe_dashboard: { type: "none" },
              losses: { payments: "application" },
              fees: { payer: "application" },
              requirement_collection: "application",
            },
            capabilities: { transfers: "active" },
            payouts_enabled: false,
            requirements: {
              currently_due: ["individual.id_number"],
              past_due: ["external_account"],
              disabled_reason: "requirements.past_due",
              current_deadline: 1_783_872_000,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    ) as typeof fetch;
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      accountsApi: "v1",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.refreshPayoutReadiness({
        accountId: "acc_seller" as never,
        providerReference: "acct_overdue",
      }),
    ).resolves.toMatchObject({
      blockingRequirements: ["external_account", "individual.id_number"],
      advisoryRequirements: [],
      disabledReason: "requirements.past_due",
      requirementsDeadline: "2026-07-12T16:00:00.000Z",
    });
  });

  it("Stripe adapter maps incompatible Accounts v1 controller posture to provider-neutral blockers", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe("https://stripe.test/v1/accounts/acct_incompatible");
      return new Response(
        JSON.stringify({
          id: "acct_incompatible",
          controller: {
            stripe_dashboard: { type: "express" },
            losses: { payments: "stripe" },
            fees: { payer: "account" },
            requirement_collection: "stripe",
          },
          capabilities: {
            transfers: "active",
          },
          payouts_enabled: true,
          requirements: { currently_due: [] },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      accountsApi: "v1",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.refreshPayoutReadiness({
        accountId: "acc_seller" as never,
        providerReference: "acct_incompatible",
      }),
    ).resolves.toMatchObject({
      providerReference: "acct_incompatible",
      transferCapabilityStatus: "active",
      payoutCapabilityStatus: "active",
      payoutDestinationStatus: "pending",
      payoutAccountDashboard: "express",
      lossesCollector: "stripe",
      feesCollector: "unknown",
      requirementsCollector: "stripe",
      blockingRequirements: [
        "provider_dashboard_posture",
        "provider_fee_payer_posture",
        "provider_loss_liability_posture",
        "provider_requirement_collection_posture",
      ],
    });
  });

  it("Stripe adapter surfaces Accounts v1 provider errors without falling back to Accounts v2", async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      if (String(input).startsWith("https://stripe.test/v1/accounts?")) {
        return Response.json({ data: [], has_more: false });
      }
      expect(String(input)).toBe("https://stripe.test/v1/accounts");
      return new Response(
        JSON.stringify({
          error: {
            message: "controller.requirement_collection is not supported for this platform account.",
          },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      accountsApi: "v1",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.ensurePayoutAccount({
        accountId: newSeller,
        currencyCode: "usd",
        idempotencyKey: "provider-error-key",
      }),
    ).rejects.toMatchObject({
      name: "ProviderAdapterError",
      category: "capability_missing",
      providerStatus: 400,
      message: "controller.requirement_collection is not supported for this platform account.",
    });
    expect(calls.map((call) => call.split("?")[0])).toEqual([
      "https://stripe.test/v1/accounts",
      "https://stripe.test/v1/accounts",
    ]);
  });

  it("Stripe adapter requests Accounts v2 transfer and payout capabilities", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));
      if (String(input) === "https://stripe.test/v1/balance_settings") {
        expect(init?.method).toBe("POST");
        expect(init?.headers).toBeInstanceOf(Headers);
        const headers = init?.headers as Headers;
        expect(headers.get("Stripe-Account")).toBe("acct_123");
        expect(headers.get("Idempotency-Key")).toBe("account-key:manual-payouts");
        expect(String(init?.body)).toContain("payments%5Bpayouts%5D%5Bschedule%5D%5Binterval%5D=manual");
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (String(input) === "https://stripe.test/v2/core/accounts") {
        expect(init?.method).toBe("POST");
        expect(init?.headers).toBeInstanceOf(Headers);
        const headers = init?.headers as Headers;
        expect(headers.get("Stripe-Version")).toBe(STRIPE_API_VERSION);
        expect(headers.get("Content-Type")).toBe("application/json");
        expect(headers.get("Idempotency-Key")).toBe("account-key");
        expect(JSON.parse(String(init?.body))).toMatchObject({
          contact_email: "seller@example.test",
          identity: {
            country: "US",
          },
          metadata: {
            chase_sets_account_id: newSeller,
          },
          configuration: {
            recipient: {
              capabilities: {
                stripe_balance: {
                  stripe_transfers: { requested: true },
                },
              },
            },
          },
          defaults: {
            responsibilities: {
              fees_collector: "application",
              losses_collector: "application",
            },
          },
          dashboard: "none",
        });
        expect(JSON.parse(String(init?.body)).defaults.responsibilities).not.toHaveProperty("requirements_collector");

        return new Response(JSON.stringify({ id: "acct_123" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      expect(String(input)).toBe(
        "https://stripe.test/v2/core/accounts/acct_123?include%5B0%5D=configuration.recipient&include%5B1%5D=requirements&include%5B2%5D=defaults",
      );
      return new Response(
        JSON.stringify({
          id: "acct_123",
          dashboard: "none",
          defaults: {
            responsibilities: {
              fees_collector: "application",
              losses_collector: "application",
              requirements_collector: "application",
            },
          },
          requirements: { currently_due: [] },
          configuration: {
            recipient: {
              capabilities: {
                stripe_balance: {
                  stripe_transfers: { status: "active" },
                  payouts: { status: "active" },
                },
              },
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    globalThis.fetch = withDestination(fetchMock as typeof fetch);
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.ensurePayoutAccount({
        accountId: newSeller,
        currencyCode: "usd",
        contactEmail: "seller@example.test",
        countryCode: "US",
        idempotencyKey: "account-key",
      }),
    ).resolves.toMatchObject({
      providerReference: "acct_123",
      transferCapabilityStatus: "active",
      payoutCapabilityStatus: "active",
      payoutDestinationStatus: "ready",
      payoutAccountDashboard: "none",
      lossesCollector: "application",
      feesCollector: "application",
      requirementsCollector: "application",
    });
    expect(calls).toEqual([
      "https://stripe.test/v2/core/accounts",
      "https://stripe.test/v2/core/accounts/acct_123?include%5B0%5D=configuration.recipient&include%5B1%5D=requirements&include%5B2%5D=defaults",
      "https://stripe.test/v1/balance_settings",
    ]);
  });

  it("Stripe adapter creates embedded payout setup account sessions", async () => {
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input: String(input), init });

      if (String(input) === "https://stripe.test/v2/core/accounts/acct_123") {
        expect(init?.method).toBe("POST");
        expect(init?.headers).toBeInstanceOf(Headers);
        const headers = init?.headers as Headers;
        expect(headers.get("Stripe-Version")).toBe(STRIPE_API_VERSION);
        expect(headers.get("Content-Type")).toBe("application/json");
        expect(headers.get("Idempotency-Key")).toBe("embedded-setup-key:contact-email");
        expect(JSON.parse(String(init?.body))).toEqual({
          contact_email: "seller@example.test",
        });

        return new Response(JSON.stringify({ id: "acct_123" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (String(input) === "https://stripe.test/v1/account_sessions") {
        expect(init?.method).toBe("POST");
        expect(init?.headers).toBeInstanceOf(Headers);
        const headers = init?.headers as Headers;
        expect(headers.get("Stripe-Version")).toBe(STRIPE_API_VERSION);
        expect(headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
        expect(headers.get("Idempotency-Key")).toBe("embedded-setup-key");
        const body = new URLSearchParams(String(init?.body));
        expect(body.get("account")).toBe("acct_123");
        expect(body.get("components[account_onboarding][enabled]")).toBe("true");
        expect(body.get("components[account_onboarding][features][external_account_collection]")).toBe("true");
        expect(body.get("components[account_onboarding][features][disable_stripe_user_authentication]")).toBe("true");
        expect(body.get("components[notification_banner][enabled]")).toBe("true");
        expect([...body.keys()].some((key) => key.startsWith("components[account_management]"))).toBe(false);

        return new Response(
          JSON.stringify({
            client_secret: "acs_secret_setup",
            expires_at: 1_777_000_000,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      expect(String(input)).toBe(
        "https://stripe.test/v2/core/accounts/acct_123?include%5B0%5D=configuration.recipient&include%5B1%5D=requirements&include%5B2%5D=defaults",
      );
      return new Response(
        JSON.stringify({
          id: "acct_123",
          dashboard: "express",
          defaults: {
            responsibilities: {
              fees_collector: "application",
              losses_collector: "application",
              requirements_collector: "application",
            },
          },
          requirements: { currently_due: ["external_account"] },
          configuration: {
            recipient: {
              capabilities: {
                stripe_balance: {
                  stripe_transfers: { status: "active" },
                  payouts: { status: "pending" },
                },
              },
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    globalThis.fetch = withDestination(fetchMock as typeof fetch);
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.createPayoutSetupSession({
        accountId: "acc_seller" as never,
        providerReference: "acct_123",
        contactEmail: " seller@example.test ",
        idempotencyKey: "embedded-setup-key",
      }),
    ).resolves.toMatchObject({
      providerReference: "acct_123",
      clientSecret: "acs_secret_setup",
      expiresAt: "2026-04-24T03:06:40.000Z",
      components: ["payout-setup"],
      readiness: {
        providerReference: "acct_123",
        onboardingStatus: "pending",
        transferCapabilityStatus: "active",
        payoutCapabilityStatus: "pending",
        payoutDestinationStatus: "missing",
        payoutAccountDashboard: "express",
        lossesCollector: "application",
        feesCollector: "application",
        requirementsCollector: "application",
        blockingRequirements: ["external_account"],
      },
    });
    expect(calls.map((call) => call.input)).toEqual([
      "https://stripe.test/v2/core/accounts/acct_123",
      "https://stripe.test/v2/core/accounts/acct_123?include%5B0%5D=configuration.recipient&include%5B1%5D=requirements&include%5B2%5D=defaults",
      "https://stripe.test/v1/account_sessions",
    ]);
  });

  it.each(["v1", "v2"] as const)(
    "reads an account's owner and opens nothing for another account (%s)",
    async (accountsApi) => {
      const opened: string[] = [];
      let owner: string | null = "acc_owner";
      globalThis.fetch = withDestination(
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const path = new URL(String(input)).pathname;
          if (path === "/v1/account_sessions" || path === "/v1/account_links") {
            opened.push(path);
            return Response.json({ client_secret: "acs_secret", url: "https://connect.stripe.test/x" });
          }
          return Response.json({
            id: "acct_123",
            metadata: owner ? { chase_sets_account_id: owner } : {},
            method: init?.method,
          });
        }) as typeof fetch,
      );
      const adapter = createStripeConnectMoneyMovementGateway({
        secretKey: "sk_test",
        webhookSecret: "whsec_test",
        accountsApi,
        apiBaseUrl: "https://stripe.test",
      });
      const open = (accountId: string) => {
        const input = { accountId: accountId as never, providerReference: "acct_123", idempotencyKey: "key" };
        return [
          () => adapter.createPayoutSetupSession(input),
          () => adapter.createPayoutAccountManagementSession(input),
          () => adapter.createPayoutNotificationBannerSession(input),
          () => adapter.createPayoutSetupLink({ ...input, returnUrl: "https://a.test", refreshUrl: "https://a.test" }),
        ];
      };

      await expect(
        adapter.refreshPayoutReadiness({ accountId: "acc_other" as never, providerReference: "acct_123" }),
      ).resolves.toMatchObject({ ownerAccountId: "acc_owner" });
      for (const call of open("acc_other")) {
        await expect(call()).rejects.toMatchObject({ code: "provider_account_owner_mismatch" });
      }
      expect(opened).toEqual([]);

      for (const call of open("acc_owner")) await call();
      expect(opened).toHaveLength(4);

      // An account with no owner on it is opened: only an account already on record gets this far.
      owner = null;
      for (const call of open("acc_other")) await call();
      expect(opened).toHaveLength(8);
    },
  );

  it("Stripe adapter creates hosted payout setup account links", async () => {
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input: String(input), init });

      if (String(input) === "https://stripe.test/v2/core/accounts/acct_123") {
        expect(init?.method).toBe("POST");
        expect(init?.headers).toBeInstanceOf(Headers);
        const headers = init?.headers as Headers;
        expect(headers.get("Idempotency-Key")).toBe("hosted-setup-key:contact-email");
        expect(JSON.parse(String(init?.body))).toEqual({
          contact_email: "seller@example.test",
        });

        return new Response(JSON.stringify({ id: "acct_123" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (String(input) === "https://stripe.test/v1/account_links") {
        expect(init?.method).toBe("POST");
        expect(init?.headers).toBeInstanceOf(Headers);
        const headers = init?.headers as Headers;
        expect(headers.get("Stripe-Version")).toBe(STRIPE_API_VERSION);
        expect(headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
        expect(headers.get("Idempotency-Key")).toBe("hosted-setup-key");
        const body = new URLSearchParams(String(init?.body));
        expect(body.get("account")).toBe("acct_123");
        expect(body.get("type")).toBe("account_onboarding");
        expect(body.get("return_url")).toBe("https://app.test/account/payouts/setup/return");
        expect(body.get("refresh_url")).toBe("https://app.test/account/payouts/setup/refresh");

        return new Response(
          JSON.stringify({
            url: "https://connect.stripe.com/setup/c/acct_123/link_test",
            expires_at: 1_777_000_000,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      expect(String(input)).toBe(
        "https://stripe.test/v2/core/accounts/acct_123?include%5B0%5D=configuration.recipient&include%5B1%5D=requirements&include%5B2%5D=defaults",
      );
      return new Response(
        JSON.stringify({
          id: "acct_123",
          dashboard: "none",
          defaults: {
            responsibilities: {
              fees_collector: "application",
              losses_collector: "application",
              requirements_collector: "application",
            },
          },
          requirements: { currently_due: ["external_account"] },
          configuration: {
            recipient: {
              capabilities: {
                stripe_balance: {
                  stripe_transfers: { status: "active" },
                  payouts: { status: "pending" },
                },
              },
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    globalThis.fetch = withDestination(fetchMock as typeof fetch);
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.createPayoutSetupLink({
        accountId: "acc_seller" as never,
        providerReference: "acct_123",
        contactEmail: " seller@example.test ",
        returnUrl: "https://app.test/account/payouts/setup/return",
        refreshUrl: "https://app.test/account/payouts/setup/refresh",
        idempotencyKey: "hosted-setup-key",
      }),
    ).resolves.toMatchObject({
      providerReference: "acct_123",
      url: "https://connect.stripe.com/setup/c/acct_123/link_test",
      expiresAt: "2026-04-24T03:06:40.000Z",
      readiness: {
        providerReference: "acct_123",
        onboardingStatus: "pending",
        blockingRequirements: ["external_account"],
      },
    });
    expect(calls.map((call) => call.input)).toEqual([
      "https://stripe.test/v2/core/accounts/acct_123",
      "https://stripe.test/v2/core/accounts/acct_123?include%5B0%5D=configuration.recipient&include%5B1%5D=requirements&include%5B2%5D=defaults",
      "https://stripe.test/v1/account_links",
    ]);
  });

  it("Stripe adapter creates Accounts v1 embedded payout setup account sessions", async () => {
    const calls: Array<{ input: string; method: string | undefined }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input: String(input), method: init?.method });

      if (String(input) === "https://stripe.test/v1/accounts/acct_v1" && init?.method === "POST") {
        expect(init?.headers).toBeInstanceOf(Headers);
        const headers = init?.headers as Headers;
        expect(headers.get("Stripe-Version")).toBe(STRIPE_API_VERSION);
        expect(headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
        expect(headers.get("Idempotency-Key")).toBe("embedded-v1-setup-key:contact-email");
        const body = new URLSearchParams(String(init?.body));
        expect(body.get("email")).toBe("seller@example.test");

        return new Response(JSON.stringify({ id: "acct_v1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (String(input) === "https://stripe.test/v1/accounts/acct_v1") {
        expect(init?.method).toBe("GET");
        return new Response(
          JSON.stringify({
            id: "acct_v1",
            controller: {
              stripe_dashboard: { type: "none" },
              losses: { payments: "application" },
              fees: { payer: "application" },
              requirement_collection: "application",
            },
            capabilities: {
              transfers: "pending",
            },
            payouts_enabled: false,
            requirements: { currently_due: ["external_account"] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      expect(String(input)).toBe("https://stripe.test/v1/account_sessions");
      expect(init?.method).toBe("POST");
      expect(init?.headers).toBeInstanceOf(Headers);
      const headers = init?.headers as Headers;
      expect(headers.get("Stripe-Version")).toBe(STRIPE_API_VERSION);
      expect(headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
      expect(headers.get("Idempotency-Key")).toBe("embedded-v1-setup-key");
      const body = new URLSearchParams(String(init?.body));
      expect(body.get("account")).toBe("acct_v1");
      expect(body.get("components[account_onboarding][enabled]")).toBe("true");
      expect(body.get("components[account_onboarding][features][external_account_collection]")).toBe("true");
      expect(body.get("components[account_onboarding][features][disable_stripe_user_authentication]")).toBe("true");
      expect(body.get("components[notification_banner][enabled]")).toBe("true");
      expect([...body.keys()].some((key) => key.startsWith("components[account_management]"))).toBe(false);

      return new Response(
        JSON.stringify({
          client_secret: "acs_secret_v1_setup",
          expires_at: 1_777_000_000,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    globalThis.fetch = fetchMock as typeof fetch;
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      accountsApi: "v1",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.createPayoutSetupSession({
        accountId: "acc_seller" as never,
        providerReference: "acct_v1",
        contactEmail: " seller@example.test ",
        idempotencyKey: "embedded-v1-setup-key",
      }),
    ).resolves.toMatchObject({
      providerReference: "acct_v1",
      clientSecret: "acs_secret_v1_setup",
      expiresAt: "2026-04-24T03:06:40.000Z",
      components: ["payout-setup"],
      readiness: {
        providerReference: "acct_v1",
        onboardingStatus: "pending",
        transferCapabilityStatus: "pending",
        payoutCapabilityStatus: "inactive",
        payoutDestinationStatus: "missing",
        payoutAccountDashboard: "none",
        lossesCollector: "application",
        feesCollector: "application",
        requirementsCollector: "application",
        blockingRequirements: ["external_account"],
      },
    });
    expect(calls).toEqual([
      { input: "https://stripe.test/v1/accounts/acct_v1", method: "POST" },
      { input: "https://stripe.test/v1/accounts/acct_v1", method: "GET" },
      { input: "https://stripe.test/v1/account_sessions", method: "POST" },
    ]);
  });

  it("Stripe adapter creates Accounts v1 embedded payout account management sessions", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));

      if (String(input) === "https://stripe.test/v1/accounts/acct_v1") {
        expect(init?.method).toBe("GET");
        return new Response(
          JSON.stringify({
            id: "acct_v1",
            controller: {
              stripe_dashboard: { type: "none" },
              losses: { payments: "application" },
              fees: { payer: "application" },
              requirement_collection: "application",
            },
            capabilities: {
              transfers: "active",
            },
            payouts_enabled: true,
            requirements: { currently_due: [] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      expect(String(input)).toBe("https://stripe.test/v1/account_sessions");
      expect(init?.method).toBe("POST");
      const body = new URLSearchParams(String(init?.body));
      expect(body.get("account")).toBe("acct_v1");
      expect(body.get("components[account_management][enabled]")).toBe("true");
      expect(body.get("components[account_management][features][external_account_collection]")).toBe("true");
      expect(body.get("components[account_management][features][disable_stripe_user_authentication]")).toBe("true");
      expect(body.get("components[notification_banner][enabled]")).toBe("true");
      expect([...body.keys()].some((key) => key.startsWith("components[account_onboarding]"))).toBe(false);

      return new Response(
        JSON.stringify({
          client_secret: "acs_secret_v1_manage",
          expires_at: 1_777_000_000,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    globalThis.fetch = fetchMock as typeof fetch;
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      accountsApi: "v1",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.createPayoutAccountManagementSession({
        accountId: "acc_seller" as never,
        providerReference: "acct_v1",
        idempotencyKey: "embedded-v1-manage-key",
      }),
    ).resolves.toEqual({
      providerReference: "acct_v1",
      clientSecret: "acs_secret_v1_manage",
      expiresAt: "2026-04-24T03:06:40.000Z",
      components: ["payout-account-management"],
    });
    expect(calls).toEqual(["https://stripe.test/v1/accounts/acct_v1", "https://stripe.test/v1/account_sessions"]);
  });

  it.each([
    ["expired", "account_session_expired", "Stripe account session expired.", "configuration"],
    ["incomplete", "account_session_incomplete", "Account requirements are incomplete.", "capability_missing"],
    ["rejected", "account_session_rejected", "Stripe rejected the account session.", "provider_declined"],
  ] as const)(
    "Stripe adapter surfaces Accounts v1 %s account session provider errors",
    async (_name, code, message, category) => {
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === "https://stripe.test/v1/accounts/acct_v1") {
          expect(init?.method).toBe("GET");
          return new Response(
            JSON.stringify({
              id: "acct_v1",
              controller: {
                stripe_dashboard: { type: "none" },
                losses: { payments: "application" },
                fees: { payer: "application" },
                requirement_collection: "application",
              },
              capabilities: {
                transfers: "pending",
              },
              payouts_enabled: false,
              requirements: { currently_due: ["external_account"] },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        expect(String(input)).toBe("https://stripe.test/v1/account_sessions");
        expect(init?.method).toBe("POST");
        return new Response(JSON.stringify({ error: { code, message } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;
      const adapter = createStripeConnectMoneyMovementGateway({
        secretKey: "sk_test",
        webhookSecret: "whsec_test",
        accountsApi: "v1",
        apiBaseUrl: "https://stripe.test",
      });

      await expect(
        adapter.createPayoutSetupSession({
          accountId: "acc_seller" as never,
          providerReference: "acct_v1",
          idempotencyKey: "embedded-v1-error-key",
        }),
      ).rejects.toMatchObject({
        name: "ProviderAdapterError",
        category,
        providerStatus: 400,
        message,
      });
    },
  );

  it("Stripe adapter keeps embedded Stripe user authentication for Stripe-collected accounts", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));

      if (
        String(input) ===
        "https://stripe.test/v2/core/accounts/acct_stripe_collected?include%5B0%5D=configuration.recipient&include%5B1%5D=requirements&include%5B2%5D=defaults"
      ) {
        return new Response(
          JSON.stringify({
            id: "acct_stripe_collected",
            dashboard: "express",
            defaults: {
              responsibilities: {
                fees_collector: "stripe",
                losses_collector: "stripe",
                requirements_collector: "stripe",
              },
            },
            requirements: { currently_due: ["external_account"] },
            configuration: {
              recipient: {
                capabilities: {
                  stripe_balance: {
                    stripe_transfers: { status: "active" },
                    payouts: { status: "pending" },
                  },
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      expect(String(input)).toBe("https://stripe.test/v1/account_sessions");
      const body = new URLSearchParams(String(init?.body));
      expect(body.get("account")).toBe("acct_stripe_collected");
      expect(body.get("components[account_onboarding][features][disable_stripe_user_authentication]")).toBe("false");
      expect(body.get("components[notification_banner][enabled]")).toBe("true");

      return new Response(
        JSON.stringify({
          client_secret: "acs_secret_stripe_collected",
          expires_at: 1_777_000_000,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    globalThis.fetch = withDestination(fetchMock as typeof fetch);
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.createPayoutSetupSession({
        accountId: "acc_seller" as never,
        providerReference: "acct_stripe_collected",
        idempotencyKey: "embedded-setup-key",
      }),
    ).resolves.toMatchObject({
      providerReference: "acct_stripe_collected",
      clientSecret: "acs_secret_stripe_collected",
      readiness: {
        requirementsCollector: "stripe",
      },
    });
    expect(calls).toEqual([
      "https://stripe.test/v2/core/accounts/acct_stripe_collected?include%5B0%5D=configuration.recipient&include%5B1%5D=requirements&include%5B2%5D=defaults",
      "https://stripe.test/v1/account_sessions",
    ]);
  });

  it("Stripe adapter maps restricted capabilities to blocked provider-neutral readiness", async () => {
    globalThis.fetch = withDestination(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === "https://stripe.test/v1/balance_settings") {
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (String(input) === "https://stripe.test/v2/core/accounts") {
          expect(init?.method).toBe("POST");
          return new Response(JSON.stringify({ id: "acct_restricted" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        expect(String(input)).toBe(
          "https://stripe.test/v2/core/accounts/acct_restricted?include%5B0%5D=configuration.recipient&include%5B1%5D=requirements&include%5B2%5D=defaults",
        );
        return new Response(
          JSON.stringify({
            id: "acct_restricted",
            dashboard: "none",
            defaults: {
              responsibilities: {
                fees_collector: "application",
                losses_collector: "application",
                requirements_collector: "application",
              },
            },
            requirements: { currently_due: ["external_account"] },
            configuration: {
              recipient: {
                capabilities: {
                  stripe_balance: {
                    stripe_transfers: { status: "restricted" },
                    payouts: { status: "restricted" },
                  },
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    );
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.ensurePayoutAccount({
        accountId: newSeller,
        currencyCode: "usd",
        idempotencyKey: "restricted-key",
      }),
    ).resolves.toMatchObject({
      providerReference: "acct_restricted",
      transferCapabilityStatus: "inactive",
      payoutCapabilityStatus: "inactive",
      payoutDestinationStatus: "missing",
      blockingRequirements: ["external_account"],
    });
  });

  it("Stripe adapter maps Accounts v2 requirement entries into payout setup blockers", async () => {
    globalThis.fetch = withDestination(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === "https://stripe.test/v1/balance_settings") {
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (String(input) === "https://stripe.test/v2/core/accounts") {
          expect(init?.method).toBe("POST");
          return new Response(JSON.stringify({ id: "acct_entries" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        expect(String(input)).toBe(
          "https://stripe.test/v2/core/accounts/acct_entries?include%5B0%5D=configuration.recipient&include%5B1%5D=requirements&include%5B2%5D=defaults",
        );
        return new Response(
          JSON.stringify({
            id: "acct_entries",
            dashboard: "none",
            defaults: {
              responsibilities: {
                fees_collector: "application",
                losses_collector: "application",
                requirements_collector: "application",
              },
            },
            requirements: {
              entries: [
                {
                  minimum_deadline: { status: "currently_due" },
                  reference: { type: "payment_method", resource: "pm_test" },
                  impact: {
                    restricts_capabilities: [
                      {
                        configuration: "recipient",
                        capability: "stripe_balance.payouts",
                        deadline: { status: "past_due" },
                      },
                    ],
                  },
                },
                {
                  minimum_deadline: { status: "currently_due" },
                  reference: { type: "person", resource: "person_test" },
                  requested_reasons: [{ code: "routine_onboarding" }],
                },
              ],
            },
            configuration: {
              recipient: {
                capabilities: {
                  stripe_balance: {
                    stripe_transfers: { status: "pending" },
                    payouts: { status: "pending" },
                  },
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    );
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.ensurePayoutAccount({
        accountId: newSeller,
        currencyCode: "usd",
        idempotencyKey: "entries-key",
      }),
    ).resolves.toMatchObject({
      providerReference: "acct_entries",
      onboardingStatus: "pending",
      transferCapabilityStatus: "pending",
      payoutCapabilityStatus: "pending",
      payoutDestinationStatus: "missing",
      blockingRequirements: ["identity_and_business", "payout_account"],
    });
  });

  it("Stripe adapter treats capability status details with required provider info as setup blockers", async () => {
    globalThis.fetch = withDestination(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === "https://stripe.test/v1/balance_settings") {
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (String(input) === "https://stripe.test/v2/core/accounts") {
          expect(init?.method).toBe("POST");
          return new Response(JSON.stringify({ id: "acct_status_details" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        return new Response(
          JSON.stringify({
            id: "acct_status_details",
            dashboard: "none",
            defaults: {
              responsibilities: {
                fees_collector: "application",
                losses_collector: "application",
                requirements_collector: "application",
              },
            },
            requirements: { entries: [] },
            configuration: {
              recipient: {
                capabilities: {
                  stripe_balance: {
                    stripe_transfers: {
                      status: "pending",
                      status_details: [{ code: "requirements_past_due", resolution: "provide_info" }],
                    },
                    payouts: {
                      status: "pending",
                      status_details: [{ code: "requirements_past_due", resolution: "provide_info" }],
                    },
                  },
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    );
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.ensurePayoutAccount({
        accountId: newSeller,
        currencyCode: "usd",
        idempotencyKey: "status-detail-key",
      }),
    ).resolves.toMatchObject({
      onboardingStatus: "pending",
      blockingRequirements: ["identity_and_business", "payout_account"],
    });
  });

  it("Stripe adapter preserves platform-held transfer and connected-account payout calls in Accounts v1 mode", async () => {
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input: String(input), init });

      if (String(input) === "https://stripe.test/v1/transfers") {
        expect(init?.method).toBe("POST");
        expect(init?.headers).toBeInstanceOf(Headers);
        const headers = init?.headers as Headers;
        expect(headers.get("Stripe-Version")).toBe(STRIPE_API_VERSION);
        expect(headers.get("Idempotency-Key")).toBe("transfer-key");
        expect(headers.get("Stripe-Account")).toBeNull();
        const body = new URLSearchParams(String(init?.body));
        expect(body.get("amount")).toBe("1250");
        expect(body.get("currency")).toBe("usd");
        expect(body.get("destination")).toBe("acct_v1");
        expect(body.get("transfer_group")).toBe("payout:pyo_123");
        expect(body.get("metadata[funds_strategy]")).toBe("platform-held-on-demand-payout");
        expect(body.get("metadata[payout_id]")).toBe("pyo_123");
        expect(body.get("metadata[account_id]")).toBe("acc_seller");
        expect(body.get("metadata[source_balance]")).toBe("platform");

        return new Response(JSON.stringify({ id: "tr_platform_to_connected", status: "pending" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (String(input) === "https://stripe.test/v1/balance_settings") {
        expect(init?.method).toBe("POST");
        expect(init?.headers).toBeInstanceOf(Headers);
        const headers = init?.headers as Headers;
        expect(headers.get("Stripe-Account")).toBe("acct_v1");
        expect(headers.get("Idempotency-Key")).toBe("payout-key:manual-payouts");
        expect(String(init?.body)).toContain("payments%5Bpayouts%5D%5Bschedule%5D%5Binterval%5D=manual");

        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      expect(String(input)).toBe("https://stripe.test/v1/payouts");
      expect(init?.method).toBe("POST");
      expect(init?.headers).toBeInstanceOf(Headers);
      const headers = init?.headers as Headers;
      expect(headers.get("Stripe-Version")).toBe(STRIPE_API_VERSION);
      expect(headers.get("Stripe-Account")).toBe("acct_v1");
      expect(headers.get("Idempotency-Key")).toBe("payout-key");
      const body = new URLSearchParams(String(init?.body));
      expect(body.get("amount")).toBe("1250");
      expect(body.get("currency")).toBe("usd");
      expect(body.get("metadata[funds_strategy]")).toBe("platform-held-on-demand-payout");
      expect(body.get("metadata[transfer_group]")).toBe("payout:pyo_123");
      expect(body.get("metadata[payout_id]")).toBe("pyo_123");
      expect(body.get("metadata[account_id]")).toBe("acc_seller");

      return new Response(JSON.stringify({ id: "po_connected", status: "pending" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    globalThis.fetch = fetchMock as typeof fetch;
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      accountsApi: "v1",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.transferPlatformBalanceToConnectedAccount({
        payoutId: "pyo_123" as never,
        accountId: "acc_seller" as never,
        providerReference: "acct_v1",
        amount: "12.50",
        currencyCode: "usd",
        idempotencyKey: "transfer-key",
      }),
    ).resolves.toEqual({
      providerTransferReference: "tr_platform_to_connected",
      providerStatus: "pending",
    });

    await expect(
      adapter.createConnectedAccountPayout({
        payoutId: "pyo_123" as never,
        accountId: "acc_seller" as never,
        providerReference: "acct_v1",
        amount: "12.50",
        currencyCode: "usd",
        idempotencyKey: "payout-key",
      }),
    ).resolves.toEqual({
      providerPayoutReference: "po_connected",
      providerStatus: "pending",
    });

    expect(calls.map((call) => call.input)).toEqual([
      "https://stripe.test/v1/transfers",
      "https://stripe.test/v1/balance_settings",
      "https://stripe.test/v1/payouts",
    ]);
  });

  describe("reversePlatformTransfer", () => {
    const reversal = {
      payoutId: "pyo_123" as never,
      accountId: "acc_seller" as never,
      providerTransferReference: "tr_123",
      amount: "12.21",
      idempotencyKey: "reversal-key",
    };

    function adapterAnswering(...answers: readonly Response[]) {
      const calls: Array<{ method: string; url: string; body: string; idempotencyKey: string | null }> = [];
      const remaining = [...answers];
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          method: init?.method ?? "GET",
          url: String(input),
          body: decodeURIComponent(String(init?.body ?? "")),
          idempotencyKey: new Headers(init?.headers).get("Idempotency-Key"),
        });
        return remaining.shift()!;
      });
      const adapter = createStripeConnectMoneyMovementGateway({
        secretKey: "sk_test_SYNTHETIC",
        webhookSecret: "whsec_SYNTHETIC",
        apiBaseUrl: "https://stripe.test",
      });
      return { adapter, calls };
    }

    it("reads the transfer, then returns the whole amount to the platform", async () => {
      const { adapter, calls } = adapterAnswering(
        Response.json({ id: "tr_123", amount: 1221, amount_reversed: 0, reversals: { data: [] } }),
        Response.json({ id: "trr_123" }),
      );

      await expect(adapter.reversePlatformTransfer(reversal)).resolves.toEqual({
        providerReversalReference: "trr_123",
      });
      expect(calls).toEqual([
        { method: "GET", url: "https://stripe.test/v1/transfers/tr_123", body: "", idempotencyKey: null },
        {
          method: "POST",
          url: "https://stripe.test/v1/transfers/tr_123/reversals",
          body: "amount=1221&metadata[payout_id]=pyo_123&metadata[account_id]=acc_seller",
          idempotencyKey: "reversal-key",
        },
      ]);
    });

    it("accepts a transfer that was already returned in full without another request", async () => {
      const { adapter, calls } = adapterAnswering(
        Response.json({
          id: "tr_123",
          amount: 1221,
          amount_reversed: 1221,
          reversals: { data: [{ id: "trr_earlier" }] },
        }),
      );

      await expect(adapter.reversePlatformTransfer(reversal)).resolves.toEqual({
        providerReversalReference: "trr_earlier",
      });
      expect(calls).toHaveLength(1);
    });

    it("reports a refusal instead of treating a partly returned transfer as returned", async () => {
      const { adapter, calls } = adapterAnswering(
        Response.json({ id: "tr_123", amount: 1221, amount_reversed: 500, reversals: { data: [{ id: "trr_part" }] } }),
        Response.json({ error: { message: "Reversal amount is greater than unreversed amount." } }, { status: 400 }),
      );

      await expect(adapter.reversePlatformTransfer(reversal)).rejects.toThrow(
        "Reversal amount is greater than unreversed amount.",
      );
      expect(calls).toHaveLength(2);
    });

    it("refuses a transfer for a different amount, even when part of it was returned", async () => {
      const { adapter, calls } = adapterAnswering(
        Response.json({ id: "tr_123", amount: 2000, amount_reversed: 1221, reversals: { data: [{ id: "trr_part" }] } }),
      );

      await expect(adapter.reversePlatformTransfer(reversal)).rejects.toThrow(
        "Stripe's transfer is for a different amount than the payout.",
      );
      expect(calls).toHaveLength(1);
    });

    it("refuses an answer for another transfer", async () => {
      const { adapter, calls } = adapterAnswering(Response.json({ amount_reversed: 1221 }));

      await expect(adapter.reversePlatformTransfer(reversal)).rejects.toThrow(
        "Stripe did not return the requested transfer.",
      );
      expect(calls).toHaveLength(1);
    });
  });

  describe("says when a refusal is definite", () => {
    const transfer = {
      payoutId: "pyo_123" as never,
      accountId: "acc_seller" as never,
      providerReference: "acct_v1",
      amount: "12.21",
      currencyCode: "usd",
      idempotencyKey: "transfer-key",
    } as const;

    async function refusal(status: number, error: Readonly<Record<string, string>>) {
      globalThis.fetch = vi.fn(async () => Response.json({ error: { message: "Refused.", ...error } }, { status }));
      const adapter = createStripeConnectMoneyMovementGateway({
        secretKey: "sk_test_SYNTHETIC",
        webhookSecret: "whsec_SYNTHETIC",
        apiBaseUrl: "https://stripe.test",
      });
      const thrown: unknown = await adapter.transferPlatformBalanceToConnectedAccount(transfer).catch((error) => error);
      return isDefiniteProviderRefusal(thrown);
    }

    it.each([
      [400, { type: "invalid_request_error", code: "insufficient_capabilities_for_transfer" }],
      [400, { type: "invalid_request_error", code: "payouts_not_allowed" }],
      [400, { type: "invalid_request_error", code: "bank_account_unusable" }],
    ])("treats %i %o as a request Stripe will keep refusing", async (status, error) => {
      await expect(refusal(status, error)).resolves.toBe(true);
    });

    it.each([
      [400, { type: "invalid_request_error", code: "balance_insufficient" }],
      [400, { type: "invalid_request_error", code: "payouts_limit_exceeded" }],
      [400, { type: "invalid_request_error", code: "parameter_missing" }],
      [400, { type: "invalid_request_error", code: "transfers_not_allowed" }],
      [400, { type: "invalid_request_error", code: "livemode_mismatch" }],
      [400, { type: "invalid_request_error", code: "account_invalid" }],
      [400, { type: "invalid_request_error", code: "resource_missing" }],
      [400, { type: "invalid_request_error", code: "a_code_added_later" }],
      [400, { type: "invalid_request_error" }],
      [400, { type: "idempotency_error" }],
      [400, { code: "payouts_not_allowed" }],
      [401, { type: "invalid_request_error", code: "api_key_expired" }],
      [403, { type: "invalid_request_error", code: "account_invalid" }],
      [404, { type: "invalid_request_error", code: "resource_missing" }],
      [409, { type: "invalid_request_error", code: "idempotency_key_in_use" }],
      [429, { type: "invalid_request_error", code: "lock_timeout" }],
      [429, { type: "invalid_request_error", code: "rate_limit" }],
      [500, { type: "api_error", code: "payouts_not_allowed" }],
    ])("leaves %i %o open to another attempt", async (status, error) => {
      await expect(refusal(status, error)).resolves.toBe(false);
    });

    it("leaves a payout open when its account's payout settings cannot be changed", async () => {
      const paths: string[] = [];
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        paths.push(new URL(String(input)).pathname);
        return Response.json(
          { error: { type: "invalid_request_error", code: "invalid_request", message: "Refused." } },
          { status: 400 },
        );
      });
      const adapter = createStripeConnectMoneyMovementGateway({
        secretKey: "sk_test_SYNTHETIC",
        webhookSecret: "whsec_SYNTHETIC",
        apiBaseUrl: "https://stripe.test",
      });

      const thrown: unknown = await adapter
        .createConnectedAccountPayout({ ...transfer, idempotencyKey: "payout-key" })
        .catch((error) => error);

      expect(isDefiniteProviderRefusal(thrown)).toBe(false);
      expect(paths).toEqual(["/v1/balance_settings"]);
    });
  });

  describe("looks for what an earlier payout attempt created", () => {
    const lookup = {
      payoutId: "pyo_123" as never,
      accountId: "acc_seller" as never,
      providerReference: "acct_v1",
      amount: "12.21",
      currencyCode: "usd",
    } as const;
    const transfer = {
      id: "tr_123",
      amount: 1221,
      amount_reversed: 0,
      reversed: false,
      currency: "usd",
      destination: "acct_v1",
      metadata: { payout_id: "pyo_123" },
    };
    const payout = { id: "po_123", amount: 1221, currency: "usd", status: "in_transit" };
    const marked = { ...payout, metadata: { payout_id: "pyo_123" } };

    function adapterAnswering(...answers: readonly Response[]) {
      const calls: Array<{ method: string; url: string; stripeAccount: string | null }> = [];
      const remaining = [...answers];
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({
          method: init?.method ?? "GET",
          url: decodeURIComponent(String(input)),
          stripeAccount: new Headers(init?.headers).get("Stripe-Account"),
        });
        return remaining.shift()!;
      });
      const adapter = createStripeConnectMoneyMovementGateway({
        secretKey: "sk_test_SYNTHETIC",
        webhookSecret: "whsec_SYNTHETIC",
        apiBaseUrl: "https://stripe.test",
      });
      return { adapter, calls };
    }

    it("finds the one transfer made for the payout by its transfer group", async () => {
      const { adapter, calls } = adapterAnswering(Response.json({ data: [transfer], has_more: false }));

      await expect(adapter.findPlatformTransferForPayout(lookup)).resolves.toEqual({
        outcome: "found",
        providerTransferReference: "tr_123",
        providerStatus: "created",
      });
      expect(calls).toEqual([
        {
          method: "GET",
          url: "https://stripe.test/v1/transfers?transfer_group=payout:pyo_123&limit=100",
          stripeAccount: null,
        },
      ]);
    });

    it("reports no transfer only when the complete list is empty", async () => {
      const { adapter } = adapterAnswering(Response.json({ data: [], has_more: false }));

      await expect(adapter.findPlatformTransferForPayout(lookup)).resolves.toEqual({ outcome: "none" });
    });

    it.each([
      ["the list is cut short", { data: [], has_more: true }],
      ["the list is missing", {}],
      ["two transfers carry the marker", { data: [transfer, { ...transfer, id: "tr_124" }], has_more: false }],
      ["the transfer is for another payout", { data: [{ ...transfer, metadata: {} }], has_more: false }],
      ["the transfer went to another account", { data: [{ ...transfer, destination: "acct_x" }], has_more: false }],
      ["the transfer is for another amount", { data: [{ ...transfer, amount: 1220 }], has_more: false }],
      ["the transfer was returned", { data: [{ ...transfer, amount_reversed: 1221 }], has_more: false }],
      ["the transfer is marked reversed", { data: [{ ...transfer, reversed: true }], has_more: false }],
    ])("leaves the transfer unclear when %s", async (_case, body) => {
      const { adapter } = adapterAnswering(Response.json(body));

      await expect(adapter.findPlatformTransferForPayout(lookup)).resolves.toMatchObject({ outcome: "unclear" });
    });

    it("does not answer when Stripe refuses the transfer list", async () => {
      const { adapter } = adapterAnswering(Response.json({ error: { message: "Try again." } }, { status: 503 }));

      await expect(adapter.findPlatformTransferForPayout(lookup)).rejects.toThrow("Try again.");
    });

    it("finds the one payout carrying the payout's marker among the account's payouts since the attempt", async () => {
      const { adapter, calls } = adapterAnswering(
        Response.json({ data: [{ ...payout, id: "po_other", metadata: { payout_id: "pyo_other" } }], has_more: true }),
        Response.json({ data: [marked, { ...payout, id: "po_unmarked" }], has_more: false }),
      );

      await expect(
        adapter.findConnectedAccountPayoutForPayout({ ...lookup, createdSince: "2026-04-01T00:00:00.000Z" }),
      ).resolves.toEqual({ outcome: "found", providerPayoutReference: "po_123", providerStatus: "in_transit" });
      expect(calls).toEqual([
        {
          method: "GET",
          url: "https://stripe.test/v1/payouts?created[gte]=1775001600&limit=100",
          stripeAccount: "acct_v1",
        },
        {
          method: "GET",
          url: "https://stripe.test/v1/payouts?created[gte]=1775001600&limit=100&starting_after=po_other",
          stripeAccount: "acct_v1",
        },
      ]);
    });

    it("reports no payout only when every page was read and none carries the marker", async () => {
      const { adapter } = adapterAnswering(
        Response.json({ data: [{ ...payout, id: "po_unmarked" }], has_more: false }),
      );

      await expect(
        adapter.findConnectedAccountPayoutForPayout({ ...lookup, createdSince: "2026-04-01T00:00:00.000Z" }),
      ).resolves.toEqual({ outcome: "none" });
    });

    it.each([
      ["the list is missing", [{}]],
      ["a page cannot be continued", [{ data: [], has_more: true }]],
      ["two payouts carry the marker", [{ data: [marked, { ...marked, id: "po_124" }], has_more: false }]],
      ["the payout is for another amount", [{ data: [{ ...marked, amount: 1220 }], has_more: false }]],
      [
        "there are more pages than a lookup reads",
        Array.from({ length: 10 }, () => ({ data: [payout], has_more: true })),
      ],
    ])("leaves the payout unclear when %s", async (_case, pages) => {
      const { adapter } = adapterAnswering(...pages.map((page) => Response.json(page)));

      await expect(
        adapter.findConnectedAccountPayoutForPayout({ ...lookup, createdSince: "2026-04-01T00:00:00.000Z" }),
      ).resolves.toMatchObject({ outcome: "unclear" });
    });
  });

  describe("reads a payout back with what it was made for", () => {
    const payout = {
      id: "po_123",
      amount: 1221,
      currency: "USD",
      status: "paid",
      metadata: { payout_id: "pyo_123" },
    };
    const read = (body: object) => {
      globalThis.fetch = vi.fn(async () => Response.json(body));
      return createStripeConnectMoneyMovementGateway({
        secretKey: "sk_test_SYNTHETIC",
        webhookSecret: "whsec_SYNTHETIC",
        apiBaseUrl: "https://stripe.test",
      }).retrieveConnectedAccountPayout({ providerReference: "acct_v1", providerPayoutReference: "po_123" });
    };

    it("answers its amount, currency and payout", async () => {
      await expect(read(payout)).resolves.toEqual({
        providerPayoutReference: "po_123",
        providerStatus: "paid",
        amount: "12.21",
        currencyCode: "usd",
        payoutId: "pyo_123",
        failureCode: null,
        failureMessage: null,
      });
    });

    it.each([
      ["no amount", { amount: undefined }, { amount: null }],
      ["an amount that is not in whole cents", { amount: 12.5 }, { amount: null }],
      ["no currency", { currency: undefined }, { currencyCode: null }],
      ["no payout", { metadata: {} }, { payoutId: null }],
    ])("says so when Stripe names %s", async (_case, change, expected) => {
      await expect(read({ ...payout, ...change })).resolves.toMatchObject(expected);
    });
  });
  it("Stripe adapter creates embedded payout account management sessions", async () => {
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input: String(input), init });

      if (
        String(input) ===
        "https://stripe.test/v2/core/accounts/acct_123?include%5B0%5D=configuration.recipient&include%5B1%5D=requirements&include%5B2%5D=defaults"
      ) {
        return new Response(
          JSON.stringify({
            id: "acct_123",
            dashboard: "none",
            defaults: {
              responsibilities: {
                fees_collector: "application",
                losses_collector: "application",
                requirements_collector: "application",
              },
            },
            requirements: { currently_due: [] },
            configuration: {
              recipient: {
                capabilities: {
                  stripe_balance: {
                    stripe_transfers: { status: "active" },
                    payouts: { status: "active" },
                  },
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      expect(String(input)).toBe("https://stripe.test/v1/account_sessions");
      expect(init?.method).toBe("POST");
      expect(init?.headers).toBeInstanceOf(Headers);
      const headers = init?.headers as Headers;
      expect(headers.get("Stripe-Version")).toBe(STRIPE_API_VERSION);
      expect(headers.get("Idempotency-Key")).toBe("embedded-manage-key");
      const body = new URLSearchParams(String(init?.body));
      expect(body.get("account")).toBe("acct_123");
      expect(body.get("components[account_management][enabled]")).toBe("true");
      expect(body.get("components[account_management][features][external_account_collection]")).toBe("true");
      expect(body.get("components[account_management][features][disable_stripe_user_authentication]")).toBe("true");
      expect(body.get("components[notification_banner][enabled]")).toBe("true");
      expect([...body.keys()].some((key) => key.startsWith("components[account_onboarding]"))).toBe(false);

      return new Response(
        JSON.stringify({
          client_secret: "acs_secret_manage",
          expires_at: "2026-04-24T03:06:40.000Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    globalThis.fetch = withDestination(fetchMock as typeof fetch);
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.createPayoutAccountManagementSession({
        accountId: "acc_seller" as never,
        providerReference: "acct_123",
        idempotencyKey: "embedded-manage-key",
      }),
    ).resolves.toEqual({
      providerReference: "acct_123",
      clientSecret: "acs_secret_manage",
      expiresAt: "2026-04-24T03:06:40.000Z",
      components: ["payout-account-management"],
    });
    expect(calls.map((call) => call.input)).toEqual([
      "https://stripe.test/v2/core/accounts/acct_123?include%5B0%5D=configuration.recipient&include%5B1%5D=requirements&include%5B2%5D=defaults",
      "https://stripe.test/v1/account_sessions",
    ]);
  });

  it("Stripe adapter surfaces provider error messages", async () => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: "Accounts v2 is not enabled." } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
    ) as typeof fetch;
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });

    await expect(
      adapter.ensurePayoutAccount({
        accountId: newSeller,
        currencyCode: "usd",
        idempotencyKey: "account-key",
      }),
    ).rejects.toThrow("Accounts v2 is not enabled.");
  });

  it("Stripe webhook parser maps payout failures to provider-neutral events", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-12T13:21:00.000Z"));
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
    });
    const rawBody = JSON.stringify({
      id: "evt_payout_failed",
      type: "payout.failed",
      created: 1_776_000_000,
      data: {
        object: {
          id: "po_123",
          status: "failed",
          amount: 1221,
          currency: "USD",
          metadata: { payout_id: "pyo_123" },
          failure_code: "account_closed",
          failure_message: "The account is closed.",
        },
      },
    });

    await expect(
      adapter.parseMoneyMovementWebhook({
        rawBody,
        signatureHeader: stripeSignature(rawBody, "whsec_test"),
      }),
    ).resolves.toEqual({
      kind: "payout-failed",
      providerEventId: "evt_payout_failed",
      payoutId: "pyo_123",
      providerPayoutReference: "po_123",
      providerStatus: "failed",
      amount: "12.21",
      currencyCode: "usd",
      failureCode: "account_closed",
      failureMessage: "The account is closed.",
      occurredAt: "2026-04-12T13:20:00.000Z",
    });
  });

  it("Stripe webhook parser retrieves full account readiness so webhooks match manual refresh shape", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-12T13:21:00.000Z"));
    const calls: string[] = [];
    globalThis.fetch = withDestination(
      vi.fn(async (input: RequestInfo | URL) => {
        calls.push(String(input));
        expect(String(input)).toBe(
          "https://stripe.test/v2/core/accounts/acct_123?include%5B0%5D=configuration.recipient&include%5B1%5D=requirements&include%5B2%5D=defaults",
        );
        return new Response(
          JSON.stringify({
            id: "acct_123",
            dashboard: "none",
            defaults: {
              responsibilities: {
                fees_collector: "application",
                losses_collector: "application",
                requirements_collector: "application",
              },
            },
            requirements: {
              currently_due: ["external_account"],
              eventually_due: ["individual.verification.document"],
            },
            configuration: {
              recipient: {
                capabilities: {
                  stripe_balance: {
                    stripe_transfers: { status: "active" },
                    payouts: { status: "pending" },
                  },
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
    );
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });
    const rawBody = JSON.stringify({
      id: "evt_account_requirements",
      type: "v2.core.account[requirements].updated",
      created: "2026-04-12T13:20:00.000Z",
      related_object: {
        id: "acct_123",
      },
    });

    await expect(
      adapter.parseMoneyMovementWebhook({
        rawBody,
        signatureHeader: stripeSignature(rawBody, "whsec_test"),
      }),
    ).resolves.toEqual({
      kind: "payout-readiness-updated",
      providerEventId: "evt_account_requirements",
      providerReference: "acct_123",
      readiness: {
        providerReference: "acct_123",
        ownerAccountId: null,
        contactEmail: null,
        onboardingStatus: "pending",
        transferCapabilityStatus: "active",
        payoutCapabilityStatus: "pending",
        payoutDestinationStatus: "missing",
        payoutDestinationFingerprint: "ba_1:bank_account:US:usd:4242:new",
        payoutAccountDashboard: "none",
        lossesCollector: "application",
        feesCollector: "application",
        requirementsCollector: "application",
        blockingRequirements: ["external_account"],
        advisoryRequirements: ["individual.verification.document"],
        disabledReason: null,
        requirementsDeadline: null,
      },
      occurredAt: "2026-04-12T13:20:00.000Z",
    });
    expect(calls).toHaveLength(1);
  });

  it("Stripe webhook parser ignores malformed Accounts v2 readiness envelopes without retryable errors", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-12T13:21:00.000Z"));
    globalThis.fetch = vi.fn(async () => {
      throw new Error("malformed readiness envelopes should not fetch Stripe accounts");
    }) as typeof fetch;
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      apiBaseUrl: "https://stripe.test",
    });
    const rawBody = JSON.stringify({
      id: "evt_account_requirements_missing_reference",
      type: "v2.core.account.updated",
      created: "not-a-date",
    });

    await expect(
      adapter.parseMoneyMovementWebhook({
        rawBody,
        signatureHeader: stripeSignature(rawBody, "whsec_test"),
      }),
    ).rejects.toThrow("Stripe readiness webhook is missing its provider account reference.");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("Stripe webhook parser maps Accounts v1 account.updated into blocked provider-neutral readiness", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-12T13:21:00.000Z"));
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      expect(String(input)).toBe("https://stripe.test/v1/accounts/acct_v1");
      return new Response(
        JSON.stringify({
          id: "acct_v1",
          controller: {
            stripe_dashboard: { type: "express" },
            losses: { payments: "stripe" },
            fees: { payer: "account" },
            requirement_collection: "stripe",
          },
          capabilities: {
            transfers: "active",
          },
          payouts_enabled: true,
          requirements: { currently_due: ["external_account"] },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      accountsApi: "v1",
      apiBaseUrl: "https://stripe.test",
    });
    const rawBody = JSON.stringify({
      id: "evt_account_v1",
      type: "account.updated",
      created: 1_776_000_000,
      account: "acct_v1",
      data: {
        object: {
          id: "acct_v1",
          object: "account",
        },
      },
    });

    await expect(
      adapter.parseMoneyMovementWebhook({
        rawBody,
        signatureHeader: stripeSignature(rawBody, "whsec_test"),
      }),
    ).resolves.toEqual({
      kind: "payout-readiness-updated",
      providerEventId: "evt_account_v1",
      providerReference: "acct_v1",
      readiness: {
        providerReference: "acct_v1",
        ownerAccountId: null,
        contactEmail: null,
        onboardingStatus: "pending",
        transferCapabilityStatus: "active",
        payoutCapabilityStatus: "active",
        payoutDestinationStatus: "missing",
        payoutDestinationFingerprint: null,
        payoutAccountDashboard: "express",
        lossesCollector: "stripe",
        feesCollector: "unknown",
        requirementsCollector: "stripe",
        blockingRequirements: [
          "external_account",
          "provider_dashboard_posture",
          "provider_fee_payer_posture",
          "provider_loss_liability_posture",
          "provider_requirement_collection_posture",
        ],
        advisoryRequirements: [],
        disabledReason: null,
        requirementsDeadline: null,
      },
      occurredAt: "2026-04-12T13:20:00.000Z",
    });
    expect(calls).toEqual(["https://stripe.test/v1/accounts/acct_v1"]);
  });

  it("Stripe webhook parser rejects stale signatures", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-12T14:00:00.000Z"));
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
    });
    const rawBody = JSON.stringify({
      type: "payout.paid",
      created: 1_776_000_000,
      data: { object: { id: "po_123", status: "paid" } },
    });

    await expect(
      adapter.parseMoneyMovementWebhook({
        rawBody,
        signatureHeader: stripeSignature(rawBody, "whsec_test"),
      }),
    ).rejects.toThrow("Stripe webhook signature timestamp is outside tolerance.");
  });

  it.each([
    ["v1", "/v1/accounts/acct_a%2F..%2Fb%3Fc"],
    ["v2", "/v2/core/accounts/acct_a%2F..%2Fb%3Fc"],
  ] as const)(
    "keeps an account reference inside its own path segment in Accounts %s mode",
    async (accountsApi, path) => {
      const requests: string[] = [];
      globalThis.fetch = withDestination(
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          requests.push(`${init?.method} ${url}`);
          return Response.json(
            url.endsWith("/v1/account_links") ? { url: "https://connect.test/link" } : { id: "acct_a" },
          );
        }) as typeof fetch,
      );
      const adapter = createStripeConnectMoneyMovementGateway({
        secretKey: "sk_test",
        webhookSecret: "whsec_test",
        apiBaseUrl: "https://stripe.test",
        accountsApi,
      });

      await adapter.createPayoutSetupLink({
        accountId: "acc_seller" as never,
        providerReference: "acct_a/../b?c",
        contactEmail: "seller@example.test",
        returnUrl: "https://chasesets.test/return",
        refreshUrl: "https://chasesets.test/refresh",
        idempotencyKey: "link-key",
      });

      const [update, retrieve] = requests;
      expect(update).toBe(`POST https://stripe.test${path}`);
      expect(retrieve?.split("?")[0]).toBe(`GET https://stripe.test${path}`);
    },
  );

  it("verifies every v1 signature and accepts configured previous secrets during rotation", async () => {
    const timestamp = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: "evt_rotated",
      type: "payout.paid",
      created: timestamp,
      data: { object: { id: "po_rotated", status: "paid" } },
    });
    const previousDigest = stripeSignature(rawBody, "whsec_previous", timestamp).split("v1=")[1];
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_current",
      previousWebhookSecrets: ["whsec_previous"],
    });

    await expect(
      adapter.parseMoneyMovementWebhook({
        rawBody,
        signatureHeader: `t=${timestamp},v1=${"0".repeat(64)},v1=${previousDigest}`,
      }),
    ).resolves.toMatchObject({
      providerEventId: "evt_rotated",
      providerPayoutReference: "po_rotated",
      amount: null,
      currencyCode: null,
    });
  });

  it("rejects webhook signatures with a digest created from a different secret", async () => {
    const timestamp = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({ id: "evt_bad_digest", type: "payout.paid", data: {} });
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_current",
    });

    await expect(
      adapter.parseMoneyMovementWebhook({
        rawBody,
        signatureHeader: stripeSignature(rawBody, "whsec_different", timestamp),
      }),
    ).rejects.toThrow("Stripe webhook signature verification failed.");
  });

  it("rejects tampered webhook payloads even when the original payload was signed", async () => {
    const timestamp = Math.floor(Date.now() / 1000);
    const originalBody = JSON.stringify({ type: "payout.paid", data: { object: { id: "po_original" } } });
    const adapter = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
    });

    await expect(
      adapter.parseMoneyMovementWebhook({
        rawBody: `${originalBody} `,
        signatureHeader: stripeSignature(originalBody, "whsec_test", timestamp),
      }),
    ).rejects.toThrow("Stripe webhook signature verification failed.");
  });
});

describe("one payout account per seller", () => {
  type Listed = Readonly<{ id?: string; metadata?: Record<string, string> | null }>;
  const ownedBy = (id: string, accountId: string): Listed => ({ id, metadata: { chase_sets_account_id: accountId } });
  const listPage = (data: readonly Listed[], more = false) => ({ data, has_more: more });
  const created = { v1: "/v1/accounts", v2: "/v2/core/accounts" } as const;

  /** Stripe with the pages of accounts it lists, the closed ones, an answer to a creation, and every request it got. */
  function stripe(
    api: "v1" | "v2",
    options: Readonly<{
      pages?: readonly unknown[];
      closed?: readonly string[];
      /** What an account says about its owner when it is read by itself. By default what the list says. */
      owner?: Record<string, string> | null;
      create?: () => Response;
      list?: (page: number, signal: AbortSignal | null | undefined) => Promise<void>;
    }> = {},
  ) {
    const requests: string[] = [];
    const queries: Record<string, string>[] = [];
    globalThis.fetch = withDestination(
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        requests.push(`${init?.method} ${url.pathname}`);
        if (url.pathname === "/v1/balance_settings") {
          requests.push(`manual payouts on ${(init?.headers as Headers).get("Stripe-Account")}`);
          return Response.json({});
        }
        if (url.pathname === created[api] && init?.method === "POST") {
          return options.create?.() ?? Response.json({ id: "acct_new" });
        }
        if (url.pathname === "/v1/accounts") {
          queries.push(Object.fromEntries(url.searchParams));
          await options.list?.(queries.length, init?.signal);
          return Response.json(options.pages?.[queries.length - 1] ?? listPage([]));
        }
        const id = url.pathname.split("/").at(-1)!;
        const listed = (options.pages ?? []).flatMap((page) => (page as { data?: readonly Listed[] }).data ?? []);
        return Response.json({
          id,
          requirements: {},
          metadata: options.owner === undefined ? listed.find((entry) => entry.id === id)?.metadata : options.owner,
          [api === "v1" ? "deleted" : "closed"]: options.closed?.includes(id),
        });
      }) as typeof fetch,
    );
    const gateway = createStripeConnectMoneyMovementGateway({
      secretKey: "sk_test",
      webhookSecret: "whsec_test",
      accountsApi: api,
      apiBaseUrl: "https://stripe.test",
    });
    const ensure = (accountId: AccountId) =>
      gateway.ensurePayoutAccount({
        accountId,
        currencyCode: "usd",
        idempotencyKey: "account-key",
        onAccountLookupIncomplete: () => {
          requests.push("lookup incomplete");
        },
      });
    return { ensure, requests, queries, created: () => requests.includes(`POST ${created[api]}`) };
  }

  it.each(["v1", "v2"] as const)(
    "uses the account that was made through %s for the seller but never recorded",
    async (api) => {
      const fake = stripe(api, {
        pages: [
          listPage([
            ownedBy("acct_other", newSeller),
            { id: "acct_bare", metadata: null },
            ownedBy("acct_own", oldSeller),
          ]),
        ],
      });

      await expect(fake.ensure(oldSeller)).resolves.toMatchObject({ providerReference: "acct_own" });
      expect(fake.requests).toEqual([
        "GET /v1/accounts",
        `GET ${created[api]}/acct_own`,
        "POST /v1/balance_settings",
        // Setting the schedule may be what failed the first time.
        "manual payouts on acct_own",
      ]);
    },
  );

  it.each(["v1", "v2"] as const)("creates an account through %s when Stripe has none for the seller", async (api) => {
    const fake = stripe(api, { pages: [listPage([ownedBy("acct_other", newSeller)])] });

    await expect(fake.ensure(oldSeller)).resolves.toMatchObject({ providerReference: "acct_new" });
  });

  it("reads every page of the list, from a day before the seller joined", async () => {
    const fake = stripe("v2", {
      pages: [
        listPage([ownedBy("acct_one", newSeller)], true),
        listPage([ownedBy("acct_two", newSeller)], true),
        listPage([ownedBy("acct_own", oldSeller)]),
      ],
    });

    await expect(fake.ensure(oldSeller)).resolves.toMatchObject({ providerReference: "acct_own" });
    const first = { limit: "100", "created[gte]": String(Date.parse("2016-07-29T23:54:10Z") / 1000) };
    expect(fake.queries).toEqual([
      first,
      { ...first, starting_after: "acct_one" },
      { ...first, starting_after: "acct_two" },
    ]);
  });

  it.each(["v1", "v2"] as const)("does not count accounts closed or deleted in %s", async (api) => {
    const pages = [listPage([ownedBy("acct_closed", oldSeller), ownedBy("acct_own", oldSeller)])];
    const one = stripe(api, { pages, closed: ["acct_closed"] });
    await expect(one.ensure(oldSeller)).resolves.toMatchObject({ providerReference: "acct_own" });

    const none = stripe(api, { pages, closed: ["acct_closed", "acct_own"] });
    await expect(none.ensure(oldSeller)).resolves.toMatchObject({ providerReference: "acct_new" });
  });

  it.each([
    [
      "has two accounts for the seller",
      [listPage([ownedBy("acct_a", oldSeller)], true), listPage([ownedBy("acct_b", oldSeller)])],
    ],
    [
      "has an account for the seller without its name",
      [listPage([{ metadata: { chase_sets_account_id: oldSeller } }])],
    ],
    ["does not say whether there is more", [{ data: [] }]],
    ["answers without a list", [{}]],
    ["has more but no place to go on from", [listPage([], true)]],
  ])("creates nothing when Stripe %s", async (_case, pages) => {
    const fake = stripe("v2", { pages });

    await expect(fake.ensure(oldSeller)).rejects.toMatchObject({ code: "provider_account_owner_unclear" });
    expect(fake.created()).toBe(false);
  });

  describe("when the seller can't wait for the rest of the list", () => {
    const strangers = listPage([ownedBy("acct_other", newSeller)], true);
    const own = listPage([ownedBy("acct_own", oldSeller)], true);
    const pages = (first: unknown) => [first, ...Array.from({ length: 199 }, () => strangers)];
    /** Each page takes three seconds, unless the request is given up. */
    const slow = (_page: number, signal: AbortSignal | null | undefined) =>
      new Promise<void>((resolve, reject) => {
        setTimeout(resolve, 3_000);
        signal?.addEventListener("abort", () => reject(signal.reason));
      });
    const limits = [
      ["time", slow, 2],
      ["pages", undefined, 100],
    ] as const;

    it.each(limits)("creates an account and reports it when the %s ran out", async (_limit, list, read) => {
      vi.useFakeTimers();
      const fake = stripe("v2", { pages: pages(strangers), list });

      const ensured = fake.ensure(oldSeller);
      await vi.advanceTimersByTimeAsync(4_000);
      await expect(ensured).resolves.toMatchObject({ providerReference: "acct_new" });
      expect(fake.queries).toHaveLength(read);
      // Reported first, so it is known even if the creation fails.
      expect(fake.requests.filter((request) => request !== "GET /v1/accounts").slice(0, 2)).toEqual([
        "lookup incomplete",
        "POST /v2/core/accounts",
      ]);
    });

    it.each(limits)("uses the one account it had found when the %s ran out", async (_limit, list, read) => {
      vi.useFakeTimers();
      const fake = stripe("v2", { pages: pages(own), list });

      const ensured = fake.ensure(oldSeller);
      await vi.advanceTimersByTimeAsync(4_000);
      await expect(ensured).resolves.toMatchObject({ providerReference: "acct_own" });
      expect(fake.queries).toHaveLength(read);
      expect(fake.created()).toBe(false);
      expect(fake.requests).not.toContain("lookup incomplete");
    });

    it("creates nothing when it had found two", async () => {
      const two = listPage([ownedBy("acct_a", oldSeller), ownedBy("acct_b", oldSeller)], true);
      const fake = stripe("v2", { pages: pages(two) });

      await expect(fake.ensure(oldSeller)).rejects.toMatchObject({ code: "provider_account_owner_unclear" });
      expect(fake.created()).toBe(false);
    });

    it("keeps Stripe's refusal of a creation when it had found none", async () => {
      const refused = () => Response.json({ error: { message: "Keys must match." } }, { status: 400 });
      const fake = stripe("v2", { create: refused, pages: pages(own).fill(own) });

      await expect(fake.ensure(newSeller)).rejects.toThrow("Keys must match.");
      expect(fake.queries).toHaveLength(100);
      expect(fake.requests).not.toContain("lookup incomplete");
    });
  });

  it.each([["another owner", { chase_sets_account_id: newSeller }] as const, ["no owner", null] as const])(
    "refuses a listed account that names %s when it is read by itself",
    async (_case, owner) => {
      const fake = stripe("v2", { pages: [listPage([ownedBy("acct_own", oldSeller)])], owner });

      await expect(fake.ensure(oldSeller)).rejects.toMatchObject({ code: "provider_account_owner_mismatch" });
      // Nothing is created, and the account's payout schedule stays as it is.
      expect(fake.requests).toEqual(["GET /v1/accounts", "GET /v2/core/accounts/acct_own"]);
    },
  );

  it("creates nothing when Stripe can't be asked", async () => {
    const fake = stripe("v2");
    globalThis.fetch = vi.fn(async () => Response.json({ error: { message: "Try again." } }, { status: 503 }));

    await expect(fake.ensure(oldSeller)).rejects.toMatchObject({ providerStatus: 503 });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("does not read the list for a seller Stripe can't have forgotten", async () => {
    const fake = stripe("v2");

    await expect(fake.ensure(newSeller)).resolves.toMatchObject({ providerReference: "acct_new" });
    expect(fake.queries).toEqual([]);
  });

  it("reads the list once Stripe may have forgotten the key", async () => {
    vi.useFakeTimers();
    for (const [api, hours] of [
      ["v1", 24],
      ["v2", 30 * 24],
    ] as const) {
      vi.setSystemTime(Date.now() + hours * 60 * 60 * 1000);
      const fake = stripe(api);
      await fake.ensure(newSeller);
      expect(fake.queries).toHaveLength(1);
    }
  });

  it("uses the account of an earlier creation when Stripe refuses to repeat it", async () => {
    const refused = () => Response.json({ error: { message: "Keys must match." } }, { status: 400 });
    const found = stripe("v2", { create: refused, pages: [listPage([ownedBy("acct_own", newSeller)])] });
    await expect(found.ensure(newSeller)).resolves.toMatchObject({ providerReference: "acct_own" });

    const none = stripe("v2", { create: refused });
    await expect(none.ensure(newSeller)).rejects.toThrow("Keys must match.");
  });

  it("says what is wrong when a creation is refused and the seller's account can't be told", async () => {
    const refused = () => Response.json({ error: { message: "Keys must match." } }, { status: 400 });
    const two = stripe("v2", {
      create: refused,
      pages: [listPage([ownedBy("acct_a", newSeller), ownedBy("acct_b", newSeller)])],
    });
    await expect(two.ensure(newSeller)).rejects.toMatchObject({ code: "provider_account_owner_unclear" });

    const unread = stripe("v2", {
      create: refused,
      list: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(unread.ensure(newSeller)).rejects.toThrow("Keys must match.");
  });
});
