//! The leased pass of Marketplace's reaction to an operator's Listing Removal
//! Directive, its replay-only recovery and the operator's blocked-stream retry.
//! No bootstrap, readiness or serving change. A directive becomes the
//! incumbent's command: the listing's stream is read, folded and decided as
//! `evolveMarketplaceListing` and `decideListingRemoval` do, and the event it
//! decides is appended. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use chase_sets_reported_content_facts::{Unread, instant, listing_removal_directed, strict_ulid};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "marketplace.listing-moderation-reaction";
pub const PROJECTION: &str = "marketplace-listing-moderation-reaction";
pub const CHECKPOINT: &str = "marketplace-listing-moderation-reaction:platform-operations:v1";
pub const LEASE: &str = "projection-group:marketplace.marketplace-listing-moderation-reaction";
pub const REMOVAL_DIRECTED: &str = "platform-operations.reported-content.listing-removal-directed";
pub const EVENT_TYPES: [&str; 1] = [REMOVAL_DIRECTED];
/// The reaction writes no table. Its events are its whole output.
pub const OWNED_TABLES: &[&str] = &[];

pub const OPERATOR_UNLISTED: &str = "marketplace.listing.operator-unlisted";
pub const AUTO_UNLISTED: &str = "marketplace.listing.auto-unlisted";

const OPERATOR_SOURCE: &str = "operator-unlist";
const REPORT_SOURCE: &str = "automatic-report-threshold";
/// `Number.MAX_SAFE_INTEGER`.
const SAFE_INTEGER_MAX: f64 = 9_007_199_254_740_991.0;

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "platform-operations",
    target: "marketplace",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    // A reaction applies one event to a transaction.
    checkpoint_stride: NonZeroUsize::new(1).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "marketplace listing moderation reaction rejected",
    interrupted: "marketplace listing moderation reaction transaction interrupted",
};

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's reader, handler or command throws, which quarantines the
    /// stream.
    Poison,
    /// A time before the year 1000, which this port does not read. The group
    /// stalls.
    Time,
}

impl From<Unread> for Stop {
    fn from(unread: Unread) -> Self {
        match unread {
            Unread::Refused => Self::Poison,
            Unread::Time => Self::Time,
        }
    }
}

/// The command a directive dispatches to the listing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Command {
    /// The listing's stream.
    pub stream: String,
    /// The operator's action, which the removal names as its source.
    pub action: String,
    pub directed_at: String,
}

/// An event a command decides.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub kind: &'static str,
    pub payload: Value,
}

/// The incumbent handler's command for a stored fact, `None` for another type.
pub fn command(row: &Fact) -> Result<Option<Command>, Stop> {
    if row.kind != REMOVAL_DIRECTED {
        return Ok(None);
    }
    let directive = listing_removal_directed(row.payload.as_object().ok_or(Stop::Data)?)?;
    Ok(Some(Command {
        stream: format!("marketplace.listing-{}", directive.listing_id),
        action: directive.action_id,
        directed_at: directive.directed_at,
    }))
}

fn refuse(refused: bool) -> Result<(), Stop> {
    if refused { Err(Stop::Poison) } else { Ok(()) }
}

/// The parts of `MarketplaceListingState` a removal reads.
pub struct Listing {
    /// `state.listingId !== null`. A creation stored without the member leaves
    /// it undefined, which is not null.
    pub created: bool,
    /// `state.accountId` as stored, `None` where that is undefined.
    pub account: Option<Value>,
    pub active: bool,
    /// Which event of the history last put it on sale.
    pub activated: Option<usize>,
    /// `appliedListingEnforcements`: each removal's source action and own id.
    applied: Vec<(String, String)>,
}

/// One closed `listingEnforcement` record.
struct Enforcement<'a> {
    id: &'a str,
    account: &'a str,
    source: &'a str,
    action: &'a str,
    at: &'a str,
}

/// An object with exactly these members.
fn closed<'a>(value: Option<&'a Value>, keys: &[&str]) -> Result<&'a Map<String, Value>, Stop> {
    value
        .and_then(Value::as_object)
        .filter(|data| data.len() == keys.len() && keys.iter().all(|key| data.contains_key(*key)))
        .ok_or(Stop::Poison)
}

/// `listingEnforcementText`: not empty and not padded.
fn text(value: &Value) -> Result<&str, Stop> {
    value
        .as_str()
        .filter(|text| !text.is_empty() && js::trim(text) == *text)
        .ok_or(Stop::Poison)
}

/// `parseMarketplaceListingEnforcementData`.
fn enforcement(value: Option<&Value>) -> Result<Enforcement<'_>, Stop> {
    let data = closed(
        value,
        &[
            "version",
            "listingEnforcementActionId",
            "accountId",
            "source",
            "sourceActionId",
            "occurredAt",
        ],
    )?;
    refuse(data["version"].as_f64() != Some(1.0))?;
    let id = text(&data["listingEnforcementActionId"])?;
    let account = text(&data["accountId"])?;
    let source = text(&data["source"])?;
    let action = text(&data["sourceActionId"])?;
    let at = text(&data["occurredAt"])?;
    let prefix = match source {
        OPERATOR_SOURCE => "rca",
        REPORT_SOURCE => "rpt",
        _ => return Err(Stop::Poison),
    };
    refuse(!strict_ulid(id, "lea") || !strict_ulid(action, prefix))?;
    instant(at)?;
    Ok(Enforcement {
        id,
        account,
        source,
        action,
        at,
    })
}

/// `parseMarketplaceListingAutoUnlistedPayload`, `None` for a removal recorded
/// before removals had an identity.
fn auto_unlisted(data: &Value) -> Result<Option<Enforcement<'_>>, Stop> {
    if data.get("listingEnforcement").is_none() {
        return Ok(None);
    }
    let fields = closed(
        Some(data),
        &[
            "reportId",
            "reportCount",
            "threshold",
            "autoUnlistedAt",
            "listingEnforcement",
        ],
    )?;
    let count = |key: &str| {
        let number = fields[key].as_f64();
        number
            .filter(|n| n.fract() == 0.0 && (1.0..=SAFE_INTEGER_MAX).contains(n))
            .ok_or(Stop::Poison)
    };
    refuse(count("reportCount")? < count("threshold")?)?;
    let removal = enforcement(fields.get("listingEnforcement"))?;
    // Equal to a canonical id and an instant, so the report's own are too.
    refuse(
        removal.source != REPORT_SOURCE
            || fields["reportId"].as_str() != Some(removal.action)
            || fields["autoUnlistedAt"].as_str() != Some(removal.at),
    )?;
    Ok(Some(removal))
}

/// `parseMarketplaceListingOperatorUnlistedPayload`.
fn operator_unlisted(data: &Value) -> Result<Enforcement<'_>, Stop> {
    let fields = closed(Some(data), &["listingEnforcement"])?;
    let removal = enforcement(fields.get("listingEnforcement"))?;
    refuse(removal.source != OPERATOR_SOURCE)?;
    Ok(removal)
}

/// `parseMarketplaceListingCreatedPayload`'s record. A creation that names any
/// of the four version members must be the whole channel-only one. The checks
/// inside its members are not repeated: the command that writes one makes them.
fn creation(data: &Value) -> Result<(), Stop> {
    const VERSION: [(&str, &str); 3] = [
        ("publicationScope", "channel-only"),
        ("nativeVisibility", "disabled"),
        ("nativeFeeState", "not-enrolled"),
    ];
    if data.get("schemaVersion").is_none() && VERSION.iter().all(|(key, _)| data.get(key).is_none())
    {
        return Ok(());
    }
    let fields = closed(
        Some(data),
        &[
            "schemaVersion",
            "publicationScope",
            "nativeVisibility",
            "nativeFeeState",
            "listingId",
            "accountId",
            "inventoryItemId",
            "catalogItemId",
            "productId",
            "itemLanguageCode",
            "itemTitle",
            "itemSubtitle",
            "selectedOptions",
            "productSummary",
            "productMeasureSnapshot",
            "gradedCard",
            "storageLocationName",
            "shipFromCode",
            "shipFromAddress",
            "priceAmount",
            "priceCurrencyCode",
            "marketplaceSalesFeeUnitAmount",
            "sellerNetUnitAmount",
            "shippingAllowancePercentageBps",
            "termsScheduleId",
            "termsAgreementId",
            "termsResolvedAt",
            "feeQuoteFingerprint",
            "feeLocks",
            "quantityCap",
            "purchaseLimits",
            "evidenceRequirements",
            "evidence",
        ],
    )?;
    refuse(
        fields["schemaVersion"].as_f64() != Some(2.0)
            || VERSION
                .iter()
                .any(|(key, value)| fields[*key].as_str() != Some(value)),
    )
}

/// A member that is there and not null.
fn present<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.get(key).filter(|member| !member.is_null())
}

/// `hydrateStoredListingPhoto`, which throws only where a photo without an
/// asset revision has no source hash to derive one from.
fn photo(photo: Option<&Value>) -> Result<(), Stop> {
    let photo = photo.ok_or(Stop::Poison)?;
    let hash = || photo.get("assetSet")?.get("sourceHash")?.as_str();
    refuse(present(photo, "assetRevision").is_none() && hash().is_none())
}

/// `hydrateStoredListingPhotos`.
fn photos(data: &Value) -> Result<(), Stop> {
    let Some(evidence) = present(data, "evidence") else {
        return Ok(());
    };
    let evidence = evidence.as_array().ok_or(Stop::Poison)?;
    evidence.iter().try_for_each(|item| photo(Some(item)))
}

impl Listing {
    /// Whether an operator's action or a report has removed it before.
    pub fn is_removed_for(&self, action: &str) -> bool {
        self.applied.iter().any(|(applied, _)| applied == action)
    }

    /// `applyListingEnforcement`.
    fn remove(&mut self, removal: &Enforcement<'_>) -> Result<(), Stop> {
        let repeated =
            |(action, id): &(String, String)| action == removal.action || id == removal.id;
        refuse(
            !self.created
                || !self.active
                || self.account.as_ref().and_then(Value::as_str) != Some(removal.account)
                || self.applied.iter().any(repeated),
        )?;
        self.active = false;
        self.applied
            .push((removal.action.to_owned(), removal.id.to_owned()));
        Ok(())
    }
}

/// `evolveMarketplaceListing` over the listing's stream, with every check it
/// throws on. The incumbent's stream read throws first on a payload that is not
/// an object, whatever its type.
pub fn fold(history: &[Fact]) -> Result<Listing, Stop> {
    refuse(!history.iter().all(|event| event.payload.is_object()))?;
    let mut listing = Listing {
        created: false,
        account: Some(Value::Null),
        active: false,
        activated: None,
        applied: Vec::new(),
    };
    for (at, event) in history.iter().enumerate() {
        let was_active = listing.active;
        let data = &event.payload;
        let kind = event.kind.strip_prefix("marketplace.listing.");
        match kind.ok_or(Stop::Poison)? {
            "created" => {
                creation(data)?;
                photos(data)?;
                listing = Listing {
                    created: data.get("listingId") != Some(&Value::Null),
                    account: data.get("accountId").cloned(),
                    active: false,
                    activated: None,
                    applied: Vec::new(),
                };
            }
            "target-price-accepted" => {
                let price = data.get("acceptedTargetPrice");
                refuse(price.and_then(|price| present(price, "target")).is_none())?;
            }
            "photos-added" => photos(data)?,
            "photo-replaced" => photo(data.get("photo"))?,
            "photos-reordered" => {
                let order = data.get("orderedPhotoIds");
                refuse(!order.is_some_and(Value::is_array))?;
            }
            "channel-activated" | "published" => listing.active = true,
            "paused" | "withdrawn" => listing.active = false,
            "auto-unlisted" => match auto_unlisted(data)? {
                Some(removal) => listing.remove(&removal)?,
                None => listing.active = false,
            },
            "operator-unlisted" => listing.remove(&operator_unlisted(data)?)?,
            "price-updated"
            | "purchase-limits-updated"
            | "certification-number-set"
            | "photo-classified"
            | "photo-removed"
            | "evidence-requirements-refreshed"
            | "quantity-cap-updated"
            | "offer-commitment-recorded" => {}
            _ => return Err(Stop::Poison),
        }
        if listing.active && !was_active {
            listing.activated = Some(at);
        }
    }
    Ok(listing)
}

/// `decideListingRemoval`: the record of a removal given the id `id`. `None` for
/// one that changes nothing: a source already followed, even if the listing was
/// published again since, or a listing that is not on sale.
fn removal(
    listing: &Listing,
    (source, action, at): (&str, &str, &str),
    id: &str,
) -> Result<Option<Value>, Stop> {
    refuse(!listing.created)?;
    let account = text(listing.account.as_ref().ok_or(Stop::Poison)?)?;
    if listing.is_removed_for(action) {
        return Ok(None);
    }
    refuse(listing.applied.iter().any(|(_, used)| used == id))?;
    Ok(listing.active.then(|| {
        json!({
            "version": 1,
            "listingEnforcementActionId": id,
            "accountId": account,
            "occurredAt": at,
            "source": source,
            "sourceActionId": action,
        })
    }))
}

/// What an operator's directive decides over the listing's complete history.
pub fn decide(history: &[Fact], command: &Command, id: &str) -> Result<Option<Decision>, Stop> {
    let source = (
        OPERATOR_SOURCE,
        command.action.as_str(),
        command.directed_at.as_str(),
    );
    let removal = removal(&fold(history)?, source, id)?;
    Ok(removal.map(|removal| Decision {
        kind: OPERATOR_UNLISTED,
        payload: json!({ "listingEnforcement": removal }),
    }))
}

/// `AutoUnlistListing`: the report that takes a listing off sale because as many
/// reported it as are enough.
#[derive(Clone, Copy, Debug)]
pub struct Reported<'a> {
    pub report: &'a str,
    pub at: &'a str,
    pub count: i64,
    pub threshold: i64,
}

/// What enough reports decide, which the reaction above never does.
pub fn unlist(
    listing: &Listing,
    reported: Reported<'_>,
    id: &str,
) -> Result<Option<Decision>, Stop> {
    let Reported { report, at, .. } = reported;
    let Some(removal) = removal(listing, (REPORT_SOURCE, report, at), id)? else {
        return Ok(None);
    };
    let payload = json!({
        "reportId": report,
        "reportCount": reported.count,
        "threshold": reported.threshold,
        "autoUnlistedAt": at,
        "listingEnforcement": removal,
    });
    // What could not be read again is not stored.
    auto_unlisted(&payload)?;
    Ok(Some(Decision {
        kind: AUTO_UNLISTED,
        payload,
    }))
}
