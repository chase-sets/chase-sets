import { evolveCheckoutCart, initialCheckoutCartState, type CheckoutCartEvent } from "../../cart/domain/domain";
import { readFileSync } from "node:fs";
import {
  evolveCheckoutSession,
  initialCheckoutSessionState,
  type CheckoutSessionEvent,
  type CheckoutSessionState,
} from "../domain/domain";
import type { CheckoutFulfillmentPreview } from "../domain/fulfillment-preview";
import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createPostgresEventStore, eventStoreMaxPayloadBytes } from "@chase-sets/event-core-postgres";
import type { PostageLabelProvider } from "@chase-sets/postage-labels";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type {
  AppendToStreamInput,
  GlobalPosition,
  ReadAllInput,
  ReadStreamInput,
  StoredEvent,
} from "@chase-sets/event-core/storage";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { cartReadinessDecisionsFromSnapshot, createCartReadinessSnapshot } from "../../cart/domain/readiness";
import type { CheckoutCartLineRow } from "../../cart/read-model/queries";
import { createCheckoutCartRuntime, type CheckoutCartServices } from "../../cart/api/runtime";
import { cartAttemptDriver } from "../../../tests/cart-attempt-driver";
import { CheckoutDomainError } from "../../../support/runtime-support/common";
import type { CheckoutSessionRow } from "../read-model/queries";
import { createCheckoutSessionRuntime, OrderCartCleanupError, type CheckoutSessionServices } from "./runtime";
import {
  CHECKOUT_MAX_CART_LINES,
  createCheckoutSessionEntryServices,
  GUEST_CHECKOUT_MAX_CART_LINES,
} from "./session-entry";
import { createCheckoutSessionReadServices } from "./session-read";
import { createCheckoutSessionCleanupService } from "./session-cleanup";

const context = {
  tenantId: "tnt_test" as never,
  audit: {
    performedByUserId: "usr_buyer" as never,
    forAccountId: "acc_buyer" as never,
  },
};

const productMeasureSnapshot = {
  catalogItemId: "cat_1",
  productId: "cat_1::",
  selectedOptions: [],
  measureVersion: "pm_test_raw_v1",
  unitLengthInches: 3.5,
  unitWidthInches: 2.5,
  unitHeightInches: 0.02,
  unitWeightOunces: 0.08,
  physicalFlags: ["bendable"],
  stackBehavior: "stackable-thickness",
  source: "profile",
  confidence: "measured",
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

const readyCartLine: CheckoutCartLineRow = {
  buyer_account_id: "acc_buyer",
  line_id: "cli_1",
  catalog_catalog_item_id: "cat_1",
  product_id: "cat_1::",
  item_language_code: "en",
  item_title: "Charizard",
  item_subtitle: null,
  item_image_url: null,
  item_image_srcset: null,
  item_image_loading_url: null,
  item_image_loading_alt: null,
  item_image_loading_srcset: null,
  selected_options: [],
  product_summary: null,
  quantity: 1,
  fulfillment_mode: "locked-listing",
  locked_listing_id: "lst_1",
  selected_listing_id: null,
  selected_listing_seller_account_id: null,
  selected_listing_seller_display_name: null,
  selected_listing_seller_slug: null,
  selected_listing_price_amount: null,
  selected_listing_snapshot_source: null,
  selected_listing_snapshot_captured_at: null,
  seller_preference_id: null,
  availability_state: "available",
  seller_options: [
    {
      listing_id: "lst_1",
      seller_account_id: "acc_seller",
      seller_slug: "seller",
      seller_display_name: "Card Vault",
      seller_average_rating: null,
      seller_review_count: 0,
      price_amount: "25.00",
      price_currency_code: "USD",
      listing_stream_version: 7,
      available_quantity: 1,
      product_summary: null,
      product_measure_snapshot: productMeasureSnapshot,
    },
  ],
  created_at: "2026-06-09T00:00:00.000Z",
  updated_at: "2026-06-09T00:00:00.000Z",
};

const optimizationCartLine: CheckoutCartLineRow = {
  ...readyCartLine,
  line_id: "cli_optimized",
  locked_listing_id: "lst_expensive",
  seller_options: [
    {
      ...readyCartLine.seller_options[0]!,
      listing_id: "lst_expensive",
      seller_account_id: "acc_current",
      seller_slug: "current-seller",
      seller_display_name: "Current Seller",
      price_amount: "30.00",
    },
    {
      ...readyCartLine.seller_options[0]!,
      listing_id: "lst_lower",
      seller_account_id: "acc_lower",
      seller_slug: "lower-seller",
      seller_display_name: "Lower Seller",
      price_amount: "24.00",
    },
  ],
};

const secondSellerCartLine: CheckoutCartLineRow = {
  ...readyCartLine,
  line_id: "cli_second",
  catalog_catalog_item_id: "cat_2",
  product_id: "cat_2::",
  item_title: "Blastoise",
  locked_listing_id: "lst_second",
  seller_options: [
    {
      ...readyCartLine.seller_options[0]!,
      listing_id: "lst_second",
      seller_account_id: "acc_second_seller",
      seller_slug: "second-seller",
      seller_display_name: "Second Seller",
      price_amount: "10.00",
    },
  ],
};

/** A Cart double whose every attempt commits: each line command succeeds once. */
function committedCartAttempt() {
  return vi.fn<CheckoutCartServices["executeCartAttempt"]>(async (request) => ({
    replayed: false,
    result: {
      schemaVersion: 1,
      kind: request.kind,
      fingerprint: "0".repeat(64),
      actorBinding: { kind: request.ownerKey.startsWith("anon_") ? "anonymous" : "account", digest: "0".repeat(64) },
      target: request.target,
      requestHash: request.requestHash,
      ownerStatus: "committed",
      vector: request.commands.map((command, index) => ({
        index,
        command: command.type,
        outcome: "succeeded",
        lineId: "lineId" in command ? command.lineId : null,
        status: command.type === "checkout" ? "checked-out" : "removed",
        version: 1,
        message: null,
      })),
    },
  }));
}

function createCartServices(lines: readonly CheckoutCartLineRow[] = [readyCartLine]) {
  return {
    listCartLines: vi.fn(async () => lines),
    listAuthorizedCartLines: vi.fn<CheckoutCartServices["listAuthorizedCartLines"]>(async () => [...lines]),
    listClaimedOwnerKeys: vi.fn<CheckoutCartServices["listClaimedOwnerKeys"]>(async () => []),
    executeCartAttempt: committedCartAttempt(),
    createReadinessSnapshot: vi.fn(async () => createCartReadinessSnapshot(lines)),
  };
}

function createUnionCartServices(
  accountLines: readonly CheckoutCartLineRow[],
  anonymousLines: readonly CheckoutCartLineRow[],
  anonymousCartId = "anon_cart_a",
) {
  const { eventStore } = createInMemoryEventStore();
  const resolveLines = (presentedAnonymousCartId?: string | null) => {
    const candidates =
      presentedAnonymousCartId === anonymousCartId ? [...accountLines, ...anonymousLines] : [...accountLines];
    const seen = new Set<string>();
    return candidates.filter((line) => {
      if (seen.has(line.line_id)) {
        return false;
      }
      seen.add(line.line_id);
      return true;
    });
  };
  return {
    ...createCheckoutCartRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
    }),
    listCartLines: vi.fn<CheckoutCartServices["listCartLines"]>(async (_accountId, presentedAnonymousCartId) =>
      resolveLines(presentedAnonymousCartId),
    ),
    listAuthorizedCartLines: vi.fn<CheckoutCartServices["listAuthorizedCartLines"]>(async (params) =>
      resolveLines(params.presentedAnonymousCartId),
    ),
    listClaimedOwnerKeys: vi.fn<CheckoutCartServices["listClaimedOwnerKeys"]>(async () => []),
    executeCartAttempt: committedCartAttempt(),
    createReadinessSnapshot: vi.fn<CheckoutCartServices["createReadinessSnapshot"]>(async (params) => {
      const lines = resolveLines(params.presentedAnonymousCartId);
      return createCartReadinessSnapshot(
        lines,
        params.decisions,
        params.presentedAnonymousCartId
          ? { accountId: params.accountId, presentedAnonymousCartId: params.presentedAnonymousCartId }
          : undefined,
      );
    }),
  } satisfies CheckoutCartServices;
}

function createBuyNowReadinessDb() {
  return {
    query: vi.fn(async (sql: string) => {
      if (sql.includes("checkout_session_pages")) {
        throw new Error("checkout_session_pages should not be read by Buy Now command continuations");
      }

      if (sql.includes("checkout_catalog_items")) {
        return {
          rows: [
            {
              catalog_item_id: "cat_1",
              title: "Charizard",
              subtitle: null,
              status: "active",
              product_schema: null,
            },
          ],
        };
      }

      if (sql.includes("checkout_marketplace_seller_options")) {
        throw new Error("Buy Now session creation should not depend on checkout marketplace seller options");
      }

      return { rows: [] };
    }),
  };
}

function createSessionPageRow(
  cartReadinessSnapshot: CheckoutSessionRow["cart_readiness_snapshot"],
  overrides: Partial<CheckoutSessionRow> = {},
): CheckoutSessionRow {
  return {
    session_id: "chk_1",
    buyer_account_id: "acc_buyer",
    source_type: "cart",
    optimization_goal: "lowest-total",
    fulfillment_preview_revision: null,
    fulfillment_preview_snapshot: null,
    cart_readiness_snapshot: cartReadinessSnapshot,
    split_group_handoff: cartReadinessSnapshot?.fulfillmentGroups.length
      ? {
          status: "ready",
          groups: cartReadinessSnapshot.fulfillmentGroups,
          supportReference: `CS-${cartReadinessSnapshot.snapshotId.toUpperCase()}`,
        }
      : null,
    shipping_option: "standard",
    shipping_address_id: null,
    shipping_address: null,
    checkout_reservations: [],
    lines: [
      {
        listingId: "lst_1",
        cartLineId: "cli_1",
        catalogItemId: "cat_1",
        productId: "cat_1::",
        itemTitle: "Charizard",
        itemSubtitle: null,
        selectedOptions: [],
        productSummary: null,
        quantity: 1,
        fulfillmentMode: "locked-listing",
        lockedListingId: "lst_1",
        sellerPreferenceId: null,
        availabilityState: "available",
      },
    ],
    order_ids: [],
    order_write_commit_positions: [],
    payment_id: null,
    submitted_offer_id: null,
    handoff_expires_at: null,
    created_at: "2026-06-09T00:00:00.000Z",
    updated_at: "2026-06-09T00:00:00.000Z",
    ...overrides,
  };
}

const serviceableShippingAddress = {
  shippingAddressId: "adr_home" as never,
  name: "Jane Smith",
  line1: "100 Market Street",
  line2: null,
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
};

describe("checkout session runtime", () => {
  it("threads the buyer account into the payment summary query", async () => {
    const { eventStore } = createInMemoryEventStore();
    const query = vi.fn(async () => ({ rows: [] }));
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query },
      cart: createUnionCartServices([readyCartLine], []),
    });
    await expect(services.getPaymentSummary("pay_1", "acc_buyer")).resolves.toBeNull();
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.any(String), ["pay_1", "acc_buyer"]);
  });

  it("turns a duplicate command with a stale expected version into a typed conflict", async () => {
    const { eventStore } = createInMemoryEventStore();
    const input = {
      streamId: "checkout.session-conflict",
      expectedVersion: "no_stream" as const,
      context,
      events: [{ eventType: "checkout.session.started", payload: {} }],
    };

    await eventStore.appendToStream(input);
    await expect(eventStore.appendToStream(input)).rejects.toMatchObject({
      code: "concurrency_conflict",
      details: { currentVersion: 1 },
    });
  });

  it("keeps the session projection scoped to session streams with per-event checkpoints", () => {
    const { eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: createCartServices() as never,
    });

    expect(services.projectors[0]).toMatchObject({
      projectionName: "checkout.session-projection",
      streamPrefixes: ["checkout.session-"],
      checkpointBatchSize: 1,
    });
  });

  it("can update a just-created session before checkout_session_pages has projected it", async () => {
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("checkout_session_pages")) {
          throw new Error("checkout_session_pages should not be read by command continuations");
        }
        return { rows: [] };
      }),
    };
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db,
      cart: createCartServices() as never,
    });
    const readiness = createCartReadinessSnapshot([readyCartLine]);

    const created = await services.createFromCart(
      {
        accountId: "acc_buyer" as never,
        shippingOption: "standard",
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: "chk_projection_lag" as never,
      },
      context,
    );
    const result = await services.selectShippingOption(
      {
        sessionId: created.sessionId,
        accountId: "acc_buyer" as never,
        shippingOption: "priority",
      },
      context,
    );

    expect(result.session.shipping_option).toBe("priority");
    expect(result.session.buyer_account_id).toBe("acc_buyer");
    expect(result.session.cart_readiness_snapshot).toMatchObject({
      snapshotId: readiness.snapshotId,
      status: "ready",
    });
    expect(result.session.split_group_handoff).toMatchObject({
      status: "ready",
      supportReference: `CS-${readiness.snapshotId.toUpperCase()}`,
      groups: [
        expect.objectContaining({
          lineIds: ["cli_1"],
          listingIds: ["lst_1"],
          sellerAccountId: "acc_seller",
          downstreamReferenceStatus: "not-started",
        }),
      ],
    });
    expect(db.query).not.toHaveBeenCalled();
  });

  it("replays duplicate checkout entry overrides without appending another started event", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: createCartServices() as never,
    });
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const createInput = {
      accountId: "acc_buyer" as never,
      shippingOption: "standard",
      readinessSnapshotId: readiness.snapshotId,
      readinessSourceRevision: readiness.sourceRevision,
      sessionIdOverride: "chk_entry_replay" as never,
    };

    const first = await services.createFromCart(createInput, context);
    const second = await services.createFromCart(createInput, context);

    expect(second).toEqual(first);
    expect(allEvents.filter((event) => event.eventType === "checkout.session.started")).toHaveLength(1);
  });

  describe("a cart too large for one event", () => {
    const tooLarge = {
      name: "CheckoutDomainError",
      code: "cart_too_large",
      message: "This cart is too large to check out at once. Remove some items, check out, and then buy the rest.",
    };
    /** Reads from memory and appends through the real store, whose size limit comes before any connection. */
    function harness(lines: readonly CheckoutCartLineRow[]) {
      const { allEvents, eventStore: memory } = createInMemoryEventStore();
      const pool = { connect: vi.fn(), query: vi.fn() };
      const limited = createPostgresEventStore({ pool: pool as never });
      const runtime = (eventStore: EventStore) =>
        createCheckoutSessionRuntime({
          eventStore,
          checkpointStore: createCheckpointStore(),
          db: { query: vi.fn(async () => ({ rows: [] })) },
          cart: createCartServices(lines) as never,
        });
      const readiness = createCartReadinessSnapshot(lines);
      return {
        allEvents,
        pool,
        inMemory: runtime(memory),
        limited: runtime({
          ...memory,
          appendToStream: limited.appendToStream,
          appendToStreams: limited.appendToStreams,
        }),
        start: {
          accountId: "acc_buyer" as never,
          readinessSnapshotId: readiness.snapshotId,
          readinessSourceRevision: readiness.sourceRevision,
        },
      };
    }

    it("is refused in plain words before anything is stored", async () => {
      const lines = CHECKOUT_MAX_CART_LINES;
      const longTitle = "x".repeat(Math.ceil(eventStoreMaxPayloadBytes("checkout.session.started") / lines));
      const test = harness(
        Array.from({ length: lines }, (_, index) => ({
          ...readyCartLine,
          line_id: `cli_${index}`,
          item_title: longTitle,
          locked_listing_id: `lst_${index}`,
          seller_options: [{ ...readyCartLine.seller_options[0]!, listing_id: `lst_${index}` }],
        })),
      );
      const entryAttempt = { attemptId: "chkentry_too_large", requestHash: "0".repeat(64) } as never;

      await expect(test.limited.createFromCart(test.start, context)).rejects.toMatchObject(tooLarge);
      await expect(test.limited.createFromCart({ ...test.start, entryAttempt }, context)).rejects.toMatchObject(
        tooLarge,
      );

      expect(test.allEvents).toEqual([]);
      expect(test.pool.connect).not.toHaveBeenCalled();
      expect(test.pool.query).not.toHaveBeenCalled();
    });

    it.each([
      [
        "a buyer",
        undefined,
        CHECKOUT_MAX_CART_LINES,
        "One checkout takes up to 250 different items, and this cart has 263.",
      ],
      [
        "a guest",
        GUEST_CHECKOUT_MAX_CART_LINES,
        50,
        "One checkout takes up to 50 different items, and this cart has 63.",
      ],
    ])("tells %s how many items have to wait, and starts one that just fits", async (_, maxCartLines, limit, words) => {
      const cartOf = (count: number) =>
        harness(
          Array.from({ length: count }, (_line, index) => ({
            ...readyCartLine,
            line_id: `cli_${index}`,
            locked_listing_id: `lst_${index}`,
            seller_options: [{ ...readyCartLine.seller_options[0]!, listing_id: `lst_${index}` }],
          })),
        );
      const over = cartOf(limit + 13);
      const start = { ...over.start, ...(maxCartLines ? { maxCartLines } : {}) };
      await expect(over.inMemory.createFromCart(start, context)).rejects.toMatchObject({
        code: "cart_too_large",
        message: `${words} Remove 13 of them, check out, and then buy the rest.`,
      });
      expect(over.allEvents).toEqual([]);

      const fits = cartOf(limit);
      await fits.inMemory.createFromCart({ ...fits.start, ...(maxCartLines ? { maxCartLines } : {}) }, context);
      expect(fits.allEvents.map(({ eventType }) => eventType)).toEqual(["checkout.session.started"]);
    });

    it("is refused in the same words when only its preview does not fit", async () => {
      const test = harness([readyCartLine]);
      const { sessionId } = await test.inMemory.createFromCart(test.start, context);
      const stored = test.allEvents.length;
      const limit = eventStoreMaxPayloadBytes("checkout.session.fulfillment-preview-recorded");
      const lineKey = "lst_ready_".padEnd(100, "0");
      const preview: CheckoutFulfillmentPreview = {
        revision: "rev_large",
        optimizationGoal: "lowest-total",
        readyLineKeys: Array.from({ length: Math.ceil(limit / lineKey.length) }, () => lineKey),
        unavailableLineKeys: [],
        sellerGroups: [],
        totals: {
          itemSubtotalAmount: "25.00",
          shippingAmount: "4.00",
          salesTaxAmount: "0.00",
          totalAmount: "29.00",
          packageCount: 1,
        },
        unavailableLines: [],
        materialChangeReasons: [],
      };

      await expect(
        test.limited.recordFulfillmentPreview(
          {
            sessionId,
            accountId: "acc_buyer" as never,
            fulfillmentPreviewRevision: "rev_large",
            fulfillmentPreviewSnapshot: preview,
          },
          context,
        ),
      ).rejects.toMatchObject(tooLarge);
      expect(test.allEvents).toHaveLength(stored);
    });
  });

  it("issue-6299-acceptance-control returns complete replay metadata for a 501-event session", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: createCartServices() as never,
    });
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const createInput = {
      accountId: "acc_buyer" as never,
      shippingOption: "standard",
      readinessSnapshotId: readiness.snapshotId,
      readinessSourceRevision: readiness.sourceRevision,
      sessionIdOverride: "chk_complete_replay" as never,
    };
    await services.createFromCart(createInput, context);
    await eventStore.appendToStream({
      streamId: "checkout.session-chk_complete_replay",
      expectedVersion: 1,
      context,
      events: Array.from({ length: 500 }, (_, index) => ({
        eventId: `evt_checkout_history_${index + 2}` as never,
        eventType: "checkout.session.shipping-option-selected",
        payload: {
          sessionId: "chk_complete_replay",
          shippingOption: "standard",
          selectedAt: "2026-06-09T01:00:00.000Z",
        },
      })),
    });

    const replayed = await services.createFromCart(createInput, context);

    expect(replayed.commitEventIds).toHaveLength(501);
    expect(replayed.commitEventIds?.at(-1)).toBe("evt_checkout_history_501");
    expect(replayed.commitPosition).toBe("501");
    expect(allEvents.filter((event) => event.eventType === "checkout.session.started")).toHaveLength(1);
  });

  it("replays a half-confirmed Buy Now entry as its first Session without a second start (#9994)", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createBuyNowReadinessDb(),
      cart: createCartServices() as never,
    });
    const buyNowInput = {
      accountId: "acc_buyer" as never,
      listingId: "lst_1",
      catalogItemId: "cat_1",
      productId: "cat_1::",
      selectedOptions: [],
      quantity: 1,
      fulfillmentMode: "locked-listing" as const,
      lockedListingId: "lst_1",
      shippingOption: "standard",
      fulfillmentPreviewRevision: "buy_now_supply_ready",
      sessionIdOverride: "chk_buy_now_stuck_preparing" as never,
    };

    const first = await services.createBuyNow(buyNowInput, context);
    await services.setShippingAddress(
      {
        sessionId: first.sessionId,
        accountId: "acc_buyer" as never,
        shippingAddress: serviceableShippingAddress,
      },
      context,
    );
    await services.recordOrdersCreated(
      {
        sessionId: first.sessionId,
        accountId: "acc_buyer" as never,
        orderIds: ["ord_stuck"],
        orderedLines: whole("lst_1"),
      },
      context,
    );

    const eventCount = allEvents.length;

    // The same key derives the same Session: a retry returns what that entry
    // committed; a new deliberate Buy Now carries a new key and a new id.
    const replayed = await services.createBuyNow(buyNowInput, context);

    expect(replayed.sessionId).toBe(first.sessionId);
    expect(allEvents).toHaveLength(eventCount);
    expect(allEvents.filter((event) => event.eventType === "checkout.session.started")).toHaveLength(1);
  });

  it("rejects unavailable shipping options before mutating the session", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: createCartServices() as never,
    });
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const created = await services.createFromCart(
      {
        accountId: "acc_buyer" as never,
        shippingOption: "standard",
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: "chk_shipping_method" as never,
      },
      context,
    );

    await expect(
      services.selectShippingOption(
        {
          sessionId: created.sessionId,
          accountId: "acc_buyer" as never,
          shippingOption: "overnight",
        },
        context,
      ),
    ).rejects.toMatchObject({
      code: "shipping_option_unavailable",
      message: "Choose an available shipping method before continuing.",
    } satisfies Partial<CheckoutDomainError>);

    expect(allEvents.filter((event) => event.eventType === "checkout.session.shipping-option-selected")).toHaveLength(
      0,
    );
  });

  it("starts multi-seller cart checkout as one session with readiness-produced support groups", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const cartLines = [readyCartLine, secondSellerCartLine];
    const cart = createCartServices(cartLines);
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: cart as never,
    });
    const readiness = createCartReadinessSnapshot(cartLines);

    const created = await services.createFromCart(
      {
        accountId: "acc_buyer" as never,
        shippingOption: "standard",
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: "chk_multi_seller" as never,
      },
      context,
    );
    const result = await services.selectShippingOption(
      {
        sessionId: created.sessionId,
        accountId: "acc_buyer" as never,
        shippingOption: "priority",
      },
      context,
    );

    expect(allEvents.filter((event) => event.eventType === "checkout.session.started")).toHaveLength(1);
    expect(result.session.session_id).toBe("chk_multi_seller");
    expect(result.session.lines.map((line) => line.cartLineId).sort()).toEqual(["cli_1", "cli_second"]);
    expect(result.session.split_group_handoff).toMatchObject({
      status: "ready",
      supportReference: `CS-${readiness.snapshotId.toUpperCase()}`,
    });
    expect(result.session.split_group_handoff?.groups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          lineIds: ["cli_1"],
          listingIds: ["lst_1"],
          sellerAccountId: "acc_seller",
          sellerDisplayName: "Card Vault",
          downstreamReferenceStatus: "not-started",
          supportReference: expect.stringMatching(/^CSG-/),
        }),
        expect.objectContaining({
          lineIds: ["cli_second"],
          listingIds: ["lst_second"],
          sellerAccountId: "acc_second_seller",
          sellerDisplayName: "Second Seller",
          downstreamReferenceStatus: "not-started",
          supportReference: expect.stringMatching(/^CSG-/),
        }),
      ]),
    );
  });

  it.each([
    {
      name: "anonymous-only",
      accountLines: [] as CheckoutCartLineRow[],
      anonymousLines: [{ ...readyCartLine, buyer_account_id: "anon_raw_marker" }],
      expectedLineIds: ["cli_1"],
      expectedError: null,
    },
    {
      name: "distinct Account and anonymous lines",
      accountLines: [readyCartLine],
      anonymousLines: [
        { ...secondSellerCartLine, buyer_account_id: "anon_raw_marker", product_id: readyCartLine.product_id },
      ],
      expectedLineIds: ["cli_1", "cli_second"],
      expectedError: null,
    },
    {
      name: "empty exact union",
      accountLines: [] as CheckoutCartLineRow[],
      anonymousLines: [] as CheckoutCartLineRow[],
      expectedLineIds: [] as string[],
      expectedError: "cart_empty",
    },
  ])("creates the expected buyer-bound cart session for $name", async (testCase) => {
    const anonymousCartId = "anon_raw_marker";
    const cart = createUnionCartServices(testCase.accountLines, testCase.anonymousLines, anonymousCartId);
    const { allEvents, eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart,
    });
    const unionLines = [...testCase.accountLines, ...testCase.anonymousLines].filter(
      (line, index, lines) => lines.findIndex((candidate) => candidate.line_id === line.line_id) === index,
    );
    const readiness = createCartReadinessSnapshot(unionLines, undefined, {
      accountId: "acc_buyer",
      presentedAnonymousCartId: anonymousCartId,
    });
    const create = () =>
      services.createFromCart(
        {
          accountId: "acc_buyer" as never,
          presentedAnonymousCartId: anonymousCartId,
          readinessSnapshotId: readiness.snapshotId,
          readinessSourceRevision: readiness.sourceRevision,
          sessionIdOverride: `chk_union_${testCase.name.replaceAll(" ", "_")}` as never,
        },
        context,
      );

    if (testCase.expectedError) {
      await expect(create()).rejects.toMatchObject({ code: testCase.expectedError });
      expect(allEvents).toEqual([]);
      return;
    }

    const created = await create();
    const result = await services.selectShippingOption(
      {
        sessionId: created.sessionId,
        accountId: "acc_buyer" as never,
        shippingOption: "priority",
      },
      context,
    );
    const publicRowJson = JSON.stringify(result.session);
    const startedEvent = allEvents.find((event) => event.eventType === "checkout.session.started");

    expect(result.session.buyer_account_id).toBe("acc_buyer");
    expect(result.session.lines.map((line) => line.cartLineId).sort()).toEqual([...testCase.expectedLineIds].sort());
    expect(startedEvent?.payload).toMatchObject({ presentedAnonymousCartId: anonymousCartId });
    expect(publicRowJson).not.toContain(anonymousCartId);
    expect(publicRowJson).not.toContain("presentedAnonymousCartId");
  });

  it("rejects missing or different union authority before appending a session-start event", async () => {
    const anonymousCartId = "anon_cart_a";
    const accountLine = readyCartLine;
    const anonymousDuplicate = {
      ...readyCartLine,
      buyer_account_id: anonymousCartId,
      updated_at: "2026-07-01T00:00:00.000Z",
    };
    const cart = createUnionCartServices([accountLine], [anonymousDuplicate], anonymousCartId);
    const { allEvents, eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart,
    });
    const readiness = createCartReadinessSnapshot([accountLine], undefined, {
      accountId: "acc_buyer",
      presentedAnonymousCartId: anonymousCartId,
    });
    const input = {
      accountId: "acc_buyer" as never,
      readinessSnapshotId: readiness.snapshotId,
      readinessSourceRevision: readiness.sourceRevision,
    };

    await expect(services.createFromCart(input, context)).rejects.toMatchObject({
      code: "readiness_snapshot_stale",
    });
    await expect(
      services.createFromCart({ ...input, presentedAnonymousCartId: "anon_cart_b" }, context),
    ).rejects.toMatchObject({ code: "readiness_snapshot_stale" });
    expect(allEvents).toEqual([]);
  });

  it("uses persisted union provenance for all four active revalidation callers", async () => {
    const anonymousCartId = "anon_raw_marker";
    const anonymousLine = { ...readyCartLine, buyer_account_id: anonymousCartId };
    const cart = createUnionCartServices([], [anonymousLine], anonymousCartId);
    const { eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart,
    });
    const readiness = createCartReadinessSnapshot([anonymousLine], undefined, {
      accountId: "acc_buyer",
      presentedAnonymousCartId: anonymousCartId,
    });
    const sessionIds = {
      assert: "chk_union_assert",
      reservations: "chk_union_reservations",
      orders: "chk_union_orders",
      get: "chk_union_get",
    } as const;
    for (const sessionId of Object.values(sessionIds)) {
      await services.createFromCart(
        {
          accountId: "acc_buyer" as never,
          presentedAnonymousCartId: anonymousCartId,
          readinessSnapshotId: readiness.snapshotId,
          readinessSourceRevision: readiness.sourceRevision,
          sessionIdOverride: sessionId as never,
        },
        context,
      );
    }
    for (const sessionId of [sessionIds.assert, sessionIds.orders]) {
      await services.setShippingAddress(
        { sessionId, accountId: "acc_buyer" as never, shippingAddress: serviceableShippingAddress },
        context,
      );
    }
    cart.listAuthorizedCartLines.mockClear();

    await services.assertReadyForOrderCreation({
      sessionId: sessionIds.assert,
      accountId: "acc_buyer" as never,
    });
    await services.recordCheckoutReservations(
      { sessionId: sessionIds.reservations, accountId: "acc_buyer" as never, reservations: [] },
      context,
    );
    await services.recordOrdersCreated(
      {
        sessionId: sessionIds.orders,
        accountId: "acc_buyer" as never,
        orderIds: ["ord_union"],
        orderedLines: whole("cli_1"),
      },
      context,
    );
    await services.getSession(sessionIds.get, "acc_buyer");

    expect(cart.listAuthorizedCartLines).toHaveBeenCalledTimes(4);
    expect(cart.listAuthorizedCartLines.mock.calls).toEqual(
      Array.from({ length: 4 }, () => [{ accountId: "acc_buyer", presentedAnonymousCartId: anonymousCartId }]),
    );
  });

  it("keeps union revalidation valid across copy relocation and stales on a winning-line change", async () => {
    const anonymousCartId = "anon_cart_relocation";
    const anonymousLine = { ...readyCartLine, buyer_account_id: anonymousCartId };
    const cart = createUnionCartServices([], [anonymousLine], anonymousCartId);
    const { eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart,
    });
    const readiness = createCartReadinessSnapshot([anonymousLine], undefined, {
      accountId: "acc_buyer",
      presentedAnonymousCartId: anonymousCartId,
    });
    await services.createFromCart(
      {
        accountId: "acc_buyer" as never,
        presentedAnonymousCartId: anonymousCartId,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: "chk_union_relocation" as never,
      },
      context,
    );
    const relocatedLine = {
      ...anonymousLine,
      buyer_account_id: "acc_buyer",
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-01T00:00:00.000Z",
    };
    cart.listAuthorizedCartLines.mockResolvedValue([relocatedLine]);

    await expect(services.getSession("chk_union_relocation", "acc_buyer")).resolves.toMatchObject({
      session_id: "chk_union_relocation",
    });

    cart.listAuthorizedCartLines.mockResolvedValue([
      {
        ...relocatedLine,
        quantity: 2,
        seller_options: relocatedLine.seller_options.map((option) => ({ ...option, available_quantity: 2 })),
      },
    ]);
    await expect(services.getSession("chk_union_relocation", "acc_buyer")).rejects.toMatchObject({
      code: "readiness_snapshot_stale",
    });
  });

  it.each([false, true])("rejects stale union facts at all four callers with projected row=%s", async (projected) => {
    const anonymousCartId = "anon_raw_marker";
    const cart = createUnionCartServices(
      [],
      [{ ...readyCartLine, buyer_account_id: anonymousCartId }],
      anonymousCartId,
    );
    const { allEvents, eventStore } = createInMemoryEventStore();
    let rows: CheckoutSessionRow[] = [];
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows })) },
      cart,
    });
    const readiness = await cart.createReadinessSnapshot({
      accountId: "acc_buyer",
      presentedAnonymousCartId: anonymousCartId,
    });
    const created = await services.createFromCart(
      {
        accountId: "acc_buyer" as never,
        presentedAnonymousCartId: anonymousCartId,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
      },
      context,
    );
    const params = { sessionId: created.sessionId, accountId: "acc_buyer" as never };
    const updated = await services.setShippingAddress(
      { ...params, shippingAddress: serviceableShippingAddress },
      context,
    );
    if (projected) rows = [updated.session];
    const publicRow = await services.getSession(created.sessionId, "acc_buyer");
    expect(publicRow?.session_id).toBe(created.sessionId);
    expect(JSON.stringify(publicRow)).not.toContain(anonymousCartId);
    expect(JSON.stringify(publicRow)).not.toContain("presentedAnonymousCartId");
    expect(allEvents.find((event) => event.eventType === "checkout.session.started")?.payload).toMatchObject({
      presentedAnonymousCartId: anonymousCartId,
    });

    cart.listAuthorizedCartLines.mockResolvedValue([{ ...readyCartLine, item_title: "Changed winning title" }]);
    cart.listAuthorizedCartLines.mockClear();
    const eventCount = allEvents.length;
    for (const invoke of [
      () => services.getSession(created.sessionId, "acc_buyer"),
      () => services.assertReadyForOrderCreation(params),
      () => services.recordCheckoutReservations({ ...params, reservations: [] }, context),
      () => services.recordOrdersCreated({ ...params, orderIds: ["ord_stale"] }, context),
    ]) {
      await expect(invoke()).rejects.toMatchObject({
        code: "readiness_snapshot_stale",
        message: "Cart readiness changed. Review your cart before checkout.",
      });
    }
    expect(cart.listAuthorizedCartLines.mock.calls).toEqual(
      Array.from({ length: 4 }, () => [{ accountId: "acc_buyer", presentedAnonymousCartId: anonymousCartId }]),
    );
    expect(allEvents).toHaveLength(eventCount);
    expect(cart.executeCartAttempt).not.toHaveBeenCalled();
  });

  it("preserves aggregate cancellation refusal and reservation guards while getSession still checks readiness", async () => {
    const anonymousCartId = "anon_raw_marker";
    const cart = createUnionCartServices([], [readyCartLine], anonymousCartId);
    const { eventStore } = createInMemoryEventStore();
    let rows: CheckoutSessionRow[] = [];
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows })) },
      cart,
    });
    const readiness = await cart.createReadinessSnapshot({
      accountId: "acc_buyer",
      presentedAnonymousCartId: anonymousCartId,
    });
    const created = await services.createFromCart(
      {
        accountId: "acc_buyer" as never,
        presentedAnonymousCartId: anonymousCartId,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
      },
      context,
    );
    const params = { sessionId: created.sessionId, accountId: "acc_buyer" as never };
    const cancelled = await services.cancelSession(params, context);
    rows = [cancelled.session];
    cart.listAuthorizedCartLines.mockClear();
    await expect(services.assertReadyForOrderCreation(params)).rejects.toMatchObject({ code: "checkout_cancelled" });
    await expect(
      services.recordOrdersCreated({ ...params, orderIds: ["ord_cancelled"] }, context),
    ).rejects.toMatchObject({
      code: "checkout_cancelled",
    });
    await expect(services.recordCheckoutReservations({ ...params, reservations: [] }, context)).rejects.toThrow(
      "Cancelled checkout sessions cannot reserve inventory.",
    );
    expect(cart.listAuthorizedCartLines).not.toHaveBeenCalled();
    await expect(services.getSession(created.sessionId, "acc_buyer")).resolves.toMatchObject({
      cancelled_at: expect.any(String),
    });
    expect(cart.listAuthorizedCartLines).toHaveBeenCalledWith({
      accountId: "acc_buyer",
      presentedAnonymousCartId: anonymousCartId,
    });
  });

  it("preserves projected Account-only cancellation readiness", async () => {
    const { eventStore } = createInMemoryEventStore();
    const cart = createUnionCartServices([readyCartLine], []);
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      cart,
      db: {
        query: vi.fn(async () => ({
          rows: [createSessionPageRow(readiness, { cancelled_at: "2026-06-09T01:00:00.000Z" })],
        })),
      },
    });
    await expect(services.getSession("chk_1", "acc_buyer")).resolves.toMatchObject({
      cancelled_at: expect.any(String),
    });
    expect(cart.listAuthorizedCartLines).toHaveBeenCalledWith({ accountId: "acc_buyer" });
    cart.listAuthorizedCartLines.mockResolvedValue([]);
    await expect(services.getSession("chk_1", "acc_buyer")).rejects.toMatchObject({ code: "readiness_snapshot_stale" });
  });

  it.each([{ order_ids: ["ord_1"] }, { payment_id: "pay_1" }, { submitted_offer_id: "off_1" }])(
    "retains projected committed guards for %j",
    async (overrides) => {
      const { eventStore } = createInMemoryEventStore();
      const cart = createUnionCartServices([], []);
      const services = createCheckoutSessionRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        cart,
        db: { query: vi.fn(async () => ({ rows: [createSessionPageRow(null, overrides)] })) },
      });
      await expect(services.getSession("chk_1", "acc_buyer")).resolves.toMatchObject(overrides);
      expect(cart.listAuthorizedCartLines).not.toHaveBeenCalled();
    },
  );

  it("AC6 refuses expired handoffs before orders, but orders and web sessions ignore the timer", async () => {
    const { eventStore, allEvents } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createBuyNowReadinessDb(),
      cart: createCartServices() as never,
    });
    const params = {
      accountId: "acc_buyer" as never,
      listingId: "lst_1",
      catalogItemId: "cat_1",
      productId: "cat_1::",
      selectedOptions: [],
      quantity: 1,
      fulfillmentPreviewRevision: "ready",
      createdAt: "2026-10-16T00:00:00Z",
      handoffExpiresAt: "2026-10-16T06:00:00Z",
    };
    const created = await services.createBuyNow(params, context);
    const key = { sessionId: created.sessionId, accountId: params.accountId };
    await services.setShippingAddress({ ...key, shippingAddress: serviceableShippingAddress }, context);
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-16T05:59:00Z"));
      await expect(services.assertReadyForOrderCreation(key)).resolves.toMatchObject({ order_ids: [] });
      vi.setSystemTime(new Date("2026-10-16T06:00:00Z"));
      const count = allEvents.length;
      await expect(services.assertReadyForOrderCreation(key)).rejects.toMatchObject({ code: "checkout_expired" });
      await expect(services.recordOrdersCreated({ ...key, orderIds: ["ord_late"] }, context)).rejects.toMatchObject({
        code: "checkout_expired",
      });
      expect(allEvents).toHaveLength(count);
      vi.setSystemTime(new Date("2026-10-16T05:59:00Z"));
      await services.recordOrdersCreated({ ...key, orderIds: ["ord_live"] }, context);
      vi.setSystemTime(new Date("2026-10-16T07:00:00Z"));
      await expect(services.assertReadyForOrderCreation(key)).resolves.toMatchObject({ order_ids: ["ord_live"] });
      const web = await services.createBuyNow({ ...params, handoffExpiresAt: null }, context);
      await services.setShippingAddress(
        { sessionId: web.sessionId, accountId: params.accountId, shippingAddress: serviceableShippingAddress },
        context,
      );
      await expect(
        services.assertReadyForOrderCreation({ sessionId: web.sessionId, accountId: params.accountId }),
      ).resolves.toMatchObject({ handoff_expires_at: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it("can update a just-created Buy Now session before checkout_session_pages has projected it", async () => {
    const { eventStore } = createInMemoryEventStore();
    const db = createBuyNowReadinessDb();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db,
      cart: createCartServices() as never,
    });

    const created = await services.createBuyNow(
      {
        accountId: "acc_buyer" as never,
        listingId: "lst_1",
        catalogItemId: "cat_1",
        productId: "cat_1::",
        selectedOptions: [],
        quantity: 1,
        fulfillmentMode: "locked-listing",
        lockedListingId: "lst_1",
        shippingOption: "standard",
        fulfillmentPreviewRevision: "buy_now_supply_ready",
        sessionIdOverride: "chk_buy_now_projection_lag" as never,
      },
      context,
    );
    const result = await services.selectShippingOption(
      {
        sessionId: created.sessionId,
        accountId: "acc_buyer" as never,
        shippingOption: "priority",
      },
      context,
    );

    expect(result.session.session_id).toBe("chk_buy_now_projection_lag");
    expect(result.session.source_type).toBe("buy-now");
    expect(result.session.shipping_option).toBe("priority");
    expect(result.session.fulfillment_preview_revision).toBeNull();
    expect(result.session.fulfillment_preview_snapshot).toBeNull();
    expect(result.session.payment_id).toBeNull();
    expect(result.session.order_ids).toEqual([]);
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(String(db.query.mock.calls[0]?.[0])).toContain("checkout_catalog_items");
  });

  it("reads a committed Buy Now session from the aggregate when checkout_session_pages has not projected it", async () => {
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("checkout_catalog_items")) {
          return {
            rows: [
              {
                catalog_item_id: "cat_1",
                title: "Charizard",
                subtitle: null,
                status: "active",
                product_schema: null,
              },
            ],
          };
        }

        return { rows: [] };
      }),
    };
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db,
      cart: createCartServices() as never,
    });
    const created = await services.createBuyNow(
      {
        accountId: "acc_buyer" as never,
        listingId: "lst_1",
        catalogItemId: "cat_1",
        productId: "cat_1::",
        selectedOptions: [],
        quantity: 1,
        fulfillmentMode: "locked-listing",
        lockedListingId: "lst_1",
        shippingOption: "standard",
        fulfillmentPreviewRevision: "buy_now_supply_ready",
        sessionIdOverride: "chk_buy_now_projection_missing" as never,
      },
      context,
    );
    await services.setShippingAddress(
      {
        sessionId: created.sessionId,
        accountId: "acc_buyer" as never,
        shippingAddress: serviceableShippingAddress,
      },
      context,
    );
    await services.recordOrdersCreated(
      {
        sessionId: created.sessionId,
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1"],
        orderedLines: whole("lst_1"),
        orderWriteCommitPositions: [
          {
            sourceContextName: "ordering",
            maxGlobalPosition: "42",
            eventIds: ["evt_order_created"],
          },
        ],
      },
      context,
    );

    await expect(services.getSession(created.sessionId, "acc_buyer" as never)).resolves.toMatchObject({
      session_id: "chk_buy_now_projection_missing",
      source_type: "buy-now",
      order_ids: ["ord_1"],
      order_write_commit_positions: [
        {
          sourceContextName: "ordering",
          maxGlobalPosition: "42",
          eventIds: ["evt_order_created"],
        },
      ],
      payment_id: null,
    });
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining("checkout_session_pages"), [
      "chk_buy_now_projection_missing",
      "acc_buyer",
    ]);
  });

  it("prefers aggregate committed order state when checkout_session_pages is behind", async () => {
    const { eventStore } = createInMemoryEventStore();
    const db = {
      query: vi.fn(async (sql: string, params?: readonly unknown[]) => {
        if (sql.includes("checkout_catalog_items")) {
          return {
            rows: [
              {
                catalog_item_id: "cat_1",
                title: "Charizard",
                subtitle: null,
                status: "active",
                product_schema: null,
              },
            ],
          };
        }

        if (sql.includes("checkout_session_pages")) {
          return {
            rows: [
              createSessionPageRow(null, {
                session_id: String(params?.[0] ?? "chk_buy_now_projection_stale"),
                buyer_account_id: String(params?.[1] ?? "acc_buyer"),
                source_type: "buy-now",
                fulfillment_preview_revision: "buy_now_supply_ready",
                shipping_address_id: serviceableShippingAddress.shippingAddressId,
                shipping_address: serviceableShippingAddress,
                order_ids: [],
                order_write_commit_positions: [],
              }),
            ],
          };
        }

        return { rows: [] };
      }),
    };
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db,
      cart: createCartServices() as never,
    });
    const created = await services.createBuyNow(
      {
        accountId: "acc_buyer" as never,
        listingId: "lst_1",
        catalogItemId: "cat_1",
        productId: "cat_1::",
        selectedOptions: [],
        quantity: 1,
        fulfillmentMode: "locked-listing",
        lockedListingId: "lst_1",
        shippingOption: "standard",
        fulfillmentPreviewRevision: "buy_now_supply_ready",
        sessionIdOverride: "chk_buy_now_projection_stale" as never,
      },
      context,
    );
    await services.setShippingAddress(
      {
        sessionId: created.sessionId,
        accountId: "acc_buyer" as never,
        shippingAddress: serviceableShippingAddress,
      },
      context,
    );
    await services.recordOrdersCreated(
      {
        sessionId: created.sessionId,
        accountId: "acc_buyer" as never,
        orderIds: ["ord_1"],
        orderedLines: whole("lst_1"),
        orderWriteCommitPositions: [
          {
            sourceContextName: "ordering",
            maxGlobalPosition: "42",
            eventIds: ["evt_order_created"],
          },
        ],
      },
      context,
    );

    await expect(services.getSession(created.sessionId, "acc_buyer" as never)).resolves.toMatchObject({
      session_id: "chk_buy_now_projection_stale",
      source_type: "buy-now",
      order_ids: ["ord_1"],
      order_write_commit_positions: [
        {
          sourceContextName: "ordering",
          maxGlobalPosition: "42",
          eventIds: ["evt_order_created"],
        },
      ],
      payment_id: null,
    });
  });

  it("rejects buy-now session creation when fulfillment is not assigned", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const db = { query: vi.fn(async () => ({ rows: [] })) };
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db,
      cart: createCartServices() as never,
    });

    await expect(
      services.createBuyNow(
        {
          accountId: "acc_buyer" as never,
          listingId: "",
          catalogItemId: "cat_1",
          productId: "cat_1::",
          selectedOptions: [],
          quantity: 1,
          fulfillmentMode: "optimize",
          lockedListingId: null,
          shippingOption: "standard",
          fulfillmentPreviewRevision: "buy_now_supply_ready",
        },
        context,
      ),
    ).rejects.toMatchObject({
      code: "unresolved_fulfillment",
      message: "Resolve item availability before checkout starts.",
    } satisfies Partial<CheckoutDomainError>);

    expect(db.query).not.toHaveBeenCalled();
    expect(allEvents).toEqual([]);
  });

  it.each([
    {
      name: "stale handoff ids",
      input: { listingId: "lst_stale", lockedListingId: "lst_1", fulfillmentPreviewRevision: "buy_now_supply_ready" },
      expected: {
        code: "readiness_snapshot_stale",
        message: "Selected listing changed. Review item availability before checkout.",
      },
    },
    {
      name: "missing Ordering preview revision",
      input: { fulfillmentPreviewRevision: "" },
      expected: {
        code: "unresolved_fulfillment",
        message: "Resolve item availability before checkout starts.",
      },
    },
  ] as const)("fails closed before starting Buy Now when $name", async (testCase) => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const db = createBuyNowReadinessDb();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db,
      cart: createCartServices() as never,
    });
    const input = testCase.input as Partial<{
      listingId: string;
      lockedListingId: string;
      quantity: number;
      fulfillmentPreviewRevision: string;
    }>;

    await expect(
      services.createBuyNow(
        {
          accountId: "acc_buyer" as never,
          listingId: input.listingId ?? "lst_1",
          catalogItemId: "cat_1",
          productId: "cat_1::",
          selectedOptions: [],
          quantity: input.quantity ?? 1,
          fulfillmentMode: "locked-listing",
          lockedListingId: input.lockedListingId ?? "lst_1",
          shippingOption: "standard",
          fulfillmentPreviewRevision: input.fulfillmentPreviewRevision ?? "buy_now_supply_ready",
        },
        context,
      ),
    ).rejects.toMatchObject(testCase.expected satisfies Partial<CheckoutDomainError>);

    expect(allEvents).toEqual([]);
  });

  it("fails closed when cart readiness is missing, stale, or unresolved", async () => {
    const unresolvedLine: CheckoutCartLineRow = {
      ...readyCartLine,
      line_id: "cli_unresolved",
      fulfillment_mode: "optimize",
      locked_listing_id: null,
      seller_options: [],
    };
    const { eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: createCartServices([unresolvedLine]) as never,
    });
    const staleReadiness = createCartReadinessSnapshot([readyCartLine]);
    const unresolvedReadiness = createCartReadinessSnapshot([unresolvedLine]);

    await expect(
      services.createFromCart(
        {
          accountId: "acc_buyer" as never,
          readinessSnapshotId: "",
          readinessSourceRevision: "",
        },
        context,
      ),
    ).rejects.toThrow("Cart readiness changed. Review your cart before checkout.");

    await expect(
      services.createFromCart(
        {
          accountId: "acc_buyer" as never,
          readinessSnapshotId: staleReadiness.snapshotId,
          readinessSourceRevision: staleReadiness.sourceRevision,
        },
        context,
      ),
    ).rejects.toThrow("Cart readiness changed. Review your cart before checkout.");

    await expect(
      services.createFromCart(
        {
          accountId: "acc_buyer" as never,
          readinessSnapshotId: unresolvedReadiness.snapshotId,
          readinessSourceRevision: unresolvedReadiness.sourceRevision,
        },
        context,
      ),
    ).rejects.toThrow("Resolve item availability before checkout starts.");
  });

  it("refuses a mixed-currency cart before appending a Checkout Session event", async () => {
    const eurCartLine: CheckoutCartLineRow = {
      ...secondSellerCartLine,
      seller_options: secondSellerCartLine.seller_options.map((option) => ({
        ...option,
        price_currency_code: "EUR",
      })),
    };
    const cartLines = [readyCartLine, eurCartLine];
    const readiness = createCartReadinessSnapshot(cartLines);
    const { allEvents, eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: createCartServices(cartLines) as never,
    });

    expect(readiness).toMatchObject({
      status: "needs-resolution",
      includedLineIds: [],
      unresolvedLineIds: ["cli_1", "cli_second"],
    });
    expect(readiness.lineOutcomes.every((outcome) => outcome.reason === "currency-mismatch")).toBe(true);
    await expect(
      services.createFromCart(
        {
          accountId: "acc_buyer" as never,
          readinessSnapshotId: readiness.snapshotId,
          readinessSourceRevision: readiness.sourceRevision,
        },
        context,
      ),
    ).rejects.toMatchObject({
      code: "unresolved_fulfillment",
      message: "Resolve item availability before checkout starts.",
    });
    expect(allEvents).toEqual([]);
  });

  it("refuses split Smart Match supply before appending a Checkout Session event", async () => {
    const splitSupplyLine: CheckoutCartLineRow = {
      ...readyCartLine,
      line_id: "cli_synthetic_split",
      quantity: 2,
      fulfillment_mode: "optimize",
      locked_listing_id: null,
      seller_options: [
        {
          ...readyCartLine.seller_options[0]!,
          listing_id: "lst_synthetic_a",
          available_quantity: 1,
          price_amount: "10.00",
          price_currency_code: "USD",
          listing_stream_version: 7,
        },
        {
          ...readyCartLine.seller_options[0]!,
          listing_id: "lst_synthetic_b",
          available_quantity: 1,
          price_amount: "10.00",
          price_currency_code: "USD",
          listing_stream_version: 7,
        },
      ],
    };
    const readiness = createCartReadinessSnapshot([splitSupplyLine]);
    const { allEvents, eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: createCartServices([splitSupplyLine]) as never,
    });

    expect(readiness).toMatchObject({
      status: "needs-resolution",
      includedLineIds: [],
      unresolvedLineIds: ["cli_synthetic_split"],
      fulfillmentGroups: [],
    });
    expect(readiness.lineOutcomes).toContainEqual({
      lineId: "cli_synthetic_split",
      outcome: "checkout",
      reason: "unassigned-fulfillment",
    });
    await expect(
      services.createFromCart(
        {
          accountId: "acc_buyer" as never,
          readinessSnapshotId: readiness.snapshotId,
          readinessSourceRevision: readiness.sourceRevision,
        },
        context,
      ),
    ).rejects.toMatchObject({
      code: "unresolved_fulfillment",
      message: "Resolve item availability before checkout starts.",
    });
    expect(allEvents).toEqual([]);
  });

  it.each([
    {
      decision: "accepted",
      expectedListingId: "lst_lower",
      expectedSellerAccountId: "acc_lower",
    },
    {
      decision: "declined",
      expectedListingId: "lst_expensive",
      expectedSellerAccountId: "acc_current",
    },
  ] as const)(
    "starts cart checkout with a pre-checkout optimization decision: $decision",
    async ({ decision, expectedListingId, expectedSellerAccountId }) => {
      const { eventStore } = createInMemoryEventStore();
      const cart = createCartServices([optimizationCartLine]);
      const services = createCheckoutSessionRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: { query: vi.fn(async () => ({ rows: [] })) },
        cart: cart as never,
      });
      const readiness = createCartReadinessSnapshot([optimizationCartLine], {
        optimization: { decision, lineId: "cli_optimized", listingId: "lst_lower" },
      });

      const created = await services.createFromCart(
        {
          accountId: "acc_buyer" as never,
          readinessSnapshotId: readiness.snapshotId,
          readinessSourceRevision: readiness.sourceRevision,
          readinessDecisions: cartReadinessDecisionsFromSnapshot(readiness),
          sessionIdOverride: `chk_optimization_${decision}` as never,
        },
        context,
      );
      const result = await services.selectShippingOption(
        {
          sessionId: created.sessionId,
          accountId: "acc_buyer" as never,
          shippingOption: "priority",
        },
        context,
      );

      expect(cart.listAuthorizedCartLines).toHaveBeenCalledWith({ accountId: "acc_buyer" });
      expect(result.session.cart_readiness_snapshot).toMatchObject({
        optimization: {
          decision,
          proposedLineId: "cli_optimized",
          proposedListingId: "lst_lower",
          currentListingId: "lst_expensive",
        },
      });
      expect(result.session.lines).toEqual([
        expect.objectContaining({
          cartLineId: "cli_optimized",
          listingId: expectedListingId,
          lockedListingId: expectedListingId,
          fulfillmentMode: "locked-listing",
        }),
      ]);
      expect(result.session.split_group_handoff?.groups).toEqual([
        expect.objectContaining({
          lineIds: ["cli_optimized"],
          listingIds: [expectedListingId],
          sellerAccountId: expectedSellerAccountId,
          downstreamReferenceStatus: "not-started",
        }),
      ]);
    },
  );

  it.each(["accepted", "declined"] as const)(
    "fails closed before checkout starts when cart facts change after a %s optimization decision",
    async (decision) => {
      const staleReadiness = createCartReadinessSnapshot([optimizationCartLine], {
        optimization: { decision, lineId: "cli_optimized", listingId: "lst_lower" },
      });
      const changedCartLine: CheckoutCartLineRow = {
        ...optimizationCartLine,
        seller_options: optimizationCartLine.seller_options.map((sellerOption) =>
          sellerOption.listing_id === "lst_lower"
            ? {
                ...sellerOption,
                price_amount: "23.00",
              }
            : sellerOption,
        ),
      };
      const { allEvents, eventStore } = createInMemoryEventStore();
      const services = createCheckoutSessionRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db: { query: vi.fn(async () => ({ rows: [] })) },
        cart: createCartServices([changedCartLine]) as never,
      });

      await expect(
        services.createFromCart(
          {
            accountId: "acc_buyer" as never,
            readinessSnapshotId: staleReadiness.snapshotId,
            readinessSourceRevision: staleReadiness.sourceRevision,
            readinessDecisions: cartReadinessDecisionsFromSnapshot(staleReadiness),
            sessionIdOverride: `chk_optimization_stale_${decision}` as never,
          },
          context,
        ),
      ).rejects.toMatchObject({
        code: "readiness_snapshot_stale",
        message: "Cart readiness changed. Review your cart before checkout.",
      } satisfies Partial<CheckoutDomainError>);
      expect(allEvents).toEqual([]);
    },
  );

  it("returns an active cart session when the stored readiness still matches current cart facts", async () => {
    const { eventStore } = createInMemoryEventStore();
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const cart = createCartServices([readyCartLine]);
    const db = {
      query: vi.fn(async () => ({ rows: [createSessionPageRow(readiness)] })),
    };
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db,
      cart: cart as never,
    });

    await expect(services.getSession("chk_1", "acc_buyer" as never)).resolves.toMatchObject({
      session_id: "chk_1",
      source_type: "cart",
      cart_readiness_snapshot: expect.objectContaining({
        snapshotId: readiness.snapshotId,
        sourceRevision: readiness.sourceRevision,
      }),
    });
    expect(cart.listAuthorizedCartLines).toHaveBeenCalledWith({ accountId: "acc_buyer" });
  });

  it("does not revalidate consumed cart source facts after orders or payment have started", async () => {
    const { eventStore } = createInMemoryEventStore();
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const cart = createCartServices([]);
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: {
        query: vi.fn(async () => ({
          rows: [createSessionPageRow(readiness, { order_ids: ["ord_1"], payment_id: "pay_1" })],
        })),
      },
      cart: cart as never,
    });

    await expect(services.getSession("chk_1", "acc_buyer" as never)).resolves.toMatchObject({
      order_ids: ["ord_1"],
      payment_id: "pay_1",
    });
    expect(cart.listAuthorizedCartLines).not.toHaveBeenCalled();
  });

  it("rejects an active cart session when the stored readiness snapshot is missing", async () => {
    const { eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [createSessionPageRow(null)] })) },
      cart: createCartServices([readyCartLine]) as never,
    });

    await expect(services.getSession("chk_1", "acc_buyer" as never)).rejects.toMatchObject({
      code: "readiness_snapshot_stale",
      message: "Cart readiness changed. Review your cart before checkout.",
    } satisfies Partial<CheckoutDomainError>);
  });

  it("rejects an active cart session when cart facts changed after checkout started", async () => {
    const { eventStore } = createInMemoryEventStore();
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const changedLine: CheckoutCartLineRow = {
      ...readyCartLine,
      updated_at: "2026-06-09T00:01:00.000Z",
    };
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [createSessionPageRow(readiness)] })) },
      cart: createCartServices([changedLine]) as never,
    });

    await expect(services.getSession("chk_1", "acc_buyer" as never)).rejects.toMatchObject({
      code: "readiness_snapshot_stale",
      message: "Cart readiness changed. Review your cart before checkout.",
    } satisfies Partial<CheckoutDomainError>);
  });

  it("rejects an active cart session when split-group handoff no longer matches readiness", async () => {
    const { eventStore } = createInMemoryEventStore();
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const row = createSessionPageRow(readiness, {
      split_group_handoff: {
        status: "ready",
        supportReference: `CS-${readiness.snapshotId.toUpperCase()}`,
        groups: readiness.fulfillmentGroups.map((group) => ({
          ...group,
          lineIds: ["cli_other"],
        })),
      },
    });
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [row] })) },
      cart: createCartServices([readyCartLine]) as never,
    });

    await expect(services.getSession("chk_1", "acc_buyer" as never)).rejects.toMatchObject({
      code: "split_group_handoff_stale",
      message: "Cart readiness changed. Review your cart before checkout.",
    } satisfies Partial<CheckoutDomainError>);
  });

  it("rejects active-session cart readiness that is still unresolved", async () => {
    const unresolvedLine: CheckoutCartLineRow = {
      ...readyCartLine,
      line_id: "cli_unresolved",
      fulfillment_mode: "optimize",
      locked_listing_id: null,
      seller_options: [],
    };
    const { eventStore } = createInMemoryEventStore();
    const readiness = createCartReadinessSnapshot([unresolvedLine]);
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [createSessionPageRow(readiness)] })) },
      cart: createCartServices([unresolvedLine]) as never,
    });

    await expect(services.getSession("chk_1", "acc_buyer" as never)).rejects.toMatchObject({
      code: "unresolved_fulfillment",
      message: "Resolve item availability before checkout starts.",
    } satisfies Partial<CheckoutDomainError>);
  });

  it("revalidates cart split groups before recording orders", async () => {
    const { eventStore } = createInMemoryEventStore();
    const cart = createCartServices([readyCartLine]);
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: cart as never,
    });
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const created = await services.createFromCart(
      {
        accountId: "acc_buyer" as never,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: "chk_split_revalidate" as never,
      },
      context,
    );
    await services.setShippingAddress(
      {
        sessionId: created.sessionId,
        accountId: "acc_buyer" as never,
        shippingAddress: {
          shippingAddressId: "adr_home" as never,
          name: "Jane Smith",
          line1: "100 Market Street",
          line2: null,
          city: "Chicago",
          state: "IL",
          postalCode: "60601",
          country: "US",
        },
      },
      context,
    );

    cart.listAuthorizedCartLines.mockResolvedValue([
      {
        ...readyCartLine,
        locked_listing_id: "lst_changed",
        seller_options: [
          {
            ...readyCartLine.seller_options[0]!,
            listing_id: "lst_changed",
          },
        ],
      },
    ]);

    await expect(
      services.assertReadyForOrderCreation({
        sessionId: created.sessionId,
        accountId: "acc_buyer" as never,
      }),
    ).rejects.toMatchObject({
      code: "readiness_snapshot_stale",
      message: "Cart readiness changed. Review your cart before checkout.",
    } satisfies Partial<CheckoutDomainError>);

    await expect(
      services.recordOrdersCreated(
        {
          sessionId: created.sessionId,
          accountId: "acc_buyer" as never,
          orderIds: ["ord_1"],
          orderedLines: whole("cli_1"),
        },
        context,
      ),
    ).rejects.toMatchObject({
      code: "readiness_snapshot_stale",
      message: "Cart readiness changed. Review your cart before checkout.",
    } satisfies Partial<CheckoutDomainError>);
    expect(cart.executeCartAttempt).not.toHaveBeenCalled();
  });

  it("rejects order handoff when session lines have unassigned fulfillment", async () => {
    const { eventStore } = createInMemoryEventStore();
    const cart = createCartServices([readyCartLine]);
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: cart as never,
    });
    await services.commandHandler({
      streamId: "checkout.session-chk_unassigned",
      command: {
        type: "StartCheckoutSession",
        sessionId: "chk_unassigned" as never,
        buyerAccountId: "acc_buyer" as never,
        sourceType: "buy-now",
        shippingOption: "standard",
        lines: [
          {
            listingId: null,
            cartLineId: null,
            catalogItemId: "cat_1",
            productId: "cat_1::",
            itemTitle: "Charizard",
            itemSubtitle: null,
            selectedOptions: [],
            productSummary: null,
            quantity: 1,
            fulfillmentMode: "optimize",
            lockedListingId: null,
            availabilityState: "available",
          },
        ],
        createdAt: "2026-06-09T00:00:00.000Z",
      },
      context,
    });
    await services.setShippingAddress(
      {
        sessionId: "chk_unassigned",
        accountId: "acc_buyer" as never,
        shippingAddress: serviceableShippingAddress,
      },
      context,
    );

    await expect(
      services.assertReadyForOrderCreation({
        sessionId: "chk_unassigned",
        accountId: "acc_buyer" as never,
      }),
    ).rejects.toMatchObject({
      code: "unresolved_fulfillment",
      message: "Resolve item availability before checkout starts.",
    } satisfies Partial<CheckoutDomainError>);

    await expect(
      services.recordOrdersCreated(
        {
          sessionId: "chk_unassigned",
          accountId: "acc_buyer" as never,
          orderIds: ["ord_1"],
          orderedLines: [],
        },
        context,
      ),
    ).rejects.toMatchObject({
      code: "unresolved_fulfillment",
    } satisfies Partial<CheckoutDomainError>);
    expect(cart.executeCartAttempt).not.toHaveBeenCalled();
  });

  it("rejects unsupported delivery regions at the address write", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const cart = createCartServices([readyCartLine]);
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: cart as never,
    });
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const created = await services.createFromCart(
      {
        accountId: "acc_buyer" as never,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: "chk_address_unsupported" as never,
      },
      context,
    );
    await expect(
      services.setShippingAddress(
        {
          sessionId: created.sessionId,
          accountId: "acc_buyer" as never,
          shippingAddress: {
            ...serviceableShippingAddress,
            state: "PR",
            postalCode: "00901",
          },
        },
        context,
      ),
    ).rejects.toMatchObject({
      code: "shipping_address_unsupported",
      message: "This delivery region is not supported for checkout yet. Use a supported US delivery address.",
    } satisfies Partial<CheckoutDomainError>);
    expect(allEvents.filter((event) => event.eventType === "checkout.session.shipping-address-set")).toHaveLength(0);
  });

  it("rejects unsupported delivery countries at the address write", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: createCartServices([readyCartLine]) as never,
    });
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const created = await services.createFromCart(
      {
        accountId: "acc_buyer" as never,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: "chk_address_unsupported_country" as never,
      },
      context,
    );
    await expect(
      services.setShippingAddress(
        {
          sessionId: created.sessionId,
          accountId: "acc_buyer" as never,
          shippingAddress: {
            ...serviceableShippingAddress,
            country: "CA",
          },
        },
        context,
      ),
    ).rejects.toMatchObject({
      code: "shipping_address_unsupported",
      message: "This delivery region is not supported for checkout yet. Use a supported US delivery address.",
    } satisfies Partial<CheckoutDomainError>);
    expect(allEvents.filter((event) => event.eventType === "checkout.session.shipping-address-set")).toHaveLength(0);
  });

  it("checks the accepted suggested address at the write boundary", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: createCartServices([readyCartLine]) as never,
      addressVerificationProvider: {
        providerName: "verification-test",
        providerMode: "test",
        verifyAddress: vi.fn<NonNullable<PostageLabelProvider["verifyAddress"]>>(async () => ({
          providerName: "verification-test",
          providerMode: "test",
          status: "corrected",
          checkedAt: "2026-10-25T00:00:00.000Z",
          address: {
            name: serviceableShippingAddress.name,
            street1: serviceableShippingAddress.line1,
            street2: serviceableShippingAddress.line2,
            city: serviceableShippingAddress.city,
            state: serviceableShippingAddress.state,
            postalCode: serviceableShippingAddress.postalCode,
            country: serviceableShippingAddress.country,
          },
          suggestedAddress: {
            name: serviceableShippingAddress.name,
            street1: "PO Box 100",
            street2: null,
            city: serviceableShippingAddress.city,
            state: serviceableShippingAddress.state,
            postalCode: serviceableShippingAddress.postalCode,
            country: serviceableShippingAddress.country,
          },
          messages: [],
        })),
        purchaseUspsLabel: vi.fn(),
        voidLabel: vi.fn(),
      } satisfies PostageLabelProvider,
    });
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const created = await services.createFromCart(
      {
        accountId: "acc_buyer" as never,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: "chk_address_accepted_suggested" as never,
      },
      context,
    );

    await expect(
      services.setShippingAddress(
        {
          sessionId: created.sessionId,
          accountId: "acc_buyer" as never,
          shippingAddress: serviceableShippingAddress,
          addressVerificationDecision: "accept-suggested",
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "shipping_address_restricted" } satisfies Partial<CheckoutDomainError>);
    expect(allEvents.filter((event) => event.eventType === "checkout.session.shipping-address-set")).toHaveLength(0);
  });

  it("checks the kept original address at the write boundary", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: createCartServices([readyCartLine]) as never,
      addressVerificationProvider: {
        providerName: "verification-test",
        providerMode: "test",
        verifyAddress: vi.fn<NonNullable<PostageLabelProvider["verifyAddress"]>>(async () => ({
          providerName: "verification-test",
          providerMode: "test",
          status: "corrected",
          checkedAt: "2026-10-25T00:00:00.000Z",
          address: {
            name: serviceableShippingAddress.name,
            street1: "PO Box 100",
            street2: null,
            city: serviceableShippingAddress.city,
            state: serviceableShippingAddress.state,
            postalCode: serviceableShippingAddress.postalCode,
            country: serviceableShippingAddress.country,
          },
          suggestedAddress: {
            name: serviceableShippingAddress.name,
            street1: serviceableShippingAddress.line1,
            street2: serviceableShippingAddress.line2,
            city: serviceableShippingAddress.city,
            state: serviceableShippingAddress.state,
            postalCode: serviceableShippingAddress.postalCode,
            country: serviceableShippingAddress.country,
          },
          messages: [],
        })),
        purchaseUspsLabel: vi.fn(),
        voidLabel: vi.fn(),
      } satisfies PostageLabelProvider,
    });
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const created = await services.createFromCart(
      {
        accountId: "acc_buyer" as never,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: "chk_address_kept_original" as never,
      },
      context,
    );

    await expect(
      services.setShippingAddress(
        {
          sessionId: created.sessionId,
          accountId: "acc_buyer" as never,
          shippingAddress: { ...serviceableShippingAddress, line1: "PO Box 100" },
          addressVerificationDecision: "keep-original",
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "shipping_address_restricted" } satisfies Partial<CheckoutDomainError>);
    expect(allEvents.filter((event) => event.eventType === "checkout.session.shipping-address-set")).toHaveLength(0);
  });

  it("blocks incomplete delivery addresses before order creation", async () => {
    const { eventStore } = createInMemoryEventStore();
    const cart = createCartServices([readyCartLine]);
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: cart as never,
    });
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const created = await services.createFromCart(
      {
        accountId: "acc_buyer" as never,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: "chk_address_required" as never,
      },
      context,
    );
    await expect(
      services.setShippingAddress(
        {
          sessionId: created.sessionId,
          accountId: "acc_buyer" as never,
          shippingAddress: {
            ...serviceableShippingAddress,
            postalCode: "",
          },
        },
        context,
      ),
    ).rejects.toMatchObject({
      code: "shipping_address_required",
      message: "Confirm the shipping address before creating orders.",
    } satisfies Partial<CheckoutDomainError>);

    expect(cart.executeCartAttempt).not.toHaveBeenCalled();
  });

  it.each([
    ["required", { ...serviceableShippingAddress, postalCode: "" }, "shipping_address_required"],
    ["region", { ...serviceableShippingAddress, state: "PR" }, "shipping_address_unsupported"],
    ["country", { ...serviceableShippingAddress, country: "CA" }, "shipping_address_unsupported"],
    ["restricted", { ...serviceableShippingAddress, line1: "PO Box 100" }, "shipping_address_restricted"],
  ] as const)("appends zero events for rejected %s addresses", async (_name, shippingAddress, code) => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: createCartServices() as never,
    });
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const { sessionId } = await services.createFromCart(
      {
        accountId: "acc_buyer" as never,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
      },
      context,
    );
    const before = [...allEvents];
    const error = await services
      .setShippingAddress({ sessionId, accountId: "acc_buyer" as never, shippingAddress }, context)
      .then(
        () => null,
        (failure: unknown) => failure,
      );
    expect(allEvents).toEqual(before);
    expect(error).toMatchObject({ code });
  });

  it("retains the order-creation defense for legacy pre-guard addresses", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const cart = createCartServices();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: cart as never,
    });
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const created = await services.createFromCart(
      {
        accountId: "acc_buyer" as never,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: "chk_legacy_address_guard" as never,
      },
      context,
    );
    await eventStore.appendToStream({
      streamId: `checkout.session-${created.sessionId}`,
      expectedVersion: 1,
      context,
      events: [
        {
          eventType: "checkout.session.shipping-address-set",
          payload: {
            sessionId: created.sessionId,
            shippingAddress: { ...serviceableShippingAddress, line1: "PO Box 100" },
            selectedAt: "2026-06-09T00:01:00.000Z",
          },
        },
      ],
    });

    await expect(
      services.assertReadyForOrderCreation({
        sessionId: created.sessionId,
        accountId: "acc_buyer" as never,
      }),
    ).rejects.toMatchObject({
      code: "shipping_address_restricted",
      message:
        "This delivery address is not supported for the selected shipping service. Use a street address before paying.",
    } satisfies Partial<CheckoutDomainError>);
    const before = [...allEvents];
    await expect(
      services.recordOrdersCreated(
        {
          sessionId: created.sessionId,
          accountId: "acc_buyer" as never,
          orderIds: ["ord_1"],
          orderedLines: whole("cli_1"),
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "shipping_address_restricted" });
    expect(allEvents).toEqual(before);
    expect(cart.executeCartAttempt).not.toHaveBeenCalled();
  });

  it("rejects PO box delivery addresses at the address write", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const cart = createCartServices([readyCartLine]);
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: cart as never,
    });
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const created = await services.createFromCart(
      {
        accountId: "acc_buyer" as never,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: "chk_address_restricted" as never,
      },
      context,
    );
    await expect(
      services.setShippingAddress(
        {
          sessionId: created.sessionId,
          accountId: "acc_buyer" as never,
          shippingAddress: {
            ...serviceableShippingAddress,
            line1: "PO Box 100",
          },
        },
        context,
      ),
    ).rejects.toMatchObject({
      code: "shipping_address_restricted",
      message:
        "This delivery address is not supported for the selected shipping service. Use a street address before paying.",
    } satisfies Partial<CheckoutDomainError>);

    expect(allEvents.filter((event) => event.eventType === "checkout.session.shipping-address-set")).toHaveLength(0);
  });
});

describe("Checkout session entry and read relocation parity", () => {
  it("previews a session without an address for the buyer's first saved address, as the page preselects it (#10798)", async () => {
    const row = {
      shipping_address_id: "adr_home",
      account_id: "acc_buyer",
      label: "Home",
      recipient_name: "Demo Collector",
      company: null,
      line1: "42 Binder Lane",
      line2: null,
      city: "Evanston",
      state: "IL",
      postal_code: "60201",
      country: "US",
      phone: null,
      email: "collector@chasesets.test",
      is_default: true,
      updated_at: "2026-03-01 10:05:00+00",
    };
    const query = vi.fn(async () => ({ rows: [row, { ...row, shipping_address_id: "adr_work", is_default: false }] }));
    const services = createCheckoutSessionRuntime({
      eventStore: createInMemoryEventStore().eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query },
      cart: createCartServices() as never,
    });

    await expect(services.firstPreviewShippingAddress("acc_buyer" as never)).resolves.toEqual({
      shippingAddressId: "adr_home",
      name: "Demo Collector",
      company: null,
      line1: "42 Binder Lane",
      line2: null,
      city: "Evanston",
      state: "IL",
      postalCode: "60201",
      country: "US",
      phone: null,
      email: "collector@chasesets.test",
    });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("ORDER BY is_default DESC"), ["acc_buyer"]);

    query.mockResolvedValueOnce({ rows: [] });
    await expect(services.firstPreviewShippingAddress("acc_guest" as never)).resolves.toBeNull();
  });

  it("complete Checkout session behavior ownership", () => {
    const db = { query: vi.fn(async () => ({ rows: [] })) };
    const cart = createCartServices() as never;
    const eventStore = {} as never;
    const commandHandler = vi.fn() as never;
    const repository = { load: vi.fn() } as never;
    const entry = createCheckoutSessionEntryServices({ eventStore, db, cart, commandHandler });
    const read = createCheckoutSessionReadServices({
      db,
      cart,
      loadSessionStateForBuyer: vi.fn(),
      loadSessionStateForBuyerOrNull: vi.fn(),
    });
    const cleanup = createCheckoutSessionCleanupService({
      eventStore,
      cart,
      repository,
      loadSessionStateForBuyer: vi.fn(),
      applySessionCommandForBuyer: vi.fn(),
      stateToCheckoutSessionRow: vi.fn(),
    });
    const { eventStore: realEventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore: realEventStore,
      checkpointStore: createCheckpointStore(),
      db,
      cart,
    });
    const owners = [entry, read, cleanup].map((owner) => Object.keys(owner));
    const ownedKeys = owners.flat();
    expect(owners).toEqual([
      ["describeCatalogLine", "resolveEntryAttempt", "createFromCart", "createBuyNow", "createOfferIntent"],
      ["assertReadyForOrderCreation", "getSession", "getLastRecordedQuote"],
      ["resumeOrderCartCleanup", "recordOrdersCreated"],
    ]);
    expect(new Set(ownedKeys).size).toBe(ownedKeys.length);
    const directKeys = Object.keys(services).filter((key) => !ownedKeys.includes(key));
    expect(directKeys.sort()).toEqual(
      [
        "cancelSession",
        "commandHandler",
        "firstPreviewShippingAddress",
        "getConfirmationBinding",
        "getPaymentConfirmation",
        "getPaymentSummary",
        "listSavedPaymentInstruments",
        "lookupEntryAttempt",
        "projectors",
        "readSessionForCancellation",
        "recordCheckoutReservations",
        "recordFulfillmentPreview",
        "recordOfferSubmitted",
        "recordPaymentStarted",
        "selectAuthenticityCheckOptIn",
        "selectOptimizationGoal",
        "selectShippingOption",
        "setShippingAddress",
        "verifyShippingAddress",
      ].sort(),
    );
    expect(new Set([...ownedKeys, ...directKeys])).toEqual(new Set(Object.keys(services)));
    expect(Object.keys(services).length).toBe(ownedKeys.length + directKeys.length);

    const source = (name: string) => readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
    const runtimeSource = source("runtime.ts");
    const readSource = source("session-read.ts");
    expect(runtimeSource.match(/repository\.load\(`checkout\.session-/g)).toHaveLength(2);
    expect(readSource).not.toMatch(/repository\.load\(`checkout\.session-/);
    expect(readSource).toContain("unresolvedFulfillmentError");
  });

  it("preserves public entry and aggregate-read behavior", async () => {
    const { eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: createCartServices() as never,
    });
    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const created = await services.createFromCart(
      {
        accountId: "acc_buyer" as never,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
      },
      context,
    );
    await expect(services.getSession(created.sessionId, "acc_buyer")).resolves.toMatchObject({
      session_id: created.sessionId,
      source_type: "cart",
    });
  });

  it("refuses an entry whose atomic append loses to the same key with another payload, leaving nothing behind", async () => {
    const { allEvents, eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createBuyNowReadinessDb(),
      cart: createCartServices() as never,
    });
    const buyNowInput = {
      accountId: "acc_buyer" as never,
      listingId: "lst_1",
      catalogItemId: "cat_1",
      productId: "cat_1::",
      selectedOptions: [],
      quantity: 1,
      fulfillmentMode: "locked-listing" as const,
      lockedListingId: "lst_1",
      shippingOption: "standard",
      fulfillmentPreviewRevision: "buy_now_supply_ready",
    };
    const attemptId = "chkentry_runtime_synthetic_0001";
    const first = await services.createBuyNow(
      {
        ...buyNowInput,
        sessionIdOverride: "chk_synthetic_entry_first" as never,
        entryAttempt: { attemptId, requestHash: "a".repeat(64) },
      },
      context,
    );
    const eventCount = allEvents.length;

    // A contender that read no attempt before the winner appended reaches the
    // atomic append with a changed payload under its own derived Session id.
    await expect(
      services.createBuyNow(
        {
          ...buyNowInput,
          quantity: 2,
          sessionIdOverride: "chk_synthetic_entry_second" as never,
          entryAttempt: { attemptId, requestHash: "b".repeat(64) },
        },
        context,
      ),
    ).rejects.toMatchObject({ code: "checkout_attempt_conflict" });

    expect(first.sessionId).toBe("chk_synthetic_entry_first");
    expect(allEvents).toHaveLength(eventCount);
    expect(allEvents.some((event) => event.streamId === "checkout.session-chk_synthetic_entry_second")).toBe(false);
  });

  it("real CheckoutSessionServices consumers compile", () => {
    const { eventStore } = createInMemoryEventStore();
    const services: CheckoutSessionServices = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart: createCartServices() as never,
    });
    expect(services.commandHandler).toBeDefined();
    expect(services.getSession).toBeTypeOf("function");
  });
});

describe("Checkout retained cleanup relocation parity", () => {
  it("keeps the retained cleanup entrypoint idempotent for non-cart sessions", async () => {
    const { eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: createBuyNowReadinessDb(),
      cart: createCartServices() as never,
    });
    const created = await services.createOfferIntent(
      {
        accountId: "acc_buyer" as never,
        catalogItemId: "cat_1",
        productId: "cat_1::",
        selectedOptions: [],
        offerPriceAmount: "20.00",
        offerPriceCurrencyCode: "USD",
        quantity: 1,
      },
      context,
    );
    const resumed = await services.resumeOrderCartCleanup(
      { sessionId: created.sessionId, accountId: "acc_buyer" as never },
      context,
    );
    expect(resumed.session.session_id).toBe(created.sessionId);
    expect(resumed.session.source_type).toBe("offer-intent");
  });
});

/** Every event type one append carries, across all of the streams it writes. */
function eventTypesOf(inputs: readonly AppendToStreamInput[]) {
  return inputs.flatMap((input) => input.events.map((event) => event.eventType));
}

/** Lines of one copy that the orders hold in full. */
const whole = (...lineKeys: string[]) => lineKeys.map((lineKey) => ({ lineKey, quantity: 1 }));

// The oracle is the real event-sourced Cart, including its typed missing-line refusal.
async function unionCleanupHarness(
  options: Readonly<{ claimAnonymousSource?: boolean; claimSeparateSource?: boolean; secondQuantity?: number }> = {},
) {
  const { eventStore } = createInMemoryEventStore();
  let projected: CheckoutSessionRow | null = null;
  const anonymous = "anon_raw_cleanup_marker";
  const separateClaimedSource = "anon_synthetic_claimed_cleanup";
  const buyer = context.audit.forAccountId;
  const claimedSources = [
    ...(options.claimAnonymousSource ? [anonymous] : []),
    ...(options.claimSeparateSource ? [separateClaimedSource] : []),
  ];
  const db = {
    query: vi.fn(async (sql: string, values: readonly unknown[] = []) => ({
      rows: sql.includes("checkout_catalog_items")
        ? [
            {
              catalog_item_id: "cat_1",
              title: "Charizard",
              status: "active",
              product_schema: null,
              language_code: "en",
            },
          ]
        : // The claims alias is routing breadth for the sweep; the aggregates
          // below remain the authorization oracle.
          sql.includes("WHERE claim.account_id = $1")
          ? String(values[0]) === String(buyer)
            ? claimedSources.map((source_owner_key) => ({ source_owner_key }))
            : []
          : sql.includes("WHERE claim.source_owner_key = $1")
            ? claimedSources
                .filter((source) => source === String(values[0]))
                .map((source_owner_key) => ({ source_owner_key, account_id: String(buyer) }))
            : sql.includes("checkout_session_pages") && projected
              ? [projected]
              : [],
    })),
  };
  const checkpointStore = createCheckpointStore();
  const events = (streamId: string) => eventStore.readStream({ streamId });
  const cartState = async (owner: string) =>
    (await events(`checkout.cart-${owner}`)).reduce(
      (state, event) => evolveCheckoutCart(state, { type: event.eventType, data: event.payload } as CheckoutCartEvent),
      initialCheckoutCartState,
    );
  const cart = createCheckoutCartRuntime({ eventStore, checkpointStore, db });
  let listingSequence = 0;
  const add = async (owner: string) =>
    cartAttemptDriver(cart).addLine(
      {
        accountId: owner as never,
        catalogItemId: "cat_1",
        productId: "cat_1::",
        selectedOptions: [],
        quantity: 1,
        fulfillmentMode: "locked-listing",
        lockedListingId: `lst_${++listingSequence}`,
      },
      context,
    );
  const first = await add(anonymous);
  const second = await add(anonymous);
  if (options.secondQuantity)
    await cartAttemptDriver(cart).setLineQuantity(
      { accountId: anonymous as never, lineId: second.lineId, quantity: options.secondQuantity },
      context,
    );
  const copy = async (lineId: string, owner = String(buyer), quantity = 1) => {
    const line = (await cartState(anonymous)).lines.find((entry) => entry.lineId === lineId)!;
    await cart.commandHandler({
      streamId: `checkout.cart-${owner}`,
      context,
      command: { ...line, type: "AddCartLine", buyerAccountId: owner as never, quantity },
    });
  };
  // A separate claimed device: one duplicate of a planned line and one line the
  // session never saw. Both are seeded while the key is still anonymous, which
  // is the only way a claimed stream ever gains lines.
  const unplannedClaimedLineId = "cli_synthetic_unplanned";
  if (options.claimSeparateSource) {
    await copy(first.lineId, separateClaimedSource);
    await cart.commandHandler({
      streamId: `checkout.cart-${separateClaimedSource}`,
      context,
      command: {
        type: "AddCartLine",
        buyerAccountId: separateClaimedSource as never,
        lineId: unplannedClaimedLineId as never,
        catalogItemId: "cat_1",
        productId: "cat_1::",
        itemTitle: "Blastoise",
        itemSubtitle: null,
        itemImageUrl: null,
        selectedOptions: [],
        productSummary: null,
        quantity: 1,
      },
    });
  }
  for (const source of claimedSources) {
    await cart.claimCart({ sourceOwnerKey: source, accountId: buyer }, context);
  }
  const listCartLines: CheckoutCartServices["listCartLines"] = async (accountId, presented) => {
    const lines = [...(await cartState(accountId)).lines, ...(presented ? (await cartState(presented)).lines : [])];
    return [
      ...new Map(
        lines.reverse().map((line) => [
          line.lineId,
          {
            ...readyCartLine,
            buyer_account_id: String(accountId),
            line_id: line.lineId,
            quantity: line.quantity,
            locked_listing_id: line.lockedListingId,
            seller_options: [
              { ...readyCartLine.seller_options[0]!, listing_id: line.lockedListingId!, available_quantity: 20 },
            ],
          },
        ]),
      ).values(),
    ];
  };
  // Checkout Session start and every active-session revalidation resolve lines
  // through `listAuthorizedCartLines`. Overriding only `listCartLines` would stop
  // intercepting the moment the runtime moved members, so the harness would run
  // the real member against the stub `db` above and silently resolve nothing.
  // The double substitutes line resolution only; source authority still comes
  // from the real Cart aggregate through the production guards.
  const listAuthorizedCartLines: CheckoutCartServices["listAuthorizedCartLines"] = async (params) =>
    listCartLines(params.accountId, params.presentedAnonymousCartId);
  const realCart = { ...cart, listCartLines, listAuthorizedCartLines };
  const runtime = () => createCheckoutSessionRuntime({ eventStore, checkpointStore, db, cart: realCart });
  const sessions = runtime();
  const readiness = createCartReadinessSnapshot(await listCartLines(buyer, anonymous), undefined, {
    accountId: buyer,
    presentedAnonymousCartId: anonymous,
  });
  const created = await sessions.createFromCart(
    {
      accountId: buyer,
      presentedAnonymousCartId: anonymous,
      readinessSnapshotId: readiness.snapshotId,
      readinessSourceRevision: readiness.sourceRevision,
    },
    context,
  );
  const params = { sessionId: created.sessionId, accountId: buyer };
  await sessions.commandHandler({
    streamId: `checkout.session-${params.sessionId}`,
    context,
    command: {
      type: "SetShippingAddress",
      shippingAddress: {
        name: "Buyer",
        line1: "100 Market Street",
        line2: null,
        city: "Chicago",
        state: "IL",
        postalCode: "60601",
        country: "US",
      },
      selectedAt: new Date().toISOString(),
    },
  });
  const sessionEvents = () => events(`checkout.session-${params.sessionId}`);
  const state = async () =>
    (await sessionEvents()).reduce(
      (current, event) =>
        evolveCheckoutSession(current, { type: event.eventType, data: event.payload } as CheckoutSessionEvent),
      initialCheckoutSessionState,
    );
  return {
    eventStore,
    cart,
    realCart,
    runtime,
    params,
    setProjected: (row: CheckoutSessionRow | null) => {
      projected = row;
    },
    anonymous,
    separateClaimedSource,
    unplannedClaimedLineId,
    buyer,
    add,
    copy,
    cartState,
    sessionEvents,
    state,
    ids: [first.lineId, second.lineId],
    record: {
      ...params,
      orderIds: ["ord_union"],
      orderedLines: whole(first.lineId, second.lineId),
      orderWriteCommitPositions: [
        { sourceContextName: "ordering", maxGlobalPosition: "800", eventIds: ["evt_ordering"] },
      ],
    },
  };
}

describe("durable union cleanup", () => {
  it("union cleanup zero-copy removes real anonymous lines and retains atomic intent and metadata", async () => {
    const h = await unionCleanupHarness();
    expect((await h.cartState(h.buyer)).lines).toEqual([]);
    // The Account never held these anonymous lines, so removing one there is an
    // absorbed no-op that reports no stream write and appends nothing.
    expect(await cartAttemptDriver(h.cart).removeLine({ accountId: h.buyer, lineId: h.ids[0]! }, context)).toEqual({
      lineId: h.ids[0],
      version: 0,
    });
    expect((await h.eventStore.readStream({ streamId: `checkout.cart-${h.buyer}` })).length).toBe(0);
    const result = await h.runtime().recordOrdersCreated(h.record, context);
    expect((await h.cartState(h.anonymous)).lines).toEqual([]);
    const events = await h.sessionEvents();
    expect(events.filter((event) => event.eventType === "checkout.session.orders-created")).toHaveLength(1);
    expect(
      events.find((event) => event.eventType === "checkout.session.orders-created")?.payload.orderCartCleanupPlan,
    ).toEqual({
      buyerAccountId: h.buyer,
      sourceOwnerKeys: [h.buyer, h.anonymous],
      lineIds: [...h.ids].reverse(),
    });
    expect(result.commitEventIds).toContain(
      events.find((event) => event.eventType === "checkout.session.orders-created")!.eventId,
    );
    expect(result.commitPositions).toContainEqual(h.record.orderWriteCommitPositions[0]);
    expect(JSON.stringify(result)).not.toContain(h.anonymous);
    expect(JSON.stringify(result)).not.toContain("orderCartCleanup");
    expect(h.runtime().projectors[0]?.eventTypes).toEqual(
      [
        "authenticity-check-opt-in-selected",
        "cancelled",
        "fulfillment-preview-recorded",
        "offer-submitted",
        "optimization-goal-selected",
        "orders-created",
        "payment-started",
        "reservations-recorded",
        "shipping-address-set",
        "shipping-option-selected",
        "started",
      ].map((type) => `checkout.session.${type}`),
    );
  });

  it.each([{ orderedLines: undefined }, { orderedLines: [] }, { orderedLines: whole("no-match") }])(
    "leaves both carts alone when no line is known to be ordered: $orderedLines",
    async ({ orderedLines }) => {
      const h = await unionCleanupHarness();
      await h.copy(h.ids[0]!);
      await h.runtime().recordOrdersCreated({ ...h.record, orderedLines }, context);
      expect((await h.cartState(h.anonymous)).lines.map((line) => line.lineId)).toEqual(h.ids);
      expect((await h.cartState(h.buyer)).lines).toHaveLength(1);
      const before = await h.sessionEvents();
      await h
        .runtime()
        .recordOrdersCreated({ ...h.record, orderedLines: whole("changed"), orderIds: ["ord_other"] }, context);
      expect(await h.sessionEvents()).toEqual(before);
    },
  );

  it("union cleanup duplicate and unrelated lines confines source and ID authority across restart", async () => {
    const h = await unionCleanupHarness();
    await h.copy(h.ids[0]!);
    await h.copy(h.ids[0]!, "acc_foreign", 7);
    await cartAttemptDriver(h.cart).setLineQuantity(
      { accountId: h.anonymous as never, lineId: h.ids[0]!, quantity: 3 },
      context,
    );
    expect((await h.cartState(h.anonymous)).lines[0]?.quantity).toBe(3);
    expect((await h.cartState(h.buyer)).lines[0]?.quantity).toBe(1);
    const later = await h.add(h.anonymous);
    // Commit first: later Cart contents cannot change the retained session selection.
    await h.runtime().commandHandler({
      streamId: `checkout.session-${h.params.sessionId}`,
      context,
      command: {
        type: "RecordOrdersCreated",
        orderIds: ["ord_union" as never],
        orderedLines: whole(h.ids[0]!),
        recordedAt: new Date().toISOString(),
      },
    });
    await h.runtime().recordOrdersCreated({ ...h.record, orderedLines: whole(...h.ids) }, context);
    expect((await h.cartState(h.buyer)).lines).toEqual([]);
    // One copy was ordered. The two that were added to the anonymous line meanwhile stay.
    expect((await h.cartState(h.anonymous)).lines.map(({ lineId, quantity }) => [lineId, quantity])).toEqual([
      [h.ids[0], 2],
      [h.ids[1], 1],
      [later.lineId, 1],
    ]);
    expect((await h.cartState("acc_foreign")).lines.map((line) => line.lineId)).toEqual([h.ids[0]]);
    expect((await h.state()).orderCartCleanup?.plan.lineIds).toEqual([h.ids[0]]);
  });

  it.each([false, true])(
    "keeps the copies of a line its orders do not hold, and takes the others out once (interrupted: %s)",
    async (interrupted) => {
      const h = await unionCleanupHarness({ secondQuantity: 3 });
      const [full, partly] = h.ids as [string, string];
      const record = { ...h.record, orderedLines: [...whole(full), { lineKey: partly, quantity: 2 }] };
      const cart = async () => (await h.cartState(h.anonymous)).lines.map(({ lineId, quantity }) => [lineId, quantity]);
      if (interrupted) {
        const original = h.eventStore.appendToStream.bind(h.eventStore);
        const spy = vi.spyOn(h.eventStore, "appendToStream").mockImplementation(async (input) => {
          if (eventTypesOf([input]).includes("checkout.session.cart-cleanup-completed")) throw new Error("store lost");
          return original(input);
        });
        await expect(h.runtime().recordOrdersCreated(record, context)).rejects.toBeInstanceOf(OrderCartCleanupError);
        spy.mockRestore();
        expect(await cart()).toEqual([[partly, 1]]);
      }
      await h.runtime().recordOrdersCreated(record, context);
      await h.runtime().recordOrdersCreated(record, context);
      expect(await cart()).toEqual([[partly, 1]]);
      expect((await h.state()).orderCartCleanup?.status).toBe("complete");
    },
  );

  /** The orders are recorded, and the cart cleanup was interrupted before it changed anything. */
  async function interruptedCleanup(secondQuantity: number, ordered: number) {
    const h = await unionCleanupHarness({ secondQuantity });
    const second = h.ids[1]!;
    await h.runtime().commandHandler({
      streamId: `checkout.session-${h.params.sessionId}`,
      context,
      command: {
        type: "RecordOrdersCreated",
        orderIds: ["ord_union" as never],
        orderedLines: [...whole(h.ids[0]!), { lineKey: second, quantity: ordered }],
        recordedAt: new Date().toISOString(),
      },
    });
    const linesOf = async (owner: string) =>
      (await h.cartState(owner)).lines.map(({ lineId, quantity }) => [lineId, quantity]);
    return { h, second, linesOf };
  }

  it.each([
    ["adds a copy", 3, 1],
    ["takes one off", 1, 0],
  ])("takes out only the ordered copies when the buyer %s before the cleanup resumes", async (_, now, left) => {
    const { h, second, linesOf } = await interruptedCleanup(2, 2);
    await cartAttemptDriver(h.cart).setLineQuantity(
      { accountId: h.anonymous as never, lineId: second, quantity: now },
      context,
    );
    await h.runtime().resumeOrderCartCleanup(h.params, context);
    await h.runtime().resumeOrderCartCleanup(h.params, context);
    expect(await linesOf(h.anonymous)).toEqual(left ? [[second, left]] : []);
  });

  it.each(["before a cleanup write", "after a cleanup that overtook it"] as const)(
    "takes the ordered copies out once when the cart moves into the account %s",
    async (moment) => {
      const { h, second, linesOf } = await interruptedCleanup(3, 2);
      const move = () => h.cart.mergeCartIntoAccount({ sourceOwnerId: h.anonymous, targetAccountId: h.buyer }, context);
      const cleanUp = () => h.runtime().resumeOrderCartCleanup(h.params, context);
      const original = h.eventStore.appendToStreams!.bind(h.eventStore);
      let met = false;
      const spy = vi.spyOn(h.eventStore, "appendToStreams").mockImplementation(async (inputs) => {
        if (!met) {
          met = true;
          await (moment === "before a cleanup write" ? move() : cleanUp());
        }
        return original(inputs);
      });
      await (moment === "before a cleanup write" ? cleanUp() : move());
      spy.mockRestore();
      expect(met).toBe(true);
      expect(await linesOf(h.anonymous)).toEqual([]);
      expect(await linesOf(h.buyer)).toEqual([[second, 1]]);
      expect((await h.state()).orderCartCleanup?.status).toBe("complete");
    },
  );

  it("takes the ordered copies out once when the cart moves between the cleanup's reads of the two carts", async () => {
    // The account's cart has never been used, so it has no version that could show the move.
    const { h, second, linesOf } = await interruptedCleanup(3, 2);
    const original = h.eventStore.readStream.bind(h.eventStore);
    let moved = false;
    const spy = vi.spyOn(h.eventStore, "readStream").mockImplementation(async (input) => {
      const events = await original(input);
      if (!moved && input.streamId.startsWith("checkout.cart-")) {
        moved = true;
        await h.cart.mergeCartIntoAccount({ sourceOwnerId: h.anonymous, targetAccountId: h.buyer }, context);
      }
      return events;
    });
    await h.runtime().resumeOrderCartCleanup(h.params, context);
    spy.mockRestore();
    expect(moved).toBe(true);
    expect(await linesOf(h.anonymous)).toEqual([]);
    expect(await linesOf(h.buyer)).toEqual([[second, 1]]);
    expect((await h.state()).orderCartCleanup?.status).toBe("complete");
  });

  it("finishes on a later try after the cart kept changing under an earlier one", async () => {
    const { h, second, linesOf } = await interruptedCleanup(3, 2);
    const original = h.eventStore.appendToStreams!.bind(h.eventStore);
    const changed = Object.assign(new Error("changed"), { code: "concurrency_conflict" });
    const spy = vi
      .spyOn(h.eventStore, "appendToStreams")
      .mockImplementation(async (inputs) =>
        inputs.some(({ streamId }) => streamId.startsWith("checkout.cart-"))
          ? Promise.reject(changed)
          : original(inputs),
      );
    for (let press = 0; press < 2; press += 1)
      await expect(h.runtime().resumeOrderCartCleanup(h.params, context)).rejects.toBeInstanceOf(OrderCartCleanupError);
    spy.mockRestore();
    await h.runtime().resumeOrderCartCleanup(h.params, context);
    await h.runtime().resumeOrderCartCleanup(h.params, context);
    expect(await linesOf(h.anonymous)).toEqual([[second, 1]]);
    expect((await h.state()).orderCartCleanup?.status).toBe("complete");
  });

  it.each([
    ["orders", false],
    ["orders", true],
    ["remove-1", false],
    ["remove-1", true],
    ["remove-2", false],
    ["remove-2", true],
    ["complete", false],
    ["complete", true],
  ] as const)("union cleanup crash resume %s append-before-throw=%s", async (boundary, committed) => {
    const h = await unionCleanupHarness();
    await h.copy(h.ids[0]!);
    await h.copy(h.ids[1]!);
    const original = h.eventStore.appendToStream.bind(h.eventStore);
    const originalBatch = h.eventStore.appendToStreams!.bind(h.eventStore);
    let removal = 0;
    // Session events append one stream at a time; a cart removal commits with
    // its attempt record in one atomic batch, so each batch is one boundary.
    const crashAt = async <T>(types: readonly string[], append: () => Promise<T>) => {
      const at = types.includes("checkout.session.orders-created")
        ? "orders"
        : types.includes("checkout.session.cart-cleanup-completed")
          ? "complete"
          : types.includes("checkout.cart.line-removed")
            ? `remove-${++removal}`
            : "other";
      if (at === boundary) {
        if (committed) await append();
        throw new Error(`store ${h.anonymous}`);
      }
      return append();
    };
    const spies = [
      vi
        .spyOn(h.eventStore, "appendToStream")
        .mockImplementation((input) => crashAt(eventTypesOf([input]), () => original(input))),
      vi
        .spyOn(h.eventStore, "appendToStreams")
        .mockImplementation((inputs) => crashAt(eventTypesOf(inputs), () => originalBatch(inputs))),
    ];
    await expect(h.runtime().recordOrdersCreated(h.record, context)).rejects.toBeInstanceOf(OrderCartCleanupError);
    for (const spy of spies) spy.mockRestore();
    const pending = await h.state();
    expect(pending.orderCartCleanup?.status).toBe(
      boundary === "orders" && !committed ? undefined : boundary === "complete" && committed ? "complete" : "pending",
    );
    const result = await h.runtime().recordOrdersCreated(h.record, context);
    expect(result.session.order_ids).toEqual(["ord_union"]);
    expect((await h.cartState(h.buyer)).lines).toEqual([]);
    expect((await h.cartState(h.anonymous)).lines).toEqual([]);
    const all = await h.sessionEvents();
    expect(all.filter((event) => event.eventType === "checkout.session.orders-created")).toHaveLength(1);
    expect(all.filter((event) => event.eventType === "checkout.session.cart-cleanup-completed")).toHaveLength(1);
    for (const owner of [h.buyer, h.anonymous])
      expect(
        (await h.eventStore.readStream({ streamId: `checkout.cart-${owner}` })).filter(
          (event) => event.eventType === "checkout.cart.line-removed",
        ),
      ).toHaveLength(2);
    await h.runtime().resumeOrderCartCleanup(h.params, context);
    expect(await h.sessionEvents()).toEqual(all);
  });

  it.each([
    new Error("Cart line not found."),
    new CheckoutDomainError("Cart must contain at least one line."),
    new CheckoutDomainError("authorization refused"),
    Object.assign(new Error("conflict"), { code: "concurrency_conflict" }),
    new Error("store unavailable"),
  ])("union cleanup failure classification and concurrency propagates %s", async (failure) => {
    const h = await unionCleanupHarness();
    const spy = vi.spyOn(h.realCart, "executeCartAttempt").mockRejectedValueOnce(failure);
    await expect(h.runtime().recordOrdersCreated(h.record, context)).rejects.toBeInstanceOf(OrderCartCleanupError);
    expect((await h.state()).orderCartCleanup?.status).toBe("pending");
    spy.mockRestore();
    await h.runtime().resumeOrderCartCleanup(h.params, context);
    expect((await h.state()).orderCartCleanup?.status).toBe("complete");
  });

  it("union cleanup failure classification and concurrency converges with a deterministic completion conflict", async () => {
    const h = await unionCleanupHarness();
    await h.runtime().commandHandler({
      streamId: `checkout.session-${h.params.sessionId}`,
      context,
      command: {
        type: "RecordOrdersCreated",
        orderIds: ["ord_union" as never],
        orderedLines: whole(...h.ids),
        recordedAt: new Date().toISOString(),
      },
    });
    const original = h.eventStore.appendToStream.bind(h.eventStore);
    let arrivals = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spy = vi.spyOn(h.eventStore, "appendToStream").mockImplementation(async (input) => {
      if (input.events[0]?.eventType === "checkout.session.cart-cleanup-completed") {
        if (++arrivals === 2) release();
        await barrier;
      }
      return original(input);
    });
    // Start one sweep after the removals so the barrier targets session completion, not cart conflict.
    for (const lineId of h.ids)
      await cartAttemptDriver(h.cart).removeLine({ accountId: h.anonymous as never, lineId }, context);
    const outcomes = await Promise.allSettled([
      h.runtime().resumeOrderCartCleanup(h.params, context),
      h.runtime().resumeOrderCartCleanup(h.params, context),
    ]);
    spy.mockRestore();
    expect(outcomes.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    await h.runtime().resumeOrderCartCleanup(h.params, context);
    expect(
      (await h.sessionEvents()).filter((event) => event.eventType === "checkout.session.cart-cleanup-completed"),
    ).toHaveLength(1);
  });

  it("union cleanup authority and redaction rejects wrong buyer and missing context without writes", async () => {
    const h = await unionCleanupHarness();
    const before = await h.sessionEvents();
    await expect(
      h.runtime().resumeOrderCartCleanup({ ...h.params, accountId: "acc_foreign" as never }, context),
    ).rejects.toThrow();
    await expect(h.runtime().resumeOrderCartCleanup(h.params, undefined as never)).rejects.toThrow();
    expect(await h.sessionEvents()).toEqual(before);
    expect((await h.cartState(h.anonymous)).lines).toHaveLength(2);
  });
});

describe("union cleanup Account-only and fallback", () => {
  it.each([
    ["preserves Account-only lines and leaves anonymous lines intact", "account-lines"],
    ["removes nothing from a populated cart whose session names no cart lines", "whole-cart"],
    ["refuses an empty Account cart before cleanup and preserves anonymous lines", "whole-cart-empty"],
    ["preserves non-cart fallback and leaves anonymous lines intact", "non-cart"],
    ["preserves legacy fallback and leaves anonymous lines intact", "legacy"],
  ] as const)("%s", async (_description, kind) => {
    const h = await unionCleanupHarness();
    if (kind !== "whole-cart-empty") {
      await h.copy(h.ids[0]!);
      await h.copy(h.ids[1]!);
    }
    const sessionId = "chk_legacy_cleanup";
    const original = await h.sessionEvents();
    const seed = original.map((event) => ({
      eventType: event.eventType,
      payload: {
        ...event.payload,
        sessionId,
        ...(event.eventType === "checkout.session.started"
          ? {
              presentedAnonymousCartId: null,
              sourceType: kind === "non-cart" ? "buy-now" : "cart",
              lines: (event.payload.lines as unknown as CheckoutSessionState["lines"]).map((line) => ({
                ...line,
                cartLineId: kind.startsWith("whole-cart") ? null : line.cartLineId,
              })),
              cartReadinessSnapshot: createCartReadinessSnapshot([]),
            }
          : {}),
      },
    }));
    // Historical payloads/snapshots can predate today's start validation. Readiness remains real for initial recording.
    const accountReadiness = createCartReadinessSnapshot(await h.realCart.listCartLines(h.buyer));
    const started = seed[0]!;
    started.payload.cartReadinessSnapshot = accountReadiness;
    (started.payload as Record<string, unknown>).splitGroupHandoff = {
      status: "ready",
      groups: accountReadiness.fulfillmentGroups,
      supportReference: "CS-LEGACY",
    };
    await h.eventStore.appendToStream({
      streamId: `checkout.session-${sessionId}`,
      expectedVersion: "no_stream",
      context,
      events: seed,
    });
    if (kind === "legacy")
      await h.eventStore.appendToStream({
        streamId: `checkout.session-${sessionId}`,
        expectedVersion: 2,
        context,
        events: [
          {
            eventType: "checkout.session.orders-created",
            payload: {
              sessionId,
              orderIds: ["ord_old"],
              orderWriteCommitPositions: [],
              recordedAt: "2026-09-01T00:00:00Z",
            },
          },
        ],
      });
    const params = { ...h.record, sessionId };
    if (kind === "whole-cart-empty") {
      const beforeSession = await h.eventStore.readStream({ streamId: `checkout.session-${sessionId}` });
      const beforeAnonymous = await h.eventStore.readStream({ streamId: `checkout.cart-${h.anonymous}` });
      await expect(h.runtime().recordOrdersCreated(params, context)).rejects.toMatchObject({
        code: "unresolved_fulfillment",
        message: "Resolve item availability before checkout starts.",
      } satisfies Partial<CheckoutDomainError>);
      expect(await h.eventStore.readStream({ streamId: `checkout.session-${sessionId}` })).toEqual(beforeSession);
      expect((await h.cartState(h.buyer)).lines).toEqual([]);
      expect((await h.cartState(h.anonymous)).lines.map((line) => line.lineId)).toEqual(h.ids);
      expect(await h.eventStore.readStream({ streamId: `checkout.cart-${h.anonymous}` })).toEqual(beforeAnonymous);
      return;
    }
    await h.runtime().recordOrdersCreated(params, context);
    const kept = kind === "account-lines" ? 0 : 2;
    expect((await h.cartState(h.anonymous)).lines).toHaveLength(2);
    expect((await h.cartState(h.buyer)).lines).toHaveLength(kept);
    const before = await h.eventStore.readStream({ streamId: `checkout.cart-${h.buyer}` });
    await h.add(h.buyer);
    await h.runtime().resumeOrderCartCleanup(params, context);
    expect((await h.cartState(h.buyer)).lines).toHaveLength(kept + 1);
    expect((await h.eventStore.readStream({ streamId: `checkout.cart-${h.buyer}` })).length).toBe(before.length + 1);
  });
});

describe("union cleanup concurrent cart writes", () => {
  it("union cleanup failure classification and concurrency preserves optimistic cart refusal and converges", async () => {
    const h = await unionCleanupHarness();
    await h.runtime().commandHandler({
      streamId: `checkout.session-${h.params.sessionId}`,
      context,
      command: {
        type: "RecordOrdersCreated",
        orderIds: ["ord_union" as never],
        orderedLines: whole(...h.ids),
        recordedAt: "2026-09-01T00:00:00Z",
      },
    });
    let arrivals = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const isConflict = (error: unknown) => (error as { code?: unknown } | null)?.code === "concurrency_conflict";
    // A cart removal commits with its attempt record in one atomic batch: hold
    // the first two so both sweeps append the same removal at the same version.
    const originalBatch = h.eventStore.appendToStreams!.bind(h.eventStore);
    const storeRefusals: unknown[] = [];
    const fault = vi.spyOn(h.eventStore, "appendToStreams").mockImplementation(async (inputs) => {
      if (!eventTypesOf(inputs).includes("checkout.cart.line-removed") || ++arrivals > 2) {
        return originalBatch(inputs);
      }
      if (arrivals === 2) release();
      await barrier;
      try {
        return await originalBatch(inputs);
      } catch (error) {
        storeRefusals.push(isConflict(error) ? "concurrency_conflict" : error);
        throw error;
      }
    });
    const original = h.eventStore.appendToStream.bind(h.eventStore);
    let completionConflicts = 0;
    const completions = vi.spyOn(h.eventStore, "appendToStream").mockImplementation(async (input) => {
      try {
        return await original(input);
      } catch (error) {
        if (eventTypesOf([input]).includes("checkout.session.cart-cleanup-completed") && isConflict(error)) {
          completionConflicts += 1;
        }
        throw error;
      }
    });
    const executeCartAttempt = h.realCart.executeCartAttempt;
    const contended: Awaited<ReturnType<typeof executeCartAttempt>>[] = [];
    const attempts = vi.spyOn(h.realCart, "executeCartAttempt").mockImplementation(async (request, attemptContext) => {
      const answer = await executeCartAttempt(request, attemptContext);
      if (request.ownerKey === h.buyer && request.target === h.ids[0]) contended.push(answer);
      return answer;
    });
    const results = await Promise.allSettled([
      h.runtime().resumeOrderCartCleanup(h.params, context),
      h.runtime().resumeOrderCartCleanup(h.params, context),
    ]);
    fault.mockRestore();
    completions.mockRestore();
    attempts.mockRestore();
    // The store still refuses the losing append at the stale cart version, and
    // that sweep replays the winner's recorded removal instead of failing it.
    expect(storeRefusals).toEqual(["concurrency_conflict"]);
    expect(contended.map((answer) => answer.replayed).sort()).toEqual([false, true]);
    expect(contended[1]!.result).toEqual(contended[0]!.result);
    // A sweep can still lose the session completion race, never the cart race.
    expect(results.map((result) => result.status)).toContain("fulfilled");
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(completionConflicts);
    await h.runtime().resumeOrderCartCleanup(h.params, context);
    expect((await h.cartState(h.anonymous)).lines).toEqual([]);
    expect(
      (await h.sessionEvents()).filter((event) => event.eventType === "checkout.session.cart-cleanup-completed"),
    ).toHaveLength(1);
    expect(
      (await h.eventStore.readStream({ streamId: `checkout.cart-${h.anonymous}` })).filter(
        (event) => event.eventType === "checkout.cart.line-removed",
      ),
    ).toHaveLength(2);
  });
});

describe("durable union cleanup across claimed streams", () => {
  const removalsOn = async (h: Awaited<ReturnType<typeof unionCleanupHarness>>, owner: string) =>
    (await h.eventStore.readStream({ streamId: `checkout.cart-${owner}` })).filter(
      (event) => event.eventType === "checkout.cart.line-removed",
    ).length;

  it("reaches a separately claimed device without widening the retained plan", async () => {
    const h = await unionCleanupHarness({ claimSeparateSource: true });
    for (const lineId of h.ids) await h.copy(lineId);

    await h.runtime().recordOrdersCreated(h.record, context);

    const events = await h.sessionEvents();
    // One lifecycle, one plan, and the plan still names only the retained
    // Account and anonymous sources.
    expect(
      events.find((event) => event.eventType === "checkout.session.orders-created")?.payload.orderCartCleanupPlan,
    ).toEqual({ buyerAccountId: h.buyer, sourceOwnerKeys: [h.buyer, h.anonymous], lineIds: [...h.ids].reverse() });
    expect(events.filter((event) => event.eventType === "checkout.session.cart-cleanup-completed")).toHaveLength(1);

    // The planned duplicate is gone from the claimed device too...
    expect((await h.cartState(h.buyer)).lines).toEqual([]);
    expect((await h.cartState(h.anonymous)).lines).toEqual([]);
    expect(await removalsOn(h, h.separateClaimedSource)).toBe(1);
    // ...and the line the session never planned survives there.
    expect((await h.cartState(h.separateClaimedSource)).lines.map((line) => line.lineId)).toEqual([
      h.unplannedClaimedLineId,
    ]);
  });

  it("cleans a retained anonymous source the buyer has since claimed", async () => {
    // Without the claim-aware sweep this is the regression: acting as the
    // claimed anonymous key is refused, and an ownership refusal is never
    // absorbed, so the cleanup would never complete.
    const h = await unionCleanupHarness({ claimAnonymousSource: true });
    for (const lineId of h.ids) await h.copy(lineId);

    await h.runtime().recordOrdersCreated(h.record, context);

    expect((await h.cartState(h.anonymous)).lines).toEqual([]);
    expect((await h.cartState(h.buyer)).lines).toEqual([]);
    expect(await removalsOn(h, h.anonymous)).toBe(2);
    expect((await h.state()).orderCartCleanup?.status).toBe("complete");
  });

  it("resumes a crashed claimed-stream sweep exactly once on an outward retry", async () => {
    const h = await unionCleanupHarness({ claimSeparateSource: true });
    for (const lineId of h.ids) await h.copy(lineId);
    // Fail after the order event and partway through the multi-stream sweep.
    const fault = vi
      .spyOn(h.realCart, "executeCartAttempt")
      .mockImplementationOnce(h.cart.executeCartAttempt)
      .mockRejectedValueOnce(new Error("store unavailable"));

    await expect(h.runtime().recordOrdersCreated(h.record, context)).rejects.toBeInstanceOf(OrderCartCleanupError);
    expect((await h.state()).orderCartCleanup?.status).toBe("pending");
    fault.mockRestore();

    const resumed = await h.runtime().recordOrdersCreated(h.record, context);
    const settled = await h.sessionEvents();

    // Ordering is never replayed and exactly one lifecycle completes.
    expect(resumed.session.order_ids).toEqual(["ord_union"]);
    expect(settled.filter((event) => event.eventType === "checkout.session.orders-created")).toHaveLength(1);
    expect(settled.filter((event) => event.eventType === "checkout.session.cart-cleanup-completed")).toHaveLength(1);
    // Every source removed each planned line exactly once, despite the retry.
    expect(await removalsOn(h, h.buyer)).toBe(2);
    expect(await removalsOn(h, h.anonymous)).toBe(2);
    expect(await removalsOn(h, h.separateClaimedSource)).toBe(1);
    expect((await h.cartState(h.separateClaimedSource)).lines.map((line) => line.lineId)).toEqual([
      h.unplannedClaimedLineId,
    ]);

    // A further identical request is a pure no-op.
    await h.runtime().resumeOrderCartCleanup(h.params, context);
    expect(await h.sessionEvents()).toEqual(settled);
  });

  it("removes nothing for a cart session whose lines carry no cart line id", async () => {
    const h = await unionCleanupHarness({ claimSeparateSource: true });
    await h.copy(h.ids[0]!);
    await h.copy(h.ids[1]!);
    // Nobody can tell which of the cart's lines such a session ordered, so clearing the cart would be a guess.
    const sessionId = "chk_synthetic_claimed_fallback";
    const accountReadiness = createCartReadinessSnapshot(await h.realCart.listCartLines(h.buyer));
    const seed = (await h.sessionEvents()).map((event) => ({
      eventType: event.eventType,
      payload: {
        ...event.payload,
        sessionId,
        ...(event.eventType === "checkout.session.started"
          ? {
              presentedAnonymousCartId: null,
              sourceType: "cart",
              lines: (event.payload.lines as unknown as CheckoutSessionState["lines"]).map((line) => ({
                ...line,
                cartLineId: null,
              })),
              cartReadinessSnapshot: accountReadiness,
            }
          : {}),
      },
    }));
    (seed[0]!.payload as Record<string, unknown>).splitGroupHandoff = {
      status: "ready",
      groups: accountReadiness.fulfillmentGroups,
      supportReference: "CS-CLAIMED-FALLBACK",
    };
    await h.eventStore.appendToStream({
      streamId: `checkout.session-${sessionId}`,
      expectedVersion: "no_stream",
      context,
      events: seed,
    });
    const attempts = vi.spyOn(h.realCart, "executeCartAttempt");

    await h.runtime().recordOrdersCreated({ ...h.record, sessionId }, context);

    expect(attempts).not.toHaveBeenCalled();
    expect((await h.cartState(h.buyer)).lines).toHaveLength(2);
    expect((await h.cartState(h.separateClaimedSource)).lines.map((line) => line.lineId).sort()).toEqual(
      [h.ids[0]!, h.unplannedClaimedLineId].sort(),
    );
    expect((await h.cartState(h.anonymous)).lines.map((line) => line.lineId)).toEqual(h.ids);
    attempts.mockRestore();
  });
});

describe("checkout session post-claim source authority", () => {
  const SOURCE = "anon_synthetic_claimed";
  const OWNER = "acc_synthetic_owner";
  const OTHER = "acc_synthetic_other";

  const ownerLine: CheckoutCartLineRow = { ...readyCartLine, buyer_account_id: SOURCE, line_id: "cli_source" };
  // `recordOrdersCreated` requires a context bound to the acting buyer before it
  // reaches any authority work, so each caller runs under its own account.
  const contextFor = (accountId: string) =>
    ({ ...context, audit: { ...context.audit, forAccountId: accountId as never } }) as typeof context;
  const otherAccountLine: CheckoutCartLineRow = {
    ...secondSellerCartLine,
    buyer_account_id: OTHER,
    line_id: "cli_other_account",
  };

  /**
   * A real Cart runtime over a real in-memory Cart event store, plus a real
   * Checkout Session runtime that consumes it.
   *
   * Only line resolution is doubled: authority still comes from the real
   * `resolveCartSourceAuthority` reading the real Cart aggregate, so claiming
   * the source below genuinely changes what Checkout Session is allowed to do.
   * The line double keeps returning the source lines regardless, so a missed
   * guard would visibly source them.
   */
  function harness(
    accountLines: readonly CheckoutCartLineRow[] = [otherAccountLine],
    aliasOwnerKeys: readonly string[] = [],
  ) {
    const cartMemory = createInMemoryEventStore();
    const cartRuntime = createCheckoutCartRuntime({
      eventStore: cartMemory.eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
    });
    const resolveLines = (accountId: string, presentedAnonymousCartId?: string | null) => {
      const own = accountLines.filter((line) => line.buyer_account_id === accountId);
      return presentedAnonymousCartId === SOURCE ? [...own, ownerLine] : own;
    };
    /**
     * The authorized read, with only the projection doubled.
     *
     * `aliasOwnerKeys` is the routing breadth the claim alias would report, and
     * every one of those candidates is decided here by the real
     * `resolveCartSourceAuthority` against the real Cart aggregate -- the same
     * admission rule production applies. That is what makes a stale alias row
     * visible in this file: the row is present, and the source still does not
     * enter the read set. The production allowlist itself is proved against real
     * PostgreSQL in `features/cart/read-model/seller-options-readiness.db.test.ts`.
     */
    const resolveAuthorizedLines = async (accountId: string, presentedAnonymousCartId?: string | null) => {
      const admitted: CheckoutCartLineRow[] = [];
      for (const candidate of aliasOwnerKeys) {
        const authority = await cartRuntime.resolveCartSourceAuthority({
          actingOwnerKey: accountId,
          presentedAnonymousCartId: candidate,
        });
        if (authority.status === "accepted" && authority.acceptedVia === "account" && candidate === SOURCE) {
          admitted.push(ownerLine);
        }
      }
      const resolved = [...resolveLines(accountId, presentedAnonymousCartId), ...admitted];
      return [...new Map(resolved.map((line) => [line.line_id, line])).values()];
    };
    const cart = {
      ...cartRuntime,
      listCartLines: vi.fn<CheckoutCartServices["listCartLines"]>(async (accountId, presentedAnonymousCartId) =>
        resolveLines(accountId, presentedAnonymousCartId),
      ),
      listAuthorizedCartLines: vi.fn<CheckoutCartServices["listAuthorizedCartLines"]>(async (params) =>
        resolveAuthorizedLines(params.accountId, params.presentedAnonymousCartId),
      ),
      executeCartAttempt: committedCartAttempt(),
      listClaimedOwnerKeys: vi.fn<CheckoutCartServices["listClaimedOwnerKeys"]>(async () => [...aliasOwnerKeys]),
    } satisfies CheckoutCartServices;
    const sessionMemory = createInMemoryEventStore();
    const sessions = createCheckoutSessionRuntime({
      eventStore: sessionMemory.eventStore,
      checkpointStore: createCheckpointStore(),
      db: { query: vi.fn(async () => ({ rows: [] })) },
      cart,
    });

    return {
      cart,
      cartMemory,
      cartRuntime,
      sessions,
      sessionMemory,
      resolveLines,
      claimSourceFor: async (accountId: string) =>
        cartRuntime.commandHandler({
          streamId: `checkout.cart-${SOURCE}`,
          context,
          command: { type: "ClaimCart", sourceOwnerKey: SOURCE, accountId: accountId as never },
        }),
      resolveAuthorizedLines,
      readinessFor: (accountId: string, presentedAnonymousCartId?: string | null) =>
        createCartReadinessSnapshot(
          resolveLines(accountId, presentedAnonymousCartId),
          undefined,
          presentedAnonymousCartId ? { accountId, presentedAnonymousCartId } : undefined,
        ),
      streamEventTypes: (streamId: string) =>
        (sessionMemory.streams.get(streamId) ?? []).map((event) => event.eventType),
      cartStreamEventTypes: (streamId: string) =>
        (cartMemory.streams.get(streamId) ?? []).map((event) => event.eventType),
    };
  }

  it("excludes a stale alias-derived source at all four callers when the session carries no presented key", async () => {
    // The alias says OWNER may hold a line on SOURCE. The aggregate says OTHER
    // claimed it. The session never presented the key, so nothing but the
    // alias could introduce that source -- which is precisely the state that
    // used to widen an Account read set with no aggregate decision behind it.
    const test = harness([{ ...otherAccountLine, buyer_account_id: OWNER }], [SOURCE]);
    await test.claimSourceFor(OTHER);

    const authorized = await test.resolveAuthorizedLines(OWNER);
    const readiness = createCartReadinessSnapshot(authorized);
    const sessionIds = {
      getSession: "chk_stale_alias_get",
      recordCheckoutReservations: "chk_stale_alias_reservations",
      assertReadyForOrderCreation: "chk_stale_alias_assert",
      recordOrdersCreated: "chk_stale_alias_orders",
    } as const;
    for (const sessionId of Object.values(sessionIds)) {
      await test.sessions.createFromCart(
        {
          accountId: OWNER as never,
          readinessSnapshotId: readiness.snapshotId,
          readinessSourceRevision: readiness.sourceRevision,
          sessionIdOverride: sessionId as never,
        },
        contextFor(OWNER),
      );
    }
    for (const sessionId of [sessionIds.assertReadyForOrderCreation, sessionIds.recordOrdersCreated]) {
      await test.sessions.setShippingAddress(
        { sessionId: sessionId as never, accountId: OWNER as never, shippingAddress: serviceableShippingAddress },
        contextFor(OWNER),
      );
    }
    const beforeCart = test.cartStreamEventTypes(`checkout.cart-${SOURCE}`);
    test.cart.listAuthorizedCartLines.mockClear();
    test.cart.listCartLines.mockClear();

    const callers = {
      getSession: () => test.sessions.getSession(sessionIds.getSession, OWNER),
      recordCheckoutReservations: () =>
        test.sessions.recordCheckoutReservations(
          { sessionId: sessionIds.recordCheckoutReservations as never, accountId: OWNER as never, reservations: [] },
          contextFor(OWNER),
        ),
      assertReadyForOrderCreation: () =>
        test.sessions.assertReadyForOrderCreation({
          sessionId: sessionIds.assertReadyForOrderCreation as never,
          accountId: OWNER as never,
        }),
      recordOrdersCreated: () =>
        test.sessions.recordOrdersCreated(
          {
            sessionId: sessionIds.recordOrdersCreated as never,
            accountId: OWNER as never,
            orderIds: ["ord_stale_alias"],
            orderedLines: whole("cli_other_account"),
          },
          contextFor(OWNER),
        ),
    };

    for (const [name, call] of Object.entries(callers)) {
      const rejection = await call().then(
        () => null,
        (error: unknown) => error,
      );

      // The foreign source contributes nothing, so revalidation simply agrees
      // with the stored snapshot: a widened read would have gone stale here.
      expect(rejection, name).toBeNull();
    }

    // Every caller re-derived the read through the authorized member, and
    // every one of them did so with no presented key at all.
    expect(test.cart.listAuthorizedCartLines.mock.calls).toEqual(
      Array.from({ length: 4 }, () => [{ accountId: OWNER }]),
    );
    expect(test.cart.listCartLines).not.toHaveBeenCalled();
    expect(authorized.map((line) => line.line_id)).toEqual(["cli_other_account"]);
    expect(authorized.map((line) => line.buyer_account_id)).not.toContain(SOURCE);
    for (const sessionId of Object.values(sessionIds)) {
      expect(JSON.stringify(test.sessionMemory.streams.get(`checkout.session-${sessionId}`))).not.toContain(SOURCE);
    }
    // No side effect reached the foreign cart stream.
    expect(test.cartStreamEventTypes(`checkout.cart-${SOURCE}`)).toEqual(beforeCart);
  });
  it("admits the claimant's own alias-derived source through the same four callers", async () => {
    // The positive control for the case above: same alias row, same absence of
    // a presented key, and the aggregate now names the acting Account -- so the
    // source is admitted rather than excluded.
    const test = harness([{ ...otherAccountLine, buyer_account_id: OWNER }], [SOURCE]);
    await test.claimSourceFor(OWNER);

    const authorized = await test.resolveAuthorizedLines(OWNER);

    expect(authorized.map((line) => line.line_id).sort()).toEqual(["cli_other_account", "cli_source"]);
  });

  it("excludes a foreign claimed source before createFromCart resolves any line", async () => {
    const test = harness();
    await test.claimSourceFor(OWNER);
    // Account B's own readiness, computed with no presented source -- exactly
    // what B's readiness route now returns when it presents the foreign key.
    const readiness = test.readinessFor(OTHER);

    const created = await test.sessions.createFromCart(
      {
        accountId: OTHER as never,
        presentedAnonymousCartId: SOURCE,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: "chk_foreign_excluded" as never,
      },
      context,
    );
    const started = test.sessionMemory.allEvents.find((event) => event.eventType === "checkout.session.started");
    const payload = started?.payload as { lines: readonly { cartLineId: string }[] };

    // B's own cart is the only source. No line, snapshot binding, or stored
    // provenance came from the owner's claimed stream.
    expect(payload.lines.map((line) => line.cartLineId)).toEqual(["cli_other_account"]);
    expect(started?.payload).toMatchObject({ presentedAnonymousCartId: null });
    expect(JSON.stringify(started?.payload)).not.toContain(SOURCE);
    expect(JSON.stringify(started?.payload)).not.toContain("cli_source");
    // The owner's cart stream carries only its own claim: no session start
    // wrote anything back to it.
    expect(test.cartStreamEventTypes(`checkout.cart-${SOURCE}`)).toEqual(["checkout.cart.claimed-by-account"]);
    expect(created.sessionId).toBe("chk_foreign_excluded");
  });

  it("sources the claimant Account's union exactly once when it presents its own claimed key", async () => {
    const test = harness([]);
    await test.claimSourceFor(OWNER);
    const readiness = test.readinessFor(OWNER, SOURCE);

    await test.sessions.createFromCart(
      {
        accountId: OWNER as never,
        presentedAnonymousCartId: SOURCE,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: "chk_claimant_union" as never,
      },
      context,
    );
    const started = test.sessionMemory.allEvents.find((event) => event.eventType === "checkout.session.started");
    const payload = started?.payload as { lines: readonly { cartLineId: string }[] };

    // One resolved union read, one contribution of the shared source, and the
    // readiness revision the claimant's own readiness call produced.
    expect(test.cart.listAuthorizedCartLines).toHaveBeenCalledTimes(1);
    expect(test.cart.listAuthorizedCartLines).toHaveBeenCalledWith({
      accountId: OWNER,
      presentedAnonymousCartId: SOURCE,
    });
    expect(payload.lines.map((line) => line.cartLineId)).toEqual(["cli_source"]);
    expect(started?.payload).toMatchObject({ presentedAnonymousCartId: SOURCE });
  });

  it("re-evaluates a stored anonymous source at all four active-session callers after a foreign claim", async () => {
    const test = harness([]);
    const readiness = test.readinessFor(OWNER, SOURCE);
    const sessionId = "chk_revalidated";
    await test.sessions.createFromCart(
      {
        accountId: OWNER as never,
        presentedAnonymousCartId: SOURCE,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: sessionId as never,
      },
      context,
    );
    const streamId = `checkout.session-${sessionId}`;
    const beforeSession = test.streamEventTypes(streamId);
    const beforeCart = test.cartStreamEventTypes(`checkout.cart-${SOURCE}`);

    // The source is accepted at start, then claimed out from under the session
    // by a different Account.
    await test.claimSourceFor(OTHER);
    // Only post-claim reads are under test; the accepted setup read above is
    // not evidence of a missed guard.
    test.cart.listAuthorizedCartLines.mockClear();

    const callers = {
      getSession: () => test.sessions.getSession(sessionId, OWNER),
      recordCheckoutReservations: () =>
        test.sessions.recordCheckoutReservations(
          { sessionId, accountId: OWNER as never, reservations: [] },
          contextFor(OWNER),
        ),
      assertReadyForOrderCreation: () =>
        test.sessions.assertReadyForOrderCreation({ sessionId, accountId: OWNER as never }),
      recordOrdersCreated: () =>
        test.sessions.recordOrdersCreated(
          { sessionId, accountId: OWNER as never, orderIds: ["ord_1"] },
          contextFor(OWNER),
        ),
    };

    for (const [name, call] of Object.entries(callers)) {
      const rejection = await call().then(
        () => null,
        (error: unknown) => error,
      );

      expect(rejection, name).toBeInstanceOf(CheckoutDomainError);
      // The existing stale contract, with no owner marker and no new code.
      expect((rejection as CheckoutDomainError).code, name).toBe("readiness_snapshot_stale");
      expect(String((rejection as Error).message), name).not.toContain(SOURCE);
      expect(String((rejection as Error).message), name).not.toContain(OTHER);
      // Nothing was read from the refused source and nothing was appended.
      expect(test.streamEventTypes(streamId), name).toEqual(beforeSession);
      expect(test.cart.listAuthorizedCartLines, name).not.toHaveBeenCalled();
      expect(test.cart.executeCartAttempt, name).not.toHaveBeenCalled();
    }

    expect(test.cartStreamEventTypes(`checkout.cart-${SOURCE}`)).toEqual([
      ...beforeCart,
      "checkout.cart.claimed-by-account",
    ]);
  });

  it("refuses the same four callers on an indeterminate source without recording a refusal", async () => {
    const test = harness([]);
    const readiness = test.readinessFor(OWNER, SOURCE);
    const sessionId = "chk_indeterminate";
    await test.sessions.createFromCart(
      {
        accountId: OWNER as never,
        presentedAnonymousCartId: SOURCE,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: sessionId as never,
      },
      context,
    );
    const streamId = `checkout.session-${sessionId}`;
    const beforeSession = test.streamEventTypes(streamId);
    const resolveCartSourceAuthority = vi.spyOn(test.cart, "resolveCartSourceAuthority");
    resolveCartSourceAuthority.mockResolvedValue({ status: "indeterminate" });

    for (const call of [
      () => test.sessions.getSession(sessionId, OWNER),
      () =>
        test.sessions.recordCheckoutReservations(
          { sessionId, accountId: OWNER as never, reservations: [] },
          contextFor(OWNER),
        ),
      () => test.sessions.assertReadyForOrderCreation({ sessionId, accountId: OWNER as never }),
      () =>
        test.sessions.recordOrdersCreated(
          { sessionId, accountId: OWNER as never, orderIds: ["ord_1"] },
          contextFor(OWNER),
        ),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: "readiness_snapshot_stale" });
      expect(test.streamEventTypes(streamId)).toEqual(beforeSession);
    }

    // Nothing cached the indeterminate answer: every caller asked again, and a
    // later authoritative read still decides for itself.
    expect(resolveCartSourceAuthority).toHaveBeenCalledTimes(4);
    resolveCartSourceAuthority.mockRestore();
    await expect(test.sessions.getSession(sessionId, OWNER)).resolves.toMatchObject({
      session_id: sessionId,
      buyer_account_id: OWNER,
    });
  });

  it("keeps the claimant control green across the same four callers", async () => {
    const test = harness([]);
    const readiness = test.readinessFor(OWNER, SOURCE);
    const sessionId = "chk_claimant_control";
    await test.sessions.createFromCart(
      {
        accountId: OWNER as never,
        presentedAnonymousCartId: SOURCE,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: sessionId as never,
      },
      context,
    );

    // The source is claimed by the acting Account itself: the identical code
    // path now accepts, so the refusals above turn on the authority fact alone.
    await test.claimSourceFor(OWNER);

    await expect(test.sessions.getSession(sessionId, OWNER)).resolves.toMatchObject({ session_id: sessionId });
    await expect(
      test.sessions.recordCheckoutReservations(
        { sessionId, accountId: OWNER as never, reservations: [] },
        contextFor(OWNER),
      ),
    ).resolves.toMatchObject({ sessionId });
    expect(test.cart.listAuthorizedCartLines).toHaveBeenCalledWith({
      accountId: OWNER,
      presentedAnonymousCartId: SOURCE,
    });
  });

  it("leaves sessions without stored anonymous provenance completely untouched", async () => {
    const test = harness([otherAccountLine]);
    await test.claimSourceFor(OWNER);
    const readiness = test.readinessFor(OTHER);
    const sessionId = "chk_account_only";
    await test.sessions.createFromCart(
      {
        accountId: OTHER as never,
        readinessSnapshotId: readiness.snapshotId,
        readinessSourceRevision: readiness.sourceRevision,
        sessionIdOverride: sessionId as never,
      },
      context,
    );
    const resolveCartSourceAuthority = vi.spyOn(test.cart, "resolveCartSourceAuthority");

    await expect(test.sessions.getSession(sessionId, OTHER)).resolves.toMatchObject({ session_id: sessionId });

    // An Account-only session has no presented key to re-evaluate, so the
    // authority read is never reached and the existing path is unchanged.
    expect(resolveCartSourceAuthority).not.toHaveBeenCalled();
    resolveCartSourceAuthority.mockRestore();
  });
});

describe("checkout session last recorded quote", () => {
  const quote = (revision: string, totalAmount: string): CheckoutFulfillmentPreview => ({
    revision,
    optimizationGoal: "lowest-total",
    readyLineKeys: ["lst_1"],
    unavailableLineKeys: [],
    sellerGroups: [],
    totals: {
      itemSubtotalAmount: "25.00",
      shippingAmount: "4.00",
      salesTaxAmount: "0.00",
      totalAmount,
      packageCount: 1,
    },
    unavailableLines: [],
    materialChangeReasons: [],
  });
  const q1 = quote("rev_q1", "29.00");
  const recordedSessionId = "chk_recorded_quote";
  // A stream as current code writes it: start with Q1, address set, cancel. No
  // payload carries a retained-quote field; the value is derived on load.
  const recordedStream = [
    {
      type: "checkout.session.started",
      data: {
        sessionId: recordedSessionId as never,
        buyerAccountId: "acc_buyer" as never,
        sourceType: "buy-now",
        optimizationGoal: "lowest-total",
        fulfillmentPreviewRevision: "rev_q1",
        fulfillmentPreviewSnapshot: q1,
        cartReadinessSnapshot: null,
        presentedAnonymousCartId: null,
        splitGroupHandoff: null,
        shippingOption: "standard",
        lines: [
          {
            listingId: "lst_1",
            cartLineId: null,
            catalogItemId: "cat_1",
            productId: "cat_1::",
            itemTitle: "Charizard",
            itemSubtitle: null,
            selectedOptions: [],
            productSummary: null,
            quantity: 1,
            fulfillmentMode: "locked-listing",
            lockedListingId: "lst_1",
            sellerPreferenceId: null,
            availabilityState: "available",
          },
        ],
        handoffExpiresAt: "2026-10-16T06:00:00.000Z",
        createdAt: "2026-10-16T00:00:00.000Z",
      },
    },
    {
      type: "checkout.session.shipping-address-set",
      data: {
        sessionId: recordedSessionId as never,
        shippingAddress: serviceableShippingAddress,
        selectedAt: "2026-10-16T00:01:00.000Z",
      },
    },
    {
      type: "checkout.session.cancelled",
      data: {
        sessionId: recordedSessionId as never,
        cancelledAt: "2026-10-16T00:02:00.000Z",
        releasedReservationIds: [],
      },
    },
  ] satisfies CheckoutSessionEvent[];

  async function runtimeWithRecordedStream() {
    const { eventStore } = createInMemoryEventStore();
    await eventStore.appendToStream({
      streamId: `checkout.session-${recordedSessionId}`,
      expectedVersion: "no_stream",
      context,
      events: recordedStream.map((event) => ({ eventType: event.type, payload: event.data as never })),
    });
    const db = { query: vi.fn(async () => ({ rows: [] })) };
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db,
      cart: createCartServices() as never,
    });
    return { db, services };
  }

  it("reads the retained quote from existing streams", async () => {
    const { db, services } = await runtimeWithRecordedStream();
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-10-16T00:03:00.000Z"));
      await expect(services.getLastRecordedQuote(recordedSessionId, "acc_buyer")).resolves.toEqual(q1);
      vi.setSystemTime(new Date("2026-10-16T06:00:01.000Z"));
      await expect(services.getLastRecordedQuote(recordedSessionId, "acc_buyer")).resolves.toEqual(q1);
      vi.setSystemTime(new Date("2026-10-17T06:00:01.000Z"));
      await expect(services.getLastRecordedQuote(recordedSessionId, "acc_buyer")).resolves.toEqual(q1);
    } finally {
      vi.useRealTimers();
    }
    // Aggregate-derived: no read-model row or column is consulted.
    expect(db.query).not.toHaveBeenCalled();
  });

  it("returns null for another buyer's or an unknown session, matching getSession", async () => {
    const { services } = await runtimeWithRecordedStream();
    for (const [sessionId, accountId] of [
      [recordedSessionId, "acc_other"],
      ["chk_unknown", "acc_buyer"],
    ] as const) {
      await expect(services.getLastRecordedQuote(sessionId, accountId)).resolves.toBeNull();
      await expect(services.getSession(sessionId, accountId)).resolves.toBeNull();
    }
  });

  it("retains the quote recorded by each session writer and returns null when never quoted", async () => {
    const { eventStore } = createInMemoryEventStore();
    const services = createCheckoutSessionRuntime({
      eventStore,
      checkpointStore: createCheckpointStore(),
      db: {
        query: vi.fn(async (sql: string) => ({
          rows: sql.includes("checkout_catalog_items")
            ? [{ catalog_item_id: "cat_1", title: "Charizard", status: "active", product_schema: null }]
            : [],
        })),
      },
      cart: createCartServices() as never,
    });
    const accountId = "acc_buyer" as never;
    const item = {
      accountId,
      catalogItemId: "cat_1",
      productId: "cat_1::",
      selectedOptions: [],
      quantity: 1,
    };
    const buyNow = {
      ...item,
      listingId: "lst_1",
      fulfillmentPreviewRevision: "rev_q1",
      fulfillmentPreviewSnapshot: q1,
    };

    const cancelled = await services.createBuyNow(buyNow, context);
    await services.setShippingAddress(
      { sessionId: cancelled.sessionId, accountId, shippingAddress: serviceableShippingAddress },
      context,
    );
    await services.cancelSession({ sessionId: cancelled.sessionId, accountId }, context);
    await expect(services.getLastRecordedQuote(cancelled.sessionId, accountId)).resolves.toEqual(q1);

    // prepareBuyNowCheckout records a replacement preview on the session it was handed.
    const q2 = quote("rev_q2", "31.00");
    const replaced = await services.createBuyNow(buyNow, context);
    await services.recordFulfillmentPreview(
      {
        sessionId: replaced.sessionId,
        accountId,
        fulfillmentPreviewRevision: "rev_q2",
        fulfillmentPreviewSnapshot: q2,
      },
      context,
    );
    await expect(services.getLastRecordedQuote(replaced.sessionId, accountId)).resolves.toEqual(q2);

    const readiness = createCartReadinessSnapshot([readyCartLine]);
    const cart = await services.createFromCart(
      { accountId, readinessSnapshotId: readiness.snapshotId, readinessSourceRevision: readiness.sourceRevision },
      context,
    );
    await expect(services.getLastRecordedQuote(cart.sessionId, accountId)).resolves.toBeNull();
    const q3 = quote("rev_q3", "33.00");
    await services.recordFulfillmentPreview(
      { sessionId: cart.sessionId, accountId, fulfillmentPreviewRevision: "rev_q3", fulfillmentPreviewSnapshot: q3 },
      context,
    );
    await expect(services.getLastRecordedQuote(cart.sessionId, accountId)).resolves.toEqual(q3);

    const offer = await services.createOfferIntent(
      { ...item, offerPriceAmount: "20.00", offerPriceCurrencyCode: "USD" },
      context,
    );
    await expect(services.getLastRecordedQuote(offer.sessionId, accountId)).resolves.toBeNull();
  });

  describe("a session whose orders wait for payment", () => {
    const orderedSessionId = "chk_ordered_quote";
    // Started with Q1 and address set, as recorded above, then confirm's orders bound to Q1's revision.
    const ordersCreated = {
      type: "checkout.session.orders-created",
      data: {
        sessionId: orderedSessionId as never,
        orderIds: ["ord_1"] as never,
        orderWriteCommitPositions: [],
        fulfillmentPreviewRevision: "rev_q1",
        acknowledgedMaterialChanges: true,
        recordedAt: "2026-10-16T00:01:30.000Z",
      },
    } satisfies CheckoutSessionEvent;

    async function runtimeWithProjectedOrders(
      projected: Partial<CheckoutSessionRow>,
      orderedStream: readonly CheckoutSessionEvent[] = [...recordedStream.slice(0, 2), ordersCreated],
    ) {
      const { eventStore } = createInMemoryEventStore();
      await eventStore.appendToStream({
        streamId: `checkout.session-${orderedSessionId}`,
        expectedVersion: "no_stream",
        context,
        events: orderedStream.map((event) => ({
          eventType: event.type,
          payload: { ...event.data, sessionId: orderedSessionId } as never,
        })),
      });
      const readStream = vi.spyOn(eventStore, "readStream");
      const db = {
        query: vi.fn(async (sql: string) => ({
          rows: sql.includes("checkout_session_pages")
            ? [
                createSessionPageRow(null, {
                  session_id: orderedSessionId,
                  source_type: "buy-now",
                  fulfillment_preview_revision: "rev_q1",
                  shipping_address_id: serviceableShippingAddress.shippingAddressId,
                  shipping_address: serviceableShippingAddress,
                  order_ids: ["ord_1"],
                  ...projected,
                }),
              ]
            : [],
        })),
      };
      const services = createCheckoutSessionRuntime({
        eventStore,
        checkpointStore: createCheckpointStore(),
        db,
        cart: createCartServices() as never,
      });
      const sessionStreamReads = () =>
        readStream.mock.calls.filter(([input]) => input.streamId === `checkout.session-${orderedSessionId}`).length;
      return { services, sessionStreamReads };
    }

    it("carries the quote its aggregate recorded, at the cost of one stream read", async () => {
      const { services, sessionStreamReads } = await runtimeWithProjectedOrders({});

      await expect(services.getSession(orderedSessionId, "acc_buyer")).resolves.toMatchObject({
        order_ids: ["ord_1"],
        payment_id: null,
        fulfillment_preview_revision: "rev_q1",
        last_recorded_quote: q1,
        order_acknowledged_material_changes: true,
      });
      expect(sessionStreamReads()).toBe(1);
    });

    // chase-sets/chase-sets#11151: the read is one aggregate load; a long history spans more stream pages.
    it("carries the acknowledgement and quote across a history longer than one stream page", async () => {
      const { services, sessionStreamReads } = await runtimeWithProjectedOrders({}, [
        ...recordedStream.slice(0, 2),
        ...Array.from({ length: 500 }, () => recordedStream[1]!),
        { ...ordersCreated, data: { ...ordersCreated.data, acknowledgedMaterialChanges: false } },
      ]);

      await expect(services.getSession(orderedSessionId, "acc_buyer")).resolves.toMatchObject({
        last_recorded_quote: q1,
        order_acknowledged_material_changes: false,
      });
      expect(sessionStreamReads()).toBe(2);
    });

    it("carries no quote and reads no stream once its payment has started", async () => {
      const { services, sessionStreamReads } = await runtimeWithProjectedOrders({ payment_id: "pay_1" });

      const session = await services.getSession(orderedSessionId, "acc_buyer");

      expect(session).toMatchObject({ payment_id: "pay_1" });
      expect(session).not.toHaveProperty("last_recorded_quote");
      expect(sessionStreamReads()).toBe(0);
    });
  });
});
