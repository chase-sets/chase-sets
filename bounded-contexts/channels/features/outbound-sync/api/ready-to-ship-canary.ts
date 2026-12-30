import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { OutboundSyncError, type ClaimedOperationClaimant, type ClaimedSubjectOutcome } from "../domain/contracts";
import { isClaimedOrderPullOutcome } from "../domain/order-pull";

// The canary is retired: nothing arms or claims one. What an earlier release stored is still settled and expired.
// Issue: https://github.com/chase-sets/chase-sets/issues/8612

type ClaimRow = Readonly<{
  page_claim: string;
  connection_id: string;
  pairing_id: string;
  grant_id: string;
  state: string;
  expires_at: Date | string;
  members: string[];
  admitted: string[];
  operation_id: string;
  attempt_id: string;
  pull_id: string;
  payload_digest: string;
}>;

async function lockClaim(db: PgQueryable, reservationId: string) {
  const result = await db.query<ClaimRow>(
    `SELECT page_claim,connection_id,pairing_id,grant_id,state,expires_at,members,admitted,
      operation_id,attempt_id,pull_id,payload_digest FROM channel_ready_to_ship_canaries
      WHERE reservation_id=$1 FOR UPDATE`,
    [reservationId],
  );
  return result.rows[0];
}

export async function settleReadyToShipCanary(
  db: PgQueryable,
  input: Readonly<{
    reservationId: string;
    claimant: ClaimedOperationClaimant;
    outcomes: readonly ClaimedSubjectOutcome[];
  }>,
  now: () => string,
): Promise<string | null> {
  const row = await lockClaim(db, input.reservationId);
  if (!row || row.state !== "claimed") return null;
  const report = input.outcomes[0];
  if (
    input.outcomes.length !== 1 ||
    !report ||
    !isClaimedOrderPullOutcome(report) ||
    input.claimant.claimantKind !== "connector" ||
    input.claimant.claimantId !== row.pairing_id ||
    report.operationId !== row.operation_id ||
    report.attemptId !== row.attempt_id ||
    report.claimGeneration !== 1 ||
    report.pullId !== row.pull_id ||
    report.payloadDigest !== row.payload_digest
  )
    throw new OutboundSyncError("reservation-membership-mismatch");
  const at = now();
  if (Date.parse(at) >= new Date(row.expires_at).getTime()) throw new OutboundSyncError("reservation-expired");
  const posted = report.outcome.kind === "canary-posted";
  if (
    posted
      ? row.members.length !== row.admitted.length
      : report.outcome.kind !== "order-pull-unknown" && report.outcome.kind !== "abandoned"
  )
    throw new OutboundSyncError("invalid-input");
  await db.query("UPDATE channel_ready_to_ship_canaries SET state=$2 WHERE page_claim=$1", [
    row.page_claim,
    posted ? "posted" : "failed",
  ]);
  return at;
}

export async function expireReadyToShipCanaries(db: PgQueryable, at: string): Promise<number> {
  const result = await db.query(
    `UPDATE channel_ready_to_ship_canaries SET state='expired', handoff=NULL WHERE page_claim IN (
       SELECT page_claim FROM channel_ready_to_ship_canaries
       WHERE state IN ('armed','claimed') AND expires_at <= $1
       ORDER BY expires_at,page_claim LIMIT 100 FOR UPDATE SKIP LOCKED
     )`,
    [at],
  );
  return Number(result.rowCount ?? 0);
}
