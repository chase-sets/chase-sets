import { describe, expect, it } from "vitest";
import {
  evidenceHalf,
  netShipping,
  shippingBands,
  suggestedShippingThreshold,
  type ShippingOrder,
} from "./net-shipping";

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
    expect(calculate({ postage: [replacement, refund, { ...voided, version: 6 }, first, voided] })).toBeNull();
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

  describe("a suggested threshold from the seller's own orders", () => {
    // Orders spread evenly from `from` to `to` cents, each costing `cost` plus a little noise.
    const orders = (count: number, from: number, to: number, cost: (subtotal: number) => number) =>
      Array.from({ length: count }, (_, i) => {
        const subtotal = Math.round(from + ((to - from) * i) / Math.max(count - 1, 1));
        return { orderId: `ord_${from}_${to}_${i}`, subtotal, netCents: cost(subtotal) + ((i % 3) - 1) * 4 };
      });
    const letterUnderFive = (subtotal: number) => (subtotal < 500 ? -10 : 95);
    // Seeded histories of 200 to 500 orders, $1 to $200 spread evenly on a log scale, as
    // sellers of singles see them, each order's cost drawn by `cost`.
    const random = (seed: number) => () => {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      return seed / 2 ** 32;
    };
    const normal = (next: () => number) => Math.sqrt(-2 * Math.log(next() + 1e-12)) * Math.cos(2 * Math.PI * next());
    const history = (seed: number, cost: (subtotal: number, next: () => number) => number) => {
      const next = random(seed);
      return Array.from({ length: 200 + Math.floor(next() * 301) }, (_, i) => {
        const subtotal = Math.round(100 * 200 ** next());
        return { orderId: `ord_${seed}_${i}`, subtotal, netCents: Math.round(cost(subtotal, next)) };
      });
    };

    it("finds where a letter becomes a tracked parcel and reports what the saved rule would use", () => {
      // Half the orders search and half confirm, so a step needs about 40 orders on each side.
      const suggestion = suggestedShippingThreshold(orders(400, 150, 1_500, letterUnderFive));
      const rule = shippingBands(orders(400, 150, 1_500, letterUnderFive), 500).netCostCents;
      expect(suggestion).toEqual({ thresholdCents: 500, netCostCents: rule });
      // The seller's own step, wherever it is: not a universal $5.
      const twenty = orders(400, 600, 6_000, (subtotal) => (subtotal < 2_000 ? 40 : 410));
      expect(suggestedShippingThreshold(twenty)).toMatchObject({ thresholdCents: 2_000 });
    });

    it("needs enough orders on both sides to find a step and confirm it on orders it did not search", () => {
      const step = (count: number) => [
        ...orders(count, 250, 499, letterUnderFive),
        ...orders(count, 500, 1_000, letterUnderFive),
      ];
      expect(suggestedShippingThreshold(step(60))).toMatchObject({ thresholdCents: 500 });
      expect(suggestedShippingThreshold(step(20))).toBeNull();
      expect(suggestedShippingThreshold([])).toBeNull();
    });

    it("does not mistake a cost that rises smoothly with order value for a threshold", () => {
      const linear = Array.from({ length: 200 }, (_, i) => {
        const subtotal = 100 + Math.round((i * 4_900) / 199);
        return { orderId: `ord_${i}`, subtotal, netCents: Math.round(subtotal / 10) };
      });
      expect(suggestedShippingThreshold(linear)).toBeNull();
      const noisy = Array.from({ length: 200 }, (_, seed) =>
        suggestedShippingThreshold(history(39_000 + seed, (subtotal, next) => subtotal / 10 + 20 * normal(next))),
      );
      expect(noisy.filter(Boolean)).toEqual([]);
    });

    it("suggests nothing when the saved rule's averages over all orders would not show the step", () => {
      // A clear step at $5 nearby, but orders well above it cost nothing, so all orders at or
      // above $5 average less than those below: the rule would estimate a lower cost, not more.
      const local = (scale: number) => [
        ...orders(20 * scale, 350, 499, () => 50),
        ...orders(20 * scale, 500, 750, () => 150),
        ...orders(100 * scale, 1_500, 2_000, () => 0),
      ];
      expect(shippingBands(local(1), 500).netCostCents).toEqual([50, 25]);
      expect(suggestedShippingThreshold(local(1))).toBeNull();
      expect(suggestedShippingThreshold(local(3))).toBeNull();
    });

    it("suggests nothing for a flat cost, a step too small to matter, noise, or a cost that falls", () => {
      expect(suggestedShippingThreshold(orders(200, 150, 1_500, () => 60))).toBeNull();
      expect(suggestedShippingThreshold(orders(200, 150, 1_500, (subtotal) => (subtotal < 500 ? 0 : 20)))).toBeNull();
      const noisy = orders(200, 150, 1_500, (subtotal) => (subtotal % 7 < 3 ? -400 : 400));
      expect(suggestedShippingThreshold(noisy)).toBeNull();
      expect(suggestedShippingThreshold(orders(200, 150, 1_500, (subtotal) => (subtotal < 500 ? 95 : -10)))).toBeNull();
      const large = orders(200, 150_000, 400_000, (subtotal) => (subtotal < 200_000 ? 0 : 900));
      expect(suggestedShippingThreshold(large)).toBeNull();
    });

    it("suggests a threshold for well under 1% of histories whose cost does not depend on order value", () => {
      const costs = [
        (_: number, next: () => number) => 40 + 60 * normal(next),
        (_: number, next: () => number) => (next() < 0.5 ? -10 + 15 * normal(next) : 95 + 30 * normal(next)),
        (_: number, next: () => number) => (next() < 0.8 ? 0 : 400) + 10 * normal(next),
      ];
      const suggested = costs.flatMap((cost, kind) =>
        Array.from({ length: 500 }, (_, seed) => suggestedShippingThreshold(history(1_000 * kind + seed, cost))),
      );
      expect(suggested).toHaveLength(1_500);
      expect(suggested.filter(Boolean).length).toBeLessThanOrEqual(1);
    });

    it("places a real step at its own threshold or nowhere, never a unit off", () => {
      const at = (seed: number, cost: (subtotal: number, next: () => number) => number) =>
        Array.from({ length: 200 }, (_, i) => suggestedShippingThreshold(history(seed + i, cost))?.thresholdCents);
      const five = at(9_000, (subtotal, next) => (subtotal < 500 ? -10 : 95) + 30 * normal(next));
      const twenty = at(19_000, (subtotal, next) => (subtotal < 2_000 ? 40 : 410) + 40 * normal(next));
      expect(new Set(five.filter(Boolean))).toEqual(new Set([500]));
      expect(new Set(twenty.filter(Boolean))).toEqual(new Set([2_000]));
      expect(five.filter(Boolean).length).toBeGreaterThan(120);
      expect(twenty.filter(Boolean).length).toBeGreaterThan(40);
    });

    // `count` orders each at the given subtotals and cost, ids prefixed by `tag`.
    const at = (tag: string, count: number, subtotal: number, netCents: number) =>
      Array.from({ length: count }, (_, i) => ({ orderId: `${tag}_${i}`, subtotal, netCents }));

    it("suggests nothing when neighboring thresholds split the orders the same way", () => {
      // Nothing between $4 and $8: $5, $6, $7 and $8 fit these orders equally.
      expect(suggestedShippingThreshold([...at("a", 40, 400, 40), ...at("b", 40, 800, 80)])).toBeNull();
      const gap = [
        ...at("c", 30, 350, 50),
        ...at("d", 30, 400, 50),
        ...at("e", 30, 750, 150),
        ...at("f", 30, 800, 150),
      ];
      expect(suggestedShippingThreshold(gap)).toBeNull();
      // Orders at $4.99 and $5.00 pin it exactly.
      const exact = [
        ...orders(60, 300, 477, () => 10),
        ...at("g", 20, 499, 10),
        ...at("h", 20, 500, 120),
        ...orders(60, 520, 992, () => 120),
      ];
      expect(suggestedShippingThreshold(exact)).toMatchObject({ thresholdCents: 500 });
    });

    it("suggests nothing when the orders it searched and the orders it held out place the step apart", () => {
      const pool = Array.from({ length: 4_000 }, (_, i) => `ord_${i}`);
      const [first, second] = [0, 1].map((half) => pool.filter((id) => evidenceHalf(id) === half).slice(0, 200));
      const steps = (one: number, other: number) =>
        [first!, second!].flatMap((ids, half) =>
          ids.map((orderId, i) => {
            const subtotal = 300 + i * 3;
            return { orderId, subtotal, netCents: subtotal < (half ? other : one) ? 0 : 100 };
          }),
        );
      expect(suggestedShippingThreshold(steps(500, 600))).toBeNull();
      expect(suggestedShippingThreshold(steps(600, 500))).toBeNull();
      expect(suggestedShippingThreshold(steps(500, 500))).toMatchObject({ thresholdCents: 500 });
    });

    it("keeps each order in its half however orders arrive", () => {
      const ids = Array.from({ length: 10_000 }, (_, i) => `ord_${i}`);
      const first = ids.filter((id) => evidenceHalf(id) === 0).length;
      expect(first).toBeGreaterThan(4_800);
      expect(first).toBeLessThan(5_200);
      const step = (subtotal: number, next: () => number) => (subtotal < 500 ? -10 : 95) + 30 * normal(next);
      for (const seed of [9_001, 9_002, 9_003]) {
        const orders = history(seed, step);
        const suggestion = suggestedShippingThreshold(orders);
        // The order the orders come in, or one more order first, never moves another order's half.
        expect(suggestedShippingThreshold([...orders].reverse())).toEqual(suggestion);
        expect(suggestion?.thresholdCents).toBe(500);
        // A new order far from the step changes the averages the rule uses, not where the step is.
        const added = [{ orderId: "ord_new", subtotal: 50_000, netCents: 0 }, ...orders];
        expect(suggestedShippingThreshold(added)?.thresholdCents).toBe(500);
      }
    });
  });
});
