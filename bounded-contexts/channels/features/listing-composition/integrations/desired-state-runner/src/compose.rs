//! What a seller's channel should show of one listing: `compose.ts` over the
//! facts `parse.ts` admits, for the two registered composition profiles. Both
//! keep the channel's own title, description, category, condition and
//! attributes, so a draft holds a placeholder for each and no mapping is read.
use crate::Stop;
use crate::link::{DELIST, Link, Price, Pushed, State};
use crate::shape::{bounded, canonical, check, closed, safe, sha256, text};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::HashSet;

/// `channelPublicationBlockingReasons`: the configuration's, then the listing's.
pub const REASONS: [&str; 32] = [
    "publication-settings-missing",
    "provider-composition-profile-unregistered",
    "listing-facts-unavailable",
    "inventory-facts-unavailable",
    "provider-product-reference-unlinked",
    "provider-product-reference-ambiguous",
    "provider-catalog-item-reference-unlinked",
    "provider-catalog-item-reference-ambiguous",
    "connection-not-active",
    "listing-not-active",
    "seller-unavailable",
    "sold-out",
    "low-stock-withheld",
    "listing-excluded",
    "category-not-allowed",
    "provider-scope-not-current",
    "category-unmapped",
    "category-ambiguous",
    "condition-unmapped",
    "condition-ambiguous",
    "attribute-unmapped",
    "missing-title",
    "title-too-long",
    "description-too-long",
    "forbidden-content",
    "missing-price",
    "price-out-of-range",
    "invalid-currency",
    "quantity-out-of-range",
    "category-key-out-of-bounds",
    "condition-key-out-of-bounds",
    "attribute-limit-exceeded",
];
/// `channelPublicationListingBlockingReasons`.
pub const LISTING_REASONS: &[&str] = REASONS.split_at(8).1;

pub const EBAY: &str = "ebay";
pub(crate) const TCGPLAYER: &str = "tcgplayer";
/// Why a seller left a listing off a channel themselves.
const LEFT_OUT: [&str; 2] = ["listing-excluded", "category-not-allowed"];
/// Both profiles' only currency and largest quantity.
const CURRENCY: &str = "USD";
const MAX_QUANTITY: i64 = 1_000_000;
/// `MONEY_AMOUNT_MAX_CENTS`.
const MAX_CENTS: u128 = 999_999_999_999;

/// The seller's connection to a channel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Connection {
    pub id: String,
    pub account: String,
    pub provider: String,
    /// It is active or paused. A pause holds back what is sent and takes nothing
    /// down, so what is wanted stays up to date and goes out on resume.
    pub connected: bool,
}

/// The connection's publication settings.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Settings {
    /// The title's prefix and suffix, and the description's footer.
    pub texts: [String; 3],
    /// None allows every category.
    pub categories: Option<Vec<String>>,
    pub excluded: Vec<String>,
    /// The publish quantity cap and the low-stock withhold.
    pub units: [Option<i32>; 2],
    pub percent: Option<i32>,
    /// The lowest price to publish, in cents, and what is done with a card in a condition
    /// the channel has no name for. Nothing acts on them yet.
    pub minimum: Option<i32>,
    pub unmatched: Option<String>,
}

/// `resolveChannelPublishableQuantity`'s answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Quantity {
    Units(i64),
    Withheld,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Listing {
    pub revision: i64,
    pub status: String,
    pub pause: Option<String>,
    pub available: bool,
    pub catalog_item: String,
    /// The stored selected options and the key derived from them.
    pub options: Value,
    pub option_key: String,
    pub categories: Vec<String>,
    /// The item's title and subtitle, and the product's summary.
    pub texts: [Option<String>; 3],
    pub graded: Option<Value>,
    /// The price's amount and currency.
    pub price: Option<(String, String)>,
    /// The price is the one the listing names for this channel, so it is published as it is.
    pub named_for_channel: bool,
    pub quantity: Quantity,
}

/// The provider's name for the listing's Catalog Item.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reference {
    Unlinked,
    Linked(String),
    Ambiguous,
}

pub struct Facts<'a> {
    pub connection: &'a Connection,
    pub settings: Option<&'a Settings>,
    pub listing_id: &'a str,
    /// None when the connection's seller has no such listing here.
    pub listing: Option<&'a Listing>,
    pub reference: Reference,
    /// Whether eBay's last completed listing scan covers the listing. Only an
    /// eBay connection asks.
    pub current: bool,
    pub link: &'a Link,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Composed {
    Blocked(Vec<&'static str>),
    Desired {
        intent: &'static str,
        /// The draft, or the delist directive.
        content: Value,
        hash: String,
    },
}

impl Composed {
    /// Why the channel should not show the listing.
    pub fn reasons(&self) -> Vec<&str> {
        match self {
            Self::Blocked(reasons) => reasons.clone(),
            Self::Desired { content, .. } => {
                let listed = content.get("delistReasons").and_then(Value::as_array);
                let listed = listed.into_iter().flatten();
                listed.filter_map(Value::as_str).collect()
            }
        }
    }
}

/// `deriveChannelListingId`.
pub fn channel_listing(connection: &str, listing: &str) -> String {
    let framed = format!("{}:{connection}:{listing}", connection.chars().count());
    format!("cl_{}", sha256(&framed))
}

/// `parseChannelListingCompositionInput` then `composeChannelListingPublication`.
pub fn compose(facts: &Facts<'_>) -> Result<Composed, Stop> {
    let price = facts.bounds()?;
    let blocked = |reasons| Ok(Composed::Blocked(reasons));
    let ebay = facts.connection.provider == EBAY;
    // A discovery hold must not withdraw a live listing.
    if ebay && !facts.current {
        return blocked(vec!["provider-scope-not-current"]);
    }
    let configuration = facts.configuration();
    if !configuration.is_empty() {
        return blocked(configuration);
    }
    let (Some(listing), Some(settings)) = (facts.listing, facts.settings) else {
        return blocked(Vec::new());
    };
    let percent = settings.percent.filter(|_| !listing.named_for_channel);
    let price = price.map(|price| Price {
        amount: increased(price.amount, percent),
        ..price
    });
    let reasons = facts.refusals(listing, settings, price.as_ref());
    let link = facts.link;
    let external = link.external_listing.is_some();
    if !reasons.is_empty() {
        let Some([_, id, _]) = &link.ids else {
            return blocked(reasons);
        };
        let offered = match &link.pushed {
            Pushed {
                price: Some(price),
                quantity: Some(quantity),
            } => Some((price.clone(), *quantity)),
            // A listing the seller already had on the channel was never
            // published from here, but it still has to stop selling once its
            // stock is gone.
            _ if !reasons.contains(&"sold-out") => None,
            _ if ebay => {
                let free = Price {
                    amount: 0,
                    currency: CURRENCY.into(),
                };
                Some((price.unwrap_or(free), 0))
            }
            // TCGplayer's upload names a price even when it empties a row, and
            // the seller keeps the listings they left out.
            _ => price
                .filter(|_| !reasons.iter().any(|reason| LEFT_OUT.contains(reason)))
                .map(|price| (price, 0)),
        };
        return match offered {
            Some((price, quantity)) if external && link.state != State::Delisted => {
                let directive = json!({
                    "channelListingId": id,
                    "listingRevision": listing.revision,
                    "lastPublishedPrice": price.json(),
                    "lastPublishedQuantity": quantity,
                    "delistReasons": reasons,
                });
                Ok(desired(DELIST, DELIST, directive))
            }
            _ => blocked(reasons),
        };
    }
    // No reason means a price and a quantity.
    let (Some(price), Quantity::Units(quantity)) = (price, listing.quantity) else {
        return blocked(Vec::new());
    };
    let id = match &link.ids {
        Some([_, id, _]) => id.clone(),
        None => channel_listing(&facts.connection.id, facts.listing_id),
    };
    let kept = format!(
        "chase-sets:snapshot-preserved:{}",
        facts.connection.provider
    );
    let draft = json!({
        "channelListingId": id,
        "listingRevision": listing.revision,
        "title": kept,
        "description": kept,
        "categoryKey": kept,
        "conditionKey": kept,
        "price": price.json(),
        "quantity": quantity,
        "attributes": [],
    });
    let intent = if external { "update" } else { "publish" };
    Ok(desired(intent, "draft", draft))
}

/// What a listing should show, with the hash of it.
pub(crate) fn desired(intent: &'static str, name: &str, content: Value) -> Composed {
    let hash = sha256(&canonical(&json!({ "intent": intent, name: content })));
    Composed::Desired {
        intent,
        content,
        hash,
    }
}

/// `applyChannelPriceIncrease`: to the nearest cent, a half up.
pub fn increased(cents: i64, percent: Option<i32>) -> i64 {
    percent.map_or(cents, |percent| {
        (cents * (100 + i64::from(percent)) + 50) / 100
    })
}

/// The reasons once each, in the order they are reported.
fn ordered(reasons: &[&str]) -> Vec<&'static str> {
    let found = REASONS.iter().filter(|reason| reasons.contains(reason));
    found.copied().collect()
}

impl Facts<'_> {
    /// `collectConfigurationReasons`.
    fn configuration(&self) -> Vec<&'static str> {
        let mut reasons = Vec::new();
        if self.settings.is_none() {
            reasons.push("publication-settings-missing");
        }
        if ![EBAY, TCGPLAYER].contains(&self.connection.provider.as_str()) {
            reasons.push("provider-composition-profile-unregistered");
        }
        match self.listing.map(|listing| listing.quantity) {
            None => reasons.push("listing-facts-unavailable"),
            Some(Quantity::Unavailable) => reasons.push("inventory-facts-unavailable"),
            Some(_) => {}
        }
        // Only TCGplayer's profile asks for the Catalog Item's name there, and a
        // listing the channel already has names its own item.
        let linked = self.link.ids.is_some() && self.link.external_listing.is_some();
        if !linked && self.connection.provider == TCGPLAYER {
            match self.reference {
                Reference::Unlinked => reasons.push("provider-catalog-item-reference-unlinked"),
                Reference::Ambiguous => reasons.push("provider-catalog-item-reference-ambiguous"),
                Reference::Linked(_) => {}
            }
        }
        ordered(&reasons)
    }

    /// Why the channel should not show the listing.
    fn refusals(
        &self,
        listing: &Listing,
        settings: &Settings,
        price: Option<&Price>,
    ) -> Vec<&'static str> {
        let mut reasons = Vec::new();
        let mut when = |holds: bool, reason| {
            if holds {
                reasons.push(reason);
            }
        };
        when(!self.connection.connected, "connection-not-active");
        // A pause Channels made itself, while it cannot hear of sales, does not
        // take the listing off the channel.
        let clamped =
            listing.status == "paused" && listing.pause.as_deref() == Some("channel-inbound-dark");
        when(listing.status != "active" && !clamped, "listing-not-active");
        when(!listing.available, "seller-unavailable");
        match listing.quantity {
            Quantity::Units(units) => {
                when(units == 0, "sold-out");
                when(units > MAX_QUANTITY, "quantity-out-of-range");
            }
            _ => when(true, "low-stock-withheld"),
        }
        let excluded = settings.excluded.iter().any(|id| id == self.listing_id);
        when(excluded, "listing-excluded");
        // An empty list allows nothing, not even a listing with no category.
        let refused = settings.categories.as_ref().is_some_and(|allowed| {
            allowed.is_empty() || listing.categories.iter().any(|id| !allowed.contains(id))
        });
        when(refused, "category-not-allowed");
        match price {
            None => when(true, "missing-price"),
            Some(price) => when(price.currency != CURRENCY, "invalid-currency"),
        }
        ordered(&reasons)
    }

    /// `parseChannelListingCompositionInput`'s refusals, and the listing's price
    /// in minor units.
    fn bounds(&self) -> Result<Option<Price>, Stop> {
        let connection = self.connection;
        bounded(&connection.id, 128)?;
        bounded(&connection.account, 128)?;
        bounded(&connection.provider, 64)?;
        bounded(self.listing_id, 128)?;
        if let Reference::Linked(key) = &self.reference {
            bounded(key, 512)?;
        }
        if let Some(settings) = self.settings {
            settings.bounds()?;
        }
        self.link.bounds(&connection.id)?;
        self.listing.map_or(Ok(None), Listing::bounds)
    }
}

impl Settings {
    fn bounds(&self) -> Result<(), Stop> {
        for (text, max) in self.texts.iter().zip([1_000, 1_000, 5_000]) {
            within(text, max)?;
        }
        if let Some(categories) = &self.categories {
            listed(categories, 1_000)?;
        }
        listed(&self.excluded, 1_000)?;
        for units in self.units.into_iter().flatten() {
            check((1..=1_000).contains(&units))?;
        }
        check(self.percent.is_none_or(|p| (1..=100).contains(&p)))?;
        let least = 1..=100_000_000;
        check(self.minimum.is_none_or(|cents| least.contains(&cents)))?;
        let unmatched = self.unmatched.as_deref();
        check(unmatched.is_none_or(|choice| ["state", "near-mint", "skip"].contains(&choice)))
    }
}

impl Listing {
    fn bounds(&self) -> Result<Option<Price>, Stop> {
        safe(self.revision)?;
        if let Some(reason) = &self.pause {
            within(reason, 128)?;
        }
        bounded(&self.catalog_item, 128)?;
        within(&self.option_key, 51_200)?;
        check(self.option_key == option_key(&self.options)?)?;
        listed(&self.categories, 200)?;
        for text in self.texts.iter().flatten() {
            within(text, 100_000)?;
        }
        if let Some(graded) = &self.graded {
            check(is_graded(graded))?;
        }
        let Some((amount, currency)) = &self.price else {
            return Ok(None);
        };
        bounded(amount, 32)?;
        check(currency.len() == 3 && currency.bytes().all(|b| b.is_ascii_uppercase()))?;
        Ok(Some(Price {
            amount: cents(amount).ok_or(Stop::Poison)?,
            currency: currency.clone(),
        }))
    }
}

/// At most `max` scalars.
fn within(value: &str, max: usize) -> Result<(), Stop> {
    check(value.chars().count() <= max)
}

/// `stringArray` of ids.
fn listed(ids: &[String], max: usize) -> Result<(), Stop> {
    check(ids.len() <= max)?;
    let mut seen = HashSet::new();
    for id in ids {
        check(seen.insert(bounded(id, 128)?))?;
    }
    Ok(())
}

/// `deriveChannelSelectedOptionKey` of the pairs `parseSelections` keeps, each
/// of which must hold nothing else.
fn option_key(options: &Value) -> Result<String, Stop> {
    let mut kept = 0;
    let mut pairs = Vec::new();
    for option in options.as_array().into_iter().flatten() {
        let Some(option) = option.as_object() else {
            continue;
        };
        let named = |key: &str| option.get(key).is_some_and(Value::is_string);
        if !named("dimensionId") || !named("optionId") {
            continue;
        }
        closed(option, &["dimensionId", "optionId"])?;
        let dimension = js::trim(text(option, "dimensionId", 128)?);
        let chosen = js::trim(text(option, "optionId", 128)?);
        kept += 1;
        if !dimension.is_empty() && !chosen.is_empty() {
            pairs.push((dimension, chosen));
        }
    }
    check(kept <= 200)?;
    pairs.sort_unstable();
    let pairs: Vec<String> = pairs.iter().map(|(d, o)| format!("{d}:{o}")).collect();
    Ok(pairs.join("|"))
}

/// Whether `gradedCardSnapshotSchema` admits it.
fn is_graded(value: &Value) -> bool {
    let Some(card) = value.as_object() else {
        return false;
    };
    let note = |value: Option<&Value>| value.is_none_or(|v| v.is_null() || v.is_string());
    let counted = |value: Option<&Value>| {
        value.is_some_and(|v| v.is_null() || crate::shape::whole(v).is_some())
    };
    let population = match card.get("population") {
        None | Some(Value::Null) => true,
        Some(Value::Object(population)) => {
            counted(population.get("populationAtGrade"))
                && counted(population.get("populationHigher"))
                && note(population.get("source"))
                && note(population.get("asOf"))
        }
        Some(_) => false,
    };
    let descriptors = card.get("conditionDescriptors").and_then(Value::as_array);
    ["gradingCompany", "grade"]
        .iter()
        .all(|key| card.get(*key).is_some_and(Value::is_string))
        && note(card.get("certificationNumber"))
        && population
        && descriptors.is_some_and(|all| all.iter().all(Value::is_string))
}

/// `moneyToCents`: `^\d+(\.\d{1,2})?$` within the largest amount. The text is
/// at most 32 characters.
pub fn cents(amount: &str) -> Option<i64> {
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    let amount = js::trim(amount);
    let (whole, part) = amount.split_once('.').unwrap_or((amount, "0"));
    if !digits(whole) || !digits(part) || part.len() > 2 {
        return None;
    }
    let cents = format!("{whole}{part:0<2}").parse::<u128>().ok()?;
    i64::try_from(cents).ok().filter(|_| cents <= MAX_CENTS)
}

/// What a listing's publishable quantity is made of.
pub struct Stock<'a> {
    pub connection: &'a str,
    /// The listing's quantity cap.
    pub cap: i32,
    pub total: i32,
    pub held: i64,
    /// The item's partitions, None while its stock is one shared pool.
    pub partitions: Option<&'a Value>,
    /// The connection's publish quantity cap and low-stock withhold.
    pub units: [Option<i32>; 2],
    pub buffer: Buffer,
}

/// `ChannelStockAllocationBufferPolicyValue`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Buffer {
    pub threshold: i64,
    pub holdback: i64,
}

impl Stock<'_> {
    /// `deriveChannelPublishQuantity`, or that low stock is withheld.
    pub fn quantity(&self) -> Quantity {
        let free = i64::from(self.total) - self.held;
        let available = free.max(0);
        let [cap, withhold] = self.units.map(|units| units.map(i64::from));
        let allocated = match self.partitions {
            Some(partitions) => self.partition(partitions).min(available),
            None if withhold.is_some_and(|units| available <= units) => {
                return if free > 0 {
                    Quantity::Withheld
                } else {
                    Quantity::Units(0)
                };
            }
            None if available < self.buffer.threshold => available - self.buffer.holdback,
            None => available,
        };
        let capped = allocated.min(self.cap.into());
        Quantity::Units(cap.map_or(capped, |cap| capped.min(cap)).max(0))
    }

    /// The connection's units: the first partition `allocationPartitions` keeps
    /// for it.
    fn partition(&self, partitions: &Value) -> i64 {
        let units = |partition: &Value| {
            let named = partition.get("channelConnectionId")?.as_str()?;
            let units = partition.get("units")?.as_f64()?;
            let safe = units.fract() == 0.0 && units.abs() <= 9_007_199_254_740_991.0;
            (safe && named == self.connection).then_some(units as i64)
        };
        let mut partitions = partitions.as_array().into_iter().flatten();
        partitions.find_map(units).unwrap_or(0)
    }
}
