import { describe, expect, it, vi } from "vitest";
import { createSettlementPayoutReconciliationRunners } from "./worker-jobs";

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

function compose(options: { enabled: boolean; fails?: boolean }) {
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
      return { checked: 2 };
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

describe("Settlement payout reconciliation schedule", () => {
  it("credits Wallet Funding facts kept while Prepaid Balance was off, then reconciles payouts", async () => {
    const { runner, wallets, logger, order } = compose({ enabled: true });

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
    const { runner, wallets, table, payouts } = compose({ enabled: false });

    await runner.runOnce();

    expect(table.query).not.toHaveBeenCalled();
    expect(wallets.creditPrepaidFunding).not.toHaveBeenCalled();
    expect(payouts.reconcilePayoutsNeedingAttention).toHaveBeenCalledTimes(1);
  });

  it("still reconciles payouts when the kept facts cannot be read", async () => {
    const { runner, payouts, logger } = compose({ enabled: true, fails: true });

    expect(await runner.runOnce()).toMatchObject({ processed: 2 });

    expect(payouts.reconcilePayoutsNeedingAttention).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      "Could not apply wallet funding facts kept while Prepaid Balance was off.",
      expect.objectContaining({ type: "settlement.prepaid_balance.kept_facts_failed" }),
    );
  });
});
