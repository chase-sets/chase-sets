import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgPoolClient, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createFakeMoneyMovementGateway } from "@chase-sets/money-movement/test-support";
import { module as settlementModule } from "../../../index";
import { SettlementDomainError } from "../../../support/runtime-support/common";
import type { PayoutReadinessServices } from "../../payout-readiness/api/runtime";
import { createWalletRuntime, type WalletServices } from "../../wallets/api/runtime";
import { findPayoutRequestIdempotency } from "../read-model/queries";
import { PayoutRequestUnconfirmedError } from "./payout-primitives";
import { createPayoutRequestCommit } from "./payout-request-commit";
import { createPayoutRuntime } from "./runtime";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["settlement"] as const;
const accountId = "acc_payout_sequences";
const context = {
  tenantId: "tnt_payout_sequences" as never,
  audit: { performedByUserId: "usr_payout_sequences" as never, forAccountId: accountId as never },
};
const request = { accountId: accountId as never, amount: "12.50", idempotencyKey: "one-key" };
const REFUSED = "Available balance is too low for this payout.";

/** Payout setup whose provider says again what is recorded. */
function answeredAgain(recorded: { getPayoutReadiness: () => Promise<unknown> }) {
  return { ...recorded, refreshProviderReadiness: recorded.getPayoutReadiness } as unknown as PayoutReadinessServices;
}

/** A point a request stops at the first time it gets there, until it is let go. */
function stop() {
  let goOn = () => {};
  const gate = new Promise<void>((resolve) => (goOn = resolve));
  let arrive: (backendPid: number) => void = () => {};
  const arrived = new Promise<number>((resolve) => (arrive = resolve));
  let used = false;
  return {
    arrived,
    goOn: () => goOn(),
    async here(backendPid = 0) {
      if (used) return;
      used = true;
      arrive(backendPid);
      await gate;
    },
  };
}
type Stop = ReturnType<typeof stop>;

/** Waits until a request is at its stop. A request that ends before it gets there fails the test at once. */
function reached(where: Stop, answer: Promise<unknown>): Promise<number> {
  return Promise.race([
    where.arrived,
    answer.then((value) => {
      throw new Error("The request ended before its stop.", { cause: value });
    }),
  ]);
}

describeDb("payout requests with one key on two servers", () => {
  let pool: PgTransactionalPool;
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>> | undefined;
  let gateway: ReturnType<typeof createFakeMoneyMovementGateway>;
  const sent: string[] = [];
  const paidOut: string[] = [];
  /** The provider does what it is asked, and its answer to this is lost. */
  let lostAnswer: "transfer" | "payout" | null = null;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "payout_sequences");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
    pool = pools.settlement;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ settlement: pool });
    await pool.query(settlementModule.schemaSql);
    sent.length = 0;
    paidOut.length = 0;
    lostAnswer = null;
    const fake = createFakeMoneyMovementGateway();
    gateway = {
      ...fake,
      transferPlatformBalanceToConnectedAccount: async (input) => {
        sent.push(input.payoutId);
        const transfer = await fake.transferPlatformBalanceToConnectedAccount(input);
        if (lostAnswer === "transfer") throw Object.assign(new Error("Timed out."), { code: "timeout" });
        return transfer;
      },
      createConnectedAccountPayout: async (input) => {
        paidOut.push(input.payoutId);
        const payout = await fake.createConnectedAccountPayout(input);
        if (lostAnswer === "payout") throw Object.assign(new Error("Timed out."), { code: "timeout" });
        return payout;
      },
    };
    await walletRuntime().postEntry(
      {
        accountId: accountId as never,
        ledgerEntryId: "led_payout_sequences_seed" as never,
        kind: "sale",
        direction: "credit",
        amount: "50.00",
        currencyCode: "usd",
        fundsStatus: "available",
        description: "Synthetic balance",
        postedAt: "2026-09-11T00:00:00.000Z",
      },
      context,
    );
  });

  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  const checkpointStore = { loadCheckpoint: async () => "0" as never, saveCheckpoint: async () => undefined };

  function walletRuntime() {
    return createWalletRuntime({ eventStore: createPostgresEventStore({ pool }), checkpointStore, db: pool });
  }

  /** One server. `refuses` is asked at the last check before the payout is stored. */
  function server(
    options: Readonly<{ duringChecks?: Stop; beforeAppend?: Stop; holdingKey?: Stop; refuses?: () => boolean }> = {},
  ) {
    const eventStore = createPostgresEventStore({ pool });
    const wallets = walletRuntime();
    const commitPool: PgTransactionalPool = {
      ...pool,
      query: (sql: string, values?: readonly unknown[]) => pool.query(sql, values),
      connect: async () => {
        const client = await pool.connect();
        const query = async (sql: string, values?: readonly unknown[]) => {
          const result = await client.query(sql, values);
          if (options.holdingKey && sql.includes("settlement_payout_request_idempotency")) {
            const backend = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
            await options.holdingKey.here(backend.rows[0]!.pid);
          }
          return result;
        };
        return { query, release: (error?: Error) => client.release(error) } as PgPoolClient;
      },
    };
    return createPayoutRuntime({
      eventStore,
      checkpointStore,
      db: pool,
      requestCommit: createPayoutRequestCommit({ pool: commitPool, eventStore }),
      wallets: {
        ...wallets,
        getWallet: async () => ({
          account_id: accountId,
          currency_code: "usd",
          pending_balance_amount: "0.00",
          available_balance_amount: "50.00",
          total_credited_amount: "50.00",
          total_debited_amount: "0.00",
          negative_balance_status: "in-good-standing" as const,
          negative_balance_started_at: null,
          collections_escalated_at: null,
          opened_at: "2026-09-11T00:00:00.000Z",
          updated_at: "2026-09-11T00:00:00.000Z",
        }),
        planPayoutDebits: async (params, eventContext) => {
          const planned = await wallets.planPayoutDebits(params, eventContext);
          await options.beforeAppend?.here();
          if (options.refuses?.()) throw new SettlementDomainError(REFUSED);
          return planned;
        },
      } satisfies WalletServices,
      payoutReadiness: answeredAgain({
        getPayoutReadiness: async () => ({
          account_id: accountId,
          status: "ready" as const,
          missing_requirements: [],
          advisory_requirements: [],
          disabled_reason: null,
          requirements_deadline: null,
          provider_reference: "acct_synthetic_payout_sequences",
          contact_email: null,
          onboarding_status: "complete",
          transfer_capability_status: "active",
          payout_capability_status: "active",
          payout_destination_status: "ready",
          payout_destination_fingerprint: null,
          payout_destination_changed_at: null,
          payout_account_dashboard: "none" as const,
          losses_collector: "application" as const,
          fees_collector: "application" as const,
          requirements_collector: "application" as const,
          updated_at: new Date().toISOString(),
        }),
      }),
      moneyMovementGateway: {
        ...gateway,
        retrievePlatformBalance: async (input) => {
          await options.duringChecks?.here();
          return gateway.retrievePlatformBalance(input);
        },
      },
    });
  }

  const ask = (payouts: ReturnType<typeof server>, amount = request.amount) =>
    payouts.requestPayout({ ...request, amount }, context).catch((error: unknown) => error as Error);

  const keyed = async () => (await findPayoutRequestIdempotency(pool, accountId, request.idempotencyKey))?.payout_id;

  async function payoutEvents() {
    const { rows } = await pool.query<{ stream_id: string; event_type: string }>(
      `SELECT stream_id, event_type FROM event_store_events
       WHERE stream_id LIKE 'settlement.payout-pyo%' ORDER BY global_position`,
    );
    return rows;
  }

  /** What left the wallet for payouts, as "payout direction amount". */
  async function debits() {
    const { rows } = await pool.query<{ payload: { payoutId?: string; direction: string; amount: string } }>(
      "SELECT payload FROM event_store_events WHERE event_type = 'settlement.wallet.ledger-entry-posted'",
    );
    return rows
      .filter((row) => row.payload.payoutId)
      .map(({ payload }) => `${payload.payoutId} ${payload.direction} ${payload.amount}`)
      .sort();
  }

  async function expectPaidOnce(payoutId: string) {
    const events = await payoutEvents();
    expect(events.filter((event) => event.event_type === "settlement.payout.requested")).toEqual([
      { stream_id: `settlement.payout-${payoutId}`, event_type: "settlement.payout.requested" },
    ]);
    expect(events.map((event) => event.event_type)).not.toContain("settlement.payout.failed");
    expect(await debits()).toEqual([`${payoutId} debit 0.29`, `${payoutId} debit 12.21`]);
    expect(sent).toEqual([payoutId]);
    expect(paidOut).toEqual([payoutId]);
    expect(await keyed()).toBe(payoutId);
  }

  async function expectNothingStored() {
    expect(await payoutEvents()).toEqual([]);
    expect(await debits()).toEqual([]);
    expect(sent).toEqual([]);
  }

  it("lets a repeat pay the payout of a request that stopped after it took the key", async () => {
    const beforeAppend = stop();
    const first = ask(server({ beforeAppend }));
    await reached(beforeAppend, first);
    const payoutId = (await keyed())!;

    expect(await ask(server())).toMatchObject({ payoutId });

    beforeAppend.goOn();
    expect(await first).toMatchObject({ payoutId });
    await expectPaidOnce(payoutId);
  });

  it("stores nothing for a stopped request whose repeat was refused, and pays a duplicate that takes the key afterwards", async () => {
    const beforeAppend = stop();
    const first = ask(server({ beforeAppend }));
    await reached(beforeAppend, first);

    const refused = await ask(server({ refuses: () => true }));
    expect(refused).toEqual(new SettlementDomainError(REFUSED));
    expect(await keyed()).toBeUndefined();

    beforeAppend.goOn();
    expect(await first).toBeInstanceOf(PayoutRequestUnconfirmedError);
    await expectNothingStored();

    const later = (await ask(server())) as unknown as { payoutId: string };
    await expectPaidOnce(later.payoutId);
  });

  it("pays a duplicate that waited for the key while the first request was refused", async () => {
    const holdingKey = stop();
    const first = ask(server({ refuses: () => true, holdingKey }));
    const refusing = await reached(holdingKey, first);
    const refusedId = (await keyed())!;

    const duplicate = ask(server());
    await waitForBlockedBackend(refusing).finally(holdingKey.goOn);

    expect(await first).toEqual(new SettlementDomainError(REFUSED));
    const { payoutId } = (await duplicate) as unknown as { payoutId: string };
    expect(payoutId).not.toBe(refusedId);
    await expectPaidOnce(payoutId);
  });

  it("answers a refused request with the payout its repeat was storing", async () => {
    const beforeAppend = stop();
    const first = ask(server({ beforeAppend, refuses: () => true }));
    await reached(beforeAppend, first);
    const payoutId = (await keyed())!;

    const holdingKey = stop();
    const repeat = ask(server({ holdingKey }));
    const storing = await reached(holdingKey, repeat);
    beforeAppend.goOn();
    await waitForBlockedBackend(storing).finally(holdingKey.goOn);

    expect(await repeat).toMatchObject({ payoutId });
    expect(await first).toMatchObject({ payoutId });
    await expectPaidOnce(payoutId);
  });

  it("makes one payout of two requests that store it at the same time", async () => {
    const beforeAppend = stop();
    const first = ask(server({ beforeAppend }));
    await reached(beforeAppend, first);
    const payoutId = (await keyed())!;

    const holdingKey = stop();
    const repeat = ask(server({ holdingKey }));
    const storing = await reached(holdingKey, repeat);
    beforeAppend.goOn();
    await waitForBlockedBackend(storing).finally(holdingKey.goOn);

    expect(await Promise.all([first, repeat])).toEqual([
      expect.objectContaining({ payoutId }),
      expect.objectContaining({ payoutId }),
    ]);
    await expectPaidOnce(payoutId);
  });

  it.each(["transfer", "payout"] as const)(
    "does not send again when the provider's answer to the repeat's %s was lost",
    async (lost) => {
      const beforeAppend = stop();
      const first = ask(server({ beforeAppend }));
      await reached(beforeAppend, first);
      const payoutId = (await keyed())!;

      lostAnswer = lost;
      expect(await ask(server())).toMatchObject({ payoutId, payout: { status: "requested" } });
      lostAnswer = null;

      beforeAppend.goOn();
      expect(await first).toMatchObject({ payoutId, payout: { status: "requested" } });
      expect(await ask(server())).toMatchObject({ payoutId });
      expect(sent).toEqual([payoutId]);
      expect(paidOut).toEqual(lost === "payout" ? [payoutId] : []);
      expect(await debits()).toEqual([`${payoutId} debit 0.29`, `${payoutId} debit 12.21`]);
    },
  );

  it("does not refuse a repeat that arrives while the first request is still being checked", async () => {
    const duringChecks = stop();
    const first = ask(server({ duringChecks }));
    await reached(duringChecks, first);

    const repeat = (await ask(server())) as unknown as { payoutId: string };

    duringChecks.goOn();
    expect(await first).toMatchObject({ payoutId: repeat.payoutId });
    await expectPaidOnce(repeat.payoutId);
  });

  it("never pays two amounts under one key", async () => {
    const beforeAppend = stop();
    const first = ask(server({ beforeAppend }));
    await reached(beforeAppend, first);
    const payoutId = (await keyed())!;

    const other = server();
    expect(await ask(other, "5.00")).toBeInstanceOf(PayoutRequestUnconfirmedError);
    expect(await keyed()).toBe(payoutId);
    await expectNothingStored();

    beforeAppend.goOn();
    expect(await first).toMatchObject({ payoutId, payout: { requested_amount: "12.50" } });
    expect(await ask(other, "5.00")).toEqual(
      new SettlementDomainError("This idempotency key was already used for a different payout amount."),
    );
    await expectPaidOnce(payoutId);
  });

  /** Returns once PostgreSQL says that another connection waits for a lock this backend holds. */
  async function waitForBlockedBackend(holderPid: number): Promise<void> {
    await vi.waitFor(
      async () => {
        const { rows } = await pool.query<{ blocked: boolean }>(
          "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))) AS blocked",
          [holderPid],
        );
        if (!rows[0]?.blocked) throw new Error("No connection waited for the one that holds the key.");
      },
      { timeout: 3_000, interval: 20 },
    );
  }
});
