import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryable, PgQueryResult } from "@chase-sets/event-core-postgres";
import { describe, expect, it } from "vitest";
import { buildInventoryChannelStockAllocationProjectionHandlers } from "./projection";

const EVENT_TYPE = "inventory.channel-stock-allocation.set";

function fact(type: string, streamVersion: number, data: unknown) {
  return buildTransportEvent(type, data as Record<string, unknown>, {
    id: `evt_${streamVersion}`,
    streamId: "inventory.channel-stock-allocation-inv_1",
    streamVersion,
    globalPosition: String(streamVersion),
    tenantId: "tnt_1",
    audit: { performedByUserId: "usr_1", forAccountId: "acc_1" },
    timing: { occurredAt: "2026-12-01T00:00:00.000Z", recordedAt: "2026-12-01T00:00:00.000Z" },
  });
}

/** What node-postgres sends for a bind (its prepareValue), for the shapes these facts carry. */
function sent(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) throw new Error("array bind");
  return JSON.stringify(value);
}

class RecordingDb implements PgQueryable {
  public readonly calls: Array<{ sql: string; values: readonly unknown[] }> = [];

  async query<Row = Record<string, unknown>>(
    sql: string,
    values: readonly unknown[] = [],
  ): Promise<PgQueryResult<Row>> {
    this.calls.push({ sql, values });
    return { rows: [], rowCount: 1 };
  }
}

type Planned = { Ok: { sql: string; values: Array<string | null> } | null } | { Err: string };

describe("Inventory channel stock allocation native plan", () => {
  const binary = process.env.INVENTORY_CHANNEL_ALLOCATION_PROJECTION_PARITY_BINARY;

  it.skipIf(binary === undefined)("matches the incumbent handler's statement and binds", async () => {
    if (!binary || !isAbsolute(binary)) throw new Error("Expected an absolute projection parity binary path.");
    const at = "2026-12-01T00:00:00.000Z";
    const cases: ReadonlyArray<unknown> = [
      { accountId: "acc_1", inventoryItemId: "inv_1", mode: "shared-pool", partitions: [], setAt: at },
      {
        accountId: "acc_1",
        inventoryItemId: "inv_1",
        mode: "partitioned",
        partitions: [
          { channel: "ebay", quantity: 2.0, note: 'say "hi"\n' },
          { channel: "tcgplayer", quantity: 1e21, ratio: 0.1 },
        ],
        setAt: at,
      },
      { accountId: null, mode: 7, partitions: null, setAt: { at: true } },
      {},
    ];
    const inputs = cases.map((data, index) => fact(EVENT_TYPE, index + 1, data));
    const compiled = JSON.parse(
      execFileSync(binary, [], {
        input: JSON.stringify([...inputs, fact("inventory.unrelated", 9, {}), fact(EVENT_TYPE, 10, null)]),
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 128 * 1024,
      }),
    ) as Planned[];

    const handlers = buildInventoryChannelStockAllocationProjectionHandlers(new RecordingDb());
    expect(Object.keys(handlers)).toEqual([EVENT_TYPE]);
    for (const [index, input] of inputs.entries()) {
      const db = new RecordingDb();
      await buildInventoryChannelStockAllocationProjectionHandlers(db)[EVENT_TYPE]?.(input);
      expect(db.calls).toHaveLength(1);
      const [call] = db.calls;
      const native = compiled[index] as { Ok: { sql: string; values: Array<string | null> } };
      expect(native.Ok.sql).toBe(call?.sql);
      const values = native.Ok.values;
      // The partitions bind is JSON text; compare it as PostgreSQL's jsonb would.
      expect(values.map((v, i) => (i === 3 && v !== null ? JSON.parse(v) : v))).toEqual(
        call?.values.map((v, i) => {
          const text = sent(v);
          return i === 3 && text !== null ? JSON.parse(text) : text;
        }),
      );
    }
    expect(compiled[inputs.length]).toEqual({ Ok: null });
    // The incumbent throws reading a property of null data; the native plan refuses.
    await expect(
      buildInventoryChannelStockAllocationProjectionHandlers(new RecordingDb())[EVENT_TYPE]?.(
        fact(EVENT_TYPE, 10, null),
      ),
    ).rejects.toThrow(TypeError);
    expect(compiled[inputs.length + 1]).toEqual({ Err: "Data" });
  });
});
