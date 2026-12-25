import { allocateMoneyByLargestRemainder, moneyToCents, tryMoneyToCents } from "@chase-sets/primitives/money";
import { assert, closedRequest } from "../../../support/runtime-support/common";
import { marketRateCents, parseReceiptCost, type ReceiptCost } from "./receipt-cost";

/**
 * One cost for all the cards counted in together, in a receipt cost's own terms: a purchase total to share
 * out, or a rate of each card's market value. The rate and the deduction are both stated, never assumed.
 */
export type StockIntakeCost =
  | Readonly<{ kind: "actual" | "estimated"; currencyCode: string; totalAmount: string }>
  | Readonly<{ kind: "market-rate-v2"; rateBps: number; deductionCents: number }>;

/** The part of a line its share of the cost depends on. */
export type StockIntakeCostLine = Readonly<{
  quantity: number;
  /** The market value of one copy as the seller was shown it; null when the card has none. */
  marketUnitAmount?: string | null | undefined;
}>;

export function parseStockIntakeCost(value: unknown): StockIntakeCost {
  const { kind } = closedRequest(value, ["kind", "currencyCode", "totalAmount", "rateBps", "deductionCents"]);
  if (kind === "market-rate-v2") {
    const { rateBps, deductionCents } = closedRequest(value, ["kind", "rateBps", "deductionCents"]);
    assert(rateBps !== undefined && deductionCents !== undefined, "Send both the rate and the deduction.");
    parseReceiptCost({ kind, rateBps, deductionCents, marketUnitAmount: "0.01" });
    return { kind, rateBps: rateBps as number, deductionCents: deductionCents as number };
  }
  const total = parseReceiptCost(value);
  assert("totalAmount" in total, "Send a total cost or a rate of market value.");
  assert(tryMoneyToCents(total.totalAmount) !== null, "The total cost cannot be below zero.");
  return total;
}

/** A market value is an amount above zero, or null for a card without one. */
export function parseMarketUnitAmount(value: unknown): string | null {
  if (value === null) return null;
  const cents = typeof value === "string" ? tryMoneyToCents(value) : null;
  assert(cents !== null && cents > 0n, "Send a market value above zero, or null when the card has none.");
  return value as string;
}

/** A total is shared by market value when every card has one, and otherwise the same for every copy. */
export function stockIntakeCostBasis(lines: readonly StockIntakeCostLine[]): "market-value" | "quantity" {
  return lines.every((line) => line.marketUnitAmount != null) ? "market-value" : "quantity";
}

/**
 * What each line's receipt records, in line order. The shares of a total add up to it to the cent. A rate says
 * nothing about a card without a market value, so that card's cost stays unknown. Its deduction takes no more
 * than the card's share, so no copy costs less than nothing.
 */
export function stockIntakeReceiptCosts(
  lines: readonly StockIntakeCostLine[],
  cost: StockIntakeCost,
): readonly ReceiptCost[] {
  if (cost.kind === "market-rate-v2") {
    return lines.map(({ marketUnitAmount }) => {
      if (marketUnitAmount == null) return { kind: "unknown" };
      const share = Number(marketRateCents(marketUnitAmount, cost.rateBps));
      return { ...cost, marketUnitAmount, deductionCents: Math.min(cost.deductionCents, share) };
    });
  }
  const byValue = stockIntakeCostBasis(lines) === "market-value";
  const shares = allocateMoneyByLargestRemainder(
    cost.totalAmount,
    lines.map(({ quantity, marketUnitAmount }) => BigInt(quantity) * (byValue ? moneyToCents(marketUnitAmount!) : 1n)),
  );
  return shares.map((totalAmount) => ({ kind: cost.kind, currencyCode: cost.currencyCode, totalAmount }));
}
