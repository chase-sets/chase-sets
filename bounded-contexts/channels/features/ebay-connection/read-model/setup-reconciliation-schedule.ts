import { randomUUID } from "node:crypto";
import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  decodeChannelSellerSetupEligibility,
  ebaySellerSetupReconciliationPolicy,
  sellerSetupNextSchedule,
  type ChannelSellerSetupEligibility,
} from "../domain/setup-reconciliation";
import { lockSetupConnection, readLatestSelectedGeneration, type SetupTarget } from "./setup-reconciliation-connection";

type Cycle = Readonly<{
  schedule_generation: string;
  policy_version: number;
  attempt: number;
  lease_id: string | null;
  due_at: Date | null;
  lease_until: Date | null;
}>;

export type SetupClaim = Readonly<{
  target: SetupTarget;
  setupGeneration: number;
  scheduleGeneration: number;
  policyVersion: number;
  attempt: number;
  leaseId: string;
  recovered: boolean;
}>;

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
    claim.policyVersion,
    claim.attempt,
    claim.leaseId,
  ];
}
const claimPredicate = `connection_id=$1 AND account_id=$2 AND setup_generation=$3 AND schedule_generation=$4
    AND policy_version=$5 AND attempt=$6 AND lease_id=$7 AND NOT retired`;

export function createSellerSetupSchedule(pool: PgTransactionalPool, now: () => Date, policyVersion: number) {
  return {
    async claim(target: SetupTarget): Promise<SetupClaim | null> {
      return withPgTransaction(pool, async (db) => {
        const current = await lockCurrentSetup(db, target);
        if (!current) return null;
        const at = now();
        const {
          rows: [cycle],
        } = await db.query<Cycle>(
          `SELECT schedule_generation,policy_version,attempt,lease_id,due_at,lease_until
           FROM channels_ebay_setup_cycles WHERE connection_id=$1 AND account_id=$2 AND setup_generation=$3
             AND NOT retired AND due_at IS NOT NULL FOR UPDATE`,
          [target.connectionId, target.accountId, current.selected],
        );
        if (!cycle?.due_at || cycle.policy_version > policyVersion) return null;
        let scheduleGeneration = Number(cycle.schedule_generation);
        if (cycle.policy_version < policyVersion) {
          // The controller-owned tuple is fixed. Carry the current due time and consumed attempts across revisions.
          await db.query(
            `UPDATE channels_ebay_setup_cycles SET policy_version=$3,schedule_generation=schedule_generation+1,eligibility=NULL
              WHERE connection_id=$1 AND setup_generation=$2`,
            [target.connectionId, current.selected, policyVersion],
          );
          scheduleGeneration++;
        }
        if ((cycle.lease_until ?? cycle.due_at) > at) return null;
        const recovered = cycle.lease_id !== null;
        const attempt = cycle.attempt + Number(!recovered);
        if (attempt > ebaySellerSetupReconciliationPolicy.defaultValue.maxAttempts)
          throw new Error("seller-setup-attempt-budget-exhausted");
        const leaseId = randomUUID();
        const result = await db.query(
          `UPDATE channels_ebay_setup_cycles SET attempt=$6,lease_id=$7,lease_until=$8
            WHERE connection_id=$1 AND setup_generation=$2 AND policy_version=$3 AND schedule_generation=$4 AND attempt=$5
              AND NOT retired AND COALESCE(lease_until,due_at)<=$9 RETURNING connection_id`,
          [
            target.connectionId,
            current.selected,
            policyVersion,
            scheduleGeneration,
            cycle.attempt,
            attempt,
            leaseId,
            new Date(at.getTime() + 60_000),
            at,
          ],
        );
        return result.rows.length === 1
          ? {
              target,
              setupGeneration: current.selected,
              scheduleGeneration,
              policyVersion,
              attempt,
              leaseId,
              recovered,
            }
          : null;
      });
    },
    async isCurrent(db: PgQueryable, claim: SetupClaim) {
      const result = await db.query(
        `SELECT 1 FROM channels_ebay_setup_cycles WHERE ${claimPredicate} AND lease_until>$8`,
        [...claimIdentity(claim), now()],
      );
      return result.rows.length === 1;
    },
    async settle(db: PgQueryable, claim: SetupClaim, fact: ChannelSellerSetupEligibility, completedAt: Date) {
      const next = sellerSetupNextSchedule(fact.result, claim.attempt, completedAt);
      const result = await db.query(
        `UPDATE channels_ebay_setup_cycles SET attempt=$9,schedule_generation=$10,due_at=$11,
          lease_id=NULL,lease_until=NULL,eligibility=$12::jsonb
          WHERE ${claimPredicate} AND lease_until>$8 RETURNING connection_id`,
        [
          ...claimIdentity(claim),
          completedAt,
          next.newCycle ? 0 : claim.attempt,
          claim.scheduleGeneration + Number(next.newCycle),
          next.dueAt,
          JSON.stringify(fact),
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
