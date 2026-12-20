import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { tcgplayerLiveExportHeader } from "@chase-sets/tcgplayer-market-observations/live-export";
import type { InventoryApiEnv } from "../../../api";
import { compareLedger, ledgerHeader, ledgerTemplate, parseLedger } from "../domain/ledger";
import { ledgerRoutes } from "./ledger-route";

const prefix = "ledger-v1,my-shop,2026-10-01T00:00:00Z,1,1,1,";
const row = prefix + "stock,id-1,1,MTG-1,Main,Magic,Raw,English,USD,4,2.50,,,";
const stock = parseLedger(ledgerHeader + "\n" + row).records[0]!;
const holding = { item: "i1", location: "Main", available: 4, skus: ["mtg-1", "other"] };
describe("switching inventory tools", () => {
  const portalHeader = tcgplayerLiveExportHeader.join(",");
  const portalRow =
    '12345,Magic,Set A,"Card, One",discarded title,1,Rare,Near Mint Foil,3.25,2.10,2.50,1.80,4,-2,4.2600,discarded photo';
  it("reads the My Store variant without substituting its reserve or price for marketplace stock", () => {
    const header = portalHeader.replace("Photo URL", "My Store Reserve Quantity,My Store Price,Photo URL");
    const data = portalRow.replace("discarded photo", "3,4.85,discarded photo");
    expect(parseLedger(header + "\n" + data)).toEqual(parseLedger(portalHeader + "\n" + portalRow));
    expect(() => parseLedger(portalHeader.replace(" Id", " ID") + "\n" + portalRow)).toThrow(
      expect.objectContaining({ reason: "portal-header" }),
    );
    expect(() => parseLedger(portalHeader + "\n")).toThrow(expect.objectContaining({ reason: "portal-empty" }));
    expect(() => parseLedger(ledgerHeader + "\n" + (row + "\n").repeat(1001))).toThrow(
      expect.objectContaining({ reason: "ledger-limit" }),
    );
  });
  it("requires a catalog match even for sold-out portal SKUs and reports a known empty target as zero", () => {
    const { records } = parseLedger(portalHeader + "\n" + portalRow);
    const sold = [{ ...records[0]!, quantity: 0 }];
    expect(compareLedger(sold, [], 0).units.unresolved).toBe(1);
    const target = { item: null, location: "", available: 0, skus: ["12345"] };
    expect(compareLedger(sold, [target], 0).units.agree).toBe(1);
    expect(compareLedger(records, [target], 0).differences).toMatchObject([
      { reason: "quantity", available: 0, expected: 4, item: null },
    ]);
  });
  it("keeps stocked discrepancies above a single bounded group of sold-out SKUs without links", () => {
    const card = parseLedger(portalHeader + "\n" + portalRow).records[0]!;
    const sold = Array.from({ length: 60 }, (_, index) => ({ ...card, quantity: 0, sku: String(100 + index) }));
    const alias = { item: null, location: "", available: 0, skus: ["500", "501"] };
    const rows = [...sold, ...alias.skus.map((sku) => ({ ...card, quantity: 0, sku })), card];
    expect(compareLedger(rows, [alias], 0)).toMatchObject({
      differenceCount: 63,
      differences: [{ sku: "12345" }, { sku: "500" }, { sku: "501" }],
      soldOutUnlinked: { count: 60, examples: ["100", "101", "102", "103", "104"] },
      units: { expected: 4, unresolved: 61 },
      next: null,
    });
    expect(compareLedger(sold, [], 0)).toMatchObject({ differenceCount: 60, differences: [], next: null });
  });
  it("preserves the provider SKU and current balance, never applying pending edits or retaining seller notes", () => {
    const file = portalHeader + "\r\n" + portalRow;
    const imported = parseLedger("\uFEFF" + file);
    expect(imported.run).toMatchObject({
      asOf: null,
      source: expect.stringMatching(/^tcgplayer\/[a-f0-9]{64}$/),
      records: 1,
    });
    expect(imported.records[0]).toMatchObject({
      sku: "12345",
      quantity: 4,
      price: "4.26",
      sourceCard: { title: "Card, One", condition: "Near Mint Foil", pending: -2 },
    });
    expect(JSON.stringify(imported)).not.toContain("discarded");
    expect(parseLedger(file + "\n")).toEqual(imported);
    expect(parseLedger(file.replace("4,-2", "5,-2")).run.source).not.toBe(imported.run.source);
    expect(compareLedger(imported.records, [], 0).differences[0]).toMatchObject({
      title: "Card, One",
      sku: "12345",
      reason: "unresolved",
    });
    expect(() => parseLedger(file + "\n" + portalRow)).toThrow();
    expect(() => parseLedger(file.replace("Photo URL", "Other"))).toThrow();
    expect(() => parseLedger(file.replace("12345,", "invalid,"))).toThrow();
    expect(() => parseLedger(file.replace("4.2600", "4.261"))).toThrow();
    expect(() => parseLedger(ledgerHeader + "\n" + row.replace("my-shop", imported.run.source))).toThrow();
  });

  it("excludes custom portal listings from the immutable ledger while retaining numeric stock", () => {
    const custom = portalRow.replace("12345,", "C-12345,");
    const imported = parseLedger([portalHeader, portalRow, custom].join("\n"));
    expect(imported.records).toHaveLength(1);
    expect(imported.records[0]?.sku).toBe("12345");
    expect(imported.run.records).toBe(1);
    expect(() => parseLedger([portalHeader, custom, custom].join("\n"))).toThrow(
      expect.objectContaining({ reason: "duplicate" }),
    );
  });
  it("accepts an unedited portal file larger than a ledger part and preserves unpriced stock", () => {
    const rows = Array.from({ length: 1001 }, (_, i) =>
      portalRow.replace("12345,", String(i + 1) + ",").replace("4.2600", ""),
    );
    const imported = parseLedger([portalHeader, ...rows].join("\n"));
    expect(imported.run.records).toBe(1001);
    expect(imported.records[1000]!.price).toBeNull();
  });
  it("keeps pending receipts, signed costs, history and unknown prices distinct from stock", () => {
    const input = [
      row.replace("2.50", ""),
      prefix + "pending,p-1,1,MTG-1,Main,Magic,Raw,English,USD,2,,estimated,-1.98,2026-09-01T00:00:00Z",
      prefix + "receipt,r-1,1,MTG-1,Main,Magic,Raw,English,USD,4,,unknown,,2026-09-02T00:00:00Z",
      prefix + "order,o-1,1,MTG-1,Main,Magic,Raw,English,USD,10,,,,2025-01-01T00:00:00Z",
    ];
    const { records } = parseLedger([ledgerHeader, ...input.map((r) => r.replace(",1,1,1,", ",1,1,4,"))].join("\n"));
    expect(records[0]!.price).toBeNull();
    expect(records[1]!.cost).toEqual({ kind: "estimated", totalAmount: "-1.98", currencyCode: "USD" });
    expect(records[2]!.cost).toEqual({ kind: "unknown" });
    expect(records[3]!.kind).toBe("order");
  });
  it.each([
    ledgerTemplate,
    ledgerHeader + ",email\n" + row + ",unsafe",
    ledgerHeader + "\n" + row.replace("ledger-v1", "v2"),
    ledgerHeader + "\n" + row.replace("stock", "shipment"),
    ledgerHeader + "\n" + row.replace("2.50", "-4"),
    ledgerHeader + "\n" + row.replace("2026-10-01", "2026-02-30"),
    ledgerHeader + "\n" + row.replace("MTG-1", "=1+1"),
    ledgerHeader + "\n" + row.replace("stock", "receipt"),
    ledgerHeader + "\n" + row.replace("4,2.50", "-4,2.50"),
  ])("rejects invalid or unexpected data %#", (value) => expect(() => parseLedger(value)).toThrow());
  it("compares every holding by exact location, preserves sold-out and never lets differences offset one another", () => {
    const result = compareLedger(
      [stock, { ...stock, sku: "sold", quantity: 0 }, { ...stock, sku: "MISSING", quantity: 2, price: null }],
      [
        holding,
        { ...holding, item: "i2", skus: ["sold"], available: 0 },
        { ...holding, item: "i3", location: "Back", available: 2 },
      ],
      0,
    );
    expect(result.units).toEqual({
      expected: 6,
      available: 6,
      agreeingUnits: 4,
      agree: 2,
      differ: 1,
      duplicated: 0,
      unresolved: 1,
    });
    expect(result.prices).toEqual({ unpriced: 1, unverified: 2 });
    expect(result.differences.map((d) => d.reason)).toEqual(["unresolved", "extra"]);
    expect(result.groups[0]).toMatchObject({
      game: "Magic",
      form: "Raw",
      language: "English",
      location: "Main",
      currency: "USD",
      expected: 6,
      available: 4,
    });
  });
  it("accepts zero against nothing but never equates an ambiguous holding with nothing", () => {
    const sold = { ...stock, quantity: 0 };
    expect(compareLedger([sold], [], 0)).toMatchObject({ differenceCount: 0, units: { agree: 1, agreeingUnits: 0 } });
    expect(compareLedger([sold], [holding, { ...holding, item: "second" }], 0).units.unresolved).toBe(1);
    const item = {
      ...holding,
      title: "Example card",
      options: ["Near Mint", "Foil"],
      language: "en",
      printing: "Set A",
      skus: ["MtG-1"],
    };
    expect(compareLedger([], [item], 0).differences[0]).toMatchObject({
      sku: "MtG-1",
      title: "Example card",
      options: ["Near Mint", "Foil"],
      item: "i1",
    });
  });
  it("keeps the group page independent from the difference page", () => {
    const rows = Array.from({ length: 27 }, (_, i) => ({ ...stock, location: "L" + i }));
    expect(compareLedger(rows, [], 25, 0)).toMatchObject({ nextGroup: 25, previous: 0, next: null, groupOffset: 0 });
    expect(compareLedger(rows, [], 0, 25)).toMatchObject({ next: 25, previousGroup: 0, nextGroup: null, offset: 0 });
  });
  it("does not choose between ambiguous matches or count an aliased holding twice", () => {
    const result = compareLedger([stock, { ...stock, sku: "other" }], [holding], 0);
    expect(result.units).toMatchObject({ agree: 0, duplicated: 2, available: 4 });
    expect(compareLedger([stock], [holding, { ...holding, item: "i2" }], 0).units.unresolved).toBe(1);
  });
  it("reports a difference past the first result page and includes it in the same grand total", () => {
    const holdings = Array.from({ length: 27 }, (_, i) => ({ ...holding, item: "i" + i, skus: ["a" + i] }));
    expect(compareLedger([], holdings, 0)).toMatchObject({ next: 25, differenceCount: 27, units: { available: 108 } });
    expect(compareLedger([], holdings, 25).differences).toHaveLength(2);
  });
  it("takes one repeatable, read-only snapshot even with a connection timeout configured", async () => {
    const statements: string[] = [];
    const app = new Hono<InventoryApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { accountId: "a", permissions: ["inventory.view"] });
      c.set("context", { audit: { forAccountId: "a" } } as never);
      await next();
    });
    const query = async (sql: string) => {
      statements.push(sql);
      return { rows: [] };
    };
    app.route(
      "/switching-tools",
      ledgerRoutes({
        idleInTransactionSessionTimeoutMillis: 5000,
        connect: async () => ({ query, release() {} }),
        query,
      }),
    );
    const response = await app.request("/switching-tools");
    expect(response.status).toBe(200);
    expect(statements).toEqual([
      "BEGIN ISOLATION LEVEL REPEATABLE READ",
      "SET LOCAL idle_in_transaction_session_timeout = '5000ms'",
      "SET TRANSACTION READ ONLY",
      expect.stringContaining("FROM inventory_switch_runs"),
      "COMMIT",
    ]);
  });
  it("refuses wrong-account and malformed files before touching storage", async () => {
    const app = new Hono<InventoryApiEnv>();
    app.use("*", async (c, next) => {
      c.set("actor", { accountId: "a", permissions: ["inventory.manage"] });
      c.set("context", { audit: { forAccountId: c.req.header("seller") } } as never);
      await next();
    });
    app.route("/switching-tools", ledgerRoutes({} as never));
    const post = (seller: string, body = "invalid") =>
      app.request("/switching-tools", {
        method: "POST",
        headers: { seller, "Content-Type": "text/csv", "Inventory-Mutation-Attempt": crypto.randomUUID() },
        body,
      });
    expect((await post("b")).status).toBe(403);
    expect((await post("a")).status).toBe(400);
    const over = await post("a", "x".repeat(8 * 1024 * 1024 + 1));
    expect(over.status).toBe(413);
    expect(await over.json()).toMatchObject({ error: { reason: "file-limit" } });
    const refused = await post("a", ledgerHeader + "\n" + row.replace("4,2.50", "-2,2.50"));
    expect(await refused.json()).toMatchObject({ error: { row: 2, reason: "quantity" } });
    expect(app.routes.filter((route) => route.method === "POST")).toHaveLength(2);
  });
});
