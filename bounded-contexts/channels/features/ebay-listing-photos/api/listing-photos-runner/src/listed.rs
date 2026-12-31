//! What eBay says of the photos of a seller's listings, and where each is asked for
//! (`domain/listing-photos.ts` and `readListingPhotos`).
use chase_sets_channels_ebay_listing_check_runner::sha256;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{cmp::Ordering, collections::HashMap};
use url::Url;

/// `maximumPhotoCards`: how many listings one read of eBay answers for.
pub const CARDS: usize = 25;
/// `maximumListingPhotos`
pub const PHOTOS: usize = 24;
/// `photoReadsPerDay`
pub const READS_PER_DAY: i32 = 20;

pub(crate) const QUERY: &str =
    "query ChaseSetsListingPhotos($input: SellerActiveListingSearchInput) {
  sellerListingSearch {
    activeListings(searchInput: $input) {
      __typename
      ... on SellerListings {
        listings {
          listingId
          listing {
            __typename
            ... on SingleSkuListing { sellerProduct { images { ebayImageUrl order } } }
            ... on VariationListing { sellerProduct { images { ebayImageUrl order } } }
          }
        }
      }
    }
  }
}";

/// A photo that was brought in: which picture on eBay it was, without its address, and what it is
/// here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Brought {
    pub source: String,
    pub position: usize,
    #[serde(rename = "photoId")]
    pub photo: String,
}

/// A photo that was not, and why. Its position is the one it has on eBay, from 1.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Missed {
    pub position: usize,
    pub reason: &'static str,
}

/// What eBay is asked for the photos of these listings.
pub fn asked(listings: &[&str]) -> String {
    let input = json!({
        "filters": { "listingIds": listings },
        "pagination": { "maxPageSize": CARDS, "pageIndex": 0 },
    });
    json!({ "query": QUERY, "variables": { "input": input } }).to_string()
}

/// The addresses of the photos of these listings, in the order buyers see them. A listing eBay
/// does not show is absent. None for an answer of an unknown shape.
pub fn photos(body: &Value, listings: &[&str]) -> Option<HashMap<String, Vec<Url>>> {
    let body = body.as_object()?;
    if body.contains_key("errors") {
        return None;
    }
    let search = body.get("data")?.as_object()?.get("sellerListingSearch")?;
    let answer = search.as_object()?.get("activeListings")?.as_object()?;
    if answer.get("__typename")? != "SellerListings" {
        return None;
    }
    let mut found = HashMap::new();
    for entry in several(answer, "listings")? {
        let entry = entry.as_object()?;
        let id = entry.get("listingId")?.as_str()?;
        if !listings.contains(&id) {
            return None;
        }
        let listing = entry.get("listing")?.as_object()?;
        let images = match listing.get("sellerProduct") {
            None | Some(Value::Null) => &[],
            Some(product) => several(product.as_object()?, "images")?,
        };
        let mut photos = Vec::new();
        for (index, image) in images.iter().take(2 * PHOTOS).enumerate() {
            let image = image.as_object()?;
            let order = image.get("order").and_then(Value::as_f64);
            let address = image.get("ebayImageUrl").and_then(Value::as_str);
            if let Some(address) = address.and_then(address_of) {
                photos.push((order.unwrap_or(index as f64), address));
            }
        }
        photos.sort_by(|(left, _), (right, _)| left.partial_cmp(right).unwrap_or(Ordering::Equal));
        let photos = photos.into_iter().take(PHOTOS).map(|(_, address)| address);
        found.insert(id.to_owned(), photos.collect());
    }
    Some(found)
}

/// eBay leaves a list out where it has nothing to say.
fn several<'a>(of: &'a Map<String, Value>, name: &str) -> Option<&'a [Value]> {
    match of.get(name) {
        None | Some(Value::Null) => Some(&[]),
        Some(list) => Some(list.as_array()?),
    }
}

/// `pictureAddress`: the address of a photo that eBay stores. One on any other server is never
/// asked for, whatever eBay's answer says.
pub fn address_of(text: &str) -> Option<Url> {
    if text.encode_utf16().count() > 2048 {
        return None;
    }
    let url = Url::parse(text).ok()?;
    let host = url.host_str()?;
    let labels = match host.strip_suffix("ebayimg.com")? {
        "" => "",
        labels => labels.strip_suffix('.')?,
    };
    let is_label = |label: &str| {
        !label.is_empty()
            && label
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    };
    let is_ebays = host == "ebayimg.com" || labels.split('.').all(is_label);
    let is_plain = url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().unwrap_or_default().is_empty()
        && url.fragment().unwrap_or_default().is_empty()
        && url.query_pairs().all(|(key, _)| key == "set_id");
    (is_ebays && is_plain).then_some(url)
}

/// `pictureSizes`: where to ask for a photo. Its largest size first, then the address eBay gave.
///
/// eBay names the size of a picture in its address and does not document the names. These are the
/// two forms that its pages use.
pub fn sizes(address: &Url) -> Vec<Url> {
    let path = address.path();
    let large = path.rsplit_once('/').and_then(|(folder, name)| {
        let (stem, kind) = name.split_once('.')?;
        let is_kind =
            matches!(kind.len(), 3 | 4) && kind.bytes().all(|of| of.is_ascii_alphabetic());
        let digits = |text: &str| {
            text.bytes()
                .all(|of| of.is_ascii_digit())
                .then_some(text.len())
        };
        let largest = if let Some(size) = stem.strip_prefix("s-l") {
            matches!(digits(size)?, 2..=4).then_some("s-l1600")
        } else {
            matches!(digits(stem.strip_prefix("$_")?)?, 1..=3).then_some("$_57")
        };
        let largest = largest.filter(|_| is_kind)?;
        Some(format!("{folder}/{largest}.{kind}"))
    });
    let Some(large) = large.filter(|large| large != path) else {
        return vec![address.clone()];
    };
    let mut largest = address.clone();
    largest.set_path(&large);
    vec![largest, address.clone()]
}

/// `pictureSource`: names a picture on eBay whatever size its address asks for.
pub fn source(address: &Url) -> String {
    sha256(sizes(address)[0].path())
}
