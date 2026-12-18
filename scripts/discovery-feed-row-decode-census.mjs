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

// Read-only census for the Discovery Google Shopping feed-row cutover. It
// answers two questions before the native runner takes the group: which stored
// Catalog facts would the native decoder (feed-row-projection-runner/examples/
// feed_row_decode_census.rs) stall or quarantine, and which stored listing
// facts rows would stall or quarantine a refresh of that listing. Only counts
// leave the run.
export const DISCOVERY_FEED_ROW_DECODE_CENSUS_VERSION = "discovery-feed-row-decode-census/v1";
// feed-row-projection-backend/src/lib.rs EVENT_TYPES; a test keeps them equal.
export const FEED_ROW_EVENT_TYPES = Object.freeze([
  "catalog.catalog-item.created",
  "catalog.catalog-item.field-value-set",
  "catalog.catalog-item.field-value-cleared",
  "catalog.catalog-item.published",
  "catalog.catalog-item.metadata-revised",
  "catalog.catalog-item.display-identity-resolved",
  "catalog.catalog-item.image-urls-set",
  "catalog.catalog-item.product-asset-sets-set",
  "catalog.catalog-item.image-fallback-set",
  "catalog.catalog-item.image-fallback-cleared",
  "catalog.catalog-item.retired",
  "catalog.catalog-item.archived",
]);
// feed-row-projection-backend/src/apply.rs sql::FACTS, byte for byte; a test keeps them equal.
export const FACTS_SQL = `SELECT
       listing.listing_id,
       listing.listing_slug,
       listing.account_id,
       listing.catalog_catalog_item_id,
       listing.product_id,
       listing.item_title,
       listing.item_subtitle,
       listing.selected_options,
       listing.product_summary,
       listing.ship_from_code,
       listing.price_amount,
       listing.price_currency_code,
       listing.listing_stream_version,
       listing.shipping_allowance_percentage_bps,
       listing.quantity_cap,
       listing.status,
       account.seller_listing_availability_status,
       account.status AS seller_account_status,
       item.title AS catalog_title,
       item.subtitle AS catalog_subtitle,
       item.description AS catalog_description,
       item.status AS catalog_status,
       item.image_urls,
       item.product_asset_sets,
       item.image_fallback,
       item.product_schema
     FROM discovery_market_listings AS listing
     LEFT JOIN discovery_market_accounts AS account
       ON account.account_id = listing.account_id
     LEFT JOIN discovery_item_detail_pages AS item
       ON item.catalog_item_id = listing.catalog_catalog_item_id
     WHERE listing.listing_id = $1`;
export const FACTS_COLUMNS = Object.freeze(
  [...FACTS_SQL.matchAll(/^ {7}[a-z]+\.([a-z_]+)(?: AS ([a-z_]+))?,?$/gmu)].map((m) => m[2] ?? m[1]),
);
const FILTER = "WHERE listing.listing_id = $1";
if (!FACTS_SQL.endsWith(FILTER) || FACTS_COLUMNS.length !== 26) throw new Error("census facts statement invalid");
// Every listing's facts row, the same columns and joins the runner reads per listing.
const ROWS_SQL = `DECLARE feed_row_census NO SCROLL CURSOR FOR
${FACTS_SQL.slice(0, -FILTER.length)}ORDER BY listing.listing_id COLLATE "C"`;
// The only column types the runner's statement port decodes (statements.rs).
export const COLUMN_TYPES = Object.freeze({ 25: "text", 23: "int4", 3802: "jsonb" });
// Every column as its text output, so no JSONB number is rounded on the way.
const RAW = { getTypeParser: () => (value) => value };

const DEFAULT_PAGE_SIZE = 500;
const NATIVE_STALL = "native-stalls:unreadable-payload";
const INCUMBENT_STALL = "incumbent-stalls:payload-not-object";
const OUTCOME = new RegExp(
  `^(?:accepted|deferred|refused:wrong-stream|${NATIVE_STALL}|${INCUMBENT_STALL}|stalls:[A-Za-z0-9-]{1,40})$`,
  "u",
);
const ROW_OUTCOME =
  /^(?:accepted|stalls:(?:unreadable-jsonb|asset-order|image-host)|quarantines:(?:facts|asset-set|image-url|duplicate-row|json-[a-z0-9-]{1,40}))$/u;
// Row refusals the incumbent's builder throws on too, so it quarantines the same stream.
const SHARED_ROW_REFUSALS = new Set(["quarantines:asset-set", "quarantines:image-url"]);
const LITERAL = /^[a-z.-]+$/u;
const TYPE_LIST = FEED_ROW_EVENT_TYPES.map((type) => {
  if (!LITERAL.test(type)) throw new Error("census event type invalid");
  return `'${type}'`;
}).join(", ");

// One ordered pass through a cursor in the read-only snapshot: the decoder
// needs per-stream order to defer a quarantined stream's later facts.
const CURSOR_SQL = `DECLARE feed_row_fact_census NO SCROLL CURSOR FOR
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

export function parseDiscoveryFeedRowDecodeCensusArgs(argv, env = process.env) {
  return {
    environment: readOption(argv, "--environment") ?? readEnv("DISCOVERY_FEED_ROW_CENSUS_ENVIRONMENT", env),
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
    outPath: readOption(argv, "--out") ?? "artifacts/discovery-feed-row-census/discovery-feed-row-decode-census.json",
    decoder: readOption(argv, "--decoder"),
    pageSize: Number(readOption(argv, "--page-size") ?? DEFAULT_PAGE_SIZE),
    catalogUrl: readEnv("DATABASE_URL_CATALOG", env),
    discoveryUrl: readEnv("DATABASE_URL_DISCOVERY", env),
  };
}

export function validateDiscoveryFeedRowDecodeCensusOptions(options) {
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
  if (!options.catalogUrl) errors.push("DATABASE_URL_CATALOG is required.");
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

/**
 * Checks the cursor's columns against the facts statement and returns the
 * columns the runner cannot decode, by name. A mismatch is a census defect.
 */
export function unsupportedColumns(fields) {
  if (!Array.isArray(fields) || fields.map((f) => f?.name).join() !== FACTS_COLUMNS.join()) throw invalidRow();
  return fields.filter((field) => !COLUMN_TYPES[field.dataTypeID]).map((field) => field.name);
}

/** One facts row as `{"text","int4","jsonb"}` column text output, for the decoder. */
export function rowLine(fields, row) {
  const groups = { text: {}, int4: {}, jsonb: {} };
  for (const field of fields) {
    const kind = COLUMN_TYPES[field.dataTypeID];
    const value = row?.[field.name];
    if (!kind || !(value === null || typeof value === "string")) throw invalidRow();
    groups[kind][field.name] = value;
  }
  return `${JSON.stringify(groups)}\n`;
}

/**
 * Streams every subscribed Catalog fact in global order in one
 * repeatable-read, read-only transaction, always rolled back.
 */
export async function readCatalogFacts(client, { pageSize, write }) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL statement_timeout = '300s'");
    const head = (await client.query(HEAD_SQL)).rows[0]?.head ?? "0";
    const metadataNotObject = count((await client.query(METADATA_SQL)).rows[0]?.events);
    await client.query(CURSOR_SQL);
    let last = "0";
    let events = 0;
    for (;;) {
      const { rows } = await client.query(`FETCH FORWARD ${pageSize} FROM feed_row_fact_census`);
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

/**
 * Streams every listing's facts row in one repeatable-read, read-only
 * transaction, always rolled back. Columns the runner cannot decode stall
 * every refresh, so their rows are counted, not sent.
 */
export async function readListingRows(client, { pageSize, write }) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL statement_timeout = '300s'");
    await client.query(ROWS_SQL);
    let rows = 0;
    let unsupported;
    for (;;) {
      const page = await client.query({ text: `FETCH FORWARD ${pageSize} FROM feed_row_census`, types: RAW });
      unsupported ??= unsupportedColumns(page.fields);
      for (const row of page.rows) {
        if (unsupported.length === 0) await write(rowLine(page.fields, row));
        rows += 1;
      }
      if (page.rows.length < pageSize) break;
    }
    return { rows, unsupportedColumns: unsupported };
  } finally {
    await client.query("ROLLBACK").catch(() => {});
  }
}

export function parseDecoderReport(text, expectedEvents, expectedRows) {
  const refuse = () => {
    throw Object.assign(new Error("census decoder report invalid"), { classification: "census-report-invalid" });
  };
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    refuse();
  }
  if (
    !report ||
    typeof report !== "object" ||
    Object.keys(report).sort().join() !== "classes,events,refusedStreams,rowClasses,rows"
  )
    refuse();
  if (report.events !== expectedEvents || !Array.isArray(report.classes)) refuse();
  if (report.rows !== expectedRows || !Array.isArray(report.rowClasses)) refuse();
  if (!Number.isSafeInteger(report.refusedStreams) || report.refusedStreams < 0) refuse();
  const seen = new Set();
  let total = 0;
  const classes = report.classes.map((entry) => {
    const plain = entry?.outcome === "accepted";
    const keys = plain ? "eventType,events,outcome" : "eventType,events,outcome,streams";
    if (!entry || typeof entry !== "object" || Object.keys(entry).sort().join() !== keys) refuse();
    if (!FEED_ROW_EVENT_TYPES.includes(entry.eventType) || !OUTCOME.test(entry.outcome)) refuse();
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
  const outcomes = new Set();
  let rows = 0;
  const rowClasses = report.rowClasses.map((entry) => {
    const plain = entry?.outcome === "accepted";
    const keys = plain ? "outcome,rows" : "items,outcome,rows";
    if (!entry || typeof entry !== "object" || Object.keys(entry).sort().join() !== keys) refuse();
    if (!ROW_OUTCOME.test(entry.outcome) || outcomes.has(entry.outcome)) refuse();
    if (!Number.isSafeInteger(entry.rows) || entry.rows < 1) refuse();
    if (!plain && (!Number.isSafeInteger(entry.items) || entry.items < 1 || entry.items > entry.rows)) refuse();
    outcomes.add(entry.outcome);
    rows += entry.rows;
    return plain
      ? { outcome: entry.outcome, rows: entry.rows }
      : { outcome: entry.outcome, rows: entry.rows, items: entry.items };
  });
  if (rows !== expectedRows) refuse();
  return { classes, refusedStreams: report.refusedStreams, rowClasses };
}

export function buildDiscoveryFeedRowDecodeCensus({
  environment,
  checkedAt,
  decoderSha256,
  read,
  listings,
  report,
  error,
}) {
  const classes = report?.classes ?? [];
  const rowClasses = report?.rowClasses ?? [];
  const sum = (filter) => classes.filter(filter).reduce((total, entry) => total + entry.events, 0);
  const rowSum = (filter) => rowClasses.filter(filter).reduce((total, entry) => total + entry.rows, 0);
  const stalls = sum((entry) => entry.outcome.startsWith("stalls:"));
  const refused = sum((entry) => entry.outcome === "refused:wrong-stream");
  const deferred = sum((entry) => entry.outcome === "deferred");
  const nativeStalls = sum((entry) => entry.outcome === NATIVE_STALL);
  const incumbentStalls = sum((entry) => entry.outcome === INCUMBENT_STALL);
  const metadataNotObject = read?.metadataNotObject ?? 0;
  const unsupported = listings?.unsupportedColumns ?? [];
  const rowStalls = rowSum((entry) => entry.outcome.startsWith("stalls:"));
  const rowQuarantines = rowSum((entry) => entry.outcome.startsWith("quarantines:"));
  const sharedRowQuarantines = rowSum((entry) => SHARED_ROW_REFUSALS.has(entry.outcome));
  const events = read?.events ?? 0;
  const rows = listings?.rows ?? 0;
  let result = "clean";
  if (error) result = "failure";
  else if (
    stalls > 0 ||
    nativeStalls > 0 ||
    incumbentStalls > 0 ||
    metadataNotObject > 0 ||
    unsupported.length > 0 ||
    rowStalls > 0 ||
    rowQuarantines > sharedRowQuarantines
  )
    result = "divergent";
  else if (refused > 0 || sharedRowQuarantines > 0) result = "incumbent-also-refuses";
  return {
    schemaVersion: DISCOVERY_FEED_ROW_DECODE_CENSUS_VERSION,
    environment,
    checkedAt,
    mode: "read-only-repeatable-read",
    source: {
      context: "catalog",
      relation: "event_store_events",
      eventTypes: [...FEED_ROW_EVENT_TYPES],
      snapshotHeadPosition: read?.head ?? null,
      lastScannedPosition: read?.lastPosition ?? null,
    },
    listings: {
      context: "discovery",
      relations: ["discovery_market_listings", "discovery_market_accounts", "discovery_item_detail_pages"],
      unsupportedColumns: listings ? unsupported : null,
    },
    decoder: { sha256: decoderSha256 ?? null },
    interpretation: {
      stalls:
        "stalls:<reason> stops the native group at that fact until an operator hands it back; the incumbent binds a non-text item id or no-ops on a null one",
      wrongStream: "refused:wrong-stream quarantines the stream on both runners; deferred counts its later facts",
      wholePass:
        "native-stalls:unreadable-payload blocks the native pass; incumbent-stalls:payload-not-object and metadataNotObject block the incumbent's pass today",
      rows: "each row class is what every refresh of that listing does; items counts the catalog items whose facts refresh it",
      rowStalls:
        "stalls:unreadable-jsonb, stalls:asset-order and stalls:image-host stop the native group where the incumbent may apply; unsupportedColumns stalls every refresh",
      rowQuarantines:
        "quarantines:asset-set and quarantines:image-url quarantine the stream on both runners; quarantines:facts, quarantines:json-<column> and quarantines:duplicate-row may quarantine where the incumbent applies (see the backend README)",
    },
    redaction: {
      excludes: [
        "payload values",
        "stream ids",
        "event ids",
        "listing ids",
        "item ids",
        "connection strings",
        "secrets",
      ],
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
      rows,
      acceptedRows: unsupported.length > 0 ? 0 : rowSum((entry) => entry.outcome === "accepted"),
      rowStalls,
      rowQuarantines,
    },
    classes,
    rowClasses,
    ...(error ? { error } : {}),
    result,
  };
}

export async function runDiscoveryFeedRowDecodeCensus(options, dependencies = {}) {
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
    const catalog = await connect(options.catalogUrl);
    clients.push(catalog);
    const read = await readCatalogFacts(catalog, {
      pageSize: options.pageSize,
      write: (line) => decoder.write(line),
    });
    // The empty line ends the facts section.
    await decoder.write("\n");
    const discovery = await connect(options.discoveryUrl);
    clients.push(discovery);
    const listings = await readListingRows(discovery, {
      pageSize: options.pageSize,
      write: (line) => decoder.write(line),
    });
    const sent = listings.unsupportedColumns.length > 0 ? 0 : listings.rows;
    const report = parseDecoderReport(await decoder.finish(), read.events, sent);
    return buildDiscoveryFeedRowDecodeCensus({ ...base, read, listings, report });
  } catch (error) {
    decoder?.abort();
    return buildDiscoveryFeedRowDecodeCensus({ ...base, error: postgresFailureFields(error) });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
  }
}

async function main(argv, env = process.env) {
  const options = parseDiscoveryFeedRowDecodeCensusArgs(argv, env);
  const errors = validateDiscoveryFeedRowDecodeCensusOptions(options);
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    return 1;
  }
  const record = await runDiscoveryFeedRowDecodeCensus(options);
  await writeJsonRecord(options.outPath, record);
  if (record.result === "clean") return 0;
  return record.result === "failure" ? 1 : 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
