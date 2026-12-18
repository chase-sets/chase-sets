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

// Read-only census for the Discovery product-alert notification cutover. It
// answers the runner README's first question before the native runner takes
// the group: which stored Marketplace facts would the native planner
// (notification-runner/examples/alert_notification_decode_census.rs) stall on,
// and which can stall it only when an alert matches. Only counts leave the run.
export const DISCOVERY_ALERT_NOTIFICATION_DECODE_CENSUS_VERSION = "discovery-alert-notification-decode-census/v1";
// notification-runner/src/lib.rs EVENT_TYPES; a test keeps them equal.
export const ALERT_NOTIFICATION_EVENT_TYPES = Object.freeze([
  "marketplace.seller-listing-availability.offers-disabled",
  "marketplace.seller-listing-availability.offers-enabled",
  "marketplace.listing.created",
  "marketplace.listing.price-updated",
  "marketplace.listing.quantity-cap-updated",
  "marketplace.listing.published",
  "marketplace.listing.paused",
  "marketplace.listing.auto-unlisted",
  "marketplace.listing.operator-unlisted",
  "marketplace.listing.withdrawn",
  "marketplace.offer.submitted",
  "marketplace.offer.price-updated",
  "marketplace.offer.paused",
  "marketplace.offer.resumed",
  "marketplace.offer.withdrawn",
  "marketplace.offer.accepted",
]);
const DEFAULT_PAGE_SIZE = 500;
const NATIVE_STALL = "native-stalls:unreadable-payload";
const INCUMBENT_STALL = "incumbent-stalls:payload-not-object";
const CURRENCY = "stalls-if-alerted:currency";
const LINK = "refused-if-alerted:link";
const REFUSED_WRITE = "refused:write";
const DEFERRED = "deferred";
const OUTCOME = new RegExp(
  `^(?:accepted|${CURRENCY}|${LINK}|${REFUSED_WRITE}|${DEFERRED}|${NATIVE_STALL}|${INCUMBENT_STALL}|(?:stalls|untracked):[A-Za-z0-9-]{1,40})$`,
  "u",
);
const LITERAL = /^[a-z.-]+$/u;
const TYPE_LIST = ALERT_NOTIFICATION_EVENT_TYPES.map((type) => {
  if (!LITERAL.test(type)) throw new Error("census event type invalid");
  return `'${type}'`;
}).join(", ");

// Facts whose write the activity table refuses (product-alerts/read-model/
// schema.ts): a price amount numeric(12, 2) does not parse (an offer price
// update binds a missing amount as ""), or a negative quantity. Both runners
// send the incumbent's statement and text binds, so the write fails the same
// way on both and quarantines the stream on both. The decoder applies it only
// to a fact it plans, after any field stall, and only to a create or to an
// update whose activity row exists. Non-string and non-integer fields are left
// to the decoder, which stalls on them first.
const amount = `jsonb_typeof(payload -> 'priceAmount') = 'string' AND NOT pg_input_is_valid(payload ->> 'priceAmount', 'numeric(12, 2)')`;
const negative = (key) => `jsonb_typeof(payload -> '${key}') = 'number' AND (payload ->> '${key}')::numeric < 0`;
export const WRITE_REFUSED_SQL = `(jsonb_typeof(payload) = 'object' AND (
    (event_type IN ('marketplace.listing.created', 'marketplace.listing.price-updated', 'marketplace.offer.submitted', 'marketplace.offer.price-updated') AND ${amount})
    OR (event_type = 'marketplace.offer.price-updated' AND COALESCE(jsonb_typeof(payload -> 'priceAmount'), 'null') = 'null')
    OR (event_type IN ('marketplace.listing.created', 'marketplace.listing.quantity-cap-updated') AND ${negative("quantityCap")})
    OR (event_type = 'marketplace.offer.submitted' AND ${negative("quantityRequested")})
  ))`;

// One ordered pass through a cursor in the read-only snapshot: the decoder
// needs global order to know which activities an earlier fact created and
// which streams a refused write quarantined. The order names the table's
// bigint column: the bare name would sort the text output column instead.
const CURSOR_SQL = `DECLARE alert_notification_census NO SCROLL CURSOR FOR
SELECT global_position::text AS global_position, event_type, stream_id, payload::text AS payload,
  COALESCE(${WRITE_REFUSED_SQL}, false) AS write_refused
FROM event_store_events
WHERE event_type IN (${TYPE_LIST})
ORDER BY event_store_events.global_position`;
const HEAD_SQL = "SELECT COALESCE(max(global_position), 0)::text AS head FROM event_store_events";
// Both page reads (the shared runner's source.rs and the incumbent's
// mapDbEventRow) refuse a metadata value that is not an object or null.
const METADATA_SQL = `SELECT count(*)::text AS events
FROM event_store_events
WHERE event_type IN (${TYPE_LIST})
  AND jsonb_typeof(metadata) NOT IN ('object', 'null')`;

// The runner binds the stream version to an integer column and stalls on a
// version past its range; the incumbent's bind fails and quarantines the stream.
const VERSION_SQL = `SELECT count(*)::text AS events
FROM event_store_events
WHERE event_type IN (${TYPE_LIST})
  AND stream_version > 2147483647`;

export function parseDiscoveryAlertNotificationDecodeCensusArgs(argv, env = process.env) {
  return {
    environment: readOption(argv, "--environment") ?? readEnv("DISCOVERY_ALERT_NOTIFICATION_CENSUS_ENVIRONMENT", env),
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
    outPath:
      readOption(argv, "--out") ??
      "artifacts/discovery-alert-notification-census/discovery-alert-notification-decode-census.json",
    decoder: readOption(argv, "--decoder"),
    pageSize: Number(readOption(argv, "--page-size") ?? DEFAULT_PAGE_SIZE),
    marketplaceUrl: readEnv("DATABASE_URL_MARKETPLACE", env),
  };
}

export function validateDiscoveryAlertNotificationDecodeCensusOptions(options) {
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
  if (!options.marketplaceUrl) errors.push("DATABASE_URL_MARKETPLACE is required.");
  return errors;
}

/** The decoder's line: the shared census line plus the SQL write verdict. */
export function notificationCensusLine(row) {
  if (typeof row.write_refused !== "boolean") {
    throw Object.assign(new Error("census row invalid"), { classification: "census-row-invalid" });
  }
  // Validates the row and frames the stored payload.
  const payload = censusLine(row).split("\t").slice(1).join("\t");
  return `${JSON.stringify({ type: row.event_type, streamId: row.stream_id, writeRefused: row.write_refused })}\t${payload}`;
}

const count = (value) => {
  const n = Number(value ?? Number.NaN);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw Object.assign(new Error("census count invalid"), { classification: "census-row-invalid" });
  }
  return n;
};

/**
 * Streams every subscribed Marketplace fact in global order in one
 * repeatable-read, read-only transaction, always rolled back.
 */
export async function readNotificationFacts(client, { pageSize, write }) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL statement_timeout = '300s'");
    const head = (await client.query(HEAD_SQL)).rows[0]?.head ?? "0";
    const metadataNotObject = count((await client.query(METADATA_SQL)).rows[0]?.events);
    const versionOutOfRange = count((await client.query(VERSION_SQL)).rows[0]?.events);
    await client.query(CURSOR_SQL);
    let last = "0";
    let events = 0;
    for (;;) {
      const { rows } = await client.query(`FETCH FORWARD ${pageSize} FROM alert_notification_census`);
      for (const row of rows) {
        // Global order is the decoder's premise; refuse anything else.
        if (events > 0 && !(BigInt(row.global_position) > BigInt(last))) {
          throw Object.assign(new Error("census row out of order"), { classification: "census-row-invalid" });
        }
        await write(notificationCensusLine(row));
        events += 1;
        last = row.global_position;
      }
      if (rows.length < pageSize) break;
    }
    return { head, events, lastPosition: last, metadataNotObject, versionOutOfRange };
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
    if (!ALERT_NOTIFICATION_EVENT_TYPES.includes(entry.eventType) || !OUTCOME.test(entry.outcome)) refuse();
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

export function buildDiscoveryAlertNotificationDecodeCensus({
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
  const untracked = sum((entry) => entry.outcome.startsWith("untracked:"));
  const currency = sum((entry) => entry.outcome === CURRENCY);
  const link = sum((entry) => entry.outcome === LINK);
  const refusedWrites = sum((entry) => entry.outcome === REFUSED_WRITE);
  const deferred = sum((entry) => entry.outcome === DEFERRED);
  const nativeStalls = sum((entry) => entry.outcome === NATIVE_STALL);
  const incumbentStalls = sum((entry) => entry.outcome === INCUMBENT_STALL);
  const metadataNotObject = read?.metadataNotObject ?? 0;
  const versionOutOfRange = read?.versionOutOfRange ?? 0;
  const events = read?.events ?? 0;
  let result = "clean";
  if (error) result = "failure";
  else if (stalls + nativeStalls + versionOutOfRange > 0) result = "divergent";
  else if (currency > 0) result = "alert-dependent";
  // Both page reads refuse a non-object payload or metadata alike, and both
  // runners quarantine a refused write (deferring the stream's later facts)
  // or an unlinkable matched item.
  else if (incumbentStalls + metadataNotObject + refusedWrites + deferred + link > 0) {
    result = "incumbent-also-refuses";
  }
  return {
    schemaVersion: DISCOVERY_ALERT_NOTIFICATION_DECODE_CENSUS_VERSION,
    environment,
    checkedAt,
    mode: "read-only-repeatable-read",
    source: {
      context: "marketplace",
      relation: "event_store_events",
      eventTypes: [...ALERT_NOTIFICATION_EVENT_TYPES],
      snapshotHeadPosition: read?.head ?? null,
      lastScannedPosition: read?.lastPosition ?? null,
    },
    decoder: { sha256: decoderSha256 ?? null },
    interpretation: {
      accepted:
        "accepted facts plan the incumbent's exact statements and binds and the activity table accepts the write",
      refusedWrites:
        "refused:write is a created or submitted fact, or an update to an existing activity row, whose price amount numeric(12, 2) does not parse or whose quantity is negative; the same write fails on both runners and quarantines the stream on both, and a refused create makes no activity row",
      deferred: "deferred is a later fact in a stream a refused write quarantined; both runners defer it",
      stalls:
        "stalls:<field> stops the native group at that fact until an operator hands it back, where the incumbent converts the value with String() or Number(); an update's fields count only when an earlier created or submitted fact made its activity row",
      untracked:
        "untracked:<field> is the same field on an update whose activity row no earlier fact created; both runners return before reading it",
      alertDependent:
        "stalls-if-alerted:currency is a three-letter currency other than USD the native runner cannot render; it stalls the group only when an alert matches the activity, so check live alerts before cutover. refused-if-alerted:link quarantines the stream on both runners when an alert matches",
      versionOutOfRange:
        "a stream version past the integer range the runner binds stalls the native group, where the incumbent's integer bind fails and quarantines the stream",
      wholePass:
        "native-stalls:unreadable-payload blocks the native pass only; incumbent-stalls:payload-not-object and metadataNotObject are refused by both page reads alike",
      counts:
        "metadataNotObject and versionOutOfRange are counted in SQL and overlap the decoder's classes, including accepted",
    },
    redaction: {
      excludes: [
        "payload values",
        "stream ids",
        "event ids",
        "listing, offer and account ids",
        "connection strings",
        "secrets",
      ],
    },
    summary: {
      events,
      accepted:
        events - stalls - untracked - currency - link - refusedWrites - deferred - nativeStalls - incumbentStalls,
      stalls,
      untracked,
      alertDependentCurrency: currency,
      alertDependentLink: link,
      nativeStalls,
      incumbentStalls,
      metadataNotObject,
      versionOutOfRange,
      refusedWrites,
      deferred,
    },
    classes,
    ...(error ? { error } : {}),
    result,
  };
}

export async function runDiscoveryAlertNotificationDecodeCensus(options, dependencies = {}) {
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
    client = await connect(options.marketplaceUrl);
    const read = await readNotificationFacts(client, {
      pageSize: options.pageSize,
      write: (line) => decoder.write(line),
    });
    const report = parseDecoderReport(await decoder.finish(), read.events);
    return buildDiscoveryAlertNotificationDecodeCensus({ ...base, read, report });
  } catch (error) {
    decoder?.abort();
    return buildDiscoveryAlertNotificationDecodeCensus({ ...base, error: postgresFailureFields(error) });
  } finally {
    await client?.end().catch(() => {});
  }
}

async function main(argv, env = process.env) {
  const options = parseDiscoveryAlertNotificationDecodeCensusArgs(argv, env);
  const errors = validateDiscoveryAlertNotificationDecodeCensusOptions(options);
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    return 1;
  }
  const record = await runDiscoveryAlertNotificationDecodeCensus(options);
  await writeJsonRecord(options.outPath, record);
  if (record.result === "clean") return 0;
  return record.result === "failure" ? 1 : 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
