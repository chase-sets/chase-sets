//! What a listing would come to before there is one: what its seller would be paid at a price, what anyone would
//! be who sells by the standard terms, and what evidence an item of the seller's would need. `route.ts` and
//! `runtime.ts` of the listings, and `fee-quotes.ts`.
//!
//! None stores anything. Where a price is quoted, one that is none is refused before the terms are looked for, and
//! one below its own fee after that. A seller who has no terms is no refusal but a failure. No rule of evidence
//! about prices holds for a price that is none.

use crate::{
    changes::{REJECTED, fields},
    drafts, evidence,
};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce, money};
use chase_sets_commercial_terms_listing_terms::{self as terms, Resolved, Standard, Unquoted};
use chase_sets_event_store::{Pool, now};
use chase_sets_policy_documents::Stop;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

/// `PUBLIC_STANDARD_TERMS_PREVIEW_RATE_LIMIT_SURFACE`
pub const SURFACE: &str = "marketplace.public-standard-terms-preview";
/// `PUBLIC_STANDARD_TERMS_PREVIEW_RATE_LIMIT_MAX`, in ten minutes.
pub const MOST: u32 = 120;

const ID_INVALID: &str = "Check the ID and try again.";
const BELOW_FEE: &str =
    "The sales fee is more than this price, so a sale would cost you money. Enter a higher price.";
const NO_ITEM: &str = "Inventory item not found.";
const LIMITED: &str = "Too many public terms preview requests. Wait a few minutes and try again.";

/// Where the terms of sellers are read, and the accounts that are not there yet.
pub struct Terms {
    pub db: Pool,
    pub accounts: Pool,
}

/// What anyone who asks too often is told.
pub fn limited(seconds: i64) -> Answer {
    drafts::too_many(LIMITED, seconds)
}

/// What a body says of a listing.
struct Asked(Value);

impl Asked {
    async fn read(body: Body) -> Result<Self, Answer> {
        Ok(Self(fields(body).await?))
    }

    /// `String(body.priceAmount ?? otherwise)`
    fn price(&self, otherwise: &str) -> Result<String, Failed> {
        let given = self.0.get("priceAmount").filter(|given| !given.is_null());
        match given {
            None => Ok(otherwise.to_owned()),
            given => coerce::text(given).ok_or_else(|| Failed("a price has no text".into())),
        }
    }

    /// `parseTypedIdBoundary`
    fn item(&self) -> Option<&str> {
        let item = js::trim(self.0.get("inventoryItemId")?.as_str()?);
        item.starts_with("inv_").then_some(item)
    }
}

/// `normalizePriceAmount`: whether something can be sold for it.
pub fn is_price(text: &str) -> bool {
    money::cents(js::trim(text)).is_some_and(|cents| cents > 0)
}

fn rejected() -> Answer {
    refused("listing_command_rejected", REJECTED)
}

pub fn below_fee() -> Answer {
    refused("listing_price_below_fee", BELOW_FEE)
}

/// Whatever else keeps a price from being quoted names an account, and is not told or logged.
pub fn unresolved(stop: Stop) -> Failed {
    match stop {
        Stop::Failed(failed) => failed,
        _ => Failed("a price could not be quoted".into()),
    }
}

fn unquoted(why: Unquoted) -> Result<Answer, Failed> {
    match why {
        Unquoted::Fee => Ok(below_fee()),
        Unquoted::Stopped(stop) => Err(unresolved(stop)),
    }
}

/// `POST /account/listings/preview`
pub async fn listing(terms: &Terms, account: &str, body: Body) -> Result<Answer, Failed> {
    let price = match Asked::read(body).await {
        Ok(asked) => asked.price("")?,
        Err(refused) => return Ok(refused),
    };
    if !is_price(&price) {
        return Ok(rejected());
    }
    let at = now();
    match terms::resolve(&terms.db, Some(&terms.accounts), account, &price, &at).await {
        Ok(resolved) => Ok(Answer::ok(quote(&resolved, &at))),
        Err(why) => unquoted(why),
    }
}

/// `quoteMarketplaceTerms`
pub fn quote(resolved: &Resolved, at: &str) -> Value {
    let Resolved {
        account_type,
        schedule,
        agreement,
        fees,
        cost,
    } = resolved;
    let [amount, fee, net] = [cost.amount, cost.fee, cost.net].map(money::amount);
    // `createFeeQuoteFingerprint`
    let fingerprint = [
        &amount,
        &fee,
        &net,
        &fees.shipping.to_string(),
        schedule.as_deref().unwrap_or_default(),
        agreement.as_deref().unwrap_or_default(),
    ]
    .join("|");
    json!({
        "account_type": account_type,
        "basis_amount": amount,
        "marketplace_sales_fee_unit_amount": fee,
        "seller_net_unit_amount": net,
        "marketplace_sales_fee_percentage_bps": fees.share,
        "marketplace_sales_fee_fixed_amount": fees.fixed,
        "marketplace_sales_fee_cap_amount": fees.cap,
        "shipping_allowance_percentage_bps": fees.shipping,
        "schedule_id": schedule,
        "agreement_id": agreement,
        "resolved_at": at,
        "fee_quote_fingerprint": fingerprint,
    })
}

/// `POST /terms/public-standard/listing-preview`
pub async fn standard(terms: &Terms, body: Body) -> Result<Answer, Failed> {
    let price = match Asked::read(body).await {
        Ok(asked) => asked.price("")?,
        Err(refused) => return Ok(refused),
    };
    if !is_price(&price) {
        return Ok(rejected());
    }
    let at = now();
    match terms::standard(&terms.db, &price, &at).await {
        Ok(standard) => Ok(Answer::ok(published(&standard, &at))),
        Err(why) => unquoted(why),
    }
}

/// `quotePublicStandardMarketplaceTerms`
pub fn published(standard: &Standard, at: &str) -> Value {
    json!({
        "account_type": "personal",
        "basis_amount": money::amount(standard.cost.amount),
        "marketplace_sales_fee_unit_amount": money::amount(standard.cost.fee),
        "seller_net_unit_amount": money::amount(standard.cost.net),
        "shipping_allowance_percentage_bps": standard.shipping,
        "source_kind": "public-standard-seller-terms",
        "source_label": "Standard seller terms",
        "schedule_label": standard.label,
        "source_updated_at": standard.updated_at,
        "resolved_at": at,
    })
}

/// Why nothing is looked at.
fn refused(code: &str, words: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, code, words)
}

pub fn misnamed() -> Answer {
    refused("listing_request_id_invalid", ID_INVALID)
}

pub fn missing() -> Answer {
    refused("inventory_item_not_found", NO_ITEM)
}

/// What each refusal is called in `listingErrorContract` or by its words, and how it is told.
#[cfg(test)]
pub fn refusals() -> [(&'static str, Answer); 5] {
    [
        ("command-rejected", rejected()),
        ("price-below-fee", below_fee()),
        ("id-invalid", misnamed()),
        ("inventory-item-not-found", missing()),
        ("public.standard.terms.preview.rate.limited", limited(1)),
    ]
}

/// `POST /account/listings/evidence-readiness/preview`
pub async fn readiness(db: &Pool, account: &str, body: Body) -> Result<Answer, Failed> {
    let asked = match Asked::read(body).await {
        Ok(asked) => asked,
        Err(refused) => return Ok(refused),
    };
    let Some(item) = asked.item() else {
        return Ok(misnamed());
    };
    let told = evidence::preview(db, account, item, &asked.price("0")?).await?;
    Ok(match told {
        Some(told) => Answer::ok(told),
        None => missing(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_commercial_terms_listing_terms::{Cost, Fees};

    const AT: &str = "2026-12-02T00:00:00.000Z";
    const COST: Cost = Cost {
        amount: 1_234,
        fee: 62,
        net: 1_172,
    };

    #[test]
    fn a_quote_says_which_terms_it_is_of() {
        let mut resolved = Resolved {
            account_type: "business".into(),
            schedule: Some("pol_1".into()),
            agreement: None,
            fees: Fees {
                share: 500,
                fixed: "0.00".into(),
                cap: Some("25.00".into()),
                shipping: 500,
            },
            cost: COST,
        };
        assert_eq!(
            js::stringify(&quote(&resolved, AT)),
            r#"{"account_type":"business","basis_amount":"12.34","marketplace_sales_fee_unit_amount":"0.62","seller_net_unit_amount":"11.72","marketplace_sales_fee_percentage_bps":500,"marketplace_sales_fee_fixed_amount":"0.00","marketplace_sales_fee_cap_amount":"25.00","shipping_allowance_percentage_bps":500,"schedule_id":"pol_1","agreement_id":null,"resolved_at":"2026-12-02T00:00:00.000Z","fee_quote_fingerprint":"12.34|0.62|11.72|500|pol_1|"}"#
        );
        resolved.agreement = Some("cag_1".into());
        resolved.schedule = None;
        let told = quote(&resolved, AT);
        assert_eq!(told["fee_quote_fingerprint"], "12.34|0.62|11.72|500||cag_1");
    }

    #[test]
    fn the_standard_terms_name_the_schedule_and_no_account() {
        let standard = Standard {
            cost: COST,
            shipping: None,
            label: Some("Standard".into()),
            updated_at: "2026-12-01 00:00:00+00".into(),
        };
        assert_eq!(
            js::stringify(&published(&standard, AT)),
            r#"{"account_type":"personal","basis_amount":"12.34","marketplace_sales_fee_unit_amount":"0.62","seller_net_unit_amount":"11.72","shipping_allowance_percentage_bps":null,"source_kind":"public-standard-seller-terms","source_label":"Standard seller terms","schedule_label":"Standard","source_updated_at":"2026-12-01 00:00:00+00","resolved_at":"2026-12-02T00:00:00.000Z"}"#
        );
    }

    #[test]
    fn a_price_is_the_text_of_what_was_sent() {
        let price = |body: Value| Asked(body).price("0").ok();
        for (given, told) in [
            (json!({}), "0"),
            (json!({ "priceAmount": null }), "0"),
            (json!({ "priceAmount": "" }), ""),
            (json!({ "priceAmount": 12.5 }), "12.5"),
            (json!({ "priceAmount": ["12.50"] }), "12.50"),
            (json!({ "priceAmount": {} }), "[object Object]"),
        ] {
            assert_eq!(price(given.clone()).as_deref(), Some(told), "{given}");
        }
    }

    #[test]
    fn something_is_sold_for_dollars_and_cents() {
        for price in ["0.01", " 12.5\n", "1234.56", "9999999999.99"] {
            assert!(is_price(price), "{price}");
        }
        for price in ["", "0", "0.00", "-1", "1.005", "1e3", "ten", "10000000000"] {
            assert!(!is_price(price), "{price}");
        }
    }

    #[test]
    fn only_a_price_below_its_fee_is_told() {
        let told = unquoted(Unquoted::Fee).ok().unwrap();
        assert_eq!(told.body["error"]["code"], "listing_price_below_fee");
        let stopped = Stop::refused("Account acc_1 is not active.");
        let Err(Failed(kept)) = unquoted(stopped.into()) else {
            panic!("an answer");
        };
        assert_eq!(kept, "a price could not be quoted");
    }

    #[test]
    fn an_item_is_named_as_one() {
        let item = |given: Value| {
            let asked = Asked(json!({ "inventoryItemId": given }));
            asked.item().map(str::to_owned)
        };
        assert_eq!(item(json!(" inv_1 ")).as_deref(), Some("inv_1"));
        for given in [
            json!("lst_1"),
            json!(""),
            json!(1),
            json!(["inv_1"]),
            Value::Null,
        ] {
            assert_eq!(item(given.clone()), None, "{given}");
        }
    }
}
