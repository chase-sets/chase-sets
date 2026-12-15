import { randomUUID } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { compareLedger, ledgerDigest, type LedgerChunk, type LedgerRow, type Holding } from "../domain/ledger";

type Run = {
  run_id: string;
  source: string;
  as_of: Date;
  parts: number;
  expected: number;
  received: number;
  staged: number;
};
export class LedgerConflict extends Error {}
function reject(): never {
  throw new LedgerConflict("ledger-conflict");
}

// Called inside one transaction. The run row serializes chunk admission;
// a conflicting revision rolls back the attempt, its part and every new fact.
export async function stageLedger(db: PgQueryable, account: string, attempt: string, chunk: LedgerChunk) {
  const { run, records } = chunk;
  const digest = ledgerDigest(chunk);
  const saved = await db.query(
    `INSERT INTO inventory_switch_attempts AS a VALUES($1,$2,$3)
  ON CONFLICT(account_id,attempt) DO UPDATE SET digest=a.digest WHERE a.digest=$3 RETURNING attempt`,
    [account, attempt, digest],
  );
  if (!saved.rows.length) reject();
  const [state] = (
    await db.query<Run>(
      `INSERT INTO inventory_switch_runs AS r(account_id,run_id,source,as_of,parts,expected)
  VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(account_id,source,as_of)
  DO UPDATE SET touched_at=r.touched_at WHERE r.parts=$5 AND r.expected=$6 RETURNING *`,
      [account, randomUUID(), run.source, run.asOf, run.parts, run.records],
    )
  ).rows;
  if (!state) reject();
  const key = [account, state.run_id, run.part];
  const receipt = { run: state.run_id, part: run.part, accepted: records.length };
  if (state.received >= run.part) {
    const existing = await db.query(
      "SELECT 1 FROM inventory_switch_parts WHERE account_id=$1 AND run_id=$2 AND part=$3 AND digest=$4",
      [...key, digest],
    );
    if (!existing.rows.length) reject();
    return receipt;
  }
  const remaining = state.expected - state.staged - records.length;
  const partsLeft = state.parts - run.part;
  if (run.part !== state.received + 1 || remaining < partsLeft || remaining > partsLeft * 1000) reject();
  await db.query("INSERT INTO inventory_switch_parts VALUES($1,$2,$3,$4)", [...key, digest]);
  const facts = records.map((row) => ({ facts: row, digest: ledgerDigest(row) }));
  const inserted = await db.query(
    `WITH saved AS (
   INSERT INTO inventory_switch_revisions AS r(account_id,source,kind,record_id,revision,digest,facts)
   SELECT $1,$4,facts->>'kind',facts->>'id',(facts->>'revision')::integer,digest,facts
   FROM jsonb_to_recordset($5::jsonb) t(facts jsonb,digest text)
   ORDER BY facts->>'kind',facts->>'id'
   ON CONFLICT(account_id,source,kind,record_id,revision) DO UPDATE SET digest=r.digest
    WHERE r.digest=EXCLUDED.digest RETURNING kind,record_id,revision
  ) INSERT INTO inventory_switch_members(account_id,run_id,part,source,kind,record_id,revision)
  SELECT $1,$2,$3,$4,kind,record_id,revision FROM saved
  ON CONFLICT DO NOTHING RETURNING record_id`,
    [...key, run.source, JSON.stringify(facts)],
  );
  if (inserted.rows.length !== records.length) reject();
  await db.query(
    `UPDATE inventory_switch_runs SET received=$3,staged=staged+$4,touched_at=clock_timestamp()
 WHERE account_id=$1 AND run_id=$2`,
    [...key, records.length],
  );
  return receipt;
}

async function holdings(db: PgQueryable, account: string) {
  // An ambiguous seller SKU cannot establish identity. Preserve distinct items
  // (even at the same location) so ambiguity never silently picks the last one.
  return (
    await db.query<Holding>(
      `WITH mappings AS (
  SELECT *,count(*) OVER (PARTITION BY normalized_seller_sku) AS choices
  FROM inventory_import_account_sku_mappings WHERE account_id=$1
 ), targets AS (
  SELECT catalog_item_id,selected_options,array_agg(normalized_seller_sku ORDER BY normalized_seller_sku) AS skus
  FROM mappings WHERE choices=1 GROUP BY catalog_item_id,selected_options
 ), reserved AS (
  SELECT item_id,sum(quantity)::integer AS held FROM inventory_holds
  WHERE account_id=$1 AND status='active' GROUP BY item_id
 )
 SELECT i.item_id AS item,l.name AS location,i.total_quantity-coalesce(r.held,0) AS available,
  coalesce(t.skus,ARRAY[]::text[]) AS skus
 FROM inventory_items i
 JOIN inventory_storage_locations l ON l.account_id=i.account_id AND l.storage_location_id=i.storage_location_id
 LEFT JOIN reserved r ON r.item_id=i.item_id
 LEFT JOIN targets t ON t.catalog_item_id=i.catalog_catalog_item_id AND t.selected_options=i.selected_options
 AND NOT l.is_archived AND i.graded_card IS NULL
 WHERE i.account_id=$1 ORDER BY l.name,i.item_id`,
      [account],
    )
  ).rows;
}
export async function ledgerSummary(db: PgQueryable, account: string, id: string | null, offset: number) {
  await db.query("SET TRANSACTION READ ONLY");
  const [run] = (
    await db.query<Run>(
      `SELECT * FROM inventory_switch_runs
 WHERE account_id=$1 AND ($2::uuid IS NULL OR run_id=$2) ORDER BY touched_at DESC,run_id LIMIT 1`,
      [account, id],
    )
  ).rows;
  const otherWriter = { state: "unverified", quietSince: null, quietRequired: null };
  const base = { otherWriter, confirmedAt: null };
  if (!run) return id ? null : { ...base, status: "empty", activation: { allowed: false, blockers: ["no-records"] } };
  const progress = {
    ...base,
    run: run.run_id,
    source: run.source,
    asOf: run.as_of.toISOString(),
    parts: run.parts,
    received: run.received,
    expected: run.expected,
    staged: run.staged,
  };
  if (run.parts !== run.received || run.staged !== run.expected)
    return {
      ...progress,
      status: "partial",
      nextPart: run.received + 1,
      activation: { allowed: false, blockers: ["incomplete"] },
    };
  const rows = (
    await db.query<{ facts: LedgerRow }>(
      `SELECT r.facts FROM inventory_switch_members m JOIN inventory_switch_revisions r
 USING(account_id,source,kind,record_id,revision)
 WHERE m.account_id=$1 AND m.run_id=$2 ORDER BY m.kind,m.record_id`,
      [account, run.run_id],
    )
  ).rows;
  if (rows.length !== run.expected) throw new Error("ledger-count-mismatch");
  const stock = rows.filter((row) => row.facts.kind === "stock").map((row) => row.facts);
  const comparison = compareLedger(stock, await holdings(db, account), offset);
  const history = { receipts: 0, pending: 0, orders: 0, unknownCost: 0 };
  for (const { facts } of rows) {
    if (facts.kind === "receipt") history.receipts++;
    if (facts.kind === "pending") history.pending += facts.quantity;
    if (facts.kind === "order") history.orders++;
    if (facts.cost?.kind === "unknown") history.unknownCost++;
  }
  const blockers = ["writer-unverified"];
  if (!stock.length) blockers.push("no-baseline");
  if (comparison.differenceCount) blockers.push("stock-differences");
  return {
    ...progress,
    status: !stock.length ? "no-baseline" : comparison.differenceCount ? "review" : "matched",
    activation: { allowed: false, blockers },
    history,
    comparison,
  };
}
