import { withPgTransaction, type PgTransactionalPool, type PostgresEventStore } from "@chase-sets/event-core-postgres";
import { parseIsoUtcTimestamp } from "@chase-sets/primitives/iso-utc-timestamp";
import { ChannelHealthError, type ConnectionHealthServices } from "../../connection-health/domain/contracts";
import { healthDigest } from "../../connection-health/domain/identity";
import { ChannelCredentialError } from "../../credentials/domain/contracts";
import { EbayConnectionError } from "../domain/oauth";
import { EbaySetupError } from "../domain/setup-material";
import {
  channelSellerSetupEligibilityCodec,
  sellerSetupWorkId,
  type ChannelSellerSetupEligibility,
  type EbaySellerSetupReconciliationAdmission,
  type SellerSetupResult,
} from "../domain/setup-reconciliation";
import { readSetupSelection } from "../read-model/setup-selection";
import {
  createSellerSetupSchedule,
  lockCurrentSetup,
  lockSellerSetupPolicy,
  type SetupClaim,
} from "../read-model/setup-reconciliation-schedule";
import type { SetupTarget } from "../read-model/setup-reconciliation-connection";
import type { EbayConnectionServices } from "./runtime";
import { readEbaySetupJson, type SetupRead } from "./setup-listing";
import { observeSelectedSetup } from "./setup-observation";

export function createEbaySellerSetupReconciliation(
  deps: Readonly<{
    db: PgTransactionalPool;
    eventStore: PostgresEventStore;
    ebayConnection: Pick<EbayConnectionServices, "environment" | "withSellerSetupCredential">;
    health: Pick<ConnectionHealthServices, "readConnectionHealth" | "submitObservation">;
    admission?: EbaySellerSetupReconciliationAdmission;
    read?: SetupRead;
    now?: () => Date;
  }>,
) {
  const now = deps.now ?? (() => new Date());
  const schedule = createSellerSetupSchedule(deps.db, now);
  const admission = deps.admission;
  function admitted(target: SetupTarget) {
    return (
      admission !== undefined &&
      admission.environment === deps.ebayConnection.environment &&
      admission.connectionId === target.connectionId &&
      admission.accountId === target.accountId
    );
  }
  async function claim(target: SetupTarget) {
    return admitted(target) ? schedule.claim(target) : null;
  }
  async function process(work: SetupClaim): Promise<boolean> {
    if (!admitted(work.target)) return false;
    let result: SellerSetupResult | null = "unknown";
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
            return "unknown";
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
        result = "unknown";
      }
    }
    if (result === null) return false;
    const observed: SellerSetupResult = result;
    return withPgTransaction(deps.db, async (db) => {
      const connection = await lockCurrentSetup(db, work.target, work.setupGeneration);
      if (!connection) return false;
      const policyAt = await lockSellerSetupPolicy(db);
      const completedAt = now();
      if (completedAt >= work.leaseUntil) return false;
      const window = policyAt(completedAt);
      if (window.revision !== work.policyRevision) return false;
      const fact: ChannelSellerSetupEligibility = {
        schemaVersion: "ChannelSellerSetupEligibility/v1",
        connectionId: work.target.connectionId,
        setupGeneration: work.setupGeneration,
        scheduleGeneration: work.scheduleGeneration,
        result: observed,
        eligible: observed === "current",
        observedAt: parseIsoUtcTimestamp(completedAt.toISOString()),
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
      try {
        await deps.health.submitObservation(
          {
            schemaVersion: "ChannelHealthObservation/v1",
            sourceKind: "seller-setup",
            sourceWorkId: sellerSetupWorkId(
              work.target.connectionId,
              work.setupGeneration,
              work.policyRevision,
              work.scheduleGeneration,
            ),
            sourceAttempt: work.attempt,
            resultOrdinal: 1,
            policyRevision: health.policyRevision,
            evaluationGeneration: health.evaluationGeneration,
            connectionId: work.target.connectionId,
            reasonCode: "seller-setup",
            fingerprint: healthDigest(["ebay-seller-setup", work.target.connectionId]),
            outcome: fact.eligible ? "success" : "failure",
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
    claim,
    process,
    readEligibility: schedule.readEligibility,
    async sweep() {
      // This host port admits at most one Connection, never an account-wide/provider-wide scan.
      if (!admission) return 0;
      const work = await claim({ accountId: admission.accountId, connectionId: admission.connectionId });
      return work && (await process(work)) ? 1 : 0;
    },
  };
}
