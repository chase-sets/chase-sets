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

/** What node-postgres sends for a scalar or object bind (its prepareValue). */
function sent(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) throw new Error("array bind");
  return JSON.stringify(value);
}

/** JSON text with object keys sorted. The native plan sorts by UTF-8 bytes; for the ASCII, non-numeric keys below this is the same order. */
function sortedKeys(text: string): string {
  return JSON.stringify(JSON.parse(text), (_key, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  );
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

/** Runs the incumbent handler on a fact read from stored JSON text. */
async function incumbent(input: ReturnType<typeof fact>) {
  const db = new RecordingDb();
  await buildInventoryChannelStockAllocationProjectionHandlers(db)[EVENT_TYPE]?.(input);
  expect(db.calls).toHaveLength(1);
  return db.calls[0]!;
}

describe("Inventory channel stock allocation native plan", () => {
  const binary = process.env.INVENTORY_CHANNEL_ALLOCATION_PROJECTION_PARITY_BINARY;

  it.skipIf(binary === undefined)("matches the incumbent handler's statement and binds", async () => {
    if (!binary || !isAbsolute(binary)) throw new Error("Expected an absolute projection parity binary path.");
    const at = "2026-12-01T00:00:00.000Z";
    // Raw number text that JSON.parse reads as its nearest double, spliced in
    // so both sides read exactly the same stored JSON.
    const raw = {
      __near: "0.9259338926496359",
      __sum: "0.30000000000000004",
      __tiny: "5e-324",
      __big: "9007199254740993",
      __wide: "18446744073709551617",
      __exp: "1e21",
      __negzero: "-0",
    };
    const cases: ReadonlyArray<unknown> = [
      { accountId: "acc_1", inventoryItemId: "inv_1", mode: "shared-pool", partitions: [], setAt: at },
      {
        accountId: "acc_1",
        inventoryItemId: "inv_1",
        mode: "partitioned",
        partitions: [
          { quantity: 2.0, channel: "ebay", note: 'say "hi"\n\u0001' },
          { ratio: "__near", channel: "tcgplayer", quantity: "__exp", sum: "__sum" },
          { tiny: "__tiny", big: "__big", wide: "__wide", nested: { z: 1, a: [true, null, "__negzero"] } },
        ],
        setAt: at,
      },
      { accountId: null, mode: 7, partitions: null, setAt: { at: true } },
      {},
    ];
    const facts = [
      ...cases.map((data, index) => fact(EVENT_TYPE, index + 1, data)),
      fact("inventory.unrelated", 9, {}),
    ];
    let stored = JSON.stringify(facts);
    for (const [marker, text] of Object.entries(raw)) stored = stored.split(`"${marker}"`).join(text);
    const inputs = JSON.parse(stored) as Array<ReturnType<typeof fact>>;
    const compiled = JSON.parse(
      execFileSync(binary, [], { input: stored, encoding: "utf8", timeout: 10_000, maxBuffer: 128 * 1024 }),
    ) as Planned[];

    expect(Object.keys(buildInventoryChannelStockAllocationProjectionHandlers(new RecordingDb()))).toEqual([
      EVENT_TYPE,
    ]);
    for (const [index] of cases.entries()) {
      const call = await incumbent(inputs[index]!);
      const native = compiled[index] as { Ok: { sql: string; values: Array<string | null> } };
      expect(native.Ok.sql).toBe(call.sql);
      const expected = call.values.map(sent);
      // jsonb keeps no member order, so only the partitions text's key order may differ.
      if (expected[3] !== null) expected[3] = sortedKeys(expected[3]!);
      expect(native.Ok.values).toEqual(expected);
    }
    expect(compiled[cases.length]).toEqual({ Ok: null });
  });

  it.skipIf(binary === undefined)("stalls where the incumbent stalls or binds an array", async () => {
    if (!binary || !isAbsolute(binary)) throw new Error("Expected an absolute projection parity binary path.");
    const arrayMode = fact(EVENT_TYPE, 1, { accountId: "acc_1", inventoryItemId: "inv_1", mode: ["shared-pool"] });
    // The incumbent's page read refuses a payload that is not a JSON object
    // before any handler runs; the native plan refuses it too.
    const nonObjects = [null, [], "set", 4].map((data, index) => fact(EVENT_TYPE, index + 2, data));
    const compiled = JSON.parse(
      execFileSync(binary, [], {
        input: JSON.stringify([arrayMode, ...nonObjects]),
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 128 * 1024,
      }),
    ) as Planned[];

    // node-postgres would bind this array as a PostgreSQL array literal; the
    // native plan refuses rather than reproduce that.
    const call = await incumbent(arrayMode);
    expect(Array.isArray(call.values[2])).toBe(true);
    expect(compiled[0]).toEqual({ Err: 'ArrayBind("mode")' });
    expect(compiled.slice(1)).toEqual(nonObjects.map(() => ({ Err: "Data" })));
  });
});
