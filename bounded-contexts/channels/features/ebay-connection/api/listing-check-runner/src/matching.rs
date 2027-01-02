//! Which of a seller's eBay listings sell which of their stock (`domain/listing-matches.ts`),
//! and which of those made outside the Inventory API may move into it
//! (`domain/legacy-listings.ts`). What it hands out for the seller to answer with depends on
//! the exact text of every fact, so members stay in the incumbent's order.
use crate::{
    Refusal,
    census::{Census, Graded, Item, Listing},
    condition,
    offers::{Blocker, Observed, Offer},
    sha256, sku,
};
use chase_sets_channels_desired_state_runner::compose::channel_listing;
use chase_sets_projection_runner::js;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// A copy of the seller's that a listing could be selling. It is listed once for each eBay
/// product it answers to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stock {
    pub listing_id: String,
    pub item_id: String,
    pub product: Option<String>,
    pub revision: String,
    pub location: String,
    pub graded: bool,
    pub certificate: Option<String>,
    pub quantity: i64,
    pub price_usd: Option<String>,
    pub title: String,
    pub subtitle: Option<String>,
    /// Who graded the slab, where eBay has no name for them: its condition fits any such
    /// company's. Absent otherwise, which keeps the proof of stock without one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unnamed_grader: Option<&'static str>,
    /// None when eBay has no known equivalent: the copy is recognized, never matched.
    pub condition: Option<String>,
    pub publish_quantity: i64,
}

impl Stock {
    /// Whether a listing's title leaves no doubt about a slab whose grader eBay can't name
    /// (`graderFits`).
    pub fn grader_fits(&self, title: Option<&str>) -> bool {
        let unnamed = self.unnamed_grader;
        unnamed.is_none_or(|company| condition::title_names_grader(title, company))
    }
}

/// What a check is about (`MatchScope`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Scope {
    pub connection_id: String,
    pub binding_id: String,
    pub setup_generation: i64,
    pub writable: bool,
}

/// One eBay offer and the listing here that it is (`ChannelExistingOffer`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub connection_id: String,
    pub binding_id: String,
    pub channel_listing_id: String,
    pub listing_id: String,
    pub inventory_item_id: String,
    pub external_listing_id: String,
    pub external_offer_id: String,
    pub variation: String,
}

impl Link {
    pub(crate) fn names(&self, offer: &Offer) -> bool {
        self.external_listing_id == offer.listing_id
            && self.external_offer_id == offer.offer_id
            && self.variation == offer.variation
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Assignment {
    #[serde(flatten)]
    pub link: Link,
    /// The seller lets Chase Sets change it.
    pub managed: bool,
}

/// What a check found, as it is committed (`Scan`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scan {
    pub connection_id: String,
    pub binding_id: String,
    pub setup_generation: i64,
    pub held_items: Vec<String>,
    pub held_products: Vec<String>,
    pub unidentified: bool,
    pub assigned: Vec<Assignment>,
    pub dismissed: Vec<String>,
    pub proof: String,
    /// Scans from before listings outside the Inventory API were read have none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy: Option<String>,
    /// Listings Chase Sets asked eBay to move, unless eBay refused. That is kept before eBay
    /// is asked, so that a move without a clear answer is known too. eBay gives their offers
    /// a location of its own, which matching ignores.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub adopted: Vec<String>,
}

impl Scan {
    /// The same scan with these listings among those that eBay was asked to move.
    pub fn moving(&self, listings: &[String]) -> Self {
        let mut scan = self.clone();
        scan.adopted.extend_from_slice(listings);
        js::sort(&mut scan.adopted);
        scan.adopted.dedup();
        scan
    }
}

/// What the seller asked for.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(
    tag = "intent",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum Action {
    Scan,
    Review {
        proof: String,
        choices: Vec<String>,
        #[serde(default)]
        confirm_unknown: bool,
    },
    Manage {
        proof: String,
    },
    Adopt {
        proof: String,
        choices: Vec<String>,
    },
}

impl Action {
    pub fn proof(&self) -> Option<&str> {
        match self {
            Self::Scan => None,
            Self::Review { proof, .. } | Self::Manage { proof } | Self::Adopt { proof, .. } => {
                Some(proof)
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    pub key: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub quantity: i64,
    pub price_usd: Option<String>,
}

/// One offer as the seller sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub title: Option<String>,
    pub quantity: Option<i64>,
    pub price_usd: Option<String>,
    pub certificate: Option<String>,
    /// eBay says it is over, so it keeps no slab from being listed.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub ended: bool,
    pub status: &'static str,
    pub choices: Vec<Choice>,
    pub leave_key: Option<String>,
    /// How the seller says of an unknown one alone that it is not their stock.
    pub dismiss_key: Option<String>,
    /// Why it can't be managed, where the listing itself is the reason.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocker: Option<Blocker>,
}

/// One listing made outside the Inventory API, as the seller sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyRow {
    pub title: Option<String>,
    pub quantity: Option<i64>,
    pub price_usd: Option<String>,
    pub certificate: Option<String>,
    pub items: usize,
    #[serde(rename = "match")]
    pub found: &'static str,
    pub matches: usize,
    pub blocker: Option<&'static str>,
    pub adopt_key: Option<String>,
    /// How the seller says of an unknown one alone that it is not their stock.
    pub dismiss_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LegacyScreen {
    pub census: &'static str,
    pub adoptable: usize,
    pub rows: Vec<LegacyRow>,
}

/// What the seller is shown of a check.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Screen {
    pub found: usize,
    pub needs_access: bool,
    pub linked: usize,
    pub pending: usize,
    pub price_changes: usize,
    pub quantity_changes: usize,
    pub needs_review: usize,
    pub unknown: usize,
    pub untouched: usize,
    pub rows: Vec<Row>,
    pub proof: String,
    pub held: bool,
    pub can_review: bool,
    pub legacy: LegacyScreen,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Matched {
    /// Links the seller now lets Chase Sets manage.
    pub approved: Vec<Link>,
    /// Managed links whose offer is gone.
    pub ended: Vec<Link>,
    /// Listings to move.
    pub adopt: Vec<String>,
    pub scan: Scan,
    pub screen: Screen,
}

/// Everything a check compares.
pub struct Facts<'a> {
    pub scope: &'a Scope,
    pub observed: &'a [Observed],
    pub stock: &'a [Stock],
    pub previous: Option<&'a Scan>,
    pub action: &'a Action,
    pub census: &'a Census,
    /// Listings of a move that just ended which may have moved. They are not offered again.
    pub open: &'a [String],
}

fn digest(value: &impl Serialize) -> String {
    sha256(&serde_json::to_string(value).expect("texts, numbers and lists of them"))
}

/// What the seller answers with, which names exactly what they were shown.
fn proof(snapshot: &str, assigned: &[Assignment], dismissed: &[String]) -> String {
    let links: Vec<_> = assigned
        .iter()
        .map(|it| (&it.link.external_offer_id, &it.link.listing_id, it.managed))
        .collect();
    digest(&(snapshot, links, dismissed))
}

fn sorted(texts: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut texts: Vec<_> = texts.into_iter().collect();
    js::sort(&mut texts);
    texts
}

/// The seller's copies by what a listing names one with.
#[derive(Default)]
struct Shelf<'a> {
    slabs: HashMap<&'a str, Vec<&'a Stock>>,
    products: HashMap<&'a str, Vec<&'a Stock>>,
    skus: HashMap<String, Vec<&'a Stock>>,
}

impl<'a> Shelf<'a> {
    fn new(stock: &'a [Stock]) -> Self {
        let mut shelf = Self::default();
        for item in stock {
            if let Some(certificate) = &item.certificate {
                shelf.slabs.entry(certificate).or_default().push(item);
            }
            if let Some(product) = &item.product {
                shelf.products.entry(product).or_default().push(item);
            }
            for sku in HashSet::from([sha256(&item.item_id), sha256(&sku(&item.item_id))]) {
                shelf.skus.entry(sku).or_default().push(item);
            }
        }
        shelf
    }

    /// The copies a listing could be selling: the same slab, else the same product, else
    /// the seller's own SKU. A certificate outranks a product, which names a printing.
    fn copies(
        &self,
        product: Option<&str>,
        variation: Option<&str>,
        certificate: Option<&str>,
    ) -> Vec<&'a Stock> {
        let slab = condition::identifying(certificate).and_then(|it| self.slabs.get(it));
        let found = slab.or_else(|| match product {
            Some(product) => self.products.get(product),
            None => self.skus.get(variation?),
        });
        distinct(found.into_iter().flatten().copied())
    }

    fn of_offer(&self, offer: &Offer) -> Vec<&'a Stock> {
        let variation = Some(offer.variation.as_str());
        let certificate = offer.certificate.as_deref();
        self.copies(offer.product.as_deref(), variation, certificate)
    }

    fn of_item(&self, item: &Item) -> Vec<&'a Stock> {
        let variation = item.variation.as_deref();
        let certificate = item.certificate.as_deref();
        self.copies(item.product.as_deref(), variation, certificate)
    }
}

/// Each copy once, where it was first and as its last row has it.
fn distinct<'a>(stock: impl Iterator<Item = &'a Stock>) -> Vec<&'a Stock> {
    let mut places = HashMap::new();
    let mut copies: Vec<&Stock> = Vec::new();
    for item in stock {
        let copy = (
            &item.listing_id,
            &item.item_id,
            &item.location,
            &item.condition,
        );
        let place = *places.entry(copy).or_insert(copies.len());
        match copies.get_mut(place) {
            Some(before) => *before = item,
            None => copies.push(item),
        }
    }
    copies
}

/// Unknown offers and the titles only the listing search has for them, which the seller's
/// answers are about.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Titled<'a> {
    shown_titles: Vec<(&'a str, &'a str)>,
}

/// An offer beside what it could be.
struct Compared<'a> {
    observed: &'a Observed,
    /// As eBay has it, else as the listing search does.
    title: Option<&'a str>,
    duplicate: bool,
    /// Every copy it could be selling, and of those the ones that agree in everything.
    identity: Vec<&'a Stock>,
    candidates: Vec<&'a Stock>,
    previous: Option<&'a Assignment>,
    /// The copy it was linked with, where nothing about either changed.
    matched: Option<&'a Stock>,
    /// The candidates no link has.
    available: Vec<&'a Stock>,
    /// How the seller leaves it as it is.
    dismissal: String,
}

/// The links of the last check that still name something on eBay.
struct Active<'a> {
    links: Vec<&'a Assignment>,
    offers: HashMap<&'a str, usize>,
    places: HashMap<(&'a str, &'a str), usize>,
    taken: HashSet<&'a str>,
}

impl<'a> Active<'a> {
    fn new(links: Vec<&'a Assignment>) -> Self {
        let mut active = Self {
            links,
            offers: HashMap::new(),
            places: HashMap::new(),
            taken: HashSet::new(),
        };
        for (at, Assignment { link, .. }) in active.links.iter().enumerate() {
            active.offers.entry(&link.external_offer_id).or_insert(at);
            let place = (link.external_listing_id.as_str(), link.variation.as_str());
            active.places.entry(place).or_insert(at);
            active.taken.insert(&link.listing_id);
            active.taken.insert(&link.inventory_item_id);
        }
        active
    }

    fn of(&self, offer: &Offer) -> Option<&'a Assignment> {
        let place = (offer.listing_id.as_str(), offer.variation.as_str());
        let named = self.offers.get(offer.offer_id.as_str());
        let first = named.into_iter().chain(self.places.get(&place)).min()?;
        Some(self.links[*first])
    }
}

/// What a check decides, one listing at a time.
struct Work<'a> {
    scope: &'a Scope,
    action: &'a Action,
    snapshot: String,
    dismissed_before: HashSet<&'a str>,
    /// In how many offers an item is available.
    reach: HashMap<&'a str, usize>,
    /// What the seller chose and no listing answered to yet.
    chosen: HashSet<&'a str>,
    moves: HashSet<&'a str>,
    assigned: Vec<Assignment>,
    /// The items and listings of those links.
    taken: HashSet<String>,
    approved: Vec<Link>,
    dismissed: Vec<String>,
    held_items: HashSet<String>,
    held_products: HashSet<String>,
    unidentified: bool,
    pending: usize,
    price_changes: usize,
    quantity_changes: usize,
}

impl<'a> Work<'a> {
    /// The seller said that listings which name nothing are not their stock.
    fn confirms_unknown(&self) -> bool {
        matches!(
            self.action,
            Action::Review {
                confirm_unknown: true,
                ..
            }
        )
    }

    fn dismissed(&self, dismissal: &str) -> bool {
        self.dismissed_before.contains(dismissal)
    }

    fn assign(&mut self, link: Assignment) {
        self.taken.insert(link.link.listing_id.clone());
        self.taken.insert(link.link.inventory_item_id.clone());
        self.assigned.push(link);
    }

    /// Keeps whatever an unsettled offer may be selling from being sold again.
    fn hold(&mut self, row: &Compared<'a>) {
        let could_be = match row.candidates.as_slice() {
            [] => &row.identity,
            _ => &row.candidates,
        };
        self.held_items
            .extend(could_be.iter().map(|it| it.item_id.clone()));
        if row.identity.is_empty() {
            match &row.observed.offer.product {
                Some(product) => {
                    self.held_products.insert(product.clone());
                }
                None => self.unidentified |= row.previous.is_none(),
            }
        }
        if let Some(previous) = row.previous {
            self.held_items
                .insert(previous.link.inventory_item_id.clone());
            self.assign(previous.clone());
        }
    }

    fn offer(&mut self, row: &Compared<'a>) -> Result<Row, Refusal> {
        let offer = &row.observed.offer;
        let shown = |status| Row {
            title: row.title.map(str::to_owned),
            quantity: offer.quantity,
            price_usd: offer.price_usd.clone(),
            certificate: offer.certificate.clone(),
            ended: row.observed.ended,
            status,
            choices: Vec::new(),
            leave_key: None,
            dismiss_key: None,
            blocker: None,
        };
        let writable = self.scope.writable;
        let nothing = offer.product.is_none() && row.identity.is_empty() && row.previous.is_none();
        if writable && nothing {
            let key = (
                &self.snapshot,
                &offer.offer_id,
                "dismiss-unknown",
                &row.dismissal,
            );
            let key = digest(&key);
            if self.chosen.remove(key.as_str())
                || self.confirms_unknown()
                || self.dismissed(&row.dismissal)
            {
                self.dismissed.push(row.dismissal.clone());
                return Ok(shown("unmatched"));
            }
            self.unidentified = true;
            return Ok(Row {
                dismiss_key: Some(key),
                ..shown("unknown")
            });
        }
        let own = row
            .previous
            .filter(|it| it.managed && it.link.connection_id == self.scope.connection_id);
        // Once the seller lets Chase Sets manage an offer, another price or quantity is an
        // update to publish, not a reason to match it again.
        if let Some(managed) = own.filter(|it| it.link.names(offer))
            && writable
            && !row.duplicate
            && (offer.supported || row.observed.sold_out)
        {
            self.assign(managed.clone());
            return Ok(shown("managed"));
        }
        let changed = row.previous.is_some() && row.matched.is_none();
        if !writable || row.duplicate || !offer.supported || changed {
            self.hold(row);
            let status = if row.duplicate {
                "duplicate"
            } else {
                "unsupported"
            };
            let blocker = (writable && !row.duplicate && !offer.supported)
                .then(|| row.observed.blockers.first().copied())
                .flatten();
            return Ok(Row {
                blocker,
                ..shown(status)
            });
        }
        if row.previous.is_none() && self.dismissed(&row.dismissal) {
            self.dismissed.push(row.dismissal.clone());
            return Ok(shown("unmatched"));
        }
        let choices: Vec<(&Stock, String)> = row
            .available
            .iter()
            .map(|it| {
                (
                    *it,
                    digest(&(&self.snapshot, &offer.offer_id, &it.listing_id)),
                )
            })
            .collect();
        let mut chosen = choices
            .iter()
            .filter(|(_, key)| self.chosen.contains(key.as_str()));
        let choice = chosen.next();
        if chosen.next().is_some() {
            return Err(Refusal::InvalidSelection);
        }
        // The only copy it can be, which no other offer can be either.
        let only = match row.available.as_slice() {
            [only] if self.reach.get(only.item_id.as_str()) == Some(&1) => Some(*only),
            _ => None,
        };
        let Some(pick) = row.matched.or(only).or(choice.map(|(item, _)| *item)) else {
            let leave = (
                &self.snapshot,
                &offer.offer_id,
                "leave-unmatched",
                &row.dismissal,
            );
            let leave = digest(&leave);
            if self.chosen.remove(leave.as_str()) {
                self.dismissed.push(row.dismissal.clone());
                return Ok(shown("unmatched"));
            }
            self.hold(row);
            let status = if choices.is_empty() {
                "unmatched"
            } else {
                "review"
            };
            let choices = choices.into_iter().map(|(item, key)| Choice {
                key,
                title: item.title.clone(),
                subtitle: item.subtitle.clone(),
                quantity: item.quantity,
                price_usd: item.price_usd.clone(),
            });
            return Ok(Row {
                choices: choices.collect(),
                leave_key: Some(leave),
                ..shown(status)
            });
        };
        if let Some((_, key)) = choice {
            self.chosen.remove(key.as_str());
        }
        if self.taken.contains(&pick.item_id) || self.taken.contains(&pick.listing_id) {
            return Err(Refusal::InvalidSelection);
        }
        let link = Link {
            connection_id: self.scope.connection_id.clone(),
            binding_id: self.scope.binding_id.clone(),
            channel_listing_id: channel_listing(&self.scope.connection_id, &pick.listing_id),
            listing_id: pick.listing_id.clone(),
            inventory_item_id: pick.item_id.clone(),
            external_listing_id: offer.listing_id.clone(),
            external_offer_id: offer.offer_id.clone(),
            variation: offer.variation.clone(),
        };
        let managing = matches!(self.action, Action::Manage { .. });
        if own.is_none() && managing {
            if row.matched.is_none() {
                return Err(Refusal::GenerationConflict);
            }
            self.approved.push(link.clone());
        }
        let managed = own.is_some() || managing;
        self.assign(Assignment { link, managed });
        if !managed {
            self.pending += 1;
            let price = pick.price_usd.as_deref().map(dollars);
            if price != Some(offer.price_usd.as_deref().map_or(0.0, dollars)) {
                self.price_changes += 1;
            }
            if Some(pick.publish_quantity) != offer.quantity {
                self.quantity_changes += 1;
            }
        }
        Ok(shown(if managed { "managed" } else { "linked" }))
    }

    /// A live listing outside the Inventory API, which keeps every copy it could be.
    fn legacy(&mut self, it: &Outside<'a>, open: bool, duplicate: bool, twice: bool) -> LegacyRow {
        let listing = it.listing;
        self.held_items
            .extend(it.identity.iter().map(|copy| copy.item_id.clone()));
        self.held_products
            .extend(it.missing.iter().map(|product| (*product).to_owned()));
        // A product the seller has no stock of is held and never moved. It is no question
        // about an unknown listing.
        let mut found = if !it.identity.is_empty() {
            "matched"
        } else if listing.items.iter().any(|item| item.product.is_some()) {
            "missing"
        } else {
            "unknown"
        };
        let mut dismiss_key = None;
        if found == "unknown" {
            let dismissal = digest(&("legacy", listing));
            let key = digest(&(&self.snapshot, "dismiss-unknown", &dismissal));
            let writable = self.scope.writable;
            let left = writable
                && (self.chosen.remove(key.as_str())
                    || self.confirms_unknown()
                    || self.dismissed(&dismissal));
            if left {
                self.dismissed.push(dismissal);
                found = "unmatched";
            } else {
                self.unidentified = true;
                dismiss_key = writable.then_some(key);
            }
        }
        let blocker = if open {
            Some("move-open")
        } else if duplicate {
            Some("duplicate")
        } else if twice {
            Some("listed-twice")
        } else if let Some(blocker) = immovable(listing) {
            Some(blocker)
        } else if it.identity.is_empty() {
            Some("unmatched")
        } else if it.candidates.is_empty() {
            Some("stock")
        } else {
            None
        };
        let adopt_key = (self.scope.writable && blocker.is_none())
            .then(|| digest(&(&self.snapshot, "adopt", &listing.listing_id)));
        let single = single(listing);
        LegacyRow {
            title: listing.title.clone(),
            quantity: single.and_then(|item| item.quantity),
            price_usd: single.and_then(|item| item.price_usd.clone()),
            certificate: single.and_then(|item| item.certificate.clone()),
            items: listing.items.len(),
            found,
            matches: it.identity.len(),
            blocker,
            adopt_key,
            dismiss_key,
        }
    }
}

/// An amount as `Number` reads it.
fn dollars(amount: &str) -> f64 {
    amount.parse().unwrap_or(f64::NAN)
}

fn single(listing: &Listing) -> Option<&Item> {
    match listing.items.as_slice() {
        [item] => Some(item),
        _ => None,
    }
}

/// Why eBay, or Chase Sets, does not move a listing (`legacyBlocker`). eBay moves fixed-price
/// listings whose every item has a SKU. An offer is linked with one physical item here, so a
/// lot, or a listing with variations, stays where it is.
fn immovable(listing: &Listing) -> Option<&'static str> {
    if listing.format.as_deref() != Some("FIXED_PRICE") {
        return Some("format");
    }
    if listing.marketplace.as_deref() != Some("EBAY_US") {
        return Some("marketplace");
    }
    if listing.on_hold {
        return Some("on-hold");
    }
    let Some(item) = single(listing) else {
        return Some("variations");
    };
    let sellable = item
        .quantity
        .is_some_and(|n| n >= 1 && (item.certificate.is_none() || n == 1));
    if item.variation.is_none() {
        Some("missing-sku")
    } else if listing.lot_size.is_some_and(|size| size != 1) {
        Some("lot")
    } else if item.price_usd.is_none() {
        Some("price")
    } else if !sellable {
        Some("quantity")
    } else if item.graded == Graded::Partial {
        Some("grading")
    } else {
        None
    }
}

/// A listing outside the Inventory API beside what it could be.
struct Outside<'a> {
    listing: &'a Listing,
    identity: Vec<&'a Stock>,
    /// The copies that agree with its only item, so that it could be linked after a move.
    candidates: Vec<&'a Stock>,
    /// The products it names that the seller has no stock of.
    missing: Vec<&'a str>,
}

impl<'a> Outside<'a> {
    fn new(listing: &'a Listing, shelf: &Shelf<'a>) -> Self {
        let mut identity = Vec::new();
        let mut missing = Vec::new();
        for item in &listing.items {
            let copies = shelf.of_item(item);
            if copies.is_empty() {
                missing.extend(item.product.as_deref());
            }
            identity.extend(copies);
        }
        let identity = distinct(identity.into_iter());
        let agrees = |item: &Item, copy: &Stock| {
            // A listing without a condition, such as a sealed box, is only stock whose
            // condition needs no descriptor either.
            let same =
                copy.condition
                    .as_deref()
                    .is_some_and(|stocked| match item.condition.as_deref() {
                        Some(listed) => stocked == listed,
                        None => !stocked.starts_with('['),
                    });
            same && Some(copy.quantity) == item.quantity
                && copy.graded == item.certificate.is_some()
                && copy.certificate == item.certificate
                && copy.grader_fits(listing.title.as_deref())
        };
        let candidates = single(listing).map_or_else(Vec::new, |item| {
            let copies = identity.iter().filter(|copy| agrees(item, copy));
            copies.copied().collect()
        });
        Self {
            listing,
            identity,
            candidates,
            missing,
        }
    }
}

/// What two live listings may not share: they would sell one copy twice.
#[derive(Debug, PartialEq, Eq, Hash)]
enum Shared<'a> {
    Variation(&'a str),
    Product(&'a str),
    /// A product by the certificate it is listed with, if any.
    Slab(&'a str, Option<&'a str>),
    Item(&'a str),
}

/// Where each of those is listed: at the first place, and whether at another too.
#[derive(Default)]
struct Listed<'a>(HashMap<Shared<'a>, (usize, bool)>);

/// The place of every offer. Listings outside the Inventory API are at their own.
const OFFERS: usize = usize::MAX;

impl<'a> Listed<'a> {
    fn add(&mut self, shared: Shared<'a>, place: usize) {
        let (first, others) = self.0.entry(shared).or_insert((place, false));
        *others |= *first != place;
    }

    fn product(&mut self, product: Option<&'a str>, certificate: Option<&'a str>, place: usize) {
        if let Some(product) = product {
            self.add(Shared::Product(product), place);
            self.add(Shared::Slab(product, certificate), place);
        }
    }

    fn elsewhere(&self, shared: &Shared<'_>, place: usize) -> bool {
        let found = self.0.get(shared);
        found.is_some_and(|(first, others)| *others || *first != place)
    }

    /// Whether a listing sells something that is listed elsewhere too.
    fn twice(&self, it: &Outside<'_>, place: usize) -> bool {
        let entry = |item: &Item| {
            let sku = item.variation.as_deref();
            let sku = sku.is_some_and(|sku| self.elsewhere(&Shared::Variation(sku), place));
            // Different certificates are different cards, even of one product.
            let product =
                item.product
                    .as_deref()
                    .is_some_and(|product| match item.certificate.as_deref() {
                        None => self.elsewhere(&Shared::Product(product), place),
                        slab => [None, slab]
                            .into_iter()
                            .any(|other| self.elsewhere(&Shared::Slab(product, other), place)),
                    });
            sku || product
        };
        it.listing.items.iter().any(entry)
            || it
                .candidates
                .iter()
                .any(|copy| self.elsewhere(&Shared::Item(&copy.item_id), place))
    }
}

/// Matches what is on eBay with what is here (`matchEbayListings`). The check itself is the
/// link. Chase Sets changes nothing on eBay before the seller approves that.
pub fn matched(facts: &Facts<'_>) -> Result<Matched, Refusal> {
    let Facts {
        scope,
        observed,
        stock,
        previous,
        action,
        census,
        open,
    } = *facts;
    let prior = previous.filter(|scan| scan.binding_id == scope.binding_id);
    let before: &[Assignment] = prior.map_or(&[], |scan| &scan.assigned);
    let offers: HashSet<&str> = observed
        .iter()
        .map(|it| it.offer.offer_id.as_str())
        .collect();
    let mut places: HashMap<(&str, &str), usize> = HashMap::new();
    for Observed { offer, .. } in observed {
        *places
            .entry((&offer.listing_id, &offer.variation))
            .or_default() += 1;
    }
    let (active, gone): (Vec<_>, Vec<_>) =
        before.iter().partition(|Assignment { link, .. }| {
            offers.contains(link.external_offer_id.as_str())
                || places
                    .contains_key(&(link.external_listing_id.as_str(), link.variation.as_str()))
        });
    let ended: Vec<Link> = gone
        .into_iter()
        .filter(|it| it.managed && it.link.connection_id == scope.connection_id)
        .map(|it| it.link.clone())
        .collect();
    let active = Active::new(active);
    // One the Inventory API shows is not outside it too.
    let inside: HashSet<&str> = observed
        .iter()
        .map(|it| it.offer.listing_id.as_str())
        .collect();
    let outside: Vec<&Listing> = census
        .listings()
        .iter()
        .filter(|it| !inside.contains(it.listing_id.as_str()))
        .collect();
    let live: HashSet<&str> = outside.iter().map(|it| it.listing_id.as_str()).collect();
    let moved = prior.map_or(&[][..], |scan| &scan.adopted).iter();
    let moved = moved.filter(|id| inside.contains(id.as_str()) || live.contains(id.as_str()));
    let adopted: HashSet<String> = moved.cloned().collect();
    let still_moved = sorted(adopted.iter().cloned());
    // Selling changes what is left out here, which must not undo what the seller reviewed.
    let facts: Vec<&Offer> = observed.iter().map(|it| &it.offer).collect();
    let shelf = Shelf::new(stock);
    let searched = census.listings().iter();
    let searched: HashMap<&str, Option<&str>> = searched
        .map(|it| (it.listing_id.as_str(), it.title.as_deref()))
        .collect();
    let search = |offer: &Offer| searched.get(offer.listing_id.as_str()).copied().flatten();
    // All a seller may have to tell an unknown listing by is its title from the search, so an
    // answer is about that title.
    let shown_title = |offer: &Offer| {
        let is_unknown =
            offer.title.is_none() && offer.product.is_none() && shelf.of_offer(offer).is_empty();
        is_unknown.then(|| search(offer)).flatten()
    };
    let titled = Titled {
        shown_titles: facts
            .iter()
            .filter_map(|offer| Some((offer.offer_id.as_str(), shown_title(offer)?)))
            .collect(),
    };
    let is_inventory_only = outside.is_empty() && adopted.is_empty();
    let snapshot = match (is_inventory_only, titled.shown_titles.is_empty()) {
        (true, true) => digest(&(scope, &facts, stock)),
        (true, false) => digest(&(scope, &facts, stock, &titled)),
        (false, true) => digest(&(scope, &facts, stock, &outside, &still_moved)),
        (false, false) => digest(&(scope, &facts, stock, &outside, &still_moved, &titled)),
    };
    if let Some(asked) = action.proof() {
        // The answer is about this very state and no other.
        let current = prior.is_some_and(|scan| {
            scan.connection_id == scope.connection_id
                && scan.setup_generation == scope.setup_generation
                && asked == scan.proof
                && scan.proof == proof(&snapshot, &scan.assigned, &scan.dismissed)
        });
        if !current || !scope.writable {
            return Err(Refusal::GenerationConflict);
        }
    }
    let mut certificates: HashMap<&str, usize> = HashMap::new();
    let theirs = outside.iter().flat_map(|it| &it.items);
    let theirs = theirs.filter_map(|item| item.certificate.as_deref());
    let ours = facts
        .iter()
        .filter_map(|offer| offer.certificate.as_deref());
    for certificate in ours.chain(theirs) {
        *certificates.entry(certificate).or_default() += 1;
    }
    let repeated = |certificate: &Option<String>| {
        let found = certificate.as_deref().and_then(|it| certificates.get(it));
        found.is_some_and(|times| *times > 1)
    };
    let compared: Vec<Compared<'_>> = observed
        .iter()
        .map(|observed| {
            let offer = &observed.offer;
            let identity = shelf.of_offer(offer);
            let title = offer.title.as_deref().or_else(|| search(offer));
            let agrees = |copy: &&Stock| {
                copy.condition.is_some()
                    && copy.condition == offer.condition
                    // A certificate names one card, wherever eBay says that it ships from.
                    && (Some(&copy.location) == offer.location.as_ref()
                        || adopted.contains(&offer.listing_id)
                        || condition::identifying(offer.certificate.as_deref()).is_some())
                    && Some(copy.quantity) == offer.quantity
                    && copy.graded == offer.certificate.is_some()
                    && copy.certificate == offer.certificate
                    && copy.grader_fits(title)
            };
            let candidates: Vec<&Stock> = identity.iter().copied().filter(agrees).collect();
            let previous = active.of(offer);
            let linked = previous.map(|it| &it.link).filter(|link| link.names(offer));
            let same = |link: &Link, copy: &Stock| {
                link.listing_id == copy.listing_id && link.inventory_item_id == copy.item_id
            };
            let free = |copy: &&Stock| {
                !active.taken.contains(copy.listing_id.as_str())
                    && !active.taken.contains(copy.item_id.as_str())
            };
            let named: Vec<_> = identity
                .iter()
                .map(|it| (&it.listing_id, &it.item_id))
                .collect();
            let place = (offer.listing_id.as_str(), offer.variation.as_str());
            // A title from the search can decide a match too, so a corrected one asks again.
            let is_by_search = shown_title(offer).is_some()
                || (offer.title.is_none() && identity.iter().any(|it| it.unnamed_grader.is_some()));
            Compared {
                observed,
                title,
                duplicate: repeated(&offer.certificate) || places[&place] > 1,
                previous,
                matched: linked
                    .and_then(|link| candidates.iter().copied().find(|copy| same(link, copy))),
                available: candidates.iter().copied().filter(free).collect(),
                dismissal: if is_by_search {
                    digest(&(offer, named, title))
                } else {
                    digest(&(offer, named))
                },
                identity,
                candidates,
            }
        })
        .collect();
    let mut reach: HashMap<&str, usize> = HashMap::new();
    for row in &compared {
        let items: HashSet<&str> = row.available.iter().map(|it| it.item_id.as_str()).collect();
        for item in items {
            *reach.entry(item).or_default() += 1;
        }
    }
    let (chosen, moves): (&[String], &[String]) = match action {
        Action::Review { choices, .. } => (choices, &[]),
        Action::Adopt { choices, .. } => (&[], choices),
        Action::Scan | Action::Manage { .. } => (&[], &[]),
    };
    let dismissed: &[String] = prior.map_or(&[], |scan| &scan.dismissed);
    let mut work = Work {
        scope,
        action,
        snapshot,
        dismissed_before: dismissed.iter().map(String::as_str).collect(),
        reach,
        chosen: chosen.iter().map(String::as_str).collect(),
        moves: moves.iter().map(String::as_str).collect(),
        assigned: Vec::new(),
        taken: HashSet::new(),
        approved: Vec::new(),
        dismissed: Vec::new(),
        held_items: HashSet::new(),
        held_products: HashSet::new(),
        unidentified: false,
        pending: 0,
        price_changes: 0,
        quantity_changes: 0,
    };
    let rows: Result<Vec<Row>, Refusal> = compared.iter().map(|row| work.offer(row)).collect();
    let rows = rows?;

    let outside: Vec<Outside<'_>> = outside
        .into_iter()
        .map(|it| Outside::new(it, &shelf))
        .collect();
    let mut listed = Listed::default();
    for row in &compared {
        let offer = &row.observed.offer;
        listed.add(Shared::Variation(&offer.variation), OFFERS);
        listed.product(
            offer.product.as_deref(),
            offer.certificate.as_deref(),
            OFFERS,
        );
        let linked = row.previous.map(|it| it.link.inventory_item_id.as_str());
        let items = row.candidates.iter().map(|it| it.item_id.as_str());
        for item in items.chain(linked) {
            listed.add(Shared::Item(item), OFFERS);
        }
    }
    for (place, it) in outside.iter().enumerate() {
        for item in &it.listing.items {
            if let Some(variation) = &item.variation {
                listed.add(Shared::Variation(variation), place);
            }
            listed.product(item.product.as_deref(), item.certificate.as_deref(), place);
        }
        for copy in &it.candidates {
            listed.add(Shared::Item(&copy.item_id), place);
        }
    }
    let mut adopt = Vec::new();
    let mut legacy = Vec::with_capacity(outside.len());
    for (place, it) in outside.iter().enumerate() {
        let duplicate = it
            .listing
            .items
            .iter()
            .any(|item| repeated(&item.certificate));
        let open = open.contains(&it.listing.listing_id);
        let row = work.legacy(it, open, duplicate, listed.twice(it, place));
        if row
            .adopt_key
            .as_deref()
            .is_some_and(|key| work.moves.remove(key))
        {
            adopt.push(it.listing.listing_id.clone());
        }
        legacy.push(row);
    }

    // Whatever the seller chose must be there still.
    let nothing_new = match action {
        Action::Manage { .. } => work.approved.is_empty(),
        Action::Adopt { .. } => adopt.is_empty(),
        Action::Scan | Action::Review { .. } => false,
    };
    if !work.chosen.is_empty() || !work.moves.is_empty() || nothing_new {
        return Err(Refusal::GenerationConflict);
    }
    let count = |status| rows.iter().filter(|row| row.status == status).count();
    let linked = count("linked") + count("managed");
    let needs_review = count("review");
    let unknown = count("unknown") + legacy.iter().filter(|row| row.found == "unknown").count();
    let proof = proof(&work.snapshot, &work.assigned, &work.dismissed);
    let status = census.status();
    let held = work.unidentified
        || !work.held_items.is_empty()
        || !work.held_products.is_empty()
        || !matches!(census, Census::Complete(_));
    Ok(Matched {
        approved: work.approved,
        ended,
        adopt,
        scan: Scan {
            connection_id: scope.connection_id.clone(),
            binding_id: scope.binding_id.clone(),
            setup_generation: scope.setup_generation,
            held_items: sorted(work.held_items),
            held_products: sorted(work.held_products),
            unidentified: work.unidentified,
            assigned: work.assigned,
            dismissed: work.dismissed,
            proof: proof.clone(),
            legacy: Some(status.to_owned()),
            adopted: still_moved,
        },
        screen: Screen {
            found: rows.len(),
            needs_access: !scope.writable,
            linked,
            pending: work.pending,
            price_changes: work.price_changes,
            quantity_changes: work.quantity_changes,
            needs_review,
            unknown,
            untouched: rows.len() - linked - needs_review,
            can_review: scope.writable
                && (unknown > 0 || rows.iter().any(|row| row.leave_key.is_some())),
            rows,
            proof,
            held,
            legacy: LegacyScreen {
                census: status,
                adoptable: legacy.iter().filter(|row| row.adopt_key.is_some()).count(),
                rows: legacy,
            },
        },
    })
}
