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
