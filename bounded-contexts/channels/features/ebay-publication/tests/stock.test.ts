import { describe, expect, it } from "vitest";
import { ebayQuantityToShow, ebayStockChecks, weighEbaySales, type EbaySalesLedger } from "../domain/stock";

const now = new Date("2026-12-22T12:00:00Z");
const ledger = (changes: Partial<EbaySalesLedger> = {}): EbaySalesLedger => ({
  base: 0,
  counted: 0,
  open: 0,
  unexplained: null,
  ...changes,
});

describe("eBay's sold count", () => {
  it("holds back units eBay sold before their order was read, once each", () => {
    expect(weighEbaySales(ledger({ base: 4 }), 4, now)).toMatchObject({ unread: 0, known: true });
    expect(weighEbaySales(ledger({ base: 4 }), 6, now)).toMatchObject({
      unread: 2,
      ledger: { unexplained: { quantity: 2, since: now } },
    });
    // The orders arrive: first still open, then taken out of stock.
    expect(weighEbaySales(ledger({ base: 4, open: 2 }), 6, now)).toMatchObject({ unread: 2 });
    expect(weighEbaySales(ledger({ base: 4, counted: 2 }), 6, now)).toMatchObject({
      unread: 0,
      ledger: { unexplained: null },
    });
  });

  it("holds back a sale that was read before eBay's count moved", () => {
    expect(weighEbaySales(ledger({ base: 4, open: 1 }), 4, now)).toMatchObject({ unread: 1, known: true });
  });

  it("stops waiting for an order that never comes", () => {
    const since = new Date(now.getTime() - ebayStockChecks.unexplainedForMs);
    const almost = new Date(since.getTime() + 1);
    expect(weighEbaySales(ledger({ unexplained: { quantity: 1, since: almost } }), 1, now)).toMatchObject({
      unread: 1,
      ledger: { base: 0, unexplained: { quantity: 1, since: almost } },
    });
    expect(weighEbaySales(ledger({ unexplained: { quantity: 1, since } }), 1, now)).toMatchObject({
      unread: 0,
      ledger: { base: 1, unexplained: null },
    });
    // One that turned up since then gets the same time of its own.
    expect(weighEbaySales(ledger({ unexplained: { quantity: 1, since } }), 3, now)).toMatchObject({
      unread: 2,
      ledger: { base: 1, unexplained: { quantity: 2, since: now } },
    });
  });

  it("does not trust a listing that stopped saying how much it sold", () => {
    expect(weighEbaySales(ledger({ base: 1, open: 1 }), null, now)).toMatchObject({ unread: 1, known: false });
    expect(weighEbaySales(ledger(), null, now)).toMatchObject({ unread: 0, known: true });
  });
});

describe("the quantity eBay shows", () => {
  const show = (wanted: number, available: number | null, unread = 0, known = true) =>
    ebayQuantityToShow({ wanted, available, unread, known });
  it("offers what is left after unread sales", () => {
    expect(show(5, 2)).toBe(5);
    expect(show(5, 3, 2)).toBe(3);
  });
  it("leaves ending the listing to the delist that follows, and never revives a sold-out one", () => {
    expect(show(1, 1, 1)).toBe(1);
    expect(show(1, 0, 1)).toBe(0);
    expect(show(2, 5, 3)).toBe(1);
  });
  it("only ever lowers a listing whose sales are not known", () => {
    expect(show(5, 2, 0, false)).toBe(2);
    expect(show(1, 2, 0, false)).toBe(1);
  });
  it("offers what can be sold when eBay does not say what it shows", () => {
    expect(show(5, null, 2)).toBe(3);
    expect(show(1, null, 1)).toBe(0);
    expect(show(2, null, 0, false)).toBe(2);
  });
});
