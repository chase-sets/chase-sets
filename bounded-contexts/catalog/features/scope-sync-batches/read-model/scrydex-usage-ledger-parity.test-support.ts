import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import type { PgPoolClient, PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ProviderUsageSnapshot } from "../../source-observations/api/provider-adapters/provider-adapter";
import { countAccountSlot } from "./count-store";

export const usageLedgerFixtureDatabase = "catalog_scrydex_usage_ledger_parity";
const frameLimit = 512 * 1024;
export const usageLedgerSql = {
  lock: "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
  "read-authority":
    "SELECT payload,folded_through::text AS folded_through FROM catalog_scope_sync_count_usage_authority WHERE account_slot=$1",
  "read-history":
    "SELECT h.position::text AS history_position,h.event_id,h.payload,h.recorded_at\n" +
    "      FROM catalog_scope_sync_count_history h\n" +
    "      WHERE h.account_slot=$1 AND h.event_kind='usage' AND h.position > $2::bigint ORDER BY h.position",
  "write-authority":
    "INSERT INTO catalog_scope_sync_count_usage_authority (account_slot,payload,folded_through,updated_at)\n" +
    "          VALUES ($1,$2::jsonb,$3::bigint,$4::timestamptz)\n" +
    "          ON CONFLICT (account_slot) DO UPDATE SET payload=EXCLUDED.payload,folded_through=EXCLUDED.folded_through,\n" +
    "            updated_at=EXCLUDED.updated_at",
  append:
    "INSERT INTO catalog_scope_sync_count_history (event_id, account_slot, event_kind, quote_id, query_key, debit_id, scope_record_id, count_kind, payload, recorded_at)\n" +
    "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::timestamptz)",
} as const;

const refusal = () => new Error("Invalid Scrydex usage-ledger parity exchange.");
const localBinary = (path: string) =>
  isAbsolute(path) && (process.platform === "win32" ? /^[a-z]:[/\\]/iu.test(path) : !/^[/\\]{2}/u.test(path));

export function usageLedgerParityConfig(raw?: string, token?: string, binary?: string) {
  if (raw === undefined && token === undefined && binary === undefined) return undefined;
  const fixtureUrl =
    /^postgres(?:ql)?:\/\/catalog_scrydex_usage_ledger_parity:[^/?#@\s]+@127\.0\.0\.1:[1-9][0-9]{0,4}\/catalog_scrydex_usage_ledger_parity$/u;
  const url = raw && fixtureUrl.test(raw) ? URL.parse(raw) : null;
  if (
    !url ||
    Number(url.port) > 65_535 ||
    url.port === "5432" ||
    !token ||
    !/^[a-f0-9]{64}$/u.test(token) ||
    !binary ||
    !localBinary(binary)
  ) {
    throw new Error("Expected the complete disposable Scrydex usage-ledger parity opt-in.");
  }
  return { url: url.href, token, binary };
}

export async function assertUsageLedgerParityDatabase(db: PgQueryable, token: string) {
  const { rows } = await db.query(
    "SELECT current_user::text AS role, current_setting('server_version_num')::integer / 10000 AS major, " +
      "pg_catalog.shobj_description(oid, 'pg_database') = $2 AS marked, " +
      "pg_catalog.current_schemas(false) = ARRAY['public'::name] AND " +
      "pg_catalog.to_regclass('public.catalog_scope_sync_count_history') IS NULL AND " +
      "pg_catalog.to_regclass('public.catalog_scope_sync_count_usage_authority') IS NULL AS empty " +
      "FROM pg_catalog.pg_database WHERE datname = $1 AND datname = pg_catalog.current_database()",
    [usageLedgerFixtureDatabase, "catalog-scrydex-usage-ledger-parity:" + token],
  );
  if (!isDeepStrictEqual(rows, [{ role: usageLedgerFixtureDatabase, major: 18, marked: true, empty: true }])) {
    throw new Error("Scrydex usage-ledger parity refused an unbound or nonempty database.");
  }
}

export type UsageLedgerRequest = Readonly<{
  environment: "staging" | "production" | "preview";
  revision: string;
  eventId: string;
  nowMs: number;
  snapshot: ProviderUsageSnapshot;
}>;

type Binding = Readonly<{ slot: string; eventId: string; recordedAt: string }>;
type State =
  | "start"
  | "locked"
  | "appended"
  | "authority-read"
  | "history-read"
  | "written"
  | "failed"
  | "committed"
  | "rolled-back";
type Statement = keyof typeof usageLedgerSql;
type Command =
  | { kind: "lock" | "read-authority"; params: [string] }
  | { kind: "read-history"; params: [string, string] }
  | { kind: "append" | "write-authority"; params: (string | null)[] }
  | { kind: "commit" | "rollback" }
  | { kind: "result"; outcome: "retained" | "refused" | "storage" };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const position = (value: unknown): value is string =>
  typeof value === "string" && /^(?:0|[1-9][0-9]{0,18})$/u.test(value);

function usagePayload(value: unknown) {
  if (!record(value)) return false;
  const { totalCredits, remainingCredits, usedCredits, observedAt, attemptState, billingPeriod, attemptedAt } = value;
  return (
    Object.keys(value).length === 5 + Number(billingPeriod !== undefined) + Number(usedCredits !== undefined) &&
    (totalCredits === null || Number.isInteger(totalCredits)) &&
    (remainingCredits === null || Number.isInteger(remainingCredits)) &&
    (usedCredits === undefined || usedCredits === null || Number.isInteger(usedCredits)) &&
    (observedAt === null || typeof observedAt === "string") &&
    typeof attemptedAt === "string" &&
    (attemptState === "checked" || attemptState === "unavailable" || attemptState === "not-configured") &&
    (billingPeriod === undefined ||
      billingPeriod === null ||
      (record(billingPeriod) &&
        Object.keys(billingPeriod).length === 3 &&
        typeof billingPeriod.startsAt === "string" &&
        typeof billingPeriod.endsAt === "string" &&
        Number.isInteger(billingPeriod.overageCreditsConsumed)))
  );
}

/** The incumbent's retained authority: exactly its eight fields. */
function authorityPayload(value: unknown) {
  return (
    record(value) &&
    isDeepStrictEqual(Object.keys(value).sort(), [
      "allowance",
      "checkedAt",
      "consumed",
      "failedAt",
      "overage",
      "period",
      "remaining",
      "resetsAt",
    ])
  );
}

export function usageLedgerCommand(frame: unknown, state: State, binding: Binding): Command {
  if (!record(frame)) throw refusal();
  const { kind, sql, params, outcome } = frame;
  const size = Object.keys(frame).length;
  if (
    size === 3 &&
    typeof kind === "string" &&
    Object.hasOwn(usageLedgerSql, kind) &&
    sql === usageLedgerSql[kind as Statement]
  ) {
    if (kind === "lock" && state === "start" && isDeepStrictEqual(params, [`catalog-count:${binding.slot}`])) {
      return { kind, params: [`catalog-count:${binding.slot}`] };
    }
    if (kind === "read-authority" && state === "appended" && isDeepStrictEqual(params, [binding.slot])) {
      return { kind, params: [binding.slot] };
    }
    if (
      kind === "read-history" &&
      state === "authority-read" &&
      Array.isArray(params) &&
      params.length === 2 &&
      params[0] === binding.slot &&
      position(params[1])
    ) {
      return { kind, params: [binding.slot, params[1]] };
    }
    if (kind === "write-authority" && state === "history-read" && Array.isArray(params) && params.length === 4) {
      const [slot, payload, through, updatedAt] = params as unknown[];
      if (
        slot === binding.slot &&
        typeof payload === "string" &&
        authorityPayload(JSON.parse(payload) as unknown) &&
        position(through) &&
        through !== "0" &&
        updatedAt === binding.recordedAt
      )
        return { kind, params: [binding.slot, payload, through, binding.recordedAt] };
    }
    if (kind === "append" && state === "locked" && Array.isArray(params)) {
      const payload: unknown = params[8];
      if (typeof payload === "string" && usagePayload(JSON.parse(payload) as unknown)) {
        const expected = [
          binding.eventId,
          binding.slot,
          "usage",
          null,
          null,
          null,
          null,
          null,
          payload,
          binding.recordedAt,
        ];
        if (isDeepStrictEqual(params, expected)) return { kind, params: expected };
      }
    }
  }
  if (size === 1 && kind === "commit" && state === "written") return { kind };
  if (size === 1 && kind === "rollback" && state === "failed") return { kind };
  if (
    size === 2 &&
    kind === "result" &&
    ((state === "start" && outcome === "refused") ||
      (state === "committed" && outcome === "retained") ||
      (state === "rolled-back" && outcome === "storage"))
  ) {
    return { kind, outcome };
  }
  throw refusal();
}

export const usageLedgerFailureConstraint = "fixture_reject_usage_append";

export async function runUsageLedgerParity(
  pool: PgTransactionalPool,
  binary: string,
  request: UsageLedgerRequest,
  failAppend = false,
) {
  if (!localBinary(binary)) throw refusal();
  const binding = {
    slot: countAccountSlot(request.environment, request.revision),
    eventId: request.eventId,
    recordedAt: new Date(request.nowMs).toISOString(),
  };
  const child = spawn(binary, [], { env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000 });
  const closed = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  child.stdin.on("error", () => {
    // The exchange and process exit checks report a closed pipe.
  });
  const stream = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const next = stream[Symbol.asyncIterator]();
  const frames: string[] = [];
  let state: State = "start";
  let db: PgPoolClient | undefined;
  let active = false;
  let discard = false;
  const respond = (frame: unknown) => {
    const bytes = JSON.stringify(frame) + "\n";
    if (Buffer.byteLength(bytes) > frameLimit) throw refusal();
    child.stdin.write(bytes);
  };
  try {
    respond(request);
    for (let step = 0; step < 7; step += 1) {
      const line = await next.next();
      if (line.done || Buffer.byteLength(line.value) >= frameLimit) throw refusal();
      const command = usageLedgerCommand(JSON.parse(line.value) as unknown, state, binding);
      if (command.kind === "result") {
        child.stdin.end();
        if (!(await next.next()).done || (await closed) !== 0) throw refusal();
        return { outcome: command.outcome, frames };
      }
      // The refused control must not acquire a pool connection or accept a transaction frame.
      if (request.environment === "preview") throw refusal();
      frames.push(command.kind);
      switch (command.kind) {
        case "lock":
          db = await pool.connect();
          await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
          active = true;
          await db.query("SET LOCAL search_path = public");
          await db.query("SET LOCAL statement_timeout = '3s'");
          await db.query(usageLedgerSql.lock, command.params);
          state = "locked";
          break;
        case "read-authority": {
          if (!db) throw refusal();
          const { rows } = await db.query<{ payload: unknown; folded_through: string }>(
            usageLedgerSql[command.kind],
            command.params,
          );
          if (rows.length > 1) throw refusal();
          const row = rows[0];
          respond({ kind: "row", payload: row ? { payload: row.payload, folded_through: row.folded_through } : null });
          state = "authority-read";
          continue;
        }
        case "read-history": {
          if (!db) throw refusal();
          const { rows } = await db.query<{ history_position: string; payload: unknown; recorded_at: Date | string }>(
            usageLedgerSql[command.kind],
            command.params,
          );
          respond({
            kind: "row",
            payload: rows.map(({ history_position, payload, recorded_at }) => ({
              history_position,
              payload,
              recorded_at: new Date(recorded_at).toISOString(),
            })),
          });
          state = "history-read";
          continue;
        }
        case "write-authority":
          if (!db) throw refusal();
          await db.query(usageLedgerSql[command.kind], command.params);
          state = "written";
          break;
        case "append":
          if (!db) throw refusal();
          try {
            await db.query(usageLedgerSql.append, command.params);
          } catch (error) {
            if (
              !failAppend ||
              !record(error) ||
              error.code !== "23514" ||
              error.constraint !== usageLedgerFailureConstraint
            )
              throw error;
            state = "failed";
            respond({ kind: "error" });
            continue;
          }
          if (failAppend) throw refusal();
          state = "appended";
          break;
        case "commit":
        case "rollback":
          if (!db) throw refusal();
          discard = true;
          await db.query(command.kind === "commit" ? "COMMIT" : "ROLLBACK");
          active = false;
          discard = false;
          state = command.kind === "commit" ? "committed" : "rolled-back";
      }
      respond({ kind: "ack" });
    }
    throw refusal();
  } finally {
    child.stdin.destroy();
    stream.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    try {
      if (active && !discard) await db?.query("ROLLBACK");
    } catch {
      discard = true;
    } finally {
      db?.release(discard ? refusal() : undefined);
      await closed;
    }
  }
}
