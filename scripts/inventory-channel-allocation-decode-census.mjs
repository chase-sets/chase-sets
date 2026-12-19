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

// Read-only census for the Inventory channel stock allocation cutover. It
// answers one question before the native runner takes the group: which stored
// Inventory facts would the native decoder (channel-allocation-runner/examples/
// channel_allocation_decode_census.rs) stall on, or apply differently from the
// incumbent. Only counts leave the run.
export const INVENTORY_CHANNEL_ALLOCATION_DECODE_CENSUS_VERSION = "inventory-channel-allocation-decode-census/v1";
// channel-allocation-runner/src/lib.rs EVENT_TYPES and STREAM_PREFIXES; a test keeps them equal.
export const CHANNEL_ALLOCATION_EVENT_TYPES = Object.freeze(["inventory.channel-stock-allocation.set"]);
export const CHANNEL_ALLOCATION_STREAM_PREFIX = "inventory.";
const DEFAULT_PAGE_SIZE = 500;
const NATIVE_STALL = "native-stalls:unreadable-payload";
const INCUMBENT_STALL = "incumbent-stalls:payload-not-object";
const ZONE_DEPENDENT = "zone-dependent:set-at";
const OUTCOME = new RegExp(
  `^(?:accepted|${ZONE_DEPENDENT}|${NATIVE_STALL}|${INCUMBENT_STALL}|stalls:[A-Za-z0-9-]{1,40})$`,
  "u",
);
const LITERAL = /^[a-z.-]+$/u;
const TYPE_LIST = CHANNEL_ALLOCATION_EVENT_TYPES.map((type) => {
  if (!LITERAL.test(type)) throw new Error("census event type invalid");
  return `'${type}'`;
}).join(", ");
if (!LITERAL.test(CHANNEL_ALLOCATION_STREAM_PREFIX)) throw new Error("census stream prefix invalid");
// The subscription's stream prefix, narrowed as both runners' page reads narrow it.
const STREAM_CONTEXT = CHANNEL_ALLOCATION_STREAM_PREFIX.split(".")[0];
const SUBSCRIBED = `event_type IN (${TYPE_LIST})
  AND stream_context_name = '${STREAM_CONTEXT}' AND stream_id LIKE '${CHANNEL_ALLOCATION_STREAM_PREFIX}%'`;

// One ordered pass through a cursor in the read-only snapshot.
const CURSOR_SQL = `DECLARE channel_allocation_census NO SCROLL CURSOR FOR
SELECT global_position::text AS global_position, event_type, stream_id, payload::text AS payload
FROM event_store_events
WHERE ${SUBSCRIBED}
-- The table's bigint column: the bare name sorts the text output column.
ORDER BY event_store_events.global_position`;
const HEAD_SQL = "SELECT COALESCE(max(global_position), 0)::text AS head FROM event_store_events";
// The incumbent's page read also refuses a metadata value that is not an
// object (a JSON null reads as {}); the native runner never reads metadata.
const METADATA_SQL = `SELECT count(*)::text AS events
FROM event_store_events
WHERE ${SUBSCRIBED}
  AND jsonb_typeof(metadata) NOT IN ('object', 'null')`;
// Facts whose upsert PostgreSQL itself refuses (inventory_channel_stock_
// allocations' NOT NULL columns, the mode CHECK and set_at timestamptz). Both
// runners bind the same values, so both quarantine the stream alike; the
// decoder only plans binds and cannot see these. A member bound as a scalar
// binds its JSON text, which is what ->> yields; an object member can never
// satisfy the mode CHECK or read as a timestamp. An array member is left out on
// purpose: the decoder already reports it as stalls:array-bind-<member>, a
// divergence (the native runner stalls where the incumbent's array literal
// fails and quarantines), so counting it here too would call it agreement. An
// object member whose text depends on member order is also a decoder stall
// (stalls:object-bind-<member>); it may still count here, but any stall makes
// the result divergent first.
// pg_input_is_valid needs PostgreSQL 16 or later; an older server fails the
// census closed.
const absent = (member) => `coalesce(jsonb_typeof(payload -> '${member}'), 'null') = 'null'`;
export const WRITE_REFUSAL_SQL = `SELECT count(*)::text AS events
FROM event_store_events
WHERE ${SUBSCRIBED}
  AND jsonb_typeof(payload) = 'object'
  AND (${absent("accountId")}
    OR ${absent("inventoryItemId")}
    OR NOT payload ? 'partitions'
    OR ${absent("mode")}
    OR jsonb_typeof(payload -> 'mode') = 'object'
    OR (jsonb_typeof(payload -> 'mode') IN ('string', 'number', 'boolean')
      AND payload ->> 'mode' NOT IN ('shared-pool', 'partitioned'))
    OR ${absent("setAt")}
    OR (jsonb_typeof(payload -> 'setAt') IN ('string', 'number', 'boolean', 'object')
      AND NOT pg_input_is_valid(payload ->> 'setAt', 'timestamptz')))`;

export function parseInventoryChannelAllocationDecodeCensusArgs(argv, env = process.env) {
  return {
    environment: readOption(argv, "--environment") ?? readEnv("INVENTORY_CHANNEL_ALLOCATION_CENSUS_ENVIRONMENT", env),
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
    outPath:
      readOption(argv, "--out") ??
      "artifacts/inventory-channel-allocation-census/inventory-channel-allocation-decode-census.json",
    decoder: readOption(argv, "--decoder"),
    pageSize: Number(readOption(argv, "--page-size") ?? DEFAULT_PAGE_SIZE),
    inventoryUrl: readEnv("DATABASE_URL_INVENTORY", env),
  };
}

export function validateInventoryChannelAllocationDecodeCensusOptions(options) {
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
  if (!options.inventoryUrl) errors.push("DATABASE_URL_INVENTORY is required.");
  return errors;
}

/** A JSON header, a tab, then the stored jsonb text untouched so no number is rounded. */
export function censusLine(row) {
  // jsonb text output escapes control characters, so a raw line break means the
  // row is not jsonb text and would split the decoder's line framing.
  if (
    typeof row.payload !== "string" ||
    typeof row.stream_id !== "string" ||
    !row.stream_id.startsWith(CHANNEL_ALLOCATION_STREAM_PREFIX) ||
    !CHANNEL_ALLOCATION_EVENT_TYPES.includes(row.event_type) ||
    /[\r\n]/u.test(row.payload) ||
    typeof row.global_position !== "string" ||
    !/^\d+$/u.test(row.global_position)
  ) {
    throw Object.assign(new Error("census row invalid"), { classification: "census-row-invalid" });
  }
  return `${JSON.stringify({ type: row.event_type, streamId: row.stream_id })}\t${row.payload}\n`;
}

const count = (value) => {
  const n = Number(value ?? Number.NaN);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw Object.assign(new Error("census count invalid"), { classification: "census-row-invalid" });
  }
  return n;
};

/**
 * Streams every subscribed Inventory fact in global order in one
 * repeatable-read, read-only transaction, always rolled back.
 */
export async function readInventoryFacts(client, { pageSize, write }) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL statement_timeout = '300s'");
    const head = (await client.query(HEAD_SQL)).rows[0]?.head ?? "0";
    const metadataNotObject = count((await client.query(METADATA_SQL)).rows[0]?.events);
    const writeRefusals = count((await client.query(WRITE_REFUSAL_SQL)).rows[0]?.events);
    await client.query(CURSOR_SQL);
    let last = "0";
    let events = 0;
    for (;;) {
      const { rows } = await client.query(`FETCH FORWARD ${pageSize} FROM channel_allocation_census`);
      for (const row of rows) {
        await write(censusLine(row));
        events += 1;
        last = row.global_position;
      }
      if (rows.length < pageSize) break;
    }
    return { head, events, lastPosition: last, metadataNotObject, writeRefusals };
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
  const seen = new Set();
  let total = 0;
  const classes = report.classes.map((entry) => {
    const plain = entry?.outcome === "accepted";
    const keys = plain ? "eventType,events,outcome" : "eventType,events,outcome,streams";
    if (!entry || typeof entry !== "object" || Object.keys(entry).sort().join() !== keys) refuse();
    if (!CHANNEL_ALLOCATION_EVENT_TYPES.includes(entry.eventType) || !OUTCOME.test(entry.outcome)) refuse();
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

export function buildInventoryChannelAllocationDecodeCensus({
  environment,
  checkedAt,
  decoderSha256,
  read,
  report,
  error,
}) {
  const classes = report?.classes ?? [];
  const sum = (filter) => classes.filter(filter).reduce((total, entry) => total + entry.events, 0);
  const stalls = sum((entry) => entry.outcome.startsWith("stalls:"));
  const nativeStalls = sum((entry) => entry.outcome === NATIVE_STALL);
  const incumbentStalls = sum((entry) => entry.outcome === INCUMBENT_STALL);
  const zoneDependent = sum((entry) => entry.outcome === ZONE_DEPENDENT);
  const metadataNotObject = read?.metadataNotObject ?? 0;
  const writeRefusals = read?.writeRefusals ?? 0;
  const events = read?.events ?? 0;
  let result = "clean";
  if (error) result = "failure";
  else if (stalls > 0 || nativeStalls > 0 || incumbentStalls > 0 || metadataNotObject > 0) result = "divergent";
  else if (writeRefusals > 0) result = "incumbent-also-refuses";
  else if (zoneDependent > 0) result = "time-zone-dependent";
  return {
    schemaVersion: INVENTORY_CHANNEL_ALLOCATION_DECODE_CENSUS_VERSION,
    environment,
    checkedAt,
    mode: "read-only-repeatable-read",
    source: {
      context: "inventory",
      relation: "event_store_events",
      eventTypes: [...CHANNEL_ALLOCATION_EVENT_TYPES],
      streamPrefixes: [CHANNEL_ALLOCATION_STREAM_PREFIX],
      snapshotHeadPosition: read?.head ?? null,
      lastScannedPosition: read?.lastPosition ?? null,
    },
    decoder: { sha256: decoderSha256 ?? null },
    interpretation: {
      stalls:
        "stalls:<reason> stops the native group at that fact until an operator hands it back; the README lists what the incumbent does with each shape",
      zoneDependent:
        "zone-dependent:set-at is applied by both runners, but its setAt carries no UTC designator or offset, so both runtimes store the same instant only while their roles share one session TimeZone",
      wholePass:
        "native-stalls:unreadable-payload blocks the native pass; incumbent-stalls:payload-not-object blocks both passes; metadataNotObject blocks the incumbent's pass today",
      writeRefusals:
        "writeRefusals counts facts whose upsert PostgreSQL refuses (a missing id, partitions or setAt, a mode outside the CHECK, or a setAt that is not a timestamptz); both runners quarantine the stream alike",
      counts:
        "metadataNotObject and writeRefusals are counted in SQL and overlap the decoder classes, so those facts are also counted among the decoder's classes, including accepted",
    },
    redaction: {
      excludes: ["payload values", "stream ids", "event ids", "inventory item ids", "connection strings", "secrets"],
    },
    summary: {
      events,
      accepted: events - stalls - nativeStalls - incumbentStalls - zoneDependent,
      zoneDependent,
      stalls,
      nativeStalls,
      incumbentStalls,
      metadataNotObject,
      writeRefusals,
    },
    classes,
    ...(error ? { error } : {}),
    result,
  };
}

export async function runInventoryChannelAllocationDecodeCensus(options, dependencies = {}) {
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
  let client;
  try {
    base.decoderSha256 = createHash("sha256")
      .update(await (dependencies.readDecoder ?? readFile)(options.decoder))
      .digest("hex");
    decoder = (dependencies.startDecoder ?? startDecoder)(options.decoder);
    client = await connect(options.inventoryUrl);
    const read = await readInventoryFacts(client, {
      pageSize: options.pageSize,
      write: (line) => decoder.write(line),
    });
    const report = parseDecoderReport(await decoder.finish(), read.events);
    return buildInventoryChannelAllocationDecodeCensus({ ...base, read, report });
  } catch (error) {
    decoder?.abort();
    return buildInventoryChannelAllocationDecodeCensus({ ...base, error: postgresFailureFields(error) });
  } finally {
    await client?.end().catch(() => {});
  }
}

async function main(argv, env = process.env) {
  const options = parseInventoryChannelAllocationDecodeCensusArgs(argv, env);
  const errors = validateInventoryChannelAllocationDecodeCensusOptions(options);
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    return 1;
  }
  const record = await runInventoryChannelAllocationDecodeCensus(options);
  await writeJsonRecord(options.outPath, record);
  if (record.result === "clean") return 0;
  return record.result === "failure" ? 1 : 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
