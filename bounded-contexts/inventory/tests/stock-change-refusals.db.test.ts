import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { getEventCommitMetadata, runWithEventCommitMetadata } from "@chase-sets/event-core/consistency";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { createId } from "@chase-sets/primitives/typed-ids";
import { buildInventoryApi, type InventoryApiEnv } from "../api";
import { module as inventoryModule } from "../index";
import { withInventoryMutationAttempt } from "../support/runtime-support/mutation-attempt";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for stock change refusal DB tests in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;

const MOST = 2_147_483_647;
const context = {
  tenantId: "tnt_seller",
  audit: { performedByUserId: "usr_seller", forAccountId: "acc_seller" },
} as never;
const address = {
  name: "Card Shop",
  line1: "1 Main St",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};

describeDb("stock changes that could not be read or shown afterwards", () => {
  let pools: Readonly<Record<"inventory", PgTransactionalPool>>;
  let services: ReturnType<typeof inventoryModule.createServices>;
  let app: Hono<InventoryApiEnv>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["inventory"], "stock_refusals");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  afterAll(async () => closeMultiContextTestPools(pools));
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    services = inventoryModule.createServices(pools.inventory, {});
    app = new Hono<InventoryApiEnv>();
    app.onError(errorHandler);
    app.use("*", async (c, next) => {
      c.set("actor", {
        accountId: "acc_seller",
        roleKey: "owner",
        permissions: ["inventory.view", "inventory.manage"],
      } as never);
      c.set("context", context);
      await next();
    });
    app.route("/", buildInventoryApi(services));
    await pools.inventory.query(
      `INSERT INTO inventory_storage_locations
         (storage_location_id, account_id, name, ship_from_code, ship_from_address, is_archived)
       VALUES ('loc_a', 'acc_seller', 'A', 'S1', $1, false)`,
      [JSON.stringify(address)],
    );
    await pools.inventory.query(
      `INSERT INTO inventory_catalog_items (catalog_item_id, title, status, product_schema)
       VALUES ('cat_card', 'Dragonite', 'active', '{"canonicalDimensionOrder":[],"dimensions":[]}'::jsonb)`,
    );
  });

  const post = async (path: string, body: Readonly<Record<string, unknown>>, attempt: string = randomUUID()) => {
    const response = await app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Inventory-Mutation-Attempt": attempt },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const refused = (message: string) => ({ status: 400, body: { error: { code: "validation_failed", message } } });
  const noReason = refused("Choose why the quantity changed.");
  const tooMany = refused("Inventory mutation quantity is invalid.");
  const card = { catalogItemId: "cat_card", selectedOptions: [], storageLocationId: "loc_a" };
  const add = async (totalQuantity: number) => {
    const created = await post("/items", { ...card, totalQuantity });
    expect(created).toMatchObject({ status: 201 });
    return String(created.body.id);
  };
  const adjust = (itemId: string, body: Readonly<Record<string, unknown>>, attempt?: string) =>
    post(`/items/${itemId}/adjustments`, body, attempt);
  const hold = (itemId: string, quantity: number, reason?: string) =>
    post(`/items/${itemId}/holds`, { quantity, ...(reason === undefined ? {} : { reason }) });
  /** Everything a refused change must leave as it was. */
  const stored = async () =>
    (
      await pools.inventory.query<{ events: string; attempts: string; locations: string }>(
        `SELECT (SELECT count(*) FROM event_store_events) AS events,
                (SELECT count(*) FROM inventory_mutation_attempts) AS attempts,
                (SELECT count(*) FROM inventory_storage_locations) AS locations`,
      )
    ).rows[0];
  const total = async (itemId: string) =>
    (await services.items.readCurrentStock({ accountId: "acc_seller" as never, itemId })).totalQuantity;
  /** What an earlier release stored for a change or a hold without a reason. */
  const forgetReason = (eventType: string, reason: string) =>
    pools.inventory.query(
      "UPDATE event_store_events SET payload = jsonb_set(payload, '{reason}', to_jsonb($2::text)) WHERE event_type = $1",
      [eventType, reason],
    );

  it("refuses a change without a reason, and the item can still be changed", async () => {
    const itemId = await add(5);
    const before = await stored();
    for (const reason of [{}, { reason: "" }, { reason: "  " }, { reason: null }]) {
      expect(await adjust(itemId, { quantityDelta: 1, ...reason })).toMatchObject(noReason);
      expect(await adjust(itemId, { quantityDelta: -1, ...reason })).toMatchObject(noReason);
    }
    expect(await stored()).toEqual(before);
    expect(await adjust(itemId, { quantityDelta: 1, reason: " Found " })).toMatchObject({ status: 200 });
    expect(await adjust(itemId, { quantityDelta: -2, reason: "Lost" })).toMatchObject({ status: 200 });
    expect(await total(itemId)).toBe(4);
  });

  it("refuses a hold without a reason, and one that has nothing to take without a reason", async () => {
    const itemId = await add(2);
    const before = await stored();
    for (const reason of [undefined, "", " "])
      expect(await hold(itemId, 1, reason)).toMatchObject(refused("Give a reason for the hold."));
    expect(await stored()).toEqual(before);
    expect(await hold(itemId, 2, "For a show")).toMatchObject({ status: 201 });
    const held = await stored();
    // Every copy is held, so this would only have recorded that the hold stood in the way.
    expect(await adjust(itemId, { quantityDelta: -1, reason: "" })).toMatchObject(noReason);
    expect(await stored()).toEqual(held);
  });

  it("refuses more of an item than its total can hold, before anything is stored", async () => {
    const empty = await stored();
    for (const quantity of [MOST + 1, Number.MAX_SAFE_INTEGER]) {
      expect(await post("/items", { ...card, totalQuantity: quantity })).toMatchObject(tooMany);
      expect(
        await post("/items/listing-stock/ensure", {
          catalogItemId: "cat_card",
          selectedOptions: [],
          quantity,
          shipFromAddress: address,
        }),
      ).toMatchObject(tooMany);
    }
    expect(await stored()).toEqual(empty);

    const itemId = await add(MOST - 1);
    const before = await stored();
    expect(await adjust(itemId, { quantityDelta: 2, reason: "Found" })).toMatchObject(tooMany);
    expect(await adjust(itemId, { quantityDelta: -(MOST + 1), reason: "Lost" })).toMatchObject(tooMany);
    expect(await stored()).toEqual(before);
    expect(await adjust(itemId, { quantityDelta: 1, reason: "Found" })).toMatchObject({ status: 200 });
    expect(await total(itemId)).toBe(MOST);

    // Counting one more in joins the same entry, once the stock list shows it.
    await pools.inventory.query(
      `INSERT INTO inventory_items (item_id, account_id, catalog_catalog_item_id, product_id, selected_options,
         storage_location_id, total_quantity, updated_at)
       SELECT payload ->> 'itemId', 'acc_seller', 'cat_card', payload ->> 'productId', '[]', 'loc_a', $2, now()
       FROM event_store_events WHERE event_type = 'inventory.item.created' AND payload ->> 'itemId' = $1`,
      [itemId, MOST],
    );
    const full = await stored();
    expect(
      await post("/stock-intake", {
        storageLocationId: "loc_a",
        lines: [{ catalogItemId: "cat_card", selectedOptions: [], quantity: 1 }],
      }),
    ).toMatchObject({ status: 400, body: { error: { message: "Inventory mutation quantity is invalid." } } });
    expect(await stored()).toEqual(full);
  });

  it("reads and changes an item whose earlier change or hold has no reason", async () => {
    const itemId = await add(5);
    expect(await adjust(itemId, { quantityDelta: 2, reason: "Found" })).toMatchObject({ status: 200 });
    await forgetReason("inventory.item.adjusted", "");
    const placed = await hold(itemId, 1, "For a show");
    expect(placed).toMatchObject({ status: 201 });
    await forgetReason("inventory.hold.placed", " ");

    expect(await adjust(itemId, { quantityDelta: 1, reason: "Found" })).toMatchObject({ status: 200 });
    expect(await adjust(itemId, { quantityDelta: -2, reason: "Lost" })).toMatchObject({ status: 200 });
    expect(
      await post(`/items/${itemId}/offline-sales`, {
        quantity: 1,
        channel: "in-store",
        idempotencyKey: randomUUID(),
      }),
    ).toMatchObject({ status: 200 });
    expect(await total(itemId)).toBe(5);
    expect(await hold(itemId, 1, "For a friend")).toMatchObject({ status: 201 });
    await services.holds.releaseHold(
      { accountId: "acc_seller", holdId: String(placed.body.id), releaseReason: "manual" },
      withInventoryMutationAttempt(context, randomUUID()),
    );
  });

  it("answers a hold the item can't take with the reason", async () => {
    const itemId = await add(2);
    const before = await stored();
    expect(await hold(itemId, 3, "For a show")).toMatchObject(
      refused("Holds cannot exceed the available quantity for an inventory item."),
    );
    expect(await hold(createId("inv"), 1, "For a show")).toMatchObject(refused("Inventory item not found."));
    expect(await stored()).toEqual(before);
    expect(await hold(itemId, 2, "For a show")).toMatchObject({ status: 201 });
  });

  const returned = "return-restocked";
  const pendingReturn = (itemId: string, quantity: number) =>
    services.restockDecisions.markPending(
      {
        accountId: "acc_seller",
        orderId: createId("ord"),
        itemId,
        quantity,
        reservationRequestId: createId("rsv"),
        source: "shipment-returned",
        shipmentId: null,
        returnReason: null,
        pendingAt: "2026-12-29T00:00:00.000Z",
      },
      context,
    );
  const decide = (decisionId: string, outcome: string) =>
    post(`/restock-decisions/${decisionId}/decision`, { outcome, expectedVersion: 1 });

  it("leaves the reason of a restocked return to the return itself", async () => {
    const itemId = await add(5);
    const before = await stored();
    for (const quantityDelta of [1, -1]) {
      expect(await adjust(itemId, { quantityDelta, reason: "Back in stock", reasonCode: returned })).toMatchObject(
        noReason,
      );
      expect(await adjust(itemId, { quantityDelta, reason: ` ${returned} ` })).toMatchObject(
        refused("Copies from a return go back into stock from the return. Choose another reason."),
      );
    }
    expect(await stored()).toEqual(before);

    const { decisionId } = await pendingReturn(itemId, 2);
    expect(await decide(decisionId, "restocked")).toMatchObject({ status: 200 });
    expect(await total(itemId)).toBe(7);
  });

  it.each(["restocked", "written-off"])(
    "takes a decision (%s) for an item whose stock was once changed by hand with that reason",
    async (outcome) => {
      const itemId = await add(5);
      expect(await adjust(itemId, { quantityDelta: 1, reason: "Found", reasonCode: "found" })).toMatchObject({
        status: 200,
      });
      // What an earlier release stored when a seller chose it.
      await pools.inventory.query(
        `UPDATE event_store_events
         SET payload = payload || jsonb_build_object('reason', $1::text, 'reasonCode', $1::text)
         WHERE event_type = 'inventory.item.adjusted'`,
        [returned],
      );
      const { decisionId } = await pendingReturn(itemId, 2);
      expect(await decide(decisionId, outcome)).toMatchObject({ status: 200 });
      expect(await total(itemId)).toBe(outcome === "restocked" ? 8 : 6);

      // The next return of the same item reads the one before it as well.
      const next = await pendingReturn(itemId, 1);
      expect(await decide(next.decisionId, "restocked")).toMatchObject({ status: 200 });
      expect(await total(itemId)).toBe(outcome === "restocked" ? 9 : 7);
    },
  );

  it("says which event a changed channel allocation was stored as, so a read can wait for it", async () => {
    const inventoryItemId = await add(5);
    const command = { accountId: "acc_seller", inventoryItemId, mode: "shared-pool" as const, partitions: [] };
    const [result, committed] = await runWithEventCommitMetadata(async () => [
      await services.channelStockAllocations.set({ ...command, expectedRevision: 0 }, context),
      getEventCommitMetadata(),
    ]);
    expect(result).toMatchObject({ kind: "applied" });
    expect(committed.sources).toMatchObject([{ sourceContextName: "inventory", eventIds: [expect.any(String)] }]);
  });

  it("still answers a repeat of a change that was stored without a reason", async () => {
    const itemId = await add(5);
    const attempt = randomUUID();
    const change = { quantityDelta: 1, reason: "Found" };
    const first = await adjust(itemId, change, attempt);
    expect(first).toMatchObject({ status: 200 });
    const before = await stored();
    await forgetReason("inventory.item.adjusted", "");
    expect(await adjust(itemId, change, attempt)).toEqual(first);
    expect(await stored()).toEqual(before);
  });
});
