//! The photos of a listing as a buyer of it may see them, from the snapshot an order keeps or from the
//! listing itself: `evidence-gallery.ts` and `listing-photo-urls.ts`.
//!
//! A snapshot also holds storage keys, hashes and file names. None of them is answered. A photo's URL
//! is made of its key and of where photos are served from now, never of what was recorded on upload.

#[cfg(test)]
mod incumbent_tests;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::cmp::Ordering;
use url::Url;

/// Where the environment says listing photos are served from.
pub const PHOTO_BASE: &str = "MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL";
pub const PHOTO_STORAGE: &str = "MARKETPLACE_LISTING_PHOTO_STORAGE_KIND";
/// Where Catalog's pictures are served from. Production keeps listing photos there as well, unless it
/// names a storage of their own.
pub const CATALOG_BASE: &str = "CATALOG_ASSET_PUBLIC_BASE_URL";
pub const ENVIRONMENT: &str = "DEPLOYMENT_ENVIRONMENT";
pub const PROFILE: &str = "CHASE_SETS_RUNTIME_PROFILE";

/// Where listing photos are served from, without a slash at the end.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Base(String);

impl Base {
    /// What the environment says, as the TypeScript API reads it. Photos kept in files, as they are
    /// outside production unless it says otherwise, are served from this machine only on a developer's.
    pub fn configured<'a>(setting: impl Fn(&str) -> Option<&'a str>) -> Option<Self> {
        let storage = setting(PHOTO_STORAGE);
        let environment = setting(ENVIRONMENT);
        let is_production =
            environment == Some("production") && setting(PROFILE) != Some("landing");
        if storage.is_none() && is_production {
            return Self::of(setting(CATALOG_BASE)?, false);
        }
        let in_files = storage.is_none_or(|kind| kind == "filesystem");
        let is_developer_s = matches!(environment, Some("dev" | "local"));
        Self::of(setting(PHOTO_BASE)?, in_files && is_developer_s)
    }

    /// Whether anybody can be sent there, and not only who is on this machine.
    pub fn is_public(&self) -> bool {
        self.0.starts_with("https:")
    }

    /// None for what buyers cannot be sent to: anything but a hosted name over https. This machine
    /// counts only where `allow_local` says so.
    pub fn of(given: &str, allow_local: bool) -> Option<Self> {
        let scheme = given.split_once("://")?.0.to_ascii_lowercase();
        let stray = |one: char| one.is_whitespace() || "\\?#@\u{feff}".contains(one);
        if !matches!(scheme.as_str(), "http" | "https") || given.contains(stray) {
            return None;
        }
        let url = Url::parse(given).ok()?;
        let host = url.host_str()?;
        let host = host.strip_suffix('.').unwrap_or(host);
        if host.is_empty() {
            return None;
        }
        let is_local = matches!(host, "localhost" | "127.0.0.1" | "[::1]");
        let is_address = |host: &str| host.bytes().all(|one| one == b'.' || one.is_ascii_digit());
        let is_hosted = url.scheme() == "https"
            && !is_local
            && !host.ends_with(".localhost")
            && !host.starts_with('[')
            && !is_address(host);
        (is_hosted || (allow_local && is_local))
            .then(|| Self(url.as_str().trim_end_matches('/').to_owned()))
    }
}

#[derive(Deserialize)]
struct Snapshot {
    evidence: Vec<Photo>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Photo {
    photo_id: String,
    #[serde(default, deserialize_with = "given")]
    slot_id: Option<Value>,
    #[serde(default, deserialize_with = "given")]
    view_kind: Option<Value>,
    sort_order: serde_json::Number,
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Asset {
    #[serde(default)]
    role: Value,
    #[serde(default)]
    storage_key: Value,
    #[serde(default, deserialize_with = "given")]
    width: Option<Value>,
    #[serde(default, deserialize_with = "given")]
    height: Option<Value>,
    #[serde(default, deserialize_with = "given")]
    density: Option<Value>,
}

/// Keeps a `null` apart from a value that is not there, which is not answered.
fn given<'de, D: serde::Deserializer<'de>>(from: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(from).map(Some)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Image {
    photo_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    slot_id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    view_kind: Option<Value>,
    /// A snapshot has none.
    alt_text: (),
    sort_order: serde_json::Number,
    assets: Vec<Shown>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Shown {
    role: String,
    public_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    width: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    height: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    density: Option<Value>,
}

/// A snapshot that does not have the shape its writer gives it.
#[derive(Debug, Eq, PartialEq)]
pub struct Malformed;

/// The gallery of the snapshot an order line of `listing` keeps. Without one, each picture counts as
/// one of the listing its key names. Empty without a snapshot and without a base. A photo none of
/// whose pictures may be shown is left out.
pub fn gallery(
    base: Option<&Base>,
    listing: Option<&str>,
    snapshot: Value,
) -> Result<Value, Malformed> {
    let Some(base) = base.filter(|_| !snapshot.is_null()) else {
        return Ok(Value::Array(Vec::new()));
    };
    let snapshot: Snapshot = serde_json::from_value(snapshot).map_err(|_| Malformed)?;
    let images = snapshot.evidence.into_iter();
    let images = images.map(|photo| image(base, listing, photo));
    let mut images: Vec<Image> = images.filter(|image| !image.assets.is_empty()).collect();
    images.sort_by(|left, right| {
        let place = |image: &Image| image.sort_order.as_f64();
        placed(
            (place(left), &left.photo_id),
            (place(right), &right.photo_id),
        )
    });
    serde_json::to_value(images).map_err(|_| Malformed)
}

/// The order of two photos, each by its place and then by its id.
fn placed(left: (Option<f64>, &str), right: (Option<f64>, &str)) -> Ordering {
    let by_place = left.0.partial_cmp(&right.0);
    by_place
        .unwrap_or(Ordering::Equal)
        .then_with(|| compare(left.1, right.1))
}

/// `toPublicListingGallery`: the gallery of a listing as it is now, from its photos as they are stored.
/// `address` says where a picture made of a photo is served from. One it has no address for is left
/// out, and the photo stays.
pub fn current(
    photos: &[Value],
    address: impl Fn(&str, &Map<String, Value>) -> Option<Value>,
) -> Result<Vec<Value>, Malformed> {
    let is_active = |photo: &&Value| photo["status"] == "active";
    let mut photos: Vec<&Value> = photos.iter().filter(is_active).collect();
    let id = |photo: &Value| photo["photoId"].as_str().unwrap_or_default().to_owned();
    photos.sort_by(|left, right| {
        let place = |photo: &Value| photo["sortOrder"].as_f64();
        placed((place(left), &id(left)), (place(right), &id(right)))
    });
    let images = photos.into_iter().map(|photo| {
        let named = ["photoId", "slotId", "viewKind", "altText", "sortOrder"];
        let mut image = picked(photo.as_object().ok_or(Malformed)?, &named);
        let variants = photo["assetSet"]["variants"].as_array().ok_or(Malformed)?;
        let mut assets = Vec::with_capacity(variants.len());
        for variant in variants {
            let variant = variant.as_object().ok_or(Malformed)?;
            let Some(address) = address(&id(photo), variant) else {
                continue;
            };
            let mut asset = picked(variant, &["role"]);
            asset.insert("publicUrl".into(), address);
            asset.append(&mut picked(variant, &["width", "height", "density"]));
            assets.push(Value::Object(asset));
        }
        image.insert("assets".into(), assets.into());
        Ok(Value::Object(image))
    });
    images.collect()
}

/// The members of these names that there are, in the order of the names.
fn picked(from: &Map<String, Value>, names: &[&str]) -> Map<String, Value> {
    let member = |name: &&str| Some(((*name).to_owned(), from.get(*name)?.clone()));
    names.iter().filter_map(member).collect()
}

/// `listingPhotoPublicUrl`: where a picture made of a photo of `listing` is served from. None for a
/// key that is not laid out as today's are.
pub fn address(base: &Base, listing: &str, photo: &str, role: &str, key: &str) -> Option<String> {
    url(base, Some(listing), photo, role, key)
}

fn image(base: &Base, listing: Option<&str>, photo: Photo) -> Image {
    // The picture as it was uploaded is not for buyers.
    let source = photo.assets.iter().position(|asset| asset.role == "source");
    let source = source.unwrap_or(0);
    let mut assets = photo.assets;
    if source < assets.len() {
        assets.remove(source);
    }
    let shown = assets.into_iter().filter_map(|asset| {
        let role = asset.role.as_str()?;
        let public_url = url(
            base,
            listing,
            &photo.photo_id,
            role,
            asset.storage_key.as_str()?,
        )?;
        Some(Shown {
            role: role.to_owned(),
            public_url,
            width: asset.width,
            height: asset.height,
            density: asset.density,
        })
    });
    Image {
        assets: shown.collect(),
        photo_id: photo.photo_id,
        slot_id: photo.slot_id,
        view_kind: photo.view_kind,
        alt_text: (),
        sort_order: photo.sort_order,
    }
}

/// None for a key that is not laid out as today's are. Older ones name the seller's account.
fn url(base: &Base, listing: Option<&str>, photo: &str, role: &str, key: &str) -> Option<String> {
    let is_id = |text: &str| {
        let is_known = |one: u8| one.is_ascii_alphanumeric() || matches!(one, b'_' | b'-');
        !text.is_empty() && text.bytes().all(is_known)
    };
    let file = key.strip_prefix("marketplace/listings/")?;
    let listing = listing.or_else(|| Some(file.split_once('/')?.0))?;
    let file = file.strip_prefix(listing)?.strip_prefix('/')?;
    let file = file.strip_prefix(photo)?.strip_prefix('/')?;
    let revision = file.strip_prefix(role)?.strip_prefix('-')?;
    let revision = revision.strip_suffix(".webp")?;
    let is_revision = !revision.is_empty()
        && revision
            .bytes()
            .all(|one| one.is_ascii_lowercase() || one.is_ascii_digit() || one == b'-');
    let is_shown = matches!(role, "thumbnail" | "search-card" | "catalog-detail");
    (is_id(listing) && is_id(photo) && is_shown && is_revision).then(|| format!("{}/{key}", base.0))
}

/// `localeCompare` of two ids of photos that are shown, which are letters, digits, `_` and `-`.
/// The case only counts between ids that are otherwise the same.
fn compare(left: &str, right: &str) -> Ordering {
    let plain = |text: &str| -> Vec<(u8, u8)> {
        let places = text.bytes().map(|one| match one {
            b'_' => (0, 0),
            b'-' => (1, 0),
            b'0'..=b'9' => (2, one),
            _ => (3, one.to_ascii_lowercase()),
        });
        places.collect()
    };
    let cased =
        |text: &str| -> Vec<bool> { text.bytes().map(|one| one.is_ascii_uppercase()).collect() };
    let by_letter = plain(left).cmp(&plain(right));
    by_letter.then_with(|| cased(left).cmp(&cased(right)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn base() -> Base {
        Base::of("https://photos.example.com", false).unwrap()
    }

    #[test]
    fn photos_are_served_from_a_hosted_name_over_https() {
        for (given, hosted, local) in [
            ("https://photos.example.com", true, true),
            ("HTTPS://Photos.Example.com/a//", true, true),
            ("https://photos.example.com.", true, true),
            ("http://photos.example.com", false, false),
            ("http://localhost:4000/photos/", false, true),
            ("https://localhost", false, true),
            ("http://127.0.0.1:9000", false, true),
            ("http://[::1]", false, true),
            ("https://a.localhost", false, false),
            ("https://10.1.2.3", false, false),
            ("https://0x7f000001", false, true),
            ("https://[2001:db8::1]", false, false),
            ("https://user@photos.example.com", false, false),
            ("https://photos.example.com?a", false, false),
            ("https://photos.example.com#a", false, false),
            ("https://photos.example.com\\a", false, false),
            (" https://photos.example.com", false, false),
            ("//photos.example.com", false, false),
            ("ftp://photos.example.com", false, false),
            ("https:photos.example.com", false, false),
            ("https://", false, false),
            ("https://.", false, false),
            ("", false, false),
        ] {
            let told = [false, true].map(|allow_local| Base::of(given, allow_local).is_some());
            assert_eq!(told, [hosted, local], "{given}");
        }
        for (given, base) in [
            (
                "HTTPS://Photos.Example.com/a//",
                "https://photos.example.com/a",
            ),
            (
                "https://photos.example.com:443/",
                "https://photos.example.com",
            ),
        ] {
            assert_eq!(Base::of(given, false), Some(Base(base.into())));
        }
    }

    fn asset(role: &str, key: &str) -> Value {
        json!({
            "role": role, "storageKey": key, "publicUrl": "https://old.example.com/a", "sha256": "ab",
            "width": 10, "height": 20, "density": null, "byteSize": 5,
        })
    }

    fn key(photo: &str, file: &str) -> String {
        format!("marketplace/listings/lst_1/{photo}/{file}")
    }

    fn photo(id: &str, place: Value, assets: Value) -> Value {
        json!({
            "photoId": id, "slotId": "front", "viewKind": null, "sortOrder": place, "assets": assets,
            "sourceHash": "cd", "capturedAt": null, "assetRevision": "1",
        })
    }

    fn shown(evidence: Value) -> Value {
        let snapshot = json!({ "evidence": evidence, "createdAt": "2026-01-01T00:00:00.000Z" });
        gallery(Some(&base()), Some("lst_1"), snapshot).unwrap()
    }

    #[test]
    fn a_photo_is_shown_without_what_only_the_seller_may_know() {
        let assets = json!([
            asset("source", &key("pho_1", "source-1.webp")),
            asset("thumbnail", &key("pho_1", "thumbnail-1-a.webp")),
        ]);
        assert_eq!(
            shown(json!([photo("pho_1", json!(0), assets)])).to_string(),
            json!([{
                "photoId": "pho_1", "slotId": "front", "viewKind": null, "altText": null, "sortOrder": 0,
                "assets": [{
                    "role": "thumbnail",
                    "publicUrl": "https://photos.example.com/marketplace/listings/lst_1/pho_1/thumbnail-1-a.webp",
                    "width": 10, "height": 20, "density": null,
                }],
            }])
            .to_string()
        );
    }

    #[test]
    fn only_a_key_of_this_listing_and_photo_becomes_a_url() {
        let first = asset("source", "");
        for (role, storage, is_shown) in [
            ("thumbnail", key("pho_1", "thumbnail-1.webp"), true),
            ("search-card", key("pho_1", "search-card-2x-1.webp"), true),
            (
                "catalog-detail",
                key("pho_1", "catalog-detail-1.webp"),
                true,
            ),
            ("source", key("pho_1", "source-1.webp"), false),
            ("thumbnail", key("pho_1", "search-card-1.webp"), false),
            ("thumbnail", key("pho_1", "thumbnail-.webp"), false),
            ("thumbnail", key("pho_1", "thumbnail-A.webp"), false),
            ("thumbnail", key("pho_1", "thumbnail-1.webp\n"), false),
            ("thumbnail", key("pho_1", "thumbnail-1.png"), false),
            ("thumbnail", key("pho_1", "a/thumbnail-1.webp"), false),
            ("thumbnail", key("pho_2", "thumbnail-1.webp"), false),
            (
                "thumbnail",
                "marketplace/listings/acc_1/lst_1/pho_1/thumbnail-1.webp".into(),
                false,
            ),
        ] {
            let assets = json!([first, asset(role, &storage)]);
            let told = shown(json!([photo("pho_1", json!(0), assets)]));
            assert_eq!(told != json!([]), is_shown, "{role} {storage}");
        }
        // Without a source, the first picture stands for it.
        let only = json!([asset("thumbnail", &key("pho_1", "thumbnail-1.webp"))]);
        assert_eq!(shown(json!([photo("pho_1", json!(0), only)])), json!([]));
        assert_eq!(
            shown(json!([photo("pho_1", json!(0), json!([]))])),
            json!([])
        );
        let bare =
            json!([first, { "role": "thumbnail", "storageKey": key("pho_1", "thumbnail-1.webp") }]);
        let told = shown(json!([{ "photoId": "pho_1", "sortOrder": 1, "assets": bare }]));
        assert_eq!(
            told[0].as_object().unwrap().keys().collect::<Vec<_>>(),
            ["photoId", "altText", "sortOrder", "assets"]
        );
        assert_eq!(told[0]["assets"][0].as_object().unwrap().len(), 2);
    }

    #[test]
    fn photos_come_in_their_order_and_then_by_id() {
        let of = |id: &str, place: Value| {
            let assets = json!([
                asset("source", ""),
                asset("thumbnail", &key(id, "thumbnail-1.webp"))
            ]);
            photo(id, place, assets)
        };
        let told = shown(json!([
            of("b", json!(1)),
            of("a", json!(1)),
            of("A", json!(1)),
            of("aB", json!(1)),
            of("ab", json!(1)),
            of("1", json!(1)),
            of("-", json!(1)),
            of("_", json!(1)),
            of("z", json!(0.5)),
        ]));
        let ids: Vec<&str> = told
            .as_array()
            .unwrap()
            .iter()
            .map(|image| image["photoId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["z", "_", "-", "1", "a", "A", "ab", "aB", "b"]);
    }

    #[test]
    fn a_listing_s_own_photos_are_told_by_their_place() {
        let stored = |id: &str, place: Value, status: &str| {
            json!({
                "photoId": id, "originalFilename": "mine.jpg", "altText": "A corner", "slotId": "front",
                "viewKind": null, "status": status, "sortOrder": place, "capturedAt": null,
                "assetSet": { "sourceHash": "cd", "source": asset("source", ""), "variants": [
                    asset("thumbnail", &key(id, "thumbnail-1.webp")),
                    { "role": "search-card", "storageKey": "elsewhere", "width": 1 },
                ] },
            })
        };
        let photos = [
            stored("pho_2", json!(1), "active"),
            stored("pho_3", json!(0), "removed"),
            stored("pho_1", json!(1), "active"),
            stored("pho_4", json!(0.5), "active"),
        ];
        let base = base();
        let rebuilt = |id: &str, variant: &Map<String, Value>| {
            let text = |name: &str| variant.get(name)?.as_str();
            address(&base, "lst_1", id, text("role")?, text("storageKey")?).map(Value::String)
        };
        let told = current(&photos, rebuilt).unwrap();
        let ids: Vec<_> = told.iter().map(|image| image["photoId"].clone()).collect();
        assert_eq!(ids, ["pho_4", "pho_1", "pho_2"]);
        assert_eq!(
            told[1].to_string(),
            json!({
                "photoId": "pho_1", "slotId": "front", "viewKind": null, "altText": "A corner", "sortOrder": 1,
                "assets": [{
                    "role": "thumbnail",
                    "publicUrl": "https://photos.example.com/marketplace/listings/lst_1/pho_1/thumbnail-1.webp",
                    "width": 10, "height": 20, "density": null,
                }],
            })
            .to_string()
        );
        let recorded = |_: &str, variant: &Map<String, Value>| variant.get("publicUrl").cloned();
        let told = current(&photos[..1], recorded).unwrap();
        assert_eq!(told[0]["assets"].as_array().unwrap().len(), 1);
        assert_eq!(
            told[0]["assets"][0]["publicUrl"],
            "https://old.example.com/a"
        );
        // Every picture without an address leaves the photo, which its reader may count.
        assert_eq!(
            current(&photos[..1], |_, _| None).unwrap()[0]["assets"],
            json!([])
        );
        assert_eq!(
            current(&[json!({ "status": "active" })], |_, _| None),
            Err(Malformed)
        );
        assert_eq!(current(&[json!("photo")], |_, _| None), Ok(vec![]));
    }

    #[test]
    fn a_line_without_its_listing_takes_the_one_a_key_names() {
        let assets = json!([
            asset("source", ""),
            asset("thumbnail", &key("pho_1", "thumbnail-1.webp")),
            asset(
                "thumbnail",
                "marketplace/listings/lst_2/pho_1/thumbnail-1.webp"
            ),
            asset(
                "thumbnail",
                "marketplace/listings/l.2/pho_1/thumbnail-1.webp"
            ),
            asset(
                "thumbnail",
                "marketplace/listings/acc_1/lst_1/pho_1/thumbnail-1.webp"
            ),
        ]);
        let snapshot = json!({ "evidence": [photo("pho_1", json!(0), assets)] });
        let told = gallery(Some(&base()), None, snapshot).unwrap();
        let urls = told[0]["assets"].as_array().unwrap().iter();
        let urls: Vec<_> = urls.map(|asset| asset["publicUrl"].clone()).collect();
        let first = "https://photos.example.com/marketplace/listings";
        assert_eq!(
            urls,
            [
                format!("{first}/lst_1/pho_1/thumbnail-1.webp"),
                format!("{first}/lst_2/pho_1/thumbnail-1.webp"),
            ]
        );
    }

    #[test]
    fn nothing_is_shown_without_a_base_or_a_snapshot() {
        assert_eq!(
            gallery(None, Some("lst_1"), json!({ "evidence": [] })),
            Ok(json!([]))
        );
        assert_eq!(
            gallery(Some(&base()), Some("lst_1"), Value::Null),
            Ok(json!([]))
        );
        assert_eq!(
            gallery(Some(&base()), Some("lst_1"), json!({})),
            Err(Malformed)
        );
    }

    #[test]
    fn photos_of_this_machine_are_a_developer_s() {
        let base = |storage: &'static str, environment: &'static str, base: &'static str| {
            Base::configured(|name| {
                let value = match name {
                    PHOTO_STORAGE => storage,
                    ENVIRONMENT => environment,
                    PHOTO_BASE => base,
                    PROFILE | CATALOG_BASE => "",
                    _ => panic!("{name}"),
                };
                Some(value).filter(|value| !value.is_empty())
            })
            .is_some()
        };
        let (local, hosted) = ("http://localhost:4000", "https://photos.example.com");
        assert!(base("filesystem", "dev", local));
        assert!(base("", "local", local));
        assert!(!base("filesystem", "", local));
        assert!(!base("filesystem", "production", local));
        assert!(!base("s3", "dev", local));
        assert!(base("s3", "production", hosted));
        assert!(!base("s3", "production", ""));
    }

    #[test]
    fn production_serves_photos_beside_catalog_s_pictures_unless_told_otherwise() {
        let base = |environment: &str, profile: &str, storage: &str| {
            let base = Base::configured(|name| {
                let value = match name {
                    PHOTO_BASE => "https://photos.example.com",
                    PHOTO_STORAGE => storage,
                    CATALOG_BASE => "https://assets.example.com",
                    ENVIRONMENT => environment,
                    PROFILE => profile,
                    _ => panic!("{name}"),
                };
                Some(value).filter(|value| !value.is_empty())
            });
            base.unwrap().0
        };
        for profile in ["", "public", "proof"] {
            assert_eq!(
                base("production", profile, ""),
                "https://assets.example.com"
            );
        }
        for (environment, profile, storage) in [
            ("production", "public", "s3"),
            ("production", "landing", ""),
            ("staging", "public", ""),
            ("preview", "public", ""),
        ] {
            assert_eq!(
                base(environment, profile, storage),
                "https://photos.example.com"
            );
        }
    }
}
