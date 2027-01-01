import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryFunction, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createFakePaymentProcessorGateway } from "@chase-sets/payment-processing/test-support";
import {
  checkoutProcessingFeePolicyResolverFor,
  quotedCheckoutProcessingFeePolicyValue,
} from "../../../tests/test-support/checkout-processing-fee-policy";
import type { WalletFundingAccountLimits } from "../domain/account-limits";
import type { WalletFundingId } from "../domain/domain";
import { decodeWalletFundingAccountLimits, defaultWalletFundingAccountLimits } from "./account-limits-policy";
import type { PrepaidHolding } from "./prepaid-holdings";
import { createWalletFundingRuntime, type WalletFundingRuntimeDeps } from "./runtime";
import { createFundingSpendWait } from "./spend-wait";

const accountId = "acc_synthetic" as const;
const context: EventStoreContext = {
  tenantId: "tnt_synthetic",
  audit: { performedByUserId: "usr_synthetic", forAccountId: accountId },
};
const at = "2026-12-31T12:00:00.000Z";
const day = 24 * 60 * 60 * 1000;
const before = (ms: number) => new Date(Date.parse(at) - ms).toISOString();

type Reservation = { fundingId: string; amount: string; released: boolean; recent: boolean };

/** The creation reservations as one table, with the account's transaction lock. */
function reservationPool(rows: Reservation[]): PgTransactionalPool {
  let tail = Promise.resolve();
  const answer = (sql: string, values: readonly unknown[] = []): unknown[] => {
    if (sql.includes("COALESCE(sum")) {
      const cents = rows
        .filter((row) => !row.released && row.recent)
        .map((row) => Math.round(Number(row.amount) * 100));
      return [{ amount: (cents.reduce((total, one) => total + one, 0) / 100).toFixed(2) }];
    }
    if (sql.includes("WHERE funding_id = $1") && sql.includes("SELECT account_id"))
      return rows
        .filter((row) => row.fundingId === values[0])
        .map((row) => ({ account_id: accountId, requested_amount: row.amount, released: row.released }));
    if (sql.startsWith("SELECT funding_id, requested_amount"))
      return rows.filter((row) => !row.released).map((row) => ({ funding_id: row.fundingId, amount: row.amount }));
    if (sql.startsWith("INSERT INTO payments_wallet_funding_creation_reservations"))
      rows.push({ fundingId: String(values[0]), amount: String(values[2]), released: false, recent: true });
    return [];
  };
  const query: PgQueryFunction = async <Row>(sql: string, values?: readonly unknown[]) => ({
    rows: answer(sql, values) as Row[],
  });
  return {
    query,
    connect: async () => {
      let unlock = () => {};
      return {
        query: async <Row>(sql: string, values?: readonly unknown[]) => {
          if (sql.includes("pg_advisory_xact_lock")) {
            const held = tail;
            tail = new Promise((resolve) => (unlock = resolve));
            await held;
          }
          const result = await query<Row>(sql, values);
          if (/^\s*(COMMIT|ROLLBACK)/i.test(sql)) unlock();
          return result;
        },
        release: () => {},
      };
    },
  };
}

function harness(
  options: Readonly<{
    createdAt?: string | null;
    holdings?: readonly PrepaidHolding[];
    reservations?: Reservation[];
    accountLimits?: Partial<WalletFundingAccountLimits>;
    deps?: Partial<WalletFundingRuntimeDeps>;
  }> = {},
) {
  const reservations = options.reservations ?? [];
  const createPaymentSession = vi.fn(async (input: Readonly<{ paymentId: string }>) => ({
    processorName: "stripe" as const,
    processorPaymentKind: "payment-intent" as const,
    processorPaymentReference: `pi_${input.paymentId}`,
    processorClientSecret: "synthetic-client-secret",
    processorRedirectUrl: null,
    processorStatus: "requires_confirmation",
  }));
  const runtime = createWalletFundingRuntime({
    eventStore: createInMemoryEventStore().eventStore,
    pool: reservationPool(reservations),
    processorGateway: { ...createFakePaymentProcessorGateway(), createPaymentSession },
    now: () => new Date(at),
    environment: { DEPLOYMENT_ENVIRONMENT: "test" },
    walletFundingEligibilityResolver: {
      resolve: async () => ({
        goodStanding: true,
        paymentsTerms: "not-active",
        accountCreatedAt: options.createdAt === undefined ? before(400 * day) : options.createdAt,
      }),
    },
    prepaidBalanceSwitch: { acceptsFunding: () => true },
    prepaidHoldings: { read: async () => options.holdings ?? [] },
    resolveAccountLimits: async () => ({ ...defaultWalletFundingAccountLimits, ...options.accountLimits }),
    checkoutProcessingFeePolicyResolver: checkoutProcessingFeePolicyResolverFor(quotedCheckoutProcessingFeePolicyValue),
    ...options.deps,
  });
  const input = (requestedAmount: string, fundingId: WalletFundingId) => ({
    fundingId,
    accountId,
    requestedAmount,
    currencyCode: "usd",
    paymentMethodCategory: "card",
  });
  const quote = (amount: string, fundingId: WalletFundingId = "wfp_one") =>
    runtime.create(input(amount, fundingId), context);
  const start = async (amount: string, fundingId: WalletFundingId = "wfp_one", quotedAmount = amount) => {
    // The fee does not depend on the limits, so a quote read earlier is still the same quote.
    const quoted = await harnessQuote(quotedAmount);
    return runtime.create({ ...input(amount, fundingId), quoteFingerprint: quoted }, context);
  };
  return { runtime, quote, start, reservations, createPaymentSession };
}

/** The fingerprint an account without limits in its way is quoted for an amount. */
async function harnessQuote(amount: string): Promise<string> {
  const quoted = await harness().quote(amount);
  if (!("quote" in quoted) || !quoted.quote) throw new Error("expected a quote");
  return quoted.quote.quote_fingerprint;
}

const lot = (fundingId: string, remainingAmount: string): PrepaidHolding => ({ fundingId, remainingAmount });
const reserved = (fundingId: string, amount: string, patch: Partial<Reservation> = {}): Reservation => ({
  fundingId,
  amount,
  released: false,
  recent: true,
  ...patch,
});

describe("the most added money an account may hold", () => {
  it("takes an amount that reaches the cap exactly and refuses one cent more, when quoted and when started", async () => {
    const exact = harness({ holdings: [lot("wfp_old", "1900.00")] });
    expect((await exact.quote("100.00")).outcome).toBe("quoted");
    expect((await exact.start("100.00")).outcome).toBe("created");
    const over = harness({ holdings: [lot("wfp_old", "1900.01")] });
    await expect(over.quote("100.00")).rejects.toMatchObject({ code: "funding_balance_limit_exceeded" });
    await expect(over.start("100.00")).rejects.toMatchObject({ code: "funding_balance_limit_exceeded" });
    expect(over.createPaymentSession).not.toHaveBeenCalled();
    expect(over.reservations).toEqual([]);
  });

  it("counts a payment that was started and not finished, however long ago, and each funding once", async () => {
    const started = [reserved("wfp_started", "300.00", { recent: false })];
    await expect(
      harness({ holdings: [lot("wfp_old", "1600.01")], reservations: started }).quote("100.00"),
    ).rejects.toMatchObject({ code: "funding_balance_limit_exceeded" });
    // Once the Wallet was credited, only what is left of the funding counts.
    const credited = harness({
      holdings: [lot("wfp_old", "1600.01"), lot("wfp_started", "0.00")],
      reservations: started,
    });
    expect((await credited.quote("100.00")).outcome).toBe("quoted");
    const released = harness({
      holdings: [lot("wfp_old", "1900.00")],
      reservations: [reserved("wfp_cancelled", "500.00", { released: true })],
    });
    expect((await released.quote("100.00")).outcome).toBe("quoted");
  });

  it("lets only one of two payments started at the same moment through", async () => {
    const h = harness({ holdings: [lot("wfp_old", "1850.00")] });
    const answers = await Promise.allSettled([h.start("100.00", "wfp_first"), h.start("100.00", "wfp_second")]);
    expect(answers.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(answers.find(({ status }) => status === "rejected")).toMatchObject({
      reason: { code: "funding_balance_limit_exceeded" },
    });
    expect(h.createPaymentSession).toHaveBeenCalledOnce();
    expect(h.reservations).toHaveLength(1);
  });

  it("refuses while the Wallet cannot say what the account holds", async () => {
    const unbound = harness({ deps: { prepaidHoldings: undefined } });
    await expect(unbound.quote("10.00")).rejects.toMatchObject({ code: "funding_balance_unavailable" });
    expect(await unbound.runtime.availability(accountId)).toEqual({
      available: false,
      reason: "funding_balance_unavailable",
    });
    const failing = harness({
      deps: { prepaidHoldings: { read: async () => Promise.reject(new Error("wallet unavailable")) } },
    });
    await expect(failing.quote("10.00")).rejects.toThrow("wallet unavailable");
  });
});

describe("limits of a new account", () => {
  it("apply until the thirtieth day has passed, to the millisecond", async () => {
    const last = harness({ createdAt: before(30 * day - 1) });
    await expect(last.quote("100.01")).rejects.toMatchObject({ code: "funding_above_maximum" });
    await expect(last.start("100.01")).rejects.toMatchObject({ code: "funding_above_maximum" });
    expect((await last.start("100.00")).outcome).toBe("created");
    const grown = harness({ createdAt: before(30 * day) });
    expect((await grown.start("500.00")).outcome).toBe("created");
  });

  it("allow 200.00 in thirty days", async () => {
    const h = harness({
      createdAt: before(day),
      reservations: [reserved("wfp_a", "100.00"), reserved("wfp_b", "50.00")],
    });
    await expect(h.quote("50.01")).rejects.toMatchObject({ code: "funding_rolling_limit_exceeded" });
    expect((await h.start("50.00")).outcome).toBe("created");
    await expect(h.start("5.00", "wfp_two")).rejects.toMatchObject({ code: "funding_rolling_limit_exceeded" });
  });

  it("apply to an account whose age nobody knows", async () => {
    await expect(harness({ createdAt: null }).quote("100.01")).rejects.toMatchObject({ code: "funding_above_maximum" });
  });
});

describe("what an account is told it can add", () => {
  it("is never more than a payment would be allowed", async () => {
    const h = harness({ holdings: [lot("wfp_old", "1900.00")], reservations: [reserved("wfp_started", "60.00")] });
    expect(await h.runtime.availability(accountId)).toEqual({
      available: true,
      currencyCode: "usd",
      minimumAmount: "5.00",
      maximumAmount: "40.00",
      rollingRemainingAmount: "1940.00",
      maximumBalanceAmount: "2000.00",
      balanceRemainingAmount: "40.00",
      newAccount: null,
      spendWaitHours: { card: 0 },
    });
    expect((await h.start("40.00")).outcome).toBe("created");
  });

  it("states a new account's limits and until when they apply", async () => {
    expect(await harness({ createdAt: before(10 * day) }).runtime.availability(accountId)).toMatchObject({
      available: true,
      maximumAmount: "100.00",
      rollingRemainingAmount: "200.00",
      newAccount: {
        until: "2027-01-20T12:00:00.000Z",
        maximumAmount: "100.00",
        rollingThirtyDayMaximumAmount: "200.00",
      },
      spendWaitHours: { card: 72 },
    });
    expect(await harness({ createdAt: null }).runtime.availability(accountId)).toMatchObject({
      newAccount: { until: null },
      spendWaitHours: { card: 72 },
    });
  });

  it("says which limit leaves less than the smallest payment, and still states the limits", async () => {
    expect(await harness({ holdings: [lot("wfp_old", "1995.01")] }).runtime.availability(accountId)).toEqual({
      available: false,
      reason: "funding_balance_limit_exceeded",
      maximumBalanceAmount: "2000.00",
      balanceRemainingAmount: "4.99",
      newAccount: null,
      spendWaitHours: { card: 0 },
    });
    expect(
      await harness({ createdAt: before(day), reservations: [reserved("wfp_a", "200.00")] }).runtime.availability(
        accountId,
      ),
    ).toMatchObject({ available: false, reason: "funding_rolling_limit_exceeded", balanceRemainingAmount: "1800.00" });
    // More than the cap can be held when money came back; nothing is left to add then.
    expect(await harness({ holdings: [lot("wfp_old", "2100.00")] }).runtime.availability(accountId)).toMatchObject({
      available: false,
      balanceRemainingAmount: "0.00",
    });
  });
});

describe("how long added money waits", () => {
  const wait = (createdAt: string | null, limits: WalletFundingAccountLimits = defaultWalletFundingAccountLimits) => {
    const accountCreatedAt = vi.fn(async () => createdAt);
    return {
      accountCreatedAt,
      ...createFundingSpendWait({ resolveAccountLimits: async () => limits, accountCreatedAt }),
    };
  };
  const captured = (ms: number) => [{ fundingId: "wfp_one", capturedAt: before(ms) }];
  const hour = 60 * 60 * 1000;

  it("is 72 hours for an account that was new when the money was captured", async () => {
    const spendable = await wait(before(5 * day)).spendableAt({ accountId, at, fundings: captured(hour) });
    expect(spendable.get("wfp_one")).toBe(before(hour - 72 * hour));
  });

  it("is not shortened when the account stops being new meanwhile", async () => {
    const spendable = await wait(before(30 * day + hour)).spendableAt({ accountId, at, fundings: captured(2 * hour) });
    expect(spendable.get("wfp_one")).toBe(before(2 * hour - 72 * hour));
  });

  it("is none from the thirtieth day on", async () => {
    const spendable = await wait(before(30 * day + hour)).spendableAt({ accountId, at, fundings: captured(hour) });
    expect(spendable.get("wfp_one")).toBe(before(hour));
  });

  it("is taken to apply when the account's age is not known, and is not asked about when it cannot matter", async () => {
    const unknown = wait(null);
    expect((await unknown.spendableAt({ accountId, at, fundings: captured(hour) })).get("wfp_one")).toBe(
      before(hour - 72 * hour),
    );
    const old = wait(null);
    expect(Date.parse((await old.spendableAt({ accountId, at, fundings: captured(72 * hour) })).get("wfp_one")!)).toBe(
      Date.parse(at),
    );
    expect(old.accountCreatedAt).not.toHaveBeenCalled();
  });
});

describe("the account limits policy", () => {
  it("fills what a stored document leaves out and refuses what it does not know", () => {
    expect(decodeWalletFundingAccountLimits({})).toEqual(defaultWalletFundingAccountLimits);
    expect(decodeWalletFundingAccountLimits({ maximumBalanceAmount: "500.00" })).toEqual({
      ...defaultWalletFundingAccountLimits,
      maximumBalanceAmount: "500.00",
    });
    expect(decodeWalletFundingAccountLimits({ spendWaitHours: { card: { established: 24 } } }).spendWaitHours).toEqual({
      card: { newAccount: 72, established: 24 },
    });
    for (const value of [
      null,
      [],
      { bypass: true },
      { maximumBalanceAmount: "0.00" },
      { maximumBalanceAmount: 2000 },
      { maximumBalanceAmount: null },
      { newAccountDays: -1 },
      { newAccountDays: 1.5 },
      { newAccountDays: 366 },
      { newAccountMaximumAmount: "200.01" },
      { spendWaitHours: { "bank-account": { newAccount: 1, established: 1 } } },
      { spendWaitHours: { card: { newAccount: 721 } } },
      { spendWaitHours: { card: { newAccount: 1, bypass: true } } },
    ])
      expect(() => decodeWalletFundingAccountLimits(value)).toThrow("funding_account_limits_invalid");
  });
});
