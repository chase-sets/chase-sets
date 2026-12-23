import { describe, expect, it } from "vitest";
import { showsChange } from "../api/resume-listings";
import { needsSeller, unconfirmedHold } from "../domain/staged-hold";
import type { OutboundOperationRecord } from "../domain/contracts";

const change = (quantity: number, amountMinor = 250) =>
  ({ payload: { kind: "draft", draft: { quantity, price: { amountMinor, currency: "USD" } } } }) as Pick<
    OutboundOperationRecord,
    "payload"
  >;
const delist = { payload: { kind: "delist", delist: {} } } as Pick<OutboundOperationRecord, "payload">;
const row = { quantity: 3, pendingDelta: 0, priceAmountMinor: 250, currency: "USD" };

describe("showsChange", () => {
  it("needs the exact quantity and price, with nothing still waiting", () => {
    expect(showsChange(change(3), row)).toBe(true);
    expect(showsChange(change(2), row)).toBe(false);
    expect(showsChange(change(3, 251), row)).toBe(false);
    expect(showsChange(change(3), { ...row, priceAmountMinor: null })).toBe(false);
    expect(showsChange(change(3), { ...row, currency: "CAD" })).toBe(false);
    expect(showsChange(change(3), { ...row, pendingDelta: 1 })).toBe(false);
  });

  it("needs nothing left for sale once a listing was withdrawn, whatever its price", () => {
    expect(showsChange(delist, { ...row, quantity: 0, priceAmountMinor: null })).toBe(true);
    expect(showsChange(delist, { ...row, quantity: 0, pendingDelta: -1 })).toBe(false);
    expect(showsChange(delist, row)).toBe(false);
  });
});

describe("unconfirmedHold", () => {
  it("asks nothing while Chase Sets is still checking", () => {
    expect(unconfirmedHold({ reason: "checking", listings: 2, titles: ["Umbreon", "Espeon"] })).toEqual({
      heldListings: 2,
      summary: "2 listings on hold. TCGplayer didn't confirm Chase Sets' last change.",
      nextAction: "We'll check your Live inventory and continue automatically.",
    });
    expect(needsSeller("checking")).toBe(false);
  });

  it("names a few listings to look at once trying again didn't help", () => {
    expect(unconfirmedHold({ reason: "unconfirmed", listings: 5, titles: ["Umbreon", "Espeon", "Jolteon"] })).toEqual({
      heldListings: 5,
      summary:
        "5 listings on hold. TCGplayer still hasn't confirmed Chase Sets' last change. Umbreon, Espeon, Jolteon, 2 more.",
      nextAction: "Check these listings on TCGplayer. We'll keep trying once a day.",
    });
    expect(unconfirmedHold({ reason: "unconfirmed", listings: 1, titles: [] })).toMatchObject({
      summary: "1 listing on hold. TCGplayer still hasn't confirmed Chase Sets' last change.",
      nextAction: "Check this listing on TCGplayer. We'll keep trying once a day.",
    });
    expect(needsSeller("unconfirmed")).toBe(true);
  });
});
