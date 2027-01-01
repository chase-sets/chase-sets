import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { PgQueryResult, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ParsedTcgplayerExport } from "../../tcgplayer-csv/domain/contracts";
import { parseTcgplayerFullExport } from "../../tcgplayer-csv/domain/csv";
import { tcgplayerLiveExportHeader } from "../../tcgplayer-csv/domain/profile";
import { createTcgplayerLiveExportSnapshotRuntime } from "../api/runtime";
import { listedSkus, type LiveExportSkuLinkPort } from "../domain/listed-skus";

function exportPayload(rows: readonly Record<string, string>[]) {
  const csv = [
    tcgplayerLiveExportHeader.join(","),
    ...rows.map((values) => tcgplayerLiveExportHeader.map((column) => values[column] ?? "").join(",")),
  ].join("\n");
  const parsed = parseTcgplayerFullExport({ surface: "live", csv }, { maxRecords: 10 });
  if (parsed.kind !== "parsed") throw new Error("invalid fixture");
  return {
    parsed,
    fileSha256: createHash("sha256").update(csv).digest("hex"),
    capturedAt: "2026-12-22T05:18:44.000Z",
  };
}
const listed = (id: string, overrides: Record<string, string> = {}) => ({
  "TCGplayer Id": id,
  "Product Line": "Pokemon",
  "Set Name": "Prismatic Evolutions",
  "Product Name": "Eevee ex",
  Number: "167/131",
  Condition: "Near Mint Holofoil",
  "Total Quantity": "1",
  "Add to Quantity": "0",
  "TCG Marketplace Price": "1.00",
  ...overrides,
});

type Export = Readonly<{ connectionId: string; sequence: string; payload: unknown }>;
/** Answers only the statements that open links; no connection has an export left to snapshot. */
function linksDb(exports: readonly Export[]) {
  const noted = new Map<string, string>();
  const result = <Row>(rows: Row[]): PgQueryResult<Row> => ({ rows, rowCount: rows.length });
  const query = async (sql: string, values: readonly unknown[] = []) => {
    if (sql.includes("pairing.sku_reads_granted"))
      return result(
        exports
          .filter((item) => BigInt(item.sequence) > BigInt(noted.get(item.connectionId) ?? "0"))
          .map((item) => ({
            connection_id: item.connectionId,
            account_id: `acc_${item.connectionId}`,
            provider_event_id: `event-${item.sequence}`,
            admitted_sequence: item.sequence,
          })),
      );
    if (sql.startsWith("SELECT payload FROM channel_connector_inbound_payloads"))
      return result(
        exports
          .filter((item) => `event-${item.sequence}` === values[0] && item.payload !== null)
          .map((item) => ({ payload: item.payload })),
      );
    if (sql.includes("INSERT INTO channel_live_export_consumer (connection_id,links_noted_sequence)")) {
      noted.set(String(values[0]), String(values[1]));
      return result([]);
    }
    if (sql.includes("(connection_id,links_tried_at)")) return result([]);
    if (sql.includes("last_scanned_at NULLS FIRST")) return result([]);
    throw new Error(`unexpected query: ${sql}`);
  };
  return { noted, db: { query } as unknown as PgTransactionalPool };
}
const runtime = (db: PgTransactionalPool, noteListed?: LiveExportSkuLinkPort) =>
  createTcgplayerLiveExportSnapshotRuntime({
    db,
    readAdmittedConnectorInboundEvents: async () => {
      throw new Error("unexpected inbound read");
    },
    resolveConnectorPolicy: async () => ({ maxIngestBytes: 1_000_000, maxIngestRecords: 100 }),
    ...(noteListed ? { noteListed } : {}),
  });
const port = () => vi.fn<LiveExportSkuLinkPort>(async () => ({ opened: 1 }));

describe("links for the SKUs an export lists", () => {
  it("gives Inventory each newest export once, leaving out rows it would refuse", async () => {
    const payload = exportPayload([
      listed("7001"),
      listed("7002", { "Product Name": "x".repeat(257) }),
      listed("7003", { Condition: "Near Mint" }),
      listed("7003", { Condition: "Lightly Played" }),
    ]);
    const { db, noted } = linksDb([{ connectionId: "one", sequence: "42", payload }]);
    const noteListed = port();
    const consumer = runtime(db, noteListed);
    expect(await consumer.consumeDueConnections()).toBe(0);
    expect(await consumer.consumeDueConnections()).toBe(0);
    expect(noteListed.mock.calls).toEqual([
      [
        {
          accountId: "acc_one",
          connectionId: "one",
          exportSequence: "42",
          listings: [
            {
              skuId: "7001",
              listing: {
                productLine: "Pokemon",
                setName: "Prismatic Evolutions",
                productName: "Eevee ex",
                number: "167/131",
                condition: "Near Mint Holofoil",
              },
              inStock: true,
            },
          ],
        },
      ],
    ]);
    expect(noted.get("one")).toBe("42");
  });

  it("says which SKUs are in stock", async () => {
    const payload = exportPayload([
      listed("7001", { "Total Quantity": "0" }),
      listed("7002", { "Total Quantity": "3" }),
    ]);
    const { db } = linksDb([{ connectionId: "one", sequence: "42", payload }]);
    const noteListed = port();
    await runtime(db, noteListed).consumeDueConnections();
    expect(noteListed.mock.calls[0]![0].listings.map(({ skuId, inStock }) => [skuId, inStock])).toEqual([
      ["7001", false],
      ["7002", true],
    ]);
  });

  it("counts a SKU in two rows as in stock when either row has a quantity", () => {
    const row = (sku: string, totalQuantity: number) => ({
      externalKey: `product:${sku}`,
      totalQuantity,
      referenceColumns: {
        "Product Line": "Pokemon",
        "Set Name": "Base Set",
        "Product Name": "Pikachu",
        Number: "58/102",
        Condition: "Near Mint",
      },
    });
    const rows = [row("7001", 2), row("7001", 0), row("7002", 0), row("7002", 1), row("7003", 0), row("7003", 0)];
    const skus = listedSkus({ rows } as unknown as ParsedTcgplayerExport);
    expect(skus.map(({ skuId, inStock }) => [skuId, inStock])).toEqual([
      ["7001", true],
      ["7002", true],
      ["7003", false],
    ]);
  });

  it("reports a failure, still links the other connections, and offers the failed export again", async () => {
    const payload = exportPayload([listed("7001")]);
    const { db, noted } = linksDb([
      { connectionId: "one", sequence: "1", payload },
      { connectionId: "two", sequence: "2", payload },
    ]);
    const noteListed = port();
    noteListed.mockRejectedValueOnce(new Error("inventory down"));
    const consumer = runtime(db, noteListed);
    await expect(consumer.consumeDueConnections()).rejects.toThrow("inventory down");
    expect([...noted]).toEqual([["two", "2"]]);
    expect(await consumer.consumeDueConnections()).toBe(0);
    expect(noteListed.mock.calls.map(([input]) => input.connectionId)).toEqual(["one", "two", "one"]);
    expect(noted.get("one")).toBe("1");
  });

  it("passes an expired export without asking Inventory, and links nothing without the port", async () => {
    const expired = linksDb([{ connectionId: "one", sequence: "1", payload: null }]);
    const noteListed = port();
    await runtime(expired.db, noteListed).consumeDueConnections();
    expect(noteListed).not.toHaveBeenCalled();
    expect(expired.noted.get("one")).toBe("1");

    const unlinked = linksDb([{ connectionId: "one", sequence: "1", payload: exportPayload([listed("7001")]) }]);
    expect(await runtime(unlinked.db).consumeDueConnections()).toBe(0);
    expect(unlinked.noted.size).toBe(0);
  });
});
