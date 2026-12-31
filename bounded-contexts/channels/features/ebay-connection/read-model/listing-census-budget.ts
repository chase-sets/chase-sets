import { randomUUID } from "node:crypto";
import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { censusDeferral, type CensusDeferral, type CensusLimits } from "../domain/legacy-listings";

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

// When the limit that refused a check next leaves room for one: the last scan's cooldown ends,
// or enough of the oldest checks or calls have left the rolling window.
async function nextCensusAt(
  db: PgQueryable,
  bindingId: string,
  deferred: CensusDeferral,
  limits: CensusLimits,
  over: Readonly<{ checksToExpire: number; callsToExpire: number }>,
): Promise<string | undefined> {
  const { rows } =
    deferred === "seller-cooldown"
      ? await db.query<{ retry_at: Date | null }>(
          `SELECT max(reserved_at)+make_interval(secs=>$2) AS retry_at FROM channels_ebay_listing_census_reservations
   WHERE binding_id=$1 AND intent='scan'`,
          [bindingId, limits.cooldownSeconds],
        )
      : deferred === "seller-daily"
        ? await db.query<{ retry_at: Date | null }>(
            `SELECT reserved_at+make_interval(secs=>$2) AS retry_at FROM channels_ebay_listing_census_reservations
   WHERE binding_id=$1 AND reserved_at>now()-make_interval(secs=>$2)
   ORDER BY reserved_at OFFSET $3 LIMIT 1`,
            [bindingId, limits.windowSeconds, over.checksToExpire - 1],
          )
        : await db.query<{ retry_at: Date | null }>(
            `SELECT min(reserved_at)+make_interval(secs=>$1) AS retry_at FROM (
     SELECT reserved_at, sum(calls) OVER (ORDER BY reserved_at, reservation_id) AS freed
     FROM channels_ebay_listing_census_reservations WHERE reserved_at>now()-make_interval(secs=>$1)
   ) oldest WHERE freed>=$2`,
            [limits.windowSeconds, over.callsToExpire],
          );
  return rows[0]?.retry_at?.toISOString();
}

// Reserves one check's worst case, or says why the census must wait. Every
// reservation in the last day counts, settled ones at what they used; the
// retention sweep removes rows older than two days.
export async function reserveListingCensus(
  db: PgQueryable,
  bindingId: string,
  intent: "scan" | "review" | "manage" | "adopt",
  limits: CensusLimits,
  // A check that may start later waits out the time between two scans instead of being refused.
  mayWait = false,
  // How many of the seller's daily checks only managing matched listings may use.
  keptForManaging = 0,
): Promise<
  | { reservationId: string; waitSeconds: number }
  | { deferred: CensusDeferral; deferredAt?: string; managementAvailable?: boolean }
> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [budgetLock]);
  const { rows } = await db.query<{ app_calls: number; seller_checks: number; since_scan: number | null }>(
    `SELECT
   (SELECT coalesce(sum(calls),0) FROM channels_ebay_listing_census_reservations
     WHERE reserved_at>now()-make_interval(secs=>$2))::integer AS app_calls,
   (SELECT count(*) FROM channels_ebay_listing_census_reservations
     WHERE binding_id=$1 AND reserved_at>now()-make_interval(secs=>$2))::integer AS seller_checks,
   (SELECT extract(epoch FROM now()-max(reserved_at))::float8 FROM channels_ebay_listing_census_reservations
     WHERE binding_id=$1 AND intent='scan' AND reserved_at>now()-make_interval(secs=>$2)) AS since_scan`,
    [bindingId, limits.windowSeconds],
  );
  const usage = rows[0]!;
  // The application's own limit comes before the checks kept for managing.
  const allowed = limits.sellerChecksPerDay - (intent === "manage" ? 0 : keptForManaging);
  const refused = censusDeferral(
    { appCalls: usage.app_calls, sellerChecks: usage.seller_checks, sinceScanSeconds: usage.since_scan },
    intent,
    limits,
  );
  const deferred = refused !== "app-daily" && usage.seller_checks >= allowed ? "seller-daily" : refused;
  const waits = mayWait && deferred === "seller-cooldown";
  if (deferred && !waits) {
    return {
      deferred,
      deferredAt: await nextCensusAt(db, bindingId, deferred, limits, {
        checksToExpire: usage.seller_checks - allowed + 1,
        callsToExpire: usage.app_calls + limits.callsPerCheck - limits.appCallsPerDay,
      }),
      managementAvailable: refused !== "app-daily" && usage.seller_checks < limits.sellerChecksPerDay,
    };
  }
  const reservationId = randomUUID();
  await db.query(
    `INSERT INTO channels_ebay_listing_census_reservations(reservation_id,binding_id,intent,calls)
   VALUES($1,$2,$3,$4)`,
    [reservationId, bindingId, intent, limits.callsPerCheck],
  );
  return { reservationId, waitSeconds: waits ? Math.ceil(limits.cooldownSeconds - usage.since_scan!) : 0 };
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
