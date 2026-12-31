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
  const deferred = censusDeferral(
    { appCalls: usage.app_calls, sellerChecks: usage.seller_checks, sinceScanSeconds: usage.since_scan },
    intent,
    limits,
  );
  // Keep the last seller check for the action that makes matched listings managed. A
  // scan, review or one-way move may use at most all but that final slot; management
  // still gets the full daily allowance. The application-wide limit remains absolute.
  const keepManagementSlot = intent !== "manage" && usage.seller_checks >= Math.max(0, limits.sellerChecksPerDay - 1);
  const limited = deferred ?? (keepManagementSlot ? "seller-daily" : null);
  const waits = mayWait && deferred === "seller-cooldown";
  if (limited && !waits) {
    const window = limits.windowSeconds;
    const query =
      limited === "seller-cooldown"
        ? `SELECT max(reserved_at)+make_interval(secs=>$2) AS retry_at
         FROM channels_ebay_listing_census_reservations
         WHERE binding_id=$1 AND intent='scan' AND reserved_at>now()-make_interval(secs=>$2)`
        : limited === "seller-daily"
          ? `SELECT min(reserved_at)+make_interval(secs=>$2) AS retry_at
           FROM channels_ebay_listing_census_reservations
           WHERE binding_id=$1 AND reserved_at>now()-make_interval(secs=>$2)`
          : `SELECT min(reserved_at)+make_interval(secs=>$1) AS retry_at
           FROM channels_ebay_listing_census_reservations
           WHERE reserved_at>now()-make_interval(secs=>$1)`;
    const values = limited === "app-daily" ? [window] : [bindingId, window];
    const retry = await db.query<{ retry_at: Date | null }>(query, values);
    return {
      deferred: limited,
      deferredAt: retry.rows[0]?.retry_at?.toISOString(),
      managementAvailable: limited === "seller-daily" && keepManagementSlot,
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
