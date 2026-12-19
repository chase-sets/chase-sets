import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FIRST_INVALID_AMOUNT_SQL,
  ORDERING_CURSOR_SQL,
  ORDERING_EVENT_TYPES,
  PAYMENTS_CURSOR_SQL,
  PAYMENTS_EVENT_TYPES,
  SUPPORT_AFFECTED_LINE_DECODE_CENSUS_VERSION,
  affectedLineCensusLine,
  buildSupportAffectedLineDecodeCensus,
  parseDecoderReport,
  parseSupportAffectedLineDecodeCensusArgs,
  readSourceFacts,
  runSupportAffectedLineDecodeCensus,
  validateSupportAffectedLineDecodeCensusOptions,
} from "./support-affected-line-decode-census.mjs";

const decoder = process.platform === "win32" ? "C:\\census\\decoder" : "/census/decoder";
const LINES = ORDERING_EVENT_TYPES[0];
const PAYMENT = PAYMENTS_EVENT_TYPES[0];
const STREAM = "ordering.order-a";
const row = (position, payload = '{"orderId": "a", "lineItems": []}', invalid = null, type = LINES) => ({
  global_position: String(position),
  event_type: type,
  stream_id: STREAM,
  payload,
  first_invalid_amount: invalid,
});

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
const ordering = { cursorSql: ORDERING_CURSOR_SQL, eventTypes: ORDERING_EVENT_TYPES };

describe("support affected-line decode census", () => {
  it("keeps its event types equal to the worker graph and the native runner", () => {
    const contract = JSON.parse(
      readFileSync(
        new URL("../bounded-contexts/platform-operations/tests/worker-graph.contract.json", import.meta.url),
        "utf8",
      ),
    );
    const runners = [];
    JSON.stringify(contract, (_key, value) => {
      if (value?.projectionName === "support-affected-line-amount-projection") runners.push(value);
      return value;
    });
    expect(runners.length).toBeGreaterThan(0);
    for (const runner of runners) {
      expect(runner.eventTypes).toEqual(
        runner.sourceContextName === "ordering" ? ORDERING_EVENT_TYPES : PAYMENTS_EVENT_TYPES,
      );
    }
    const lib = readFileSync(
      new URL(
        "../bounded-contexts/platform-operations/features/support-requests/integrations/source/affected-line-amount-runner/src/lib.rs",
        import.meta.url,
      ),
      "utf8",
    );
    expect(lib).toContain(`pub const ORDERING_EVENT_TYPES: [&str; 1] = ["${LINES}"];`);
    expect(lib).toContain(`pub const PAYMENTS_EVENT_TYPES: [&str; 1] = ["${PAYMENT}"];`);
  });

  it("parses and validates its options without echoing the database URLs", () => {
    const options = parseSupportAffectedLineDecodeCensusArgs(
      ["--environment", "production", "--decoder", decoder, "--page-size", "2"],
      { DATABASE_URL_ORDERING: "postgresql://u:p@h/o", DATABASE_URL_PAYMENTS: "postgresql://u:p@h/p" },
    );
    expect(options).toMatchObject({ environment: "production", decoder, pageSize: 2 });
    expect(validateSupportAffectedLineDecodeCensusOptions(options)).toEqual([]);
    const errors = validateSupportAffectedLineDecodeCensusOptions(
      parseSupportAffectedLineDecodeCensusArgs(["--environment", "dev", "--decoder", "relative", "--page-size", "0"], {
        DATABASE_URL_MARKETPLACE: "postgresql://u:p@h/m",
      }),
    );
    expect(errors).toEqual([
      "--environment must be staging or production.",
      "--decoder must be the absolute path of the built census decoder.",
      "--page-size must be an integer from 1 to 5000.",
      "DATABASE_URL_ORDERING is required.",
      "DATABASE_URL_PAYMENTS is required.",
    ]);
    expect(errors.join()).not.toContain("postgresql://");
  });

  it("reads each source through one ordered cursor in a read-only snapshot and always rolls back", async () => {
    const client = fakeClient([[row(5), row(7, "{}", "2")], [row(9)]], { metadataNotObject: "1" });
    const lines = [];
    const result = await readSourceFacts(client, { ...ordering, pageSize: 2, write: async (line) => lines.push(line) });
    expect(result).toEqual({ head: "900", events: 3, lastPosition: "9", metadataNotObject: 1 });
    expect(lines[1]).toBe(`${JSON.stringify({ type: LINES, streamId: STREAM, firstInvalidAmount: 2 })}\t{}\n`);
    expect(lines[0]).toBe(
      `${JSON.stringify({ type: LINES, streamId: STREAM, firstInvalidAmount: null })}\t{"orderId": "a", "lineItems": []}\n`,
    );
    const sql = client.queries.map((query) => query.sql);
    expect(sql[0]).toBe("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(sql[1]).toBe("SET LOCAL statement_timeout = '300s'");
    expect(sql).toContain(ORDERING_CURSOR_SQL);
    expect(sql.filter((text) => text.startsWith("FETCH"))).toEqual([
      "FETCH FORWARD 2 FROM affected_line_census",
      "FETCH FORWARD 2 FROM affected_line_census",
    ]);
    expect(sql.at(-1)).toBe("ROLLBACK");
    expect(sql.every((text) => !/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u.test(text))).toBe(true);

    for (const [pages, message] of [
      [[[row(10), row(9)]], "census row out of order"],
      [[[row(3, "{}", "0")]], "census row invalid"],
      [[[row(3, "{}", 2)]], "census row invalid"],
      [[[row(3, "{}", null, PAYMENT)]], "census row invalid"],
      [[[row(3, "{\n}")]], "census row invalid"],
    ]) {
      const bad = fakeClient(pages);
      await expect(readSourceFacts(bad, { ...ordering, pageSize: 2, write: async () => {} })).rejects.toThrow(message);
      expect(bad.queries.at(-1).sql).toBe("ROLLBACK");
    }
    const failing = fakeClient([], { failOn: "FETCH" });
    await expect(readSourceFacts(failing, { ...ordering, pageSize: 2, write: async () => {} })).rejects.toThrow("boom");
    expect(failing.queries.at(-1).sql).toBe("ROLLBACK");
  });

  it("orders each cursor by the bigint position and judges amounts against the target's own column", () => {
    for (const cursor of [ORDERING_CURSOR_SQL, PAYMENTS_CURSOR_SQL]) {
      expect(cursor).toMatch(/\nORDER BY event_store_events\.global_position$/u);
      expect(cursor).not.toMatch(/\b(INSERT|UPDATE|DELETE|COMMIT)\b/u);
    }
    expect(ORDERING_CURSOR_SQL).toContain(`(${FIRST_INVALID_AMOUNT_SQL})::text AS first_invalid_amount`);
    expect(ORDERING_CURSOR_SQL).toContain(`WHERE event_type IN ('${LINES}')`);
    expect(PAYMENTS_CURSOR_SQL).toContain("NULL::text AS first_invalid_amount");
    expect(PAYMENTS_CURSOR_SQL).toContain(`WHERE event_type IN ('${PAYMENT}')`);
    expect(FIRST_INVALID_AMOUNT_SQL).toContain("pg_input_is_valid(item.value ->> 'amount', 'numeric(12, 2)')");
    expect(FIRST_INVALID_AMOUNT_SQL).toContain("IN ('string', 'number', 'boolean')");
    const schema = readFileSync(
      new URL(
        "../bounded-contexts/platform-operations/features/support-requests/integrations/source/source-schema.ts",
        import.meta.url,
      ),
      "utf8",
    );
    const table =
      /CREATE TABLE IF NOT EXISTS support_order_affected_line_amounts \(([^;]+?)\n\);/u.exec(schema)?.[1] ?? "";
    expect(table).toContain("order_id text NOT NULL");
    expect(table).toContain("line_id text NOT NULL");
    expect(table).toContain("amount numeric(12,2) NOT NULL");
    expect(schema).toMatch(/support_order_payment_currencies \(\n  order_id text PRIMARY KEY,/u);
    expect(() => affectedLineCensusLine({ ...row(3), first_invalid_amount: "01" })).toThrow("census row invalid");
  });

  it("accepts only a bounded decoder report", () => {
    const accepted = { eventType: LINES, outcome: "accepted", events: 2 };
    const stall = { eventType: LINES, outcome: "stalls:amount", events: 1, streams: 1 };
    const poison = { eventType: PAYMENT, outcome: "poisons:currencyCode", events: 1, streams: 1 };
    const valid = { events: 4, classes: [accepted, stall, poison] };
    expect(parseDecoderReport(JSON.stringify(valid), 4)).toEqual({ classes: [accepted, stall, poison] });
    for (const outcome of ["refused:write", "deferred", "native-stalls:unreadable-payload"]) {
      const entry = { eventType: PAYMENT, outcome, events: 2, streams: 1 };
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
      JSON.stringify({ ...valid, classes: [{ ...accepted, eventType: "ordering.order.placed", events: 4 }] }),
      JSON.stringify({ ...valid, classes: [accepted, stall, { ...poison, outcome: "stalls:Leaked Value" }] }),
      JSON.stringify({ ...valid, classes: [accepted, stall, { ...poison, outcome: "refused:other" }] }),
      JSON.stringify({ ...valid, classes: [accepted, stall, { ...poison, streams: 2 }] }),
      JSON.stringify({ ...valid, classes: [{ ...accepted, events: 1 }, stall, poison] }),
      JSON.stringify({ ...valid, classes: [accepted, accepted] }),
    ];
    for (const text of variants)
      expect(() => parseDecoderReport(text, 4), text).toThrow("census decoder report invalid");
  });

  it("reports clean, incumbent-also-refuses, divergent and failure results", () => {
    const base = { environment: "staging", checkedAt: "2026-12-18T00:00:00.000Z", decoderSha256: "ab" };
    const build = (text, payments = {}) => {
      const { events } = JSON.parse(text);
      return buildSupportAffectedLineDecodeCensus({
        ...base,
        reads: { ordering: read(events - 1), payments: read(1, payments) },
        report: parseDecoderReport(text, events),
      });
    };
    const accepted = (events) => ({ eventType: LINES, outcome: "accepted", events });
    const fact = (outcome) => ({ eventType: PAYMENT, outcome, events: 1, streams: 1 });
    expect(build(report([accepted(3), { eventType: PAYMENT, outcome: "accepted", events: 1 }]))).toMatchObject({
      schemaVersion: SUPPORT_AFFECTED_LINE_DECODE_CENSUS_VERSION,
      mode: "read-only-repeatable-read",
      sources: { ordering: { context: "ordering", events: 3 }, payments: { context: "payments", events: 1 } },
      summary: { events: 4, accepted: 4, stalls: 0 },
      result: "clean",
    });
    for (const outcome of ["stalls:orderIds", "native-stalls:unreadable-payload"]) {
      expect(build(report([accepted(3), fact(outcome)])).result).toBe("divergent");
    }
    for (const outcome of [
      "poisons:currencyCode",
      "refused:write",
      "deferred",
      "incumbent-stalls:payload-not-object",
    ]) {
      expect(build(report([accepted(3), fact(outcome)])).result).toBe("incumbent-also-refuses");
    }
    expect(build(report([accepted(4)]), { metadataNotObject: 1 }).result).toBe("incumbent-also-refuses");
    expect(build(report([accepted(2), fact("poisons:currencyCode"), fact("stalls:orderIds")])).result).toBe(
      "divergent",
    );
    expect(
      build(report([accepted(1), fact("refused:write"), fact("deferred"), fact("poisons:orderIds")])).summary,
    ).toMatchObject({
      events: 4,
      accepted: 1,
      refusedWrites: 1,
      deferred: 1,
      poisons: 1,
    });
    const failed = buildSupportAffectedLineDecodeCensus({
      ...base,
      error: { classification: "postgres-query-failed" },
    });
    expect(failed).toMatchObject({ result: "failure", error: { classification: "postgres-query-failed" } });
  });

  it("reads Ordering then Payments end to end and fails closed with a support-safe error", async () => {
    const lines = [];
    const fakeDecoder = {
      write: async (line) => lines.push(line),
      finish: async () =>
        report([
          { eventType: LINES, outcome: "accepted", events: 1 },
          { eventType: PAYMENT, outcome: "accepted", events: 1 },
        ]),
      abort: () => {},
    };
    const options = {
      environment: "staging",
      checkedAt: "2026-12-18T00:00:00.000Z",
      decoder,
      pageSize: 10,
      orderingUrl: "ordering-url",
      paymentsUrl: "payments-url",
    };
    const clients = {
      "ordering-url": fakeClient([[row(3)]]),
      "payments-url": fakeClient([
        [{ ...row(4, '{"currencyCode": "usd", "orderIds": []}', null, PAYMENT), stream_id: "payments.payment-p" }],
      ]),
    };
    const connected = [];
    const record = await runSupportAffectedLineDecodeCensus(options, {
      connect: async (url) => {
        connected.push(url);
        return clients[url];
      },
      readDecoder: async () => Buffer.from("binary"),
      startDecoder: () => fakeDecoder,
    });
    expect(connected).toEqual(["ordering-url", "payments-url"]);
    expect(clients["payments-url"].queries.find((q) => q.sql.startsWith("DECLARE")).sql).toBe(PAYMENTS_CURSOR_SQL);
    expect(record).toMatchObject({
      result: "clean",
      summary: { events: 2 },
      sources: { ordering: { lastScannedPosition: "3" }, payments: { lastScannedPosition: "4" } },
    });
    expect(record.decoder.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(Object.values(clients).every((client) => client.ended)).toBe(true);
    expect(lines).toHaveLength(2);
    expect(JSON.stringify(record)).not.toContain(STREAM);

    let aborted = false;
    const failing = fakeClient([], { failOn: "max(global_position)" });
    const failure = await runSupportAffectedLineDecodeCensus(options, {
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
