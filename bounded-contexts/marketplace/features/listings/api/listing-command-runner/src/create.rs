//! `CreateListing`: what a command to list an item makes of the item.
use crate::{Creation, Decision, price};
use chase_sets_marketplace_inventory_draft_consumer_runner::{
    Refused, address,
    draft::{self, Described, Misfit},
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
pub(crate) const UNNUMBERED: &str = "Graded cards require a certification number.";
pub(crate) const ABROAD: &str = "Channel-only reference currency must be an ISO-4217 currency.";
/// `MAX_LISTING_QUANTITY`: what the read models can store.
pub(crate) const MOST: i64 = 2_147_483_647;
pub(crate) const OVER: &str = "Listing quantity cap must be at most 2147483647.";
pub(crate) const CONTROL: &str = "Certification numbers cannot contain control characters.";
/// What follows the grading company when its rule asks for other digits.
pub(crate) const DIGITS: &str = " certification numbers must use ";
pub(crate) const POPULATION: &str =
    "Population metadata must use whole numbers greater than or equal to zero.";

/// What a measure says in numbers, and in words.
const SIZES: [&str; 4] = [
    "unitLengthInches",
    "unitWidthInches",
    "unitHeightInches",
    "unitWeightOunces",
];
const SAID: [&str; 6] = [
    "catalogItemId",
    "productId",
    "measureVersion",
    "stackBehavior",
    "source",
    "confidence",
];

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

/// Whether there is a whole address to send the item from. Without one there is no listing of it.
pub fn is_placed(supply: &Supply) -> bool {
    address::normalize(&supply.address).is_some()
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
    let mut payload = told(
        asked,
        account,
        supply,
        described,
        &evidence.certificates,
        true,
    )?;
    payload["feeLocks"] = json!([lock]);
    payload["evidenceRequirements"] = evidence.stored.clone();
    for (name, value) in price::projected(lock) {
        payload[name] = value;
    }
    Ok(payload)
}

/// The same for a listing that only another marketplace shows. The seller's terms with this one and
/// what its policy asks are no part of it, and a graded card needs its number.
pub fn referred(
    asked: &Creation,
    account: &str,
    supply: &Supply,
    described: &Described,
    formats: &[Digits],
) -> Result<Value, Decision> {
    if asked.cap >= 1 {
        let currency = price::currency(&asked.currency);
        let currency = currency.ok_or_else(|| Decision::refused(price::CURRENCY))?;
        if !is_supported(&currency) {
            return Err(Decision::refused(ABROAD));
        }
    }
    let mut payload = told(asked, account, supply, described, formats, false)?;
    if !is_measure(&described.measure) {
        return Err(Decision::Unknown);
    }
    for name in [
        "marketplaceSalesFeeUnitAmount",
        "sellerNetUnitAmount",
        "termsScheduleId",
        "termsAgreementId",
        "termsResolvedAt",
        "feeQuoteFingerprint",
        "evidenceRequirements",
    ] {
        payload[name] = Value::Null;
    }
    payload["shippingAllowancePercentageBps"] = 0.into();
    payload["feeLocks"] = json!([]);
    payload["schemaVersion"] = 2.into();
    payload["publicationScope"] = "channel-only".into();
    payload["nativeVisibility"] = "disabled".into();
    payload["nativeFeeState"] = "not-enrolled".into();
    Ok(payload)
}

/// What both say of the item and its price.
fn told(
    asked: &Creation,
    account: &str,
    supply: &Supply,
    described: &Described,
    formats: &[Digits],
    is_native: bool,
) -> Result<Value, Decision> {
    if asked.cap < 1 {
        return Err(Decision::refused(CAP));
    }
    if asked.cap > MOST {
        return Err(Decision::refused(OVER));
    }
    let trimmed = |text: &str| js::trim(text).to_owned();
    let some = |text: &Option<String>| text.as_deref().map(trimmed);
    let options = supply.options().ok_or(Decision::Unknown)?.into_iter();
    let options = options.map(|(dimension, option)| {
        json!({ "dimensionId": trimmed(dimension), "optionId": trimmed(option) })
    });
    let graded = graded(&supply.card, formats, is_native)?;
    let address = address::normalize(&supply.address).ok_or(Decision::Unknown)?;
    let amount = Cents::parse(&asked.amount).map_err(|_| Decision::Unknown)?;
    if amount == Cents::ZERO {
        return Err(Decision::refused(price::FREE));
    }
    let currency = price::currency(&asked.currency);
    let currency = currency.ok_or_else(|| Decision::refused(price::CURRENCY))?;
    Ok(json!({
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
        "quantityCap": asked.cap,
        "purchaseLimits": limits(),
        "evidence": [],
    }))
}

/// Whether a channel's listing can keep an item's measure: `assertClosedListingCreationDetails`.
fn is_measure(measure: &Value) -> bool {
    let Some(members) = measure.as_object() else {
        return measure.is_null();
    };
    let is_said = |value: &Value| {
        value
            .as_str()
            .is_some_and(|text| !js::trim(text).is_empty())
    };
    let is_choice = |choice: &Value| {
        let has = |name| choice.get(name).is_some_and(is_said);
        choice.as_object().is_some_and(|choice| choice.len() == 2)
            && has("dimensionId")
            && has("optionId")
    };
    let list = |name: &str| members.get(name).and_then(Value::as_array);
    let over_nothing = |value: &Value| value.as_f64().is_some_and(|size| size > 0.0);
    members.len() == SIZES.len() + SAID.len() + 2
        && list("selectedOptions").is_some_and(|choices| choices.iter().all(is_choice))
        && list("physicalFlags").is_some_and(|flags| flags.iter().all(Value::is_string))
        && SIZES
            .iter()
            .all(|name| members.get(*name).is_some_and(over_nothing))
        && SAID
            .iter()
            .all(|name| members.get(*name).is_some_and(is_said))
}

/// `Intl.supportedValuesOf("currency")` of the Node release that runs the API.
pub fn is_supported(currency: &str) -> bool {
    let known: Option<Vec<&str>> = serde_json::from_str(include_str!("currencies.json")).ok();
    known.is_some_and(|known| known.contains(&currency))
}

/// `normalizePurchaseLimits` of none.
pub(crate) fn limits() -> Value {
    json!({
        "maxUnitsPerOrder": null,
        "maxUnitsPerDay": null,
        "maxUnitsPerCustomerAccount": null,
    })
}

/// `normalizeGradedCardDetails`: the item's card, whose certification number is in
/// every one of the `formats`. A card without one makes a native draft without one,
/// which cannot be published until its seller sets it.
fn graded(stored: &Value, formats: &[Digits], is_native: bool) -> Result<Value, Decision> {
    if !kept(stored) {
        return Ok(Value::Null);
    }
    let refused = |refused| match refused {
        Refused::Rejected => Decision::refused(POPULATION),
        _ => Decision::Unknown,
    };
    let number = draft::certificate(stored).map_err(refused)?;
    if !number.is_empty() {
        fits(&number, stored, formats)?;
    } else if !is_native {
        return Err(Decision::refused(UNNUMBERED));
    }
    let mut card = draft::graded(stored).map_err(refused)?;
    if !number.is_empty() {
        card["certificationNumber"] = number.into();
    }
    Ok(card)
}

/// `normalizeCertificationNumber` of a number that is there.
fn fits(number: &str, stored: &Value, formats: &[Digits]) -> Result<(), Decision> {
    match draft::fits(number, formats) {
        Ok(()) => Ok(()),
        Err(Misfit::Control) => Err(Decision::refused(CONTROL)),
        Err(Misfit::Digits(Digits {
            minimum_digits,
            maximum_digits,
        })) => {
            let company = stored["gradingCompany"].as_str().ok_or(Decision::Unknown)?;
            Err(Decision::Refused(format!(
                "{company}{DIGITS}{minimum_digits} to {maximum_digits} digits."
            )))
        }
    }
}
