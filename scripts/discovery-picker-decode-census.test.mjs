import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { startDecoder } from "./discovery-category-decode-census.mjs";
import {
  DISCOVERY_PICKER_DECODE_CENSUS_VERSION,
  PICKER_EVENT_TYPES,
  buildDiscoveryPickerDecodeCensus,
  censusLine,
  incumbentOutcome,
  parseDecoderReport,
  parseDiscoveryPickerDecodeCensusArgs,
  readCollectionsEvents,
  runDiscoveryPickerDecodeCensus,
  validateDiscoveryPickerDecodeCensusOptions,
} from "./discovery-picker-decode-census.mjs";

const decoder = process.platform === "win32" ? "C:\\census\\decoder" : "/census/decoder";
const feature = new URL("../bounded-contexts/discovery/features/saved-list-addition/", import.meta.url);
const [CREATED, DETAILS, ARCHIVED, VISIBILITY, COVER, LINE_ADDED, LINE_CHANGED, LINE_REMOVED] = PICKER_EVENT_TYPES;
const row = (position, payload = '{"title": "t"}', type = CREATED, version = "1") => ({
  global_position: String(position),
  event_type: type,
  stream_id: "collections.saved-list-a",
  stream_version: version,
  payload,
});

function fakeClient(pages, { failOn, metadataNotObject = "0" } = {}) {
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

describe("discovery picker decode census", () => {
  it("keeps its event types equal to the subscription, the incumbent handlers and the native decoder", () => {
    const context = JSON.parse(
      readFileSync(new URL("../bounded-contexts/discovery/context.json", import.meta.url), "utf8"),
    );
    const subscriptions = [];
    JSON.stringify(context, (_key, value) => {
      if (value?.subscriptionName === "discovery.collections-saved-list-picker-projection") subscriptions.push(value);
      return value;
    });
    expect(subscriptions).toHaveLength(1);
    const sorted = [...PICKER_EVENT_TYPES].sort();
    expect([...subscriptions[0].eventTypes].sort()).toEqual(sorted);
    const incumbent = readFileSync(new URL("integrations/collections/projection.ts", feature), "utf8");
    expect([...incumbent.matchAll(/^ {4}"(collections\.saved-list\.[a-z-]+)":/gmu)].map((m) => m[1]).sort()).toEqual(
      sorted,
    );
    const census = readFileSync(
      new URL("read-model/saved-list-picker-projection/examples/picker_decode_census.rs", feature),
      "utf8",
    );
    const list = /EVENT_TYPES: \[&str; 9\] = \[([^\]]+)\]/u.exec(census)?.[1] ?? "";
    expect([...list.matchAll(/"([^"]+)"/gu)].map((match) => match[1]).sort()).toEqual(sorted);
  });

  it("parses and validates its options without echoing the database URL", () => {
    const options = parseDiscoveryPickerDecodeCensusArgs(
      ["--environment", "production", "--decoder", decoder, "--page-size", "2"],
      { DATABASE_URL_COLLECTIONS: "postgresql://u:p@h/db" },
    );
    expect(options).toMatchObject({ environment: "production", decoder, pageSize: 2 });
    expect(validateDiscoveryPickerDecodeCensusOptions(options)).toEqual([]);
    const errors = validateDiscoveryPickerDecodeCensusOptions(
      parseDiscoveryPickerDecodeCensusArgs(["--environment", "dev", "--decoder", "relative", "--page-size", "0"], {
        DATABASE_URL_CATALOG: "postgresql://u:p@h/db",
      }),
    );
    expect(errors).toEqual([
      "--environment must be staging or production.",
      "--decoder must be the absolute path of the built census decoder.",
      "--page-size must be an integer from 1 to 5000.",
      "DATABASE_URL_COLLECTIONS is required.",
    ]);
    expect(errors.join()).not.toContain("postgresql://");
  });

  it("frames each stored event as a header with its bigint version and its untouched jsonb text", () => {
    expect(censusLine(row(1, '{"trackedQuantity": 2.0, "x": 12345678901234567890}', LINE_ADDED, "3000000000"))).toBe(
      '{"type":"collections.saved-list.line-added","streamId":"collections.saved-list-a","streamVersion":"3000000000"}\t{"trackedQuantity": 2.0, "x": 12345678901234567890}\n',
    );
    expect(() => censusLine(row(1, '{"a":\n1}'))).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), payload: null })).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), stream_version: 3 })).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), stream_version: "1.0" })).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), global_position: undefined })).toThrow("census row invalid");
  });

  it("reads the consumed event types through one ordered cursor in a read-only snapshot and always rolls back", async () => {
    const client = fakeClient([[row(5), row(7)], [row(9)]]);
    const lines = [];
    const read = await readCollectionsEvents(client, { pageSize: 2, write: async (line) => lines.push(line) });
    expect(read).toEqual({ head: "900", events: 3, lastPosition: "9", metadataNotObject: 0 });
    expect(lines).toHaveLength(3);
    const sql = client.queries.map((query) => query.sql);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(sql[1]).toBe("SET LOCAL statement_timeout = '300s'");
    const cursor = sql.find((text) => text.startsWith("DECLARE picker_census NO SCROLL CURSOR FOR"));
    for (const type of PICKER_EVENT_TYPES) expect(cursor).toContain(`'${type}'`);
    expect(cursor).toContain("stream_version::text AS stream_version");
    expect(cursor).toMatch(/\nORDER BY event_store_events\.global_position$/u);
    const metadata = sql.find((text) => text.includes("jsonb_typeof(metadata) NOT IN ('object', 'null')"));
    for (const type of PICKER_EVENT_TYPES) expect(metadata).toContain(`'${type}'`);
    expect(sql.indexOf(metadata)).toBeLessThan(sql.indexOf(cursor));
    expect(sql.filter((text) => text.startsWith("FETCH"))).toEqual([
      "FETCH FORWARD 2 FROM picker_census",
      "FETCH FORWARD 2 FROM picker_census",
    ]);
    expect(sql.at(-1)).toBe("ROLLBACK");
    expect(sql.every((text) => !/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u.test(text))).toBe(true);

    const failing = fakeClient([], { failOn: "FETCH" });
    await expect(readCollectionsEvents(failing, { pageSize: 2, write: async () => {} })).rejects.toThrow("boom");
    expect(failing.queries.at(-1).sql).toBe("ROLLBACK");
    const garbled = fakeClient([], { metadataNotObject: "x" });
    await expect(readCollectionsEvents(garbled, { pageSize: 2, write: async () => {} })).rejects.toThrow(
      "census metadata count invalid",
    );
    expect(garbled.queries.at(-1).sql).toBe("ROLLBACK");
  });

  it("names what the incumbent does with each characterized refusal", () => {
    for (const type of PICKER_EVENT_TYPES) {
      expect(incumbentOutcome(type, "refused:wrong-stream"), type).toBe("ts-poisons");
      expect(incumbentOutcome(type, "refused:streamVersion:integer-out-of-int32"), type).toBe("ts-poisons");
      expect(incumbentOutcome(type, "refused:lineId:payload-not-object"), type).toBe("unknown");
    }
    // Text parameters coerce any present scalar or structure.
    for (const [type, field] of [
      [CREATED, "ownerAccountId"],
      [CREATED, "title"],
      [DETAILS, "title"],
      [LINE_ADDED, "lineId"],
      [LINE_CHANGED, "lineId"],
      [LINE_REMOVED, "lineId"],
    ]) {
      for (const shape of ["int32", "integer-out-of-int32", "fraction", "boolean", "object", "array"]) {
        expect(incumbentOutcome(type, `refused:${field}:${shape}`), `${field} ${shape}`).toBe("ts-applies");
      }
    }
    // An INSERT always meets the NOT NULL columns; an UPDATE only when the row exists.
    for (const shape of ["null", "absent"]) {
      expect(incumbentOutcome(CREATED, `refused:ownerAccountId:${shape}`)).toBe("ts-poisons");
      expect(incumbentOutcome(CREATED, `refused:title:${shape}`)).toBe("ts-poisons");
      expect(incumbentOutcome(CREATED, `refused:createdAt:${shape}`)).toBe("ts-poisons");
      expect(incumbentOutcome(DETAILS, `refused:title:${shape}`)).toBe("unknown");
      expect(incumbentOutcome(ARCHIVED, `refused:archivedAt:${shape}`)).toBe("unknown");
      expect(incumbentOutcome(LINE_ADDED, `refused:lineId:${shape}`)).toBe("unknown");
      expect(incumbentOutcome(LINE_CHANGED, `refused:trackedQuantity:${shape}`)).toBe("unknown");
    }
    // Timestamp parameters parse their coerced text at bind.
    for (const [type, field] of [
      [CREATED, "createdAt"],
      [DETAILS, "changedAt"],
      [ARCHIVED, "archivedAt"],
      [VISIBILITY, "changedAt"],
      [COVER, "changedAt"],
      [LINE_ADDED, "addedAt"],
      [LINE_REMOVED, "changedAt"],
    ]) {
      for (const shape of ["boolean", "object", "array"]) {
        expect(incumbentOutcome(type, `refused:${field}:${shape}`), `${field} ${shape}`).toBe("ts-poisons");
      }
      for (const shape of ["int32", "integer-out-of-int32", "fraction"]) {
        expect(incumbentOutcome(type, `refused:${field}:${shape}`), `${field} ${shape}`).toBe("unknown");
      }
    }
    // The quantity is an int4 parameter: integer text applies, anything else fails its input.
    for (const type of [LINE_ADDED, LINE_CHANGED]) {
      expect(incumbentOutcome(type, "refused:trackedQuantity:integer-text")).toBe("ts-applies");
      for (const shape of [
        "integer-text-out-of-int32",
        "text",
        "blank-text",
        "fraction",
        "integer-out-of-int32",
        "boolean",
        "object",
        "array",
      ]) {
        expect(incumbentOutcome(type, `refused:trackedQuantity:${shape}`), shape).toBe("ts-poisons");
      }
    }
    expect(incumbentOutcome(CREATED, "refused:title:number-unrepresentable")).toBe("unknown");
  });

  it("admits only a bounded, internally consistent decoder report", () => {
    const accepted = { eventType: CREATED, outcome: "accepted", events: 2 };
    const refusedClass = {
      eventType: LINE_ADDED,
      outcome: "refused:trackedQuantity:integer-text",
      events: 1,
      streams: 1,
    };
    const deferred = { eventType: LINE_REMOVED, outcome: "deferred", events: 1, streams: 1 };
    const valid = { events: 4, refusedStreams: 1, classes: [accepted, refusedClass, deferred] };
    expect(parseDecoderReport(JSON.stringify(valid), 4)).toEqual({
      refusedStreams: 1,
      classes: [accepted, { ...refusedClass, incumbent: "ts-applies" }, deferred],
    });
    const unreadable = { eventType: LINE_REMOVED, outcome: "native-stalls:unreadable-payload", events: 1, streams: 1 };
    const sameStream = { events: 4, refusedStreams: 1, classes: [accepted, refusedClass, unreadable] };
    expect(parseDecoderReport(JSON.stringify(sameStream), 4).refusedStreams).toBe(1);
    expect(parseDecoderReport(JSON.stringify(sameStream), 4).classes.at(-1)).toEqual(unreadable);
    expect(() => parseDecoderReport(JSON.stringify({ ...sameStream, refusedStreams: 3 }), 4)).toThrow(
      "census decoder report invalid",
    );
    // A non-object payload the plan refuses quarantines its stream inside an incumbent stall.
    const stall = { eventType: LINE_ADDED, outcome: "incumbent-stalls:payload-not-object", events: 1, streams: 1 };
    const stalled = { events: 4, refusedStreams: 2, classes: [accepted, refusedClass, stall] };
    expect(parseDecoderReport(JSON.stringify(stalled), 4).classes.at(-1)).toEqual(stall);
    expect(() => parseDecoderReport(JSON.stringify({ ...stalled, refusedStreams: 3 }), 4)).toThrow(
      "census decoder report invalid",
    );
    const variants = [
      "not json",
      JSON.stringify({ ...valid, extra: 1 }),
      JSON.stringify({ ...valid, events: 5 }),
      JSON.stringify({ ...valid, refusedStreams: 0 }),
      JSON.stringify({ ...valid, refusedStreams: 9 }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 4, value: "leak" }], refusedStreams: 0 }),
      JSON.stringify({
        ...valid,
        classes: [{ ...accepted, eventType: "catalog.category.created", events: 4 }],
        refusedStreams: 0,
      }),
      JSON.stringify({
        ...valid,
        classes: [accepted, deferred, { ...refusedClass, outcome: "refused:x:Leaked Value" }],
      }),
      JSON.stringify({
        ...valid,
        classes: [accepted, deferred, { ...refusedClass, outcome: "refused:unknown-event" }],
      }),
      JSON.stringify({
        ...valid,
        classes: [accepted, deferred, { ...refusedClass, outcome: "refused:unreadable-payload" }],
      }),
      JSON.stringify({ ...valid, classes: [accepted, deferred, { ...refusedClass, outcome: "native-stalls:other" }] }),
      // Two refusals cannot share one quarantined stream, nor outnumber the quarantined streams.
      JSON.stringify({
        ...valid,
        classes: [{ ...accepted, events: 1 }, deferred, { ...refusedClass, events: 2, streams: 1 }],
      }),
      JSON.stringify({
        ...valid,
        classes: [{ ...accepted, events: 1 }, deferred, { ...refusedClass, events: 2, streams: 2 }],
      }),
      // Nothing defers without a quarantine.
      JSON.stringify({ ...valid, refusedStreams: 0, classes: [{ ...accepted, events: 3 }, deferred] }),
      JSON.stringify({ ...valid, classes: [accepted, deferred, { ...refusedClass, streams: 2 }] }),
      JSON.stringify({ ...valid, classes: [accepted, deferred, { ...refusedClass, streams: undefined }] }),
      JSON.stringify({ ...valid, classes: [accepted, accepted], refusedStreams: 0 }),
    ];
    for (const text of variants)
      expect(() => parseDecoderReport(text, 4), text).toThrow("census decoder report invalid");
  });

  it("reports clean, incumbent-also-refuses, divergent and failure results", () => {
    const base = { environment: "staging", checkedAt: "2026-12-15T00:00:00.000Z", decoderSha256: "ab" };
    const read = { head: "10", events: 4, lastPosition: "9" };
    const build = (text, events = 4) =>
      buildDiscoveryPickerDecodeCensus({
        ...base,
        read: { ...read, events },
        report: parseDecoderReport(text, events),
      });
    const accepted = (events) => ({ eventType: CREATED, outcome: "accepted", events });
    expect(build(report([accepted(4)]))).toMatchObject({
      schemaVersion: DISCOVERY_PICKER_DECODE_CENSUS_VERSION,
      mode: "read-only-repeatable-read",
      source: { context: "collections", relation: "event_store_events" },
      summary: { events: 4, accepted: 4, refused: 0, deferred: 0, refusedStreams: 0 },
      result: "clean",
    });
    const poisoned = { eventType: CREATED, outcome: "refused:title:null", events: 1, streams: 1 };
    const deferred = { eventType: LINE_ADDED, outcome: "deferred", events: 1, streams: 1 };
    expect(build(report([accepted(2), poisoned, deferred], 1))).toMatchObject({
      summary: { accepted: 2, refused: 1, deferred: 1, refusedStreams: 1, refusedWhereIncumbentAppliesOrUnknown: 0 },
      result: "incumbent-also-refuses",
    });
    const applied = { eventType: LINE_CHANGED, outcome: "refused:trackedQuantity:integer-text", events: 1, streams: 1 };
    expect(build(report([accepted(2), poisoned, applied], 2))).toMatchObject({
      summary: { refused: 2, refusedWhereIncumbentAppliesOrUnknown: 1 },
      result: "divergent",
    });
    const stalled = { eventType: COVER, outcome: "incumbent-stalls:payload-not-object", events: 1, streams: 1 };
    expect(build(report([accepted(3), stalled]))).toMatchObject({
      summary: { accepted: 3, refused: 0, incumbentStalls: 1, nativeStalls: 0, metadataNotObject: 0 },
      result: "divergent",
    });
    const unreadable = { eventType: COVER, outcome: "native-stalls:unreadable-payload", events: 1, streams: 1 };
    expect(build(report([accepted(3), unreadable]))).toMatchObject({
      summary: { accepted: 3, nativeStalls: 1 },
      result: "divergent",
    });
    expect(
      buildDiscoveryPickerDecodeCensus({
        ...base,
        read: { ...read, metadataNotObject: 2 },
        report: parseDecoderReport(report([accepted(4)]), 4),
      }),
    ).toMatchObject({ summary: { accepted: 4, metadataNotObject: 2 }, result: "divergent" });
    const failed = buildDiscoveryPickerDecodeCensus({ ...base, error: { classification: "postgres-query-failed" } });
    expect(failed).toMatchObject({ result: "failure", error: { classification: "postgres-query-failed" } });
  });

  it("runs the census end to end and fails closed with a support-safe error", async () => {
    const lines = [];
    const fakeDecoder = {
      write: async (line) => lines.push(line),
      finish: async () => report([{ eventType: CREATED, outcome: "accepted", events: 1 }]),
      abort: () => {},
    };
    const options = { environment: "staging", checkedAt: "2026-12-15T00:00:00.000Z", decoder, pageSize: 10 };
    const client = fakeClient([[row(3)]]);
    const record = await runDiscoveryPickerDecodeCensus(options, {
      connect: async () => client,
      readDecoder: async () => Buffer.from("binary"),
      startDecoder: () => fakeDecoder,
    });
    expect(record).toMatchObject({ result: "clean", summary: { events: 1 }, source: { lastScannedPosition: "3" } });
    expect(record.decoder.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(client.ended).toBe(true);
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(record)).not.toContain("collections.saved-list-a");

    let aborted = false;
    const failing = fakeClient([], { failOn: "max(global_position)" });
    const failure = await runDiscoveryPickerDecodeCensus(options, {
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

    const unreadable = await runDiscoveryPickerDecodeCensus(options, {
      connect: async () => client,
      readDecoder: async () => {
        throw Object.assign(new Error("no such file /census/decoder"), { code: "ENOENT" });
      },
      startDecoder: () => fakeDecoder,
    });
    expect(unreadable).toMatchObject({ result: "failure", decoder: { sha256: null } });
    expect(JSON.stringify(unreadable)).not.toContain("/census/decoder");
  });

  it("feeds the shared decoder process the picker's framing", async () => {
    const node = (script) => (_path, _args, options) => spawn(process.execPath, ["-e", script], options);
    const echo = startDecoder(
      decoder,
      node(
        `let s="";process.stdin.on("data",c=>{s+=c});process.stdin.on("end",()=>process.stdout.write(JSON.stringify(s.trim().split("\\n").map(l=>JSON.parse(l.split("\\t")[0])))))`,
      ),
    );
    await echo.write(censusLine(row(1, "{}", LINE_REMOVED, "2147483648")));
    expect(JSON.parse(await echo.finish())).toEqual([
      { type: LINE_REMOVED, streamId: "collections.saved-list-a", streamVersion: "2147483648" },
    ]);
  });
});
