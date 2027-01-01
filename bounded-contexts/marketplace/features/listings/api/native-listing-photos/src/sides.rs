//! What another part of Chase Sets shows a seller of the photos of their drafts, and their word on
//! which photo is the front of the card and which the back (`readDrafts` and `confirmDraftPhotos` of
//! `api/draft-photos.ts`).
use crate::{draft::Draft, limits::Limits, photos, stalled};
use chase_sets_marketplace_inventory_supply_runner::Stop;
use chase_sets_marketplace_public_gallery::{Base, address};
use serde_json::{Value, json};

/// `sides`
const SIDES: [&str; 2] = ["front", "back"];
/// The size a photo is shown in.
const ROLE: &str = "catalog-detail";

/// What a seller's word on the two sides comes to.
#[derive(Debug, Clone, PartialEq)]
pub enum Word {
    /// It stands once these are recorded, all of them together. None are where it stood before.
    Confirmed(Vec<(&'static str, Value)>),
    /// The listing is no draft any more.
    Closed,
    /// The draft does not have both photos.
    Changed,
}

/// The photos it shows, in the order buyers will see them.
fn shown(draft: &Draft) -> Vec<&Value> {
    let mut shown: Vec<_> = photos::active(&draft.photos).collect();
    shown.sort_by(|left, right| photos::placed(left, right));
    shown
}

/// `DraftPhotosView`. A photo that buyers could not be shown has no address.
pub fn told(
    base: Option<&Base>,
    listing: &str,
    draft: &Draft,
    limits: &Limits,
) -> Result<Value, Stop> {
    let shown = shown(draft);
    let has = |side: &&str| shown.iter().any(|photo| photo["slotId"] == **side);
    let confirmed = SIDES.iter().all(has);
    let photos = shown.iter().map(|photo| {
        let id = stalled(photo["photoId"].as_str())?;
        let sizes = stalled(photo["assetSet"]["variants"].as_array())?;
        let mut sizes: Vec<_> = sizes.iter().filter(|size| size["role"] == ROLE).collect();
        let width = |size: &Value| size["width"].as_f64().unwrap_or_default();
        sizes.sort_by(|left, right| width(left).total_cmp(&width(right)));
        let address = |size: Option<&&Value>| {
            let key = size?["storageKey"].as_str()?;
            address(base?, listing, id, ROLE, key)
        };
        Ok(json!({
            "photoId": id,
            "side": photo["slotId"],
            "url": address(sizes.first()),
            "largeUrl": address(sizes.last()),
        }))
    });
    Ok(json!({
        "open": draft.open,
        "room": draft.room(limits),
        "confirmed": confirmed,
        "photos": photos.collect::<Result<Vec<_>, Stop>>()?,
    }))
}

/// Names the two sides, takes that name from every other photo, and puts the two first.
pub fn confirm(draft: &Draft, front: &str, back: &str) -> Word {
    if !draft.open {
        return Word::Closed;
    }
    let chosen = [front, back];
    let photos = shown(draft);
    let has = |id: &&str| photos.iter().any(|photo| photo["photoId"] == **id);
    if front == back || !chosen.iter().all(has) {
        return Word::Changed;
    }
    let mut events = Vec::new();
    let (mut others, mut before) = (Vec::new(), Vec::new());
    for photo in &photos {
        let id = &photo["photoId"];
        before.push(id);
        let side = chosen.iter().position(|chosen| *id == **chosen);
        let side = side.map(|at| SIDES[at]);
        let mut said = [&photo["slotId"], &photo["viewKind"]].into_iter();
        let stands = match side {
            Some(side) => said.all(|said| *said == side),
            None => {
                others.push(id);
                !said.any(|said| SIDES.iter().any(|side| *said == **side))
            }
        };
        if !stands {
            let payload = json!({
                "photoId": id,
                "slotId": side,
                "viewKind": side,
                "altText": photo["altText"],
                "capturedAt": photo["capturedAt"],
            });
            events.push(("marketplace.listing.photo-classified", payload));
        }
    }
    let first = chosen.map(Value::from);
    let order: Vec<_> = first.iter().chain(others).collect();
    if order != before {
        let payload = json!({ "orderedPhotoIds": order });
        events.push(("marketplace.listing.photos-reordered", payload));
    }
    Word::Confirmed(events)
}
