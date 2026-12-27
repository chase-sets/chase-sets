import { afterEach, describe, expect, it, vi } from "vitest";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { testContext } from "../../connections/tests/test-support";
import { createTcgplayerAccountClosure } from "../api/tcgplayer";

const closedAt = new Date("2026-12-25T08:00:00.000Z");

describe("TCGplayer account closure", () => {
  afterEach(() => vi.restoreAllMocks());

  function fixture(
    input: Readonly<{
      connections?: readonly { connection_id: string; ended: boolean }[];
      stored?: Readonly<Record<string, number>>;
      unrecorded?: readonly Record<string, unknown>[];
      batchRows?: number;
      maxBatches?: number;
    }> = {},
  ) {
    const left = new Map(Object.entries(input.stored ?? {}));
    const statements: { sql: string; params: readonly unknown[] }[] = [];
    const query = vi.fn(async (sql: string, params: readonly unknown[] = []) => {
      statements.push({ sql, params });
      if (sql.includes("'channels.connection.connected'")) return { rows: input.connections ?? [] };
      if (sql.includes("AS orders")) return { rows: input.unrecorded ?? [] };
      if (sql.includes("AS cleared")) return { rows: [{ cleared: true }] };
      const table = /^DELETE FROM (\w+)/.exec(sql)?.[1];
      if (!table) return { rows: [] };
      const rowCount = Math.min(left.get(table) ?? 0, input.batchRows ?? 10);
      left.set(table, (left.get(table) ?? 0) - rowCount);
      return { rows: [], rowCount };
    });
    const db = { query, connect: vi.fn() } as unknown as PgTransactionalPool;
    const transaction = vi.fn(async (_keys: readonly string[], work: (db: PgTransactionalPool) => Promise<unknown>) =>
      work(db),
    );
    const disconnect = vi.fn(async () => ({}));
    const part = createTcgplayerAccountClosure({
      db,
      connectionEpochs: { source: vi.fn(), transaction } as never,
      connectorFeed: { disconnectChannelConnectionInTransaction: disconnect as never },
      context: () => testContext,
      batchRows: input.batchRows ?? 10,
      maxBatches: input.maxBatches ?? 1000,
    });
    const deletes = () =>
      statements.flatMap(({ sql, params }) => {
        const table = /^DELETE FROM (\w+)/.exec(sql)?.[1];
        return table ? [{ table, params }] : [];
      });
    return { part, db, transaction, disconnect, statements, deletes, left };
  }

  it("closes the account to TCGplayer data in the caller's transaction", async () => {
    const f = fixture();
    const query = vi.fn(async (sql: string) => ({ rows: sql.includes("FOR UPDATE") ? [{ closed: false }] : [] }));
    await f.part.refuse({ query } as never, "acc_seller", closedAt);
    expect(query.mock.calls.at(-1)).toEqual([expect.stringContaining("closed_at=COALESCE"), ["acc_seller", closedAt]]);
    expect(f.statements).toEqual([]);
  });

  it("ends each live connection under its own lock, without repeating one the seller ended", async () => {
    const f = fixture({
      connections: [
        { connection_id: "chn_ended", ended: true },
        { connection_id: "chn_a", ended: false },
        { connection_id: "chn_b", ended: false },
      ],
    });
    await f.part.clear("acc_seller");
    expect(f.transaction.mock.calls.map(([keys]) => keys)).toEqual([["connection/chn_a"], ["connection/chn_b"]]);
    expect(f.disconnect.mock.calls).toEqual(
      ["chn_a", "chn_b"].map((connectionId) => [
        f.db,
        { accountId: "acc_seller", connectionId },
        testContext,
        "unconfirmed",
      ]),
    );
    // Data of a connection the seller already ended goes too.
    for (const { table, params } of f.deletes())
      expect(params, table).toEqual(
        /history(_revisions|_files)?$/.test(table) ? ["acc_seller"] : [["chn_ended", "chn_a", "chn_b"]],
      );
  });

  it("deletes the buyer addresses, inventory copies and order history, children first", async () => {
    const f = fixture({ connections: [{ connection_id: "chn_a", ended: true }] });
    await f.part.clear("acc_seller");
    const tables = f.deletes().map((entry) => entry.table);
    expect(tables).toEqual(
      expect.arrayContaining([
        "channel_connector_inbound_payloads",
        "channel_inventory_snapshot_rows",
        "channel_inventory_snapshots",
        "channel_order_history",
        "channel_order_history_revisions",
        "channel_order_history_members",
        "channel_order_history_scans",
        "channel_order_history_files",
      ]),
    );
    expect(tables.indexOf("channel_inventory_snapshot_rows")).toBeLessThan(
      tables.indexOf("channel_inventory_snapshots"),
    );
    // Recorded sales, orders and receipts are not this closure's to delete.
    for (const kept of [
      "channel_order_observations",
      "channel_fulfillment_orders",
      "channel_connector_inbound_events",
      "channel_outbound_operations",
      "channel_tracking_writeback_operations",
      "channel_sync_runs",
    ])
      expect(tables).not.toContain(kept);
  });

  it("goes on with the other connections when one cannot be ended", async () => {
    const f = fixture({
      connections: [
        { connection_id: "chn_a", ended: false },
        { connection_id: "chn_b", ended: false },
      ],
    });
    f.disconnect.mockRejectedValueOnce(new Error("no route"));
    await expect(f.part.clear("acc_seller")).rejects.toThrow("no route");
    expect(f.disconnect).toHaveBeenCalledTimes(2);
    const payloads = f.deletes().filter((entry) => entry.table === "channel_connector_inbound_payloads");
    expect(payloads.map((entry) => entry.params)).toEqual([[["chn_b"]]]);
  });

  it("deletes in batches and asks for another delivery when much is left", async () => {
    const f = fixture({
      connections: [{ connection_id: "chn_a", ended: true }],
      stored: { channel_inventory_snapshot_rows: 95 },
      batchRows: 10,
      maxBatches: 8,
    });
    const error = await f.part.clear("acc_seller").catch((caught: unknown) => caught);
    expect(isTransientProjectionError(error)).toBe(true);
    expect(f.deletes()).toHaveLength(8);
    expect(f.left.get("channel_inventory_snapshot_rows")).toBeGreaterThan(0);
  });

  it("logs how many orders were never read here, without saying which", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = fixture({
      connections: [{ connection_id: "chn_a", ended: true }],
      unrecorded: [{ connection_id: "chn_a", orders: 2 }],
    });
    await f.part.clear("acc_seller");
    expect(warn.mock.calls).toEqual([
      ["[channels] an account closure forgets unread TCGplayer orders", { connectionId: "chn_a", orders: 2 }],
    ]);
    const order = f.statements.map(({ sql }) => sql);
    expect(order.findIndex((sql) => sql.includes("AS orders"))).toBeLessThan(
      order.findIndex((sql) => sql.startsWith("DELETE FROM")),
    );
  });

  it("is not clear while a connection is live, however little data is left", async () => {
    await expect(
      fixture({ connections: [{ connection_id: "chn_a", ended: false }] }).part.cleared("acc_seller"),
    ).resolves.toBe(false);
    await expect(
      fixture({ connections: [{ connection_id: "chn_a", ended: true }] }).part.cleared("acc_seller"),
    ).resolves.toBe(true);
  });
});
