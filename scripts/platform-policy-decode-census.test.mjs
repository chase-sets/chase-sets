import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  INVALID_TIME_SQL,
  PLATFORM_POLICY_DECODE_CENSUS_VERSION,
  POLICY_CONTEXTS,
  POLICY_CURSOR_SQL,
  POLICY_EVENT_TYPES,
  POLICY_STREAM_PREFIX,
  buildPlatformPolicyDecodeCensus,
  parseDecoderReport,
  parsePlatformPolicyDecodeCensusArgs,
  policyCensusLine,
  readContextFacts,
  runPlatformPolicyDecodeCensus,
  validatePlatformPolicyDecodeCensusOptions,
} from "./platform-policy-decode-census.mjs";

const decoder = process.platform === "win32" ? "C:\\census\\decoder" : "/census/decoder";
const [CREATED, REVISED] = POLICY_EVENT_TYPES;
const STREAM = "platform-policy.document-a";
const row = (position, payload = '{"documentId": "a"}', invalid = false, type = CREATED) => ({
  global_position: String(position),
  event_type: type,
  stream_id: STREAM,
  payload,
  invalid_time: invalid,
});
const urls = Object.fromEntries(POLICY_CONTEXTS.map((context) => [context, `${context}-url`]));
const env = Object.fromEntries(
  POLICY_CONTEXTS.map((context) => [
    `DATABASE_URL_${context.replaceAll("-", "_").toUpperCase()}`,
    `postgresql://u:p@h/${context}`,
  ]),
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

describe("platform-policy decode census", () => {
  it("keeps its contexts and event types equal to the native runner", () => {
    const lib = readFileSync(
      new URL("../infrastructure/platform-policy/native-projection-runner/src/lib.rs", import.meta.url),
      "utf8",
    );
    const contexts = [...(/contexts! \{([^}]+)\}/u.exec(lib)?.[1] ?? "").matchAll(/=> "([a-z-]+)",/gu)].map(
      (match) => match[1],
    );
    expect(contexts).toEqual(POLICY_CONTEXTS);
    expect(lib).toContain(`pub const CREATED: &str = "${CREATED}";`);
    expect(lib).toContain(`pub const REVISED: &str = "${REVISED}";`);
    expect(lib).toContain("pub const EVENT_TYPES: [&str; 2] = [CREATED, REVISED];");
  });

  it("parses and validates its options without echoing the database URLs", () => {
    const options = parsePlatformPolicyDecodeCensusArgs(
      ["--environment", "production", "--decoder", decoder, "--page-size", "2"],
      env,
    );
    expect(options).toMatchObject({ environment: "production", decoder, pageSize: 2 });
    expect(options.urls["customer-feedback"]).toBe("postgresql://u:p@h/customer-feedback");
    expect(validatePlatformPolicyDecodeCensusOptions(options)).toEqual([]);
    const errors = validatePlatformPolicyDecodeCensusOptions(
      parsePlatformPolicyDecodeCensusArgs(["--environment", "dev", "--decoder", "relative", "--page-size", "0"], {
        ...env,
        DATABASE_URL_PUBLIC_PRESENCE: "",
        DATABASE_URL_SETTLEMENT: undefined,
      }),
    );
    expect(errors).toEqual([
      "--environment must be staging or production.",
      "--decoder must be the absolute path of the built census decoder.",
      "--page-size must be an integer from 1 to 5000.",
      "DATABASE_URL_PUBLIC_PRESENCE is required.",
      "DATABASE_URL_SETTLEMENT is required.",
    ]);
    expect(errors.join()).not.toContain("postgresql://");
  });

  it("reads one context through an ordered cursor in a read-only snapshot and always rolls back", async () => {
    const client = fakeClient([[row(5), row(7, "{}", true, REVISED)], [row(10)]], { metadataNotObject: "1" });
    const lines = [];
    const result = await readContextFacts(client, { pageSize: 2, write: async (line) => lines.push(line) });
    expect(result).toEqual({ head: "900", events: 3, lastPosition: "10", metadataNotObject: 1 });
    expect(lines[0]).toBe(
      `${JSON.stringify({ type: CREATED, streamId: STREAM, invalidTime: false })}\t{"documentId": "a"}\n`,
    );
    expect(lines[1]).toBe(`${JSON.stringify({ type: REVISED, streamId: STREAM, invalidTime: true })}\t{}\n`);
    const sql = client.queries.map((query) => query.sql);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(sql[1]).toBe("SET LOCAL statement_timeout = '300s'");
    expect(sql).toContain(POLICY_CURSOR_SQL);
    expect(sql.filter((text) => text.startsWith("FETCH"))).toEqual([
      "FETCH FORWARD 2 FROM platform_policy_census",
      "FETCH FORWARD 2 FROM platform_policy_census",
    ]);
    expect(sql.at(-1)).toBe("ROLLBACK");
    expect(sql.every((text) => !/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u.test(text))).toBe(true);

    for (const [pages, message] of [
      [[[row(10), row(9)]], "census row out of order"],
      [[[row(3, "{}", "true")]], "census row invalid"],
      [[[row(3, "{}", null)]], "census row invalid"],
      [[[row(3, "{}", false, "platform-policy.document.archived")]], "census row invalid"],
      [[[row(3, "{\n}")]], "census row invalid"],
      [[[{ ...row(3), stream_id: "identity.account-a" }]], "census row invalid"],
    ]) {
      const bad = fakeClient(pages);
      await expect(readContextFacts(bad, { pageSize: 2, write: async () => {} })).rejects.toThrow(message);
      expect(bad.queries.at(-1).sql).toBe("ROLLBACK");
    }
    const failing = fakeClient([], { failOn: "FETCH" });
    await expect(readContextFacts(failing, { pageSize: 2, write: async () => {} })).rejects.toThrow("boom");
    expect(failing.queries.at(-1).sql).toBe("ROLLBACK");
  });

  it("reads only document streams, orders by the bigint position and judges times against the target's own columns", async () => {
    expect(POLICY_CURSOR_SQL).toMatch(/\nORDER BY event_store_events\.global_position$/u);
    expect(POLICY_CURSOR_SQL).not.toMatch(/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u);
    // Both runners page only document streams; no other stream reaches a handler.
    const subscribed = `WHERE event_type IN ('${CREATED}', '${REVISED}')\n  AND stream_id LIKE 'platform-policy.document-%'`;
    expect(POLICY_CURSOR_SQL).toContain(subscribed);
    const client = fakeClient([[]]);
    await readContextFacts(client, { pageSize: 2, write: async () => {} });
    expect(client.queries.find((query) => query.sql.includes("jsonb_typeof(metadata)")).sql).toContain(subscribed);
    expect(POLICY_STREAM_PREFIX).toMatch(/^[a-z.-]+$/u);
    const lib = readFileSync(
      new URL("../infrastructure/platform-policy/native-projection-runner/src/lib.rs", import.meta.url),
      "utf8",
    );
    expect(lib).toContain(`pub const STREAM_PREFIX: &str = "${POLICY_STREAM_PREFIX}";`);
    const stream = readFileSync(
      new URL("../infrastructure/platform-policy/policy-document-stream.ts", import.meta.url),
      "utf8",
    );
    expect(stream).toContain(`export const POLICY_DOCUMENT_STREAM_PREFIX = "${POLICY_STREAM_PREFIX}";`);
    expect(POLICY_CURSOR_SQL).toContain(`(${INVALID_TIME_SQL}) AS invalid_time`);
    for (const field of ["effectiveFrom", "effectiveUntil"]) {
      expect(INVALID_TIME_SQL).toContain(
        `CASE WHEN jsonb_typeof(payload -> '${field}') = 'string' THEN NOT pg_input_is_valid(payload ->> '${field}', 'timestamptz') ELSE false END`,
      );
    }
    const schema = readFileSync(new URL("../infrastructure/platform-policy/schema.ts", import.meta.url), "utf8");
    expect(schema).toContain("effective_from timestamptz NOT NULL,\n  effective_until timestamptz NULL,");
    const history = /CREATE TABLE IF NOT EXISTS platform_policy_document_history \(([^;]+?)\n\);/u.exec(schema)?.[1];
    for (const column of [
      "document_id text NOT NULL",
      "policy_key text NOT NULL",
      "actor_user_id text NOT NULL",
      "status text NOT NULL",
      "value jsonb NOT NULL",
    ]) {
      expect(history).toContain(column);
    }
    const documents = /CREATE TABLE IF NOT EXISTS platform_policy_documents \(([^;]+?)\n\);/u.exec(schema)?.[1];
    for (const column of [
      "document_id text PRIMARY KEY",
      "context_name text NOT NULL",
      "schema_summary text NOT NULL",
      "status text NOT NULL",
      "value jsonb NOT NULL",
    ]) {
      expect(documents).toContain(column);
    }
    expect(() => policyCensusLine({ ...row(3), invalid_time: "f" })).toThrow("census row invalid");
  });

  it("accepts only a bounded decoder report", () => {
    const accepted = { eventType: CREATED, outcome: "accepted", events: 2 };
    const stall = { eventType: REVISED, outcome: "stalls:status", events: 1, streams: 1 };
    const actor = { eventType: REVISED, outcome: "stalls:missingActor", events: 1, streams: 1 };
    const valid = { events: 4, classes: [accepted, stall, actor] };
    expect(parseDecoderReport(JSON.stringify(valid), 4)).toEqual({ classes: [accepted, stall, actor] });
    for (const outcome of ["refused:write", "deferred", "native-stalls:unreadable-payload"]) {
      const entry = { eventType: REVISED, outcome, events: 2, streams: 1 };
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
      JSON.stringify({
        ...valid,
        classes: [{ ...accepted, eventType: "platform-policy.document.archived", events: 4 }],
      }),
      JSON.stringify({ ...valid, classes: [accepted, stall, { ...actor, outcome: "stalls:Leaked Value" }] }),
      JSON.stringify({ ...valid, classes: [accepted, stall, { ...actor, outcome: "poisons:status" }] }),
      JSON.stringify({ ...valid, classes: [accepted, stall, { ...actor, streams: 2 }] }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 1 }, stall, actor] }),
      JSON.stringify({ ...valid, classes: [accepted, accepted] }),
    ];
    for (const text of variants)
      expect(() => parseDecoderReport(text, 4), text).toThrow("census decoder report invalid");
  });

  it("reports clean, incumbent-also-refuses, divergent and failure results per context", () => {
    const base = { environment: "staging", checkedAt: "2026-12-18T00:00:00.000Z", decoderSha256: "ab" };
    const build = (text, extra = {}) => {
      const { events } = JSON.parse(text);
      return buildPlatformPolicyDecodeCensus({
        ...base,
        contexts: {
          identity: { read: read(events, extra), report: parseDecoderReport(text, events) },
          payments: { read: read(0), report: { classes: [] } },
        },
      });
    };
    const accepted = (events) => ({ eventType: CREATED, outcome: "accepted", events });
    const fact = (outcome) => ({ eventType: REVISED, outcome, events: 1, streams: 1 });
    expect(build(report([accepted(3)]))).toMatchObject({
      schemaVersion: PLATFORM_POLICY_DECODE_CENSUS_VERSION,
      mode: "read-only-repeatable-read",
      sources: { identity: { context: "identity", events: 3 }, payments: { context: "payments", events: 0 } },
      summary: { contexts: 2, events: 3, accepted: 3, stalls: 0 },
      classes: [{ context: "identity", ...accepted(3) }],
      result: "clean",
    });
    for (const outcome of ["stalls:status", "stalls:missingActor", "native-stalls:unreadable-payload"]) {
      expect(build(report([accepted(3), fact(outcome)])).result).toBe("divergent");
    }
    for (const outcome of ["refused:write", "deferred", "incumbent-stalls:payload-not-object"]) {
      expect(build(report([accepted(3), fact(outcome)])).result).toBe("incumbent-also-refuses");
    }
    expect(build(report([accepted(4)]), { metadataNotObject: 1 }).result).toBe("incumbent-also-refuses");
    expect(build(report([accepted(1), fact("refused:write"), fact("deferred")])).summary).toMatchObject({
      events: 3,
      accepted: 1,
      refusedWrites: 1,
      deferred: 1,
    });
    const failed = buildPlatformPolicyDecodeCensus({ ...base, error: { classification: "postgres-query-failed" } });
    expect(failed).toMatchObject({ result: "failure", error: { classification: "postgres-query-failed" } });
  });

  it("reads every context with its own decoder end to end and fails closed with a support-safe error", async () => {
    const lines = [];
    let started = 0;
    const fakeDecoder = () => {
      started += 1;
      const own = [];
      return {
        write: async (line) => {
          own.push(line);
          lines.push(line);
        },
        finish: async () => report(own.length ? [{ eventType: CREATED, outcome: "accepted", events: own.length }] : []),
        abort: () => {},
      };
    };
    const options = { environment: "staging", checkedAt: "2026-12-18T00:00:00.000Z", decoder, pageSize: 10, urls };
    const clients = Object.fromEntries(
      POLICY_CONTEXTS.map((context, index) => [`${context}-url`, fakeClient(index === 1 ? [[row(4)]] : [[]])]),
    );
    const connected = [];
    const record = await runPlatformPolicyDecodeCensus(options, {
      connect: async (url) => {
        connected.push(url);
        return clients[url];
      },
      readDecoder: async () => Buffer.from("binary"),
      startDecoder: fakeDecoder,
    });
    expect(connected).toEqual(POLICY_CONTEXTS.map((context) => `${context}-url`));
    expect(started).toBe(POLICY_CONTEXTS.length);
    expect(record).toMatchObject({
      result: "clean",
      summary: { contexts: 10, events: 1 },
      sources: { "customer-feedback": { lastScannedPosition: "4", events: 1 }, channels: { events: 0 } },
      classes: [{ context: "customer-feedback", eventType: CREATED, outcome: "accepted", events: 1 }],
    });
    expect(record.decoder.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(Object.values(clients).every((client) => client.ended)).toBe(true);
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(record)).not.toContain(STREAM);

    let aborted = false;
    const failing = fakeClient([], { failOn: "max(global_position)" });
    const failure = await runPlatformPolicyDecodeCensus(options, {
      connect: async () => failing,
      readDecoder: async () => Buffer.from("binary"),
      startDecoder: () => ({ ...fakeDecoder(), abort: () => (aborted = true) }),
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
