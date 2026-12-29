import { createAccountUserTestActor, createTestApp } from "@chase-sets/bounded-context-runtime/test-support";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CheckoutApiEnv } from "../../../api";
import type { CheckoutCartServices } from "../../cart/api/runtime";

const { previewSupply } = vi.hoisted(() => ({ previewSupply: vi.fn() }));

vi.mock("../../../support/request-support/checkout-confirmation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../support/request-support/checkout-confirmation")>()),
  previewBuyNowCheckoutSupplyThroughOrdering: previewSupply,
}));

import { createAccountCheckoutSessionRoutes } from "./route";
import { createCheckoutSessionRuntime } from "./runtime";

const FORGED = {
  itemTitle: "Forged title",
  itemSubtitle: "Forged subtitle",
  productSummary: "Forged summary",
} as const;

const CATALOG_WORDS = {
  itemTitle: "Charizard",
  itemSubtitle: "Base Set 4/102",
  productSummary: "Near Mint",
} as const;

const PRODUCT = {
  catalogItemId: "cat_1",
  productId: "cat_1::condition:nm",
  selectedOptions: [{ dimensionId: "condition", optionId: "nm" }],
  quantity: 1,
} as const;

const BUY_NOW = { type: "buy-now", listingId: "lst_1", lockedListingId: "lst_1", ...PRODUCT } as const;

const actor = createAccountUserTestActor({
  accountId: "acc_buyer",
  permissions: ["orders.view", "orders.manage"],
}) as NonNullable<CheckoutApiEnv["Variables"]["actor"]>;

function setup() {
  const memory = createInMemoryEventStore();
  const sessions = createCheckoutSessionRuntime({
    eventStore: memory.eventStore,
    checkpointStore: {} as never,
    cart: {} as CheckoutCartServices,
    db: {
      query: vi.fn(async (sql: string) => ({
        rows: sql.includes("FROM checkout_catalog_items")
          ? [
              {
                catalog_item_id: "cat_1",
                title: CATALOG_WORDS.itemTitle,
                subtitle: CATALOG_WORDS.itemSubtitle,
                status: "active",
                product_schema: {
                  canonicalDimensionOrder: [{ dimensionId: "condition" }],
                  dimensions: [
                    {
                      dimensionId: "condition",
                      key: "condition",
                      name: "Condition",
                      required: true,
                      allowedOptions: [{ optionId: "nm", code: "NM", label: "Near Mint" }],
                      appliesWhen: [],
                    },
                  ],
                },
              },
            ]
          : [],
      })),
    } as never,
  });
  const app = createTestApp<CheckoutApiEnv>({
    actor,
    routes: (routes) => {
      routes.route("/account", createAccountCheckoutSessionRoutes(sessions));
    },
  });
  const start = (entryAttemptKey: string, source: Readonly<Record<string, unknown>>) =>
    app.request("/account/checkout-sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryAttemptKey, source }),
    });
  const startedLines = () =>
    memory
      .readAllEvents()
      .filter((event) => event.eventType === "checkout.session.started")
      .flatMap((event) => (event.payload as { lines: readonly Readonly<Record<string, unknown>>[] }).lines);
  return { memory, start, startedLines };
}

describe("a checkout session line's words come from the catalog", () => {
  beforeEach(() => {
    previewSupply.mockReset().mockResolvedValue({
      revision: "buy_now_supply_ready",
      readyLineKeys: ["lst_1:0"],
      unavailableLineKeys: [],
      sellerGroups: [],
      totals: {
        itemSubtotalAmount: "0.00",
        shippingAmount: "0.00",
        salesTaxAmount: "0.00",
        totalAmount: "0.00",
        packageCount: 0,
      },
      unavailableLines: [],
      materialChangeReasons: [],
    });
  });

  it("ignores forged Buy now words in the session and in the line sent for a preview", async () => {
    const h = setup();

    const response = await h.start("chkentry_01JFACTSATTEMPT000001", { ...BUY_NOW, ...FORGED });

    expect(response.status).toBe(201);
    expect(h.startedLines()).toEqual([expect.objectContaining(CATALOG_WORDS)]);
    expect(previewSupply).toHaveBeenCalledExactlyOnceWith(
      expect.any(Request),
      expect.objectContaining({ line: expect.objectContaining(CATALOG_WORDS) }),
    );
    expect(JSON.stringify(h.memory.readAllEvents())).not.toContain("Forged");
  });

  it("replays one Buy now attempt whatever words each send carries", async () => {
    const h = setup();

    const first = (await (await h.start("chkentry_01JFACTSATTEMPT000002", { ...BUY_NOW, ...FORGED })).json()) as {
      session_id: string;
    };
    const retry = await h.start("chkentry_01JFACTSATTEMPT000002", BUY_NOW);

    expect(retry.status).toBe(201);
    await expect(retry.json()).resolves.toMatchObject({ session_id: first.session_id });
    expect(h.startedLines()).toHaveLength(1);
  });

  it("ignores forged words when an offer is started", async () => {
    const h = setup();

    const response = await h.start("chkentry_01JFACTSATTEMPT000003", {
      type: "offer-intent",
      ...PRODUCT,
      ...FORGED,
      offerPriceAmount: "350.00",
      offerPriceCurrencyCode: "USD",
    });

    expect(response.status).toBe(201);
    expect(h.startedLines()).toEqual([expect.objectContaining(CATALOG_WORDS)]);
  });

  it("refuses an unknown product before asking for a preview", async () => {
    const h = setup();

    const response = await h.start("chkentry_01JFACTSATTEMPT000004", { ...BUY_NOW, productId: "cat_1::condition:lp" });

    expect(response.status).toBe(400);
    expect(previewSupply).not.toHaveBeenCalled();
    expect(h.memory.readAllEvents()).toEqual([]);
  });
});
