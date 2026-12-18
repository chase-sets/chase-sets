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

// Read-only census for the Discovery item-detail cutover. It answers two
// questions before the native runner takes the group: which stored Catalog
// facts would the native decoder (item-detail-runner/examples/
// item_detail_decode_census.rs) stall or quarantine, and which stored
// item-detail mirror rows would stall a page refresh (page.rs refusals). Only
// counts leave the run.
export const DISCOVERY_ITEM_DETAIL_DECODE_CENSUS_VERSION = "discovery-item-detail-decode-census/v1";
// item-detail-runner/src/lib.rs EVENT_TYPES; a test keeps them equal.
export const ITEM_DETAIL_EVENT_TYPES = Object.freeze([
  "catalog.category.created",
  "catalog.category.revised",
  "catalog.category.published",
  "catalog.category.deprecated",
  "catalog.category.archived",
  "catalog.catalog-item.created",
  "catalog.catalog-item.blueprint-assigned",
  "catalog.catalog-item.field-value-set",
  "catalog.catalog-item.field-value-cleared",
  "catalog.catalog-item.category-assigned",
  "catalog.catalog-item.category-removed",
  "catalog.catalog-item.published",
  "catalog.catalog-item.metadata-revised",
  "catalog.catalog-item.display-identity-resolved",
  "catalog.catalog-item.tags-set",
  "catalog.catalog-item.image-urls-set",
  "catalog.catalog-item.product-asset-sets-set",
  "catalog.catalog-item.image-fallback-set",
  "catalog.catalog-item.image-fallback-cleared",
  "catalog.catalog-item.retired",
  "catalog.catalog-item.archived",
  "catalog.blueprint.created",
  "catalog.blueprint.revised",
  "catalog.blueprint.dimensions-set",
  "catalog.blueprint.product-resolution-rules-set",
  "catalog.blueprint.published",
  "catalog.field.created",
  "catalog.field.configured",
  "catalog.reference-record.created",
  "catalog.reference-record.revised",
  "catalog.reference-record.published",
  "catalog.reference-record.deprecated",
  "catalog.reference-record.archived",
  "catalog.product-contents.resolved",
  "catalog.dimension.created",
  "catalog.dimension.revised",
  "catalog.dimension.option-added",
  "catalog.dimension.option-revised",
  "catalog.dimension.options-reordered",
]);
const DEFAULT_PAGE_SIZE = 500;
const NATIVE_STALL = "native-stalls:unreadable-payload";
const INCUMBENT_STALL = "incumbent-stalls:payload-not-object";
const OUTCOME = new RegExp(
  `^(?:accepted|unhandled|deferred|refused:wrong-stream|${NATIVE_STALL}|${INCUMBENT_STALL}|stalls:[A-Za-z0-9-]{1,40})$`,
  "u",
);
const LITERAL = /^[a-z.-]+$/u;
const TYPE_LIST = ITEM_DETAIL_EVENT_TYPES.map((type) => {
  if (!LITERAL.test(type)) throw new Error("census event type invalid");
  return `'${type}'`;
}).join(", ");

// One ordered pass through a cursor in the read-only snapshot: the decoder
// needs per-stream order to defer a quarantined stream's later facts.
const CURSOR_SQL = `DECLARE item_detail_census NO SCROLL CURSOR FOR
SELECT global_position::text AS global_position, event_type, stream_id, payload::text AS payload
FROM event_store_events
WHERE event_type IN (${TYPE_LIST})
ORDER BY global_position`;
const HEAD_SQL = "SELECT COALESCE(max(global_position), 0)::text AS head FROM event_store_events";
// The incumbent's page read also refuses a metadata value that is not an
// object (a JSON null reads as {}); the native runner never reads metadata.
const METADATA_SQL = `SELECT count(*)::text AS events
FROM event_store_events
WHERE event_type IN (${TYPE_LIST})
  AND jsonb_typeof(metadata) NOT IN ('object', 'null')`;

// Stored mirror shapes page.rs refuses (Error::State), so every refresh of an
// item that holds one stalls the group. Each query counts rows, nothing else.
const isArray = (column) => `jsonb_typeof(${column}) = 'array'`;
const elements = (column) => `jsonb_array_elements(CASE WHEN ${isArray(column)} THEN ${column} ELSE '[]'::jsonb END)`;
// A string array as page.rs reads it: absent or null, or an array of strings only.
const notStringArray = (value) =>
  `(${value} IS NOT NULL AND jsonb_typeof(${value}) <> 'null' AND (jsonb_typeof(${value}) <> 'array' OR EXISTS (SELECT 1 FROM jsonb_array_elements(${value}) AS s WHERE jsonb_typeof(s) <> 'string')))`;
export const MIRROR_CHECKS = Object.freeze({
  fieldValueNullEntry: `SELECT count(*)::text AS rows FROM discovery_item_detail_catalog_items
WHERE EXISTS (SELECT 1 FROM ${elements("field_values")} AS e WHERE jsonb_typeof(e) = 'null')`,
  fieldValueCompositeFieldId: `SELECT count(*)::text AS rows FROM discovery_item_detail_catalog_items
WHERE EXISTS (SELECT 1 FROM ${elements("field_values")} AS e
  WHERE jsonb_typeof(e) = 'object' AND jsonb_typeof(e -> 'fieldId') IN ('array', 'object'))`,
  subtitleI18nArray: `SELECT count(*)::text AS rows FROM discovery_item_detail_catalog_items WHERE ${isArray("subtitle_i18n")}`,
  imageFallbackArray: `SELECT count(*)::text AS rows FROM discovery_item_detail_catalog_items WHERE ${isArray("image_fallback")}`,
  referenceRelationshipNullEntry: `SELECT count(*)::text AS rows FROM discovery_item_detail_catalog_reference_records
WHERE EXISTS (SELECT 1 FROM ${elements("relationships")} AS e WHERE jsonb_typeof(e) = 'null')`,
  blueprintDimensionRule: `SELECT count(*)::text AS rows FROM discovery_item_detail_catalog_blueprints
WHERE EXISTS (SELECT 1 FROM ${elements("dimension_rules")} AS r WHERE
  jsonb_typeof(r -> 'dimensionId') IS DISTINCT FROM 'string'
  OR (r ? 'appliesWhen' AND jsonb_typeof(r -> 'appliesWhen') NOT IN ('null', 'array'))
  OR EXISTS (SELECT 1 FROM ${elements("r -> 'appliesWhen'")} AS c WHERE
    jsonb_typeof(c -> 'dimensionId') IS DISTINCT FROM 'string' OR ${notStringArray("c -> 'optionIds'")})
  OR ${notStringArray("r -> 'allowedOptionIds'")})`,
});

export function parseDiscoveryItemDetailDecodeCensusArgs(argv, env = process.env) {
  return {
    environment: readOption(argv, "--environment") ?? readEnv("DISCOVERY_ITEM_DETAIL_CENSUS_ENVIRONMENT", env),
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
    outPath:
      readOption(argv, "--out") ?? "artifacts/discovery-item-detail-census/discovery-item-detail-decode-census.json",
    decoder: readOption(argv, "--decoder"),
    pageSize: Number(readOption(argv, "--page-size") ?? DEFAULT_PAGE_SIZE),
    catalogUrl: readEnv("DATABASE_URL_CATALOG", env),
    discoveryUrl: readEnv("DATABASE_URL_DISCOVERY", env),
  };
}

export function validateDiscoveryItemDetailDecodeCensusOptions(options) {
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

/** A JSON header, a tab, then the stored jsonb text untouched so no number is rounded. */
export function censusLine(row) {
  // jsonb text output escapes control characters, so a raw line break means the
  // row is not jsonb text and would split the decoder's line framing.
  if (
    typeof row.payload !== "string" ||
    typeof row.stream_id !== "string" ||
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
      const { rows } = await client.query(`FETCH FORWARD ${pageSize} FROM item_detail_census`);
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

/** Counts the stored mirror rows a page refresh refuses, in one read-only snapshot. */
export async function readMirrorState(client) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL statement_timeout = '120s'");
    const mirror = {};
    for (const [name, sql] of Object.entries(MIRROR_CHECKS)) {
      mirror[name] = count((await client.query(sql)).rows[0]?.rows);
    }
    return mirror;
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
    const plain = entry?.outcome === "accepted" || entry?.outcome === "unhandled";
    const keys = plain ? "eventType,events,outcome" : "eventType,events,outcome,streams";
    if (!entry || typeof entry !== "object" || Object.keys(entry).sort().join() !== keys) refuse();
    if (!ITEM_DETAIL_EVENT_TYPES.includes(entry.eventType) || !OUTCOME.test(entry.outcome)) refuse();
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
  // Each wrong-stream refusal quarantines a stream not yet quarantined, some
  // inside a non-object payload the plan refuses too.
  const refused = sum((entry) => entry.outcome === "refused:wrong-stream");
  if (report.refusedStreams < refused || report.refusedStreams > refused + sum((e) => e.outcome === INCUMBENT_STALL))
    refuse();
  if (report.refusedStreams === 0 && classes.some((entry) => entry.outcome === "deferred")) refuse();
  return { classes, refusedStreams: report.refusedStreams };
}

export function buildDiscoveryItemDetailDecodeCensus({
  environment,
  checkedAt,
  decoderSha256,
  read,
  mirror,
  report,
  error,
}) {
  const classes = report?.classes ?? [];
  const sum = (filter) => classes.filter(filter).reduce((total, entry) => total + entry.events, 0);
  const stalls = sum((entry) => entry.outcome.startsWith("stalls:"));
  const refused = sum((entry) => entry.outcome === "refused:wrong-stream");
  const deferred = sum((entry) => entry.outcome === "deferred");
  const unhandled = sum((entry) => entry.outcome === "unhandled");
  const nativeStalls = sum((entry) => entry.outcome === NATIVE_STALL);
  const incumbentStalls = sum((entry) => entry.outcome === INCUMBENT_STALL);
  const metadataNotObject = read?.metadataNotObject ?? 0;
  const mirrorRefusals = Object.values(mirror ?? {}).reduce((total, n) => total + n, 0);
  const events = read?.events ?? 0;
  let result = "clean";
  if (error) result = "failure";
  else if (stalls > 0 || nativeStalls > 0 || incumbentStalls > 0 || metadataNotObject > 0 || mirrorRefusals > 0)
    result = "divergent";
  else if (refused > 0) result = "incumbent-also-refuses";
  return {
    schemaVersion: DISCOVERY_ITEM_DETAIL_DECODE_CENSUS_VERSION,
    environment,
    checkedAt,
    mode: "read-only-repeatable-read",
    source: {
      context: "catalog",
      relation: "event_store_events",
      eventTypes: [...ITEM_DETAIL_EVENT_TYPES],
      snapshotHeadPosition: read?.head ?? null,
      lastScannedPosition: read?.lastPosition ?? null,
    },
    mirror: {
      context: "discovery",
      relations: [
        "discovery_item_detail_catalog_items",
        "discovery_item_detail_catalog_blueprints",
        "discovery_item_detail_catalog_reference_records",
      ],
      refusingRows: mirror ?? null,
    },
    decoder: { sha256: decoderSha256 ?? null },
    interpretation: {
      stalls:
        "stalls:<reason> stops the native group at that fact until an operator hands it back; the README lists what the incumbent does with each shape",
      wrongStream: "refused:wrong-stream quarantines the stream on both runners; deferred counts its later facts",
      unhandled: "subscribed category lifecycle facts both runners read past",
      wholePass:
        "native-stalls:unreadable-payload blocks the native pass; incumbent-stalls:payload-not-object and metadataNotObject block the incumbent's pass today",
      mirror:
        "refusingRows counts stored mirror rows whose page refresh the native runner refuses; each stalls every later refresh of the items that hold it",
    },
    redaction: {
      excludes: ["payload values", "stream ids", "event ids", "item ids", "connection strings", "secrets"],
    },
    summary: {
      events,
      accepted: events - stalls - refused - deferred - unhandled - nativeStalls - incumbentStalls,
      unhandled,
      stalls,
      refused,
      deferred,
      refusedStreams: report?.refusedStreams ?? 0,
      nativeStalls,
      incumbentStalls,
      metadataNotObject,
      mirrorRefusals,
    },
    classes,
    ...(error ? { error } : {}),
    result,
  };
}

export async function runDiscoveryItemDetailDecodeCensus(options, dependencies = {}) {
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
    const report = parseDecoderReport(await decoder.finish(), read.events);
    const discovery = await connect(options.discoveryUrl);
    clients.push(discovery);
    const mirror = await readMirrorState(discovery);
    return buildDiscoveryItemDetailDecodeCensus({ ...base, read, mirror, report });
  } catch (error) {
    decoder?.abort();
    return buildDiscoveryItemDetailDecodeCensus({ ...base, error: postgresFailureFields(error) });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
  }
}

async function main(argv, env = process.env) {
  const options = parseDiscoveryItemDetailDecodeCensusArgs(argv, env);
  const errors = validateDiscoveryItemDetailDecodeCensusOptions(options);
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    return 1;
  }
  const record = await runDiscoveryItemDetailDecodeCensus(options);
  await writeJsonRecord(options.outPath, record);
  if (record.result === "clean") return 0;
  return record.result === "failure" ? 1 : 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
