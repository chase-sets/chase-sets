import type { TypedUlid } from "@chase-sets/primitives/typed-ids";
import { unhandledVariantMessage } from "@chase-sets/primitives/unhandled-variant";

export type InventoryStorageLocationId = TypedUlid<"loc">;
export type InventoryHoldId = TypedUlid<"hld">;

export type InventoryHoldStatus = "active" | "released" | "consumed" | "expired";

export class InventoryDomainError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "InventoryDomainError";
  }
}

/** A stock reduction the item can't take: below zero, or below what its active holds need. */
export class InsufficientStockError extends InventoryDomainError {
  public constructor(
    message: string,
    public readonly reason: "below-zero" | "held",
    public readonly heldQuantity: number,
  ) {
    super(message);
  }
}

/** The most of one item that can be recorded: its total is stored as a 32-bit integer. */
export const MAX_STOCK_QUANTITY = 2_147_483_647;

/** A change that asks for, or would leave, more of an item than `MAX_STOCK_QUANTITY`. */
export class StockLimitError extends InventoryDomainError {
  public constructor() {
    super("Inventory mutation quantity is invalid.");
  }
}

/**
 * The recorded events of an item or its holds don't add up to a stock we can rely on. A change between two reads can
 * look like this once. When a second read says the same, reading again won't help.
 */
export class StockHistoryUnreadableError extends InventoryDomainError {
  public constructor() {
    super("Inventory stock history is unavailable; reconciliation is required.");
  }
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new InventoryDomainError(message);
  }
}

export function assertNever(value: never): never {
  throw new InventoryDomainError(unhandledVariantMessage(value));
}

export function normalizeLabel(value: string): string {
  return value.trim();
}

export function normalizeOptionalText(value?: string | null): string | null {
  const normalized = value?.trim() ?? "";
  return normalized.length > 0 ? normalized : null;
}

export function ensureInteger(value: number, message: string) {
  assert(Number.isInteger(value), message);
  return value;
}

export function ensurePositiveInteger(value: number, message: string) {
  ensureInteger(value, message);
  assert(value > 0, message);
  return value;
}

export function ensureNonNegativeInteger(value: number, message: string) {
  ensureInteger(value, message);
  assert(value >= 0, message);
  return value;
}

export function ensureRecordableStock(quantity: number) {
  if (quantity > MAX_STOCK_QUANTITY) throw new StockLimitError();
}

const RETURN_RESTOCKED = "return-restocked";

/**
 * Why stock changed, as it is recorded. Only a return that is put back into stock, which names its order, is recorded
 * as one: later returns of the same item read those entries.
 */
export function ensureStockChangeReason(
  value: string,
  change: Readonly<{ reasonCode?: string; sourceRef?: object | null }> = {},
): string {
  const reason = normalizeLabel(value);
  assert(reason.length > 0, "Choose why the quantity changed.");
  assert(
    (reason !== RETURN_RESTOCKED && change.reasonCode !== RETURN_RESTOCKED) ||
      (change.sourceRef && "orderId" in change.sourceRef),
    "Copies from a return go back into stock from the return. Choose another reason.",
  );
  return reason;
}

/** The request object, once it is known to carry nothing outside `allowed`. */
export function closedRequest(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), "Invalid Inventory request.");
  const record = value as Record<string, unknown>;
  assert(
    Object.keys(record).every((key) => allowed.includes(key)),
    "Invalid Inventory request.",
  );
  return record;
}
