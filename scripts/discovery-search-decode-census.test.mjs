import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DISCOVERY_SEARCH_DECODE_CENSUS_VERSION,
  SEARCH_EVENT_TYPES,
  buildDiscoverySearchDecodeCensus,
  censusLine,
  parseDecoderReport,
  parseDiscoverySearchDecodeCensusArgs,
  readCatalogEvents,
  runDiscoverySearchDecodeCensus,
  validateDiscoverySearchDecodeCensusOptions,
} from "./discovery-search-decode-census.mjs";

const decoder = process.platform === "win32" ? "C:\\census\\decoder" : "/census/decoder";
const readModel = new URL("../bounded-contexts/discovery/features/search/read-model/", import.meta.url);
const FIELD_VALUE_SET = "catalog.catalog-item.field-value-set";
const row = (position, payload = '{"fieldId": "f", "value": 1.0}', type = FIELD_VALUE_SET) => ({
  global_position: String(position),
  event_type: type,
  stream_id: "catalog.item-a",
  payload,
});

function fakeClient(pages, { failOn } = {}) {
  const queries = [];
  let page = 0;
  return {
    queries,
    ended: false,
    async query(sql, params) {
      queries.push({ sql, params });
      if (failOn && sql.includes(failOn)) throw Object.assign(new Error("boom"), { code: "57014" });
      if (sql.includes("max(global_position)")) return { rows: [{ head: "900" }] };
      if (sql.startsWith("FETCH")) return { rows: pages[page++] ?? [] };
      return { rows: [] };
    },
    async end() {
      this.ended = true;
    },
  };
}

const report = (classes, refusedStreams = 0, valueShapes = []) =>
  JSON.stringify({ events: classes.reduce((sum, c) => sum + c.events, 0), refusedStreams, classes, valueShapes });
const accepted = (events, eventType = FIELD_VALUE_SET) => ({ eventType, outcome: "accepted", events });

describe("discovery search decode census", () => {
  it("keeps its event types equal to the projection's subscription and the native runner", () => {
    const context = JSON.parse(
      readFileSync(new URL("../bounded-contexts/discovery/context.json", import.meta.url), "utf8"),
    );
    const subscriptions = [];
    JSON.stringify(context, (_key, value) => {
      if (value?.subscriptionName === "discovery.catalog-search-projection") subscriptions.push(value);
      return value;
    });
    expect(subscriptions).toHaveLength(1);
    expect([...subscriptions[0].eventTypes].sort()).toEqual([...SEARCH_EVENT_TYPES].sort());
    const rustTypes = (path) => {
      const source = readFileSync(new URL(path, readModel), "utf8");
      const list = /EVENT_TYPES: \[&str; 38\] = \[([^\]]+)\]/u.exec(source)?.[1] ?? "";
      return [...list.matchAll(/"([^"]+)"/gu)].map((match) => match[1]).sort();
    };
    expect(rustTypes("search-projection-runner/src/lib.rs")).toEqual([...SEARCH_EVENT_TYPES].sort());
    expect(rustTypes("search-projection-backend/examples/search_decode_census.rs")).toEqual(
      [...SEARCH_EVENT_TYPES].sort(),
    );
  });

  it("parses and validates its options without echoing the database URL", () => {
    const options = parseDiscoverySearchDecodeCensusArgs(
      ["--environment", "production", "--decoder", decoder, "--page-size", "2"],
      { DATABASE_URL_CATALOG: "postgresql://u:p@h/db" },
    );
    expect(options).toMatchObject({ environment: "production", decoder, pageSize: 2 });
    expect(validateDiscoverySearchDecodeCensusOptions(options)).toEqual([]);
    const errors = validateDiscoverySearchDecodeCensusOptions(
      parseDiscoverySearchDecodeCensusArgs(["--environment", "dev", "--decoder", "relative", "--page-size", "0"], {}),
    );
    expect(errors).toEqual([
      "--environment must be staging or production.",
      "--decoder must be the absolute path of the built census decoder.",
      "--page-size must be an integer from 1 to 5000.",
      "DATABASE_URL_CATALOG is required.",
    ]);
    expect(errors.join()).not.toContain("postgresql://");
  });

  it("frames each stored event with its global position and untouched jsonb text", () => {
    expect(censusLine(row(12, '{"value": 2147483648.0, "x": 12345678901234567890}'))).toBe(
      '{"type":"catalog.catalog-item.field-value-set","streamId":"catalog.item-a","globalPosition":"12"}\t{"value": 2147483648.0, "x": 12345678901234567890}\n',
    );
    expect(() => censusLine(row(1, '{"a":\n1}'))).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), payload: null })).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), global_position: "1.5" })).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), global_position: undefined })).toThrow("census row invalid");
  });

  it("reads the consumed event types through one ordered cursor in a read-only snapshot and always rolls back", async () => {
    const client = fakeClient([[row(5), row(7)], [row(9)]]);
    const lines = [];
    const read = await readCatalogEvents(client, { pageSize: 2, write: async (line) => lines.push(line) });
    expect(read).toEqual({ head: "900", events: 3, lastPosition: "9" });
    expect(lines).toHaveLength(3);
    const sql = client.queries.map((query) => query.sql);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(sql[1]).toBe("SET LOCAL statement_timeout = '300s'");
    const cursor = sql.find((text) => text.startsWith("DECLARE search_census NO SCROLL CURSOR FOR"));
    for (const type of SEARCH_EVENT_TYPES) expect(cursor).toContain(`'${type}'`);
    expect(cursor).toMatch(/\nORDER BY event_store_events\.global_position$/u);
    expect(sql.filter((text) => text.startsWith("FETCH"))).toEqual([
      "FETCH FORWARD 2 FROM search_census",
      "FETCH FORWARD 2 FROM search_census",
    ]);
    expect(sql.at(-1)).toBe("ROLLBACK");
    expect(sql.every((text) => !/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u.test(text))).toBe(true);

    const failing = fakeClient([], { failOn: "FETCH" });
    await expect(readCatalogEvents(failing, { pageSize: 2, write: async () => {} })).rejects.toThrow("boom");
    expect(failing.queries.at(-1).sql).toBe("ROLLBACK");
  });

  it("admits only a bounded, internally consistent decoder report", () => {
    const refusedClass = {
      eventType: "catalog.product-contents.resolved",
      outcome: "refused:lines:text",
      events: 1,
      streams: 1,
    };
    const nested = {
      eventType: "catalog.catalog-item.created",
      outcome: "refused:toString:not-top-level",
      events: 1,
      streams: 1,
    };
    const deferred = { eventType: "catalog.catalog-item.tags-set", outcome: "deferred", events: 1, streams: 1 };
    const shape = { shape: "document-refused:toString:any-definition", events: 1, streams: 1 };
    const valid = {
      events: 5,
      refusedStreams: 2,
      classes: [accepted(2), refusedClass, nested, deferred],
      valueShapes: [shape],
    };
    expect(parseDecoderReport(JSON.stringify(valid), 5)).toEqual({
      refusedStreams: 2,
      classes: [accepted(2), refusedClass, nested, deferred],
      valueShapes: [{ ...shape, native: "native-refuses" }],
    });
    expect(
      parseDecoderReport(
        JSON.stringify({
          ...valid,
          classes: [accepted(2), { ...refusedClass, outcome: "refused:field.label:not-top-level" }, nested, deferred],
        }),
        5,
      ).classes[1].outcome,
    ).toBe("refused:field.label:not-top-level");
    const variants = [
      "not json",
      JSON.stringify({ ...valid, extra: 1 }),
      JSON.stringify({ ...valid, valueShapes: undefined }),
      JSON.stringify({ ...valid, events: 6 }),
      JSON.stringify({ ...valid, refusedStreams: 0 }),
      JSON.stringify({ ...valid, refusedStreams: 9 }),
      JSON.stringify({ ...valid, classes: [{ ...accepted(5), value: "leak" }], refusedStreams: 0 }),
      JSON.stringify({ ...valid, classes: [accepted(5, "catalog.other")], refusedStreams: 0, valueShapes: [] }),
      JSON.stringify({
        ...valid,
        classes: [accepted(2), nested, deferred, { ...refusedClass, outcome: "refused:x:Leaked Value" }],
      }),
      JSON.stringify({ ...valid, classes: [accepted(2), nested, deferred, { ...refusedClass, streams: 2 }] }),
      JSON.stringify({ ...valid, classes: [accepted(2), accepted(2), nested] }),
      JSON.stringify({ ...valid, valueShapes: [{ ...shape, shape: "Leaked Value" }] }),
      JSON.stringify({ ...valid, valueShapes: [{ ...shape, shape: "document-refused:toString:somewhere" }] }),
      JSON.stringify({ ...valid, valueShapes: [{ ...shape, shape: "document-refused:Leaked Value:filterable" }] }),
      JSON.stringify({ ...valid, valueShapes: [{ ...shape, shape: 7 }] }),
      JSON.stringify({ ...valid, valueShapes: [shape, shape] }),
      JSON.stringify({ ...valid, valueShapes: [{ ...shape, events: 3, streams: 1 }] }),
      JSON.stringify({ ...valid, valueShapes: [{ ...shape, streams: 2 }] }),
      JSON.stringify({ ...valid, valueShapes: [{ ...shape, value: "leak" }] }),
      // Shapes are only counted among accepted field-value events.
      JSON.stringify({
        ...valid,
        classes: [accepted(2, "catalog.catalog-item.tags-set"), refusedClass, nested, deferred],
      }),
    ];
    for (const text of variants)
      expect(() => parseDecoderReport(text, 5), text).toThrow("census decoder report invalid");
  });

  it("reports clean, parity-defects-only, divergent and failure results", () => {
    const base = { environment: "staging", checkedAt: "2026-12-13T00:00:00.000Z", decoderSha256: "ab" };
    const read = { head: "10", events: 4, lastPosition: "9" };
    const build = (text, events = 4) =>
      buildDiscoverySearchDecodeCensus({
        ...base,
        read: { ...read, events },
        report: parseDecoderReport(text, events),
      });
    expect(build(report([accepted(4)]))).toMatchObject({
      schemaVersion: DISCOVERY_SEARCH_DECODE_CENSUS_VERSION,
      mode: "read-only-repeatable-read",
      summary: { events: 4, accepted: 4, refused: 0, deferred: 0, refusedStreams: 0, fieldValuesNativeRefuses: 0 },
      valueShapes: [],
      result: "clean",
    });
    const emoji = { shape: "values-text-supplementary", events: 1, streams: 1 };
    expect(build(report([accepted(4)], 0, [emoji]))).toMatchObject({
      summary: { fieldValuesParityDefects: 1, fieldValuesNativeRefuses: 0 },
      result: "parity-defects-only",
    });
    const locale = { shape: "document-refused:defaultLocale:any-definition", events: 2, streams: 1 };
    expect(build(report([accepted(4)], 0, [locale, emoji]))).toMatchObject({
      summary: { fieldValuesNativeRefuses: 2, fieldValuesNativeMayRefuse: 0, fieldValuesParityDefects: 1 },
      valueShapes: [{ native: "native-refuses" }, { native: "parity-matched-defect" }],
      result: "divergent",
    });
    const label = { shape: "document-refused:field.label:filterable", events: 1, streams: 1 };
    expect(build(report([accepted(4)], 0, [label]))).toMatchObject({
      summary: { fieldValuesNativeRefuses: 0, fieldValuesNativeMayRefuse: 1 },
      valueShapes: [{ native: "native-may-refuse" }],
      result: "divergent",
    });
    const refused = { eventType: "catalog.catalog-item.tags-set", outcome: "refused:tags:null", events: 1, streams: 1 };
    const deferred = { eventType: "catalog.catalog-item.published", outcome: "deferred", events: 1, streams: 1 };
    expect(build(report([accepted(2), refused, deferred], 1))).toMatchObject({
      summary: { accepted: 2, refused: 1, deferred: 1, refusedStreams: 1 },
      result: "divergent",
    });
    const failed = buildDiscoverySearchDecodeCensus({ ...base, error: { classification: "postgres-query-failed" } });
    expect(failed).toMatchObject({ result: "failure", error: { classification: "postgres-query-failed" } });
  });

  it("runs the census end to end and fails closed with a support-safe error", async () => {
    const lines = [];
    const fakeDecoder = {
      write: async (line) => lines.push(line),
      finish: async () => report([accepted(1)]),
      abort: () => {},
    };
    const options = { environment: "staging", checkedAt: "2026-12-13T00:00:00.000Z", decoder, pageSize: 10 };
    const client = fakeClient([[row(3)]]);
    const record = await runDiscoverySearchDecodeCensus(options, {
      connect: async () => client,
      readDecoder: async () => Buffer.from("binary"),
      startDecoder: () => fakeDecoder,
    });
    expect(record).toMatchObject({ result: "clean", summary: { events: 1 }, source: { lastScannedPosition: "3" } });
    expect(lines).toHaveLength(1);
    expect(record.decoder.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(client.ended).toBe(true);
    expect(JSON.stringify(record)).not.toContain("catalog.item-a");

    let aborted = false;
    const failing = fakeClient([], { failOn: "max(global_position)" });
    const failure = await runDiscoverySearchDecodeCensus(options, {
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

  it("is dispatched by the shared census workflow with its own confirmation and decoder", () => {
    const workflow = readFileSync(
      new URL("../.github/workflows/discovery-category-decode-census.yml", import.meta.url),
      "utf8",
    );
    expect(workflow).toContain("          - search\n");
    expect(workflow).toContain("format('read Catalog events for the {0} census', inputs.projection)");
    expect(workflow).toContain("crate=bounded-contexts/discovery/features/search/read-model/search-projection-backend");
    expect(workflow).toContain("pnpm run ops discovery:search-decode-census -- ");
  });
});
