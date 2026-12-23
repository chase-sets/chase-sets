//! `evaluateListingEvidenceReadiness`: whether a listing's photos and its
//! seller satisfy the evidence a policy asks for.
use crate::Stop;
use crate::policy::{Requirements, Slot};
use chase_sets_projection_runner::{
    Fact,
    time::{self, Parsed},
};
use serde_json::Value;
use std::collections::HashSet;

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

fn retire(photos: &mut [Photo], id: &str) {
    for photo in photos.iter_mut().filter(|photo| photo.id == id) {
        photo.active = false;
    }
}

/// `slotFailureFor`, for whether there is one.
fn fits(photo: &Photo, slot: &Slot, now: i64) -> Result<bool, Stop> {
    let view = photo.view.as_deref().filter(|view| !view.is_empty());
    let least = |least: Option<u32>, size: f64| least.is_none_or(|least| size >= f64::from(least));
    if view.is_some_and(|view| view != slot.view_kind)
        || !least(slot.minimum_width_pixels, photo.width)
        || !least(slot.minimum_height_pixels, photo.height)
    {
        return Ok(false);
    }
    let Some(oldest) = slot.maximum_age_hours else {
        return Ok(true);
    };
    match time::parse(photo.captured.as_ref().unwrap_or(&photo.uploaded)) {
        Parsed::Ms(at) => Ok((now - at) as f64 / HOUR_MS <= f64::from(oldest)),
        Parsed::NaN => Ok(true),
        Parsed::Unknown => Err(Stop::Stall),
    }
}

/// `readiness.ready` at `now`, in milliseconds.
pub fn ready(
    requirements: &Requirements,
    photos: &[Photo],
    reviews: i64,
    badges: &[String],
    now: i64,
) -> Result<bool, Stop> {
    let active: Vec<&Photo> = photos.iter().filter(|photo| photo.active).collect();
    // One source image proves one slot.
    let mut used = HashSet::new();
    let mut covered = active.len() >= requirements.minimum_photo_count as usize;
    for slot in &requirements.required_slots {
        let mut matched = None;
        for photo in &active {
            if photo.slot.as_ref() == Some(&slot.slot_id)
                && fits(photo, slot, now)?
                && !used.contains(&photo.hash)
            {
                matched = Some(&photo.hash);
                break;
            }
        }
        match matched {
            Some(hash) => _ = used.insert(hash),
            None => covered = false,
        }
    }
    let trusted = requirements.seller_trust_requirements.iter().all(|trust| {
        reviews >= i64::from(trust.minimum_review_count)
            || trust
                .accepted_badge_keys
                .iter()
                .any(|key| badges.contains(key))
    });
    Ok(covered && trusted)
}
