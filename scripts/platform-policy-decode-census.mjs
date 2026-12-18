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
import { getContextDatabaseEnvName } from "./lib/sandbox.mjs";
import { startDecoder } from "./discovery-category-decode-census.mjs";
import { censusLine } from "./discovery-item-detail-decode-census.mjs";

// Read-only census for the platform-policy document group cutover. It answers
// the runner README's census question before the native runner takes each
// context's group: which stored policy facts the native plan
// (platform-policy/native-projection-runner/examples/policy_decode_census.rs)
// would stall on, and which writes both runners refuse alike. Only counts
// leave the run.
export const PLATFORM_POLICY_DECODE_CENSUS_VERSION = "platform-policy-decode-census/v1";
// native-projection-runner/src/lib.rs; a test keeps them equal.
export const POLICY_CONTEXTS = Object.freeze([
  "channels",
  "customer-feedback",
  "discovery",
  "identity",
  "marketplace",
  "ordering",
  "payments",
  "platform-operations",
  "public-presence",
  "settlement",
]);
export const POLICY_EVENT_TYPES = Object.freeze([
  "platform-policy.document.created",
  "platform-policy.document.revised",
]);
const DEFAULT_PAGE_SIZE = 500;
const NATIVE_STALL = "native-stalls:unreadable-payload";
const INCUMBENT_STALL = "incumbent-stalls:payload-not-object";
const REFUSED_WRITE = "refused:write";
const DEFERRED = "deferred";
const OUTCOME = new RegExp(
  `^(?:accepted|${REFUSED_WRITE}|${DEFERRED}|${NATIVE_STALL}|${INCUMBENT_STALL}|stalls:[A-Za-z]{1,40})$`,
  "u",
);
const TYPES = POLICY_EVENT_TYPES.map((type) => `'${type}'`).join(", ");
// Both runners page only streams under the document prefix (the shared
// runner's STREAM_PREFIXES and the incumbent's streamPrefixes); facts in any
// other stream reach neither handler. The prefix holds no LIKE wildcard.
export const POLICY_STREAM_PREFIX = "platform-policy.document-";
const SUBSCRIBED = `event_type IN (${TYPES})
  AND stream_id LIKE '${POLICY_STREAM_PREFIX}%'`;

// Whether a string effective time does not parse as the target's timestamptz
// (platform-policy/schema.ts). The write refuses it on both runners. Other
// JSON types, and an absent field, are false: the decoder stalls on the
// former first. The verdict is never SQL NULL.
const invalidTime = (field) =>
  `CASE WHEN jsonb_typeof(payload -> '${field}') = 'string' THEN NOT pg_input_is_valid(payload ->> '${field}', 'timestamptz') ELSE false END`;
export const INVALID_TIME_SQL = `(${invalidTime("effectiveFrom")} OR ${invalidTime("effectiveUntil")})`;

// One ordered pass through a cursor in the context's read-only snapshot: the
// decoder needs global order to defer a quarantined stream's later facts. The
// order names the table's bigint column: the bare name would sort the text
// output column instead.
export const POLICY_CURSOR_SQL = `DECLARE platform_policy_census NO SCROLL CURSOR FOR
SELECT global_position::text AS global_position, event_type, stream_id, payload::text AS payload,
  (${INVALID_TIME_SQL}) AS invalid_time
FROM event_store_events
WHERE ${SUBSCRIBED}
ORDER BY event_store_events.global_position`;
const HEAD_SQL = "SELECT COALESCE(max(global_position), 0)::text AS head FROM event_store_events";
// Both page reads refuse a metadata value that is not an object or null.
const METADATA_SQL = `SELECT count(*)::text AS events
FROM event_store_events
WHERE ${SUBSCRIBED}
  AND jsonb_typeof(metadata) NOT IN ('object', 'null')`;

export function parsePlatformPolicyDecodeCensusArgs(argv, env = process.env) {
  return {
    environment: readOption(argv, "--environment") ?? readEnv("PLATFORM_POLICY_CENSUS_ENVIRONMENT", env),
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
    outPath: readOption(argv, "--out") ?? "artifacts/platform-policy-census/platform-policy-decode-census.json",
    decoder: readOption(argv, "--decoder"),
    pageSize: Number(readOption(argv, "--page-size") ?? DEFAULT_PAGE_SIZE),
    urls: Object.fromEntries(
      POLICY_CONTEXTS.map((context) => [context, readEnv(getContextDatabaseEnvName(context), env)]),
    ),
  };
}

export function validatePlatformPolicyDecodeCensusOptions(options) {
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
  for (const context of POLICY_CONTEXTS) {
    if (!options.urls?.[context]) errors.push(`${getContextDatabaseEnvName(context)} is required.`);
  }
  return errors;
}

const invalidRow = () => Object.assign(new Error("census row invalid"), { classification: "census-row-invalid" });

const count = (value) => {
  const n = Number(value ?? Number.NaN);
  if (!Number.isSafeInteger(n) || n < 0) throw invalidRow();
  return n;
};

/** The decoder's line: the shared census line plus the SQL time verdict. */
export function policyCensusLine(row) {
  if (typeof row.invalid_time !== "boolean") throw invalidRow();
  // Validates the row and frames the stored payload.
  const payload = censusLine(row).split("\t").slice(1).join("\t");
  const header = { type: row.event_type, streamId: row.stream_id, invalidTime: row.invalid_time };
  return `${JSON.stringify(header)}\t${payload}`;
}

/**
 * Streams one context's policy facts in global order in one repeatable-read,
 * read-only transaction, always rolled back.
 */
export async function readContextFacts(client, { pageSize, write }) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL statement_timeout = '300s'");
    const head = (await client.query(HEAD_SQL)).rows[0]?.head ?? "0";
    const metadataNotObject = count((await client.query(METADATA_SQL)).rows[0]?.events);
    await client.query(POLICY_CURSOR_SQL);
    let last = "0";
    let events = 0;
    for (;;) {
      const { rows } = await client.query(`FETCH FORWARD ${pageSize} FROM platform_policy_census`);
      for (const row of rows) {
        if (!POLICY_EVENT_TYPES.includes(row.event_type)) throw invalidRow();
        if (typeof row.stream_id !== "string" || !row.stream_id.startsWith(POLICY_STREAM_PREFIX)) throw invalidRow();
        // Global order is the decoder's premise; refuse anything else.
        if (events > 0 && !(BigInt(row.global_position) > BigInt(last))) {
          throw Object.assign(new Error("census row out of order"), { classification: "census-row-invalid" });
        }
        await write(policyCensusLine(row));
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
  const seen = new Set();
  let total = 0;
  const classes = report.classes.map((entry) => {
    const plain = entry?.outcome === "accepted";
    const keys = plain ? "eventType,events,outcome" : "eventType,events,outcome,streams";
    if (!entry || typeof entry !== "object" || Object.keys(entry).sort().join() !== keys) refuse();
    if (!POLICY_EVENT_TYPES.includes(entry.eventType) || !OUTCOME.test(entry.outcome)) refuse();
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

export function buildPlatformPolicyDecodeCensus({ environment, checkedAt, decoderSha256, contexts, error }) {
  const entries = contexts ?? {};
  const classes = Object.entries(entries).flatMap(([context, { report }]) =>
    (report?.classes ?? []).map((entry) => ({ context, ...entry })),
  );
  const sum = (filter) => classes.filter(filter).reduce((total, entry) => total + entry.events, 0);
  const stalls = sum((entry) => entry.outcome.startsWith("stalls:"));
  const refusedWrites = sum((entry) => entry.outcome === REFUSED_WRITE);
  const deferred = sum((entry) => entry.outcome === DEFERRED);
  const nativeStalls = sum((entry) => entry.outcome === NATIVE_STALL);
  const incumbentStalls = sum((entry) => entry.outcome === INCUMBENT_STALL);
  const reads = Object.values(entries).map(({ read }) => read);
  const metadataNotObject = reads.reduce((total, read) => total + (read?.metadataNotObject ?? 0), 0);
  const events = reads.reduce((total, read) => total + (read?.events ?? 0), 0);
  let result = "clean";
  if (error) result = "failure";
  else if (stalls + nativeStalls > 0) result = "divergent";
  // Both page reads refuse a non-object payload or metadata alike, and both
  // runners quarantine a refused write and defer the stream's later facts.
  else if (refusedWrites + deferred + incumbentStalls + metadataNotObject > 0) result = "incumbent-also-refuses";
  return {
    schemaVersion: PLATFORM_POLICY_DECODE_CENSUS_VERSION,
    environment,
    checkedAt,
    mode: "read-only-repeatable-read",
    sources: Object.fromEntries(
      Object.entries(entries).map(([context, { read }]) => [
        context,
        {
          context,
          relation: "event_store_events",
          eventTypes: [...POLICY_EVENT_TYPES],
          snapshotHeadPosition: read?.head ?? null,
          lastScannedPosition: read?.lastPosition ?? null,
          events: read?.events ?? 0,
          metadataNotObject: read?.metadataNotObject ?? 0,
        },
      ]),
    ),
    decoder: { sha256: decoderSha256 ?? null },
    interpretation: {
      accepted: "accepted facts bind and write what the incumbent writes",
      stalls:
        "stalls:<field> is a field the incumbent may coerce (a number or boolean it binds as text, an object or array), stalls:missingActor an absent actor the incumbent takes from the audit actor; the native context group stalls at it until an operator hands the group back",
      refusedWrites:
        "refused:write is a planned write the target refuses on both runners: a NULL in a NOT NULL column of the history row or a created document, or a string effective time that is not a timestamptz in the census session",
      deferred: "deferred is a later fact in a stream quarantined by a refused write; both runners defer it",
      wholePass:
        "native-stalls:unreadable-payload blocks the native pass only; incumbent-stalls:payload-not-object and metadataNotObject are refused by both page reads alike",
      counts: "metadataNotObject is counted in SQL and overlaps the decoder's classes, including accepted",
    },
    redaction: {
      excludes: [
        "payload values",
        "stream ids",
        "event ids",
        "document ids and policy keys",
        "actor ids",
        "connection strings",
        "secrets",
      ],
    },
    summary: {
      contexts: Object.keys(entries).length,
      events,
      accepted: events - stalls - refusedWrites - deferred - nativeStalls - incumbentStalls,
      stalls,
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

export async function runPlatformPolicyDecodeCensus(options, dependencies = {}) {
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
  const contexts = {};
  let decoder;
  let client;
  try {
    base.decoderSha256 = createHash("sha256")
      .update(await (dependencies.readDecoder ?? readFile)(options.decoder))
      .digest("hex");
    // Each context's group is its own: one decoder per context, so a stream
    // quarantined in one never defers another context's facts.
    for (const context of POLICY_CONTEXTS) {
      decoder = (dependencies.startDecoder ?? startDecoder)(options.decoder);
      client = await connect(options.urls[context]);
      const read = await readContextFacts(client, {
        pageSize: options.pageSize,
        write: (line) => decoder.write(line),
      });
      await client.end().catch(() => {});
      client = undefined;
      const report = parseDecoderReport(await decoder.finish(), read.events);
      decoder = undefined;
      contexts[context] = { read, report };
    }
    return buildPlatformPolicyDecodeCensus({ ...base, contexts });
  } catch (error) {
    decoder?.abort();
    return buildPlatformPolicyDecodeCensus({ ...base, error: postgresFailureFields(error) });
  } finally {
    await client?.end().catch(() => {});
  }
}

async function main(argv, env = process.env) {
  const options = parsePlatformPolicyDecodeCensusArgs(argv, env);
  const errors = validatePlatformPolicyDecodeCensusOptions(options);
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    return 1;
  }
  const record = await runPlatformPolicyDecodeCensus(options);
  await writeJsonRecord(options.outPath, record);
  if (record.result === "clean") return 0;
  return record.result === "failure" ? 1 : 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
