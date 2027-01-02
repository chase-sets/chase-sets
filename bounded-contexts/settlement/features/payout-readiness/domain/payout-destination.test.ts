import { describe, expect, it } from "vitest";
import { samePayoutDestination } from "./payout-destination";

const bank = "ba_1:bank_account:US:usd:4242";
const card = "card_1:card:US:usd:4242";

describe("samePayoutDestination", () => {
  it.each(["new", "validated", "verified", "verification_failed", "tokenized_account_number_deactivated", "errored"])(
    "keeps a bank account the same when the provider moves it to or from %s",
    (status) => {
      expect(samePayoutDestination(`${bank}:unknown`, `${bank}:${status}`)).toBe(true);
      expect(samePayoutDestination(`${bank}:${status}`, `${bank}:new`)).toBe(true);
    },
  );

  it("keeps a card the same", () => {
    expect(samePayoutDestination(`${card}:unknown`, `${card}:unknown`)).toBe(true);
    expect(samePayoutDestination(`${card}:new`, `${card}:unknown`)).toBe(true);
  });

  it.each([
    ["another id", "ba_2:bank_account:US:usd:4242:new"],
    ["another kind", "ba_1:card:US:usd:4242:new"],
    ["another country", "ba_1:bank_account:CA:usd:4242:new"],
    ["another currency", "ba_1:bank_account:US:cad:4242:new"],
    ["other last digits", "ba_1:bank_account:US:usd:6789:new"],
  ])("tells %s apart", (_, other) => {
    expect(samePayoutDestination(`${bank}:new`, other)).toBe(false);
  });

  it.each([
    "ba_1",
    bank,
    `${bank}:`,
    `${bank}:new:more`,
    `v2:${bank}`,
    "ba_1:wallet:US:usd:4242:new",
    ":bank_account:US:usd:4242:new",
  ])("never takes the unknown form %s for the current destination", (stored) => {
    expect(samePayoutDestination(stored, `${bank}:new`)).toBe(false);
    expect(samePayoutDestination(`${bank}:new`, stored)).toBe(false);
    expect(samePayoutDestination(stored, `${stored}x`)).toBe(false);
  });
});
