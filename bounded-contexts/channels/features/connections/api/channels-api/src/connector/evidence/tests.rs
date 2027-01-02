use super::*;

const ID: &str = "11111111-2222-4333-8444-555555555555";
const ISSUED: &str = "2026-12-20T10:00:00.000Z";
const SEEN: &str = "2026-12-20T10:00:05.000Z";
const DAY: i64 = 86_400_000;

fn at(text: &str) -> i64 {
    millis(text).unwrap()
}

fn with(mut value: Value, path: &str, is: Value) -> Value {
    *value.pointer_mut(path).expect(path) = is;
    value
}

/// What is asked for, with this many pages of sales.
fn asked(pages: i64) -> Value {
    json!({
        "contractVersion": 1,
        "requestId": ID,
        "phase": "secondary",
        "issuedAt": ISSUED,
        "products": [
            { "productId": 101, "skuIds": [1_011, 1_012], "skuTargetCount": 2 },
            { "productId": 202, "skuIds": [2_021], "skuTargetCount": 1 },
        ],
        "posture": {
            "salesOffset": 0,
            "salesLimit": 100,
            "salesPageSize": 25,
            "salesPageBudget": pages,
            "salesConditions": [],
            "salesLanguages": [],
            "salesVariants": [],
            "salesListingType": "ListingWithoutPhotos",
            "listingsVerifiedOnly": true,
            "listingsPageSize": 50,
            "listingsPageBudget": 2,
            "listingsDeliveredCeiling": "10000.00",
            "historyRange": "annual",
            "timeoutMs": 15_000,
        },
    })
}

fn request() -> Request {
    Request::of(&asked(4)).unwrap()
}

fn sale(sold: &str) -> Value {
    json!({
        "condition": "Near Mint",
        "variant": "Normal",
        "language": "English",
        "listingType": "ListingWithoutPhotos",
        "quantity": 1,
        "purchasePrice": "4.25",
        "shippingPrice": "0.99",
        "orderDate": sold,
    })
}

fn listing(seller: i64, price: &str) -> Value {
    json!({
        "sellerOrdinal": seller,
        "condition": "Near Mint",
        "printing": "Normal",
        "language": "English",
        "price": price,
        "sellerShippingPrice": "1.25",
    })
}

fn card(id: i64) -> Value {
    json!({
        "productId": id,
        "sales": {
            "status": "observed",
            "httpStatusClass": "none",
            "credentialsMode": "include",
            "requestedAt": ISSUED,
            "responseObservedAt": SEEN,
            "rejectedRows": 0,
            "rows": [sale("2026-12-19T10:00:00.000Z")],
            "coverage": "complete",
            "pagesFetched": 1,
            "returnedCount": 1,
            "firstReportedTotal": 1,
            "lastReportedTotal": 1,
            "firstResultCount": 1,
            "lastResultCount": 1,
            "lastNextPage": "",
        },
        "listings": {
            "status": "observed",
            "httpStatusClass": "none",
            "credentialsMode": "include",
            "requestedAt": ISSUED,
            "responseObservedAt": SEEN,
            "rejectedRows": 0,
            "rows": [listing(1, "4.50"), listing(2, "9999999.99"), listing(1, "0.00")],
            "coverage": "complete",
            "pagesFetched": 1,
            "returnedCount": 4,
            "reportedTotal": 4,
        },
        "history": {
            "status": "not-requested",
            "httpStatusClass": "none",
            "credentialsMode": null,
            "requestedAt": null,
            "responseObservedAt": null,
            "rejectedRows": 0,
            "rows": [],
            "coverage": "unknown",
            "resultCount": 0,
            "bucketCount": 0,
        },
    })
}

fn batch() -> Value {
    json!({
        "contractVersion": 1,
        "requestId": ID,
        "phase": "secondary",
        "posture": asked(4)["posture"],
        "products": [card(101), card(202)],
    })
}

fn sent(text: &str) -> Value {
    json!({
        "inboundKind": KIND,
        "requestId": ID,
        "seller": "a".repeat(64),
        "ownListingsExcluded": true,
        "batch": text,
    })
}

fn read_text(text: &str) -> Option<(Vec<Product>, i64)> {
    let sent = Evidence::of(&sent(text), 1_048_576).unwrap();
    sent.read(&request(), at(SEEN))
}

fn read(batch: &Value) -> Option<(Vec<Product>, i64)> {
    read_text(&batch.to_string())
}

fn product(batch: &Value) -> Product {
    read(batch).unwrap().0.remove(0)
}

#[test]
fn an_answer_names_what_it_answers() {
    let whole = sent("{}");
    assert!(Evidence::of(&whole, 2).is_some());
    assert!(Evidence::of(&whole, 1).is_none());
    // Anything but a text is refused, and text that is no JSON only once it is known what was asked.
    assert!(Evidence::of(&sent("{"), 2).unwrap().batch.is_none());
    for (path, is) in [
        ("/requestId", json!("11111111-2222-1333-8444-555555555555")),
        ("/requestId", json!(ID.to_uppercase().replace('1', "A"))),
        ("/seller", json!("a".repeat(63))),
        ("/ownListingsExcluded", json!(false)),
        ("/ownListingsExcluded", json!("true")),
        ("/batch", json!("")),
        ("/batch", json!({})),
    ] {
        let sent = with(whole.clone(), path, is.clone());
        assert!(Evidence::of(&sent, 100).is_none(), "{path}: {is}");
    }
    let mut more = whole;
    more["more"] = json!(1);
    assert!(Evidence::of(&more, 100).is_none());
}

#[test]
fn a_request_is_read_as_it_was_stored() {
    let stored = with(asked(4), "/posture/timeoutMs", json!(15_000.0));
    assert_eq!(Request::of(&stored), Request::of(&asked(4)));
    for (path, is) in [
        ("/contractVersion", json!(2)),
        ("/requestId", json!("1")),
        ("/phase", json!("price-points")),
        ("/issuedAt", json!("2026-12-20T10:00:00Z")),
        ("/products", json!([])),
        ("/products/0/productId", json!(202)),
        ("/products/0/productId", json!(LARGEST_PRODUCT + 1)),
        ("/products/0/skuIds", json!([])),
        ("/products/0/skuIds", json!([2, 1])),
        ("/products/0/skuTargetCount", json!(1)),
        ("/posture", json!(null)),
        ("/posture/salesOffset", json!(1)),
        ("/posture/salesPageSize", json!(251)),
        ("/posture/salesConditions", json!([2, 2])),
        ("/posture/salesListingType", json!("None")),
        ("/posture/listingsVerifiedOnly", json!(0)),
        ("/posture/listingsDeliveredCeiling", json!("1")),
        ("/posture/historyRange", json!("monthly")),
        ("/posture/timeoutMs", json!(120_001)),
    ] {
        let asked = with(asked(4), path, is.clone());
        assert_eq!(Request::of(&asked), None, "{path}: {is}");
    }
}

#[test]
fn an_answer_is_one_text() {
    let whole = batch();
    let text = whole.to_string();
    let (products, seen) = read_text(&text).unwrap();
    assert_eq!((products.len(), seen), (2, at(SEEN)));
    let spaced = text.replacen(',', ", ", 1);
    let longer = text.replacen("\"quantity\":1,", "\"quantity\":1.0,", 1);
    let twice = text.replacen(
        "\"contractVersion\":1",
        "\"contractVersion\":1,\"contractVersion\":1",
        1,
    );
    let turned = text.replacen("\"productId\":101,\"sales\"", "\"sales\"", 1);
    for text in [
        &spaced,
        &longer,
        &twice,
        &turned,
        &format!("{text} "),
        "{",
        "null",
    ] {
        assert_eq!(read_text(text), None, "{}", &text[..text.len().min(80)]);
    }
}

#[test]
fn an_answer_is_to_what_was_asked() {
    for (path, is) in [
        ("/contractVersion", json!(2)),
        ("/requestId", json!("11111111-2222-4333-8444-555555555556")),
        ("/phase", json!("price-points")),
        ("/posture/timeoutMs", json!(15_001)),
        ("/products", json!([card(101)])),
        ("/products", json!([card(202), card(101)])),
    ] {
        assert_eq!(read(&with(batch(), path, is.clone())), None, "{path}: {is}");
    }
}

#[test]
fn a_part_of_an_answer_is_possible() {
    for (path, is) in [
        ("sales/status", json!("unavailable")),
        ("sales/status", json!("seen")),
        ("sales/status", json!(["observed"])),
        ("sales/httpStatusClass", json!("4xx")),
        ("sales/credentialsMode", json!(null)),
        ("sales/credentialsMode", json!("same-origin")),
        ("sales/requestedAt", json!(null)),
        ("sales/requestedAt", json!("2026-12-20T10:00:05.001Z")),
        ("sales/responseObservedAt", json!("2026-12-20T10:00:05Z")),
        (
            "sales/responseObservedAt",
            json!("2026-12-20T10:02:05.001Z"),
        ),
        ("sales/requestedAt", json!("2026-12-20T09:57:59.999Z")),
        ("sales/rejectedRows", json!(1)),
        ("sales/rejectedRows", json!(-1)),
        ("sales/coverage", json!("ceiling-truncated")),
        ("sales/pagesFetched", json!(5)),
        ("sales/pagesFetched", json!(null)),
        ("sales/returnedCount", json!(2)),
        ("sales/returnedCount", json!(101)),
        ("sales/lastReportedTotal", json!(2)),
        ("sales/firstReportedTotal", json!(0.5)),
        ("sales/lastNextPage", json!("No")),
        ("listings/coverage", json!("request-cap-truncated")),
        ("listings/returnedCount", json!(2)),
        ("listings/reportedTotal", json!(5)),
        ("listings/pagesFetched", json!(3)),
        ("history/rejectedRows", json!(1)),
        ("history/resultCount", json!(1)),
        ("history/bucketCount", json!(null)),
        ("history/coverage", json!("observed")),
        ("sales/rows/0/condition", json!("Near\u{a0}Mint")),
        ("sales/rows/0/variant", json!("")),
        ("sales/rows/0/language", json!("a".repeat(65))),
        ("sales/rows/0/quantity", json!(MOST_SOLD + 1)),
        ("sales/rows/0/quantity", json!("1")),
        ("sales/rows/0/purchasePrice", json!("4.2")),
        ("sales/rows/0/purchasePrice", json!("12345678.00")),
        ("sales/rows/0/shippingPrice", json!("-1.00")),
        ("sales/rows/0/orderDate", json!("2026-02-30T10:00:00.000Z")),
        ("listings/rows/0/sellerOrdinal", json!(2)),
        ("listings/rows/1/sellerOrdinal", json!(3)),
        ("listings/rows/1/sellerOrdinal", json!(0)),
        ("listings/rows/0/price", json!(4.5)),
    ] {
        let batch = with(batch(), &format!("/products/0/{path}"), is.clone());
        assert_eq!(read(&batch), None, "{path}: {is}");
    }
    for (path, is) in [
        ("sales/requestedAt", json!("2026-12-20T09:58:00.000Z")),
        (
            "sales/responseObservedAt",
            json!("2026-12-20T10:02:05.000Z"),
        ),
        ("sales/lastReportedTotal", json!(null)),
        ("sales/rows/0/quantity", json!(0)),
        ("sales/rows/0/variant", json!("A (b) 'c' & d,e./+-")),
        ("listings/reportedTotal", json!(null)),
    ] {
        let batch = with(batch(), &format!("/products/0/{path}"), is.clone());
        assert!(read(&batch).is_some(), "{path}: {is}");
    }
}

/// What was not answered, in place of the sales or the listings of a card.
fn unanswered(mut card: Value, name: &str) -> Value {
    for (field, is) in card[name].as_object_mut().unwrap() {
        *is = match &**field {
            "status" => "unavailable".into(),
            "httpStatusClass" => "5xx".into(),
            "credentialsMode" => "omit".into(),
            "requestedAt" => ISSUED.into(),
            "coverage" => "unknown".into(),
            "rows" => json!([]),
            "rejectedRows" | "pagesFetched" | "returnedCount" => json!(0),
            _ => Value::Null,
        };
    }
    card
}

#[test]
fn a_card_may_not_have_been_answered() {
    let sales = unanswered(card(101), "sales");
    let half = with(batch(), "/products/0", sales.clone());
    let (products, _) = read(&half).unwrap();
    assert!(!products[0].is_read() && products[1].is_read());
    assert_eq!(rests(&products, false), INTERVAL_MS);
    assert_eq!(rests(&products, true), INTERVAL_MS);
    let named = checks(&products, at(SEEN)).unwrap();
    assert_eq!(named, json!({ "202": SEEN }));
    let more = with(half, "/products/0/sales/pagesFetched", json!(1));
    assert_eq!(read(&more), None);
    let none = unanswered(sales, "listings");
    let other = with(none.clone(), "/productId", json!(202));
    let batch = with(batch(), "/products", json!([none, other]));
    assert_eq!(read(&batch), None, "nothing was seen");
}

#[test]
fn what_was_sold_in_a_year_is_looked_at() {
    let bucket = json!({
        "bucketStartDate": "0001-02-28",
        "marketPrice": null,
        "quantitySold": 0,
        "transactionCount": 1,
        "lowSalePrice": "1.00",
        "lowSalePriceWithShipping": null,
        "highSalePrice": null,
        "highSalePriceWithShipping": null,
    });
    let row = json!({
        "skuId": 1_011,
        "variant": "Normal",
        "language": "English",
        "condition": "Near Mint",
        "buckets": [bucket],
    });
    let mut seen = card(101);
    let history = json!({
        "status": "observed",
        "httpStatusClass": "none",
        "credentialsMode": "omit",
        "requestedAt": ISSUED,
        "responseObservedAt": "2026-12-20T10:00:06.000Z",
        "rejectedRows": 0,
        "rows": [row],
        "coverage": "observed",
        "resultCount": 1,
        "bucketCount": 1,
    });
    seen["history"] = history;
    let whole = with(batch(), "/products/0", seen);
    assert_eq!(read(&whole).unwrap().1, at(SEEN) + 1_000);
    let rows = "/products/0/history/rows";
    for (path, is) in [
        ("", json!([row, row])),
        ("/0/skuId", json!(2_021)),
        ("/0/buckets", json!([bucket, bucket])),
        ("/0/buckets/0/bucketStartDate", json!("2026-02-29")),
        ("/0/buckets/0/bucketStartDate", json!("2026-2-28")),
        ("/0/buckets/0/transactionCount", json!(0)),
        ("/0/buckets/0/marketPrice", json!("1")),
    ] {
        let batch = with(whole.clone(), &format!("{rows}{path}"), is.clone());
        assert_eq!(read(&batch), None, "{path}: {is}");
    }
}

#[test]
fn a_sale_of_an_early_year_is_for_the_typescript() {
    let early = with(
        batch(),
        "/products/1/sales/rows/0/orderDate",
        json!("0001-01-01T00:00:00.000Z"),
    );
    let of = |batch: &Value| Evidence::of(&sent(&batch.to_string()), 1_048_576).unwrap();
    assert!(of(&early).is_early());
    assert!(!of(&batch()).is_early());
}

#[test]
fn a_card_is_told_without_whose_it_was() {
    let card = told(product(&batch()), "cat_1", None);
    assert_eq!(
        js::stringify(&card),
        r#"{"catalogItemId":"cat_1","providerProductId":101,"sales":{"status":"observed","coverage":"complete","rows":[{"condition":"Near Mint","variant":"Normal","language":"English","listingType":"ListingWithoutPhotos","quantity":1,"unitPriceAmount":"4.25","shippingAmount":"0.99","soldAt":"2026-12-19T10:00:00.000Z"}]},"listings":{"status":"observed","coverage":"complete","rows":[{"sellerOrdinal":1,"condition":"Near Mint","printing":"Normal","language":"English","deliveredAmount":"5.75"},{"sellerOrdinal":2,"condition":"Near Mint","printing":"Normal","language":"English","deliveredAmount":"10000001.24"},{"sellerOrdinal":1,"condition":"Near Mint","printing":"Normal","language":"English","deliveredAmount":"1.25"}]}}"#
    );
}

#[test]
fn listings_say_which_ones_were_asked_for() {
    let only = json!({ "language": "English", "printing": "Normal" });
    let card = told(product(&batch()), "cat_1", only.as_object());
    let listings = card["listings"].as_object().unwrap();
    let names: Vec<_> = listings.keys().map(String::as_str).collect();
    assert_eq!(
        names,
        ["status", "coverage", "language", "printing", "rows"]
    );
    assert_eq!(
        (&listings["printing"], &card["sales"]["printing"]),
        (&json!("Normal"), &Value::Null)
    );
}

/// With a row that could not be read nobody knows how much there is.
#[test]
fn a_row_that_could_not_be_read_leaves_the_others_unknown() {
    let of = |refused, coverage: &str| {
        let mut product = product(&batch());
        product.listings.refused = refused;
        product.listings.coverage = coverage.into();
        let card = told(product, "cat_1", None);
        assert_eq!(card["sales"]["coverage"], "complete");
        card["listings"]["coverage"].as_str().unwrap().to_owned()
    };
    assert_eq!(of(0, "page-budget-truncated"), "page-budget-truncated");
    assert_eq!(of(1, "page-budget-truncated"), "unknown");
    assert_eq!(of(1, "complete"), "unknown");
    assert_eq!(of(1, "inconsistent"), "inconsistent");
}

/// Who is not signed in is shown five sales as if these were all, so a read of five is none of the sales.
#[test]
fn five_sales_may_not_be_all() {
    let rows: Vec<_> = (10..15)
        .map(|day| sale(&format!("2026-12-{day}T10:00:00.000Z")))
        .collect();
    let mut batch = with(batch(), "/products/0/sales/rows", rows.into());
    for count in [
        "returnedCount",
        "firstReportedTotal",
        "lastReportedTotal",
        "firstResultCount",
        "lastResultCount",
    ] {
        batch = with(batch, &format!("/products/0/sales/{count}"), json!(5));
    }
    let (products, _) = read(&batch).unwrap();
    assert!(products[0].may_be_signed_out() && !products[1].may_be_signed_out());
    assert_eq!(with_five_sales(&products), "{101}");
    assert_eq!(checks(&products, at(SEEN)).unwrap(), json!({ "202": SEEN }));
    // It was an answer all the same, so the next request need not wait longer.
    assert_eq!(rests(&products, false), 2 * SPACING_MS * SHARE);
    let reading = Reading {
        is_full: false,
        seen: at(SEEN),
        now: at(SEEN),
    };
    let known = Known {
        latest: Some(at(SEEN)),
        full_after: 7,
    };
    let mut five = products[0].clone();
    assert_eq!(reading.settle(&mut five, Some(known)), None);
    let card = told(five, "cat_1", None);
    assert_eq!(card["sales"]["coverage"], "unknown");
    assert_eq!(card["sales"]["rows"].as_array().unwrap().len(), 5);
    assert_eq!(card["listings"]["coverage"], "complete");
    // Six are six, and five of more are five of more.
    let mut more = products[0].clone();
    more.sales.coverage = "page-budget-truncated".into();
    assert!(!more.may_be_signed_out());
    assert_eq!(with_five_sales(&[more]), "{}");
}

/// A card whose sales were these, in days before it was seen.
fn sold(days: &[f64], coverage: &str) -> Product {
    let mut product = product(&batch());
    let sale = |days: &f64| Sale {
        at: at(SEEN) - (days * DAY as f64) as i64,
        told: Value::Null,
    };
    product.sold = days.iter().map(sale).collect();
    product.sales.coverage = coverage.into();
    product
}

#[test]
fn a_read_goes_on_from_the_last_one() {
    let now = at(SEEN) + 1_000;
    let before = |days: f64| at(SEEN) - (days * DAY as f64) as i64;
    let reading = |is_full| Reading {
        is_full,
        seen: at(SEEN),
        now,
    };
    let known = Some(Known {
        latest: Some(before(3.0)),
        full_after: 7,
    });
    let none = Some(Known {
        latest: None,
        full_after: 7,
    });
    let crowd: Vec<f64> = (0..25).map(|n| f64::from(n) / 25.0).collect();
    let apart: Vec<f64> = (0..25).map(f64::from).collect();
    let cut = "page-budget-truncated";
    for (name, is_full, days, coverage, known, left, latest, full_after) in [
        (
            "the first one",
            true,
            &[1.0, 2.0][..],
            "complete",
            None,
            2,
            Some(1.0),
            now + FULL_MS,
        ),
        (
            "a full one",
            true,
            &[5.0][..],
            "complete",
            known,
            1,
            Some(3.0),
            now + FULL_MS,
        ),
        (
            "a full one of a crowd",
            true,
            &crowd[..],
            cut,
            None,
            25,
            Some(0.0),
            now,
        ),
        (
            "a full one of some",
            true,
            &apart[..],
            cut,
            None,
            25,
            Some(0.0),
            now + FULL_MS,
        ),
        (
            "one that meets",
            false,
            &[1.0, 3.5, 4.5][..],
            cut,
            known,
            2,
            Some(1.0),
            7,
        ),
        (
            "one that does not",
            false,
            &[1.0, 2.0][..],
            cut,
            known,
            2,
            Some(1.0),
            now,
        ),
        (
            "one that is all",
            false,
            &[1.0, 2.0][..],
            "complete",
            known,
            2,
            Some(1.0),
            7,
        ),
        (
            "one of a card without sales",
            false,
            &[][..],
            "complete",
            none,
            0,
            None,
            7,
        ),
        (
            "one after a card without sales",
            false,
            &[1.0][..],
            cut,
            none,
            1,
            Some(1.0),
            now,
        ),
        (
            "one of a card not known",
            false,
            &[1.0][..],
            "complete",
            None,
            1,
            Some(1.0),
            now + FULL_MS,
        ),
        (
            "one with a sale to come",
            false,
            &[-1.0, 3.0][..],
            "complete",
            known,
            2,
            Some(3.0),
            7,
        ),
    ] {
        let mut product = sold(days, coverage);
        let next = reading(is_full).settle(&mut product, known).unwrap();
        assert_eq!(product.sold.len(), left, "{name}");
        let is = Known {
            latest: latest.map(before),
            full_after,
        };
        assert_eq!(next, is, "{name}");
    }
    // A row that could not be read may have been a sale, so all are read again.
    let mut product = sold(&[1.0, 3.5][..], "complete");
    product.sales.refused = 1;
    let next = reading(false).settle(&mut product, known).unwrap();
    assert_eq!(next.full_after, now);
    // Of one that was not read nothing is remembered, and what was told before is still not told again.
    let mut product = sold(&[1.0, 9.0][..], "unknown");
    assert_eq!(reading(false).settle(&mut product, known), None);
    assert_eq!(product.sold.len(), 1);
}

#[test]
fn a_check_is_of_what_was_seen_whole() {
    let (mut products, _) = read(&batch()).unwrap();
    assert_eq!(rests(&products, false), 2 * SPACING_MS * SHARE);
    // A browser's clock that is ahead keeps nothing fresh for longer.
    let named = checks(&products, at(ISSUED)).unwrap();
    assert_eq!(named, json!({ "101": ISSUED, "202": ISSUED }));
    products[0].listings.refused = 1;
    products[1].sales.coverage = "inconsistent".into();
    assert_eq!(checks(&products, at(SEEN)).unwrap(), json!({}));
    products[1].sales.coverage = "complete".into();
    for product in &mut products {
        product.sales.pages = 0;
    }
    assert_eq!(rests(&products, false), SPACING_MS * SHARE);
    assert_eq!(rests(&products, true), FIRST_DAY_WAIT_MS);
}

#[test]
fn an_answer_is_told_in_as_few_events_as_hold_it() {
    let whole = json!({ "subject": "é", "products": [] });
    let head = js::stringify(&whole).len();
    let cards = || vec![json!("aa"), json!("bb"), json!("ccccccc")];
    let sizes = |most: usize| -> Vec<usize> {
        let parts = split(&whole, cards(), most);
        let told: Vec<Value> = parts
            .iter()
            .flat_map(|part| part["products"].as_array().unwrap().clone())
            .collect();
        assert_eq!(told, cards());
        assert!(parts.iter().all(|part| part["subject"] == "é"));
        let size = |part: &Value| part["products"].as_array().unwrap().len();
        parts.iter().map(size).collect()
    };
    assert_eq!(sizes(head + 20), [3]);
    assert_eq!(sizes(head + 19), [2, 1]);
    assert_eq!(sizes(head + 9), [1, 1, 1]);
    // One that is too large by itself is for the event store to refuse.
    assert_eq!(sizes(0), [1, 1, 1]);
}
