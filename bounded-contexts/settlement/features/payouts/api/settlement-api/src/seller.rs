//! Why a payout failed, as its seller is told: `payouts/domain/seller-failure.ts`. The provider's
//! codes and words are for operators only.

use serde_json::Value;

/// Reasons Settlement writes itself. Any other `failure_reason` came from the provider.
pub const OWN: [&str; 2] = [
    "Payout was not sent.",
    "Payout account details need review.",
];

const CLOSED: &str = "The bank account is closed.";
const FROZEN: &str = "The bank account is frozen.";
const OUTDATED: &str = "The bank account is no longer valid.";
const MISMATCHED: &str = "The bank couldn't match the account details.";
const CANNOT_RECEIVE: &str = "The bank account or card can't receive this payout.";
const REFUSED: &str = "The bank didn't accept the payout.";
const UNEXPLAINED: &str = "The bank or Stripe didn't complete the payout.";

/// `sellerPayoutFailureReason`, or None when nothing says why.
pub fn reason<'a>(
    failure_reason: Option<&'a str>,
    provider_code: Option<&str>,
    provider_message: Option<&str>,
) -> Option<&'a str> {
    let known = match provider_code.unwrap_or_default() {
        "account_closed" => CLOSED,
        "account_frozen" => FROZEN,
        "bank_ownership_changed" => OUTDATED,
        "no_account"
        | "invalid_account_number"
        | "invalid_account_number_length"
        | "incorrect_account_holder_name"
        | "incorrect_account_holder_address"
        | "incorrect_account_holder_tax_id" => MISMATCHED,
        "bank_account_restricted"
        | "incorrect_account_type"
        | "debit_not_authorized"
        | "invalid_currency"
        | "unsupported_card" => CANNOT_RECEIVE,
        "could_not_process" | "declined" => REFUSED,
        _ => {
            if let Some(own) = failure_reason.filter(|reason| OWN.contains(reason)) {
                return Some(own);
            }
            let is_told = [failure_reason, provider_code, provider_message]
                .into_iter()
                .flatten()
                .any(|text| !text.is_empty());
            return is_told.then_some(UNEXPLAINED);
        }
    };
    Some(known)
}

/// `sellerPayout`: a payout as its seller reads it.
pub fn payout(mut payout: Value) -> Value {
    let text = |name: &str| payout[name].as_str();
    let told = reason(
        text("failure_reason"),
        text("provider_failure_code"),
        text("provider_failure_message"),
    );
    let told = told.map(str::to_owned);
    payout["failure_reason"] = told.into();
    for provider in ["provider_failure_code", "provider_failure_message"] {
        payout[provider] = Value::Null;
    }
    if let Some(retry) = payout.get_mut("retry_reason") {
        *retry = Value::Null;
    }
    payout
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_code_that_is_known_says_why() {
        for (code, expected) in [
            ("account_closed", CLOSED),
            ("no_account", MISMATCHED),
            ("unsupported_card", CANNOT_RECEIVE),
            ("declined", REFUSED),
        ] {
            assert_eq!(reason(Some(OWN[0]), Some(code), None), Some(expected));
        }
    }

    #[test]
    fn only_words_of_settlement_itself_are_passed_on() {
        for own in OWN {
            assert_eq!(reason(Some(own), Some("other"), Some("words")), Some(own));
        }
        for (reason_given, code, message) in [
            (Some("The provider's words"), None, None),
            (None, Some("other"), None),
            (Some(""), None, Some("The provider's words")),
        ] {
            assert_eq!(reason(reason_given, code, message), Some(UNEXPLAINED));
        }
        for nothing in [None, Some("")] {
            assert_eq!(reason(nothing, nothing, nothing), None);
        }
    }

    #[test]
    fn a_seller_reads_nothing_the_provider_wrote() {
        let told = payout(json!({
            "status": "failed",
            "provider_failure_code": "account_closed",
            "provider_failure_message": "acct_1 is closed",
            "failure_reason": "acct_1 is closed",
            "retry_reason": "acct_1 is closed",
        }));
        assert_eq!(
            told,
            json!({
                "status": "failed",
                "provider_failure_code": null,
                "provider_failure_message": null,
                "failure_reason": CLOSED,
                "retry_reason": null,
            })
        );
    }
}
