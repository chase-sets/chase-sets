//! The leased Marketplace catalog picture replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake or readiness. Each stored Catalog picture fact becomes the
//! incumbent `buildMarketplaceCatalogPictureProjectionHandlers` upsert of that
//! fact's own column. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "marketplace.catalog-picture-projection";
pub const PROJECTION: &str = "marketplace-catalog-picture-projection";
pub const CHECKPOINT: &str = "marketplace-catalog-picture-projection:catalog:v1";
pub const LEASE: &str = "projection-group:marketplace.marketplace-catalog-picture-projection";
pub const FALLBACK_CLEARED: &str = "catalog.catalog-item.image-fallback-cleared";
pub const FALLBACK_SET: &str = "catalog.catalog-item.image-fallback-set";
pub const IMAGES_SET: &str = "catalog.catalog-item.image-urls-set";
pub const ASSETS_SET: &str = "catalog.catalog-item.product-asset-sets-set";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 4] = [FALLBACK_CLEARED, FALLBACK_SET, IMAGES_SET, ASSETS_SET];
/// The incumbent's `CATALOG_ITEM_STREAM_PREFIX`.
pub const ITEM_STREAM_PREFIX: &str = "catalog.item-";
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["marketplace_catalog_item_pictures"];
pub const TRUNCATE: &str = "TRUNCATE TABLE marketplace_catalog_item_pictures";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "marketplace",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "catalog picture mutation rejected",
    interrupted: "catalog picture transaction interrupted",
};

/// The three upserts. Each writes only the column its fact owns.
pub const ASSET: &str = "INSERT INTO marketplace_catalog_item_pictures (catalog_item_id, asset)
         VALUES ($1, $2::jsonb)
         ON CONFLICT (catalog_item_id) DO UPDATE SET asset = EXCLUDED.asset";
pub const FIRST_IMAGE: &str =
    "INSERT INTO marketplace_catalog_item_pictures (catalog_item_id, first_image)
         VALUES ($1, $2::jsonb)
         ON CONFLICT (catalog_item_id) DO UPDATE SET first_image = EXCLUDED.first_image";
pub const FALLBACK: &str =
    "INSERT INTO marketplace_catalog_item_pictures (catalog_item_id, fallback)
         VALUES ($1, $2::jsonb)
         ON CONFLICT (catalog_item_id) DO UPDATE SET fallback = EXCLUDED.fallback";

/// The statement, the item it keys and the picture's JSON text. `None` is SQL
/// NULL, which is how the incumbent binds no picture.
#[derive(Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub item: String,
    pub picture: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it too.
    Data,
    /// The stream is not a catalog item's. The incumbent's handler throws,
    /// which quarantines the stream.
    Stream,
}

/// The upsert for a picture fact, or `None` for another type.
pub fn picture(row: &Fact) -> Result<Option<Statement>, Refusal> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Refusal::Data)?;
    let item = row
        .stream
        .strip_prefix(ITEM_STREAM_PREFIX)
        .ok_or(Refusal::Stream)?;
    let (sql, picture) = match kind {
        ASSETS_SET => (ASSET, asset(data.get("productAssetSets"))),
        IMAGES_SET => (FIRST_IMAGE, first_image(data.get("imageUrls"))),
        FALLBACK_SET => (FALLBACK, fallback(data.get("imageFallback"))),
        _ => (FALLBACK, None),
    };
    Ok(Some(Statement {
        sql,
        item: item.to_owned(),
        picture,
    }))
}

/// `JSON.stringify` of a `MarketplaceCatalogPicture`, up to the order of its
/// members, which jsonb does not keep.
fn stored(url: &str, sources: &[String], width: Option<f64>, height: Option<f64>) -> String {
    let srcset = (!sources.is_empty()).then(|| sources.join(", "));
    js::stringify(&json!({"url": url, "srcset": srcset, "width": width, "height": height}))
}

/// `text`: a string without the space around it, or nothing when that is blank.
fn text(value: Option<&Value>) -> Option<&str> {
    value?.as_str().map(js::trim).filter(|t| !t.is_empty())
}

/// `asArray`: the entries of an array, and none of anything else.
fn entries(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// `size`: a whole number above zero, and nothing for anything else.
fn size(value: Option<&Value>) -> Option<f64> {
    value?.as_f64().filter(|n| *n > 0.0 && n.fract() == 0.0)
}

struct Card<'a> {
    url: &'a str,
    width: Option<f64>,
    height: Option<f64>,
    single: bool,
}

/// `assetPicture`: the first set that has a card with a url. The narrowest
/// comes first, and one without a width before them all; the one shown is the
/// first of density 1, or else the first.
fn asset(sets: Option<&Value>) -> Option<String> {
    for set in entries(sets) {
        let mut cards: Vec<Card<'_>> = entries(set.get("variants"))
            .iter()
            .filter(|variant| variant.get("role").and_then(Value::as_str) == Some("search-card"))
            .filter_map(|variant| {
                Some(Card {
                    url: text(variant.get("publicUrl"))?,
                    width: size(variant.get("width")),
                    height: size(variant.get("height")),
                    single: variant.get("density").and_then(Value::as_f64) == Some(1.0),
                })
            })
            .collect();
        // Stable, as JavaScript's sort is.
        cards.sort_by(|a, b| a.width.unwrap_or(0.0).total_cmp(&b.width.unwrap_or(0.0)));
        let Some(shown) = cards.iter().find(|card| card.single).or(cards.first()) else {
            continue;
        };
        let sources: Vec<String> = cards
            .iter()
            .filter_map(|card| {
                let width = js::stringify(&Value::from(card.width?));
                Some(format!("{} {width}w", card.url))
            })
            .collect();
        return Some(stored(shown.url, &sources, shown.width, shown.height));
    }
    None
}

/// `firstPicture`: the first entry that is a string. When it is blank the item
/// has no first picture, whatever follows it.
fn first_image(urls: Option<&Value>) -> Option<String> {
    let url = text(entries(urls).iter().find(|entry| entry.is_string()))?;
    Some(stored(url, &[], None, None))
}

/// `fallbackPicture`: only one Catalog marked permanent, with its card's two
/// densities.
fn fallback(picture: Option<&Value>) -> Option<String> {
    let picture = picture?;
    let url = text(picture.get("url"))?;
    if picture.get("usage").and_then(Value::as_str) != Some("permanent") {
        return None;
    }
    let card = picture.get("variants").and_then(|v| v.get("card"));
    let sources: Vec<String> = [("oneX", "1x"), ("twoX", "2x")]
        .into_iter()
        .filter_map(|(name, density)| {
            let source = text(card.and_then(|c| c.get(name)))?;
            Some(format!("{source} {density}"))
        })
        .collect();
    Some(stored(url, &sources, None, None))
}
