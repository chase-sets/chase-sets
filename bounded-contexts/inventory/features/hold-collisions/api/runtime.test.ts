import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { GlobalPosition } from "@chase-sets/event-core/storage";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import { describe, expect, it, vi } from "vitest";
import { inventoryAdjustmentCommandFingerprint } from "../../../support/runtime-support/inventory-adjustment-idempotency";
import { decideInventoryItem, initialInventoryItemState } from "../../inventory-items/domain/domain";
import type { InventoryHoldCollisionPlan } from "../domain/domain";
import { createInventoryHoldCollisionRuntime } from "./runtime";

type IdempotencyRow = {
  inserted: boolean;
  command_fingerprint: string;
  claim_generation: string;
  status: "in_progress" | "completed";
  result_item_id: string | null;
  result_version: number | null;
  result_collision: InventoryHoldCollisionPlan | null;
  created_at: string;
};

function createCheckpointStore(): ProjectionCheckpointStore {
  const checkpoints = new Map<string, GlobalPosition>();

  return {
    loadCheckpoint: async (projectorName) => checkpoints.get(projectorName) ?? ZERO_GLOBAL_POSITION,
    saveCheckpoint: async (projectorName, checkpoint) => {
      checkpoints.set(projectorName, checkpoint);
    },
  };
}

function createRecoveryHarness(
  options: Readonly<{ activeHoldQuantity?: number; failNextIdempotencyComplete?: boolean }> = {},
) {
  const { eventStore, readAllEvents, streams } = createInMemoryEventStore();
  const idempotencyRows = new Map<string, IdempotencyRow>();
  let failNextIdempotencyComplete = options.failNextIdempotencyComplete ?? false;
  let releaseCount = 0;
  const db = {
    query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
      if (sql.includes("WITH inserted AS")) {
        const key = String(values[0]);
        const existing = idempotencyRows.get(key);
        if (existing) {
          return { rows: [{ ...existing, inserted: false }], rowCount: 1 };
        }
        const row: IdempotencyRow = {
          inserted: true,
          command_fingerprint: String(values[3]),
          claim_generation: String(values[4]),
          status: "in_progress",
          result_item_id: null,
          result_version: null,
          result_collision: null,
          created_at: "2026-01-01T00:00:00.000Z",
        };
        idempotencyRows.set(key, row);
        return { rows: [row], rowCount: 1 };
      }
      if (sql.includes("UPDATE inventory_item_adjustment_idempotency")) {
        if (failNextIdempotencyComplete) {
          failNextIdempotencyComplete = false;
          throw new Error("ledger complete failed");
        }
        const key = String(values[0]);
        const existing = idempotencyRows.get(key);
        const completed =
          existing?.status === "in_progress" &&
          existing.command_fingerprint === String(values[1]) &&
          existing.claim_generation === String(values[2]);
        if (completed && existing) {
          idempotencyRows.set(key, {
            ...existing,
            inserted: false,
            status: "completed",
            result_item_id: String(values[3]),
            result_version: Number(values[4]),
            result_collision: JSON.parse(String(values[5])) as InventoryHoldCollisionPlan | null,
          });
        }
        return { rows: [], rowCount: completed ? 1 : 0 };
      }
      if (sql.includes("DELETE FROM inventory_item_adjustment_idempotency")) {
        releaseCount += 1;
        idempotencyRows.delete(String(values[0]));
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("event_type = 'inventory.hold-collision-recorded'")) {
        return {
          rows: readAllEvents()
            .filter((event) => event.eventType === "inventory.hold-collision-recorded")
            .map((event) => ({ payload: event.payload })),
        };
      }
      if (sql.includes("WITH candidates AS")) {
        return {
          rows: [{ stream_id: "inventory.hold-hld_manual", total: "1", current_version: "1" }],
        };
      }

      throw new Error(`Unexpected query: ${sql}`);
    }),
  };
  const context = {
    tenantId: "tnt_inventory" as never,
    audit: {
      performedByUserId: "usr_seller" as never,
      forAccountId: "acc_seller" as never,
    },
  };
  const request = (idempotencyKey: string, requestedQuantity = 3) => ({
    accountId: "acc_seller",
    itemId: "inv_1",
    requestedQuantity,
    reason: "Offline sale",
    mode: "protect-orders" as const,
    offlineSale: {
      idempotencyKey,
      salePriceAmount: "125.00",
      channel: "card-show" as const,
    },
  });
  const seedItem = async () => {
    await eventStore.appendToStream({
      streamId: "inventory.hold-hld_manual",
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventType: "inventory.hold.placed",
          payload: {
            holdId: "hld_manual",
            accountId: "acc_seller",
            itemId: "inv_1",
            quantity: options.activeHoldQuantity ?? 1,
            reason: "Existing manual hold",
            notes: null,
            purpose: "manual",
            sourceRef: null,
            expiresAt: null,
          },
        },
      ],
    });
    const [created] = decideInventoryItem(initialInventoryItemState, {
      type: "CreateInventoryItem",
      acquisitionOccurrence: { kind: "unknown" },
      commandOccurredAt: "2026-09-07T06:00:00Z",
      itemId: "inv_1" as never,
      accountId: "acc_seller" as never,
      catalogItemId: "cat_1" as never,
      productId: "cat_1::" as never,
      selectedOptions: [],
      storageLocationId: "loc_1",
      totalQuantity: 3,
      acquisitionCostAmount: "75.00",
      acquisitionCostCurrencyCode: "USD",
    });
    await eventStore.appendToStream({
      streamId: "inventory.item-inv_1",
      expectedVersion: "no_stream",
      context,
      events: [{ eventType: created!.type, payload: created!.data }],
    });
  };
  const seedInProgressClaim = (idempotencyKey: string, requestedQuantity = 3) => {
    idempotencyRows.set(idempotencyKey, {
      inserted: true,
      command_fingerprint: inventoryAdjustmentCommandFingerprint({
        accountId: "acc_seller",
        itemId: "inv_1",
        quantityDelta: -requestedQuantity,
        reason: "Offline sale",
        reasonCode: "sold-offline",
        note: undefined,
        sourceRef: null,
        salePriceAmount: "125.00",
        channel: "card-show",
        collisionMode: "protect-orders",
      }),
      claim_generation: "generation-seeded",
      status: "in_progress",
      result_item_id: null,
      result_version: null,
      result_collision: null,
      created_at: "2026-01-01T00:00:00.000Z",
    });
  };
  const createServices = (store = eventStore) =>
    createInventoryHoldCollisionRuntime({
      eventStore: store,
      checkpointStore: createCheckpointStore(),
      db: db as never,
    });

  return {
    context,
    createServices,
    db,
    eventStore,
    idempotencyRows,
    readAllEvents,
    request,
    seedInProgressClaim,
    seedItem,
    streams,
    get releaseCount() {
      return releaseCount;
    },
  };
}

function adjustedEvent(idempotencyKey: string, quantity: number) {
  return {
    eventType: "inventory.item.adjusted",
    payload: {
      itemId: "inv_1",
      quantityDelta: -quantity,
      reason: "Offline sale",
      reasonCode: "sold-offline",
      sourceRef: null,
      csatOutcomeFact: { idempotencyKey },
    },
  };
}

function offlineSaleEvent(quantity: number) {
  return {
    eventType: "inventory.item.offline-sale-recorded",
    payload: {
      itemId: "inv_1",
      quantity,
      salePriceAmount: "125.00",
      channel: "card-show",
      storageLocationId: "loc_1",
      acquisitionCostAmount: "75.00",
      recordedAt: "2026-08-27T12:00:00.000Z",
    },
  };
}

describe("inventory hold collision runtime", () => {
  it.each(["native", "legacy"])(
    "recovers an interrupted %s keyed sale without decrementing or appending again",
    async (keyKind) => {
      const harness = createRecoveryHarness();
      await harness.seedItem();
      const idempotencyKey = `interrupted-${keyKind}`;
      harness.seedInProgressClaim(idempotencyKey, 1);
      const adjusted = adjustedEvent(idempotencyKey, 1);
      const payload = {
        ...adjusted.payload,
        ...(keyKind === "native" ? { requestIdempotencyKey: idempotencyKey } : {}),
      };
      if (keyKind === "native") delete (payload as { csatOutcomeFact?: unknown }).csatOutcomeFact;
      await harness.eventStore.appendToStream({
        streamId: "inventory.item-inv_1",
        expectedVersion: 1,
        context: harness.context,
        events: [{ ...adjusted, payload }, offlineSaleEvent(1)],
      });
      const before = harness.readAllEvents();
      await expect(
        harness.createServices().reduceItem(harness.request(idempotencyKey, 1), harness.context),
      ).resolves.toMatchObject({ version: 3, appliedQuantity: 1, refusedQuantity: 0 });
      expect(harness.readAllEvents()).toEqual(before);
      expect(harness.idempotencyRows.get(idempotencyKey)).toMatchObject({ status: "completed", result_version: 3 });
      expect(harness.releaseCount).toBe(0);
    },
  );
  it("recovers a committed offline sale after completion fails without appending again or leaking event fields", async () => {
    const harness = createRecoveryHarness({ failNextIdempotencyComplete: true });
    const { context, idempotencyRows, readAllEvents, streams } = harness;
    await harness.seedItem();
    const services = harness.createServices();
    const request = harness.request("offline-sale-completion-recovery");

    await expect(services.reduceItem(request, context)).rejects.toThrow("ledger complete failed");
    expect(idempotencyRows.get(request.offlineSale.idempotencyKey)?.status).toBe("in_progress");
    expect(harness.releaseCount).toBe(0);

    const rawCollision = readAllEvents().find((event) => event.eventType === "inventory.hold-collision-recorded")
      ?.payload as Record<string, unknown>;
    expect(rawCollision).toHaveProperty("collisionId");
    expect(rawCollision).toHaveProperty("totalQuantityAfter");

    const recovered = await services.reduceItem(request, context);
    expect(recovered).toMatchObject({
      itemId: "inv_1",
      version: 3,
      requestedQuantity: 3,
      appliedQuantity: 2,
      refusedQuantity: 1,
    });
    const collisionKeys = [
      "mode",
      "authorizedByRole",
      "requestedQuantity",
      "appliedQuantity",
      "refusedQuantity",
      "heldQuantity",
      "availableQuantity",
      "releasedHoldQuantity",
      "affectedOrders",
    ];
    expect(Object.keys(recovered.collision!)).toEqual(collisionKeys);
    expect(Object.keys(idempotencyRows.get(request.offlineSale.idempotencyKey)!.result_collision!)).toEqual(
      collisionKeys,
    );
    expect(
      streams
        .get("inventory.item-inv_1")
        ?.filter((event) => event.eventType === "inventory.item.offline-sale-recorded"),
    ).toHaveLength(1);
    expect(readAllEvents().filter((event) => event.eventType === "inventory.hold-collision-recorded")).toHaveLength(1);
    expect(harness.releaseCount).toBe(0);
  });

  it("reports why a sale failed even when its claim cannot be released", async () => {
    const harness = createRecoveryHarness();
    await harness.seedItem();
    const query = harness.db.query.getMockImplementation()!;
    harness.db.query.mockImplementation(async (sql, values) => {
      if (sql.includes("DELETE FROM inventory_item_adjustment_idempotency")) {
        throw new Error("current transaction is aborted");
      }
      return query(sql, values);
    });
    const services = harness.createServices({
      ...harness.eventStore,
      appendToStreams: async () => {
        throw new Error("sale append failed");
      },
    });

    await expect(services.reduceItem(harness.request("failed-release"), harness.context)).rejects.toThrow(
      "sale append failed",
    );
  });

  it("does not adopt a different key's otherwise identical offline sale", async () => {
    const harness = createRecoveryHarness();
    await harness.seedItem();
    harness.seedInProgressClaim("first-sale");
    const services = harness.createServices();

    await expect(services.reduceItem(harness.request("second-sale"), harness.context)).resolves.toMatchObject({
      version: 3,
      appliedQuantity: 2,
      refusedQuantity: 1,
    });
    const eventCount = harness.readAllEvents().length;

    await expect(services.reduceItem(harness.request("first-sale"), harness.context)).rejects.toThrow(
      "Inventory adjustment idempotency key is already being processed.",
    );

    expect(harness.idempotencyRows.get("first-sale")).toMatchObject({
      status: "in_progress",
      result_item_id: null,
      result_version: null,
    });
    expect(harness.readAllEvents()).toHaveLength(eventCount);
    expect(
      harness.readAllEvents().filter((event) => event.eventType === "inventory.item.offline-sale-recorded"),
    ).toHaveLength(1);
    expect(harness.releaseCount).toBe(0);
  });

  it("does not adopt an adjacent keyed pair from another account", async () => {
    const harness = createRecoveryHarness();
    await harness.seedItem();
    const idempotencyKey = "wrong-account-sale";
    harness.seedInProgressClaim(idempotencyKey, 1);
    await harness.eventStore.appendToStream({
      streamId: "inventory.item-inv_1",
      expectedVersion: 1,
      context: { ...harness.context, audit: { ...harness.context.audit, forAccountId: "acc_other" } },
      events: [adjustedEvent(idempotencyKey, 1), offlineSaleEvent(1)],
    });
    const before = harness.readAllEvents();
    await expect(
      harness.createServices().reduceItem(harness.request(idempotencyKey, 1), harness.context),
    ).rejects.toThrow("Inventory adjustment idempotency key is already being processed.");
    expect(harness.readAllEvents()).toEqual(before);
    expect(harness.idempotencyRows.get(idempotencyKey)).toMatchObject({ status: "in_progress", result_version: null });
    expect(harness.releaseCount).toBe(0);
  });

  it("preserves zero-applied recovery from durable stock-authority evidence", async () => {
    const harness = createRecoveryHarness({ activeHoldQuantity: 3, failNextIdempotencyComplete: true });
    await harness.seedItem();
    const idempotencyKey = "zero-applied-sale";
    const services = harness.createServices();

    await expect(services.reduceItem(harness.request(idempotencyKey), harness.context)).rejects.toThrow(
      "ledger complete failed",
    );
    const eventCount = harness.readAllEvents().length;

    await expect(services.reduceItem(harness.request(idempotencyKey), harness.context)).resolves.toMatchObject({
      itemId: "inv_1",
      version: 2,
      requestedQuantity: 3,
      appliedQuantity: 0,
      refusedQuantity: 3,
    });
    expect(harness.readAllEvents()).toHaveLength(eventCount);
    expect(
      harness.readAllEvents().filter((event) => event.eventType === "inventory.item.offline-sale-recorded"),
    ).toHaveLength(0);
    expect(harness.idempotencyRows.get(idempotencyKey)?.status).toBe("completed");
    expect(harness.releaseCount).toBe(0);
  });

  it.each([
    [
      "a conflicting native key with a matching legacy key",
      (idempotencyKey: string) => [
        {
          ...adjustedEvent(idempotencyKey, 1),
          payload: { ...adjustedEvent(idempotencyKey, 1).payload, requestIdempotencyKey: "another-request" },
        },
        offlineSaleEvent(1),
      ],
    ],
    [
      "a present null native key with a matching legacy key",
      (idempotencyKey: string) => [
        {
          ...adjustedEvent(idempotencyKey, 1),
          payload: { ...adjustedEvent(idempotencyKey, 1).payload, requestIdempotencyKey: null },
        },
        offlineSaleEvent(1),
      ],
    ],
    [
      "a mismatched adjustment item",
      (idempotencyKey: string) => [
        {
          ...adjustedEvent(idempotencyKey, 1),
          payload: { ...adjustedEvent(idempotencyKey, 1).payload, itemId: "inv_other" },
        },
        offlineSaleEvent(1),
      ],
    ],
    [
      "a mismatched adjustment quantity",
      (idempotencyKey: string) => [adjustedEvent(idempotencyKey, 2), offlineSaleEvent(1)],
    ],
    ["a missing following sale event", (idempotencyKey: string) => [adjustedEvent(idempotencyKey, 1)]],
    [
      "a non-adjacent keyed event pair",
      (idempotencyKey: string) => [
        adjustedEvent(idempotencyKey, 1),
        {
          eventType: "inventory.item.stock-authority-claimed",
          payload: {
            itemId: "inv_1",
            authorityRef: "intervening-event",
            operation: "stock-reduction",
            quantity: 1,
          },
        },
        offlineSaleEvent(1),
      ],
    ],
    [
      "an invalid adjacent sale event",
      (idempotencyKey: string) => [adjustedEvent(idempotencyKey, 1), offlineSaleEvent(2)],
    ],
    [
      "ambiguous keyed event pairs",
      (idempotencyKey: string) => [
        adjustedEvent(idempotencyKey, 1),
        offlineSaleEvent(1),
        adjustedEvent(idempotencyKey, 1),
        offlineSaleEvent(1),
      ],
    ],
  ])("leaves the claim in progress for %s", async (_name, buildEvents) => {
    const harness = createRecoveryHarness();
    await harness.seedItem();
    const idempotencyKey = "poisoned-sale";
    harness.seedInProgressClaim(idempotencyKey, 1);
    await harness.eventStore.appendToStream({
      streamId: "inventory.item-inv_1",
      expectedVersion: 1,
      context: harness.context,
      events: buildEvents(idempotencyKey),
    });
    const eventCount = harness.readAllEvents().length;

    await expect(
      harness.createServices().reduceItem(harness.request(idempotencyKey, 1), harness.context),
    ).rejects.toThrow("Inventory adjustment idempotency key is already being processed.");

    expect(harness.idempotencyRows.get(idempotencyKey)).toMatchObject({
      status: "in_progress",
      result_item_id: null,
      result_version: null,
    });
    expect(harness.readAllEvents()).toHaveLength(eventCount);
    expect(harness.releaseCount).toBe(0);
  });

  it("leaves the claim in progress when a keyed pair reports a mismatched stream", async () => {
    const harness = createRecoveryHarness();
    await harness.seedItem();
    const idempotencyKey = "mismatched-stream-sale";
    harness.seedInProgressClaim(idempotencyKey, 1);
    await harness.eventStore.appendToStream({
      streamId: "inventory.item-inv_1",
      expectedVersion: 1,
      context: harness.context,
      events: [adjustedEvent(idempotencyKey, 1), offlineSaleEvent(1)],
    });
    const mismatchedStore = {
      ...harness.eventStore,
      readStream: async (input: Parameters<typeof harness.eventStore.readStream>[0]) =>
        (await harness.eventStore.readStream(input)).map((event) =>
          event.eventType === "inventory.item.adjusted"
            ? { ...event, streamId: "inventory.item-other" as never }
            : event,
        ),
    };

    await expect(
      harness.createServices(mismatchedStore).reduceItem(harness.request(idempotencyKey, 1), harness.context),
    ).rejects.toThrow("Inventory adjustment idempotency key is already being processed.");

    expect(harness.idempotencyRows.get(idempotencyKey)?.status).toBe("in_progress");
    expect(harness.releaseCount).toBe(0);
  });
});
