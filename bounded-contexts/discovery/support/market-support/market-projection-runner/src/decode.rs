//! The payload reads that can stop a market member, without a database. Each
//! handler takes its payload-derived values from these functions, and the
//! read-only decode census plans stored facts through [`check`], which calls
//! them in each handler's order. A handler payload read that can stop belongs
//! here, and in [`check`].
use crate::listing_json::{listing_json_object, listing_json_object_parameter};
use crate::{measures, scoring};
use chase_sets_discovery_projection_slugs::create_marketplace_slug;
use serde_json::{Map, Value};

pub const ACCOUNT_STREAM_PREFIX: &str = "identity.account-";
pub const LISTING_STREAM_PREFIX: &str = "marketplace.listing-";

pub const PUBLICATION_PART: &str =
    "catalog.catalog-item.product-measures-publication-part-recorded";
pub const PUBLICATION_COMPLETED: &str =
    "catalog.catalog-item.product-measures-publication-completed";
pub const MEASURES_RESOLVED: &str = "catalog.catalog-item.product-measures-resolved";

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

/// How a member's handler meets one stored fact, as far as its payload
/// decides.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Plan {
    /// Every payload read that can stop passes; the statements run.
    Writes,
    /// A NULL key column the target refuses on both runners (quarantining
    /// the stream) before the later read that would stall.
    Refused(&'static str),
    Stops(Stop),
}

impl From<Stop> for Plan {
    fn from(stop: Stop) -> Self {
        Self::Stops(stop)
    }
}

impl From<measures::Invalid> for Plan {
    fn from(_: measures::Invalid) -> Self {
        Self::Stops(Stop::Poison("publication"))
    }
}

/// A key the incumbent reads again after its write. Null or absent, an
/// insert (`inserts`) is refused by the key's NOT NULL and an update matches
/// no row; anything else reaches the read. An update stalls only when its
/// row exists, which this does not know: it is counted as a stall.
fn read_after_write(
    key: &'static str,
    value: Option<&Value>,
    inserts: bool,
    read: fn(Option<&Value>) -> Result<&str, Stop>,
) -> Result<(), Plan> {
    match value {
        None | Some(Value::Null) if inserts => Err(Plan::Refused(key)),
        None | Some(Value::Null) => Ok(()),
        _ => read(value).map(|_| ()).map_err(Plan::from),
    }
}

/// Every payload read the handler for `kind` makes that can stop it, in the
/// handler's order. Product Measure Publication completions are checked here
/// only up to their stream identity: their assembly reads the staged parts,
/// which the census replays through [`measures::assemble`].
pub fn check(kind: &str, stream: &str, version: i64, data: &Value) -> Plan {
    match plan(kind, stream, version, data) {
        Ok(()) => Plan::Writes,
        Err(plan) => plan,
    }
}

fn plan(kind: &str, stream: &str, version: i64, data: &Value) -> Result<(), Plan> {
    // The payload read every handler makes first, whatever it reads.
    field(data, "")?;
    match kind {
        "identity.account.created" => {
            account_created(data)?;
        }
        "identity.account.profile-updated" => {
            account_profile(stream, data)?;
        }
        "identity.account.suspended"
        | "identity.account.reactivated"
        | "identity.account.closed"
        | "identity.account.badge-assigned"
        | "identity.account.badge-removed" => {
            stream_id(stream, ACCOUNT_STREAM_PREFIX)?;
        }
        PUBLICATION_PART => {
            let part = measures::part(data)?;
            measures::identity(stream, version, part.catalog_item_id)?;
        }
        PUBLICATION_COMPLETED => {
            let completion = measures::completion(data)?;
            measures::identity(stream, version, completion.catalog_item_id)?;
        }
        MEASURES_RESOLVED => {}
        "inventory.storage-location.created"
        | "inventory.storage-location.updated"
        | "inventory.storage-location.archived"
        | "inventory.item.created"
        | "inventory.item.adjusted"
        | "inventory.hold.placed"
        | "inventory.hold.converted"
        | "inventory.hold.extended"
        | "inventory.hold.released"
        | "inventory.hold.expired" => {}
        "checkout.sell-list.line-added"
        | "checkout.sell-list.line-quantity-set"
        | "checkout.sell-list.line-removed" => {}
        "checkout.sell-list.checkout-confirmed" => {
            remaining_line_quantities(data)?;
        }
        "marketplace.listing.created" => {
            listing_created(data)?;
            graded_card(data)?;
        }
        "marketplace.listing.price-updated"
        | "marketplace.listing.quantity-cap-updated"
        | "marketplace.listing.published"
        | "marketplace.listing.paused"
        | "marketplace.listing.auto-unlisted"
        | "marketplace.listing.operator-unlisted"
        | "marketplace.listing.withdrawn" => {
            stream_id(stream, LISTING_STREAM_PREFIX)?;
        }
        "marketplace.listing.purchase-limits-updated" => {
            stream_id(stream, LISTING_STREAM_PREFIX)?;
            purchase_limits(data)?;
        }
        "marketplace.listing.certification-number-set" => {
            stream_id(stream, LISTING_STREAM_PREFIX)?;
            certification_number(data)?;
        }
        "marketplace.seller-listing-availability.disabled"
        | "marketplace.seller-listing-availability.enabled" => {}
        "marketplace.offer.submitted" => {
            read_after_write("offerId", field(data, "offerId")?, true, offer_id)?
        }
        "marketplace.offer.price-updated"
        | "marketplace.offer.paused"
        | "marketplace.offer.resumed"
        | "marketplace.offer.withdrawn"
        | "marketplace.offer.accepted" => {
            read_after_write("offerId", field(data, "offerId")?, false, offer_id)?
        }
        "marketplace.review.submitted" => {
            let subject = field(data, "subjectAccountId")?;
            read_after_write("subjectAccountId", subject, true, review_subject)?
        }
        "marketplace.review.updated"
        | "marketplace.review.withdrawn"
        | "marketplace.review.revealed"
        | "marketplace.review.feedback-redacted"
        | "marketplace.review.reply-submitted"
        | "marketplace.review.reply-withdrawn" => {}
        "marketplace.review-scoring.disposition-projected.v1" => {
            scoring::fact(data).ok_or(Stop::Poison("disposition"))?;
        }
        "marketplace.review-hold.placed"
        | "marketplace.review-hold.extended"
        | "marketplace.review-hold.reduced"
        | "marketplace.review-hold.released"
        | "marketplace.review-hold.terminal-recorded" => {}
        "ordering.seller-capacity.reached" | "ordering.seller-capacity.cleared" => {}
        // An event type outside the subscriptions: every member stalls.
        _ => return Err(Stop::Stall("eventType").into()),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        CATALOG_EVENT_TYPES, CHECKOUT_EVENT_TYPES, IDENTITY_EVENT_TYPES, INVENTORY_EVENT_TYPES,
        MARKETPLACE_EVENT_TYPES, ORDERING_EVENT_TYPES,
    };
    use serde_json::json;

    #[test]
    fn plans_every_subscribed_type_and_stalls_on_any_other() {
        let all = IDENTITY_EVENT_TYPES
            .iter()
            .chain(CATALOG_EVENT_TYPES.iter())
            .chain(INVENTORY_EVENT_TYPES.iter())
            .chain(CHECKOUT_EVENT_TYPES.iter())
            .chain(MARKETPLACE_EVENT_TYPES.iter())
            .chain(ORDERING_EVENT_TYPES.iter());
        for kind in all {
            assert_ne!(
                check(kind, "", 1, &json!({})),
                Plan::Stops(Stop::Stall("eventType")),
                "{kind}"
            );
        }
        assert_eq!(
            check("identity.account.renamed", "", 1, &json!({})),
            Plan::Stops(Stop::Stall("eventType"))
        );
    }

    #[test]
    fn a_null_payload_poisons_before_any_other_read() {
        assert_eq!(
            check("ordering.seller-capacity.reached", "", 1, &Value::Null),
            Plan::Stops(Stop::Poison("payload"))
        );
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
            check(
                "identity.account.badge-removed",
                "identity.other-a3",
                1,
                &json!({})
            ),
            Plan::Stops(Stop::Poison("streamId"))
        );
    }

    #[test]
    fn keys_read_after_their_write_refuse_null_inserts_and_stall_otherwise() {
        let review = "marketplace.review.submitted";
        assert_eq!(
            check(review, "", 1, &json!({"subjectAccountId": null})),
            Plan::Refused("subjectAccountId")
        );
        assert_eq!(
            check(review, "", 1, &json!({"subjectAccountId": [1]})),
            Plan::Stops(Stop::Stall("subjectAccountId"))
        );
        assert_eq!(
            check(review, "", 1, &json!({"subjectAccountId": "s"})),
            Plan::Writes
        );
        let resumed = "marketplace.offer.resumed";
        assert_eq!(
            check(resumed, "", 2, &json!({"offerId": null})),
            Plan::Writes
        );
        assert_eq!(
            check(resumed, "", 2, &json!({"offerId": true})),
            Plan::Stops(Stop::Stall("offerId"))
        );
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
