import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { InventoryApiEnv } from "../../../api";
import { InventoryDomainError } from "../../../support/runtime-support/common";
import type { InventoryProductSchema } from "../integrations/catalog/versioning";
import { createStockIntakeServices, stockIntakeSelections, type StockIntakeServices } from "./stock-intake";
import { createStockIntakeMcpHandlers } from "./stock-intake-mcp";
import { inventoryStockIntakeRoutes } from "./stock-intake-route";

type Dimension = InventoryProductSchema["dimensions"][number];

function dimension(id: string, name: string, options: readonly string[], more: Partial<Dimension> = {}): Dimension {
  return {
    dimensionId: id,
    dimensionName: name,
    required: true,
    appliesWhen: [],
    allowedOptions: options.map((label) => ({
      optionId: `opt_${label}`,
      code: label.toLowerCase().replaceAll(" ", "-"),
      label,
    })),
    ...more,
  };
}

function schema(...dimensions: Dimension[]): InventoryProductSchema {
  return {
    canonicalDimensionOrder: dimensions.map(({ dimensionId, dimensionName }) => ({ dimensionId, dimensionName })),
    dimensions,
  };
}

const when = (optionId: string) => ({ appliesWhen: [{ dimensionId: "form", optionIds: [optionId] }] });
const form = dimension("form", "Form", ["Raw", "Graded"]);
const condition = dimension("condition", "Condition", ["Near Mint", "Damaged"], when("opt_Raw"));
const company = dimension("company", "Grading Company", ["PSA", "BGS"], when("opt_Graded"));
const grade = dimension("grade", "Grade", ["9", "10"], when("opt_Graded"));
const single = schema(form, condition, company, grade);
const nearMint = [
  { dimensionId: "form", optionId: "opt_Raw" },
  { dimensionId: "condition", optionId: "opt_Near Mint" },
];
const psaTen = [
  { dimensionId: "form", optionId: "opt_Graded" },
  { dimensionId: "company", optionId: "opt_PSA" },
  { dimensionId: "grade", optionId: "opt_10" },
];

describe("ways to count a card in", () => {
  it("offers an ungraded card in each condition", () => {
    expect(stockIntakeSelections(single).map(({ option, selectedOptions }) => [option?.code, selectedOptions])).toEqual(
      [
        ["near-mint", nearMint],
        ["damaged", [nearMint[0], { dimensionId: "condition", optionId: "opt_Damaged" }]],
      ],
    );
  });

  it("offers a condition only where it applies, and none that waits on a later choice", () => {
    const only = (dimensionId: string, optionId: string) => ({
      ...condition,
      allowedOptions: condition.allowedOptions.map((option) =>
        option.optionId === "opt_Damaged"
          ? { ...option, appliesWhen: [{ dimensionId, optionIds: [optionId] }] }
          : option,
      ),
    });
    const ways = (...dimensions: Dimension[]) => stockIntakeSelections(schema(...dimensions));
    // The one condition left chooses itself.
    expect(ways(form, only("form", "opt_Graded"))).toEqual([{ option: null, selectedOptions: nearMint }]);
    expect(ways(form, only("form", "opt_Raw")).map(({ option }) => option?.code)).toEqual(["near-mint", "damaged"]);
    expect(ways(form, only("printing", "opt_Normal"), dimension("printing", "Printing", ["Normal"]))).toEqual([]);
  });

  it("has one way, with nothing to choose, for a product without options", () => {
    const only = [{ option: null, selectedOptions: [] }];
    expect(stockIntakeSelections(null)).toEqual(only);
    expect(stockIntakeSelections(schema())).toEqual(only);
  });

  it("offers nothing rather than guessing a second or an optional choice", () => {
    const printing = dimension("printing", "Printing", ["Normal", "Foil"]);
    expect(stockIntakeSelections(schema(form, condition, printing))).toEqual([]);
    expect(stockIntakeSelections(schema(dimension("signed", "Signed", ["Yes"], { required: false })))).toEqual([]);
    expect(stockIntakeSelections(schema(dimension("form", "Form", ["Graded"])))).toEqual([]);
  });
});

function setup(
  held: readonly { product_id: string; item_id: string }[] = [],
  streams: readonly string[] = [],
  prices: Readonly<Record<string, string>> = {},
) {
  const query = vi.fn(async (sql: string, values: readonly unknown[] = []) => {
    if (sql.includes("FROM inventory_catalog_items")) {
      return {
        rows: [
          { catalog_item_id: "cat_single", status: "active", product_schema: single },
          { catalog_item_id: "cat_box", status: "active", product_schema: null },
          { catalog_item_id: "cat_draft", status: "draft", product_schema: null },
        ].filter((row) => (values[0] as string[]).includes(row.catalog_item_id)),
      };
    }
    if (sql.includes("FROM inventory_storage_locations")) {
      const known = { storage_location_id: values[0], is_archived: values[0] === "loc_closed" };
      return { rows: values[0] === "loc_missing" ? [] : [known] };
    }
    if (sql.includes("SUM(total_quantity)")) return { rows: [{ product_id: boxProduct, on_hand: 7 }] };
    if (sql.includes("DISTINCT ON (product_id)")) return { rows: held };
    throw new Error(`Unexpected query: ${sql}`);
  });
  const known = new Set(streams);
  const createItem = vi.fn(async ({ itemIdOverride }: { itemIdOverride?: string }) => {
    known.add(itemIdOverride!);
    return { itemId: itemIdOverride!, version: 1 };
  });
  const adjustItem = vi.fn(async ({ itemId }: { itemId: string }) => ({ itemId, version: 2 }));
  const readStockMarketPrices = vi.fn(async (products: readonly { catalogItemId: string }[]) =>
    products.map(({ catalogItemId }) => prices[catalogItemId] ?? null),
  );
  const services = createStockIntakeServices({
    readStockMarketPrices,
    db: { query } as never,
    createItem: createItem as never,
    adjustItem: adjustItem as never,
    itemExists: async (itemId) => known.has(itemId),
  });
  return { services, query, createItem, adjustItem, readStockMarketPrices };
}
const boxProduct = "cat_box::";
const context = {} as never;
const request = (lines: Parameters<StockIntakeServices["intakeStock"]>[0]["lines"], more = {}) => ({
  accountId: "acc_seller" as never,
  storageLocationId: "loc_main",
  lines,
  ...more,
});
const box = { catalogItemId: "cat_box", selectedOptions: [], quantity: 2 };

describe("counting cards in", () => {
  it("reads each active card once, with the copies already held", async () => {
    const { services, query } = setup();
    const cards = await services.readIntakeCards("acc_seller", [
      "cat_box",
      "cat_draft",
      "cat_single",
      "cat_box",
      "cat_unknown",
    ]);
    expect(cards.map((card) => card.catalogItemId)).toEqual(["cat_box", "cat_single"]);
    expect(cards[0]!.choices).toEqual([{ code: null, label: null, selectedOptions: [], onHand: 7 }]);
    expect(cards[1]!.choices.map(({ code, onHand }) => [code, onHand])).toEqual([
      ["near-mint", 0],
      ["damaged", 0],
    ]);
    // Asked for by Product, which is indexed, so a large store does not read all its stock for one page.
    const [sql, values] = query.mock.calls.find(([text]) => text.includes("SUM(total_quantity)"))!;
    expect(sql).toContain("product_id = ANY($2::text[])");
    expect(values![1]).toEqual([boxProduct, expect.stringContaining("Near Mint"), expect.stringContaining("Damaged")]);
  });

  it("creates new stock and adds to stock that is already there", async () => {
    const { services, createItem, adjustItem } = setup([{ product_id: boxProduct, item_id: "inv_box" }]);
    const result = await services.intakeStock(
      request([box, { catalogItemId: "cat_single", selectedOptions: nearMint, quantity: 3 }], {
        acquisitionCostAmount: "1.50",
        acquisitionCostCurrencyCode: "USD",
      }),
      context,
    );
    expect(adjustItem).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        itemId: "inv_box",
        quantityDelta: 2,
        reasonCode: "intake",
        receiptCost: { kind: "actual", unitAmount: "1.50", currencyCode: "USD" },
      }),
      context,
    );
    expect(createItem).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        catalogItemId: "cat_single",
        storageLocationId: "loc_main",
        totalQuantity: 3,
        acquisitionCostAmount: "1.50",
        acquisitionCostCurrencyCode: "USD",
      }),
      context,
    );
    expect(result).toMatchObject({
      quantityAdded: 5,
      lines: [
        { itemId: "inv_box", quantity: 2, created: false },
        { catalogItemId: "cat_single", quantity: 3, created: true },
      ],
    });
  });

  it("keeps one item when a card repeats or the read model has not caught up", async () => {
    const first = setup();
    const { lines } = await first.services.intakeStock(request([box, box]), context);
    expect(lines.map((line) => [line.itemId, line.created])).toEqual([
      [lines[0]!.itemId, true],
      [lines[0]!.itemId, false],
    ]);
    const second = setup([], [lines[0]!.itemId]);
    await second.services.intakeStock(request([box]), context);
    expect(second.createItem).not.toHaveBeenCalled();
    expect(second.adjustItem).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: lines[0]!.itemId, quantityDelta: 2 }),
      context,
    );
  });

  it.each([
    ["a graded card", { catalogItemId: "cat_single", selectedOptions: psaTen, quantity: 1 }, "certification number"],
    ["a card that is not active", { ...box, catalogItemId: "cat_draft" }, "active catalog items"],
    ["a card that does not exist", { ...box, catalogItemId: "cat_unknown" }, "not found"],
    ["no copies", { ...box, quantity: 0 }, "Count between 1 and"],
    ["part of a copy", { ...box, quantity: 1.5 }, "Count between 1 and"],
    ["too many copies", { ...box, quantity: 10_001 }, "Count between 1 and"],
  ])("names the line and writes nothing for %s", async (_name, line, message) => {
    const { services, createItem, adjustItem } = setup();
    await expect(services.intakeStock(request([box, line]), context)).rejects.toMatchObject({
      lineIndex: 1,
      catalogItemId: line.catalogItemId,
      message: expect.stringContaining(message),
    });
    expect(createItem).not.toHaveBeenCalled();
    expect(adjustItem).not.toHaveBeenCalled();
  });

  it.each([
    ["no lines", request([]), "at least one card"],
    ["too many lines", request(Array.from({ length: 101 }, () => box)), "at most 100"],
    ["a cost without its currency", request([box], { acquisitionCostAmount: "1.00" }), "supplied together"],
    [
      "a cost that is not money",
      request([box], { acquisitionCostAmount: "abc", acquisitionCostCurrencyCode: "USD" }),
      "Invalid receipt cost",
    ],
    ["an unknown location", request([box], { storageLocationId: "loc_missing" }), "location not found"],
    ["an archived location", request([box], { storageLocationId: "loc_closed" }), "Archived"],
  ])("refuses the whole request, naming no line, for %s", async (_name, params, message) => {
    const { services, createItem } = setup();
    const refusal = await services.intakeStock(params, context).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(InventoryDomainError);
    expect(refusal).not.toHaveProperty("lineIndex");
    expect((refusal as Error).message).toContain(message);
    expect(createItem).not.toHaveBeenCalled();
  });

  it("leaves an unexpected failure as it is", async () => {
    const { services, createItem } = setup();
    const lost = new Error("connection lost");
    createItem.mockRejectedValueOnce(lost);
    await expect(services.intakeStock(request([box]), context)).rejects.toBe(lost);
  });
});

describe("one cost for all the cards", () => {
  const singles = { catalogItemId: "cat_single", selectedOptions: nearMint, quantity: 3 };
  const total = { kind: "actual", currencyCode: "USD", totalAmount: "10.00" } as const;
  const rate = { kind: "market-rate-v2", rateBps: 7000, deductionCents: 0 } as const;

  it("shares a total by market value when every card has one, and adds nothing", async () => {
    const { services, createItem, adjustItem, readStockMarketPrices } = setup([], [], {
      cat_box: "20.00",
      cat_single: "3.00",
    });
    expect(await services.previewIntakeCost({ lines: [box, singles], cost: total })).toEqual({
      splitBy: "market-value",
      currencyCode: "USD",
      lines: [
        {
          catalogItemId: "cat_box",
          quantity: 2,
          marketUnitAmount: "20.00",
          status: "actual",
          totalAmount: "8.16",
          units: [{ quantity: 2, amount: "4.08" }],
        },
        {
          catalogItemId: "cat_single",
          quantity: 3,
          marketUnitAmount: "3.00",
          status: "actual",
          totalAmount: "1.84",
          units: [
            { quantity: 1, amount: "0.62" },
            { quantity: 2, amount: "0.61" },
          ],
        },
      ],
    });
    expect(readStockMarketPrices).toHaveBeenCalledExactlyOnceWith([
      { catalogItemId: "cat_box", productId: boxProduct },
      { catalogItemId: "cat_single", productId: expect.stringContaining("Near Mint") },
    ]);
    expect(createItem).not.toHaveBeenCalled();
    expect(adjustItem).not.toHaveBeenCalled();
  });

  it("shares a total evenly when a card has no market value", async () => {
    const { services } = setup([], [], { cat_box: "20.00" });
    expect(await services.previewIntakeCost({ lines: [box, singles], cost: total })).toMatchObject({
      splitBy: "quantity",
      lines: [
        { marketUnitAmount: "20.00", totalAmount: "4.00" },
        { marketUnitAmount: null, totalAmount: "6.00" },
      ],
    });
  });

  it("says which cards a rate of market value says nothing about", async () => {
    const { services } = setup([], [], { cat_box: "20.00" });
    expect(await services.previewIntakeCost({ lines: [box, singles], cost: rate })).toMatchObject({
      splitBy: null,
      currencyCode: "USD",
      lines: [
        { status: "estimated", totalAmount: "28.00", units: [{ quantity: 2, amount: "14.00" }] },
        { status: "unknown", marketUnitAmount: null, totalAmount: null, units: [] },
      ],
    });
  });

  it("names a card a cost cannot be worked out for", async () => {
    const { services, readStockMarketPrices } = setup();
    await expect(
      services.previewIntakeCost({ lines: [box, { ...box, catalogItemId: "cat_draft" }], cost: total }),
    ).rejects.toMatchObject({ lineIndex: 1, catalogItemId: "cat_draft" });
    expect(readStockMarketPrices).not.toHaveBeenCalled();
  });

  it("records the cost the seller was shown, whatever the market does since", async () => {
    const { services, createItem, adjustItem, readStockMarketPrices } = setup(
      [{ product_id: boxProduct, item_id: "inv_box" }],
      [],
      { cat_box: "999.00", cat_single: "999.00" },
    );
    const lines = [
      { ...box, marketUnitAmount: "20.00" },
      { ...singles, marketUnitAmount: null },
    ];
    await services.intakeStock(request(lines, { cost: rate }), context);
    expect(readStockMarketPrices).not.toHaveBeenCalled();
    expect(adjustItem).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ itemId: "inv_box", receiptCost: { ...rate, marketUnitAmount: "20.00" } }),
      context,
    );
    expect(createItem).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        acquisitionCostAmount: null,
        acquisitionCostCurrencyCode: null,
        receiptCost: { kind: "unknown" },
      }),
      context,
    );
  });

  it("records what the dearest copy of new stock cost as the item's own cost", async () => {
    const ofTotal = setup();
    await ofTotal.services.intakeStock(request([singles], { cost: total }), context);
    expect(ofTotal.createItem).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        acquisitionCostAmount: "3.34",
        acquisitionCostCurrencyCode: "USD",
        receiptCost: total,
      }),
      context,
    );
    const ofMarket = setup();
    await ofMarket.services.intakeStock(request([{ ...singles, marketUnitAmount: "2.00" }], { cost: rate }), context);
    expect(ofMarket.createItem).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ acquisitionCostAmount: "1.40", acquisitionCostCurrencyCode: "USD" }),
      context,
    );
  });

  it("gives new stock no cost of its own when its share is zero, and keeps a typed cost of zero", async () => {
    const one = { ...singles, quantity: 1 };
    const none = { acquisitionCostAmount: null, acquisitionCostCurrencyCode: null };
    const fifty = { ...total, totalAmount: "50.00" };
    const large = { ...rate, deductionCents: 100 };
    for (const [params, expected] of [
      [
        request(
          [
            { ...box, marketUnitAmount: "1000.00" },
            { ...one, marketUnitAmount: "0.04" },
          ],
          { cost: fifty },
        ),
        { ...none, receiptCost: { ...fifty, totalAmount: "0.00" } },
      ],
      [
        request([{ ...one, marketUnitAmount: "1.00" }], { cost: large }),
        { ...none, receiptCost: { ...rate, deductionCents: 70, marketUnitAmount: "1.00" } },
      ],
      [
        request([one], { acquisitionCostAmount: "0.00", acquisitionCostCurrencyCode: "USD" }),
        { acquisitionCostAmount: "0.00", acquisitionCostCurrencyCode: "USD" },
      ],
    ] as const) {
      const { services, createItem } = setup();
      await services.intakeStock(params, context);
      expect(createItem).toHaveBeenLastCalledWith(
        expect.objectContaining({ catalogItemId: "cat_single", ...expected }),
        context,
      );
    }
  });

  it("records each card's share of a total", async () => {
    const { services, createItem, adjustItem } = setup([{ product_id: boxProduct, item_id: "inv_box" }]);
    await services.intakeStock(request([box, singles], { cost: total }), context);
    expect(adjustItem).toHaveBeenCalledWith(
      expect.objectContaining({ receiptCost: { ...total, totalAmount: "4.00" } }),
      context,
    );
    expect(createItem).toHaveBeenCalledWith(
      expect.objectContaining({ acquisitionCostAmount: "2.00", receiptCost: { ...total, totalAmount: "6.00" } }),
      context,
    );
  });

  it.each([
    ["a rate without the market value it is of", [box], { cost: rate }, "market value the cost was worked out from"],
    ["a market value of nothing", [{ ...box, marketUnitAmount: "0.00" }], { cost: rate }, "above zero"],
    ["a market value with no cost", [{ ...box, marketUnitAmount: "1.00" }], {}, "only sent with a cost"],
  ])("names the line for %s", async (_name, lines, more, message) => {
    const { services, createItem } = setup();
    await expect(services.intakeStock(request(lines, more), context)).rejects.toMatchObject({
      lineIndex: 0,
      message: expect.stringContaining(message),
    });
    expect(createItem).not.toHaveBeenCalled();
  });

  it("names the card whose copies cost more than can be recorded, before anything is added", async () => {
    const most = "9999999999.99";
    const lines = [{ ...box, quantity: 1 }, singles];
    const refusal = {
      lineIndex: 1,
      catalogItemId: "cat_single",
      message: expect.stringContaining("more in total than we can record"),
    };
    const { services, createItem, adjustItem } = setup([], [], { cat_box: "1.00", cat_single: most });
    await expect(services.previewIntakeCost({ lines, cost: { ...rate, rateBps: 10_000 } })).rejects.toMatchObject(
      refusal,
    );
    for (const params of [
      request(
        lines.map((line) => ({ ...line, marketUnitAmount: most })),
        { cost: { ...rate, rateBps: 10_000 } },
      ),
      request(lines, { acquisitionCostAmount: most, acquisitionCostCurrencyCode: "USD" }),
    ]) {
      await expect(services.intakeStock(params, context)).rejects.toMatchObject(refusal);
    }
    expect(createItem).not.toHaveBeenCalled();
    expect(adjustItem).not.toHaveBeenCalled();
  });

  it("still shares a total, evenly, when market values cannot be read, but guesses no rate of them", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { services, readStockMarketPrices } = setup([], [], { cat_box: "20.00", cat_single: "3.00" });
    const down = new Error("market values are down");
    readStockMarketPrices.mockRejectedValue(down);
    expect(await services.previewIntakeCost({ lines: [box, singles], cost: total })).toMatchObject({
      splitBy: "quantity",
      lines: [
        { marketUnitAmount: null, totalAmount: "4.00" },
        { marketUnitAmount: null, totalAmount: "6.00" },
      ],
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith("inventory.stock-intake.market-values-read-failed");
    await expect(services.previewIntakeCost({ lines: [box, singles], cost: rate })).rejects.toBe(down);
    warn.mockRestore();
  });

  it("refuses two costs at once", async () => {
    const { services } = setup();
    await expect(
      services.intakeStock(
        request([box], { cost: total, acquisitionCostAmount: "1.00", acquisitionCostCurrencyCode: "USD" }),
        context,
      ),
    ).rejects.toThrow("Send one cost");
  });
});

describe("the stock intake API", () => {
  function app(services: StockIntakeServices) {
    const router = new Hono<InventoryApiEnv>();
    router.use("*", async (c, next) => {
      c.set("actor", { accountId: "acc_seller", permissions: ["inventory.view", "inventory.manage"] });
      c.set("context", context);
      await next();
    });
    return router.route("/stock-intake", inventoryStockIntakeRoutes(services));
  }
  const post = (services: StockIntakeServices, body: unknown) =>
    app(services).request("/stock-intake", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  it("lists the asked-for cards", async () => {
    const answer = await app(setup().services).request("/stock-intake/cards?catalogItemIds=cat_box,%20cat_single,");
    expect(answer.status).toBe(200);
    expect(((await answer.json()) as { cards: { catalogItemId: string }[] }).cards.map((c) => c.catalogItemId)).toEqual(
      ["cat_box", "cat_single"],
    );
  });

  it("adds stock and says which line was refused", async () => {
    const added = await post(setup().services, { storageLocationId: "loc_main", lines: [box] });
    expect(added.status).toBe(201);
    expect(await added.json()).toMatchObject({ status: "added", quantityAdded: 2 });
    const refused = await post(setup().services, {
      storageLocationId: "loc_main",
      lines: [box, { ...box, catalogItemId: "cat_draft" }],
    });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: { code: "stock_intake_line_refused", line: { index: 1, catalogItemId: "cat_draft" } },
    });
  });
});

describe("the stock intake cost API", () => {
  const router = new Hono<InventoryApiEnv>();
  const { services, createItem } = setup([], [], { cat_box: "20.00" });
  router.route("/stock-intake", inventoryStockIntakeRoutes(services));
  const preview = (body: unknown) =>
    router.request("/stock-intake/cost-preview", { method: "POST", body: JSON.stringify(body) });
  const cost = { kind: "market-rate-v2", rateBps: 5000, deductionCents: 0 };

  it("answers with each card's cost, and names a card it refuses", async () => {
    const answer = await preview({ lines: [box], cost });
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ lines: [{ units: [{ quantity: 2, amount: "10.00" }] }] });
    const refused = await preview({ lines: [{ ...box, catalogItemId: "cat_draft" }], cost });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: { line: { index: 0, catalogItemId: "cat_draft" } } });
    expect(createItem).not.toHaveBeenCalled();
  });

  it("refuses a request without a cost", async () => {
    expect((await preview({ lines: [box] })).ok).toBe(false);
  });
});

describe("the stock intake tools", () => {
  const actor = {
    sessionId: "sess_1",
    tenantId: "tnt_1",
    userId: "usr_1",
    accountId: "acc_seller",
    membershipId: "mem_1",
    roleKey: "manager",
    permissions: ["inventory.view", "inventory.manage"],
  };
  const call = (services: StockIntakeServices, name: string, args: Record<string, unknown>) =>
    createStockIntakeMcpHandlers(services)[name]!({
      actor,
      tool: null as never,
      arguments: { accountId: "acc_seller", ...args },
      request: new Request("https://api.test/mcp"),
      protocol: { protocolVersion: "2025-06-18", stateless: false, clientInfo: null, clientCapabilities: null },
    } as never);
  const addition = {
    storageLocationId: "loc_main",
    lines: [box],
    idempotencyKey: "559885de-4aa8-49a8-82eb-3fa4413dbe59",
    confirmed: true,
    confirmationText: "Confirm Add Stock.",
  };

  it("reads cards and adds stock for the caller's own account", async () => {
    expect(await call(setup().services, "inventory.list-intake-cards", { catalogItemIds: ["cat_box"] })).toMatchObject({
      accountId: "acc_seller",
      total: 1,
      items: [{ catalogItemId: "cat_box" }],
    });
    expect(await call(setup().services, "inventory.add-stock", addition)).toMatchObject({
      accountId: "acc_seller",
      status: "added",
      quantityAdded: 2,
    });
    await expect(
      call(setup().services, "inventory.add-stock", { ...addition, accountId: "acc_other" }),
    ).rejects.toThrow();
  });

  it("previews a cost and adds stock with it", async () => {
    const { services, createItem } = setup([], [], { cat_box: "20.00" });
    const cost = { kind: "market-rate-v2", rateBps: 5000, deductionCents: 0 };
    const preview = await call(services, "inventory.preview-stock-cost", { lines: [box], cost });
    expect(preview).toMatchObject({
      accountId: "acc_seller",
      lines: [{ marketUnitAmount: "20.00", totalAmount: "20.00" }],
    });
    expect(createItem).not.toHaveBeenCalled();
    await call(services, "inventory.add-stock", { ...addition, lines: [{ ...box, marketUnitAmount: "20.00" }], cost });
    expect(createItem).toHaveBeenCalledWith(
      expect.objectContaining({ receiptCost: { ...cost, marketUnitAmount: "20.00" } }),
      expect.anything(),
    );
    await expect(call(services, "inventory.preview-stock-cost", { lines: [box] })).rejects.toThrow();
    await expect(
      call(services, "inventory.preview-stock-cost", { lines: [{ ...box, catalogItemId: "cat_draft" }], cost }),
    ).rejects.toThrow(/Line 1 \(cat_draft\)/);
  });

  it("refuses a dry run, an unknown field and a refused line in words", async () => {
    const { services, createItem } = setup();
    await expect(call(services, "inventory.add-stock", { ...addition, dryRun: true })).rejects.toThrow("dryRun");
    await expect(
      call(services, "inventory.add-stock", { ...addition, lines: [{ ...box, price: "1.00" }] }),
    ).rejects.toThrow();
    await expect(
      call(services, "inventory.add-stock", { ...addition, lines: [box, { ...box, catalogItemId: "cat_draft" }] }),
    ).rejects.toThrow(/Line 2 \(cat_draft\).*Nothing was added/);
    expect(createItem).not.toHaveBeenCalled();
  });
});
