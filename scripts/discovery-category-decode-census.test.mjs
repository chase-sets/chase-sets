import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  CATEGORY_EVENT_TYPES,
  DISCOVERY_CATEGORY_DECODE_CENSUS_VERSION,
  buildDiscoveryCategoryDecodeCensus,
  censusLine,
  parseDecoderReport,
  parseDiscoveryCategoryDecodeCensusArgs,
  readCatalogEvents,
  runDiscoveryCategoryDecodeCensus,
  startDecoder,
  validateDiscoveryCategoryDecodeCensusOptions,
} from "./discovery-category-decode-census.mjs";

const decoder = process.platform === "win32" ? "C:\\census\\decoder" : "/census/decoder";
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
      if (sql.includes("FROM event_store_events")) return { rows: pages[page++] ?? [] };
      return { rows: [] };
    },
    async end() {
      this.ended = true;
    },
  };
}

describe("discovery category decode census", () => {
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

  it("frames each stored event with its jsonb text untouched", () => {
    expect(censusLine(row(1, '{"displayOrder": 2147483648.0, "x": 12345678901234567890}'))).toBe(
      '{"type":"catalog.category.created","streamId":"catalog.category-a","data":{"displayOrder": 2147483648.0, "x": 12345678901234567890}}\n',
    );
    expect(() => censusLine(row(1, '{"a":\n1}'))).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), payload: null })).toThrow("census row invalid");
  });

  it("pages through the consumed event types in one read-only snapshot and always rolls back", async () => {
    const client = fakeClient([[row(5), row(7)], [row(9)]]);
    const lines = [];
    const read = await readCatalogEvents(client, { pageSize: 2, write: async (line) => lines.push(line) });
    expect(read).toEqual({ head: "900", events: 3, lastPosition: "9" });
    expect(lines).toHaveLength(3);
    const sql = client.queries.map((query) => query.sql.split("\n")[0]);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(sql[1]).toBe("SET LOCAL statement_timeout = '120s'");
    expect(sql.at(-1)).toBe("ROLLBACK");
    expect(
      client.queries.filter((query) => query.sql.startsWith("SELECT global_position")).map((q) => q.params),
    ).toEqual([
      [CATEGORY_EVENT_TYPES, "0", 2],
      [CATEGORY_EVENT_TYPES, "7", 2],
    ]);
    expect(client.queries.every((query) => !/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u.test(query.sql))).toBe(true);

    const failing = fakeClient([], { failOn: "FROM event_store_events\nWHERE" });
    await expect(readCatalogEvents(failing, { pageSize: 2, write: async () => {} })).rejects.toThrow("boom");
    expect(failing.queries.at(-1).sql).toBe("ROLLBACK");
  });

  it("admits only a bounded, internally consistent decoder report", () => {
    const valid = {
      events: 3,
      classes: [
        { eventType: CATEGORY_EVENT_TYPES[0], outcome: "accepted", events: 2 },
        { eventType: CATEGORY_EVENT_TYPES[0], outcome: "refused:displayOrder:integer-text", events: 1, streams: 1 },
      ],
    };
    expect(parseDecoderReport(JSON.stringify(valid), 3)).toEqual(valid.classes);
    const variants = [
      "not json",
      JSON.stringify({ ...valid, extra: 1 }),
      JSON.stringify(valid).replace('"events":3', '"events":4'),
      JSON.stringify({ ...valid, classes: [{ ...valid.classes[0], events: 3, value: "leak" }] }),
      JSON.stringify({ ...valid, classes: [{ ...valid.classes[0], eventType: "catalog.other", events: 3 }] }),
      JSON.stringify({
        ...valid,
        classes: [valid.classes[0], { ...valid.classes[1], outcome: "refused:x:Leaked Value" }],
      }),
      JSON.stringify({ ...valid, classes: [valid.classes[0], { ...valid.classes[1], streams: 2 }] }),
      JSON.stringify({ ...valid, classes: [valid.classes[0], { ...valid.classes[1], streams: undefined }] }),
      JSON.stringify({
        ...valid,
        classes: [
          { ...valid.classes[0], events: 1 },
          { ...valid.classes[0], events: 2 },
        ],
      }),
      JSON.stringify({ ...valid, classes: [{ ...valid.classes[0], events: 2 }] }),
    ];
    for (const text of variants)
      expect(() => parseDecoderReport(text, 3), text).toThrow("census decoder report invalid");
  });

  it("reports clean, refusals-found and failure results", () => {
    const base = { environment: "staging", checkedAt: "2026-12-13T00:00:00.000Z", decoderSha256: "ab" };
    const read = { head: "10", events: 2, lastPosition: "9" };
    const clean = buildDiscoveryCategoryDecodeCensus({
      ...base,
      read,
      classes: [{ eventType: CATEGORY_EVENT_TYPES[0], outcome: "accepted", events: 2 }],
    });
    expect(clean).toMatchObject({
      schemaVersion: DISCOVERY_CATEGORY_DECODE_CENSUS_VERSION,
      mode: "read-only-repeatable-read",
      summary: { events: 2, accepted: 2, refused: 0, refusedClassCount: 0 },
      result: "clean",
    });
    const refused = buildDiscoveryCategoryDecodeCensus({
      ...base,
      read,
      classes: [
        { eventType: CATEGORY_EVENT_TYPES[0], outcome: "accepted", events: 1 },
        { eventType: CATEGORY_EVENT_TYPES[7], outcome: "refused:categoryId:absent", events: 1, streams: 1 },
      ],
    });
    expect(refused).toMatchObject({
      summary: { accepted: 1, refused: 1, refusedClassCount: 1 },
      result: "refusals-found",
    });
    const failed = buildDiscoveryCategoryDecodeCensus({ ...base, error: { classification: "postgres-query-failed" } });
    expect(failed).toMatchObject({ result: "failure", error: { classification: "postgres-query-failed" } });
  });

  it("runs the census end to end and fails closed with a support-safe error", async () => {
    const lines = [];
    const fakeDecoder = {
      write: async (line) => lines.push(line),
      finish: async () =>
        JSON.stringify({
          events: 1,
          classes: [{ eventType: CATEGORY_EVENT_TYPES[0], outcome: "accepted", events: 1 }],
        }),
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
