import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import {
  consentActivationAuthorityStreamId,
  decodeConsentActivationAuthoritySnapshot,
  readConsentActivationAuthority,
} from "@chase-sets/platform-policy/consent-activation-authority";
import { buildPlatformApiApp, createPlatformApiHost } from "../src/app";
import { closePlatformApiPools, createPlatformApiPools } from "../src/database-pools";

const fundings = "/api/marketplace/account/wallet-fundings";
const fundingId = "wfp_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const amount = { requestedAmount: "10.00", currencyCode: "usd", paymentMethodCategory: "card" };
const accountId = "acc_synthetic_funder";

// Keep publication independent of activation, even after the shipped Terms are published.
const { paymentsTerms } = vi.hoisted(() => ({ paymentsTerms: {} as Record<string, unknown> }));
const published = { version: "v999", publicationStatus: "published", consentActivatable: true };
const unpublished = { version: "v999", publicationStatus: "approved-not-in-effect", consentActivatable: false };
vi.mock("@chase-sets/public-docs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/public-docs")>();
  Object.assign(paymentsTerms, actual.publicPolicyPublicationRecords["payments-terms"]);
  return {
    ...actual,
    publicPolicyPublicationRecords: { ...actual.publicPolicyPublicationRecords, "payments-terms": paymentsTerms },
  };
});
vi.mock("@chase-sets/platform-policy/consent-activation-authority", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/platform-policy/consent-activation-authority")>()),
  readConsentActivationAuthority: vi.fn(),
}));

const shipped = { ...paymentsTerms };

/** Identity's record of which Payments Terms version is in effect. */
function termsInEffect(version: string | null) {
  const policyKey = "identity.payments-terms-active-version";
  const streamId = consentActivationAuthorityStreamId(policyKey);
  const authorityVersion = version ? 2 : 1;
  return decodeConsentActivationAuthoritySnapshot(policyKey, {
    policyKey,
    streamId,
    registered: true,
    status: version ? "active" : "never-activated",
    isActive: version !== null,
    activeVersion: version,
    activeDocumentId: version && "pol_active",
    activationCount: version ? 1 : 0,
    lastTransitionAt: "2026-07-01T00:00:00.000Z",
    authorityVersion,
    guard: { policyKey, streamId, expectedVersion: authorityVersion },
  });
}

/** What the databases answer for an account in good standing, which has or has not accepted v999. */
const goodStanding =
  (accepted: boolean) =>
  (sql: string): Record<string, unknown>[] => {
    if (sql.includes("FROM identity_accounts")) return [{ account_id: accountId, status: "active", badges: [] }];
    if (sql.includes("COALESCE(sum")) return [{ amount: "0.00" }];
    if (!accepted || !/\bpolicy_version\b/.test(sql)) return [];
    return [{ policy_key: "payments-terms", policy_version: "v999", status: "recorded", account_id: accountId }];
  };

// The composed API with Settlement's own switch and Identity's own eligibility: Payments is asked over
// HTTP, as a page or an agent asks it.
describe("whether adding funds by card is offered", () => {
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
  beforeEach(() => vi.mocked(readConsentActivationAuthority).mockResolvedValue(termsInEffect(null)));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    Object.assign(paymentsTerms, shipped);
  });
  afterAll(() => closePlatformApiPools(pools));

  function compose(
    setting: string | undefined,
    environment: "staging" | "production",
    answer: (sql: string) => Record<string, unknown>[] = () => [],
  ) {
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
        return { rows: answer(sql) };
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

  const early = "funding_payments_terms_not_active";
  const required = "funding_payments_terms_required";
  it.each([
    ["not published", unpublished, null, false, { staging: null, production: early }],
    ["published and not yet in effect", published, null, false, { staging: null, production: early }],
    ["in effect and not accepted", published, "v999", false, { staging: required, production: required }],
    ["in effect and accepted", published, "v999", true, { staging: null, production: null }],
    [
      "said to be in effect without being published",
      unpublished,
      "v999",
      true,
      { staging: required, production: required },
    ],
  ] as const)("follows Payments Terms that are %s", async (_name, publication, version, accepted, refusals) => {
    expect(shipped).toMatchObject({ publicationStatus: "published", consentActivatable: true });
    for (const environment of ["staging", "production"] as const) {
      Object.assign(paymentsTerms, shipped, publication);
      vi.mocked(readConsentActivationAuthority).mockResolvedValue(termsInEffect(version));
      const api = compose("true", environment, goodStanding(accepted));
      const code = refusals[environment];
      expect(await api.availability(), environment).toMatchObject(
        code ? { available: false, reason: code } : { available: true, minimumAmount: "5.00" },
      );
      if (!code) continue;
      const error =
        code === required
          ? {
              code,
              message: "An account owner must agree to the Payments Terms on Your agreements before adding money.",
            }
          : { code };
      const refused = { status: 400, body: { error } };
      expect(await api.post(amount), environment).toEqual(refused);
      expect(await api.post({ ...amount, fundingId, quoteFingerprint: "synthetic" }), environment).toEqual(refused);
      expect(api.charge).not.toHaveBeenCalled();
      api.nothingWritten();
    }
  });

  it("is not offered in production without its approval, whatever the terms say", async () => {
    Object.assign(paymentsTerms, published);
    vi.mocked(readConsentActivationAuthority).mockResolvedValue(termsInEffect("v999"));
    const api = compose("true", "production", goodStanding(true));
    for (const [name, value] of [
      ["PRODUCTION_WALLET_FUNDING_APPROVED", "yes"],
      ["PRODUCTION_WALLET_FUNDING_REFERENCE", " "],
    ] as const) {
      const before = process.env[name];
      vi.stubEnv(name, value);
      expect(await api.availability(), name).toEqual({ available: false, reason: "funding_production_not_approved" });
      expect(await api.post(amount), name).toMatchObject({ status: 400 });
      vi.stubEnv(name, before);
    }
    expect(await api.availability()).toMatchObject({ available: true });
  });

  it.each(["staging", "production"] as const)(
    "is refused in %s for that setting and nothing else (control: with it on, the next rule answers)",
    async (environment) => {
      const answer = await compose("true", environment).availability();
      expect(answer).toMatchObject({ available: false, reason: expect.stringMatching(/^funding_account_/) });
    },
  );
});
