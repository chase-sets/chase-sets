import { assert, closedRequest } from "../../../support/runtime-support/common";

export const stockIntakeFields = [
  "storageLocationId",
  "lines",
  "acquisitionCostAmount",
  "acquisitionCostCurrencyCode",
] as const;

/** Refuses a stock intake request that is not the shape the API and the MCP tool both take. */
export function validateStockIntakeRequest(value: unknown): void {
  const { lines } = closedRequest(value, stockIntakeFields);
  assert(Array.isArray(lines), "Invalid stock intake lines.");
  for (const line of lines) {
    const { catalogItemId, selectedOptions, quantity } = closedRequest(line, [
      "catalogItemId",
      "selectedOptions",
      "quantity",
    ]);
    assert(typeof catalogItemId === "string" && typeof quantity === "number", "Invalid stock intake line.");
    assert(Array.isArray(selectedOptions), "Invalid selected options.");
    for (const option of selectedOptions) closedRequest(option, ["dimensionId", "optionId"]);
  }
}
