//! What a seller's Live exports, and the changes their extension made since,
//! show of the listings Chase Sets manages, and how that compares with what it
//! wants of them.
use chase_sets_channels_live_export_snapshot_runner::links::{external, parse};
use chase_sets_channels_observation_retry_runner::observation::sha256;
use chase_sets_projection_runner::js;
use serde_json::json;
use std::collections::{HashMap, HashSet};

/// `CHANNEL_OBSERVED_MATERIAL_SCHEME`.
const SCHEME: &str = "channels.claimed-live-material/v1";
/// How far an extension's clock may run ahead of the server's, which records when
/// a change was proven.
pub(crate) const CLOCK_SKEW_MS: i64 = 300_000;

/// One row of a Live export.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Row {
    pub identity: String,
    key: String,
    condition: Option<String>,
    quantity: i64,
    price: Option<i64>,
}

/// The newest change the seller's extension made of a listing on the channel.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Change {
    pub listing: String,
    pub identity: String,
    /// When the channel was seen to show it. None while nobody knows what it left.
    pub proven: Option<i64>,
    pub price: i64,
    pub quantity: i64,
}

/// A listing an export showed just as Chase Sets wanted it, so nothing was sent.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InPlace {
    /// What the export showed, and when.
    pub shown: Change,
    /// When something was last put on the channel for it before that.
    pub written: Option<i64>,
}

/// What a run reads to compare its listings with. Times are milliseconds since
/// the epoch.
#[derive(Debug, Default)]
pub struct Evidence {
    pub captured: i64,
    /// The rows of the newest export that Chase Sets manages, and how many it has
    /// altogether.
    pub rows: Vec<Row>,
    pub total: i64,
    /// Each channel listing Chase Sets ever applied, with its identity there.
    pub applied: Vec<(String, String)>,
    /// Oldest first.
    pub changes: Vec<Change>,
    /// The listings an export showed in place since their last change, if any. Finding
    /// one changes nothing on the channel, so it explains no drop of a quantity.
    pub in_place: Vec<Change>,
    /// The same rows of the export before that one, and when it was captured.
    pub previous: Option<(Vec<Row>, i64)>,
}

/// What the channel shows of one listing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Observed {
    pub price: i64,
    pub quantity: i64,
    pub fingerprint: String,
}

/// What Chase Sets wants of one listing on its channel.
#[derive(Clone, Copy, Debug)]
pub struct Expected<'a> {
    pub id: &'a str,
    pub external: Option<&'a str>,
    pub offer: Option<&'a str>,
    pub currency: &'a str,
    pub price: i64,
    pub quantity: i64,
    pub fingerprint: &'a str,
}

/// How a listing compares. The incumbent has two more for channels that tell a
/// listing's revision or list everything they have, which TCGplayer does not.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Class {
    InSync,
    ForeignEdit,
    SourceUnavailable,
}

/// `ClaimedMaterialIndex`.
#[derive(Debug)]
pub struct Material<'e> {
    /// Whether the export has any of the rows. Without one it proves nothing, not
    /// even what was sent since.
    listed: bool,
    /// None is a listing whose values cannot be told.
    pub items: HashMap<&'e str, Option<Observed>>,
    pub applied: HashMap<&'e str, &'e str>,
    changes: HashMap<&'e str, &'e Change>,
    sent: HashMap<&'e str, &'e Change>,
}

impl Row {
    pub fn new(key: String, condition: Option<String>, quantity: i64, price: Option<i64>) -> Self {
        Self {
            identity: external(&key, condition.as_deref()),
            key,
            condition,
            quantity,
            price,
        }
    }

    fn sku(&self) -> &str {
        self.key.strip_prefix("product:").unwrap_or(&self.key)
    }
}

impl Observed {
    fn new(key: &str, condition: Option<&str>, price: Option<i64>, quantity: i64) -> Option<Self> {
        let price = price.filter(|price| *price >= 0 && quantity >= 0)?;
        let shown = json!([SCHEME, key, condition, "USD", price, quantity]);
        Some(Self {
            price,
            quantity,
            fingerprint: sha256(&js::stringify(&shown)),
        })
    }
}

impl Change {
    /// `provenMaterial`.
    fn shown(&self) -> Option<Observed> {
        let (key, condition) = parse(&self.identity)?;
        Observed::new(key, condition, Some(self.price), self.quantity)
    }

    /// Whether an export captured then shows it.
    fn shown_by(&self, captured: i64) -> bool {
        self.proven
            .is_some_and(|proven| captured - CLOCK_SKEW_MS >= proven)
    }
}

/// The changes with the values an export later showed in place under the same identity.
/// When Chase Sets made them stays as it was.
pub fn settled(mut changes: Vec<Change>, in_place: &[InPlace]) -> Vec<Change> {
    let found = in_place.iter();
    let found: HashMap<&str, &InPlace> = found.map(|f| (f.shown.listing.as_str(), f)).collect();
    for change in &mut changes {
        let found = found.get(change.listing.as_str());
        if let Some(found) = found.filter(|found| found.shown.identity == change.identity) {
            change.proven = change.proven.or(found.written);
            change.price = found.shown.price;
            change.quantity = found.shown.quantity;
        }
    }
    changes
}

impl<'e> Material<'e> {
    /// `indexClaimedMaterial`. None is an export that names one listing twice.
    pub fn new(evidence: &'e Evidence) -> Option<Self> {
        if i64::try_from(evidence.rows.len()).ok()? > evidence.total {
            return None;
        }
        let mut items = HashMap::with_capacity(evidence.rows.len());
        for row in &evidence.rows {
            let (key, condition) = (&row.key, row.condition.as_deref());
            let shown = Observed::new(key, condition, row.price, row.quantity);
            if items.insert(row.identity.as_str(), shown).is_some() {
                return None;
            }
        }
        // The newest change of each identity.
        let changes = evidence.changes.iter();
        let changes: HashMap<_, _> = changes.map(|c| (c.identity.as_str(), c)).collect();
        for (identity, change) in &changes {
            if change.proven.is_none() {
                items.entry(identity).and_modify(|item| *item = None);
            } else if !change.shown_by(evidence.captured) {
                items.insert(identity, change.shown());
            }
        }
        let applied = evidence.applied.iter();
        // One that was found in place since counts for what was sent last.
        let sent = evidence.changes.iter().chain(&evidence.in_place);
        Some(Self {
            listed: !evidence.rows.is_empty(),
            items,
            applied: applied.map(|(id, at)| (id.as_str(), at.as_str())).collect(),
            changes,
            sent: sent.map(|c| (c.listing.as_str(), c)).collect(),
        })
    }

    /// `extensionChangedSince`: whether Chase Sets may have changed this listing
    /// since then, so that a drop of its quantity can be its own.
    pub fn changed_since(&self, identity: &str, captured: i64) -> bool {
        let change = self.changes.get(identity);
        change.is_some_and(|change| !change.shown_by(captured))
    }

    /// `resolveClaimedMaterial`: what the channel shows of a listing Chase Sets
    /// put there under the identity the listing still has.
    pub fn of(&self, listing: &Expected<'_>) -> Option<&Observed> {
        let whole = listing.offer.is_none() && listing.currency == "USD";
        let external = listing.external.filter(|_| whole)?;
        let applied = self.applied.get(listing.id)?;
        self.items
            .get(external)
            .filter(|_| *applied == external)?
            .as_ref()
    }

    /// `classifyChannelDrift`. `accepted` says that the seller keeps these very
    /// values.
    pub fn compare(
        &self,
        listing: &Expected<'_>,
        shown: Option<&Observed>,
        accepted: bool,
    ) -> Class {
        let Some(shown) = shown.filter(|_| self.listed) else {
            return Class::SourceUnavailable;
        };
        let same = shown.price == listing.price && shown.quantity == listing.quantity;
        let sent = self.sent.get(listing.id);
        match same || accepted || sent.is_some_and(|sent| own(shown, listing, sent)) {
            true => Class::InSync,
            false => Class::ForeignEdit,
        }
    }
}

/// `isOwnChange`: whether the channel can show this with nobody editing the
/// listing there. It may still show what was sent last, and its own sales lower
/// that quantity.
fn own(shown: &Observed, wanted: &Expected<'_>, sent: &Change) -> bool {
    if shown.price != sent.price && shown.price != wanted.price {
        return false;
    }
    if shown.quantity >= sent.quantity {
        return shown.quantity == sent.quantity || shown.quantity == wanted.quantity;
    }
    shown.quantity >= wanted.quantity || wanted.quantity > sent.quantity
}

/// `accountSnapshotPair`: how much less of each listing the newer export has than
/// the older, beyond what was recorded as sold of each SKU. None when that cannot
/// be told.
pub fn dropped<'r>(
    previous: &'r [Row],
    current: &'r [Row],
    sold: &HashMap<String, i64>,
) -> Option<HashMap<&'r str, i64>> {
    // The one listing of each SKU, or none when it has several.
    let mut listing: HashMap<&str, Option<&str>> = HashMap::new();
    for row in previous.iter().chain(current) {
        if row.quantity < 0 {
            return None;
        }
        let only = listing.entry(row.sku()).or_insert(Some(&row.identity));
        *only = only.filter(|only| *only == row.identity);
    }
    let mut before = HashMap::with_capacity(previous.len());
    for row in previous {
        if before.insert(row.identity.as_str(), row.quantity).is_some() {
            return None;
        }
    }
    if sold
        .keys()
        .any(|sku| listing.get(sku.as_str()) == Some(&None))
    {
        return None;
    }
    let mut seen = HashSet::with_capacity(current.len());
    let mut dropped = HashMap::new();
    for row in current {
        if !seen.insert(row.identity.as_str()) {
            return None;
        }
        let Some(before) = before.get(row.identity.as_str()) else {
            continue;
        };
        let missing = before - row.quantity - sold.get(row.sku()).unwrap_or(&0);
        if missing > 0 {
            dropped.insert(row.identity.as_str(), missing);
        }
    }
    Some(dropped)
}
