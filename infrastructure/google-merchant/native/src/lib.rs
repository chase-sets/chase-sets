//! What native jobs ask Google Merchant, as `GoogleMerchantApiClient` asks it. An answer
//! never carries the key, a token, the names of the configured account, data source and
//! secret, or anything the sign-in endpoint wrote but a plain error code.
mod google;
#[cfg(test)]
mod tests;

use google::Google;
use reqwest::Method;
use serde_json::{Map, Value, json};
use std::{sync::OnceLock, time::Duration};

/// The longest one question may take: signing in, then every attempt and the waits
/// between them. A pass that asks one must have this long left.
pub const LONGEST: Duration = Duration::from_millis(40_750);

/// What a live job fails with where only dry runs are allowed.
pub const DRY_RUN_ONLY: &str =
    "Google Shopping live sync requested while GOOGLE_MERCHANT_DRY_RUN=true.";

/// `GoogleShoppingSyncMode`: a dry run never sends anything to Google.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    DryRun,
    Live,
}

impl Mode {
    pub fn name(self) -> &'static str {
        match self {
            Self::DryRun => "dry-run",
            Self::Live => "live",
        }
    }

    pub fn named(name: &str) -> Option<Self> {
        [Self::DryRun, Self::Live]
            .into_iter()
            .find(|mode| mode.name() == name)
    }
}

/// One question about an offer.
#[derive(Debug, Clone, Copy)]
pub enum Ask<'a> {
    /// Shows the offer as this payload has it (`insertOrUpdateProductInput`).
    Insert(&'a Value),
    /// Changes only the price and the availability to the payload's
    /// (`patchPriceAndAvailability`).
    Patch(&'a str, &'a Value),
    /// `deleteProductInput`.
    Delete(&'a str),
    /// What Google made of the offer (`getProcessedProductStatus`).
    Status(&'a str),
}

impl Ask<'_> {
    /// `GoogleMerchantOperation`.
    pub fn operation(self) -> &'static str {
        match self {
            Self::Insert(_) => "insert-product-input",
            Self::Patch(..) => "patch-product-input",
            Self::Delete(_) => "delete-product-input",
            Self::Status(_) => "get-processed-product",
        }
    }

    fn method(self) -> Method {
        match self {
            Self::Insert(_) => Method::POST,
            Self::Patch(..) => Method::PATCH,
            Self::Delete(_) => Method::DELETE,
            Self::Status(_) => Method::GET,
        }
    }
}

/// What came of a question.
#[derive(Debug, Clone, PartialEq)]
pub enum Answer {
    /// It was only prepared.
    DryRun,
    /// Google did it: the incumbent's `success` result.
    Success(Value),
    /// Google refused it, or the sync is turned off: the incumbent's `permanent-failure`
    /// or `transient-failure` result, with its `error`.
    Failure(Value),
    /// It could not be made, sent or read, for this reason. The incumbent throws.
    Exception(String),
}

/// The incumbent's `GOOGLE_MERCHANT_*` settings of a sync that is turned on.
#[derive(Clone, Copy)]
pub struct Settings<'a> {
    pub account: &'a str,
    pub data_source: &'a str,
    pub country: &'a str,
    pub language: &'a str,
    pub feed_label: &'a str,
    /// What the credential is kept under. The incumbent hides this name too.
    pub secret_name: &'a str,
}

/// Leave to change what shoppers see on Google. Only a reference to a real record gives
/// it, and nothing is sent without it.
#[derive(Debug, Clone, Copy)]
pub struct Approval(());

/// `PLACEHOLDER_PRODUCTION_SYNC_APPROVAL_REFERENCE_PATTERN`.
const PLACEHOLDERS: [&str; 13] = [
    "tbd",
    "todo",
    "none",
    "null",
    "n/a",
    "na",
    "placeholder",
    "example",
    "sample",
    "test",
    "ticket",
    "record",
    "launch-000",
];

impl Approval {
    /// `isValidProductionSyncApprovalReference`. None for a reference that is empty, too
    /// short to name a record, or a placeholder for one.
    pub fn recorded(reference: &str) -> Option<Self> {
        // What JavaScript trims.
        let blank = |c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}';
        let reference = reference.trim_matches(blank);
        let placeholder = PLACEHOLDERS
            .iter()
            .any(|known| known.eq_ignore_ascii_case(reference));
        (reference.encode_utf16().count() >= 6 && !placeholder).then_some(Self(()))
    }
}

struct Account {
    account: String,
    data_source: String,
    language: String,
    feed_label: String,
    secret_name: String,
}

impl Account {
    fn new(settings: Settings<'_>) -> Option<Self> {
        let plain = |id: &str| {
            (1..=64).contains(&id.len())
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        };
        let usable = plain(settings.account)
            && plain(settings.data_source)
            && is_country(settings.country)
            && is_language(settings.language)
            && plain(settings.feed_label)
            && !settings.secret_name.is_empty();
        usable.then(|| Self {
            account: settings.account.to_owned(),
            data_source: settings.data_source.to_owned(),
            language: settings.language.to_owned(),
            feed_label: settings.feed_label.to_owned(),
            secret_name: settings.secret_name.to_owned(),
        })
    }

    /// The body of a question that has one, or why there is none.
    fn body(&self, ask: Ask<'_>) -> Result<Option<Value>, String> {
        match ask {
            Ask::Insert(payload) => product(payload).map(Some),
            Ask::Patch(offer, payload) => Ok(Some(json!({
                "offerId": offer,
                "contentLanguage": self.language,
                "feedLabel": self.feed_label,
                "productAttributes": {
                    "price": price(payload, "priceAmount")?,
                    "availability": availability(payload),
                },
            }))),
            Ask::Delete(_) | Ask::Status(_) => Ok(None),
        }
    }

    /// `redactText`.
    fn hide(&self, text: &str) -> String {
        text.replace(&self.account, "[account]")
            .replace(&self.data_source, "[data-source]")
            .replace(&self.secret_name, "[credential-secret]")
    }

    /// `redactUnknown`.
    fn hide_in(&self, value: &Value) -> Value {
        match value {
            Value::String(text) => Value::String(self.hide(text)),
            Value::Array(items) => items.iter().map(|item| self.hide_in(item)).collect(),
            Value::Object(fields) => fields
                .iter()
                .map(|(key, field)| (key.clone(), self.hide_in(field)))
                .collect(),
            other => other.clone(),
        }
    }
}

/// Two capital letters, as in `US`.
fn is_country(code: &str) -> bool {
    code.len() == 2 && code.bytes().all(|b| b.is_ascii_uppercase())
}

/// Two small letters, with or without a country: `en` or `en-US`.
fn is_language(code: &str) -> bool {
    let (language, country) = code.split_once('-').unwrap_or((code, "US"));
    language.len() == 2 && language.bytes().all(|b| b.is_ascii_lowercase()) && is_country(country)
}

/// The Merchant account a host works with, and how far it may go.
pub struct Merchant {
    /// None while the sync is turned off.
    account: Option<Account>,
    /// None where only dry runs are allowed.
    google: Option<Google>,
}

impl Merchant {
    /// `GOOGLE_MERCHANT_SYNC_ENABLED=false`: every question is refused, unasked.
    pub fn off() -> Self {
        Self {
            account: None,
            google: None,
        }
    }

    /// `GOOGLE_MERCHANT_DRY_RUN=true`. None for settings the incumbent refuses or no
    /// request can carry.
    pub fn dry_run(settings: Settings<'_>) -> Option<Self> {
        Some(Self {
            account: Some(Account::new(settings)?),
            google: None,
        })
    }

    /// Changes what shoppers see, so it takes the approval to. `credential` is the service
    /// account's JSON and `base` a stand-in for Google. None for settings the incumbent
    /// refuses, for settings or a credential that no request can carry, or for a base or a
    /// sign-in endpoint that is not a plain HTTPS address. Plain HTTP is taken from this
    /// machine only.
    pub fn live(
        settings: Settings<'_>,
        _approval: Approval,
        credential: &str,
        base: Option<&str>,
    ) -> Option<Self> {
        Some(Self {
            account: Some(Account::new(settings)?),
            google: Some(Google::new(credential, base)?),
        })
    }

    /// The mode of the jobs a lane queues for itself: live only when it may send.
    pub fn mode(&self) -> Mode {
        match self.google {
            Some(_) => Mode::Live,
            None => Mode::DryRun,
        }
    }

    /// What a job of this mode asks through (`createGoogleShoppingMerchantClient`). None
    /// for a live job where only dry runs are allowed: it fails with `DRY_RUN_ONLY`.
    pub fn client(&self, mode: Mode) -> Option<Client<'_>> {
        let google = match mode {
            Mode::DryRun => None,
            Mode::Live => self.google.as_ref(),
        };
        let account = self.account.as_ref();
        (mode == Mode::DryRun || account.is_none() || google.is_some())
            .then_some(Client { account, google })
    }
}

/// How one job asks.
#[derive(Clone, Copy)]
pub struct Client<'a> {
    account: Option<&'a Account>,
    /// None in a dry run, which therefore has nothing to send with.
    google: Option<&'a Google>,
}

impl Client<'_> {
    pub async fn ask(&self, ask: Ask<'_>) -> Answer {
        let Some(account) = self.account else {
            return Answer::Failure(turned_off(ask));
        };
        match (account.body(ask), self.google) {
            (Err(reason), _) => Answer::Exception(reason),
            (Ok(_), None) => Answer::DryRun,
            (Ok(body), Some(google)) => google.ask(account, ask, body).await,
        }
    }
}

/// `disabledResult`.
fn turned_off(ask: Ask<'_>) -> Value {
    json!({
        "status": "permanent-failure",
        "operation": ask.operation(),
        "request": {
            "operation": ask.operation(),
            "method": ask.method().as_str(),
            "url": "google-merchant-sync-disabled",
        },
        "attempts": 0,
        "error": {
            "code": "google_merchant_sync_disabled",
            "message": "Google Merchant sync is disabled.",
            "httpStatus": null,
            "retryable": false,
            "providerRequestId": null,
        },
    })
}

/// The payload's fields a product has under the same name.
const COPIED: [&str; 12] = [
    "title",
    "description",
    "link",
    "imageLink",
    "brand",
    "mpn",
    "identifierExists",
    "googleProductCategory",
    "productDetails",
    "returnPolicyLabel",
    "externalSellerId",
    "targetCountry",
];

/// `buildProductInputRequestBody`.
fn product(payload: &Value) -> Result<Value, String> {
    let mut attributes = copy(payload, &COPIED);
    let mut set = |name: &str, value: Value| attributes.insert(name.to_owned(), value);
    set("price", price(payload, "priceAmount")?);
    set("availability", availability(payload).into());
    match payload.get("condition").and_then(Value::as_str) {
        Some("new") => drop(set("condition", "NEW".into())),
        Some("used") => drop(set("condition", "USED".into())),
        _ => {}
    }
    for (field, attribute) in [("gtin", "gtins"), ("productType", "productTypes")] {
        if let Some(one) = filled(payload.get(field)) {
            set(attribute, json!([one]));
        }
    }
    if let Some(shipping) = payload.get("shipping").filter(|s| s.is_object()) {
        let mut offered = copy(shipping, &["country", "service"]);
        if let Some(cost) = shipping.get("price").filter(|p| p.is_object()) {
            offered.insert("price".to_owned(), price(cost, "amount")?);
        }
        set("shipping", json!([offered]));
    }
    let mut product = copy(payload, &["offerId", "contentLanguage", "feedLabel"]);
    product.insert("productAttributes".to_owned(), attributes.into());
    Ok(product.into())
}

fn copy(from: &Value, names: &[&str]) -> Map<String, Value> {
    let named = names.iter().map(|name| (*name, from.get(name)));
    named
        .filter_map(|(name, value)| Some((name.to_owned(), value?.clone())))
        .collect()
}

/// A text that is not empty.
fn filled(value: Option<&Value>) -> Option<&str> {
    value?.as_str().filter(|text| !text.is_empty())
}

/// `toGoogleAvailability`.
fn availability(payload: &Value) -> &'static str {
    match payload.get("availability").and_then(Value::as_str) {
        Some("out of stock") => "OUT_OF_STOCK",
        _ => "IN_STOCK",
    }
}

/// `toGooglePrice` of an object's amount and `currencyCode`.
fn price(of: &Value, amount: &str) -> Result<Value, String> {
    let amount = of.get(amount).and_then(Value::as_str).unwrap_or_default();
    let micros =
        micros(amount).ok_or_else(|| format!("Invalid Google Merchant money amount: {amount}"))?;
    let mut price = copy(of, &["currencyCode"]);
    price.insert("amountMicros".to_owned(), micros.into());
    Ok(price.into())
}

/// `moneyAmountToMicros`: a decimal amount of any size, in millionths.
fn micros(amount: &str) -> Option<String> {
    let amount = amount.trim();
    let (whole, fraction) = amount.split_once('.').unwrap_or((amount, "0"));
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    if !digits(whole) || !digits(fraction) || fraction.len() > 6 {
        return None;
    }
    let micros = format!("{whole}{fraction:0<6}");
    let micros = micros.trim_start_matches('0');
    Some(if micros.is_empty() { "0" } else { micros }.to_owned())
}

static KEPT: OnceLock<Merchant> = OnceLock::new();

/// Set once by the host, before the first pass that needs it. False if it was
/// already set.
pub fn keep(merchant: Merchant) -> bool {
    KEPT.set(merchant).is_ok()
}

/// The account the host named, if any.
pub fn kept() -> Option<&'static Merchant> {
    KEPT.get()
}
