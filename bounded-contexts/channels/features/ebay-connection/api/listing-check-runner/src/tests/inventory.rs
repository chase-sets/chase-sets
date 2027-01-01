//! What a seller has in the Inventory API, as `listing-matches.test.ts` reads it.
use super::{Asked, Kept, Reply, again, asking, links, listed, ok, with, without};
use crate::{
    Refusal,
    census::Census,
    matching::Assignment,
    offers::{Before, Checkpoint, Found, Observed, Offer, discover},
    sha256,
};
use serde_json::{Value, json};
use std::{collections::HashMap, slice::from_ref};

type Skus = HashMap<String, String>;

/// What a request asks for.
#[derive(Debug, PartialEq, Eq)]
struct About {
    /// None for the inventory itself.
    sku: Option<String>,
    offset: usize,
}

fn about(asked: &Asked) -> About {
    let (path, query) = asked.line.split_once('?').unwrap();
    let path = path.strip_prefix("GET /sell/inventory/v1").unwrap();
    let query: HashMap<_, _> = form_urlencoded::parse(query.as_bytes())
        .into_owned()
        .collect();
    assert_eq!(query["limit"], "100");
    let sku = query.get("sku").cloned();
    let known = if sku.is_some() {
        "/offer"
    } else {
        "/inventory_item"
    };
    assert_eq!(path, known);
    About {
        sku,
        offset: query["offset"].parse().unwrap(),
    }
}

/// Reads with nothing known before.
async fn on(answer: impl FnMut(&Asked) -> Reply) -> (Result<Found, Refusal>, Vec<Asked>) {
    knowing(answer, None, &[], &Skus::new(), &mut Kept::default()).await
}

async fn knowing(
    answer: impl FnMut(&Asked) -> Reply,
    resume: Option<Checkpoint>,
    links: &[Assignment],
    skus: &Skus,
    keep: &mut Kept,
) -> (Result<Found, Refusal>, Vec<Asked>) {
    let before = Before {
        resume,
        links,
        skus,
    };
    asking(answer, async |ebay| {
        discover(ebay, "token", before, keep).await
    })
    .await
}

/// Answers for the inventory and for every SKU's offers.
fn saying(items: Value, offers: Value) -> impl FnMut(&Asked) -> Reply {
    move |asked| {
        let inventory = about(asked).sku.is_none();
        ok(if inventory { &items } else { &offers })
    }
}

fn items(items: &[Value]) -> Value {
    json!({ "total": items.len(), "inventoryItems": items })
}

fn offers(offers: &[Value]) -> Value {
    json!({ "total": offers.len(), "offers": offers })
}

/// The offers of answers with status 200.
async fn read(items: Value, offers: Value) -> Result<Vec<Observed>, Refusal> {
    let (came, _) = on(saying(items, offers)).await;
    came.map(|found| found.offers)
}

async fn one(item: &Value, offer: Value) -> Observed {
    let mut found = read(items(from_ref(item)), offers(&[offer])).await.unwrap();
    assert_eq!(found.len(), 1);
    found.remove(0)
}

fn slab() -> Value {
    let [item, _] = listed();
    let descriptors = json!([
        { "name": "27501", "values": ["275010"] },
        { "name": "27502", "values": ["275020"] },
        { "name": "27503", "additionalInfo": "#001234" },
    ]);
    with(item, &json!({ "conditionDescriptors": descriptors }))
}

/// The offer with another SKU and names of its own.
fn sold_as(sku: &str, offer_id: &str, listing_id: &str) -> Value {
    let listing = json!({ "listingId": listing_id, "listingStatus": "ACTIVE" });
    let [_, offer] = listed();
    with(
        offer,
        &json!({ "sku": sku, "offerId": offer_id, "listing": listing }),
    )
}

#[tokio::test]
async fn an_offer_is_read_from_ebays_own_addresses_and_its_sku_is_kept_apart() {
    let [item, offer] = listed();
    let answer = saying(items(&[item]), offers(&[offer]));
    let (came, asked) = on(answer).await;
    let lines: Vec<_> = asked.iter().map(|asked| asked.line.as_str()).collect();
    assert_eq!(
        lines,
        [
            "GET /sell/inventory/v1/inventory_item?limit=100&offset=0",
            "GET /sell/inventory/v1/offer?sku=a+%2F%2B%23&limit=100&offset=0",
        ]
    );
    let Found { offers, skus, kept } = came.unwrap();
    let variation = sha256("a /+#");
    let known = Observed {
        offer: Offer {
            listing_id: "123".into(),
            offer_id: "900".into(),
            variation: variation.clone(),
            title: Some("Dragonite".into()),
            product: Some("567".into()),
            location: Some("store".into()),
            quantity: Some(1),
            price_usd: Some("15.00".into()),
            condition: Some("LIKE_NEW".into()),
            certificate: None,
            supported: true,
        },
        sold: None,
        sold_out: false,
        ended: false,
        // It says "LIKE_NEW", without a grader, a grade or a certificate.
        undescribed: true,
        unknown_quantity: None,
        blockers: Vec::new(),
    };
    assert_eq!(offers, [known]);
    assert_eq!(skus, Skus::from([(variation, "a /+#".into())]));
    let text = serde_json::to_string(&kept).unwrap();
    assert!(!text.contains("a /+#") && !text.contains("token"));
}

#[tokio::test]
async fn units_sold_are_read_and_no_stock_is_told_from_a_problem() {
    let read = async |listing: Value, change: Value| {
        let [item, offer] = listed();
        let listing = with(offer["listing"].clone(), &listing);
        let offer = with(with(offer, &change), &json!({ "listing": listing }));
        one(&item, offer).await
    };
    let none = || json!({});
    let sold = read(json!({ "soldQuantity": 4 }), none()).await;
    assert_eq!(
        (sold.sold, sold.sold_out, sold.offer.supported),
        (Some(4), false, true)
    );
    assert_eq!(read(none(), none()).await.sold, None);
    for unclear in [json!("4"), json!(-1), json!(1.5)] {
        assert_eq!(
            read(json!({ "soldQuantity": unclear }), none()).await.sold,
            None
        );
    }
    for status in ["ACTIVE", "OUT_OF_STOCK"] {
        let listing = json!({ "listingStatus": status });
        let gone = read(listing, json!({ "availableQuantity": 0 })).await;
        assert_eq!(
            (gone.sold_out, gone.offer.supported),
            (true, false),
            "{status}"
        );
    }
    for (listing, change) in [
        (json!({ "listingStatus": "ENDED" }), none()),
        (json!({ "listingOnHold": true }), none()),
        (none(), json!({ "format": "AUCTION" })),
        (none(), json!({ "marketplaceId": "EBAY_GB" })),
        (none(), json!({ "status": "UNPUBLISHED" })),
    ] {
        let what = format!("{listing} {change}");
        let other = read(listing, with(change, &json!({ "availableQuantity": 0 }))).await;
        assert_eq!(
            (other.sold_out, other.offer.supported),
            (false, false),
            "{what}"
        );
    }
}

#[tokio::test]
async fn a_listing_that_is_over_is_told_from_one_that_is_up_or_unclear() {
    let read = async |listing: Value, change: Value| {
        let [item, offer] = listed();
        let listing = with(offer["listing"].clone(), &listing);
        let offer = with(with(offer, &change), &json!({ "listing": listing }));
        one(&item, offer).await
    };
    let none = || json!({});
    for (listing, change, ended) in [
        (json!({ "listingStatus": "ENDED" }), none(), true),
        (json!({ "listingStatus": "EBAY_ENDED" }), none(), true),
        (none(), json!({ "status": "UNPUBLISHED" }), true),
        (none(), none(), false),
        (json!({ "listingOnHold": true }), none(), false),
        (json!({ "listingStatus": "ANOTHER" }), none(), false),
        (json!({ "listingStatus": "OUT_OF_STOCK" }), none(), false),
    ] {
        let what = format!("{listing} {change}");
        let seen = read(listing, change).await;
        assert_eq!(seen.ended, ended, "{what}");
        // Only one that is over says so, and what an earlier release kept does not.
        let mut kept = serde_json::to_value(&seen).unwrap();
        assert_eq!(kept.get("ended"), ended.then_some(&json!(true)), "{what}");
        kept.as_object_mut().unwrap().remove("ended");
        let unsaid: Observed = serde_json::from_value(kept).unwrap();
        assert!(!unsaid.ended && unsaid.offer == seen.offer, "{what}");
    }
}

fn numbered(from: usize, to: usize) -> Vec<Value> {
    (from..to)
        .map(|n| json!({ "sku": n.to_string() }))
        .collect()
}

#[tokio::test]
async fn a_total_that_changes_or_a_page_that_is_short_or_overlaps_is_no_list() {
    for (first, last, times) in [
        (
            numbered(0, 100),
            json!({ "total": 102, "inventoryItems": numbered(100, 102) }),
            2,
        ),
        (
            numbered(0, 100),
            json!({ "total": 101, "inventoryItems": numbered(99, 100) }),
            2,
        ),
        (
            numbered(1, 100),
            json!({ "total": 101, "inventoryItems": numbered(100, 102) }),
            1,
        ),
        (Vec::new(), json!({ "total": 101, "inventoryItems": [] }), 1),
    ] {
        let (came, asked) = on(|asked| {
            let first = json!({ "total": 101, "next": "more", "inventoryItems": first });
            match about(asked) {
                About { sku: Some(_), .. } => ok(&json!({ "total": 0 })),
                About { offset: 0, .. } => ok(&first),
                _ => ok(&last),
            }
        })
        .await;
        assert!(matches!(came, Err(Refusal::Incomplete)), "{last}");
        assert_eq!(asked.len(), times, "{last}");
    }
}

#[tokio::test]
async fn a_check_goes_on_after_the_last_whole_batch_while_the_inventory_is_the_same() {
    let skus = ["0", "1", "2", "3", "4"];
    let [item, _] = listed();
    let stock = skus.map(|sku| with(item.clone(), &json!({ "sku": sku })));
    let inventory = items(&stock);
    // Answers a SKU with one offer, whose id is another's when `twice`.
    let each = |inventory: &Value, lost: Option<&'static str>, twice: bool| {
        let inventory = inventory.clone();
        move |asked: &Asked| {
            let Some(sku) = about(asked).sku else {
                return ok(&inventory);
            };
            if lost == Some(sku.as_str()) {
                return None;
            }
            let id = if twice { "1" } else { &sku };
            ok(&offers(&[sold_as(&sku, id, "123")]))
        }
    };
    let nothing = Skus::new();
    let steps = |kept: &Kept| -> Vec<_> {
        let saved = kept.saved.iter();
        saved
            .map(|it| (it.checked, it.total, it.offers.len()))
            .collect()
    };
    let mut kept = Kept::default();
    let lost = each(&inventory, Some("4"), false);
    let (came, _) = knowing(lost, None, &[], &nothing, &mut kept).await;
    assert!(matches!(came, Err(Refusal::Incomplete)));
    assert_eq!(steps(&kept), [(0, 5, 0), (4, 5, 4)]);

    let resume = || Some(again(&kept.saved[1]));
    let mut more = Kept::default();
    let whole = each(&inventory, None, false);
    let (came, asked) = knowing(whole, resume(), &[], &nothing, &mut more).await;
    let found = came.unwrap().offers;
    assert_eq!(asked.len(), 2);
    let ids: Vec<_> = found.iter().map(|it| it.offer.offer_id.as_str()).collect();
    assert_eq!(ids, skus);
    assert_eq!(steps(&more), [(5, 5, 5)]);

    // An offer in two places is no answer.
    let twice = each(&inventory, None, true);
    let (came, _) = knowing(twice, resume(), &[], &nothing, &mut Kept::default()).await;
    assert!(matches!(came, Err(Refusal::Incomplete)));

    // Another inventory starts the check over.
    let mut stock = stock;
    stock.reverse();
    let mut over = Kept::default();
    let other = each(&items(&stock), None, false);
    let (came, asked) = knowing(other, resume(), &[], &nothing, &mut over).await;
    assert_eq!((came.unwrap().offers, asked.len()), (found, 6));
    assert_eq!(steps(&over), [(0, 5, 0), (4, 5, 4), (5, 5, 5)]);
}

/// The inventory in pages of a hundred.
fn in_pages(stock: &[Value]) -> impl Fn(&About) -> Value {
    move |about| {
        let end = stock.len().min(about.offset + 100);
        let mut page = json!({
            "offset": about.offset,
            "total": stock.len(),
            "inventoryItems": stock[about.offset..end],
        });
        if end < stock.len() {
            page["next"] = json!("https://invalid.example/");
        }
        page
    }
}

#[tokio::test]
async fn a_large_inventory_is_read_by_offset_and_never_by_ebays_links() {
    let stock = numbered(0, 2_500);
    let page = in_pages(&stock);
    let (came, asked) = on(|asked| {
        let about = about(asked);
        ok(&if about.sku.is_some() {
            json!({ "total": 0, "offers": [] })
        } else {
            page(&about)
        })
    })
    .await;
    assert_eq!(came.unwrap().offers, []);
    let inventory = asked.iter().filter(|asked| about(asked).sku.is_none());
    let offsets: Vec<_> = inventory.map(|asked| about(asked).offset).collect();
    assert_eq!(offsets, (0..25).map(|n| n * 100).collect::<Vec<_>>());
    assert_eq!(asked.len(), 25 + 2_500);
}

#[tokio::test]
async fn pages_are_counted_as_ebay_counts_them_and_their_size_has_either_meaning() {
    let stock = numbered(0, 201);
    // How a link writes the next page's place, and which one is asked for after it.
    type Link = fn(usize) -> String;
    let links: [(Link, usize); 6] = [
        (|n| format!("/items?limit=100&offset={n}"), 1),
        (|n| format!("/items?offset={n}&limit=100"), 1),
        (|n| format!("/items?offset=x&offset={n}"), 1),
        (|n| format!("/items?limit=100&offset={}", n * 100), 100),
        (|n| format!("/items?limit=100&my_offset={n}"), 100),
        (|n| format!("/items?limit=100&offset={n}x"), 100),
    ];
    for ((next, step), of_rows) in links.into_iter().zip([true, false].into_iter().cycle()) {
        let (came, asked) = on(|asked| {
            let about = about(asked);
            if about.sku.is_some() {
                return ok(&json!({ "total": 0 }));
            }
            let page = about.offset / step;
            let rows = &stock[page * 100..stock.len().min(page * 100 + 100)];
            let mut said = json!({
                "offset": about.offset,
                "size": if of_rows { rows.len() } else { 3 },
                "total": stock.len(),
                "inventoryItems": rows,
            });
            if page < 2 {
                said["next"] = json!(next(page + 1));
            }
            ok(&said)
        })
        .await;
        assert_eq!(came.unwrap().offers, [], "{}", next(1));
        let inventory = asked.iter().map(about).filter(|about| about.sku.is_none());
        let offsets: Vec<_> = inventory.map(|about| about.offset).collect();
        assert_eq!(offsets, [0, step, 2 * step], "{}", next(1));
    }
    let [item, offer] = listed();
    // One page is neither two items nor two pages, and offers are only counted by themselves.
    let two = with(items(from_ref(&item)), &json!({ "size": 2 }));
    let came = read(two, offers(from_ref(&offer))).await;
    assert_eq!(came, Err(Refusal::Incomplete));
    let two = ["offer-a", "offer-b"].map(|id| sold_as("a /+#", id, id));
    let two = with(offers(&two), &json!({ "size": 1 }));
    assert_eq!(read(items(&[item]), two).await, Err(Refusal::Incomplete));
}

#[tokio::test]
async fn ebays_word_that_a_sku_has_no_offer_is_taken_unless_one_is_linked() {
    let [item, _] = listed();
    let inventory = items(from_ref(&item));
    let refused = |errors: Value| json!({ "errors": errors }).to_string();
    // The number after so many that cannot be read.
    let missing = |after: usize| {
        let mut errors = vec![json!({ "errorId": "25713" }); after];
        errors.push(json!({ "errorId": 25713 }));
        refused(Value::Array(errors))
    };
    let check = async |status: u16, body: String, links: &[Assignment]| {
        let answer = |asked: &Asked| match about(asked).sku {
            None => ok(&inventory),
            Some(_) => Some((status, body.clone())),
        };
        let (nothing, mut keep) = (Skus::new(), Kept::default());
        let (came, _) = knowing(answer, None, links, &nothing, &mut keep).await;
        came.map(|found| found.offers)
    };
    for (status, body) in [(404, missing(0)), (400, missing(0)), (404, missing(4))] {
        let what = format!("{status} {body}");
        assert_eq!(check(status, body, &[]).await, Ok(Vec::new()), "{what}");
    }
    for (status, body) in [
        (404, refused(json!([{ "errorId": 25001 }]))),
        (404, "{}".into()),
        (404, "Not Found".into()),
        (404, missing(5)),
        (403, missing(0)),
        (500, missing(0)),
    ] {
        let what = format!("{status} {body}");
        let came = check(status, body, &[]).await;
        assert_eq!(came, Err(Refusal::Incomplete), "{what}");
    }
    // Where something is linked with it here, only a whole list says that it is gone.
    for (sku, expected) in [
        ("a /+#", Err(Refusal::Incomplete)),
        ("another", Ok(Vec::new())),
    ] {
        let link = linked(&sha256(sku));
        assert_eq!(check(404, missing(0), &[link]).await, expected, "{sku}");
    }
    // Neither the inventory nor a later page can be missing.
    let (came, asked) = on(|_| Some((404, missing(0)))).await;
    assert!(matches!(came, Err(Refusal::Incomplete)));
    assert_eq!(asked.len(), 1);
    let page: Vec<_> = (0..100)
        .map(|n| sold_as("a /+#", &format!("offer-{n}"), &format!("listing-{n}")))
        .collect();
    let first = json!({ "total": 101, "next": "more", "offers": page });
    let (came, asked) = on(|asked| match about(asked) {
        About { sku: None, .. } => ok(&inventory),
        About { offset: 0, .. } => ok(&first),
        _ => Some((404, missing(0))),
    })
    .await;
    assert!(matches!(came, Err(Refusal::Incomplete)));
    assert_eq!(asked.len(), 3);
}

#[tokio::test]
async fn a_condition_that_is_partly_left_out_is_shown_and_never_linked() {
    let [item, offer] = listed();
    let stating = |more: &Value| {
        let descriptors = json!([
            { "name": "27501", "values": ["275010"] },
            { "name": "27502", "values": ["275020"] },
            more,
        ]);
        with(
            item.clone(),
            &json!({ "conditionDescriptors": descriptors }),
        )
    };
    let slab = r#"["LIKE_NEW",["27501","275010"],["27502","275020"]]"#;
    let more = r#"["LIKE_NEW",["27501","275010"],["27502","275020"],["40009",""]]"#;
    for (unread, key) in [
        (json!({ "name": "27503" }), slab),
        (json!({ "name": "27503", "additionalInfo": "" }), slab),
        (json!({ "name": "27503", "values": ["1234"] }), slab),
        (json!({ "name": "40009" }), more),
        (json!({ "name": "40009", "values": [] }), more),
        (json!({ "name": "40009", "values": ["1", "2"] }), more),
        (json!({ "name": "40009", "values": [7] }), more),
    ] {
        let seen = one(&stating(&unread), offer.clone()).await.offer;
        assert_eq!(seen.condition.as_deref(), Some(key), "{unread}");
        assert_eq!(
            (seen.certificate, seen.supported),
            (None, false),
            "{unread}"
        );
    }
    // A slab without a grade it can be known by names no grade.
    let descriptors = json!([
        { "name": "27501", "values": [] },
        { "name": "27502", "values": ["275020"] },
        { "name": "27503", "additionalInfo": "1234" },
    ]);
    let ungraded = with(
        item.clone(),
        &json!({ "conditionDescriptors": descriptors }),
    );
    let seen = one(&ungraded, offer.clone()).await.offer;
    assert_eq!(
        (seen.certificate.as_deref(), seen.supported),
        (Some("1234"), false)
    );
    // One without a name, or a name given twice, leaves nothing to go by.
    for unread in [
        json!({ "values": ["275010"] }),
        json!({ "name": "27501", "values": ["275013"] }),
        json!(null),
    ] {
        let came = read(items(&[stating(&unread)]), offers(from_ref(&offer))).await;
        assert_eq!(came, Err(Refusal::Incomplete), "{unread}");
    }
}

#[tokio::test]
async fn ebays_ids_may_be_numbers_and_a_lot_size_may_say_that_there_is_no_lot() {
    let [item, offer] = listed();
    let listing = with(offer["listing"].clone(), &json!({ "listingId": 123 }));
    let numbered = with(
        offer.clone(),
        &json!({ "offerId": 900, "listing": listing }),
    );
    for lot in [
        json!({}),
        json!({ "lotSize": null }),
        json!({ "lotSize": 0 }),
        json!({ "lotSize": 1 }),
    ] {
        let read = one(&item, with(numbered.clone(), &lot)).await.offer;
        assert_eq!(
            (read.offer_id.as_str(), read.listing_id.as_str()),
            ("900", "123")
        );
        assert!(read.supported, "{lot}");
    }
    let odd = one(&item, with(numbered.clone(), &json!({ "lotSize": "1" }))).await;
    assert!(!odd.offer.supported);
    for id in [json!(0), json!(-1), json!(1.5), json!(1e16), json!(true)] {
        let offer = with(numbered.clone(), &json!({ "offerId": id }));
        let came = read(items(from_ref(&item)), offers(&[offer])).await;
        assert_eq!(came, Err(Refusal::Incomplete), "{id}");
    }
    // The same offer is the same one, whichever way its id is written.
    let twice = offers(&[offer, numbered]);
    assert_eq!(read(items(&[item]), twice).await, Err(Refusal::Incomplete));
}

#[tokio::test]
async fn more_than_a_check_can_read_is_no_list() {
    let page = json!({ "total": 5_001, "next": "more", "inventoryItems": numbered(0, 100) });
    let (came, asked) = on(|_| ok(&page)).await;
    assert!(matches!(came, Err(Refusal::Incomplete)));
    assert_eq!(asked.len(), 1);
}

#[tokio::test]
async fn an_offer_on_two_pages_is_one_and_a_listing_with_two_offers_is_none() {
    let [item, _] = listed();
    let first: Vec<_> = (0..100)
        .map(|n| sold_as("a /+#", &format!("offer-{n}"), &format!("listing-{n}")))
        .collect();
    let answer = |last: Value| {
        let (item, first) = (item.clone(), first.clone());
        move |asked: &Asked| {
            ok(&match about(asked) {
                About { sku: None, .. } => items(from_ref(&item)),
                About { offset: 0, .. } => json!({ "total": 101, "next": "more", "offers": first }),
                _ => json!({ "total": 101, "offers": [last] }),
            })
        }
    };
    let (came, _) = on(answer(first[0].clone())).await;
    assert_eq!(came.unwrap().offers.len(), 100);
    // The same offer of another listing is no repeat.
    let (came, _) = on(answer(sold_as("a /+#", "offer-0", "listing-1"))).await;
    assert!(matches!(came, Err(Refusal::Incomplete)));

    let two = ["offer-a", "offer-b"].map(|id| sold_as("a /+#", id, "listing-1"));
    let came = read(items(&[item]), offers(&two)).await;
    assert_eq!(came, Err(Refusal::Incomplete));
}

#[tokio::test]
async fn a_slab_listed_twice_stays_visible() {
    let stock = ["graded-a", "graded-b"].map(|sku| with(slab(), &json!({ "sku": sku })));
    let (came, _) = on(|asked| {
        let Some(sku) = about(asked).sku else {
            return ok(&items(&stock));
        };
        let names = [format!("offer-{sku}"), format!("listing-{sku}")];
        ok(&offers(&[sold_as(&sku, &names[0], &names[1])]))
    })
    .await;
    let found = came.unwrap().offers;
    let certificates: Vec<_> = found
        .iter()
        .map(|it| it.offer.certificate.as_deref())
        .collect();
    assert_eq!(certificates, [Some("001234"); 2]);
    let check = links::Check {
        scope: links::scope(),
        offers: &found,
        stock: &[],
        previous: None,
        census: &Census::Complete(Vec::new()),
        open: Vec::new(),
    };
    let rows = serde_json::to_value(check.scan().screen).unwrap()["rows"].clone();
    let rows = rows.as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|row| row["status"] == "duplicate"));
}

/// A link with an offer of this SKU, by its hash.
fn linked(variation: &str) -> Assignment {
    Assignment {
        link: crate::matching::Link {
            connection_id: "conn".into(),
            binding_id: "seller".into(),
            channel_listing_id: "cl".into(),
            listing_id: "listing".into(),
            inventory_item_id: "item".into(),
            external_listing_id: "123".into(),
            external_offer_id: "900".into(),
            variation: variation.into(),
        },
        managed: true,
    }
}

#[tokio::test]
async fn a_linked_offer_is_gone_only_after_a_second_look_under_its_own_sku() {
    let [item, offer] = listed();
    let variation = sha256("a /+#");
    let links = [linked(&variation)];
    let kept = |sku: &str| Skus::from([(variation.clone(), sku.to_owned())]);
    let empty = json!({ "total": 0 });
    let still = offers(&[offer]);
    let check = async |items: &Value, offers: Option<&Value>, skus: &Skus| {
        let answer = |asked: &Asked| match about(asked).sku {
            None => ok(items),
            Some(_) => offers.and_then(ok),
        };
        let mut keep = Kept::default();
        let (came, asked) = knowing(answer, None, &links, skus, &mut keep).await;
        (came.map(|found| found.offers), asked)
    };
    let known = kept("a /+#");
    let (came, asked) = check(&empty, Some(&still), &known).await;
    assert_eq!(came, Err(Refusal::Incomplete));
    let last = &asked.last().unwrap().line;
    assert_eq!(
        last,
        "GET /sell/inventory/v1/offer?sku=a+%2F%2B%23&limit=100&offset=0"
    );
    // A link from before SKUs were kept ends with a complete list, not with another.
    let (came, asked) = check(&empty, Some(&still), &Skus::new()).await;
    assert_eq!((came, asked.len()), (Ok(Vec::new()), 1));
    let short = json!({ "total": 2, "inventoryItems": [item.clone()] });
    let (came, _) = check(&short, Some(&still), &Skus::new()).await;
    assert_eq!(came, Err(Refusal::Incomplete));
    // One that is still there needs no second look.
    let (came, asked) = check(&items(&[item]), Some(&still), &Skus::new()).await;
    assert_eq!((came.unwrap().len(), asked.len()), (1, 2));
    let (came, asked) = check(&empty, Some(&still), &kept("another")).await;
    assert_eq!((came, asked.len()), (Err(Refusal::Incomplete), 1));
    for unclear in [
        json!({ "total": 1, "offers": [] }),
        json!({ "total": 1, "offers": [{ "sku": "foreign", "status": "UNPUBLISHED" }] }),
        json!({ "total": 0, "offers": null }),
        json!({}),
    ] {
        let (came, _) = check(&empty, Some(&unclear), &known).await;
        assert_eq!(came, Err(Refusal::Incomplete), "{unclear}");
    }
    let (came, _) = check(&empty, None, &known).await;
    assert_eq!(came, Err(Refusal::Incomplete));
    let (came, asked) = check(&empty, Some(&empty), &known).await;
    assert_eq!((came, asked.len()), (Ok(Vec::new()), 2));
}

#[tokio::test]
async fn pages_that_are_not_whole_are_refused() {
    let [item, offer] = listed();
    let (stock, sale) = (items(from_ref(&item)), offers(from_ref(&offer)));
    let linked = json!({ "next": "https://example.invalid/" });
    let foreign = with(offer.clone(), &json!({ "sku": "foreign" }));
    for (items, offers) in [
        (with(stock.clone(), &json!({ "total": 2 })), sale.clone()),
        (stock.clone(), with(sale.clone(), &linked)),
        (items(&[item.clone(), item]), sale.clone()),
        (stock.clone(), offers(&[offer.clone(), offer])),
        (stock.clone(), offers(&[foreign])),
        (stock.clone(), with(sale.clone(), &json!({ "size": 0 }))),
        (stock.clone(), with(sale, &json!({ "offset": 1 }))),
        (stock, json!({})),
    ] {
        let what = format!("{items} {offers}");
        assert_eq!(
            read(items, offers).await,
            Err(Refusal::Incomplete),
            "{what}"
        );
    }
    assert_eq!(read(json!({ "total": 0 }), json!({})).await, Ok(Vec::new()));
    let (came, asked) = on(|_| Some((500, "{}".into()))).await;
    assert!(matches!(came, Err(Refusal::Incomplete)));
    assert_eq!(asked.len(), 1);
}

#[tokio::test]
async fn other_formats_and_unclear_slabs_are_shown_but_not_supported() {
    let [item, offer] = listed();
    let held = with(offer["listing"].clone(), &json!({ "listingOnHold": true }));
    for change in [
        json!({ "format": "AUCTION" }),
        json!({ "marketplaceId": "EBAY_CA" }),
        json!({ "listing": held }),
        json!({ "lotSize": 2 }),
        json!({ "pricingSummary": { "price": { "currency": "EUR", "value": "15.00" } } }),
        json!({ "pricingSummary": null }),
    ] {
        let read = one(&item, with(offer.clone(), &change)).await;
        assert!(!read.offer.supported, "{change}");
    }
    let whole = one(&slab(), offer.clone()).await.offer;
    assert_eq!(
        (whole.certificate.as_deref(), whole.supported),
        (Some("001234"), true)
    );
    let two = with(offer.clone(), &json!({ "availableQuantity": 2 }));
    assert!(!one(&slab(), two).await.offer.supported);
    let mut unnumbered = slab();
    unnumbered["conditionDescriptors"]
        .as_array_mut()
        .unwrap()
        .pop();
    assert!(!one(&unnumbered, offer.clone()).await.offer.supported);
    // An offer that was never published is not shown.
    let draft = without(with(offer, &json!({ "status": "UNPUBLISHED" })), "listing");
    let came = read(items(&[item]), offers(&[draft])).await;
    assert_eq!(came, Ok(Vec::new()));
}
