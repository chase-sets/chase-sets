import { createPostgresMcpAuditLog } from "@chase-sets/platform-runtime/mcp-audit-log";
import type { McpAuditSink, McpIdempotencyStore } from "@chase-sets/platform-runtime/mcp";
import { createPostgresUcpIdempotencyStore, type UcpIdempotencyStore } from "@chase-sets/platform-runtime/ucp";
import type { Bench } from "./bench";
import { role, sides, type Databases, type Side } from "./databases";
import { until } from "./streams";

const log = "platform_mcp_audit_log";
const keys = "platform_ucp_idempotency_records";
/** The platform's own database is one for both sides, so the TypeScript side has tables of its own beside them. */
const its = (table: string) => (side: Side) => (side === "native" ? table : `typescript.${table}`);
export const logOf = its(log);
export const keysOf = its(keys);

/** What the TypeScript API keeps of what agents call. */
export type CallsKept = Readonly<{
  audit: McpAuditSink;
  idempotencyStore: McpIdempotencyStore;
  checkoutsKept: UcpIdempotencyStore;
}>;

/** Where each side keeps what agents called. What is behind the native host writes where that one does. */
export async function openCallLogs(databases: Databases): Promise<(side: Side) => CallsKept> {
  const control = databases.control();
  await control.query("CREATE SCHEMA typescript");
  for (const table of [log, keys])
    await control.query(`CREATE TABLE typescript.${table} (LIKE public.${table} INCLUDING ALL)`);
  await control.query(`GRANT INSERT ON public.${log} TO ${role}`);
  await control.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.${keys} TO ${role}`);
  return (side) => {
    const query = (text: string, values?: unknown[]) =>
      control.query(text.replaceAll(log, logOf(side)).replaceAll(keys, keysOf(side)), values);
    const db = { query } as Parameters<typeof createPostgresMcpAuditLog>[0];
    const kept = createPostgresMcpAuditLog(db);
    const lives = { retentionMs: 7 * 24 * 60 * 60 * 1000 };
    return {
      // As `main.ts` does: who called is not told when it could not be kept.
      audit: (record) => kept.record(record).catch(() => undefined),
      idempotencyStore: createPostgresUcpIdempotencyStore<unknown>(db, lives),
      checkoutsKept: createPostgresUcpIdempotencyStore(db, lives),
    };
  };
}

/** The columns in which a row is not the one of `others` that is closest to it. */
function apart(row: string, others: readonly string[]) {
  const wanted = JSON.parse(row) as Record<string, unknown>;
  const columns = others.map((other) => {
    const its = JSON.parse(other) as Record<string, unknown>;
    return Object.keys(wanted).filter((column) => JSON.stringify(wanted[column]) !== JSON.stringify(its[column]));
  });
  return columns.sort((one, other) => one.length - other.length)[0]?.join(" ") ?? "not at all";
}

/** What was kept is the same on both sides, and is then thrown away. At least `least` calls were. */
export async function sameKept({ compare, databases }: Bench, name: string, least = 1) {
  const control = databases.control();
  const kept = async (side: Side) => {
    const { rows } = await control.query<{ row: string; called: string }>(
      // A refusal can tell a plan, which says when it was made.
      `SELECT regexp_replace((to_jsonb(kept) - 'id' - 'occurred_at' - 'created_at')::text,
            '\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z', 'a time', 'g') AS row,
          concat_ws(' ', outcome, tool_name, limit_kind) AS called
        FROM ${logOf(side)} kept ORDER BY 1`,
    );
    return rows;
  };
  // The native host does not wait for it.
  await until(async () => (await kept("native")).length >= (await kept("typescript")).length);
  const [typescript, native] = [await kept("typescript"), await kept("native")];
  if (typescript.length < least) compare.note(name, `only ${typescript.length} calls were kept`);
  if (typescript.length !== native.length)
    compare.note(name, `${typescript.length} calls were kept, and ${native.length} natively`);
  const others = native.map(({ row }) => row);
  const missing = typescript.filter(({ row }) => {
    const at = others.indexOf(row);
    if (at >= 0) others.splice(at, 1);
    return at < 0;
  });
  for (const { row, called } of missing.slice(0, 5))
    compare.note(name, `was kept in another way: ${called}, ${apart(row, others)}`);
  const { rows } = await control.query<{ odd: number }>(
    `SELECT count(*)::int AS odd FROM ${log}
      WHERE id !~ '^mal_' OR occurred_at NOT BETWEEN now() - interval '10 minutes' AND now() + interval '1 minute'
        OR occurred_at <> date_trunc('milliseconds', occurred_at)`,
  );
  if (rows[0]!.odd > 0) compare.note(name, `${rows[0]!.odd} have an odd id or time`);
  await throwAway({ databases });
}

/** Forgets what was kept so far. */
export async function throwAway({ databases }: Pick<Bench, "databases">) {
  for (const side of sides) await databases.control().query(`DELETE FROM ${logOf(side)}`);
}
