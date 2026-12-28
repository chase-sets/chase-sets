import { createHash, randomUUID } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { holdings, ledgerSummary } from "./ledger";
import { normalizeInventoryImportSellerSku } from "./account-sku-mappings";

export type CutoverBaseline = Readonly<{
  accountId: string;
  baselineId: string;
  runId: string;
  source: string;
  digest: string;
  status: "awaiting-shadow" | "active";
  oldWriterStoppedAt: string;
  shadowBatchId: string | null;
  shadowVerifiedAt: string | null;
  drift: readonly Readonly<Record<string, unknown>>[] | null;
}>;

export class CutoverRefused extends Error {
  constructor(
    readonly reason:
      | "run-required"
      | "run-incomplete"
      | "run-stale"
      | "stock-differences"
      | "no-baseline"
      | "baseline-exists"
      | "old-writer-not-stopped"
      | "baseline-not-found"
      | "shadow-required"
      | "shadow-stale"
      | "shadow-incomplete"
      | "shadow-drift",
    readonly drift: readonly Readonly<Record<string, unknown>>[] = [],
  ) {
    super("inventory-cutover-refused");
  }
}

type BaselineRow = {
  account_id: string;
  baseline_id: string;
  run_id: string;
  source: string;
  digest: string;
  status: "awaiting-shadow" | "active";
  old_writer_stopped_at: string | Date;
  shadow_batch_id: string | null;
  shadow_verified_at: string | Date | null;
  drift: unknown;
};

function instant(value: string | Date | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function mapBaseline(row: BaselineRow): CutoverBaseline {
  return {
    accountId: row.account_id,
    baselineId: row.baseline_id,
    runId: row.run_id,
    source: row.source,
    digest: row.digest,
    status: row.status,
    oldWriterStoppedAt: instant(row.old_writer_stopped_at)!,
    shadowBatchId: row.shadow_batch_id,
    shadowVerifiedAt: instant(row.shadow_verified_at),
    drift: Array.isArray(row.drift) ? row.drift : null,
  };
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

async function readBaseline(db: PgQueryable, accountId: string, lock = false): Promise<CutoverBaseline | null> {
  const row = (
    await db.query<BaselineRow>(
      `SELECT account_id,baseline_id,run_id,source,digest,status,old_writer_stopped_at,
              shadow_batch_id,shadow_verified_at,drift
         FROM inventory_switch_cutover_baselines
        WHERE account_id=$1${lock ? " FOR UPDATE" : ""}`,
      [accountId],
    )
  ).rows[0];
  return row ? mapBaseline(row) : null;
}

/**
 * Activates the stock side of a cutover. The baseline is deliberately not an
 * Inventory adjustment: receipt/order/pending rows remain history and cannot
 * decrement available stock. Outbound publication stays held until a later,
 * post-stop connector shadow proves the fence.
 */
export async function activateCutoverBaseline(
  db: PgQueryable,
  input: Readonly<{ accountId: string; runId: string; oldWriterStopped: boolean; stoppedAt?: string }>,
): Promise<CutoverBaseline> {
  if (!input.runId) throw new CutoverRefused("run-required");
  if (!input.oldWriterStopped) throw new CutoverRefused("old-writer-not-stopped");
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `inventory-switch-cutover/${input.accountId}`,
  ]);
  const existing = await readBaseline(db, input.accountId, true);
  if (existing) {
    if (existing.runId === input.runId) return existing;
    if (existing.status === "active") throw new CutoverRefused("baseline-exists");
  }
  const summary = await ledgerSummary(db, input.accountId, input.runId, 0, 0, { readOnly: false });
  if (!summary || !("run" in summary) || summary.run !== input.runId) throw new CutoverRefused("run-incomplete");
  if (summary.status === "partial" || summary.expected !== summary.staged) throw new CutoverRefused("run-incomplete");
  const latest = (
    await db.query<{ run_id: string; finished: boolean }>(
      `SELECT run_id,received=parts AS finished
         FROM inventory_switch_runs
        WHERE account_id=$1
        ORDER BY touched_at DESC,run_id DESC
        LIMIT 1`,
      [input.accountId],
    )
  ).rows[0];
  if (!latest || latest.run_id !== input.runId || !latest.finished) throw new CutoverRefused("run-stale");
  if (summary.status === "empty" || summary.status === "no-baseline") throw new CutoverRefused("no-baseline");
  const comparison = "comparison" in summary ? summary.comparison : null;
  if (summary.status === "review" || (comparison?.differenceCount ?? 0) > 0)
    throw new CutoverRefused("stock-differences", comparison?.differences ?? []);
  const asOf = summary.asOf ?? summary.importedAt;
  if (asOf && Date.now() - Date.parse(asOf) > 24 * 60 * 60 * 1000) throw new CutoverRefused("run-stale");
  const rows = (
    await db.query<{ kind: string; record_id: string; revision: number; digest: string; facts: unknown }>(
      `SELECT m.kind,m.record_id,m.revision,r.digest,r.facts
         FROM inventory_switch_members m
         JOIN inventory_switch_revisions r USING(account_id,source,kind,record_id,revision)
        WHERE m.account_id=$1 AND m.run_id=$2
        ORDER BY m.kind,m.record_id,m.revision`,
      [input.accountId, input.runId],
    )
  ).rows;
  const baselineDigest = digest(rows);
  const stoppedAt = input.stoppedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(stoppedAt))) throw new CutoverRefused("old-writer-not-stopped");
  const baselineId = randomUUID();
  await db.query(
    `INSERT INTO inventory_switch_cutover_baselines
       (account_id,baseline_id,run_id,source,digest,status,old_writer_stopped_at)
     VALUES ($1,$2,$3,$4,$5,'awaiting-shadow',$6::timestamptz)
     ON CONFLICT (account_id) DO UPDATE SET
       baseline_id=EXCLUDED.baseline_id,run_id=EXCLUDED.run_id,source=EXCLUDED.source,
       digest=EXCLUDED.digest,status='awaiting-shadow',old_writer_stopped_at=EXCLUDED.old_writer_stopped_at,
       shadow_batch_id=NULL,shadow_verified_at=NULL,drift=NULL,activated_at=clock_timestamp()`,
    [input.accountId, baselineId, input.runId, summary.source ?? "ledger", baselineDigest, stoppedAt],
  );
  return (await readBaseline(db, input.accountId, true))!;
}

/**
 * Releases the outbound fence only after a newer, current Live shadow is
 * complete and has exactly the quantities Inventory has. A row with a seller
 * SKU is compared by it. A Live export has none, so its rows are compared by
 * the Product their TCGplayer SKU resolved to.
 */
export async function verifyCutoverShadow(
  db: PgQueryable,
  input: Readonly<{ accountId: string; shadowBatchId: string }>,
): Promise<CutoverBaseline> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `inventory-switch-cutover/${input.accountId}`,
  ]);
  const baseline = await readBaseline(db, input.accountId, true);
  if (!baseline) throw new CutoverRefused("baseline-not-found");
  if (baseline.status === "active" && baseline.shadowBatchId === input.shadowBatchId) return baseline;
  if (baseline.status !== "awaiting-shadow") throw new CutoverRefused("shadow-required");
  const shadow = (
    await db.query<{
      batch_id: string;
      account_id: string;
      accepted_count: number;
      rejected_count: number;
      total_count: number;
      superseded_at: string | Date | null;
      captured_at: string | Date;
    }>(
      `SELECT s.batch_id,s.account_id,b.accepted_count,b.rejected_count,b.total_count,s.superseded_at,s.captured_at
         FROM inventory_import_connector_shadows s
         JOIN inventory_import_batches b ON b.batch_id=s.batch_id AND b.account_id=s.account_id
        WHERE s.batch_id=$1 AND s.account_id=$2`,
      [input.shadowBatchId, input.accountId],
    )
  ).rows[0];
  if (!shadow || shadow.superseded_at) throw new CutoverRefused("shadow-stale");
  if (Date.parse(instant(shadow.captured_at)!) <= Date.parse(baseline.oldWriterStoppedAt))
    throw new CutoverRefused("shadow-stale");
  if (shadow.total_count <= 0 || shadow.accepted_count !== shadow.total_count || shadow.rejected_count !== 0)
    throw new CutoverRefused("shadow-incomplete");
  const shadowRows = (
    await db.query<{
      seller_sku: string | null;
      listing_sku: string | null;
      product_id: string | null;
      total_quantity: number | null;
    }>(
      `SELECT seller_sku,raw_row->>'tcgplayerSku' AS listing_sku,product_id,total_quantity
         FROM inventory_import_batch_rows
        WHERE batch_id=$1 ORDER BY row_number`,
      [input.shadowBatchId],
    )
  ).rows;
  const current = await holdings(db, input.accountId, null);
  const byProduct = new Map<string, number[]>();
  for (const [index, { product }] of current.entries()) {
    if (!product) continue;
    const sameProduct = byProduct.get(product);
    if (sameProduct) sameProduct.push(index);
    else byProduct.set(product, [index]);
  }
  const ambiguous = new Set(
    (
      await db.query<{ normalized_seller_sku: string }>(
        `SELECT normalized_seller_sku
           FROM inventory_import_account_sku_mappings
          WHERE account_id=$1
          GROUP BY normalized_seller_sku
         HAVING count(*) > 1`,
        [input.accountId],
      )
    ).rows.map((row) => row.normalized_seller_sku),
  );
  const drift: Readonly<Record<string, unknown>>[] = [];
  const seen = new Set<string>();
  const matched = new Set<number>();
  for (const row of shadowRows) {
    const sku = normalizeInventoryImportSellerSku(String(row.seller_sku ?? ""));
    const name = sku || row.listing_sku;
    const identity = sku ? `sku:${sku}` : row.product_id && `product:${row.product_id}`;
    const quantity = Number(row.total_quantity ?? 0);
    if (!identity) {
      drift.push({ reason: "unresolved", sku: name });
      continue;
    }
    if (seen.has(identity)) {
      drift.push({
        reason: "duplicate",
        sku: row.seller_sku ?? row.listing_sku,
      });
      continue;
    }
    seen.add(identity);
    const candidates = sku
      ? current.flatMap((holding, index) =>
          holding.skus.some((alias) => normalizeInventoryImportSellerSku(alias) === sku) ? [index] : [],
        )
      : (byProduct.get(row.product_id!) ?? []);
    if (!candidates.length) {
      if (quantity !== 0) drift.push({ reason: ambiguous.has(sku) ? "ambiguous" : "unresolved", sku: name });
      continue;
    }
    if (candidates.some((candidate) => matched.has(candidate))) {
      drift.push({ reason: "ambiguous", sku: name });
      continue;
    }
    candidates.forEach((candidate) => matched.add(candidate));
    const available = candidates.reduce((sum, candidate) => sum + (current[candidate]?.available ?? 0), 0);
    if (available !== quantity) drift.push({ reason: "quantity", sku: name, expected: available, available: quantity });
  }
  for (const [index, holding] of current.entries()) {
    if (holding.available === 0 || matched.has(index)) continue;
    drift.push({ reason: "missing", sku: holding.skus[0] ?? null });
  }
  if (drift.length) {
    const persisted = drift.slice(0, 50);
    await db.query(
      `UPDATE inventory_switch_cutover_baselines
          SET drift=$2::jsonb
        WHERE account_id=$1 AND status='awaiting-shadow'`,
      [input.accountId, JSON.stringify(persisted)],
    );
    throw new CutoverRefused("shadow-drift", persisted);
  }
  await db.query(
    `UPDATE inventory_switch_cutover_baselines
        SET status='active',shadow_batch_id=$2,shadow_verified_at=clock_timestamp(),drift=NULL
      WHERE account_id=$1`,
    [input.accountId, input.shadowBatchId],
  );
  return (await readBaseline(db, input.accountId, true))!;
}

export async function readCutoverOutboundHold(
  db: PgQueryable,
  accountId: string,
): Promise<Readonly<{ held: boolean; reason: "cutover" | null }>> {
  const baseline = await readBaseline(db, accountId);
  return baseline && baseline.status !== "active" ? { held: true, reason: "cutover" } : { held: false, reason: null };
}
