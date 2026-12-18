import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { startDecoder } from "./discovery-category-decode-census.mjs";
import {
  CHANNEL_ALLOCATION_EVENT_TYPES,
  CHANNEL_ALLOCATION_STREAM_PREFIX,
  INVENTORY_CHANNEL_ALLOCATION_DECODE_CENSUS_VERSION,
  WRITE_REFUSAL_SQL,
  buildInventoryChannelAllocationDecodeCensus,
  censusLine,
  parseDecoderReport,
  parseInventoryChannelAllocationDecodeCensusArgs,
  readInventoryFacts,
  runInventoryChannelAllocationDecodeCensus,
  validateInventoryChannelAllocationDecodeCensusOptions,
} from "./inventory-channel-allocation-decode-census.mjs";

const decoder = process.platform === "win32" ? "C:\\census\\decoder" : "/census/decoder";
const runnerDir = new URL(
  "../bounded-contexts/inventory/features/channel-allocations/read-model/channel-allocation-runner/",
  import.meta.url,
);
const SET = "inventory.channel-stock-allocation.set";
const row = (position, payload = '{"mode": "shared-pool"}') => ({
  global_position: String(position),
  event_type: SET,
  stream_id: "inventory.channel-stock-allocation-a",
  payload,
});

function fakeClient(pages, { failOn, metadataNotObject = "0", writeRefusals = "0" } = {}) {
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
      if (sql.includes("pg_input_is_valid")) return { rows: [{ events: writeRefusals }] };
      if (sql.startsWith("FETCH")) return { rows: pages[page++] ?? [] };
      return { rows: [] };
    },
    async end() {
      this.ended = true;
    },
  };
}

const report = (classes) => JSON.stringify({ events: classes.reduce((sum, c) => sum + c.events, 0), classes });

describe("inventory channel allocation decode census", () => {
  it("keeps its event type and stream prefix equal to the subscription and the native runner", () => {
    const contract = JSON.parse(
      readFileSync(new URL("../bounded-contexts/inventory/tests/worker-graph.contract.json", import.meta.url), "utf8"),
    );
    const runners = contract.runners.filter(
      (runner) => runner.projectionName === "inventory-channel-stock-allocation-projection",
    );
    expect(runners).toHaveLength(1);
    expect(runners[0].eventTypes).toEqual([...CHANNEL_ALLOCATION_EVENT_TYPES]);
    expect(runners[0].streamPrefixes).toEqual([CHANNEL_ALLOCATION_STREAM_PREFIX]);
    const lib = readFileSync(new URL("src/lib.rs", runnerDir), "utf8");
    expect(lib).toContain('pub const STREAM_PREFIXES: &[&str] = &["inventory."];');
    expect(lib).toContain("pub const EVENT_TYPES: [&str; 1] = [EVENT_TYPE];");
    const projection = readFileSync(new URL("../channel-allocation-projection/src/lib.rs", runnerDir), "utf8");
    expect(projection).toContain(`pub const EVENT_TYPE: &str = "${SET}";`);
  });

  it("parses and validates its options without echoing the database URL", () => {
    const urls = { DATABASE_URL_INVENTORY: "postgresql://u:p@h/inventory" };
    const options = parseInventoryChannelAllocationDecodeCensusArgs(
      ["--environment", "production", "--decoder", decoder, "--page-size", "2"],
      urls,
    );
    expect(options).toMatchObject({ environment: "production", decoder, pageSize: 2 });
    expect(validateInventoryChannelAllocationDecodeCensusOptions(options)).toEqual([]);
    const errors = validateInventoryChannelAllocationDecodeCensusOptions(
      parseInventoryChannelAllocationDecodeCensusArgs(
        ["--environment", "dev", "--decoder", "relative", "--page-size", "0"],
        { DATABASE_URL_CATALOG: "postgresql://u:p@h/db" },
      ),
    );
    expect(errors).toEqual([
      "--environment must be staging or production.",
      "--decoder must be the absolute path of the built census decoder.",
      "--page-size must be an integer from 1 to 5000.",
      "DATABASE_URL_INVENTORY is required.",
    ]);
    expect(errors.join()).not.toContain("postgresql://");
  });

  it("frames each subscribed fact as a header and its untouched jsonb text", () => {
    expect(censusLine(row(1, '{"partitions": [{"q": 12345678901234567890}], "y": 2.0}'))).toBe(
      '{"type":"inventory.channel-stock-allocation.set","streamId":"inventory.channel-stock-allocation-a"}\t{"partitions": [{"q": 12345678901234567890}], "y": 2.0}\n',
    );
    expect(() => censusLine(row(1, '{"a":\n1}'))).toThrow("census row invalid");
    expect(() => censusLine(row(1, '{"a":\r1}'))).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), payload: null })).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), stream_id: null })).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), stream_id: "catalog.item-a" })).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), event_type: "inventory.other" })).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), global_position: "1.0" })).toThrow("census row invalid");
    expect(() => censusLine({ ...row(1), global_position: undefined })).toThrow("census row invalid");
  });

  it("reads the subscribed facts through one ordered cursor in a read-only snapshot and always rolls back", async () => {
    const client = fakeClient([[row(5), row(7)], [row(9)]]);
    const lines = [];
    const read = await readInventoryFacts(client, { pageSize: 2, write: async (line) => lines.push(line) });
    expect(read).toEqual({ head: "900", events: 3, lastPosition: "9", metadataNotObject: 0, writeRefusals: 0 });
    expect(lines).toHaveLength(3);
    const sql = client.queries.map((query) => query.sql);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(sql[1]).toBe("SET LOCAL statement_timeout = '300s'");
    const cursor = sql.find((text) => text.startsWith("DECLARE channel_allocation_census NO SCROLL CURSOR FOR"));
    const metadata = sql.find((text) => text.includes("jsonb_typeof(metadata) NOT IN ('object', 'null')"));
    const refusals = sql.find((text) => text === WRITE_REFUSAL_SQL);
    // An array member is the decoder's native stall (a divergence), never counted as agreement here.
    expect(WRITE_REFUSAL_SQL).not.toContain("'array'");
    expect(WRITE_REFUSAL_SQL).toContain("pg_input_is_valid(payload ->> 'setAt', 'timestamptz')");
    expect(sql.indexOf(refusals)).toBeLessThan(sql.indexOf(cursor));
    for (const text of [cursor, metadata, refusals]) {
      expect(text).toContain(`event_type IN ('${SET}')`);
      expect(text).toContain("stream_context_name = 'inventory' AND stream_id LIKE 'inventory.%'");
    }
    expect(cursor).toMatch(/\nORDER BY event_store_events\.global_position$/u);
    expect(sql.indexOf(metadata)).toBeLessThan(sql.indexOf(cursor));
    expect(sql.filter((text) => text.startsWith("FETCH"))).toEqual([
      "FETCH FORWARD 2 FROM channel_allocation_census",
      "FETCH FORWARD 2 FROM channel_allocation_census",
    ]);
    expect(sql.at(-1)).toBe("ROLLBACK");
    expect(sql.every((text) => !/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u.test(text))).toBe(true);

    const failing = fakeClient([], { failOn: "FETCH" });
    await expect(readInventoryFacts(failing, { pageSize: 2, write: async () => {} })).rejects.toThrow("boom");
    expect(failing.queries.at(-1).sql).toBe("ROLLBACK");
    const garbled = fakeClient([], { metadataNotObject: "x" });
    await expect(readInventoryFacts(garbled, { pageSize: 2, write: async () => {} })).rejects.toThrow(
      "census count invalid",
    );
    expect(garbled.queries.at(-1).sql).toBe("ROLLBACK");
    const badSetAt = fakeClient([], { writeRefusals: "-1" });
    await expect(readInventoryFacts(badSetAt, { pageSize: 2, write: async () => {} })).rejects.toThrow(
      "census count invalid",
    );
  });

  it("accepts only a bounded decoder report", () => {
    const accepted = { eventType: SET, outcome: "accepted", events: 2 };
    const zoneless = { eventType: SET, outcome: "zone-dependent:set-at", events: 1, streams: 1 };
    const stall = { eventType: SET, outcome: "stalls:array-bind-accountId", events: 1, streams: 1 };
    const valid = { events: 4, classes: [accepted, zoneless, stall] };
    expect(parseDecoderReport(JSON.stringify(valid), 4)).toEqual({ classes: [accepted, zoneless, stall] });
    for (const outcome of ["native-stalls:unreadable-payload", "incumbent-stalls:payload-not-object"]) {
      const entry = { eventType: SET, outcome, events: 2, streams: 2 };
      expect(parseDecoderReport(report([accepted, entry]), 4).classes).toEqual([accepted, entry]);
    }
    const variants = [
      "not json",
      JSON.stringify({ ...valid, extra: 1 }),
      JSON.stringify({ ...valid, refusedStreams: 0 }),
      JSON.stringify({ ...valid, events: 5 }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 4, value: "leak" }] }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 4, streams: 1 }] }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, eventType: "inventory.other", events: 4 }] }),
      JSON.stringify({ ...valid, classes: [accepted, zoneless, { ...stall, outcome: "stalls:Leaked Value" }] }),
      JSON.stringify({ ...valid, classes: [accepted, zoneless, { ...stall, outcome: "refused:wrong-stream" }] }),
      JSON.stringify({ ...valid, classes: [accepted, zoneless, { ...stall, outcome: "native-stalls:other" }] }),
      JSON.stringify({ ...valid, classes: [accepted, zoneless, { ...stall, outcome: "zone-dependent:other" }] }),
      JSON.stringify({ ...valid, classes: [accepted, zoneless, { ...stall, streams: 2 }] }),
      JSON.stringify({ ...valid, classes: [accepted, zoneless, { ...stall, streams: undefined }] }),
      JSON.stringify({ ...valid, classes: [accepted, { ...zoneless, events: 0, streams: 0 }, stall] }),
      JSON.stringify({ ...valid, classes: [accepted, accepted] }),
    ];
    for (const text of variants)
      expect(() => parseDecoderReport(text, 4), text).toThrow("census decoder report invalid");
  });

  it("reports clean, time-zone-dependent, incumbent-also-refuses, divergent and failure results", () => {
    const base = { environment: "staging", checkedAt: "2026-12-18T00:00:00.000Z", decoderSha256: "ab" };
    const read = { head: "10", events: 4, lastPosition: "9", metadataNotObject: 0, writeRefusals: 0 };
    const build = (text, { metadataNotObject = 0, writeRefusals = 0 } = {}) =>
      buildInventoryChannelAllocationDecodeCensus({
        ...base,
        read: { ...read, metadataNotObject, writeRefusals },
        report: parseDecoderReport(text, 4),
      });
    const accepted = (events) => ({ eventType: SET, outcome: "accepted", events });
    expect(build(report([accepted(4)]))).toMatchObject({
      schemaVersion: INVENTORY_CHANNEL_ALLOCATION_DECODE_CENSUS_VERSION,
      mode: "read-only-repeatable-read",
      source: { context: "inventory", relation: "event_store_events", streamPrefixes: ["inventory."] },
      summary: { events: 4, accepted: 4, zoneDependent: 0, stalls: 0, nativeStalls: 0, incumbentStalls: 0 },
      result: "clean",
    });
    const zoneless = { eventType: SET, outcome: "zone-dependent:set-at", events: 1, streams: 1 };
    expect(build(report([accepted(3), zoneless]))).toMatchObject({
      summary: { accepted: 3, zoneDependent: 1 },
      result: "time-zone-dependent",
    });
    expect(build(report([accepted(3), zoneless]), { writeRefusals: 1 })).toMatchObject({
      summary: { writeRefusals: 1, zoneDependent: 1 },
      result: "incumbent-also-refuses",
    });
    const stall = { eventType: SET, outcome: "stalls:array-bind-mode", events: 1, streams: 1 };
    expect(build(report([accepted(4)]), { writeRefusals: 1, metadataNotObject: 1 }).result).toBe("divergent");
    expect(build(report([accepted(2), zoneless, stall]))).toMatchObject({
      summary: { accepted: 2, zoneDependent: 1, stalls: 1 },
      result: "divergent",
    });
    for (const outcome of ["native-stalls:unreadable-payload", "incumbent-stalls:payload-not-object"]) {
      expect(build(report([accepted(3), { eventType: SET, outcome, events: 1, streams: 1 }])).result).toBe("divergent");
    }
    expect(build(report([accepted(4)]), { metadataNotObject: 2 })).toMatchObject({
      summary: { metadataNotObject: 2 },
      result: "divergent",
    });
    const failed = buildInventoryChannelAllocationDecodeCensus({
      ...base,
      error: { classification: "postgres-query-failed" },
    });
    expect(failed).toMatchObject({ result: "failure", error: { classification: "postgres-query-failed" } });
  });

  it("runs the census end to end and fails closed with a support-safe error", async () => {
    const lines = [];
    const fakeDecoder = {
      write: async (line) => lines.push(line),
      finish: async () => report([{ eventType: SET, outcome: "accepted", events: 1 }]),
      abort: () => {},
    };
    const options = {
      environment: "staging",
      checkedAt: "2026-12-18T00:00:00.000Z",
      decoder,
      pageSize: 10,
      inventoryUrl: "inventory-url",
    };
    const inventory = fakeClient([[row(3)]]);
    const connected = [];
    const record = await runInventoryChannelAllocationDecodeCensus(options, {
      connect: async (url) => {
        connected.push(url);
        return inventory;
      },
      readDecoder: async () => Buffer.from("binary"),
      startDecoder: () => fakeDecoder,
    });
    expect(connected).toEqual(["inventory-url"]);
    expect(record).toMatchObject({ result: "clean", summary: { events: 1 }, source: { lastScannedPosition: "3" } });
    expect(record.decoder.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(inventory.ended).toBe(true);
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(record)).not.toContain("channel-stock-allocation-a");

    let aborted = false;
    const failing = fakeClient([], { failOn: "max(global_position)" });
    const failure = await runInventoryChannelAllocationDecodeCensus(options, {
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

    const unreadable = await runInventoryChannelAllocationDecodeCensus(options, {
      connect: async () => inventory,
      readDecoder: async () => {
        throw Object.assign(new Error("no such file /census/decoder"), { code: "ENOENT" });
      },
      startDecoder: () => fakeDecoder,
    });
    expect(unreadable).toMatchObject({ result: "failure", decoder: { sha256: null } });
    expect(JSON.stringify(unreadable)).not.toContain("/census/decoder");
  });

  it("feeds the shared decoder process the allocation framing", async () => {
    const node = (script) => (_path, _args, options) => spawn(process.execPath, ["-e", script], options);
    const echo = startDecoder(
      decoder,
      node(
        `let s="";process.stdin.on("data",c=>{s+=c});process.stdin.on("end",()=>process.stdout.write(JSON.stringify(s.trim().split("\\n").map(l=>JSON.parse(l.split("\\t")[0])))))`,
      ),
    );
    await echo.write(censusLine(row(1, "{}")));
    expect(JSON.parse(await echo.finish())).toEqual([{ type: SET, streamId: "inventory.channel-stock-allocation-a" }]);
  });
});
