//! What a guest would sell, kept until the guest signs in: the draft intents of `route.ts` and `runtime.ts` of
//! the listings.
//!
//! None stores an event. A draft is a row of its own. It belongs to whoever names the guest it was made for,
//! and once claimed to the account that claimed it.

use crate::{Row, changes::sent, gate};
use chase_sets_api_mounts::{
    Answer, Body, Call, Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, create_id};
use chase_sets_marketplace_inventory_supply_runner::policy::cents;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

/// `ANONYMOUS_RAIL_CAPTURE_RATE_LIMIT_SURFACE`
pub const SURFACE: &str = "marketplace.anonymous-listing-draft.capture";
/// The header that names a guest.
const GUEST: &str = "x-marketplace-anonymous-listing-draft-id";

/// A draft as `SELECT *` gives it to the TypeScript, whose driver reads `numeric` as text.
const COLUMNS: &str = "intent_id, anonymous_owner_id, source_path, catalog_item_id, product_id, \
    selected_options, product_summary, price_amount::text AS price_amount, price_currency_code, quantity_cap, \
    max_units_per_order, max_units_per_day, max_units_per_customer_account, status, claimed_account_id, \
    claimed_at, expires_at, created_at, updated_at";

const EXPIRE: &str = "UPDATE marketplace_anonymous_listing_draft_intents \
    SET status = 'expired', updated_at = now() \
    WHERE anonymous_owner_id = $1 AND status = 'active' AND expires_at <= now()";

/// The same draft again, which is kept as long as a new one. Optional numbers are bound as text.
const RENEW: &str = "UPDATE marketplace_anonymous_listing_draft_intents \
    SET source_path = $11, product_summary = $12, \
    expires_at = date_trunc('milliseconds', now()) + $13 * interval '24 hours', updated_at = now() \
    WHERE intent_id = ( \
    SELECT intent_id FROM marketplace_anonymous_listing_draft_intents \
    WHERE anonymous_owner_id = $1 AND status = 'active' AND expires_at > now() \
    AND catalog_item_id = $2 AND product_id = $3 AND selected_options = $4::jsonb \
    AND price_amount = $5::numeric AND price_currency_code = $6 AND quantity_cap = $7 \
    AND max_units_per_order IS NOT DISTINCT FROM $8::integer \
    AND max_units_per_day IS NOT DISTINCT FROM $9::integer \
    AND max_units_per_customer_account IS NOT DISTINCT FROM $10::integer \
    ORDER BY updated_at DESC LIMIT 1) \
    RETURNING {columns}";

/// None where the guest has as many as the policy allows.
const KEEP: &str = "INSERT INTO marketplace_anonymous_listing_draft_intents ( \
    anonymous_owner_id, catalog_item_id, product_id, selected_options, price_amount, \
    price_currency_code, quantity_cap, max_units_per_order, max_units_per_day, \
    max_units_per_customer_account, source_path, product_summary, expires_at, intent_id) \
    SELECT $1, $2, $3, $4::jsonb, $5::numeric, $6, $7, $8::integer, $9::integer, $10::integer, $11, $12, \
    date_trunc('milliseconds', now()) + $13 * interval '24 hours', $14 \
    WHERE ( \
    SELECT count(*) FROM marketplace_anonymous_listing_draft_intents \
    WHERE anonymous_owner_id = $1 AND status = 'active' AND expires_at > now()) < $15 \
    RETURNING {columns}";

const CLAIM: &str = "UPDATE marketplace_anonymous_listing_draft_intents \
    SET status = 'claimed', claimed_account_id = $3, claimed_at = now(), updated_at = now() \
    WHERE intent_id = $1 AND anonymous_owner_id = $2 AND status = 'active' AND expires_at > now() \
    RETURNING {columns}";

const CLAIMED: &str = "SELECT {columns} FROM marketplace_anonymous_listing_draft_intents \
    WHERE intent_id = $1 AND anonymous_owner_id = $2 AND status = 'claimed' AND claimed_account_id = $3";

/// `listingErrorContract`, and the guest who is not named.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Refused {
    Nameless,
    Field,
    Currency,
    Rejected,
}

impl Refused {
    fn told(self) -> Answer {
        let (code, words) = match self {
            Self::Nameless => (
                "anonymous_listing_draft_required",
                "Listing draft session is missing. Start a new listing draft from the item page.",
            ),
            Self::Field => (
                "listing_request_unknown_field",
                "Remove unrecognized fields and try again.",
            ),
            Self::Currency => (
                "listing_price_currency_invalid",
                "Choose a valid three-letter currency code.",
            ),
            Self::Rejected => (
                "listing_command_rejected",
                "This listing change is not available. Check the listing details and try again.",
            ),
        };
        Answer::error(StatusCode::BAD_REQUEST, code, words)
    }
}

/// What a guest who keeps too many too often is told.
pub fn limited(seconds: i64) -> Answer {
    let words = "Too many anonymous listing draft requests. Wait a few minutes and try again.";
    too_many(words, seconds)
}

/// `rateLimitedResponse`
pub fn too_many(words: &str, seconds: i64) -> Answer {
    let code = "anonymous_request_rate_limited";
    Answer::error(StatusCode::TOO_MANY_REQUESTS, code, words).retry_after(seconds)
}

/// `requireAnonymousListingDraftOwnerId`: the guest a request names, or how it is refused.
pub fn guest(call: &Call) -> Result<String, Answer> {
    let header = call.header(GUEST).unwrap_or_default();
    let guest = js::trim(&header);
    if guest.starts_with("anon_") {
        Ok(guest.to_owned())
    } else {
        Err(Refused::Nameless.told())
    }
}

/// `POST /guest/listing-draft-intents`
pub async fn keep(db: &Pool, guest: &str, body: Body) -> Result<Answer, Failed> {
    let body = match sent(body).await {
        // What cannot be read says nothing.
        Ok(body) => body.unwrap_or_else(|| json!({})),
        Err(refused) => return Ok(refused),
    };
    let draft = match Draft::read(&body) {
        Ok(draft) => draft,
        Err(refused) => return Ok(refused.told()),
    };
    let (most, days) = gate::drafts(db).await?;
    rows::all(db, EXPIRE, &[Bind::Text(guest)]).await?;
    let (options, id) = (js::stringify(&draft.options), create_id("ldi"));
    let [order, day, customer] = &draft.limits;
    let mut binds = vec![
        Bind::Text(guest),
        Bind::Text(&draft.item),
        Bind::Text(&draft.product),
        Bind::Text(&options),
        Bind::Text(&draft.price),
        Bind::Text(&draft.currency),
        Bind::Whole(draft.quantity),
        Bind::Maybe(order.as_deref()),
        Bind::Maybe(day.as_deref()),
        Bind::Maybe(customer.as_deref()),
        Bind::Text(&draft.source),
        Bind::Maybe(draft.summary.as_deref()),
        Bind::Whole(days),
    ];
    let mut kept = drafts(db, RENEW, &binds).await?;
    if kept.is_empty() {
        binds.extend([Bind::Text(&id), Bind::Whole(most)]);
        kept = drafts(db, KEEP, &binds).await?;
    }
    Ok(match kept.pop() {
        Some(row) => Answer::new(StatusCode::CREATED, told(row)),
        None => Refused::Rejected.told(),
    })
}

/// `POST /account/listing-draft-intents/{id}/claim`. An account that claims its own again is told of it.
pub async fn claim(db: &Pool, guest: &str, id: &str, account: &str) -> Result<Answer, Failed> {
    rows::all(db, EXPIRE, &[Bind::Text(guest)]).await?;
    let binds = [Bind::Text(id), Bind::Text(guest), Bind::Text(account)];
    let mut claimed = drafts(db, CLAIM, &binds).await?;
    if claimed.is_empty() {
        claimed = drafts(db, CLAIMED, &binds).await?;
    }
    Ok(match claimed.pop() {
        Some(row) => Answer::ok(told(row)),
        None => Refused::Rejected.told(),
    })
}

async fn drafts(db: &Pool, sql: &str, binds: &[Bind<'_>]) -> Result<Vec<Row>, Failed> {
    rows::all(db, &sql.replace("{columns}", COLUMNS), binds).await
}

/// `normalizeAnonymousListingDraftRow`
fn told(mut row: Row) -> Value {
    let options = options(row.get("selected_options")).unwrap_or_else(|| json!([]));
    row.insert("selected_options".into(), options);
    row.into()
}

/// What a guest would sell, in the form it is stored in.
#[derive(Debug, PartialEq)]
struct Draft {
    source: String,
    item: String,
    product: String,
    options: Value,
    summary: Option<String>,
    price: String,
    currency: String,
    quantity: i64,
    /// The most units of an order, of a day and of a customer.
    limits: [Option<String>; 3],
}

const FIELDS: [&str; 23] = [
    "sourcePath",
    "source_path",
    "catalogItemId",
    "catalog_item_id",
    "productId",
    "product_id",
    "selectedOptions",
    "selected_options",
    "productSummary",
    "product_summary",
    "priceAmount",
    "price_amount",
    "priceCurrencyCode",
    "price_currency_code",
    "quantityCap",
    "quantity_cap",
    "purchaseLimits",
    "maxUnitsPerOrder",
    "max_units_per_order",
    "maxUnitsPerDay",
    "max_units_per_day",
    "maxUnitsPerCustomerAccount",
    "max_units_per_customer_account",
];

impl Draft {
    /// `parseAnonymousListingDraftBody`, and then what `createAnonymousListingDraftIntent` asks of it.
    fn read(body: &Value) -> Result<Self, Refused> {
        if body.is_null() {
            return Err(Refused::Rejected);
        }
        closed(body, &FIELDS)?;
        let limits = &body["purchaseLimits"];
        if limits.is_object() {
            closed(limits, &[FIELDS[17], FIELDS[19], FIELDS[21]])?;
        }
        let currency = either(body, FIELDS[12], FIELDS[13]).and_then(Value::as_str);
        let currency = currency.map(|code| js::trim(code).to_ascii_uppercase());
        let currency = currency
            .filter(|code| code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_uppercase()));
        let currency = currency.ok_or(Refused::Currency)?;
        let chosen = either(body, FIELDS[6], FIELDS[7]);
        for option in chosen.and_then(Value::as_array).into_iter().flatten() {
            if option.is_object() {
                closed(option, &OPTION)?;
            }
        }

        let text = |name: usize| {
            let text = coerce::text(either(body, FIELDS[name], FIELDS[name + 1]));
            text.ok_or(Refused::Rejected)
        };
        let named = |name: usize| {
            let text = js::trim(&text(name)?).to_owned();
            (!text.is_empty()).then_some(text).ok_or(Refused::Rejected)
        };
        let source = named(0).ok();
        let source = source.filter(|path| path.starts_with('/') && !path.starts_with("//"));
        let price = cents(&text(10)?).filter(|cents| *cents > 0);
        let price = price.ok_or(Refused::Rejected)?;
        let summary = either(body, FIELDS[8], FIELDS[9]);
        let quantity = either(body, FIELDS[14], FIELDS[15]).and_then(coerce::number);
        let from = if limits.is_object() || limits.is_array() {
            limits
        } else {
            body
        };
        let limit = |name: usize| most(either(from, FIELDS[name], FIELDS[name + 1]));
        Ok(Self {
            source: source.ok_or(Refused::Rejected)?,
            item: named(2)?,
            product: named(4)?,
            options: options(chosen).ok_or(Refused::Rejected)?,
            summary: match summary {
                None => None,
                Some(_) => Some(text(8)?),
            },
            price: format!("{}.{:02}", price / 100, price % 100),
            currency,
            quantity: quantity.and_then(units).ok_or(Refused::Rejected)?,
            limits: [limit(17)?, limit(19)?, limit(21)?],
        })
    }
}

/// `value.first ?? value.second`
fn either<'a>(value: &'a Value, first: &str, second: &str) -> Option<&'a Value> {
    let of = |name: &str| value.get(name).filter(|value| !value.is_null());
    of(first).or_else(|| of(second))
}

/// `assertClosedObject`. A list and a text have fields too, which are their places.
fn closed(value: &Value, known: &[&str]) -> Result<(), Refused> {
    let is_closed = match value {
        Value::Object(fields) => fields.keys().all(|name| known.contains(&name.as_str())),
        Value::Array(items) => items.is_empty(),
        Value::String(text) => text.is_empty(),
        _ => true,
    };
    is_closed.then_some(()).ok_or(Refused::Field)
}

/// A number of units a column holds.
fn units(number: f64) -> Option<i64> {
    let is_one = number.fract() == 0.0 && (1.0..=f64::from(i32::MAX)).contains(&number);
    is_one.then_some(number as i64)
}

/// `parseLimitValue` and `normalizeOptionalPositiveInteger`: what is no number is no limit.
fn most(value: Option<&Value>) -> Result<Option<String>, Refused> {
    let Some(value) = value.filter(|value| **value != "") else {
        return Ok(None);
    };
    let number = coerce::number(value).ok_or(Refused::Rejected)?;
    if !number.is_finite() {
        return Ok(None);
    }
    let units = units(number).ok_or(Refused::Rejected)?;
    Ok(Some(units.to_string()))
}

const OPTION: [&str; 2] = ["dimensionId", "optionId"];

/// `normalizeSelectedOptions`: those that name both. None where a name has no text.
fn options(chosen: Option<&Value>) -> Option<Value> {
    let chosen = chosen.and_then(Value::as_array).into_iter().flatten();
    let mut options = Vec::new();
    for option in chosen.filter(|option| option.is_object()) {
        let of = |name: &str| Some(js::trim(&coerce::text(option.get(name))?).to_owned());
        let [dimension, value] = [of(OPTION[0])?, of(OPTION[1])?];
        if !dimension.is_empty() && !value.is_empty() {
            options.push(json!({ "dimensionId": dimension, "optionId": value }));
        }
    }
    Some(options.into())
}

/// What each refusal is called in `listingErrorContract` or by its words, and how it is told.
#[cfg(test)]
pub fn refusals() -> [(&'static str, Answer); 5] {
    [
        ("unknown-field", Refused::Field.told()),
        ("price-currency-invalid", Refused::Currency.told()),
        ("command-rejected", Refused::Rejected.told()),
        ("anonymous.listing.draft.required", Refused::Nameless.told()),
        ("anonymous.request.rate.limited", limited(1)),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body() -> Value {
        json!({
            "sourcePath": " /items/a ",
            "catalogItemId": "cat_1",
            "productId": "cat_1::raw",
            "priceAmount": "4.5",
            "priceCurrencyCode": " usd ",
            "quantityCap": 2,
        })
    }

    fn with(name: &str, value: Value) -> Result<Draft, Refused> {
        let mut body = body();
        body[name] = value;
        Draft::read(&body)
    }

    #[test]
    fn a_draft_is_read_in_the_form_it_is_stored_in() {
        let draft = Draft::read(&body()).unwrap();
        assert_eq!(draft.source, "/items/a");
        assert_eq!(
            (draft.price.as_str(), draft.currency.as_str()),
            ("4.50", "USD")
        );
        assert_eq!((draft.quantity, &draft.summary), (2, &None));
        assert_eq!(draft.options, json!([]));
        assert_eq!(draft.limits, [None, None, None]);
        let snake = json!({
            "source_path": "/a",
            "catalog_item_id": "cat_1",
            "product_id": 7,
            "selected_options": [
                { "optionId": " o ", "dimensionId": "d" },
                { "dimensionId": "d" },
                [1],
                null,
            ],
            "product_summary": "",
            "price_amount": 3,
            "price_currency_code": "EUR",
            "quantity_cap": "0x10",
            "max_units_per_order": " 2 ",
            "max_units_per_day": "ten",
            "max_units_per_customer_account": "",
        });
        let draft = Draft::read(&snake).unwrap();
        assert_eq!(
            (draft.product.as_str(), draft.price.as_str()),
            ("7", "3.00")
        );
        assert_eq!(
            js::stringify(&draft.options),
            r#"[{"dimensionId":"d","optionId":"o"}]"#
        );
        assert_eq!((draft.quantity, draft.summary), (16, Some(String::new())));
        assert_eq!(draft.limits, [Some("2".into()), None, None]);
    }

    #[test]
    fn limits_are_read_from_their_own_object_when_there_is_one() {
        let mut body = body();
        body["maxUnitsPerOrder"] = json!(3);
        let limits = |body: &Value| Draft::read(body).unwrap().limits;
        assert_eq!(limits(&body), [Some("3".into()), None, None]);
        body["purchaseLimits"] = json!({ "maxUnitsPerDay": 4 });
        assert_eq!(limits(&body), [None, Some("4".into()), None]);
        body["purchaseLimits"] = json!([]);
        assert_eq!(limits(&body), [None, None, None]);
        body["purchaseLimits"] = json!("none");
        assert_eq!(limits(&body), [Some("3".into()), None, None]);
    }

    #[test]
    fn what_is_wrong_with_a_draft_is_told_by_its_kind() {
        for (name, value, right) in [
            ("price", json!(1), Refused::Field),
            (
                "purchaseLimits",
                json!({ "max_units_per_day": 1 }),
                Refused::Field,
            ),
            (
                "selectedOptions",
                json!([{ "dimensionId": "d", "name": 1 }]),
                Refused::Field,
            ),
            ("priceCurrencyCode", json!("US"), Refused::Currency),
            ("priceCurrencyCode", json!(["USD"]), Refused::Currency),
            ("priceCurrencyCode", Value::Null, Refused::Currency),
            (
                "sourcePath",
                json!("//elsewhere.example"),
                Refused::Rejected,
            ),
            ("sourcePath", json!("items"), Refused::Rejected),
            ("catalogItemId", json!(" "), Refused::Rejected),
            ("productId", Value::Null, Refused::Rejected),
            ("priceAmount", json!("0.00"), Refused::Rejected),
            ("priceAmount", json!("1.005"), Refused::Rejected),
            ("quantityCap", Value::Null, Refused::Rejected),
            ("quantityCap", json!(1.5), Refused::Rejected),
            ("quantityCap", json!(2_147_483_648_i64), Refused::Rejected),
            ("maxUnitsPerOrder", json!(0), Refused::Rejected),
            (
                "productSummary",
                json!({ "toString": 1 }),
                Refused::Rejected,
            ),
        ] {
            assert_eq!(with(name, value.clone()), Err(right), "{name} {value}");
        }
        for (body, right) in [
            (Value::Null, Refused::Rejected),
            (json!([1]), Refused::Field),
            (json!("text"), Refused::Field),
            (json!([]), Refused::Currency),
            (json!(7), Refused::Currency),
        ] {
            assert_eq!(Draft::read(&body), Err(right), "{body}");
        }
    }
}
