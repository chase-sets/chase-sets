//! What a new payment is made of, once its orders and its fee are known: what each seller gets of it, how much of each
//! order can be refunded, and what a card's issuer is asked about it. `buildSellerPayoutComponents`,
//! `buildOrderRefundCaps`, `buildMarketplaceRiskMetadata` and `buildCardAuthenticationAssessment` of `runtime.ts`.

use crate::{Row, text};
use chase_sets_api_mounts::{Failed, money, rows::unread};
use serde_json::{Map, Value, json};
use std::collections::BTreeSet;

/// `cardAuthenticationPolicy.defaultValue`, in cents.
pub(super) const USUAL: Concerns = Concerns {
    payment: 25_000,
    exposure: 25_000,
};

/// From which amounts on a card's issuer is asked to authenticate its buyer.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct Concerns {
    pub payment: i64,
    pub exposure: i64,
}

impl Concerns {
    /// The value of the policy `payments.card-authentication`. None for one that is not valid.
    pub fn of(value: &Value) -> Option<Self> {
        let amount = |field: &str| {
            let text = value.get(field)?.as_str()?;
            let (units, cents) = text.split_once('.')?;
            let is_canonical = cents.len() == 2
                && (1..=8).contains(&units.len())
                && (units == "0" || !units.starts_with('0'))
                && text
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || byte == b'.');
            money::cents(text).filter(|cents| is_canonical && *cents > 0)
        };
        if value.as_object()?.len() != 2 {
            return None;
        }
        Some(Self {
            payment: amount("highPaymentAmount")?,
            exposure: amount("highSellerExposureAmount")?,
        })
    }
}

/// What is known of the account that pays.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Risk {
    pub has_fraud: bool,
    pub is_in_review: bool,
    pub is_held: bool,
    /// Something about it can be missing.
    pub is_incomplete: bool,
}

/// All of it as the payment's first event tells it.
#[derive(Debug)]
pub(super) struct Parts {
    pub sales_fee: i64,
    pub authenticity_fee: i64,
    pub seller_net: i64,
    pub seller_payout: i64,
    pub payouts: Vec<Value>,
    pub refund_caps: Vec<Value>,
    pub risk: Map<String, Value>,
    is_large: bool,
}

/// An amount of an order, by the first of these columns that has one.
fn cents(order: &Row, columns: &[&str]) -> Result<i64, Failed> {
    let known = columns.iter().filter_map(|column| order.get(*column));
    let known = known.into_iter().find(|value| !value.is_null());
    match known {
        None => Ok(0),
        Some(amount) => amount.as_str().and_then(money::cents).ok_or_else(unread),
    }
}

fn sum(orders: &[Row], columns: &[&str]) -> Result<i64, Failed> {
    let mut sum = 0;
    for order in orders {
        sum += cents(order, columns)?;
    }
    money::within(sum).ok_or_else(unread)
}

impl Parts {
    /// `orders` are as they are stored, and `fee` is what paying costs, in cents.
    pub fn of(orders: &[Row], fee: i64, concerns: Concerns) -> Result<Self, Failed> {
        const NET: &str = "seller_net_amount";
        let mut payouts = Vec::new();
        let mut sellers = BTreeSet::new();
        let mut most = 0;
        for order in orders {
            let seller = text(order, "seller_account_id")?;
            if seller.is_empty() {
                continue;
            }
            let payout = cents(order, &["seller_payout_amount", NET])?;
            most = most.max(payout);
            sellers.insert(seller.encode_utf16().collect::<Vec<_>>());
            payouts.push(payout_of(order, seller, payout)?);
        }
        let sellers: Vec<String> = sellers
            .iter()
            .map(|seller| String::from_utf16_lossy(seller))
            .collect();
        let is_large = most >= concerns.exposure;
        let risk = json!({
            "seller_account_ids": sellers.join(","),
            "seller_account_count": sellers.len(),
            "max_seller_order_amount": money::amount(most),
            "high_dollar_order": is_large,
            "fulfillment_required": !payouts.is_empty(),
        });
        Ok(Self {
            sales_fee: sum(orders, &["marketplace_sales_fee_amount", NET])?,
            authenticity_fee: sum(orders, &["authenticity_fee_amount"])?,
            seller_net: sum(orders, &[NET])?,
            seller_payout: sum(orders, &["seller_payout_amount", NET])?,
            refund_caps: refund_caps(orders, fee)?,
            risk: risk.as_object().cloned().unwrap_or_default(),
            payouts,
            is_large,
        })
    }

    /// What a card's issuer is asked (`any`, `automatic`), and why. Nothing where no card pays.
    pub fn authentication(
        &self,
        is_by_card: bool,
        amount: i64,
        concerns: Concerns,
        buyer: Risk,
    ) -> Option<(&'static str, Vec<&'static str>)> {
        if !is_by_card || amount <= 0 {
            return None;
        }
        let reasons = [
            (buyer.has_fraud, "stripe-fraud-flag"),
            (buyer.is_in_review, "stripe-fraud-review-open"),
            (buyer.is_held, "manual-payout-review"),
            (buyer.is_incomplete, "account-risk-incomplete"),
            (amount >= concerns.payment, "high-payment-amount"),
            (self.is_large, "high-dollar-seller-exposure"),
        ];
        let reasons: Vec<&str> = reasons
            .iter()
            .filter_map(|(holds, reason)| holds.then_some(*reason))
            .collect();
        let asked = if reasons.is_empty() {
            "automatic"
        } else {
            "any"
        };
        Some((asked, reasons))
    }
}

fn payout_of(order: &Row, seller: &str, payout: i64) -> Result<Value, Failed> {
    const ALLOWANCE: &str = "shipping_allowance_amount";
    let told = |columns: &[&str]| cents(order, columns).map(money::amount);
    let lines = order.get("marketplace_sales_fee_lines");
    let lines = lines.filter(|lines| !lines.is_null()).cloned();
    Ok(json!({
        "orderId": text(order, "order_id")?,
        "sellerAccountId": seller,
        "marketplaceSalesFeeAmount": told(&["marketplace_sales_fee_amount"])?,
        "marketplaceSalesFeeLines": lines.unwrap_or_else(|| json!([])),
        "sellerItemNetAmount": told(&["seller_item_net_amount", "seller_net_amount"])?,
        "shippingAllowanceAmount": told(&[ALLOWANCE])?,
        "sellerShippingPayoutAmount": told(&["seller_shipping_payout_amount", ALLOWANCE])?,
        "protectionAmount": told(&["protection_amount"])?,
        "protectionAllowanceAmount": told(&["protection_allowance_amount"])?,
        "protectionOverageAmount": told(&["protection_overage_amount"])?,
        "sellerPayoutAmount": money::amount(payout),
    }))
}

/// Each order's own total with its part of the fee. Parts are rounded down, and the last order has what is left.
fn refund_caps(orders: &[Row], fee: i64) -> Result<Vec<Value>, Failed> {
    let mut totals = Vec::new();
    for order in orders {
        totals.push((text(order, "order_id")?, cents(order, &["total_amount"])?));
    }
    let whole: i64 = totals.iter().map(|(_, total)| total).sum();
    let mut left = fee;
    let mut caps = Vec::new();
    let last = totals.len().saturating_sub(1);
    for (at, (order, total)) in totals.into_iter().enumerate() {
        let part = match at {
            _ if fee <= 0 || whole <= 0 => 0,
            at if at == last => left,
            // The incumbent divides as numbers that hold 53 bits, and so does this.
            _ => ((total as f64 * fee as f64) / whole as f64).floor() as i64,
        };
        left -= part;
        let amount = money::amount(total + part);
        caps.push(json!({ "orderId": order, "amount": amount }));
    }
    Ok(caps)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn order(id: &str, seller: &str, total: &str, payout: &str) -> Row {
        let order = json!({
            "order_id": id, "seller_account_id": seller, "total_amount": total,
            "marketplace_sales_fee_amount": "1.00", "marketplace_sales_fee_lines": [{ "lineId": "lin_1" }],
            "authenticity_fee_amount": "0.50", "seller_net_amount": "7.00", "seller_item_net_amount": "6.00",
            "shipping_allowance_amount": "1.10", "seller_shipping_payout_amount": "1.20",
            "protection_amount": "0.30", "protection_allowance_amount": "0.20",
            "protection_overage_amount": "0.10", "seller_payout_amount": payout,
        });
        order.as_object().unwrap().clone()
    }

    #[test]
    fn each_seller_s_part_is_told_as_it_is_stored() {
        let mut bare = order("ord_2", "acc_a", "5.00", "8.00");
        for column in [
            "marketplace_sales_fee_lines",
            "seller_item_net_amount",
            "seller_shipping_payout_amount",
            "protection_amount",
            "seller_payout_amount",
        ] {
            bare.insert(column.into(), Value::Null);
        }
        let orders = [
            order("ord_1", "acc_b", "10.00", "9.00"),
            bare,
            order("ord_3", "", "1.00", "2.00"),
        ];
        let parts = Parts::of(&orders, 0, USUAL).unwrap();
        assert_eq!(
            Value::from(parts.payouts).to_string(),
            json!([
                {
                    "orderId": "ord_1", "sellerAccountId": "acc_b", "marketplaceSalesFeeAmount": "1.00",
                    "marketplaceSalesFeeLines": [{ "lineId": "lin_1" }], "sellerItemNetAmount": "6.00",
                    "shippingAllowanceAmount": "1.10", "sellerShippingPayoutAmount": "1.20",
                    "protectionAmount": "0.30", "protectionAllowanceAmount": "0.20",
                    "protectionOverageAmount": "0.10", "sellerPayoutAmount": "9.00",
                },
                {
                    "orderId": "ord_2", "sellerAccountId": "acc_a", "marketplaceSalesFeeAmount": "1.00",
                    "marketplaceSalesFeeLines": [], "sellerItemNetAmount": "7.00",
                    "shippingAllowanceAmount": "1.10", "sellerShippingPayoutAmount": "1.10",
                    "protectionAmount": "0.00", "protectionAllowanceAmount": "0.20",
                    "protectionOverageAmount": "0.10", "sellerPayoutAmount": "7.00",
                },
            ])
            .to_string()
        );
        assert_eq!(
            [
                parts.sales_fee,
                parts.authenticity_fee,
                parts.seller_net,
                parts.seller_payout
            ],
            [300, 150, 2_100, 1_800]
        );
        assert_eq!(
            Value::Object(parts.risk).to_string(),
            json!({
                "seller_account_ids": "acc_a,acc_b", "seller_account_count": 2,
                "max_seller_order_amount": "9.00", "high_dollar_order": false, "fulfillment_required": true,
            })
            .to_string()
        );
    }

    #[test]
    fn the_fee_is_split_by_what_the_orders_cost_and_none_of_it_is_lost() {
        let caps = |totals: &[&str], fee: i64| -> Vec<String> {
            let orders = totals.iter().enumerate();
            let orders: Vec<Row> = orders
                .map(|(at, total)| order(&format!("ord_{at}"), "acc_1", total, "1.00"))
                .collect();
            let caps = refund_caps(&orders, fee).unwrap();
            let amounts = caps.iter().map(|cap| cap["amount"].as_str().unwrap());
            amounts.map(str::to_owned).collect()
        };
        assert_eq!(caps(&["10.00"], 61), ["10.61"]);
        assert_eq!(
            caps(&["10.00", "10.00", "10.00"], 100),
            ["10.33", "10.33", "10.34"]
        );
        assert_eq!(caps(&["0.01", "99.99"], 99), ["0.01", "100.98"]);
        assert_eq!(caps(&["5.00", "5.00"], 0), ["5.00", "5.00"]);
    }

    #[test]
    fn a_card_is_authenticated_for_each_reason_there_is() {
        let parts = |payout: &str| Parts::of(&[order("o", "s", "1.00", payout)], 0, USUAL).unwrap();
        let none = Risk::default();
        let asked = |payout: &str, amount: i64, buyer: Risk| {
            parts(payout).authentication(true, amount, USUAL, buyer)
        };
        assert_eq!(asked("249.99", 24_999, none), Some(("automatic", vec![])));
        assert_eq!(
            asked("1.00", 25_000, none),
            Some(("any", vec!["high-payment-amount"]))
        );
        let all = Risk {
            has_fraud: true,
            is_in_review: true,
            is_held: true,
            is_incomplete: true,
        };
        assert_eq!(
            asked("250.00", 25_000, all),
            Some((
                "any",
                vec![
                    "stripe-fraud-flag",
                    "stripe-fraud-review-open",
                    "manual-payout-review",
                    "account-risk-incomplete",
                    "high-payment-amount",
                    "high-dollar-seller-exposure",
                ]
            ))
        );
        assert_eq!(parts("1.00").authentication(false, 100, USUAL, all), None);
        assert_eq!(parts("1.00").authentication(true, 0, USUAL, all), None);
    }

    #[test]
    fn the_policy_s_amounts_are_written_in_one_way() {
        let of = |payment: Value, exposure: Value| {
            Concerns::of(
                &json!({ "highPaymentAmount": payment, "highSellerExposureAmount": exposure }),
            )
        };
        let right = Concerns {
            payment: 1,
            exposure: 9_999_999_999,
        };
        assert_eq!(of(json!("0.01"), json!("99999999.99")), Some(right));
        for wrong in [
            "0.00",
            "01.00",
            "1",
            "1.0",
            "1.000",
            "100000000.00",
            "-1.00",
            " 1.00",
            "",
        ] {
            assert_eq!(of(json!(wrong), json!("1.00")), None, "{wrong}");
            assert_eq!(of(json!("1.00"), json!(wrong)), None, "{wrong}");
        }
        assert_eq!(of(json!(1), json!("1.00")), None);
        assert_eq!(Concerns::of(&json!({ "highPaymentAmount": "1.00" })), None);
        let more =
            json!({ "highPaymentAmount": "1.00", "highSellerExposureAmount": "1.00", "other": 1 });
        assert_eq!(Concerns::of(&more), None);
    }
}
