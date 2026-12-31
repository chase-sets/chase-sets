//! What a buyer begins a checkout with: `checkoutEntryPayload` of `entry-attempt-contracts.ts`, the hash that
//! tells one request from another under the same key, and the id of the session a request opens.

use crate::{
    attempts::{digest, is_attempt},
    cart_attempt::canonical,
    cart_state::number,
    readiness::{Decisions, stable},
    session_state::says,
};
use chase_sets_api_mounts::{Failed, coerce};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

/// `CheckoutEntryPayload`
#[derive(Debug, PartialEq)]
pub struct Entry {
    pub source: Source,
    /// As it was said. Whether there is such an option is for whoever begins the session to say.
    pub shipping: String,
    pub goal: &'static str,
}

/// `CheckoutEntrySource`
#[derive(Debug, PartialEq)]
pub enum Source {
    Cart {
        snapshot: String,
        revision: String,
        decisions: Decisions,
        presented: Option<String>,
    },
    BuyNow {
        listing: String,
        card: Card,
        /// The Listing it is bought from and no other.
        locked: String,
        preference: Option<String>,
    },
    Offer {
        card: Card,
        amount: String,
        currency: String,
    },
}

/// A card of the Catalog as a request names it.
#[derive(Debug, PartialEq)]
pub struct Card {
    pub item: String,
    pub product: String,
    pub options: Vec<(String, String)>,
    /// NaN for what is no number.
    pub quantity: f64,
}

/// What is thrown at a value that no text can be made of.
fn untold() -> Failed {
    Failed("a value of a checkout's request has no text".into())
}

/// `String(value ?? "")` of the first of these that is there.
fn text(fields: &Map<String, Value>, names: &[&str]) -> Result<String, Failed> {
    coerce::text(first(fields, names)).ok_or_else(untold)
}

fn first<'a>(fields: &'a Map<String, Value>, names: &[&str]) -> Option<&'a Value> {
    let mut said = names.iter().filter_map(|name| fields.get(*name));
    said.find(|value| !value.is_null())
}

impl Card {
    fn told(fields: &Map<String, Value>, quantity: &[&str]) -> Result<Self, Failed> {
        let options = fields.get("selectedOptions").and_then(Value::as_array);
        let options = options.into_iter().flatten().filter_map(|option| {
            let option = option.as_object()?;
            let is_whole = option.contains_key("dimensionId") && option.contains_key("optionId");
            is_whole.then_some(option)
        });
        let options = options.map(|option| {
            Ok((
                text(option, &["dimensionId"])?,
                text(option, &["optionId"])?,
            ))
        });
        let quantity = first(fields, quantity).map(|said| coerce::number(said).ok_or_else(untold));
        Ok(Self {
            options: options.collect::<Result<_, Failed>>()?,
            item: text(fields, &["catalogItemId"])?,
            product: text(fields, &["productId"])?,
            quantity: quantity.transpose()?.unwrap_or(0.0),
        })
    }

    pub fn options_json(&self) -> Value {
        let options = self.options.iter();
        options
            .map(|(dimension, option)| json!({ "dimensionId": dimension, "optionId": option }))
            .collect()
    }
}

impl Entry {
    /// `presented` is the cart a header names that its buyer had before signing in.
    pub fn told(body: &Value, presented: Option<String>) -> Result<Self, Failed> {
        let nothing = Map::new();
        let request = body.as_object().unwrap_or(&nothing);
        let goal = match request.get("optimizationGoal") {
            Some(goal) if goal == "fewest-shipments" => "fewest-shipments",
            _ => "lowest-total",
        };
        let shipping = match first(request, &["shippingOption"]) {
            Some(option) => coerce::string(option).ok_or_else(untold)?,
            None => "standard".into(),
        };
        let named = request.get("source");
        let source = named.and_then(Value::as_object).unwrap_or(&nothing);
        // Older callers say it all beside the source. A list is a source too, one that says nothing.
        let is_named = named.is_some_and(|source| source.is_object() || source.is_array());
        let fields = if is_named { source } else { request };
        let is = |kind: &str| fields.get("type").is_some_and(|said| said == kind);
        let source = if is_named && is("cart") {
            Source::Cart {
                snapshot: text(fields, &["readinessSnapshotId"])?,
                revision: text(fields, &["readinessSourceRevision"])?,
                decisions: Decisions::told(fields.get("readinessDecisions")),
                presented,
            }
        } else if is("offer-intent") {
            Source::Offer {
                card: Card::told(fields, &["quantity", "quantityRequested"])?,
                amount: text(fields, &["offerPriceAmount", "priceAmount"])?,
                currency: text(fields, &["offerPriceCurrencyCode", "priceCurrencyCode"])?,
            }
        } else {
            let preference = fields.get("sellerPreferenceId");
            let preference = preference.filter(|preference| says(Some(preference)));
            let preference = coerce::text(preference).ok_or_else(untold)?;
            Source::BuyNow {
                listing: text(fields, &["listingId"])?,
                card: Card::told(fields, &["quantity"])?,
                locked: js::trim(&text(fields, &["lockedListingId", "listingId"])?).to_owned(),
                preference: (!preference.is_empty()).then_some(preference),
            }
        };
        let is_kept = !matches!(source, Source::BuyNow { .. })
            || ["expedited", "priority"].contains(&shipping.as_str());
        Ok(Self {
            source,
            shipping: if is_kept { shipping } else { "standard".into() },
            goal,
        })
    }

    /// `computeCheckoutEntryRequestHash`
    pub fn hash(&self) -> String {
        let payload = json!({
            "source": self.source.json(),
            "shippingOption": self.shipping,
            "optimizationGoal": self.goal,
        });
        let mut text = String::new();
        canonical(&payload, None, &mut text);
        digest(&["checkout-entry-attempt-request/v1", &text])
    }

    /// `checkoutEntrySessionId`: the same request under the same key opens the same session. None for a
    /// cart that says neither its key nor how it was judged.
    pub fn session(&self, account: &str, key: Option<&str>) -> Option<String> {
        let is_judged =
            matches!(&self.source, Source::Cart { snapshot, .. } if !snapshot.is_empty());
        (key.is_some() || is_judged).then_some(())?;
        let named = json!({
            "schema": "checkout.entry-idempotency.v1",
            "accountId": account,
            "entryAttemptKey": key,
            "source": self.source.json(),
            "shippingOption": self.shipping,
            "optimizationGoal": self.goal,
        });
        let mut text = String::new();
        stable(&named, &mut text);
        let digest = Sha256::digest(text);
        let digest = digest.iter().take(16).map(|byte| format!("{byte:02x}"));
        Some(format!("chk_{}", digest.collect::<String>()))
    }
}

impl Source {
    fn json(&self) -> Value {
        match self {
            Self::Cart {
                snapshot,
                revision,
                decisions,
                presented,
            } => {
                let mut told = json!({
                    "type": "cart",
                    "readinessSnapshotId": snapshot,
                    "readinessSourceRevision": revision,
                    "readinessDecisions": decisions.json(),
                });
                if let Some(presented) = presented {
                    told["presentedAnonymousCartId"] = presented.as_str().into();
                }
                told
            }
            Self::BuyNow {
                listing,
                card,
                locked,
                preference,
            } => json!({
                "type": "buy-now",
                "listingId": listing,
                "catalogItemId": card.item,
                "productId": card.product,
                "selectedOptions": card.options_json(),
                "quantity": number(card.quantity),
                "fulfillmentMode": "locked-listing",
                "lockedListingId": locked,
                "sellerPreferenceId": preference,
            }),
            Self::Offer {
                card,
                amount,
                currency,
            } => json!({
                "type": "offer-intent",
                "catalogItemId": card.item,
                "productId": card.product,
                "selectedOptions": card.options_json(),
                "offerPriceAmount": amount,
                "offerPriceCurrencyCode": currency,
                "quantity": number(card.quantity),
            }),
        }
    }
}

/// A request that needs a key of its own and has none, or one that is no key.
#[derive(Debug, PartialEq)]
pub struct Keyless;

/// The key of a request, from its body or the first header that has one. Only a cart may do without, as
/// what it was judged by says which one it is.
pub fn key(
    body: &Value,
    headers: [Option<String>; 3],
    source: &Source,
) -> Result<Result<Option<String>, Keyless>, Failed> {
    let said = body.get("entryAttemptKey").filter(|said| !said.is_null());
    let said = said.map(|said| coerce::string(said).ok_or_else(untold));
    let said = said.transpose()?.into_iter();
    let mut said = said.chain(headers.into_iter().flatten());
    let key = said.find_map(|said| {
        let said = js::trim(&said);
        (!said.is_empty()).then(|| said.to_owned())
    });
    Ok(match key {
        Some(key) if is_attempt(&key) => Ok(Some(key)),
        None if matches!(source, Source::Cart { .. }) => Ok(None),
        _ => Err(Keyless),
    })
}

#[cfg(test)]
mod tests;
