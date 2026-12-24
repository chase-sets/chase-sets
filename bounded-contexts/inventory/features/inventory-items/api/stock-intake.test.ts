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

function setup(held: readonly { product_id: string; item_id: string }[] = [], streams: readonly string[] = []) {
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
  const services = createStockIntakeServices({
    db: { query } as never,
    createItem: createItem as never,
    adjustItem: adjustItem as never,
    itemExists: async (itemId) => known.has(itemId),
  });
  return { services, query, createItem, adjustItem };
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
