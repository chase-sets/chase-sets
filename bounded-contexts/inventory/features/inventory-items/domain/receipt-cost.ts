import type { InventoryReceiptFact } from "@chase-sets/event-core/public-event-payloads";
import {
  moneyToCents,
  normalizeMoneyAmount,
  normalizeSignedMoneyAmount,
  signedMoneyToCents,
  tryMoneyToCents,
  trySignedMoneyToCents,
} from "@chase-sets/primitives/money";
import { assert } from "../../../support/runtime-support/common";

export type ReceiptEntry = Readonly<{
  receiptId: string;
  entryId: string;
  correctsEntryId: string | null;
  recordedAt: string;
  receipt: InventoryReceiptFact;
}>;

export type ReceiptCost =
  | Readonly<{ kind: "unknown" }>
  | Readonly<{ kind: "actual"; currencyCode: string; unitAmount: string }>
  | Readonly<{ kind: "actual" | "estimated"; currencyCode: string; totalAmount: string }>
  | Readonly<{ kind: "market-rate-v2"; marketUnitAmount: string; rateBps?: number; deductionCents?: number }>;

export function parseReceiptCost(value: unknown): Required<ReceiptCost> {
  const invalid = "Invalid receipt cost.";
  assert(typeof value === "object" && value !== null && !Array.isArray(value), invalid);
  const input = value as Record<string, unknown>;
  const only = (...keys: string[]) =>
    assert(
      Object.keys(input).every((key) => keys.includes(key)),
      invalid,
    );
  const { kind, currencyCode, totalAmount, unitAmount, marketUnitAmount } = input;
  if (kind === "unknown") {
    only("kind");
    return { kind };
  }
  if (kind === "market-rate-v2") {
    only("kind", "marketUnitAmount", "rateBps", "deductionCents");
    const { rateBps = 7500, deductionCents = 30 } = input;
    assert(typeof marketUnitAmount === "string" && tryMoneyToCents(marketUnitAmount) !== null, invalid);
    assert(typeof rateBps === "number" && Number.isSafeInteger(rateBps) && rateBps >= 0 && rateBps <= 10000, invalid);
    assert(typeof deductionCents === "number" && Number.isSafeInteger(deductionCents) && deductionCents >= 0, invalid);
    return { kind, marketUnitAmount: normalizeMoneyAmount(marketUnitAmount), rateBps, deductionCents };
  }
  assert(typeof currencyCode === "string" && /^[A-Z]{3}$/.test(currencyCode), invalid);
  if (kind === "actual" && unitAmount !== undefined) {
    only("kind", "currencyCode", "unitAmount");
    assert(typeof unitAmount === "string" && tryMoneyToCents(unitAmount) !== null, invalid);
    return { kind, currencyCode, unitAmount: normalizeMoneyAmount(unitAmount) };
  }
  only("kind", "currencyCode", "totalAmount");
  assert(kind === "actual" || kind === "estimated", invalid);
  assert(typeof totalAmount === "string" && trySignedMoneyToCents(totalAmount) !== null, invalid);
  return { kind, currencyCode, totalAmount: normalizeSignedMoneyAmount(totalAmount) };
}

/** The first |remainder| units get one extra cent of the total's sign.
 * Two runs suffice even for very large receipts; never expand per unit. */
function allocate(total: bigint, quantity: number) {
  const base = total / BigInt(quantity);
  const remainder = Number(total % BigInt(quantity));
  const first = Math.abs(remainder);
  return [
    ...(first ? [{ quantity: first, unitCents: String(base + BigInt(Math.sign(remainder))) }] : []),
    { quantity: quantity - first, unitCents: String(base) },
  ];
}

/** A rate of one copy's market value, to the nearest cent. */
export function marketRateCents(marketUnitAmount: string, rateBps: number): bigint {
  return (moneyToCents(marketUnitAmount) * BigInt(rateBps) + 5000n) / 10000n;
}

export function receiptFact(quantity: number, input: ReceiptCost = { kind: "unknown" }): InventoryReceiptFact {
  assert(Number.isSafeInteger(quantity) && quantity > 0, "Invalid receipt quantity.");
  const cost = parseReceiptCost(input);
  if (cost.kind === "unknown") {
    return { quantity, status: "unknown", currencyCode: null, totalCents: null, allocation: [] };
  }
  if (cost.kind === "market-rate-v2") {
    const { marketUnitAmount, rateBps, deductionCents } = cost;
    const unit = marketRateCents(marketUnitAmount, rateBps) - BigInt(deductionCents);
    const total = unit * BigInt(quantity);
    return {
      quantity,
      status: "estimated",
      currencyCode: "USD",
      totalCents: String(total),
      allocation: allocate(total, quantity),
      estimate: { preset: cost.kind, marketUnitAmount, rateBps, deductionCents },
    };
  }
  const total =
    "unitAmount" in cost ? moneyToCents(cost.unitAmount) * BigInt(quantity) : signedMoneyToCents(cost.totalAmount);
  return {
    quantity,
    status: cost.kind,
    currencyCode: cost.currencyCode,
    totalCents: String(total),
    allocation: allocate(total, quantity),
  };
}
