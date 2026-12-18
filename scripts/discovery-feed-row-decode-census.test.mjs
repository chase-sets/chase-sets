import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { startDecoder } from "./discovery-category-decode-census.mjs";
import {
  COLUMN_TYPES,
  DISCOVERY_FEED_ROW_DECODE_CENSUS_VERSION,
  FACTS_COLUMNS,
  FACTS_SQL,
  FEED_ROW_EVENT_TYPES,
  buildDiscoveryFeedRowDecodeCensus,
  parseDecoderReport,
  parseDiscoveryFeedRowDecodeCensusArgs,
  readCatalogFacts,
  readListingRows,
  rowLine,
  runDiscoveryFeedRowDecodeCensus,
  unsupportedColumns,
  validateDiscoveryFeedRowDecodeCensusOptions,
} from "./discovery-feed-row-decode-census.mjs";

const decoder = process.platform === "win32" ? "C:\\census\\decoder" : "/census/decoder";
const readModel = new URL(
  "../bounded-contexts/discovery/features/google-shopping-operations/read-model/",
  import.meta.url,
);
const source = (path) => readFileSync(new URL(path, readModel), "utf8").replaceAll("\r\n", "\n");
const CREATED = "catalog.catalog-item.created";
const RETIRED = "catalog.catalog-item.retired";
const INT4 = new Set(["listing_stream_version", "shipping_allowance_percentage_bps", "quantity_cap"]);
const JSONB = new Set(["selected_options", "image_urls", "product_asset_sets", "image_fallback", "product_schema"]);
const fields = FACTS_COLUMNS.map((name) => ({
  name,
  dataTypeID: INT4.has(name) ? 23 : JSONB.has(name) ? 3802 : 25,
}));
const listing = (id) =>
  Object.fromEntries(
    FACTS_COLUMNS.map((name) => [
      name,
      name === "listing_id" ? id : INT4.has(name) ? "1" : JSONB.has(name) ? '{"n": 1e400}' : null,
    ]),
  );
const event = (position, payload = '{"itemId": "a"}', type = CREATED) => ({
  global_position: String(position),
  event_type: type,
  stream_id: "catalog.item-a",
  payload,
});

function fakeClient(pages, { failOn, metadataNotObject = "0", columns = fields } = {}) {
  const queries = [];
  let page = 0;
  return {
    queries,
    ended: false,
    async query(query) {
      const sql = typeof query === "string" ? query : query.text;
      queries.push({ sql, raw: typeof query === "object" && typeof query.types?.getTypeParser === "function" });
      if (failOn && sql.includes(failOn)) throw Object.assign(new Error("boom"), { code: "57014" });
      if (sql.includes("max(global_position)")) return { rows: [{ head: "900" }] };
      if (sql.includes("jsonb_typeof(metadata)")) return { rows: [{ events: metadataNotObject }] };
      if (sql.startsWith("FETCH")) return { rows: pages[page++] ?? [], fields: columns };
      return { rows: [] };
    },
    async end() {
      this.ended = true;
    },
  };
}

const report = (classes, rowClasses = [], refusedStreams = 0) =>
  JSON.stringify({
    events: classes.reduce((sum, c) => sum + c.events, 0),
    refusedStreams,
    classes,
    rows: rowClasses.reduce((sum, c) => sum + c.rows, 0),
    rowClasses,
  });

describe("discovery feed-row decode census", () => {
  it("keeps its event types equal to the subscription and the native backend", () => {
    const context = JSON.parse(
      readFileSync(new URL("../bounded-contexts/discovery/context.json", import.meta.url), "utf8"),
    );
    const subscriptions = [];
    JSON.stringify(context, (_key, value) => {
      if (value?.subscriptionName === "discovery.catalog-google-shopping-feed-row-projection")
        subscriptions.push(value);
      return value;
    });
    expect(subscriptions).toHaveLength(1);
    const sorted = [...FEED_ROW_EVENT_TYPES].sort();
    expect([...subscriptions[0].eventTypes].sort()).toEqual(sorted);
    const backend = source("feed-row-projection-backend/src/lib.rs");
    const list = [
      ...(/pub const EVENT_TYPES: \[&str; \d+\] = \[([^\]]+)\]/u.exec(backend)?.[1] ?? "").matchAll(/"([^"]+)"/gu),
    ].map((match) => match[1]);
    expect(list.sort()).toEqual(sorted);
  });

  it("reads the native facts statement byte for byte and the columns the backend decodes", () => {
    const apply = source("feed-row-projection-backend/src/apply.rs");
    expect(/pub const FACTS: &str = "([^"\\]*)";/u.exec(apply)?.[1]).toBe(FACTS_SQL);
    const row = source("feed-row-projection-backend/src/row.rs");
    const struct = /pub struct Facts \{([^}]+)\}/u.exec(row)?.[1] ?? "";
    const declared = [...struct.matchAll(/pub ([a-z_]+):/gu)].map((match) => match[1]);
    expect(declared.length).toBeGreaterThan(20);
    // The statement also reads the item status, which the row builder ignores.
    expect([...FACTS_COLUMNS].sort()).toEqual([...declared, "catalog_status"].sort());
    expect(Object.values(COLUMN_TYPES).sort()).toEqual(["int4", "jsonb", "text"]);
    const statements = source("feed-row-projection-runner/src/postgres/statements.rs");
    for (const type of ["TEXT", "JSONB", "INT4"]) expect(statements).toContain(`Type::${type} =>`);
  });

  it("parses and validates its options without echoing either database URL", () => {
    const urls = { DATABASE_URL_CATALOG: "postgresql://u:p@h/catalog", DATABASE_URL_DISCOVERY: "postgresql://u:p@h/d" };
    const options = parseDiscoveryFeedRowDecodeCensusArgs(
      ["--environment", "production", "--decoder", decoder, "--page-size", "2"],
      urls,
    );
    expect(options).toMatchObject({ environment: "production", decoder, pageSize: 2 });
    expect(validateDiscoveryFeedRowDecodeCensusOptions(options)).toEqual([]);
    const errors = validateDiscoveryFeedRowDecodeCensusOptions(
      parseDiscoveryFeedRowDecodeCensusArgs(["--environment", "dev", "--decoder", "relative", "--page-size", "0"], {
        DATABASE_URL_COLLECTIONS: "postgresql://u:p@h/db",
      }),
    );
    expect(errors).toEqual([
      "--environment must be staging or production.",
      "--decoder must be the absolute path of the built census decoder.",
      "--page-size must be an integer from 1 to 5000.",
      "DATABASE_URL_CATALOG is required.",
      "DATABASE_URL_DISCOVERY is required.",
    ]);
    expect(errors.join()).not.toContain("postgresql://");
  });

  it("reads the subscribed facts through one ordered cursor in a read-only snapshot and always rolls back", async () => {
    const client = fakeClient([[event(5), event(7)], [event(9, "{}", RETIRED)]]);
    const lines = [];
    const read = await readCatalogFacts(client, { pageSize: 2, write: async (line) => lines.push(line) });
    expect(read).toEqual({ head: "900", events: 3, lastPosition: "9", metadataNotObject: 0 });
    expect(lines.at(-1)).toBe(`${JSON.stringify({ type: RETIRED, streamId: "catalog.item-a" })}\t{}\n`);
    const sql = client.queries.map((query) => query.sql);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(sql[1]).toBe("SET LOCAL statement_timeout = '300s'");
    const cursor = sql.find((text) => text.startsWith("DECLARE feed_row_fact_census NO SCROLL CURSOR FOR"));
    for (const type of FEED_ROW_EVENT_TYPES) expect(cursor).toContain(`'${type}'`);
    expect(cursor).toMatch(/\nORDER BY event_store_events\.global_position$/u);
    const metadata = sql.find((text) => text.includes("jsonb_typeof(metadata) NOT IN ('object', 'null')"));
    for (const type of FEED_ROW_EVENT_TYPES) expect(metadata).toContain(`'${type}'`);
    expect(sql.filter((text) => text.startsWith("FETCH"))).toEqual([
      "FETCH FORWARD 2 FROM feed_row_fact_census",
      "FETCH FORWARD 2 FROM feed_row_fact_census",
    ]);
    expect(sql.at(-1)).toBe("ROLLBACK");
    expect(sql.every((text) => !/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u.test(text))).toBe(true);

    const failing = fakeClient([], { failOn: "FETCH" });
    await expect(readCatalogFacts(failing, { pageSize: 2, write: async () => {} })).rejects.toThrow("boom");
    expect(failing.queries.at(-1).sql).toBe("ROLLBACK");
    const garbled = fakeClient([], { metadataNotObject: "x" });
    await expect(readCatalogFacts(garbled, { pageSize: 2, write: async () => {} })).rejects.toThrow(
      "census count invalid",
    );
    expect(garbled.queries.at(-1).sql).toBe("ROLLBACK");
  });

  it("streams every listing's facts row as column text in a read-only snapshot and always rolls back", async () => {
    const client = fakeClient([[listing("l1"), listing("l2")], [listing("l3")]]);
    const lines = [];
    const read = await readListingRows(client, { pageSize: 2, write: async (line) => lines.push(line) });
    expect(read).toEqual({ rows: 3, unsupportedColumns: [] });
    expect(lines).toHaveLength(3);
    const first = JSON.parse(lines[0]);
    expect(Object.keys(first)).toEqual(["text", "int4", "jsonb"]);
    expect(first.text.listing_id).toBe("l1");
    expect(first.int4.quantity_cap).toBe("1");
    // JSONB text is untouched, so the decoder sees the stored number.
    expect(first.jsonb.product_schema).toBe('{"n": 1e400}');
    expect(Object.keys({ ...first.text, ...first.int4, ...first.jsonb }).sort()).toEqual([...FACTS_COLUMNS].sort());
    const sql = client.queries.map((query) => query.sql);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const cursor = sql.find((text) => text.startsWith("DECLARE feed_row_census NO SCROLL CURSOR FOR"));
    expect(cursor).toContain(FACTS_SQL.slice(0, FACTS_SQL.indexOf("WHERE")));
    expect(cursor).toMatch(/ORDER BY listing\.listing_id COLLATE "C"$/u);
    expect(cursor).not.toContain("$1");
    expect(client.queries.filter((query) => query.sql.startsWith("FETCH")).every((query) => query.raw)).toBe(true);
    expect(sql.at(-1)).toBe("ROLLBACK");
    expect(sql.every((text) => !/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u.test(text))).toBe(true);

    // A column type the runner cannot decode stalls every refresh: count, do not send.
    const numeric = fields.map((field) => (field.name === "price_amount" ? { ...field, dataTypeID: 1700 } : field));
    const typed = fakeClient([[listing("l1")]], { columns: numeric });
    const unsent = [];
    expect(await readListingRows(typed, { pageSize: 2, write: async (line) => unsent.push(line) })).toEqual({
      rows: 1,
      unsupportedColumns: ["price_amount"],
    });
    expect(unsent).toEqual([]);

    const renamed = fakeClient([[]], { columns: fields.slice(1) });
    await expect(readListingRows(renamed, { pageSize: 2, write: async () => {} })).rejects.toThrow(
      "census row invalid",
    );
    expect(renamed.queries.at(-1).sql).toBe("ROLLBACK");
  });

  it("frames a facts row only from text or null column values", () => {
    expect(() => unsupportedColumns(undefined)).toThrow("census row invalid");
    expect(() => rowLine(fields, { ...listing("l1"), quantity_cap: 1 })).toThrow("census row invalid");
    const { listing_id: _omitted, ...missing } = listing("l1");
    expect(() => rowLine(fields, missing)).toThrow("census row invalid");
    expect(rowLine(fields, { ...listing("l1"), listing_slug: "a\nb" })).not.toMatch(/\n./u);
  });

  it("accepts only a bounded decoder report", () => {
    const accepted = { eventType: CREATED, outcome: "accepted", events: 2 };
    const refusedClass = { eventType: RETIRED, outcome: "refused:wrong-stream", events: 1, streams: 1 };
    const deferred = { eventType: CREATED, outcome: "deferred", events: 1, streams: 1 };
    const rowAccepted = { outcome: "accepted", rows: 3 };
    const rowStall = { outcome: "stalls:asset-order", rows: 2, items: 1 };
    const json = { outcome: "quarantines:json-image-urls", rows: 1, items: 1 };
    const valid = {
      events: 4,
      refusedStreams: 1,
      classes: [accepted, refusedClass, deferred],
      rows: 6,
      rowClasses: [rowAccepted, rowStall, json],
    };
    expect(parseDecoderReport(JSON.stringify(valid), 4, 6)).toEqual({
      refusedStreams: 1,
      classes: [accepted, refusedClass, deferred],
      rowClasses: [rowAccepted, rowStall, json],
    });
    const variants = [
      "not json",
      JSON.stringify({ ...valid, extra: 1 }),
      JSON.stringify({ ...valid, events: 5 }),
      JSON.stringify({ ...valid, rows: 7 }),
      JSON.stringify({ ...valid, refusedStreams: 0 }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 4, value: "leak" }], refusedStreams: 0 }),
      JSON.stringify({ ...valid, classes: [accepted, deferred, { ...refusedClass, outcome: "unhandled" }] }),
      JSON.stringify({ ...valid, classes: [accepted, deferred, { ...refusedClass, outcome: "stalls:Leaked Value" }] }),
      JSON.stringify({ ...valid, rowClasses: [{ ...rowAccepted, rows: 6, items: 1 }] }),
      JSON.stringify({ ...valid, rowClasses: [rowAccepted, rowStall, { ...json, outcome: "quarantines:Leak" }] }),
      JSON.stringify({ ...valid, rowClasses: [rowAccepted, rowStall, { ...json, outcome: "stalls:other" }] }),
      JSON.stringify({ ...valid, rowClasses: [rowAccepted, rowStall, { ...json, items: 2 }] }),
      JSON.stringify({
        ...valid,
        rowClasses: [
          { ...rowAccepted, rows: 6 },
          { ...rowStall, rows: 0, items: 0 },
        ],
      }),
      JSON.stringify({ ...valid, rowClasses: [rowAccepted, rowAccepted] }),
    ];
    for (const text of variants)
      expect(() => parseDecoderReport(text, 4, 6), text).toThrow("census decoder report invalid");
  });

  it("reports clean, incumbent-also-refuses, divergent and failure results", () => {
    const base = { environment: "staging", checkedAt: "2026-12-17T00:00:00.000Z", decoderSha256: "ab" };
    const read = { head: "10", events: 4, lastPosition: "9", metadataNotObject: 0 };
    const build = (classes, rowClasses = [], { refusedStreams = 0, metadataNotObject = 0, unsupported = [] } = {}) => {
      const text = report(classes, rowClasses, refusedStreams);
      const { events, rows } = JSON.parse(text);
      return buildDiscoveryFeedRowDecodeCensus({
        ...base,
        read: { ...read, events, metadataNotObject },
        listings: { rows, unsupportedColumns: unsupported },
        report: parseDecoderReport(text, events, rows),
      });
    };
    const accepted = (events) => ({ eventType: CREATED, outcome: "accepted", events });
    const rows = (n) => ({ outcome: "accepted", rows: n });
    expect(build([accepted(4)], [rows(5)])).toMatchObject({
      schemaVersion: DISCOVERY_FEED_ROW_DECODE_CENSUS_VERSION,
      mode: "read-only-repeatable-read",
      source: { context: "catalog", relation: "event_store_events" },
      listings: { context: "discovery", unsupportedColumns: [] },
      summary: { events: 4, accepted: 4, rows: 5, acceptedRows: 5, rowStalls: 0, rowQuarantines: 0 },
      result: "clean",
    });
    const refused = { eventType: RETIRED, outcome: "refused:wrong-stream", events: 1, streams: 1 };
    const deferred = { eventType: CREATED, outcome: "deferred", events: 1, streams: 1 };
    expect(build([accepted(2), refused, deferred], [rows(1)], { refusedStreams: 1 })).toMatchObject({
      summary: { accepted: 2, refused: 1, deferred: 1, refusedStreams: 1 },
      result: "incumbent-also-refuses",
    });
    for (const outcome of ["quarantines:asset-set", "quarantines:image-url"]) {
      expect(build([accepted(1)], [rows(1), { outcome, rows: 2, items: 1 }])).toMatchObject({
        summary: { rowQuarantines: 2 },
        result: "incumbent-also-refuses",
      });
    }
    for (const outcome of [
      "quarantines:facts",
      "quarantines:json-product-schema",
      "quarantines:duplicate-row",
      "stalls:asset-order",
      "stalls:image-host",
      "stalls:unreadable-jsonb",
    ]) {
      expect(build([accepted(1)], [rows(1), { outcome, rows: 1, items: 1 }]).result, outcome).toBe("divergent");
    }
    for (const outcome of [
      "stalls:itemId",
      "native-stalls:unreadable-payload",
      "incumbent-stalls:payload-not-object",
    ]) {
      expect(build([accepted(3), { eventType: CREATED, outcome, events: 1, streams: 1 }]).result, outcome).toBe(
        "divergent",
      );
    }
    expect(build([accepted(4)], [], { metadataNotObject: 2 }).result).toBe("divergent");
    expect(build([accepted(4)], [], { unsupported: ["price_amount"] })).toMatchObject({
      listings: { unsupportedColumns: ["price_amount"] },
      result: "divergent",
    });
    const failed = buildDiscoveryFeedRowDecodeCensus({ ...base, error: { classification: "postgres-query-failed" } });
    expect(failed).toMatchObject({ result: "failure", error: { classification: "postgres-query-failed" } });
  });

  it("runs the census end to end over both contexts and fails closed with a support-safe error", async () => {
    const lines = [];
    const fakeDecoder = {
      write: async (line) => lines.push(line),
      finish: async () =>
        report([{ eventType: CREATED, outcome: "accepted", events: 1 }], [{ outcome: "accepted", rows: 1 }]),
      abort: () => {},
    };
    const options = {
      environment: "staging",
      checkedAt: "2026-12-17T00:00:00.000Z",
      decoder,
      pageSize: 10,
      catalogUrl: "catalog-url",
      discoveryUrl: "discovery-url",
    };
    const catalog = fakeClient([[event(3)]]);
    const discovery = fakeClient([[listing("lst_secret")]]);
    const connected = [];
    const record = await runDiscoveryFeedRowDecodeCensus(options, {
      connect: async (url) => {
        connected.push(url);
        return url === "catalog-url" ? catalog : discovery;
      },
      readDecoder: async () => Buffer.from("binary"),
      startDecoder: () => fakeDecoder,
    });
    expect(connected).toEqual(["catalog-url", "discovery-url"]);
    expect(record).toMatchObject({
      result: "clean",
      summary: { events: 1, rows: 1 },
      source: { lastScannedPosition: "3" },
    });
    expect(record.decoder.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(catalog.ended && discovery.ended).toBe(true);
    expect(discovery.queries.some((query) => query.sql.includes("event_store_events"))).toBe(false);
    expect(catalog.queries.some((query) => query.sql.includes("discovery_market_listings"))).toBe(false);
    // Facts, the empty separator, then rows.
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe("\n");
    expect(JSON.stringify(record)).not.toMatch(/catalog\.item-a|lst_secret/u);

    let aborted = false;
    const failing = fakeClient([], { failOn: "max(global_position)" });
    const failure = await runDiscoveryFeedRowDecodeCensus(options, {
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

  it("feeds the shared decoder process the two-section framing", async () => {
    const node = (script) => (_path, _args, options) => spawn(process.execPath, ["-e", script], options);
    const echo = startDecoder(
      decoder,
      node(
        `let s="";process.stdin.on("data",c=>{s+=c});process.stdin.on("end",()=>process.stdout.write(JSON.stringify(s.split("\\n"))))`,
      ),
    );
    await echo.write(rowLine(fields, listing("l1")));
    expect(JSON.parse(await echo.finish())).toHaveLength(2);
  });
});
