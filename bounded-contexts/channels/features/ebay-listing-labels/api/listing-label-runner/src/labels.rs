//! Which of a seller's listings can get a label, and what one read back says about the label
//! it was sent (`domain/listing-labels.ts`). A choice's key depends on the exact text of
//! every fact, so members stay in the incumbent's order.
use chase_sets_channels_ebay_listing_check_runner::{
    Refusal,
    census::{Census, Item, Listing},
    matching::{Action, Facts, Scan, Scope, Stock, matched},
    offers::Observed,
    sha256, sku,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap, HashSet};

/// The most listings shown, and so confirmed and sent, at once.
pub const MOST: usize = 200;
/// How often a seller's listings are read for labels in a rolling day, apart from the checks
/// they ask for.
pub const READS_PER_DAY: i32 = 12;
/// The most titles shown of the listings skipped for one reason.
const TITLES: usize = 20;
/// Waits in seconds before each look at a listing whose label has no final answer.
pub const READ_BACK: [i32; 4] = [120, 600, 3600, 6 * 3600];
/// Waits in seconds after looks in a row that did not work.
pub const FAILED_LOOK: [i32; 4] = [3600, 2 * 3600, 4 * 3600, 24 * 3600];

/// A listing without a custom label, and the one it would get (`LabelChoice`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Choice {
    /// Names exactly this listing as eBay shows it, this inventory item and this label.
    pub key: String,
    pub listing_id: String,
    pub title: Option<String>,
    pub quantity: Option<i64>,
    pub price_usd: Option<String>,
    pub item_id: String,
    pub item_title: String,
    pub item_subtitle: Option<String>,
    pub label: String,
}

/// Listings left out for one reason.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Skipped {
    pub reason: &'static str,
    pub count: usize,
    pub titles: Vec<String>,
}

/// What the seller chooses from (`LabelList`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct List {
    pub proof: String,
    /// Every listing that could get a label, also beyond the ones shown.
    pub total: usize,
    pub choices: Vec<Choice>,
    pub skipped: Vec<Skipped>,
}

/// A label eBay has, or may have, that no listing has shown yet.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Open {
    pub listing_id: String,
    pub label: String,
    pub looks: i32,
}

/// Everything a list is made from.
pub struct Read<'a> {
    pub scope: &'a Scope,
    pub offers: &'a [Observed],
    pub stock: &'a [Stock],
    pub previous: Option<&'a Scan>,
    pub listings: &'a [Listing],
    /// Those eBay calls single: the others have variations.
    pub single: &'a BTreeSet<String>,
    /// Those an earlier label of has no final answer.
    pub waiting: &'a [Open],
}

fn digest(value: &impl Serialize) -> Result<String, Refusal> {
    let text = serde_json::to_string(value).map_err(|_| Refusal::Incomplete)?;
    Ok(sha256(&text))
}

pub(crate) fn usable_label(label: &str) -> bool {
    (1..=50).contains(&label.len()) && label.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

pub(crate) fn usable_listing(id: &str) -> bool {
    (1..=19).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit())
}

/// The listings on a page of the Listing API that eBay calls single
/// (`singleListings`). Any other counts as one with variations.
pub fn single(body: &Value) -> impl Iterator<Item = String> {
    let listed = &body["data"]["sellerListingSearch"]["activeListings"]["listings"];
    listed.as_array().into_iter().flatten().filter_map(|entry| {
        let listing = &entry["listing"];
        let id = listing["listingId"].as_str()?;
        (listing["__typename"] == "SingleSkuListing").then(|| id.to_owned())
    })
}

/// Decides which of a seller's active listings can get a label (`judgeListingLabels`). The
/// listing check knows what stops a listing, but it stops at a missing label. So each
/// listing without one is judged as if it had a label nobody else uses.
pub fn judge(read: &Read<'_>) -> Result<List, Refusal> {
    let offers = read.offers.iter().map(|one| &one.offer);
    let listed: HashSet<&str> = offers.clone().map(|it| it.listing_id.as_str()).collect();
    let listings = read.listings.iter();
    let outside: Vec<&Listing> = listings
        .filter(|listing| !listed.contains(listing.listing_id.as_str()))
        .collect();
    let labelled = outside.iter().map(|listing| {
        let mut listing = (*listing).clone();
        let unlabelled = ["no label", listing.listing_id.as_str()];
        if let [item] = listing.items.as_mut_slice()
            && item.variation.is_none()
        {
            item.variation = Some(digest(&unlabelled)?);
        }
        Ok(listing)
    });
    let found = matched(&Facts {
        scope: read.scope,
        observed: read.offers,
        stock: read.stock,
        previous: read.previous,
        action: &Action::Scan,
        census: &Census::Complete(labelled.collect::<Result<_, Refusal>>()?),
        open: &[],
    })?;
    let items = read.listings.iter().flat_map(|listing| &listing.items);
    let used: HashSet<&str> = offers
        .map(|offer| offer.variation.as_str())
        .chain(items.filter_map(|item| item.variation.as_deref()))
        .collect();
    let mut choices = Vec::new();
    let mut skipped: Vec<Skipped> = Vec::new();
    for (listing, row) in outside.into_iter().zip(&found.screen.legacy.rows) {
        match choice(read, listing, row.blocker, &used)? {
            Ok(choice) => choices.push(choice),
            Err(reason) => skip(&mut skipped, reason, listing),
        }
    }
    let keys: Vec<&str> = choices.iter().map(|choice| choice.key.as_str()).collect();
    Ok(List {
        proof: digest(&(&read.scope.binding_id, keys))?,
        total: choices.len(),
        choices,
        skipped,
    })
}

/// Counts a listing under why it is left out, in the order the reasons came up.
pub fn skip(skipped: &mut Vec<Skipped>, reason: &'static str, listing: &Listing) {
    let known = skipped.iter().position(|group| group.reason == reason);
    let at = known.unwrap_or_else(|| {
        skipped.push(Skipped {
            reason,
            count: 0,
            titles: Vec::new(),
        });
        skipped.len() - 1
    });
    let group = &mut skipped[at];
    group.count += 1;
    if let Some(title) = &listing.title
        && group.titles.len() < TITLES
    {
        group.titles.push(title.clone());
    }
}

/// The label a listing would get, or why it gets none (`LabelSkip`).
fn choice(
    read: &Read<'_>,
    listing: &Listing,
    blocker: Option<&'static str>,
    used: &HashSet<&str>,
) -> Result<Result<Choice, &'static str>, Refusal> {
    if !read.single.contains(&listing.listing_id) {
        return Ok(Err("variations"));
    }
    let item = match listing.items.as_slice() {
        [item] if item.variation.is_some() => return Ok(Err("labelled")),
        [item] => Some(item),
        _ => None,
    };
    let item = match (blocker, item) {
        (Some("missing-sku"), _) | (None, None) => return Ok(Err("variations")),
        (Some(blocker), _) => return Ok(Err(blocker)),
        (None, Some(item)) => item,
    };
    let title = listing.title.as_deref();
    let mut copies = read
        .stock
        .iter()
        .filter(|copy| fits(item, copy) && copy.grader_fits(title));
    let first = copies.next();
    // Only one inventory item may be among them.
    let Some(copy) = first.filter(|first| copies.all(|copy| copy.item_id == first.item_id)) else {
        return Ok(Err("several-items"));
    };
    let label = sku(&copy.item_id);
    if used.contains(sha256(&label).as_str()) {
        return Ok(Err("listed-twice"));
    }
    if !usable_label(&label) || !usable_listing(&listing.listing_id) {
        return Ok(Err("unmatched"));
    }
    let id = &listing.listing_id;
    if read.waiting.iter().any(|open| open.listing_id == *id) {
        return Ok(Err("waiting"));
    }
    let (scope, title, subtitle) = (read.scope, &copy.title, &copy.subtitle);
    let (binding, setup) = (&scope.binding_id, scope.setup_generation);
    let named = (
        binding,
        setup,
        listing,
        &copy.item_id,
        title,
        subtitle,
        &label,
    );
    Ok(Ok(Choice {
        key: digest(&named)?,
        listing_id: id.clone(),
        title: listing.title.clone(),
        quantity: item.quantity,
        price_usd: item.price_usd.clone(),
        item_id: copy.item_id.clone(),
        item_title: title.clone(),
        item_subtitle: subtitle.clone(),
        label,
    }))
}

/// Whether a copy could be what a listing sells, by all the matcher compares.
fn fits(item: &Item, copy: &Stock) -> bool {
    let graded = item.certificate.is_some();
    (graded || copy.product == item.product)
        && copy.certificate == item.certificate
        && copy.graded == graded
        && Some(copy.quantity) == item.quantity
        && copy.condition.as_ref().is_some_and(|condition| {
            let stated = item.condition.as_ref();
            stated.map_or(!condition.starts_with('['), |stated| condition == stated)
        })
}

/// What a listing read from eBay says about a label sent to it earlier
/// (`settledStatus`). None while it says nothing certain.
pub fn settled(sent: &Open, listings: &HashMap<&str, &Listing>) -> Option<&'static str> {
    let Some(listing) = listings.get(sent.listing_id.as_str()) else {
        return Some("ended");
    };
    let variation = match listing.items.as_slice() {
        [item] => item.variation.as_deref(),
        _ => None,
    };
    match variation {
        Some(variation) if variation == sha256(&sent.label) => Some("set"),
        Some(_) => Some("replaced"),
        // eBay may show a new label late, so one look without it proves nothing.
        None => usize::try_from(sent.looks)
            .is_ok_and(|looks| looks >= READ_BACK.len())
            .then_some("not-set"),
    }
}
