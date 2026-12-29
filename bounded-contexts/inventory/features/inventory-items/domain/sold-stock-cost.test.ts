import { describe, expect, it } from "vitest";
import { receiptFact } from "./receipt-cost";
import { soldStockCosts, type StockMovement } from "./sold-stock-cost";

const received = (eventId: string, quantity: number, totalAmount?: string, kind: "actual" | "estimated" = "actual") =>
  ({
    eventId,
    quantity,
    receipt: receiptFact(quantity, totalAmount ? { kind, currencyCode: "USD", totalAmount } : { kind: "unknown" }),
  }) satisfies StockMovement;
const left = (eventId: string, quantity: number): StockMovement => ({ eventId, quantity: -quantity, receipt: null });
const cost = (movements: readonly StockMovement[], ...asked: string[]) =>
  Object.fromEntries(soldStockCosts(movements, new Set(asked)));

describe("sold stock cost", () => {
  it("takes the oldest stock first, across receipts", () => {
    expect(
      cost([received("a", 2, "2.00"), received("b", 3, "9.00"), left("s1", 1), left("s2", 3)], "s1", "s2"),
    ).toEqual({
      s1: { cents: "100", estimated: false },
      s2: { cents: "700", estimated: false },
    });
  });

  it("gives every cent of a receipt to exactly one unit", () => {
    const sales = [left("s1", 1), left("s2", 1), left("s3", 1)];
    expect(
      Object.values(cost([received("a", 3, "1.00"), ...sales], "s1", "s2", "s3")).map(({ cents }) => cents),
    ).toEqual(["34", "33", "33"]);
  });

  it("uses up stock that left for another reason before a later sale", () => {
    expect(
      cost([received("a", 1, "1.00"), received("b", 1, "5.00"), left("damaged", 1), left("sale", 1)], "sale"),
    ).toEqual({
      sale: { cents: "500", estimated: false },
    });
  });

  it("does not know the cost of a sale when any of its units has none recorded", () => {
    const stock = [received("a", 1, "1.00"), received("b", 1), received("c", 1, "3.00")];
    expect(cost([...stock, left("s1", 2), left("s2", 1)], "s1", "s2")).toEqual({
      s1: { cents: null, estimated: false },
      s2: { cents: "300", estimated: false },
    });
  });

  it("says when any unit's cost is an estimate, and takes a foreign cost as not known", () => {
    const foreign: StockMovement = {
      eventId: "eur",
      quantity: 1,
      receipt: receiptFact(1, { kind: "actual", currencyCode: "EUR", unitAmount: "4.00" }),
    };
    expect(
      cost(
        [received("a", 1, "1.00"), received("b", 1, "2.00", "estimated"), foreign, left("s1", 2), left("s2", 1)],
        "s1",
        "s2",
      ),
    ).toEqual({ s1: { cents: "300", estimated: true }, s2: { cents: null, estimated: false } });
  });

  it("does not know the cost of more units than were ever received", () => {
    expect(cost([received("a", 1, "1.00"), left("s1", 2)], "s1")).toEqual({ s1: { cents: null, estimated: false } });
  });
});
