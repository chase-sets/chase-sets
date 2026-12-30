import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { createChannelConnectionRuntime } from "../../connections/api/runtime";
import {
  activateFixture,
  connectFixture,
  createConnectionHarness,
  testContext,
} from "../../connections/tests/test-support";
import { persistTcgplayerExportSnapshot } from "../../tcgplayer-csv/api/runtime";
import { parseTcgplayerFullExport } from "../../tcgplayer-csv/domain/csv";
import { recordHistoryFile } from "../../tcgplayer-orders/read-model/history";

describe("a closed account", () => {
  function connections() {
    const memory = createInMemoryEventStore();
    let closed = false;
    const accountClosed = vi.fn(async () => closed);
    const services = createChannelConnectionRuntime(
      { eventStore: memory.eventStore, db: { query: async () => ({ rows: [] }) }, accountClosed },
      createConnectionHarness().ports,
    );
    const events = () => memory.readAllEvents().map((event) => event.eventType);
    return { services, accountClosed, events, close: () => (closed = true) };
  }

  it("connects no new channel", async () => {
    const f = connections();
    f.close();
    await expect(connectFixture(f.services)).rejects.toMatchObject({ code: "invalid-transition" });
    expect(f.accountClosed).toHaveBeenCalledWith("acc_owner");
    expect(f.events()).toEqual([]);
  });

  it("cannot activate a connection made just before it closed, but can still end it", async () => {
    const f = connections();
    await connectFixture(f.services);
    f.close();
    await expect(activateFixture(f.services)).rejects.toMatchObject({ code: "invalid-transition" });
    await f.services.disconnectChannelConnection({ accountId: "acc_owner", connectionId: "connection_1" }, testContext);
    expect(f.events()).toEqual(["channels.connection.connected", "channels.connection.disconnected"]);
  });

  it("imports no order history", async () => {
    const query = vi.fn(async (sql: string) => ({ rows: sql.includes("FOR UPDATE") ? [{ closed: true }] : [] }));
    await expect(recordHistoryFile({ query }, "acc_owner", [], "attempt", "digest")).resolves.toBeNull();
    expect(query.mock.calls.map(([sql]) => sql).join("\n")).not.toContain("channel_order_history");
  });
});

describe("an inventory export for a connection that ended", () => {
  const parsed = parseTcgplayerFullExport(
    {
      surface: "staged",
      csv: "TCGplayer Id,Condition,Total Quantity,Add to Quantity,TCG Marketplace Price\r\n90000001,Near Mint,1,0,0.26",
    },
    { maxRecords: 1 },
  );
  function store(endedOnRead: number) {
    let reads = 0;
    const statements: string[] = [];
    const query = vi.fn(async (sql: string) => {
      statements.push(sql);
      if (sql.includes("'channels.connection.disconnected'"))
        return { rows: ++reads >= endedOnRead ? [{ "?column?": 1 }] : [] };
      return { rows: sql.includes("next_generation") ? [{ next_generation: 1 }] : [] };
    });
    if (parsed.kind !== "parsed") throw new Error("The export did not parse.");
    const at = "2026-12-25T08:00:00.000Z";
    const stored = persistTcgplayerExportSnapshot(
      { query },
      {
        snapshotId: "snapshot_late",
        connectionId: "chn_ended",
        surface: "staged",
        parsed,
        ingestedAt: at,
        capturedAt: at,
        capturedAtSource: "ingest",
      },
    );
    return { stored, statements };
  }

  it("stores nothing", async () => {
    const f = store(1);
    await expect(f.stored).resolves.toBeNull();
    expect(f.statements.filter((sql) => sql.includes("INSERT"))).toEqual([]);
  });

  it("undoes its rows when the connection ends while they are stored", async () => {
    const f = store(2);
    await expect(f.stored).rejects.toThrow("ended while its snapshot was stored");
    const rows = f.statements.findIndex((sql) => sql.includes("INSERT INTO channel_inventory_snapshot_rows"));
    expect(rows).toBeGreaterThan(0);
    expect(f.statements.slice(rows + 1)).toEqual([
      expect.stringContaining("FOR SHARE"),
      expect.stringContaining("'channels.connection.disconnected'"),
    ]);
  });

  it("stores its rows while the connection lives", async () => {
    await expect(store(3).stored).resolves.toMatchObject({ snapshotId: "snapshot_late", parsedRowCount: 1 });
  });
});
