//! The leased Checkout catalog picture replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake or readiness. Each stored Catalog picture fact becomes the
//! incumbent `buildCheckoutCatalogPictureProjectionHandlers` upsert of that
//! fact's own columns. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "checkout.catalog-picture-projection";
pub const PROJECTION: &str = "checkout-catalog-picture-projection";
pub const CHECKPOINT: &str = "checkout-catalog-picture-projection:catalog:v1";
pub const LEASE: &str = "projection-group:checkout.checkout-catalog-picture-projection";
pub const FALLBACK_CLEARED: &str = "catalog.catalog-item.image-fallback-cleared";
pub const FALLBACK_SET: &str = "catalog.catalog-item.image-fallback-set";
pub const IMAGES_SET: &str = "catalog.catalog-item.image-urls-set";
pub const ASSETS_SET: &str = "catalog.catalog-item.product-asset-sets-set";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 4] = [FALLBACK_CLEARED, FALLBACK_SET, IMAGES_SET, ASSETS_SET];
/// The incumbent's `CATALOG_ITEM_STREAM_PREFIX`.
pub const ITEM_STREAM_PREFIX: &str = "catalog.item-";
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["checkout_catalog_item_pictures"];
pub const TRUNCATE: &str = "TRUNCATE TABLE checkout_catalog_item_pictures";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "checkout",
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

/// The three upserts. Each writes only the columns its fact owns.
pub const FIRST_IMAGE: &str =
    "INSERT INTO checkout_catalog_item_pictures (catalog_item_id, first_image_url)
         VALUES ($1, $2)
         ON CONFLICT (catalog_item_id) DO UPDATE SET first_image_url = EXCLUDED.first_image_url";
pub const ASSET: &str =
    "INSERT INTO checkout_catalog_item_pictures (catalog_item_id, asset_url, asset_srcset)
         VALUES ($1, $2, $3)
         ON CONFLICT (catalog_item_id) DO UPDATE SET
           asset_url = EXCLUDED.asset_url,
           asset_srcset = EXCLUDED.asset_srcset";
pub const FALLBACK: &str = "INSERT INTO checkout_catalog_item_pictures (
           catalog_item_id, fallback_url, fallback_alt, fallback_srcset, fallback_permanent
         ) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (catalog_item_id) DO UPDATE SET
           fallback_url = EXCLUDED.fallback_url,
           fallback_alt = EXCLUDED.fallback_alt,
           fallback_srcset = EXCLUDED.fallback_srcset,
           fallback_permanent = EXCLUDED.fallback_permanent";

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it too.
    Data,
    /// The stream is not a catalog item's. The incumbent's handler throws,
    /// which quarantines the stream.
    Stream,
    /// A width that is text, an array or an object, which the incumbent
    /// converts with `Number`. Catalog writes numbers, and this port does not
    /// reproduce the conversion; the group stalls until an operator hands it
    /// back to the incumbent.
    Width,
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
    let mut values = vec![Some(item.to_owned())];
    let sql = match kind {
        IMAGES_SET => {
            values.push(first_image(data.get("imageUrls")));
            FIRST_IMAGE
        }
        ASSETS_SET => {
            values.extend(thumbnail(data.get("productAssetSets"))?);
            ASSET
        }
        FALLBACK_SET => {
            values.extend(fallback(data.get("imageFallback")));
            FALLBACK
        }
        _ => {
            values.extend(fallback(None));
            FALLBACK
        }
    };
    Ok(Some(Statement { sql, values }))
}

/// `text`: a string without the space around it, or nothing when that is blank.
fn text(value: Option<&Value>) -> Option<&str> {
    value?.as_str().map(js::trim).filter(|t| !t.is_empty())
}

/// `asArray`: the entries of an array, and none of anything else.
fn entries(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// A `srcset`, or nothing without a source.
fn joined(sources: &[String]) -> Option<String> {
    (!sources.is_empty()).then(|| sources.join(", "))
}

/// The first entry that is a string. When it is blank the item has no first
/// picture, whatever follows it.
fn first_image(urls: Option<&Value>) -> Option<String> {
    text(entries(urls).iter().find(|entry| entry.is_string())).map(str::to_owned)
}

/// `thumbnailAsset`: the url and srcset of the first set that has a thumbnail
/// with a url. The narrowest comes first; the one shown is the first of
/// density 1, or else the narrowest.
fn thumbnail(sets: Option<&Value>) -> Result<[Option<String>; 2], Refusal> {
    for set in entries(sets) {
        let mut variants = Vec::new();
        for variant in entries(set.get("variants")) {
            if variant.get("role").and_then(Value::as_str) != Some("thumbnail") {
                continue;
            }
            let Some(url) = text(variant.get("publicUrl")) else {
                continue;
            };
            let single = variant.get("density").and_then(Value::as_f64) == Some(1.0);
            variants.push((width(variant.get("width"))?, url, single));
        }
        // Stable, as JavaScript's sort is.
        variants.sort_by(|(a, ..), (b, ..)| a.total_cmp(b));
        let shown = variants.iter().find(|(_, _, single)| *single);
        let Some((_, url, _)) = shown.or(variants.first()) else {
            continue;
        };
        let sources: Vec<String> = variants
            .iter()
            .filter(|(width, ..)| *width > 0.0)
            .map(|(width, url, _)| format!("{url} {}w", js::stringify(&Value::from(*width))))
            .collect();
        return Ok([Some((*url).to_owned()), joined(&sources)]);
    }
    Ok([None, None])
}

/// `Number(width) || 0`. The srcset keeps only widths above zero, so a missing
/// width (not a number there) reads as zero in both places.
fn width(value: Option<&Value>) -> Result<f64, Refusal> {
    match value {
        None | Some(Value::Null | Value::Bool(false)) => Ok(0.0),
        Some(Value::Bool(true)) => Ok(1.0),
        // The sum turns a negative zero into zero, as `|| 0` does.
        Some(Value::Number(n)) => match n.as_f64() {
            Some(width) if width.is_finite() => Ok(width + 0.0),
            _ => Err(Refusal::Width),
        },
        Some(Value::String(_) | Value::Array(_) | Value::Object(_)) => Err(Refusal::Width),
    }
}

/// `fallbackPicture`: the url, alt, srcset and whether Catalog marked it
/// permanent. Without a url there is no fallback at all.
fn fallback(picture: Option<&Value>) -> [Option<String>; 4] {
    let member = |name: &str| picture.and_then(|p| p.get(name));
    let Some(url) = text(member("url")) else {
        return [None, None, None, Some("false".into())];
    };
    let thumbnail = member("variants").and_then(|v| v.get("thumbnail"));
    let sources: Vec<String> = [("oneX", "1x"), ("twoX", "2x")]
        .into_iter()
        .filter_map(|(name, density)| {
            let source = text(thumbnail.and_then(|t| t.get(name)))?;
            Some(format!("{source} {density}"))
        })
        .collect();
    let permanent = member("usage").and_then(Value::as_str) == Some("permanent");
    [
        Some(url.to_owned()),
        text(member("alt")).map(str::to_owned),
        joined(&sources),
        Some(permanent.to_string()),
    ]
}
