import { randomUUID } from "node:crypto";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { listActivePolicyDocuments } from "@chase-sets/platform-policy/queries";
import { pickEffectiveCandidate } from "@chase-sets/platform-policy/resolver";
import type { JsonValue } from "@chase-sets/primitives/json";
import type { ChannelEnvironment } from "../../connections/domain/contracts";
import {
  decodeChannelSellerSetupEligibility,
  ebaySellerSetupFallbackRevision,
  ebaySellerSetupReconciliationPolicy,
  sellerSetupNextSchedule,
  type ChannelSellerSetupEligibility,
} from "../domain/setup-reconciliation";
import { lockSetupConnection, readLatestSelectedGeneration, type SetupTarget } from "./setup-reconciliation-connection";

type Cycle = Readonly<{
  schedule_generation: string;
  policy_revision: string;
  attempt: number;
  lease_id: string | null;
  due_at: Date | null;
  lease_until: Date | null;
}>;

export type SetupClaim = Readonly<{
  target: SetupTarget;
  setupGeneration: number;
  scheduleGeneration: number;
  policyRevision: string;
  attempt: number;
  leaseId: string;
  leaseUntil: Date;
  recovered: boolean;
}>;

/** A Connection whose check is due, and since when, to the microsecond the database keeps. */
export type DueSetup = SetupTarget & Readonly<{ since: string }>;

export async function lockSellerSetupPolicy(db: PgQueryable) {
  // Like Connection Health, protect the effective document, including a fallback with no row.
  await db.query("LOCK TABLE platform_policy_documents IN SHARE MODE");
  const candidates = (await listActivePolicyDocuments(db, ebaySellerSetupReconciliationPolicy.policyKey)).map(
    (row) => ({
      documentId: row.document_id,
      streamVersion: row.stream_version,
      value: row.value,
      effectiveFrom: row.effective_from,
      effectiveUntil: row.effective_until,
    }),
  );
  return (at: Date) => {
    const active = pickEffectiveCandidate(candidates, at.toISOString());
    let revision = ebaySellerSetupFallbackRevision;
    if (active) {
      ebaySellerSetupReconciliationPolicy.decodeValue(active.value as JsonValue);
      if (!/^[1-9]\d*$/.test(active.streamVersion)) throw new Error("seller-setup-policy-revision-unavailable");
      revision = JSON.stringify([active.documentId, active.streamVersion]);
    }
    // Only higher-priority windows can shorten the interval in which this decision remains valid.
    let from = active ? Date.parse(active.effectiveFrom) : -Infinity;
    let until = active?.effectiveUntil ? Date.parse(active.effectiveUntil) : Infinity;
    for (const candidate of candidates) {
      if (candidate === active) break;
      const start = Date.parse(candidate.effectiveFrom);
      if (start > at.getTime()) until = Math.min(until, start);
      else if (candidate.effectiveUntil) from = Math.max(from, Date.parse(candidate.effectiveUntil));
    }
    return {
      revision,
      from: Number.isFinite(from) ? new Date(from) : null,
      until: Number.isFinite(until) ? new Date(until) : null,
    };
  };
}

export async function lockCurrentSetup(db: PgQueryable, target: SetupTarget, generation?: number) {
  const connection = await lockSetupConnection(db, target.connectionId);
  if (
    !connection ||
    connection.accountId !== target.accountId ||
    !["channels.connection.activated", "channels.connection.resumed", "channels.connection.paused"].includes(
      connection.lifecycleEvent,
    )
  )
    return null;
  const selected = await readLatestSelectedGeneration(db, target.connectionId);
  return selected > 0 && (generation === undefined || selected === generation) ? { ...connection, selected } : null;
}

function claimIdentity(claim: SetupClaim) {
  return [
    claim.target.connectionId,
    claim.target.accountId,
    claim.setupGeneration,
    claim.scheduleGeneration,
    claim.policyRevision,
    claim.attempt,
    claim.leaseId,
    claim.leaseUntil,
  ];
}
const claimPredicate = `connection_id=$1 AND account_id=$2 AND setup_generation=$3 AND schedule_generation=$4
    AND policy_revision=$5 AND attempt=$6 AND lease_id=$7 AND lease_until=$8 AND NOT retired`;

export function createSellerSetupSchedule(pool: PgTransactionalPool, now: () => Date) {
  return {
    /** Connections of this environment whose check is due, longest waiting first, beginning after `after`. */
    async due(
      environment: ChannelEnvironment,
      at: Date,
      limit: number,
      after: DueSetup | null,
    ): Promise<readonly DueSetup[]> {
      const { rows } = await pool.query<{ connection_id: string; account_id: string; since: string }>(
        `SELECT cycle.connection_id,cycle.account_id,COALESCE(cycle.lease_until,cycle.due_at)::text AS since
          FROM channels_ebay_setup_cycles cycle
          JOIN channels_ebay_seller_bindings binding
            ON binding.current_connection_id=cycle.connection_id AND binding.account_id=cycle.account_id
          WHERE binding.environment=$1 AND NOT cycle.retired AND cycle.due_at IS NOT NULL
            AND COALESCE(cycle.lease_until,cycle.due_at)<=$2
            AND ($4::timestamptz IS NULL
              OR (COALESCE(cycle.lease_until,cycle.due_at),cycle.connection_id)>($4::timestamptz,$5::text))
          ORDER BY COALESCE(cycle.lease_until,cycle.due_at),cycle.connection_id LIMIT $3`,
        [environment, at, limit, after?.since ?? null, after?.connectionId ?? null],
      );
      return rows.map((row) => ({ connectionId: row.connection_id, accountId: row.account_id, since: row.since }));
    },
    async claim(target: SetupTarget): Promise<SetupClaim | null> {
      return withPgTransaction(pool, async (db) => {
        const current = await lockCurrentSetup(db, target);
        if (!current) return null;
        const {
          rows: [cycle],
        } = await db.query<Cycle>(
          `SELECT schedule_generation,policy_revision,attempt,lease_id,due_at,lease_until
           FROM channels_ebay_setup_cycles WHERE connection_id=$1 AND account_id=$2 AND setup_generation=$3
             AND NOT retired AND due_at IS NOT NULL FOR UPDATE`,
          [target.connectionId, target.accountId, current.selected],
        );
        if (!cycle?.due_at) return null;
        const policyAt = await lockSellerSetupPolicy(db);
        const at = now();
        const { revision: policyRevision } = policyAt(at);
        let scheduleGeneration = Number(cycle.schedule_generation);
        if (cycle.policy_revision !== policyRevision) {
          // The controller-owned tuple is fixed. Carry the current due time, consumed attempts and what eBay
          // last said across revisions: only a new answer decides that a problem is over.
          await db.query(
            `UPDATE channels_ebay_setup_cycles SET policy_revision=$3,schedule_generation=schedule_generation+1
              WHERE connection_id=$1 AND setup_generation=$2`,
            [target.connectionId, current.selected, policyRevision],
          );
          scheduleGeneration++;
        }
        if ((cycle.lease_until ?? cycle.due_at) > at) return null;
        const recovered = cycle.lease_id !== null;
        const attempt = cycle.attempt + Number(!recovered);
        if (attempt > ebaySellerSetupReconciliationPolicy.defaultValue.maxAttempts)
          throw new Error("seller-setup-attempt-budget-exhausted");
        const leaseId = randomUUID();
        const { rows } = await db.query<{ lease_until: Date }>(
          `UPDATE channels_ebay_setup_cycles SET attempt=$6,lease_id=$7,lease_until=$8,
              due_at=CASE WHEN due_at=lease_until THEN $8 ELSE due_at END
            WHERE connection_id=$1 AND setup_generation=$2 AND policy_revision=$3 AND schedule_generation=$4 AND attempt=$5
              AND NOT retired AND COALESCE(lease_until,due_at)<=$9 RETURNING lease_until`,
          [
            target.connectionId,
            current.selected,
            policyRevision,
            scheduleGeneration,
            cycle.attempt,
            attempt,
            leaseId,
            new Date(at.getTime() + 60_000),
            at,
          ],
        );
        return rows.length === 1
          ? {
              target,
              setupGeneration: current.selected,
              scheduleGeneration,
              policyRevision,
              attempt,
              leaseId,
              leaseUntil: rows[0]!.lease_until,
              recovered,
            }
          : null;
      });
    },
    async isCurrent(db: PgQueryable, claim: SetupClaim) {
      const result = await db.query(
        `SELECT 1 FROM channels_ebay_setup_cycles WHERE ${claimPredicate} AND lease_until>$9`,
        [...claimIdentity(claim), now()],
      );
      return result.rows.length === 1;
    },
    async settle(
      db: PgQueryable,
      claim: SetupClaim,
      fact: ChannelSellerSetupEligibility,
      completedAt: Date,
      window: Readonly<{ from: Date | null; until: Date | null }>,
    ) {
      const next = sellerSetupNextSchedule(fact.result, claim.attempt, completedAt);
      const result = await db.query(
        `WITH decision AS MATERIALIZED (SELECT clock_timestamp() AS at)
          UPDATE channels_ebay_setup_cycles SET attempt=$9,schedule_generation=$10,
          due_at=CASE WHEN due_at=lease_until THEN LEAST($11,$15::timestamptz) ELSE $11 END,
          lease_id=NULL,lease_until=NULL,eligibility=$12::jsonb
          FROM decision WHERE ${claimPredicate} AND lease_until>decision.at
            AND ($13::timestamptz IS NULL OR $13<=decision.at)
            AND ($14::timestamptz IS NULL OR decision.at<$14) RETURNING connection_id`,
        [
          ...claimIdentity(claim),
          next.newCycle ? 0 : claim.attempt,
          claim.scheduleGeneration + Number(next.newCycle),
          next.dueAt,
          JSON.stringify(fact),
          window.from,
          window.until,
          // Someone fixed the setup while this check ran, so the next one follows a minute later.
          new Date(completedAt.getTime() + 60_000),
        ],
      );
      return result.rows.length === 1;
    },
    async readEligibility(target: SetupTarget) {
      return withPgTransaction(pool, async (db) => {
        const current = await lockCurrentSetup(db, target);
        if (!current) return null;
        const {
          rows: [row],
        } = await db.query<{ eligibility: unknown }>(
          `SELECT eligibility FROM channels_ebay_setup_cycles
            WHERE connection_id=$1 AND account_id=$2 AND setup_generation=$3 AND NOT retired`,
          [target.connectionId, target.accountId, current.selected],
        );
        return row?.eligibility ? decodeChannelSellerSetupEligibility(row.eligibility) : null;
      });
    },
  };
}
