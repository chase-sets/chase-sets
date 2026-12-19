#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { readEnv, readOption } from "./lib/cli-options.mjs";
import { writeJsonRecord } from "./lib/output-file.mjs";
import { postgresClientConfig, postgresFailureFields } from "./lib/postgres-connection.mjs";
import { startDecoder } from "./discovery-category-decode-census.mjs";
import { censusLine } from "./discovery-item-detail-decode-census.mjs";

// Read-only census for the support affected-line-amount group cutover. It
// answers the runner README's census question before the native runner takes
// the group: which stored Ordering line-amount and Payments payment facts the
// native plan (affected-line-amount-runner/examples/affected_line_decode_census.rs)
// would stall on, and which both runners poison or refuse alike. Only counts
// leave the run.
export const SUPPORT_AFFECTED_LINE_DECODE_CENSUS_VERSION = "support-affected-line-decode-census/v1";
// affected-line-amount-runner/src/lib.rs; a test keeps them equal.
export const ORDERING_EVENT_TYPES = Object.freeze(["ordering.order.line-item-amounts-published"]);
export const PAYMENTS_EVENT_TYPES = Object.freeze(["payments.payment-created"]);
const DEFAULT_PAGE_SIZE = 500;
const NATIVE_STALL = "native-stalls:unreadable-payload";
const INCUMBENT_STALL = "incumbent-stalls:payload-not-object";
const REFUSED_WRITE = "refused:write";
const DEFERRED = "deferred";
const OUTCOME = new RegExp(
  `^(?:accepted|${REFUSED_WRITE}|${DEFERRED}|${NATIVE_STALL}|${INCUMBENT_STALL}|(?:stalls|poisons):[A-Za-z]{1,40})$`,
  "u",
);
const LITERAL = /^[a-z.-]+$/u;
const typeList = (types) =>
  types
    .map((type) => {
      if (!LITERAL.test(type)) throw new Error("census event type invalid");
      return `'${type}'`;
    })
    .join(", ");

// The 1-based position of the first line item whose amount node-postgres binds
// as text (a string, number or boolean) that does not parse as the target's
// numeric(12, 2) (support-requests/integrations/source/source-schema.ts). The
// write refuses it on both runners. Objects and arrays are left to the
// decoder, which stalls on them first.
export const FIRST_INVALID_AMOUNT_SQL = `(SELECT min(item.ordinality)
  FROM jsonb_array_elements(CASE WHEN jsonb_typeof(payload -> 'lineItems') = 'array' THEN payload -> 'lineItems' ELSE '[]'::jsonb END)
    WITH ORDINALITY AS item(value, ordinality)
  WHERE jsonb_typeof(item.value) = 'object'
    AND jsonb_typeof(item.value -> 'amount') IN ('string', 'number', 'boolean')
    AND NOT pg_input_is_valid(item.value ->> 'amount', 'numeric(12, 2)'))`;

// One ordered pass per source through a cursor in its read-only snapshot: the
// decoder needs each source's global order to defer a quarantined stream's
// later facts. The order names the table's bigint column: the bare name would
// sort the text output column instead.
export const ORDERING_CURSOR_SQL = `DECLARE affected_line_census NO SCROLL CURSOR FOR
SELECT global_position::text AS global_position, event_type, stream_id, payload::text AS payload,
  (${FIRST_INVALID_AMOUNT_SQL})::text AS first_invalid_amount
FROM event_store_events
WHERE event_type IN (${typeList(ORDERING_EVENT_TYPES)})
ORDER BY event_store_events.global_position`;
export const PAYMENTS_CURSOR_SQL = `DECLARE affected_line_census NO SCROLL CURSOR FOR
SELECT global_position::text AS global_position, event_type, stream_id, payload::text AS payload,
  NULL::text AS first_invalid_amount
FROM event_store_events
WHERE event_type IN (${typeList(PAYMENTS_EVENT_TYPES)})
ORDER BY event_store_events.global_position`;
const HEAD_SQL = "SELECT COALESCE(max(global_position), 0)::text AS head FROM event_store_events";
// Both page reads refuse a metadata value that is not an object or null.
const metadataSql = (types) => `SELECT count(*)::text AS events
FROM event_store_events
WHERE event_type IN (${typeList(types)})
  AND jsonb_typeof(metadata) NOT IN ('object', 'null')`;

export function parseSupportAffectedLineDecodeCensusArgs(argv, env = process.env) {
  return {
    environment: readOption(argv, "--environment") ?? readEnv("SUPPORT_AFFECTED_LINE_CENSUS_ENVIRONMENT", env),
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
    outPath:
      readOption(argv, "--out") ?? "artifacts/support-affected-line-census/support-affected-line-decode-census.json",
    decoder: readOption(argv, "--decoder"),
    pageSize: Number(readOption(argv, "--page-size") ?? DEFAULT_PAGE_SIZE),
    orderingUrl: readEnv("DATABASE_URL_ORDERING", env),
    paymentsUrl: readEnv("DATABASE_URL_PAYMENTS", env),
  };
}

export function validateSupportAffectedLineDecodeCensusOptions(options) {
  const errors = [];
  if (!["staging", "production"].includes(options.environment)) {
    errors.push("--environment must be staging or production.");
  }
  if (Number.isNaN(Date.parse(options.checkedAt ?? ""))) errors.push("--checked-at must be an ISO timestamp.");
  if (typeof options.decoder !== "string" || !isAbsolute(options.decoder)) {
    errors.push("--decoder must be the absolute path of the built census decoder.");
  }
  if (!Number.isInteger(options.pageSize) || options.pageSize < 1 || options.pageSize > 5000) {
    errors.push("--page-size must be an integer from 1 to 5000.");
  }
  if (!options.orderingUrl) errors.push("DATABASE_URL_ORDERING is required.");
  if (!options.paymentsUrl) errors.push("DATABASE_URL_PAYMENTS is required.");
  return errors;
}

const invalidRow = () => Object.assign(new Error("census row invalid"), { classification: "census-row-invalid" });

const count = (value) => {
  const n = Number(value ?? Number.NaN);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw Object.assign(new Error("census count invalid"), { classification: "census-row-invalid" });
  }
  return n;
};

/** The decoder's line: the shared census line plus the SQL amount verdict. */
export function affectedLineCensusLine(row) {
  const raw = row.first_invalid_amount;
  if (raw !== null && (typeof raw !== "string" || !/^[1-9]\d{0,8}$/u.test(raw))) throw invalidRow();
  // Validates the row and frames the stored payload.
  const payload = censusLine(row).split("\t").slice(1).join("\t");
  const header = {
    type: row.event_type,
    streamId: row.stream_id,
    firstInvalidAmount: raw === null ? null : Number(raw),
  };
  return `${JSON.stringify(header)}\t${payload}`;
}

/**
 * Streams one source's subscribed facts in global order in one
 * repeatable-read, read-only transaction, always rolled back.
 */
export async function readSourceFacts(client, { cursorSql, eventTypes, pageSize, write }) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL statement_timeout = '300s'");
    const head = (await client.query(HEAD_SQL)).rows[0]?.head ?? "0";
    const metadataNotObject = count((await client.query(metadataSql(eventTypes))).rows[0]?.events);
    await client.query(cursorSql);
    let last = "0";
    let events = 0;
    for (;;) {
      const { rows } = await client.query(`FETCH FORWARD ${pageSize} FROM affected_line_census`);
      for (const row of rows) {
        if (!eventTypes.includes(row.event_type)) throw invalidRow();
        // Global order is the decoder's premise; refuse anything else.
        if (events > 0 && !(BigInt(row.global_position) > BigInt(last))) {
          throw Object.assign(new Error("census row out of order"), { classification: "census-row-invalid" });
        }
        await write(affectedLineCensusLine(row));
        events += 1;
        last = row.global_position;
      }
      if (rows.length < pageSize) break;
    }
    return { head, events, lastPosition: last, metadataNotObject };
  } finally {
    await client.query("ROLLBACK").catch(() => {});
  }
}

export function parseDecoderReport(text, expectedEvents) {
  const refuse = () => {
    throw Object.assign(new Error("census decoder report invalid"), { classification: "census-report-invalid" });
  };
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    refuse();
  }
  if (!report || typeof report !== "object" || Object.keys(report).sort().join() !== "classes,events") refuse();
  if (report.events !== expectedEvents || !Array.isArray(report.classes)) refuse();
  const types = [...ORDERING_EVENT_TYPES, ...PAYMENTS_EVENT_TYPES];
  const seen = new Set();
  let total = 0;
  const classes = report.classes.map((entry) => {
    const plain = entry?.outcome === "accepted";
    const keys = plain ? "eventType,events,outcome" : "eventType,events,outcome,streams";
    if (!entry || typeof entry !== "object" || Object.keys(entry).sort().join() !== keys) refuse();
    if (!types.includes(entry.eventType) || !OUTCOME.test(entry.outcome)) refuse();
    if (!Number.isSafeInteger(entry.events) || entry.events < 1) refuse();
    if (!plain && (!Number.isSafeInteger(entry.streams) || entry.streams < 1 || entry.streams > entry.events)) refuse();
    const key = `${entry.eventType} ${entry.outcome}`;
    if (seen.has(key)) refuse();
    seen.add(key);
    total += entry.events;
    return plain
      ? { eventType: entry.eventType, outcome: entry.outcome, events: entry.events }
      : { eventType: entry.eventType, outcome: entry.outcome, events: entry.events, streams: entry.streams };
  });
  if (total !== expectedEvents) refuse();
  return { classes };
}

export function buildSupportAffectedLineDecodeCensus({ environment, checkedAt, decoderSha256, reads, report, error }) {
  const classes = report?.classes ?? [];
  const sum = (filter) => classes.filter(filter).reduce((total, entry) => total + entry.events, 0);
  const stalls = sum((entry) => entry.outcome.startsWith("stalls:"));
  const poisons = sum((entry) => entry.outcome.startsWith("poisons:"));
  const refusedWrites = sum((entry) => entry.outcome === REFUSED_WRITE);
  const deferred = sum((entry) => entry.outcome === DEFERRED);
  const nativeStalls = sum((entry) => entry.outcome === NATIVE_STALL);
  const incumbentStalls = sum((entry) => entry.outcome === INCUMBENT_STALL);
  const metadataNotObject = (reads?.ordering?.metadataNotObject ?? 0) + (reads?.payments?.metadataNotObject ?? 0);
  const events = (reads?.ordering?.events ?? 0) + (reads?.payments?.events ?? 0);
  let result = "clean";
  if (error) result = "failure";
  else if (stalls + nativeStalls > 0) result = "divergent";
  // Both page reads refuse a non-object payload or metadata alike, and both
  // runners quarantine a poisoned stream or a refused write and defer its
  // later facts.
  else if (poisons + refusedWrites + deferred + incumbentStalls + metadataNotObject > 0) {
    result = "incumbent-also-refuses";
  }
  const source = (read, context) => ({
    context,
    relation: "event_store_events",
    snapshotHeadPosition: read?.head ?? null,
    lastScannedPosition: read?.lastPosition ?? null,
    events: read?.events ?? 0,
  });
  return {
    schemaVersion: SUPPORT_AFFECTED_LINE_DECODE_CENSUS_VERSION,
    environment,
    checkedAt,
    mode: "read-only-repeatable-read",
    sources: {
      ordering: { ...source(reads?.ordering, "ordering"), eventTypes: [...ORDERING_EVENT_TYPES] },
      payments: { ...source(reads?.payments, "payments"), eventTypes: [...PAYMENTS_EVENT_TYPES] },
    },
    decoder: { sha256: decoderSha256 ?? null },
    interpretation: {
      accepted: "accepted facts bind and write what the incumbent writes",
      stalls:
        "stalls:<field> is a value node-postgres binds as JSON text or an array literal, or line items or order ids stored as a string; the native member stalls at it until an operator hands the group back, where the incumbent writes the text (or, for an amount, has the write refused and quarantines the stream)",
      poisons:
        "poisons:<field> is a read that throws in the incumbent (a property of null, a value that is not iterable, a currency that is not a string); both runners quarantine the stream",
      refusedWrites:
        "refused:write is a line item or order id written before any stop whose write the target refuses on both runners: a null order, line or amount, or an amount that does not parse as numeric(12, 2); a repeated line in one fact can be over-reported",
      deferred: "deferred is a later fact in a stream its member quarantined; both runners defer it",
      halts:
        "a quarantined Ordering order also halts a later Payments fact for that order on both runners; the census does not follow that across members",
      wholePass:
        "native-stalls:unreadable-payload blocks the native pass only; incumbent-stalls:payload-not-object and metadataNotObject are refused by both page reads alike",
      counts: "metadataNotObject is counted in SQL and overlaps the decoder's classes, including accepted",
    },
    redaction: {
      excludes: [
        "payload values",
        "stream ids",
        "event ids",
        "order, line and payment ids",
        "amounts and currencies",
        "connection strings",
        "secrets",
      ],
    },
    summary: {
      events,
      accepted: events - stalls - poisons - refusedWrites - deferred - nativeStalls - incumbentStalls,
      stalls,
      poisons,
      refusedWrites,
      deferred,
      nativeStalls,
      incumbentStalls,
      metadataNotObject,
    },
    classes,
    ...(error ? { error } : {}),
    result,
  };
}

export async function runSupportAffectedLineDecodeCensus(options, dependencies = {}) {
  const connect =
    dependencies.connect ??
    (async (url) => {
      const client = new pg.Client(postgresClientConfig(url));
      // A server-side termination between fetches surfaces through the next
      // query; without a listener it would crash the process instead.
      client.on("error", () => {});
      await client.connect();
      return client;
    });
  const base = { environment: options.environment, checkedAt: options.checkedAt };
  let decoder;
  const clients = [];
  try {
    base.decoderSha256 = createHash("sha256")
      .update(await (dependencies.readDecoder ?? readFile)(options.decoder))
      .digest("hex");
    decoder = (dependencies.startDecoder ?? startDecoder)(options.decoder);
    const write = (line) => decoder.write(line);
    const reads = {};
    // Ordering's member runs first in the group, then Payments'.
    for (const [name, url, cursorSql, eventTypes] of [
      ["ordering", options.orderingUrl, ORDERING_CURSOR_SQL, ORDERING_EVENT_TYPES],
      ["payments", options.paymentsUrl, PAYMENTS_CURSOR_SQL, PAYMENTS_EVENT_TYPES],
    ]) {
      const client = await connect(url);
      clients.push(client);
      reads[name] = await readSourceFacts(client, { cursorSql, eventTypes, pageSize: options.pageSize, write });
    }
    const report = parseDecoderReport(await decoder.finish(), reads.ordering.events + reads.payments.events);
    return buildSupportAffectedLineDecodeCensus({ ...base, reads, report });
  } catch (error) {
    decoder?.abort();
    return buildSupportAffectedLineDecodeCensus({ ...base, error: postgresFailureFields(error) });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
  }
}

async function main(argv, env = process.env) {
  const options = parseSupportAffectedLineDecodeCensusArgs(argv, env);
  const errors = validateSupportAffectedLineDecodeCensusOptions(options);
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    return 1;
  }
  const record = await runSupportAffectedLineDecodeCensus(options);
  await writeJsonRecord(options.outPath, record);
  if (record.result === "clean") return 0;
  return record.result === "failure" ? 1 : 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
