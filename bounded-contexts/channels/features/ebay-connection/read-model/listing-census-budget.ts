import { randomUUID } from "node:crypto";
import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  censusDeferral,
  censusDeferrals,
  checksKept,
  dayOf,
  type CensusDeferral,
  type CensusIntent,
  type CensusLimits,
  type CensusUsage,
} from "../domain/legacy-listings";

// Listing census calls are reserved before a check starts, spent one per
// request and settled to what was used when the check ends. The rows hold
// no listing data: a seller binding, the kind of check and call counts.
export const listingCensusBudgetMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261221_channels_ebay_listing_census_budget",
    description: "Reserve eBay listing census calls per seller and across the application before a check starts.",
    statements: [
      `CREATE TABLE IF NOT EXISTS channels_ebay_listing_census_reservations (
  reservation_id uuid PRIMARY KEY, binding_id text NOT NULL,
  intent text NOT NULL CHECK(intent IN ('scan','review','manage','adopt')),
  reserved_at timestamptz NOT NULL DEFAULT now(),
  calls integer NOT NULL CHECK(calls>=0), used integer NOT NULL DEFAULT 0 CHECK(used>=0 AND used<=calls)
 )`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_listing_census_reservations_time_idx
 ON channels_ebay_listing_census_reservations(reserved_at)`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_listing_census_reservations_binding_idx
 ON channels_ebay_listing_census_reservations(binding_id,reserved_at)`,
      `ALTER TABLE channels_ebay_listing_checks ADD COLUMN IF NOT EXISTS census_reservation uuid`,
    ],
  },
];

const budgetLock = "channels-ebay-listing-census-budget";

// When one limit that refused a check next leaves room for one: the last scan's cooldown ends,
// or enough of the oldest checks and calls have left the rolling window.
async function nextCensusAt(
  db: PgQueryable,
  bindingId: string,
  deferred: CensusDeferral,
  limits: CensusLimits,
  kept: number,
  callsToExpire: number,
): Promise<Date | null> {
  const day = dayOf(limits, kept);
  const { rows } =
    deferred === "seller-cooldown"
      ? await db.query<{ retry_at: Date | null }>(
          `SELECT max(reserved_at)+make_interval(secs=>$2) AS retry_at FROM channels_ebay_listing_census_reservations
   WHERE binding_id=$1 AND intent='scan'`,
          [bindingId, limits.cooldownSeconds],
        )
      : deferred === "seller-daily"
        ? await db.query<{ retry_at: Date | null }>(
            `SELECT min(reserved_at)+make_interval(secs=>$2) AS retry_at FROM (
     SELECT reserved_at, count(*) OVER later AS checks, coalesce(sum(calls) OVER later,0) AS calls
     FROM channels_ebay_listing_census_reservations
     WHERE binding_id=$1 AND reserved_at>now()-make_interval(secs=>$2)
     WINDOW later AS (ORDER BY reserved_at, reservation_id ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING)
   ) expired WHERE checks+$3::integer<CASE WHEN calls<$4::integer THEN $5::integer ELSE $6::integer END`,
            [bindingId, limits.windowSeconds, kept, day.calls, day.longChecks, day.checks],
          )
        : await db.query<{ retry_at: Date | null }>(
            `SELECT min(reserved_at)+make_interval(secs=>$1) AS retry_at FROM (
     SELECT reserved_at, sum(calls) OVER (ORDER BY reserved_at, reservation_id) AS freed
     FROM channels_ebay_listing_census_reservations WHERE reserved_at>now()-make_interval(secs=>$1)
   ) oldest WHERE freed>=$2`,
            [limits.windowSeconds, callsToExpire],
          );
  return rows[0]?.retry_at ?? null;
}

// When a check can start that all of these limits refused: once the last of them leaves room. Unknown while one is.
async function censusStartsAt(
  db: PgQueryable,
  bindingId: string,
  deferrals: readonly CensusDeferral[],
  limits: CensusLimits,
  kept: number,
  usage: CensusUsage,
): Promise<string | undefined> {
  const callsToExpire = usage.appCalls + limits.callsPerCheck - limits.appCallsPerDay;
  let last: Date | null = null;
  for (const deferred of deferrals) {
    const at = await nextCensusAt(db, bindingId, deferred, limits, kept, callsToExpire);
    if (!at) return undefined;
    if (!last || at > last) last = at;
  }
  return last?.toISOString();
}

// Every reservation in the last day counts, settled ones at what they used; the
// retention sweep removes rows older than two days.
async function usageNow(db: PgQueryable, bindingId: string, limits: CensusLimits): Promise<CensusUsage> {
  const { rows } = await db.query<{
    app_calls: number;
    seller_checks: number;
    seller_calls: number;
    since_scan: number | null;
  }>(
    `SELECT
   (SELECT coalesce(sum(calls),0) FROM channels_ebay_listing_census_reservations
     WHERE reserved_at>now()-make_interval(secs=>$2))::integer AS app_calls,
   (SELECT count(*) FROM channels_ebay_listing_census_reservations
     WHERE binding_id=$1 AND reserved_at>now()-make_interval(secs=>$2))::integer AS seller_checks,
   (SELECT coalesce(sum(calls),0) FROM channels_ebay_listing_census_reservations
     WHERE binding_id=$1 AND reserved_at>now()-make_interval(secs=>$2))::integer AS seller_calls,
   (SELECT extract(epoch FROM now()-max(reserved_at))::float8 FROM channels_ebay_listing_census_reservations
     WHERE binding_id=$1 AND intent='scan' AND reserved_at>now()-make_interval(secs=>$2)) AS since_scan`,
    [bindingId, limits.windowSeconds],
  );
  const usage = rows[0]!;
  return {
    appCalls: usage.app_calls,
    sellerChecks: usage.seller_checks,
    sellerCalls: usage.seller_calls,
    sinceScanSeconds: usage.since_scan,
  };
}

// Why a check of this kind would be refused now and when it can start, or null. Nothing is reserved.
export async function refusedCensus(
  db: PgQueryable,
  bindingId: string,
  intent: CensusIntent,
  limits: CensusLimits,
): Promise<{ reason: CensusDeferral; at?: string } | null> {
  const usage = await usageNow(db, bindingId, limits);
  const kept = checksKept(intent);
  const deferrals = censusDeferrals(usage, intent, limits, kept);
  const [reason] = deferrals;
  return reason ? { reason, at: await censusStartsAt(db, bindingId, deferrals, limits, kept, usage) } : null;
}

// Reserves one check's worst case, or says why the census must wait.
export async function reserveListingCensus(
  db: PgQueryable,
  bindingId: string,
  intent: CensusIntent,
  limits: CensusLimits,
  // A check that may start later waits out the time between two scans instead of being refused.
  mayWait = false,
  // How many of the seller's daily checks this one has to leave.
  kept = 0,
): Promise<
  | { reservationId: string; waitSeconds: number }
  | { deferred: CensusDeferral; deferredAt?: string; managementAvailable?: boolean }
> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [budgetLock]);
  const usage = await usageNow(db, bindingId, limits);
  const deferrals = censusDeferrals(usage, intent, limits, kept);
  const refusing = mayWait ? deferrals.filter((deferral) => deferral !== "seller-cooldown") : deferrals;
  const [deferred] = refusing;
  const waits = !deferred && deferrals.length > 0;
  if (deferred) {
    return {
      deferred,
      deferredAt: await censusStartsAt(db, bindingId, refusing, limits, kept, usage),
      managementAvailable: censusDeferral(usage, "manage", limits) === null,
    };
  }
  const reservationId = randomUUID();
  await db.query(
    `INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,calls)
   VALUES($1,$2,$3,$4)`,
    [reservationId, bindingId, intent, limits.callsPerCheck],
  );
  return { reservationId, waitSeconds: waits ? Math.ceil(limits.cooldownSeconds - usage.sinceScanSeconds!) : 0 };
}

// Takes one call before a request. Runs outside any transaction so a call
// eBay may have counted stays counted even if the check later fails.
export async function spendListingCensusCall(db: PgQueryable, reservationId: string) {
  const { rows } = await db.query(
    `UPDATE channels_ebay_listing_census_reservations SET used=used+1
   WHERE reservation_id=$1 AND used<calls RETURNING used`,
    [reservationId],
  );
  return rows.length === 1;
}

// Returns the unused calls once the check is over; later spends are refused.
export async function settleListingCensus(db: PgQueryable, reservationId: string) {
  await db.query("UPDATE channels_ebay_listing_census_reservations SET calls=used WHERE reservation_id=$1", [
    reservationId,
  ]);
}
