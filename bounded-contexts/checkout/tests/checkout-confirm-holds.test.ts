import { Hono } from "hono";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CheckoutApiEnv } from "../api";
import { createAccountCheckoutSessionRoutes } from "../features/sessions/api/route";
import { createCheckoutSessionRuntime } from "../features/sessions/api/runtime";
import type { CheckoutFulfillmentPreview } from "../features/sessions/domain/fulfillment-preview";

const owners = vi.hoisted(() => ({ inventory: vi.fn(), ordering: vi.fn(), payments: vi.fn() }));

vi.mock("@chase-sets/auth/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/auth/server")>()),
  createInternalAuthRequestApiClient: () => ({
    getGuestCheckoutContact: async () => ({ contactEmail: "guest@example.com", contactName: "Guest Buyer" }),
  }),
}));
vi.mock("@chase-sets/inventory/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/inventory/server")>()),
  createInventoryRequestApiClient: (_request: Request, options: { mutationAttemptId: string }) =>
    owners.inventory(options.mutationAttemptId),
}));
vi.mock("@chase-sets/ordering/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/ordering/server")>()),
  createOrderingRequestApiClient: () => owners.ordering(),
}));
vi.mock("@chase-sets/payments/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@chase-sets/payments/server")>()),
  createPaymentsRequestApiClient: () => owners.payments(),
}));

const buyer = "acc_buyer";
const context = {
  tenantId: "tnt_identity" as never,
  audit: { performedByUserId: "usr_buyer" as never, forAccountId: buyer as never },
};
const shippingAddress = {
  name: "Jane Smith",
  line1: "100 Market Street",
  line2: null,
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
};

type Hold = {
  holdId: string;
  lineKey: string;
  sellerAccountId: string;
  inventoryItemId: string;
  quantity: number;
  expiresAt: string;
  extensionCount: number;
  status: "active" | "released" | "converted";
};

/**
 * One seller's item behind the real confirm route and the real Checkout Session. Inventory, Ordering and
 * Payments are stand-ins that keep the rules confirm relies on: Inventory answers a repeated attempt with
 * its first result, and Ordering counts only the holds Checkout has on record as available to it.
 */
async function buyNow(input: Readonly<{ stock: number; quantity?: number; guest?: boolean }>) {
  const quantity = input.quantity ?? 1;
  const shop = {
    stock: input.stock,
    revision: "preview_1",
    previews: 0,
    loseOrderAnswer: false,
    loseHoldAnswer: false,
    receiptsDown: false,
    /** Holds Ordering has not heard of yet. */
    unheard: new Set<string>(),
  };
  const holds = new Map<string, Hold>();
  const orders: { orderIds: string[]; holdIds: string[] }[] = [];

  const current = (hold: Hold) => hold.status === "active" && Date.parse(hold.expiresAt) > Date.now();
  const heldUnits = () => [...holds.values()].filter(current).reduce((sum, hold) => sum + hold.quantity, 0);
  const preview = (recorded: readonly string[] = []): CheckoutFulfillmentPreview => {
    const others = [...holds.values()].filter(
      (hold) => current(hold) && !recorded.includes(hold.holdId) && !shop.unheard.has(hold.holdId),
    );
    const ready = shop.stock - others.reduce((sum, hold) => sum + hold.quantity, 0) >= quantity;
    const line = {
      lineKey: "lst_1:0",
      listingId: "lst_1",
      sellerAccountId: "acc_seller",
      inventoryItemId: "inv_1",
      catalogItemId: "cat_1",
      productId: "cat_1::",
      itemTitle: "Charizard",
      productSummary: null,
      quantity,
    };
    return {
      revision: ready ? shop.revision : `${shop.revision}:unavailable`,
      optimizationGoal: "lowest-total",
      readyLineKeys: ready ? [line.lineKey] : [],
      unavailableLineKeys: ready ? [] : [line.lineKey],
      sellerGroups: ready ? [{ sellerAccountId: "acc_seller", lines: [line] }] : [],
      totals: {
        itemSubtotalAmount: "25.00",
        shippingAmount: "4.00",
        salesTaxAmount: "0.00",
        totalAmount: "29.00",
        packageCount: 1,
      },
      unavailableLines: [],
      materialChangeReasons: [],
    } as unknown as CheckoutFulfillmentPreview;
  };

  owners.inventory.mockImplementation((attemptId: string) => ({
    createCheckoutReservation: async (line: Hold) => {
      const receipt = holds.get(attemptId);
      if (receipt) return { ...receipt };
      if (shop.stock - heldUnits() < line.quantity) {
        throw Object.assign(new Error("None left."), {
          status: 409,
          body: { error: { code: "checkout_reservation_unavailable", message: "None left." } },
        });
      }
      const hold: Hold = {
        holdId: `hld_${holds.size + 1}`,
        lineKey: line.lineKey,
        sellerAccountId: line.sellerAccountId,
        inventoryItemId: line.inventoryItemId,
        quantity: line.quantity,
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        extensionCount: 0,
        status: "active",
      };
      holds.set(attemptId, hold);
      if (shop.loseHoldAnswer) {
        shop.loseHoldAnswer = false;
        throw Object.assign(new Error("The answer was lost."), { status: 503, body: {} });
      }
      return { ...hold };
    },
    releaseCheckoutReservation: async (holdId: string) => {
      const hold = [...holds.values()].find((entry) => entry.holdId === holdId)!;
      hold.status = "released";
      return { ...hold };
    },
    getMutationAttempt: async (id: string) => {
      if (shop.receiptsDown) throw Object.assign(new Error("Inventory is down."), { status: 503, body: {} });
      const hold = holds.get(id);
      return hold ? { family: "hold-create", result: { ...hold } } : null;
    },
  }));
  owners.ordering.mockImplementation(() => ({
    previewCheckoutFulfillment: async () => {
      shop.previews += 1;
      const session = await services.getSession(sessionId, buyer);
      return preview(session?.checkout_reservations.map((hold) => hold.holdId));
    },
    findCheckoutOrders: async () => ({ orderIds: orders[0]?.orderIds ?? [] }),
    createCheckoutOrders: async (body: { checkoutReservations: { holdId: string }[] }) => {
      const holdIds = body.checkoutReservations.map((hold) => hold.holdId);
      for (const hold of holds.values()) if (holdIds.includes(hold.holdId)) hold.status = "converted";
      shop.stock -= quantity;
      orders.push({ orderIds: ["ord_1"], holdIds });
      if (shop.loseOrderAnswer) {
        shop.loseOrderAnswer = false;
        throw Object.assign(new Error("The answer was lost."), { status: 503, body: {} });
      }
      return { orderIds: ["ord_1"] };
    },
  }));
  // Payments charges once: a paid order is refused, and it names the payment of a checkout when asked.
  const charges: string[] = [];
  owners.payments.mockImplementation(() => ({
    getCheckoutStatus: async () => ({}),
    getCheckoutPaymentStart: async () =>
      charges[0] ? { state: "recorded", paymentId: charges[0] } : { state: "not-started" },
    createAccountPayment: async () => {
      if (charges.length > 0) {
        const message = "Order ord_1 is not eligible for payment in status ready-for-fulfillment.";
        throw Object.assign(new Error(message), {
          status: 400,
          body: { error: { code: "validation_failed", message } },
        });
      }
      charges.push("pay_1");
      return { payment_id: "pay_1" };
    },
  }));

  const { eventStore } = createInMemoryEventStore();
  const services = createCheckoutSessionRuntime({
    eventStore,
    checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => {} },
    db: {
      query: vi.fn(async (sql: string) => ({
        rows: sql.includes("checkout_catalog_items")
          ? [{ catalog_item_id: "cat_1", title: "Charizard", status: "active", product_schema: null }]
          : [],
      })) as never,
    },
    cart: {} as never,
  });
  const { sessionId } = await services.createBuyNow(
    {
      accountId: buyer as never,
      listingId: "lst_1",
      catalogItemId: "cat_1",
      productId: "cat_1::",
      selectedOptions: [],
      quantity,
      fulfillmentPreviewRevision: shop.revision,
      fulfillmentPreviewSnapshot: preview(),
    },
    context,
  );

  const app = new Hono<CheckoutApiEnv>();
  app.onError(errorHandler);
  app.use("*", async (c, next) => {
    c.set("actor", {
      sessionId: "ses_1",
      tenantId: context.tenantId,
      userId: context.audit.performedByUserId,
      accountId: buyer,
      membershipId: "mbr_1",
      roleKey: input.guest ? "guest-buyer" : "owner",
      permissions: input.guest ? ["guest-checkout.manage"] : ["orders.view", "orders.manage"],
    } as never);
    c.set("context", context as never);
    await next();
  });
  app.route("/account", createAccountCheckoutSessionRoutes(services));

  return {
    shop,
    holds,
    orders,
    charges,
    services,
    paymentStarts: async () =>
      (await eventStore.readStream({ streamId: `checkout.session-${sessionId}` })).filter(
        (event) => event.eventType === "checkout.session.payment-started",
      ),
    session: () => services.getSession(sessionId, buyer),
    confirm: async (fulfillmentPreviewRevision = "preview_1") => {
      const response = await app.fetch(
        new Request(`http://checkout.test/account/checkout-sessions/${sessionId}/confirm`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            shippingAddress,
            marketplaceCheckoutFeeQuoteFingerprint: "quote_1",
            paymentMethodCategory: "card",
            fulfillmentPreviewRevision,
          }),
        }),
      );
      return { status: response.status, body: await response.json() };
    },
  };
}

describe("a confirmed checkout holds its stock (#13851)", () => {
  beforeEach(() => {
    vi.useRealTimers();
    for (const owner of Object.values(owners)) owner.mockReset();
  });

  it("holds the stock after saving the address and orders from that hold", async () => {
    const checkout = await buyNow({ stock: 3, quantity: 2 });

    const confirmed = await checkout.confirm();

    expect(confirmed).toMatchObject({ status: 200, body: { order_ids: ["ord_1"], payment_id: "pay_1" } });
    expect([...checkout.holds.values()]).toMatchObject([
      { holdId: "hld_1", lineKey: "lst_1:0", inventoryItemId: "inv_1", quantity: 2 },
    ]);
    expect(checkout.orders).toEqual([{ orderIds: ["ord_1"], holdIds: ["hld_1"] }]);
    expect((await checkout.session())?.checkout_reservations).toMatchObject([
      { holdId: "hld_1", quantity: 2, status: "converted" },
    ]);
  });

  it("tells the buyer before an order exists when someone else holds the last copy", async () => {
    const checkout = await buyNow({ stock: 1 });
    checkout.holds.set("another checkout's attempt", {
      holdId: "hld_other",
      lineKey: "lst_1:0",
      sellerAccountId: "acc_seller",
      inventoryItemId: "inv_1",
      quantity: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      extensionCount: 0,
      status: "active",
    });
    checkout.shop.unheard.add("hld_other");

    const refused = await checkout.confirm();

    expect(refused).toMatchObject({
      status: 409,
      body: { error: { code: "checkout_reservation_unavailable" }, unavailableLines: [{ lineKey: "lst_1:0" }] },
    });
    expect(checkout.orders).toEqual([]);
  });

  it("holds nothing when what the buyer reviewed has changed", async () => {
    const checkout = await buyNow({ stock: 1 });
    checkout.shop.revision = "preview_2";

    const refused = await checkout.confirm("preview_1");

    expect(refused).toMatchObject({ status: 409, body: { error: { code: "fulfillment_preview_stale" } } });
    expect(checkout.holds.size).toBe(0);
    expect(checkout.orders).toEqual([]);
    // The buyer reviews the new preview, which is on record, and confirms that one.
    expect(await checkout.confirm("preview_2")).toMatchObject({ status: 200, body: { order_ids: ["ord_1"] } });
  });

  it("returns the first orders when their answer was lost, although they took the last copy", async () => {
    const checkout = await buyNow({ stock: 1 });
    checkout.shop.loseOrderAnswer = true;

    expect((await checkout.confirm()).status).not.toBe(200);
    expect(checkout.shop.stock).toBe(0);
    const previews = checkout.shop.previews;

    expect(await checkout.confirm()).toMatchObject({
      status: 200,
      body: { order_ids: ["ord_1"], payment_id: "pay_1" },
    });
    expect(checkout.orders).toHaveLength(1);
    expect(checkout.holds.size).toBe(1);
    expect(checkout.shop.previews).toBe(previews);
  });

  it("places a new hold when the buyer comes back after the first one lapsed", async () => {
    const checkout = await buyNow({ stock: 1 });
    await leaveAHoldWithoutAnOrder(checkout);
    vi.useFakeTimers({ now: Date.now() + 16 * 60_000, toFake: ["Date"] });

    expect(await checkout.confirm()).toMatchObject({ status: 200, body: { order_ids: ["ord_1"] } });
    expect(checkout.orders).toEqual([{ orderIds: ["ord_1"], holdIds: ["hld_2"] }]);
  });

  it("finds its own hold on the last copy when the hold's answer was lost", async () => {
    const checkout = await buyNow({ stock: 1 });
    checkout.shop.loseHoldAnswer = true;
    checkout.shop.receiptsDown = true;
    expect((await checkout.confirm()).status).not.toBe(200);
    expect(checkout.holds.size).toBe(1);
    expect((await checkout.session())?.checkout_reservations).toEqual([]);

    // While Inventory is still down nothing is decided, so the quote that leads to the hold stays on record.
    expect((await checkout.confirm()).body).not.toMatchObject({ error: { code: "fulfillment_preview_stale" } });
    checkout.shop.receiptsDown = false;

    expect(await checkout.confirm()).toMatchObject({ status: 200, body: { order_ids: ["ord_1"] } });
    expect(checkout.orders).toEqual([{ orderIds: ["ord_1"], holdIds: ["hld_1"] }]);
    expect(checkout.holds.size).toBe(1);
  });

  it("does not take another buyer's hold for its own", async () => {
    const checkout = await buyNow({ stock: 1 });
    checkout.holds.set("another checkout's attempt", {
      holdId: "hld_other",
      lineKey: "lst_1:0",
      sellerAccountId: "acc_seller",
      inventoryItemId: "inv_1",
      quantity: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      extensionCount: 0,
      status: "active",
    });

    expect(await checkout.confirm()).toMatchObject({
      status: 409,
      body: { error: { code: "fulfillment_preview_stale" } },
    });
    expect((await checkout.session())?.checkout_reservations).toEqual([]);
    expect(checkout.orders).toEqual([]);
  });
});

describe.each([
  ["a signed-in buyer", false],
  ["a guest", true],
])("a charged checkout that did not note its payment, for %s", (_label, guest) => {
  beforeEach(() => {
    for (const owner of Object.values(owners)) owner.mockReset();
  });

  async function chargedWithoutNote() {
    const checkout = await buyNow({ stock: 1, guest });
    vi.spyOn(checkout.services, "recordPaymentStarted").mockRejectedValueOnce(new Error("The database is away."));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await checkout.confirm()).status).toBe(500);
    log.mockRestore();
    expect(checkout.charges).toEqual(["pay_1"]);
    expect(await checkout.paymentStarts()).toEqual([]);
    return checkout;
  }

  it("answers the next confirm as a success and notes the payment once", async () => {
    const checkout = await chargedWithoutNote();

    for (let press = 0; press < 3; press += 1) {
      expect(await checkout.confirm()).toMatchObject({
        status: 200,
        body: { status: "confirmed", payment_id: "pay_1", order_ids: ["ord_1"] },
      });
    }

    expect(checkout.charges).toEqual(["pay_1"]);
    expect(checkout.orders).toHaveLength(1);
    expect(await checkout.paymentStarts()).toHaveLength(1);
  });

  it("answers two confirms at once as a success and notes the payment once", async () => {
    const checkout = await chargedWithoutNote();

    for (const answer of await Promise.all([checkout.confirm(), checkout.confirm()])) {
      expect(answer).toMatchObject({ status: 200, body: { status: "confirmed", payment_id: "pay_1" } });
    }

    expect(checkout.charges).toEqual(["pay_1"]);
    expect(await checkout.paymentStarts()).toHaveLength(1);
  });

  it("starts the payment when Payments has none for the checkout", async () => {
    const checkout = await buyNow({ stock: 1, guest });
    const payments = owners.payments.getMockImplementation()!;
    owners.payments.mockImplementation(() => ({
      ...payments(),
      createAccountPayment: async () => {
        throw Object.assign(new Error("Choose another card."), {
          status: 400,
          body: { error: { code: "payment_declined", message: "Choose another card." } },
        });
      },
    }));
    expect(await checkout.confirm()).toMatchObject({ status: 400, body: { error: { code: "payment_declined" } } });

    owners.payments.mockImplementation(payments);
    expect(await checkout.confirm()).toMatchObject({ status: 200, body: { payment_id: "pay_1" } });
    expect(checkout.charges).toEqual(["pay_1"]);
  });
});

/** Ordering is down for one confirm, which leaves a hold and no order. */
async function leaveAHoldWithoutAnOrder(checkout: Awaited<ReturnType<typeof buyNow>>) {
  const ordering = owners.ordering.getMockImplementation()!;
  owners.ordering.mockImplementation(() => ({
    ...ordering(),
    createCheckoutOrders: async () => {
      throw Object.assign(new Error("Ordering is down."), { status: 503, body: {} });
    },
  }));
  expect((await checkout.confirm()).status).not.toBe(200);
  expect(checkout.holds.size).toBe(1);
  owners.ordering.mockImplementation(ordering);
}
