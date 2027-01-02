import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { IsoUtcTimestamp } from "@chase-sets/primitives/iso-utc-timestamp";
import type { EventId } from "@chase-sets/primitives/typed-ids";
import type { PgQueryResult, PgTransactionalPool } from "./types";

/**
 * Keeps what the TypeScript half of a native runner's parity spec did, so that the native half can be held to it where
 * the TypeScript no longer runs. A spec goes on comparing its two sides: this only stands in for the answers of one.
 *
 * `RUNNER_PARITY_RECORD` says what a run does with the file beside the spec:
 * - unset: both sides run. Where there is a file, TypeScript has to do what it says.
 * - `write`: both sides run, and the file is written once the spec has passed. It counts when PostgreSQL 16 and 18 have
 *   both written the same.
 * - `alone`: TypeScript does not run. Its answers come from the file.
 *
 * A spec whose TypeScript is gone passes no `incumbent`. It always runs alone, and `write` then takes the rows from the
 * native side: whoever does that has to read the file's diff, because nothing else vouches for it.
 */
export type RecordedIncumbent = Readonly<{
  /** Whether the native side runs without TypeScript, which then cannot be handed anything. */
  alone: boolean;
  /**
   * The incumbent's database. Each statement sent with `query` outside `ran` is kept with its answer. A connection of
   * its own is for fixtures only: what it reads or writes is not kept.
   */
  pool: PgTransactionalPool;
  /**
   * Something TypeScript does, under a name no other has. What it returns has to be the same on every run. An error is
   * kept as its message alone, without a class or code.
   */
  ran: <T>(label: string, work: () => Promise<T>) => Promise<T>;
  /**
   * The payload of this source event is not the same on every run from here on. It no longer counts in the hash of the
   * source events, so a change of it only shows in the rows it leads to.
   */
  mended: (globalPosition: number) => void;
  /** Ends the record. Every one of these types has to be among the source's events. */
  finish: (eventTypes: readonly string[]) => Promise<void>;
}>;

type Outcome =
  | Readonly<{ kind: "rows"; rows: readonly string[]; changed: number | null }>
  | Readonly<{ kind: "value"; value: string }>
  | Readonly<{ kind: "threw"; message: string }>;
type Entry = { head: string; outcome?: Outcome };

const majors = [16, 18];
const recordEnvironment = "RUNNER_PARITY_RECORD";
const heading = "## ";
const same = "  = ";

/** Each table of the schema that holds rows, and how many. A new table that stays empty does not change the answer. */
export const countedTablesSql = `SELECT name,rows FROM (
    SELECT c.relname::text AS name,
      (xpath('/row/n/text()',query_to_xml(format('SELECT count(*) AS n FROM %I.%I',n.nspname,c.relname),false,true,'')))[1]::text::int AS rows
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND c.relkind='r'
  ) counted WHERE rows>0 ORDER BY name COLLATE "C"`;

/**
 * Ids and times that are the same on every run, for the store that appends a spec's source events. The times are a second
 * apart and have milliseconds, which a runner that stores them may not drop.
 */
export function fixedEventIdentity(from = Date.UTC(2026, 6, 1)): {
  now: () => IsoUtcTimestamp;
  createEventId: () => EventId;
} {
  let ids = 0;
  let seconds = 0;
  return {
    createEventId: () => `evt_${String(++ids).padStart(26, "0")}` as EventId,
    now: () => new Date(from + 1000 * seconds++ + 123).toISOString() as IsoUtcTimestamp,
  };
}

export async function openRecordedIncumbent(
  config: Readonly<{
    /** The spec's `import.meta.url`. The file is named after it. */
    spec: string;
    major: number;
    source: PgTransactionalPool;
    native: PgTransactionalPool;
    /** Absent once the group's TypeScript is gone. */
    incumbent?: PgTransactionalPool;
    mode?: string;
  }>,
): Promise<RecordedIncumbent> {
  const mode = config.mode ?? process.env[recordEnvironment] ?? "";
  if (!["", "write", "alone"].includes(mode)) throw new Error(`${recordEnvironment} is write, alone or not set.`);
  const spec = fileURLToPath(config.spec);
  const file = spec.replace(/\.test\.ts$/u, "") + ".recorded.txt";
  if (file === spec + ".recorded.txt") throw new Error("A recorded parity spec is a .test.ts file.");
  const title = `# What ${basename(spec)} has to leave behind. Written by that spec.`;
  const { incumbent } = config;
  const alone = mode === "alone" || !incumbent;
  const author = incumbent ? "TypeScript" : "the native side";
  const again = incumbent
    ? "If the spec or its TypeScript changed on purpose, record it again on PostgreSQL 16 and 18."
    : "If the change is intended, record it from the native side on PostgreSQL 16 and 18, and read the diff.";
  /** Writes the record from the native side, with what the last one says TypeScript returned. */
  const accepts = !incumbent && mode === "write";
  const kept = existsSync(file) ? parseRecord(readFileSync(file, "utf8"), title, again) : undefined;
  if (alone && !kept) throw new Error(`${basename(file)} is missing: nothing was recorded.`);
  if (alone && !accepts && !isDeepStrictEqual(kept!.majors, majors))
    throw new Error(`${basename(file)} was recorded on PostgreSQL ${kept!.majors.join(" and ")} only.`);
  const { rows: zone } = await config.source.query<{ utc: boolean }>("SELECT extract(timezone FROM now())=0 AS utc");
  if (!zone[0]?.utc) throw new Error("A recorded parity spec needs a server in UTC: its rows hold times as text.");

  const entries: Entry[] = [];
  const mended = new Set<number>();
  const labels = new Set(["end"]);
  let running = 0;

  const begin = (head: string): Entry => {
    const entry: Entry = { head };
    const at = entries.push(entry) - 1;
    if (accepts) {
      // The same statement sent for the third time has the third answer. A run is found without its source events.
      const sent = (held: Entry) => nameOf(held.head) === nameOf(head);
      const old = kept!.entries.filter(sent)[entries.filter(sent).length - 1];
      // A run that is new has no result yet. Where the spec looks at one, it has to be put into the file before.
      if (old || head.startsWith(heading)) entry.outcome = old?.outcome ?? { kind: "value", value: "null" };
    } else if (alone) {
      const recorded = kept!.entries[at];
      if (recorded?.head !== head)
        throw new Error(`The record has "${recorded?.head ?? "nothing more"}" where the spec has "${head}". ${again}`);
      entry.outcome = recorded.outcome!;
    }
    return entry;
  };
  /** The source events so far: a changed fixture is told as one, and not as a difference between the runtimes. */
  const sourceEvents = async () => {
    const { rows } = await config.source.query<{ events: string; digest: string }>(
      `SELECT count(*)::text AS events,left(md5(coalesce(string_agg(md5(concat_ws('|',global_position,event_id,stream_id,
        stream_version,tenant_id,event_type,CASE WHEN global_position=ANY($1::bigint[]) THEN 'mended' ELSE payload::text END,
        metadata::text,occurred_at,recorded_at,performed_by_user_id,for_account_id,trace_id,span_id,parent_span_id,
        trace_state)),'' ORDER BY global_position),'')),8) AS digest FROM event_store_events`,
      [[...mended]],
    );
    return `after ${rows[0]!.events} events ${rows[0]!.digest}`;
  };

  async function query<Row>(sql: string, values: readonly unknown[] = []): Promise<PgQueryResult<Row>> {
    if (running > 0) return incumbent!.query<Row>(sql, values);
    const entry = begin(statementName(sql, values));
    const reads = /^\s*(?:select|with)\b/iu.test(sql) && !/\b(?:insert|update|delete)\b/iu.test(sql);
    // What changes TypeScript's database changes the native one in a statement of its own.
    if (accepts && !reads) entry.outcome ??= { kind: "rows", rows: [], changed: null };
    const database = accepts ? (reads ? config.native : undefined) : alone ? undefined : incumbent;
    if (database)
      try {
        const { rows, rowCount } = answerOf(await database.query<Row>(sql, values));
        entry.outcome = { kind: "rows", rows: rows.map(toText), changed: rows.length > 0 ? null : (rowCount ?? null) };
      } catch (error) {
        entry.outcome = { kind: "threw", message: messageOf(error) };
        throw error;
      }
    const outcome = entry.outcome!;
    if (outcome.kind === "threw") throw new Error(outcome.message);
    if (outcome.kind !== "rows") throw new Error(`The record of "${entry.head}" holds no rows.`);
    return { rows: outcome.rows.map((row) => fromText(row) as Row), rowCount: outcome.changed ?? outcome.rows.length };
  }

  return {
    alone,
    pool: {
      connect: async () => {
        if (!incumbent) throw new Error("TypeScript's database is gone: nothing can be written to it.");
        return incumbent.connect();
      },
      query: query as PgTransactionalPool["query"],
    },
    mended: (globalPosition) => void mended.add(globalPosition),
    async ran<T>(label: string, work: () => Promise<T>): Promise<T> {
      if (!/^[\w .-]+$/u.test(label) || labels.has(label)) throw new Error(`"${label}" cannot name another run.`);
      labels.add(label);
      const entry = begin(`${heading}${label}, ${await sourceEvents()}`);
      if (!alone) {
        running++;
        try {
          entry.outcome = { kind: "value", value: toText(await work()) };
        } catch (error) {
          entry.outcome = { kind: "threw", message: messageOf(error) };
          throw error;
        } finally {
          running--;
        }
      }
      const outcome = entry.outcome!;
      if (outcome.kind === "threw") throw new Error(outcome.message);
      if (outcome.kind !== "value") throw new Error(`The record of "${entry.head}" holds no result.`);
      return fromText(outcome.value) as T;
    },
    async finish(eventTypes) {
      const { rows } = await config.source.query<{ type: string; events: string }>(
        `SELECT event_type AS type,count(*)::text AS events FROM event_store_events WHERE event_type=ANY($1)
          GROUP BY event_type ORDER BY event_type COLLATE "C"`,
        [eventTypes],
      );
      begin(`${heading}end, ${await sourceEvents()}`).outcome = { kind: "value", value: "null" };
      const missing = eventTypes.filter((type) => !rows.some((row) => row.type === type));
      if (missing.length > 0) throw new Error(`The spec has no event of ${missing.join(", ")}.`);
      const now = { types: rows.map((row) => `${row.type} ${row.events}`), entries };
      const body = renderBody(now);
      const before = kept && renderBody(kept);
      const differs = before !== undefined && body !== before;
      const other = kept?.majors.length === 1 && kept.majors[0] !== config.major && kept.author === author;
      // A whole record that says something else is begun anew. Half of one has to be met by the other server.
      if (differs && (mode !== "write" || other))
        throw new Error(
          `${basename(file)} ${firstDifference(before, body)} ${other ? `PostgreSQL ${kept.majors[0]} wrote it.` : again}`,
        );
      const whole = kept?.majors.length === majors.length;
      if (mode !== "write" || (whole && !differs && kept.author !== author)) return;
      const written = majors.filter((major) => major === config.major || (!differs && kept?.majors.includes(major)));
      writeFileSync(file, `${title}\nfrom ${author} on PostgreSQL ${written.join(" ")}\n${body}`);
    },
  };
}

/** node-postgres answers several statements that are sent as one text with a list, which its types do not say. */
function answerOf<Row>(
  sent: PgQueryResult<Row> | readonly PgQueryResult<Row>[],
): Pick<PgQueryResult<Row>, "rows" | "rowCount"> {
  if (!("length" in sent)) return sent;
  if (sent.some(({ rows }) => rows.length > 0))
    throw new Error("Send a statement that returns rows by itself: the record keeps one answer.");
  return { rows: [], rowCount: sent.reduce((changed, { rowCount }) => changed + (rowCount ?? 0), 0) };
}

/** An entry's name without the source events it came after. */
const nameOf = (head: string) => head.replace(/, after \d+ events \w+$/u, "");

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What a statement does to which table, and a digest of its text and values. */
function statementName(sql: string, values: readonly unknown[]): string {
  const text = sql.replace(/\s+/gu, " ").trim();
  const verb = /^\w+/u.exec(text)?.[0].toLowerCase() ?? "statement";
  const table = /\b(?:from|into|update|table|function|trigger)\s+"?([a-z_][a-z0-9_]*)/iu.exec(text)?.[1] ?? "nothing";
  const digest = createHash("sha256").update(text).update(toText(values)).digest("hex").slice(0, 8);
  return `${verb} ${table} ${digest}`;
}

/** JSON in one line, with the values of a row that JSON has no form for. */
function toText(value: unknown): string {
  const plain = (held: unknown): unknown => {
    if (held === undefined) return { $: "undefined" };
    if (typeof held === "bigint") return { $: "bigint", is: String(held) };
    if (held instanceof Date) return { $: "date", is: held.toISOString() };
    if (Buffer.isBuffer(held)) return { $: "bytes", is: held.toString("hex") };
    if (Array.isArray(held)) return held.map(plain);
    if (held === null || typeof held !== "object") {
      if (
        typeof held === "function" ||
        typeof held === "symbol" ||
        (typeof held === "number" && !Number.isFinite(held))
      )
        throw new Error("This result cannot be recorded.");
      return held;
    }
    if ("$" in held) throw new Error("This result cannot be recorded.");
    return Object.fromEntries(Object.entries(held).map(([name, member]) => [name, plain(member)]));
  };
  return JSON.stringify(plain(value));
}

function fromText(text: string): unknown {
  const real = (held: unknown): unknown => {
    if (Array.isArray(held)) return held.map(real);
    if (held === null || typeof held !== "object") return held;
    const { $: kind, is } = held as { $?: string; is?: string };
    if (kind === "undefined") return undefined;
    if (kind === "bigint") return BigInt(is!);
    if (kind === "date") return new Date(is!);
    if (kind === "bytes") return Buffer.from(is!, "hex");
    return Object.fromEntries(Object.entries(held).map(([name, member]) => [name, real(member)]));
  };
  return real(JSON.parse(text));
}

type Body = Readonly<{ types: readonly string[]; entries: readonly Entry[] }>;

/** Each entry, its rows as they differ from the last answer to the same statement: `= 1-3` are rows one to three there. */
function renderBody({ types, entries }: Body): string {
  const last = new Map<string, readonly string[]>();
  const lines = types.map((type) => `event ${type}`);
  for (const { head, outcome } of entries) {
    if (head.startsWith(heading)) lines.push("");
    lines.push(head);
    if (!outcome) throw new Error(`"${head}" never ended.`);
    if (outcome.kind === "threw") lines.push(`  threw ${JSON.stringify(outcome.message)}`);
    else if (outcome.kind === "value") lines.push(`  ${outcome.value}`);
    else {
      if (outcome.changed) lines.push(`  changed ${outcome.changed}`);
      const before = last.get(head) ?? [];
      last.set(head, outcome.rows);
      let from = 0;
      for (let at = 0; at < outcome.rows.length; ) {
        const first = before.indexOf(outcome.rows[at]!, from);
        if (first < 0) {
          lines.push(`  ${outcome.rows[at++]}`);
          continue;
        }
        from = first;
        while (at < outcome.rows.length && outcome.rows[at] === before[from]) {
          at++;
          from++;
        }
        lines.push(`${same}${first + 1}-${from}`);
      }
    }
  }
  return lines.join("\n") + "\n";
}

function parseRecord(text: string, title: string, again: string): Body & { author: string; majors: readonly number[] } {
  // A checkout may have turned the line ends.
  const [first, server, ...lines] = text.replaceAll("\r\n", "\n").split("\n");
  const unreadable = () => new Error("The record cannot be read. " + again);
  const origin = /^from (TypeScript|the native side) on PostgreSQL ([\d ]+)$/u.exec(server ?? "");
  if (first !== title || !origin || lines.pop() !== "") throw unreadable();
  const last = new Map<string, readonly string[]>();
  const types: string[] = [];
  const entries: Entry[] = [];
  let rows: string[] = [];
  let changed: number | null = null;
  const end = () => {
    const entry = entries.at(-1);
    if (!entry || entry.outcome) return;
    if (entry.head.startsWith(heading)) throw unreadable();
    entry.outcome = { kind: "rows", rows, changed };
    last.set(entry.head, rows);
  };
  for (const line of lines) {
    if (line === "") continue;
    if (line.startsWith("event ") && entries.length === 0) {
      types.push(line.slice("event ".length));
      continue;
    }
    if (!line.startsWith("  ")) {
      end();
      entries.push({ head: line });
      rows = [];
      changed = null;
      continue;
    }
    const entry = entries.at(-1);
    if (!entry || entry.outcome) throw unreadable();
    const told = line.slice(2);
    const range = /^= (\d+)-(\d+)$/u.exec(told);
    if (told.startsWith("threw ")) entry.outcome = { kind: "threw", message: JSON.parse(told.slice(6)) as string };
    else if (entry.head.startsWith(heading)) entry.outcome = { kind: "value", value: told };
    else if (told.startsWith("changed ")) changed = Number(told.slice("changed ".length));
    else if (range) {
      const before = (last.get(entry.head) ?? []).slice(Number(range[1]) - 1, Number(range[2]));
      if (before.length !== Number(range[2]) - Number(range[1]) + 1) throw unreadable();
      rows.push(...before);
    } else rows.push(told);
  }
  end();
  return { types, entries, author: origin[1]!, majors: origin[2]!.split(" ").map(Number) };
}

function firstDifference(before: string, after: string): string {
  const [old, now] = [before.split("\n"), after.split("\n")];
  const at = now.findIndex((line, index) => line !== old[index]);
  const place = at < 0 ? now.length : at;
  const step =
    now
      .slice(0, place + 1)
      .filter((line) => line.startsWith(heading))
      .at(-1) ?? "the start";
  const shown = (line: string | undefined) => (line === undefined ? "nothing more" : line.slice(0, 400));
  return `has, in ${step.replace(heading, "")}:\n${shown(old[place])}\nand this run:\n${shown(now[place])}\n`;
}
