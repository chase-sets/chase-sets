import { resolve } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { describe, expect, it, vi } from "vitest";
import {
  assertQuoteParityDatabase,
  executeMatchedQuoteRead,
  queryQuoteParityRows,
  quoteParityConfig,
  quoteParityDatabase,
  quoteReadPlan,
  spendReadPlan,
} from "./retained-count-quote-db-parity.test-support";

const probe = resolve("synthetic-retained-quote-probe");
const token = "a".repeat(64);
const url = `postgresql://${quoteParityDatabase}:synthetic@127.0.0.1:15432/${quoteParityDatabase}`;
const scope = {
  slot: "slot",
  quoteId: "quote",
  key: "key",
  nowMs: 2_700_000,
  checkedMs: 1_800_000,
  foldedThrough: "7",
};

describe("Catalog retained quote fixture authority", () => {
  it("skips with no opt-in and admits only a complete marked loopback configuration", () => {
    expect(quoteParityConfig()).toBeUndefined();
    expect(quoteParityConfig(url, token, probe)).toEqual({ url, token, binary: probe });
    for (const denied of [
      url.replace("127.0.0.1", "127.1"),
      url.replace("127.0.0.1", "staging.invalid"),
      url.replace("15432", "5432"),
      url.replace("15432", "65536"),
      url.replace(quoteParityDatabase, "another_user"),
      url + "?sslmode=disable",
      url + "\n",
    ]) {
      expect(() => quoteParityConfig(denied, token, probe)).toThrow("Expected a complete disposable");
    }
    expect(() => quoteParityConfig(url, undefined, probe)).toThrow("Expected a complete disposable");
    expect(() => quoteParityConfig(url, token, "relative")).toThrow("Expected a complete disposable");
  });

  it("requires exact external database identity before setup", async () => {
    const valid = { role: quoteParityDatabase, major: 18, marked: true, empty: true };
    const query = vi.fn().mockResolvedValue({ rows: [valid] });
    const db: PgQueryable = { query };
    await assertQuoteParityDatabase(db, token);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("shobj_description"), [
      quoteParityDatabase,
      `catalog-retained-quote-parity:${token}`,
    ]);
    for (const denied of [
      { ...valid, role: "postgres" },
      { ...valid, major: 17 },
      { ...valid, marked: false },
      { ...valid, empty: false },
    ]) {
      query.mockResolvedValueOnce({ rows: [denied] });
      await expect(assertQuoteParityDatabase(db, token)).rejects.toThrow("unbound or nonempty");
    }
  });

  it("matches exact fixed reads and typed arguments before dispatch", async () => {
    const ordinary = quoteReadPlan(scope, "ordinary");
    const preparation = quoteReadPlan(scope, "preparation");
    expect(quoteReadPlan(scope, "none")).toEqual([]);
    expect(quoteReadPlan(scope, "quote-only")).toEqual(ordinary.slice(0, 1));
    expect(ordinary).toHaveLength(4);
    expect(preparation.map((read) => read.frame.params)).toEqual([
      ["slot", "quote"],
      ["slot", "quote"],
      ["slot", "key"],
      ["quote"],
      ["slot"],
      ["slot", "7"],
      ["slot", 0],
      ["slot", null, 900_000],
      ["slot", "quote", null],
      ["slot", "quote", 10_001],
    ]);
    // Without a readable summary there is no history to fold.
    expect(quoteReadPlan({ ...scope, foldedThrough: null }, "preparation")).toEqual([
      ...preparation.slice(0, 5),
      ...preparation.slice(6),
    ]);
    const read = preparation[6]!;
    const run = vi.fn().mockResolvedValue([]);
    for (const denied of [
      { ...read.frame, sql: read.frame.sql + " LIMIT 1" },
      { ...read.frame, params: ["slot", "0"] },
      { ...read.frame, params: ["another", 0] },
      { ...read.frame, extra: true },
    ]) {
      await expect(executeMatchedQuoteRead(denied, read, run)).rejects.toThrow("different SQL or bindings");
    }
    expect(run).not.toHaveBeenCalled();
    await expect(executeMatchedQuoteRead(structuredClone(read.frame), read, run)).resolves.toEqual([]);
    expect(run).toHaveBeenCalledExactlyOnceWith(read);
  });

  it("refuses a non-allowlisted parent read and preserves JSONB numbers and timestamp meaning", async () => {
    const raw = '{"recorded_at":"2026-02-06T03:45:00-08:00","ended_at":null,"payload":{"remainingCredits":1e400}}';
    const query = vi.fn().mockResolvedValue({ rows: [{ raw }] });
    const db: PgQueryable = { query };
    const read = quoteReadPlan(scope, "preparation")[6]!;
    await expect(queryQuoteParityRows(db, { frame: { sql: "SELECT 1", params: [] } })).rejects.toThrow(
      "unknown statement",
    );
    expect(query).not.toHaveBeenCalled();
    await expect(queryQuoteParityRows(db, read)).resolves.toEqual([
      { raw, recordedAt: "2026-02-06T11:45:00.000Z", endedAt: null },
    ]);
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(read.frame.sql), [
      "slot",
      "1970-01-01T00:00:00.000Z",
    ]);
  });

  it("admits one fixed spend SELECT and refuses any slot, cursor, limit or statement drift", async () => {
    const before = "2026-02-06T06:20:00.000-05:00";
    const read = spendReadPlan("owned", { before, limit: 8 })[0]!;
    expect(spendReadPlan("owned", {})[0]!.frame.params).toEqual(["owned", null, 50]);
    for (const limit of [0, 101, 1.5]) expect(() => spendReadPlan("owned", { limit })).toThrow("parity limit");
    const run = vi.fn().mockResolvedValue([]);
    for (const denied of [
      { ...read.frame, sql: read.frame.sql.replace("DESC", "ASC") },
      { ...read.frame, params: ["foreign", before, 8] },
      { ...read.frame, params: ["owned", null, 8] },
      { ...read.frame, params: ["owned", before, "8"] },
    ]) {
      await expect(executeMatchedQuoteRead(denied, read, run)).rejects.toThrow("different SQL or bindings");
    }
    expect(run).not.toHaveBeenCalled();
    await expect(executeMatchedQuoteRead(read.frame, read, run)).resolves.toEqual([]);
    expect(run).toHaveBeenCalledExactlyOnceWith(read);
  });
});
