//! A listing eBay does not have yet, as eBay is asked for it
//! (`ebay-publication/api/provider.ts`). Nothing is for sale until its offer is published.
use crate::{condition, judge::New};
use chase_sets_channels_ebay::{Answered, Call, Ebay, component};
use chase_sets_channels_outbound_operations_runner::offer::{self, INVENTORY, Refusal};
use chase_sets_projection_runner::js;
use serde_json::Value;

/// eBay did not say, or not in a way that is known here.
#[cfg(feature = "native-postgres")]
pub(crate) const UNAVAILABLE: Refusal = Refusal::Unavailable;

/// Why eBay did not do what it was asked (`EbayPublicationRefusal`).
#[derive(PartialEq, Eq)]
pub struct Refused {
    pub refusal: Refusal,
    /// In eBay's words, which are the seller's to read. They belong in no log.
    pub said: Option<String>,
}

impl From<Refusal> for Refused {
    fn from(refusal: Refusal) -> Self {
        Self {
            refusal,
            said: None,
        }
    }
}

impl Refused {
    /// Whether asking again later may help.
    pub fn passing(&self) -> bool {
        matches!(self.refusal, Refusal::Unavailable | Refusal::RateLimited)
    }
}

/// An offer eBay has for a SKU, published or not.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub offer: String,
    /// The listing it is published as.
    pub listing: Option<String>,
    pub published: bool,
    /// A fixed-price listing on eBay's US site, the only kind Chase Sets manages.
    pub managed_kind: bool,
}

fn answered(answer: Option<Answered>) -> Result<Value, Refused> {
    let said = answer.as_ref().and_then(Answered::explanation);
    let said = said.map(str::to_owned);
    offer::said(answer).map_err(|refusal| Refused { refusal, said })
}

/// Every offer eBay has for a SKU (`readEbaySkuOffers`).
pub async fn offers(ebay: &Ebay, token: &str, sku: &str) -> Result<Vec<Found>, Refused> {
    let path = format!("{INVENTORY}/offer?sku={}", component(sku));
    match answered(ebay.send(Call::Get, &path, token).await) {
        Ok(answer) => Ok(found(&answer, sku).ok_or(Refusal::Unavailable)?),
        Err(refused) if refused.refusal == Refusal::NotFound => Ok(Vec::new()),
        Err(refused) => Err(refused),
    }
}

/// None for an unreadable or partial answer, which could hide a live listing.
pub(crate) fn found(answer: &Value, sku: &str) -> Option<Vec<Found>> {
    let offers = answer["offers"].as_array()?;
    let all = |total: &Value| total.as_f64() == Some(offers.len() as f64);
    if !answer.get("total").is_none_or(all) {
        return None;
    }
    let read = |offer: &Value| {
        let published = offer["status"] == "PUBLISHED";
        let listing = offer::text(&offer["listing"]["listingId"]);
        (offer["sku"] == sku).then_some(Found {
            offer: offer::text(&offer["offerId"])?,
            listing: listing.filter(|_| published),
            published,
            managed_kind: offer["marketplaceId"] == "EBAY_US" && offer["format"] == "FIXED_PRICE",
        })
    };
    offers.iter().map(read).collect()
}

/// Stores the item, then its offer, and says which offer that is (`saveEbayDraft`). `offer` is
/// the one an earlier try left.
pub async fn save(
    ebay: &Ebay,
    token: &str,
    listing: &New,
    photos: &Value,
    offer: Option<&str>,
) -> Result<String, Refused> {
    let item = format!("{INVENTORY}/inventory_item/{}", component(&listing.sku));
    let stored = Call::Put(item_body(listing, photos));
    answered(ebay.send(stored, &item, token).await)?;
    let terms = terms(listing);
    if let Some(offer) = offer {
        let stored = Call::Put(format!("{{{terms}}}"));
        answered(ebay.send(stored, &offer::path(offer), token).await)?;
        return Ok(offer.to_owned());
    }
    let sku = quoted(&listing.sku);
    let created =
        format!(r#"{{"sku":{sku},"marketplaceId":"EBAY_US","format":"FIXED_PRICE",{terms}}}"#);
    let path = format!("{INVENTORY}/offer");
    let answer = answered(ebay.send(Call::Post(Some(created)), &path, token).await)?;
    Ok(offer::text(&answer["offerId"]).ok_or(Refusal::Unavailable)?)
}

/// Puts the offer up for sale and returns the eBay listing's number (`publishEbayOffer`).
pub async fn publish(ebay: &Ebay, token: &str, offer: &str) -> Result<String, Refused> {
    let path = format!("{}/publish", offer::path(offer));
    let answer = answered(ebay.send(Call::Post(None), &path, token).await)?;
    Ok(offer::text(&answer["listingId"]).ok_or(Refusal::Unavailable)?)
}

fn quoted(text: &str) -> String {
    Value::from(text).to_string()
}

// Members stay in the incumbent's order, so that both send eBay the same text.
pub(crate) fn item_body(listing: &New, photos: &Value) -> String {
    let New {
        quantity,
        condition,
        ..
    } = listing;
    let described = condition.descriptors.iter().map(|(name, value)| {
        let (name, value) = (quoted(name), quoted(value));
        format!(r#"{{"name":{name},"values":[{value}]}}"#)
    });
    let certificate = listing.certificate.as_deref().map(|text| {
        let (name, text) = (quoted(condition::CERTIFICATE), quoted(text));
        format!(r#"{{"name":{name},"additionalInfo":{text}}}"#)
    });
    let descriptors: Vec<String> = described.chain(certificate).collect();
    let descriptors = descriptors.join(",");
    let named = [
        ("Game", listing.game.as_deref()),
        ("Card Name", Some(listing.card.as_str())),
        ("Card Number", listing.number.as_deref()),
    ];
    let stated = named
        .into_iter()
        .filter_map(|(name, text)| Some((name, text?)));
    let aspects: Vec<_> = stated
        .map(|(name, text)| format!(r#""{name}":[{}]"#, quoted(text)))
        .collect();
    let aspects = aspects.join(",");
    let condition = quoted(&condition.condition);
    let (title, description) = (quoted(&listing.title), quoted(&listing.description));
    let photos = js::stringify(photos);
    let stock = format!(r#"{{"shipToLocationAvailability":{{"quantity":{quantity}}}}}"#);
    let product = format!(
        r#"{{"title":{title},"description":{description},"aspects":{{{aspects}}},"imageUrls":{photos}}}"#
    );
    format!(
        r#"{{"availability":{stock},"condition":{condition},"conditionDescriptors":[{descriptors}],"product":{product}}}"#
    )
}

pub(crate) fn terms(listing: &New) -> String {
    let quantity = listing.quantity;
    let (category, location) = (quoted(listing.category()), quoted(&listing.location));
    let price = offer::amount(listing.price);
    let [fulfillment, payment, returns] = listing.policies.each_ref().map(|id| quoted(id));
    let price = format!(r#"{{"price":{{"currency":"USD","value":"{price}"}}}}"#);
    let policies = format!(
        r#"{{"fulfillmentPolicyId":{fulfillment},"paymentPolicyId":{payment},"returnPolicyId":{returns}}}"#
    );
    format!(
        r#""availableQuantity":{quantity},"categoryId":{category},"merchantLocationKey":{location},"listingDuration":"GTC","pricingSummary":{price},"listingPolicies":{policies}"#
    )
}
