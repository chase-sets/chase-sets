//! What an account changes of its Product Alerts: the changes of `product-alerts/api/route.ts`,
//! `runtime.ts` and `domain/domain.ts`. An alert is a stream of its own, and its page follows.

use crate::{
    maker::Maker,
    products::{Chosen, Product, in_order, resolve},
    refusal::{Stop, maybe, members, text},
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, money,
    rows::{self, Bind},
};
use chase_sets_event_store::{NewEvent, Pool, Session, Stored, create_id, read_stream};
use chase_sets_projection_runner::js;
use discovery_seller_overlay::{collation::EnglishOfferCollation, projection::OfferCollation};
use http::StatusCode;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const NOT_FOUND: &str = "Product Alert was not found.";
const NO_ATTEMPT: &str = "Product Alert attempt id is invalid.";
const NO_ACCOUNT: &str = "Product Alert requires an account.";
const NO_MONEY: &str = "Price threshold must be a valid decimal.";
const NO_CURRENCY: &str = "Price threshold currency is invalid.";
const HALF: &str = "Product Alert threshold must include both amount and currency.";
const NO_ISO: &str = "Product Alert threshold currency must be a three-letter ISO-4217 code.";
const NOT_MADE: &str = "Product Alert must be created first.";
const DELETED: &str = "Deleted Product Alerts cannot be changed.";

const CREATED: &str = "discovery.product-alert.created";

const PAGE: &str = "SELECT status FROM discovery_product_alert_pages \
    WHERE account_id = $1 AND alert_id = $2";

/// What someone asks to be told of, as a request says it.
#[derive(Debug, PartialEq)]
pub struct Asked {
    pub side: &'static str,
    item: String,
    product: String,
    options: Vec<Chosen>,
    amount: Option<String>,
    currency: Option<String>,
}

impl Asked {
    pub fn of(body: &Value, collation: &EnglishOfferCollation) -> Result<Self, Stop> {
        let list = body.get("selectedOptions").and_then(Value::as_array);
        let mut options = Vec::new();
        for one in list.into_iter().flatten() {
            if let (Some(dimension), Some(option)) = (one.get("dimensionId"), one.get("optionId")) {
                options.push(Chosen {
                    dimension: text(Some(dimension))?,
                    option: text(Some(option))?,
                });
            }
        }
        // The words of a request for its product are read and not kept.
        maybe(body.get("productSummary"))?;
        let is_offer = body.get("marketSide").and_then(Value::as_str) == Some("offer");
        Ok(Self {
            side: if is_offer { "offer" } else { "listing" },
            item: text(body.get("catalogItemId"))?,
            product: text(body.get("productId"))?,
            options: in_order(options, |left, right| collation.compare_text(left, right)),
            amount: maybe(body.get("thresholdAmount"))?,
            currency: maybe(body.get("thresholdCurrencyCode"))?,
        })
    }

    pub async fn resolve(
        &self,
        db: &Pool,
        collation: &EnglishOfferCollation,
    ) -> Result<Product, Stop> {
        let compare = |left: &str, right: &str| collation.compare_text(left, right);
        resolve(db, &self.item, &self.product, &self.options, compare).await
    }

    /// The amount to the cent, or none: `normalizeOptionalMoney`.
    pub fn amount(&self) -> Result<Option<String>, Stop> {
        let Some(amount) = said(self.amount.as_deref()) else {
            return Ok(None);
        };
        let is_money = amount.starts_with(|first: char| first.is_ascii_digit());
        let cents = is_money.then(|| money::cents(amount)).flatten();
        let cents = cents.ok_or_else(|| Stop::said(NO_MONEY))?;
        Ok(Some(money::amount(cents)))
    }

    /// The three letters of a currency, or none.
    pub fn currency(&self, why: &str) -> Result<Option<String>, Stop> {
        let currency = said(self.currency.as_deref()).map(str::to_uppercase);
        let is_one = |code: &String| {
            code.len() == 3 && code.bytes().all(|letter| letter.is_ascii_uppercase())
        };
        if currency.as_ref().is_none_or(is_one) {
            Ok(currency)
        } else {
            Err(Stop::said(why))
        }
    }
}

/// `normalizeOptionalText`
fn said(text: Option<&str>) -> Option<&str> {
    text.map(js::trim).filter(|text| !text.is_empty())
}

pub fn options(chosen: &[Chosen]) -> Value {
    let one = |one: &Chosen| json!({ "dimensionId": one.dimension, "optionId": one.option });
    chosen.iter().map(one).collect()
}

/// The alert that one attempt to set it owns: the account, the attempt and what was asked. The same
/// request sent again is the same alert, and another one under the same attempt is another alert:
/// `attemptProductAlertId`.
fn id_of(account: &str, attempt: &str, asked: &Asked) -> Result<String, Stop> {
    const LETTERS: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let request = json!([
        "product-alert.create",
        account,
        attempt,
        asked.side,
        js::trim(&asked.item),
        js::trim(&asked.product),
        options(&asked.options),
        asked.amount()?,
        asked.currency(NO_CURRENCY)?,
    ]);
    let digest = Sha256::digest(js::stringify(&request).as_bytes());
    let letters = digest.iter().take(26).enumerate().map(|(place, byte)| {
        let most = if place == 0 { 7 } else { 31 };
        char::from(LETTERS[usize::from(byte & most)])
    });
    Ok(format!("pal_{}", letters.collect::<String>()))
}

/// 22 to 128 letters, digits, `_` and `-`.
fn is_attempt(text: &str) -> bool {
    let is_letter = |byte: u8| byte.is_ascii_alphanumeric() || b"_-".contains(&byte);
    (22..=128).contains(&text.len()) && text.bytes().all(is_letter)
}

/// An alert as its events leave it.
#[derive(Debug, Default, PartialEq)]
struct Alert {
    id: Option<String>,
    account: Option<String>,
    status: Option<&'static str>,
}

impl Alert {
    fn follow(history: &[Stored]) -> Result<Self, Failed> {
        let mut alert = Self::default();
        for event in history {
            let name = |name| event.payload[name].as_str().map(str::to_owned);
            alert.status = Some(match event.kind.as_str() {
                CREATED => {
                    (alert.id, alert.account) = (name("alertId"), name("accountId"));
                    "active"
                }
                "discovery.product-alert.paused" => "paused",
                "discovery.product-alert.resumed" => "active",
                "discovery.product-alert.deleted" => "deleted",
                _ => return Err(Failed("an alert has an event nobody knows".into())),
            });
        }
        Ok(alert)
    }
}

/// What can become of an alert that is set.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Change {
    Pause,
    Resume,
    Delete,
}

impl Change {
    fn name(self) -> &'static str {
        match self {
            Self::Pause => "pause",
            Self::Resume => "resume",
            Self::Delete => "delete",
        }
    }

    /// The event that makes it so, or none where it is so already.
    fn decide(self, alert: &Alert) -> Result<Option<&'static str>, Stop> {
        if alert.id.is_none() {
            return Err(Stop::said(NOT_MADE));
        }
        if self != Self::Delete && alert.status == Some("deleted") {
            return Err(Stop::said(DELETED));
        }
        let (kind, leaves) = match self {
            Self::Pause => ("discovery.product-alert.paused", "paused"),
            Self::Resume => ("discovery.product-alert.resumed", "active"),
            Self::Delete => ("discovery.product-alert.deleted", "deleted"),
        };
        Ok((alert.status != Some(leaves)).then_some(kind))
    }
}

fn stream(alert: &str) -> String {
    format!("discovery.product-alert-{alert}")
}

/// An account's alerts, for one change of them.
pub struct Alerts<'a> {
    pub db: &'a Pool,
    pub collation: &'a EnglishOfferCollation,
    pub maker: &'a Maker,
}

impl Alerts<'_> {
    async fn session(&self) -> Result<Session, Failed> {
        Ok(self.db.session().await?)
    }

    /// `POST /account/product-alerts`
    pub async fn create(&self, body: Body) -> Result<Answer, Stop> {
        let body = match members(body).await {
            Ok(body) => body,
            Err(refused) => return Ok(refused),
        };
        let asked = Asked::of(&body, self.collation)?;
        let attempt = maybe(body.get("attemptId"))?;
        let Some(attempt) = said(attempt.as_deref()) else {
            let id = create_id("pal");
            self.make(&id, &asked).await?;
            return Ok(told(StatusCode::CREATED, &id, 1, "active"));
        };
        if !is_attempt(attempt) {
            return Err(Stop::said(NO_ATTEMPT));
        }
        let id = id_of(self.maker.account(), attempt, &asked)?;
        let (version, status) = match self.make(&id, &asked).await {
            Ok(()) => (1, "active"),
            Err(stop) => self.made(&id).await?.ok_or(stop)?,
        };
        Ok(told(StatusCode::CREATED, &id, version, status))
    }

    async fn make(&self, id: &str, asked: &Asked) -> Result<(), Stop> {
        let event = self.creation(id, asked).await?;
        self.set(id, event).await
    }

    /// The event that sets an alert, once nothing is wrong with what is asked: `CreateProductAlert`.
    pub async fn creation(&self, id: &str, asked: &Asked) -> Result<NewEvent, Stop> {
        let product = asked.resolve(self.db, self.collation).await?;
        let (amount, currency) = threshold(asked)?;
        let account = said(Some(self.maker.account()));
        Ok(NewEvent {
            kind: CREATED,
            payload: json!({
                "alertId": id,
                "accountId": account.ok_or_else(|| Stop::said(NO_ACCOUNT))?,
                "marketSide": asked.side,
                "catalogItemId": product.item,
                "productId": product.id,
                "selectedOptions": options(&product.options),
                "productSummary": said(product.summary.as_deref()),
                "thresholdAmount": amount,
                "thresholdCurrencyCode": currency,
            }),
            metadata: Value::Null,
        })
    }

    /// Sets an alert whose stream nobody has begun.
    pub async fn set(&self, id: &str, event: NewEvent) -> Result<(), Stop> {
        let mut session = self.session().await?;
        self.maker
            .append(&mut session, &stream(id), 0, event)
            .await?;
        Ok(())
    }

    /// What became of an attempt that was made before, or at the same time. Its events are this write's
    /// receipt, so that the page after it reads the alert.
    pub async fn made(&self, id: &str) -> Result<Option<(i64, &'static str)>, Stop> {
        let history = read_stream(&mut self.session().await?, &stream(id), usize::MAX).await?;
        let alert = Alert::follow(&history)?;
        let is_own = alert.id.as_deref() == Some(id)
            && alert.account.as_deref() == Some(self.maker.account());
        let Some(status) = alert.status.filter(|_| is_own) else {
            return Ok(None);
        };
        self.maker.wrote(&history);
        Ok(Some((history.len() as i64, status)))
    }

    /// `POST /account/product-alerts/{id}/pause`, `/resume` and `/delete`
    pub async fn change(&self, id: &str, change: Change) -> Result<Answer, Stop> {
        let of = [Bind::Text(self.maker.account()), Bind::Text(id)];
        let page = rows::all(self.db, PAGE, &of).await?;
        if page.first().is_none_or(|page| page["status"] == "deleted") {
            return Err(Stop::said(NOT_FOUND));
        }
        let stream = stream(id);
        let mut session = self.session().await?;
        let history = read_stream(&mut session, &stream, usize::MAX).await?;
        let mut version = history.len() as i64;
        if let Some(kind) = change.decide(&Alert::follow(&history)?)? {
            let event = NewEvent {
                kind,
                payload: json!({}),
                metadata: Value::Null,
            };
            self.maker
                .append(&mut session, &stream, version, event)
                .await?;
            version += 1;
        }
        Ok(told(StatusCode::OK, id, version, change.name()))
    }
}

/// The price an alert waits for, both halves of it or neither.
fn threshold(asked: &Asked) -> Result<(Option<String>, Option<String>), Stop> {
    let amount = asked.amount()?;
    // Whether both are there is said before what is wrong with a currency.
    if amount.is_some() != said(asked.currency.as_deref()).is_some() {
        return Err(Stop::said(HALF));
    }
    Ok((amount, asked.currency(NO_ISO)?))
}

fn told(status: StatusCode, id: &str, version: i64, says: &str) -> Answer {
    let body = json!({ "id": id, "version": version, "status": says });
    Answer::new(status, body)
}

#[cfg(test)]
mod tests;
