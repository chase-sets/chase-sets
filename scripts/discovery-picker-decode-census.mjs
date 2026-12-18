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

// Read-only census of the stored Collections events the Discovery Saved List
// picker projection consumes, classified by the runner's envelope rule and the
// native decoder (saved-list-picker-projection/examples/picker_decode_census.rs).
// It answers one cutover question: which stored events would the native runner
// refuse where the TypeScript projection applies them? Only counts leave the run.
export const DISCOVERY_PICKER_DECODE_CENSUS_VERSION = "discovery-picker-decode-census/v1";
// saved-list-picker-runner/src/lib.rs EVENT_TYPES; a test keeps them equal.
export const PICKER_EVENT_TYPES = Object.freeze([
  "collections.saved-list.created",
  "collections.saved-list.details-changed",
  "collections.saved-list.archived",
  "collections.saved-list.visibility-changed",
  "collections.saved-list.cover-changed",
  "collections.saved-list.line-added",
  "collections.saved-list.line-changed",
  "collections.saved-list.line-removed",
  "collections.saved-list.line-reordered",
]);
const DEFAULT_PAGE_SIZE = 500;
// Stalls stop a whole projection rather than one stream: the native runner's
// page read cannot parse the payload, or the incumbent's page read refuses a
// payload that is not a JSON object (event-store.ts toJsonObject).
const NATIVE_STALL = "native-stalls:unreadable-payload";
const INCUMBENT_STALL = "incumbent-stalls:payload-not-object";
const OUTCOME = new RegExp(
  `^(?:accepted|deferred|${NATIVE_STALL}|${INCUMBENT_STALL}|refused:(?:wrong-stream|[A-Za-z]{1,40}:[a-z0-9-]{1,40}))$`,
  "u",
);
const LITERAL = /^[a-z.-]+$/u;

// One ordered pass through a cursor in the read-only snapshot: the decoder
// needs per-stream order to defer a quarantined stream's later events, and a
// cursor avoids re-scanning per page. The event types are fixed constants.
const CURSOR_SQL = `DECLARE picker_census NO SCROLL CURSOR FOR
SELECT global_position::text AS global_position, event_type, stream_id, stream_version::text AS stream_version, payload::text AS payload
FROM event_store_events
WHERE event_type IN (${PICKER_EVENT_TYPES.map((type) => {
  if (!LITERAL.test(type)) throw new Error("census event type invalid");
  return `'${type}'`;
}).join(", ")})
-- The table's bigint column: the bare name sorts the text output column.
ORDER BY event_store_events.global_position`;
const HEAD_SQL = "SELECT COALESCE(max(global_position), 0)::text AS head FROM event_store_events";
// The incumbent's page read also refuses a metadata value that is not an
// object (a JSON null reads as {}); the native runner never reads metadata.
const METADATA_SQL = `SELECT count(*)::text AS events
FROM event_store_events
WHERE event_type IN (${PICKER_EVENT_TYPES.map((type) => `'${type}'`).join(", ")})
  AND jsonb_typeof(metadata) NOT IN ('object', 'null')`;

// The incumbent (integrations/collections/projection.ts) binds these through
// node-postgres into text parameters, so a number, boolean, object or array is
// coerced to text and applied.
const TEXT_FIELDS = new Set(["ownerAccountId", "title", "lineId"]);
// Bound into timestamptz columns, so the server parses the coerced text.
const TIMESTAMP_FIELDS = new Set(["createdAt", "changedAt", "archivedAt", "addedAt"]);
const MISSING = new Set(["null", "absent"]);
const CREATED = "collections.saved-list.created";

/**
 * What the incumbent TypeScript projection does with an event the native
 * runner refuses. Each mapped shape was run through the incumbent handlers on
 * PostgreSQL 18, with and without an existing list row. A typed parameter that
 * cannot parse its text fails at bind (22P02, 22003, 22007), a missing value on
 * an INSERT fails NOT NULL (23502), and a foreign stream prefix throws; the
 * runtime classifies all of them as permanent, so they poison whatever else the
 * event carries. `ts-applies` is an upper bound: a later field could still
 * poison the event. A missing value on an UPDATE fails only when the list row
 * exists, and a number's text may or may not read as a timestamp (20240101
 * does), so those are `unknown` and must be inspected before cutover.
 */
export function incumbentOutcome(eventType, outcome) {
  const poisons = "ts-poisons";
  const applies = "ts-applies";
  if (outcome === "refused:wrong-stream") return poisons;
  const [, field, shape] = outcome.split(":");
  if (field === "streamVersion" && shape === "integer-out-of-int32") return poisons;
  if (TEXT_FIELDS.has(field)) {
    if (["int32", "integer-out-of-int32", "fraction", "boolean", "object", "array"].includes(shape)) return applies;
    if (MISSING.has(shape) && eventType === CREATED) return poisons;
  }
  if (TIMESTAMP_FIELDS.has(field)) {
    if (["boolean", "object", "array"].includes(shape)) return poisons;
    if (MISSING.has(shape) && eventType === CREATED) return poisons;
  }
  if (field === "trackedQuantity") {
    if (shape === "integer-text") return applies;
    if (
      [
        "integer-text-out-of-int32",
        "text",
        "blank-text",
        "fraction",
        "integer-out-of-int32",
        "boolean",
        "object",
        "array",
      ].includes(shape)
    )
      return poisons;
  }
  return "unknown";
}

export function parseDiscoveryPickerDecodeCensusArgs(argv, env = process.env) {
  return {
    environment: readOption(argv, "--environment") ?? readEnv("DISCOVERY_PICKER_CENSUS_ENVIRONMENT", env),
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
    outPath: readOption(argv, "--out") ?? "artifacts/discovery-picker-census/discovery-picker-decode-census.json",
    decoder: readOption(argv, "--decoder"),
    pageSize: Number(readOption(argv, "--page-size") ?? DEFAULT_PAGE_SIZE),
    databaseUrl: readEnv("DATABASE_URL_COLLECTIONS", env),
  };
}

export function validateDiscoveryPickerDecodeCensusOptions(options) {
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
  if (!options.databaseUrl) errors.push("DATABASE_URL_COLLECTIONS is required.");
  return errors;
}

/** A JSON header, a tab, then the stored jsonb text untouched so no number is rounded. */
export function censusLine(row) {
  // jsonb text output escapes control characters, so a raw line break means the
  // row is not jsonb text and would split the decoder's line framing.
  if (
    typeof row.payload !== "string" ||
    /[\r\n]/u.test(row.payload) ||
    ![row.global_position, row.stream_version].every((value) => typeof value === "string" && /^-?\d+$/u.test(value))
  ) {
    throw Object.assign(new Error("census row invalid"), { classification: "census-row-invalid" });
  }
  const header = { type: row.event_type, streamId: row.stream_id, streamVersion: row.stream_version };
  return `${JSON.stringify(header)}\t${row.payload}\n`;
}

/**
 * Streams every consumed Collections event in global order in one
 * repeatable-read, read-only transaction. The transaction is always rolled
 * back: nothing is written.
 */
export async function readCollectionsEvents(client, { pageSize, write }) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL statement_timeout = '300s'");
    const head = (await client.query(HEAD_SQL)).rows[0]?.head ?? "0";
    const metadataNotObject = Number((await client.query(METADATA_SQL)).rows[0]?.events ?? Number.NaN);
    if (!Number.isSafeInteger(metadataNotObject) || metadataNotObject < 0) {
      throw Object.assign(new Error("census metadata count invalid"), { classification: "census-row-invalid" });
    }
    await client.query(CURSOR_SQL);
    let last = "0";
    let events = 0;
    for (;;) {
      const { rows } = await client.query(`FETCH FORWARD ${pageSize} FROM picker_census`);
      for (const row of rows) {
        await write(censusLine(row));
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
  if (!report || typeof report !== "object" || Object.keys(report).sort().join() !== "classes,events,refusedStreams")
    refuse();
  if (report.events !== expectedEvents || !Array.isArray(report.classes)) refuse();
  if (
    !Number.isSafeInteger(report.refusedStreams) ||
    report.refusedStreams < 0 ||
    report.refusedStreams > expectedEvents
  )
    refuse();
  const seen = new Set();
  let total = 0;
  const classes = report.classes.map((entry) => {
    const accepted = entry?.outcome === "accepted";
    const keys = accepted ? "eventType,events,outcome" : "eventType,events,outcome,streams";
    if (!entry || typeof entry !== "object" || Object.keys(entry).sort().join() !== keys) refuse();
    if (!PICKER_EVENT_TYPES.includes(entry.eventType) || !OUTCOME.test(entry.outcome)) refuse();
    if (!Number.isSafeInteger(entry.events) || entry.events < 1) refuse();
    if (!accepted && (!Number.isSafeInteger(entry.streams) || entry.streams < 1 || entry.streams > entry.events))
      refuse();
    const key = entry.eventType + " " + entry.outcome;
    if (seen.has(key)) refuse();
    seen.add(key);
    total += entry.events;
    if (accepted) return { eventType: entry.eventType, outcome: entry.outcome, events: entry.events };
    const classified = {
      eventType: entry.eventType,
      outcome: entry.outcome,
      events: entry.events,
      streams: entry.streams,
    };
    return entry.outcome.startsWith("refused:")
      ? { ...classified, incumbent: incumbentOutcome(entry.eventType, entry.outcome) }
      : classified;
  });
  if (total !== expectedEvents) refuse();
  // Each stream is quarantined by the native runner's first refusal, which may
  // sit inside an incumbent stall (a non-object payload the plan refuses), so
  // quarantined streams never exceed those events.
  const sum = (filter) => classes.filter(filter).reduce((acc, entry) => acc + entry.events, 0);
  const refusedEvents = sum((entry) => entry.outcome.startsWith("refused:"));
  const quarantining = refusedEvents + sum((entry) => entry.outcome === INCUMBENT_STALL);
  // Every refusal quarantines a stream not yet quarantined, so each refused
  // class covers as many streams as events and nothing defers without one.
  if (report.refusedStreams > quarantining || report.refusedStreams < refusedEvents) refuse();
  if (classes.some((entry) => entry.outcome.startsWith("refused:") && entry.streams !== entry.events)) refuse();
  if (report.refusedStreams === 0 && classes.some((entry) => entry.outcome === "deferred")) refuse();
  return { classes, refusedStreams: report.refusedStreams };
}

export function buildDiscoveryPickerDecodeCensus({ environment, checkedAt, decoderSha256, read, report, error }) {
  const classes = report?.classes ?? [];
  const sum = (filter) => classes.filter(filter).reduce((total, entry) => total + entry.events, 0);
  const refused = sum((entry) => entry.outcome.startsWith("refused:"));
  const deferred = sum((entry) => entry.outcome === "deferred");
  const nativeStalls = sum((entry) => entry.outcome === NATIVE_STALL);
  const incumbentStalls = sum((entry) => entry.outcome === INCUMBENT_STALL);
  const metadataNotObject = read?.metadataNotObject ?? 0;
  const stalls = nativeStalls + incumbentStalls + metadataNotObject;
  const divergent = sum((entry) => entry.incumbent === "ts-applies" || entry.incumbent === "unknown");
  const events = read?.events ?? 0;
  let result = "clean";
  if (error) result = "failure";
  else if (divergent > 0 || stalls > 0) result = "divergent";
  else if (refused > 0) result = "incumbent-also-refuses";
  return {
    schemaVersion: DISCOVERY_PICKER_DECODE_CENSUS_VERSION,
    environment,
    checkedAt,
    mode: "read-only-repeatable-read",
    source: {
      context: "collections",
      relation: "event_store_events",
      eventTypes: [...PICKER_EVENT_TYPES],
      snapshotHeadPosition: read?.head ?? null,
      lastScannedPosition: read?.lastPosition ?? null,
    },
    decoder: { sha256: decoderSha256 ?? null },
    interpretation: {
      deferred:
        "events after the native runner quarantines their stream, at its first refusal or at a non-object payload its plan refuses (counted under incumbent-stalls, not refused); the native runner would hold them behind that quarantine",
      incumbent:
        "ts-applies: the TypeScript projection applies the event; ts-poisons: it quarantines it too; unknown: not characterized",
      stalls:
        "native-stalls:unreadable-payload blocks the native pass, not one stream: its page read cannot parse the payload, which the incumbent reads; incumbent-stalls:payload-not-object and metadataNotObject block the incumbent's pass at that event today, while the native runner plans the payload and never reads metadata",
      stallPriority:
        "a non-object payload is counted under incumbent-stalls even in an already quarantined stream, since it stops the incumbent's whole pass",
      divergence:
        "refusedWhereIncumbentAppliesOrUnknown counts refused events only; events deferred behind them are not attributed",
      scope:
        "accepted events still bind their timestamps and identifiers as text; a value PostgreSQL cannot parse is rejected by both runners alike and is not counted here",
    },
    redaction: {
      excludes: [
        "payload values",
        "stream ids",
        "event ids",
        "list ids",
        "account ids",
        "connection strings",
        "secrets",
      ],
    },
    summary: {
      events,
      accepted: events - refused - deferred - nativeStalls - incumbentStalls,
      refused,
      deferred,
      refusedStreams: report?.refusedStreams ?? 0,
      refusedWhereIncumbentAppliesOrUnknown: divergent,
      nativeStalls,
      incumbentStalls,
      metadataNotObject,
    },
    classes,
    ...(error ? { error } : {}),
    result,
  };
}

export async function runDiscoveryPickerDecodeCensus(options, dependencies = {}) {
  const connect =
    dependencies.connect ??
    (async () => {
      const client = new pg.Client(postgresClientConfig(options.databaseUrl));
      // A server-side termination between fetches surfaces through the next
      // query; without a listener it would crash the process instead.
      client.on("error", () => {});
      await client.connect();
      return client;
    });
  const base = { environment: options.environment, checkedAt: options.checkedAt };
  let decoder;
  let client;
  try {
    const decoderSha256 = createHash("sha256")
      .update(await (dependencies.readDecoder ?? readFile)(options.decoder))
      .digest("hex");
    base.decoderSha256 = decoderSha256;
    decoder = (dependencies.startDecoder ?? startDecoder)(options.decoder);
    client = await connect();
    const read = await readCollectionsEvents(client, {
      pageSize: options.pageSize,
      write: (line) => decoder.write(line),
    });
    const report = parseDecoderReport(await decoder.finish(), read.events);
    return buildDiscoveryPickerDecodeCensus({ ...base, read, report });
  } catch (error) {
    decoder?.abort();
    return buildDiscoveryPickerDecodeCensus({ ...base, error: postgresFailureFields(error) });
  } finally {
    await client?.end().catch(() => {});
  }
}

async function main(argv, env = process.env) {
  const options = parseDiscoveryPickerDecodeCensusArgs(argv, env);
  const errors = validateDiscoveryPickerDecodeCensusOptions(options);
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    return 1;
  }
  const record = await runDiscoveryPickerDecodeCensus(options);
  await writeJsonRecord(options.outPath, record);
  if (record.result === "clean") return 0;
  return record.result === "failure" ? 1 : 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
