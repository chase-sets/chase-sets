use crate::{
    CONTENT_TYPES,
    draft::{Draft, IsCard, Outcome},
    limits::{LAUNCH, Limits, MEMBERS},
    photos::{self, ACTIVE, Made, SIZES, Size, VERSION},
    sha256,
    sides::{Word, confirm, told},
};
use chase_sets_marketplace_public_gallery::Base;
use chase_sets_projection_runner::Fact;
use serde_json::{Value, json};

const DRAFT_TS: &str = include_str!("../../draft-photos.ts");
const MAKING_TS: &str = include_str!("../../listing-photo-normalization.ts");
const RUNTIME_TS: &str = include_str!("../../runtime.ts");
const DOMAIN_TS: &str = include_str!("../../../domain/domain.ts");
const ACTIVE_TS: &str = include_str!("../../../domain/active-listing-photos.ts");
const URLS_TS: &str = include_str!("../../../domain/listing-photo-urls.ts");
const POLICY_TS: &str = include_str!("../../../domain/listing-gate-policy.ts");
const GOVERNANCE_TS: &str = include_str!("../../../domain/evidence-governance.ts");

/// The incumbent's rules this crate has its own copy of: where each begins, where what follows
/// it begins, and the digest of the text between without line breaks and indentation. One that
/// changes has to be read again, and its change made here.
const RULES: [(&str, &str, &str, &str); 19] = [
    (
        DRAFT_TS,
        "export function createDraftPhotoServices(",
        "confirmDraftPhotos: ({",
        "09bef63a1bb6e08fa199c61a724aac02265c71e70ff7bba02cb1e911eeb1004b",
    ),
    (
        DRAFT_TS,
        "confirmDraftPhotos: ({",
        "readLimit: async",
        "2d10d7dfb8b53ad852eb23020f04caaad45bc8f752c9cee139231f1041102d87",
    ),
    (
        DOMAIN_TS,
        "case \"ClassifyListingPhoto\": {",
        "case \"ClassifyListingPhotos\":",
        "d9c3d9e3bee1724189bbf02c95109443d0685cb5a2daa0e1f242745e1837bed2",
    ),
    (
        DOMAIN_TS,
        "case \"ReorderListingPhotos\": {",
        "case \"RefreshListingEvidenceRequirements\":",
        "bb593fdbf793af7170dee31a0cc4ad865c3dc0301899808be8cacfbd8316add9",
    ),
    (
        DRAFT_TS,
        "const sides",
        "confirmDraftPhotos: (",
        "44263d001bb0381492068c7cc87b1a6495af43e0d3607cdf244a423edfc27229",
    ),
    (
        MAKING_TS,
        "import ",
        "",
        "dfd162d64c36e66ef7e162d9c0a6d60eea0a8a5a736ad64e2546719ba7196c79",
    ),
    (
        RUNTIME_TS,
        "const LISTING_PHOTO_UPLOAD_CONTENT_TYPES",
        "\n",
        "90ecea5f6d79cae6002ee634fbe851ae6338c7884c16279eae9ba098005bcd10",
    ),
    (
        RUNTIME_TS,
        "async function decidedAgainOnConflict",
        "const findListingIdsByInventoryItem",
        "e3fc3e3a6f086db9a7eccfe868008f684e9a702e52e576620c9c6036db81e1f1",
    ),
    (
        RUNTIME_TS,
        "async function removeStoredPhotos",
        "async function normalizePhotoUploads",
        "f5a72b92cd017be8479af06164d63a47e21582e771170e532abee01762b553a8",
    ),
    (
        RUNTIME_TS,
        "async function normalizePhotoUploads",
        "\n  }\n\n",
        "22aa4cbcc3d6e5df31747bb4ef7281ea68c741e7e3bc402bf98afa23bac0d61a",
    ),
    (
        RUNTIME_TS,
        "const listingStore = {",
        "\n  };",
        "c97ff54a4baf7baee102914df372e62b847c4d28d3e5d865450ade7fde24992c",
    ),
    (
        RUNTIME_TS,
        "const draftPhotos = createDraftPhotoServices({",
        "\n  });",
        "a2e1a849302c7bb91960a6a86a96f42ab29d97578225cef0b9de27c9ac95d1a2",
    ),
    (
        DOMAIN_TS,
        "case \"AddListingPhotos\":",
        "case \"ClassifyListingPhoto\": {",
        "d3701a302030a835d4c58d5b46b778620dd0b798572ef5331698d7a25f41e229",
    ),
    (
        DOMAIN_TS,
        "export function listingPhotoAssetRevision",
        "\n}",
        "59795350b24f3abd8946c9335b6691b4810f02f105f1c3e5fbfa5ec09ecf07c9",
    ),
    (
        DOMAIN_TS,
        "export function hydrateStoredListingPhoto(",
        "function normalizeListingPhotoAssetSet",
        "3c70b2503fa1751a40bcd1ceae05ae41bdebb9cc27ab8c412ab98cc8d8b633ba",
    ),
    (
        ACTIVE_TS,
        "export function activeListingPhotos",
        "",
        "f2c3c129bf88fc39c9778b80fd4883350543bc9a236244941df1898c6573f23e",
    ),
    (
        URLS_TS,
        "export function listingPhotoStorageBaseKey",
        "\n}",
        "a05f4eeaf3231f948b185d3be2556d80644d082d825c3f022189c57ed169cb9c",
    ),
    (
        POLICY_TS,
        "import ",
        "",
        "ecdabe20470fb856d62aed3fe205f4bc4ce3efbe394fe66fd0d932cea245ca3f",
    ),
    (
        GOVERNANCE_TS,
        "export const DEFAULT_LISTING_EVIDENCE_MAX_SOURCE_PIXELS",
        "",
        "9f993d1f100630f31e69f48d73f4aaf38d702c0b712c9e950bb031cb4ec72223",
    ),
];

#[test]
fn the_rules_are_the_incumbents() {
    let changed: Vec<_> = RULES
        .iter()
        .map(|(source, from, to, digest)| (*from, sha256(&flat(part(source, from, to))), *digest))
        .filter(|(_, now, digest)| now != digest)
        .collect();
    assert_eq!(changed, []);
}

fn part<'a>(source: &'a str, from: &str, to: &str) -> &'a str {
    let (_, rest) = source.split_once(from).expect(from);
    match to {
        "" => rest,
        to => rest.split_once(to).expect(to).0,
    }
}

fn flat(text: &str) -> Vec<u8> {
    let words: Vec<_> = text.split_whitespace().collect();
    words.join(" ").into_bytes()
}

#[test]
fn the_sizes_and_types_are_the_incumbents() {
    let specs = part(
        MAKING_TS,
        "export const LISTING_PHOTO_VARIANT_SPECS",
        "\n];",
    );
    let given: Vec<_> = specs
        .lines()
        .filter(|line| line.contains("{ role:"))
        .collect();
    assert_eq!(given.len(), SIZES.len());
    for (line, (role, width, density)) in given.iter().zip(SIZES) {
        let start = format!("{{ role: \"{role}\", width: {width}, density: {density}, ");
        assert!(line.trim().starts_with(&start), "{line}");
    }
    assert!(MAKING_TS.contains(&format!(
        "const DISPLAY_NORMALIZATION_VERSION = \"{VERSION}\";"
    )));
    let types = CONTENT_TYPES.map(|of| format!("\"{of}\"")).join(", ");
    assert!(RUNTIME_TS.contains(&format!(
        "const LISTING_PHOTO_UPLOAD_CONTENT_TYPES = new Set([{types}]);"
    )));
    #[cfg(feature = "studio")]
    {
        use crate::studio::{CACHED, LARGEST_JPEG, PIXELS, STORED_PIXELS};
        assert!(MAKING_TS.contains(&format!(
            "const LISTING_PHOTO_CACHE_CONTROL = \"{CACHED}\";"
        )));
        let pixels = GOVERNANCE_TS.replace('_', "");
        assert!(pixels.contains(&format!("MAXSOURCEPIXELS = {PIXELS};")));
        let runtime = RUNTIME_TS.replace('_', "");
        for (name, value) in [
            ("STOREDLISTINGPHOTOMAXPIXELS", STORED_PIXELS as usize),
            ("LISTINGPHOTOJPEGMAXBYTES", LARGEST_JPEG),
        ] {
            assert!(runtime.contains(&format!("const {name} = {value};")));
        }
    }
}

#[test]
fn a_policy_is_read_as_the_incumbent_reads_it() {
    assert_eq!(Limits::read(None), Some(LAUNCH));
    let whole = json!({
        "maxActiveAnonymousListingDrafts": 3,
        "anonymousListingDraftTtlDays": 30,
        "maxListingEvidenceUploadBytes": 5,
        "maxListingEvidenceCount": 2,
        "maxListingEvidenceTotalBytes": 9,
        "evidenceGarbageCollectionSafeDelayHours": 1,
    });
    let limits = Limits {
        upload: 5,
        count: 2,
        total: 9,
    };
    assert_eq!(Limits::read(Some(&whole)), Some(limits));
    for (name, most, usual) in MEMBERS {
        for wrong in [
            json!(0),
            json!(1.5),
            json!(most + 1),
            json!(true),
            json!([]),
        ] {
            let mut document = whole.clone();
            document[name] = wrong;
            assert_eq!(Limits::read(Some(&document)), None, "{name}");
        }
        let mut document = whole.clone();
        document.as_object_mut().unwrap().remove(name);
        assert_eq!(Limits::read(Some(&document)).is_some(), usual.is_some());
        document[name] = Value::Null;
        assert_eq!(Limits::read(Some(&document)).is_some(), usual.is_some());
        document[name] = json!(most);
        assert!(Limits::read(Some(&document)).is_some());
    }
    assert_eq!(Limits::read(Some(&json!([]))), None);
}

fn photo(id: &str, hash: &str, place: u32) -> Value {
    json!({
        "photoId": id,
        "sortOrder": place,
        "uploadedAt": "2026-12-30T00:00:00.000Z",
        "assetSet": {
            "kind": "listing-photo",
            "sourceHash": hash,
            "source": { "byteSize": 10 },
            "variants": [{ "byteSize": 2 }, { "byteSize": 3 }],
        },
    })
}

fn history(events: &[(&str, Value)]) -> Vec<Fact> {
    let facts = events
        .iter()
        .zip(1..)
        .map(|((kind, payload), version)| Fact {
            id: format!("evt_{version}"),
            stream: "marketplace.listing-lst_1".into(),
            version,
            position: version,
            kind: format!("marketplace.listing.{kind}"),
            payload: payload.clone(),
            recorded_at: "2026-12-30T00:00:00.000Z".into(),
            occurred_at: "2026-12-30T00:00:00.000Z".into(),
            trace_id: None,
        });
    facts.collect()
}

fn created(photos: Value) -> (&'static str, Value) {
    let created = json!({
        "listingId": "lst_1",
        "accountId": "acct_1",
        "inventoryItemId": "itm_1",
        "quantityCap": 1,
        "priceAmount": null,
        "evidence": photos,
    });
    ("created", created)
}

fn draft(events: &[(&str, Value)]) -> Draft {
    let draft = Draft::read(&history(events), "lst_1", "acct_1");
    draft.unwrap().unwrap()
}

#[test]
fn a_draft_is_its_sellers_and_takes_photos_until_it_goes_on_sale() {
    let empty = draft(&[created(json!([]))]);
    assert!(empty.open);
    assert_eq!((empty.version, empty.shown()), (1, vec![]));
    assert_eq!(empty.judge("a", &LAUNCH, None), None);
    let other = Draft::read(&history(&[created(json!([]))]), "lst_1", "acct_2");
    assert_eq!(other.unwrap(), None);
    assert_eq!(Draft::read(&[], "lst_1", "acct_1").unwrap(), None);
    // Without a creation nothing else can have happened.
    let removed = ("photo-removed", json!({ "photoId": "lpho_1" }));
    assert!(Draft::read(&history(&[removed]), "lst_1", "acct_1").is_err());
    for end in ["published", "withdrawn"] {
        let ended = draft(&[created(json!([])), (end, json!({ "listingId": "lst_1" }))]);
        assert!(!ended.open);
        assert_eq!(ended.judge("a", &LAUNCH, None), Some(Outcome::Closed));
    }
}

#[test]
fn a_draft_says_whether_it_is_still_the_card_of_a_photo() {
    let mut new = created(json!([photo("lpho_1", "a", 0)]));
    new.1["gradedCard"] = json!({ "gradingCompany": "PSA", "certificationNumber": "1001" });
    let number = |number: &str| {
        let number = json!({ "certificationNumber": number });
        ("certification-number-set", number)
    };
    let is_first = |card: &Value| card["certificationNumber"] == "1001";
    let other = Some(Outcome::OtherCard);
    let first = draft(&[new.clone()]);
    assert_eq!(first.judge("b", &LAUNCH, Some(&is_first)), None);
    let second = draft(&[new.clone(), number("1002")]);
    let company = &second.graded["gradingCompany"];
    assert_eq!((company, second.version), (&json!("PSA"), 2));
    assert_eq!(second.judge("b", &LAUNCH, Some(&is_first)), other);
    assert_eq!(second.judge("b", &LAUNCH, None), None);
    // It is asked before whether the draft has the photo, and after whether it is open.
    assert_eq!(second.judge("a", &LAUNCH, Some(&is_first)), other);
    let ended = draft(&[new.clone(), number("1002"), ("withdrawn", json!({}))]);
    let closed = ended.judge("a", &LAUNCH, Some(&is_first));
    assert_eq!(closed, Some(Outcome::Closed));
    let back = draft(&[new, number("1002"), number("1001")]);
    assert_eq!(back.judge("b", &LAUNCH, Some(&is_first)), None);
    // A number alone makes no graded card.
    let raw = draft(&[created(json!([])), number("1001")]);
    assert_eq!(raw.graded, Value::Null);
    assert_eq!(raw.judge("b", &LAUNCH, Some(&is_first)), other);
}

#[test]
fn a_photo_is_known_by_its_bytes_and_counts_while_it_is_shown() {
    let two = Limits { count: 2, ..LAUNCH };
    let held = draft(&[
        created(json!([photo("lpho_1", "a", 0)])),
        (
            "photos-added",
            json!({ "evidence": [photo("lpho_1", "a", 0), photo("lpho_2", "b", 1)] }),
        ),
    ]);
    assert_eq!(held.shown(), ["lpho_1", "lpho_2"]);
    assert_eq!(
        held.judge("b", &two, None),
        Some(Outcome::Known("lpho_2".into()))
    );
    assert_eq!(held.judge("c", &two, None), Some(Outcome::Full));
    assert_eq!((held.room(&two), held.room(&LAUNCH)), (0, 22));
    assert_eq!(photos::stored_bytes(&held.photos).unwrap(), 30);
    // One that was removed is neither known nor counted, and stays in the record.
    let removed = draft(&[
        created(json!([photo("lpho_1", "a", 0), photo("lpho_2", "b", 1)])),
        ("photo-removed", json!({ "photoId": "lpho_1" })),
    ]);
    assert_eq!(removed.judge("a", &two, None), None);
    assert_eq!(removed.photos[0]["status"], "removed");
    assert_eq!(photos::stored_bytes(&removed.photos).unwrap(), 15);
    // The new one goes to the place after those that are shown, and among equal places the
    // order is that of the ids.
    let with = removed.with(photo("lpho_3", "c", 9));
    let ids: Vec<_> = with.iter().map(|photo| &photo["photoId"]).collect();
    assert_eq!(ids, ["lpho_1", "lpho_2", "lpho_3"]);
    assert_eq!(with[2]["sortOrder"], 1);
}

#[test]
fn a_photo_that_was_recorded_without_an_answer_is_added_whatever_came_after() {
    let one = Limits { count: 1, ..LAUNCH };
    let recorded = (
        "photos-added",
        json!({ "evidence": [photo("lpho_1", "a", 0)] }),
    );
    let is_other = |_: &Value| false;
    for after in [
        None,
        Some(("published", json!({ "listingId": "lst_1" }))),
        Some(("withdrawn", json!({ "listingId": "lst_1" }))),
        Some(("photo-removed", json!({ "photoId": "lpho_1" }))),
    ] {
        let events = [created(json!([])), recorded.clone()];
        let events: Vec<_> = events.into_iter().chain(after).collect();
        let draft = draft(&events);
        let added = Some(Outcome::Added("lpho_1".into()));
        // Its card may have been given another number since.
        for is_card in [None, Some(&is_other as IsCard<'_>)] {
            let again = draft.judge_again("lpho_1", "a", &one, is_card);
            assert_eq!(again, added, "{events:?}");
        }
        // One that was not recorded is judged as at first.
        for hash in ["a", "b"] {
            for is_card in [None, Some(&is_other as IsCard<'_>)] {
                let again = draft.judge_again("lpho_2", hash, &one, is_card);
                assert_eq!(again, draft.judge(hash, &one, is_card), "{events:?}");
            }
        }
    }
}

#[test]
fn an_older_photo_is_read_with_what_it_was_stored_without() {
    let hash = "0123456789abcdef0123";
    let read = photos::hydrated(&photo("lpho_1", hash, 0)).unwrap();
    assert_eq!(read["status"], ACTIVE);
    assert_eq!(read["assetRevision"], "rev-0123456789abcdef");
    assert_eq!(read["slotId"], Value::Null);
    let members: Vec<_> = read.as_object().unwrap().keys().collect();
    assert_eq!(members[..3], ["photoId", "originalFilename", "altText"]);
    assert_eq!(members.len(), 12);
    assert!(photos::hydrated(&json!("lpho_1")).is_err());
}

fn made() -> Made {
    let size = |width, height, bytes| Size {
        width,
        height,
        bytes,
    };
    Made {
        source_hash: "a".repeat(64),
        kept_hash: "b".repeat(64),
        kept: size(1000, 1400, 100),
        sizes: SIZES.map(|(_, width, _)| size(width, width + 1, 7)),
    }
}

#[test]
fn a_photo_is_recorded_as_the_incumbent_records_it() {
    let made = made();
    assert_eq!(made.bytes(), 142);
    let keys = made.keys("lst_1", "lpho_1");
    let folder = "marketplace/listings/lst_1/lpho_1";
    let end = "aaaaaaaaaaaa-trim-alpha-v3-bbbbbbbbbbbb.webp";
    assert_eq!(keys.len(), 7);
    assert_eq!(keys[0], format!("{folder}/source-{end}"));
    assert_eq!(keys[4], format!("{folder}/search-card-320w-2x-{end}"));
    let stored: Vec<_> = keys
        .iter()
        .map(|key| (key.clone(), format!("https://p/{key}")))
        .collect();
    let at = "2026-12-30T00:00:00.000Z";
    let photo = made.recorded("lpho_1", &stored, at);
    let picture = |index: usize, role, width, height, density: Value, bytes| {
        json!({
            "role": role, "width": width, "height": height, "density": density,
            "mediaType": "image/webp", "storageKey": keys[index],
            "publicUrl": format!("https://p/{}", keys[index]), "byteSize": bytes, "generatedAt": at,
        })
    };
    let sizes = SIZES.iter().zip(1..);
    let variants: Vec<_> = sizes
        .map(|((role, width, density), index)| {
            picture(index, *role, *width, width + 1, json!(density), 7)
        })
        .collect();
    let whole = json!({
        "photoId": "lpho_1", "originalFilename": null, "altText": null, "slotId": null,
        "viewKind": null, "status": "active", "sortOrder": 0, "capturedAt": null,
        "uploadedAt": at, "assetRevision": format!("rev-{}", "a".repeat(16)),
        "replacesPhotoId": null,
        "assetSet": {
            "kind": "listing-photo", "sourceHash": made.source_hash,
            "source": picture(0, "source", 1000, 1400, Value::Null, 100), "variants": variants,
        },
    });
    assert_eq!(photo.to_string(), whole.to_string());
    assert_eq!(photos::hydrated(&photo).unwrap(), photo);
}

#[cfg(feature = "studio")]
#[test]
fn only_a_whole_jpeg_of_the_maker_counts() {
    use crate::studio::read_jpeg;
    for (said, jpeg) in [
        (&b"{\"jpeg\":[2,3,4]}\nmade"[..], Some(&b"made"[..])),
        (b"{\"jpeg\":[2,3,4]}\nmad", None),
        (b"{\"jpeg\":[2,3,4]}\nmade1", None),
        (b"{\"jpeg\":[2,3,0]}\n", None),
        (b"{\"error\":\"Input image exceeds pixel limit\"}\n", None),
        (b"{\"jpeg\":[2,3,4]}made", None),
        (b"", None),
    ] {
        assert_eq!(read_jpeg(said).as_deref(), jpeg);
    }
}

#[cfg(feature = "studio")]
#[test]
fn only_a_whole_answer_of_the_maker_counts() {
    use crate::studio::read;
    let kept = b"kept".to_vec();
    let sizes: Vec<_> = (1..=SIZES.len())
        .map(|side| json!([side, side, 1]))
        .collect();
    let line = json!({ "source": [9, 8, 4], "shown": sha256(&kept), "sizes": sizes });
    let said = |line: &Value, rest: &[u8]| [line.to_string().as_bytes(), b"\n", rest].concat();
    let drawn = read(&said(&line, b"kept123456"), b"photo");
    let drawn = drawn.unwrap().unwrap();
    assert_eq!(drawn.made.source_hash, sha256(b"photo"));
    assert_eq!((drawn.made.kept.width, drawn.made.kept.height), (9, 8));
    assert_eq!(drawn.bodies[0], kept);
    assert_eq!(drawn.bodies[6], b"6");
    assert_eq!(drawn.made.bytes(), 10);
    let refused = json!({ "error": "Input buffer contains unsupported image format" });
    assert_eq!(read(&said(&refused, b""), b"photo"), Some(None));
    for (line, rest) in [
        (line.clone(), "kept12345"),
        (line.clone(), "kept1234567"),
        (line.clone(), "tpek123456"),
        (
            json!({ "source": [9, 8, 4], "shown": "", "sizes": [] }),
            "kept",
        ),
        (json!({}), ""),
    ] {
        assert_eq!(read(&said(&line, rest.as_bytes()), b"photo"), None);
    }
    assert_eq!(read(b"", b"photo"), None);
}

#[test]
fn a_seller_says_which_photo_is_the_front_and_which_the_back() {
    let named = |id: &str, place, slot: Option<&str>, view: Option<&str>| {
        let mut photo = photo(id, id, place);
        photo["slotId"] = json!(slot);
        photo["viewKind"] = json!(view);
        photo["altText"] = json!(format!("about {id}"));
        photo
    };
    let (front, back) = (Some("front"), Some("back"));
    let given = json!([
        named("lpho_1", 0, None, None),
        named("lpho_2", 1, back, Some("corner")),
        named("lpho_3", 2, Some("edge"), front),
        named("lpho_4", 3, Some("edge"), Some("corner")),
    ]);
    let before = draft(&[
        created(given),
        ("photo-removed", json!({ "photoId": "lpho_4" })),
    ]);
    let classified = |id: &str, side: Option<&str>| {
        let payload = json!({
            "photoId": id, "slotId": side, "viewKind": side,
            "altText": format!("about {id}"), "capturedAt": null,
        });
        ("marketplace.listing.photo-classified", payload)
    };
    let ordered = |ids: [&str; 3]| {
        let payload = json!({ "orderedPhotoIds": ids });
        ("marketplace.listing.photos-reordered", payload)
    };
    let confirmed = confirm(&before, "lpho_2", "lpho_1");
    assert_eq!(
        confirmed,
        Word::Confirmed(vec![
            classified("lpho_1", back),
            classified("lpho_2", front),
            classified("lpho_3", None),
            ordered(["lpho_2", "lpho_1", "lpho_3"]),
        ])
    );
    for (one, other) in [
        ("lpho_1", "lpho_1"),
        ("lpho_1", "lpho_4"),
        ("lpho_5", "lpho_1"),
    ] {
        assert_eq!(confirm(&before, one, other), Word::Changed, "{one} {other}");
    }

    // The same word again changes nothing, and neither does the name of any other side.
    let after = draft(&[created(json!([
        named("lpho_1", 1, back, back),
        named("lpho_2", 0, front, front),
        named("lpho_3", 2, Some("edge"), Some("corner")),
    ]))]);
    assert_eq!(confirm(&after, "lpho_2", "lpho_1"), Word::Confirmed(vec![]));
    let sold = draft(&[
        created(json!([named("lpho_1", 0, front, front)])),
        ("published", json!({ "listingId": "lst_1" })),
    ]);
    assert_eq!(confirm(&sold, "lpho_1", "lpho_2"), Word::Closed);
}

#[test]
fn a_seller_is_shown_the_photos_of_a_draft() {
    let base = Base::of("https://photos.example", false).unwrap();
    let size = |role: &str, name: &str, width: u32| {
        let key = format!("marketplace/listings/lst_1/lpho_1/{name}.webp");
        json!({ "role": role, "storageKey": key, "width": width, "byteSize": 1 })
    };
    let mut first = photo("lpho_1", "a", 1);
    first["slotId"] = "front".into();
    first["assetSet"]["variants"] = json!([
        size("thumbnail", "thumbnail-a", 96),
        size("catalog-detail", "catalog-detail-large", 960),
        size("catalog-detail", "catalog-detail-small", 480),
        size("thumbnail", "thumbnail-b", 9_600),
    ]);
    let mut elsewhere = photo("lpho_2", "b", 0);
    elsewhere["assetSet"]["variants"] = json!([size("catalog-detail", "catalog-detail-a", 480)]);
    let held = draft(&[created(json!([first, elsewhere]))]);
    let url = |name: &str| {
        format!(
            "https://photos.example/marketplace/listings/lst_1/lpho_1/catalog-detail-{name}.webp"
        )
    };
    let other = json!({ "photoId": "lpho_2", "side": null, "url": null, "largeUrl": null });
    let expected = json!({
        "open": true,
        "room": 22,
        "confirmed": false,
        "photos": [
            other,
            { "photoId": "lpho_1", "side": "front", "url": url("small"), "largeUrl": url("large") },
        ],
    });
    assert_eq!(
        told(Some(&base), "lst_1", &held, &LAUNCH).unwrap(),
        expected
    );
    let hidden = told(None, "lst_1", &held, &LAUNCH).unwrap();
    assert_eq!(hidden["photos"][1]["largeUrl"], Value::Null);
}
