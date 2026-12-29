import { randomUUID } from "node:crypto";
import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelEnvironment } from "../../connections/domain/contracts";
import {
  failedLookDelays,
  readBackDelays,
  type LabelChoice,
  type LabelList,
  type LabelStatus,
} from "../domain/listing-labels";

/**
 * One run per connection: the list the seller is shown, what they confirmed and the file eBay got. One row per
 * listing says what became of its label, and stays when a new list replaces the run.
 */
export const ebayListingLabelMigrations: readonly BcSchemaMigration[] = [
  {
    migrationId: "20261228_channels_ebay_listing_labels",
    description: "Give a seller's existing eBay listings the custom labels they confirm, once each.",
    statements: [
      `CREATE TABLE IF NOT EXISTS channels_ebay_label_runs (
  connection_id text PRIMARY KEY, account_id text NOT NULL,
  stage text NOT NULL CHECK (stage IN ('reading','ready','confirmed','sent','done','failed')),
  reason text, list jsonb, chosen jsonb, checkpoint text, census_reservation uuid,
  asked_at timestamptz NOT NULL DEFAULT now(), read_at timestamptz, confirmed_at timestamptz, confirmed_by text,
  task_id text, task_created_at timestamptz, upload_at timestamptz,
  checked_at timestamptz,
  due_at timestamptz, lease_id uuid, attempts integer NOT NULL DEFAULT 0,
  CHECK ((due_at IS NOT NULL) = (stage IN ('reading','confirmed','sent'))),
  CHECK (stage <> 'sent' OR (task_id IS NOT NULL AND upload_at IS NOT NULL))
)`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_label_runs_due_idx
  ON channels_ebay_label_runs(due_at) WHERE due_at IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS channels_ebay_listing_labels (
  connection_id text NOT NULL, listing_id text NOT NULL, account_id text NOT NULL,
  title text, item_id text NOT NULL, label text NOT NULL,
  status text NOT NULL CHECK (status IN
    ('sending','accepted','unknown','set','refused','changed','not-sent','not-set','replaced','ended')),
  message text, looks integer NOT NULL DEFAULT 0, failed_looks integer NOT NULL DEFAULT 0, look_at timestamptz,
  asked_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, listing_id),
  CHECK (look_at IS NULL OR status IN ('accepted','unknown'))
)`,
      `CREATE INDEX IF NOT EXISTS channels_ebay_listing_labels_look_idx
  ON channels_ebay_listing_labels(look_at) WHERE look_at IS NOT NULL`,
    ],
  },
];

type Target = Readonly<{ connectionId: string; accountId: string }>;
export type LabelStage = "reading" | "ready" | "confirmed" | "sent" | "done" | "failed";
export type LabelRun = Readonly<{
  stage: LabelStage;
  reason: string | null;
  list: LabelList | null;
  chosen: readonly string[] | null;
  readAt: Date | null;
}>;
export type LabelRow = Readonly<{
  listingId: string;
  title: string | null;
  label: string;
  status: LabelStatus;
  message: string | null;
}>;

export async function readLabelRun(db: PgQueryable, target: Target): Promise<LabelRun | null> {
  const { rows } = await db.query<LabelRun>(
    `SELECT stage,reason,list,chosen,read_at AS "readAt" FROM channels_ebay_label_runs
     WHERE connection_id=$1 AND account_id=$2`,
    [target.connectionId, target.accountId],
  );
  return rows[0] ?? null;
}

/** The listings asked for last come first. */
export async function readLabelRows(db: PgQueryable, target: Target, limit: number) {
  const { rows } = await db.query<LabelRow>(
    `SELECT listing_id AS "listingId",title,label,status,message FROM channels_ebay_listing_labels
     WHERE connection_id=$1 AND account_id=$2 ORDER BY asked_at DESC,title,listing_id LIMIT $3`,
    [target.connectionId, target.accountId, limit],
  );
  return rows;
}

export async function countLabelRows(db: PgQueryable, target: Target) {
  const { rows } = await db.query<{ status: LabelStatus; count: number }>(
    `SELECT status,count(*)::integer AS count FROM channels_ebay_listing_labels
     WHERE connection_id=$1 AND account_id=$2 GROUP BY status ORDER BY status`,
    [target.connectionId, target.accountId],
  );
  return rows;
}

/** Starts a new list, unless one is being read or a confirmed one is on its way to eBay. */
export async function requestLabelList(db: PgQueryable, target: Target) {
  await db.query(
    `INSERT INTO channels_ebay_label_runs AS run(connection_id,account_id,stage,due_at) VALUES ($1,$2,'reading',now())
     ON CONFLICT(connection_id) DO UPDATE SET account_id=$2,stage='reading',due_at=now(),asked_at=now(),reason=NULL,
       list=NULL,chosen=NULL,checkpoint=NULL,census_reservation=NULL,read_at=NULL,confirmed_at=NULL,confirmed_by=NULL,
       task_id=NULL,task_created_at=NULL,upload_at=NULL,checked_at=NULL,lease_id=NULL,attempts=0
     WHERE run.stage IN ('ready','done','failed')`,
    [target.connectionId, target.accountId],
  );
}

/** Confirms listings of exactly the list the seller was shown. False when that list is gone. */
export async function confirmLabels(
  db: PgQueryable,
  target: Target,
  confirmed: Readonly<{ proof: string; listings: readonly string[]; userId: string }>,
): Promise<boolean> {
  const { rows } = await db.query(
    `UPDATE channels_ebay_label_runs SET stage='confirmed',chosen=$4::jsonb,confirmed_at=now(),confirmed_by=$5,
       due_at=now(),attempts=0,lease_id=NULL
     WHERE connection_id=$1 AND account_id=$2 AND stage='ready' AND list->>'proof'=$3
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text($4::jsonb) AS wanted(key)
         WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(list->'choices') choice WHERE choice->>'key'=wanted.key))
     RETURNING connection_id`,
    [target.connectionId, target.accountId, confirmed.proof, JSON.stringify(confirmed.listings), confirmed.userId],
  );
  return rows.length === 1;
}

export type LabelRunClaim = Target &
  Readonly<{
    lease: string;
    stage: "reading" | "confirmed" | "sent";
    attempts: number;
    checkpoint: string | null;
    reservation: string | null;
    /** The confirmed listings; empty while a list is being read. */
    choices: readonly LabelChoice[];
    taskId: string | null;
    /**
     * Seconds since the seller asked for the list, confirmed it, their listings were read again in full, the task was
     * made and the upload started.
     */
    askedFor: number;
    confirmedFor: number | null;
    checkedFor: number | null;
    taskFor: number | null;
    uploadedFor: number | null;
  }>;

/** Takes the run that waits longest. A worker that dies gives it back when the lease ends. */
export async function claimLabelRun(
  db: PgQueryable,
  environment: ChannelEnvironment,
  stages: readonly LabelRunClaim["stage"][],
  leaseSeconds: number,
): Promise<LabelRunClaim | null> {
  const { rows } = await db.query<LabelRunClaim>(
    `WITH next AS (SELECT run.connection_id FROM channels_ebay_label_runs run
       JOIN channels_connection_facts connection ON connection.connection_id=run.connection_id
         AND connection.environment=$2 AND connection.status='active'
       WHERE run.due_at<=now() AND run.stage=ANY($3::text[])
       ORDER BY run.due_at,run.connection_id LIMIT 1 FOR UPDATE OF run SKIP LOCKED)
     UPDATE channels_ebay_label_runs run SET lease_id=$1,attempts=run.attempts+1,due_at=now()+make_interval(secs=>$4)
     FROM next WHERE run.connection_id=next.connection_id
     RETURNING run.connection_id AS "connectionId",run.account_id AS "accountId",run.lease_id AS lease,run.stage,
       run.attempts,run.checkpoint,run.census_reservation AS reservation,run.task_id AS "taskId",
       coalesce((SELECT jsonb_agg(choice ORDER BY position) FROM jsonb_array_elements(run.list->'choices')
         WITH ORDINALITY AS listed(choice,position) WHERE run.chosen ? (choice->>'key')),'[]'::jsonb) AS choices,
       extract(epoch FROM now()-run.asked_at)::float8 AS "askedFor",
       extract(epoch FROM now()-run.confirmed_at)::float8 AS "confirmedFor",
       extract(epoch FROM now()-run.checked_at)::float8 AS "checkedFor",
       extract(epoch FROM now()-run.task_created_at)::float8 AS "taskFor",
       extract(epoch FROM now()-run.upload_at)::float8 AS "uploadedFor"`,
    [randomUUID(), environment, stages, leaseSeconds],
  );
  return rows[0] ?? null;
}

/** Another worker took the run, or the connection ended, so nothing more may happen in its name. */
export class LabelLeaseLost extends Error {}

type Held = Readonly<{ connectionId: string; lease: string }>;
async function change(db: PgQueryable, claim: Held, assignments: string, values: readonly unknown[] = []) {
  const { rows } = await db.query(
    `UPDATE channels_ebay_label_runs SET ${assignments}
     WHERE connection_id=$1 AND lease_id=$2 AND due_at>clock_timestamp() RETURNING connection_id`,
    [claim.connectionId, claim.lease, ...values],
  );
  if (!rows.length) throw new LabelLeaseLost("The label run is no longer held.");
}

/** Starts reading eBay from the beginning. */
export const startLabelReading = (db: PgQueryable, claim: Held, reservation: string) =>
  change(db, claim, "census_reservation=$3,checkpoint=NULL,checked_at=NULL", [reservation]);

/** Keeps what was read so far, and the lease while reading goes on. Getting further starts the count of tries again. */
export const saveLabelProgress = (
  db: PgQueryable,
  claim: Held,
  progress: Readonly<{ checkpoint: string; further: boolean }>,
  leaseSeconds: number,
) =>
  change(
    db,
    claim,
    "checkpoint=$3,attempts=CASE WHEN $4 THEN 1 ELSE attempts END,due_at=clock_timestamp()+make_interval(secs=>$5)",
    [progress.checkpoint, progress.further, leaseSeconds],
  );

/** Leaves only these listings to send, and keeps what was read for a next try that comes soon. */
export const endLabelCheck = (db: PgQueryable, claim: Held, choices: readonly LabelChoice[]) =>
  change(db, claim, "chosen=$3::jsonb,census_reservation=NULL,checked_at=coalesce(checked_at,now())", [
    JSON.stringify(choices.map(({ key }) => key)),
  ]);

export const finishLabelList = (db: PgQueryable, claim: Held, list: LabelList) =>
  change(
    db,
    claim,
    "stage='ready',list=$3,read_at=now(),due_at=NULL,lease_id=NULL,checkpoint=NULL,census_reservation=NULL",
    [JSON.stringify(list)],
  );

export const failLabelRun = (db: PgQueryable, claim: Held, reason: string) =>
  change(db, claim, "stage='failed',reason=$3,due_at=NULL,lease_id=NULL,checkpoint=NULL,census_reservation=NULL", [
    reason,
  ]);

/** Gives the run back for a later try, without counting this one when it never started. */
export const postponeLabelRun = (db: PgQueryable, claim: Held, seconds: number, uncounted = false) =>
  change(
    db,
    claim,
    "lease_id=NULL,due_at=now()+make_interval(secs=>$3),attempts=attempts-CASE WHEN $4 THEN 1 ELSE 0 END",
    [seconds, uncounted],
  );

export const saveLabelTask = (db: PgQueryable, claim: Held, taskId: string) =>
  change(db, claim, "task_id=$3,task_created_at=now()", [taskId]);

/**
 * Commits that these labels may now be on their way, before eBay is asked. From here on the same file is never
 * uploaded again, whatever becomes of the answer. False, with nothing changed, when the seller confirmed too long ago.
 */
export async function startLabelUpload(
  db: PgQueryable,
  claim: Target & Held,
  choices: readonly LabelChoice[],
  seconds: Readonly<{ confirmation: number; lease: number }>,
): Promise<boolean> {
  const { rows } = await db.query<{ late: boolean }>(
    `SELECT confirmed_at<clock_timestamp()-make_interval(secs=>$3) AS late FROM channels_ebay_label_runs
     WHERE connection_id=$1 AND lease_id=$2 FOR UPDATE`,
    [claim.connectionId, claim.lease, seconds.confirmation],
  );
  if (rows[0]?.late) return false;
  await change(
    db,
    claim,
    "stage='sent',upload_at=clock_timestamp(),attempts=0,checkpoint=NULL,checked_at=NULL," +
      "due_at=clock_timestamp()+make_interval(secs=>$3)",
    [seconds.lease],
  );
  await writeLabels(db, claim, choices, "sending");
  return true;
}

/** Records confirmed listings and whether their labels are on their way. */
export async function writeLabels(
  db: PgQueryable,
  target: Target,
  choices: readonly LabelChoice[],
  status: Extract<LabelStatus, "sending" | "changed" | "not-sent">,
) {
  await db.query(
    `INSERT INTO channels_ebay_listing_labels AS known(connection_id,listing_id,account_id,title,item_id,label,status)
     SELECT $1,choice."listingId",$2,choice.title,choice."itemId",choice.label,$4
       FROM jsonb_to_recordset($3::jsonb) AS choice("listingId" text,title text,"itemId" text,label text)
     ON CONFLICT(connection_id,listing_id) DO UPDATE SET account_id=$2,title=EXCLUDED.title,item_id=EXCLUDED.item_id,
       label=EXCLUDED.label,status=EXCLUDED.status,message=NULL,looks=0,failed_looks=0,look_at=NULL,asked_at=now(),
       updated_at=now()
     WHERE known.status NOT IN ('sending','accepted','unknown')`,
    [target.connectionId, target.accountId, JSON.stringify(choices), status],
  );
}

export type LabelResult = Readonly<{ listingId: string; status: LabelStatus; message: string | null }>;

/** Ends the run. A label on its way gets eBay's answer, or the status given for all eBay has no answer for. */
export async function finishLabelRun(
  db: PgQueryable,
  claim: Held,
  answers: readonly LabelResult[],
  otherwise: Extract<LabelStatus, "unknown" | "not-sent">,
) {
  await change(db, claim, "stage='done',due_at=NULL,lease_id=NULL,checkpoint=NULL,census_reservation=NULL");
  await db.query(
    `UPDATE channels_ebay_listing_labels sent SET status=result.status,message=result.message,updated_at=now(),
       look_at=CASE WHEN result.status IN ('accepted','unknown') THEN now()+make_interval(secs=>$4) END
     FROM (SELECT label.listing_id,coalesce(answer.status,$3) AS status,answer.message
       FROM channels_ebay_listing_labels label
       LEFT JOIN jsonb_to_recordset($2::jsonb) AS answer("listingId" text,status text,message text)
         ON answer."listingId"=label.listing_id
       WHERE label.connection_id=$1 AND label.status='sending') AS result
     WHERE sent.connection_id=$1 AND sent.listing_id=result.listing_id AND sent.status='sending'`,
    [claim.connectionId, JSON.stringify(answers), otherwise, readBackDelays[0]],
  );
}

export type OpenLabel = Readonly<{ listingId: string; label: string; looks: number }>;

/** Labels eBay has, or may have, that no listing has shown yet. */
export async function readOpenLabels(db: PgQueryable, connectionId: string) {
  const { rows } = await db.query<OpenLabel>(
    `SELECT listing_id AS "listingId",label,looks FROM channels_ebay_listing_labels
     WHERE connection_id=$1 AND status IN ('accepted','unknown') ORDER BY listing_id`,
    [connectionId],
  );
  return rows;
}

/**
 * Takes one connection's labels that are due for a look at the listing. Until the look is counted it stands as one
 * that did not work, and comes round again after a wait that grows each time.
 */
export async function claimLabelLook(
  db: PgQueryable,
  environment: ChannelEnvironment,
): Promise<(Target & Readonly<{ listingIds: readonly string[] }>) | null> {
  const { rows } = await db.query<Target & { listingIds: string[] }>(
    `WITH next AS (SELECT label.connection_id FROM channels_ebay_listing_labels label
       JOIN channels_connection_facts connection ON connection.connection_id=label.connection_id
         AND connection.environment=$1 AND connection.status='active'
       WHERE label.look_at<=now() ORDER BY label.look_at,label.connection_id LIMIT 1),
     taken AS (UPDATE channels_ebay_listing_labels label SET failed_looks=label.failed_looks+1,
         look_at=now()+make_interval(
           secs=>($2::integer[])[least(label.failed_looks+1,cardinality($2::integer[]))])
       FROM next WHERE label.connection_id=next.connection_id AND label.look_at<=now()
       RETURNING label.connection_id,label.account_id,label.listing_id)
     SELECT connection_id AS "connectionId",account_id AS "accountId",array_agg(listing_id) AS "listingIds"
     FROM taken GROUP BY connection_id,account_id`,
    [environment, failedLookDelays],
  );
  return rows[0] ?? null;
}

/** After a look that did not work, the connection's other labels wait at least as long, so they share the next one. */
export async function delayLabelLooks(db: PgQueryable, connectionId: string, listingIds: readonly string[]) {
  await db.query(
    `UPDATE channels_ebay_listing_labels label SET look_at=greatest(label.look_at,failed.look_at),
       failed_looks=greatest(label.failed_looks,failed.looks)
     FROM (SELECT max(look_at) AS look_at,max(failed_looks) AS looks FROM channels_ebay_listing_labels
       WHERE connection_id=$1 AND listing_id=ANY($2::text[]) AND look_at IS NOT NULL) AS failed
     WHERE label.connection_id=$1 AND label.look_at IS NOT NULL AND failed.look_at IS NOT NULL`,
    [connectionId, listingIds],
  );
}

/** Counts a look that read the seller's listings, and plans the one after it. */
export async function countLabelLook(db: PgQueryable, connectionId: string, listingIds: readonly string[]) {
  await db.query(
    `UPDATE channels_ebay_listing_labels SET looks=looks+1,failed_looks=0,
       look_at=now()+make_interval(secs=>($3::integer[])[least(looks+2,cardinality($3::integer[]))])
     WHERE connection_id=$1 AND listing_id=ANY($2::text[]) AND status IN ('accepted','unknown')`,
    [connectionId, listingIds, readBackDelays],
  );
}

export async function settleLabels(
  db: PgQueryable,
  connectionId: string,
  settled: readonly Readonly<{ listingId: string; status: LabelStatus }>[],
) {
  if (!settled.length) return;
  await db.query(
    `UPDATE channels_ebay_listing_labels label SET status=result.status,look_at=NULL,updated_at=now()
     FROM jsonb_to_recordset($2::jsonb) AS result("listingId" text,status text)
     WHERE label.connection_id=$1 AND label.listing_id=result."listingId" AND label.status IN ('accepted','unknown')`,
    [connectionId, JSON.stringify(settled)],
  );
}

/** What became of a label is an old result from then on. */
export const oldLabelSql = "label.asked_at<now()-interval '90 days'";

/** Removes what belongs to a connection that has ended, and old results. */
export async function forgetLabels(db: PgQueryable) {
  await db.query(
    `DELETE FROM channels_ebay_label_runs run WHERE NOT EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
     WHERE binding.current_connection_id=run.connection_id)`,
  );
  await db.query(
    `DELETE FROM channels_ebay_listing_labels label WHERE ${oldLabelSql}
     OR NOT EXISTS (SELECT 1 FROM channels_ebay_seller_bindings binding
       WHERE binding.current_connection_id=label.connection_id)`,
  );
}

/** The private SKUs the listing check keeps, which show whether a linked offer is really gone. */
export async function readKnownSkus(db: PgQueryable, bindingId: string): Promise<Record<string, string>> {
  const { rows } = await db.query<{ skus: Record<string, string> }>(
    "SELECT skus FROM channels_ebay_listing_checks WHERE binding_id=$1",
    [bindingId],
  );
  return rows[0]?.skus ?? {};
}
