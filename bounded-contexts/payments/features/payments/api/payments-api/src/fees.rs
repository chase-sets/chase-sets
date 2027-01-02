//! What paying costs a buyer: `marketplaceCheckoutFeePolicy` and `quoteMarketplaceCheckoutFee` over
//! the policy Commercial Terms has in force.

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
pub(crate) const METHODS: [&str; 3] = [CARD, "bank-account", CREDIT];
pub(crate) const CARD: &str = "card";
pub(crate) const CREDIT: &str = "platform-credit";

/// Reads Commercial Terms' database.
pub async fn policy(terms: &Pool) -> Result<Answer, Failed> {
    let (policy, since) = in_force(terms).await?;
    Ok(Answer::ok(published(&policy, since)?))
}

/// The policy, and since when it holds.
pub(crate) async fn in_force(terms: &Pool) -> Result<(Value, Value), Failed> {
    let (policy, now) = (Policy::Checkout, now());
    let binds = [Bind::Text(policy.key()), Bind::Text(&now)];
    let found = all(terms, IN_FORCE, &binds).await?.into_iter().next();
    match found {
        None => Ok((policy.launch(), LAUNCHED_AT.into())),
        Some(mut row) => {
            let value = row.remove("value").ok_or_else(unread)?;
            let value = policy.decode(value).map_err(|_| {
                Failed(format!("the active {} policy cannot be read", policy.key()))
            })?;
            Ok((value, row.remove("effective_from").ok_or_else(unread)?))
        }
    }
}

fn published(policy: &Value, since: Value) -> Result<Value, Failed> {
    let base = &policy["base"];
    let methods = METHODS.iter().map(|method| {
        let costs = Costs::of(policy, method)?;
        Ok(json!({
            "payment_method_category": method,
            "percentage_bps_delta": costs.bps_delta,
            "fixed_amount_delta": costs.fixed_delta,
            "resulting_percentage_bps": costs.bps,
            "resulting_fixed_amount": money::amount(costs.fixed),
        }))
    });
    Ok(json!({
        "policy_version": VERSION,
        "effective_at": since,
        "enabled_jurisdictions": policy["enabledJurisdictions"],
        "base": {
            "percentage_bps": base["percentageBps"],
            "fixed_amount": base["fixedAmount"],
        },
        "method_adjustments": methods.collect::<Result<Vec<_>, Failed>>()?,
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
struct Costs<'a> {
    bps_delta: i64,
    fixed_delta: &'a str,
    bps: i64,
    fixed: i64,
}

impl<'a> Costs<'a> {
    fn of(policy: &'a Value, method: &str) -> Result<Self, Failed> {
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
        Ok(Self {
            bps_delta,
            fixed_delta,
            bps: (bps + bps_delta).max(0),
            fixed: fixed.max(0),
        })
    }

    /// `grossUpMoneyAmountByBasisPoints`, rounded up: what to add to an amount so that all of it is
    /// left once its part of the whole and the fixed amount are taken.
    fn fee(&self, amount: i64) -> Option<i64> {
        const WHOLE: i64 = 10_000;
        let left = WHOLE - self.bps;
        let taken = amount * self.bps + self.fixed * WHOLE;
        (left > 0).then(|| (taken + left - 1) / left)
    }
}

/// `quoteMarketplaceCheckoutFee` for every method, when `credit` of the amount is paid from a balance.
pub(crate) fn quotes(policy: &Value, amount: i64, credit: i64) -> Result<Vec<Value>, Failed> {
    let quote = |method: &&str| quote(policy, method, amount, credit);
    METHODS.iter().map(quote).collect()
}

/// The same for one of them. The fee is for what is left to pay, and where nothing is, no method takes money.
pub(crate) fn quote(
    policy: &Value,
    method: &str,
    amount: i64,
    credit: i64,
) -> Result<Value, Failed> {
    let beyond = || Failed("a fee is more than money can be".into());
    let rest = amount - credit;
    let fee = |method: &str| Costs::of(policy, method)?.fee(rest).ok_or_else(beyond);
    let method = if rest == 0 { CREDIT } else { method };
    let charged = fee(method)?;
    let saved = match rest {
        0 => 0,
        _ => (fee(CARD)? - charged).max(0),
    };
    let told = |cents: i64| money::within(cents).map(money::amount).ok_or_else(beyond);
    let (total, collected) = (told(amount + charged)?, told(rest + charged)?);
    let [amount, credit, rest, charged] = [amount, credit, rest, charged].map(money::amount);
    let fingerprint = [
        VERSION, method, &amount, &credit, &rest, &charged, &total, &collected,
    ];
    Ok(json!({
        "payment_method_category": method,
        "external_basis_amount": rest,
        "marketplace_checkout_fee_amount": charged,
        "marketplace_checkout_fee_reduction_amount": money::amount(saved),
        "total_amount": total,
        "processor_amount": collected,
        "policy_version": VERSION,
        "quote_fingerprint": fingerprint.join("|"),
        "quoted_at": now(),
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
        let told = published(&policy, LAUNCHED_AT.into()).unwrap();
        assert_eq!(
            told["method_adjustments"][0],
            json!({
                "payment_method_category": "card",
                "percentage_bps_delta": -200,
                "fixed_amount_delta": "-0.05",
                "resulting_percentage_bps": 0,
                "resulting_fixed_amount": "0.05",
            })
        );
        assert_eq!(
            told["method_adjustments"][1],
            json!({
                "payment_method_category": "bank-account",
                "percentage_bps_delta": 0,
                "fixed_amount_delta": "0.00",
                "resulting_percentage_bps": 100,
                "resulting_fixed_amount": "0.10",
            })
        );
    }

    fn quoted(policy: &Value, amount: i64) -> Vec<Value> {
        let told = quotes(policy, amount, 0).unwrap();
        let names = [
            "payment_method_category",
            "marketplace_checkout_fee_amount",
            "marketplace_checkout_fee_reduction_amount",
            "processor_amount",
        ];
        let short = |quote: &Value| names.iter().map(|name| quote[*name].clone()).collect();
        told.iter().map(short).collect()
    }

    #[test]
    fn a_fee_covers_what_is_taken_of_it_too() {
        let policy = Policy::Checkout.launch();
        assert_eq!(
            quoted(&policy, 1_797),
            [
                json!(["card", "0.85", "0.00", "18.82"]),
                json!(["bank-account", "0.10", "0.75", "18.07"]),
                json!(["platform-credit", "0.00", "0.85", "17.97"]),
            ]
        );
        let first = &quotes(&policy, 1_797, 0).unwrap()[0];
        assert_eq!(
            first["quote_fingerprint"],
            "marketplace-checkout-fee-v1|card|17.97|0.00|17.97|0.85|18.82|18.82"
        );
    }

    #[test]
    fn an_order_that_costs_nothing_is_not_paid_with_a_card() {
        let nothing = || json!(["platform-credit", "0.00", "0.00", "0.00"]);
        assert_eq!(
            quoted(&Policy::Checkout.launch(), 0),
            [nothing(), nothing(), nothing()]
        );
    }

    #[test]
    fn the_fee_is_for_what_the_balance_does_not_pay() {
        let policy = Policy::Checkout.launch();
        let of = |credit: i64| quotes(&policy, 1_797, credit).unwrap();
        let fingerprint = |quote: &Value| quote["quote_fingerprint"].as_str().unwrap().to_owned();
        let some = &of(797)[0];
        assert_eq!(
            fingerprint(some),
            "marketplace-checkout-fee-v1|card|17.97|7.97|10.00|0.61|18.58|10.61"
        );
        assert_eq!(some["external_basis_amount"], "10.00");
        assert_eq!(some["processor_amount"], "10.61");
        assert_eq!(some["total_amount"], "18.58");
        for quote in of(1_797) {
            assert_eq!(
                fingerprint(&quote),
                "marketplace-checkout-fee-v1|platform-credit|17.97|17.97|0.00|0.00|17.97|0.00"
            );
            assert_eq!(quote["marketplace_checkout_fee_reduction_amount"], "0.00");
        }
    }

    #[test]
    fn a_fee_nobody_can_pay_is_not_quoted() {
        assert!(quotes(&Policy::Checkout.launch(), 999_999_999_999, 0).is_err());
        let whole = json!({ "base": { "percentageBps": 10_000, "fixedAmount": "0.00" } });
        assert!(quotes(&whole, 100, 0).is_err());
    }
}
