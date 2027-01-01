use super::*;

const LEASE: &str = "0aa1b2c3-d4e5-4f60-ab12-0123456789ab";

fn digest(of: &str) -> String {
    of.repeat(64)
}

fn sent(result: Value) -> Value {
    json!({ "inboundKind": KIND, "lease": LEASE, "result": result })
}

fn told(result: &Value) -> Option<Told> {
    Read::of(&sent(result.clone()), 100).map(|read| read.told)
}

/// The same with one part of it otherwise, which `/` leads to. No value takes it out.
fn with(value: &Value, place: &str, is: Option<Value>) -> Value {
    let mut value = value.clone();
    let (of, name) = place.rsplit_once('/').unwrap();
    let of = value.pointer_mut(of).unwrap().as_object_mut().unwrap();
    match is {
        Some(is) => of.insert(name.into(), is),
        None => of.remove(name),
    };
    value
}

fn page() -> Value {
    json!({
        "kind": "page",
        "seller": digest("a"),
        "references": ["A-1", "A-2", "A-1"],
        "signatures": [digest("b"), null, digest("c")],
        "total": 7,
    })
}

pub fn detail() -> Value {
    json!({
        "kind": "detail",
        "seller": digest("a"),
        "order": {
            "orderNumber": "A-1",
            "soldAt": "2026-12-30T10:00:00.5-05:00",
            "status": "ready",
            "lines": [
                { "productId": "7", "skuId": "70", "quantity": 1, "unitPriceAmount": "1.50" },
                { "productId": "7", "skuId": "70", "quantity": 2, "unitPriceAmount": "1.50" },
            ],
            "gross": 450,
            "fees": null,
            "shipping": 131,
            "refund": 0,
        },
        "shipping": {
            "type": "Standard (7-10 days)",
            "shipTo": {
                "name": "A Buyer", "line1": "1 Road", "city": "Town", "state": "NY", "postalCode": "10001",
                "country": "US",
            },
        },
    })
}

#[test]
fn an_answer_names_its_lease() {
    let whole = sent(json!({ "kind": "missing" }));
    assert_eq!(
        Read::of(&whole, 0),
        Some(Read {
            lease: LEASE.into(),
            told: Told::Missing
        })
    );
    for (place, is) in [
        ("/more", Some(json!(1))),
        ("/lease", None),
        ("/lease", Some(json!(LEASE.to_uppercase()))),
        ("/lease", Some(json!(LEASE.replace("-4f60", "-5f60")))),
        ("/lease", Some(json!(LEASE.replace("-ab12", "-cb12")))),
        ("/lease", Some(json!(LEASE.replace('-', "0")))),
        ("/lease", Some(json!(&LEASE[1..]))),
        ("/result", None),
        ("/result", Some(json!([]))),
        ("/result/kind", Some(json!("gone"))),
        ("/result/seller", Some(json!(digest("a")))),
    ] {
        assert_eq!(Read::of(&with(&whole, place, is), 100), None, "{place}");
    }
}

#[test]
fn a_page_is_a_list_of_orders() {
    let Some(Told::Page(read)) = told(&page()) else {
        panic!("a page");
    };
    assert_eq!((read.size(), read.total), (3, 7));
    // Each once, and as it was told last.
    let looks = format!("{{{},NULL}}", digest("c"));
    assert_eq!(read.lists(), ["{\"A-1\",\"A-2\"}".to_owned(), looks]);
    let plain = with(&page(), "/signatures", None);
    let Some(Told::Page(plain)) = told(&plain) else {
        panic!("a page");
    };
    assert_eq!(plain.lists()[1], "{NULL,NULL}");
    assert_eq!(
        Read::of(&sent(page()), 2),
        None,
        "more than the policy allows"
    );
    assert!(told(&with(&page(), "/total", Some(json!(3.0)))).is_some());
    let many = |count: usize| json!(vec!["A"; count]);
    let long = with(
        &with(&page(), "/signatures", None),
        "/total",
        Some(json!(26)),
    );
    assert!(told(&with(&long, "/references", Some(many(25)))).is_some());
    assert_eq!(told(&with(&long, "/references", Some(many(26)))), None);
    for (place, is) in [
        ("/order", json!(null)),
        ("/seller", json!(digest("A"))),
        ("/seller", json!("a")),
        ("/seller", json!(null)),
        ("/references", json!({})),
        ("/references", json!(["A-1", "A-2", 3])),
        ("/references", json!(["A-1", "A-2", "-"])),
        ("/references", json!(["A-1", "A-2", ""])),
        ("/references", json!(["A-1", "A-2", "a b"])),
        ("/references", json!(["A-1", "A-2", "1".repeat(129)])),
        ("/signatures", json!(null)),
        ("/signatures", json!([null, null])),
        ("/signatures", json!([null, null, "b"])),
        ("/signatures", json!([null, null, 1])),
        ("/total", json!(2)),
        ("/total", json!(1_000_001)),
        ("/total", json!(7.5)),
        ("/total", json!("7")),
    ] {
        assert_eq!(
            told(&with(&page(), place, Some(is.clone()))),
            None,
            "{place}: {is}"
        );
    }
}

#[test]
fn an_order_is_whole() {
    let Some(Told::Detail(read)) = told(&detail()) else {
        panic!("an order");
    };
    assert_eq!(
        (&*read.number, read.status, read.lines),
        ("A-1", "ready", 2)
    );
    assert_eq!(read.shipping_cost, 131);
    assert_eq!(
        Read::of(&sent(detail()), 1),
        None,
        "more than the policy allows"
    );
    for (place, is) in [
        ("/shipping", None),
        ("/shipping", Some(json!(null))),
        ("/shipping/shipTo", Some(json!(null))),
        ("/order/lines", Some(json!([]))),
        ("/order/soldAt", Some(json!("2024-02-29T00:00:00Z"))),
        ("/order/refund", Some(json!(999_999_999_999_i64))),
    ] {
        let is_told = told(&with(&detail(), place, is.clone())).is_some();
        assert!(is_told, "{place}: {is:?}");
    }
    for (place, is) in [
        ("/references", Some(json!([]))),
        ("/order", None),
        ("/order/more", Some(json!(1))),
        ("/order/orderNumber", Some(json!("-"))),
        ("/order/soldAt", Some(json!("2026-02-29T00:00:00Z"))),
        ("/order/soldAt", Some(json!("0000-02-29T00:00:00Z"))),
        ("/order/soldAt", Some(json!("2026-02-01"))),
        ("/order/status", Some(json!("Ready to Ship"))),
        ("/order/status", None),
        // How it ships is told only of an order that waits for it.
        ("/order/status", Some(json!("shipped"))),
        ("/order/lines", None),
        ("/order/lines", Some(json!([{}]))),
        ("/order/gross", None),
        ("/order/gross", Some(json!(1.5))),
        ("/order/fees", Some(json!(-1))),
        ("/order/refund", Some(json!(1_000_000_000_000_i64))),
        ("/order/shipping", Some(json!("1"))),
        ("/shipping/more", Some(json!(1))),
        ("/shipping/type", None),
        ("/shipping/type", Some(json!(""))),
        ("/shipping/type", Some(json!(" Standard"))),
        ("/shipping/type", Some(json!("Standard  post"))),
        ("/shipping/type", Some(json!("Standard\npost"))),
        ("/shipping/type", Some(json!("s".repeat(129)))),
        ("/shipping/shipTo", None),
        ("/shipping/shipTo/country", Some(json!("us"))),
        ("/shipping/shipTo/name", Some(json!(" "))),
        ("/shipping/shipTo/more", Some(json!("1"))),
    ] {
        assert_eq!(
            told(&with(&detail(), place, is.clone())),
            None,
            "{place}: {is:?}"
        );
    }
}

#[test]
fn what_is_no_answer_is_followed_by_a_rest() {
    for (word, rests, is_answer) in [
        ("missing", 0, true),
        ("unreadable", 10_000, false),
        ("unavailable", 60_000, false),
        ("sign-in", 10_000, false),
        ("wrong-seller", 10_000, false),
    ] {
        let told = told(&json!({ "kind": word })).unwrap();
        assert_eq!(
            (told.word(), told.rests(), told.is_answer()),
            (word, rests, is_answer)
        );
    }
    assert_eq!(told(&page()).unwrap().rests(), 0);
    assert_eq!(told(&detail()).unwrap().rests(), 0);
}

#[test]
fn a_page_begins_before_the_last_one_ended() {
    for (size, is) in [(1, 11), (2, 11), (4, 12), (10, 15), (25, 30)] {
        assert_eq!(next(10, size), is, "{size}");
    }
}

#[test]
fn a_list_goes_on_to_its_end() {
    let listing = Scan {
        is_listing: true,
        failures: 2,
        ..Scan::default()
    };
    for (offset, size, total, goes_on_at, has_gap) in [
        (0, 25, 26, Some(20), false),
        (0, 25, 25, None, false),
        (20, 6, 26, None, false),
        (0, 0, 0, None, false),
        (20, 0, 26, None, true),
    ] {
        let mut scan = Scan {
            offset,
            ..listing.clone()
        };
        scan.listed(size, total);
        assert_eq!(scan.is_listing.then_some(scan.offset), goes_on_at);
        assert_eq!(
            (scan.has_gap, scan.failures, scan.last_total),
            (has_gap, 0, Some(total))
        );
    }
}

#[test]
fn a_page_that_is_not_there_is_passed_in_the_end() {
    let mut scan = Scan {
        is_listing: true,
        last_total: Some(50),
        ..Scan::default()
    };
    assert!(!scan.passes(false));
    assert!(!scan.passes(false));
    assert_eq!((scan.offset, scan.has_gap), (0, false));
    assert!(scan.passes(false));
    assert_eq!((scan.offset, scan.has_gap, scan.failures), (20, true, 0));
    assert!(scan.passes(true));
    assert!(scan.is_listing);
    assert!(scan.passes(true));
    assert_eq!((scan.offset, scan.is_listing), (60, false));
    // One more page is looked at where nobody knows how many there are.
    let mut first = Scan {
        is_listing: true,
        ..Scan::default()
    };
    assert!(first.passes(true) && first.is_listing);
    assert!(first.passes(true) && !first.is_listing);
}

#[test]
fn a_list_of_new_orders_begins_again_where_its_time_was_taken_away() {
    let scan = |new_due| Scan {
        is_new: true,
        new_due,
        ..Scan::default()
    };
    for (due, size, total, offset, due_then, is_read) in [
        (Some(9), 25, 30, 20, Some(5), false),
        (Some(9), 5, 5, 0, Some(9), true),
        (Some(9), 0, 5, 0, Some(9), false),
        (None, 25, 30, 0, None, false),
        (None, 5, 5, 0, None, false),
    ] {
        let mut scan = scan(due);
        scan.listed_new(size, total, 5);
        assert_eq!(
            (scan.new_offset, scan.new_due, scan.new_read),
            (offset, due_then, is_read)
        );
    }
}
