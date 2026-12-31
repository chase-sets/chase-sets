//! Addresses and answers, as `listing-photos.test.ts` has them.
use super::{PHOTOS_TS, PICTURES_TS, flat};
use crate::listed::*;
use serde_json::{Value, json};
use url::Url;

const PHOTO: &str = "https://i.ebayimg.com/images/g/abcAAOSw/s-l500.jpg";

fn listing(id: &str, images: Value) -> Value {
    json!({
        "listingId": id,
        "listing": { "__typename": "SingleSkuListing", "sellerProduct": { "images": images } },
    })
}

fn answer(listings: Value) -> Value {
    let listings = json!({ "__typename": "SellerListings", "listings": listings });
    json!({ "data": { "sellerListingSearch": { "activeListings": listings } } })
}

fn texts(addresses: &[Url]) -> Vec<&str> {
    addresses.iter().map(Url::as_str).collect()
}

#[test]
fn a_photo_is_on_ebays_own_servers_and_its_address_has_nothing_else_in_it() {
    for text in [
        PHOTO,
        "https://i.ebayimg.com/00/s/MTYwMFgx/z/abc/$_1.JPG?set_id=880000500F",
        "https://ebayimg.com/a.jpg",
        "https://a-1.i.ebayimg.com/a.jpg",
    ] {
        assert_eq!(address_of(text).unwrap().as_str(), text);
    }
    for text in [
        "",
        "not an address",
        "http://i.ebayimg.com/images/g/abc/s-l500.jpg",
        "https://i.ebayimg.com.example.com/a.jpg",
        "https://notebayimg.com/a.jpg",
        "https://.ebayimg.com/a.jpg",
        "https://a_b.ebayimg.com/a.jpg",
        "https://example.com/i.ebayimg.com/a.jpg",
        "https://169.254.169.254/latest",
        "https://user:secret@i.ebayimg.com/a.jpg",
        "https://i.ebayimg.com:8443/a.jpg",
        "https://i.ebayimg.com/a.jpg#part",
        "https://i.ebayimg.com/a.jpg?next=https://example.com",
        "https://i.ebayimg.com/a.jpg?set_id=1&next=2",
    ] {
        assert_eq!(address_of(text), None, "{text}");
    }
    let long = |more: usize| format!("https://i.ebayimg.com/{}", "a".repeat(more));
    let front = long(0).len();
    assert!(address_of(&long(2048 - front)).is_some());
    assert_eq!(address_of(&long(2049 - front)), None);
}

#[test]
fn the_largest_size_is_asked_for_first() {
    let asked = |text: &str| {
        let sizes = sizes(&address_of(text).unwrap());
        sizes.iter().map(Url::to_string).collect::<Vec<_>>()
    };
    let large = PHOTO.replace("s-l500", "s-l1600");
    assert_eq!(asked(PHOTO), [large.as_str(), PHOTO]);
    assert_eq!(asked(&large), [large.as_str()]);
    let old = "https://i.ebayimg.com/00/z/abc/$_1.JPG?set_id=88";
    assert_eq!(asked(old), [&old.replace("$_1", "$_57"), old]);
    for other in [
        "other/form.jpg",
        "g/a/s-l5.jpg",
        "g/a/s-l50000.jpg",
        "g/a/$_1000.jpg",
        "g/a/$_.jpg",
        "g/a/s-l500.jpg.gz",
        "g/a/s-l500.j2g",
        "g/a/s-l500.jpegs",
        "g/a/s-l500",
        "g/a/xs-l500.jpg",
    ] {
        let address = format!("https://i.ebayimg.com/{other}");
        assert_eq!(asked(&address), [address.as_str()]);
    }
}

#[test]
fn a_picture_has_one_name_in_every_size() {
    let name = |text: &str| source(&address_of(text).unwrap());
    assert_eq!(name(PHOTO), name(&PHOTO.replace("s-l500", "s-l1600")));
    assert_ne!(name(PHOTO), name(&PHOTO.replace("abcAAOSw", "other")));
    // Of its largest size's path, as the incumbent names those that it kept.
    let path = "/images/g/abcAAOSw/s-l1600.jpg";
    assert_eq!(name(PHOTO), super::sha256(path));
}

#[test]
fn ebay_is_asked_what_the_incumbent_asks() {
    let (_, fields) = PICTURES_TS.split_once("const photoFields = \"").unwrap();
    let (fields, _) = fields.split_once('"').unwrap();
    let (_, query) = PICTURES_TS
        .split_once("export const listingPhotosQuery = `")
        .unwrap();
    let (query, _) = query.split_once("`;").unwrap();
    let query = query.replace("\r\n", "\n");
    assert_eq!(query.replace("${photoFields}", fields), QUERY);
    let asked: Value = serde_json::from_str(&asked(&["1", "2"])).unwrap();
    let expected = json!({
        "query": QUERY,
        "variables": { "input": {
            "filters": { "listingIds": ["1", "2"] },
            "pagination": { "maxPageSize": 25, "pageIndex": 0 },
        } },
    });
    assert_eq!(asked, expected);
    let rules = flat(PHOTOS_TS);
    for rule in [
        format!("export const maximumPhotoCards = {CARDS};"),
        format!("export const maximumListingPhotos = {PHOTOS};"),
        format!("export const photoReadsPerDay = {READS_PER_DAY};"),
    ] {
        assert!(rules.contains(&rule), "{rule}");
    }
}

#[test]
fn photos_come_in_the_order_buyers_see() {
    let (first, second) = (
        PHOTO.replace("abc", "first"),
        PHOTO.replace("abc", "second"),
    );
    let body = answer(json!([
        listing(
            "1",
            json!([
                { "ebayImageUrl": second, "order": 2 },
                { "ebayImageUrl": first, "order": 1 },
                { "ebayImageUrl": null, "order": 3 },
                { "ebayImageUrl": "https://seller.example.com/own.jpg", "order": 4 },
            ])
        ),
        listing("2", Value::Null),
        { "listingId": "4", "listing": { "__typename": "OtherListing" } },
    ]));
    let found = photos(&body, &["1", "2", "3", "4"]).unwrap();
    assert_eq!(texts(&found["1"]), [first, second]);
    assert!(found["2"].is_empty() && found["4"].is_empty());
    assert!(!found.contains_key("3"));
    assert_eq!(photos(&answer(Value::Null), &["1"]).unwrap().len(), 0);
}

/// One without a place has that of its line. Those in the same place stay as they came.
#[test]
fn a_photo_without_a_place_has_that_of_its_line() {
    let named = |name: &str| PHOTO.replace("abc", name);
    let images = json!([
        { "ebayImageUrl": named("a"), "order": 1 },
        { "ebayImageUrl": named("b") },
        { "ebayImageUrl": named("c"), "order": "0" },
        { "ebayImageUrl": named("d"), "order": -0.0 },
        { "ebayImageUrl": named("e"), "order": 0 },
        { "ebayImageUrl": named("f"), "order": -0.0 },
    ]);
    let found = photos(&answer(json!([listing("1", images)])), &["1"]).unwrap();
    let expected = ["d", "e", "f", "a", "b", "c"].map(named);
    assert_eq!(texts(&found["1"]), expected);
}

#[test]
fn a_listing_has_at_most_the_photos_ebay_lets_it_have() {
    let own = |index: usize| json!({ "ebayImageUrl": "https://example.com/a.jpg", "order": index });
    let image = |index: usize| {
        let address = PHOTO.replace("abc", &index.to_string());
        json!({ "ebayImageUrl": address, "order": index })
    };
    let count = |images: Vec<Value>| {
        let body = answer(json!([listing("1", images.into())]));
        photos(&body, &["1"]).unwrap()["1"].len()
    };
    assert_eq!(count((0..30).map(image).collect()), PHOTOS);
    // Only the first 48 lines are looked at.
    let late = (0..47).map(own).chain((47..60).map(image));
    assert_eq!(count(late.collect()), 1);
}

#[test]
fn nothing_is_guessed_from_another_answer() {
    let of = |listings: Value| Some(answer(listings));
    let mut problem = answer(json!([]));
    problem["data"]["sellerListingSearch"]["activeListings"]["__typename"] = json!("Problem");
    for (body, what) in [
        (Some(Value::Null), "no answer"),
        (Some(json!({ "errors": [{}], "data": null })), "an error"),
        (
            answer(json!([])).as_object().map(|answer| {
                let mut answer = answer.clone();
                answer.insert("errors".into(), json!([]));
                Value::Object(answer)
            }),
            "an error beside data",
        ),
        (Some(problem), "another kind"),
        (of(json!([listing("9", json!([]))])), "one nobody asked for"),
        (
            of(json!([listing("1", json!({}))])),
            "photos in another shape",
        ),
        (
            of(json!([listing("1", json!([7]))])),
            "a photo that is none",
        ),
        (
            of(json!([{ "listingId": 1, "listing": {} }])),
            "an id that is no text",
        ),
        (
            of(json!([{ "listingId": "1", "listing": null }])),
            "no listing",
        ),
        (
            of(json!([{ "listingId": "1", "listing": { "sellerProduct": [] } }])),
            "a product in another shape",
        ),
        (of(json!({})), "listings in another shape"),
    ] {
        assert_eq!(photos(&body.unwrap(), &["1"]), None, "{what}");
    }
}
