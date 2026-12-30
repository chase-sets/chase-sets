import { Hono, type Context } from "hono";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import type { InventoryApiEnv } from "../../../api";
import { StockIntakeLineError, type StockIntakeServices } from "./stock-intake";
import { validateStockIntakeCostRequest } from "./stock-intake-request";

const optionalText = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

/** Answers a refused line with its place in the request; anything else is left to the API's own answer. */
function lineRefused(c: Context<InventoryApiEnv>, error: unknown) {
  if (!(error instanceof StockIntakeLineError)) throw error;
  return c.json(
    {
      error: {
        code: "stock_intake_line_refused",
        message: error.message,
        line: { index: error.lineIndex, catalogItemId: error.catalogItemId },
      },
    },
    400,
  );
}

/** `/api/inventory/stock-intake`: what each card can be counted in as, its cost, and counting many in at once. */
export function inventoryStockIntakeRoutes(services: StockIntakeServices) {
  const app = new Hono<InventoryApiEnv>();

  app.get("/cards", async (c) => {
    const ids = (c.req.query("catalogItemIds") ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    return c.json({ cards: await services.readIntakeCards(c.get("actor").accountId, ids) });
  });

  // Adds nothing: a read whose cards do not fit in an address.
  app.post("/cost-preview", async (c) => {
    const body = await c.req.json();
    validateStockIntakeCostRequest(body);
    try {
      return c.json(await services.previewIntakeCost({ lines: body.lines, cost: body.cost }));
    } catch (error) {
      return lineRefused(c, error);
    }
  });

  app.post("/", async (c) => {
    const body = await c.req.json();
    try {
      const result = await services.intakeStock(
        {
          accountId: c.get("actor").accountId as AccountId,
          storageLocationId: String(body.storageLocationId ?? ""),
          lines: body.lines ?? [],
          acquisitionCostAmount: optionalText(body.acquisitionCostAmount),
          acquisitionCostCurrencyCode: optionalText(body.acquisitionCostCurrencyCode),
          ...(body.cost === undefined ? {} : { cost: body.cost }),
        },
        c.get("context"),
      );
      return c.json({ ...result, status: "added" }, 201);
    } catch (error) {
      return lineRefused(c, error);
    }
  });

  return app;
}
