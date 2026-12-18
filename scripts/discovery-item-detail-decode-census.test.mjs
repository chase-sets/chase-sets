import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { startDecoder } from "./discovery-category-decode-census.mjs";
import {
  DISCOVERY_ITEM_DETAIL_DECODE_CENSUS_VERSION,
  ITEM_DETAIL_EVENT_TYPES,
  MIRROR_CHECKS,
  buildDiscoveryItemDetailDecodeCensus,
  censusLine,
  parseDecoderReport,
  parseDiscoveryItemDetailDecodeCensusArgs,
  readCatalogFacts,
  readMirrorState,
  runDiscoveryItemDetailDecodeCensus,
  validateDiscoveryItemDetailDecodeCensusOptions,
} from "./discovery-item-detail-decode-census.mjs";

const decoder = process.platform === "win32" ? "C:\\census\\decoder" : "/census/decoder";
const readModel = new URL("../bounded-contexts/discovery/features/item-detail/read-model/", import.meta.url);
const CREATED = "catalog.catalog-item.created";
const TAGS = "catalog.catalog-item.tags-set";
const PUBLISHED = "catalog.category.published";
const row = (position, payload = '{"title": "t"}', type = CREATED) => ({
  global_position: String(position),
  event_type: type,
  stream_id: "catalog.item-a",
  payload,
});

function fakeClient(pages, { failOn, metadataNotObject = "0", mirrorRows = "0" } = {}) {
  const queries = [];
  let page = 0;
  return {
    queries,
    ended: false,
    async query(sql, params) {
      queries.push({ sql, params });
      if (failOn && sql.includes(failOn)) throw Object.assign(new Error("boom"), { code: "57014" });
      if (sql.includes("max(global_position)")) return { rows: [{ head: "900" }] };
      if (sql.includes("jsonb_typeof(metadata)")) return { rows: [{ events: metadataNotObject }] };
      if (sql.includes("FROM discovery_item_detail_")) return { rows: [{ rows: mirrorRows }] };
      if (sql.startsWith("FETCH")) return { rows: pages[page++] ?? [] };
      return { rows: [] };
    },
    async end() {
      this.ended = true;
    },
  };
}

const report = (classes, refusedStreams = 0) =>
  JSON.stringify({ events: classes.reduce((sum, c) => sum + c.events, 0), refusedStreams, classes });
const noMirror = Object.fromEntries(Object.keys(MIRROR_CHECKS).map((name) => [name, 0]));

describe("discovery item-detail decode census", () => {
  it("keeps its event types equal to the subscription, the incumbent handlers and the native runner", () => {
    const context = JSON.parse(
      readFileSync(new URL("../bounded-contexts/discovery/context.json", import.meta.url), "utf8"),
    );
    const subscriptions = [];
    JSON.stringify(context, (_key, value) => {
      if (value?.subscriptionName === "discovery.catalog-detail-projection") subscriptions.push(value);
      return value;
    });
    expect(subscriptions).toHaveLength(1);
    const sorted = [...ITEM_DETAIL_EVENT_TYPES].sort();
    expect([...subscriptions[0].eventTypes].sort()).toEqual(sorted);
    const runner = readFileSync(new URL("item-detail-runner/src/lib.rs", readModel), "utf8");
    const list = (name) =>
      [
        ...(new RegExp(`pub const ${name}: \\[&str; \\d+\\] = \\[([^\\]]+)\\]`, "u").exec(runner)?.[1] ?? "").matchAll(
          /"([^"]+)"/gu,
        ),
      ].map((match) => match[1]);
    expect(list("EVENT_TYPES").sort()).toEqual(sorted);
    // The incumbent handles every subscribed type but the category lifecycle ones both runners read past.
    const incumbent = readFileSync(new URL("projection.ts", readModel), "utf8");
    const handled = [...incumbent.matchAll(/^ {4}"(catalog\.[a-z.-]+)":/gmu)].map((m) => m[1]);
    expect([...new Set([...handled, ...list("UNHANDLED")])].sort()).toEqual(sorted);
    expect(handled.filter((type) => list("UNHANDLED").includes(type))).toEqual([]);
  });

  it("parses and validates its options without echoing either database URL", () => {
    const urls = { DATABASE_URL_CATALOG: "postgresql://u:p@h/catalog", DATABASE_URL_DISCOVERY: "postgresql://u:p@h/d" };
    const options = parseDiscoveryItemDetailDecodeCensusArgs(
      ["--environment", "production", "--decoder", decoder, "--page-size", "2"],
      urls,
    );
    expect(options).toMatchObject({ environment: "production", decoder, pageSize: 2 });
    expect(validateDiscoveryItemDetailDecodeCensusOptions(options)).toEqual([]);
    const errors = validateDiscoveryItemDetailDecodeCensusOptions(
      parseDiscoveryItemDetailDecodeCensusArgs(["--environment", "dev", "--decoder", "relative", "--page-size", "0"], {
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

  it("frames each stored fact as a header and its untouched jsonb text", () => {
    expect(censusLine(row(1, '{"x": 12345678901234567890, "y": 2.0}', TAGS))).toBe(
      '{"type":"catalog.catalog-item.tags-set","streamId":"catalog.item-a"}\t{"x": 12345678901234567890, "y": 2.0}\n',
    );
    expect(() => censusLine(row(1, '{"a":\n1}'))).toThrow("census row invalid");
    expect(() => censusLine(row(1, '{"a":\r1}'))).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), payload: null })).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), stream_id: null })).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), global_position: "1.0" })).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), global_position: undefined })).toThrow("census row invalid");
  });

  it("reads the subscribed facts through one ordered cursor in a read-only snapshot and always rolls back", async () => {
    const client = fakeClient([[row(5), row(7)], [row(9)]]);
    const lines = [];
    const read = await readCatalogFacts(client, { pageSize: 2, write: async (line) => lines.push(line) });
    expect(read).toEqual({ head: "900", events: 3, lastPosition: "9", metadataNotObject: 0 });
    expect(lines).toHaveLength(3);
    const sql = client.queries.map((query) => query.sql);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(sql[1]).toBe("SET LOCAL statement_timeout = '300s'");
    const cursor = sql.find((text) => text.startsWith("DECLARE item_detail_census NO SCROLL CURSOR FOR"));
    for (const type of ITEM_DETAIL_EVENT_TYPES) expect(cursor).toContain(`'${type}'`);
    expect(cursor).toMatch(/ORDER BY global_position$/u);
    const metadata = sql.find((text) => text.includes("jsonb_typeof(metadata) NOT IN ('object', 'null')"));
    for (const type of ITEM_DETAIL_EVENT_TYPES) expect(metadata).toContain(`'${type}'`);
    expect(sql.indexOf(metadata)).toBeLessThan(sql.indexOf(cursor));
    expect(sql.filter((text) => text.startsWith("FETCH"))).toEqual([
      "FETCH FORWARD 2 FROM item_detail_census",
      "FETCH FORWARD 2 FROM item_detail_census",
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

  it("counts every refusing mirror shape in one read-only snapshot and always rolls back", async () => {
    const client = fakeClient([], { mirrorRows: "3" });
    expect(await readMirrorState(client)).toEqual(
      Object.fromEntries(Object.keys(MIRROR_CHECKS).map((name) => [name, 3])),
    );
    const sql = client.queries.map((query) => query.sql);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(sql.slice(2, -1)).toEqual(Object.values(MIRROR_CHECKS));
    expect(sql.at(-1)).toBe("ROLLBACK");
    for (const check of Object.values(MIRROR_CHECKS)) {
      expect(check).toMatch(/^SELECT count\(\*\)::text AS rows FROM discovery_item_detail_catalog_/u);
      expect(check).not.toMatch(/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u);
    }
    const garbled = fakeClient([], { mirrorRows: "-1" });
    await expect(readMirrorState(garbled)).rejects.toThrow("census count invalid");
    expect(garbled.queries.at(-1).sql).toBe("ROLLBACK");
  });

  it("accepts only a bounded decoder report", () => {
    const accepted = { eventType: CREATED, outcome: "accepted", events: 2 };
    const refusedClass = { eventType: TAGS, outcome: "refused:wrong-stream", events: 1, streams: 1 };
    const deferred = { eventType: CREATED, outcome: "deferred", events: 1, streams: 1 };
    const valid = { events: 4, refusedStreams: 1, classes: [accepted, refusedClass, deferred] };
    expect(parseDecoderReport(JSON.stringify(valid), 4)).toEqual({
      refusedStreams: 1,
      classes: [accepted, refusedClass, deferred],
    });
    const unhandled = { eventType: PUBLISHED, outcome: "unhandled", events: 1 };
    const stall = { eventType: CREATED, outcome: "stalls:array-bind", events: 1, streams: 1 };
    expect(
      parseDecoderReport(JSON.stringify({ events: 4, refusedStreams: 0, classes: [accepted, unhandled, stall] }), 4)
        .classes,
    ).toEqual([accepted, unhandled, stall]);
    // A non-object payload the plan refuses quarantines its stream inside an incumbent stall.
    const notObject = { eventType: TAGS, outcome: "incumbent-stalls:payload-not-object", events: 1, streams: 1 };
    const stalled = { events: 4, refusedStreams: 2, classes: [accepted, refusedClass, notObject] };
    expect(parseDecoderReport(JSON.stringify(stalled), 4).refusedStreams).toBe(2);
    const variants = [
      "not json",
      JSON.stringify({ ...stalled, refusedStreams: 3 }),
      JSON.stringify({ ...valid, extra: 1 }),
      JSON.stringify({ ...valid, events: 5 }),
      JSON.stringify({ ...valid, refusedStreams: 0 }),
      JSON.stringify({ ...valid, refusedStreams: 9 }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 4, value: "leak" }], refusedStreams: 0 }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 4, streams: 1 }], refusedStreams: 0 }),
      JSON.stringify({
        ...valid,
        classes: [{ ...accepted, eventType: "collections.saved-list.created", events: 4 }],
        refusedStreams: 0,
      }),
      JSON.stringify({ ...valid, classes: [accepted, deferred, { ...refusedClass, outcome: "stalls:Leaked Value" }] }),
      JSON.stringify({ ...valid, classes: [accepted, deferred, { ...refusedClass, outcome: "refused:other" }] }),
      JSON.stringify({ ...valid, classes: [accepted, deferred, { ...refusedClass, outcome: "native-stalls:other" }] }),
      JSON.stringify({
        ...valid,
        classes: [{ ...accepted, events: 1 }, deferred, { ...refusedClass, events: 2, streams: 2 }],
      }),
      JSON.stringify({ ...valid, refusedStreams: 0, classes: [{ ...accepted, events: 3 }, deferred] }),
      JSON.stringify({ ...valid, classes: [accepted, deferred, { ...refusedClass, streams: 2 }] }),
      JSON.stringify({ ...valid, classes: [accepted, deferred, { ...refusedClass, streams: undefined }] }),
      JSON.stringify({ ...valid, classes: [accepted, accepted], refusedStreams: 0 }),
    ];
    for (const text of variants)
      expect(() => parseDecoderReport(text, 4), text).toThrow("census decoder report invalid");
  });

  it("reports clean, incumbent-also-refuses, divergent and failure results", () => {
    const base = { environment: "staging", checkedAt: "2026-12-17T00:00:00.000Z", decoderSha256: "ab" };
    const read = { head: "10", events: 4, lastPosition: "9", metadataNotObject: 0 };
    const build = (text, { events = 4, mirror = noMirror, metadataNotObject = 0 } = {}) =>
      buildDiscoveryItemDetailDecodeCensus({
        ...base,
        read: { ...read, events, metadataNotObject },
        mirror,
        report: parseDecoderReport(text, events),
      });
    const accepted = (events) => ({ eventType: CREATED, outcome: "accepted", events });
    expect(build(report([accepted(3), { eventType: PUBLISHED, outcome: "unhandled", events: 1 }]))).toMatchObject({
      schemaVersion: DISCOVERY_ITEM_DETAIL_DECODE_CENSUS_VERSION,
      mode: "read-only-repeatable-read",
      source: { context: "catalog", relation: "event_store_events" },
      mirror: { context: "discovery", refusingRows: noMirror },
      summary: { events: 4, accepted: 3, unhandled: 1, stalls: 0, refused: 0, mirrorRefusals: 0 },
      result: "clean",
    });
    const refused = { eventType: TAGS, outcome: "refused:wrong-stream", events: 1, streams: 1 };
    const deferred = { eventType: CREATED, outcome: "deferred", events: 1, streams: 1 };
    expect(build(report([accepted(2), refused, deferred], 1))).toMatchObject({
      summary: { accepted: 2, refused: 1, deferred: 1, refusedStreams: 1 },
      result: "incumbent-also-refuses",
    });
    const stall = { eventType: CREATED, outcome: "stalls:array-bind", events: 1, streams: 1 };
    expect(build(report([accepted(3), stall]))).toMatchObject({
      summary: { accepted: 3, stalls: 1 },
      result: "divergent",
    });
    for (const outcome of ["native-stalls:unreadable-payload", "incumbent-stalls:payload-not-object"]) {
      expect(build(report([accepted(3), { eventType: TAGS, outcome, events: 1, streams: 1 }])).result).toBe(
        "divergent",
      );
    }
    expect(build(report([accepted(4)]), { metadataNotObject: 2 })).toMatchObject({
      summary: { metadataNotObject: 2 },
      result: "divergent",
    });
    expect(build(report([accepted(4)]), { mirror: { ...noMirror, subtitleI18nArray: 1 } })).toMatchObject({
      summary: { mirrorRefusals: 1 },
      result: "divergent",
    });
    const failed = buildDiscoveryItemDetailDecodeCensus({
      ...base,
      error: { classification: "postgres-query-failed" },
    });
    expect(failed).toMatchObject({ result: "failure", error: { classification: "postgres-query-failed" } });
  });

  it("runs the census end to end over both contexts and fails closed with a support-safe error", async () => {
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
      catalogUrl: "catalog-url",
      discoveryUrl: "discovery-url",
    };
    const catalog = fakeClient([[row(3)]]);
    const discovery = fakeClient([]);
    const connected = [];
    const record = await runDiscoveryItemDetailDecodeCensus(options, {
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
      summary: { events: 1 },
      source: { lastScannedPosition: "3" },
      mirror: { refusingRows: noMirror },
    });
    expect(record.decoder.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(catalog.ended && discovery.ended).toBe(true);
    expect(discovery.queries.some((query) => query.sql.includes("event_store_events"))).toBe(false);
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(record)).not.toContain("catalog.item-a");

    let aborted = false;
    const failing = fakeClient([], { failOn: "max(global_position)" });
    const failure = await runDiscoveryItemDetailDecodeCensus(options, {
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

    const unreadable = await runDiscoveryItemDetailDecodeCensus(options, {
      connect: async () => catalog,
      readDecoder: async () => {
        throw Object.assign(new Error("no such file /census/decoder"), { code: "ENOENT" });
      },
      startDecoder: () => fakeDecoder,
    });
    expect(unreadable).toMatchObject({ result: "failure", decoder: { sha256: null } });
    expect(JSON.stringify(unreadable)).not.toContain("/census/decoder");
  });

  it("feeds the shared decoder process the item-detail framing", async () => {
    const node = (script) => (_path, _args, options) => spawn(process.execPath, ["-e", script], options);
    const echo = startDecoder(
      decoder,
      node(
        `let s="";process.stdin.on("data",c=>{s+=c});process.stdin.on("end",()=>process.stdout.write(JSON.stringify(s.trim().split("\\n").map(l=>JSON.parse(l.split("\\t")[0])))))`,
      ),
    );
    await echo.write(censusLine(row(1, "{}", TAGS)));
    expect(JSON.parse(await echo.finish())).toEqual([{ type: TAGS, streamId: "catalog.item-a" }]);
  });
});
