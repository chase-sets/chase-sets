import type { MiddlewareHandler } from "hono";
import type { InventoryApiEnv } from "../../api";
import { assert, closedRequest } from "./common";
import { stockIntakeFields, validateStockIntakeRequest } from "../../features/inventory-items/api/stock-intake-request";
import { parseReceiptCost } from "../../features/inventory-items/domain/receipt-cost";
import { withInventoryMutationAttempt } from "./mutation-attempt";
import { CHECKOUT_RESERVATIONS_PER_REQUEST } from "../../features/holds/api/checkout-reservation-batch";

const fields = {
  create: [
    "catalogItemId",
    "selectedOptions",
    "certificationNumber",
    "storageLocationId",
    "totalQuantity",
    "acquisitionCostAmount",
    "acquisitionCostCurrencyCode",
    "receiptCost",
    "acquisitionOccurredAt",
  ],
  ensure: [
    "catalogItemId",
    "selectedOptions",
    "gradedCard",
    "quantity",
    "quantityCap",
    "shipFromCode",
    "shipFromAddress",
  ],
  adjust: [
    "quantityDelta",
    "reason",
    "reasonCode",
    "note",
    "collisionMode",
    "confirmSellerCannotFulfill",
    "receiptCost",
    "correctsEntryId",
    "acquisitionOccurredAt",
  ],
  intake: stockIntakeFields,
  hold: ["quantity", "reason", "notes"],
  location: ["name", "description", "shipFromCode", "shipFromAddress", "isArchived"],
  checkout: ["checkoutSessionId", "lineKey", "inventoryItemId", "sellerAccountId", "quantity", "reservationAttempt"],
  checkoutBatch: ["checkoutSessionId", "lines"],
  checkoutBatchLine: [
    "mutationAttemptId",
    "lineKey",
    "inventoryItemId",
    "sellerAccountId",
    "quantity",
    "reservationAttempt",
  ],
  releaseCheckout: ["checkoutSessionId", "lineKey", "sellerAccountId"],
  restock: ["expectedVersion", "outcome", "damageNote"],
} as const;

function validateInventoryMutationBody(value: unknown, allowed: readonly string[]) {
  const body = closedRequest(value, allowed);
  if (body.receiptCost !== undefined) parseReceiptCost(body.receiptCost);
  if (allowed.includes("expectedVersion")) {
    assert(
      typeof body.expectedVersion === "number" &&
        Number.isSafeInteger(body.expectedVersion) &&
        body.expectedVersion > 0,
      "Invalid restock version.",
    );
    assert(body.outcome === "restocked" || body.outcome === "written-off", "Invalid restock outcome.");
    assert(
      body.damageNote === undefined || body.damageNote === null || typeof body.damageNote === "string",
      "Invalid restock note.",
    );
  }
  if (body.isArchived !== undefined) assert(typeof body.isArchived === "boolean", "Invalid archive flag.");
  if (body.certificationNumber !== undefined)
    assert(
      body.certificationNumber === null || typeof body.certificationNumber === "string",
      "Invalid certification number.",
    );
  if (body.selectedOptions !== undefined) {
    const options: unknown =
      typeof body.selectedOptions === "string" ? JSON.parse(body.selectedOptions) : body.selectedOptions;
    assert(Array.isArray(options), "Invalid selected options.");
    for (const option of options) closedRequest(option, ["dimensionId", "optionId"]);
  }
  if (allowed === fields.checkoutBatch) {
    const lines: unknown = body.lines;
    assert(
      Array.isArray(lines) && lines.length > 0 && lines.length <= CHECKOUT_RESERVATIONS_PER_REQUEST,
      "Invalid checkout reservation lines.",
    );
    for (const line of lines) closedRequest(line, fields.checkoutBatchLine);
  }
  if (allowed === fields.intake) validateStockIntakeRequest(body);
  if (body.shipFromAddress != null)
    closedRequest(body.shipFromAddress, [
      "name",
      "company",
      "line1",
      "line2",
      "city",
      "state",
      "postalCode",
      "country",
      "phone",
      "email",
    ]);
  if (body.gradedCard != null) {
    const card = closedRequest(body.gradedCard, [
      "gradingCompany",
      "grade",
      "certificationNumber",
      "population",
      "conditionDescriptors",
    ]);
    if (card.population != null)
      closedRequest(card.population, ["populationAtGrade", "populationHigher", "source", "asOf"]);
  }
}

export function inventoryMutationBoundary(): MiddlewareHandler<InventoryApiEnv> {
  return async (c, next) => {
    if (!["POST", "PATCH"].includes(c.req.method)) return next();
    const path = c.req.path.replace(/^\/api\/inventory/, "").replace(/\/$/, "");
    const allowed =
      path === "/items"
        ? fields.create
        : path === "/items/listing-stock/ensure"
          ? fields.ensure
          : /^\/items\/[^/]+\/adjustments$/.test(path)
            ? fields.adjust
            : path === "/stock-intake"
              ? fields.intake
              : /^\/items\/[^/]+\/holds$/.test(path)
                ? fields.hold
                : /^\/holds\/[^/]+\/release$/.test(path)
                  ? []
                  : /^\/storage-locations(?:\/[^/]+)?$/.test(path)
                    ? fields.location
                    : path === "/checkout-reservations"
                      ? fields.checkout
                      : path === "/checkout-reservations/batch"
                        ? fields.checkoutBatch
                        : /^\/checkout-reservations\/[^/]+\/release$/.test(path)
                          ? fields.releaseCheckout
                          : /^\/restock-decisions\/[^/]+\/decision$/.test(path)
                            ? fields.restock
                            : null;
    if (!allowed) return next();
    try {
      const actor = c.get("actor");
      const context = c.get("context");
      assert(actor?.accountId === context?.audit.forAccountId, "Inventory mutation is not authorized.");
      const body = await c.req.json();
      validateInventoryMutationBody(body, allowed);
      // Each line of a batch is a write of its own and names its own attempt.
      if (allowed === fields.checkoutBatch)
        for (const line of body.lines) withInventoryMutationAttempt(context, line.mutationAttemptId);
      else c.set("context", withInventoryMutationAttempt(context, c.req.header("Inventory-Mutation-Attempt") ?? ""));
    } catch {
      return c.json(
        { error: { code: "inventory_mutation_refused", message: "Inventory request was not accepted." } },
        400,
      );
    }
    await next();
  };
}
