//! What a listing was offered for and on which terms, at each change: `listSellerListingFeeHistory` of
//! `runtime.ts`.

use crate::{
    listing,
    streams::{History, Origin},
};
use chase_sets_api_mounts::{Answer, Failed, coerce};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Value, json};

const PRICED: [&str; 3] = [
    "marketplace.listing.created",
    "marketplace.listing.price-updated",
    "marketplace.listing.quantity-cap-updated",
];

/// `GET /account/listings/{id}/fee-history`
pub async fn history(db: &Pool, account: &str, id: &str) -> Result<Answer, Failed> {
    let Some(owned) = listing::owned(db, id, account, None).await? else {
        return Ok(listing::not_found());
    };
    let items = entries(&owned.history);
    let total = items.len() as i64;
    Ok(Answer::ok(crate::page(items, total)))
}

/// The newest first.
fn entries(history: &History) -> Vec<Value> {
    let events = history.facts.iter().zip(&history.origins).rev();
    let priced = events.filter(|(fact, _)| PRICED.contains(&fact.kind.as_str()));
    priced.map(|(fact, origin)| entry(fact, origin)).collect()
}

/// `feeHistoryEntryFromEvent`
fn entry(fact: &Fact, origin: &Origin) -> Value {
    let data = &fact.payload;
    let text = |name: &str| {
        data[name]
            .as_str()
            .filter(|text| !js::trim(text).is_empty())
    };
    let number = |name: &str| data.get(name).filter(|value| value.is_number());
    let given = data.get("shippingAllowancePercentageBps");
    let given = given.filter(|value| !value.is_null());
    // Before listings recorded their share of the postage it was five percent.
    let share = given.map_or(Some(500.0), coerce::number);
    json!({
        "event_type": fact.kind,
        "stream_version": fact.version,
        "price_amount": text("priceAmount"),
        "price_currency_code": text("priceCurrencyCode"),
        "quantity_cap": number("quantityCap"),
        "marketplace_sales_fee_unit_amount": text("marketplaceSalesFeeUnitAmount"),
        "seller_net_unit_amount": text("sellerNetUnitAmount"),
        "shipping_allowance_percentage_bps": share,
        "terms_schedule_id": text("termsScheduleId"),
        "terms_agreement_id": text("termsAgreementId"),
        "terms_resolved_at": text("termsResolvedAt"),
        "fee_quote_fingerprint": text("feeQuoteFingerprint"),
        "recorded_at": fact.recorded_at,
        "performed_by_user_id": Some(&origin.user).filter(|user| !user.is_empty()),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::listing::tests::{created, facts};

    #[test]
    fn a_change_of_price_is_told_with_the_newest_first() {
        let facts = facts(&[
            ("created", created()),
            ("published", json!({})),
            (
                "price-updated",
                json!({ "priceAmount": "9.50", "priceCurrencyCode": " ", "shippingAllowancePercentageBps": "700", "termsScheduleId": 3 }),
            ),
        ]);
        let origins = facts.iter().map(|fact| Origin {
            account: "acc_1".into(),
            user: if fact.version == 1 { "" } else { "usr_1" }.into(),
            metadata: json!({}),
        });
        let origins = origins.collect();
        let told = entries(&History { facts, origins });
        let [newest, first] = told.as_slice() else {
            panic!("two changes");
        };
        assert_eq!(newest["stream_version"], 3);
        assert_eq!(newest["price_amount"], "9.50");
        assert_eq!(newest["price_currency_code"], Value::Null);
        assert_eq!(newest["shipping_allowance_percentage_bps"], 700.0);
        assert_eq!(newest["terms_schedule_id"], Value::Null);
        assert_eq!(newest["performed_by_user_id"], "usr_1");
        assert_eq!(first["quantity_cap"], 2);
        assert_eq!(first["shipping_allowance_percentage_bps"], 500.0);
        assert_eq!(first["performed_by_user_id"], Value::Null);
    }
}
