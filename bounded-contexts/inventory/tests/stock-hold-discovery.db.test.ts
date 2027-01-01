import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  createMultiContextTestSnapshots,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as inventoryModule } from "..";
import { loadInventoryStockHolds } from "../support/runtime-support/stock-history";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for database tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

/** What the search has to find, said in one condition. It reads every Hold of the tenant. */
const wanted = `SELECT DISTINCT stream_id FROM event_store_events
  WHERE tenant_id = $1 AND stream_context_name = 'inventory' AND stream_category = 'inventory.hold'
    AND (payload ->> 'itemId' = $3 OR
      NOT EXISTS (SELECT 1 FROM event_store_events AS placement
        WHERE placement.stream_id = event_store_events.stream_id
          AND placement.event_type = 'inventory.hold.placed') OR
      (payload ->> 'accountId' = $2 AND event_type = 'inventory.hold.placed' AND NOT (payload ? 'itemId')))
  ORDER BY stream_id`;

const tenants = ["tnt_one", "tnt_two"];
const accounts = ["acc_one", "acc_two", "acc_three"];
const items = Array.from({ length: 6 }, (_, n) => `inv_${n}`);

type Fact = Readonly<{ eventType: string; payload: JsonObject }>;
type Search = Readonly<{ sql: string; values: readonly unknown[] }>;
type Scan = Readonly<{
  "Node Type": string;
  "Relation Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  Plans?: readonly Scan[];
}>;

/** The statement the search sends, and what it asks it with. */
async function searchFor(tenant: string, accountId: string, itemId: string): Promise<Search> {
  const sent: Search[] = [];
  await loadInventoryStockHolds({
    db: {
      query: async (sql: string, values: readonly unknown[] = []) => {
        sent.push({ sql, values });
        return { rows: [] };
      },
    },
    eventStore: { readStream: async () => [] },
    accountId,
    itemId,
    context: contextOf(tenant),
  });
  expect(sent).toHaveLength(1);
  return sent[0]!;
}

const contextOf = (tenant: string): EventStoreContext => ({
  tenantId: tenant as never,
  audit: { performedByUserId: "usr_synthetic" as never, forAccountId: accounts[0] as never },
});

/** The same numbers each time. */
function numbers(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
}

/** The histories a Hold can have, and ones it should not have. */
function history(next: (below: number) => number, holdId: string): readonly Fact[] {
  const placed = (more: JsonObject = {}): Fact => ({
    eventType: "inventory.hold.placed",
    payload: {
      holdId,
      accountId: accounts[next(accounts.length)]!,
      itemId: items[next(items.length)]!,
      quantity: 1,
      reason: "Synthetic",
      notes: null,
      purpose: "manual",
      sourceRef: null,
      expiresAt: null,
      ...more,
    },
  });
  const withoutItem = (): Fact => {
    const { itemId: _, ...payload } = placed().payload;
    return { eventType: "inventory.hold.placed", payload };
  };
  const released: Fact = { eventType: "inventory.hold.released", payload: { holdId, releaseReason: "manual" } };
  const expired: Fact = { eventType: "inventory.hold.expired", payload: { holdId } };
  const extended: Fact = { eventType: "inventory.hold.extended", payload: { holdId, extensionCount: 1 } };
  const unknown: Fact = {
    eventType: "inventory.hold.unknown",
    payload: { holdId, itemId: items[next(items.length)]! },
  };
  const histories: readonly (readonly Fact[])[] = [
    [placed()],
    [placed(), released],
    [placed(), extended, expired],
    [placed(), placed()],
    [placed({ itemId: null })],
    [placed({ quantity: "1" }), released],
    [withoutItem()],
    [withoutItem(), released],
    [withoutItem(), unknown],
    [released],
    [extended, expired],
    [unknown],
    [released, placed()],
    [released, withoutItem()],
  ];
  return histories[next(histories.length)]!;
}

describeDb("finding the Holds of an item", () => {
  let snapshots: MultiContextTestSnapshots<"inventory"> | undefined;
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    snapshots = await createMultiContextTestSnapshots(databaseBaseUrl!, "stock_hold_discovery", {
      inventory: (database) => bootstrapContextDatabase(inventoryModule, database),
    });
  });
  afterAll(async () => snapshots?.close());
  beforeEach(async () => {
    ({ inventory: pool } = await snapshots!.restore());
  });

  it("finds every stream that says the item, or that nobody can say the item of", async () => {
    const eventStore = createPostgresEventStore({ pool });
    const next = numbers(20_270_101);
    for (let n = 0; n < 400; n += 1) {
      const holdId = `hld_${String(n).padStart(3, "0")}`;
      await eventStore.appendToStream({
        streamId: `inventory.hold-${holdId}`,
        expectedVersion: "no_stream",
        context: contextOf(tenants[next(tenants.length)]!),
        events: [...history(next, holdId)],
      });
    }
    // Some lose their first event, which no append can do. What is left of them still counts.
    const lost = await pool.query(
      "DELETE FROM event_store_events WHERE stream_version = 1 AND stream_id LIKE 'inventory.hold-hld_%5'",
    );
    expect(lost.rowCount).toBe(40);
    // An item that names itself as a Hold does is none.
    await eventStore.appendToStream({
      streamId: "inventory.item-inv_0",
      expectedVersion: "no_stream",
      context: contextOf(tenants[0]!),
      events: [{ eventType: "inventory.item.created", payload: { itemId: items[0]!, accountId: accounts[0]! } }],
    });

    const sizes = new Set<number>();
    for (const tenant of [...tenants, "tnt_nobody"])
      for (const accountId of [...accounts, "acc_nobody"])
        for (const itemId of [...items, "inv_nobody"]) {
          const { sql, values } = await searchFor(tenant, accountId, itemId);
          const right = await pool.query<{ stream_id: string }>(wanted, [tenant, accountId, itemId]);
          const found = await pool.query<{ stream_id: string; total: string; current_version: string }>(sql, [
            ...values,
          ]);
          const name = [tenant, accountId, itemId].join(" ");
          expect(
            found.rows.map(({ stream_id }) => stream_id),
            name,
          ).toEqual(right.rows.map(({ stream_id }) => stream_id));
          expect(new Set(found.rows.map(({ total }) => Number(total))), name).toEqual(
            new Set(found.rows.length ? [found.rows.length] : []),
          );
          sizes.add(found.rows.length);
        }
    // The two conditions are compared on more than nothing.
    expect(Math.min(...sizes)).toBe(0);
    expect(sizes.size).toBeGreaterThan(5);
  });

  it("leaves the Holds of other items to the indexes", async () => {
    await pool.query(
      `INSERT INTO event_store_streams (stream_id, current_version, updated_at)
       SELECT 'inventory.hold-hld_' || n, 2, now() FROM generate_series(1, 5000) AS n`,
    );
    await pool.query(
      `INSERT INTO event_store_events (event_id, stream_id, stream_version, tenant_id, stream_context_name, stream_category,
         event_type, payload, occurred_at, recorded_at, performed_by_user_id, for_account_id)
       SELECT 'evt_' || n || '_' || version, 'inventory.hold-hld_' || n, version, 'tnt_one', 'inventory', 'inventory.hold',
         CASE version WHEN 1 THEN 'inventory.hold.placed' ELSE 'inventory.hold.released' END,
         CASE version
           WHEN 1 THEN jsonb_build_object('holdId', 'hld_' || n, 'accountId', 'acc_' || n % 50, 'itemId', 'inv_' || n % 500)
           ELSE jsonb_build_object('holdId', 'hld_' || n) END,
         now(), now(), 'usr_synthetic', 'acc_synthetic'
       FROM generate_series(1, 5000) AS n, generate_series(1, 2) AS version`,
    );
    await pool.query("VACUUM ANALYZE event_store_events, event_store_streams");

    const { sql, values } = await searchFor("tnt_one", "acc_7", "inv_7");
    const { rows } = await pool.query<{ "QUERY PLAN": readonly { Plan: Scan }[] }>(
      `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${sql}`,
      [...values],
    );
    const plan = rows[0]!["QUERY PLAN"][0]!.Plan;
    // What an index alone answers reads no event.
    const read = (scan: Scan): number =>
      (scan["Relation Name"] === "event_store_events" && scan["Node Type"] !== "Index Only Scan"
        ? (scan["Actual Rows"] + (scan["Rows Removed by Filter"] ?? 0)) * scan["Actual Loops"]
        : 0) + (scan.Plans ?? []).reduce((sum, part) => sum + read(part), 0);
    expect(plan["Actual Rows"]).toBe(10);
    expect(read(plan)).toBe(10);
  });
});
