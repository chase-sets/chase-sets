import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { buildPlatformApiApp, createPlatformApiHost } from "../src/app";
import { closePlatformApiPools, createPlatformApiPools } from "../src/database-pools";

const fundings = "/api/marketplace/account/wallet-fundings";
const fundingId = "wfp_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const amount = { requestedAmount: "10.00", currencyCode: "usd", paymentMethodCategory: "card" };
const accountId = "acc_synthetic_funder";

// The composed API with Settlement's own switch: Payments is asked over HTTP, as a page or an agent asks it.
describe("adding funds by card while Settlement's Prepaid Balance setting is off", () => {
  const pools = createPlatformApiPools({
    runtimeProfile: "public",
    sharedDatabaseUrl: "postgresql://localhost/synthetic_never_connected",
    contextDatabaseUrls: {
      identity: "postgresql://localhost/synthetic_identity_never_connected",
      payments: "postgresql://localhost/synthetic_payments_never_connected",
      settlement: "postgresql://localhost/synthetic_settlement_never_connected",
    },
    port: 6182,
  });
  const fundingPools = [pools.identity, pools.payments, pools.settlement];
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  afterAll(() => closePlatformApiPools(pools));

  function compose(setting: string | undefined, environment: "staging" | "production") {
    vi.stubEnv("SETTLEMENT_PREPAID_BALANCE_ENABLED", setting);
    vi.stubEnv("DEPLOYMENT_ENVIRONMENT", environment);
    // Payments' own production approval alone must not be enough.
    const approved = environment === "production";
    vi.stubEnv("PRODUCTION_WALLET_FUNDING_APPROVED", approved ? "true" : undefined);
    vi.stubEnv("PRODUCTION_WALLET_FUNDING_REFERENCE", approved ? "synthetic-approval" : undefined);
    const statements: string[] = [];
    const connects = fundingPools.map((pool) => {
      vi.spyOn(pool, "query").mockImplementation(async (sql) => {
        statements.push(sql);
        return { rows: [] };
      });
      return vi.spyOn(pool, "connect").mockRejectedValue(new Error("unexpected database write"));
    });
    const fake = createFakePaymentProcessorGateway();
    const charge = vi.fn<typeof fake.createPaymentSession>(async () => {
      throw new Error("unexpected provider call");
    });
    const app = buildPlatformApiApp(
      createPlatformApiHost({
        runtimeProfile: "public",
        pools,
        hostPorts: {
          capabilityAdministrationAuthority: { kind: "deny-all", diagnostic: "authority_absent" },
          processorGateway: { ...fake, createPaymentSession: charge },
        },
      }),
      {
        resolveActor: async () => ({
          sessionId: "ses_synthetic",
          tenantId: "tnt_synthetic",
          userId: "usr_synthetic",
          accountId,
          membershipId: "mbr_synthetic",
          roleKey: "owner",
          permissions: ["orders.view", "orders.manage", "payouts.view"],
        }),
      },
    );
    return {
      charge,
      nothingWritten: () => {
        expect(statements.filter((sql) => /^\s*(INSERT|UPDATE|DELETE)/i.test(sql))).toEqual([]);
        for (const connect of connects) expect(connect).not.toHaveBeenCalled();
      },
      availability: async () => (await app.request(`${fundings}/availability`)).json(),
      post: async (body: Record<string, unknown>) => {
        const response = await app.request(fundings, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
      },
    };
  }

  it.each([
    [undefined, "staging"],
    [undefined, "production"],
    ["false", "staging"],
    ["1", "production"],
  ] as const)("offers and starts nothing with the setting %s in %s", async (setting, environment) => {
    const api = compose(setting, environment);
    const refused = { status: 400, body: { error: { code: "funding_prepaid_balance_off" } } };
    expect(await api.availability()).toEqual({ available: false, reason: "funding_prepaid_balance_off" });
    expect(await api.post(amount)).toEqual(refused);
    expect(await api.post({ ...amount, fundingId, quoteFingerprint: "synthetic" })).toEqual(refused);
    expect(api.charge).not.toHaveBeenCalled();
    api.nothingWritten();
  });

  it.each(["staging", "production"] as const)(
    "is refused in %s for that setting and nothing else (control: with it on, the next rule answers)",
    async (environment) => {
      const answer = await compose("true", environment).availability();
      expect(answer).toMatchObject({ available: false, reason: expect.stringMatching(/^funding_account_/) });
    },
  );
});
