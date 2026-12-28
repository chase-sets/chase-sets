import { t } from "@chase-sets/localization";
import { pageNumber } from "../../../support/runtime-support/page-query";
import { Hono } from "hono";
import type { InventoryApiEnv } from "../../../api";
import type { InventoryHoldServices } from "../../holds/api/runtime";
import type { InventoryItemServices } from "./runtime";
import {
  InventoryOfflineSaleUnconfirmedError,
  type UnconfirmedOfflineSaleReason,
} from "../../hold-collisions/api/offline-sale-outcome";
import type { InventoryHoldCollisionServices } from "../../hold-collisions/api/runtime";
import { readCommandKey } from "@chase-sets/primitives/command-key";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import {
  isInventoryCallerSelectableAdjustmentReason,
  isInventoryOfflineSaleChannel,
  type InventoryAdjustmentReason,
} from "@chase-sets/event-core/public-event-payloads";
import { isCanonicalMoneyAmount, normalizeMoneyAmount } from "@chase-sets/primitives/money";
import { InventoryDomainError } from "../../../support/runtime-support/common";
import type { InventoryOfflineSaleRequest, InventoryOfflineSaleResult } from "./contracts";
import { parseGradedCardShape } from "./graded-card-shape";
import { parseReceiptCost } from "../domain/receipt-cost";

function sellerSuppliedAcquisitionOccurrence(value: unknown) {
  if (value === undefined || value === null || value === "") return { kind: "unknown" as const };
  if (typeof value !== "string") throw new InventoryDomainError("acquisitionOccurredAt must be a string instant.");
  return { kind: "occurred" as const, occurredAt: value, source: "seller-supplied" as const };
}

function parseSelectedOptions(value: unknown) {
  return Array.isArray(value)
    ? value
        .map((entry) =>
          entry && typeof entry === "object"
            ? {
                dimensionId: String((entry as Record<string, unknown>).dimensionId ?? ""),
                optionId: String((entry as Record<string, unknown>).optionId ?? ""),
              }
            : null,
        )
        .filter((entry): entry is { dimensionId: string; optionId: string } =>
          Boolean(entry?.dimensionId && entry.optionId),
        )
    : [];
}

function parseShipFromAddress(value: unknown) {
  if (!value || typeof value !== "object") {
    return null;
  }

  const source = value as Record<string, unknown>;
  const hasRequiredFields = ["name", "line1", "city", "state", "postalCode", "country"].every(
    (key) => String(source[key] ?? "").trim().length > 0,
  );

  if (!hasRequiredFields) {
    return null;
  }

  return {
    name: String(source.name ?? ""),
    company: source.company == null ? null : String(source.company),
    line1: String(source.line1 ?? ""),
    line2: source.line2 == null ? null : String(source.line2),
    city: String(source.city ?? ""),
    state: String(source.state ?? ""),
    postalCode: String(source.postalCode ?? ""),
    country: String(source.country ?? "US"),
    phone: source.phone == null ? null : String(source.phone),
    email: source.email == null ? null : String(source.email),
  };
}

function unconfirmedOfflineSaleMessage(reason: UnconfirmedOfflineSaleReason): string {
  switch (reason) {
    case "other-details":
      return t("inventory.features.inventoryItems.api.route.offline.sale.sent.with.other.details");
    case "stock-changing":
      return t("inventory.features.inventoryItems.api.route.offline.sale.stock.changing");
    case "unknown":
      // Ten minutes: a submission may record for one (`OFFLINE_SALE_RECORDING_LIMIT_MS`), and Stock
      // history, a read model, needs time to show what it recorded.
      return t("inventory.features.inventoryItems.api.route.offline.sale.unconfirmed");
  }
}

export function inventoryItemRoutes(
  items: InventoryItemServices,
  holds: InventoryHoldServices,
  holdCollisions: InventoryHoldCollisionServices,
) {
  const app = new Hono<InventoryApiEnv>();

  app.get("/", async (c) => {
    const actor = c.get("actor");
    const limit = pageNumber(c.req.query("limit"), 50, 1, 250);
    const offset = pageNumber(c.req.query("offset"), 0, 0);
    if (limit === null || offset === null) {
      return c.json({ error: { code: "invalid_query", message: t("inventory.page.invalid") } }, 400);
    }
    const search = c.req.query("search")?.trim();
    const result = await items.listItems({
      accountId: actor.accountId,
      limit,
      offset,
      ...(search ? { search } : {}),
    });

    return c.json({
      items: result.items,
      total: result.total,
      count: result.items.length,
      limit,
      offset,
    });
  });

  app.get("/:id", async (c) => {
    const actor = c.get("actor");
    const item = await items.getItem(c.req.param("id"), actor.accountId);

    if (!item) {
      return c.json(
        {
          error: {
            code: "not_found",
            message: t("inventory.features.inventoryItems.api.route.inventory.item.not.found"),
          },
        },
        404,
      );
    }

    return c.json(item);
  });

  app.post("/listing-stock/ensure", async (c) => {
    const actor = c.get("actor");
    const body = await c.req.json();

    try {
      const result = await items.ensureListingStock(
        {
          accountId: actor.accountId as AccountId,
          catalogItemId: String(body.catalogItemId ?? ""),
          selectedOptions: parseSelectedOptions(body.selectedOptions),
          gradedCard: parseGradedCardShape(body.gradedCard),
          quantity: Number(body.quantity ?? body.quantityCap ?? 0),
          shipFromCode: typeof body.shipFromCode === "string" ? body.shipFromCode : null,
          shipFromAddress: parseShipFromAddress(body.shipFromAddress),
        },
        c.get("context"),
      );

      return c.json(result, 201);
    } catch (error) {
      return c.json(
        {
          error: {
            code: "validation_failed",
            message:
              error instanceof Error ? error.message : t("inventory.features.inventoryItems.api.route.request.failed"),
          },
        },
        400,
      );
    }
  });

  app.post("/", async (c) => {
    const actor = c.get("actor");
    const body = await c.req.json();
    const result = await items.createItem(
      {
        accountId: actor.accountId as AccountId,
        catalogItemId: String(body.catalogItemId ?? ""),
        selectedOptions: body.selectedOptions,
        ...(body.certificationNumber === undefined
          ? {}
          : { certificationNumber: typeof body.certificationNumber === "string" ? body.certificationNumber : null }),
        storageLocationId: String(body.storageLocationId ?? ""),
        totalQuantity: Number(body.totalQuantity ?? 0),
        ...(body.receiptCost !== undefined ? { receiptCost: parseReceiptCost(body.receiptCost) } : {}),
        acquisitionCostAmount:
          body.acquisitionCostAmount === null ||
          typeof body.acquisitionCostAmount === "undefined" ||
          String(body.acquisitionCostAmount).trim() === ""
            ? null
            : String(body.acquisitionCostAmount),
        acquisitionCostCurrencyCode:
          body.acquisitionCostCurrencyCode === null ||
          typeof body.acquisitionCostCurrencyCode === "undefined" ||
          String(body.acquisitionCostCurrencyCode).trim() === ""
            ? null
            : String(body.acquisitionCostCurrencyCode),
        acquisitionOccurrence: sellerSuppliedAcquisitionOccurrence(body.acquisitionOccurredAt),
      },
      c.get("context"),
    );

    return c.json({ id: result.itemId, version: result.version, status: "created" }, 201);
  });

  app.post("/:id/adjustments", async (c) => {
    const actor = c.get("actor");
    const body = await c.req.json();
    const quantityDelta = Number(body.quantityDelta ?? 0);
    if (
      (quantityDelta <= 0 && body.acquisitionOccurredAt !== undefined) ||
      (quantityDelta < 0 && body.receiptCost !== undefined) ||
      (body.correctsEntryId !== undefined &&
        (quantityDelta !== 0 ||
          typeof body.correctsEntryId !== "string" ||
          !body.correctsEntryId.trim() ||
          body.receiptCost === undefined ||
          body.reasonCode !== "correction"))
    ) {
      return c.json(
        {
          error: {
            code: "validation_failed",
            message: t("inventory.features.inventoryItems.api.route.request.failed"),
          },
        },
        400,
      );
    }
    const collisionMode = body.collisionMode ?? "protect-orders";
    const suppliedReasonCode = body.reasonCode;
    if (
      suppliedReasonCode !== undefined &&
      suppliedReasonCode !== null &&
      !isInventoryCallerSelectableAdjustmentReason(suppliedReasonCode)
    ) {
      return c.json(
        {
          error: {
            code: "validation_failed",
            message: t("inventory.features.inventoryItems.api.route.adjustment.reason.code.invalid"),
          },
        },
        400,
      );
    }
    if (body.note !== undefined && body.note !== null && typeof body.note !== "string") {
      return c.json(
        {
          error: {
            code: "validation_failed",
            message: t("inventory.features.inventoryItems.api.route.adjustment.note.invalid"),
          },
        },
        400,
      );
    }
    let reasonCode = (suppliedReasonCode ?? undefined) as InventoryAdjustmentReason | undefined;
    const note = body.note === undefined ? undefined : String(body.note ?? "").trim() || null;
    if (collisionMode !== "protect-orders" && collisionMode !== "honor-offline") {
      return c.json(
        {
          error: {
            code: "validation_failed",
            message: t("inventory.features.inventoryItems.api.route.collision.mode.invalid"),
          },
        },
        400,
      );
    }
    if (collisionMode === "honor-offline" && quantityDelta >= 0) {
      return c.json(
        {
          error: {
            code: "validation_failed",
            message: t("inventory.features.inventoryItems.api.route.honor.offline.reduction.required"),
          },
        },
        400,
      );
    }
    if (collisionMode === "honor-offline") {
      if (reasonCode !== undefined && reasonCode !== "sold-offline") {
        return c.json(
          {
            error: {
              code: "validation_failed",
              message: t("inventory.features.inventoryItems.api.route.honor.offline.reason.code.invalid"),
            },
          },
          400,
        );
      }
      reasonCode = "sold-offline";
      if (!actor.roleKey || !["manager", "owner", "platform-admin"].includes(actor.roleKey)) {
        return c.json(
          {
            error: {
              code: "authorization_forbidden",
              message: t("inventory.features.inventoryItems.api.route.honor.offline.authority.required"),
            },
          },
          403,
        );
      }
      if (body.confirmSellerCannotFulfill !== true) {
        return c.json(
          {
            error: {
              code: "honor_offline_confirmation_required",
              message: t("inventory.features.inventoryItems.api.route.honor.offline.confirmation.required"),
            },
          },
          400,
        );
      }
    }
    let result:
      | Awaited<ReturnType<InventoryItemServices["adjustItem"]>>
      | Awaited<ReturnType<InventoryHoldCollisionServices["reduceItem"]>>;
    try {
      result =
        quantityDelta < 0
          ? await holdCollisions.reduceItem(
              {
                accountId: actor.accountId,
                itemId: c.req.param("id"),
                requestedQuantity: -quantityDelta,
                reason: String(body.reason ?? ""),
                ...(reasonCode !== undefined ? { reasonCode } : {}),
                ...(note !== undefined ? { note } : {}),
                mode: collisionMode,
                actorRole: actor.roleKey ?? null,
              },
              c.get("context"),
            )
          : await items.adjustItem(
              {
                accountId: actor.accountId,
                itemId: c.req.param("id"),
                quantityDelta,
                reason: String(body.reason ?? ""),
                ...(reasonCode !== undefined ? { reasonCode } : {}),
                ...(note !== undefined ? { note } : {}),
                ...(body.correctsEntryId !== undefined
                  ? { correctsEntryId: body.correctsEntryId.trim() }
                  : { acquisitionOccurrence: sellerSuppliedAcquisitionOccurrence(body.acquisitionOccurredAt) }),
                ...(body.receiptCost !== undefined ? { receiptCost: parseReceiptCost(body.receiptCost) } : {}),
              },
              c.get("context"),
            );
    } catch (error) {
      const committedUnits =
        error instanceof Error ? /^(\d+) units are committed to open orders\.$/.exec(error.message) : null;
      if (committedUnits) {
        return c.json(
          {
            error: {
              code: "inventory_adjustment_below_committed_quantity",
              message: t("inventory.features.inventoryItems.api.route.units.committed.to.open.orders", {
                count: committedUnits[1] ?? 0,
              }),
            },
          },
          400,
        );
      }
      throw error;
    }

    const collision = "collision" in result ? result.collision : null;
    return c.json({
      id: result.itemId,
      version: result.version,
      status: collision
        ? "hold-collision-recorded"
        : "receiptEntryId" in result
          ? "receipt-cost-corrected"
          : "adjusted",
      ...("receiptEntryId" in result ? { receiptEntryId: result.receiptEntryId } : {}),
      ...(collision
        ? {
            collision,
            message:
              collision.mode === "protect-orders"
                ? [
                    t("inventory.features.inventoryItems.api.route.protect.orders.refused", {
                      count: collision.refusedQuantity,
                    }),
                    collision.affectedOrders.length > 0
                      ? t("inventory.features.inventoryItems.api.route.protect.orders.affected", {
                          orders: [...new Set(collision.affectedOrders.map((order) => order.orderId))].join(", "),
                        })
                      : null,
                  ]
                    .filter((part): part is string => part !== null)
                    .join(" ")
                : t("inventory.features.inventoryItems.api.route.honor.offline.affected.orders", {
                    count: collision.affectedOrders.length,
                  }),
          }
        : {}),
    });
  });

  app.post("/:id/offline-sales", async (c) => {
    const actor = c.get("actor");
    try {
      const body = parseOfflineSaleRequest(await c.req.json());
      const mode = body.collisionMode ?? "protect-orders";
      if (mode === "honor-offline") {
        if (!actor.roleKey || !["manager", "owner", "platform-admin"].includes(actor.roleKey)) {
          return c.json(
            {
              error: {
                code: "authorization_forbidden",
                message: t("inventory.features.inventoryItems.api.route.honor.offline.authority.required"),
              },
            },
            403,
          );
        }
        if (body.confirmSellerCannotFulfill !== true) {
          return c.json(
            {
              error: {
                code: "honor_offline_confirmation_required",
                message: t("inventory.features.inventoryItems.api.route.honor.offline.confirmation.required"),
              },
            },
            400,
          );
        }
      }

      const result: InventoryOfflineSaleResult = await holdCollisions.reduceItem(
        {
          accountId: actor.accountId,
          itemId: c.req.param("id"),
          requestedQuantity: body.quantity,
          reason: "Offline sale",
          reasonCode: "sold-offline",
          ...(body.note !== undefined ? { note: body.note } : {}),
          mode,
          actorRole: actor.roleKey ?? null,
          offlineSale: {
            idempotencyKey: body.idempotencyKey,
            salePriceAmount: body.salePriceAmount ?? null,
            channel: body.channel,
          },
        },
        c.get("context"),
      );
      return c.json(result);
    } catch (error) {
      if (error instanceof InventoryOfflineSaleUnconfirmedError) {
        console.error("Offline sale not confirmed:", error);
        // Not a 4xx: a seller's form takes a new key after one, and the next press would record a second sale.
        return c.json(
          {
            error: {
              code: "offline_sale_unconfirmed",
              message: unconfirmedOfflineSaleMessage(error.reason),
            },
          },
          503,
        );
      }
      if (error instanceof InventoryDomainError) {
        return c.json({ error: { code: "validation_failed", message: error.message } }, 400);
      }
      throw error;
    }
  });

  app.post("/:id/holds", async (c) => {
    const actor = c.get("actor");
    const body = await c.req.json();
    const result = await holds.createHold(
      {
        accountId: actor.accountId as AccountId,
        itemId: c.req.param("id"),
        quantity: Number(body.quantity ?? 0),
        reason: String(body.reason ?? ""),
        notes: typeof body.notes === "string" ? body.notes : null,
        purpose: "manual",
        sourceRef: null,
        expiresAt: null,
      },
      c.get("context"),
    );

    return c.json({ id: result.holdId, version: result.version, status: "placed" }, 201);
  });

  return app;
}

const offlineSaleRequestFields = new Set([
  "quantity",
  "salePriceAmount",
  "channel",
  "note",
  "collisionMode",
  "confirmSellerCannotFulfill",
  "idempotencyKey",
]);

function parseOfflineSaleRequest(value: unknown): InventoryOfflineSaleRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new InventoryDomainError("Offline sale request must be an object.");
  }
  const body = value as Record<string, unknown>;
  const unsupported = Object.keys(body).filter((key) => !offlineSaleRequestFields.has(key));
  if (unsupported.length > 0) {
    throw new InventoryDomainError(`Offline sale request contains unsupported field: ${unsupported[0]}.`);
  }
  if (typeof body.quantity !== "number" || !Number.isInteger(body.quantity) || body.quantity <= 0) {
    throw new InventoryDomainError("Offline sales require a positive whole-number quantity.");
  }
  let salePriceAmount: string | null | undefined;
  if (body.salePriceAmount === null) {
    salePriceAmount = null;
  } else if (body.salePriceAmount !== undefined) {
    if (typeof body.salePriceAmount !== "string" || !isCanonicalMoneyAmount(body.salePriceAmount)) {
      throw new InventoryDomainError("Offline sale price must be a canonical per-unit amount.");
    }
    const normalized = normalizeMoneyAmount(body.salePriceAmount);
    if (normalized !== body.salePriceAmount) {
      throw new InventoryDomainError("Offline sale price must be a canonical per-unit amount.");
    }
    salePriceAmount = normalized;
  }
  if (!isInventoryOfflineSaleChannel(body.channel)) {
    throw new InventoryDomainError("Offline sales require an in-store, card-show, or other channel.");
  }
  if (body.note !== undefined && body.note !== null && typeof body.note !== "string") {
    throw new InventoryDomainError("Offline sale note must be text.");
  }
  const collisionMode = body.collisionMode ?? "protect-orders";
  if (collisionMode !== "protect-orders" && collisionMode !== "honor-offline") {
    throw new InventoryDomainError("Offline sale collision mode is invalid.");
  }
  const { key: idempotencyKey, error: keyError } = readCommandKey(body.idempotencyKey);
  if (keyError !== null) throw new InventoryDomainError(keyError);
  if (body.confirmSellerCannotFulfill !== undefined && typeof body.confirmSellerCannotFulfill !== "boolean") {
    throw new InventoryDomainError("Offline sale confirmation must be a boolean.");
  }

  return {
    quantity: body.quantity,
    ...(salePriceAmount !== undefined ? { salePriceAmount } : {}),
    channel: body.channel,
    ...(body.note !== undefined ? { note: body.note === null ? null : body.note.trim() || null } : {}),
    collisionMode,
    ...(body.confirmSellerCannotFulfill !== undefined
      ? { confirmSellerCannotFulfill: body.confirmSellerCannotFulfill }
      : {}),
    idempotencyKey,
  };
}
