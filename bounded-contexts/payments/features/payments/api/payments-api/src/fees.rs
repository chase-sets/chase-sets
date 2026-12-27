//! What paying costs a buyer: `marketplaceCheckoutFeePolicy` over the policy Commercial Terms has in
//! force.

use chase_sets_api_mounts::{
    Answer, Failed, money,
    rows::{Bind, all, unread},
};
use chase_sets_commercial_terms_public_fee_windows::Policy;
use chase_sets_event_store::{Pool, now};
use serde_json::{Value, json};

const IN_FORCE: &str = "\
SELECT value, effective_from
FROM platform_policy_documents
WHERE policy_key = $1
  AND status = 'active'
  AND effective_from <= $2::timestamptz
  AND (effective_until IS NULL OR $2::timestamptz < effective_until)
ORDER BY effective_from DESC, updated_at DESC, document_id DESC
LIMIT 1";

/// `DEFAULT_MARKETPLACE_CHECKOUT_FEE_EFFECTIVE_AT`: since when the launch policy holds.
pub(crate) const LAUNCHED_AT: &str = "2026-05-03T00:00:00.000Z";
/// `MARKETPLACE_CHECKOUT_FEE_QUOTE_FORMAT_VERSION`
pub(crate) const VERSION: &str = "marketplace-checkout-fee-v1";
/// `marketplaceCheckoutFeePaymentMethodCategories`
pub(crate) const METHODS: [&str; 3] = ["card", "bank-account", "platform-credit"];

/// Reads Commercial Terms' database.
pub async fn policy(terms: &Pool) -> Result<Answer, Failed> {
    let (policy, now) = (Policy::Checkout, now());
    let binds = [Bind::Text(policy.key()), Bind::Text(&now)];
    let found = all(terms, IN_FORCE, &binds).await?.into_iter().next();
    let (value, since) = match found {
        None => (policy.launch(), LAUNCHED_AT.into()),
        Some(mut row) => {
            let value = row.remove("value").ok_or_else(unread)?;
            let value = policy.decode(value).map_err(|_| {
                Failed(format!("the active {} policy cannot be read", policy.key()))
            })?;
            (value, row.remove("effective_from").ok_or_else(unread)?)
        }
    };
    Ok(Answer::ok(published(&value, since)?))
}

fn published(policy: &Value, since: Value) -> Result<Value, Failed> {
    let base = &policy["base"];
    let methods = METHODS.iter().map(|method| adjusted(policy, method));
    Ok(json!({
        "policy_version": VERSION,
        "effective_at": since,
        "enabled_jurisdictions": policy["enabledJurisdictions"],
        "base": {
            "percentage_bps": base["percentageBps"],
            "fixed_amount": base["fixedAmount"],
        },
        "method_adjustments": methods.collect::<Result<Vec<_>, _>>()?,
        "unsupported_methods_default": "no-positive-fee",
        "quote_audit": {
            "confirmation_required": true,
            "stale_response_code": 409,
            "stale_response_error": "fee_quote_stale",
            "snapshot_fields": [
                "marketplace_checkout_fee_amount",
                "marketplace_checkout_fee_policy_version",
                "marketplace_checkout_fee_quote_fingerprint",
                "payment_method_category",
            ],
        },
    }))
}

/// `resolveMarketplaceCheckoutFeeMethodTerms`: no method ever costs less than nothing.
fn adjusted(policy: &Value, method: &str) -> Result<Value, Failed> {
    let mut adjustments = policy["methodAdjustments"].as_array().into_iter().flatten();
    let adjustment = adjustments.find(|one| one["paymentMethodCategory"] == method);
    let told = |field: &str| adjustment.map(|one| &one[field]);
    let bps_delta = told("percentageBpsDelta").map_or(Some(0), Value::as_i64);
    let bps_delta = bps_delta.ok_or_else(unread)?;
    let fixed_delta = told("fixedAmountDelta").map_or(Some("0.00"), Value::as_str);
    let fixed_delta = fixed_delta.ok_or_else(unread)?;
    let base = &policy["base"];
    let bps = base["percentageBps"].as_i64().ok_or_else(unread)?;
    let fixed = base["fixedAmount"].as_str().and_then(money::cents);
    let fixed = fixed.ok_or_else(unread)?;
    let fixed = fixed + money::cents(fixed_delta).ok_or_else(unread)?;
    Ok(json!({
        "payment_method_category": method,
        "percentage_bps_delta": bps_delta,
        "fixed_amount_delta": fixed_delta,
        "resulting_percentage_bps": (bps + bps_delta).max(0),
        "resulting_fixed_amount": money::amount(fixed.max(0)),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_launch_policy_costs_nothing_for_credit() {
        let told = published(&Policy::Checkout.launch(), LAUNCHED_AT.into()).unwrap();
        let terms = |at: usize| {
            let one = &told["method_adjustments"][at];
            let fixed = one["resulting_fixed_amount"].as_str().unwrap();
            (one["resulting_percentage_bps"].as_i64().unwrap(), fixed)
        };
        assert_eq!(terms(0), (290, "0.30"));
        assert_eq!(terms(1), (50, "0.00"));
        assert_eq!(terms(2), (0, "0.00"));
        assert_eq!(told["base"]["fixed_amount"], "0.30");
    }

    #[test]
    fn a_method_without_an_adjustment_costs_the_base() {
        let policy = json!({
            "enabledJurisdictions": ["US"],
            "base": { "percentageBps": 100, "fixedAmount": "0.10" },
            "methodAdjustments": [{
                "paymentMethodCategory": "card", "percentageBpsDelta": -200, "fixedAmountDelta": "-0.05",
            }],
        });
        assert_eq!(
            adjusted(&policy, "card").unwrap(),
            json!({
                "payment_method_category": "card",
                "percentage_bps_delta": -200,
                "fixed_amount_delta": "-0.05",
                "resulting_percentage_bps": 0,
                "resulting_fixed_amount": "0.05",
            })
        );
        assert_eq!(
            adjusted(&policy, "bank-account").unwrap(),
            json!({
                "payment_method_category": "bank-account",
                "percentage_bps_delta": 0,
                "fixed_amount_delta": "0.00",
                "resulting_percentage_bps": 100,
                "resulting_fixed_amount": "0.10",
            })
        );
    }
}
