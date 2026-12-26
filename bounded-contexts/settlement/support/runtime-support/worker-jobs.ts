import type { WorkerRunner } from "@chase-sets/bounded-context-module";
import { createDurableJobLaneRunners } from "@chase-sets/platform-runtime/worker";
import { createScheduledJobRunner, type WorkerJobInput } from "@chase-sets/platform-runtime/worker-jobs";
import {
  applyKeptWalletFundingFacts,
  createKeptWalletFundingFactStore,
  walletFundingRefundHoldOption,
} from "../../features/wallets/integrations/wallet-funding-source/wallet-funding-source-projection";
import type { SettlementServices } from "./services";

export function createSettlementDurableJobRetentionTasks(
  services: unknown,
  window: () => { completedBefore: Date; limit: number },
): readonly (() => Promise<number>)[] {
  const settlement = services as SettlementServices | undefined;
  const tasks: Array<() => Promise<number>> = [];
  if (settlement?.payouts?.prunePayoutReconciliationJobRetention) {
    tasks.push(() =>
      settlement.payouts!.prunePayoutReconciliationJobRetention!({
        ...window(),
      }),
    );
  }
  return tasks;
}

export function readSettlementDurableWorkflowStatuses(services: unknown) {
  const settlement = services as SettlementServices | undefined;
  return [
    settlement?.payouts?.getPayoutReconciliationWorkUnitSummary?.().then((summary) => ({
      workflowName: "settlement.payout-reconciliation",
      summary,
    })),
  ];
}

const SYSTEM_CONTEXT = {
  tenantId: "tnt_identity" as never,
  audit: {
    performedByUserId: "usr_identity_system" as never,
    forAccountId: "acc_identity_system" as never,
  },
};

type CreateSettlementAccountLinkageCloserRunnersConfig = Readonly<{
  settlementAccountLinkageCloserIntervalMs: number | null;
}>;
export function createSettlementAccountLinkageCloserRunners({
  services,
  config: input,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreateSettlementAccountLinkageCloserRunnersConfig>,
  "services" | "config" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const settlement = services.settlement as SettlementServices | undefined;
  const runAccountLinkageCloser = settlement?.accountLinkage?.runAccountLinkageCloser;
  const runners: WorkerRunner[] = [];
  if (runAccountLinkageCloser && input.settlementAccountLinkageCloserIntervalMs) {
    runners.push(
      createScheduledJobRunner(
        "settlement.account-linkage-closer",
        input.settlementAccountLinkageCloserIntervalMs,
        controlPlane,
        async () => {
          const result = await runAccountLinkageCloser({ limit: 500 });
          logger.info("Settlement account-linkage closer completed.", {
            type: "settlement.account-linkage-closer",
            result,
          });
          return result.flagsPublished;
        },
      ),
    );
  }
  return runners;
}

const SUPPORT_HOLD_PROJECTION = "settlement-support-hold-projection";
/** A projection that is only catching up is current again well before this many passes in a row. */
const HELD_PASSES_BEFORE_WARNING = 3;

/**
 * Why seller funds must stay pending, or null when every recorded hold is known. The release reads the holds this
 * projection writes, so an event it has not applied may be a hold the release cannot see.
 */
async function readSellerFundsHoldReason(
  runtime: Pick<WorkerJobInput<unknown>["runtime"], "projectionGroups">,
): Promise<string | null> {
  const group = runtime.projectionGroups.find(
    (candidate) => candidate.targetContextName === "settlement" && candidate.projectionName === SUPPORT_HOLD_PROJECTION,
  );
  const mounted = new Set(group?.subscriptionRunners.map((runner) => runner.sourceContextName));
  if (!group || mounted.size === 0 || group.sourceContextNames.some((source) => !mounted.has(source))) {
    return "not mounted in this worker";
  }
  if ((await group.refreshStatus()).revisionStale) return "waiting for a rebuild";
  const reasons: string[] = [];
  for (const runner of group.subscriptionRunners) {
    const backlog = await runner.readBacklog?.();
    if (!backlog || backlog.unappliedEventCount === null) {
      reasons.push(`${runner.sourceContextName}: could not be read`);
    } else if (backlog.blockedStreamCount > 0 || backlog.unappliedEventCount !== "0") {
      reasons.push(
        `${runner.sourceContextName}: ${backlog.blockedStreamCount} blocked stream(s), ${backlog.unappliedEventCount} event(s) not applied`,
      );
    }
  }
  return reasons.length > 0 ? reasons.join("; ") : null;
}

type CreateSettlementSellerFundsReleaseRunnersConfig = Readonly<{
  sellerFundsReleaseIntervalMs: number | null;
  workerId: string;
  leaseTtlMs: number;
}>;
export function createSettlementSellerFundsReleaseRunners({
  services,
  config: input,
  controlPlane,
  logger,
  runtime,
}: Pick<
  WorkerJobInput<CreateSettlementSellerFundsReleaseRunnersConfig>,
  "services" | "config" | "controlPlane" | "logger" | "runtime"
>): readonly WorkerRunner[] {
  const settlement = services.settlement as SettlementServices | undefined;
  const runners: WorkerRunner[] = [];
  if (settlement && input.sellerFundsReleaseIntervalMs) {
    let heldPasses = 0;
    runners.push(
      createScheduledJobRunner(
        "settlement.seller-funds-release",
        input.sellerFundsReleaseIntervalMs,
        controlPlane,
        async () => {
          const held = await readSellerFundsHoldReason(runtime);
          if (held !== null) {
            heldPasses += 1;
            const level = heldPasses < HELD_PASSES_BEFORE_WARNING ? "info" : "warn";
            logger[level]("Seller funds release held: the support hold projection is not current.", {
              type: "settlement.funds-release",
              result: { released: 0, skipped: 0, held },
            });
            return 0;
          }
          heldPasses = 0;
          const result = await settlement.wallets.releaseMaturePendingSaleCredits(
            {
              limit: 500,
              claimOwnerId: input.workerId,
              claimTtlMs: input.leaseTtlMs * 4,
            },
            SYSTEM_CONTEXT,
          );
          logger.info("Seller funds release completed.", {
            type: "settlement.funds-release",
            result,
          });
          return typeof result === "object" && result && "released" in result
            ? Number((result as { released: unknown }).released)
            : 0;
        },
      ),
    );
  }
  return runners;
}

type CreateSettlementSpendHoldSweepRunnersConfig = Readonly<{ spendHoldSweepIntervalMs: number | null }>;
export function createSettlementSpendHoldSweepRunners({
  services,
  config: input,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreateSettlementSpendHoldSweepRunnersConfig>,
  "services" | "config" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const settlement = services.settlement as SettlementServices | undefined;

  const runners: WorkerRunner[] = [];
  if (settlement && input.spendHoldSweepIntervalMs) {
    runners.push(
      createScheduledJobRunner(
        "settlement.spend-hold-sweep",
        input.spendHoldSweepIntervalMs,
        controlPlane,
        async () => {
          // Backstop against buyer-spend holds leaking on payments that never
          // conclude: release any hold whose expiry has elapsed, returning the
          // reserved credit to the buyer's spendable balance.
          const result = await settlement.wallets.sweepExpiredSpendHolds({ limit: 500 }, SYSTEM_CONTEXT);
          logger.info("Spend-hold sweep completed.", {
            type: "settlement.spend-hold-sweep",
            result,
          });
          return typeof result === "object" && result && "released" in result
            ? Number((result as { released: unknown }).released)
            : 0;
        },
      ),
    );
  }
  return runners;
}

/** Accounts with kept Wallet Funding facts that one scheduled pass catches up. */
const KEPT_FUNDING_ACCOUNTS_PER_PASS = 100;

/**
 * Applies Wallet Funding facts that were kept while Prepaid Balance was off, for a bounded number
 * of accounts. It rides Settlement's payout reconciliation schedule so a kept funding is credited
 * within one interval of the setting being on, without waiting for a later fact or a worker
 * restart. While the setting is off it reads nothing. It never throws: what it could not apply
 * stays kept for the next pass and is logged, and the payout pass that follows still runs.
 */
async function applyKeptFundingFactsOnSchedule(
  settlement: SettlementServices,
  logger: Pick<WorkerJobInput<unknown>["logger"], "info" | "warn">,
): Promise<void> {
  try {
    const result = await applyKeptWalletFundingFacts(
      settlement.wallets,
      createKeptWalletFundingFactStore(settlement.db),
      {
        limit: KEPT_FUNDING_ACCOUNTS_PER_PASS,
        ...walletFundingRefundHoldOption(settlement.walletFundingRefundAttention),
        onFailure: (accountId, error) =>
          logger.warn("Could not apply an account's kept wallet funding facts; they stay kept.", {
            type: "settlement.prepaid_balance.kept_facts_account_failed",
            accountId,
            error: error instanceof Error ? error.message : String(error),
          }),
      },
    );
    if (result.applied > 0 || result.held > 0 || result.failed > 0) {
      const log = result.held > 0 || result.failed > 0 ? logger.warn : logger.info;
      log("Applied wallet funding facts kept while Prepaid Balance was off.", {
        type: "settlement.prepaid_balance.kept_facts_applied",
        ...result,
      });
    }
  } catch (error) {
    logger.warn("Could not apply wallet funding facts kept while Prepaid Balance was off.", {
      type: "settlement.prepaid_balance.kept_facts_failed",
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

type CreateSettlementPayoutReconciliationRunnersConfig = Readonly<{
  payoutReconciliationIntervalMs: number | null;
  workerId: string;
  leaseTtlMs: number;
}>;
export function createSettlementPayoutReconciliationRunners({
  services,
  config: input,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreateSettlementPayoutReconciliationRunnersConfig>,
  "services" | "config" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const settlement = services.settlement as SettlementServices | undefined;
  const runners: WorkerRunner[] = [];
  if (settlement && input.payoutReconciliationIntervalMs) {
    runners.push(
      createScheduledJobRunner(
        "settlement.payout-reconciliation",
        input.payoutReconciliationIntervalMs,
        controlPlane,
        async () => {
          await applyKeptFundingFactsOnSchedule(settlement, logger);
          const result = await settlement.payouts.reconcilePayoutsNeedingAttention(
            {
              limit: 100,
              claimOwnerId: input.workerId,
              claimTtlMs: input.leaseTtlMs * 4,
            },
            SYSTEM_CONTEXT,
          );
          // A failure's message can quote the provider about a seller or a bank account. The log names each failed
          // payout and a fixed code; the message stays in the stored run, where an operator reads it.
          logger.info("Payout reconciliation completed.", {
            type: "settlement.reconciliation",
            result: {
              checked: result.checked,
              reconciled: result.reconciled,
              ignored: result.ignored,
              skipped: result.skipped,
              errors: result.errors.map((error) => ({ payoutId: error.payoutId, code: error.code ?? "unknown" })),
            },
          });
          return result.checked;
        },
      ),
    );
  }
  return runners;
}

type CreateSettlementLiabilityReconciliationRunnersConfig = Readonly<{
  liabilityReconciliationIntervalMs: number | null;
}>;
export function createSettlementLiabilityReconciliationRunners({
  services,
  config: input,
  controlPlane,
  logger,
}: Pick<
  WorkerJobInput<CreateSettlementLiabilityReconciliationRunnersConfig>,
  "services" | "config" | "controlPlane" | "logger"
>): readonly WorkerRunner[] {
  const settlement = services.settlement as SettlementServices | undefined;
  const runners: WorkerRunner[] = [];
  if (settlement && input.liabilityReconciliationIntervalMs) {
    runners.push(
      createScheduledJobRunner(
        "settlement.liability-reconciliation",
        input.liabilityReconciliationIntervalMs,
        controlPlane,
        async () => {
          // Solvency invariant: the provider platform balance must cover what the
          // platform owes sellers (Σ wallet liabilities + in-flight payout
          // demand). A shortfall beyond tolerance is a leak signal (double
          // transfer, missed reversal) that is otherwise invisible until
          // cash-out. Detective control only -- it never moves money.
          const result = await settlement.liabilityReconciliation.reconcileLedgerAgainstProvider({
            currencyCode: "usd",
          });
          const log = result.status === "shortfall-alarm" ? logger.warn : logger.info;
          log("Settlement liability reconciliation completed.", {
            type: "settlement.liability-reconciliation",
            status: result.status,
            currencyCode: result.currencyCode,
            expectedObligationAmount: result.expectedObligationAmount,
            providerAvailableAmount: result.providerAvailableAmount,
            driftAmount: result.driftAmount,
          });
          return result.status === "shortfall-alarm" ? 1 : 0;
        },
      ),
    );
  }
  return runners;
}

type CreateSettlementJobRunnersConfig = Readonly<{
  settlementPayoutReconciliationJobLaneCount: number;
  workerId: string;
  leaseTtlMs: number;
  settlementPayoutReconciliationJobWorkflowMaxActiveClaims: number;
  settlementPayoutReconciliationJobMaxActiveClaimsPerJob: number;
}>;
export function createSettlementJobRunners({
  services,
  config: input,
}: Pick<WorkerJobInput<CreateSettlementJobRunnersConfig>, "services" | "config">): readonly WorkerRunner[] {
  const settlement = services.settlement as SettlementServices | undefined;
  const processNextPayoutReconciliationJob = settlement?.payouts?.processNextPayoutReconciliationJob;

  if (!processNextPayoutReconciliationJob) {
    return [];
  }

  return createDurableJobLaneRunners({
    workflowName: "settlement.payout-reconciliation-jobs",
    laneCount: input.settlementPayoutReconciliationJobLaneCount,
    runLane: async (lane) => ({
      processed: await processNextPayoutReconciliationJob({
        claimOwnerId: `${input.workerId}:${lane.laneName}`,
        claimTtlMs: input.leaseTtlMs * 4,
        workflowMaxActiveClaims: input.settlementPayoutReconciliationJobWorkflowMaxActiveClaims,
        jobMaxActiveClaims: input.settlementPayoutReconciliationJobMaxActiveClaimsPerJob,
        laneName: lane.laneName,
        signal: lane.runnerContext?.signal,
        throwIfLeaseLost: lane.runnerContext?.throwIfLeaseLost,
      }),
      lastGlobalPosition: "0" as never,
    }),
  });
}
