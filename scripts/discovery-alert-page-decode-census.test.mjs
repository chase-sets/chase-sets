import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ALERT_PAGE_EVENT_TYPES,
  DISCOVERY_ALERT_PAGE_DECODE_CENSUS_VERSION,
  buildDiscoveryAlertPageDecodeCensus,
  parseDecoderReport,
  parseDiscoveryAlertPageDecodeCensusArgs,
  DATABASE_REFUSAL_SQL,
  readAlertFacts,
  runDiscoveryAlertPageDecodeCensus,
  validateDiscoveryAlertPageDecodeCensusOptions,
} from "./discovery-alert-page-decode-census.mjs";

const decoder = process.platform === "win32" ? "C:\\census\\decoder" : "/census/decoder";
const CREATED = "discovery.product-alert.created";
const PAUSED = "discovery.product-alert.paused";
const row = (position, payload = '{"alertId": "a"}', type = CREATED) => ({
  global_position: String(position),
  event_type: type,
  stream_id: "discovery.product-alert-a",
  payload,
});

function fakeClient(pages, { failOn, metadataNotObject = "0", refusals = ["0", "0", "0"] } = {}) {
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
      if (sql.includes("missing_required")) {
        const [missing_required, market_side, threshold_amount] = refusals;
        return { rows: [{ missing_required, market_side, threshold_amount }] };
      }
      if (sql.startsWith("FETCH")) return { rows: pages[page++] ?? [] };
      return { rows: [] };
    },
    async end() {
      this.ended = true;
    },
  };
}

const sql_of = (client) => client.queries.map((query) => query.sql);
const report = (classes, refusedStreams = 0) =>
  JSON.stringify({ events: classes.reduce((sum, c) => sum + c.events, 0), refusedStreams, classes });

describe("discovery product-alert page decode census", () => {
  it("keeps its event types equal to the worker's subscription and the native runner", () => {
    // The generated contract's runner entry is the subscription the worker builds, as the runner's own test reads it.
    const contract = JSON.parse(
      readFileSync(new URL("../bounded-contexts/discovery/tests/worker-graph.contract.json", import.meta.url), "utf8"),
    );
    const subscriptions = [];
    JSON.stringify(contract.runners, (_key, value) => {
      if (value?.subscriptionName === "discovery.product-alert-page-projection") subscriptions.push(value);
      return value;
    });
    expect(subscriptions.length).toBeGreaterThan(0);
    const sorted = [...ALERT_PAGE_EVENT_TYPES].sort();
    for (const subscription of subscriptions) expect([...subscription.eventTypes].sort()).toEqual(sorted);
    const runner = readFileSync(
      new URL(
        "../bounded-contexts/discovery/features/product-alerts/read-model/alert-page-runner/src/lib.rs",
        import.meta.url,
      ),
      "utf8",
    );
    const constants = Object.fromEntries(
      [...runner.matchAll(/pub const ([A-Z]+): &str = "([^"]+)";/gu)].map((match) => [match[1], match[2]]),
    );
    const list = /pub const EVENT_TYPES: \[&str; \d+\] = \[([^\]]+)\]/u.exec(runner)?.[1] ?? "";
    expect(
      list
        .split(",")
        .map((name) => constants[name.trim()])
        .sort(),
    ).toEqual(sorted);
  });

  it("parses and validates its options without echoing the database URL", () => {
    const options = parseDiscoveryAlertPageDecodeCensusArgs(
      ["--environment", "production", "--decoder", decoder, "--page-size", "2"],
      { DATABASE_URL_DISCOVERY: "postgresql://u:p@h/d" },
    );
    expect(options).toMatchObject({ environment: "production", decoder, pageSize: 2 });
    expect(validateDiscoveryAlertPageDecodeCensusOptions(options)).toEqual([]);
    const errors = validateDiscoveryAlertPageDecodeCensusOptions(
      parseDiscoveryAlertPageDecodeCensusArgs(["--environment", "dev", "--decoder", "relative", "--page-size", "0"], {
        DATABASE_URL_CATALOG: "postgresql://u:p@h/db",
      }),
    );
    expect(errors).toEqual([
      "--environment must be staging or production.",
      "--decoder must be the absolute path of the built census decoder.",
      "--page-size must be an integer from 1 to 5000.",
      "DATABASE_URL_DISCOVERY is required.",
    ]);
    expect(errors.join()).not.toContain("postgresql://");
  });

  it("reads the subscribed facts through one ordered cursor in a read-only snapshot and always rolls back", async () => {
    const client = fakeClient([[row(5), row(7)], [row(9, "{}", PAUSED)]]);
    const lines = [];
    const read = await readAlertFacts(client, { pageSize: 2, write: async (line) => lines.push(line) });
    const none = { missingRequired: 0, marketSide: 0, thresholdAmount: 0 };
    expect(read).toEqual({ head: "900", events: 3, lastPosition: "9", metadataNotObject: 0, databaseRefusals: none });
    expect(sql_of(client)).toContain(DATABASE_REFUSAL_SQL);
    const refusing = fakeClient([], { refusals: ["1", "2", "3"] });
    expect((await readAlertFacts(refusing, { pageSize: 2, write: async () => {} })).databaseRefusals).toEqual({
      missingRequired: 1,
      marketSide: 2,
      thresholdAmount: 3,
    });
    const garbledRefusals = fakeClient([], { refusals: ["1", "-1", "0"] });
    await expect(readAlertFacts(garbledRefusals, { pageSize: 2, write: async () => {} })).rejects.toThrow(
      "census count invalid",
    );
    expect(garbledRefusals.queries.at(-1).sql).toBe("ROLLBACK");
    expect(lines.at(-1)).toBe(`${JSON.stringify({ type: PAUSED, streamId: "discovery.product-alert-a" })}\t{}\n`);
    const sql = client.queries.map((query) => query.sql);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(sql[1]).toBe("SET LOCAL statement_timeout = '300s'");
    const cursor = sql.find((text) => text.startsWith("DECLARE alert_page_census NO SCROLL CURSOR FOR"));
    for (const type of ALERT_PAGE_EVENT_TYPES) expect(cursor).toContain(`'${type}'`);
    expect(cursor).toMatch(/\nORDER BY event_store_events\.global_position$/u);
    const metadata = sql.find((text) => text.includes("jsonb_typeof(metadata) NOT IN ('object', 'null')"));
    for (const type of ALERT_PAGE_EVENT_TYPES) expect(metadata).toContain(`'${type}'`);
    expect(sql.filter((text) => text.startsWith("FETCH"))).toEqual([
      "FETCH FORWARD 2 FROM alert_page_census",
      "FETCH FORWARD 2 FROM alert_page_census",
    ]);
    expect(sql.at(-1)).toBe("ROLLBACK");
    expect(sql.every((text) => !/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u.test(text))).toBe(true);

    const failing = fakeClient([], { failOn: "FETCH" });
    await expect(readAlertFacts(failing, { pageSize: 2, write: async () => {} })).rejects.toThrow("boom");
    expect(failing.queries.at(-1).sql).toBe("ROLLBACK");
    const garbled = fakeClient([], { metadataNotObject: "x" });
    await expect(readAlertFacts(garbled, { pageSize: 2, write: async () => {} })).rejects.toThrow(
      "census count invalid",
    );
    expect(garbled.queries.at(-1).sql).toBe("ROLLBACK");
  });

  it("counts the created facts the page table refuses, from the schema's own constraints", () => {
    const schema = readFileSync(
      new URL("../bounded-contexts/discovery/features/product-alerts/read-model/schema.ts", import.meta.url),
      "utf8",
    );
    const table = /CREATE TABLE IF NOT EXISTS discovery_product_alert_pages \(([^;]+)\);/u.exec(schema)?.[1] ?? "";
    expect(table).toContain("market_side text NOT NULL CHECK (market_side IN ('listing', 'offer'))");
    expect(table).toContain("threshold_amount numeric(12, 2) NULL");
    // Every NOT NULL column the created upsert binds from the payload is checked.
    for (const [column, key] of [
      ["alert_id", "alertId"],
      ["account_id", "accountId"],
      ["catalog_catalog_item_id", "catalogItemId"],
      ["product_id", "productId"],
    ]) {
      expect(table).toMatch(new RegExp(`${column} text (?:PRIMARY KEY|NOT NULL)`, "u"));
      expect(DATABASE_REFUSAL_SQL).toContain(`payload -> '${key}' IS NULL`);
    }
    for (const column of ["product_summary", "threshold_currency_code"]) expect(table).toContain(`${column} text NULL`);
    expect(DATABASE_REFUSAL_SQL).toContain("pg_input_is_valid(payload ->> 'thresholdAmount', 'numeric(12, 2)')");
    expect(DATABASE_REFUSAL_SQL).toMatch(
      /WHERE event_type = 'discovery\.product-alert\.created' AND jsonb_typeof\(payload\) = 'object'$/u,
    );
    expect(DATABASE_REFUSAL_SQL).not.toMatch(/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u);
  });

  it("accepts only a bounded decoder report", () => {
    const accepted = { eventType: CREATED, outcome: "accepted", events: 2 };
    const refusedClass = { eventType: PAUSED, outcome: "refused:wrong-stream", events: 1, streams: 1 };
    const deferred = { eventType: PAUSED, outcome: "deferred", events: 1, streams: 1 };
    const valid = { events: 4, refusedStreams: 1, classes: [accepted, refusedClass, deferred] };
    expect(parseDecoderReport(JSON.stringify(valid), 4)).toEqual({
      refusedStreams: 1,
      classes: [accepted, refusedClass, deferred],
    });
    const stall = { eventType: CREATED, outcome: "stalls:thresholdAmount", events: 2, streams: 1 };
    expect(
      parseDecoderReport(JSON.stringify({ events: 4, refusedStreams: 0, classes: [accepted, stall] }), 4).classes,
    ).toEqual([accepted, stall]);
    const variants = [
      "not json",
      JSON.stringify({ ...valid, extra: 1 }),
      JSON.stringify({ ...valid, events: 5 }),
      JSON.stringify({ ...valid, refusedStreams: 0 }),
      JSON.stringify({ ...valid, refusedStreams: 9 }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 4, value: "leak" }], refusedStreams: 0 }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 4, streams: 1 }], refusedStreams: 0 }),
      JSON.stringify({
        ...valid,
        classes: [{ ...accepted, eventType: "catalog.catalog-item.created", events: 4 }],
        refusedStreams: 0,
      }),
      JSON.stringify({ ...valid, classes: [accepted, deferred, { ...refusedClass, outcome: "stalls:Leaked Value" }] }),
      JSON.stringify({ ...valid, classes: [accepted, deferred, { ...refusedClass, outcome: "unhandled" }] }),
      JSON.stringify({ ...valid, refusedStreams: 0, classes: [{ ...accepted, events: 3 }, deferred] }),
      JSON.stringify({ ...valid, classes: [accepted, deferred, { ...refusedClass, streams: 2 }] }),
      JSON.stringify({ ...valid, classes: [accepted, accepted], refusedStreams: 0 }),
    ];
    for (const text of variants)
      expect(() => parseDecoderReport(text, 4), text).toThrow("census decoder report invalid");
  });

  it("reports clean, incumbent-also-refuses, divergent and failure results", () => {
    const base = { environment: "staging", checkedAt: "2026-12-17T00:00:00.000Z", decoderSha256: "ab" };
    const none = { missingRequired: 0, marketSide: 0, thresholdAmount: 0 };
    const build = (text, { metadataNotObject = 0, databaseRefusals = none } = {}) => {
      const { events } = JSON.parse(text);
      return buildDiscoveryAlertPageDecodeCensus({
        ...base,
        read: { head: "10", events, lastPosition: "9", metadataNotObject, databaseRefusals },
        report: parseDecoderReport(text, events),
      });
    };
    const accepted = (events) => ({ eventType: CREATED, outcome: "accepted", events });
    expect(build(report([accepted(4)]))).toMatchObject({
      schemaVersion: DISCOVERY_ALERT_PAGE_DECODE_CENSUS_VERSION,
      mode: "read-only-repeatable-read",
      source: { context: "discovery", relation: "event_store_events" },
      databaseRefusals: none,
      summary: { events: 4, accepted: 4, stalls: 0, refused: 0, databaseRefusals: 0 },
      result: "clean",
    });
    const refused = { eventType: PAUSED, outcome: "refused:wrong-stream", events: 1, streams: 1 };
    const deferred = { eventType: PAUSED, outcome: "deferred", events: 1, streams: 1 };
    expect(build(report([accepted(2), refused, deferred], 1))).toMatchObject({
      summary: { accepted: 2, refused: 1, deferred: 1, refusedStreams: 1 },
      result: "incumbent-also-refuses",
    });
    for (const outcome of [
      "stalls:thresholdAmount",
      "native-stalls:unreadable-payload",
      "incumbent-stalls:payload-not-object",
    ]) {
      expect(build(report([accepted(3), { eventType: CREATED, outcome, events: 1, streams: 1 }])).result).toBe(
        "divergent",
      );
    }
    expect(build(report([accepted(4)]), { metadataNotObject: 2 }).result).toBe("divergent");
    expect(build(report([accepted(4)]), { databaseRefusals: { ...none, marketSide: 1 } })).toMatchObject({
      summary: { databaseRefusals: 1 },
      result: "incumbent-also-refuses",
    });
    expect(
      build(report([accepted(3), { eventType: CREATED, outcome: "stalls:alertId", events: 1, streams: 1 }]), {
        databaseRefusals: { ...none, thresholdAmount: 1 },
      }).result,
    ).toBe("divergent");
    const failed = buildDiscoveryAlertPageDecodeCensus({ ...base, error: { classification: "postgres-query-failed" } });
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
      checkedAt: "2026-12-17T00:00:00.000Z",
      decoder,
      pageSize: 10,
      discoveryUrl: "discovery-url",
    };
    const discovery = fakeClient([[row(3)]]);
    const connected = [];
    const record = await runDiscoveryAlertPageDecodeCensus(options, {
      connect: async (url) => {
        connected.push(url);
        return discovery;
      },
      readDecoder: async () => Buffer.from("binary"),
      startDecoder: () => fakeDecoder,
    });
    expect(connected).toEqual(["discovery-url"]);
    expect(record).toMatchObject({ result: "clean", summary: { events: 1 }, source: { lastScannedPosition: "3" } });
    expect(record.decoder.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(discovery.ended).toBe(true);
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(record)).not.toContain("discovery.product-alert-a");

    let aborted = false;
    const failing = fakeClient([], { failOn: "max(global_position)" });
    const failure = await runDiscoveryAlertPageDecodeCensus(options, {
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
