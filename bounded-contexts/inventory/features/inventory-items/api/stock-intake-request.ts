import { assert, closedRequest } from "../../../support/runtime-support/common";
import { parseMarketUnitAmount, parseStockIntakeCost } from "../domain/intake-cost";

export const stockIntakeFields = [
  "storageLocationId",
  "lines",
  "acquisitionCostAmount",
  "acquisitionCostCurrencyCode",
  "cost",
] as const;

function validateLines(lines: unknown, more: readonly string[]): void {
  assert(Array.isArray(lines), "Invalid stock intake lines.");
  for (const line of lines) {
    const { catalogItemId, selectedOptions, quantity, marketUnitAmount } = closedRequest(line, [
      "catalogItemId",
      "selectedOptions",
      "quantity",
      ...more,
    ]);
    assert(typeof catalogItemId === "string" && typeof quantity === "number", "Invalid stock intake line.");
    assert(Array.isArray(selectedOptions), "Invalid selected options.");
    for (const option of selectedOptions) closedRequest(option, ["dimensionId", "optionId"]);
    if (marketUnitAmount !== undefined) parseMarketUnitAmount(marketUnitAmount);
  }
}

/** Refuses a stock intake request that is not the shape the API and the MCP tool both take. */
export function validateStockIntakeRequest(value: unknown): void {
  const { lines, cost } = closedRequest(value, stockIntakeFields);
  validateLines(lines, ["marketUnitAmount"]);
  if (cost !== undefined) parseStockIntakeCost(cost);
}

/** Refuses a cost preview that is not the shape the API and the MCP tool both take. */
export function validateStockIntakeCostRequest(value: unknown): void {
  const { lines, cost } = closedRequest(value, ["lines", "cost"]);
  validateLines(lines, []);
  parseStockIntakeCost(cost);
}
