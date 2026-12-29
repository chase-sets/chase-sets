import { describe, expect, it } from "vitest";
import type { PostageOperationAuthority } from "../../shipments/read-model/postage-operation-authority";
import {
  returnLabelBasis,
  returnLabelDigest,
  returnLabelGone,
  returnLabelKey,
  returnLabelRequest,
  returnLabelState,
  returnLabelTarget,
} from "./return-label";

const buyer = {
  name: "Synthetic Buyer",
  line1: "9 Buyer Way",
  city: "Denver",
  state: "CO",
  postalCode: "80202",
  country: "US" as const,
};
const seller = {
  name: "Synthetic Seller",
  line1: "2 Test St",
  city: "Austin",
  state: "TX",
  postalCode: "78701",
  country: "US",
};
const plan = (...packages: object[]) =>
  ({ channelFulfillmentRecordId: "cfr_1", packagePlan: { packageCount: packages.length, packages } }) as never;
const letter = { lengthInches: 6, widthInches: 3.5, heightInches: 0.1, weightOunces: 1 };

describe("a return label", () => {
  it("goes from the buyer to the seller as a tracked parcel no smaller than USPS takes", () => {
    expect(returnLabelRequest(plan(letter), buyer, seller)).toMatchObject({
      serviceLevel: "GroundAdvantage",
      insuranceAmount: null,
      deliveryConfirmation: null,
      sender: { name: "Synthetic Buyer", street1: "9 Buyer Way", postalCode: "80202" },
      recipient: { name: "Synthetic Seller", street1: "2 Test St", postalCode: "78701" },
      package: { mailpieceClass: "parcel", lengthInches: 6, widthInches: 4, heightInches: 0.75, weightOunces: 4 },
    });
    const box = { lengthInches: 12, widthInches: 9, heightInches: 4, weightOunces: 40 };
    expect(returnLabelRequest(plan(box), buyer, seller)?.package).toEqual({ mailpieceClass: "parcel", ...box });
  });

  it("is not made for an order whose one package is not known or is too heavy", () => {
    expect(returnLabelRequest(plan(), buyer, seller)).toBeNull();
    expect(returnLabelRequest(plan(letter, letter), buyer, seller)).toBeNull();
    expect(returnLabelRequest(plan({ ...letter, weightOunces: 1_121 }), buyer, seller)).toBeNull();
  });

  it("names a confirmation by its seller and attempt, and its target by the labels the order had", () => {
    expect(returnLabelKey("acc_1", "a")).toBe(returnLabelKey("acc_1", "a"));
    expect(returnLabelKey("acc_1", "a")).not.toBe(returnLabelKey("acc_1", "b"));
    expect(returnLabelKey("acc_1", "a")).not.toBe(returnLabelKey("acc_2", "a"));
    expect(returnLabelBasis(["pop_1", "pop_2"])).toBe(returnLabelBasis(["pop_2", "pop_1"]));
    expect(returnLabelBasis([])).not.toBe(returnLabelBasis(["pop_1"]));
    // It is never the target an order's own label holds.
    expect(returnLabelTarget("cfr_1", "production", "b")).toBe("return:cfr_1:production:b");
  });

  it("is a different review when the order, an address, the parcel, the price or its labels change", () => {
    const reviewed = { recordId: "cfr_1", inputs: "i", amountCents: 499, currency: "USD", basis: "b" };
    const changes = [{ recordId: "cfr_2" }, { inputs: "j" }, { amountCents: 500 }, { basis: "c" }];
    expect(
      new Set([reviewed, ...changes.map((change) => ({ ...reviewed, ...change }))].map(returnLabelDigest)).size,
    ).toBe(5);
  });

  it.each([
    [
      "claimed now",
      { status: "invoking", claim_token: "c", claim_expires_at: "2026-12-28T12:01:00.000Z" },
      null,
      "buying",
    ],
    [
      "claimed by a request that stopped",
      { status: "invoking", claim_token: "c", claim_expires_at: "2026-12-28T11:59:00.000Z" },
      null,
      "checking",
    ],
    ["of unknown outcome", { status: "ambiguous" }, null, "checking"],
    ["bought and not charged", { status: "provider-succeeded" }, null, "checking"],
    ["bought", { status: "effect-applied" }, null, "bought"],
    ["asked to be voided", { status: "effect-applied" }, "reserved", "voiding"],
    ["taken back", { status: "effect-applied" }, "provider-succeeded", "refunding"],
    ["refunded", { status: "effect-applied" }, "effect-applied", "refunded"],
    ["not taken back", { status: "effect-applied" }, "failed-safe", "refused"],
    ["a test, whatever the answer", { status: "effect-applied", provider_mode: "test" }, "failed-safe", "voided"],
  ] as const)("stands as it is known when %s", (_name, purchase, asked, state) => {
    const row = {
      provider_mode: "production",
      claim_token: null,
      claim_expires_at: null,
      closed_reason: null,
      created_at: "2026-12-28T11:58:00.000Z",
      ...purchase,
    } as unknown as PostageOperationAuthority;
    const found = returnLabelState(
      row,
      asked ? ({ status: asked } as PostageOperationAuthority) : undefined,
      new Date("2026-12-28T12:00:00.000Z"),
    );
    expect(found).toBe(state);
    // Only one given back for good leaves room for another. A refused one still works.
    expect(returnLabelGone(found)).toBe(["refunding", "refunded", "voided"].includes(state));
  });
});
