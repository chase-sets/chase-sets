import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import { module as paymentsModule } from "../../../index";
import {
  checkoutProcessingFeePolicyResolverFor,
  quotedCheckoutProcessingFeePolicyValue,
} from "../../../tests/test-support/checkout-processing-fee-policy";
import type { WalletFundingId } from "../domain/domain";
import type { PrepaidHolding } from "./prepaid-holdings";
import { createWalletFundingRuntime } from "./runtime";
import { defaultWalletFundingLimits } from "./limits-policy";
import { walletFundingStartTimes } from "../read-model/queries";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error("TEST_DATABASE_URL is required for wallet-funding account limits DB proof.");
const context: EventStoreContext = {
  tenantId: "tnt_identity",
  audit: { performedByUserId: "usr_synthetic", forAccountId: "acc_synthetic" },
};
const ESTABLISHED = "2020-01-01T00:00:00.000Z";

describe("wallet-funding limits when several payments start at the same moment", () => {
  let pools: Readonly<Record<"payments", PgTransactionalPool>>;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl, ["payments"], "wallet_funding_account_limits");
    await ensureMultiContextTestDatabases(databaseUrl, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(paymentsModule, pools.payments);
  });
  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  function runtime(options: Readonly<{ createdAt: string; holdings: readonly PrepaidHolding[] }>) {
    return createWalletFundingRuntime({
      eventStore: createPostgresEventStore({ pool: pools.payments }),
      pool: pools.payments,
      resolveLimits: async () => ({ ...defaultWalletFundingLimits, allowedMethods: ["card", "bank-account"] }),
      processorGateway: {
        ...createFakePaymentProcessorGateway(),
        createPaymentSession: async (input) => ({
          processorName: "stripe",
          processorPaymentKind: "payment-intent",
          processorPaymentReference: `pi_synthetic_${input.paymentId}`,
          processorClientSecret: null,
          processorRedirectUrl: null,
          processorStatus: "requires_confirmation",
        }),
      },
      environment: { DEPLOYMENT_ENVIRONMENT: "test" },
      prepaidBalanceSwitch: { acceptsFunding: () => true },
      prepaidHoldings: { read: async () => options.holdings },
      walletFundingEligibilityResolver: {
        resolve: async () => ({ goodStanding: true, accountCreatedAt: options.createdAt, paymentsTerms: "not-active" }),
      },
      checkoutProcessingFeePolicyResolver: checkoutProcessingFeePolicyResolverFor(
        quotedCheckoutProcessingFeePolicyValue,
      ),
    });
  }

  /** Quotes every payment first, when each one still fits, then starts them all at once. */
  async function startTogether(funding: ReturnType<typeof runtime>, count: number, requestedAmount: string) {
    const inputs = [];
    for (let index = 0; index < count; index += 1) {
      const input = {
        fundingId: `wfp_together_${index}` as WalletFundingId,
        accountId: "acc_synthetic" as const,
        requestedAmount,
        currencyCode: "usd" as const,
        paymentMethodCategory: index % 2 ? "bank-account" : "card",
      };
      const quoted = await funding.create(input, context);
      if (quoted.outcome !== "quoted") throw new Error("The first answer must be a quote.");
      inputs.push({ ...input, quoteFingerprint: quoted.quote.quote_fingerprint });
    }
    const results = await Promise.allSettled(inputs.map((input) => funding.create(input, context)));
    return {
      started: results.filter((result) => result.status === "fulfilled" && result.value.outcome === "created").length,
      refusals: results.flatMap((result) => (result.status === "rejected" ? [result.reason.code] : [])),
    };
  }

  it("reads a reservation inserted by a card-only image as a card", async () => {
    await pools.payments.query(
      `INSERT INTO payments_wallet_funding_creation_reservations (funding_id, account_id, requested_amount, created_at)
       VALUES ('wfp_old_card', 'acc_synthetic', 5.00, $1)`,
      [ESTABLISHED],
    );
    expect((await walletFundingStartTimes(pools.payments, ["wfp_old_card"])).get("wfp_old_card")).toEqual({
      startedAt: ESTABLISHED,
      method: "card",
    });
  });

  it("serializes a bank debit and a card against the same remaining room", async () => {
    const funding = runtime({
      createdAt: ESTABLISHED,
      holdings: [{ fundingId: "wfp_old", remainingAmount: "1990.00" }],
    });
    expect(await startTogether(funding, 2, "10.00")).toEqual({
      started: 1,
      refusals: ["funding_balance_limit_exceeded"],
    });
    expect(await funding.availability("acc_synthetic")).toMatchObject({
      available: false,
      balanceRemainingAmount: "0.00",
    });
  });

  it("keeps an unresolved bank debit in the rolling limit even beyond the window", async () => {
    const funding = runtime({ createdAt: ESTABLISHED, holdings: [] });
    expect((await startTogether(funding, 2, "10.00")).started).toBe(2);
    await pools.payments.query(
      "UPDATE payments_wallet_funding_creation_reservations SET created_at = now() - interval '31 days'",
    );
    expect(await funding.availability("acc_synthetic")).toMatchObject({
      rollingRemainingAmount: "1990.00",
      balanceRemainingAmount: "1980.00",
    });
  });

  it("lets through only what still fits under the cap", async () => {
    const funding = runtime({
      createdAt: ESTABLISHED,
      holdings: [{ fundingId: "wfp_held", remainingAmount: "1975.00" }],
    });
    expect(await startTogether(funding, 5, "10.00")).toEqual({
      started: 2,
      refusals: Array.from({ length: 3 }, () => "funding_balance_limit_exceeded"),
    });
    expect(await funding.availability("acc_synthetic")).toMatchObject({ balanceRemainingAmount: "5.00" });
  });

  it("lets a new account start no more than its own thirty-day limit", async () => {
    const funding = runtime({ createdAt: new Date().toISOString(), holdings: [] });
    expect(await startTogether(funding, 4, "100.00")).toEqual({
      started: 2,
      refusals: Array.from({ length: 2 }, () => "funding_rolling_limit_exceeded"),
    });
  });
});
