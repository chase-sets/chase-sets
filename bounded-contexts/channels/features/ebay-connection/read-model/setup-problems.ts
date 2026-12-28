import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { SetupProblem } from "../domain/setup-problems";
import { decodeChannelSellerSetupEligibility } from "../domain/setup-reconciliation";
import type { SetupTarget } from "./setup-reconciliation-connection";

/**
 * What the last check that got a full answer from eBay found wrong with this selection. Empty when
 * nothing was wrong, and also when the selection was not checked yet: neither stops anything.
 */
export async function readSetupProblems(
  db: PgQueryable,
  target: SetupTarget,
  setupGeneration: number,
): Promise<readonly SetupProblem[]> {
  const { rows } = await db.query<{ eligibility: unknown }>(
    `SELECT eligibility FROM channels_ebay_setup_cycles
      WHERE connection_id=$1 AND account_id=$2 AND setup_generation=$3 AND NOT retired AND eligibility IS NOT NULL`,
    [target.connectionId, target.accountId, setupGeneration],
  );
  return (rows[0] && decodeChannelSellerSetupEligibility(rows[0].eligibility).problems) ?? [];
}

/**
 * Makes the check of this selection due now, because eBay no longer shows a problem it recorded.
 * Never sooner than a minute after the last one, so opening the page again and again asks eBay no more often.
 * A check that is running may have read eBay before the fix, so a due time at the end of its lease asks for
 * one more after it. Returns whether a check is on its way.
 */
export async function checkSetupAgain(db: PgQueryable, target: SetupTarget, setupGeneration: number, at: Date) {
  const { rows } = await db.query(
    `UPDATE channels_ebay_setup_cycles
      SET due_at=COALESCE(lease_until,
        LEAST(due_at,GREATEST($4::timestamptz,(eligibility->>'observedAt')::timestamptz+interval '1 minute')))
      WHERE connection_id=$1 AND account_id=$2 AND setup_generation=$3 AND NOT retired AND due_at IS NOT NULL
        AND eligibility IS NOT NULL RETURNING connection_id`,
    [target.connectionId, target.accountId, setupGeneration, at],
  );
  return rows.length === 1;
}
