//! `evaluateListingEvidenceReadiness`: whether a listing's photos and its
//! seller satisfy the evidence a policy asks for.
use crate::Stop;
use crate::policy::{Requirements, Slot};
use chase_sets_projection_runner::{
    Fact,
    time::{self, Parsed},
};
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeSet, HashSet};

const HOUR_MS: f64 = 3_600_000.0;

/// One stored piece of Listing Evidence, as far as coverage reads it.
#[derive(Clone, Debug, PartialEq)]
pub struct Photo {
    id: String,
    slot: Option<String>,
    view: Option<String>,
    active: bool,
    captured: Option<String>,
    uploaded: String,
    hash: String,
    width: f64,
    height: f64,
}

/// `hydrateStoredListingPhoto`. `None` for a photo no command writes.
fn photo(stored: &Value) -> Option<Photo> {
    let text = |key: &str| Some(stored.get(key)?.as_str()?.to_owned());
    let optional = |key: &str| match stored.get(key) {
        None | Some(Value::Null) => Some(None),
        Some(_) => text(key).map(Some),
    };
    let set = &stored["assetSet"];
    Some(Photo {
        id: text("photoId")?,
        slot: optional("slotId")?,
        view: optional("viewKind")?,
        active: optional("status")?.is_none_or(|status| status == "active"),
        captured: optional("capturedAt")?,
        uploaded: text("uploadedAt")?,
        hash: set["sourceHash"].as_str()?.to_owned(),
        width: set["source"]["width"].as_f64()?,
        height: set["source"]["height"].as_f64()?,
    })
}

/// `state.evidence` over a listing's stream, in its stored order. The caller
/// has folded the listing, so each payload is an object.
pub fn photos(history: &[Fact]) -> Result<Vec<Photo>, Stop> {
    let all = |data: &Value| match data.get("evidence") {
        None | Some(Value::Null) => Some(Vec::new()),
        Some(photos) => photos.as_array()?.iter().map(photo).collect(),
    };
    let mut photos: Vec<Photo> = Vec::new();
    for event in history {
        let data = &event.payload;
        let named = |key: &str| data[key].as_str().ok_or(Stop::Stall);
        match event.kind.as_str() {
            // An addition records the whole merged list.
            "marketplace.listing.created" | "marketplace.listing.photos-added" => {
                photos = all(data).ok_or(Stop::Stall)?;
            }
            "marketplace.listing.photo-classified" => {
                let id = named("photoId")?;
                let text = |key: &str| match &data[key] {
                    Value::Null => Ok(None),
                    Value::String(text) => Ok(Some(text.clone())),
                    _ => Err(Stop::Stall),
                };
                for photo in photos.iter_mut().filter(|photo| photo.id == id) {
                    photo.slot = text("slotId")?;
                    photo.view = text("viewKind")?;
                    photo.captured = text("capturedAt")?;
                }
            }
            "marketplace.listing.photo-replaced" => {
                let id = named("replacedPhotoId")?;
                retire(&mut photos, id);
                photos.push(photo(&data["photo"]).ok_or(Stop::Stall)?);
            }
            "marketplace.listing.photo-removed" => retire(&mut photos, named("photoId")?),
            // A new order moves no entry: coverage reads the list as stored.
            _ => {}
        }
    }
    Ok(photos)
}

/// `activeListingPhotos` of the photos another context keeps of a listing: only one that says so is active.
pub fn kept(photos: &[Value]) -> Option<Vec<Photo>> {
    let active = photos.iter().filter(|photo| photo["status"] == "active");
    active.map(photo).collect()
}

fn retire(photos: &mut [Photo], id: &str) {
    for photo in photos.iter_mut().filter(|photo| photo.id == id) {
        photo.active = false;
    }
}

/// `EvidenceCoverageCode`: why evidence is missing, in the order the incumbent
/// sorts the codes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Unmet {
    DuplicateSource,
    MinPhotoCountUnmet,
    SlotDimensionsTooSmall,
    SlotExpired,
    SlotMissing,
    SlotViewMismatch,
}

/// One required slot: the photo that fills it, or why none does.
#[derive(Clone, Debug, PartialEq)]
pub struct Filled<'a> {
    pub slot: &'a Slot,
    pub photo: Result<&'a str, Unmet>,
}

/// `EvidenceCoverageResult`. The evidence is complete where nothing is unmet.
#[derive(Clone, Debug, PartialEq)]
pub struct Coverage<'a> {
    pub slots: Vec<Filled<'a>>,
    pub unmet: BTreeSet<Unmet>,
    pub active: usize,
}

/// `slotFailureFor`. Without `now` no photo is too old.
fn failure(photo: &Photo, slot: &Slot, now: Option<i64>) -> Result<Option<Unmet>, Stop> {
    let view = photo.view.as_deref().filter(|view| !view.is_empty());
    if view.is_some_and(|view| view != slot.view_kind) {
        return Ok(Some(Unmet::SlotViewMismatch));
    }
    let least = |least: Option<u32>, size: f64| least.is_none_or(|least| size >= f64::from(least));
    if !least(slot.minimum_width_pixels, photo.width)
        || !least(slot.minimum_height_pixels, photo.height)
    {
        return Ok(Some(Unmet::SlotDimensionsTooSmall));
    }
    let (Some(oldest), Some(now)) = (slot.maximum_age_hours, now) else {
        return Ok(None);
    };
    match time::parse(photo.captured.as_ref().unwrap_or(&photo.uploaded)) {
        Parsed::Ms(at) if (now - at) as f64 / HOUR_MS > f64::from(oldest) => {
            Ok(Some(Unmet::SlotExpired))
        }
        Parsed::Ms(_) | Parsed::NaN => Ok(None),
        Parsed::Unknown => Err(Stop::Stall),
    }
}

/// `evaluateEvidenceCoverage` at `now`, in milliseconds.
pub fn coverage<'a>(
    requirements: &'a Requirements,
    photos: &'a [Photo],
    now: Option<i64>,
) -> Result<Coverage<'a>, Stop> {
    let active: Vec<&Photo> = photos.iter().filter(|photo| photo.active).collect();
    // One source image proves one slot.
    let mut used = HashSet::new();
    let mut unmet = BTreeSet::new();
    let mut slots = Vec::with_capacity(requirements.required_slots.len());
    for slot in &requirements.required_slots {
        let mut filled = Err(None);
        for photo in &active {
            if photo.slot.as_ref() != Some(&slot.slot_id) {
                continue;
            }
            let failure = match failure(photo, slot, now)? {
                None if used.insert(&photo.hash) => {
                    filled = Ok(photo.id.as_str());
                    break;
                }
                None => Unmet::DuplicateSource,
                Some(failure) => failure,
            };
            // The first photo that fails says why.
            filled = filled.map_err(|first: Option<Unmet>| first.or(Some(failure)));
        }
        let photo = filled.map_err(|failure| failure.unwrap_or(Unmet::SlotMissing));
        unmet.extend(photo.err());
        slots.push(Filled { slot, photo });
    }
    if active.len() < requirements.minimum_photo_count as usize {
        unmet.insert(Unmet::MinPhotoCountUnmet);
    }
    Ok(Coverage {
        slots,
        unmet,
        active: active.len(),
    })
}

/// `sellerTrustRequirementIsMet` for every requirement.
pub fn trusted(requirements: &Requirements, reviews: i64, badges: &[String]) -> bool {
    requirements.seller_trust_requirements.iter().all(|trust| {
        reviews >= i64::from(trust.minimum_review_count)
            || trust
                .accepted_badge_keys
                .iter()
                .any(|key| badges.contains(key))
    })
}

/// `readiness.ready` at `now`, in milliseconds.
pub fn ready(
    requirements: &Requirements,
    photos: &[Photo],
    reviews: i64,
    badges: &[String],
    now: i64,
) -> Result<bool, Stop> {
    let covered = coverage(requirements, photos, Some(now))?.unmet.is_empty();
    Ok(covered && trusted(requirements, reviews, badges))
}
