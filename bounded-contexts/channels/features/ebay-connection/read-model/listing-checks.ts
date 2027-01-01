import { randomUUID } from "node:crypto";
import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { SetupTarget } from "./setup-reconciliation-connection";
import type { ListingCheckpoint, matchEbayListings, parseMatchCommand } from "../domain/listing-matches";
import { EbaySetupError } from "../domain/setup-material";
import { checksKept, type CensusDeferral, type CensusLimits } from "../domain/legacy-listings";
import type { ListingMove, MoveResult } from "../domain/listing-move";
import { reserveListingCensus, settleListingCensus } from "./listing-census-budget";

// One mutable row per seller binding. Private SKU lookup survives a reconnect;
// observations and consent live only until this attempt completes or fails.
export const listingCheckMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261215_channels_ebay_listing_checks",
    description: "Resume seller-requested Sandbox listing checks without holding the browser request open.",
    statements: [
      `CREATE TABLE IF NOT EXISTS channels_ebay_listing_checks (
  binding_id text PRIMARY KEY REFERENCES channels_ebay_seller_bindings(binding_id),
  account_id text NOT NULL, connection_id text NOT NULL,
  fence text NOT NULL, state text NOT NULL CHECK(state IN ('checking','failed','complete')),
  request jsonb, checked integer NOT NULL DEFAULT 0, total integer, checkpoint text,
  lease_id uuid, due_at timestamptz NOT NULL DEFAULT now(), attempts integer NOT NULL DEFAULT 0,
  restarts integer NOT NULL DEFAULT 0, deadline_at timestamptz NOT NULL DEFAULT now()+interval '15 minutes',
  result jsonb, skus jsonb NOT NULL DEFAULT '{}'
 )`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_listing_checks_due_idx
 ON channels_ebay_listing_checks(due_at) WHERE state='checking'`,
    ],
  },
];

type Request = {
  action: ReturnType<typeof parseMatchCommand>;
  context: EventStoreContext;
  // The list the seller confirmed something on, for when that does not come to a new one.
  kept?: Result;
  // Set once eBay is asked for the confirmed move. A worker that knows nothing of `move` stops at this.
  moving?: true;
  move?: ListingMove;
};
type Result = ReturnType<typeof matchEbayListings>["screen"] & { adoption?: MoveResult };
type Status = {
  state: "checking" | "failed";
  checked: number;
  total: number | null;
  reason?: string;
  confirmationFailed?: boolean;
  // While the confirmed listings go to eBay: how many it answered for, and how many there are.
  moving?: { done: number; of: number };
};
type Claim = SetupTarget & {
  bindingId: string;
  fence: string;
  request: Request;
  lease: string;
  checkpoint: string | null;
  skus: Record<string, string>;
  attempts: number;
  restarts: number;
  remainingMs: number;
  // When the seller asked for this check.
  startedAt: Date;
  // Null for a check started without the census scope (or before reservations existed).
  censusReservation: string | null;
};

export async function listingCheck(
  db: PgQueryable,
  target: SetupTarget,
  bindingId: string,
  fence: string,
  request?: Request,
  // The census budget, when this check will read listings made outside the Inventory API.
  census?: CensusLimits | null,
  // Whether a check too soon after the last one starts later instead of not at all.
  mayWait = false,
): Promise<
  | Status
  | Result
  | (Result & Status)
  | { deferred: CensusDeferral; deferredAt?: string; managementAvailable?: boolean }
  | null
> {
  const keys = [bindingId, target.accountId, target.connectionId, fence];
  if (request) {
    let reservation: string | null = null;
    let waitSeconds = 0;
    // The same rule the insert below applies, decided under the row lock so
    // a reservation is taken only for a check that actually starts.
    const { rows } = await db.query<{
      state: string;
      fence: string;
      account_id: string;
      census_reservation: string | null;
    }>(
      `SELECT state,fence,account_id,census_reservation FROM channels_ebay_listing_checks
   WHERE binding_id=$1 FOR UPDATE`,
      [bindingId],
    );
    const row = rows[0];
    const starts =
      !row ||
      (row.account_id === target.accountId &&
        (row.state !== "checking" || row.fence !== fence) &&
        (request.action.intent === "scan" || row.state === "complete"));
    if (starts && census) {
      const { intent } = request.action;
      const reserved = await reserveListingCensus(db, bindingId, intent, census, mayWait, checksKept(intent));
      if ("deferred" in reserved) return reserved;
      reservation = reserved.reservationId;
      waitSeconds = reserved.waitSeconds;
    }
    // A replaced check can no longer spend what it reserved.
    if (starts && row?.census_reservation) await settleListingCensus(db, row.census_reservation);
    const result = await db.query<Status>(
      `INSERT INTO channels_ebay_listing_checks AS c(binding_id,account_id,connection_id,fence,request,state,census_reservation,due_at,deadline_at)
    VALUES($1,$2,$3,$4,$5,'checking',$6,now()+make_interval(secs=>$7),now()+make_interval(secs=>$7)+interval '15 minutes') ON CONFLICT(binding_id) DO UPDATE SET
    connection_id=$3,fence=$4,state='checking',
    request=$5::jsonb||CASE WHEN $5::jsonb->'action'->>'intent'<>'scan' AND c.fence=$4 AND c.result ? 'rows'
      THEN jsonb_build_object('kept',c.result-'{state,reason,confirmationFailed,checked,total,adoption}'::text[])
      ELSE '{}' END,checked=0,total=NULL,checkpoint=NULL,
    lease_id=NULL,due_at=EXCLUDED.due_at,attempts=0,restarts=0,deadline_at=EXCLUDED.deadline_at,result=NULL,
    census_reservation=$6
    WHERE c.account_id=$2 AND (c.state<>'checking' OR c.fence<>$4)
      AND ($5::jsonb->'action'->>'intent'='scan' OR c.state='complete')
    RETURNING state,checked,total`,
      [...keys, JSON.stringify(request), reservation, waitSeconds],
    );
    if (result.rows[0]) return result.rows[0];
    if (reservation) await settleListingCensus(db, reservation);
  }
  const { rows } = await db.query<
    Omit<Status, "state"> & {
      state: Status["state"] | "complete";
      result: Result | Status | null;
      move: ListingMove | null;
      same: boolean;
      current: boolean;
    }
  >(
    `SELECT state,checked,total,result,request->'move' AS move,
     request->'action'=$5::jsonb AS same,fence=$4 AS current
   FROM channels_ebay_listing_checks WHERE binding_id=$1 AND account_id=$2 AND connection_id=$3`,
    [...keys, JSON.stringify(request?.action ?? null)],
  );
  const row = rows[0];
  if (request && !row?.same) throw new EbaySetupError("generation-conflict");
  if (!row) return null;
  if (!row.current)
    return row.state === "complete"
      ? null
      : { state: "failed", checked: row.checked, total: row.total, reason: "generation-conflict" };
  if (row.result) return row.result;
  if (row.state !== "checking") throw new EbaySetupError("incomplete");
  const { move } = row;
  return {
    state: row.state,
    checked: row.checked,
    total: row.total,
    ...(move && !move.looks
      ? {
          moving: {
            done: move.moved.length + move.refused.length + move.unclear.length,
            of: move.listings.length,
          },
        }
      : {}),
  };
}

/**
 * Whether the seller asked for a check of this connection before, so one may start without asking again. Not while
 * listings are being moved on eBay: replacing that check would lose the record of what moved.
 */
export async function mayCheckAgain(db: PgQueryable, target: SetupTarget, bindingId: string) {
  const { rows } = await db.query<{ moving: boolean }>(
    `SELECT state='checking' AND request->'action'->>'intent'='adopt'
       AND (request ? 'moving' OR (lease_id IS NOT NULL AND due_at>now())) AS moving
     FROM channels_ebay_listing_checks WHERE binding_id=$1 AND account_id=$2 AND connection_id=$3 FOR UPDATE`,
    [bindingId, target.accountId, target.connectionId],
  );
  return rows[0]?.moving === false;
}

export async function claimCheck(db: PgQueryable) {
  const { rows } = await db.query<Claim>(
    `WITH next_job AS (
    SELECT binding_id FROM channels_ebay_listing_checks WHERE state='checking' AND due_at<=now()
    ORDER BY due_at,binding_id LIMIT 1 FOR UPDATE SKIP LOCKED)
   UPDATE channels_ebay_listing_checks AS c SET lease_id=$1,attempts=attempts+1,
   due_at=CASE WHEN deadline_at<=now() THEN now()+interval '90 seconds'
     ELSE least(deadline_at,now()+interval '90 seconds') END
   FROM next_job WHERE c.binding_id=next_job.binding_id
   RETURNING c.binding_id AS "bindingId",account_id AS "accountId",connection_id AS "connectionId",
   fence,request,lease_id AS lease,checkpoint,skus,attempts,restarts,census_reservation AS "censusReservation",
   greatest(0,floor(extract(epoch FROM deadline_at-now())*1000))::integer AS "remainingMs",
   deadline_at-interval '15 minutes' AS "startedAt"`,
    [randomUUID()],
  );
  return rows[0];
}

export async function saveProgress(db: PgQueryable, job: Claim, checkpoint: ListingCheckpoint) {
  // Preserve the object key order used by the preview digest across restarts.
  // Discovery saves zero once per new census. A resumed batch can reset the
  // transient retry count, never the budget for starting over. Listing census
  // pages save beside a finished inventory census (even an empty one), which
  // is progress, not a restart.
  const { rows } = await db.query<{ restarts: number }>(
    `UPDATE channels_ebay_listing_checks SET checked=$3,total=$4,checkpoint=$5,
   due_at=least(deadline_at,clock_timestamp()+interval '90 seconds'),
   restarts=restarts+CASE WHEN $3=0 AND checkpoint IS NOT NULL AND ($5::text)::jsonb->'legacy' IS NULL THEN 1 ELSE 0 END,
   attempts=CASE WHEN checked<$3 THEN 1 ELSE attempts END
   WHERE binding_id=$1 AND lease_id=$2 AND due_at>clock_timestamp() RETURNING restarts`,
    [job.bindingId, job.lease, checkpoint.checked, checkpoint.total, JSON.stringify(checkpoint)],
  );
  if (!rows.length) throw new EbaySetupError("generation-conflict");
  if (rows[0]!.restarts >= 3) throw new EbaySetupError("inventory-changing");
}

// Hands a confirmed move to the passes that follow, each of which asks eBay for a few listings. The scan that
// says they were asked for is committed with this.
export async function beginMove(
  db: PgQueryable,
  job: Claim,
  fence: string,
  kept: Result,
  move: ListingMove,
  skus: Record<string, string>,
) {
  const { rows } = await db.query(
    `UPDATE channels_ebay_listing_checks SET fence=$3,request=request||$4::jsonb,skus=$5,
   checked=0,total=NULL,checkpoint=NULL,lease_id=NULL,attempts=0,restarts=0,due_at=now()
   WHERE binding_id=$1 AND lease_id=$2 AND due_at>clock_timestamp() RETURNING binding_id`,
    [job.bindingId, job.lease, fence, JSON.stringify({ moving: true, kept, move }), JSON.stringify(skus)],
  );
  if (!rows.length) throw new EbaySetupError("generation-conflict");
}

// Saves how far a move got, and forgets what an earlier reading of eBay found. Before a request the lease is held for
// eBay's answer; otherwise the next pass, which may be another worker's, goes on after the wait.
export async function saveMove(db: PgQueryable, job: Claim, move: ListingMove, next: "request" | { wait: number }) {
  const { rows } = await db.query(
    `UPDATE channels_ebay_listing_checks SET request=request||jsonb_build_object('move',$3::jsonb),
   lease_id=CASE WHEN $4::integer IS NULL THEN lease_id END,
   attempts=CASE WHEN $4 IS NULL THEN attempts ELSE 0 END,checked=0,total=NULL,checkpoint=NULL,
   due_at=clock_timestamp()+make_interval(secs=>coalesce($4,90))
   WHERE binding_id=$1 AND lease_id=$2 AND due_at>clock_timestamp() RETURNING binding_id`,
    [job.bindingId, job.lease, JSON.stringify(move), next === "request" ? null : next.wait],
  );
  if (!rows.length) throw new EbaySetupError("generation-conflict");
}

export async function finishCheck(
  db: PgQueryable,
  job: Claim,
  fence: string,
  result: Result,
  skus: Record<string, string> | null,
) {
  const { rows } = await db.query(
    `UPDATE channels_ebay_listing_checks SET state='complete',result=$3,fence=$4,skus=coalesce($5::jsonb,skus),
   request=NULL,checkpoint=NULL,lease_id=NULL
   WHERE binding_id=$1 AND lease_id=$2 AND due_at>clock_timestamp() RETURNING binding_id`,
    [job.bindingId, job.lease, JSON.stringify(result), fence, skus && JSON.stringify(skus)],
  );
  if (!rows.length) throw new EbaySetupError("generation-conflict");
  if (job.censusReservation) await settleListingCensus(db, job.censusReservation);
}

export async function interruptCheck(
  db: PgQueryable,
  job: Claim,
  reason: string,
  // What the seller is told, which for a move is that it was not confirmed whatever stopped it.
  told = reason,
  // What they still see of their listings beside it.
  kept: Result | null = null,
) {
  // A rejected confirmation changes no link or scan. Restore the last
  // completed scan's publication rules, but keep the refusal visible.
  const { rows } = await db.query<{ state: string }>(
    `UPDATE channels_ebay_listing_checks SET lease_id=NULL,due_at=least(deadline_at,now()+interval '5 seconds'),
    state=CASE WHEN attempts<3 AND $3='incomplete' THEN 'checking'
      WHEN request->'action'->>'intent'='scan' THEN 'failed' ELSE 'complete' END,
    result=CASE WHEN attempts<3 AND $3='incomplete' THEN NULL ELSE
      coalesce($4::jsonb,'{}')||jsonb_build_object('state','failed','checked',checked,'total',total,'reason',$5::text,
        'confirmationFailed',request->'action'->>'intent'<>'scan') END,
    request=CASE WHEN attempts<3 AND $3='incomplete' THEN request ELSE NULL END,
    checkpoint=CASE WHEN attempts<3 AND $3='incomplete' THEN checkpoint ELSE NULL END
   WHERE binding_id=$1 AND lease_id=$2 AND due_at>clock_timestamp() RETURNING state`,
    [job.bindingId, job.lease, reason, kept && JSON.stringify(kept), told],
  );
  const finished = rows.length === 1 && rows[0]!.state !== "checking";
  if (finished && job.censusReservation) await settleListingCensus(db, job.censusReservation);
  return finished;
}
