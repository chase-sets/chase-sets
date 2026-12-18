import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CATEGORY_EVENT_TYPES,
  DISCOVERY_CATEGORY_DECODE_CENSUS_VERSION,
  buildDiscoveryCategoryDecodeCensus,
  censusLine,
  incumbentOutcome,
  parseDecoderReport,
  parseDiscoveryCategoryDecodeCensusArgs,
  readCatalogEvents,
  runDiscoveryCategoryDecodeCensus,
  startDecoder,
  validateDiscoveryCategoryDecodeCensusOptions,
} from "./discovery-category-decode-census.mjs";

const decoder = process.platform === "win32" ? "C:\\census\\decoder" : "/census/decoder";
const readModel = new URL("../bounded-contexts/discovery/features/categories/read-model/", import.meta.url);
const row = (position, payload = '{"categoryId": "a", "displayOrder": 3.0}', type = CATEGORY_EVENT_TYPES[0]) => ({
  global_position: String(position),
  event_type: type,
  stream_id: "catalog.category-a",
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

const report = (classes, refusedStreams = 0) =>
  JSON.stringify({ events: classes.reduce((sum, c) => sum + c.events, 0), refusedStreams, classes });

describe("discovery category decode census", () => {
  it("keeps its event types equal to the projection's subscription and the native runner", () => {
    const context = JSON.parse(
      readFileSync(new URL("../bounded-contexts/discovery/context.json", import.meta.url), "utf8"),
    );
    const subscriptions = [];
    JSON.stringify(context, (_key, value) => {
      if (value?.subscriptionName === "discovery.catalog-category-projection") subscriptions.push(value);
      return value;
    });
    expect(subscriptions).toHaveLength(1);
    expect([...subscriptions[0].eventTypes].sort()).toEqual([...CATEGORY_EVENT_TYPES].sort());
    const rustTypes = (path) => {
      const source = readFileSync(new URL(path, readModel), "utf8");
      const list = /EVENT_TYPES: \[&str; 11\] = \[([^\]]+)\]/u.exec(source)?.[1] ?? "";
      return [...list.matchAll(/"([^"]+)"/gu)].map((match) => match[1]).sort();
    };
    expect(rustTypes("category-projection-runner/src/lib.rs")).toEqual([...CATEGORY_EVENT_TYPES].sort());
    expect(rustTypes("category-projection-backend/examples/category_decode_census.rs")).toEqual(
      [...CATEGORY_EVENT_TYPES].sort(),
    );
  });

  it("parses and validates its options without echoing the database URL", () => {
    const options = parseDiscoveryCategoryDecodeCensusArgs(
      ["--environment", "production", "--decoder", decoder, "--page-size", "2"],
      { DATABASE_URL_CATALOG: "postgresql://u:p@h/db" },
    );
    expect(options).toMatchObject({ environment: "production", decoder, pageSize: 2 });
    expect(validateDiscoveryCategoryDecodeCensusOptions(options)).toEqual([]);
    const errors = validateDiscoveryCategoryDecodeCensusOptions(
      parseDiscoveryCategoryDecodeCensusArgs(["--environment", "dev", "--decoder", "relative", "--page-size", "0"], {}),
    );
    expect(errors).toEqual([
      "--environment must be staging or production.",
      "--decoder must be the absolute path of the built census decoder.",
      "--page-size must be an integer from 1 to 5000.",
      "DATABASE_URL_CATALOG is required.",
    ]);
    expect(errors.join()).not.toContain("postgresql://");
  });

  it("frames each stored event as a header and its untouched jsonb text", () => {
    expect(censusLine(row(1, '{"displayOrder": 2147483648.0, "x": 12345678901234567890}'))).toBe(
      '{"type":"catalog.category.created","streamId":"catalog.category-a"}\t{"displayOrder": 2147483648.0, "x": 12345678901234567890}\n',
    );
    expect(() => censusLine(row(1, '{"a":\n1}'))).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), payload: null })).toThrow("census row invalid");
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
    const cursor = sql.find((text) => text.startsWith("DECLARE category_census NO SCROLL CURSOR FOR"));
    for (const type of CATEGORY_EVENT_TYPES) expect(cursor).toContain(`'${type}'`);
    expect(cursor).toMatch(/\nORDER BY event_store_events\.global_position$/u);
    expect(sql.filter((text) => text.startsWith("FETCH"))).toEqual([
      "FETCH FORWARD 2 FROM category_census",
      "FETCH FORWARD 2 FROM category_census",
    ]);
    expect(sql.at(-1)).toBe("ROLLBACK");
    expect(sql.every((text) => !/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u.test(text))).toBe(true);

    const failing = fakeClient([], { failOn: "FETCH" });
    await expect(readCatalogEvents(failing, { pageSize: 2, write: async () => {} })).rejects.toThrow("boom");
    expect(failing.queries.at(-1).sql).toBe("ROLLBACK");
  });

  it("names what the incumbent does with each characterized refusal", () => {
    const created = CATEGORY_EVENT_TYPES[0];
    expect(incumbentOutcome(created, "refused:displayOrder:integer-text")).toBe("ts-applies");
    for (const shape of ["integer-text-out-of-int32", "text", "blank-text", "fraction", "null", "absent"]) {
      expect(incumbentOutcome(CATEGORY_EVENT_TYPES[1], `refused:displayOrder:${shape}`), shape).toBe("ts-poisons");
    }
    expect(incumbentOutcome(created, "refused:displayOrder:boolean")).toBe("unknown");
    expect(incumbentOutcome(created, "refused:key:int32")).toBe("ts-applies");
    expect(incumbentOutcome(created, "refused:key:absent")).toBe("ts-poisons");
    expect(incumbentOutcome(created, "refused:parentCategoryId:int32")).toBe("ts-applies");
    expect(incumbentOutcome("catalog.catalog-item.created", "refused:itemId:int32")).toBe("ts-applies");
    expect(incumbentOutcome("catalog.catalog-item.created", "refused:itemId:null")).toBe("ts-poisons");
    for (const shape of ["int32", "null", "absent"]) {
      expect(incumbentOutcome("catalog.catalog-item.category-removed", `refused:categoryId:${shape}`)).toBe(
        "ts-applies",
      );
      expect(incumbentOutcome("catalog.catalog-item.category-assigned", `refused:categoryId:${shape}`)).toBe(
        "ts-applies",
      );
    }
    expect(incumbentOutcome(created, "refused:categoryId:absent")).toBe("unknown");
    for (const outcome of ["refused:invalid-locale", "refused:wrong-stream", "refused:unreadable-payload"]) {
      expect(incumbentOutcome(created, outcome), outcome).toBe("unknown");
    }
  });

  it("admits only a bounded, internally consistent decoder report", () => {
    const accepted = { eventType: CATEGORY_EVENT_TYPES[0], outcome: "accepted", events: 2 };
    const refusedClass = {
      eventType: CATEGORY_EVENT_TYPES[0],
      outcome: "refused:displayOrder:integer-text",
      events: 1,
      streams: 1,
    };
    const deferred = { eventType: CATEGORY_EVENT_TYPES[2], outcome: "deferred", events: 1, streams: 1 };
    const valid = { events: 4, refusedStreams: 1, classes: [accepted, refusedClass, deferred] };
    expect(parseDecoderReport(JSON.stringify(valid), 4)).toEqual({
      refusedStreams: 1,
      classes: [accepted, { ...refusedClass, incumbent: "ts-applies" }, deferred],
    });
    // An unreadable payload in an already-quarantined stream refuses a second event there.
    const unreadable = {
      eventType: CATEGORY_EVENT_TYPES[2],
      outcome: "refused:unreadable-payload",
      events: 1,
      streams: 1,
    };
    const sameStream = {
      events: 4,
      refusedStreams: 1,
      classes: [{ ...accepted, events: 2 }, refusedClass, unreadable],
    };
    expect(parseDecoderReport(JSON.stringify(sameStream), 4).refusedStreams).toBe(1);
    expect(() => parseDecoderReport(JSON.stringify({ ...sameStream, refusedStreams: 3 }), 4)).toThrow(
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
        classes: [{ ...accepted, eventType: "catalog.other", events: 4 }],
        refusedStreams: 0,
      }),
      JSON.stringify({
        ...valid,
        classes: [accepted, deferred, { ...refusedClass, outcome: "refused:x:Leaked Value" }],
      }),
      JSON.stringify({ ...valid, classes: [accepted, deferred, { ...refusedClass, streams: 2 }] }),
      JSON.stringify({ ...valid, classes: [accepted, deferred, { ...refusedClass, streams: undefined }] }),
      JSON.stringify({ ...valid, classes: [accepted, accepted], refusedStreams: 0 }),
    ];
    for (const text of variants)
      expect(() => parseDecoderReport(text, 4), text).toThrow("census decoder report invalid");
  });

  it("reports clean, incumbent-also-refuses, divergent and failure results", () => {
    const base = { environment: "staging", checkedAt: "2026-12-13T00:00:00.000Z", decoderSha256: "ab" };
    const read = { head: "10", events: 4, lastPosition: "9" };
    const build = (text, events = 4) =>
      buildDiscoveryCategoryDecodeCensus({
        ...base,
        read: { ...read, events },
        report: parseDecoderReport(text, events),
      });
    const accepted = (events) => ({ eventType: CATEGORY_EVENT_TYPES[0], outcome: "accepted", events });
    expect(build(report([accepted(4)]))).toMatchObject({
      schemaVersion: DISCOVERY_CATEGORY_DECODE_CENSUS_VERSION,
      mode: "read-only-repeatable-read",
      summary: { events: 4, accepted: 4, refused: 0, deferred: 0, refusedStreams: 0 },
      result: "clean",
    });
    const poisoned = { eventType: CATEGORY_EVENT_TYPES[5], outcome: "refused:itemId:null", events: 1, streams: 1 };
    const deferred = { eventType: CATEGORY_EVENT_TYPES[8], outcome: "deferred", events: 1, streams: 1 };
    expect(build(report([accepted(2), poisoned, deferred], 1))).toMatchObject({
      summary: { accepted: 2, refused: 1, deferred: 1, refusedStreams: 1, refusedWhereIncumbentAppliesOrUnknown: 0 },
      result: "incumbent-also-refuses",
    });
    const applied = { eventType: CATEGORY_EVENT_TYPES[7], outcome: "refused:categoryId:absent", events: 1, streams: 1 };
    expect(build(report([accepted(2), poisoned, applied], 2))).toMatchObject({
      summary: { refused: 2, refusedWhereIncumbentAppliesOrUnknown: 1 },
      result: "divergent",
    });
    const failed = buildDiscoveryCategoryDecodeCensus({ ...base, error: { classification: "postgres-query-failed" } });
    expect(failed).toMatchObject({ result: "failure", error: { classification: "postgres-query-failed" } });
  });

  it("runs the census end to end and fails closed with a support-safe error", async () => {
    const lines = [];
    const fakeDecoder = {
      write: async (line) => lines.push(line),
      finish: async () => report([{ eventType: CATEGORY_EVENT_TYPES[0], outcome: "accepted", events: 1 }]),
      abort: () => {},
    };
    const options = { environment: "staging", checkedAt: "2026-12-13T00:00:00.000Z", decoder, pageSize: 10 };
    const client = fakeClient([[row(3)]]);
    const record = await runDiscoveryCategoryDecodeCensus(options, {
      connect: async () => client,
      readDecoder: async () => Buffer.from("binary"),
      startDecoder: () => fakeDecoder,
    });
    expect(record).toMatchObject({ result: "clean", summary: { events: 1 }, source: { lastScannedPosition: "3" } });
    expect(record.decoder.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(client.ended).toBe(true);
    expect(JSON.stringify(record)).not.toContain("catalog.category-a");

    let aborted = false;
    const failing = fakeClient([], { failOn: "max(global_position)" });
    const failure = await runDiscoveryCategoryDecodeCensus(options, {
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

    const unreadable = await runDiscoveryCategoryDecodeCensus(options, {
      connect: async () => client,
      readDecoder: async () => {
        throw Object.assign(new Error("no such file /census/decoder"), { code: "ENOENT" });
      },
      startDecoder: () => fakeDecoder,
    });
    expect(unreadable).toMatchObject({ result: "failure", decoder: { sha256: null } });
    expect(JSON.stringify(unreadable)).not.toContain("/census/decoder");
  });

  it("streams lines to a decoder process with an empty environment and refuses one that fails", async () => {
    const node = (script) => (_path, _args, options) => spawn(process.execPath, ["-e", script], options);
    // The OS may add its defaults to an empty block; nothing of the parent's may pass.
    process.env.CENSUS_TEST_SENTINEL = "parent-only";
    process.env.DATABASE_URL_CATALOG = "postgresql://u:p@h/db";
    let counting;
    try {
      counting = startDecoder(
        decoder,
        node(
          `let n=0;process.stdin.on("data",c=>{n+=String(c).split("\\n").length-1});process.stdin.on("end",()=>process.stdout.write(JSON.stringify({events:n,leaked:["CENSUS_TEST_SENTINEL","DATABASE_URL_CATALOG"].filter(k=>k in process.env)})))`,
        ),
      );
    } finally {
      delete process.env.CENSUS_TEST_SENTINEL;
      delete process.env.DATABASE_URL_CATALOG;
    }
    for (let i = 0; i < 2000; i++) await counting.write(censusLine(row(i, `{"pad":"${"x".repeat(200)}"}`)));
    expect(JSON.parse(await counting.finish())).toEqual({ events: 2000, leaked: [] });

    const exiting = startDecoder(decoder, node("process.exit(3)"));
    await expect(
      (async () => {
        for (let i = 0; i < 5000; i++) await exiting.write(censusLine(row(i, `{"pad":"${"x".repeat(200)}"}`)));
        await exiting.finish();
      })(),
    ).rejects.toThrow("census decoder failed");
  });
});
