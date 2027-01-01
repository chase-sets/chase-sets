//! The draft a message makes: `createBatchDraftListingFromInventorySnapshot`'s
//! event, the attempt it is stamped with, and `inspectDraft` of one that was
//! there already.
use crate::{
    Refused,
    message::{Authority, Message, Snapshot, hash, in_order, normalized},
};
use chase_sets_identity_account_state::{Status, fold};
use chase_sets_marketplace_inventory_supply_runner::{policy::Digits, truthy};
use chase_sets_marketplace_listing_stock_runner::terms::Account;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

pub const CREATED: &str = "marketplace.listing.created";

/// The one event of a listing's stream.
#[derive(Clone, Debug)]
pub struct Found {
    pub kind: String,
    pub authority: Authority,
    pub version: i64,
    pub payload: Value,
}

/// Where a draft ships from: what Marketplace has of the location of the item's row, once the message is written to
/// it. That is newer than the message where Inventory's facts had already brought a change.
#[derive(Clone, Debug)]
pub struct ShipsFrom {
    pub name: String,
    pub code: String,
    pub address: Value,
}

/// What a draft says that its message decides. `graded` is the item's card.
fn decided(message: &Message, graded: Value) -> Map<String, Value> {
    let snapshot = &message.snapshot;
    let decided = json!({
        "listingId": message.listing,
        "accountId": message.authority.account_id,
        "inventoryItemId": snapshot.inventory_item_id,
        "catalogItemId": snapshot.catalog_item_id,
        "productId": snapshot.product_id,
        "selectedOptions": message.options(),
        "gradedCard": graded,
        "storageLocationName": snapshot.storage_location_name,
        "shipFromCode": snapshot.ship_from_code,
        "shipFromAddress": normalized(&snapshot.ship_from_address),
        "priceAmount": snapshot.price_amount,
        "priceCurrencyCode": snapshot.price_currency_code,
        "quantityCap": snapshot.quantity_cap,
        "purchaseLimits": limits(),
    });
    match decided {
        Value::Object(decided) => decided,
        _ => Map::new(),
    }
}

/// `normalizePurchaseLimits` of none.
fn limits() -> Value {
    json!({
        "maxUnitsPerOrder": null,
        "maxUnitsPerDay": null,
        "maxUnitsPerCustomerAccount": null,
    })
}

/// `inspectDraft` of a draft that predates its message: the fee fingerprint of
/// one that is still what the message would make. Such a draft has no card.
pub fn untouched(message: &Message, found: &Found) -> Option<String> {
    let same = |(name, expected): (&String, &Value)| {
        let Some(actual) = found.payload.get(name) else {
            return false;
        };
        let options = (name == "selectedOptions").then(|| selected(actual));
        match &options {
            Some(None) => false,
            Some(Some(options)) => js::identity(options) == js::identity(expected),
            None => js::identity(actual) == js::identity(expected),
        }
    };
    let untouched = found.kind == CREATED
        && found.version == 1
        && found.authority == message.authority
        && decided(message, Value::Null).iter().all(same);
    let fingerprint = found.payload.get("feeQuoteFingerprint")?.as_str()?;
    (untouched && !fingerprint.is_empty()).then(|| fingerprint.to_owned())
}

/// `normalizedLegacyOptions`.
fn selected(value: &Value) -> Option<Value> {
    let given = value.as_array()?;
    let plain = |option: &Value| {
        let members = option.as_object()?;
        let named = |name| {
            let text = members.get(name)?.as_str()?;
            (!js::trim(text).is_empty()).then_some(())
        };
        named("dimensionId")?;
        named("optionId")?;
        (members.len() == 2).then(|| option.clone())
    };
    in_order(given.iter().map(plain).collect::<Option<_>>()?)
}

/// What Marketplace's copy of the Catalog says of the item.
#[derive(Clone, Debug, Default)]
pub struct Described {
    pub language: Option<String>,
    pub title: Option<String>,
    pub subtitle: Option<String>,
    pub summary: Option<String>,
    pub measure: Value,
}

/// The payload of the draft's one event. `options` are the item's own, `lock` is
/// its units' fee lock and `requirements` the evidence it is asked for.
pub fn created(
    message: &Message,
    ships: &ShipsFrom,
    described: &Described,
    options: Value,
    graded: Value,
    lock: &Value,
    requirements: &Value,
) -> Value {
    let trimmed = |text: &Option<String>| text.as_deref().map(js::trim).map(str::to_owned);
    let language = trimmed(&described.language).filter(|code| !code.is_empty());
    let terms = &lock["terms"];
    let mut payload = decided(message, graded);
    let rest = [
        ("storageLocationName", js::trim(&ships.name).into()),
        ("shipFromCode", js::trim(&ships.code).into()),
        ("shipFromAddress", ships.address.clone()),
        ("selectedOptions", options),
        ("itemLanguageCode", language.into()),
        ("itemTitle", trimmed(&described.title).into()),
        ("itemSubtitle", trimmed(&described.subtitle).into()),
        ("productSummary", trimmed(&described.summary).into()),
        ("productMeasureSnapshot", described.measure.clone()),
        (
            "marketplaceSalesFeeUnitAmount",
            lock["marketplaceSalesFeeUnitAmount"].clone(),
        ),
        ("sellerNetUnitAmount", lock["sellerNetUnitAmount"].clone()),
        (
            "shippingAllowancePercentageBps",
            terms["shippingAllowancePercentageBps"].clone(),
        ),
        ("termsScheduleId", terms["termsScheduleId"].clone()),
        ("termsAgreementId", terms["termsAgreementId"].clone()),
        ("termsResolvedAt", terms["termsResolvedAt"].clone()),
        ("feeQuoteFingerprint", lock["feeQuoteFingerprint"].clone()),
        ("feeLocks", json!([lock])),
        ("evidenceRequirements", requirements.clone()),
        ("evidence", json!([])),
    ];
    payload.extend(rest.map(|(name, value)| (name.to_owned(), value)));
    Value::Object(payload)
}

/// `normalizeGradedCardDetails` of the card Inventory recorded, for an import's
/// draft. It has the card's certification number only where the row itself made
/// the item and the number is in every one of the `formats`: a row that adds to
/// an item may have added another card, and a draft is worth making without its
/// number.
pub fn imported(
    recorded: &Value,
    snapshot: &Snapshot,
    formats: &[Digits],
) -> Result<Value, Refused> {
    let number = if made(snapshot) {
        certificate(recorded)?
    } else {
        String::new()
    };
    let mut card = graded(recorded)?;
    if !number.is_empty() && fits(&number, formats).is_ok() {
        card["certificationNumber"] = number.into();
    }
    Ok(card)
}

/// Whether the row made the item of its draft, which then has the id
/// `inventoryItemIdForDraftRow` gives it. A message's row id always has its prefix.
pub(crate) fn made(snapshot: &Snapshot) -> bool {
    let row = snapshot.import_row_id.strip_prefix("imr_");
    row.is_some() && row == snapshot.inventory_item_id.strip_prefix("inv_")
}

/// The certification number of a recorded card without its whitespace, empty
/// where it has none.
pub fn certificate(recorded: &Value) -> Result<String, Refused> {
    let entered = match recorded.get("certificationNumber") {
        None | Some(Value::Null) => "",
        Some(entered) => entered.as_str().ok_or(Refused::Failed)?,
    };
    let kept = entered.chars().filter(|c| !js::is_whitespace(*c));
    Ok(kept.collect())
}

/// Why `normalizeCertificationNumber` refuses a number that is there.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Misfit {
    Control,
    Digits(Digits),
}

/// Whether a number without whitespace is in every one of the `formats`.
pub fn fits(number: &str, formats: &[Digits]) -> Result<(), Misfit> {
    if number.chars().any(char::is_control) {
        return Err(Misfit::Control);
    }
    let digits = number.bytes().all(|b| b.is_ascii_digit());
    let held = |format: &&Digits| {
        let (least, most) = (format.minimum_digits, format.maximum_digits);
        digits && (least as usize..=most as usize).contains(&number.len())
    };
    let odd = formats.iter().find(|format| !held(format));
    odd.map_or(Ok(()), |format| Err(Misfit::Digits(*format)))
}

/// `normalizeGradedCardDetails` of the card Inventory recorded, but for its
/// certification number, which is left out.
pub fn graded(recorded: &Value) -> Result<Value, Refused> {
    let Some(card) = recorded.as_object() else {
        // Only an object or a list comes back from the item's row as a card,
        // and a list has no descriptors.
        return match recorded {
            Value::Array(_) => Err(Refused::Failed),
            _ => Ok(Value::Null),
        };
    };
    let population = match card.get("population") {
        Some(population) if truthy(population) => counted(population)?,
        _ => Value::Null,
    };
    let mut descriptors: Vec<&str> = Vec::new();
    let given = card.get("conditionDescriptors").and_then(Value::as_array);
    for descriptor in given.ok_or(Refused::Failed)? {
        let descriptor = js::trim(descriptor.as_str().ok_or(Refused::Failed)?);
        if !descriptor.is_empty() && !descriptors.contains(&descriptor) {
            descriptors.push(descriptor);
        }
    }
    let mut graded = json!({
        "certificationNumber": null,
        "population": population,
        "conditionDescriptors": descriptors,
    });
    for name in ["gradingCompany", "grade"] {
        if let Some(value) = card.get(name) {
            graded[name] = value.clone();
        }
    }
    Ok(graded)
}

/// A grading company's population report.
fn counted(population: &Value) -> Result<Value, Refused> {
    let text = |name: &str| match population.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => {
            Ok(Some(js::trim(text).to_owned()).filter(|text| !text.is_empty()))
        }
        Some(_) => Err(Refused::Failed),
    };
    let (source, as_of) = (text("source")?, text("asOf")?);
    let count = |name: &str| {
        let value = population.get(name).ok_or(Refused::Rejected)?;
        let whole = |n: f64| n.fract() == 0.0 && n >= 0.0;
        (value.is_null() || value.as_f64().is_some_and(whole))
            .then(|| value.clone())
            .ok_or(Refused::Rejected)
    };
    Ok(json!({
        "populationAtGrade": count("populationAtGrade")?,
        "populationHigher": count("populationHigher")?,
        "source": source,
        "asOf": as_of,
    }))
}

/// Whether the draft's card is the recorded one with the certification number
/// the draft has, which the incumbent finds by inspecting the draft it just
/// made.
pub fn faithful(recorded: &Value, graded: &Value) -> bool {
    let mut expected = match recorded {
        recorded if !truthy(recorded) => return graded.is_null(),
        Value::Object(card) => card.clone(),
        _ => return false,
    };
    let number = graded["certificationNumber"].clone();
    expected.insert("certificationNumber".into(), number);
    js::identity(&Value::Object(expected)) == js::identity(graded)
}

/// The prefix of the event ids and the metadata of the one attempt at creating
/// the row's draft (`listingAttempt` and `listingAttemptMetadata`).
pub fn attempt(message: &Message) -> (String, Value) {
    let snapshot = &message.snapshot;
    let account = &message.authority.account_id;
    let key = json!([
        "inventory-draft",
        account,
        snapshot.import_batch_id,
        snapshot.import_row_id
    ]);
    let key = hash(&js::stringify(&key));
    let kind = "listing.create";
    let target = json!({ "kind": "inventory-item", "id": snapshot.inventory_item_id });
    let fingerprint = hash(&js::identity(&json!([account, kind, target, key])));
    let request = json!({
        "inventoryItemId": snapshot.inventory_item_id,
        "listingIdOverride": message.listing,
        "publicationScope": "native",
        "priceAmount": shortest(&snapshot.price_amount),
        "priceCurrencyCode": snapshot.price_currency_code,
        "quantityCap": snapshot.quantity_cap,
        "purchaseLimits": limits(),
    });
    let metadata = json!({
        "marketplaceAttempt": {
            "schemaVersion": 1,
            "mutationKind": kind,
            "attemptKeyFingerprint": fingerprint,
            "requestHash": hash(&js::identity(&request)),
        },
    });
    (format!("mla_{fingerprint}"), metadata)
}

/// `canonicalMarketplaceMoneyAmount`: no zeros after the last decimal that
/// counts.
fn shortest(amount: &str) -> &str {
    amount.trim_end_matches('0').trim_end_matches('.')
}

/// The seller as Identity's own history has it, for an account Commercial
/// Terms does not know yet. `None` for one Identity does not know either.
pub fn seller(history: &[(String, Value)]) -> Result<Option<Account>, Refused> {
    let events = history.iter().map(|(kind, data)| (kind.as_str(), data));
    let folded = fold(events).map_err(|_| Refused::Failed)?;
    let mut seller = Account::default();
    for (kind, data) in history {
        let text = |name: &str| data.get(name).and_then(Value::as_str).map(str::to_owned);
        match kind.as_str() {
            "identity.account.created" => {
                seller.kind = text("accountType").filter(|kind| !kind.is_empty());
                seller.founders = (None, None);
            }
            "identity.account.founders-window-opened" => {
                seller.founders = (text("betaAccessStartedAt"), text("foundersWindowEndsAt"));
            }
            _ => {}
        }
    }
    let status = match folded.status {
        Status::Active => "active",
        Status::Suspended => "suspended",
        Status::Closed => "closed",
    };
    seller.status = Some(status.into());
    let known = folded.id.is_some_and(truthy) && seller.kind.is_some();
    Ok(known.then_some(seller))
}
