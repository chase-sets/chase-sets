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

// Read-only census of the stored Catalog events the Discovery search-item
// projection consumes, classified by the native decoder and envelope the Rust
// runner uses (search-projection-backend/examples/search_decode_census.rs). It
// answers two questions for the search cutover: which stored events would the
// native runner refuse, and do stored field values use the JSON shapes the
// native document builder refuses or only matches for parity? Only counts
// leave the run.
export const DISCOVERY_SEARCH_DECODE_CENSUS_VERSION = "discovery-search-decode-census/v1";
// search-projection-runner/src/lib.rs EVENT_TYPES; a test keeps them equal.
export const SEARCH_EVENT_TYPES = Object.freeze([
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
  "catalog.catalog-item.aliases-resolved",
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
  "catalog.field.created",
  "catalog.field.configured",
  "catalog.reference-record.created",
  "catalog.reference-record.revised",
  "catalog.reference-record.published",
  "catalog.reference-record.deprecated",
  "catalog.reference-record.archived",
  "catalog.dimension.created",
  "catalog.dimension.revised",
  "catalog.dimension.option-added",
  "catalog.dimension.option-revised",
  "catalog.dimension.options-reordered",
  "catalog.product-contents.resolved",
]);
/**
 * Field-value classes the decoder reports. It builds each accepted value into
 * a search document with the native builder under every field definition it
 * could meet. `any-definition` refusals happen whatever the field is;
 * `filterable`, `localized-text`, `card-number` and `unresolved-reference`
 * refusals depend
 * on the field's definition or reference when the item is refreshed, which an
 * event census cannot see. The supplementary string is the incumbent's UTF-16
 * split, matched only for parity and awaiting a decision.
 */
const DOCUMENT_REFUSAL =
  /^document-refused:[A-Za-z][A-Za-z0-9._]{0,39}:(any-definition|filterable|localized-text|card-number|unresolved-reference)$/u;
export function valueShapeClass(shape) {
  if (shape === "values-text-supplementary") return "parity-matched-defect";
  const match = DOCUMENT_REFUSAL.exec(shape);
  if (!match) return undefined;
  return match[1] === "any-definition" ? "native-refuses" : "native-may-refuse";
}
const DEFAULT_PAGE_SIZE = 500;
const OUTCOME =
  /^(?:accepted|deferred|refused:(?:unknown-event|wrong-stream|unreadable-payload|[A-Za-z][A-Za-z0-9._]{0,39}:[a-z-]{1,40}))$/u;
const LITERAL = /^[a-z.-]+$/u;

// One ordered pass through a cursor in the read-only snapshot: the decoder
// needs per-stream order to defer a quarantined stream's later events. The
// event types are fixed constants.
const CURSOR_SQL = `DECLARE search_census NO SCROLL CURSOR FOR
SELECT global_position::text AS global_position, event_type, stream_id, payload::text AS payload
FROM event_store_events
WHERE event_type IN (${SEARCH_EVENT_TYPES.map((type) => {
  if (!LITERAL.test(type)) throw new Error("census event type invalid");
  return `'${type}'`;
}).join(", ")})
-- The table's bigint column: the bare name sorts the text output column.
ORDER BY event_store_events.global_position`;
const HEAD_SQL = "SELECT COALESCE(max(global_position), 0)::text AS head FROM event_store_events";

export function parseDiscoverySearchDecodeCensusArgs(argv, env = process.env) {
  return {
    environment: readOption(argv, "--environment") ?? readEnv("DISCOVERY_SEARCH_CENSUS_ENVIRONMENT", env),
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
    outPath: readOption(argv, "--out") ?? "artifacts/discovery-search-census/discovery-search-decode-census.json",
    decoder: readOption(argv, "--decoder"),
    pageSize: Number(readOption(argv, "--page-size") ?? DEFAULT_PAGE_SIZE),
    databaseUrl: readEnv("DATABASE_URL_CATALOG", env),
  };
}

export function validateDiscoverySearchDecodeCensusOptions(options) {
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
  if (!options.databaseUrl) errors.push("DATABASE_URL_CATALOG is required.");
  return errors;
}

/** A JSON header, a tab, then the stored jsonb text untouched so no number is rounded. */
export function censusLine(row) {
  // jsonb text output escapes control characters, so a raw line break means the
  // row is not jsonb text and would split the decoder's line framing.
  if (typeof row.payload !== "string" || /[\r\n]/u.test(row.payload) || !/^-?\d+$/u.test(row.global_position ?? "")) {
    throw Object.assign(new Error("census row invalid"), { classification: "census-row-invalid" });
  }
  const header = { type: row.event_type, streamId: row.stream_id, globalPosition: row.global_position };
  return `${JSON.stringify(header)}\t${row.payload}\n`;
}

/**
 * Streams every consumed Catalog event in global order in one repeatable-read,
 * read-only transaction. The transaction is always rolled back: nothing is written.
 */
export async function readCatalogEvents(client, { pageSize, write }) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL statement_timeout = '300s'");
    const head = (await client.query(HEAD_SQL)).rows[0]?.head ?? "0";
    await client.query(CURSOR_SQL);
    let last = "0";
    let events = 0;
    for (;;) {
      const { rows } = await client.query(`FETCH FORWARD ${pageSize} FROM search_census`);
      for (const row of rows) {
        await write(censusLine(row));
        events += 1;
        last = row.global_position;
      }
      if (rows.length < pageSize) break;
    }
    return { head, events, lastPosition: last };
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
  if (
    !report ||
    typeof report !== "object" ||
    Object.keys(report).sort().join() !== "classes,events,refusedStreams,valueShapes"
  )
    refuse();
  if (report.events !== expectedEvents || !Array.isArray(report.classes) || !Array.isArray(report.valueShapes))
    refuse();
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
    if (!SEARCH_EVENT_TYPES.includes(entry.eventType) || !OUTCOME.test(entry.outcome)) refuse();
    if (!Number.isSafeInteger(entry.events) || entry.events < 1) refuse();
    if (!accepted && (!Number.isSafeInteger(entry.streams) || entry.streams < 1 || entry.streams > entry.events))
      refuse();
    const key = entry.eventType + " " + entry.outcome;
    if (seen.has(key)) refuse();
    seen.add(key);
    total += entry.events;
    if (accepted) return { eventType: entry.eventType, outcome: entry.outcome, events: entry.events };
    return { eventType: entry.eventType, outcome: entry.outcome, events: entry.events, streams: entry.streams };
  });
  if (total !== expectedEvents) refuse();
  const refusedEvents = classes
    .filter((entry) => entry.outcome.startsWith("refused:"))
    .reduce((sum, entry) => sum + entry.events, 0);
  if (report.refusedStreams > refusedEvents || (refusedEvents > 0 && report.refusedStreams < 1)) refuse();
  const fieldValues = classes.find(
    (entry) => entry.eventType === "catalog.catalog-item.field-value-set" && entry.outcome === "accepted",
  );
  const shapes = new Set();
  const valueShapes = report.valueShapes.map((entry) => {
    if (!entry || typeof entry !== "object" || Object.keys(entry).sort().join() !== "events,shape,streams") refuse();
    const native = typeof entry.shape === "string" ? valueShapeClass(entry.shape) : undefined;
    if (!native || shapes.has(entry.shape)) refuse();
    shapes.add(entry.shape);
    // Shapes are counted only among accepted field-value events.
    if (!Number.isSafeInteger(entry.events) || entry.events < 1 || entry.events > (fieldValues?.events ?? 0)) refuse();
    if (!Number.isSafeInteger(entry.streams) || entry.streams < 1 || entry.streams > entry.events) refuse();
    return { shape: entry.shape, events: entry.events, streams: entry.streams, native };
  });
  return { classes, refusedStreams: report.refusedStreams, valueShapes };
}

export function buildDiscoverySearchDecodeCensus({ environment, checkedAt, decoderSha256, read, report, error }) {
  const classes = report?.classes ?? [];
  const valueShapes = report?.valueShapes ?? [];
  const sum = (entries, filter) => entries.filter(filter).reduce((total, entry) => total + entry.events, 0);
  const refused = sum(classes, (entry) => entry.outcome.startsWith("refused:"));
  const deferred = sum(classes, (entry) => entry.outcome === "deferred");
  const refusedValues = sum(valueShapes, (entry) => entry.native === "native-refuses");
  const possiblyRefusedValues = sum(valueShapes, (entry) => entry.native === "native-may-refuse");
  const parityDefects = sum(valueShapes, (entry) => entry.native === "parity-matched-defect");
  const events = read?.events ?? 0;
  let result = "clean";
  if (error) result = "failure";
  else if (refused > 0 || refusedValues > 0 || possiblyRefusedValues > 0) result = "divergent";
  else if (parityDefects > 0) result = "parity-defects-only";
  return {
    schemaVersion: DISCOVERY_SEARCH_DECODE_CENSUS_VERSION,
    environment,
    checkedAt,
    mode: "read-only-repeatable-read",
    source: {
      context: "catalog",
      relation: "event_store_events",
      eventTypes: [...SEARCH_EVENT_TYPES],
      snapshotHeadPosition: read?.head ?? null,
      lastScannedPosition: read?.lastPosition ?? null,
    },
    decoder: { sha256: decoderSha256 ?? null },
    interpretation: {
      deferred: "events after a stream's first refusal, which the native runner would hold behind that quarantine",
      refused:
        "no incumbent outcome is characterized for search refusals; each refused class must be inspected before cutover",
      unreadablePayload:
        "refused:unreadable-payload is pass-blocking, not a quarantine: the runner cannot read the page, so the projection stalls at that event",
      valueShapes:
        "accepted field-value events the native document builder refuses whatever the field's definition (native-refuses), refuses only as a filterable, localized text or card-number field or an unresolved reference (native-may-refuse), or matches only for parity (parity-matched-defect)",
      scope:
        "clean covers the event decoder and field values only; other document inputs (mirror rows, references, aliases, contents) are not built here",
    },
    redaction: {
      excludes: [
        "payload values",
        "stream ids",
        "event ids",
        "tenant ids",
        "user ids",
        "connection strings",
        "secrets",
      ],
    },
    summary: {
      events,
      accepted: events - refused - deferred,
      refused,
      deferred,
      refusedStreams: report?.refusedStreams ?? 0,
      fieldValuesNativeRefuses: refusedValues,
      fieldValuesNativeMayRefuse: possiblyRefusedValues,
      fieldValuesParityDefects: parityDefects,
    },
    classes,
    valueShapes,
    ...(error ? { error } : {}),
    result,
  };
}

export async function runDiscoverySearchDecodeCensus(options, dependencies = {}) {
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
    const read = await readCatalogEvents(client, { pageSize: options.pageSize, write: (line) => decoder.write(line) });
    const report = parseDecoderReport(await decoder.finish(), read.events);
    return buildDiscoverySearchDecodeCensus({ ...base, read, report });
  } catch (error) {
    decoder?.abort();
    return buildDiscoverySearchDecodeCensus({ ...base, error: postgresFailureFields(error) });
  } finally {
    await client?.end().catch(() => {});
  }
}

async function main(argv, env = process.env) {
  const options = parseDiscoverySearchDecodeCensusArgs(argv, env);
  const errors = validateDiscoverySearchDecodeCensusOptions(options);
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    return 1;
  }
  const record = await runDiscoverySearchDecodeCensus(options);
  await writeJsonRecord(options.outPath, record);
  if (record.result === "clean") return 0;
  return record.result === "failure" ? 1 : 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
