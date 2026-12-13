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
  read: "SELECT event_id,payload,recorded_at FROM catalog_scope_sync_count_history\nWHERE account_slot=$1 AND event_kind='usage' ORDER BY position DESC LIMIT 1",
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
      "pg_catalog.to_regclass('public.catalog_scope_sync_count_history') IS NULL AS empty " +
      "FROM pg_catalog.pg_database WHERE datname = $1 AND datname = pg_catalog.current_database()",
    [usageLedgerFixtureDatabase, "catalog-scrydex-usage-ledger-parity:" + token],
  );
  if (!isDeepStrictEqual(rows, [{ role: usageLedgerFixtureDatabase, major: 18, marked: true, empty: true }])) {
    throw new Error("Scrydex usage-ledger parity refused an unbound or nonempty database.");
  }
}

export type UsageLedgerRequest = Readonly<{
  environment: "staging" | "production";
  revision: string;
  eventId: string;
  nowMs: number;
  snapshot: ProviderUsageSnapshot;
}>;

type Binding = Readonly<{ slot: string; eventId: string; recordedAt: string }>;
type State = "start" | "locked" | "read" | "appended" | "failed" | "committed" | "rolled-back";
type Command =
  | { kind: "lock" | "read"; params: [string] }
  | { kind: "append"; params: (string | null)[] }
  | { kind: "commit" | "rollback" }
  | { kind: "result"; outcome: "retained" | "refused" | "storage" };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function usagePayload(value: unknown) {
  if (!record(value)) return false;
  const { totalCredits, remainingCredits, observedAt, attemptState, billingPeriod } = value;
  return (
    Object.keys(value).length === (billingPeriod === undefined ? 4 : 5) &&
    (totalCredits === null || Number.isInteger(totalCredits)) &&
    (remainingCredits === null || Number.isInteger(remainingCredits)) &&
    (observedAt === null || typeof observedAt === "string") &&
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

export function usageLedgerCommand(frame: unknown, state: State, binding: Binding): Command {
  if (!record(frame)) throw refusal();
  const { kind, sql, params, outcome } = frame;
  const size = Object.keys(frame).length;
  if (size === 3 && (kind === "lock" || kind === "read" || kind === "append") && sql === usageLedgerSql[kind]) {
    if (kind === "lock" && state === "start" && isDeepStrictEqual(params, [`catalog-count:${binding.slot}`])) {
      return { kind, params: [`catalog-count:${binding.slot}`] };
    }
    if (kind === "read" && state === "locked" && isDeepStrictEqual(params, [binding.slot])) {
      return { kind, params: [binding.slot] };
    }
    if (kind === "append" && state === "read" && Array.isArray(params)) {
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
  if (size === 1 && kind === "commit" && (state === "read" || state === "appended")) return { kind };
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
    for (let step = 0; step < 5; step += 1) {
      const line = await next.next();
      if (line.done || Buffer.byteLength(line.value) >= frameLimit) throw refusal();
      const command = usageLedgerCommand(JSON.parse(line.value) as unknown, state, binding);
      if (command.kind === "result") {
        child.stdin.end();
        if (!(await next.next()).done || (await closed) !== 0) throw refusal();
        return { outcome: command.outcome, frames };
      }
      // The production control must not acquire a pool connection or accept a transaction frame.
      if (request.environment !== "staging") throw refusal();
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
        case "read": {
          if (!db) throw refusal();
          const { rows } = await db.query<{ payload: unknown }>(usageLedgerSql.read, command.params);
          respond({ kind: "row", payload: rows[0]?.payload ?? null });
          state = "read";
          continue;
        }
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
