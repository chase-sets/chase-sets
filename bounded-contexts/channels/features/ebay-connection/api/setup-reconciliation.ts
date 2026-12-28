import { withPgTransaction, type PgTransactionalPool, type PostgresEventStore } from "@chase-sets/event-core-postgres";
import { parseIsoUtcTimestamp } from "@chase-sets/primitives/iso-utc-timestamp";
import { ChannelHealthError, type ConnectionHealthServices } from "../../connection-health/domain/contracts";
import { ChannelCredentialError } from "../../credentials/domain/contracts";
import { EbayConnectionError } from "../domain/oauth";
import { EbaySetupError } from "../domain/setup-material";
import {
  channelSellerSetupEligibilityCodec,
  sellerSetupWorkId,
  type ChannelSellerSetupEligibility,
} from "../domain/setup-reconciliation";
import { readSetupProblems } from "../read-model/setup-problems";
import { readSetupSelection } from "../read-model/setup-selection";
import {
  createSellerSetupSchedule,
  lockCurrentSetup,
  lockSellerSetupPolicy,
  type DueSetup,
  type SetupClaim,
} from "../read-model/setup-reconciliation-schedule";
import type { SetupTarget } from "../read-model/setup-reconciliation-connection";
import type { EbayConnectionServices } from "./runtime";
import { readEbaySetupJson, type SetupRead } from "./setup-listing";
import { setupHealthAnswer } from "./setup-health";
import { observeSelectedSetup, type SetupObservation } from "./setup-observation";

/** Due Connections read at a time while a pass looks for one it can check. */
const dueAtOnce = 10;
/** Due Connections a pass tries to claim. The next pass goes on behind them. */
const triedPerPass = 50;
const unanswered: SetupObservation = { result: "unknown", problems: [] };

export function createEbaySellerSetupReconciliation(
  deps: Readonly<{
    db: PgTransactionalPool;
    eventStore: PostgresEventStore;
    ebayConnection: Pick<EbayConnectionServices, "environment" | "withSellerSetupCredential">;
    health: Pick<ConnectionHealthServices, "readConnectionHealth" | "submitObservation">;
    read?: SetupRead;
    now?: () => Date;
  }>,
) {
  const now = deps.now ?? (() => new Date());
  const schedule = createSellerSetupSchedule(deps.db, now);
  // Where the last pass stopped when none of the Connections it tried could be claimed.
  let resumeAfter: DueSetup | null = null;
  async function process(work: SetupClaim): Promise<boolean> {
    let result: SetupObservation | null = unanswered;
    if (!work.recovered) {
      try {
        result = await deps.ebayConnection.withSellerSetupCredential(work.target, async (db, envelope, material) => {
          // This matches the producer's binding -> Connection lock order and fences calls after reselection/disconnect.
          if (!(await lockCurrentSetup(db, work.target, work.setupGeneration)) || !(await schedule.isCurrent(db, work)))
            return null;
          const baseline = await readSetupSelection(db, work.target.accountId, work.target.connectionId);
          if (
            !baseline ||
            baseline.connectionId !== work.target.connectionId ||
            baseline.setupGeneration !== work.setupGeneration
          )
            return unanswered;
          const policyAt = await lockSellerSetupPolicy(db);
          let stale = false;
          const grant = { environment: envelope.environment, accessToken: material.accessToken };
          const observed = await observeSelectedSetup(baseline, grant, async (url, token, signal) => {
            signal.throwIfAborted();
            const refuse = () => {
              stale = true;
              throw new Error("seller-setup-read-grant-expired");
            };
            const sampledAt = now();
            if (stale || sampledAt >= work.leaseUntil) refuse();
            const window = policyAt(sampledAt);
            if (window.revision !== work.policyRevision) refuse();
            const beforeSend = () => {
              signal.throwIfAborted();
              // Policy evaluation can cross an edge even with no await and with the writer lock held.
              const at = now();
              if (at >= work.leaseUntil || (window.from && at < window.from) || (window.until && at >= window.until))
                refuse();
            };
            if (deps.read) {
              beforeSend();
              return deps.read(url, token, signal);
            }
            return readEbaySetupJson(url, token, signal, beforeSend);
          });
          return stale ? null : observed;
        });
      } catch (error) {
        if (
          !(
            error instanceof EbaySetupError ||
            error instanceof EbayConnectionError ||
            error instanceof ChannelCredentialError
          )
        )
          throw error;
        result = unanswered;
      }
    }
    if (result === null) return false;
    const observed: SetupObservation = result;
    return withPgTransaction(deps.db, async (db) => {
      const connection = await lockCurrentSetup(db, work.target, work.setupGeneration);
      if (!connection) return false;
      const policyAt = await lockSellerSetupPolicy(db);
      const completedAt = now();
      if (completedAt >= work.leaseUntil) return false;
      const window = policyAt(completedAt);
      if (window.revision !== work.policyRevision) return false;
      // eBay not answering changes nothing about what it last said.
      const problems =
        observed.result === "unknown"
          ? await readSetupProblems(db, work.target, work.setupGeneration)
          : observed.problems;
      const fact: ChannelSellerSetupEligibility = {
        schemaVersion: "ChannelSellerSetupEligibility/v1",
        connectionId: work.target.connectionId,
        setupGeneration: work.setupGeneration,
        scheduleGeneration: work.scheduleGeneration,
        result: observed.result,
        eligible: observed.result === "current",
        observedAt: parseIsoUtcTimestamp(completedAt.toISOString()),
        ...(problems.length ? { problems } : {}),
      };
      if (!(await schedule.settle(db, work, fact, completedAt, window))) return false;
      await deps.eventStore.appendToStreamInTransaction(db, {
        streamId: `channels.ebay-seller-setup-eligibility-${work.target.connectionId}`,
        expectedVersion: "any",
        events: [
          {
            ...channelSellerSetupEligibilityCodec.encode({
              type: "channels.ebay-seller-setup.eligibility-observed",
              data: fact,
            }),
            occurredAt: parseIsoUtcTimestamp(fact.observedAt),
          },
        ],
        context: connection.context,
        wakeSourceContextName: "channels",
      });
      const { health, policyAvailable } = await deps.health.readConnectionHealth(work.target, db);
      const sourceWorkId = sellerSetupWorkId(
        work.target.connectionId,
        work.setupGeneration,
        work.policyRevision,
        work.scheduleGeneration,
      );
      const answer = setupHealthAnswer(health, work.target.connectionId, observed.result, sourceWorkId);
      if (!answer) return true;
      try {
        await deps.health.submitObservation(
          {
            schemaVersion: "ChannelHealthObservation/v1",
            sourceKind: "seller-setup",
            sourceWorkId,
            sourceAttempt: work.attempt,
            resultOrdinal: 1,
            policyRevision: health.policyRevision,
            evaluationGeneration: health.evaluationGeneration,
            connectionId: work.target.connectionId,
            reasonCode: "seller-setup",
            ...answer,
            occurredAt: fact.observedAt,
          },
          connection.context,
          db,
        );
      } catch (error) {
        // Paused or policy-unavailable health need not adopt a new epoch. Its refusal does not erase the fact.
        if (
          !(
            error instanceof ChannelHealthError &&
            error.code === "health-snapshot-changed" &&
            (!policyAvailable || connection.lifecycleEvent === "channels.connection.paused")
          )
        )
          throw error;
      }
      return true;
    });
  }

  return {
    claim: schedule.claim,
    process,
    readEligibility: schedule.readEligibility,
    /**
     * Checks the Connection that has waited longest. One pass checks one, because a check may wait
     * 10 seconds for eBay and the worker's other scheduled jobs wait behind it.
     */
    async sweep() {
      const { environment } = deps.ebayConnection;
      if (!environment) return 0;
      const at = now();
      let failure: unknown;
      let after = resumeAfter;
      resumeAfter = null;
      // However many cannot be claimed, they must not keep a later one from its check.
      for (let tried = 0; tried < triedPerPass; tried += dueAtOnce) {
        const waiting = await schedule.due(environment, at, dueAtOnce, after);
        for (const { accountId, connectionId } of waiting) {
          let work: SetupClaim | null;
          try {
            work = await schedule.claim({ accountId, connectionId });
          } catch (error) {
            failure ??= error;
            continue;
          }
          if (work) return (await process(work)) ? 1 : 0;
        }
        after = waiting.length === dueAtOnce ? waiting.at(-1)! : null;
        if (!after) break;
      }
      resumeAfter = after;
      if (failure) throw failure;
      return 0;
    },
  };
}
