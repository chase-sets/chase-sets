import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ALERT_NOTIFICATION_EVENT_TYPES,
  DISCOVERY_ALERT_NOTIFICATION_DECODE_CENSUS_VERSION,
  WRITE_REFUSED_SQL,
  buildDiscoveryAlertNotificationDecodeCensus,
  parseDecoderReport,
  parseDiscoveryAlertNotificationDecodeCensusArgs,
  readNotificationFacts,
  runDiscoveryAlertNotificationDecodeCensus,
  notificationCensusLine,
  validateDiscoveryAlertNotificationDecodeCensusOptions,
} from "./discovery-alert-notification-decode-census.mjs";

const decoder = process.platform === "win32" ? "C:\\census\\decoder" : "/census/decoder";
const CREATED = "marketplace.listing.created";
const QUANTITY = "marketplace.listing.quantity-cap-updated";
const STREAM = "marketplace.listing-a";
const row = (position, payload = '{"listingId": "a"}', type = CREATED, refused = false) => ({
  global_position: String(position),
  event_type: type,
  stream_id: STREAM,
  payload,
  write_refused: refused,
});

function fakeClient(pages, { failOn, metadataNotObject = "0", versions = "0" } = {}) {
  const queries = [];
  let page = 0;
  return {
    queries,
    ended: false,
    async query(sql) {
      queries.push({ sql });
      if (failOn && sql.includes(failOn)) throw Object.assign(new Error("boom"), { code: "57014" });
      if (sql.includes("max(global_position)")) return { rows: [{ head: "900" }] };
      if (sql.includes("jsonb_typeof(metadata)")) return { rows: [{ events: metadataNotObject }] };
      if (sql.includes("stream_version > 2147483647")) return { rows: [{ events: versions }] };
      if (sql.startsWith("FETCH")) return { rows: pages[page++] ?? [] };
      return { rows: [] };
    },
    async end() {
      this.ended = true;
    },
  };
}

const report = (classes) => JSON.stringify({ events: classes.reduce((sum, c) => sum + c.events, 0), classes });

describe("discovery product-alert notification decode census", () => {
  it("keeps its event types equal to the worker's subscription and the native runner", () => {
    const contract = JSON.parse(
      readFileSync(new URL("../bounded-contexts/discovery/tests/worker-graph.contract.json", import.meta.url), "utf8"),
    );
    const subscriptions = [];
    JSON.stringify(contract.runners, (_key, value) => {
      if (value?.subscriptionName === "discovery.marketplace-product-alert-notifications") subscriptions.push(value);
      return value;
    });
    expect(subscriptions.length).toBeGreaterThan(0);
    const sorted = [...ALERT_NOTIFICATION_EVENT_TYPES].sort();
    for (const subscription of subscriptions) expect([...subscription.eventTypes].sort()).toEqual(sorted);
    const runner = readFileSync(
      new URL(
        "../bounded-contexts/discovery/features/product-alerts/integrations/notifications/notification-runner/src/lib.rs",
        import.meta.url,
      ),
      "utf8",
    );
    const constants = Object.fromEntries(
      [...runner.matchAll(/pub const ([A-Z_]+): &str = "([^"]+)";/gu)].map((match) => [match[1], match[2]]),
    );
    const list = /pub const EVENT_TYPES: \[&str; \d+\] = \[([^\]]+)\]/u.exec(runner)?.[1] ?? "";
    expect(
      list
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean)
        .map((name) => constants[name])
        .sort(),
    ).toEqual(sorted);
  });

  it("parses and validates its options without echoing the database URL", () => {
    const options = parseDiscoveryAlertNotificationDecodeCensusArgs(
      ["--environment", "production", "--decoder", decoder, "--page-size", "2"],
      { DATABASE_URL_MARKETPLACE: "postgresql://u:p@h/m" },
    );
    expect(options).toMatchObject({ environment: "production", decoder, pageSize: 2 });
    expect(validateDiscoveryAlertNotificationDecodeCensusOptions(options)).toEqual([]);
    const errors = validateDiscoveryAlertNotificationDecodeCensusOptions(
      parseDiscoveryAlertNotificationDecodeCensusArgs(
        ["--environment", "dev", "--decoder", "relative", "--page-size", "0"],
        { DATABASE_URL_DISCOVERY: "postgresql://u:p@h/db" },
      ),
    );
    expect(errors).toEqual([
      "--environment must be staging or production.",
      "--decoder must be the absolute path of the built census decoder.",
      "--page-size must be an integer from 1 to 5000.",
      "DATABASE_URL_MARKETPLACE is required.",
    ]);
    expect(errors.join()).not.toContain("postgresql://");
  });

  it("reads the subscribed facts through one ordered cursor in a read-only snapshot and always rolls back", async () => {
    const client = fakeClient([[row(5), row(7)], [row(9, "{}", QUANTITY, true)]]);
    const lines = [];
    const read = await readNotificationFacts(client, { pageSize: 2, write: async (line) => lines.push(line) });
    expect(read).toEqual({
      head: "900",
      events: 3,
      lastPosition: "9",
      metadataNotObject: 0,
      versionOutOfRange: 0,
    });
    expect(lines[0]).toBe(
      `${JSON.stringify({ type: CREATED, streamId: STREAM, writeRefused: false })}\t{"listingId": "a"}\n`,
    );
    expect(lines.at(-1)).toBe(`${JSON.stringify({ type: QUANTITY, streamId: STREAM, writeRefused: true })}\t{}\n`);
    const sql = client.queries.map((query) => query.sql);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(sql[1]).toBe("SET LOCAL statement_timeout = '300s'");
    const cursor = sql.find((text) => text.startsWith("DECLARE alert_notification_census NO SCROLL CURSOR FOR"));
    expect(cursor).toContain(`COALESCE(${WRITE_REFUSED_SQL}, false) AS write_refused`);
    for (const type of ALERT_NOTIFICATION_EVENT_TYPES) expect(cursor).toContain(`'${type}'`);
    expect(cursor).toMatch(/\nORDER BY event_store_events\.global_position$/u);
    expect(sql.filter((text) => text.startsWith("FETCH"))).toEqual([
      "FETCH FORWARD 2 FROM alert_notification_census",
      "FETCH FORWARD 2 FROM alert_notification_census",
    ]);
    expect(sql.at(-1)).toBe("ROLLBACK");
    expect(sql.every((text) => !/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u.test(text))).toBe(true);
    const counted = fakeClient([], { versions: "2" });
    expect(await readNotificationFacts(counted, { pageSize: 2, write: async () => {} })).toMatchObject({
      versionOutOfRange: 2,
    });

    const failing = fakeClient([], { failOn: "FETCH" });
    await expect(readNotificationFacts(failing, { pageSize: 2, write: async () => {} })).rejects.toThrow("boom");
    expect(failing.queries.at(-1).sql).toBe("ROLLBACK");
    const garbled = fakeClient([], { versions: "-1" });
    await expect(readNotificationFacts(garbled, { pageSize: 2, write: async () => {} })).rejects.toThrow(
      "census count invalid",
    );
    expect(garbled.queries.at(-1).sql).toBe("ROLLBACK");
    const disordered = fakeClient([[row(10), row(9)]]);
    await expect(readNotificationFacts(disordered, { pageSize: 2, write: async () => {} })).rejects.toThrow(
      "census row out of order",
    );
    expect(disordered.queries.at(-1).sql).toBe("ROLLBACK");
    const unjudged = fakeClient([[{ ...row(3), write_refused: null }]]);
    await expect(readNotificationFacts(unjudged, { pageSize: 2, write: async () => {} })).rejects.toThrow(
      "census row invalid",
    );
    expect(unjudged.queries.at(-1).sql).toBe("ROLLBACK");
    expect(() => notificationCensusLine({ ...row(3), payload: "{\n}" })).toThrow("census row invalid");
  });

  it("judges each fact's write against the activity table's own constraints", () => {
    const schema = readFileSync(
      new URL("../bounded-contexts/discovery/features/product-alerts/read-model/schema.ts", import.meta.url),
      "utf8",
    );
    const table =
      /CREATE TABLE IF NOT EXISTS discovery_product_alert_market_activity \(([^;]+?)\n\);/u.exec(schema)?.[1] ?? "";
    expect(table).toContain("price_amount numeric(12, 2) NOT NULL");
    expect(table).toContain("quantity integer NOT NULL CHECK (quantity >= 0)");
    expect(WRITE_REFUSED_SQL).toContain(
      "(event_type IN ('marketplace.listing.created', 'marketplace.listing.price-updated', 'marketplace.offer.submitted', 'marketplace.offer.price-updated') AND jsonb_typeof(payload -> 'priceAmount') = 'string' AND NOT pg_input_is_valid(payload ->> 'priceAmount', 'numeric(12, 2)'))",
    );
    // notification-projector.ts binds String(data.priceAmount ?? "") for an offer price update.
    expect(WRITE_REFUSED_SQL).toContain(
      "(event_type = 'marketplace.offer.price-updated' AND COALESCE(jsonb_typeof(payload -> 'priceAmount'), 'null') = 'null')",
    );
    expect(WRITE_REFUSED_SQL).toContain(
      "(event_type IN ('marketplace.listing.created', 'marketplace.listing.quantity-cap-updated') AND jsonb_typeof(payload -> 'quantityCap') = 'number' AND (payload ->> 'quantityCap')::numeric < 0)",
    );
    expect(WRITE_REFUSED_SQL).toContain(
      "(event_type = 'marketplace.offer.submitted' AND jsonb_typeof(payload -> 'quantityRequested') = 'number' AND (payload ->> 'quantityRequested')::numeric < 0)",
    );
    expect(WRITE_REFUSED_SQL).not.toMatch(/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u);
    const projector = readFileSync(
      new URL(
        "../bounded-contexts/discovery/features/product-alerts/integrations/notifications/notification-projector.ts",
        import.meta.url,
      ),
      "utf8",
    );
    expect(projector).toContain('String(data.priceAmount ?? ""),');
  });

  it("accepts only a bounded decoder report", () => {
    const accepted = { eventType: CREATED, outcome: "accepted", events: 2 };
    const stall = { eventType: QUANTITY, outcome: "stalls:quantityCap", events: 1, streams: 1 };
    const untracked = { eventType: QUANTITY, outcome: "untracked:quantityCap", events: 1, streams: 1 };
    const valid = { events: 4, classes: [accepted, stall, untracked] };
    expect(parseDecoderReport(JSON.stringify(valid), 4)).toEqual({ classes: [accepted, stall, untracked] });
    for (const outcome of ["stalls-if-alerted:currency", "refused-if-alerted:link", "refused:write", "deferred"]) {
      const entry = { eventType: CREATED, outcome, events: 2, streams: 1 };
      expect(parseDecoderReport(JSON.stringify({ events: 4, classes: [accepted, entry] }), 4).classes).toEqual([
        accepted,
        entry,
      ]);
    }
    const variants = [
      "not json",
      JSON.stringify({ ...valid, extra: 1 }),
      JSON.stringify({ ...valid, refusedStreams: 0 }),
      JSON.stringify({ ...valid, events: 5 }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 4, value: "leak" }] }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 4, streams: 1 }] }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, eventType: "discovery.product-alert.created", events: 4 }] }),
      JSON.stringify({ ...valid, classes: [accepted, stall, { ...untracked, outcome: "stalls:Leaked Value" }] }),
      JSON.stringify({ ...valid, classes: [accepted, stall, { ...untracked, outcome: "refused:other" }] }),
      JSON.stringify({ ...valid, classes: [accepted, stall, { ...untracked, streams: 2 }] }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 1 }, stall, untracked] }),
      JSON.stringify({ ...valid, classes: [accepted, accepted] }),
    ];
    for (const text of variants)
      expect(() => parseDecoderReport(text, 4), text).toThrow("census decoder report invalid");
  });

  it("reports clean, incumbent-also-refuses, alert-dependent, divergent and failure results", () => {
    const base = { environment: "staging", checkedAt: "2026-12-18T00:00:00.000Z", decoderSha256: "ab" };
    const build = (text, read = {}) => {
      const { events } = JSON.parse(text);
      return buildDiscoveryAlertNotificationDecodeCensus({
        ...base,
        read: {
          head: "10",
          events,
          lastPosition: "9",
          metadataNotObject: 0,
          versionOutOfRange: 0,
          ...read,
        },
        report: parseDecoderReport(text, events),
      });
    };
    const accepted = (events) => ({ eventType: CREATED, outcome: "accepted", events });
    const fact = (outcome) => ({ eventType: QUANTITY, outcome, events: 1, streams: 1 });
    expect(build(report([accepted(3), fact("untracked:quantityCap")]))).toMatchObject({
      schemaVersion: DISCOVERY_ALERT_NOTIFICATION_DECODE_CENSUS_VERSION,
      mode: "read-only-repeatable-read",
      source: { context: "marketplace", relation: "event_store_events" },
      summary: { events: 4, accepted: 3, untracked: 1, stalls: 0 },
      result: "clean",
    });
    for (const outcome of ["stalls:quantityCap", "native-stalls:unreadable-payload"]) {
      expect(build(report([accepted(3), fact(outcome)])).result).toBe("divergent");
    }
    expect(build(report([accepted(4)]), { versionOutOfRange: 1 }).result).toBe("divergent");
    expect(build(report([accepted(3), fact("stalls-if-alerted:currency")]))).toMatchObject({
      summary: { alertDependentCurrency: 1 },
      result: "alert-dependent",
    });
    for (const [classes, read] of [
      [[accepted(3), fact("incumbent-stalls:payload-not-object")], {}],
      [[accepted(3), fact("refused-if-alerted:link")], {}],
      [[accepted(4)], { metadataNotObject: 1 }],
      [[accepted(3), fact("refused:write")], {}],
      [[accepted(3), fact("deferred")], {}],
    ]) {
      expect(build(report(classes), read).result).toBe("incumbent-also-refuses");
    }
    expect(build(report([accepted(2), fact("refused:write"), fact("deferred")])).summary).toMatchObject({
      events: 4,
      accepted: 2,
      refusedWrites: 1,
      deferred: 1,
    });
    expect(build(report([accepted(2), fact("stalls-if-alerted:currency"), fact("stalls:quantityCap")])).result).toBe(
      "divergent",
    );
    expect(build(report([accepted(3), fact("stalls-if-alerted:currency")]), { metadataNotObject: 1 }).result).toBe(
      "alert-dependent",
    );
    const failed = buildDiscoveryAlertNotificationDecodeCensus({
      ...base,
      error: { classification: "postgres-query-failed" },
    });
    expect(failed).toMatchObject({ result: "failure", error: { classification: "postgres-query-failed" } });
  });

  it("runs the census end to end and fails closed with a support-safe error", async () => {
    const lines = [];
    const fakeDecoder = {
      write: async (line) => lines.push(line),
      finish: async () => report([{ eventType: CREATED, outcome: "accepted", events: 1 }]),
      abort: () => {},
    };
    const options = {
      environment: "staging",
      checkedAt: "2026-12-18T00:00:00.000Z",
      decoder,
      pageSize: 10,
      marketplaceUrl: "marketplace-url",
    };
    const marketplace = fakeClient([[row(3)]]);
    const connected = [];
    const record = await runDiscoveryAlertNotificationDecodeCensus(options, {
      connect: async (url) => {
        connected.push(url);
        return marketplace;
      },
      readDecoder: async () => Buffer.from("binary"),
      startDecoder: () => fakeDecoder,
    });
    expect(connected).toEqual(["marketplace-url"]);
    expect(record).toMatchObject({ result: "clean", summary: { events: 1 }, source: { lastScannedPosition: "3" } });
    expect(record.decoder.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(marketplace.ended).toBe(true);
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(record)).not.toContain(STREAM);

    let aborted = false;
    const failing = fakeClient([], { failOn: "max(global_position)" });
    const failure = await runDiscoveryAlertNotificationDecodeCensus(options, {
      connect: async () => failing,
      readDecoder: async () => Buffer.from("binary"),
      startDecoder: () => ({ ...fakeDecoder, abort: () => (aborted = true) }),
    });
    expect(failure).toMatchObject({
      result: "failure",
      error: { classification: "postgres-query-failed", code: "57014" },
    });
    expect(JSON.stringify(failure)).not.toContain("boom");
    expect(aborted).toBe(true);
    expect(failing.ended).toBe(true);
  });
});
