import { describe, expect, it } from "vitest";
import {
  checkItemPageFixtureSelect,
  decodeItemPageRankEpoch,
  exchangeItemPageFixture,
  itemPageFixtureFrames,
  itemPageFixturePlan,
} from "./item-page-parity.test-support";

describe("public item-page parity fixture boundary", () => {
  it("admits eight pinned selects in order, and only the lookup on a miss", () => {
    const present = itemPageFixturePlan({ itemReference: "old-item", catalogItemId: "cat_item" });
    const missing = itemPageFixturePlan({ itemReference: "old-item", catalogItemId: null });
    expect(present.map(({ params }) => params)).toEqual([["old-item"], ...Array(7).fill(["cat_item"])]);
    expect(missing).toEqual(present.slice(0, 1));
    expect(present.filter(({ rankEpoch }) => rankEpoch)).toHaveLength(2);
    for (const query of present) {
      const frame = { kind: "query", sql: query.sql, params: query.params };
      expect(checkItemPageFixtureSelect(query, frame)).toBe(query);
      expect(() => checkItemPageFixtureSelect(query, { ...frame, sql: query.sql + "; SELECT 1" })).toThrow();
      expect(() => checkItemPageFixtureSelect(query, { ...frame, params: ["other-item"] })).toThrow();
      expect(() => checkItemPageFixtureSelect(query, { ...frame, params: [...query.params, "other-item"] })).toThrow();
      expect(() => checkItemPageFixtureSelect(undefined, frame)).toThrow();
    }
    expect(() =>
      checkItemPageFixtureSelect(present[1], { kind: "query", sql: present[2]?.sql, params: ["cat_item"] }),
    ).toThrow();
  });

  it("adapts only the private epoch when it agrees with the incumbent's date parser", () => {
    const beforeEpoch = "1969-12-31 23:59:59.999999+00";
    expect(decodeItemPageRankEpoch({ rank_created_at_ms: "-1", created_at: beforeEpoch })).toEqual({
      rank_created_at_ms: -1,
      created_at: beforeEpoch,
    });
    expect(
      decodeItemPageRankEpoch({ rank_created_at_ms: "0", created_at: "1970-01-01 00:00:00.000001+00" }),
    ).toHaveProperty("rank_created_at_ms", 0);
    for (const value of [undefined, 1, "1e3", "8640000000000001"]) {
      expect(() => decodeItemPageRankEpoch({ rank_created_at_ms: value, created_at: beforeEpoch })).toThrow();
    }
    expect(() => decodeItemPageRankEpoch({ rank_created_at_ms: null, created_at: "infinity" })).toThrow();
    expect(() => decodeItemPageRankEpoch({ rank_created_at_ms: "0", created_at: beforeEpoch })).toThrow();
    const yearOne = "0001-01-01 00:00:00+00";
    expect(new Date(yearOne).toISOString()).toBe("2001-01-01T00:00:00.000Z");
    expect(() => decodeItemPageRankEpoch({ rank_created_at_ms: "-62135596800000", created_at: yearOne })).toThrow();
  });

  it("decodes chunked UTF-8 frames and rejects overflow, bad JSON, and a partial final frame", async () => {
    const record = Buffer.from('{"item":"\u00e9"}\n{"item":null}\n');
    const split = record.indexOf(0xc3) + 1;
    async function* chunks(...parts: Buffer[]) {
      yield* parts;
    }
    const read = async (parts: Buffer[]) => {
      const frames: unknown[] = [];
      for await (const frame of itemPageFixtureFrames(chunks(...parts))) frames.push(frame);
      return frames;
    };
    await expect(read([record.subarray(0, split), record.subarray(split)])).resolves.toEqual([
      { item: "\u00e9" },
      { item: null },
    ]);
    await expect(read([Buffer.alloc(2 * 1024 * 1024, 32)])).rejects.toThrow("Oversized");
    await expect(read([Buffer.from("{oops}\n")])).rejects.toThrow("Invalid");
    await expect(read([Buffer.from("{}")])).rejects.toThrow("Unterminated");
  });
});

describe("public item-page parity fixture exchange", () => {
  const scope = { itemReference: "retired-item", catalogItemId: "cat_item" };
  const plan = itemPageFixturePlan(scope);
  const queries = plan.map(({ sql, params }) => ({ kind: "query", sql, params }));
  const result = { kind: "result", status: 200, body: { catalog_item_id: "cat_item" } };
  const notFound = { kind: "result", status: 404, body: { error: { code: "not_found" } } };

  function exchange(
    records: unknown[],
    exit = 0,
    target: typeof scope | { itemReference: string; catalogItemId: null } = scope,
  ) {
    const reads: [string, readonly unknown[] | undefined][] = [];
    const writes: unknown[] = [];
    let ends = 0;
    async function* output() {
      for (const record of records) yield Buffer.from(JSON.stringify(record) + "\n");
    }
    const response = exchangeItemPageFixture(
      {
        output: output(),
        write: (record) => writes.push(JSON.parse(record) as unknown),
        end: () => {
          ends += 1;
        },
        exit: Promise.resolve(exit),
      },
      {
        query: (sql: string, params?: readonly unknown[]) => {
          reads.push([sql, params]);
          return Promise.resolve({ rows: [] });
        },
      },
      target,
    );
    return { response, reads, writes, ends: () => ends };
  }

  it("returns only after the complete fixed exchange and clean exit", async () => {
    const found = exchange([...queries, result]);
    await expect(found.response).resolves.toEqual({ status: 200, body: result.body, selects: 8 });
    expect(found.reads).toEqual(plan.map(({ sql, params }) => [sql, params]));
    expect(found.writes).toEqual([{ itemReference: scope.itemReference }, ...plan.map(() => [])]);
    expect(found.ends()).toBe(1);

    const missed = exchange([queries[0], notFound], 0, { ...scope, catalogItemId: null });
    await expect(missed.response).resolves.toEqual({ status: 404, body: notFound.body, selects: 1 });
    expect(missed.reads).toEqual(found.reads.slice(0, 1));
  });

  it("does not pass an altered or reordered statement to query", async () => {
    const lookup = queries[0]!;
    const altered = exchange([{ ...lookup, sql: lookup.sql + "; SELECT 1" }]);
    await expect(altered.response).rejects.toThrow("Refused unexpected");
    expect(altered.reads).toEqual([]);

    const reordered = exchange([lookup, queries[2]]);
    await expect(reordered.response).rejects.toThrow("Refused unexpected");
    expect(reordered.reads).toEqual([[lookup.sql, lookup.params]]);
  });

  it("does not credit fabricated, incomplete, extra, or unsuccessfully exited replies", async () => {
    const syntheticMiss = exchange([result]);
    await expect(syntheticMiss.response).rejects.toThrow("Incomplete");
    expect(syntheticMiss.reads).toEqual([]);
    await expect(exchange([...queries, notFound]).response).rejects.toThrow("Incomplete");
    await expect(exchange([...queries, { ...result, body: null }]).response).rejects.toThrow("Incomplete");
    await expect(exchange([queries[0], result], 0, { ...scope, catalogItemId: null }).response).rejects.toThrow(
      "Incomplete",
    );
    await expect(exchange([...queries, result, queries[0]]).response).rejects.toThrow("Unexpected");
    await expect(exchange([...queries, result], 1).response).rejects.toThrow("did not complete");
    await expect(exchange(queries).response).rejects.toThrow("did not complete");
  });
});
