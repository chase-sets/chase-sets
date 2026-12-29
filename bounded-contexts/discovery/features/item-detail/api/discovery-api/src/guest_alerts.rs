//! What a guest asks to be told of, kept until they have signed in: `createAnonymousProductAlertIntent`. It
//! is a row and no event. The TypeScript API lets an account claim it.

use crate::{
    alerts::{Asked, options},
    products::{Chosen, in_order},
    refusal::{Stop, members, text},
};
use chase_sets_api_mounts::{
    Answer, Call, Failed, Limit, Limiter, Limits,
    rows::{self, Bind, unread},
};
use chase_sets_event_store::{Pool, create_id};
use chase_sets_projection_runner::{js, time};
use discovery_seller_overlay::{collation::EnglishOfferCollation, projection::OfferCollation};
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const NO_GUEST: &str =
    "Watch alert registration expired. Start a new alert from the item page.";
pub const TOO_OFTEN: &str =
    "Too many anonymous Watch alert requests. Wait a few minutes and try again.";
const NO_PATH: &str = "Product Alert source path is required.";
const ODD_PATH: &str = "Product Alert source path is invalid.";
const NO_CURRENCY: &str = "Price threshold currency is invalid.";
const HALF: &str = "Price threshold must include both amount and currency.";
const TOO_MANY: &str =
    "Too many saved Watch alerts. Finish registration or wait before saving another alert.";

const GUEST: &str = "x-discovery-anonymous-product-alert-id";
/// `MAX_ACTIVE_ANONYMOUS_PRODUCT_ALERT_INTENTS`
const MOST: usize = 20;
/// `ANONYMOUS_PRODUCT_ALERT_TTL_MS`
const KEPT: Duration = Duration::from_secs(30 * 24 * 60 * 60);

const EXPIRE: &str = "UPDATE discovery_anonymous_product_alert_intents \
    SET status = 'expired', updated_at = now() \
    WHERE anonymous_owner_id = $1 AND status = 'active' AND expires_at <= now()";
const SAME: &str = "SELECT intent_id FROM discovery_anonymous_product_alert_intents \
    WHERE anonymous_owner_id = $1 AND status = 'active' AND expires_at > now() \
        AND market_side = $2 AND catalog_catalog_item_id = $3 AND product_id = $4 \
        AND selected_options = $5::jsonb AND threshold_amount IS NOT DISTINCT FROM $6::numeric \
        AND threshold_currency_code IS NOT DISTINCT FROM $7 \
    ORDER BY updated_at DESC LIMIT 1";
const AGAIN: &str = "UPDATE discovery_anonymous_product_alert_intents \
    SET source_path = $2, product_summary = $3, expires_at = $4::timestamptz, updated_at = now() \
    WHERE intent_id = $1 RETURNING *";
const ACTIVE: &str = "SELECT intent_id FROM discovery_anonymous_product_alert_intents \
    WHERE anonymous_owner_id = $1 AND status = 'active' AND expires_at > now()";
const KEEP: &str = "INSERT INTO discovery_anonymous_product_alert_intents \
        (intent_id, anonymous_owner_id, source_path, market_side, catalog_catalog_item_id, \
        product_id, selected_options, product_summary, threshold_amount, \
        threshold_currency_code, expires_at) \
    VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::numeric, $10, $11::timestamptz) \
    RETURNING *";

/// How often one address may ask, until a policy says otherwise.
pub fn limiter() -> Limiter {
    let compiled = Limit {
        max: 30,
        window_ms: 10 * 60 * 1_000,
        disabled: false,
    };
    Limiter::new("discovery.product-alert.anonymous-capture", compiled)
}

/// The address a request says it comes from: `publicClientRequestKey`.
fn address(call: &Call) -> String {
    let named = |name| {
        let header = call.header(name)?;
        let first = header.split(',').next().unwrap_or_default();
        let whole = if name == "x-forwarded-for" {
            first
        } else {
            &header
        };
        let address = js::trim(whole);
        (!address.is_empty()).then(|| address.to_owned())
    };
    let mut names = ["x-forwarded-for", "cf-connecting-ip", "x-real-ip"].into_iter();
    names.find_map(named).unwrap_or_else(|| "local".into())
}

/// `POST /guest/product-alert-intents`. Who asks and how often is settled before the body is read.
pub async fn keep(
    db: &Pool,
    collation: &EnglishOfferCollation,
    limiter: &Limiter,
    limits: &Limits,
    call: Call,
) -> Result<Answer, Stop> {
    let guest = call.header(GUEST).unwrap_or_default();
    let guest = js::trim(&guest);
    if !guest.starts_with("anon_") {
        let code = "anonymous_product_alert_required";
        return Ok(Answer::error(StatusCode::BAD_REQUEST, code, NO_GUEST));
    }
    if let Some(seconds) = limiter.limited(limits, &address(&call)).await {
        let code = "anonymous_request_rate_limited";
        let refused = Answer::error(StatusCode::TOO_MANY_REQUESTS, code, TOO_OFTEN);
        return Ok(refused.retry_after(seconds));
    }
    let body = match members(call.body, "sourcePath").await? {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let path = text(body.get("sourcePath"))?;
    let asked = Asked::of(&body, collation)?;
    let path = internal(&path)?;
    let (amount, currency) = (asked.amount()?, asked.currency(NO_CURRENCY)?);
    if amount.is_some() != currency.is_some() {
        return Err(Stop::said(HALF));
    }
    let product = asked.resolve(db, collation).await?;
    let until = until().ok_or_else(|| Failed("no time to keep it until".into()))?;
    let chosen = js::stringify(&options(&product.options));
    let summary = Bind::Maybe(product.summary.as_deref());
    // What makes two of them the same.
    let asked = [
        Bind::Text(guest),
        Bind::Text(asked.side),
        Bind::Text(&product.item),
        Bind::Text(&product.id),
        Bind::Text(&chosen),
        Bind::Maybe(amount.as_deref()),
        Bind::Maybe(currency.as_deref()),
    ];

    rows::all(db, EXPIRE, &asked[..1]).await?;
    let known = rows::all(db, SAME, &asked).await?;
    let stored = if let Some(known) = known.first() {
        Stop::unless_stored(path)?;
        let id = known["intent_id"].as_str().ok_or_else(unread)?;
        let again = [
            Bind::Text(id),
            Bind::Text(path),
            summary,
            Bind::Text(&until),
        ];
        rows::all(db, AGAIN, &again).await?
    } else {
        if rows::all(db, ACTIVE, &asked[..1]).await?.len() >= MOST {
            return Err(Stop::said(TOO_MANY));
        }
        Stop::unless_stored(path)?;
        let id = create_id("pai");
        let [guest, side, item, of_item, chosen, amount, currency] = asked;
        let kept = [
            Bind::Text(&id),
            guest,
            Bind::Text(path),
            side,
            item,
            of_item,
            chosen,
            summary,
            amount,
            currency,
            Bind::Text(&until),
        ];
        rows::all(db, KEEP, &kept).await?
    };
    let intent = stored.first().ok_or_else(unread)?;
    Ok(Answer::new(StatusCode::CREATED, told(intent, collation)?))
}

/// A path of the shop itself.
fn internal(path: &str) -> Result<&str, Stop> {
    match js::trim(path) {
        "" => Err(Stop::said(NO_PATH)),
        path if path.starts_with('/') && !path.starts_with("//") => Ok(path),
        _ => Err(Stop::said(ODD_PATH)),
    }
}

fn until() -> Option<String> {
    let until = SystemTime::now().duration_since(UNIX_EPOCH).ok()? + KEPT;
    time::iso(until.as_millis().try_into().ok()?)
}

/// `normalizeAnonymousProductAlertIntentRow`
fn told(row: &Map<String, Value>, collation: &EnglishOfferCollation) -> Result<Value, Stop> {
    let of = |name: &str| row.get(name).cloned().ok_or_else(unread);
    let mut chosen = Vec::new();
    for one in of("selected_options")?.as_array().into_iter().flatten() {
        chosen.push(Chosen {
            dimension: text(one.get("dimensionId"))?,
            option: text(one.get("optionId"))?,
        });
    }
    let chosen = in_order(chosen, |left, right| collation.compare_text(left, right));
    Ok(json!({
        "intent_id": of("intent_id")?,
        "anonymous_owner_id": of("anonymous_owner_id")?,
        "source_path": of("source_path")?,
        "market_side": of("market_side")?,
        "catalog_item_id": of("catalog_catalog_item_id")?,
        "product_id": of("product_id")?,
        "selected_options": options(&chosen),
        "product_summary": of("product_summary")?,
        "threshold_amount": of("threshold_amount")?,
        "threshold_currency_code": of("threshold_currency_code")?,
        "status": of("status")?,
        "claimed_account_id": of("claimed_account_id")?,
        "claimed_alert_id": of("claimed_alert_id")?,
        "claimed_at": of("claimed_at")?,
        "expires_at": of("expires_at")?,
        "created_at": of("created_at")?,
        "updated_at": of("updated_at")?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Commits, Params, Query};
    use http::{HeaderMap, HeaderValue};

    #[test]
    fn an_address_is_the_first_one_named() {
        for (headers, told) in [
            (&[][..], "local"),
            (&[("x-forwarded-for", " 192.0.2.1 , 10.0.0.1")], "192.0.2.1"),
            (
                &[
                    ("x-forwarded-for", " , 10.0.0.1"),
                    ("x-real-ip", "192.0.2.4"),
                ],
                "192.0.2.4",
            ),
            (
                &[
                    ("x-real-ip", "192.0.2.4"),
                    ("cf-connecting-ip", " 192.0.2.3 "),
                ],
                "192.0.2.3",
            ),
            (&[("cf-connecting-ip", "a,b")], "a,b"),
            (&[("x-real-ip", " ")], "local"),
        ] {
            let headers = headers
                .iter()
                .map(|&(name, value)| (name.parse().unwrap(), HeaderValue::from_static(value)));
            let call = Call {
                caller: None,
                params: Params::default(),
                query: Query::parse(None),
                headers: headers.collect::<HeaderMap>(),
                body: Body::empty(),
                trace: None,
                commits: Commits::default(),
            };
            assert_eq!(address(&call), told);
        }
    }

    #[test]
    fn a_path_leads_within_the_shop() {
        assert_eq!(internal(" /items/a?b=//c "), Ok("/items/a?b=//c"));
        assert_eq!(internal("\u{feff} "), Err(Stop::said(NO_PATH)));
        for path in ["items", "//elsewhere.example", "https://elsewhere.example"] {
            assert_eq!(internal(path), Err(Stop::said(ODD_PATH)), "{path}");
        }
    }

    #[test]
    fn what_is_kept_is_told_without_columns_of_another_release() {
        let row = json!({
            "intent_id": "pai_1",
            "anonymous_owner_id": "anon_1",
            "source_path": "/",
            "market_side": "offer",
            "catalog_catalog_item_id": "cat_1",
            "product_id": "cat_1::",
            "selected_options": [
                { "optionId": "x", "dimensionId": "b", "more": 1 },
                { "optionId": 5, "dimensionId": "a" },
                { "optionId": null, "dimensionId": "c" },
            ],
            "product_summary": null,
            "threshold_amount": "300.00",
            "threshold_currency_code": "USD",
            "status": "active",
            "claimed_account_id": null,
            "claimed_alert_id": null,
            "claimed_at": null,
            "expires_at": "2026-01-31T00:00:00.000Z",
            "created_at": "2026-01-01T00:00:00.000Z",
            "updated_at": "2026-01-01T00:00:00.000Z",
            "of_another_release": true,
        });
        let collation = EnglishOfferCollation::try_new().unwrap();
        let intent = told(row.as_object().unwrap(), &collation).unwrap();
        assert_eq!(intent["catalog_item_id"], "cat_1");
        assert_eq!(
            intent["selected_options"].to_string(),
            r#"[{"dimensionId":"a","optionId":"5"},{"dimensionId":"b","optionId":"x"}]"#
        );
        assert_eq!(intent.as_object().unwrap().len(), 17);
        assert_eq!(told(&Map::new(), &collation), Err(unread().into()));
    }
}
