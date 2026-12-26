import { describe, expect, it } from "vitest";
import { sellerPayout, sellerPayoutFailureReason } from "./seller-failure";

const unexplained = "The bank or Stripe didn't complete the payout.";

describe("why a payout failed, as its seller reads it", () => {
  it.each([
    ["account_closed", "The bank account is closed."],
    ["account_frozen", "The bank account is frozen."],
    ["bank_ownership_changed", "The bank account is no longer valid."],
    // Usually a savings account, which takes no payouts of this kind.
    ["bank_account_restricted", "The bank account or card can't receive this payout."],
    ["no_account", "The bank couldn't match the account details."],
    ["debit_not_authorized", "The bank account or card can't receive this payout."],
    ["declined", "The bank didn't accept the payout."],
    // Stripe's own balance was short, which the seller can do nothing about.
    ["insufficient_funds", unexplained],
    ["a_code_nobody_mapped", unexplained],
  ])("says what %s means", (provider_failure_code, reason) => {
    expect(sellerPayoutFailureReason({ provider_failure_code, failure_reason: "Provider words for acct_123." })).toBe(
      reason,
    );
  });

  it("keeps Settlement's own sentence, and never repeats the provider's", () => {
    expect(sellerPayoutFailureReason({ failure_reason: "Payout was not sent." })).toBe("Payout was not sent.");
    expect(sellerPayoutFailureReason({ failure_reason: "Payout account details need review." })).toBe(
      "Payout account details need review.",
    );
    expect(sellerPayoutFailureReason({ failure_reason: "No such destination: ba_123" })).toBe(unexplained);
    expect(sellerPayoutFailureReason({ provider_failure_message: "No such destination: ba_123" })).toBe(unexplained);
  });

  it("gives no reason when nothing says why", () => {
    expect(sellerPayoutFailureReason({ failure_reason: null, provider_failure_code: null })).toBeNull();
  });

  it("leaves the rest of the payout as it is", () => {
    expect(
      sellerPayout({
        payout_id: "pyo_1",
        provider_status: "failed",
        provider_failure_code: "account_closed",
        provider_failure_message: "Provider words for acct_123.",
        failure_reason: "Provider words for acct_123.",
        retry_reason: "Provider words for acct_123.",
      }),
    ).toEqual({
      payout_id: "pyo_1",
      provider_status: "failed",
      provider_failure_code: null,
      provider_failure_message: null,
      failure_reason: "The bank account is closed.",
      retry_reason: null,
    });
  });
});
