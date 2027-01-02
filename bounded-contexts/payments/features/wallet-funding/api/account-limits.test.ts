import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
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
import { walletFundingStartTimes } from "../read-model/queries";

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
function reservationPool(
  rows: Reservation[],
  watch: Readonly<{
    onQuery?: (sql: string) => void | Promise<void>;
    connection?: Readonly<{ take: () => Promise<void>; give: () => void }>;
  }> = {},
): PgTransactionalPool {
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
    if (sql.includes("SET released = true"))
      for (const row of rows.filter(({ fundingId }) => fundingId === values[0])) row.released = true;
    return [];
  };
  const query: PgQueryFunction = async <Row>(sql: string, values?: readonly unknown[]) => ({
    rows: answer(sql, values) as Row[],
  });
  return {
    query: async <Row>(sql: string, values?: readonly unknown[]) => {
      await watch.connection?.take();
      try {
        await watch.onQuery?.(sql);
        return await query<Row>(sql, values);
      } finally {
        watch.connection?.give();
      }
    },
    connect: async () => {
      await watch.connection?.take();
      let unlock = () => {};
      return {
        query: async <Row>(sql: string, values?: readonly unknown[]) => {
          await watch.onQuery?.(sql);
          if (sql.includes("pg_advisory_xact_lock")) {
            const held = tail;
            tail = new Promise((resolve) => (unlock = resolve));
            await held;
          }
          const result = await query<Row>(sql, values);
          if (/^\s*(COMMIT|ROLLBACK)/i.test(sql)) unlock();
          return result;
        },
        release: () => watch.connection?.give(),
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
    onQuery?: (sql: string) => void | Promise<void>;
    connection?: Readonly<{ take: () => Promise<void>; give: () => void }>;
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
    pool: reservationPool(reservations, options),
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

  it("counts money that came back after the start first looked, and ends the payment before it is made", async () => {
    // A refund of 100.00 fails after the start has looked at the balance.
    const read = vi
      .fn()
      .mockResolvedValueOnce([lot("wfp_old", "1850.00")])
      .mockResolvedValue([lot("wfp_old", "1950.00")]);
    const h = harness({ deps: { prepaidHoldings: { read } } });
    await expect(h.start("100.00")).rejects.toMatchObject({ code: "funding_balance_limit_exceeded" });
    expect(read).toHaveBeenCalledTimes(2);
    expect(h.createPaymentSession).not.toHaveBeenCalled();
    expect(h.reservations).toEqual([reserved("wfp_one", "100.00", { released: true })]);
    // Sent again, it is the payment that was ended: it never reaches the processor later.
    expect(await h.runtime.check(accountId, "wfp_one", context)).toMatchObject({ paymentState: "closed" });
    expect(await h.start("100.00")).toMatchObject({ funding: { status: "failed" } });
    expect(h.createPaymentSession).not.toHaveBeenCalled();
  });

  it("lets no two payments through together that only fitted before money came back", async () => {
    // Both are reserved with 1800.00 held. 100.00 comes back before either looks again.
    let reads = 0;
    const read = async () => [lot("wfp_old", ++reads <= 2 ? "1800.00" : "1900.00")];
    const h = harness({ deps: { prepaidHoldings: { read } } });
    const answers = await Promise.allSettled([h.start("100.00", "wfp_first"), h.start("100.00", "wfp_second")]);
    expect(answers.filter(({ status }) => status === "fulfilled").length).toBeLessThanOrEqual(1);
    expect(h.createPaymentSession.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("counts a funding too much, never too little, when it is credited while a start is decided", async () => {
    const started = [reserved("wfp_started", "100.00", { recent: false })];
    const h = harness({ holdings: [lot("wfp_old", "1900.00")], reservations: started });
    await expect(h.start("5.00")).rejects.toMatchObject({ code: "funding_balance_limit_exceeded" });
    const order: string[] = [];
    const watched = harness({
      deps: { prepaidHoldings: { read: async () => (order.push("holdings"), []) } },
      onQuery: (sql) => {
        if (sql.includes("pg_advisory_xact_lock")) order.push("lock");
        if (sql.startsWith("SELECT funding_id, requested_amount")) order.push("reservations");
      },
    });
    await watched.start("5.00");
    expect(order).toEqual(["holdings", "lock", "reservations", "holdings", "reservations"]);
  });

  it("starts any number of payments at once on a pool the Wallet is read from too", async () => {
    // One connection in all, so a start that held it while it reads the Wallet would never end.
    let free = 1;
    const waiting: (() => void)[] = [];
    const connection = {
      take: () =>
        new Promise<void>((resolve) => {
          if (free > 0) {
            free -= 1;
            resolve();
          } else waiting.push(resolve);
        }),
      give: () => {
        const next = waiting.shift();
        if (next) next();
        else free += 1;
      },
    };
    const h = harness({
      connection,
      deps: {
        prepaidHoldings: {
          read: async () => {
            await connection.take();
            await new Promise((resolve) => setImmediate(resolve));
            connection.give();
            return [lot("wfp_old", "1975.00")];
          },
        },
      },
    });
    const ids = Array.from({ length: 6 }, (_, index) => `wfp_${index}` as WalletFundingId);
    const answers = await Promise.allSettled(ids.map((id) => h.start("10.00", id)));
    expect(answers.filter(({ status }) => status === "fulfilled")).toHaveLength(2);
    expect(free).toBe(1);
  }, 2_000);

  it("refuses a start that waits too long for the account's lock, and holds up no other", async () => {
    const sql: string[] = [];
    const busy = harness({
      onQuery: (text) => {
        sql.push(text);
        if (text.includes("pg_advisory_xact_lock")) throw Object.assign(new Error("canceled"), { code: "55P03" });
      },
    });
    await expect(busy.start("10.00")).rejects.toMatchObject({ code: "funding_balance_unavailable" });
    expect(busy.reservations).toEqual([]);
    expect(busy.createPaymentSession).not.toHaveBeenCalled();
    const [limits, lock] = ["lock_timeout", "pg_advisory_xact_lock"].map((part) =>
      sql.findIndex((text) => text.includes(part)),
    );
    expect(limits).toBeGreaterThan(-1);
    expect(limits).toBeLessThan(lock!);
    expect(sql[limits!]).toContain("statement_timeout");

    // One that is stuck before its transaction begins leaves the next alone.
    let first = true;
    const stuck = harness({
      connection: {
        take: () => {
          const waits = first;
          first = false;
          return waits ? new Promise(() => {}) : Promise.resolve();
        },
        give: () => {},
      },
    });
    void stuck.start("10.00", "wfp_stuck");
    await vi.waitFor(() => expect(first).toBe(false));
    expect((await stuck.start("10.00", "wfp_next")).outcome).toBe("created");
  });

  describe("when what the account holds cannot be read", () => {
    const unavailable = { code: "funding_balance_unavailable" };
    const ended = [reserved("wfp_one", "10.00", { released: true })];
    const failed = async () => Promise.reject(new Error("synthetic-secret"));
    const never = () => new Promise<never>(() => {});
    let warned: MockInstance<typeof console.warn>;
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });
    /** Refused only once five seconds have passed without an answer. */
    const refusedAfterFiveSeconds = async (answer: Promise<unknown>, asked: () => boolean) => {
      const refused = vi.fn();
      const settled = answer.then(
        () => refused("answered"),
        (error: unknown) => refused(error),
      );
      // `vi.waitFor` would move the clock.
      while (!asked()) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(refused).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await settled;
      expect(refused).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(unavailable));
    };

    it("refuses a quote, a start and the availability when the first read fails", async () => {
      const h = harness({ deps: { prepaidHoldings: { read: failed } } });
      await expect(h.quote("10.00")).rejects.toMatchObject(unavailable);
      await expect(h.start("10.00")).rejects.toMatchObject(unavailable);
      expect(await h.runtime.availability(accountId)).toEqual({ available: false, reason: unavailable.code });
      expect(h.reservations).toEqual([]);
      expect(warned).toHaveBeenCalledTimes(3);
      expect(warned).toHaveBeenCalledWith(expect.stringContaining("[payments]"), { error: "Error" });
      expect(JSON.stringify(warned.mock.calls)).not.toContain("synthetic-secret");

      const unbound = harness({ deps: { prepaidHoldings: undefined } });
      await expect(unbound.quote("10.00")).rejects.toMatchObject(unavailable);
      expect(await unbound.runtime.availability(accountId)).toEqual({ available: false, reason: unavailable.code });
    });

    it("refuses when the first read gets no answer", async () => {
      const read = vi.fn(never);
      const h = harness({ deps: { prepaidHoldings: { read } } });
      await refusedAfterFiveSeconds(h.start("10.00"), () => read.mock.calls.length === 1);
      expect(h.reservations).toEqual([]);
    });

    it.each([
      ["fails", failed],
      ["gets no answer", never],
    ])("ends a start whose second read of the Wallet %s", async (_, second) => {
      const read = vi
        .fn<() => Promise<readonly PrepaidHolding[]>>()
        .mockResolvedValueOnce([])
        .mockImplementation(second);
      const h = harness({ deps: { prepaidHoldings: { read } } });
      if (second === never) await refusedAfterFiveSeconds(h.start("10.00"), () => read.mock.calls.length === 2);
      else await expect(h.start("10.00")).rejects.toMatchObject(unavailable);
      expect(h.createPaymentSession).not.toHaveBeenCalled();
      expect(h.reservations).toEqual(ended);
      expect(warned).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("[payments]"),
        expect.objectContaining({ fundingId: "wfp_one" }),
      );
    });

    it.each([
      ["fails", failed],
      ["gets no answer", never],
    ])("ends a start whose second read of the started fundings %s", async (_, second) => {
      let looks = 0;
      const h = harness({
        onQuery: (sql) =>
          sql.startsWith("SELECT funding_id, requested_amount") && ++looks === 2 ? second() : undefined,
      });
      if (second === never) await refusedAfterFiveSeconds(h.start("10.00"), () => looks === 2);
      else await expect(h.start("10.00")).rejects.toMatchObject(unavailable);
      expect(h.createPaymentSession).not.toHaveBeenCalled();
      expect(h.reservations).toEqual(ended);
    });
  });

  describe("a start that stalls before the processor is asked", () => {
    /** Runs `stall` while the start looks at the Wallet the second time. */
    const stalled = (stall: (h: ReturnType<typeof harness>, pass: (ms: number) => void) => unknown) => {
      let time = Date.parse(at);
      const read = vi
        .fn<() => Promise<readonly PrepaidHolding[]>>()
        .mockResolvedValueOnce([])
        .mockImplementation(async () => {
          await stall(h, (ms) => (time += ms));
          return [];
        });
      const h: ReturnType<typeof harness> = harness({
        deps: { prepaidHoldings: { read }, now: () => new Date(time) },
      });
      return h;
    };

    it("sends nothing once its own reservation was released", async () => {
      const h = stalled(({ reservations }) => (reservations[0]!.released = true));
      await expect(h.start("10.00")).rejects.toMatchObject({ code: "funding_balance_unavailable" });
      expect(h.createPaymentSession).not.toHaveBeenCalled();
      expect(await h.runtime.check(accountId, "wfp_one", context)).toMatchObject({ paymentState: "closed" });
    });

    it("sends nothing after reconciliation ended the funding a day later", async () => {
      const h = stalled(async ({ runtime, reservations }, pass) => {
        pass(day + 1);
        await runtime.command(
          "wfp_one",
          { type: "FailNeverCreated", at: new Date(Date.parse(at) + day + 1).toISOString() },
          context,
        );
        reservations[0]!.released = true;
      });
      await expect(h.start("10.00")).rejects.toMatchObject({ code: "funding_balance_unavailable" });
      expect(h.createPaymentSession).not.toHaveBeenCalled();
      expect(await h.start("10.00")).toMatchObject({ funding: { status: "failed" } });
    });

    it("sends a claim that is a minute old and none that is older", async () => {
      const minute = stalled((_, pass) => pass(60_000));
      expect((await minute.start("10.00")).outcome).toBe("created");
      const older = stalled((_, pass) => pass(60_001));
      await expect(older.start("10.00")).rejects.toMatchObject({ code: "funding_balance_unavailable" });
      expect(older.createPaymentSession).not.toHaveBeenCalled();
      expect(older.reservations).toEqual([reserved("wfp_one", "10.00", { released: true })]);
    });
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
      allowedMethods: ["card"],
      spendWaitHours: { card: 0, "bank-account": 0 },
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
      allowedMethods: ["card"],
      spendWaitHours: { card: 0, "bank-account": 0 },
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
  it("treats a start row without a method as a card", async () => {
    const query: PgQueryFunction = async <Row>() => ({ rows: [{ funding_id: "wfp_old", created_at: at }] as Row[] });
    expect((await walletFundingStartTimes({ query }, ["wfp_old"])).get("wfp_old")).toEqual({
      startedAt: at,
      method: "card",
    });
  });

  it("does not ask Identity about a card with no wait or a bank debit whose longest wait ended", async () => {
    const accountCreatedAt = vi.fn().mockRejectedValue(new Error("Identity unavailable"));
    const spend = createFundingSpendWait({
      resolveAccountLimits: async () =>
        decodeWalletFundingAccountLimits({
          spendWaitHours: { card: { newAccount: 0, established: 0 } },
        }),
      accountCreatedAt,
      fundingsStartedAt: async () =>
        new Map([
          ["wfp_card", { startedAt: before(hour), method: "card" as const }],
          ["wfp_bank", { startedAt: before(4 * day), method: "bank-account" as const }],
        ]),
    });
    const fundings = [
      { fundingId: "wfp_card", capturedAt: at },
      { fundingId: "wfp_bank", capturedAt: before(3 * day) },
    ];
    expect((await spend.spendableAt({ accountId, at, fundings })).get("wfp_card")).toBe(at);
    expect(accountCreatedAt).not.toHaveBeenCalled();
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      accountCreatedAt.mockRejectedValueOnce(Object.assign(new TypeError("private details"), { code: "internal" }));
      const mixed = await spend.spendableAt({
        accountId,
        at,
        fundings: [fundings[0]!, { fundingId: "wfp_bank", capturedAt: at }],
      });
      expect(accountCreatedAt).toHaveBeenCalledOnce();
      expect(mixed.get("wfp_card")).toBe(at);
      expect(mixed.has("wfp_bank")).toBe(false);
      expect(warned.mock.calls).toEqual([
        [
          "[payments] account age could not be read, so payments that need it must wait",
          { accountId, error: "TypeError" },
        ],
      ]);
    } finally {
      warned.mockRestore();
    }
  });

  it("uses the method at start, the age at start, and the time of capture", async () => {
    const policy = decodeWalletFundingAccountLimits({
      spendWaitHours: { card: { newAccount: 1 }, "bank-account": { newAccount: 72, established: 5 } },
    });
    const spend = createFundingSpendWait({
      resolveAccountLimits: async () => policy,
      accountCreatedAt: async () => before(31 * day),
      fundingsStartedAt: async () =>
        new Map([
          ["wfp_card", { startedAt: before(2 * day), method: "card" as const }],
          ["wfp_bank", { startedAt: before(2 * day), method: "bank-account" as const }],
          ["wfp_later", { startedAt: before(1000), method: "bank-account" as const }],
        ]),
    });
    const times = await spend.spendableAt({
      accountId,
      at,
      fundings: ["wfp_card", "wfp_bank", "wfp_later", "wfp_missing"].map((fundingId) => ({
        fundingId,
        capturedAt: at,
      })),
    });
    expect([...times.values()]).toEqual([1, 72, 5, 72].map((n) => before(-n * hour)));
  });
  /** Every funding was started at `startedAt`, or a second before it was captured. */
  const wait = (createdAt: string | null, startedAt?: string | null) => {
    const accountCreatedAt = vi.fn(async () => createdAt);
    const fundingsStartedAt = vi.fn(async (fundingIds: readonly string[]) => {
      const start = startedAt === undefined ? before(hour + 1000) : startedAt;
      return new Map(
        start === null
          ? []
          : fundingIds.map((fundingId) => [fundingId, { startedAt: start, method: "card" as const }] as const),
      );
    });
    return {
      accountCreatedAt,
      fundingsStartedAt,
      ...createFundingSpendWait({
        resolveAccountLimits: async () => defaultWalletFundingAccountLimits,
        accountCreatedAt,
        fundingsStartedAt,
      }),
    };
  };
  const captured = (ms: number) => [{ fundingId: "wfp_one", capturedAt: before(ms) }];
  const hour = 60 * 60 * 1000;

  it("is 72 hours for an account that was new when the payment was started", async () => {
    const spendable = await wait(before(5 * day)).spendableAt({ accountId, at, fundings: captured(hour) });
    expect(spendable.get("wfp_one")).toBe(before(hour - 72 * hour));
  });

  it("is not shortened when the account stops being new meanwhile", async () => {
    const grown = wait(before(30 * day + hour), before(3 * hour));
    const spendable = await grown.spendableAt({ accountId, at, fundings: captured(2 * hour) });
    expect(spendable.get("wfp_one")).toBe(before(2 * hour - 72 * hour));
  });

  it("counts from when a charge was first seen, for a payment started on the thirtieth day and seen after it", async () => {
    // Started a minute before the account stops being new, charged at once, and first seen an hour later.
    const late = wait(before(30 * day + 59 * 60 * 1000), before(hour));
    const spendable = await late.spendableAt({ accountId, at, fundings: captured(0) });
    expect(spendable.get("wfp_one")).toBe(before(-72 * hour));
  });

  it("applies to a funding nobody has the start of", async () => {
    const unknown = wait(before(400 * day), null);
    expect((await unknown.spendableAt({ accountId, at, fundings: captured(hour) })).get("wfp_one")).toBe(
      before(hour - 72 * hour),
    );
  });

  it("is none from the thirtieth day on", async () => {
    const grown = wait(before(30 * day + hour), before(hour));
    const spendable = await grown.spendableAt({ accountId, at, fundings: captured(hour - 1000) });
    expect(spendable.get("wfp_one")).toBe(before(hour - 1000));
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
    expect(old.fundingsStartedAt).not.toHaveBeenCalled();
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
      "bank-account": { newAccount: 72, established: 0 },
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
      { spendWaitHours: { unknown: { newAccount: 1, established: 1 } } },
      { spendWaitHours: { "bank-account": { newAccount: 721 } } },
      { spendWaitHours: { card: { newAccount: 721 } } },
      { spendWaitHours: { card: { newAccount: 1, bypass: true } } },
    ])
      expect(() => decodeWalletFundingAccountLimits(value)).toThrow("funding_account_limits_invalid");
  });
});
