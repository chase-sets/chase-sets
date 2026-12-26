//! The payload reads that can stop a market member, without a database. Each
//! handler takes its payload-derived values from these functions; a handler
//! payload read that can stop belongs here.
use crate::listing_json::{listing_json_object, listing_json_object_parameter};
use chase_sets_discovery_projection_slugs::create_marketplace_slug;
use serde_json::{Map, Value};

pub const ACCOUNT_STREAM_PREFIX: &str = "identity.account-";
pub const LISTING_STREAM_PREFIX: &str = "marketplace.listing-";

/// Where a payload read stops a member, named by the field it read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    /// A value the incumbent may coerce, which this port does not reproduce:
    /// the native group stalls without writing (`Error::State`) until an
    /// operator hands it back.
    Stall(&'static str),
    /// A read that throws in the incumbent: both runners quarantine the
    /// stream (`Error::Handler`).
    Poison(&'static str),
}

/// A property read on the payload: `undefined` when absent, and a TypeError
/// (a rejection that quarantines, as the incumbent's does) on a null payload.
pub fn field<'v>(data: &'v Value, key: &str) -> Result<Option<&'v Value>, Stop> {
    match data {
        Value::Null => Err(Stop::Poison("payload")),
        Value::Object(fields) => Ok(fields.get(key)),
        _ => Ok(None),
    }
}

/// A payload value the incumbent uses as a string (topic and patch ids).
/// Anything else may be coerced there, which this port does not reproduce:
/// the group stalls.
fn string<'v>(value: Option<&'v Value>, name: &'static str) -> Result<&'v str, Stop> {
    match value {
        Some(Value::String(s)) => Ok(s),
        _ => Err(Stop::Stall(name)),
    }
}

/// A slug part: `parts.filter(Boolean)` keeps a non-empty string; null and
/// undefined drop out. Other values are coerced there and stall here.
fn part<'v>(value: Option<&'v Value>, name: &'static str) -> Result<Option<&'v str>, Stop> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        _ => Err(Stop::Stall(name)),
    }
}

/// The id `createMarketplaceSlug` hashes: anything but a string throws in
/// `createSlugBase` (a TypeError, which quarantines).
fn slug_id<'v>(value: Option<&'v Value>, name: &'static str) -> Result<&'v str, Stop> {
    value.and_then(Value::as_str).ok_or(Stop::Poison(name))
}

/// `extractIdFromStreamId`, which throws a plain Error on another prefix.
pub fn stream_id<'s>(stream: &'s str, prefix: &str) -> Result<&'s str, Stop> {
    stream.strip_prefix(prefix).ok_or(Stop::Poison("streamId"))
}

/// An account's id, its display name and the slug both derive.
pub struct Account<'v> {
    pub id: &'v str,
    pub display_name: Option<&'v Value>,
    pub slug: String,
}

/// `identity.account.created`: the payload's account.
pub fn account_created(data: &Value) -> Result<Account<'_>, Stop> {
    let account = field(data, "accountId")?;
    let display_name = field(data, "displayName")?;
    let id = slug_id(account, "accountId")?;
    let slug = create_marketplace_slug(&[part(display_name, "displayName")?], id);
    Ok(Account {
        id,
        display_name,
        slug,
    })
}

/// `identity.account.profile-updated`: the stream's account.
pub fn account_profile<'v>(stream: &'v str, data: &'v Value) -> Result<Account<'v>, Stop> {
    let id = stream_id(stream, ACCOUNT_STREAM_PREFIX)?;
    let display_name = field(data, "displayName")?;
    let slug = create_marketplace_slug(&[part(display_name, "displayName")?], id);
    Ok(Account {
        id,
        display_name,
        slug,
    })
}

/// A remaining line's id and quantity, as the entry carries them.
pub type LineQuantity<'v> = (Option<&'v Value>, Option<&'v Value>);

/// `for (const entry of remainingLineQuantities)` and each entry's line id
/// and quantity. A string iterates its characters (not ported: stall);
/// anything else but an array throws a TypeError, as a null entry does.
pub fn remaining_line_quantities(data: &Value) -> Result<Vec<LineQuantity<'_>>, Stop> {
    const NAME: &str = "remainingLineQuantities";
    let entries = match field(data, NAME)? {
        Some(Value::Array(entries)) => entries,
        Some(Value::String(_)) => return Err(Stop::Stall(NAME)),
        _ => return Err(Stop::Poison(NAME)),
    };
    let poisoned = |_| Stop::Poison(NAME);
    entries
        .iter()
        .map(|entry| {
            Ok((
                field(entry, "lineId").map_err(poisoned)?,
                field(entry, "quantity").map_err(poisoned)?,
            ))
        })
        .collect()
}

/// `purchaseLimits.maxUnitsPerOrder`, `.maxUnitsPerDay` and
/// `.maxUnitsPerCustomerAccount`: a TypeError when the limits are null or
/// undefined.
pub fn purchase_limits(data: &Value) -> Result<[Option<&Value>; 3], Stop> {
    const NAME: &str = "purchaseLimits";
    let limits = match field(data, NAME)? {
        None | Some(Value::Null) => return Err(Stop::Poison(NAME)),
        Some(limits) => limits,
    };
    Ok([
        "maxUnitsPerOrder",
        "maxUnitsPerDay",
        "maxUnitsPerCustomerAccount",
    ]
    .map(|key| limits.as_object().and_then(|o| o.get(key))))
}

/// A listing's certification number: a plain Error when it is not a
/// non-empty string.
pub fn certification_number(data: &Value) -> Result<&str, Stop> {
    match field(data, "certificationNumber")? {
        Some(Value::String(n)) if !n.is_empty() => Ok(n),
        _ => Err(Stop::Poison("certificationNumber")),
    }
}

/// The offer id an offer patch keys its topic by, read after its write.
pub fn offer_id(offer: Option<&Value>) -> Result<&str, Stop> {
    string(offer, "offerId")
}

/// The subject a submitted review's account patches key their topics by,
/// read after its insert.
pub fn review_subject(subject: Option<&Value>) -> Result<&str, Stop> {
    string(subject, "subjectAccountId")
}

/// `marketplace.listing.created`'s ids, slugs and payload measure snapshot.
pub struct ListingCreated<'v> {
    pub listing_id: &'v str,
    pub product_id: &'v str,
    pub listing_slug: String,
    pub product_slug: String,
    /// `listingJsonObject(productMeasureSnapshot)`: the payload's object (or
    /// its legacy JSON text); `None` loads the stored measure instead.
    pub measures: Option<Map<String, Value>>,
}

pub fn listing_created(data: &Value) -> Result<ListingCreated<'_>, Stop> {
    let listing = field(data, "listingId")?;
    let product = field(data, "productId")?;
    let listing_id = slug_id(listing, "listingId")?;
    let product_id = slug_id(product, "productId")?;
    let parts = [
        part(field(data, "itemTitle")?, "itemTitle")?,
        part(field(data, "itemSubtitle")?, "itemSubtitle")?,
        part(field(data, "productSummary")?, "productSummary")?,
    ];
    let measures = listing_json_object(field(data, "productMeasureSnapshot")?)
        .map_err(|_| Stop::Stall("productMeasureSnapshot"))?;
    Ok(ListingCreated {
        listing_id,
        product_id,
        listing_slug: create_marketplace_slug(&parts, listing_id),
        product_slug: create_marketplace_slug(&parts, product_id),
        measures,
    })
}

/// `listingJsonObjectParameter(gradedCard)`, read after the listing's stored
/// measure and current slugs.
pub fn graded_card(data: &Value) -> Result<Option<String>, Stop> {
    listing_json_object_parameter(field(data, "gradedCard")?).map_err(|_| Stop::Stall("gradedCard"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_null_payload_poisons_any_read() {
        assert_eq!(field(&Value::Null, "any"), Err(Stop::Poison("payload")));
        assert_eq!(field(&json!(1), "any"), Ok(None));
    }

    #[test]
    fn reads_accounts_from_the_payload_or_the_stream() {
        let data = json!({"accountId": "a1", "displayName": "Ann"});
        let created = account_created(&data).unwrap();
        assert_eq!(
            (created.id, created.display_name),
            ("a1", Some(&json!("Ann")))
        );
        let empty = json!({});
        let profile = account_profile("identity.account-a2", &empty).unwrap();
        assert_eq!((profile.id, profile.display_name), ("a2", None));
        assert_eq!(
            stream_id("identity.other-a3", ACCOUNT_STREAM_PREFIX),
            Err(Stop::Poison("streamId"))
        );
    }

    #[test]
    fn keys_read_after_their_write_stall_unless_they_are_strings() {
        assert_eq!(review_subject(Some(&json!("s"))), Ok("s"));
        assert_eq!(
            review_subject(Some(&json!([1]))),
            Err(Stop::Stall("subjectAccountId"))
        );
        assert_eq!(offer_id(Some(&json!("o"))), Ok("o"));
        assert_eq!(offer_id(Some(&json!(true))), Err(Stop::Stall("offerId")));
    }

    #[test]
    fn reads_purchase_limits_and_remaining_lines_as_the_incumbent() {
        let limits = json!({"purchaseLimits": {"maxUnitsPerDay": 3}});
        assert_eq!(
            purchase_limits(&limits).unwrap(),
            [None, Some(&json!(3)), None]
        );
        assert_eq!(
            purchase_limits(&json!({"purchaseLimits": 4})).unwrap(),
            [None, None, None]
        );
        assert_eq!(
            purchase_limits(&json!({})),
            Err(Stop::Poison("purchaseLimits"))
        );
        let lines = json!({"remainingLineQuantities": [{"lineId": "l", "quantity": 2}, 7]});
        assert_eq!(
            remaining_line_quantities(&lines).unwrap(),
            vec![(Some(&json!("l")), Some(&json!(2))), (None, None)]
        );
        assert_eq!(
            remaining_line_quantities(&json!({"remainingLineQuantities": {}})),
            Err(Stop::Poison("remainingLineQuantities"))
        );
    }
}
