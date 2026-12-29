//! Listings made outside the Inventory API, as `legacy-listings.test.ts` reads them.
use super::{Asked, DISCOVERY_TS, Kept, Reply, again, asking, replies, with, without};
use crate::{
    Refusal,
    census::{Census, Graded, Item, Listing, PAGES, Progress, discover, query},
    offers::Checkpoint,
    sha256,
};
use serde_json::{Value, json};
use std::slice::from_ref;

fn described(id: &str, values: &[&str], information: Option<&str>) -> Value {
    let named = |value: &&str| json!({ "conditionDescriptorValueId": value });
    json!({
        "conditionDescriptor": { "conditionDescriptorId": id },
        "conditionDescriptorValues": values.iter().map(named).collect::<Vec<_>>(),
        "additionalInformation": information,
    })
}

/// What a listing's item says.
fn sold(id: &str) -> Value {
    let price = json!({ "value": "12.50", "currency": "USD" });
    json!({
        "sku": format!("item-{id}"),
        "itemSellerProduct": {
            "productIdentifiers": { "ebayProduct": { "productId": format!("epid-{id}") } },
        },
        "itemTerms": {
            "availability": { "quantityAvailable": 1 },
            "pricingTerms": { "fixedPrice": { "original": price } },
        },
    })
}

fn stating(title: &str, descriptors: &[Value]) -> Value {
    json!({
        "sellerProduct": {
            "title": title,
            "itemCondition": { "conditionDescriptors": descriptors },
        },
    })
}

/// A listing as eBay's reference for `sellerListingSearch` describes it.
fn graph(id: &str, change: &Value) -> Value {
    let raw = [described("40001", &["400010"], None)];
    let listing = json!({
        "__typename": "SingleSkuListing",
        "listingId": id,
        "marketplace": "EBAY_US",
        "listingOnHoldPolicies": null,
        "listingTerms": { "listingFormat": "FIXED_PRICE", "lotSize": null },
        "items": [sold(id)],
    });
    let listing = with(listing, &stating(&format!("Charizard {id}"), &raw));
    json!({ "listingId": id, "listing": with(listing, change) })
}

fn plain(id: &str) -> Value {
    graph(id, &json!({}))
}

fn result(listings: &Value) -> Value {
    json!({ "data": { "sellerListingSearch": { "activeListings": listings } } })
}

fn page(listings: &[Value], total: usize, next: Option<&str>) -> Value {
    result(&json!({
        "__typename": "SellerListings",
        "listings": listings,
        "pagination": { "nextCursor": next, "totalElements": total },
    }))
}

/// A search eBay refused, for what it names.
fn refused(names: &[&str]) -> Value {
    let named = |name: &&str| json!({ "__typename": name });
    result(&json!({
        "__typename": "SellerListingSearchInvalidInput",
        "validationErrors": names.iter().map(named).collect::<Vec<_>>(),
    }))
}

const PLACE: &str = "SellerListingSearchInvalidPageCursorError";

fn beside(legacy: Option<Progress>) -> Checkpoint {
    Checkpoint {
        census: "inventory".into(),
        checked: 0,
        total: 0,
        offers: Vec::new(),
        legacy,
    }
}

async fn on(
    answer: impl FnMut(&Asked) -> Reply,
    from: Option<Progress>,
    keep: &mut Kept,
) -> (Result<Census, Refusal>, Vec<Asked>) {
    asking(answer, async |ebay| {
        discover(ebay, "token", beside(from), keep).await
    })
    .await
}

/// What answers with status 200 come to.
async fn read(answers: &[Value]) -> Result<Census, Refusal> {
    let answers = answers.iter().map(|body| (200, body.clone())).collect();
    on(replies(answers), None, &mut Kept::default()).await.0
}

async fn listings(answers: &[Value]) -> Vec<Listing> {
    let Ok(Census::Complete(listings)) = read(answers).await else {
        panic!("not complete");
    };
    listings
}

fn ids(listings: &[Listing]) -> Vec<&str> {
    listings.iter().map(|it| it.listing_id.as_str()).collect()
}

#[test]
fn the_question_is_the_incumbents() {
    let between = |from: &str, to: &str| {
        let (_, rest) = DISCOVERY_TS.split_once(from).unwrap();
        rest.split_once(to).unwrap().0
    };
    let fields = between("const listingFields = `", "`;");
    let asked = between("export const activeListingsQuery = `", "`;");
    let lines = |text: &str| text.replace("\r\n", "\n");
    let asked = lines(asked).replace("${listingFields}", &lines(fields));
    assert_eq!(query(), asked);
    assert!(!asked.contains("errorCode"));
}

#[tokio::test]
async fn a_list_is_read_page_by_page_and_goes_on_from_where_it_stopped() {
    let mut kept = Kept::default();
    let answers = vec![
        (200, page(&[plain("1"), plain("2")], 3, Some("c1"))),
        (200, page(&[plain("3")], 3, None)),
    ];
    let (came, asked) = on(replies(answers), None, &mut kept).await;
    let Ok(Census::Complete(found)) = came else {
        panic!("not complete");
    };
    assert_eq!(ids(&found), ["1", "2", "3"]);
    let first = Listing {
        listing_id: "1".into(),
        title: Some("Charizard 1".into()),
        format: Some("FIXED_PRICE".into()),
        marketplace: Some("EBAY_US".into()),
        on_hold: false,
        lot_size: None,
        items: vec![Item {
            variation: Some(sha256("item-1")),
            product: Some("epid-1".into()),
            quantity: Some(1),
            price_usd: Some("12.50".into()),
            condition: Some(r#"["USED_VERY_GOOD",["40001","400010"]]"#.into()),
            certificate: None,
            graded: Graded::None,
        }],
    };
    assert_eq!(found[0], first);
    let text = serde_json::to_string(&found).unwrap();
    assert!(!text.contains("item-1"));
    for asked in &asked {
        assert_eq!(asked.line, "POST /graphql");
        let head = asked.head.to_lowercase();
        assert!(head.contains("authorization: bearer token"));
        assert!(head.contains("x-ebay-c-marketplace-id: ebay_us"));
    }
    let input = |pagination: Value| {
        let variables = json!({ "input": { "pagination": pagination } });
        json!({ "query": query(), "variables": variables })
    };
    let asked: Vec<_> = asked.iter().map(Asked::json).collect();
    assert_eq!(
        asked,
        [
            input(json!({ "maxPageSize": 200 })),
            input(json!({ "pageCursor": "c1", "pageIndex": 1 })),
        ]
    );
    let saved: Vec<_> = kept
        .saved
        .iter()
        .map(|kept| again(kept).legacy.unwrap())
        .collect();
    let steps: Vec<_> = saved
        .iter()
        .map(|it| (it.page, it.cursor.as_deref(), it.done, it.listings.len()))
        .collect();
    assert_eq!(steps, [(1, Some("c1"), false, 2), (2, None, true, 3)]);

    let answers = replies(vec![(200, page(&[plain("3")], 3, None))]);
    let (came, asked) = on(answers, Some(saved[0].clone()), &mut Kept::default()).await;
    assert_eq!(ids(came.unwrap().listings()), ["1", "2", "3"]);
    assert_eq!(asked.len(), 1);
    let (came, asked) = on(|_| None, Some(saved[1].clone()), &mut Kept::default()).await;
    assert_eq!((came.unwrap().listings().len(), asked.len()), (3, 0));
}

#[tokio::test]
async fn only_a_first_page_without_pagination_says_that_nothing_is_listed() {
    let nothing = json!({ "__typename": "SellerListings", "listings": null, "pagination": null });
    let nothing = result(&nothing);
    assert_eq!(listings(from_ref(&nothing)).await, []);
    let one = page(&[plain("1")], 2, Some("c1"));
    let later = read(&[one, nothing.clone()]).await;
    assert_eq!(later, Err(Refusal::Incomplete));
    let unlisted = result(&json!({
        "__typename": "SellerListings",
        "listings": [plain("1")],
        "pagination": null,
    }));
    assert_eq!(read(&[unlisted]).await, Err(Refusal::Incomplete));
}

#[tokio::test]
async fn a_list_that_could_hide_a_listing_is_read_again() {
    let one = |total, next| page(&[plain("1")], total, next);
    let abroad = graph("1", &json!({ "marketplace": "EBAY_GB" }));
    for answers in [
        vec![one(2, Some("c1")), page(&[plain("2")], 3, None)],
        vec![one(3, Some("c1")), page(&[plain("2")], 3, None)],
        vec![page(&[], 1, Some("c1"))],
        vec![one(1, Some("c1"))],
        vec![one(2, Some("c1")), page(&[abroad], 2, None)],
        vec![one(6000, Some("c1"))],
    ] {
        assert_eq!(read(&answers).await, Err(Refusal::Incomplete));
    }
    for status in [500, 503, 429] {
        let answers = replies(vec![(status, json!({}))]);
        let (came, _) = on(answers, None, &mut Kept::default()).await;
        assert_eq!(came, Err(Refusal::Incomplete), "{status}");
    }
    let (came, asked) = on(|_| None, None, &mut Kept::default()).await;
    assert_eq!((came, asked.len()), (Err(Refusal::Incomplete), 1));
    // Exactly the same listing on a later page is one listing.
    let both = page(&[plain("1"), plain("2")], 2, None);
    assert_eq!(listings(&[one(2, Some("c1")), both]).await.len(), 2);
}

#[tokio::test]
async fn a_list_ends_after_so_many_pages() {
    let so_far = Progress {
        cursor: Some("c".into()),
        page: PAGES,
        total: Some(1),
        ..Progress::default()
    };
    let (came, asked) = on(|_| None, Some(so_far), &mut Kept::default()).await;
    assert_eq!((came, asked.len()), (Err(Refusal::Incomplete), 0));
}

#[tokio::test]
async fn a_place_ebay_forgot_starts_the_list_over() {
    let from = Progress {
        cursor: Some("c1".into()),
        page: 1,
        total: Some(2),
        ..Progress::default()
    };
    let mut kept = Kept::default();
    let answers = replies(vec![(200, refused(&[PLACE]))]);
    let (came, _) = on(answers, Some(from.clone()), &mut kept).await;
    assert_eq!(came, Err(Refusal::Incomplete));
    assert_eq!(kept.saved, [beside(Some(Progress::default()))]);
    let kept = serde_json::to_value(&kept.saved[0].legacy).unwrap();
    let start = json!({ "cursor": null, "page": 0, "total": null, "done": false, "listings": [] });
    assert_eq!(kept, start);
    // Any other refusal is a question Chase Sets got wrong, on a later page too.
    let other = "PaginationPageSizeExceedError";
    for names in [&[][..], &[other], &[PLACE, other]] {
        let mut kept = Kept::default();
        let answers = replies(vec![(200, refused(names))]);
        let (came, _) = on(answers, Some(from.clone()), &mut kept).await;
        assert_eq!(came, Ok(Census::Unreadable), "{names:?}");
        assert_eq!(kept.saved, []);
    }
}

#[tokio::test]
async fn slabs_auctions_variations_and_listings_without_a_label_are_read() {
    let grader = described("27501", &["275010"], None);
    let grade = described("27502", &["275020"], None);
    let number = described("27503", &[], Some("# 1234 5678"));
    let raw =
        |id: &str, values: &[&str]| graph(id, &stating("Raw", &[described("40001", values, None)]));
    let unlabelled = |id: &str| with(sold(id), &json!({ "sku": null }));
    let several = json!({
        "__typename": "VariationListing",
        "items": [sold("a"), unlabelled("b")],
    });
    let auction = json!({ "listingFormat": "AUCTION", "lotSize": null });
    let rows = [
        graph("slab", &stating("PSA 10", &[grader, grade.clone(), number])),
        graph("partial", &stating("Grade only", &[grade])),
        graph("auction", &json!({ "listingTerms": auction })),
        graph("multi", &several),
        graph("label", &json!({ "items": [unlabelled("label")] })),
        raw("raw", &["400015"]),
        raw("unclear", &["400015", "400016"]),
    ];
    let found = listings(&[page(&rows, 7, None)]).await;
    let of = |id: &str| found.iter().find(|it| it.listing_id == id).unwrap();
    let first = |id: &str| of(id).items[0].clone();
    let slab = first("slab");
    let key = r#"["LIKE_NEW",["27501","275010"],["27502","275020"]]"#;
    assert_eq!(slab.condition.as_deref(), Some(key));
    assert_eq!(slab.certificate.as_deref(), Some("12345678"));
    assert_eq!(slab.graded, Graded::Complete);
    let key = r#"["USED_VERY_GOOD",["40001","400015"]]"#;
    assert_eq!(first("raw").condition.as_deref(), Some(key));
    // Two values for one descriptor name no condition any stock has.
    let key = r#"["USED_VERY_GOOD",["40001",""]]"#;
    assert_eq!(first("unclear").condition.as_deref(), Some(key));
    // What a listing of several variations states describes no single card.
    assert_eq!(first("multi").condition, None);
    let partial = first("partial");
    assert_eq!(
        (partial.certificate, partial.graded),
        (None, Graded::Partial)
    );
    assert_eq!(of("auction").format.as_deref(), Some("AUCTION"));
    let names: Vec<_> = of("multi").items.iter().map(|it| &it.variation).collect();
    assert_eq!(names, [&Some(sha256("item-a")), &None]);
    assert_eq!(first("label").variation, None);
}

#[tokio::test]
async fn an_answer_in_another_shape_says_nothing_and_is_not_asked_for_again() {
    let name = |name: &str| result(&json!({ "__typename": name }));
    let found = |listings: Value, more: &Value| {
        let found = json!({ "__typename": "SellerListings", "listings": listings });
        result(&with(found, more))
    };
    let one = |change: Value| page(&[graph("1", &change)], 1, None);
    let item = |change: Value| one(json!({ "items": [with(sold("1"), &change)] }));
    let terms = |change: Value| {
        let terms = with(sold("1")["itemTerms"].clone(), &change);
        item(json!({ "itemTerms": terms }))
    };
    let row = |listing: Value| page(&[json!({ "listingId": "1", "listing": listing })], 1, None);
    let listing = plain("1")["listing"].clone();
    let only = json!([plain("1")]);
    let twice = [
        described("40001", &["400010"], None),
        described("40001", &["400010"], None),
    ];
    let cases = [
        json!({ "errors": [{ "message": "denied" }], "data": null }),
        json!({ "data": null }),
        result(&Value::Null),
        with(page(&[], 0, None), &json!({ "unexpected": true })),
        with(page(&[], 0, None), &json!({ "errors": [] })),
        name("SellerListingSearchInvalidInput"),
        result(&json!({
            "__typename": "SellerListingSearchInvalidInput",
            "validationErrors": null,
        })),
        // A place that is refused on the first page is a question Chase Sets got wrong.
        refused(&[PLACE]),
        name(PLACE),
        result(&json!({ "__typename": "SellerListingsV2", "listings": [], "pagination": null })),
        found(only.clone(), &json!({})),
        found(
            only.clone(),
            &json!({ "pagination": { "nextCursor": null } }),
        ),
        found(
            only,
            &json!({ "pagination": { "nextCursor": null, "totalElements": null } }),
        ),
        row(Value::Null),
        row(json!({ "__typename": "AuctionListing", "listingId": "1" })),
        page(&[with(plain("1"), &json!({ "extra": 1 }))], 1, None),
        one(json!({ "extra": 1 })),
        row(without(listing.clone(), "marketplace")),
        row(with(listing, &json!({ "listingId": "2" }))),
        one(json!({ "items": [] })),
        one(json!({ "listingTerms": null })),
        one(json!({ "sellerProduct": null })),
        one(json!({ "sellerProduct": { "title": 7, "itemCondition": null } })),
        one(json!({
            "sellerProduct": { "title": "x", "itemCondition": { "conditionDescriptors": null } },
        })),
        one(stating("x", &twice)),
        item(json!({ "itemTerms": null })),
        terms(json!({ "availability": null })),
        terms(json!({ "pricingTerms": null })),
        terms(json!({ "availability": { "quantityAvailable": -1 } })),
        item(json!({ "sku": 5 })),
        item(json!({ "sku": "x".repeat(1025) })),
        item(json!({ "itemSellerProduct": { "productIdentifiers": { "ebayProduct": {} } } })),
    ];
    for body in cases {
        let answers = replies(vec![(200, body.clone())]);
        let mut kept = Kept::default();
        let (came, asked) = on(answers, None, &mut kept).await;
        assert_eq!(came, Ok(Census::Unreadable), "{body}");
        assert_eq!((asked.len(), kept.saved.len()), (1, 0), "{body}");
    }
    let refused = replies(vec![(403, json!({}))]);
    let (came, asked) = on(refused, None, &mut Kept::default()).await;
    assert_eq!((came, asked.len()), (Ok(Census::Unreadable), 1));
}

#[tokio::test]
async fn members_that_may_be_null_and_a_price_that_is_a_number_are_read() {
    let price = json!({ "value": 7.5, "currency": "USD" });
    let item = json!({
        "sku": null,
        "itemSellerProduct": null,
        "itemTerms": {
            "availability": { "quantityAvailable": null },
            "pricingTerms": { "fixedPrice": { "original": price } },
        },
    });
    let change = json!({
        "sellerProduct": { "title": "Line\none", "itemCondition": null },
        "listingOnHoldPolicies": { "__typename": "Hold" },
        "items": [item],
    });
    let found = listings(&[page(&[graph("1", &change)], 1, None)]).await;
    let [read] = found.as_slice() else {
        panic!("one listing");
    };
    assert_eq!(read.title.as_deref(), Some("Line one"));
    assert!(read.on_hold);
    let nothing = Item {
        variation: None,
        product: None,
        quantity: None,
        price_usd: Some("7.5".into()),
        condition: None,
        certificate: None,
        graded: Graded::None,
    };
    assert_eq!(read.items, [nothing]);
}

#[tokio::test]
async fn nothing_is_asked_once_the_reserved_calls_are_spent() {
    let mut kept = Kept {
        calls: Some(1),
        ..Kept::default()
    };
    let answers = replies(vec![(200, page(&[plain("1")], 2, Some("c1")))]);
    let (came, asked) = on(answers, None, &mut kept).await;
    assert_eq!((came, asked.len()), (Ok(Census::Deferred), 1));
    assert_eq!(kept.saved.len(), 1);
}

#[tokio::test]
async fn a_check_that_may_not_save_asks_no_more() {
    let mut kept = Kept {
        refuses: Some(Refusal::GenerationConflict),
        ..Kept::default()
    };
    let answers = replies(vec![(200, page(&[plain("1")], 2, Some("c1")))]);
    let (came, asked) = on(answers, None, &mut kept).await;
    assert_eq!(came, Err(Refusal::GenerationConflict));
    assert_eq!(asked.len(), 1);
}
