import { describe, expect, it } from "vitest";
import {
  parseMarketUnitAmount,
  parseStockIntakeCost,
  stockIntakeCostBasis,
  stockIntakeReceiptCosts,
  type StockIntakeCost,
  type StockIntakeCostLine,
} from "./intake-cost";
import { receiptFact } from "./receipt-cost";
import { soldStockCosts, type StockMovement } from "./sold-stock-cost";

const total = (totalAmount: string): StockIntakeCost => ({ kind: "actual", currencyCode: "USD", totalAmount });
const rate = (rateBps: number): StockIntakeCost => ({ kind: "market-rate-v2", rateBps, deductionCents: 0 });
const facts = (lines: readonly StockIntakeCostLine[], cost: StockIntakeCost) =>
  stockIntakeReceiptCosts(lines, cost).map((receiptCost, index) => receiptFact(lines[index]!.quantity, receiptCost));
/** The cost of every copy, in line order. */
const copies = (lines: readonly StockIntakeCostLine[], cost: StockIntakeCost) =>
  facts(lines, cost).flatMap(({ allocation }) =>
    allocation.flatMap((run) => Array.from({ length: run.quantity }, () => Number(run.unitCents))),
  );
const sum = (cents: readonly number[]) => cents.reduce((left, right) => left + right, 0);

describe("one total for many cards", () => {
  it("costs every copy the same, to within a cent, when a card has no market value", () => {
    const lines = [
      { quantity: 3, marketUnitAmount: "90.00" },
      { quantity: 3 },
      { quantity: 1, marketUnitAmount: null },
    ];
    expect(stockIntakeCostBasis(lines)).toBe("quantity");
    const cents = copies(lines, total("10.00"));
    expect(sum(cents)).toBe(1000);
    expect([Math.min(...cents), Math.max(...cents)]).toEqual([142, 143]);
  });

  it("shares by market value when every card has one", () => {
    const lines = [
      { quantity: 1, marketUnitAmount: "16.00" },
      { quantity: 2, marketUnitAmount: "2.00" },
    ];
    expect(stockIntakeCostBasis(lines)).toBe("market-value");
    expect(stockIntakeReceiptCosts(lines, total("10.00"))).toEqual([
      { kind: "actual", currencyCode: "USD", totalAmount: "8.00" },
      { kind: "actual", currencyCode: "USD", totalAmount: "2.00" },
    ]);
  });

  it("neither loses nor adds a cent, however uneven the cards are", () => {
    for (let round = 1; round <= 300; round += 1) {
      const lines = Array.from({ length: (round % 9) + 1 }, (_, index) => ({
        quantity: ((round * (index + 3)) % 17) + 1,
        marketUnitAmount: round % 2 ? `${(round * (index + 7)) % 41}.0${(index % 9) + 1}` : null,
      }));
      const cents = (round * 7919) % 100_003;
      const amount = `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
      const found = copies(lines, total(amount));
      expect(sum(found), `round ${round}`).toBe(cents);
      expect(found, `round ${round}`).toHaveLength(sum(lines.map(({ quantity }) => quantity)));
      if (round % 2 === 0) expect(Math.max(...found) - Math.min(...found)).toBeLessThanOrEqual(1);
    }
  });

  it("shares a total smaller than the number of copies, and a total of nothing", () => {
    expect(copies([{ quantity: 2 }, { quantity: 3 }], total("0.02"))).toEqual([1, 0, 1, 0, 0]);
    expect(facts([{ quantity: 2 }], total("0.00"))).toMatchObject([{ status: "actual", totalCents: "0" }]);
  });

  it("reaches the copies sold oldest first without losing a cent", () => {
    const [first, second] = facts([{ quantity: 3 }, { quantity: 4 }], total("10.00"));
    const sale = (eventId: string): StockMovement => ({ eventId, quantity: -1, receipt: null });
    const sold = (receipt: typeof first, quantity: number) => {
      const sales = Array.from({ length: quantity }, (_, index) => sale(`sale_${index}`));
      const costs = soldStockCosts(
        [{ eventId: "in", quantity, receipt: receipt! }, ...sales],
        new Set(sales.map(({ eventId }) => eventId)),
      );
      return [...costs.values()].map(({ cents }) => Number(cents));
    };
    expect(sum([...sold(first, 3), ...sold(second, 4)])).toBe(1000);
  });
});

describe("a rate of market value", () => {
  it("is an estimate of each copy, rounded to the cent", () => {
    expect(facts([{ quantity: 2, marketUnitAmount: "1.99" }], rate(7000))).toEqual([
      {
        quantity: 2,
        status: "estimated",
        currencyCode: "USD",
        totalCents: "278",
        allocation: [{ quantity: 2, unitCents: "139" }],
        estimate: { preset: "market-rate-v2", marketUnitAmount: "1.99", rateBps: 7000, deductionCents: 0 },
      },
    ]);
  });

  it("costs a copy nothing, not less, when the deduction is more than its share", () => {
    const lines = [
      { quantity: 3, marketUnitAmount: "1.00" },
      { quantity: 1, marketUnitAmount: "10.00" },
    ];
    expect(facts(lines, { kind: "market-rate-v2", rateBps: 7000, deductionCents: 100 })).toMatchObject([
      {
        status: "estimated",
        totalCents: "0",
        allocation: [{ quantity: 3, unitCents: "0" }],
        estimate: { rateBps: 7000, deductionCents: 70 },
      },
      { status: "estimated", totalCents: "600", estimate: { rateBps: 7000, deductionCents: 100 } },
    ]);
  });

  it("leaves the cost of a card without a market value unknown, never zero", () => {
    expect(facts([{ quantity: 2, marketUnitAmount: null }], rate(7000))).toMatchObject([
      { status: "unknown", totalCents: null, allocation: [] },
    ]);
  });
});

describe("what a cost may be", () => {
  it("takes a total or a stated rate", () => {
    expect(parseStockIntakeCost({ kind: "actual", currencyCode: "USD", totalAmount: "10" })).toEqual(total("10.00"));
    expect(parseStockIntakeCost(rate(7250))).toEqual(rate(7250));
  });

  it.each([
    ["nothing", undefined],
    ["an unknown kind", { kind: "guess" }],
    ["an unknown cost", { kind: "unknown" }],
    ["a cost per copy", { kind: "actual", currencyCode: "USD", unitAmount: "1.00" }],
    ["a total below zero", { kind: "actual", currencyCode: "USD", totalAmount: "-1.00" }],
    ["a total that is not money", { kind: "actual", currencyCode: "USD", totalAmount: "ten" }],
    ["a total without its currency", { kind: "actual", totalAmount: "1.00" }],
    ["a total and a rate", { ...total("1.00"), rateBps: 7000 }],
    ["a rate without its deduction", { kind: "market-rate-v2", rateBps: 7000 }],
    ["a rate above the market value", { kind: "market-rate-v2", rateBps: 10_001, deductionCents: 0 }],
    ["part of a hundredth of a percent", { kind: "market-rate-v2", rateBps: 70.5, deductionCents: 0 }],
  ])("refuses %s", (_name, value) => {
    expect(() => parseStockIntakeCost(value)).toThrow();
  });

  it("takes a market value above zero, or none", () => {
    expect([parseMarketUnitAmount("0.01"), parseMarketUnitAmount(null)]).toEqual(["0.01", null]);
    for (const value of ["0.00", "-1.00", "abc", 1, undefined]) expect(() => parseMarketUnitAmount(value)).toThrow();
  });
});
