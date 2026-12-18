import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DISCOVERY_MARKET_DECODE_CENSUS_VERSION,
  MARKET_MEMBERS,
  buildDiscoveryMarketDecodeCensus,
  marketCensusLine,
  memberCursorSql,
  parseDecoderReport,
  parseDiscoveryMarketDecodeCensusArgs,
  readMemberFacts,
  runDiscoveryMarketDecodeCensus,
  validateDiscoveryMarketDecodeCensusOptions,
} from "./discovery-market-decode-census.mjs";

const decoder = process.platform === "win32" ? "C:\\census\\decoder" : "/census/decoder";
const [IDENTITY, CATALOG, , , MARKETPLACE] = MARKET_MEMBERS;
const CREATED = IDENTITY.eventTypes[0];
const LISTING = MARKETPLACE.eventTypes[0];
const STREAM = "identity.account-secret-a";
const row = (position, payload = '{"accountId": "a"}', version = "1", type = CREATED) => ({
  global_position: String(position),
  event_type: type,
  stream_id: STREAM,
  stream_version: version,
  payload,
});
const urls = Object.fromEntries(MARKET_MEMBERS.map(({ context }) => [context, `${context}-url`]));
const env = Object.fromEntries(
  MARKET_MEMBERS.map(({ context }) => [`DATABASE_URL_${context.toUpperCase()}`, `postgresql://u:p@h/${context}`]),
);

function fakeClient(pages, { failOn, metadataNotObject = "0" } = {}) {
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
      if (sql.startsWith("FETCH")) return { rows: pages[page++] ?? [] };
      return { rows: [] };
    },
    async end() {
      this.ended = true;
    },
  };
}

const report = (classes) => JSON.stringify({ events: classes.reduce((sum, c) => sum + c.events, 0), classes });
const read = (events, extra = {}) => ({ head: "10", events, lastPosition: "9", metadataNotObject: 0, ...extra });

describe("discovery market decode census", () => {
  it("keeps its members and event types equal to the worker graph and the native runner", () => {
    const contract = JSON.parse(
      readFileSync(new URL("../bounded-contexts/discovery/tests/worker-graph.contract.json", import.meta.url), "utf8"),
    );
    const runners = [];
    JSON.stringify(contract, (_key, value) => {
      if (value?.projectionName === "discovery-market-projection") runners.push(value);
      return value;
    });
    expect(runners.length).toBeGreaterThan(0);
    const byContext = Object.fromEntries(MARKET_MEMBERS.map((member) => [member.context, member.eventTypes]));
    for (const runner of runners) {
      expect(runner.eventTypes).toEqual(byContext[runner.sourceContextName]);
      // No member narrows its page by stream prefix (the contract writes an
      // absent value as this marker).
      expect(runner.streamPrefixes).toBe("<undefined>");
    }
    expect(new Set(runners.map((runner) => runner.sourceContextName))).toEqual(new Set(Object.keys(byContext)));
    // The decoder reads the members in the group's order.
    const ordered = [...runners].sort((a, b) => a.order - b.order).map((runner) => runner.sourceContextName);
    expect([...new Set(ordered)]).toEqual(MARKET_MEMBERS.map(({ context }) => context));
    const lib = readFileSync(
      new URL(
        "../bounded-contexts/discovery/support/market-support/market-projection-runner/src/lib.rs",
        import.meta.url,
      ),
      "utf8",
    );
    for (const { context, eventTypes } of MARKET_MEMBERS) {
      const name = context.toUpperCase();
      const list = eventTypes.map((type) => `    "${type}",\n`).join("");
      const inline = `pub const ${name}_EVENT_TYPES: [&str; ${eventTypes.length}] = [\n${list}];`;
      const single = `pub const ${name}_EVENT_TYPES: [&str; ${eventTypes.length}] = [${eventTypes.map((t) => `"${t}"`).join(", ")}];`;
      expect(lib.includes(inline) || lib.includes(single), context).toBe(true);
    }
    // The group's member order (src/lib.rs).
    const orders = MARKET_MEMBERS.map(({ context }) =>
      Number(new RegExp(`pub const ${context.toUpperCase()}_ORDER: u32 = (\\d+);`, "u").exec(lib)?.[1]),
    );
    expect(orders).toEqual([...orders].sort((a, b) => a - b));
    expect(orders.every(Number.isInteger)).toBe(true);
  });

  it("parses and validates its options without echoing the database URLs", () => {
    const options = parseDiscoveryMarketDecodeCensusArgs(
      ["--environment", "production", "--decoder", decoder, "--page-size", "2"],
      env,
    );
    expect(options).toMatchObject({ environment: "production", decoder, pageSize: 2 });
    expect(validateDiscoveryMarketDecodeCensusOptions(options)).toEqual([]);
    const errors = validateDiscoveryMarketDecodeCensusOptions(
      parseDiscoveryMarketDecodeCensusArgs(["--environment", "dev", "--decoder", "relative", "--page-size", "0"], {
        DATABASE_URL_IDENTITY: "postgresql://u:p@h/i",
      }),
    );
    expect(errors).toEqual([
      "--environment must be staging or production.",
      "--decoder must be the absolute path of the built census decoder.",
      "--page-size must be an integer from 1 to 5000.",
      "DATABASE_URL_CATALOG is required.",
      "DATABASE_URL_INVENTORY is required.",
      "DATABASE_URL_CHECKOUT is required.",
      "DATABASE_URL_MARKETPLACE is required.",
      "DATABASE_URL_ORDERING is required.",
    ]);
    expect(errors.join()).not.toContain("postgresql://");
  });

  it("reads each member through one ordered cursor in a read-only snapshot and always rolls back", async () => {
    const client = fakeClient([[row(5), row(7, "{}", "2")], [row(9)]], { metadataNotObject: "1" });
    const lines = [];
    const member = { eventTypes: IDENTITY.eventTypes, pageSize: 2, write: async (line) => lines.push(line) };
    const result = await readMemberFacts(client, member);
    expect(result).toEqual({ head: "900", events: 3, lastPosition: "9", metadataNotObject: 1 });
    expect(lines[0]).toBe(`${JSON.stringify({ type: CREATED, streamId: STREAM, version: 1 })}\t{"accountId": "a"}\n`);
    expect(lines[1]).toBe(`${JSON.stringify({ type: CREATED, streamId: STREAM, version: 2 })}\t{}\n`);
    const sql = client.queries.map((query) => query.sql);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(sql[1]).toBe("SET LOCAL statement_timeout = '300s'");
    expect(sql).toContain(memberCursorSql(IDENTITY.eventTypes));
    expect(sql.filter((text) => text.startsWith("FETCH"))).toEqual([
      "FETCH FORWARD 2 FROM discovery_market_census",
      "FETCH FORWARD 2 FROM discovery_market_census",
    ]);
    expect(sql.at(-1)).toBe("ROLLBACK");
    expect(sql.every((text) => !/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u.test(text))).toBe(true);

    for (const [pages, message] of [
      [[[row(10), row(9)]], "census row out of order"],
      [[[row(3, "{}", "0")]], "census row invalid"],
      [[[row(3, "{}", 2)]], "census row invalid"],
      [[[row(3, "{}", "9007199254740993")]], "census row invalid"],
      [[[row(3, "{}", "1", LISTING)]], "census row invalid"],
      [[[row(3, "{\n}")]], "census row invalid"],
    ]) {
      const bad = fakeClient(pages);
      await expect(readMemberFacts(bad, { ...member, write: async () => {} })).rejects.toThrow(message);
      expect(bad.queries.at(-1).sql).toBe("ROLLBACK");
    }
    const failing = fakeClient([], { failOn: "FETCH" });
    await expect(readMemberFacts(failing, { ...member, write: async () => {} })).rejects.toThrow("boom");
    expect(failing.queries.at(-1).sql).toBe("ROLLBACK");
  });

  it("orders every member cursor by the bigint position over its own event types only", () => {
    for (const { eventTypes } of MARKET_MEMBERS) {
      const cursor = memberCursorSql(eventTypes);
      expect(cursor).toMatch(/\nORDER BY event_store_events\.global_position$/u);
      expect(cursor).toContain(`WHERE event_type IN (${eventTypes.map((type) => `'${type}'`).join(", ")})\n`);
      expect(cursor).toContain("stream_version::text AS stream_version");
      expect(cursor).not.toMatch(/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u);
    }
    expect(() => memberCursorSql(["x'; DROP"])).toThrow("census event type invalid");
    expect(() => marketCensusLine({ ...row(3), stream_version: "01" })).toThrow("census row invalid");
  });

  it("accepts only a bounded decoder report", () => {
    const accepted = { eventType: CREATED, outcome: "accepted", events: 2 };
    const stall = { eventType: LISTING, outcome: "stalls:gradedCard", events: 1, streams: 1 };
    const poison = { eventType: CATALOG.eventTypes[2], outcome: "poisons:publication", events: 1, streams: 1 };
    const valid = { events: 4, classes: [accepted, stall, poison] };
    expect(parseDecoderReport(JSON.stringify(valid), 4)).toEqual({ classes: [accepted, stall, poison] });
    for (const outcome of [
      "refused:subjectAccountId",
      "deferred",
      "native-stalls:unreadable-payload",
      "incumbent-stalls:payload-not-object",
    ]) {
      const entry = { eventType: LISTING, outcome, events: 2, streams: 1 };
      expect(parseDecoderReport(JSON.stringify({ events: 4, classes: [accepted, entry] }), 4).classes).toEqual([
        accepted,
        entry,
      ]);
    }
    const variants = [
      "not json",
      JSON.stringify({ ...valid, extra: 1 }),
      JSON.stringify({ ...valid, events: 5 }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 4, value: "leak" }] }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 4, streams: 1 }] }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, eventType: "identity.account.renamed", events: 4 }] }),
      JSON.stringify({ ...valid, classes: [accepted, stall, { ...poison, outcome: "stalls:Leaked Value" }] }),
      JSON.stringify({ ...valid, classes: [accepted, stall, { ...poison, outcome: "quarantines:other" }] }),
      JSON.stringify({ ...valid, classes: [accepted, stall, { ...poison, streams: 2 }] }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 1 }, stall, poison] }),
      JSON.stringify({ ...valid, classes: [accepted, accepted] }),
    ];
    for (const text of variants)
      expect(() => parseDecoderReport(text, 4), text).toThrow("census decoder report invalid");
  });

  it("reports clean, incumbent-also-refuses, divergent and failure results", () => {
    const base = { environment: "staging", checkedAt: "2026-12-18T00:00:00.000Z", decoderSha256: "ab" };
    const build = (text, marketplace = {}) => {
      const { events } = JSON.parse(text);
      return buildDiscoveryMarketDecodeCensus({
        ...base,
        reads: { identity: read(events - 1), marketplace: read(1, marketplace) },
        report: parseDecoderReport(text, events),
      });
    };
    const accepted = (events) => ({ eventType: CREATED, outcome: "accepted", events });
    const fact = (outcome) => ({ eventType: LISTING, outcome, events: 1, streams: 1 });
    expect(build(report([accepted(3), { eventType: LISTING, outcome: "accepted", events: 1 }]))).toMatchObject({
      schemaVersion: DISCOVERY_MARKET_DECODE_CENSUS_VERSION,
      mode: "read-only-repeatable-read",
      sources: { identity: { context: "identity", events: 3 }, marketplace: { context: "marketplace", events: 1 } },
      summary: { events: 4, accepted: 4, stalls: 0 },
      result: "clean",
    });
    for (const outcome of ["stalls:itemTitle", "native-stalls:unreadable-payload"]) {
      expect(build(report([accepted(3), fact(outcome)])).result).toBe("divergent");
    }
    for (const outcome of ["poisons:listingId", "refused:offerId", "deferred", "incumbent-stalls:payload-not-object"]) {
      expect(build(report([accepted(3), fact(outcome)])).result).toBe("incumbent-also-refuses");
    }
    expect(build(report([accepted(4)]), { metadataNotObject: 1 }).result).toBe("incumbent-also-refuses");
    expect(build(report([accepted(2), fact("poisons:listingId"), fact("stalls:itemTitle")])).result).toBe("divergent");
    expect(
      build(report([accepted(1), fact("refused:offerId"), fact("deferred"), fact("poisons:streamId")])).summary,
    ).toMatchObject({ events: 4, accepted: 1, refusedWrites: 1, deferred: 1, poisons: 1 });
    const failed = buildDiscoveryMarketDecodeCensus({ ...base, error: { classification: "postgres-query-failed" } });
    expect(failed).toMatchObject({ result: "failure", error: { classification: "postgres-query-failed" } });
  });

  it("reads every member in group order into one decoder and fails closed with a support-safe error", async () => {
    const lines = [];
    const fakeDecoder = {
      write: async (line) => lines.push(line),
      finish: async () =>
        report([
          { eventType: CREATED, outcome: "accepted", events: 1 },
          { eventType: LISTING, outcome: "accepted", events: 1 },
        ]),
      abort: () => {},
    };
    const options = { environment: "staging", checkedAt: "2026-12-18T00:00:00.000Z", decoder, pageSize: 10, urls };
    const clients = Object.fromEntries(MARKET_MEMBERS.map(({ context }) => [`${context}-url`, fakeClient([])]));
    clients["identity-url"] = fakeClient([[row(3)]]);
    clients["marketplace-url"] = fakeClient([
      [{ ...row(4, '{"listingId": "l"}', "1", LISTING), stream_id: "marketplace.listing-l" }],
    ]);
    const connected = [];
    const record = await runDiscoveryMarketDecodeCensus(options, {
      connect: async (url) => {
        connected.push(url);
        return clients[url];
      },
      readDecoder: async () => Buffer.from("binary"),
      startDecoder: () => fakeDecoder,
    });
    expect(connected).toEqual(MARKET_MEMBERS.map(({ context }) => `${context}-url`));
    expect(clients["marketplace-url"].queries.find((q) => q.sql.startsWith("DECLARE")).sql).toBe(
      memberCursorSql(MARKETPLACE.eventTypes),
    );
    expect(record).toMatchObject({
      result: "clean",
      summary: { events: 2 },
      sources: { identity: { lastScannedPosition: "3" }, marketplace: { lastScannedPosition: "4" } },
    });
    expect(Object.keys(record.sources)).toEqual(MARKET_MEMBERS.map(({ context }) => context));
    expect(record.decoder.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(Object.values(clients).every((client) => client.ended)).toBe(true);
    expect(lines).toHaveLength(2);
    expect(JSON.stringify(record)).not.toContain(STREAM);

    let aborted = false;
    const failing = fakeClient([], { failOn: "max(global_position)" });
    const failure = await runDiscoveryMarketDecodeCensus(options, {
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
