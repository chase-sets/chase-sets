//! Which TCGplayer listing each of a seller's listings manages: `skuOf` and
//! `planListingLinks`.
use chase_sets_inventory_channel_sku_read_port::is_sku;
use chase_sets_projection_runner::js;
use serde_json::Value;
use std::collections::HashMap;

/// One product of the catalog, with the key of its selected options.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Product {
    pub item: String,
    pub options: String,
}

/// One listing the seller has here.
#[derive(Clone, Debug)]
pub struct Listing {
    pub id: String,
    pub inventory_item: String,
    pub product: Product,
    pub status: String,
    /// The channel listing it manages.
    pub external: Option<String>,
    pub publish_state: Option<String>,
}

/// One row of the newest Live export: the listing its SKU and condition name.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveRow {
    pub sku: String,
    pub external: String,
}

/// What a listing is to manage from now on.
#[derive(Clone, Copy, Debug)]
pub struct Change<'a> {
    pub listing: &'a Listing,
    pub external: Option<&'a str>,
    /// The SKU whose row it gives up to the listing that replaced it.
    pub handed_over: Option<&'a str>,
}

impl Listing {
    fn for_sale(&self) -> bool {
        !["draft", "withdrawn", "auto-unlisted"].contains(&self.status.as_str())
    }

    /// Its removal from the channel has not finished, so it still has to reach
    /// its own row.
    fn sending(&self) -> bool {
        matches!(self.publish_state.as_deref(), Some("pending" | "published"))
    }
}

impl LiveRow {
    /// None for a row whose key is no SKU.
    pub fn new(key: &str, condition: Option<&str>) -> Option<Self> {
        let external = external(key, condition);
        let sku = sku(&external)?.to_owned();
        Some(Self { sku, external })
    }
}

/// `tcgplayerExternalListingId`.
pub fn external(key: &str, condition: Option<&str>) -> String {
    let condition = condition.unwrap_or_default();
    let (of_key, of_condition) = (js::length(key), js::length(condition));
    format!("tcgplayer:{of_key}:{key}:{of_condition}:{condition}")
}

/// `parseTcgplayerExternalListingId`: the key and the condition a listing's
/// identity names. None for anything that is not one.
pub fn parse(identity: &str) -> Option<(&str, Option<&str>)> {
    let (length, rest) = identity.strip_prefix("tcgplayer:")?.split_once(':')?;
    let length: usize = length.parse().ok()?;
    let mut units = 0;
    let end = rest.char_indices().find(|(_, character)| {
        let before = units;
        units += character.len_utf16();
        before >= length
    });
    let (key, rest) = rest.split_at(end.map_or(rest.len(), |(at, _)| at));
    let (_, condition) = rest.strip_prefix(':')?.split_once(':')?;
    let condition = (!condition.is_empty()).then_some(condition);
    (external(key, condition) == identity).then_some((key, condition))
}

/// `skuOf`: exports key each row `product:<sku>`, and the bare form is older.
pub fn sku(identity: &str) -> Option<&str> {
    let (key, _) = parse(identity)?;
    let sku = key.strip_prefix("product:").unwrap_or(key);
    is_sku(sku).then_some(sku)
}

/// `deriveChannelSelectedOptionKey`. None for options that are not a list of
/// dimensions and the option chosen of each.
pub fn option_key(options: &Value) -> Option<String> {
    let mut pairs = Vec::new();
    for option in options.as_array()? {
        let named = |name: &str| option.get(name)?.as_str().map(js::trim);
        pairs.push((named("dimensionId")?, named("optionId")?));
    }
    pairs.retain(|(dimension, option)| !dimension.is_empty() && !option.is_empty());
    pairs.sort_unstable();
    let pairs = pairs
        .iter()
        .map(|(dimension, option)| format!("{dimension}:{option}"));
    Some(pairs.collect::<Vec<_>>().join("|"))
}

/// `planListingLinks`: what each listing is to manage, where that is not what it
/// manages now. A listing gets a row only when a single SKU and a single listing
/// are the same product. `products` holds what each settled SKU is, or none for
/// one the seller ignored. Changes that stop a listing managing a row come
/// first.
pub fn plan<'a>(
    rows: &'a [LiveRow],
    listings: &'a [Listing],
    products: &'a HashMap<String, Option<Product>>,
) -> Vec<Change<'a>> {
    // A SKU listed under two conditions names no single row.
    let mut row_of: HashMap<&str, Option<&str>> = HashMap::with_capacity(rows.len());
    for row in rows {
        let found = row_of.entry(&row.sku).and_modify(|row| *row = None);
        found.or_insert(Some(&row.external));
    }

    let mut next = Vec::with_capacity(listings.len());
    let mut holders: HashMap<&str, Vec<usize>> = HashMap::new();
    for (at, listing) in listings.iter().enumerate() {
        let held = listing.external.as_deref();
        next.push(match held.map(|held| (held, sku(held))) {
            None => None,
            // An identity this cannot read is not one it may change.
            Some((held, None)) => Some(held),
            Some((held, Some(sku))) => match products.get(sku) {
                Some(product) if product.as_ref() != Some(&listing.product) => None,
                product => {
                    holders.entry(sku).or_default().push(at);
                    let row = product.and_then(|_| row_of.get(sku).copied().flatten());
                    row.or(Some(held))
                }
            },
        });
    }

    // The only SKU, and the only listing for sale, of each product.
    let mut sku_for: HashMap<&Product, Option<&str>> = HashMap::new();
    for sku in row_of.keys() {
        if let Some(Some(product)) = products.get(*sku) {
            let found = sku_for.entry(product).and_modify(|sku| *sku = None);
            found.or_insert(Some(sku));
        }
    }
    let mut listing_for: HashMap<&Product, Option<usize>> = HashMap::new();
    for (at, listing) in listings.iter().enumerate() {
        if listing.for_sale() {
            let found = listing_for.entry(&listing.product);
            found.and_modify(|at| *at = None).or_insert(Some(at));
        }
    }
    let mut handed_over = vec![None; listings.len()];
    for (product, sku) in sku_for {
        let listing = listing_for.get(product).copied().flatten();
        let (Some(sku), Some(at)) = (sku, listing) else {
            continue;
        };
        let Some(row) = row_of.get(sku).copied().flatten() else {
            continue;
        };
        if next[at].is_some() {
            continue;
        }
        // Only a listing no longer for sale gives its row up to the one that is.
        let held = holders.get(sku).map_or(&[][..], Vec::as_slice);
        let kept = |at: &usize| listings[*at].for_sale() || listings[*at].sending();
        if held.iter().any(kept) {
            continue;
        }
        for holder in held {
            next[*holder] = None;
            handed_over[*holder] = Some(sku);
        }
        next[at] = Some(row);
    }

    let mut changes = Vec::new();
    for ((listing, external), handed_over) in listings.iter().zip(next).zip(handed_over) {
        if external != listing.external.as_deref() {
            changes.push(Change {
                listing,
                external,
                handed_over,
            });
        }
    }
    changes.sort_by_key(|change| change.external.is_some());
    changes
}
