import { randomUUID } from "node:crypto";
import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelEnvironment } from "../../connections/domain/contracts";
import type { StockChoice, StockList, StockRefusal, StockStatus } from "../domain/listing-stock";

/**
 * One run per connection: the last list of a seller's eBay slabs. One row per listing the seller confirmed says
 * what became of it, and stays when a new list replaces the run.
 */
export const ebayListingStockMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261229_channels_ebay_listing_stock",
    description: "Let a seller add the graded cards in their eBay listings to inventory, one item each.",
    statements: [
      `CREATE TABLE IF NOT EXISTS channels_ebay_stock_runs (
  connection_id text PRIMARY KEY, account_id text NOT NULL,
  stage text NOT NULL CHECK (stage IN ('reading','ready','failed')),
  reason text, list jsonb, checkpoint text, census_reservation uuid,
  asked_at timestamptz NOT NULL DEFAULT now(), read_at timestamptz,
  due_at timestamptz, lease_id uuid, attempts integer NOT NULL DEFAULT 0,
  CHECK ((due_at IS NOT NULL) = (stage = 'reading')),
  CHECK (stage <> 'ready' OR (list IS NOT NULL AND read_at IS NOT NULL))
)`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_stock_runs_due_idx
  ON channels_ebay_stock_runs(due_at) WHERE due_at IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS channels_ebay_listing_stock (
  connection_id text NOT NULL, listing_id text NOT NULL, account_id text NOT NULL,
  listing jsonb NOT NULL, catalog_item_id text NOT NULL, grade_id text NOT NULL, storage_location_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('waiting','added','refused')),
  reason text, item_id text, draft_id text,
  asked_at timestamptz NOT NULL DEFAULT now(), position integer NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, listing_id),
  CHECK ((status = 'refused') = (reason IS NOT NULL)),
  CHECK ((status = 'added') = (item_id IS NOT NULL AND draft_id IS NOT NULL))
)`,
    ],
  },
];

type Target = Readonly<{ connectionId: string; accountId: string }>;
export type StockStage = "reading" | "ready" | "failed";
export type StockRun = Readonly<{
  stage: StockStage;
  reason: string | null;
  list: StockList | null;
  readAt: Date | null;
  /** Seconds since eBay was asked for the listings. */
  readFor: number | null;
}>;

export async function readStockRun(db: PgQueryable, target: Target): Promise<StockRun | null> {
  const { rows } = await db.query<StockRun>(
    `SELECT stage,reason,list,read_at AS "readAt",extract(epoch FROM now()-read_at)::float8 AS "readFor"
     FROM channels_ebay_stock_runs WHERE connection_id=$1 AND account_id=$2`,
    [target.connectionId, target.accountId],
  );
  return rows[0] ?? null;
}

/** Starts a new list, unless one is being read. What was confirmed from the old one and never added is dropped. */
export async function requestStockList(db: PgQueryable, target: Target) {
  const { rows } = await db.query(
    `INSERT INTO channels_ebay_stock_runs AS run(connection_id,account_id,stage,due_at) VALUES ($1,$2,'reading',now())
     ON CONFLICT(connection_id) DO UPDATE SET account_id=$2,stage='reading',due_at=now(),asked_at=now(),reason=NULL,
       list=NULL,checkpoint=NULL,census_reservation=NULL,read_at=NULL,lease_id=NULL,attempts=0
     WHERE run.stage<>'reading' RETURNING connection_id`,
    [target.connectionId, target.accountId],
  );
  if (rows.length)
    await db.query("DELETE FROM channels_ebay_listing_stock WHERE connection_id=$1 AND status='waiting'", [
      target.connectionId,
    ]);
}

export type StockRunClaim = Target &
  Readonly<{
    lease: string;
    attempts: number;
    checkpoint: string | null;
    reservation: string | null;
    /** Seconds since the seller asked. */
    askedFor: number;
  }>;

/** Takes the list that waits longest. A worker that dies gives it back when the lease ends. */
export async function claimStockRun(
  db: PgQueryable,
  environment: ChannelEnvironment,
  leaseSeconds: number,
): Promise<StockRunClaim | null> {
  const { rows } = await db.query<StockRunClaim>(
    `WITH next AS (SELECT run.connection_id FROM channels_ebay_stock_runs run
       JOIN channels_connection_facts connection ON connection.connection_id=run.connection_id
         AND connection.environment=$2 AND connection.status='active'
       WHERE run.due_at<=now() ORDER BY run.due_at,run.connection_id LIMIT 1 FOR UPDATE OF run SKIP LOCKED)
     UPDATE channels_ebay_stock_runs run SET lease_id=$1,attempts=run.attempts+1,due_at=now()+make_interval(secs=>$3)
     FROM next WHERE run.connection_id=next.connection_id
     RETURNING run.connection_id AS "connectionId",run.account_id AS "accountId",run.lease_id AS lease,run.attempts,
       run.checkpoint,run.census_reservation AS reservation,extract(epoch FROM now()-run.asked_at)::float8 AS "askedFor"`,
    [randomUUID(), environment, leaseSeconds],
  );
  return rows[0] ?? null;
}

/** Another worker took the list, or the connection ended, so nothing more may happen in its name. */
export class StockLeaseLost extends Error {}

type Held = Readonly<{ connectionId: string; lease: string }>;
async function change(db: PgQueryable, claim: Held, assignments: string, values: readonly unknown[] = []) {
  const { rows } = await db.query(
    `UPDATE channels_ebay_stock_runs SET ${assignments}
     WHERE connection_id=$1 AND lease_id=$2 AND due_at>clock_timestamp() RETURNING connection_id`,
    [claim.connectionId, claim.lease, ...values],
  );
  if (!rows.length) throw new StockLeaseLost("The stock list is no longer held.");
}

export const startStockReading = (db: PgQueryable, claim: Held, reservation: string) =>
  change(db, claim, "census_reservation=$3,checkpoint=NULL,read_at=clock_timestamp()", [reservation]);

/** Keeps what was read so far, and the lease while reading goes on. */
export const saveStockProgress = (db: PgQueryable, claim: Held, checkpoint: string, leaseSeconds: number) =>
  change(db, claim, "checkpoint=$3,attempts=1,due_at=clock_timestamp()+make_interval(secs=>$4)", [
    checkpoint,
    leaseSeconds,
  ]);

const over = "due_at=NULL,lease_id=NULL,checkpoint=NULL,census_reservation=NULL";
export const finishStockList = (db: PgQueryable, claim: Held, list: StockList) =>
  change(db, claim, "stage='ready',list=$3," + over, [JSON.stringify(list)]);
export const failStockRun = (db: PgQueryable, claim: Held, reason: string) =>
  change(db, claim, "stage='failed',reason=$3," + over, [reason]);
export const postponeStockRun = (db: PgQueryable, claim: Held, seconds: number) =>
  change(db, claim, "lease_id=NULL,due_at=now()+make_interval(secs=>$3)", [seconds]);

export type StockRow = Readonly<{
  listingId: string;
  listing: StockChoice;
  catalogItemId: string;
  gradeId: string;
  storageLocationId: string;
  status: StockStatus;
  reason: StockRefusal | null;
  itemId: string | null;
  /** See `stockDraftSql`. */
  draftId: string | null;
  /** When the seller confirmed it. */
  askedAt: Date;
}>;

/**
 * The listing here of an added card: the only open one of its inventory item, whoever made it, or else the draft the
 * card was given. Marketplace makes that draft later and may not make it, and then a seller can list the item themselves.
 */
export const stockDraftSql = `CASE WHEN stock.status='added' THEN coalesce((SELECT max(here.listing_id)
  FROM channels_listing_publication_facts here WHERE here.inventory_item_id=stock.item_id
    AND here.account_id=stock.account_id AND here.listing_status<>'withdrawn' HAVING count(*)=1),stock.draft_id) END`;

/** The listings confirmed last come first, in the order the seller saw them. */
export async function readStockRows(db: PgQueryable, target: Target): Promise<readonly StockRow[]> {
  const { rows } = await db.query<StockRow>(
    `SELECT listing_id AS "listingId",listing,catalog_item_id AS "catalogItemId",grade_id AS "gradeId",
       storage_location_id AS "storageLocationId",status,reason,item_id AS "itemId",
       ${stockDraftSql} AS "draftId",asked_at AS "askedAt"
     FROM channels_ebay_listing_stock stock WHERE connection_id=$1 AND account_id=$2
     ORDER BY asked_at DESC,position,listing_id`,
    [target.connectionId, target.accountId],
  );
  return rows;
}

/** Keeps exactly what the seller confirmed before anything is added, so a request that stops can go on from there. */
export async function saveStockPicks(
  db: PgQueryable,
  target: Target,
  storageLocationId: string,
  picks: readonly Readonly<{ listing: StockChoice; catalogItemId: string; gradeId: string }>[],
) {
  await db.query(
    `INSERT INTO channels_ebay_listing_stock AS known(connection_id,listing_id,account_id,listing,catalog_item_id,grade_id,
       storage_location_id,status,position)
     SELECT $1,pick.listing->>'listingId',$2,pick.listing,pick."catalogItemId",pick."gradeId",$3,'waiting',pick.position
       FROM jsonb_to_recordset($4::jsonb) AS pick(listing jsonb,"catalogItemId" text,"gradeId" text,position integer)
     ON CONFLICT(connection_id,listing_id) DO UPDATE SET account_id=$2,listing=EXCLUDED.listing,
       catalog_item_id=EXCLUDED.catalog_item_id,grade_id=EXCLUDED.grade_id,storage_location_id=$3,status='waiting',
       reason=NULL,asked_at=now(),position=EXCLUDED.position,updated_at=now()
     WHERE known.status<>'added'`,
    [
      target.connectionId,
      target.accountId,
      storageLocationId,
      JSON.stringify(picks.map((pick, position) => ({ ...pick, position }))),
    ],
  );
}

export async function settleStockRow(
  db: PgQueryable,
  target: Target,
  listingId: string,
  result:
    | Readonly<{ itemId: string; draftId: string }>
    /** With the item that is sold out, when that is the reason. */
    | Readonly<{ reason: StockRefusal; itemId: string | null }>,
) {
  const added = "draftId" in result;
  await db.query(
    `UPDATE channels_ebay_listing_stock SET status=$4,reason=$5,item_id=$6,draft_id=$7,updated_at=now()
     WHERE connection_id=$1 AND account_id=$2 AND listing_id=$3 AND status<>'added'`,
    [
      target.connectionId,
      target.accountId,
      listingId,
      added ? "added" : "refused",
      added ? null : result.reason,
      result.itemId,
      added ? result.draftId : null,
    ],
  );
}

/** What became of a confirmed listing is kept this long after the seller confirmed it. */
export const oldStockSql = "stock.asked_at<now()-interval '90 days'";

/** Removes what belongs to a connection that has ended, and old results. */
export async function forgetStock(db: PgQueryable) {
  await db.query(
    `DELETE FROM channels_ebay_stock_runs run WHERE NOT EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
     WHERE binding.current_connection_id=run.connection_id)`,
  );
  await db.query(
    `DELETE FROM channels_ebay_listing_stock stock WHERE ${oldStockSql}
     OR NOT EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
       WHERE binding.current_connection_id=stock.connection_id)`,
  );
}
