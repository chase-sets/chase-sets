//! `CreateListing`: what a command to list an item makes of the item.
use crate::{Creation, Decision, address, price};
use chase_sets_marketplace_inventory_draft_consumer_runner::{
    Refused,
    draft::{self, Described},
};
use chase_sets_marketplace_inventory_supply_runner::{
    policy::{Digits, Snapshot},
    truthy,
};
use chase_sets_marketplace_listing_stock_runner::terms::Cents;
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Value, json};

pub const CREATED: &str = "marketplace.listing.created";

pub(crate) const SCOPE: &str = "Listing publication scope cannot change.";
pub(crate) const UNQUOTED: &str = "Listing fee quote fingerprint is missing.";
pub(crate) const NO_ITEM: &str = "Inventory item not found.";
pub(crate) const UNMEASURED: &str = "Listings require a resolved shipping measure before creation.";

pub(crate) const CAP: &str = "Listing quantity cap must be a positive whole number.";
pub(crate) const CONTROL: &str = "Certification numbers cannot contain control characters.";
/// What follows the grading company when its rule asks for other digits.
pub(crate) const DIGITS: &str = " certification numbers must use ";
pub(crate) const POPULATION: &str =
    "Population metadata must use whole numbers greater than or equal to zero.";

/// What Marketplace has of an item, its Catalog description aside.
#[derive(Clone, Debug)]
pub struct Supply {
    pub catalog_item: String,
    pub product: String,
    pub options: Value,
    pub card: Value,
    pub location: String,
    pub ship_from: String,
    pub address: Value,
}

impl Supply {
    pub fn graded(&self) -> bool {
        kept(&self.card)
    }

    /// Each selected Dimension and Option. `None` where one is not a pair of texts.
    pub fn options(&self) -> Option<Vec<(&str, &str)>> {
        let options = self.options.as_array().into_iter().flatten();
        options
            .map(|option| {
                let text = |name| option.get(name).and_then(Value::as_str);
                Some((text("dimensionId")?, text("optionId")?))
            })
            .collect()
    }
}

/// Whether a jsonb column holds an object or a list. Anything else counts as none.
pub(crate) fn kept(stored: &Value) -> bool {
    stored.is_object() || stored.is_array()
}

/// What a listing that has the id already answers: it is the one that was asked
/// for, whatever became of it since.
pub fn standing(history: &[Fact], account: &str) -> Decision {
    let Some(created) = history.iter().rfind(|event| event.kind == CREATED) else {
        return Decision::Unknown;
    };
    if created.payload["accountId"] != account {
        return Decision::refused(price::NOT_FOUND);
    }
    // A creation that names a scope is the whole channel-only one.
    if created.payload.get("publicationScope").is_some() {
        return Decision::refused(SCOPE);
    }
    let quotes = [CREATED, price::UPDATED, price::CAPPED];
    let quote = history.iter().rfind(|event| quotes.contains(&&*event.kind));
    if !quote.is_some_and(|quote| truthy(&quote.payload["feeQuoteFingerprint"])) {
        return Decision::refused(UNQUOTED);
    }
    Decision::Succeeded {
        version: history.last().map_or(0, |event| event.version),
        no_op: true,
    }
}

/// The payload of the listing's one event, or why there is none, in the
/// incumbent's order.
pub fn created(
    asked: &Creation,
    account: &str,
    supply: &Supply,
    described: &Described,
    lock: &Value,
    evidence: &Snapshot,
) -> Result<Value, Decision> {
    if asked.cap < 1 {
        return Err(Decision::refused(CAP));
    }
    let trimmed = |text: &str| js::trim(text).to_owned();
    let some = |text: &Option<String>| text.as_deref().map(trimmed);
    let options = supply.options().ok_or(Decision::Unknown)?.into_iter();
    let options = options.map(|(dimension, option)| {
        json!({ "dimensionId": trimmed(dimension), "optionId": trimmed(option) })
    });
    let graded = graded(&supply.card, &evidence.certificates)?;
    let address = address::normalize(&supply.address).ok_or(Decision::Unknown)?;
    let amount = Cents::parse(&asked.amount).map_err(|_| Decision::Unknown)?;
    if amount == Cents::ZERO {
        return Err(Decision::refused(price::FREE));
    }
    let currency = price::currency(&asked.currency);
    let currency = currency.ok_or_else(|| Decision::refused(price::CURRENCY))?;
    let mut payload = json!({
        "listingId": asked.listing,
        "accountId": account,
        "inventoryItemId": trimmed(&asked.item),
        "catalogItemId": trimmed(&supply.catalog_item),
        "productId": supply.product,
        "itemLanguageCode": some(&described.language).filter(|code| !code.is_empty()),
        "itemTitle": some(&described.title),
        "itemSubtitle": some(&described.subtitle),
        "selectedOptions": options.collect::<Vec<_>>(),
        "productSummary": some(&described.summary),
        "productMeasureSnapshot": described.measure,
        "gradedCard": graded,
        "storageLocationName": trimmed(&supply.location),
        "shipFromCode": trimmed(&supply.ship_from),
        "shipFromAddress": address,
        "priceAmount": amount.to_string(),
        "priceCurrencyCode": currency,
        "feeLocks": [lock],
        "quantityCap": asked.cap,
        "purchaseLimits": limits(),
        "evidenceRequirements": evidence.stored,
        "evidence": [],
    });
    for (name, value) in price::projected(lock) {
        payload[name] = value;
    }
    Ok(payload)
}

/// `normalizePurchaseLimits` of none.
pub(crate) fn limits() -> Value {
    json!({
        "maxUnitsPerOrder": null,
        "maxUnitsPerDay": null,
        "maxUnitsPerCustomerAccount": null,
    })
}

/// `normalizeGradedCardDetails` of a native listing: the item's card, whose
/// certification number is in every one of the `formats`. A card without one
/// makes a draft without one, which cannot be published until its seller sets it.
fn graded(stored: &Value, formats: &[Digits]) -> Result<Value, Decision> {
    if !kept(stored) {
        return Ok(Value::Null);
    }
    let entered = match stored.get("certificationNumber") {
        None | Some(Value::Null) => "",
        Some(entered) => entered.as_str().ok_or(Decision::Unknown)?,
    };
    let number = entered.chars().filter(|c| !js::is_whitespace(*c));
    let number: String = number.collect();
    if !number.is_empty() {
        fits(&number, stored, formats)?;
    }
    let mut card = draft::graded(stored).map_err(|refused| match refused {
        Refused::Rejected => Decision::refused(POPULATION),
        _ => Decision::Unknown,
    })?;
    if !number.is_empty() {
        card["certificationNumber"] = number.into();
    }
    Ok(card)
}

/// `normalizeCertificationNumber` of a number that is there.
fn fits(number: &str, stored: &Value, formats: &[Digits]) -> Result<(), Decision> {
    if number.chars().any(char::is_control) {
        return Err(Decision::refused(CONTROL));
    }
    for format in formats {
        let (least, most) = (format.minimum_digits, format.maximum_digits);
        let digits = number.bytes().all(|b| b.is_ascii_digit());
        if !digits || !(least as usize..=most as usize).contains(&number.len()) {
            let company = stored["gradingCompany"].as_str().ok_or(Decision::Unknown)?;
            return Err(Decision::Refused(format!(
                "{company}{DIGITS}{least} to {most} digits."
            )));
        }
    }
    Ok(())
}
