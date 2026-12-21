import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

export const quoteParityDatabase = "catalog_retained_quote_parity";
const nonce = /^[a-f0-9]{64}$/u;
const loopback = new RegExp(
  `^postgres(?:ql)?://${quoteParityDatabase}:[^/?#@]+@127\\.0\\.0\\.1:[1-9][0-9]{0,4}/${quoteParityDatabase}$`,
  "u",
);
const frameLimit = 512 * 1024;

function localExecutable(binary: string) {
  return isAbsolute(binary) && !/^[/\\]{2}/u.test(binary);
}

export function quoteParityConfig(raw?: string, token?: string, binary?: string) {
  if (raw === undefined && token === undefined && binary === undefined) return undefined;
  const url = raw && raw.trim() === raw && loopback.test(raw) ? URL.parse(raw) : null;
  if (
    !url ||
    Number(url.port) > 65_535 ||
    url.port === "5432" ||
    !url.password ||
    !token ||
    token.length !== 64 ||
    !nonce.test(token) ||
    !binary ||
    !localExecutable(binary)
  ) {
    throw new Error("Expected a complete disposable Catalog quote parity opt-in.");
  }
  return { url: url.href, token, binary };
}

export async function assertQuoteParityDatabase(db: PgQueryable, token: string) {
  const result = await db.query(
    `SELECT current_user::text AS role,
            pg_catalog.current_setting('server_version_num')::integer / 10000 AS major,
            pg_catalog.shobj_description(oid, 'pg_database') = $2 AS marked,
            pg_catalog.to_regnamespace('catalog_retained_quote_parity') IS NULL
              AND pg_catalog.to_regclass('public.catalog_scope_sync_count_history') IS NULL
              AND pg_catalog.to_regclass('public.catalog_scope_sync_batches') IS NULL AS empty
       FROM pg_catalog.pg_database
      WHERE datname = $1 AND datname = pg_catalog.current_database()`,
    [quoteParityDatabase, `catalog-retained-quote-parity:${token}`],
  );
  if (!isDeepStrictEqual(result.rows, [{ role: quoteParityDatabase, major: 18, marked: true, empty: true }])) {
    throw new Error("Catalog quote parity refused an unbound or nonempty database.");
  }
}

// Independent allowed statements. Rust supplies no SQL authority; the parent
// executes its own named read only after an exact statement and binding match.
const storedSql = `SELECT event_id,payload,recorded_at FROM catalog_scope_sync_count_history
WHERE account_slot=$1 AND quote_id=$2 AND event_kind='quoted' LIMIT 1`;
const historicalSql =
  "SELECT query_key,debit_id,payload FROM catalog_scope_sync_count_history WHERE account_slot=$1 AND quote_id=$2 AND event_kind='result'";
const latestSql = `SELECT d.event_id, d.payload, d.recorded_at, r.payload AS result
FROM catalog_scope_sync_count_history d LEFT JOIN catalog_scope_sync_count_history r ON r.debit_id=d.event_id AND r.event_kind='result'
WHERE d.account_slot=$1 AND d.query_key=$2 AND d.event_kind='debit' ORDER BY d.position DESC LIMIT 1`;
const stateSql = `SELECT
(SELECT count(*) FROM catalog_scope_sync_count_history WHERE quote_id=$1 AND event_kind='debit')::text AS debits,
(SELECT count(*) FROM catalog_scope_sync_count_history WHERE quote_id=$1 AND event_kind='approved')::text AS approvals,
(SELECT jsonb_agg(r.payload->>'outcome') FROM catalog_scope_sync_count_history d LEFT JOIN catalog_scope_sync_count_history r ON r.debit_id=d.event_id AND r.event_kind='result' WHERE d.quote_id=$1 AND d.event_kind='debit') AS outcomes`;
const usageAuthoritySql =
  "SELECT payload,folded_through::text AS folded_through FROM catalog_scope_sync_count_usage_authority WHERE account_slot=$1";
const usageHistorySql = `SELECT h.position::text AS history_position,h.event_id,h.payload,h.recorded_at
      FROM catalog_scope_sync_count_history h
      WHERE h.account_slot=$1 AND h.event_kind='usage' AND h.position > $2::bigint ORDER BY h.position`;
const totalsSql = `SELECT
(SELECT count(*) FROM catalog_scope_sync_count_history WHERE account_slot=$1 AND event_kind='debit'
  AND recorded_at > $2::timestamptz)::text AS debits,
COALESCE((SELECT sum(GREATEST(0,(budget->'creditedProviderRequestLimits'->>'scrydex')::bigint))
  FROM catalog_scope_sync_batches WHERE status IN ('queued','running')
  OR updated_at > $2::timestamptz),0)::text AS reserved`;
const allocationSql = `SELECT a.event_id,a.quote_id,a.payload,a.recorded_at,
(SELECT count(*) FROM catalog_scope_sync_count_history d
  WHERE d.account_slot=a.account_slot AND d.quote_id=a.quote_id AND d.event_kind='debit')::text AS converted,
(SELECT min(e.recorded_at) FROM catalog_scope_sync_count_history e
  WHERE e.account_slot=a.account_slot AND e.quote_id=a.quote_id AND e.event_kind='allocation-ended') AS ended_at
FROM catalog_scope_sync_count_history a
WHERE a.account_slot=$1 AND a.event_kind='allocated'
  AND ($2::text IS NULL OR a.quote_id=$2) AND ($3::timestamptz IS NULL OR a.recorded_at >= $3::timestamptz)
ORDER BY a.position`;
const debitsSql = `SELECT d.event_id,d.scope_record_id,d.count_kind,d.query_key,d.payload,d.recorded_at,r.payload AS result
FROM catalog_scope_sync_count_history d
LEFT JOIN catalog_scope_sync_count_history r ON r.debit_id=d.event_id AND r.event_kind='result' AND r.account_slot=d.account_slot
WHERE d.account_slot=$1 AND d.quote_id=$2 AND d.event_kind='debit' ORDER BY d.position LIMIT $3`;
const spendSql = `SELECT d.event_id,d.quote_id,d.count_kind,d.payload,d.recorded_at,r.payload AS result
      FROM catalog_scope_sync_count_history d LEFT JOIN catalog_scope_sync_count_history r ON r.debit_id=d.event_id AND r.event_kind='result'
      WHERE d.account_slot=$1 AND d.event_kind='debit' AND ($2::timestamptz IS NULL OR d.recorded_at < $2::timestamptz)
      ORDER BY d.position DESC LIMIT $3`;
const fixedStatements = new Set([
  storedSql,
  historicalSql,
  latestSql,
  stateSql,
  usageAuthoritySql,
  usageHistorySql,
  totalsSql,
  allocationSql,
  debitsSql,
  spendSql,
]);

type Param = string | number | null;
type QuoteRead = Readonly<{
  frame: Readonly<{ sql: string; params: readonly Param[] }>;
  timestampIndex?: number;
}>;

export type QuoteParityRequest = Readonly<{
  view: "ordinary" | "preparation";
  quoteId: string;
  tenant: string;
  account: string;
  user: string;
  environment: "staging" | "production";
  now: string;
  nowMs: number;
}>;

export type SpendParityRequest = Readonly<{
  view: "spend";
  environment: QuoteParityRequest["environment"];
  now: string;
  before?: string;
  limit?: number;
}>;

export function spendReadPlan(
  slot: string,
  input: Readonly<Pick<SpendParityRequest, "before" | "limit">>,
): readonly QuoteRead[] {
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid Catalog spend parity limit.");
  return [{ frame: { sql: spendSql, params: [slot, input.before ?? null, limit] } }];
}

/**
 * `checkedMs` is the folded authority's last complete check. `foldedThrough` is the
 * stored summary's position; null when there is none or it is unreadable, so no
 * history is read.
 */
export function quoteReadPlan(
  scope: {
    slot: string;
    quoteId: string;
    key: string;
    nowMs: number;
    checkedMs: number | null;
    foldedThrough: string | null;
  },
  mode: "none" | "quote-only" | "ordinary" | "preparation",
): readonly QuoteRead[] {
  const { slot, quoteId, key, nowMs, checkedMs, foldedThrough } = scope;
  const read = (sql: string, params: readonly Param[], timestampIndex?: number): QuoteRead => ({
    frame: { sql, params },
    timestampIndex,
  });
  if (mode === "none") return [];
  const stored = read(storedSql, [slot, quoteId]);
  if (mode === "quote-only") return [stored];
  const reads = [stored, read(historicalSql, [slot, quoteId]), read(latestSql, [slot, key]), read(stateSql, [quoteId])];
  if (mode === "ordinary") return reads;
  return [
    ...reads,
    read(usageAuthoritySql, [slot]),
    ...(foldedThrough === null ? [] : [read(usageHistorySql, [slot, foldedThrough])]),
    read(totalsSql, [slot, checkedMs === null ? null : checkedMs - 1_800_000], 1),
    read(allocationSql, [slot, null, nowMs - 1_800_000], 2),
    read(allocationSql, [slot, quoteId, null], 2),
    read(debitsSql, [slot, quoteId, 10_001]),
  ];
}

type WireRow = Readonly<{ raw: string; recordedAt: string | null; endedAt: string | null }>;

export async function executeMatchedQuoteRead(
  frame: unknown,
  expected: QuoteRead,
  query: (read: QuoteRead) => Promise<readonly WireRow[]>,
) {
  if (!isDeepStrictEqual(frame, expected.frame))
    throw new Error("Catalog quote parity refused different SQL or bindings.");
  return query(expected);
}

export async function queryQuoteParityRows(db: PgQueryable, expected: QuoteRead): Promise<readonly WireRow[]> {
  const { sql, params } = expected.frame;
  if (!fixedStatements.has(sql)) throw new Error("Catalog quote parity refused an unknown statement.");
  const values = params.map((param, index) =>
    index === expected.timestampIndex && typeof param === "number" ? new Date(param).toISOString() : param,
  );
  // Keep original JSONB numbers as text; JavaScript would erase overflow before Rust saw it.
  const selected = await db.query<{ raw: string }>(
    `SELECT pg_catalog.row_to_json(quote_parity_row)::text AS raw FROM (${sql}) AS quote_parity_row`,
    values,
  );
  return selected.rows.map(({ raw }) => {
    const metadata = JSON.parse(raw) as { recorded_at?: unknown; ended_at?: unknown };
    const timestamp = (value: unknown) => (typeof value === "string" ? new Date(value).toISOString() : null);
    return { raw, recordedAt: timestamp(metadata.recorded_at), endedAt: timestamp(metadata.ended_at) };
  });
}

function parseFrame(frame: string): unknown {
  try {
    if (Buffer.byteLength(frame) > frameLimit) throw new Error();
    return JSON.parse(frame);
  } catch {
    throw new Error("Invalid Catalog quote parity frame.");
  }
}

export async function replayRetainedQuote(
  binary: string,
  request: QuoteParityRequest | SpendParityRequest,
  reads: readonly QuoteRead[],
  run: (expected: QuoteRead) => Promise<readonly WireRow[]>,
) {
  if (!localExecutable(binary) || reads.length > 10) throw new Error("Invalid Catalog quote parity plan.");
  const child = spawn(binary, [], { env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000 });
  const closed = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  child.stdin.on("error", () => {
    // A stopped probe is handled by the frame and exit checks.
  });
  const stream = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const next = stream[Symbol.asyncIterator]();
  try {
    child.stdin.write(JSON.stringify(request) + "\n");
    for (const read of reads) {
      const frame = await next.next();
      if (frame.done) throw new Error("Missing Catalog quote parity read.");
      const rows = await executeMatchedQuoteRead(parseFrame(frame.value), read, run);
      const reply = JSON.stringify(rows);
      if (Buffer.byteLength(reply) >= frameLimit) throw new Error("Oversized Catalog quote parity rows.");
      child.stdin.write(reply + "\n");
    }
    child.stdin.end();
    const frame = await next.next();
    const value = frame.done ? null : parseFrame(frame.value);
    if (
      !value ||
      typeof value !== "object" ||
      Object.keys(value).length !== 2 ||
      !("status" in value) ||
      !("body" in value) ||
      !((value.status === 200 && typeof value.body === "string") || (value.status === 409 && value.body === null)) ||
      !(await next.next()).done ||
      (await closed) !== 0
    ) {
      throw new Error("Invalid Catalog quote parity reply.");
    }
    return { status: value.status, body: typeof value.body === "string" ? parseFrame(value.body) : null };
  } finally {
    child.stdin.destroy();
    stream.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}
