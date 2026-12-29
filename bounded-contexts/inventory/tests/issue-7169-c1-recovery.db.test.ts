import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  createMultiContextTestSnapshots,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { getEventCommitMetadata, runWithEventCommitMetadata } from "@chase-sets/event-core/consistency";
import { EVENT_STORE_READ_PAGE_SIZE_MAX } from "@chase-sets/event-core/storage";
import { module as inventoryModule } from "..";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { buildInventoryHoldProjectionHandlers } from "../features/holds/read-model/projection";
import { buildInventoryItemProjectionHandlers } from "../features/inventory-items/read-model/projection";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { PoolClient } from "pg";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import type { InventoryApiEnv } from "../api";
import { inventoryItemRoutes } from "../features/inventory-items/api/route";
import {
  withInventoryMutationAttempt,
  withInventoryMutationChildAttempt,
} from "../support/runtime-support/mutation-attempt";
import {
  claimInventoryAdjustmentIdempotency,
  inventoryAdjustmentCommandFingerprint,
  readInventoryAdjustmentIdempotency,
} from "../support/runtime-support/inventory-adjustment-idempotency";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for C1 recovery DB tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const context: EventStoreContext = {
  tenantId: "tnt_c1_synthetic" as never,
  audit: { performedByUserId: "usr_c1_synthetic" as never, forAccountId: "acc_c1_synthetic" as never },
};
const placement = {
  holdId: "hld_poison_synthetic",
  accountId: "acc_c1_synthetic",
  itemId: "inv_c1_synthetic",
  quantity: 1,
  reason: "Synthetic retained stock",
  notes: null,
  purpose: "manual",
  sourceRef: null,
  expiresAt: null,
};

describeDb("issue-7169-ac3-stock-invariants: PostgreSQL authority", () => {
  let snapshots: MultiContextTestSnapshots<"inventory"> | undefined;
  let pool: PgTransactionalPool;
  let services: ReturnType<typeof inventoryModule.createServices>;
  let eventStore: ReturnType<typeof createPostgresEventStore>;

  beforeAll(async () => {
    snapshots = await createMultiContextTestSnapshots(databaseBaseUrl!, "c1_recovery", {
      inventory: (database) => bootstrapContextDatabase(inventoryModule, database),
    });
  });
  afterAll(async () => snapshots?.close());
  beforeEach(async () => {
    ({ inventory: pool } = await snapshots!.restore());
    const discoveryPool: PgTransactionalPool = {
      ...pool,
      connect: async () => {
        const client = await pool.connect();
        return {
          release: client.release.bind(client),
          query: <Row>(sql: string, values?: readonly unknown[]) =>
            client.query<Row>(
              process.env.CHASE_SETS_C1_MUTANT === "sql-poison-drop" && sql.includes("WITH candidates AS")
                ? sql.replace(
                    "WHERE tenant_id = $1",
                    "WHERE jsonb_typeof(payload -> 'quantity') = 'number' AND tenant_id = $1",
                  )
                : sql,
              values,
            ),
        };
      },
      query: <Row>(sql: string, values?: readonly unknown[]) =>
        pool.query<Row>(
          process.env.CHASE_SETS_C1_MUTANT === "sql-poison-drop" && sql.includes("WITH candidates AS")
            ? sql.replace(
                "WHERE tenant_id = $1",
                "WHERE jsonb_typeof(payload -> 'quantity') = 'number' AND tenant_id = $1",
              )
            : sql,
          values,
        ),
    };
    services = inventoryModule.createServices(discoveryPool, {});
    eventStore = createPostgresEventStore({ pool });
    await pool.query(`INSERT INTO inventory_storage_locations
      (storage_location_id, account_id, name, ship_from_code) VALUES
      ('loc_c1_synthetic', 'acc_c1_synthetic', 'Synthetic C1 location', 'C1')`);
    const created = await eventStore.appendToStream({
      streamId: "inventory.item-inv_c1_synthetic",
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventType: "inventory.item.created",
          payload: {
            itemId: "inv_c1_synthetic",
            accountId: "acc_c1_synthetic",
            catalogItemId: "cat_c1_synthetic",
            productId: "cat_c1_synthetic::raw",
            selectedOptions: [],
            gradedCard: null,
            storageLocationId: "loc_c1_synthetic",
            totalQuantity: 1,
            acquisitionCostAmount: null,
          },
        },
      ],
    });
    const itemHandlers = buildInventoryItemProjectionHandlers(pool);
    for (const event of created) await itemHandlers[event.eventType]!(toTransportEvent(event));
  });

  it("serializes independent receipts, replays each attempt once and fences competing cost corrections", async () => {
    const itemId = "inv_c1_synthetic";
    const accountId = context.audit.forAccountId;
    const attempt = () => withInventoryMutationAttempt(context, randomUUID());
    const first = attempt();
    const receive = (totalAmount: string, request: EventStoreContext) =>
      services.items.adjustItem(
        {
          accountId,
          itemId,
          quantityDelta: 3,
          reason: "Intake",
          receiptCost: { kind: "actual", totalAmount, currencyCode: "USD" },
        },
        request,
      );
    const [accepted, replayed] = await Promise.all([
      receive("1.00", first),
      receive("1.00", first),
      receive("2.00", attempt()),
    ]);
    expect(replayed).toEqual(accepted);
    await expect(receive("1.01", first)).rejects.toThrow("conflicts");
    const history = (await services.items.getItem(itemId, accountId))!.receiptHistory!;
    expect(history.map((entry) => entry.receipt.totalCents).sort()).toEqual(["100", "200"]);
    const correctsEntryId = history[0]!.entryId;
    const amend = (request: EventStoreContext) =>
      services.items.adjustItem(
        {
          accountId,
          itemId,
          quantityDelta: 0,
          reason: "Invoice",
          reasonCode: "correction",
          correctsEntryId,
          receiptCost: { kind: "actual", totalAmount: "-0.01", currencyCode: "USD" },
        },
        request,
      );
    const amendment = attempt();
    const [corrected, repeated] = await Promise.all([amend(amendment), amend(amendment)]);
    expect(repeated).toEqual(corrected);
    await expect(amend(attempt())).rejects.toThrow("current cost entry");
    expect(await receive("1.00", first)).toEqual(accepted);
    const revised = (await services.items.getItem(itemId, accountId))!.receiptHistory!;
    expect(revised.slice(0, 2)).toEqual(history);
    expect(revised).toHaveLength(3);
    expect(revised[2]).toMatchObject({ correctsEntryId, receipt: { totalCents: "-1", quantity: 3 } });
    expect(await eventStore.readStream({ streamId: `inventory.item-${itemId}` })).toHaveLength(3);
  });

  const hold = () =>
    services.holds.createHold(
      {
        accountId: context.audit.forAccountId,
        itemId: "inv_c1_synthetic",
        quantity: 1,
        reason: "Synthetic concurrent hold",
        purpose: "manual",
        sourceRef: null,
      },
      withInventoryMutationAttempt(context, randomUUID()),
    );

  async function counts() {
    return (
      await pool.query<{ event_type: string; total: string }>(
        "SELECT event_type, COUNT(*)::text AS total FROM event_store_events GROUP BY event_type ORDER BY event_type",
      )
    ).rows;
  }

  it.each([
    ["malformed quantity", { ...placement, quantity: "1" }],
    ["zero quantity", { ...placement, quantity: 0 }],
    ["negative quantity", { ...placement, quantity: -1 }],
    ["fractional quantity", { ...placement, quantity: 0.5 }],
    ["unsafe quantity", { ...placement, quantity: Number.MAX_SAFE_INTEGER + 1 }],
    ["unknown placement field", { ...placement, unknown: true }],
    ["unsupported purpose", { ...placement, purpose: "pos" }],
    ["mixed account", { ...placement, accountId: "acc_foreign_synthetic" }],
    ["mixed hold identity", { ...placement, holdId: "hld_foreign_synthetic" }],
    ["negative availability", { ...placement, quantity: 2 }],
    [
      "date-only checkout expiry",
      {
        ...placement,
        purpose: "checkout",
        sourceRef: { checkoutSessionId: "chk_synthetic", lineKey: "line_synthetic" },
        expiresAt: "2026-10-12",
      },
    ],
    [
      "timezone-free checkout expiry",
      {
        ...placement,
        purpose: "checkout",
        sourceRef: { checkoutSessionId: "chk_synthetic", lineKey: "line_synthetic" },
        expiresAt: "2026-10-12T12:00:00",
      },
    ],
    [
      "unknown nested source",
      {
        ...placement,
        purpose: "order",
        sourceRef: {
          orderId: "ord_synthetic",
          reservationRequestId: "rsv_synthetic",
          unknown: true,
        },
      },
    ],
  ])("rejects %s without any stock or hold append", async (_name, payload) => {
    await eventStore.appendToStream({
      streamId: "inventory.hold-hld_poison_synthetic",
      expectedVersion: "no_stream",
      context,
      events: [{ eventType: "inventory.hold.placed", payload }],
    });
    const before = await counts();
    await expect(hold()).rejects.toThrow("reconciliation is required");
    await expect(
      services.items.adjustItem(
        {
          accountId: context.audit.forAccountId,
          itemId: placement.itemId,
          quantityDelta: 1,
          reason: "Synthetic poisoned intake",
        },
        withInventoryMutationAttempt(context, randomUUID()),
      ),
    ).rejects.toThrow("reconciliation is required");
    await expect(
      services.holdCollisions.reduceItem(
        {
          accountId: "acc_c1_synthetic",
          itemId: "inv_c1_synthetic",
          requestedQuantity: 1,
          reason: "Synthetic reduction",
          mode: "protect-orders",
        },
        withInventoryMutationAttempt(context, randomUUID()),
      ),
    ).rejects.toThrow("reconciliation is required");
    expect(await counts()).toEqual(before);
  });

  const released = {
    eventType: "inventory.hold.released",
    payload: { holdId: placement.holdId, releasedAt: "2026-10-12T12:00:00Z", releaseReason: "manual" },
  };
  it("sql-poison-drop cannot satisfy the same frozen malformed-quantity assertion", async () => {
    await eventStore.appendToStream({
      streamId: `inventory.hold-${placement.holdId}`,
      expectedVersion: "no_stream",
      context,
      events: [{ eventType: "inventory.hold.placed", payload: { ...placement, quantity: "1" } }],
    });
    const discriminate = async () => {
      await expect(hold()).rejects.toThrow("reconciliation is required");
    };
    await discriminate();
    const before = await counts();
    vi.stubEnv("CHASE_SETS_C1_MUTANT", "sql-poison-drop");
    try {
      await expect(discriminate()).rejects.toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await counts()).not.toEqual(before);
  });
  it.each([
    ["missing placement", [released]],
    ["duplicate placement", [{ eventType: "inventory.hold.placed", payload: placement }]],
    ["duplicate terminal", [released, released]],
    [
      "post-terminal extension",
      [
        released,
        {
          eventType: "inventory.hold.extended",
          payload: { holdId: placement.holdId, expiresAt: "2026-10-13T12:00:00Z", extensionCount: 1 },
        },
      ],
    ],
    ["mixed terminal identity", [{ ...released, payload: { ...released.payload, holdId: "hld_foreign_synthetic" } }]],
    ["unknown terminal field", [{ ...released, payload: { ...released.payload, extra: true } }]],
    ["unknown terminal reason", [{ ...released, payload: { ...released.payload, releaseReason: "unknown" } }]],
    ["date-only terminal", [{ ...released, payload: { ...released.payload, releasedAt: "2026-10-12" } }]],
    ["unknown fact", [{ eventType: "inventory.hold.unknown", payload: { holdId: placement.holdId } }]],
  ])("rejects %s in retained complete PostgreSQL history", async (name, tail) => {
    await eventStore.appendToStream({
      streamId: `inventory.hold-${placement.holdId}`,
      expectedVersion: "no_stream",
      context,
      events: [
        ...(name === "missing placement" ? [] : [{ eventType: "inventory.hold.placed", payload: placement }]),
        ...tail,
      ],
    });
    const before = await counts();
    await expect(hold()).rejects.toThrow("reconciliation is required");
    await expect(
      services.items.adjustItem(
        {
          accountId: context.audit.forAccountId,
          itemId: placement.itemId,
          quantityDelta: -1,
          reason: "Synthetic poison reduction",
        },
        withInventoryMutationAttempt(context, randomUUID()),
      ),
    ).rejects.toThrow("reconciliation is required");
    expect(await counts()).toEqual(before);
  });

  it.each(["mixed tenant", "missing version", "stream-version disagreement"])(
    "fails closed for %s rather than dropping discovery rows",
    async (kind) => {
      await eventStore.appendToStream({
        streamId: `inventory.hold-${placement.holdId}`,
        expectedVersion: "no_stream",
        context,
        events: [{ eventType: "inventory.hold.placed", payload: placement }, released],
      });
      if (kind === "mixed tenant")
        await pool.query(
          "UPDATE event_store_events SET tenant_id = 'tnt_foreign_synthetic' WHERE stream_id = $1 AND stream_version = 2",
          [`inventory.hold-${placement.holdId}`],
        );
      else if (kind === "missing version")
        await pool.query("DELETE FROM event_store_events WHERE stream_id = $1 AND stream_version = 1", [
          `inventory.hold-${placement.holdId}`,
        ]);
      else
        await pool.query("UPDATE event_store_streams SET current_version = 3 WHERE stream_id = $1", [
          `inventory.hold-${placement.holdId}`,
        ]);
      const before = await counts();
      await expect(hold()).rejects.toThrow("reconciliation is required");
      expect(await counts()).toEqual(before);
    },
  );

  it("reads decisive poison beyond a complete history page and never truncates", async () => {
    const checkout = {
      ...placement,
      purpose: "checkout",
      sourceRef: { checkoutSessionId: "chk_synthetic", lineKey: "line_synthetic" },
      expiresAt: "2026-10-12T12:00:00Z",
    };
    await eventStore.appendToStream({
      streamId: `inventory.hold-${placement.holdId}`,
      expectedVersion: "no_stream",
      context,
      events: [
        { eventType: "inventory.hold.placed", payload: checkout },
        ...Array.from({ length: EVENT_STORE_READ_PAGE_SIZE_MAX + 5 }, (_, index) => ({
          eventType: "inventory.hold.extended",
          payload: { holdId: placement.holdId, expiresAt: "2026-10-13T12:00:00Z", extensionCount: index + 1 },
        })),
        { eventType: "inventory.hold.unknown", payload: { holdId: placement.holdId } },
      ],
    });
    const before = await counts();
    await expect(hold()).rejects.toThrow("reconciliation is required");
    expect(await counts()).toEqual(before);
  });

  it("rejects a repeated placement and a fact after a terminal without Map or SQL cleanup", async () => {
    await eventStore.appendToStream({
      streamId: "inventory.hold-hld_poison_synthetic",
      expectedVersion: "no_stream",
      context,
      events: [
        { eventType: "inventory.hold.placed", payload: placement },
        {
          eventType: "inventory.hold.released",
          payload: { holdId: placement.holdId, releasedAt: "2026-10-12T12:00:00Z", releaseReason: "manual" },
        },
        { eventType: "inventory.hold.placed", payload: placement },
      ],
    });
    const before = await counts();
    await expect(hold()).rejects.toThrow("reconciliation is required");
    expect(await counts()).toEqual(before);
  });

  it.each(["hold", "adjust"] as const)("serializes adjust versus hold with %s winning the barrier", async (winner) => {
    let entered = 0;
    let open!: () => void;
    const barrier = new Promise<void>((resolve) => {
      open = resolve;
    });
    let releaseLoser!: () => void;
    const winnerFinished = new Promise<void>((resolve) => {
      releaseLoser = resolve;
    });
    const gatedPool: PgTransactionalPool = {
      ...pool,
      connect: async () => {
        const client = await pool.connect();
        let family = "";
        return {
          release: client.release.bind(client),
          query: async <Row>(sql: string, values?: readonly unknown[]) => {
            if (sql.includes("INSERT INTO inventory_mutation_attempts")) family = String(values?.[4]);
            const result = await client.query<Row>(sql, values);
            if (sql.includes("WITH candidates AS") && entered < 2) {
              entered++;
              if (entered === 2) open();
              await barrier;
              if ((family === "hold-create" ? "hold" : "adjust") !== winner) await winnerFinished;
            }
            return result;
          },
        };
      },
      query: async <Row>(sql: string, values?: readonly unknown[]) => {
        const result = await pool.query<Row>(sql, values);
        if (sql.includes("WITH candidates AS") && entered < 2) {
          entered++;
          if (entered === 2) open();
          await barrier;
        }
        return result;
      },
    };
    services = inventoryModule.createServices(gatedPool, {});
    const runHold = () =>
      hold().finally(() => {
        if (winner === "hold") releaseLoser();
      });
    const runAdjust = () =>
      services.items
        .adjustItem(
          {
            accountId: "acc_c1_synthetic",
            itemId: "inv_c1_synthetic",
            quantityDelta: -1,
            reason: "Synthetic concurrent reduction",
          },
          withInventoryMutationAttempt(context, randomUUID()),
        )
        .finally(() => {
          if (winner === "adjust") releaseLoser();
        });
    const results = await Promise.allSettled([runHold(), runAdjust()]);
    expect(entered).toBe(2);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(results[winner === "hold" ? 0 : 1].status).toBe("fulfilled");
    const placed = (
      await pool.query<{ stream_id: string }>(
        "SELECT stream_id FROM event_store_events WHERE event_type = 'inventory.hold.placed'",
      )
    ).rows;
    const adjustments = (
      await pool.query<{ total: string }>(
        "SELECT COUNT(*)::text AS total FROM event_store_events WHERE event_type = 'inventory.item.adjusted'",
      )
    ).rows[0];
    expect(placed.length + Number(adjustments.total)).toBe(1);
    if (placed.length === 1) {
      const events = await eventStore.readStream({ streamId: placed[0].stream_id });
      const handlers = buildInventoryHoldProjectionHandlers(pool);
      for (const event of events) await handlers[event.eventType]!(toTransportEvent(event));
      await services.holds.releaseHold(
        { accountId: "acc_c1_synthetic", holdId: String(events[0].payload.holdId), releaseReason: "manual" },
        withInventoryMutationAttempt(context, randomUUID()),
      );
      await expect(hold()).resolves.toMatchObject({ version: 1 });
    }
  });

  it.each(["release-first", "release-last"] as const)(
    "interleaves release/adjust/hold with %s without a lost update",
    async (order) => {
      const initial = await hold();
      const handlers = buildInventoryHoldProjectionHandlers(pool);
      for (const event of await eventStore.readStream({ streamId: `inventory.hold-${initial.holdId}` }))
        await handlers[event.eventType]!(toTransportEvent(event));
      const normal = services;
      let entered = 0;
      let bothReached!: () => void;
      const reached = new Promise<void>((resolve) => {
        bothReached = resolve;
      });
      let releaseReads!: () => void;
      const released = new Promise<void>((resolve) => {
        releaseReads = resolve;
      });
      const gatedPool: PgTransactionalPool = {
        ...pool,
        query: pool.query.bind(pool),
        connect: async () => {
          const client = await pool.connect();
          return {
            release: client.release.bind(client),
            query: async <Row>(sql: string, values?: readonly unknown[]) => {
              if (sql.includes("WITH candidates AS") && entered < 2) {
                entered++;
                if (entered === 2) bothReached();
                if (order === "release-first") await released;
              }
              return client.query<Row>(sql, values);
            },
          };
        },
      };
      services = inventoryModule.createServices(gatedPool, {});
      const competitors = Promise.allSettled([
        hold(),
        services.items.adjustItem(
          {
            accountId: context.audit.forAccountId,
            itemId: placement.itemId,
            quantityDelta: -1,
            reason: "Synthetic interleaving reduction",
          },
          withInventoryMutationAttempt(context, randomUUID()),
        ),
      ]);
      try {
        await Promise.race([
          reached,
          competitors.then((results) => {
            throw new AggregateError(
              results.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
              "Competitors settled before reaching the stock discovery barrier.",
            );
          }),
        ]);
        if (order === "release-last")
          expect((await competitors).every((result) => result.status === "rejected")).toBe(true);
        await normal.holds.releaseHold(
          { accountId: context.audit.forAccountId, holdId: initial.holdId, releaseReason: "manual" },
          withInventoryMutationAttempt(context, randomUUID()),
        );
      } finally {
        releaseReads();
      }
      const results = await competitors;
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(order === "release-first" ? 1 : 0);
      const releases = await pool.query<{ total: string }>(
        "SELECT COUNT(*)::text AS total FROM event_store_events WHERE event_type = 'inventory.hold.released'",
      );
      expect(releases.rows[0].total).toBe("1");
      services = normal;
      if (order === "release-last") await expect(hold()).resolves.toMatchObject({ version: 1 });
    },
  );

  describe("offline sale retries", () => {
    const sell = (idempotencyKey: string) =>
      services.holdCollisions.reduceItem(
        {
          accountId: context.audit.forAccountId,
          itemId: "inv_c1_synthetic",
          requestedQuantity: 1,
          reason: "Offline sale",
          reasonCode: "sold-offline",
          offlineSale: { idempotencyKey, salePriceAmount: "12.50", channel: "card-show" },
        },
        context,
      );

    async function saleFacts() {
      return (await counts()).filter((row) =>
        ["inventory.item.adjusted", "inventory.item.offline-sale-recorded"].includes(row.event_type),
      );
    }
    const oneSale = [
      { event_type: "inventory.item.adjusted", total: "1" },
      { event_type: "inventory.item.offline-sale-recorded", total: "1" },
    ];
    const COMPLETION = "UPDATE inventory_item_adjustment_idempotency";

    type Statement = Readonly<{
      sql: string;
      send: () => Promise<unknown>;
      client: Pick<PgTransactionalPool, "query">;
    }>;
    /** Inventory whose database connection goes through `intercept`, which sends each statement or does not. */
    function servicesThrough(intercept: (statement: Statement) => Promise<unknown>, idleLimitMs?: number) {
      const through = (client: Pick<PgTransactionalPool, "query">) => ({
        query: <Row>(sql: string, values?: readonly unknown[]) =>
          intercept({ sql, client, send: () => client.query<Row>(sql, values) }) as ReturnType<typeof pool.query<Row>>,
      });
      return inventoryModule.createServices(
        {
          ...through(pool),
          idleInTransactionSessionTimeoutMillis: idleLimitMs,
          connect: async () => {
            const client = await pool.connect();
            return { ...through(client), release: client.release.bind(client) };
          },
        },
        {},
      );
    }

    /** Sends the sale to the real route, with the API's own answers to errors the route does not catch. */
    async function submit(idempotencyKey: string, sale: Readonly<Record<string, unknown>> = {}, through = services) {
      const app = new Hono<InventoryApiEnv>();
      app.use("*", async (c, next) => {
        c.set("actor", {
          accountId: context.audit.forAccountId,
          roleKey: "owner",
          permissions: ["inventory.view", "inventory.manage"],
        });
        c.set("context", context);
        await next();
      });
      app.route("/items", inventoryItemRoutes(through.items, through.holds, through.holdCollisions));
      app.onError(errorHandler);
      const response = await app.request("/items/inv_c1_synthetic/offline-sales", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ quantity: 1, salePriceAmount: "12.50", channel: "card-show", idempotencyKey, ...sale }),
      });
      return { status: response.status, body: await response.json() };
    }
    const unconfirmed = (message: string) => ({
      status: 503,
      body: { error: { code: "offline_sale_unconfirmed", message: expect.stringContaining(message) } },
    });
    const pressAgain = unconfirmed("Press Record sale again without changing anything.");

    /** The seller presses again with the same key: one sale, and the same result every time. */
    async function expectOneSaleOnRetry(idempotencyKey: string) {
      const retry = await submit(idempotencyKey);
      expect(retry).toMatchObject({ status: 200, body: { itemId: "inv_c1_synthetic", appliedQuantity: 1 } });
      expect(await submit(idempotencyKey)).toEqual(retry);
      expect(await saleFacts()).toEqual(oneSale);
      return retry;
    }

    it("keeps the key while the first submission outlasts the wait, then returns its result", async () => {
      const idempotencyKey = randomUUID();
      const gate = () => {
        let open!: () => void;
        const opened = new Promise<void>((resolve) => (open = resolve));
        return { open, opened };
      };
      const [recorded, mayCommit, mayAnswer] = [gate(), gate(), gate()];
      let completed = false;
      // Held at two statements, each for less than its own limit, so it outlasts the other's wait on one.
      const slow = servicesThrough(async ({ sql, send }) => {
        if (completed && sql === "COMMIT") await mayAnswer.opened;
        const result = await send();
        if (sql.includes(COMPLETION)) {
          completed = true;
          recorded.open();
          await mayCommit.opened;
        }
        return result;
      });
      const first = submit(idempotencyKey, {}, slow);
      await recorded.opened;
      const second = submit(idempotencyKey);
      setTimeout(mayCommit.open, 3_000);
      expect(await second).toEqual(pressAgain);
      expect(await saleFacts()).toEqual([]);
      mayAnswer.open();
      const answered = await first;
      expect(answered.status).toBe(200);
      expect(await expectOneSaleOnRetry(idempotencyKey)).toEqual(answered);
    }, 30_000);

    it.each([
      ["is not answered in time", () => new Promise<never>(() => undefined)],
      ["loses its connection", () => Promise.reject(new Error("Connection terminated unexpectedly"))],
    ])(
      "keeps the key when COMMIT is applied but %s",
      async (_case, answer) => {
        const idempotencyKey = randomUUID();
        let completed = false;
        const lossy = servicesThrough(async ({ sql, send }) => {
          const result = await send();
          if (sql.includes(COMPLETION)) completed = true;
          else if (completed && sql === "COMMIT") return answer();
          return result;
        });
        expect(await submit(idempotencyKey, {}, lossy)).toEqual(pressAgain);
        expect(await saleFacts()).toEqual(oneSale);
        await expectOneSaleOnRetry(idempotencyKey);
      },
      30_000,
    );

    it.each([
      ["is not answered in time", () => new Promise<never>(() => undefined)],
      ["loses its connection", () => Promise.reject(new Error("Connection terminated unexpectedly"))],
    ])(
      "keeps the key when a statement of the sale %s",
      async (_case, answer) => {
        const idempotencyKey = randomUUID();
        let lost = false;
        const lossy = servicesThrough(async ({ sql, send }) => {
          if (lost) throw new Error("Client was closed and is not queryable");
          if (!sql.includes("INSERT INTO event_store_events")) return send();
          lost = true;
          return answer();
        });
        expect(await submit(idempotencyKey, {}, lossy)).toEqual(pressAgain);
        expect(await saleFacts()).toEqual([]);
        await expectOneSaleOnRetry(idempotencyKey);
      },
      30_000,
    );

    it("records nothing when COMMIT is sent after the database's limit on an idle transaction", async () => {
      const idempotencyKey = randomUUID();
      let completed = false;
      const paused = servicesThrough(async ({ sql, send }) => {
        if (completed && sql === "COMMIT") await new Promise<void>((resolve) => setTimeout(resolve, 2_500));
        const result = await send();
        if (sql.includes(COMPLETION)) completed = true;
        return result;
      }, 1_000);
      expect(await submit(idempotencyKey, {}, paused)).toEqual(pressAgain);
      expect(completed).toBe(true);
      expect(await saleFacts()).toEqual([]);
      await expectOneSaleOnRetry(idempotencyKey);
    }, 30_000);

    it("keeps the key after version conflicts, because an earlier copy can still record the sale", async () => {
      const idempotencyKey = randomUUID();
      let reached!: () => void;
      let proceed!: () => void;
      const beforeClaim = new Promise<void>((resolve) => (reached = resolve));
      const mayClaim = new Promise<void>((resolve) => (proceed = resolve));
      const waiting = servicesThrough(async ({ sql, send }) => {
        if (sql.includes("INSERT INTO inventory_item_adjustment_idempotency")) {
          reached();
          await mayClaim;
        }
        return send();
      });
      let otherChanges = 0;
      const outrun = servicesThrough(async ({ sql, send }) => {
        // Every try has read the item by now, and another change commits before it writes.
        if (sql.startsWith("SAVEPOINT inventory_write_")) {
          otherChanges += 1;
          await services.items.adjustItem(
            {
              accountId: context.audit.forAccountId,
              itemId: "inv_c1_synthetic",
              quantityDelta: 1,
              reason: "Synthetic intake",
            },
            withInventoryMutationAttempt(context, randomUUID()),
          );
        }
        return send();
      });
      const first = submit(idempotencyKey, {}, waiting);
      await beforeClaim;
      expect(await submit(idempotencyKey, {}, outrun)).toEqual(
        unconfirmed("The item's stock was still changing, so this try didn't go through."),
      );
      expect(otherChanges).toBe(3);
      expect(await readInventoryAdjustmentIdempotency(pool, idempotencyKey)).toBeNull();
      proceed();
      const recorded = await first;
      expect(recorded).toMatchObject({ status: 200, body: { appliedQuantity: 1 } });
      expect(await submit(idempotencyKey)).toEqual(recorded);
      expect(await saleFacts()).toEqual([
        { event_type: "inventory.item.adjusted", total: "4" },
        { event_type: "inventory.item.offline-sale-recorded", total: "1" },
      ]);
    });

    it("keeps the key when its claim is replaced before the sale completes", async () => {
      const idempotencyKey = randomUUID();
      const replaced = servicesThrough(async ({ sql, send, client }) => {
        if (sql.includes(COMPLETION))
          await client.query(
            `UPDATE inventory_item_adjustment_idempotency SET claim_generation = 'replaced' WHERE idempotency_key = $1`,
            [idempotencyKey],
          );
        return send();
      });
      const recordedDuring = (submission: () => Promise<unknown>) =>
        runWithEventCommitMetadata(async () => {
          await submission();
          return getEventCommitMetadata().committedEvents.map((event) => event.eventType);
        });
      // The rolled-back sale leaves no events in the request's memory either.
      expect(
        await recordedDuring(async () => expect(await submit(idempotencyKey, {}, replaced)).toEqual(pressAgain)),
      ).toEqual([]);
      expect(await saleFacts()).toEqual([]);
      expect((await recordedDuring(() => submit(idempotencyKey))).sort()).toEqual(
        oneSale.map((sale) => sale.event_type),
      );
      await expectOneSaleOnRetry(idempotencyKey);
    });

    it("keeps the key and says so when it was sent before with other details", async () => {
      const idempotencyKey = randomUUID();
      const recorded = await submit(idempotencyKey);
      expect(recorded.status).toBe(200);
      expect(await submit(idempotencyKey, { salePriceAmount: "13.00" })).toEqual(
        unconfirmed("You already sent this form with different details, and that sale may be recorded."),
      );
      expect(await saleFacts()).toEqual(oneSale);
      expect(await submit(idempotencyKey)).toEqual(recorded);
    });

    it("keeps the key of a claim that was left behind without a sale", async () => {
      const idempotencyKey = randomUUID();
      await claimInventoryAdjustmentIdempotency(pool, {
        idempotencyKey,
        accountId: context.audit.forAccountId,
        itemId: "inv_c1_synthetic",
        commandFingerprint: inventoryAdjustmentCommandFingerprint({
          accountId: context.audit.forAccountId,
          itemId: "inv_c1_synthetic",
          quantityDelta: -1,
          reason: "Offline sale",
          reasonCode: "sold-offline",
          salePriceAmount: "12.50",
          channel: "card-show",
          collisionMode: "protect-orders",
        }),
        claimGeneration: "stranded",
      });
      expect(await submit(idempotencyKey)).toEqual(pressAgain);
      expect(await saleFacts()).toEqual([]);
    });

    it("keeps the key when the stored result of a recorded sale cannot be read", async () => {
      const idempotencyKey = randomUUID();
      expect((await submit(idempotencyKey)).status).toBe(200);
      await pool.query(
        "UPDATE inventory_item_adjustment_idempotency SET result_collision = '{}'::jsonb WHERE idempotency_key = $1",
        [idempotencyKey],
      );
      expect(await submit(idempotencyKey)).toEqual(pressAgain);
      expect(await saleFacts()).toEqual(oneSale);
    });

    it("refuses a sale that was certainly not recorded and leaves no claim", async () => {
      const idempotencyKey = randomUUID();
      expect(await submit(idempotencyKey, { quantity: 2 })).toEqual({
        status: 400,
        body: { error: { code: "validation_failed", message: "Inventory quantity cannot fall below zero." } },
      });
      expect(await saleFacts()).toEqual([]);
      expect(await readInventoryAdjustmentIdempotency(pool, idempotencyKey)).toBeNull();
    });

    it.each([
      ["claim", "INSERT INTO inventory_item_adjustment_idempotency"],
      ["sale", "INSERT INTO event_store_events"],
      ["completion", "UPDATE inventory_item_adjustment_idempotency"],
    ])(
      "records one sale when the process stops after the %s write and the seller retries",
      async (_phase, statement) => {
        let stopped = false;
        // A stopped process sends nothing more: every later statement fails and its connections close.
        const run = async <Row>(
          query: PgTransactionalPool["query"],
          sql: string,
          values: readonly unknown[] | undefined,
        ) => {
          if (stopped) throw new Error("Synthetic process stop");
          const result = await query<Row>(sql, values);
          if (sql.includes(statement)) {
            stopped = true;
            throw new Error("Synthetic process stop");
          }
          return result;
        };
        const stoppingPool: PgTransactionalPool = {
          query: <Row>(sql: string, values?: readonly unknown[]) => run<Row>(pool.query.bind(pool), sql, values),
          connect: async () => {
            if (stopped) throw new Error("Synthetic process stop");
            const client = await pool.connect();
            return {
              release: client.release.bind(client),
              query: <Row>(sql: string, values?: readonly unknown[]) =>
                run<Row>(client.query.bind(client), sql, values),
            };
          },
        };
        const restarted = services;
        services = inventoryModule.createServices(stoppingPool, {});
        const idempotencyKey = randomUUID();
        await expect(sell(idempotencyKey)).rejects.toThrow();
        expect(stopped).toBe(true);
        // The stop leaves neither half of the submission behind, whichever write it follows.
        expect(await saleFacts()).toEqual([]);
        expect(await readInventoryAdjustmentIdempotency(pool, idempotencyKey)).toBeNull();

        services = restarted;
        const sale = await sell(idempotencyKey);
        expect(sale).toMatchObject({ itemId: "inv_c1_synthetic", appliedQuantity: 1, refusedQuantity: 0 });
        expect(await sell(idempotencyKey)).toEqual(sale);
        expect(await saleFacts()).toEqual(oneSale);
      },
    );

    it("gives two simultaneous submissions of one sale the same result", async () => {
      const idempotencyKey = randomUUID();
      const [first, second] = await Promise.all([sell(idempotencyKey), sell(idempotencyKey)]);
      expect(second).toEqual(first);
      expect(await saleFacts()).toEqual(oneSale);
    });

    it("does not hand out a claim that another submission commits while it waits", async () => {
      const claim = {
        idempotencyKey: randomUUID(),
        accountId: context.audit.forAccountId,
        itemId: "inv_c1_synthetic",
        commandFingerprint: "synthetic-fingerprint",
      };
      const owner = await pool.connect();
      try {
        await owner.query("BEGIN");
        expect(await claimInventoryAdjustmentIdempotency(owner, { ...claim, claimGeneration: "owner" })).toBeNull();
        const waiting = claimInventoryAdjustmentIdempotency(pool, { ...claim, claimGeneration: "waiting" });
        await vi.waitFor(
          async () => {
            const blocked = await pool.query(
              `SELECT pid FROM pg_stat_activity
               WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`,
            );
            expect(blocked.rows).toHaveLength(1);
          },
          { timeout: 10_000, interval: 25 },
        );
        await owner.query("COMMIT");
        expect(await waiting).toMatchObject({ claim_generation: "owner", status: "in_progress" });
      } finally {
        await owner.query("ROLLBACK");
        owner.release();
      }
      expect(await readInventoryAdjustmentIdempotency(pool, claim.idempotencyKey)).toMatchObject({
        claim_generation: "owner",
      });
    });
  });

  describe("issue-7169-ac2-single-target-replay", () => {
    const location = {
      accountId: context.audit.forAccountId,
      name: " Synthetic receipt location ",
      shipFromCode: " C1 ",
      shipFromAddress: {
        name: "Synthetic",
        line1: "1 Test St",
        city: "Test",
        state: "IL",
        postalCode: "60000",
        country: "us",
      },
    };

    function attempted(id = randomUUID()) {
      return { id, context: withInventoryMutationAttempt(context, id) };
    }
    function runLocation(attempt: ReturnType<typeof attempted>, params = location) {
      return services.storageLocations.createStorageLocation(params, attempt.context);
    }
    it("replays a hold's first receipt after its later release rather than rereading mutable state", async () => {
      const attempt = attempted();
      const params = {
        accountId: context.audit.forAccountId,
        itemId: placement.itemId,
        quantity: 1,
        reason: "Synthetic terminal replay",
        purpose: "manual" as const,
        sourceRef: null,
      };
      const first = await services.holds.createHold(params, attempt.context);
      const handlers = buildInventoryHoldProjectionHandlers(pool);
      for (const event of await eventStore.readStream({ streamId: `inventory.hold-${first.holdId}` }))
        await handlers[event.eventType]!(toTransportEvent(event));
      await services.holds.releaseHold(
        { accountId: context.audit.forAccountId, holdId: first.holdId, releaseReason: "manual" },
        attempted().context,
      );
      const before = await counts();
      expect(await services.holds.createHold(params, attempt.context)).toEqual(first);
      expect(await services.mutations.read(attempt.id, context)).toMatchObject({ result: first });
      expect(await counts()).toEqual(before);
    });

    it("reads retained version-one receipts beside requester-bound receipts after reader migration", async () => {
      const retained = attempted();
      const first = await runLocation(retained);
      await pool.query(
        "UPDATE inventory_mutation_attempts SET requesting_account_id = NULL WHERE family = 'location-create'",
      );
      const newAttempt = attempted();
      const second = await runLocation(newAttempt, { ...location, name: "New receipt beside retained receipt" });
      expect(await services.mutations.read(retained.id, context)).toMatchObject({ version: 1, result: first });
      expect(await services.mutations.read(newAttempt.id, context)).toMatchObject({ version: 1, result: second });
      expect(
        await services.mutations.read(retained.id, {
          ...context,
          audit: { ...context.audit, forAccountId: "acc_foreign" },
        }),
      ).toBeNull();
      expect(await runLocation(retained)).toEqual(first);
    });

    it("recovers every production family and nested receipt without duplicating durable transport facts", async () => {
      await pool.query(
        "INSERT INTO inventory_catalog_items (catalog_item_id, status) VALUES ('cat_family_synthetic', 'active'), ('cat_ensure_synthetic', 'active')",
      );
      const replay = async <T>(family: string, call: (attempt: ReturnType<typeof attempted>) => Promise<T>) => {
        const attempt = attempted();
        const [first, concurrent] = await Promise.all([call(attempt), call(attempt)]);
        expect(concurrent).toEqual(first);
        const after = await counts();
        expect(await call(attempt)).toEqual(first);
        expect(await counts()).toEqual(after);
        expect(await services.mutations.read(attempt.id, context)).toMatchObject({ family, result: first });
        return first;
      };
      const createdLocation = await replay("location-create", (attempt) => runLocation(attempt));
      const locationParams = { ...location, storageLocationId: createdLocation.storageLocationId };
      await replay("location-update", (attempt) =>
        services.storageLocations.updateStorageLocation(
          { ...locationParams, name: "Updated synthetic" },
          attempt.context,
        ),
      );
      const item = await replay("item-create", (attempt) =>
        services.items.createItem(
          {
            accountId: context.audit.forAccountId,
            catalogItemId: "cat_family_synthetic",
            selectedOptions: [],
            storageLocationId: createdLocation.storageLocationId,
            totalQuantity: 3,
          },
          attempt.context,
        ),
      );
      await replay("item-adjust", (attempt) =>
        services.items.adjustItem(
          { accountId: context.audit.forAccountId, itemId: item.itemId, quantityDelta: 1, reason: "Synthetic intake" },
          attempt.context,
        ),
      );
      await replay("item-adjust", (attempt) =>
        services.holdCollisions.reduceItem(
          {
            accountId: context.audit.forAccountId,
            itemId: item.itemId,
            requestedQuantity: 1,
            reason: "Synthetic reduction",
            mode: "protect-orders",
          },
          attempt.context,
        ),
      );
      const placed = await replay("hold-create", (attempt) =>
        services.holds.createHold(
          {
            accountId: context.audit.forAccountId,
            itemId: item.itemId,
            quantity: 1,
            reason: "Synthetic hold",
            purpose: "manual",
            sourceRef: null,
          },
          attempt.context,
        ),
      );
      const events = await eventStore.readStream({ streamId: `inventory.hold-${placed.holdId}` });
      const itemHandlers = buildInventoryItemProjectionHandlers(pool);
      for (const event of await eventStore.readStream({ streamId: `inventory.item-${item.itemId}` }))
        await itemHandlers[event.eventType]!(toTransportEvent(event));
      const handlers = buildInventoryHoldProjectionHandlers(pool);
      for (const event of events) await handlers[event.eventType]!(toTransportEvent(event));
      await replay("hold-release", (attempt) =>
        services.holds.releaseHold(
          { accountId: context.audit.forAccountId, holdId: placed.holdId, releaseReason: "manual" },
          attempt.context,
        ),
      );
      await replay("listing-stock-ensure", (attempt) =>
        services.items.ensureListingStock(
          {
            accountId: context.audit.forAccountId,
            catalogItemId: "cat_ensure_synthetic",
            selectedOptions: [],
            quantity: 2,
            shipFromAddress: location.shipFromAddress,
          },
          attempt.context,
        ),
      );
      await replay("location-archive", (attempt) =>
        services.storageLocations.updateStorageLocation({ ...locationParams, isArchived: true }, attempt.context),
      );
      const receipts = await pool.query<{ family: string; total: string }>(
        "SELECT family, COUNT(*)::text AS total FROM inventory_mutation_attempts GROUP BY family",
      );
      expect(new Set(receipts.rows.map((row) => row.family))).toEqual(
        new Set([
          "item-create",
          "item-adjust",
          "listing-stock-ensure",
          "hold-create",
          "hold-release",
          "location-create",
          "location-update",
          "location-archive",
        ]),
      );
      expect(Number(receipts.rows.find((row) => row.family === "item-create")!.total)).toBe(2);
      expect(Number(receipts.rows.find((row) => row.family === "location-archive")!.total)).toBe(2);
    });

    it("coalesces concurrent acceptance and reads the exact first result after response loss", async () => {
      const attempt = attempted();
      const [first, concurrent] = await Promise.all([runLocation(attempt), runLocation(attempt)]);
      expect(concurrent).toEqual(first);
      const normalized = {
        ...location,
        name: "Synthetic receipt location",
        shipFromCode: "C1",
        description: null,
        shipFromAddress: {
          ...location.shipFromAddress,
          country: "US",
          company: null,
          line2: null,
          phone: null,
          email: null,
          verification: null,
        },
      };
      expect(await runLocation(attempt, normalized)).toEqual(first);
      expect(await services.mutations.read(attempt.id, context)).toMatchObject({
        family: "location-create",
        result: first,
      });
      const receipt = await pool.query<{ total: string }>(
        "SELECT COUNT(*)::text AS total FROM inventory_mutation_attempts",
      );
      const facts = await pool.query<{ total: string }>(
        "SELECT COUNT(*)::text AS total FROM event_store_events WHERE event_type = 'inventory.storage-location.created'",
      );
      expect(receipt.rows[0].total).toBe("1");
      expect(facts.rows[0].total).toBe("1");
    });

    it("conflicts on changed intent, target, family or version and privately rejects changed binding", async () => {
      const attempt = attempted();
      await runLocation(attempt);
      await expect(runLocation(attempt, { ...location, name: "Changed" })).rejects.toThrow("conflicts");
      await expect(
        services.mutations.execute(
          "location-create",
          "other-draft",
          context.audit.forAccountId,
          location,
          attempt.context,
          async () => ({}),
        ),
      ).rejects.toThrow("conflicts");
      await expect(
        services.mutations.execute(
          "location-update",
          "draft",
          context.audit.forAccountId,
          { ...location, storageLocationId: "loc_other" },
          attempt.context,
          async () => ({}),
        ),
      ).rejects.toThrow("conflicts");
      await expect(
        services.mutations.execute(
          "location-create",
          "draft",
          context.audit.forAccountId,
          location,
          withInventoryMutationAttempt(context, attempt.id, 2),
          async () => ({}),
        ),
      ).rejects.toThrow("conflicts");
      const changedBindings: EventStoreContext[] = [
        { ...context, tenantId: "tnt_foreign_synthetic" },
        { ...context, audit: { ...context.audit, performedByUserId: "usr_foreign_synthetic" } },
        { ...context, audit: { ...context.audit, forAccountId: "acc_foreign_synthetic" } },
      ];
      for (const changed of changedBindings) {
        expect(await services.mutations.read(attempt.id, changed)).toBeNull();
        expect(await services.mutations.read(randomUUID(), changed)).toBeNull();
        await expect(
          services.mutations.execute(
            "location-create",
            "draft",
            changed.audit.forAccountId,
            { ...location, accountId: changed.audit.forAccountId },
            withInventoryMutationAttempt(changed, attempt.id),
            async () => ({}),
          ),
        ).rejects.toThrow("not authorized");
      }
    });

    it("joins child receipts to facts atomically and never bypasses their binding", async () => {
      const attempt = attempted();
      const child = withInventoryMutationChildAttempt(attempt.context, "location");
      const first = await services.mutations.execute(
        "listing-stock-ensure",
        "draft",
        context.audit.forAccountId,
        { accountId: context.audit.forAccountId, catalogItemId: "cat_synthetic", selectedOptions: [], quantity: 1 },
        attempt.context,
        () => services.storageLocations.createStorageLocation(location, child),
      );
      expect(
        (await pool.query<{ total: string }>("SELECT COUNT(*)::text AS total FROM inventory_mutation_attempts")).rows[0]
          .total,
      ).toBe("2");
      expect(await services.mutations.read(attempt.id, context)).toMatchObject({ result: first });
      await expect(
        services.mutations.execute(
          "listing-stock-ensure",
          "other-draft",
          context.audit.forAccountId,
          { accountId: context.audit.forAccountId, catalogItemId: "cat_synthetic", selectedOptions: [], quantity: 1 },
          withInventoryMutationChildAttempt(attempt.context, "other-parent"),
          () =>
            services.mutations.execute(
              "location-create",
              "draft",
              context.audit.forAccountId,
              { ...location, name: "Changed" },
              child,
              async () => ({}),
            ),
        ),
      ).rejects.toThrow("conflicts");
      expect(
        (await pool.query<{ total: string }>("SELECT COUNT(*)::text AS total FROM inventory_mutation_attempts")).rows[0]
          .total,
      ).toBe("2");
    });

    it.each(["acceptance", "fact", "receipt"])(
      "rolls back an interruption after %s with no partial acceptance or result",
      async (phase) => {
        const attempt = attempted();
        let interrupted = false;
        const faultPool: PgTransactionalPool = {
          query: <Row>(sql: string, values?: readonly unknown[]) => pool.query<Row>(sql, values),
          connect: async () => {
            const client = await pool.connect();
            const backend = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
            const pid = backend.rows[0].pid;
            return {
              release: client.release.bind(client),
              query: async <Row>(sql: string, values?: readonly unknown[]) => {
                const result = await client.query<Row>(sql, values);
                if (
                  !interrupted &&
                  ((phase === "acceptance" && sql.includes("INSERT INTO inventory_mutation_attempts")) ||
                    (phase === "fact" && sql.includes("INSERT INTO event_store_events")) ||
                    (phase === "receipt" && sql.includes("UPDATE inventory_mutation_attempts")))
                ) {
                  interrupted = true;
                  const terminatingClient = client as typeof client & Pick<PoolClient, "once" | "removeListener">;
                  let timer: ReturnType<typeof setTimeout> | undefined;
                  let onTermination: (() => void) | undefined;
                  const observedTermination =
                    phase === "fact"
                      ? new Promise<void>((resolve, reject) => {
                          onTermination = resolve;
                          terminatingClient.once("error", onTermination);
                          timer = setTimeout(
                            () => reject(new Error("Client did not observe backend termination")),
                            5_000,
                          );
                        })
                      : Promise.resolve();
                  try {
                    const [terminated] = await Promise.all([
                      pool.query<{ terminated: boolean }>("SELECT pg_terminate_backend($1) AS terminated", [pid]),
                      observedTermination,
                    ]);
                    expect(terminated.rows[0].terminated).toBe(true);
                  } finally {
                    clearTimeout(timer);
                    if (onTermination) terminatingClient.removeListener("error", onTermination);
                  }
                  throw new Error("Synthetic connection interruption");
                }
                return result;
              },
            };
          },
        };
        const normal = services;
        services = inventoryModule.createServices(faultPool, {});
        if (phase === "fact") {
          await expect(runLocation(attempt)).rejects.toMatchObject({
            code: "infrastructure_failure",
            details: { cause: "Synthetic connection interruption" },
          });
        } else {
          await expect(runLocation(attempt)).rejects.toThrow(new Error("Synthetic connection interruption"));
        }
        expect(interrupted).toBe(true);
        services = normal;
        expect(await services.mutations.read(attempt.id, context)).toBeNull();
        expect(
          (await pool.query<{ total: string }>("SELECT COUNT(*)::text AS total FROM inventory_mutation_attempts"))
            .rows[0].total,
        ).toBe("0");
        expect(
          (
            await pool.query<{ total: string }>(
              "SELECT COUNT(*)::text AS total FROM event_store_events WHERE event_type = 'inventory.storage-location.created'",
            )
          ).rows[0].total,
        ).toBe("0");
        const first = await runLocation(attempt);
        expect(await runLocation(attempt)).toEqual(first);
      },
    );
  });
});
