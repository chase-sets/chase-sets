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

// Read-only census for the Discovery market projection group cutover. It
// answers the runner README's census questions before the native runner takes
// the group: which stored Identity, Catalog, Inventory, Checkout, Marketplace
// and Ordering facts the native handlers' payload reads
// (market-projection-runner/examples/market_decode_census.rs) would stall on,
// which both runners quarantine alike, and which stored Product Measure
// Publications are incomplete or invalid. Only counts leave the run.
export const DISCOVERY_MARKET_DECODE_CENSUS_VERSION = "discovery-market-decode-census/v1";
// The group's members in manifest order with their subscribed event types
// (market-projection-runner/src/lib.rs); a test keeps them equal.
export const MARKET_MEMBERS = Object.freeze([
  Object.freeze({
    context: "identity",
    eventTypes: Object.freeze([
      "identity.account.created",
      "identity.account.profile-updated",
      "identity.account.suspended",
      "identity.account.reactivated",
      "identity.account.closed",
      "identity.account.badge-assigned",
      "identity.account.badge-removed",
    ]),
  }),
  Object.freeze({
    context: "catalog",
    eventTypes: Object.freeze([
      "catalog.catalog-item.product-measures-resolved",
      "catalog.catalog-item.product-measures-publication-part-recorded",
      "catalog.catalog-item.product-measures-publication-completed",
    ]),
  }),
  Object.freeze({
    context: "inventory",
    eventTypes: Object.freeze([
      "inventory.storage-location.created",
      "inventory.storage-location.updated",
      "inventory.storage-location.archived",
      "inventory.item.created",
      "inventory.item.adjusted",
      "inventory.hold.placed",
      "inventory.hold.converted",
      "inventory.hold.extended",
      "inventory.hold.released",
      "inventory.hold.expired",
    ]),
  }),
  Object.freeze({
    context: "checkout",
    eventTypes: Object.freeze([
      "checkout.sell-list.line-added",
      "checkout.sell-list.line-quantity-set",
      "checkout.sell-list.line-removed",
      "checkout.sell-list.checkout-confirmed",
    ]),
  }),
  Object.freeze({
    context: "marketplace",
    eventTypes: Object.freeze([
      "marketplace.listing.created",
      "marketplace.listing.price-updated",
      "marketplace.listing.quantity-cap-updated",
      "marketplace.listing.purchase-limits-updated",
      "marketplace.listing.certification-number-set",
      "marketplace.listing.published",
      "marketplace.listing.paused",
      "marketplace.listing.auto-unlisted",
      "marketplace.listing.operator-unlisted",
      "marketplace.listing.withdrawn",
      "marketplace.seller-listing-availability.disabled",
      "marketplace.seller-listing-availability.enabled",
      "marketplace.offer.submitted",
      "marketplace.offer.price-updated",
      "marketplace.offer.paused",
      "marketplace.offer.resumed",
      "marketplace.offer.withdrawn",
      "marketplace.offer.accepted",
      "marketplace.review.submitted",
      "marketplace.review.updated",
      "marketplace.review.withdrawn",
      "marketplace.review.revealed",
      "marketplace.review.feedback-redacted",
      "marketplace.review.reply-submitted",
      "marketplace.review.reply-withdrawn",
      "marketplace.review-scoring.disposition-projected.v1",
      "marketplace.review-hold.placed",
      "marketplace.review-hold.extended",
      "marketplace.review-hold.reduced",
      "marketplace.review-hold.released",
      "marketplace.review-hold.terminal-recorded",
    ]),
  }),
  Object.freeze({
    context: "ordering",
    eventTypes: Object.freeze(["ordering.seller-capacity.reached", "ordering.seller-capacity.cleared"]),
  }),
]);
const EVENT_TYPES = MARKET_MEMBERS.flatMap((member) => member.eventTypes);
const DEFAULT_PAGE_SIZE = 500;
const NATIVE_STALL = "native-stalls:unreadable-payload";
const INCUMBENT_STALL = "incumbent-stalls:payload-not-object";
const DEFERRED = "deferred";
const OUTCOME = new RegExp(
  `^(?:accepted|${DEFERRED}|${NATIVE_STALL}|${INCUMBENT_STALL}|(?:stalls|poisons|refused):[A-Za-z]{1,40})$`,
  "u",
);
const LITERAL = /^[a-z0-9.-]+$/u;
const typeList = (types) =>
  types
    .map((type) => {
      if (!LITERAL.test(type)) throw new Error("census event type invalid");
      return `'${type}'`;
    })
    .join(", ");

// One ordered pass per member through a cursor in its source's read-only
// snapshot: the decoder needs each source's global order to stage Product
// Measure Publication parts and to defer a quarantined stream's later facts.
// None of the members narrows its page by stream prefix. The order names the
// table's bigint column: the bare name would sort the text output column.
export const memberCursorSql = (eventTypes) => `DECLARE discovery_market_census NO SCROLL CURSOR FOR
SELECT global_position::text AS global_position, event_type, stream_id, stream_version::text AS stream_version,
  payload::text AS payload
FROM event_store_events
WHERE event_type IN (${typeList(eventTypes)})
ORDER BY event_store_events.global_position`;
const HEAD_SQL = "SELECT COALESCE(max(global_position), 0)::text AS head FROM event_store_events";
// Both page reads refuse a metadata value that is not an object or null.
const metadataSql = (eventTypes) => `SELECT count(*)::text AS events
FROM event_store_events
WHERE event_type IN (${typeList(eventTypes)})
  AND jsonb_typeof(metadata) NOT IN ('object', 'null')`;

export function parseDiscoveryMarketDecodeCensusArgs(argv, env = process.env) {
  return {
    environment: readOption(argv, "--environment") ?? readEnv("DISCOVERY_MARKET_CENSUS_ENVIRONMENT", env),
    checkedAt: readOption(argv, "--checked-at") ?? new Date().toISOString(),
    outPath: readOption(argv, "--out") ?? "artifacts/discovery-market-census/discovery-market-decode-census.json",
    decoder: readOption(argv, "--decoder"),
    pageSize: Number(readOption(argv, "--page-size") ?? DEFAULT_PAGE_SIZE),
    urls: Object.fromEntries(
      MARKET_MEMBERS.map(({ context }) => [context, readEnv(getContextDatabaseEnvName(context), env)]),
    ),
  };
}

export function validateDiscoveryMarketDecodeCensusOptions(options) {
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
  for (const { context } of MARKET_MEMBERS) {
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

/** The decoder's line: the shared census line plus the stream version. */
export function marketCensusLine(row) {
  const raw = row.stream_version;
  if (typeof raw !== "string" || !/^[1-9]\d{0,15}$/u.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw invalidRow();
  }
  // Validates the row and frames the stored payload.
  const payload = censusLine(row).split("\t").slice(1).join("\t");
  const header = { type: row.event_type, streamId: row.stream_id, version: Number(raw) };
  return `${JSON.stringify(header)}\t${payload}`;
}

/**
 * Streams one member's subscribed facts in global order in one
 * repeatable-read, read-only transaction, always rolled back.
 */
export async function readMemberFacts(client, { eventTypes, pageSize, write }) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await client.query("SET LOCAL statement_timeout = '300s'");
    const head = (await client.query(HEAD_SQL)).rows[0]?.head ?? "0";
    const metadataNotObject = count((await client.query(metadataSql(eventTypes))).rows[0]?.events);
    await client.query(memberCursorSql(eventTypes));
    let last = "0";
    let events = 0;
    for (;;) {
      const { rows } = await client.query(`FETCH FORWARD ${pageSize} FROM discovery_market_census`);
      for (const row of rows) {
        if (!eventTypes.includes(row.event_type)) throw invalidRow();
        // Global order is the decoder's premise; refuse anything else.
        if (events > 0 && !(BigInt(row.global_position) > BigInt(last))) {
          throw Object.assign(new Error("census row out of order"), { classification: "census-row-invalid" });
        }
        await write(marketCensusLine(row));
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
    if (!EVENT_TYPES.includes(entry.eventType) || !OUTCOME.test(entry.outcome)) refuse();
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

export function buildDiscoveryMarketDecodeCensus({ environment, checkedAt, decoderSha256, reads, report, error }) {
  const classes = report?.classes ?? [];
  const sum = (filter) => classes.filter(filter).reduce((total, entry) => total + entry.events, 0);
  const stalls = sum((entry) => entry.outcome.startsWith("stalls:"));
  const poisons = sum((entry) => entry.outcome.startsWith("poisons:"));
  const refusedWrites = sum((entry) => entry.outcome.startsWith("refused:"));
  const deferred = sum((entry) => entry.outcome === DEFERRED);
  const nativeStalls = sum((entry) => entry.outcome === NATIVE_STALL);
  const incumbentStalls = sum((entry) => entry.outcome === INCUMBENT_STALL);
  const memberReads = Object.values(reads ?? {});
  const metadataNotObject = memberReads.reduce((total, read) => total + (read?.metadataNotObject ?? 0), 0);
  const events = memberReads.reduce((total, read) => total + (read?.events ?? 0), 0);
  let result = "clean";
  if (error) result = "failure";
  else if (stalls + nativeStalls > 0) result = "divergent";
  // Both page reads refuse a non-object payload or metadata alike, and both
  // runners quarantine a poisoned stream or a refused write and defer its
  // later facts.
  else if (poisons + refusedWrites + deferred + incumbentStalls + metadataNotObject > 0) {
    result = "incumbent-also-refuses";
  }
  return {
    schemaVersion: DISCOVERY_MARKET_DECODE_CENSUS_VERSION,
    environment,
    checkedAt,
    mode: "read-only-repeatable-read",
    sources: Object.fromEntries(
      MARKET_MEMBERS.filter(({ context }) => reads?.[context]).map(({ context, eventTypes }) => [
        context,
        {
          context,
          relation: "event_store_events",
          eventTypes: [...eventTypes],
          snapshotHeadPosition: reads[context].head ?? null,
          lastScannedPosition: reads[context].lastPosition ?? null,
          events: reads[context].events ?? 0,
          metadataNotObject: reads[context].metadataNotObject ?? 0,
        },
      ]),
    ),
    decoder: { sha256: decoderSha256 ?? null },
    interpretation: {
      accepted: "accepted facts pass every payload read that can stop the native handler",
      stalls:
        "stalls:<field> is a value the incumbent may coerce (a non-string slug part, topic or patch id, or JSON text serde_json refuses); the native group stalls at it until an operator hands the group back, where the incumbent applies it. An offer update is counted even though it stalls only when its offer row exists",
      poisons:
        "poisons:<field> is a read that throws in the incumbent (a stream id with another prefix, a non-string slug id, missing purchase limits, an invalid certification number, scoring fact or Product Measure Publication, remaining lines that are not an array); both runners quarantine the stream",
      refusedWrites:
        "refused:<field> is a NULL key the target refuses on both runners before the read that would stall; both quarantine the stream",
      deferred: "deferred is a later fact in a stream its member quarantined; both runners defer it",
      publications:
        "Product Measure Publication parts are staged in memory in each stream's order and every completion is assembled from them by the runner's own assembly; poisons:publication counts the incomplete or invalid ones",
      unclassified:
        "stops that depend on stored rows rather than payloads are not classified: a target row both runners' statements refuse, a NULL id a statement returns, and the feed row refresh's item pages, which the Discovery feed row decode census reads",
      wholePass:
        "native-stalls:unreadable-payload blocks the native pass only; incumbent-stalls:payload-not-object and metadataNotObject are refused by both page reads alike",
      counts: "metadataNotObject is counted in SQL and overlaps the decoder's classes, including accepted",
    },
    redaction: {
      excludes: [
        "payload values",
        "stream ids",
        "event ids",
        "account, listing, offer, review, order and catalog item ids",
        "prices, quantities and measures",
        "connection strings",
        "secrets",
      ],
    },
    summary: {
      events,
      accepted: events - stalls - poisons - refusedWrites - deferred - nativeStalls - incumbentStalls,
      stalls,
      poisons,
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

export async function runDiscoveryMarketDecodeCensus(options, dependencies = {}) {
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
    // One decoder for the group: its members' streams never share a name.
    decoder = (dependencies.startDecoder ?? startDecoder)(options.decoder);
    const write = (line) => decoder.write(line);
    const reads = {};
    for (const { context, eventTypes } of MARKET_MEMBERS) {
      client = await connect(options.urls[context]);
      reads[context] = await readMemberFacts(client, { eventTypes, pageSize: options.pageSize, write });
      await client.end().catch(() => {});
      client = undefined;
    }
    const events = Object.values(reads).reduce((total, read) => total + read.events, 0);
    const report = parseDecoderReport(await decoder.finish(), events);
    return buildDiscoveryMarketDecodeCensus({ ...base, reads, report });
  } catch (error) {
    decoder?.abort();
    return buildDiscoveryMarketDecodeCensus({ ...base, error: postgresFailureFields(error) });
  } finally {
    await client?.end().catch(() => {});
  }
}

async function main(argv, env = process.env) {
  const options = parseDiscoveryMarketDecodeCensusArgs(argv, env);
  const errors = validateDiscoveryMarketDecodeCensusOptions(options);
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    return 1;
  }
  const record = await runDiscoveryMarketDecodeCensus(options);
  await writeJsonRecord(options.outPath, record);
  if (record.result === "clean") return 0;
  return record.result === "failure" ? 1 : 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv.slice(2));
}
