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

// Read-only census for the Discovery offer-standing cutover. It answers the
// runner README's two questions before the native runner takes the group:
// which stored Marketplace availability facts would the native decoder
// (offer-standing-runner/examples/offer_standing_decode_census.rs) stall on,
// and which Discovery offer rows would the native row renderer refuse when a
// standing change loads them. Only counts and column names leave the run.
export const DISCOVERY_OFFER_STANDING_DECODE_CENSUS_VERSION = "discovery-offer-standing-decode-census/v1";
// offer-standing-runner/src/lib.rs EVENT_TYPES; a test keeps them equal.
export const OFFER_STANDING_EVENT_TYPES = Object.freeze([
  "marketplace.seller-listing-availability.offers-disabled",
  "marketplace.seller-listing-availability.offers-enabled",
]);
// offer-standing-native/src/lib.rs OFFER, byte for byte; a test keeps them equal.
export const OFFER_SQL = `SELECT
  offer.*,
  account.seller_slug AS buyer_slug,
  account.status AS buyer_account_status,
  COALESCE(standing.offers_away, FALSE) AS buyer_offers_away,
  account.seller_display_name AS buyer_display_name,
  account.average_rating_as_buyer::text AS buyer_average_rating,
  account.review_count_as_buyer AS buyer_review_count
FROM discovery_offer_demand_matches AS offer
INNER JOIN discovery_market_accounts AS account
  ON account.account_id = offer.buyer_account_id
LEFT JOIN discovery_buyer_offer_standing AS standing
  ON standing.account_id = offer.buyer_account_id
WHERE offer.offer_id = $1`;
const OFFER_FILTER = "WHERE offer.offer_id = $1";
if (!OFFER_SQL.endsWith(OFFER_FILTER)) throw new Error("census offer statement invalid");
const OFFER_FROM = OFFER_SQL.slice(0, -OFFER_FILTER.length);
// The offer row's columns and their types, without reading a row.
const OFFER_SHAPE_SQL = `${OFFER_FROM}WHERE FALSE`;
// The rows a standing change can load: the runner pages only submitted offers
// (offer-standing-native SUBMITTED), and the inner join drops offers whose
// buyer has no account row.
const SUBMITTED_ROWS = `(${OFFER_FROM}WHERE offer.status = 'submitted') AS loaded`;
// The column types runner/src/postgres/row.rs node_value renders; any other
// type in the offer row stalls the group on every load.
export const COLUMN_TYPES = Object.freeze({
  16: "bool",
  19: "name",
  20: "int8",
  21: "int2",
  23: "int4",
  25: "text",
  114: "json",
  701: "float8",
  1009: "text[]",
  1015: "varchar[]",
  1042: "bpchar",
  1043: "varchar",
  1184: "timestamptz",
  3802: "jsonb",
});
// What offer_patch reads from a rendered row. A column rendered as another
// JSON type (an int8 version renders as a string, for example) makes every
// loaded row undecodable.
export const SHAPE_TYPES = Object.freeze({
  offer_id: [25, 1043, 1042, 19],
  catalog_catalog_item_id: [25, 1043, 1042, 19],
  status: [25, 1043, 1042, 19],
  buyer_account_status: [25, 1043, 1042, 19],
  offer_stream_version: [21, 23],
  buyer_offers_away: [16],
});
const COLUMN = /^[a-z_][a-z0-9_]{0,62}$/u;
const TIMESTAMPTZ = 1184;

const DEFAULT_PAGE_SIZE = 500;
const NATIVE_STALL = "native-stalls:unreadable-payload";
const INCUMBENT_STALL = "incumbent-stalls:payload-not-object";
const OUTCOMES = Object.freeze(["accepted", "stalls:accountId", NATIVE_STALL, INCUMBENT_STALL]);
const LITERAL = /^[a-z.-]+$/u;
const TYPE_LIST = OFFER_STANDING_EVENT_TYPES.map((type) => {
  if (!LITERAL.test(type)) throw new Error("census event type invalid");
  return `'${type}'`;
}).join(", ");

const CURSOR_SQL = `DECLARE offer_standing_census NO SCROLL CURSOR FOR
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
// The runner binds the stream version to an integer column and stalls on a
// version past its range (offer-standing-runner/src/postgres.rs).
const VERSION_SQL = `SELECT count(*)::text AS events
FROM event_store_events
WHERE event_type IN (${TYPE_LIST})
  AND stream_version > 2147483647`;

export function parseDiscoveryOfferStandingDecodeCensusArgs(argv, env = process.env) {
  return {
    environment: readOption(argv, "--environment") ?? readEnv("DISCOVERY_OFFER_STANDING_CENSUS_ENVIRONMENT", env),
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
    outPath:
      readOption(argv, "--out") ??
      "artifacts/discovery-offer-standing-census/discovery-offer-standing-decode-census.json",
    decoder: readOption(argv, "--decoder"),
    pageSize: Number(readOption(argv, "--page-size") ?? DEFAULT_PAGE_SIZE),
    marketplaceUrl: readEnv("DATABASE_URL_MARKETPLACE", env),
    discoveryUrl: readEnv("DATABASE_URL_DISCOVERY", env),
  };
}

export function validateDiscoveryOfferStandingDecodeCensusOptions(options) {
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
  if (!options.discoveryUrl) errors.push("DATABASE_URL_DISCOVERY is required.");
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

async function readOnly(client, work) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL statement_timeout = '300s'");
    return await work();
  } finally {
    await client.query("ROLLBACK").catch(() => {});
  }
}

/**
 * Streams every subscribed availability fact in global order in one
 * repeatable-read, read-only Marketplace transaction, always rolled back.
 */
export async function readAvailabilityFacts(client, { pageSize, write }) {
  return readOnly(client, async () => {
    const head = (await client.query(HEAD_SQL)).rows[0]?.head ?? "0";
    const metadataNotObject = count((await client.query(METADATA_SQL)).rows[0]?.events);
    const versionOutOfRange = count((await client.query(VERSION_SQL)).rows[0]?.events);
    await client.query(CURSOR_SQL);
    let last = "0";
    let events = 0;
    for (;;) {
      const { rows } = await client.query(`FETCH FORWARD ${pageSize} FROM offer_standing_census`);
      for (const row of rows) {
        await write(censusLine(row));
        events += 1;
        last = row.global_position;
      }
      if (rows.length < pageSize) break;
    }
    return { head, events, lastPosition: last, metadataNotObject, versionOutOfRange };
  });
}

/** The offer row's columns the renderer refuses, and those offer_patch cannot read. */
export function offerColumns(fields) {
  if (!Array.isArray(fields) || fields.length === 0) throw invalidRow();
  const names = fields.map((field) => field?.name);
  if (names.some((name) => typeof name !== "string" || !COLUMN.test(name)) || new Set(names).size !== names.length) {
    throw invalidRow();
  }
  for (const name of Object.keys(SHAPE_TYPES)) if (!names.includes(name)) throw invalidRow();
  const unsupported = fields.filter((field) => !COLUMN_TYPES[field.dataTypeID]).map((field) => field.name);
  const shape = fields
    .filter((field) => SHAPE_TYPES[field.name] && !SHAPE_TYPES[field.name].includes(field.dataTypeID))
    .map((field) => field.name);
  const timestamps = fields.filter((field) => field.dataTypeID === TIMESTAMPTZ).map((field) => field.name);
  return { unsupported, shape, timestamps };
}

/**
 * Counts submitted offer rows by what the renderer and offer_patch do with
 * them. Timestamps outside the years 100 to 9999 (or infinite) are refused by
 * the renderer; a null catalog item id is refused by offer_patch.
 */
export function offerRowsSql(timestamps) {
  if (timestamps.some((name) => !COLUMN.test(name))) throw invalidRow();
  const outside = timestamps.map(
    (name) =>
      `NOT (loaded."${name}" >= timestamptz '0100-01-01 00:00:00+00' AND loaded."${name}" < timestamptz '10000-01-01 00:00:00+00')`,
  );
  return `SELECT
  count(*)::text AS rows,
  count(*) FILTER (WHERE ${outside.length > 0 ? outside.join(" OR ") : "FALSE"})::text AS timestamp_out_of_range,
  count(*) FILTER (WHERE loaded.catalog_catalog_item_id IS NULL)::text AS missing_catalog_item
FROM ${SUBMITTED_ROWS}`;
}

/** Reads the offer rows a standing change can load, in one read-only Discovery transaction. */
export async function readOfferRows(client) {
  return readOnly(client, async () => {
    const columns = offerColumns((await client.query(OFFER_SHAPE_SQL, [])).fields);
    const row = (await client.query(offerRowsSql(columns.timestamps))).rows[0];
    return {
      rows: count(row?.rows),
      timestampOutOfRange: count(row?.timestamp_out_of_range),
      missingCatalogItem: count(row?.missing_catalog_item),
      unsupportedColumns: columns.unsupported,
      shapeColumns: columns.shape,
    };
  });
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
    if (!OFFER_STANDING_EVENT_TYPES.includes(entry.eventType) || !OUTCOMES.includes(entry.outcome)) refuse();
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

export function buildDiscoveryOfferStandingDecodeCensus({
  environment,
  checkedAt,
  decoderSha256,
  read,
  report,
  offers,
  error,
}) {
  const classes = report?.classes ?? [];
  const sum = (outcome) => classes.filter((entry) => entry.outcome === outcome).reduce((t, e) => t + e.events, 0);
  const stalls = sum("stalls:accountId");
  const nativeStalls = sum(NATIVE_STALL);
  const incumbentStalls = sum(INCUMBENT_STALL);
  const metadataNotObject = read?.metadataNotObject ?? 0;
  const versionOutOfRange = read?.versionOutOfRange ?? 0;
  // A column the renderer or patch builder cannot read stalls every row a
  // standing change loads, and nothing while no submitted offer exists; the
  // row counts overlap, so at most every loaded row stalls.
  const columnDrift = (offers?.unsupportedColumns?.length ?? 0) + (offers?.shapeColumns?.length ?? 0);
  const loaded = offers?.rows ?? 0;
  const rowStalls =
    columnDrift > 0 ? loaded : Math.min(loaded, (offers?.timestampOutOfRange ?? 0) + (offers?.missingCatalogItem ?? 0));
  const events = read?.events ?? 0;
  let result = "clean";
  if (error) result = "failure";
  else if (stalls + nativeStalls + versionOutOfRange + rowStalls > 0) result = "divergent";
  // Both page reads refuse these the same way (the shared runner's source.rs
  // readable and the incumbent's mapDbEventRow), so they block both passes.
  else if (incumbentStalls + metadataNotObject > 0) result = "incumbent-also-refuses";
  return {
    schemaVersion: DISCOVERY_OFFER_STANDING_DECODE_CENSUS_VERSION,
    environment,
    checkedAt,
    mode: "read-only-repeatable-read",
    source: {
      context: "marketplace",
      relation: "event_store_events",
      eventTypes: [...OFFER_STANDING_EVENT_TYPES],
      snapshotHeadPosition: read?.head ?? null,
      lastScannedPosition: read?.lastPosition ?? null,
    },
    target: {
      context: "discovery",
      relation: "discovery_offer_demand_matches",
      scope: "submitted offers joined to their buyer's account, the rows a standing change loads",
    },
    decoder: { sha256: decoderSha256 ?? null },
    interpretation: {
      stalls:
        "stalls:accountId is a missing or non-string account id; the incumbent writes standing for it, and the native runner stops the whole group there until an operator hands it back",
      wholePass:
        "native-stalls:unreadable-payload blocks the native pass only; incumbent-stalls:payload-not-object and metadataNotObject are refused by both page reads alike and block both passes, so they report incumbent-also-refuses",
      counts:
        "metadataNotObject is counted in SQL and overlaps the decoder's classes, so those facts are also counted among them, including accepted",
      versionOutOfRange:
        "a stream version past the integer range the runner binds stalls the native group, where the incumbent's integer bind fails and quarantines the stream",
      offers:
        "a standing change that loads one of these rows stalls the native group where the incumbent renders it: every loaded row while unsupportedColumns or shapeColumns is non-empty (offerColumnDrift, which stalls nothing until a submitted offer exists), otherwise the rows counted by timestampOutOfRange and missingCatalogItem",
    },
    redaction: {
      excludes: [
        "payload values",
        "stream ids",
        "event ids",
        "account ids",
        "offer ids",
        "connection strings",
        "secrets",
      ],
    },
    summary: {
      events,
      accepted: events - stalls - nativeStalls - incumbentStalls,
      stalls,
      nativeStalls,
      incumbentStalls,
      metadataNotObject,
      versionOutOfRange,
      offerRows: offers?.rows ?? 0,
      offerRowStalls: rowStalls,
      offerColumnDrift: columnDrift,
    },
    offers: offers ?? null,
    classes,
    ...(error ? { error } : {}),
    result,
  };
}

export async function runDiscoveryOfferStandingDecodeCensus(options, dependencies = {}) {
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
    const marketplace = await connect(options.marketplaceUrl);
    clients.push(marketplace);
    const read = await readAvailabilityFacts(marketplace, {
      pageSize: options.pageSize,
      write: (line) => decoder.write(line),
    });
    const report = parseDecoderReport(await decoder.finish(), read.events);
    const discovery = await connect(options.discoveryUrl);
    clients.push(discovery);
    const offers = await readOfferRows(discovery);
    return buildDiscoveryOfferStandingDecodeCensus({ ...base, read, report, offers });
  } catch (error) {
    decoder?.abort();
    return buildDiscoveryOfferStandingDecodeCensus({ ...base, error: postgresFailureFields(error) });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
  }
}

async function main(argv, env = process.env) {
  const options = parseDiscoveryOfferStandingDecodeCensusArgs(argv, env);
  const errors = validateDiscoveryOfferStandingDecodeCensusOptions(options);
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    return 1;
  }
  const record = await runDiscoveryOfferStandingDecodeCensus(options);
  await writeJsonRecord(options.outPath, record);
  if (record.result === "clean") return 0;
  return record.result === "failure" ? 1 : 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
