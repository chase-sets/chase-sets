//! What a guest asks to be told of, kept until they have signed in: `createAnonymousProductAlertIntent`. It
//! is a row and no event. The account they sign in to claims it, and then it is a Product Alert:
//! `claimAnonymousProductAlertIntent`.

use crate::{
    alerts::{Alerts, Asked, options},
    products::{Chosen, in_order},
    refusal::{Stop, members, text},
};
use chase_sets_api_mounts::{Answer, Call, Failed, Limit, Limiter, Limits, coerce, rows::unread};
use chase_sets_event_store::{NewEvent, Param, Pool, Row, Session, Type, column, create_id};
use chase_sets_projection_runner::{js, postgres::row::node_row, time};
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

const NO_INTENT: &str = "Watch alert was not found. Start a new alert from the item page.";
const TAKEN: &str = "Watch alert is no longer available. Start a new alert from the item page.";

const GUEST: &str = "x-discovery-anonymous-product-alert-id";
/// `MAX_ACTIVE_ANONYMOUS_PRODUCT_ALERT_INTENTS`
const MOST: usize = 20;
/// `ANONYMOUS_PRODUCT_ALERT_TTL_MS`
const KEPT: Duration = Duration::from_secs(30 * 24 * 60 * 60);

/// The saves of one guest wait for each other, in both APIs: `saveForGuest`.
const WAIT: &str = "SET LOCAL lock_timeout = '2s'";
const ALONE: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
const EXPIRE: &str = "UPDATE discovery_anonymous_product_alert_intents \
    SET status = 'expired', updated_at = now() \
    WHERE anonymous_owner_id = $1 AND status = 'active' AND expires_at <= now()";
const SAME: &str = "SELECT intent_id FROM discovery_anonymous_product_alert_intents \
    WHERE anonymous_owner_id = $1 AND status = 'active' AND expires_at > now() \
        AND market_side = $2 AND catalog_catalog_item_id = $3 AND product_id = $4 \
        AND selected_options = $5::jsonb AND threshold_amount IS NOT DISTINCT FROM $6::numeric \
        AND threshold_currency_code IS NOT DISTINCT FROM $7 \
    ORDER BY updated_at DESC LIMIT 1 FOR UPDATE";
const AGAIN: &str = "UPDATE discovery_anonymous_product_alert_intents \
    SET source_path = $2, product_summary = $3, expires_at = $4::timestamptz, updated_at = now() \
    WHERE intent_id = $1";
const ACTIVE: &str = "SELECT intent_id FROM discovery_anonymous_product_alert_intents \
    WHERE anonymous_owner_id = $1 AND status = 'active' AND expires_at > now()";
const KEEP: &str = "INSERT INTO discovery_anonymous_product_alert_intents \
        (intent_id, anonymous_owner_id, source_path, market_side, catalog_catalog_item_id, \
        product_id, selected_options, product_summary, threshold_amount, \
        threshold_currency_code, expires_at) \
    VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::numeric, $10, $11::timestamptz)";
const INTENT: &str = "FROM discovery_anonymous_product_alert_intents \
    WHERE intent_id = $1 AND anonymous_owner_id = $2";
const CLAIM: &str = "UPDATE discovery_anonymous_product_alert_intents \
    SET status = 'claimed', claimed_account_id = $3, claimed_alert_id = $4, claimed_at = now(), \
        updated_at = now() \
    WHERE intent_id = $1 AND anonymous_owner_id = $2 AND status = 'active' \
        AND expires_at > now()";
/// What a guest is told of it.
const TOLD: &str = "intent_id, anonymous_owner_id, source_path, market_side, \
    catalog_catalog_item_id AS catalog_item_id, product_id, selected_options, product_summary, \
    threshold_amount::text AS threshold_amount, threshold_currency_code, status, \
    claimed_account_id, claimed_alert_id, claimed_at, expires_at, created_at, updated_at";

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

/// The guest a request says it is from: `requireAnonymousProductAlertOwnerId`.
pub fn guest(call: &Call) -> Option<String> {
    let guest = call.header(GUEST)?;
    let guest = js::trim(&guest);
    coerce::is_guest(guest).then(|| guest.to_owned())
}

fn no_guest() -> Answer {
    let code = "anonymous_product_alert_required";
    Answer::error(StatusCode::BAD_REQUEST, code, NO_GUEST)
}

/// `POST /guest/product-alert-intents`. Who asks and how often is settled before the body is read.
pub async fn keep(
    db: &Pool,
    collation: &EnglishOfferCollation,
    limiter: &Limiter,
    limits: &Limits,
    call: Call,
) -> Result<Answer, Stop> {
    let Some(guest) = guest(&call) else {
        return Ok(no_guest());
    };
    let guest = guest.as_str();
    if let Some(seconds) = limiter.limited(limits, &address(&call)).await {
        let code = "anonymous_request_rate_limited";
        let refused = Answer::error(StatusCode::TOO_MANY_REQUESTS, code, TOO_OFTEN);
        return Ok(refused.retry_after(seconds));
    }
    let body = match members(call.body).await {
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
    let wish = Wish {
        guest,
        path,
        // What makes two of them the same.
        of: [
            (&guest, Type::TEXT),
            (&asked.side, Type::TEXT),
            (&product.item, Type::TEXT),
            (&product.id, Type::TEXT),
            (&chosen, Type::TEXT),
            (&amount, Type::TEXT),
            (&currency, Type::TEXT),
        ],
        summary: product.summary,
        until,
    };
    let mut session = db.session().await?;
    session.begin().await?;
    let intent = match wish.save(&mut session).await {
        Ok(intent) => intent,
        Err(stop) => {
            // A connection that cannot roll back is closed, which does.
            let _ = session.rollback().await;
            return Err(stop);
        }
    };
    session.commit().await?;
    Ok(Answer::new(StatusCode::CREATED, told(intent, collation)?))
}

/// `POST /account/product-alert-intents/{id}/claim`. The row is claimed first and names the alert,
/// which is set after it. Whatever stops that, the next try finds the name and sets the alert, or
/// finds it set. What would be refused is refused while the guest still has what they asked for.
pub async fn claim(alerts: &Alerts<'_>, guest: Option<String>, id: &str) -> Result<Answer, Stop> {
    let Some(guest) = guest else {
        return Ok(no_guest());
    };
    let (db, account) = (alerts.db, alerts.maker.account());
    let kept = intent(alerts, &guest, id).await?;
    let mut kept = kept.ok_or_else(|| Stop::said(NO_INTENT))?;
    if kept["status"] == "active" {
        let alert = create_id("pal");
        let event = alerts.creation(&alert, &wished(&kept, alerts)?).await?;
        let of: [Param<'_>; 4] = [
            (&id, Type::TEXT),
            (&guest, Type::TEXT),
            (&account, Type::TEXT),
            (&alert, Type::TEXT),
        ];
        let claimed = {
            let mut session = db.session().await?;
            let claimed = session
                .query(&format!("{CLAIM} RETURNING {TOLD}"), &of)
                .await?;
            row(claimed.first(), alerts.collation)?
        };
        if let Some(claimed) = claimed {
            settle(alerts, &alert, event).await?;
            return Ok(Answer::ok(claimed));
        }
        // It expired, or another request was first.
        let held = intent(alerts, &guest, id).await?;
        kept = held.ok_or_else(|| Stop::said(TAKEN))?;
    }
    let is_own = kept["status"] == "claimed" && kept["claimed_account_id"] == account;
    let alert = kept["claimed_alert_id"].as_str().unwrap_or_default();
    if !is_own || alert.is_empty() {
        return Err(Stop::said(TAKEN));
    }
    if alerts.made(alert).await?.is_none() {
        let event = alerts.creation(alert, &wished(&kept, alerts)?).await?;
        settle(alerts, alert, event).await?;
    }
    Ok(Answer::ok(kept))
}

/// Sets the alert a claimed row names. One that could not be stored may be stored all the same, now
/// or by another request for the same claim.
async fn settle(alerts: &Alerts<'_>, alert: &str, event: NewEvent) -> Result<(), Stop> {
    let Err(stop) = alerts.set(alert, event).await else {
        return Ok(());
    };
    alerts.made(alert).await?.map(|_| ()).ok_or(stop)
}

/// What a kept row asks for.
fn wished(intent: &Value, alerts: &Alerts<'_>) -> Result<Asked, Stop> {
    let asked = json!({
        "marketSide": intent["market_side"],
        "catalogItemId": intent["catalog_item_id"],
        "productId": intent["product_id"],
        "selectedOptions": intent["selected_options"],
        "thresholdAmount": intent["threshold_amount"],
        "thresholdCurrencyCode": intent["threshold_currency_code"],
    });
    Asked::of(&asked, alerts.collation)
}

/// What a guest kept, once what is too old has expired.
async fn intent(alerts: &Alerts<'_>, guest: &str, id: &str) -> Result<Option<Value>, Stop> {
    // No column holds a text with a NUL.
    if id.contains('\0') {
        return Ok(None);
    }
    let mut session = alerts.db.session().await?;
    session.execute(EXPIRE, &[(&guest, Type::TEXT)]).await?;
    let of: [Param<'_>; 2] = [(&id, Type::TEXT), (&guest, Type::TEXT)];
    let query = format!("SELECT {TOLD} {INTENT}");
    row(session.query(&query, &of).await?.first(), alerts.collation)
}

fn row(row: Option<&Row>, collation: &EnglishOfferCollation) -> Result<Option<Value>, Stop> {
    let row = row.map(node_row).transpose().map_err(|_| unread())?;
    row.map(|row| told(row, collation)).transpose()
}

/// What a guest asks to keep, once nothing is wrong with it.
struct Wish<'a> {
    guest: &'a str,
    path: &'a str,
    of: [Param<'a>; 7],
    summary: Option<String>,
    until: String,
}

impl Wish<'_> {
    /// Keeps it, alone among the saves of its guest, so that there is one of each and no more than so many.
    async fn save(&self, session: &mut Session) -> Result<Map<String, Value>, Stop> {
        let name = format!("discovery.guest-product-alerts:{}", self.guest);
        session.batch(WAIT).await?;
        session.query(ALONE, &[(&name, Type::TEXT)]).await?;
        session.execute(EXPIRE, &self.of[..1]).await?;
        let known = session.query(SAME, &self.of).await?;
        let stored = if let Some(known) = known.first() {
            let id: String = column(known, 0)?;
            let again: [Param<'_>; 4] = [
                (&id, Type::TEXT),
                (&self.path, Type::TEXT),
                (&self.summary, Type::TEXT),
                (&self.until, Type::TEXT),
            ];
            session
                .query(&format!("{AGAIN} RETURNING {TOLD}"), &again)
                .await?
        } else {
            if session.query(ACTIVE, &self.of[..1]).await?.len() >= MOST {
                return Err(Stop::said(TOO_MANY));
            }
            let id = create_id("pai");
            let [guest, side, item, product, chosen, amount, currency] = self.of.clone();
            let kept: [Param<'_>; 11] = [
                (&id, Type::TEXT),
                guest,
                (&self.path, Type::TEXT),
                side,
                item,
                product,
                chosen,
                (&self.summary, Type::TEXT),
                amount,
                currency,
                (&self.until, Type::TEXT),
            ];
            session
                .query(&format!("{KEEP} RETURNING {TOLD}"), &kept)
                .await?
        };
        let stored = stored.first().map(node_row);
        Ok(stored.and_then(Result::ok).ok_or_else(unread)?)
    }
}

/// A path of the shop itself.
fn internal(path: &str) -> Result<&str, Stop> {
    match js::trim(path) {
        // No column holds a text with a NUL.
        path if path.is_empty() || path.contains('\0') => Err(Stop::said(NO_PATH)),
        path if path.starts_with('/') && !path.starts_with("//") => Ok(path),
        _ => Err(Stop::said(ODD_PATH)),
    }
}

fn until() -> Option<String> {
    let until = SystemTime::now().duration_since(UNIX_EPOCH).ok()? + KEPT;
    time::iso(until.as_millis().try_into().ok()?)
}

/// A row with its options in order: `normalizeAnonymousProductAlertIntentRow`
fn told(row: Map<String, Value>, collation: &EnglishOfferCollation) -> Result<Value, Stop> {
    let mut intent = Value::Object(row);
    let mut chosen = Vec::new();
    for one in intent["selected_options"].as_array().into_iter().flatten() {
        chosen.push(Chosen {
            dimension: text(one.get("dimensionId"))?,
            option: text(one.get("optionId"))?,
        });
    }
    let chosen = in_order(chosen, |left, right| collation.compare_text(left, right));
    intent["selected_options"] = options(&chosen);
    Ok(intent)
}
#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::{Body, Commits, Params, Query};
    use http::{HeaderMap, HeaderValue};

    fn call(headers: HeaderMap) -> Call {
        Call {
            caller: None,
            params: Params::default(),
            query: Query::parse(None),
            headers,
            body: Body::empty(),
            trace: None,
            commits: Commits::default(),
        }
    }

    #[test]
    fn a_guest_has_a_name_after_the_prefix() {
        for (header, named) in [
            (" anon_1 ", Some("anon_1")),
            ("anon_ 1", None),
            ("anon_", None),
            ("anon_ ", None),
            ("guest_1", None),
            ("", None),
        ] {
            let headers =
                HeaderMap::from_iter([(GUEST.parse().unwrap(), HeaderValue::from_static(header))]);
            assert_eq!(guest(&call(headers)).as_deref(), named, "{header:?}");
        }
        assert_eq!(guest(&call(HeaderMap::new())), None);
    }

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
            assert_eq!(address(&call(headers.collect())), told);
        }
    }

    #[test]
    fn a_path_leads_within_the_shop() {
        assert_eq!(internal(" /items/a?b=//c "), Ok("/items/a?b=//c"));
        for none in ["\u{feff} ", "/a\0b"] {
            assert_eq!(internal(none), Err(Stop::said(NO_PATH)));
        }
        for path in ["items", "//elsewhere.example", "https://elsewhere.example"] {
            assert_eq!(internal(path), Err(Stop::said(ODD_PATH)), "{path}");
        }
    }

    #[test]
    fn what_is_kept_is_told_with_its_options_in_order() {
        let told = |options: Value| {
            let row = json!({ "intent_id": "pai_1", "selected_options": options });
            let collation = EnglishOfferCollation::try_new().unwrap();
            let Value::Object(row) = row else {
                unreachable!()
            };
            told(row, &collation).unwrap()
        };
        let intent = told(json!([
            { "optionId": "x", "dimensionId": "b", "more": 1 },
            { "optionId": 5, "dimensionId": "A" },
            { "optionId": null, "dimensionId": "c" },
        ]));
        assert_eq!(intent["intent_id"], "pai_1");
        assert_eq!(
            intent["selected_options"].to_string(),
            r#"[{"dimensionId":"A","optionId":"5"},{"dimensionId":"b","optionId":"x"}]"#
        );
        assert_eq!(told(json!({}))["selected_options"], json!([]));
    }
}
