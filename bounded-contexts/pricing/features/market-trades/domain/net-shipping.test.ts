import { describe, expect, it } from "vitest";
import { netShipping, shippingBands, type ShippingOrder } from "./net-shipping";

const shipmentId = "shipment";
const sample: ShippingOrder = {
  lines: [
    { lineId: "b", sku: "sku2", shipmentId, unitCents: 200, quantity: 2 },
    { lineId: "a", sku: "sku1", shipmentId, unitCents: 100, quantity: 1 },
  ],
  facts: [
    { kind: "order", seller: "seller", subtotal: 500, buyerShipping: 105, lines: 2 },
    { kind: "payout", seller: "seller", currency: "USD", shipping: 100 },
    {
      kind: "package",
      seller: "seller",
      shipmentId,
      packageId: "pack",
      members: [
        { lineId: "a", quantity: 1 },
        { lineId: "b", quantity: 2 },
      ],
    },
  ],
  postage: [
    { kind: "label", shipmentId, label: "first", currency: "USD", cents: 201, version: 3 },
    { kind: "count", shipmentId, count: 1 },
  ],
};
const calculate = (input: Partial<ShippingOrder> = {}) => netShipping({ ...sample, ...input }, "seller", "USD");
const original = sample.postage[0]!;
const replacement = { kind: "label", shipmentId, label: "second", currency: "USD", cents: 198, version: 5 } as const;
const refund = { kind: "refund", shipmentId, label: "first", refunded: true } as const;
describe("seller postage evidence", () => {
  it("attributes the shipping payout, not the protection charge, and conserves every cent across SKUs", () => {
    const observed = calculate();
    expect(observed).toEqual({
      subtotal: 500,
      netCents: 101,
      allocations: [
        { sku: "sku1", netCents: 33 },
        { sku: "sku2", netCents: 68 },
      ],
    });
    expect(calculate({ lines: [...sample.lines].reverse(), postage: [original, original] })).toEqual(observed);
  });
  it("charges each distinct package once and refuses a label shared by two shipments", () => {
    const lines = sample.lines.map((line) => ({ ...line, shipmentId: line.lineId }));
    const facts = [
      ...sample.facts.slice(0, 2),
      ...lines.map((line) => ({
        kind: "package" as const,
        seller: "seller",
        shipmentId: line.shipmentId,
        packageId: line.lineId,
        members: [{ lineId: line.lineId, quantity: line.quantity }],
      })),
    ];
    const postage = lines.map((line) => ({ ...replacement, shipmentId: line.shipmentId, label: line.lineId }));
    expect(calculate({ lines, facts, postage })).toMatchObject({
      netCents: 296,
      allocations: [
        { sku: "sku1", netCents: 164 },
        { sku: "sku2", netCents: 132 },
      ],
    });
    expect(calculate({ lines, facts, postage: postage.map((label) => ({ ...label, label: "same" })) })).toBeNull();
  });
  it("keeps one charge per label and distinguishes pending, rejected and refunded replacements in either event order", () => {
    expect(calculate({ postage: [original, refund, { ...refund, refunded: false }, replacement] })).toBeNull();
    expect(calculate({ postage: [original, replacement] })).toBeNull();
    expect(calculate({ postage: [refund, original] })).toBeNull();
    expect(calculate({ postage: [refund, original, replacement, refund] })?.netCents).toBe(98);
    expect(calculate({ postage: [replacement, { ...refund, refunded: false }, original] })?.netCents).toBe(299);
    expect(calculate({ postage: [original, { ...refund, refunded: false }] })?.netCents).toBe(101);
    expect(calculate({ postage: [original, { ...refund, label: "unknown" }] })).toBeNull();
    expect(calculate({ postage: [original, { ...replacement, label: "first" }] })).toBeNull();
  });
  it("requires a replacement after the latest void even when label events arrive out of order", () => {
    const voided = { kind: "void", shipmentId, version: 4 } as const;
    const first = { ...original, version: 3 };
    expect(calculate({ postage: [voided, first] })).toBeNull();
    expect(calculate({ postage: [{ ...replacement, version: 5 }, refund, voided, first] })?.netCents).toBe(98);
    expect(
      calculate({ postage: [{ ...replacement, version: 5 }, refund, { ...voided, version: 6 }, first] }),
    ).toBeNull();
  });
  it("never guesses which package, seller or currency paid a cost", () => {
    expect(
      calculate({ facts: sample.facts.map((fact) => (fact.kind === "package" ? { ...fact, packageId: null } : fact)) }),
    ).toBeNull();
    expect(calculate({ facts: [...sample.facts, sample.facts[1]!] })).toBeNull();
    expect(netShipping(sample, "other", "USD")).toBeNull();
    expect(netShipping(sample, "seller", "CAD")).toBeNull();
    expect(calculate({ postage: [{ ...replacement, currency: "CAD" }] })).toBeNull();
    expect(calculate({ postage: [original, { kind: "count", shipmentId, count: 2 }] })).toBeNull();
    expect(calculate({ postage: [original, { kind: "excluded", shipmentId }] })).toBeNull();
    expect(calculate({ facts: [...sample.facts, { kind: "excluded" }] })).toBeNull();
    expect(calculate({ facts: sample.facts.slice(1) })).toBeNull();
    expect(calculate({ lines: [sample.lines[0]!] })).toBeNull();
    expect(calculate({ lines: sample.lines.map((line) => ({ ...line, shipmentId: "wrong" })) })).toBeNull();
    expect(calculate({ lines: sample.lines.map((line) => ({ ...line, quantity: 1 })) })).toBeNull();
    expect(calculate({ lines: sample.lines.map((line) => ({ ...line, sku: "" })) })).toBeNull();
  });
  it("requires 20 independent orders in both bands, with equality in the upper band and signed cents", () => {
    const lower = Array.from({ length: 20 }, (_, i) => ({
      subtotal: 499,
      netCents: i % 2 ? -21 : -20,
      allocations: [],
    }));
    const upper = Array.from({ length: 20 }, (_, i) => ({
      subtotal: 500,
      netCents: i % 2 ? 120 : 121,
      allocations: [],
    }));
    expect(shippingBands([...lower, ...upper.slice(1)], 500)).toEqual({ below: 20, above: 19, netCostCents: null });
    expect(shippingBands([...lower.slice(1), ...upper], 500).netCostCents).toBeNull();
    expect(shippingBands([...lower, ...upper], 500)).toEqual({ below: 20, above: 20, netCostCents: [-21, 121] });
  });
});
