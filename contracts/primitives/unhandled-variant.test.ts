import { describe, expect, it } from "vitest";
import { isUnhandledVariant, unhandledVariantMessage } from "./unhandled-variant";

describe("unhandled variant", () => {
  it.each([
    [{ type: "fulfillment.shipment.repainted", data: { street1: "1 Main St" } }, "fulfillment.shipment.repainted"],
    [{ kind: "catalog-filter", categoryIds: ["cat_1"] }, "catalog-filter"],
    ["retired", "retired"],
  ])("is named by its type, its kind or its own word", (value, name) => {
    expect(unhandledVariantMessage(value)).toBe(`Unhandled variant: ${name}`);
  });

  it.each([
    [{ data: { street1: "1 Main St" } }],
    [{ type: { street1: "1 Main St" } }],
    [{ type: "1 Main St, Austin" }],
    [{ type: "a".repeat(129) }],
    ["1 Main St, Austin"],
    [["1 Main St"]],
    [null],
    [undefined],
    [7],
  ])("is unknown when it has no name that reads as one", (value) => {
    expect(unhandledVariantMessage(value)).toBe("Unhandled variant: unknown");
  });

  it("is told apart from a refusal", () => {
    expect(isUnhandledVariant(new Error(unhandledVariantMessage({ type: "x" })))).toBe(true);
    expect(isUnhandledVariant(new Error("Shipment not found."))).toBe(false);
    expect(isUnhandledVariant("Unhandled variant: x")).toBe(false);
    expect(isUnhandledVariant(null)).toBe(false);
  });
});
