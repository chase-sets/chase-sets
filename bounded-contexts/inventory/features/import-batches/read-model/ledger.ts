import { randomUUID } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  compareLedger,
  ledgerDigest,
  tcgplayerFilePrefix,
  type LedgerChunk,
  type LedgerRow,
  type Holding,
} from "../domain/ledger";

type Run = {
  run_id: string;
  source: string;
  as_of: Date;
  parts: number;
  expected: number;
  received: number;
  staged: number;
};
export class LedgerConflict extends Error {
  constructor(
    readonly reason: string,
    readonly part?: number,
    readonly records?: string[],
  ) {
    super("ledger-conflict");
  }
}
function reject(reason = "part-conflict", part?: number, records?: string[]): never {
  throw new LedgerConflict(reason, part, records);
}

/**
 * The stored revision of member `m`, looked up by its whole key. As a plain join PostgreSQL chooses how to match the
 * two tables, and right after a large file it still expects the few records it last counted: it then compares every
 * member with every revision. OFFSET 0 keeps this lookup from being turned back into that join.
 */
export const memberRevision = `CROSS JOIN LATERAL (
   SELECT digest,facts FROM inventory_switch_revisions
   WHERE account_id=m.account_id AND source=m.source AND kind=m.kind AND record_id=m.record_id AND revision=m.revision
   OFFSET 0) r`;

// The existing import maintenance pass bounds expired exports, then removes
// unused payloads. Never prune the seller's latest completed comparison.
export async function pruneLedgers(db: PgQueryable, completedBefore: Date, abandonedBefore: Date) {
  let deleted = 0;
  const deadline = performance.now() + 1000;
  for (;;) {
    const expired = await db.query(
      `WITH expired AS (
    SELECT account_id,run_id FROM inventory_switch_runs r WHERE
      (r.received<r.parts AND r.touched_at<$2) OR
      (r.received=r.parts AND r.touched_at<$1 AND EXISTS (
        SELECT 1 FROM inventory_switch_runs newer WHERE newer.account_id=r.account_id
        AND newer.received=newer.parts AND (newer.touched_at,newer.run_id)>(r.touched_at,r.run_id)))
    ORDER BY touched_at LIMIT 8 FOR UPDATE SKIP LOCKED
  ) DELETE FROM inventory_switch_runs USING expired
    WHERE inventory_switch_runs.account_id=expired.account_id AND inventory_switch_runs.run_id=expired.run_id`,
      [completedBefore, abandonedBefore],
    );
    const orphan = await db.query(`WITH orphan AS (
    SELECT account_id,source,kind,record_id,revision FROM inventory_switch_revisions r
    WHERE NOT EXISTS (SELECT 1 FROM inventory_switch_members m
      WHERE (m.account_id,m.source,m.kind,m.record_id,m.revision)=(r.account_id,r.source,r.kind,r.record_id,r.revision))
    LIMIT 5000 FOR UPDATE SKIP LOCKED
  ) DELETE FROM inventory_switch_revisions r USING orphan o
  WHERE (r.account_id,r.source,r.kind,r.record_id,r.revision)=(o.account_id,o.source,o.kind,o.record_id,o.revision)`);
    deleted += (expired.rowCount ?? 0) + (orphan.rowCount ?? 0);
    if (((expired.rowCount ?? 0) < 8 && (orphan.rowCount ?? 0) < 5000) || performance.now() >= deadline) return deleted;
  }
}

// Called inside one transaction. The run row serializes chunk admission;
// a conflicting revision rolls back the attempt, its part and every new fact.
export async function stageLedger(db: PgQueryable, account: string, attempt: string, chunk: LedgerChunk) {
  const { run, records } = chunk;
  const digest = ledgerDigest(chunk);
  // Serialize admission only for this account; the lock dies with the transaction.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["inventory-switch/" + account]);
  const [state] = (
    await db.query<Run>(
      `INSERT INTO inventory_switch_runs AS r(account_id,run_id,source,as_of,parts,expected)
  VALUES($1,$2,$3,coalesce($4::timestamptz,(SELECT as_of FROM inventory_switch_runs WHERE account_id=$1 AND source=$3 LIMIT 1),clock_timestamp()),$5,$6) ON CONFLICT(account_id,source,as_of)
  DO UPDATE SET touched_at=clock_timestamp() WHERE r.parts=$5 AND r.expected=$6 RETURNING *`,
      [account, randomUUID(), run.source, run.asOf, run.parts, run.records],
    )
  ).rows;
  if (!state) reject("export-conflict");
  if (state.received === 0) {
    const { rows } = await db.query<{ run_id: string; finished: boolean }>(
      "SELECT run_id,received=parts AS finished FROM inventory_switch_runs WHERE account_id=$1 ORDER BY touched_at DESC,run_id DESC FOR UPDATE",
      [account],
    );
    if (rows.length > 8) {
      // A failed admission rolls this eviction back. Preserve the current
      // completed comparison unless the admitted file will replace it.
      const completed = rows.filter((r) => r.finished);
      const oldest = completed.at(-1);
      if (!oldest || (completed.length === 1 && state.parts !== 1)) reject("run-limit");
      await db.query("DELETE FROM inventory_switch_runs WHERE account_id=$1 AND run_id=$2", [account, oldest.run_id]);
    }
  }
  if (run.part > state.received + 1) reject("out-of-order", state.received + 1);
  const facts = records.map((row) => ({ facts: row, digest: ledgerDigest(row) }));
  const changed = await db.query<{ record_id: string }>(
    `SELECT r.record_id FROM jsonb_to_recordset($3::jsonb) t(payload jsonb, digest text)
    JOIN inventory_switch_revisions r ON r.account_id=$1 AND r.source=$2
    AND r.kind=t.payload->>'kind' AND r.record_id=t.payload->>'id'
    AND r.revision=(t.payload->>'revision')::integer
    WHERE r.digest<>t.digest ORDER BY r.record_id LIMIT 5`,
    [account, run.source, JSON.stringify(facts.map(({ facts: payload, digest }) => ({ payload, digest })))],
  );
  if (changed.rows.length)
    reject(
      "changed",
      run.part,
      changed.rows.map((r) => r.record_id),
    );
  const saved = await db.query(
    `INSERT INTO inventory_switch_attempts AS a VALUES($1,$2,$3,$4)
    ON CONFLICT(account_id,attempt) DO UPDATE SET digest=a.digest WHERE a.digest=$3 RETURNING attempt`,
    [account, attempt, digest, state.run_id],
  );
  if (!saved.rows.length) reject("attempt", run.part);
  const key = [account, state.run_id, run.part];
  const receipt = { run: state.run_id, part: run.part, accepted: records.length };
  if (state.received >= run.part) {
    const existing = await db.query(
      "SELECT 1 FROM inventory_switch_parts WHERE account_id=$1 AND run_id=$2 AND part=$3 AND digest=$4",
      [...key, digest],
    );
    if (!existing.rows.length) reject("part-conflict", run.part);
    return receipt;
  }
  const remaining = state.expected - state.staged - records.length;
  const partsLeft = state.parts - run.part;
  if (run.part !== state.received + 1 || remaining < partsLeft || remaining > partsLeft * 1000)
    reject("counts", run.part);
  await db.query("INSERT INTO inventory_switch_parts VALUES($1,$2,$3,$4)", [...key, digest]);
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
  ON CONFLICT DO NOTHING RETURNING kind,record_id`,
    [...key, run.source, JSON.stringify(facts)],
  );
  if (inserted.rows.length !== records.length)
    reject(
      "duplicate",
      run.part,
      records
        .filter((r) => !inserted.rows.some((v) => v.kind === r.kind && v.record_id === r.id))
        .slice(0, 5)
        .map((r) => r.id),
    );
  await db.query(
    `UPDATE inventory_switch_runs SET received=$3,staged=staged+$4,touched_at=clock_timestamp()
 WHERE account_id=$1 AND run_id=$2`,
    [...key, records.length],
  );
  return receipt;
}

export async function holdings(db: PgQueryable, account: string, portalSkus: string[] | null) {
  // An ambiguous seller SKU cannot establish identity. Preserve distinct items
  // (even at the same location) so ambiguity never silently picks the last one.
  const { rows } = await db.query<Holding & { target: string; product: string | null }>(
    `WITH mappings AS (
  SELECT *,count(*) OVER (PARTITION BY normalized_seller_sku) AS choices
  FROM inventory_import_account_sku_mappings WHERE account_id=$1 AND $2::text[] IS NULL
 ), targets AS (
  SELECT catalog_item_id,selected_options,array_agg(seller_sku ORDER BY normalized_seller_sku) AS skus
  FROM mappings WHERE choices=1 GROUP BY catalog_item_id,selected_options
  UNION ALL
  SELECT catalog_item_id,selected_options,array_agg(substr(external_key,5) ORDER BY external_key) AS skus
  FROM inventory_catalog_external_product_references
  WHERE provider_key='tcgplayer' AND external_key=ANY($2::text[]) GROUP BY catalog_item_id,selected_options
 ), reserved AS (
  SELECT item_id,sum(quantity)::integer AS held FROM inventory_holds
  WHERE account_id=$1 AND status='active' GROUP BY item_id
 ), active AS (
  SELECT i.catalog_catalog_item_id AS catalog_item_id,i.selected_options,i.item_id,i.product_id,l.name,
         i.total_quantity-coalesce(r.held,0) AS available
  FROM inventory_items i
  JOIN inventory_storage_locations l ON l.account_id=i.account_id AND l.storage_location_id=i.storage_location_id
  LEFT JOIN reserved r ON r.item_id=i.item_id
  WHERE i.account_id=$1 AND NOT l.is_archived AND i.graded_card IS NULL
 )
 SELECT jsonb_build_array(catalog_item_id,selected_options)::text AS target,i.item_id AS item,i.product_id AS product,
  coalesce(i.name,'') AS location,coalesce(i.available,0) AS available,
  coalesce(t.skus,ARRAY[]::text[]) AS skus,c.title,c.subtitle AS printing,c.language_code AS language,
  ARRAY(SELECT o.label FROM jsonb_array_elements(selected_options) AS choice
   JOIN inventory_catalog_dimension_options o ON o.option_id=choice->>'optionId' WHERE o.label<>'') AS options
 FROM active i FULL JOIN targets t USING(catalog_item_id,selected_options)
 LEFT JOIN inventory_catalog_items c USING(catalog_item_id)
 WHERE ($2::text[] IS NULL AND i.item_id IS NOT NULL) OR ($2::text[] IS NOT NULL AND t.skus IS NOT NULL)
 ORDER BY i.name,i.item_id`,
    [account, portalSkus?.map((sku) => "sku:" + sku) ?? null],
  );
  if (!portalSkus) return rows;
  // A Seller Portal export covers a SKU, not a bin. Combine only the same
  // projected catalog target; two aliases for it still collide in compareLedger.
  const totals = new Map<string, (typeof rows)[number]>();
  for (const row of rows) {
    const previous = totals.get(row.target);
    totals.set(row.target, {
      ...row,
      location: "",
      combined: !!previous,
      available: row.available + (previous?.available ?? 0),
    });
  }
  return [...totals.values()];
}
export async function ledgerSummary(
  db: PgQueryable,
  account: string,
  id: string | null,
  offset: number,
  groupOffset = 0,
  options: Readonly<{ readOnly?: boolean }> = {},
) {
  if (options.readOnly !== false) await db.query("SET TRANSACTION READ ONLY");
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
  const portal = run.source.startsWith(tcgplayerFilePrefix);
  const progress = {
    ...base,
    run: run.run_id,
    source: portal ? "TCGplayer" : run.source,
    sourceKind: portal ? "tcgplayer-file" : "ledger",
    importedAt: portal ? run.as_of.toISOString() : null,
    asOf: portal ? null : run.as_of.toISOString(),
    parts: run.parts,
    received: run.received,
    expected: run.expected,
    staged: run.staged,
  };
  const cutoverRow = (
    await db.query<{ status: "awaiting-shadow" | "active"; drift: unknown }>(
      `SELECT status,drift FROM inventory_switch_cutover_baselines WHERE account_id=$1`,
      [account],
    )
  ).rows[0];
  const cutover = cutoverRow
    ? { status: cutoverRow.status, drift: Array.isArray(cutoverRow.drift) ? cutoverRow.drift : null }
    : null;
  if (run.parts !== run.received || run.staged !== run.expected)
    return {
      ...progress,
      cutover,
      status: "partial",
      nextPart: run.received + 1,
      activation: { allowed: false, blockers: ["incomplete"] },
    };
  const rows = (
    await db.query<{ facts: LedgerRow }>(
      `SELECT r.facts FROM inventory_switch_members m ${memberRevision}
 WHERE m.account_id=$1 AND m.run_id=$2 AND m.kind='stock' ORDER BY m.record_id`,
      [account, run.run_id],
    )
  ).rows;
  const stock = rows.map((row) => row.facts);
  const comparison = compareLedger(
    stock,
    await holdings(db, account, portal ? stock.map((row) => row.sku) : null),
    offset,
    groupOffset,
  );
  const [counts] = (
    await db.query<{ receipts: number; orders: number; pending: string; unknownCost: number; total: number }>(
      `
    SELECT count(*)::int AS total,
    count(*) FILTER (WHERE m.kind='receipt')::int AS receipts,
    count(*) FILTER (WHERE m.kind='order')::int AS orders,
    count(*) FILTER (WHERE r.facts#>>'{cost,kind}'='unknown')::int AS "unknownCost",
    coalesce(sum((r.facts->>'quantity')::bigint) FILTER (WHERE m.kind='pending'),0) AS pending
    FROM inventory_switch_members m ${memberRevision}
    WHERE m.account_id=$1 AND m.run_id=$2 AND m.kind<>'stock'`,
      [account, run.run_id],
    )
  ).rows;
  if (!counts || stock.length + counts.total !== run.expected) throw new Error("ledger-count-mismatch");
  const history = {
    orders: counts.orders,
    receipts: counts.receipts,
    pending: Number(counts.pending),
    unknownCost: counts.unknownCost,
  };
  const pendingEdits = stock.filter((row) => row.sourceCard?.pending).length;
  const [excluded] = portal
    ? []
    : (
        await db.query<{ units: string }>(
          `
    SELECT coalesce(sum(i.total_quantity),0) AS units FROM inventory_items i
    JOIN inventory_storage_locations l ON l.account_id=i.account_id AND l.storage_location_id=i.storage_location_id
    WHERE i.account_id=$1 AND (l.is_archived OR i.graded_card IS NOT NULL)`,
          [account],
        )
      ).rows;
  const blockers = ["writer-unverified"];
  if (portal) blockers.push("file-scope-only");
  if (pendingEdits) blockers.push("pending-edits");
  if (!stock.length) blockers.push("no-baseline");
  if (comparison.differenceCount) blockers.push("stock-differences");
  return {
    ...progress,
    pendingEdits,
    status: !stock.length
      ? "no-baseline"
      : comparison.differenceCount
        ? "review"
        : portal
          ? "file-compared"
          : "matched",
    activation: { allowed: false, blockers },
    history,
    cutover,
    excludedUnits: portal ? null : Number(excluded?.units ?? 0),
    comparison,
  };
}
