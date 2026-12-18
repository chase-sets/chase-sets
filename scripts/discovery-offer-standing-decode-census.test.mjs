import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  COLUMN_TYPES,
  DISCOVERY_OFFER_STANDING_DECODE_CENSUS_VERSION,
  OFFER_SQL,
  OFFER_STANDING_EVENT_TYPES,
  SHAPE_TYPES,
  buildDiscoveryOfferStandingDecodeCensus,
  offerColumns,
  offerRowsSql,
  parseDecoderReport,
  parseDiscoveryOfferStandingDecodeCensusArgs,
  readAvailabilityFacts,
  readOfferRows,
  runDiscoveryOfferStandingDecodeCensus,
  validateDiscoveryOfferStandingDecodeCensusOptions,
} from "./discovery-offer-standing-decode-census.mjs";

const decoder = process.platform === "win32" ? "C:\\census\\decoder" : "/census/decoder";
const [DISABLED, ENABLED] = OFFER_STANDING_EVENT_TYPES;
const STREAM = "marketplace.seller-listing-availability-a";
const row = (position, payload = '{"accountId": "a"}', type = DISABLED) => ({
  global_position: String(position),
  event_type: type,
  stream_id: STREAM,
  payload,
});
const field = (name, dataTypeID) => ({ name, dataTypeID });
// The offer row as the current schema renders it (schema.ts plus the joined account columns).
const OFFER_FIELDS = [
  field("offer_id", 25),
  field("buyer_account_id", 25),
  field("catalog_catalog_item_id", 25),
  field("product_id", 25),
  field("selected_options", 3802),
  field("price_amount", 25),
  field("offer_stream_version", 23),
  field("quantity_requested", 23),
  field("status", 25),
  field("accepted_at", 1184),
  field("created_at", 1184),
  field("updated_at", 1184),
  field("buyer_slug", 25),
  field("buyer_account_status", 25),
  field("buyer_offers_away", 16),
  field("buyer_display_name", 25),
  field("buyer_average_rating", 25),
  field("buyer_review_count", 23),
];

function marketplaceClient(pages, { failOn, metadataNotObject = "0", versions = "0" } = {}) {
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

function discoveryClient({ fields = OFFER_FIELDS, counts = ["4", "0", "0"] } = {}) {
  const queries = [];
  return {
    queries,
    ended: false,
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.endsWith("WHERE FALSE")) return { rows: [], fields };
      if (sql.includes("timestamp_out_of_range")) {
        const [rows, timestamp_out_of_range, missing_catalog_item] = counts;
        return { rows: [{ rows, timestamp_out_of_range, missing_catalog_item }] };
      }
      return { rows: [] };
    },
    async end() {
      this.ended = true;
    },
  };
}

const report = (classes) => JSON.stringify({ events: classes.reduce((sum, c) => sum + c.events, 0), classes });
const NO_OFFERS = {
  rows: 0,
  timestampOutOfRange: 0,
  missingCatalogItem: 0,
  unsupportedColumns: [],
  shapeColumns: [],
};

describe("discovery offer-standing decode census", () => {
  it("keeps its event types equal to the worker's subscription and the native runner", () => {
    const contract = JSON.parse(
      readFileSync(new URL("../bounded-contexts/discovery/tests/worker-graph.contract.json", import.meta.url), "utf8"),
    );
    const subscriptions = [];
    JSON.stringify(contract.runners, (_key, value) => {
      if (value?.subscriptionName === "discovery.offer-standing-projection") subscriptions.push(value);
      return value;
    });
    expect(subscriptions.length).toBeGreaterThan(0);
    const sorted = [...OFFER_STANDING_EVENT_TYPES].sort();
    for (const subscription of subscriptions) expect([...subscription.eventTypes].sort()).toEqual(sorted);
    const runner = readFileSync(
      new URL("../bounded-contexts/discovery/support/market-support/offer-standing-runner/src/lib.rs", import.meta.url),
      "utf8",
    );
    const list = /pub const EVENT_TYPES: \[&str; \d+\] = \[([^\]]+)\]/u.exec(runner)?.[1] ?? "";
    expect([...list.matchAll(/"([^"]+)"/gu)].map((match) => match[1]).sort()).toEqual(sorted);
  });

  it("keeps the offer statement equal to the one the native runner loads", () => {
    const native = readFileSync(
      new URL("../bounded-contexts/discovery/support/market-support/offer-standing-native/src/lib.rs", import.meta.url),
      "utf8",
    );
    expect(/const OFFER: &str = "([^"]+)";/u.exec(native)?.[1]).toBe(OFFER_SQL);
    expect(native).toContain("WHERE buyer_account_id = $1\n  AND status = 'submitted'");
  });

  it("keeps the rendered types equal to the native row renderer", () => {
    const renderer = readFileSync(
      new URL(
        "../infrastructure/bounded-context-runtime/native-projection-runner/src/postgres/row.rs",
        import.meta.url,
      ),
      "utf8",
    );
    const body = /fn node_value[\s\S]+?_ => return Err\(Error::State\)/u.exec(renderer)?.[0] ?? "";
    const rendered = [...body.matchAll(/Type::([A-Z0-9_]+)/gu)].map((match) => match[1]).sort();
    const names = {
      bool: "BOOL",
      name: "NAME",
      int8: "INT8",
      int2: "INT2",
      int4: "INT4",
      text: "TEXT",
      json: "JSON",
      float8: "FLOAT8",
      "text[]": "TEXT_ARRAY",
      "varchar[]": "VARCHAR_ARRAY",
      bpchar: "BPCHAR",
      varchar: "VARCHAR",
      timestamptz: "TIMESTAMPTZ",
      jsonb: "JSONB",
    };
    expect(
      Object.values(COLUMN_TYPES)
        .map((type) => names[type])
        .sort(),
    ).toEqual(rendered);
    expect(renderer).toContain("(100..=9999)");
    for (const types of Object.values(SHAPE_TYPES)) for (const id of types) expect(COLUMN_TYPES[id]).toBeDefined();
  });

  it("parses and validates its options without echoing a database URL", () => {
    const options = parseDiscoveryOfferStandingDecodeCensusArgs(
      ["--environment", "production", "--decoder", decoder, "--page-size", "2"],
      { DATABASE_URL_MARKETPLACE: "postgresql://u:p@h/m", DATABASE_URL_DISCOVERY: "postgresql://u:p@h/d" },
    );
    expect(options).toMatchObject({ environment: "production", decoder, pageSize: 2 });
    expect(validateDiscoveryOfferStandingDecodeCensusOptions(options)).toEqual([]);
    const errors = validateDiscoveryOfferStandingDecodeCensusOptions(
      parseDiscoveryOfferStandingDecodeCensusArgs(
        ["--environment", "dev", "--decoder", "relative", "--page-size", "0"],
        {
          DATABASE_URL_CATALOG: "postgresql://u:p@h/db",
        },
      ),
    );
    expect(errors).toEqual([
      "--environment must be staging or production.",
      "--decoder must be the absolute path of the built census decoder.",
      "--page-size must be an integer from 1 to 5000.",
      "DATABASE_URL_MARKETPLACE is required.",
      "DATABASE_URL_DISCOVERY is required.",
    ]);
    expect(errors.join()).not.toContain("postgresql://");
  });

  it("reads the subscribed facts through one ordered cursor in a read-only snapshot and always rolls back", async () => {
    const client = marketplaceClient([[row(5), row(7)], [row(9, "{}", ENABLED)]]);
    const lines = [];
    const read = await readAvailabilityFacts(client, { pageSize: 2, write: async (line) => lines.push(line) });
    expect(read).toEqual({ head: "900", events: 3, lastPosition: "9", metadataNotObject: 0, versionOutOfRange: 0 });
    expect(lines.at(-1)).toBe(`${JSON.stringify({ type: ENABLED, streamId: STREAM })}\t{}\n`);
    const sql = client.queries.map((query) => query.sql);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(sql[1]).toBe("SET LOCAL statement_timeout = '300s'");
    const cursor = sql.find((text) => text.startsWith("DECLARE offer_standing_census NO SCROLL CURSOR FOR"));
    for (const type of OFFER_STANDING_EVENT_TYPES) expect(cursor).toContain(`'${type}'`);
    expect(cursor).toMatch(/\nORDER BY event_store_events\.global_position$/u);
    expect(sql.filter((text) => text.startsWith("FETCH"))).toEqual([
      "FETCH FORWARD 2 FROM offer_standing_census",
      "FETCH FORWARD 2 FROM offer_standing_census",
    ]);
    expect(sql.at(-1)).toBe("ROLLBACK");
    expect(sql.every((text) => !/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u.test(text))).toBe(true);
    const versions = marketplaceClient([], { versions: "2" });
    expect((await readAvailabilityFacts(versions, { pageSize: 2, write: async () => {} })).versionOutOfRange).toBe(2);

    const failing = marketplaceClient([], { failOn: "FETCH" });
    await expect(readAvailabilityFacts(failing, { pageSize: 2, write: async () => {} })).rejects.toThrow("boom");
    expect(failing.queries.at(-1).sql).toBe("ROLLBACK");
    const garbled = marketplaceClient([], { metadataNotObject: "x" });
    await expect(readAvailabilityFacts(garbled, { pageSize: 2, write: async () => {} })).rejects.toThrow(
      "census count invalid",
    );
    expect(garbled.queries.at(-1).sql).toBe("ROLLBACK");
  });

  it("classifies the offer row's columns by what the renderer and the patch builder read", () => {
    expect(offerColumns(OFFER_FIELDS)).toEqual({
      unsupported: [],
      shape: [],
      timestamps: ["accepted_at", "created_at", "updated_at"],
    });
    const widened = OFFER_FIELDS.map((f) => (f.name === "offer_stream_version" ? field(f.name, 20) : f));
    expect(offerColumns([...widened, field("price_value", 1700), field("listed_on", 1082)])).toEqual({
      unsupported: ["price_value", "listed_on"],
      shape: ["offer_stream_version"],
      timestamps: ["accepted_at", "created_at", "updated_at"],
    });
    for (const fields of [
      [],
      OFFER_FIELDS.filter((f) => f.name !== "catalog_catalog_item_id"),
      [...OFFER_FIELDS, field("status", 25)],
      [...OFFER_FIELDS, field('a"; DROP', 25)],
    ]) {
      expect(() => offerColumns(fields)).toThrow("census row invalid");
    }
  });

  it("counts loaded offer rows with refused timestamps or a missing catalog item, only from submitted offers", () => {
    const sql = offerRowsSql(["accepted_at", "created_at"]);
    expect(sql).toContain(`NOT (loaded."accepted_at" >= timestamptz '0100-01-01 00:00:00+00'`);
    expect(sql).toContain(`loaded."created_at" < timestamptz '10000-01-01 00:00:00+00')`);
    expect(sql).toContain("loaded.catalog_catalog_item_id IS NULL");
    expect(sql).toContain("INNER JOIN discovery_market_accounts AS account");
    expect(sql).toMatch(/WHERE offer\.status = 'submitted'\) AS loaded$/u);
    expect(offerRowsSql([])).toContain("FILTER (WHERE FALSE)");
    expect(() => offerRowsSql(['x" OR TRUE'])).toThrow("census row invalid");
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u);
  });

  it("reads the offer rows in a read-only Discovery snapshot and always rolls back", async () => {
    const client = discoveryClient({ counts: ["5", "1", "2"] });
    expect(await readOfferRows(client)).toEqual({
      rows: 5,
      timestampOutOfRange: 1,
      missingCatalogItem: 2,
      unsupportedColumns: [],
      shapeColumns: [],
    });
    const sql = client.queries.map((query) => query.sql);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(sql[2]).toMatch(
      /LEFT JOIN discovery_buyer_offer_standing AS standing\n {2}ON standing\.account_id = offer\.buyer_account_id\nWHERE FALSE$/u,
    );
    expect(sql.at(-1)).toBe("ROLLBACK");
    const garbled = discoveryClient({ counts: ["5", "-1", "0"] });
    await expect(readOfferRows(garbled)).rejects.toThrow("census count invalid");
    expect(garbled.queries.at(-1).sql).toBe("ROLLBACK");
  });

  it("accepts only a bounded decoder report", () => {
    const accepted = { eventType: DISABLED, outcome: "accepted", events: 2 };
    const stall = { eventType: ENABLED, outcome: "stalls:accountId", events: 2, streams: 1 };
    const valid = { events: 4, classes: [accepted, stall] };
    expect(parseDecoderReport(JSON.stringify(valid), 4)).toEqual({ classes: [accepted, stall] });
    const variants = [
      "not json",
      JSON.stringify({ ...valid, extra: 1 }),
      JSON.stringify({ ...valid, refusedStreams: 0 }),
      JSON.stringify({ ...valid, events: 5 }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 4, value: "leak" }] }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 4, streams: 1 }] }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, eventType: "marketplace.listing.created", events: 4 }] }),
      JSON.stringify({ ...valid, classes: [accepted, { ...stall, outcome: "stalls:otherField" }] }),
      JSON.stringify({ ...valid, classes: [accepted, { ...stall, streams: 3 }] }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 1 }, stall] }),
      JSON.stringify({ ...valid, classes: [accepted, accepted] }),
    ];
    for (const text of variants)
      expect(() => parseDecoderReport(text, 4), text).toThrow("census decoder report invalid");
  });

  it("reports clean, incumbent-also-refuses, divergent and failure results", () => {
    const base = { environment: "staging", checkedAt: "2026-12-18T00:00:00.000Z", decoderSha256: "ab" };
    const build = (text, { read = {}, offers = NO_OFFERS } = {}) => {
      const { events } = JSON.parse(text);
      return buildDiscoveryOfferStandingDecodeCensus({
        ...base,
        read: { head: "10", events, lastPosition: "9", metadataNotObject: 0, versionOutOfRange: 0, ...read },
        report: parseDecoderReport(text, events),
        offers,
      });
    };
    const accepted = (events) => ({ eventType: DISABLED, outcome: "accepted", events });
    expect(build(report([accepted(4)]), { offers: { ...NO_OFFERS, rows: 3 } })).toMatchObject({
      schemaVersion: DISCOVERY_OFFER_STANDING_DECODE_CENSUS_VERSION,
      mode: "read-only-repeatable-read",
      source: { context: "marketplace", relation: "event_store_events" },
      target: { context: "discovery", relation: "discovery_offer_demand_matches" },
      summary: { events: 4, accepted: 4, stalls: 0, offerRows: 3, offerRowStalls: 0 },
      result: "clean",
    });
    const fact = (outcome) => ({ eventType: ENABLED, outcome, events: 1, streams: 1 });
    for (const outcome of ["stalls:accountId", "native-stalls:unreadable-payload"]) {
      expect(build(report([accepted(3), fact(outcome)])).result).toBe("divergent");
    }
    expect(build(report([accepted(4)]), { read: { versionOutOfRange: 1 } }).result).toBe("divergent");
    // Both page reads refuse a non-object payload or metadata alike.
    const nonObject = fact("incumbent-stalls:payload-not-object");
    expect(build(report([accepted(3), nonObject])).result).toBe("incumbent-also-refuses");
    expect(build(report([accepted(4)]), { read: { metadataNotObject: 1 } }).result).toBe("incumbent-also-refuses");
    expect(build(report([nonObject, fact("stalls:accountId")]), { read: { metadataNotObject: 1 } }).result).toBe(
      "divergent",
    );
    for (const [offers, offerRowStalls] of [
      [{ ...NO_OFFERS, rows: 3, timestampOutOfRange: 1 }, 1],
      [{ ...NO_OFFERS, rows: 3, missingCatalogItem: 1, timestampOutOfRange: 1 }, 2],
      [{ ...NO_OFFERS, rows: 3, unsupportedColumns: ["price_value"] }, 3],
      [{ ...NO_OFFERS, rows: 3, shapeColumns: ["offer_stream_version"], timestampOutOfRange: 1 }, 3],
    ]) {
      expect(build(report([accepted(4)]), { offers })).toMatchObject({
        summary: { offerRowStalls },
        result: "divergent",
      });
    }
    // A column drift stalls nothing while no submitted offer can be loaded.
    expect(
      build(report([accepted(4)]), {
        offers: { ...NO_OFFERS, unsupportedColumns: ["price_value"], shapeColumns: ["status"] },
      }),
    ).toMatchObject({ summary: { offerRowStalls: 0, offerColumnDrift: 2 }, result: "clean" });
    const failed = buildDiscoveryOfferStandingDecodeCensus({
      ...base,
      error: { classification: "postgres-query-failed" },
    });
    expect(failed).toMatchObject({ result: "failure", error: { classification: "postgres-query-failed" } });
  });

  it("runs the census end to end and fails closed with a support-safe error", async () => {
    const lines = [];
    const fakeDecoder = {
      write: async (line) => lines.push(line),
      finish: async () => report([{ eventType: DISABLED, outcome: "accepted", events: 1 }]),
      abort: () => {},
    };
    const options = {
      environment: "staging",
      checkedAt: "2026-12-18T00:00:00.000Z",
      decoder,
      pageSize: 10,
      marketplaceUrl: "marketplace-url",
      discoveryUrl: "discovery-url",
    };
    const marketplace = marketplaceClient([[row(3)]]);
    const discovery = discoveryClient();
    const connected = [];
    const record = await runDiscoveryOfferStandingDecodeCensus(options, {
      connect: async (url) => {
        connected.push(url);
        return url === "marketplace-url" ? marketplace : discovery;
      },
      readDecoder: async () => Buffer.from("binary"),
      startDecoder: () => fakeDecoder,
    });
    expect(connected).toEqual(["marketplace-url", "discovery-url"]);
    expect(record).toMatchObject({
      result: "clean",
      summary: { events: 1, offerRows: 4 },
      source: { lastScannedPosition: "3" },
    });
    expect(record.decoder.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(marketplace.ended).toBe(true);
    expect(discovery.ended).toBe(true);
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(record)).not.toContain(STREAM);

    let aborted = false;
    const failing = marketplaceClient([], { failOn: "max(global_position)" });
    const failure = await runDiscoveryOfferStandingDecodeCensus(options, {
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
