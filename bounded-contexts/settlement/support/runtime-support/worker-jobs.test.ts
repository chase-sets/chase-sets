import { describe, expect, it, vi } from "vitest";

import { createSettlementPayoutReconciliationRunners, createSettlementSellerFundsReleaseRunners } from "./worker-jobs";

type Input = Parameters<typeof createSettlementPayoutReconciliationRunners>[0];
type ReleaseInput = Parameters<typeof createSettlementSellerFundsReleaseRunners>[0];
type Backlog = Readonly<{ blockedStreamCount: number; unappliedEventCount: string | null }>;

describe("seller funds release worker job", () => {
  const current: Backlog = { blockedStreamCount: 0, unappliedEventCount: "0" };
  const sources = ["payments", "platform-operations", "settlement"];
  const group = (backlogs: Readonly<Record<string, Backlog | undefined>>, revisionStale = false) => ({
    targetContextName: "settlement",
    projectionName: "settlement-support-hold-projection",
    sourceContextNames: sources,
    refreshStatus: async () => ({ revisionStale }),
    subscriptionRunners: Object.entries(backlogs).map(([sourceContextName, backlog]) => ({
      sourceContextName,
      ...(backlog ? { readBacklog: async () => backlog } : {}),
    })),
  });
  const everySource = { payments: current, "platform-operations": current, settlement: current };

  function createRelease(projectionGroups: readonly unknown[]) {
    const release = vi.fn(async () => ({ released: 2, skipped: 1 }));
    const info = vi.fn();
    const warn = vi.fn();
    const [runner] = createSettlementSellerFundsReleaseRunners({
      services: { settlement: { wallets: { releaseMaturePendingSaleCredits: release } } },
      config: { sellerFundsReleaseIntervalMs: 60_000, workerId: "worker_1", leaseTtlMs: 30_000 },
      controlPlane: {
        claimScheduledRunner: async () => true,
        recordScheduledRunnerCompleted: async () => undefined,
      },
      logger: { info, warn },
      runtime: { projectionGroups },
    } as unknown as ReleaseInput);
    return { runner, release, info, warn };
  }

  async function run(projectionGroups: readonly unknown[]) {
    const { runner, release, info } = createRelease(projectionGroups);
    const { processed } = await runner!.runOnce();
    return { processed, released: release.mock.calls.length, result: info.mock.calls[0]![1].result };
  }

  it("releases when every source of the support hold projection is applied", async () => {
    expect(await run([group(everySource)])).toEqual({
      processed: 2,
      released: 1,
      result: { released: 2, skipped: 1 },
    });
  });

  it.each([
    ["the projection is not mounted", [], "not mounted in this worker"],
    [
      "one of its sources is not mounted",
      [group({ payments: current, settlement: current })],
      "not mounted in this worker",
    ],
    ["it waits for a rebuild", [group(everySource, true)], "waiting for a rebuild"],
    [
      "a stream is blocked",
      [group({ ...everySource, payments: { blockedStreamCount: 2, unappliedEventCount: "0" } })],
      "payments: 2 blocked stream(s), 0 event(s) not applied",
    ],
    [
      "an event is not applied",
      [group({ ...everySource, "platform-operations": { blockedStreamCount: 0, unappliedEventCount: "1" } })],
      "platform-operations: 0 blocked stream(s), 1 event(s) not applied",
    ],
    [
      "sources cannot be read",
      [
        group({
          ...everySource,
          payments: { blockedStreamCount: 0, unappliedEventCount: null },
          settlement: undefined,
        }),
      ],
      "payments: could not be read; settlement: could not be read",
    ],
  ])("releases nothing and says why when %s", async (_case, groups, held) => {
    expect(await run(groups)).toEqual({ processed: 0, released: 0, result: { released: 0, skipped: 0, held } });
  });

  it("warns from the third held pass in a row, and counts again after a pass that ran", async () => {
    const groups = [group(everySource, true)];
    const { runner, info, warn } = createRelease(groups);
    const pass = async (stale: boolean) => {
      groups[0] = group(everySource, stale);
      await runner!.runOnce();
      return [info.mock.calls.length, warn.mock.calls.length];
    };
    expect([await pass(true), await pass(true), await pass(true), await pass(true)]).toEqual([
      [1, 0],
      [2, 0],
      [2, 1],
      [2, 2],
    ]);
    expect([await pass(false), await pass(true)]).toEqual([
      [3, 2],
      [4, 2],
    ]);
  });
});

describe("payout reconciliation worker job", () => {
  it("logs each payout it could not reconcile by a fixed code, without the words of the failure", async () => {
    const info = vi.fn();
    const [runner] = createSettlementPayoutReconciliationRunners({
      services: {
        settlement: {
          wallets: { prepaidBalanceEnabled: () => false },
          payouts: {
            reconcilePayoutsNeedingAttention: async () => ({
              checked: 3,
              reconciled: 1,
              ignored: 0,
              skipped: 0,
              errors: [
                {
                  payoutId: "pay_1",
                  message: "The bank account ending 6789 of Jane Seller was closed.",
                  code: "provider:provider_unavailable:503",
                },
                { payoutId: "pay_2", message: "A result stored before failures carried a code." },
              ],
            }),
          },
        },
      },
      config: { payoutReconciliationIntervalMs: 60_000, workerId: "worker_1", leaseTtlMs: 30_000 },
      controlPlane: {
        claimScheduledRunner: async () => true,
        recordScheduledRunnerCompleted: async () => undefined,
      },
      logger: { info },
    } as unknown as Input);

    expect(await runner!.runOnce()).toMatchObject({ processed: 3 });

    expect(info.mock.calls).toEqual([
      [
        "Payout reconciliation completed.",
        {
          type: "settlement.reconciliation",
          result: {
            checked: 3,
            reconciled: 1,
            ignored: 0,
            skipped: 0,
            errors: [
              { payoutId: "pay_1", code: "provider:provider_unavailable:503" },
              { payoutId: "pay_2", code: "unknown" },
            ],
          },
        },
      ],
    ]);
  });
});

const captureFact = {
  eventId: "evt_kept_1",
  eventType: "payments.wallet-funding-captured",
  accountId: "acc_seller",
  fundingId: "wfp_1",
  data: {
    fundingId: "wfp_1",
    accountId: "acc_seller",
    requestedAmount: "25.00",
    feeAmount: "0.89",
    grossAmount: "25.89",
    currencyCode: "usd",
    processorPaymentReference: "pi_1",
    occurredAt: "2026-12-01T00:00:00.000Z",
  },
  context: { tenantId: "tnt_test", audit: { performedByUserId: "usr_test" } },
};

/** The kept facts table, answering the statements the kept fact store sends. */
function keptFactsTable(options: { fails?: boolean } = {}) {
  let kept = true;
  const query = vi.fn(async (sql: string) => {
    if (options.fails) throw new Error("kept facts unavailable");
    if (sql.includes("DISTINCT ON (account_id)")) return { rows: kept ? [{ account_id: "acc_seller" }] : [] };
    if (sql.includes("jsonb_build_object")) return { rows: kept ? [{ fact: captureFact }] : [] };
    // A pass marks the fact as being applied before the wallet command, and removes it after.
    if (sql.includes("SET applying_until")) return { rows: kept ? [{ event_id: captureFact.eventId }] : [] };
    if (sql.includes("DELETE FROM settlement_wallet_funding_kept_facts")) kept = false;
    return { rows: [] };
  });
  return { query };
}

function composeKeptFacts(options: { enabled: boolean; fails?: boolean }) {
  const table = keptFactsTable({ fails: options.fails });
  const order: string[] = [];
  const wallets = {
    prepaidBalanceEnabled: () => options.enabled,
    creditPrepaidFunding: vi.fn(async () => {
      order.push("credit");
    }),
    commitPrepaidRefund: vi.fn(),
    recordPrepaidDisputeLost: vi.fn(),
    loadWalletState: vi.fn(),
  };
  const payouts = {
    reconcilePayoutsNeedingAttention: vi.fn(async () => {
      order.push("payouts");
      return { checked: 2, reconciled: 2, ignored: 0, skipped: 0, errors: [] };
    }),
  };
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const [runner] = createSettlementPayoutReconciliationRunners({
    services: { settlement: { wallets, payouts, db: { query: table.query } } } as never,
    config: { payoutReconciliationIntervalMs: 300_000, workerId: "worker_1", leaseTtlMs: 30_000 },
    controlPlane: {
      claimScheduledRunner: async () => true,
      recordScheduledRunnerCompleted: async () => undefined,
    } as never,
    logger: logger as never,
  });
  return { runner: runner!, wallets, payouts, logger, table, order };
}

describe("wallet funding facts kept while Prepaid Balance was off", () => {
  it("credits Wallet Funding facts kept while Prepaid Balance was off, then reconciles payouts", async () => {
    const { runner, wallets, logger, order } = composeKeptFacts({ enabled: true });

    expect(await runner.runOnce()).toMatchObject({ processed: 2 });

    expect(order).toEqual(["credit", "payouts"]);
    expect(wallets.creditPrepaidFunding).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: "acc_seller", fundingId: "wfp_1", requestedAmount: "25.00" }),
      captureFact.context,
    );
    expect(logger.info).toHaveBeenCalledWith(
      "Applied wallet funding facts kept while Prepaid Balance was off.",
      expect.objectContaining({ applied: 1, held: 0, failed: 0 }),
    );
    // The next pass finds nothing kept and credits nothing more.
    await runner.runOnce();
    expect(wallets.creditPrepaidFunding).toHaveBeenCalledTimes(1);
  });

  it("reads no kept fact while Prepaid Balance is off", async () => {
    const { runner, wallets, table, payouts } = composeKeptFacts({ enabled: false });

    await runner.runOnce();

    expect(table.query).not.toHaveBeenCalled();
    expect(wallets.creditPrepaidFunding).not.toHaveBeenCalled();
    expect(payouts.reconcilePayoutsNeedingAttention).toHaveBeenCalledTimes(1);
  });

  it("still reconciles payouts when the kept facts cannot be read", async () => {
    const { runner, payouts, logger } = composeKeptFacts({ enabled: true, fails: true });

    expect(await runner.runOnce()).toMatchObject({ processed: 2 });

    expect(payouts.reconcilePayoutsNeedingAttention).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "Could not apply wallet funding facts kept while Prepaid Balance was off.",
      expect.objectContaining({ type: "settlement.prepaid_balance.kept_facts_failed" }),
    );
  });
});
