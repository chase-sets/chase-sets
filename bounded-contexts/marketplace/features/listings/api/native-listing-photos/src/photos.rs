//! A listing's photos as its events tell them, and one that is new (`domain/domain.ts` and
//! `listing-photo-normalization.ts`).
use crate::stalled;
use chase_sets_marketplace_inventory_supply_runner::Stop;
use chase_sets_marketplace_listing_runner::{
    Plan, marketplace,
    photos::{Edit, edit},
};
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Map, Value, json};
use std::cmp::Ordering;

/// Every member of a photo, in the order it is told.
pub const MEMBERS: [&str; 12] = [
    "photoId",
    "originalFilename",
    "altText",
    "slotId",
    "viewKind",
    "status",
    "sortOrder",
    "capturedAt",
    "uploadedAt",
    "assetRevision",
    "replacesPhotoId",
    "assetSet",
];
pub(crate) const ACTIVE: &str = "active";
const WEBP: &str = "image/webp";
/// `DISPLAY_NORMALIZATION_VERSION`: how the kept copy was made.
pub(crate) const VERSION: &str = "trim-alpha-v3";
/// `LISTING_PHOTO_VARIANT_SPECS`: the role, width and density of each size, in the order the
/// maker makes them.
pub const SIZES: [(&str, u32, u32); 6] = [
    ("thumbnail", 96, 1),
    ("thumbnail", 192, 2),
    ("search-card", 160, 1),
    ("search-card", 320, 2),
    ("catalog-detail", 480, 1),
    ("catalog-detail", 960, 2),
];

/// `hydrateStoredListingPhoto`: a photo as it is stored, with what an older one was stored
/// without.
pub fn hydrated(stored: &Value) -> Result<Value, Stop> {
    let stored = stalled(stored.as_object())?;
    let given = |name: &str| stored.get(name).filter(|value| !value.is_null()).cloned();
    let mut photo = Map::new();
    for name in MEMBERS {
        let value = match name {
            "photoId" | "sortOrder" | "uploadedAt" | "assetSet" => match stored.get(name) {
                Some(value) => value.clone(),
                None => continue,
            },
            "status" => given(name).unwrap_or_else(|| ACTIVE.into()),
            "assetRevision" => match given(name) {
                Some(revision) => revision,
                None => {
                    let set = stored.get("assetSet");
                    let hash = set.and_then(|set| set["sourceHash"].as_str());
                    revision(stalled(hash)?).into()
                }
            },
            name => given(name).unwrap_or(Value::Null),
        };
        photo.insert(name.into(), value);
    }
    Ok(Value::Object(photo))
}

/// `readStoredListingPhotos`: the photos of a stored row, or none where there is no list. What is no
/// photo, or has no pictures of its own, is left out, and so is a picture that is no object.
pub fn stored(list: &Value) -> Vec<Value> {
    let list = list.as_array().into_iter().flatten();
    let list = list.filter(|entry| {
        entry["photoId"].is_string()
            && entry["assetSet"]["sourceHash"].is_string()
            && entry["assetSet"]["variants"].is_array()
    });
    let mut photos: Vec<_> = list.filter_map(|photo| hydrated(photo).ok()).collect();
    for photo in &mut photos {
        if let Some(pictures) = photo["assetSet"]["variants"].as_array_mut() {
            pictures.retain(Value::is_object);
        }
    }
    photos
}

/// `listingPhotoAssetRevision`
fn revision(hash: &str) -> String {
    let hash: String = js::trim(hash).chars().take(16).collect();
    format!("rev-{hash}")
}

/// `state.evidence`: every photo a listing was ever given, those it no longer shows included.
pub fn folded(history: &[Fact]) -> Result<Vec<Value>, Stop> {
    let mut photos = Vec::new();
    for fact in history {
        let kind = fact.kind.strip_prefix("marketplace.listing.");
        match stalled(kind)? {
            // An addition records the whole merged list.
            "created" | "photos-added" => {
                let given = fact.payload["evidence"].as_array().into_iter().flatten();
                photos = given.map(hydrated).collect::<Result<_, _>>()?;
            }
            "photo-classified" | "photo-replaced" | "photo-removed" | "photos-reordered" => {
                let Ok(Some(Plan::Photos { edit: change, .. })) = marketplace(fact) else {
                    return Err(Stop::Stall);
                };
                let change = match change {
                    Edit::Replace { photo, with } => Edit::Replace {
                        photo,
                        with: hydrated(&with)?,
                    },
                    change => change,
                };
                let edited = edit(&Value::Array(photos), &change).map_err(|_| Stop::Stall)?;
                photos = serde_json::from_str(&edited).map_err(|_| Stop::Stall)?;
            }
            _ => {}
        }
    }
    photos.iter().map(ordered).collect()
}

/// An edit moves the members it leaves out of their order.
fn ordered(photo: &Value) -> Result<Value, Stop> {
    let photo = stalled(photo.as_object())?;
    let members = MEMBERS.iter();
    let members = members.filter_map(|name| Some(((*name).to_owned(), photo.get(*name)?.clone())));
    Ok(Value::Object(members.collect()))
}

/// `activeListingPhotos`
pub fn active(photos: &[Value]) -> impl Iterator<Item = &Value> {
    photos.iter().filter(|photo| photo["status"] == ACTIVE)
}

/// `totalActiveEvidenceStoredBytes`
pub fn stored_bytes(photos: &[Value]) -> Result<i64, Stop> {
    let mut bytes = 0;
    for photo in active(photos) {
        let set = &photo["assetSet"];
        let sizes = stalled(set["variants"].as_array())?;
        for size in sizes.iter().chain([&set["source"]]) {
            bytes += stalled(size["byteSize"].as_i64())?;
        }
    }
    Ok(bytes)
}

/// `mergeListingPhotos`: these and one more. An id is always one that `createId` made, so the
/// order of its bytes is the one a reader's language has.
pub fn merged(photos: &[Value], photo: Value) -> Vec<Value> {
    let mut merged: Vec<Value> = photos.to_vec();
    match merged
        .iter_mut()
        .find(|held| held["photoId"] == photo["photoId"])
    {
        Some(held) => *held = photo,
        None => merged.push(photo),
    }
    merged.sort_by(placed);
    merged
}

/// Which of two photos comes first: by its place, and then by its id.
pub(crate) fn placed(left: &Value, right: &Value) -> Ordering {
    let place = |photo: &Value| photo["sortOrder"].as_f64().unwrap_or_default();
    let places = place(left).total_cmp(&place(right));
    places.then_with(|| left["photoId"].as_str().cmp(&right["photoId"].as_str()))
}

/// One picture that was made of a photo.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Size {
    pub width: u32,
    pub height: u32,
    pub bytes: usize,
}

/// A photo before it is stored: what is known of it, and where.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Made {
    /// The hash of the photo as it came.
    pub source_hash: String,
    /// The hash of the copy that is kept.
    pub kept_hash: String,
    pub kept: Size,
    pub sizes: [Size; SIZES.len()],
}

impl Made {
    /// Everything that is kept of it.
    pub fn bytes(&self) -> i64 {
        let sizes = self.sizes.iter().chain([&self.kept]);
        sizes.map(|size| size.bytes as i64).sum()
    }

    /// The keys of the copy that is kept and of each of its sizes. They are part of public
    /// addresses, so they name no account.
    pub fn keys(&self, listing: &str, photo: &str) -> Vec<String> {
        let begin = |hash: &str| hash.chars().take(12).collect::<String>();
        let end = format!(
            "{}-{VERSION}-{}.webp",
            begin(&self.source_hash),
            begin(&self.kept_hash)
        );
        let folder = format!("marketplace/listings/{listing}/{photo}");
        let sizes = SIZES
            .iter()
            .map(|(role, width, density)| format!("{folder}/{role}-{width}w-{density}x-{end}"));
        std::iter::once(format!("{folder}/source-{end}"))
            .chain(sizes)
            .collect()
    }

    /// The photo as a listing records it, once each picture is stored under its key and read
    /// at its address. It says of no photo which side it shows.
    pub fn recorded(&self, photo: &str, stored: &[(String, String)], at: &str) -> Value {
        let picture = |role: &str, density: Option<u32>, size: &Size, place: &(String, String)| {
            json!({
                "role": role,
                "width": size.width,
                "height": size.height,
                "density": density,
                "mediaType": WEBP,
                "storageKey": place.0,
                "publicUrl": place.1,
                "byteSize": size.bytes,
                "generatedAt": at,
            })
        };
        let mut pictures = SIZES.iter().zip(&self.sizes).zip(stored.iter().skip(1));
        let variants: Vec<_> = pictures
            .by_ref()
            .map(|(((role, _, density), size), place)| picture(role, Some(*density), size, place))
            .collect();
        let source = stored
            .first()
            .map(|place| picture("source", None, &self.kept, place));
        json!({
            "photoId": photo,
            "originalFilename": null,
            "altText": null,
            "slotId": null,
            "viewKind": null,
            "status": ACTIVE,
            "sortOrder": 0,
            "capturedAt": null,
            "uploadedAt": at,
            "assetRevision": revision(&self.source_hash),
            "replacesPhotoId": null,
            "assetSet": {
                "kind": "listing-photo",
                "sourceHash": self.source_hash,
                "source": source,
                "variants": variants,
            },
        })
    }
}
