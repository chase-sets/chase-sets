//! A listing's photos as its seller sees them, over a stored row and over the listing's events.

use crate::Row;
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_marketplace_listing_photos::photos;
use chase_sets_marketplace_public_gallery::{Base, address};
use chase_sets_projection_runner::Fact;
use serde_json::Value;

/// `hydrateStoredListingPhoto`: a photo as it is stored, with what an older one was stored without.
pub fn hydrated(stored: &Value) -> Result<Value, Failed> {
    photos::hydrated(stored).map_err(|_| rows::unread())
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

/// `state.evidence`: every photo a listing was ever given, those it no longer shows included.
pub fn folded(history: &[Fact]) -> Result<Vec<Value>, Failed> {
    photos::folded(history).map_err(|_| Failed("a listing's photos could not be read".into()))
}

/// Where a picture made of a photo is served from now, by the key it is stored under.
fn address_of(base: &Base, listing: &str, photo: &str, variant: &Row) -> Option<Value> {
    let text = |name| variant.get(name).and_then(Value::as_str);
    address(base, listing, photo, text("role")?, text("storageKey")?).map(Value::from)
}

/// `withCurrentPhotoUrls`: every picture at the address a buyer gets it from. One without an address is
/// left out, and its photo stays.
pub fn delivered(base: &Base, listing: &str, photo: &mut Value) -> Result<(), Failed> {
    let id = photo["photoId"].as_str().unwrap_or_default().to_owned();
    let variants = photo.pointer_mut("/assetSet/variants");
    let variants = variants
        .and_then(Value::as_array_mut)
        .ok_or_else(rows::unread)?;
    variants.retain_mut(|variant| {
        let Some(variant) = variant.as_object_mut() else {
            return false;
        };
        let Some(address) = address_of(base, listing, &id, variant) else {
            return false;
        };
        variant.insert("publicUrl".into(), address);
        true
    });
    Ok(())
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::listing::tests::{created, facts};
    use chase_sets_marketplace_listing_photos::photos::MEMBERS;
    use chase_sets_projection_runner::js;
    use serde_json::json;

    pub fn photo(id: &str) -> Value {
        json!({
            "photoId": id,
            "slotId": "front",
            "sortOrder": 0,
            "uploadedAt": "2026-12-01T00:00:00.000Z",
            "assetSet": {
                "kind": "listing-photo",
                "sourceHash": " 0123456789abcdef0123 ",
                "source": { "role": "source", "width": 1200, "height": 1600 },
                "variants": [
                    { "role": "thumbnail", "storageKey": format!("marketplace/listings/lst_1/{id}/thumbnail-ab12.webp"), "publicUrl": "https://old.example/a", "width": 200 },
                    { "role": "search-card", "storageKey": "acc_1/lst_1/search-card-ab12.webp", "publicUrl": "https://old.example/b", "width": 400 },
                ],
            },
        })
    }

    fn names(photo: &Value) -> Vec<&str> {
        photo
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect()
    }

    #[test]
    fn an_older_photo_is_told_with_what_it_was_stored_without() {
        let told = hydrated(&photo("pho_1")).unwrap();
        assert_eq!(names(&told), MEMBERS);
        assert_eq!(told["status"], "active");
        assert_eq!(told["assetRevision"], "rev-0123456789abcdef");
        assert_eq!(told["altText"], Value::Null);
        let mut kept = photo("pho_1");
        kept["assetRevision"] = "rev-2".into();
        kept["status"] = "removed".into();
        let told = hydrated(&kept).unwrap();
        assert_eq!(
            (&told["assetRevision"], &told["status"]),
            (&json!("rev-2"), &json!("removed"))
        );
        for unread in [json!("photo"), Value::Null, json!({ "photoId": "pho_1" })] {
            assert!(hydrated(&unread).is_err());
        }
    }

    #[test]
    fn what_is_stored_as_no_photo_is_left_out() {
        let mut bare = photo("pho_2");
        bare["assetSet"].as_object_mut().unwrap().remove("variants");
        let list = json!([null, {}, "photo", { "photoId": "pho_3", "assetSet": null }, bare, photo("pho_1")]);
        let told = stored(&list);
        assert_eq!(told, [hydrated(&photo("pho_1")).unwrap()]);
        assert_eq!(stored(&json!({ "0": photo("pho_1") })), [json!(null); 0]);
        // One of a photo's own pictures costs only that picture, wherever photos are served from.
        let [mut some, mut none] = [photo("pho_1"), photo("pho_4")];
        let pictures = some["assetSet"]["variants"].as_array_mut().unwrap();
        pictures.splice(0..0, [json!(null), json!("picture"), json!(1), json!([])]);
        none["assetSet"]["variants"] = json!([null]);
        let mut empty = hydrated(&photo("pho_4")).unwrap();
        empty["assetSet"]["variants"] = json!([]);
        let told = stored(&json!([some, none]));
        assert_eq!(told, [hydrated(&photo("pho_1")).unwrap(), empty]);
        // An event no command writes is not passed over.
        let mut listed = created();
        listed["evidence"] = json!([null]);
        assert!(folded(&facts(&[("created", listed)])).is_err());
    }

    #[test]
    fn a_change_is_made_to_the_photo_it_names() {
        let mut listed = created();
        listed["evidence"] = json!([photo("pho_1"), photo("pho_2")]);
        let history = facts(&[
            ("created", listed),
            (
                "photo-classified",
                json!({ "photoId": "pho_1", "slotId": "back", "viewKind": "back", "altText": "Back", "capturedAt": null }),
            ),
            (
                "photo-replaced",
                json!({ "replacedPhotoId": "pho_2", "photo": photo("pho_3") }),
            ),
            (
                "photos-reordered",
                json!({ "orderedPhotoIds": ["pho_3", "pho_1"] }),
            ),
            ("published", json!({})),
            ("photo-removed", json!({ "photoId": "pho_1" })),
        ]);
        let told = folded(&history).unwrap();
        let said = told.iter().map(|photo| {
            assert_eq!(names(photo), MEMBERS);
            let named = ["photoId", "slotId", "status", "sortOrder"];
            named.map(|name| js::stringify(&photo[name])).join(" ")
        });
        assert_eq!(
            said.collect::<Vec<_>>(),
            [
                r#""pho_1" "back" "removed" 1"#,
                r#""pho_2" "front" "replaced" 0"#,
                r#""pho_3" "front" "active" 0"#,
            ]
        );
    }

    #[test]
    fn a_picture_is_told_at_the_address_of_its_key() {
        let base = Base::of("https://photos.example/", false).unwrap();
        let mut told = hydrated(&photo("pho_1")).unwrap();
        delivered(&base, "lst_1", &mut told).unwrap();
        let variants = told["assetSet"]["variants"].as_array().unwrap();
        let [variant] = variants.as_slice() else {
            panic!("one picture has an address");
        };
        assert_eq!(names(variant), ["role", "storageKey", "publicUrl", "width"]);
        assert_eq!(
            variant["publicUrl"],
            "https://photos.example/marketplace/listings/lst_1/pho_1/thumbnail-ab12.webp"
        );
        assert!(delivered(&base, "lst_1", &mut json!({ "photoId": "pho_1" })).is_err());
    }
}
