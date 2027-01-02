import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import {
  assertSetBrowseParityDatabase,
  readRustBrowseSet,
  readSetBrowseParityStatement,
  setBrowseParityReadSteps,
  setBrowseParityTarget,
} from "./set-browse-parity.test-support";

const owner = "discovery_set_browse_parity";
const marker = "a".repeat(64);
const secret = "b".repeat(64);
const fixture = `postgresql://${owner}:${secret}@127.0.0.1:55439/${owner}`;
const binary = resolve("set_browse_parity");

it("requires every opt-in and binds the dedicated loopback URL before opening a pool", () => {
  expect(setBrowseParityTarget()).toBeUndefined();
  expect(setBrowseParityTarget(fixture, marker, binary)).toEqual({ url: fixture, marker, binary });
  expect(() => setBrowseParityTarget(fixture)).toThrow();
  expect(() => setBrowseParityTarget(fixture, "wrong-marker", binary)).toThrow();
  expect(() => setBrowseParityTarget(fixture, marker, "relative-binary")).toThrow();

  for (const wrong of [
    fixture.replace("127.0.0.1", "localhost"),
    fixture.replace("127.0.0.1", "203.0.113.2"),
    fixture.replace(":55439", ""),
    fixture.replace(":55439", ":5432"),
    fixture.replace(`/${owner}`, "/other_database"),
    fixture.replace(`${owner}:`, "another_owner:"),
    `${fixture}?application_name=unknown`,
  ]) {
    expect(() => setBrowseParityTarget(wrong, marker, binary)).toThrow();
  }
});

it("rejects a foreign marker before checking for an empty fixture", async () => {
  const query = vi.fn().mockResolvedValueOnce({ rows: [{ identity: false }] });
  await expect(assertSetBrowseParityDatabase({ query }, marker)).rejects.toThrow("unbound");
  expect(query).toHaveBeenCalledTimes(1);
  expect(query.mock.calls[0]?.[1]).toEqual([owner, `discovery-set-browse-parity:${marker}`]);
});

it("requires a locked, unused fixture even after identity matches", async () => {
  for (const failed of ["locked", "namespaces", "relations", "extensions"]) {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ identity: true }] })
      .mockResolvedValueOnce({
        rows: [{ locked: true, namespaces: true, relations: true, extensions: true, [failed]: false }],
      });
    await expect(assertSetBrowseParityDatabase({ query }, marker)).rejects.toThrow("claimed or nonempty");
    expect(query).toHaveBeenCalledTimes(2);
  }
  const query = vi
    .fn()
    .mockResolvedValueOnce({ rows: [{ identity: true }] })
    .mockResolvedValueOnce({ rows: [{ locked: true, namespaces: true, relations: true, extensions: true }] });
  await expect(assertSetBrowseParityDatabase({ query }, marker)).resolves.toBeUndefined();
});

it("binds list lookahead, exact count and only the visible item IDs for market hydration", () => {
  const match = {
    referenceId: "ref_set",
    typeKey: "set",
    batches: [["ref_set"]],
    visibleItemIds: ["visible"],
  } as const;
  const plan = (visibleItemIds: readonly string[]) =>
    setBrowseParityReadSteps({ slug: "fixture-set", match: { ...match, visibleItemIds } }).map(({ kind, params }) => [
      kind,
      params,
    ]);
  expect(plan(match.visibleItemIds)).toEqual([
    ["lookup", ["fixture-set", ["set", "expansion"]]],
    ["printings", [["3:setref_set"]]],
    ["references", [["ref_set"]]],
    ["sections", ["ref_set", ["set", "expansion"]]],
    ["grid-list", ["active", "set", ["ref_set"], 61]],
    ["grid-count", ["active", "set", ["ref_set"]]],
    ["grid-market", [["visible"]]],
  ]);
  expect(plan([])).toEqual(plan(match.visibleItemIds).slice(0, -1));
});

it("refuses SQL drift, wrong read phase and a widened bind before executing a grid statement", async () => {
  const query = vi.fn().mockResolvedValue({ rows: [{ count: "62" }] });
  const sql = "SELECT $1::text AS count";
  const packet = { kind: "grid-count", sql, params: ["62"] };
  const step = { kind: packet.kind, digest: createHash("sha256").update(sql).digest("hex"), params: packet.params };
  for (const invalid of [
    { ...packet, sql: `${sql} LIMIT 1` },
    { ...packet, kind: "grid-list" },
    { ...packet, params: ["62", "extra"] },
  ]) {
    await expect(readSetBrowseParityStatement({ query }, step, invalid)).rejects.toThrow("Refused unexpected");
  }
  expect(query).not.toHaveBeenCalled();
  await expect(readSetBrowseParityStatement({ query }, step, packet)).resolves.toEqual([{ count: "62" }]);
  expect(query).toHaveBeenCalledExactlyOnceWith(sql, ["62"]);
});

const comparisonBinary = process.env.DISCOVERY_SET_BROWSE_PARITY_BINARY;
it.skipIf(comparisonBinary === undefined)(
  "assembles a 60-item Corten grid from raw search rows without a database",
  async () => {
    if (!comparisonBinary) throw new Error("Expected the exact Set Browse fixture executable.");
    const slug = "fixture-set";
    const reference = {
      reference_record_id: "ref_fixture",
      type_key: "set",
      key: "fixture",
      slug,
      name: "Fixture Set",
      status: "active",
      attributes: {},
      relationships: [],
      updated_at: "2026-01-02 00:00:00+00",
    };
    const rows = Array.from({ length: 61 }, (_, i) => ({
      catalog_item_id: `card_${i}`,
      title: `Card ${i}`,
      updated_at: "2026-01-02T00:00:00.000Z",
      lowest_price_amount: null,
      lowest_price_currency_code: null,
      visible_quantity: 0,
    }));
    const visibleItemIds = rows.slice(0, 60).map((row) => row.catalog_item_id);
    const marketSummary = {
      lowest_price_amount: "10.00",
      lowest_price_currency_code: "USD",
      active_listing_count: 1,
      total_visible_quantity: 1,
    };
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [reference] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [reference] })
      .mockResolvedValueOnce({ rows })
      .mockResolvedValueOnce({ rows: [{ count: "62" }] })
      .mockResolvedValueOnce({ rows: [{ catalog_catalog_item_id: "card_0", ...marketSummary }] });
    const response = await readRustBrowseSet(
      comparisonBinary,
      { query },
      { slug, match: { referenceId: "ref_fixture", typeKey: "set", batches: [["ref_fixture"]], visibleItemIds } },
      { method: "GET", path: `/api/marketplace/sets/${slug}` },
    );
    expect(query).toHaveBeenCalledTimes(6);
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({
      slug,
      item_count: 62,
      items: rows.slice(0, 60).map(({ catalog_item_id, title, updated_at }, i) => ({
        catalog_item_id,
        title,
        updated_at,
        market_summary: i === 0 ? marketSummary : null,
      })),
    });
    const result = JSON.parse(response.body) as { items: Record<string, unknown>[] };
    expect(result.items).toHaveLength(60);
    expect(result.items[0]).not.toHaveProperty("lowest_price_amount");
    expect(result.items[0]).not.toHaveProperty("visible_quantity");
  },
);
