import { describe, expect, it } from "vitest";
import {
  inventoryCallerSelectableAdjustmentReasons,
  inventoryAdjustmentReasons,
  isInventoryCallerSelectableAdjustmentReason,
  isInventoryAdjustmentReason,
  type InventoryAdjustmentReason,
} from "@chase-sets/event-core/public-event-payloads";

const producerByReason = {
  "sold-offline": "honor-offline reduction",
  "sold-external-channel": "external channel sale command",
  damaged: "operator adjustment",
  lost: "operator adjustment",
  found: "operator adjustment",
  correction: "operator, seed, or import correction",
  intake: "listing-stock top-up or positive additive import",
  "return-restocked": "restocked return decision",
} as const satisfies Record<InventoryAdjustmentReason, string>;

describe("inventory adjustment reason contract", () => {
  it("publishes exactly the eight producer-backed adjustment reasons", () => {
    expect(inventoryAdjustmentReasons).toEqual([
      "sold-offline",
      "sold-external-channel",
      "damaged",
      "lost",
      "found",
      "correction",
      "intake",
      "return-restocked",
    ]);
    expect(Object.keys(producerByReason)).toEqual(inventoryAdjustmentReasons);
  });

  it("keeps producer-only reasons out of caller-selectable adjustment surfaces", () => {
    expect(inventoryCallerSelectableAdjustmentReasons).toEqual([
      "sold-offline",
      "damaged",
      "lost",
      "found",
      "correction",
      "intake",
    ]);
    expect(isInventoryCallerSelectableAdjustmentReason("sold-external-channel")).toBe(false);
    expect(isInventoryCallerSelectableAdjustmentReason("return-restocked")).toBe(false);
  });

  it.each(["written-off", "sale-consumed", "unknown"])("rejects non-adjustment reason %s", (value) => {
    expect(isInventoryAdjustmentReason(value)).toBe(false);
  });
});
