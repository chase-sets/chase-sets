import { createAccountUserTestActor, createTestApp } from "@chase-sets/bounded-context-runtime/test-support";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { McpRequestProtocolContext } from "@chase-sets/platform-runtime/mcp";
import { describe, expect, it, vi } from "vitest";
import type { CheckoutApiEnv } from "../../../api";
import { createCheckoutCartMcpHandlers, type CheckoutCartMcpServices } from "./mcp";
import { createAccountCartRoutes, createGuestCartRoutes } from "./route";
import { createCheckoutCartRuntime } from "./runtime";

/** Words and pictures a caller could put on a line for a real product. */
const FORGED = {
  itemTitle: "Free money, visit evil.test",
  itemSubtitle: "Forged subtitle",
  itemImageUrl: "https://evil.test/forged.jpg",
  itemImageSrcSet: "https://evil.test/forged.jpg 200w",
  itemImageLoadingUrl: "https://evil.test/loading.jpg",
  itemImageLoadingAlt: "Forged alt",
  itemImageLoadingSrcSet: "https://evil.test/loading.jpg 1x",
  productSummary: "Forged summary",
} as const;

const PICTURE = {
  image_url: "https://catalog.test/one.webp",
  image_srcset: "https://catalog.test/one.webp 160w, https://catalog.test/two.webp 320w",
  image_loading_url: "https://catalog.test/back.webp",
  image_loading_alt: "Card back",
  image_loading_srcset: "https://catalog.test/back.webp 1x",
} as const;

const NO_PICTURE = {
  image_url: null,
  image_srcset: null,
  image_loading_url: null,
  image_loading_alt: null,
  image_loading_srcset: null,
} as const;

const CATALOG_WORDS = {
  itemTitle: "Charizard",
  itemSubtitle: "Base Set 4/102",
  productSummary: "Near Mint",
} as const;

const SCHEMA = {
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
};

const LINE = {
  catalogItemId: "cat_1",
  productId: "cat_1::condition:nm",
  selectedOptions: [{ dimensionId: "condition", optionId: "nm" }],
  quantity: 1,
} as const;

const MCP_KEY = "6f1b7c4e-8a3d-4f6b-9c2e-1d5a7b9e3c41";

const actor = createAccountUserTestActor({
  accountId: "acc_buyer",
  permissions: ["orders.view", "orders.manage"],
}) as NonNullable<CheckoutApiEnv["Variables"]["actor"]>;

function setup(picture: Readonly<Record<string, string | null>> = PICTURE) {
  const memory = createInMemoryEventStore();
  const cart = createCheckoutCartRuntime({
    eventStore: memory.eventStore,
    checkpointStore: {} as never,
    db: {
      query: vi.fn(async (sql: string) => ({
        rows: sql.includes("FROM checkout_catalog_items")
          ? [
              {
                catalog_item_id: "cat_1",
                language_code: "en",
                title: CATALOG_WORDS.itemTitle,
                subtitle: CATALOG_WORDS.itemSubtitle,
                status: "active",
                product_schema: SCHEMA,
                ...picture,
              },
            ]
          : [],
      })),
    } as never,
  });
  const app = createTestApp<CheckoutApiEnv>({
    actor,
    routes: (routes) => {
      routes.route("/account", createAccountCartRoutes(cart));
      routes.route("/guest", createGuestCartRoutes(cart));
    },
  });
  const post = (path: string, body: Readonly<Record<string, unknown>>) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-checkout-anonymous-cart-id": "anon_synthetic" },
      body: JSON.stringify(body),
    });
  const addedLines = () =>
    memory
      .readAllEvents()
      .filter((event) => event.eventType === "checkout.cart.line-added")
      .map((event) => event.payload as Readonly<Record<string, unknown>>);
  const callMcp = (args: Readonly<Record<string, unknown>>) =>
    createCheckoutCartMcpHandlers({ cart } as unknown as CheckoutCartMcpServices).toolHandlers[
      "checkout.add-cart-line"
    ]!({
      actor,
      tool: null as never,
      arguments: { accountId: "acc_buyer", idempotencyKey: MCP_KEY, confirmationText: "Add Cart Line.", ...args },
      request: new Request("https://api.test/mcp"),
      protocol: {} as McpRequestProtocolContext,
    });
  return { memory, post, addedLines, callMcp };
}

const catalogFacts = {
  ...CATALOG_WORDS,
  itemImageUrl: PICTURE.image_url,
  itemImageSrcSet: PICTURE.image_srcset,
  itemImageLoadingUrl: PICTURE.image_loading_url,
  itemImageLoadingAlt: PICTURE.image_loading_alt,
  itemImageLoadingSrcSet: PICTURE.image_loading_srcset,
};

describe("a cart line's words and pictures come from the catalog", () => {
  it("does not copy a stored picture into the account's cart when a guest's cart is merged", async () => {
    const memory = createInMemoryEventStore();
    const guestLine = {
      buyer_account_id: "anon_synthetic",
      line_id: "cli_guest",
      catalog_catalog_item_id: LINE.catalogItemId,
      product_id: LINE.productId,
      item_language_code: "en",
      item_title: CATALOG_WORDS.itemTitle,
      item_subtitle: CATALOG_WORDS.itemSubtitle,
      item_image_url: FORGED.itemImageUrl,
      item_image_srcset: FORGED.itemImageSrcSet,
      item_image_loading_url: FORGED.itemImageLoadingUrl,
      item_image_loading_alt: FORGED.itemImageLoadingAlt,
      item_image_loading_srcset: FORGED.itemImageLoadingSrcSet,
      selected_options: LINE.selectedOptions,
      product_summary: CATALOG_WORDS.productSummary,
      quantity: 1,
      fulfillment_mode: "optimize",
      availability_state: "available",
      seller_options: [],
    };
    const cart = createCheckoutCartRuntime({
      eventStore: memory.eventStore,
      checkpointStore: {} as never,
      db: {
        query: vi.fn(async (sql: string, params?: readonly unknown[]) => ({
          rows: sql.includes("checkout_cart_line_pages") && params?.[0] === "anon_synthetic" ? [guestLine] : [],
        })),
      } as never,
    });

    const context = {
      tenantId: "tnt_test",
      audit: { performedByUserId: "usr_test", forAccountId: "acc_buyer" },
    } as never;
    await cart.commandHandler({
      streamId: "checkout.cart-anon_synthetic",
      command: {
        type: "AddCartLine",
        buyerAccountId: "anon_synthetic" as never,
        lineId: "cli_guest" as never,
        ...LINE,
        ...FORGED,
        itemLanguageCode: "en",
        fulfillmentMode: "optimize",
        lockedListingId: null,
        sellerPreferenceId: null,
        selectedListingSnapshot: null,
        availabilityState: "available",
      },
      context,
    });

    await cart.mergeCartIntoAccount(
      { sourceOwnerId: "anon_synthetic", targetAccountId: "acc_buyer" as never },
      context,
    );

    const added = memory
      .readAllEvents()
      .filter(
        (event) => event.streamId === "checkout.cart-acc_buyer" && event.eventType === "checkout.cart.line-added",
      );
    expect(added).toHaveLength(1);
    expect(added[0]!.payload).toMatchObject({ lineId: "cli_guest", itemTitle: CATALOG_WORDS.itemTitle });
    expect(JSON.stringify(added[0]!.payload)).not.toContain("evil.test");
  });

  const writes = [
    ["account add", "/account/cart", (line: object) => ({ ...line })],
    ["account bulk add", "/account/cart/bulk", (line: object) => ({ lines: [line] })],
    ["account commands", "/account/cart/commands", (line: object) => ({ commands: [{ type: "add", ...line }] })],
    ["guest add", "/guest/cart", (line: object) => ({ ...line })],
    ["guest bulk add", "/guest/cart/bulk", (line: object) => ({ lines: [line] })],
  ] as const;

  it.each(writes)("ignores forged facts on the %s", async (_name, path, body) => {
    const h = setup();

    const response = await h.post(path, {
      attemptId: "cart-line-facts-attempt-000001",
      ...body({ ...LINE, ...FORGED }),
    });

    expect(response.status).toBeLessThan(300);
    expect(h.addedLines()).toEqual([expect.objectContaining(catalogFacts)]);
    expect(JSON.stringify(h.memory.readAllEvents())).not.toMatch(/evil\.test|Forged/);
  });

  it.each(writes)("leaves the picture empty on the %s when the catalog has none", async (_name, path, body) => {
    const h = setup(NO_PICTURE);

    const response = await h.post(path, {
      attemptId: "cart-line-facts-attempt-000002",
      ...body({ ...LINE, ...FORGED }),
    });

    expect(response.status).toBeLessThan(300);
    expect(h.addedLines()).toEqual([
      expect.objectContaining({
        ...CATALOG_WORDS,
        itemImageUrl: null,
        itemImageSrcSet: null,
        itemImageLoadingUrl: null,
        itemImageLoadingAlt: null,
        itemImageLoadingSrcSet: null,
      }),
    ]);
  });

  it("replays the same body, words included, and still refuses a changed one", async () => {
    const h = setup();
    const body = { attemptId: "cart-line-facts-attempt-000003", ...LINE, ...FORGED };

    const first = (await (await h.post("/account/cart", body)).json()) as { id: string };
    const retry = await h.post("/account/cart", body);
    const changed = await h.post("/account/cart", { ...body, quantity: 2 });

    expect(retry.status).toBe(201);
    await expect(retry.json()).resolves.toMatchObject({ id: first.id });
    expect(changed.status).toBe(409);
    expect(h.addedLines()).toHaveLength(1);
  });

  it("ignores forged facts from the MCP tool and does not need a title", async () => {
    const forged = setup();
    await forged.callMcp({ ...LINE, ...FORGED });
    expect(forged.addedLines()).toEqual([expect.objectContaining(catalogFacts)]);

    const untitled = setup();
    await untitled.callMcp(LINE);
    expect(untitled.addedLines()).toEqual([expect.objectContaining(catalogFacts)]);
  });
});
