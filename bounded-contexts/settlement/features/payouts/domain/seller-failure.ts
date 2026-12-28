/** What a payout says about its failure. Every field but `failure_reason` holds the provider's own code or words. */
type PayoutFailure = Readonly<{
  failure_reason?: string | null;
  provider_failure_code?: string | null;
  provider_failure_message?: string | null;
  retry_reason?: string | null;
}>;

/** Reasons Settlement writes itself. Anything else in `failure_reason` came from the provider. */
const ownReasons: ReadonlySet<string> = new Set(["Payout was not sent.", "Payout account details need review."]);

const closed = "The bank account is closed.";
const frozen = "The bank account is frozen.";
const outdated = "The bank account is no longer valid.";
const mismatched = "The bank couldn't match the account details.";
const cannotReceive = "The bank account or card can't receive this payout.";
const refused = "The bank didn't accept the payout.";
const unexplained = "The bank or Stripe didn't complete the payout.";

const reasonsByProviderCode: ReadonlyMap<string, string> = new Map([
  ["account_closed", closed],
  ["account_frozen", frozen],
  ["bank_ownership_changed", outdated],
  ["no_account", mismatched],
  ["invalid_account_number", mismatched],
  ["invalid_account_number_length", mismatched],
  ["incorrect_account_holder_name", mismatched],
  ["incorrect_account_holder_address", mismatched],
  ["incorrect_account_holder_tax_id", mismatched],
  ["bank_account_restricted", cannotReceive],
  ["incorrect_account_type", cannotReceive],
  ["debit_not_authorized", cannotReceive],
  ["invalid_currency", cannotReceive],
  ["unsupported_card", cannotReceive],
  ["could_not_process", refused],
  ["declined", refused],
]);

/** Why a payout failed, in words a seller can act on, or null when nothing says why. */
export function sellerPayoutFailureReason(payout: PayoutFailure): string | null {
  const known = reasonsByProviderCode.get(payout.provider_failure_code ?? "");
  if (known) return known;
  if (payout.failure_reason && ownReasons.has(payout.failure_reason)) return payout.failure_reason;
  return payout.failure_reason || payout.provider_failure_code || payout.provider_failure_message ? unexplained : null;
}

/** A payout as its seller reads it. The provider's codes and words stay with operators. */
export function sellerPayout<T extends PayoutFailure>(payout: T): T {
  return {
    ...payout,
    failure_reason: sellerPayoutFailureReason(payout),
    provider_failure_code: null,
    provider_failure_message: null,
    ...("retry_reason" in payout ? { retry_reason: null } : {}),
  };
}
