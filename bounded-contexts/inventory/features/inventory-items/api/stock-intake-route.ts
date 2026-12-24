import { Hono } from "hono";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import type { InventoryApiEnv } from "../../../api";
import { StockIntakeLineError, type StockIntakeServices } from "./stock-intake";

const optionalText = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

/** `/api/inventory/stock-intake`: what each card can be counted in as, and counting many in at once. */
export function inventoryStockIntakeRoutes(services: StockIntakeServices) {
  const app = new Hono<InventoryApiEnv>();

  app.get("/cards", async (c) => {
    const ids = (c.req.query("catalogItemIds") ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean);
    return c.json({ cards: await services.readIntakeCards(c.get("actor").accountId, ids) });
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
        },
        c.get("context"),
      );
      return c.json({ ...result, status: "added" }, 201);
    } catch (error) {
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
  });

  return app;
}
