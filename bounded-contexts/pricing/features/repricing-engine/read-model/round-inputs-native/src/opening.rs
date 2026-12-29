//! What stock nobody has listed yet would be listed at: what `opening-prices.ts`
//! computes of a round.

use std::collections::HashMap;

use chase_sets_pricing_repricing_round_planner::{
    self as planner, Listing, Refusal, Round, money, plan_round,
    time::{self, Parsed},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::Product;

/// Stands in for the price that unlisted stock does not have.
pub const NO_CURRENT_PRICE: &str = "0.01";

/// `UnlistedStock`: stock under the listing id it would be created with.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stock {
    pub listing_id: String,
    pub inventory_item_id: String,
    #[serde(flatten)]
    pub product: Product,
    /// `graded` or `raw`.
    pub grading: Option<String>,
    pub quantity: i64,
}

/// `OpeningPrice`, in the order of the stock.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum Opening {
    Priced {
        amount: String,
        currency_code: String,
        /// `rules` or `market`.
        basis: &'static str,
    },
    Unpriced {
        currency_code: Option<String>,
        reason: &'static str,
    },
}

/// The rules of a policy as stock without a price goes by them. A move limit is
/// measured from a current price, so it has none.
pub fn unlimited(mut rules: Value) -> Value {
    for rule in rules.as_array_mut().into_iter().flatten() {
        if let Some(directive) = rule["directive"].as_object_mut() {
            directive.insert("maxMovePercent".to_owned(), Value::Null);
        }
    }
    rules
}

/// The currency that the first of some rules prices in.
pub fn currency(rules: &Value) -> Value {
    let code = rules[0]["directive"]["currencyCode"].as_str();
    json!(code.map(|own| planner::js::trim(own).to_uppercase()))
}

/// What a round's rules open each of its listings at, by listing id.
pub fn ruled(
    round: &Round,
    at: &str,
    policy: &planner::Policy,
) -> Result<HashMap<String, Opening>, Refusal> {
    let mut round = round.clone();
    let starts: Vec<_> = round
        .listings
        .iter()
        .map(|own| start(&round, own))
        .collect();
    for (listing, start) in round.listings.iter_mut().zip(starts) {
        listing.price_amount = start;
    }
    let planned = plan_round(&round, at, policy)?;
    let priced = round.listings.into_iter().zip(planned.evaluations);
    priced
        .map(|(listing, own)| {
            let target = own.target_price_amount.as_deref();
            let cents = target.map_or(Ok(0), money::cents)?;
            let opening = match listing.price_currency_code {
                Some(currency_code) if cents > 0 => Opening::Priced {
                    amount: money::amount(cents)?,
                    currency_code,
                    basis: "rules",
                },
                currency_code => Opening::Unpriced {
                    currency_code,
                    reason: "rules-set-no-price",
                },
            };
            Ok((own.listing_id, opening))
        })
        .collect()
}

/// `startingAmount`: a portfolio goal weighs a price against the current one, so it
/// starts from what the market says.
pub(crate) fn start(round: &Round, listing: &Listing) -> String {
    let estimate = round.market_estimate.iter();
    let estimate = estimate.map(|own| (&own.amount, &own.currency_code));
    let asks = round.competing_asks.iter();
    let asks = asks.filter(|own| own.seller_account_id != listing.seller_account_id);
    let mut amounts = estimate.chain(asks.map(|own| (&own.amount, &own.currency_code)));
    let market = amounts.find(|(_, code)| {
        let code = code.as_ref().map(|own| own.to_uppercase());
        code.is_some() && code == listing.price_currency_code
    });
    let market = market.filter(|(amount, _)| money::cents(amount).is_ok_and(|own| own > 0));
    market
        .map_or(&listing.price_amount, |(amount, _)| amount)
        .clone()
}

/// `marketOpeningPrice`: what stock that no policy covers opens at.
pub fn market(round: &Round, at: &str) -> Opening {
    let priced = round.market_estimate.as_ref().and_then(|own| {
        let cents = money::cents(&own.amount).ok().filter(|own| *own > 0)?;
        let (Parsed::Ms(until), Parsed::Ms(at)) = (time::parse(&own.fresh_until), time::parse(at))
        else {
            return None;
        };
        (until >= at).then_some(())?;
        Some(Opening::Priced {
            amount: money::amount(cents).ok()?,
            currency_code: own.currency_code.clone()?,
            basis: "market",
        })
    });
    priced.unwrap_or(Opening::Unpriced {
        currency_code: None,
        reason: "no-market-price",
    })
}
