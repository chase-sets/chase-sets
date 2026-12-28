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
