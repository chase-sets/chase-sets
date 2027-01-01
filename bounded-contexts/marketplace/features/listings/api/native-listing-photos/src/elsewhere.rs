//! The photos another marketplace can show of what a seller lists here (`channel-photos.ts`).
use crate::photos::stored;
use chase_sets_marketplace_public_gallery::{Base, address, current};
use serde_json::{Map, Value};

/// A seller's newest active listings with photos. No channel is offered more of them.
pub const LISTED: &str = "SELECT listing_id,evidence FROM marketplace_listing_pages
     WHERE account_id=$1 AND status='active' AND jsonb_typeof(evidence)='array' AND evidence<>'[]'::jsonb
     ORDER BY listing_id DESC LIMIT $2";
/// `maximumListings`
pub const LISTINGS: i64 = 5_000;
/// Other marketplaces refuse smaller photos, and more than this many.
const SIDE: f64 = 500.0;
const PHOTOS: usize = 24;

/// Where a listing's photos are served from, each at its largest and in the seller's order. Empty
/// where none of them is of use elsewhere.
pub fn photos(base: &Base, listing: &str, evidence: &Value) -> Vec<String> {
    let served = |photo: &str, size: &Map<String, Value>| {
        let text = |name| size.get(name).and_then(Value::as_str);
        address(base, listing, photo, text("role")?, text("storageKey")?).map(Value::from)
    };
    // What is stored as a photo has the members this needs, or none is told of it.
    let shown = current(&stored(evidence), served).unwrap_or_default();
    let largest = shown.iter().filter_map(|photo| {
        let sizes = photo["assets"].as_array()?.iter();
        // The first of several as large, as a stable sort leaves it.
        let largest = sizes.fold(None, |best: Option<(f64, &Value)>, size| {
            let side = longest(size).filter(|side| *side >= SIDE);
            match (side, best) {
                (Some(side), None) => Some((side, size)),
                (Some(side), Some((most, _))) if side > most => Some((side, size)),
                _ => best,
            }
        });
        largest?.1["publicUrl"].as_str().map(str::to_owned)
    });
    largest.take(PHOTOS).collect()
}

/// None for a size that does not say how large it is. `null` is none at all.
fn longest(size: &Value) -> Option<f64> {
    let side = |name| match size.get(name)? {
        Value::Null => Some(0.0),
        side => side.as_f64(),
    };
    Some(side("width")?.max(side("height")?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const TS: &str = include_str!("../../../read-model/channel-photos.ts");

    fn size(photo: &str, role: &str, no: &str, sides: [Value; 2]) -> Value {
        let [width, height] = sides;
        let key = format!("marketplace/listings/lst_1/{photo}/{role}-{no}.webp");
        json!({ "role": role, "storageKey": key, "width": width, "height": height })
    }

    fn photo(id: &str, place: i32, sizes: Value) -> Value {
        json!({
            "photoId": id, "sortOrder": place, "status": "active",
            "assetSet": { "sourceHash": "0123456789abcdef", "variants": sizes },
        })
    }

    fn told(evidence: &Value) -> Vec<String> {
        let base = Base::of("https://photos.example", false).unwrap();
        let told = photos(&base, "lst_1", evidence);
        let start = "https://photos.example/marketplace/listings/lst_1/";
        let end = |url: &String| url.strip_prefix(start).unwrap().to_owned();
        told.iter().map(end).collect()
    }

    #[test]
    fn a_photo_is_told_at_its_largest() {
        let side = |side: i32| json!(side);
        let big = "catalog-detail";
        let evidence = json!([
            photo("pho_2", 2, json!([
                size("pho_2", "search-card", "a", [side(320), side(447)]),
                size("pho_2", big, "b", [side(358), side(500)]),
                size("pho_2", big, "c", [side(960), side(10)]),
                size("pho_2", big, "d", [side(10), side(960)]),
            ])),
            photo("pho_1", 1, json!([size("pho_1", big, "a", [side(500), side(1)])])),
            photo("pho_3", 3, json!([size("pho_3", big, "a", [side(499), side(499)])])),
            photo("pho_4", 4, json!([size("pho_4", big, "a", [Value::Null, side(900)])])),
            photo("pho_8", 8, json!([size("pho_8", big, "a", [json!("900"), side(900)])])),
            photo("pho_5", 5, json!([size("pho_6", big, "a", [side(900), side(900)])])),
            { "photoId": "pho_7" },
            null,
        ]);
        let expected = [
            "pho_1/catalog-detail-a",
            "pho_2/catalog-detail-c",
            "pho_4/catalog-detail-a",
        ];
        assert_eq!(told(&evidence), expected.map(|it| format!("{it}.webp")));
        let mut removed = evidence[1].clone();
        removed["status"] = "removed".into();
        assert!(told(&json!([removed])).is_empty());
        assert!(told(&json!({})).is_empty());
    }

    #[test]
    fn another_marketplace_takes_so_many() {
        let all = (0..30).map(|at| {
            let id = format!("pho_{at:02}");
            let sizes = json!([size(&id, "catalog-detail", "a", [json!(960), json!(960)])]);
            photo(&id, at, sizes)
        });
        let told = told(&all.collect());
        assert_eq!(told.len(), PHOTOS);
        assert_eq!(told[23], "pho_23/catalog-detail-a.webp");
    }

    #[test]
    fn the_rules_are_the_incumbents() {
        let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let limits = format!(
            "const minimumSide = {SIDE}; const maximumPhotos = {PHOTOS}; const maximumListings = {LISTINGS};"
        );
        let rules = [
            LISTED,
            &limits,
            "readStoredListingPhotos(evidence)",
            ".filter((asset) => longest(asset) >= minimumSide)",
            ".sort((left, right) => longest(right) - longest(left));",
            "photos.slice(0, maximumPhotos)",
            "Math.max(asset.width, asset.height)",
            "if (!base?.startsWith(\"https:\")) return new Map();",
        ];
        for rule in rules {
            assert_eq!(flat(TS).matches(&flat(rule)).count(), 1, "{rule}");
        }
    }
}
