#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { readEnv, readOption } from "./lib/cli-options.mjs";
import { writeJsonRecord } from "./lib/output-file.mjs";
import { postgresClientConfig, postgresFailureFields } from "./lib/postgres-connection.mjs";

// Read-only census of the stored Catalog events the Discovery category
// projection consumes, classified by the native decoder the Rust runner uses
// (category-projection-backend/examples/category_decode_census.rs). It answers
// one cutover question: which stored events would the native runner refuse
// where the TypeScript projection applies them? Only counts leave the run.
export const DISCOVERY_CATEGORY_DECODE_CENSUS_VERSION = "discovery-category-decode-census/v1";
export const CATEGORY_EVENT_TYPES = Object.freeze([
  "catalog.category.created",
  "catalog.category.revised",
  "catalog.category.published",
  "catalog.category.deprecated",
  "catalog.category.archived",
  "catalog.catalog-item.created",
  "catalog.catalog-item.category-assigned",
  "catalog.catalog-item.category-removed",
  "catalog.catalog-item.published",
  "catalog.catalog-item.retired",
  "catalog.catalog-item.archived",
]);
const DEFAULT_PAGE_SIZE = 500;
const OUTPUT_LIMIT = 1 << 20;
const OUTCOME = /^(?:accepted|refused:(?:unknown-event|wrong-stream|invalid-locale|[A-Za-z]{1,40}:[a-z0-9-]{1,40}))$/u;

// jsonb text is passed through untouched so the decoder sees the stored
// numbers, not values JSON.parse rounded.
const PAGE_SQL = `SELECT global_position::text AS global_position, event_type, stream_id, payload::text AS payload
FROM event_store_events
WHERE event_type = ANY($1::text[]) AND global_position > $2::bigint
ORDER BY global_position
LIMIT $3`;
const HEAD_SQL = "SELECT COALESCE(max(global_position), 0)::text AS head FROM event_store_events";

export function parseDiscoveryCategoryDecodeCensusArgs(argv, env = process.env) {
  return {
    environment: readOption(argv, "--environment") ?? readEnv("DISCOVERY_CATEGORY_CENSUS_ENVIRONMENT", env),
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
    outPath: readOption(argv, "--out") ?? "artifacts/discovery-category-census/discovery-category-decode-census.json",
    decoder: readOption(argv, "--decoder"),
    pageSize: Number(readOption(argv, "--page-size") ?? DEFAULT_PAGE_SIZE),
    databaseUrl: readEnv("DATABASE_URL_CATALOG", env),
  };
}

export function validateDiscoveryCategoryDecodeCensusOptions(options) {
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

export function censusLine(row) {
  // jsonb text output escapes control characters, so a raw newline means the
  // row is not jsonb text and would split the decoder's line framing.
  if (typeof row.payload !== "string" || /[\r\n]/u.test(row.payload)) {
    throw Object.assign(new Error("census row invalid"), { classification: "census-row-invalid" });
  }
  return `{"type":${JSON.stringify(row.event_type)},"streamId":${JSON.stringify(row.stream_id)},"data":${row.payload}}\n`;
}

/**
 * Streams every consumed Catalog event in one repeatable-read, read-only
 * transaction. The transaction is always rolled back: nothing is written.
 */
export async function readCatalogEvents(client, { pageSize, write }) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL statement_timeout = '120s'");
    const head = (await client.query(HEAD_SQL)).rows[0]?.head ?? "0";
    let after = "0";
    let events = 0;
    for (;;) {
      const { rows } = await client.query(PAGE_SQL, [CATEGORY_EVENT_TYPES, after, pageSize]);
      for (const row of rows) {
        await write(censusLine(row));
        events += 1;
        after = row.global_position;
      }
      if (rows.length < pageSize) break;
    }
    return { head, events, lastPosition: after };
  } finally {
    await client.query("ROLLBACK").catch(() => {});
  }
}

/** Runs the decoder with an empty environment: it holds no database authority. */
export function startDecoder(path, spawnProcess = spawn) {
  const child = spawnProcess(path, [], { env: {}, stdio: ["pipe", "pipe", "ignore"] });
  let output = "";
  let oversize = false;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
    if (output.length > OUTPUT_LIMIT) {
      oversize = true;
      child.kill("SIGKILL");
    }
  });
  const failed = () => Object.assign(new Error("census decoder failed"), { classification: "census-decoder-failed" });
  const exited = new Promise((resolve) => {
    child.once("error", () => resolve(-1));
    child.once("close", (code) => resolve(code));
  });
  // One shared rejection, observed here, so writes racing it leave nothing unhandled.
  const died = exited.then(() => {
    throw failed();
  });
  died.catch(() => {});
  // A decoder that exits early closes its stdin; the next write then fails
  // through `closed` instead of an unhandled stream error.
  let closed = false;
  child.stdin.on("error", () => {
    closed = true;
  });
  return {
    async write(line) {
      if (closed) throw failed();
      if (!child.stdin.write(line)) {
        try {
          await Promise.race([once(child.stdin, "drain"), died]);
        } catch {
          throw failed();
        }
      }
    },
    async finish() {
      child.stdin.end();
      const code = await exited;
      if (code !== 0 || oversize || closed) throw failed();
      return output;
    },
    abort() {
      child.kill("SIGKILL");
    },
  };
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
    const accepted = entry?.outcome === "accepted";
    const keys = accepted ? "eventType,events,outcome" : "eventType,events,outcome,streams";
    if (!entry || typeof entry !== "object" || Object.keys(entry).sort().join() !== keys) refuse();
    if (!CATEGORY_EVENT_TYPES.includes(entry.eventType) || !OUTCOME.test(entry.outcome)) refuse();
    if (!Number.isSafeInteger(entry.events) || entry.events < 1) refuse();
    if (!accepted && (!Number.isSafeInteger(entry.streams) || entry.streams < 1 || entry.streams > entry.events))
      refuse();
    const key = entry.eventType + " " + entry.outcome;
    if (seen.has(key)) refuse();
    seen.add(key);
    total += entry.events;
    return accepted
      ? { eventType: entry.eventType, outcome: entry.outcome, events: entry.events }
      : { eventType: entry.eventType, outcome: entry.outcome, events: entry.events, streams: entry.streams };
  });
  if (total !== expectedEvents) refuse();
  return classes;
}

export function buildDiscoveryCategoryDecodeCensus({ environment, checkedAt, decoderSha256, read, classes, error }) {
  const refusedClasses = (classes ?? []).filter((entry) => entry.outcome !== "accepted");
  const refused = refusedClasses.reduce((sum, entry) => sum + entry.events, 0);
  const events = read?.events ?? 0;
  return {
    schemaVersion: DISCOVERY_CATEGORY_DECODE_CENSUS_VERSION,
    environment,
    checkedAt,
    mode: "read-only-repeatable-read",
    source: {
      context: "catalog",
      relation: "event_store_events",
      eventTypes: [...CATEGORY_EVENT_TYPES],
      snapshotHeadPosition: read?.head ?? null,
      lastScannedPosition: read?.lastPosition ?? null,
    },
    decoder: { sha256: decoderSha256 ?? null },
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
      accepted: events - refused,
      refused,
      refusedClassCount: refusedClasses.length,
    },
    classes: classes ?? [],
    ...(error ? { error } : {}),
    result: error ? "failure" : refused > 0 ? "refusals-found" : "clean",
  };
}

export async function runDiscoveryCategoryDecodeCensus(options, dependencies = {}) {
  const connect =
    dependencies.connect ??
    (async () => {
      const client = new pg.Client(postgresClientConfig(options.databaseUrl));
      await client.connect();
      return client;
    });
  const decoderSha256 = createHash("sha256")
    .update(await (dependencies.readDecoder ?? readFile)(options.decoder))
    .digest("hex");
  const base = { environment: options.environment, checkedAt: options.checkedAt, decoderSha256 };
  const decoder = (dependencies.startDecoder ?? startDecoder)(options.decoder);
  let client;
  try {
    client = await connect();
    const read = await readCatalogEvents(client, { pageSize: options.pageSize, write: (line) => decoder.write(line) });
    const classes = parseDecoderReport(await decoder.finish(), read.events);
    return buildDiscoveryCategoryDecodeCensus({ ...base, read, classes });
  } catch (error) {
    decoder.abort();
    return buildDiscoveryCategoryDecodeCensus({ ...base, error: postgresFailureFields(error) });
  } finally {
    await client?.end().catch(() => {});
  }
}

async function main(argv, env = process.env) {
  const options = parseDiscoveryCategoryDecodeCensusArgs(argv, env);
  const errors = validateDiscoveryCategoryDecodeCensusOptions(options);
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    return 1;
  }
  const record = await runDiscoveryCategoryDecodeCensus(options);
  await writeJsonRecord(options.outPath, record);
  if (record.result === "clean") return 0;
  return record.result === "refusals-found" ? 2 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
