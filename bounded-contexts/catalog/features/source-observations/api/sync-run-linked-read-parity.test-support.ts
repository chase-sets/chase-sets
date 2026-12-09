import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

export const databaseName = "catalog_linked_run_parity";
const localhost = new RegExp(
  `^postgres(?:ql)?://${databaseName}:[a-zA-Z0-9_-]+@127\\.0\\.0\\.1:[1-9][0-9]{0,4}/${databaseName}$`,
  "u",
);
const fixedSql = readFileSync(
  new URL("../read-model/sync-run-status-native/src/linked-run.sql", import.meta.url),
  "utf8",
);
const operatorCancelled = "Operator cancelled provider import job.";
const maxFrame = 128 * 1024;

export function linkedRunParityConfig(raw?: string, marker?: string, executable?: string) {
  if (raw === undefined && marker === undefined && executable === undefined) return;
  const url = raw && localhost.test(raw) && raw.trim() === raw ? URL.parse(raw) : null;
  if (
    !url ||
    Number(url.port) > 65_535 ||
    url.port === "5432" ||
    !marker ||
    !/^[a-f0-9]{64}$/u.test(marker) ||
    !executable ||
    !isAbsolute(executable) ||
    /^[/\\]{2}/u.test(executable)
  ) {
    throw new Error("Expected complete linked-run parity opt-in for a marked nondefault IPv4 loopback database.");
  }
  return { url: url.href, marker, executable };
}

export async function assertLinkedRunParityDatabase(db: PgQueryable, marker: string) {
  const result = await db.query(
    `SELECT current_user::text AS role,
            pg_catalog.current_setting('server_version_num')::integer / 10000 AS major,
            pg_catalog.shobj_description(oid, 'pg_database') = $2 AS marked,
            pg_catalog.to_regnamespace('catalog_linked_run_parity') IS NULL
              AND pg_catalog.to_regclass('public.catalog_source_observation_integration_durable_jobs') IS NULL AS empty
       FROM pg_catalog.pg_database
      WHERE datname = $1 AND datname = pg_catalog.current_database()`,
    [databaseName, `catalog-linked-run-parity:${marker}`],
  );
  if (!isDeepStrictEqual(result.rows, [{ role: databaseName, major: 18, marked: true, empty: true }])) {
    throw new Error("Linked-run parity refused an unbound or nonempty database.");
  }
}

export type LinkedRunRequest = Readonly<{ run_id: string; tenant: string; account: string; user: string }>;

export function admitLinkedRunFrame(frame: unknown, request: LinkedRunRequest) {
  const params = [request.run_id, request.tenant, request.account, request.user, operatorCancelled];
  if (!isDeepStrictEqual(frame, { sql: fixedSql, params })) {
    throw new Error("Linked-run proof refused a different statement or owner binding.");
  }
  return { sql: fixedSql, params };
}

function parseFrame(value: string): unknown {
  if (Buffer.byteLength(value) > maxFrame) throw new Error("Oversized linked-run parity frame.");
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("Invalid linked-run parity frame.");
  }
}

export async function observeNativeLinkedRun(db: PgQueryable, executable: string, request: LinkedRunRequest) {
  const child = spawn(executable, [], { env: {}, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000 });
  const closed = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  child.stdin.on("error", () => {
    // Report only the bounded protocol failure below, never child arguments.
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const next = lines[Symbol.asyncIterator]();
  try {
    child.stdin.write(JSON.stringify(request) + "\n");
    const statement = await next.next();
    if (statement.done) throw new Error("Missing linked-run SQL.");
    const { sql, params } = admitLinkedRunFrame(parseFrame(statement.value), request);
    const { rows } = await db.query(sql, params);
    if (rows.length > 1) throw new Error("Linked-run query returned multiple parents.");
    child.stdin.end(JSON.stringify(rows[0] ?? null) + "\n");
    const reply = await next.next();
    if (reply.done) throw new Error("Missing linked-run result.");
    const result = parseFrame(reply.value);
    if (!(await next.next()).done || (await closed) !== 0) throw new Error("Invalid linked-run probe exit.");
    return result;
  } finally {
    child.stdin.destroy();
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}
