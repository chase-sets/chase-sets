//! What becomes of the rows of one wave (`processBulkRepriceWave`): most are for
//! Marketplace to decide, and the others are refused here.
use crate::skus::Found;
use chase_sets_marketplace_listing_command_runner::{Decision, Key, Price};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// A row of an upload, as it was parsed when the job was asked for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Row {
    pub number: i32,
    pub sku: Option<String>,
    pub listing: Option<String>,
    pub price: Option<String>,
    /// Why it was refused then.
    pub errors: Vec<String>,
}

impl Row {
    /// `None` for one that is not of the stored shape.
    pub fn read(stored: &Value) -> Option<Self> {
        let text = |name: &str| match stored.get(name) {
            None | Some(Value::Null) => Some(None),
            Some(Value::String(text)) => Some(Some(text.clone()).filter(|text| !text.is_empty())),
            Some(_) => None,
        };
        let errors = stored.get("validationErrors")?.as_array()?;
        let errors = errors.iter().map(|error| error.as_str().map(str::to_owned));
        Some(Self {
            number: stored.get("rowNumber")?.as_i64()?.try_into().ok()?,
            sku: text("sellerSku")?,
            listing: text("listingId")?,
            price: text("newPriceAmount")?,
            errors: errors.collect::<Option<_>>()?,
        })
    }

    /// The SKU it has to be found by. A row that names its listing is not looked for.
    pub fn sought(&self) -> Option<&str> {
        let by_sku = self.errors.is_empty() && self.listing.is_none();
        self.sku.as_deref().filter(|_| by_sku)
    }

    /// The listing it names.
    pub fn named(&self) -> Option<&str> {
        let valid = self.errors.is_empty();
        self.listing.as_deref().filter(|_| valid)
    }
}

/// One of the seller's listings, as Pricing knows it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Listing {
    pub id: String,
    pub item: Option<String>,
    pub amount: String,
    pub currency: Option<String>,
    pub status: String,
}

impl Listing {
    /// `isEligibleListingStatus`.
    fn eligible(&self) -> bool {
        self.status == "active" || self.status == "draft"
    }

    fn currency(&self) -> Option<&str> {
        self.currency.as_deref().filter(|code| !code.is_empty())
    }
}

/// What a row's price was sent to, stored before Marketplace was asked for it
/// (`BulkRepriceSentRow`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Sent {
    pub listing: String,
    /// The price the listing had before.
    pub previous: Option<String>,
}

/// `BULK_REPRICE_UNCONFIRMED_ROW`.
pub const UNCONFIRMED: &str =
    "We couldn't confirm this price. Check the listing before you upload it again.";

/// What is stored of a row (`BulkRepriceRowUpsert`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Outcome {
    pub number: i32,
    pub sku: Option<String>,
    pub listing: Option<String>,
    pub requested: Option<String>,
    pub resolved: Option<String>,
    pub previous: Option<String>,
    pub outcome: &'static str,
    pub message: Option<String>,
}

impl Outcome {
    fn refused(row: &Row, requested: Option<String>, message: String) -> Self {
        Self {
            number: row.number,
            sku: row.sku.clone(),
            listing: row.listing.clone(),
            requested,
            resolved: None,
            previous: None,
            outcome: "failed",
            message: Some(message),
        }
    }

    /// `unresolvedBulkRepriceRow`: what a row without a result says once its job has
    /// ended. `unsent` is why its price was certainly never asked for.
    pub fn unresolved(row: &Row, unsent: Option<&str>) -> Self {
        let requested = row.price.as_deref().and_then(money);
        if !row.errors.is_empty() {
            return Self::refused(row, requested, row.errors.join(" "));
        }
        match unsent {
            Some(words) => Self::refused(row, requested, words.into()),
            None => Self {
                outcome: "unconfirmed",
                ..Self::refused(row, requested, UNCONFIRMED.into())
            },
        }
    }

    /// As the statement that stores it names its columns.
    pub fn stored(&self) -> Value {
        json!({
            "row_number": self.number,
            "seller_sku": self.sku,
            "listing_id": self.listing,
            "requested_price_amount": self.requested,
            "resolved_listing_id": self.resolved,
            "previous_price_amount": self.previous,
            "outcome": self.outcome,
            "error_message": self.message,
        })
    }
}

/// A price to ask Marketplace for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ask {
    pub key: Key,
    pub price: Price,
    /// What the row says once the price is given.
    given: Outcome,
    /// Whether it may have been asked for before.
    again: bool,
}

impl Ask {
    /// `bulkRepriceRowDecision`, and what the row says while nobody knows. A conflict
    /// with what was asked for before does not say what became of that.
    pub fn end(&self, decision: Decision) -> Outcome {
        let (outcome, message) = match decision {
            Decision::Succeeded { no_op: false, .. } => ("applied", None),
            Decision::Succeeded { no_op: true, .. } => ("unchanged", None),
            Decision::Conflict(words) if !self.again => ("failed", Some(words)),
            Decision::Refused(words) => ("failed", Some(words)),
            Decision::Conflict(_) | Decision::Unknown => ("unconfirmed", Some(UNCONFIRMED.into())),
        };
        Outcome {
            outcome,
            message,
            ..self.given.clone()
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    Told(Outcome),
    Ask(Box<Ask>),
}

/// The batch of the wave at `index` (`bulkRepriceWaveBatchId`).
pub fn batch(job: &str, index: usize) -> Key {
    Key::stringified("bri_wave", &json!(["bulk-reprice-wave", job, index]))
}

/// `bulkRepriceTargetKey`.
fn target(job: &str, listing: &str, number: i32) -> Key {
    let parts = json!(["bulk-reprice-row", job, listing, number]);
    Key::stringified("bri_row", &parts)
}

/// `listingForSellerSku`: the listing a SKU's price is meant for. Only one that can be
/// repriced counts, and where there are several the upload has to name it. Where there
/// is none the row is refused for one its seller can still bring back.
fn listed<'a>(sku: &str, listings: &[&'a Listing]) -> Result<&'a Listing, String> {
    let eligible = listings.iter().filter(|one| one.eligible());
    let eligible: Vec<_> = eligible.copied().collect();
    match eligible.as_slice() {
        [] => {
            let back = listings.iter().find(|one| one.status != "withdrawn");
            let found = back.or(listings.last()).copied();
            found.ok_or_else(|| format!("Seller SKU '{sku}' has no active listing to reprice."))
        }
        [one] => Ok(one),
        several => {
            let mut ids: Vec<_> = several.iter().map(|one| one.id.as_str()).collect();
            ids.sort_unstable();
            Err(format!(
                "Seller SKU '{sku}' has {} listings you can reprice. Use the listing ID instead: {}.",
                ids.len(),
                ids.join(", ")
            ))
        }
    }
}

/// What to do for each row of a wave, in their order. Only the first row of a wave
/// for a listing gives it a price. The price of a row that was `sent` before goes to
/// the same listing again, whatever the row stands for by now, and where it cannot the
/// row stays unconfirmed. `None` for an amount that cannot be read.
pub fn plan(
    job: &str,
    rows: &[&Row],
    sent: &HashMap<i32, Sent>,
    skus: &HashMap<String, Found>,
    listings: &[Listing],
) -> Option<Vec<Step>> {
    let by_id: HashMap<_, _> = listings.iter().map(|one| (one.id.as_str(), one)).collect();
    let mut by_item: HashMap<_, Vec<_>> = HashMap::new();
    for one in listings {
        if let Some(item) = one.item.as_deref() {
            by_item.entry(item).or_default().push(one);
        }
    }
    let mut claimed = HashSet::new();
    let steps = rows.iter().map(|row| {
        if !row.errors.is_empty() {
            return Some(Outcome::unresolved(row, None).into());
        }
        let requested = money(row.price.as_deref()?)?;
        let sent = sent.get(&row.number);
        if let Some(sent) = sent {
            let one = by_id.get(sent.listing.as_str());
            let free = |one: &&&Listing| !claimed.contains(one.id.as_str());
            if one.filter(free).and_then(|one| one.currency()).is_none() {
                return Some(Outcome::unresolved(row, None).into());
            }
        }
        let named = sent.map(|sent| &sent.listing).or(row.listing.as_ref());
        let found = match (named, &row.sku) {
            (Some(id), _) => by_id
                .get(id.as_str())
                .copied()
                .ok_or_else(|| format!("Listing '{id}' was not found for this account.")),
            (None, Some(sku)) => match skus.get(sku) {
                Some(Found::Items(items)) => {
                    let of = items.iter().filter_map(|item| by_item.get(item.as_str()));
                    listed(sku, &of.flatten().copied().collect::<Vec<_>>())
                }
                Some(Found::Missing) => Err(format!(
                    "Seller SKU '{sku}' is not registered for this account."
                )),
                Some(Found::Ambiguous) => Err(format!(
                    "Seller SKU '{sku}' maps to more than one item for this account."
                )),
                Some(Found::Unmapped) => Err(format!(
                    "Seller SKU '{sku}' is registered but has no matching inventory item."
                )),
                None => Err(format!("Seller SKU '{sku}' could not be resolved.")),
            },
            (None, None) => Err("Row could not be resolved to a listing.".into()),
        };
        let listing = match found {
            Ok(listing) => listing,
            Err(message) => return Some(Outcome::refused(row, Some(requested), message).into()),
        };
        let (id, status) = (&listing.id, &listing.status);
        let before = Some(money(&listing.amount)?);
        let resolved = Outcome {
            resolved: Some(id.clone()),
            // After an earlier attempt the listing may have the new price already.
            previous: sent.map_or(before, |sent| sent.previous.clone()),
            ..Outcome::refused(row, Some(requested.clone()), String::new())
        };
        let refused = |message| {
            let message = Some(message);
            Some(Step::Told(Outcome {
                message,
                ..resolved.clone()
            }))
        };
        if sent.is_none() && !listing.eligible() {
            return refused(format!(
                "Listing '{id}' is '{status}' and not eligible for repricing."
            ));
        }
        let Some(currency) = listing.currency() else {
            return refused(format!(
                "Listing '{id}' has an incomplete price and needs seller-authored currency."
            ));
        };
        if !claimed.insert(id.as_str()) {
            return refused(format!(
                "Listing '{id}' already has a price update from an earlier row in this upload."
            ));
        }
        let price = Price {
            listing: id.clone(),
            amount: requested,
            currency: currency.into(),
        };
        Some(Step::Ask(Box::new(Ask {
            key: target(job, id, row.number),
            price,
            given: resolved,
            again: sent.is_some(),
        })))
    });
    steps.collect()
}

impl Step {
    pub fn told(self) -> Option<Outcome> {
        match self {
            Self::Told(outcome) => Some(outcome),
            Self::Ask(_) => None,
        }
    }
}

impl From<Outcome> for Step {
    fn from(outcome: Outcome) -> Self {
        Self::Told(outcome)
    }
}

/// `normalizeMoneyAmount`, or `None` where it throws.
pub(crate) fn money(text: &str) -> Option<String> {
    let text = js::trim(text);
    let (whole, cents) = text.split_once('.').unwrap_or((text, "0"));
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    let whole = Some(whole).filter(|whole| digits(whole))?;
    let whole = whole.trim_start_matches('0');
    if !digits(cents) || cents.len() > 2 || whole.len() > 10 {
        return None;
    }
    let whole = if whole.is_empty() { "0" } else { whole };
    Some(format!("{whole}.{cents:0<2}"))
}
