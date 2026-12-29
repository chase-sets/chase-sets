import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as checkoutModule } from "../../../index";
import type { CartLineId } from "../../../support/runtime-support/common";
import {
  evolveCheckoutCart,
  initialCheckoutCartState,
  type AddCartLineCommand,
  type CheckoutCartEvent,
} from "../domain/domain";
import { buildCheckoutCartProjectionHandlers } from "../read-model/projection";
import { createCheckoutCartRuntime } from "./runtime";

/**
 * Moving a guest's cart into an account against real PostgreSQL. The cart
 * pages are projected only where a test calls `project`, so every case says
 * how far behind the page is when the buyer signs in.
 */

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["checkout"] as const;
const ACCOUNT = "acc_synthetic_merge_buyer";
const GUEST = "anon_synthetic_merge_device";
const merge = { sourceOwnerId: GUEST, targetAccountId: ACCOUNT as never };
let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>> | undefined;
let pool: PgTransactionalPool;

const context: EventStoreContext = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_synthetic_merge" as never, forAccountId: ACCOUNT as never },
};

type Hooks = {
  /** Runs once, just before the next append that touches the account's or the guest's cart. */
  beforeAppend: (() => Promise<void>) | null;
  /** Runs before every such append. */
  beforeEveryAppend: (() => Promise<void>) | null;
  /** Lets this many appends through, then fails before the next one is stored. */
  failAfterAppends: number | null;
  loseNextAcknowledgement: boolean;
};

/** The real store with faults around its appends. What PostgreSQL stores is unchanged. */
function cartRuntime() {
  const store = createPostgresEventStore({ pool });
  const hooks: Hooks = {
    beforeAppend: null,
    beforeEveryAppend: null,
    failAfterAppends: null,
    loseNextAcknowledgement: false,
  };
  async function around<T>(append: () => Promise<T>): Promise<T> {
    const once = hooks.beforeAppend;
    hooks.beforeAppend = null;
    await once?.();
    await hooks.beforeEveryAppend?.();
    if (hooks.failAfterAppends !== null) {
      if (hooks.failAfterAppends === 0) throw new Error("synthetic worker stopped");
      hooks.failAfterAppends -= 1;
    }
    const stored = await append();
    if (hooks.loseNextAcknowledgement) {
      hooks.loseNextAcknowledgement = false;
      throw new Error("synthetic connection reset after commit");
    }
    return stored;
  }
  const eventStore: EventStore = {
    ...store,
    appendToStream: (input) => around(() => store.appendToStream(input)),
    appendToStreams: (inputs) => around(() => store.appendToStreams!(inputs)),
  };
  return { hooks, runtime: createCheckoutCartRuntime({ eventStore, checkpointStore: {} as never, db: pool }) };
}

const streamId = (ownerKey: string) => `checkout.cart-${ownerKey}`;

async function events(ownerKey: string) {
  return readCompleteStream(createPostgresEventStore({ pool }), { streamId: streamId(ownerKey) });
}

async function eventTypes(ownerKey: string) {
  return (await events(ownerKey)).map((event) => event.eventType.replace("checkout.cart.", ""));
}

async function lines(ownerKey: string) {
  return (await events(ownerKey)).reduce(
    (state, event) => evolveCheckoutCart(state, { type: event.eventType, data: event.payload } as CheckoutCartEvent),
    initialCheckoutCartState,
  ).lines;
}

async function quantities(ownerKey: string) {
  return Object.fromEntries((await lines(ownerKey)).map((line) => [line.lineId, line.quantity]));
}

/** Brings one owner's cart page level with their stream. */
async function project(ownerKey: string) {
  const handlers = buildCheckoutCartProjectionHandlers(pool);
  await pool.query("DELETE FROM checkout_cart_line_pages WHERE buyer_account_id = $1", [ownerKey]);
  for (const event of await events(ownerKey)) {
    await handlers[event.eventType]?.(
      buildTransportEvent(event.eventType, event.payload as Record<string, unknown>, {
        id: event.eventId,
        streamId: event.streamId,
        tenantId: "tnt_test",
        audit: { performedByUserId: "usr_synthetic_merge", forAccountId: ACCOUNT },
        timing: { occurredAt: "2026-12-01T00:00:00.000Z", recordedAt: "2026-12-01T00:00:00.000Z" },
      }),
    );
  }
}

async function add(ownerKey: string, lineId: string, more: Partial<AddCartLineCommand> = {}) {
  await cartRuntime().runtime.commandHandler({
    streamId: streamId(ownerKey),
    command: {
      type: "AddCartLine",
      buyerAccountId: ownerKey as never,
      lineId: lineId as CartLineId,
      catalogItemId: `cat_${lineId}`,
      productId: `cat_${lineId}::`,
      itemLanguageCode: "en",
      itemTitle: `Synthetic ${lineId}`,
      itemSubtitle: null,
      itemImageUrl: null,
      selectedOptions: [],
      productSummary: null,
      quantity: 1,
      ...more,
    },
    context,
  });
}

async function setQuantity(ownerKey: string, lineId: string, quantity: number) {
  await cartRuntime().runtime.commandHandler({
    streamId: streamId(ownerKey),
    command: { type: "SetCartLineQuantity", actingOwnerKey: ownerKey, lineId: lineId as CartLineId, quantity },
    context,
  });
}

async function remove(ownerKey: string, lineId: string) {
  await cartRuntime().runtime.commandHandler({
    streamId: streamId(ownerKey),
    command: { type: "RemoveCartLine", actingOwnerKey: ownerKey, lineId: lineId as CartLineId },
    context,
  });
}

const lockedTo = (listingId: string, sellerAccountId: string) => ({
  fulfillmentMode: "locked-listing" as const,
  lockedListingId: listingId,
  selectedListingSnapshot: {
    listingId,
    sellerAccountId,
    sellerDisplayName: "Synthetic seller",
    sellerSlug: "synthetic-seller",
    priceAmount: "12.50",
    priceCurrencyCode: "USD",
    listingStreamVersion: 3,
    source: "synthetic",
  },
});

describeDb("moving a guest's cart into an account against real PostgreSQL", () => {
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "cart_merge");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.checkout;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ checkout: pool });
    await bootstrapContextDatabase(checkoutModule, pool);
  });

  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
    pools = undefined;
  });

  describe("when the cart page is behind", () => {
    it("moves a line the page does not show yet", async () => {
      await add(GUEST, "cli_first");
      await project(GUEST);
      await add(GUEST, "cli_second", { quantity: 2 });

      const result = await cartRuntime().runtime.mergeCartIntoAccount(merge, context);

      expect(await quantities(ACCOUNT)).toEqual({ cli_first: 1, cli_second: 2 });
      expect(await quantities(GUEST)).toEqual({});
      expect(result).toEqual({ mergedLineCount: 2 });
    });

    it("moves every line when the page shows none", async () => {
      await add(GUEST, "cli_first");

      await cartRuntime().runtime.mergeCartIntoAccount(merge, context);

      expect(await quantities(ACCOUNT)).toEqual({ cli_first: 1 });
      expect(await quantities(GUEST)).toEqual({});
    });

    it("moves the latest quantity and seller choice, and not a line the guest removed", async () => {
      await add(GUEST, "cli_quantity");
      await add(GUEST, "cli_choice");
      await add(GUEST, "cli_removed");
      await project(GUEST);
      await setQuantity(GUEST, "cli_quantity", 4);
      const choice = lockedTo("lst_synthetic", "acc_synthetic_seller");
      await cartRuntime().runtime.commandHandler({
        streamId: streamId(GUEST),
        command: {
          type: "SetCartLineFulfillment",
          actingOwnerKey: GUEST,
          lineId: "cli_choice" as CartLineId,
          ...choice,
          sellerPreferenceId: "acc_synthetic_seller",
          availabilityState: "changed",
        },
        context,
      });
      await remove(GUEST, "cli_removed");

      await cartRuntime().runtime.mergeCartIntoAccount(merge, context);

      expect(await quantities(ACCOUNT)).toEqual({ cli_quantity: 4, cli_choice: 1 });
      expect((await lines(ACCOUNT)).find((line) => line.lineId === "cli_choice")).toMatchObject({
        ...choice,
        sellerPreferenceId: "acc_synthetic_seller",
        availabilityState: "changed",
      });
    });

    it("does not add a line the account's page does not show yet a second time", async () => {
      await add(GUEST, "cli_both", { quantity: 5 });
      await project(GUEST);
      await add(ACCOUNT, "cli_both", { quantity: 2 });

      const result = await cartRuntime().runtime.mergeCartIntoAccount(merge, context);

      // The account already has this line: its own quantity stands.
      expect(await eventTypes(ACCOUNT)).toEqual(["line-added"]);
      expect(await quantities(ACCOUNT)).toEqual({ cli_both: 2 });
      expect(await quantities(GUEST)).toEqual({});
      expect(result).toEqual({ mergedLineCount: 1 });
    });
  });

  it.each(["available", "unavailable", "changed", "waiting-for-supply"] as const)(
    "keeps every fact of a line that is %s, apart from its stored picture",
    async (availabilityState) => {
      await add(GUEST, "cli_facts", {
        ...lockedTo("lst_synthetic", "acc_synthetic_seller"),
        itemSubtitle: "Synthetic set",
        itemImageUrl: "https://example.test/stored.webp",
        itemImageLoadingUrl: "https://example.test/loading.webp",
        selectedOptions: [{ dimensionId: "condition", optionId: "nm" }] as never,
        productSummary: "Near Mint",
        sellerPreferenceId: "acc_synthetic_seller",
        quantity: 3,
        availabilityState,
      });
      const before = (await lines(GUEST))[0];
      await project(GUEST);

      await cartRuntime().runtime.mergeCartIntoAccount(merge, context);

      expect(await lines(ACCOUNT)).toEqual([{ ...before, itemImageUrl: null, itemImageLoadingUrl: null }]);
    },
  );

  it("keeps the account's own lines, and a line for the same product as its own line", async () => {
    const product = { catalogItemId: "cat_same", productId: "cat_same::" };
    await add(ACCOUNT, "cli_account", { ...product, quantity: 2 });
    await add(GUEST, "cli_guest", { ...product, quantity: 3 });
    await project(ACCOUNT);
    await project(GUEST);

    await cartRuntime().runtime.mergeCartIntoAccount(merge, context);

    expect(await quantities(ACCOUNT)).toEqual({ cli_account: 2, cli_guest: 3 });
  });

  describe("when the carts change during the merge", () => {
    it("keeps a line the guest adds meanwhile", async () => {
      await add(GUEST, "cli_first");
      await project(GUEST);
      const h = cartRuntime();
      h.hooks.beforeAppend = () => add(GUEST, "cli_meanwhile", { quantity: 2 });

      await h.runtime.mergeCartIntoAccount(merge, context);

      expect(await quantities(ACCOUNT)).toEqual({ cli_first: 1, cli_meanwhile: 2 });
      expect(await quantities(GUEST)).toEqual({});
    });

    it("takes a quantity the guest sets meanwhile", async () => {
      await add(GUEST, "cli_first");
      await project(GUEST);
      const h = cartRuntime();
      h.hooks.beforeAppend = () => setQuantity(GUEST, "cli_first", 6);

      await h.runtime.mergeCartIntoAccount(merge, context);

      expect(await quantities(ACCOUNT)).toEqual({ cli_first: 6 });
    });

    it("keeps a line the account adds meanwhile", async () => {
      await add(GUEST, "cli_first");
      await project(GUEST);
      const h = cartRuntime();
      h.hooks.beforeAppend = () => add(ACCOUNT, "cli_account");

      await h.runtime.mergeCartIntoAccount(merge, context);

      expect(await quantities(ACCOUNT)).toEqual({ cli_account: 1, cli_first: 1 });
      expect(await quantities(GUEST)).toEqual({});
    });

    it("does not add a line twice when a server of the previous release adds it meanwhile", async () => {
      await add(GUEST, "cli_first", { quantity: 2 });
      await project(GUEST);
      const h = cartRuntime();
      h.hooks.beforeAppend = () => add(ACCOUNT, "cli_first", { quantity: 2 });

      await h.runtime.mergeCartIntoAccount(merge, context);

      expect(await eventTypes(ACCOUNT)).toEqual(["line-added"]);
      expect(await quantities(ACCOUNT)).toEqual({ cli_first: 2 });
      expect(await quantities(GUEST)).toEqual({});
    });

    it("moves each line once when two merges run together", async () => {
      await add(GUEST, "cli_first", { quantity: 2 });
      await add(GUEST, "cli_second");
      await project(GUEST);

      const results = await Promise.all([
        cartRuntime().runtime.mergeCartIntoAccount(merge, context),
        cartRuntime().runtime.mergeCartIntoAccount(merge, context),
      ]);

      expect(await eventTypes(ACCOUNT)).toEqual(["line-added", "line-added"]);
      expect(await quantities(ACCOUNT)).toEqual({ cli_first: 2, cli_second: 1 });
      expect(await eventTypes(GUEST)).toEqual(["line-added", "line-added", "checked-out"]);
      expect(results.map((result) => result.mergedLineCount).sort()).toEqual([0, 2]);
    });

    it("gives a guest's lines to one account when two accounts merge the same cart together", async () => {
      const other = "acc_synthetic_merge_other";
      await add(GUEST, "cli_first");
      await project(GUEST);

      await Promise.all([
        cartRuntime().runtime.mergeCartIntoAccount(merge, context),
        cartRuntime().runtime.mergeCartIntoAccount({ ...merge, targetAccountId: other as never }, context),
      ]);

      expect([...(await lines(ACCOUNT)), ...(await lines(other))]).toHaveLength(1);
      expect(await quantities(GUEST)).toEqual({});
    });

    it("gives up without losing a line when the guest's cart keeps changing", async () => {
      await add(GUEST, "cli_first");
      await project(GUEST);
      const h = cartRuntime();
      let quantity = 1;
      h.hooks.beforeEveryAppend = () => setQuantity(GUEST, "cli_first", (quantity += 1));

      await expect(h.runtime.mergeCartIntoAccount(merge, context)).rejects.toMatchObject({
        code: "concurrency_conflict",
      });

      expect(await quantities(ACCOUNT)).toEqual({});
      expect(await quantities(GUEST)).toEqual({ cli_first: quantity });
      expect(quantity).toBeLessThan(10);
    });
  });

  describe("when a merge is interrupted", () => {
    it.each([0, 1, 2])("stops before append %i, and a retry moves each line once", async (appends) => {
      await add(GUEST, "cli_first", { quantity: 2 });
      await add(GUEST, "cli_second", { quantity: 3 });
      await project(GUEST);
      const h = cartRuntime();
      h.hooks.failAfterAppends = appends;
      await h.runtime.mergeCartIntoAccount(merge, context).catch(() => undefined);

      // Whatever was stored, no line is in both carts and none is in neither.
      const moved = await quantities(ACCOUNT);
      const left = await quantities(GUEST);
      expect(Object.keys(moved).filter((lineId) => lineId in left)).toEqual([]);
      expect({ ...moved, ...left }).toEqual({ cli_first: 2, cli_second: 3 });

      await cartRuntime().runtime.mergeCartIntoAccount(merge, context);
      expect(await eventTypes(ACCOUNT)).toEqual(["line-added", "line-added"]);
      expect(await quantities(ACCOUNT)).toEqual({ cli_first: 2, cli_second: 3 });
      expect(await quantities(GUEST)).toEqual({});
    });

    it("adds nothing on a retry after a stored merge lost its answer, even once the account changed the line", async () => {
      await add(GUEST, "cli_first");
      await add(GUEST, "cli_removed");
      await project(GUEST);
      const h = cartRuntime();
      h.hooks.loseNextAcknowledgement = true;
      await expect(h.runtime.mergeCartIntoAccount(merge, context)).rejects.toThrow("connection reset after commit");
      await setQuantity(ACCOUNT, "cli_first", 7);
      await remove(ACCOUNT, "cli_removed");

      const retried = await h.runtime.mergeCartIntoAccount(merge, context);

      expect(retried).toEqual({ mergedLineCount: 0 });
      expect(await quantities(ACCOUNT)).toEqual({ cli_first: 7 });
      expect(await quantities(GUEST)).toEqual({});
    });

    it("finishes a merge the previous release left half done", async () => {
      await add(GUEST, "cli_first", { quantity: 2 });
      await add(GUEST, "cli_second", { quantity: 3 });
      await add(ACCOUNT, "cli_first", { quantity: 2 });
      await project(GUEST);

      await cartRuntime().runtime.mergeCartIntoAccount(merge, context);

      expect(await quantities(ACCOUNT)).toEqual({ cli_first: 2, cli_second: 3 });
      expect(await quantities(GUEST)).toEqual({});
    });
  });

  describe("when a line or a cart cannot be moved", () => {
    it("leaves the account's own listing in the guest's cart and moves the rest", async () => {
      await add(GUEST, "cli_own", lockedTo("lst_own", ACCOUNT));
      await add(GUEST, "cli_other");
      await project(GUEST);

      const result = await cartRuntime().runtime.mergeCartIntoAccount(merge, context);

      expect(result).toEqual({ mergedLineCount: 1 });
      expect(await quantities(ACCOUNT)).toEqual({ cli_other: 1 });
      expect(await quantities(GUEST)).toEqual({ cli_own: 1 });
      expect(await eventTypes(GUEST)).toEqual(["line-added", "line-added", "line-removed"]);
      expect(await cartRuntime().runtime.mergeCartIntoAccount(merge, context)).toEqual({ mergedLineCount: 0 });
    });

    it.each([GUEST, ACCOUNT])("stores nothing when an event of %s cannot be read", async (damaged) => {
      await add(GUEST, "cli_first");
      await add(ACCOUNT, "cli_account");
      await createPostgresEventStore({ pool }).appendToStream({
        streamId: streamId(damaged),
        expectedVersion: 1,
        context,
        events: [{ eventType: "checkout.cart.from-a-later-release", payload: { lineId: "cli_first" } } as never],
      });
      await project(GUEST);
      const before = [await eventTypes(GUEST), await eventTypes(ACCOUNT)];

      await expect(cartRuntime().runtime.mergeCartIntoAccount(merge, context)).rejects.toThrow();

      expect([await eventTypes(GUEST), await eventTypes(ACCOUNT)]).toEqual(before);
    });

    it("stores nothing when another account has claimed the guest's cart", async () => {
      await add(GUEST, "cli_first");
      await project(GUEST);
      await cartRuntime().runtime.claimCart(
        { sourceOwnerKey: GUEST, accountId: "acc_synthetic_merge_other" as never },
        context,
      );

      await expect(cartRuntime().runtime.mergeCartIntoAccount(merge, context)).rejects.toThrow(
        "Cart is owned by a different account.",
      );

      expect(await eventTypes(ACCOUNT)).toEqual([]);
      expect(await quantities(GUEST)).toEqual({ cli_first: 1 });
    });

    it("writes nothing for a guest without a cart", async () => {
      expect(await cartRuntime().runtime.mergeCartIntoAccount(merge, context)).toEqual({ mergedLineCount: 0 });
      expect(await eventTypes(ACCOUNT)).toEqual([]);
      expect(await eventTypes(GUEST)).toEqual([]);
    });
  });
});
