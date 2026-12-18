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

// Read-only census for the Discovery product-alert page cutover. It answers
// one question before the native runner takes the group: which stored
// product-alert facts would the native planner (alert-page-runner/examples/
// alert_page_decode_census.rs) stall or quarantine. Only counts leave the run.
export const DISCOVERY_ALERT_PAGE_DECODE_CENSUS_VERSION = "discovery-alert-page-decode-census/v1";
// alert-page-runner/src/lib.rs EVENT_TYPES; a test keeps them equal.
export const ALERT_PAGE_EVENT_TYPES = Object.freeze([
  "discovery.product-alert.created",
  "discovery.product-alert.paused",
  "discovery.product-alert.resumed",
  "discovery.product-alert.deleted",
]);
const DEFAULT_PAGE_SIZE = 500;
const NATIVE_STALL = "native-stalls:unreadable-payload";
const INCUMBENT_STALL = "incumbent-stalls:payload-not-object";
const OUTCOME = new RegExp(
  `^(?:accepted|deferred|refused:wrong-stream|${NATIVE_STALL}|${INCUMBENT_STALL}|stalls:[A-Za-z0-9-]{1,40})$`,
  "u",
);
const LITERAL = /^[a-z.-]+$/u;
const TYPE_LIST = ALERT_PAGE_EVENT_TYPES.map((type) => {
  if (!LITERAL.test(type)) throw new Error("census event type invalid");
  return `'${type}'`;
}).join(", ");

// One ordered pass through a cursor in the read-only snapshot: the decoder
// needs per-stream order to defer a quarantined stream's later facts.
const CURSOR_SQL = `DECLARE alert_page_census NO SCROLL CURSOR FOR
SELECT global_position::text AS global_position, event_type, stream_id, payload::text AS payload
FROM event_store_events
WHERE event_type IN (${TYPE_LIST})
-- The table's bigint column: the bare name sorts the text output column.
ORDER BY event_store_events.global_position`;
const HEAD_SQL = "SELECT COALESCE(max(global_position), 0)::text AS head FROM event_store_events";
// The incumbent's page read also refuses a metadata value that is not an
// object (a JSON null reads as {}); the native runner never reads metadata.
const METADATA_SQL = `SELECT count(*)::text AS events
FROM event_store_events
WHERE event_type IN (${TYPE_LIST})
  AND jsonb_typeof(metadata) NOT IN ('object', 'null')`;

// Created facts the planner accepts but the page table refuses
// (schema.ts): a missing required column, a market side outside the CHECK and
// a threshold amount numeric(12, 2) does not parse. The runner sends the
// incumbent's exact statement and text binds, so the write fails the same way
// on both runners and quarantines the stream on both. Non-string fields are
// left to the decoder, which stalls on them first.
const missing = (key) => `(payload -> '${key}' IS NULL OR jsonb_typeof(payload -> '${key}') = 'null')`;
const text = (key) => `jsonb_typeof(payload -> '${key}') = 'string'`;
export const DATABASE_REFUSAL_SQL = `SELECT
  count(*) FILTER (WHERE ${["alertId", "accountId", "marketSide", "catalogItemId", "productId"].map(missing).join(" OR ")})::text AS missing_required,
  count(*) FILTER (WHERE ${text("marketSide")} AND payload ->> 'marketSide' NOT IN ('listing', 'offer'))::text AS market_side,
  count(*) FILTER (WHERE ${text("thresholdAmount")} AND NOT pg_input_is_valid(payload ->> 'thresholdAmount', 'numeric(12, 2)'))::text AS threshold_amount
FROM event_store_events
WHERE event_type = 'discovery.product-alert.created' AND jsonb_typeof(payload) = 'object'`;

export function parseDiscoveryAlertPageDecodeCensusArgs(argv, env = process.env) {
  return {
    environment: readOption(argv, "--environment") ?? readEnv("DISCOVERY_ALERT_PAGE_CENSUS_ENVIRONMENT", env),
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
    outPath:
      readOption(argv, "--out") ?? "artifacts/discovery-alert-page-census/discovery-alert-page-decode-census.json",
    decoder: readOption(argv, "--decoder"),
    pageSize: Number(readOption(argv, "--page-size") ?? DEFAULT_PAGE_SIZE),
    discoveryUrl: readEnv("DATABASE_URL_DISCOVERY", env),
  };
}

export function validateDiscoveryAlertPageDecodeCensusOptions(options) {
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
  if (!options.discoveryUrl) errors.push("DATABASE_URL_DISCOVERY is required.");
  return errors;
}

const count = (value) => {
  const n = Number(value ?? Number.NaN);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw Object.assign(new Error("census count invalid"), { classification: "census-row-invalid" });
  }
  return n;
};

/**
 * Streams every subscribed product-alert fact in global order in one
 * repeatable-read, read-only transaction, always rolled back.
 */
export async function readAlertFacts(client, { pageSize, write }) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL statement_timeout = '300s'");
    const head = (await client.query(HEAD_SQL)).rows[0]?.head ?? "0";
    const metadataNotObject = count((await client.query(METADATA_SQL)).rows[0]?.events);
    const refusals = (await client.query(DATABASE_REFUSAL_SQL)).rows[0];
    const databaseRefusals = {
      missingRequired: count(refusals?.missing_required),
      marketSide: count(refusals?.market_side),
      thresholdAmount: count(refusals?.threshold_amount),
    };
    await client.query(CURSOR_SQL);
    let last = "0";
    let events = 0;
    for (;;) {
      const { rows } = await client.query(`FETCH FORWARD ${pageSize} FROM alert_page_census`);
      for (const row of rows) {
        await write(censusLine(row));
        events += 1;
        last = row.global_position;
      }
      if (rows.length < pageSize) break;
    }
    return { head, events, lastPosition: last, metadataNotObject, databaseRefusals };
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
  if (!Number.isSafeInteger(report.refusedStreams) || report.refusedStreams < 0) refuse();
  const seen = new Set();
  let total = 0;
  const classes = report.classes.map((entry) => {
    const plain = entry?.outcome === "accepted";
    const keys = plain ? "eventType,events,outcome" : "eventType,events,outcome,streams";
    if (!entry || typeof entry !== "object" || Object.keys(entry).sort().join() !== keys) refuse();
    if (!ALERT_PAGE_EVENT_TYPES.includes(entry.eventType) || !OUTCOME.test(entry.outcome)) refuse();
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
  const sum = (filter) => classes.filter(filter).reduce((acc, entry) => acc + entry.events, 0);
  // Each wrong-stream refusal quarantines a stream not yet quarantined, and
  // nothing else does: a non-object payload is never planned.
  if (report.refusedStreams !== sum((entry) => entry.outcome === "refused:wrong-stream")) refuse();
  if (report.refusedStreams === 0 && classes.some((entry) => entry.outcome === "deferred")) refuse();
  return { classes, refusedStreams: report.refusedStreams };
}

export function buildDiscoveryAlertPageDecodeCensus({ environment, checkedAt, decoderSha256, read, report, error }) {
  const classes = report?.classes ?? [];
  const sum = (filter) => classes.filter(filter).reduce((total, entry) => total + entry.events, 0);
  const stalls = sum((entry) => entry.outcome.startsWith("stalls:"));
  const refused = sum((entry) => entry.outcome === "refused:wrong-stream");
  const deferred = sum((entry) => entry.outcome === "deferred");
  const nativeStalls = sum((entry) => entry.outcome === NATIVE_STALL);
  const incumbentStalls = sum((entry) => entry.outcome === INCUMBENT_STALL);
  const metadataNotObject = read?.metadataNotObject ?? 0;
  const databaseRefusals = read?.databaseRefusals ?? null;
  const refusedWrites = Object.values(databaseRefusals ?? {}).reduce((total, n) => total + n, 0);
  const events = read?.events ?? 0;
  let result = "clean";
  if (error) result = "failure";
  else if (stalls > 0 || nativeStalls > 0 || incumbentStalls > 0 || metadataNotObject > 0) result = "divergent";
  else if (refused > 0 || refusedWrites > 0) result = "incumbent-also-refuses";
  return {
    schemaVersion: DISCOVERY_ALERT_PAGE_DECODE_CENSUS_VERSION,
    environment,
    checkedAt,
    mode: "read-only-repeatable-read",
    source: {
      context: "discovery",
      relation: "event_store_events",
      eventTypes: [...ALERT_PAGE_EVENT_TYPES],
      snapshotHeadPosition: read?.head ?? null,
      lastScannedPosition: read?.lastPosition ?? null,
    },
    decoder: { sha256: decoderSha256 ?? null },
    interpretation: {
      accepted:
        "accepted facts plan the incumbent's exact statement and binds; databaseRefusals counts those among created facts the page table refuses",
      databaseRefusals:
        "a missing required column, a market side outside the check or a threshold amount numeric(12, 2) does not parse fails the same write on both runners and quarantines the stream on both; recorded times come from the event store column and always parse",
      stalls:
        "stalls:<field> stops the native group at that fact until an operator hands it back; the incumbent sends a number's or boolean's text",
      wrongStream:
        "refused:wrong-stream is a transition outside discovery.product-alert-, which quarantines the stream on both runners; deferred counts its later facts",
      wholePass:
        "native-stalls:unreadable-payload blocks the native pass; incumbent-stalls:payload-not-object and metadataNotObject block the incumbent's pass today",
    },
    redaction: {
      excludes: ["payload values", "stream ids", "event ids", "alert ids", "connection strings", "secrets"],
    },
    summary: {
      events,
      accepted: events - stalls - refused - deferred - nativeStalls - incumbentStalls,
      stalls,
      refused,
      deferred,
      refusedStreams: report?.refusedStreams ?? 0,
      nativeStalls,
      incumbentStalls,
      metadataNotObject,
      databaseRefusals: refusedWrites,
    },
    databaseRefusals,
    classes,
    ...(error ? { error } : {}),
    result,
  };
}

export async function runDiscoveryAlertPageDecodeCensus(options, dependencies = {}) {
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
    client = await connect(options.discoveryUrl);
    const read = await readAlertFacts(client, {
      pageSize: options.pageSize,
      write: (line) => decoder.write(line),
    });
    const report = parseDecoderReport(await decoder.finish(), read.events);
    return buildDiscoveryAlertPageDecodeCensus({ ...base, read, report });
  } catch (error) {
    decoder?.abort();
    return buildDiscoveryAlertPageDecodeCensus({ ...base, error: postgresFailureFields(error) });
  } finally {
    await client?.end().catch(() => {});
  }
}

async function main(argv, env = process.env) {
  const options = parseDiscoveryAlertPageDecodeCensusArgs(argv, env);
  const errors = validateDiscoveryAlertPageDecodeCensusOptions(options);
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    return 1;
  }
  const record = await runDiscoveryAlertPageDecodeCensus(options);
  await writeJsonRecord(options.outPath, record);
  if (record.result === "clean") return 0;
  return record.result === "failure" ? 1 : 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
