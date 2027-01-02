use super::*;
use crate::quantity::{Offer, UPDATED};
use chase_sets_marketplace_inventory_supply_runner::listing::{CAPACITY, PAUSED, PHOTOS, SOLD};

const AT: &str = "2026-12-01T00:00:00.000Z";
const HANDLERS: &str = include_str!("../../listing-quantity-reaction.ts");
const SALE_HANDLERS: &str = include_str!("../../channel-sale-quantity-reaction.ts");
const DOMAIN: &str = include_str!("../../../../domain/domain.ts");
const FEE_LOCK: &str = include_str!("../../../../domain/fee-lock.ts");
const RUNTIME: &str = include_str!("../../../../api/runtime.ts");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "marketplace.listing-lst_1".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

const MEMBERS: [(Replay, u32, &[&str]); 3] = [
    (ORDERING, ORDERING_ORDER, &ORDERING_EVENT_TYPES),
    (INVENTORY, INVENTORY_ORDER, &INVENTORY_EVENT_TYPES),
    (REPLAY, ORDER, &SALE_EVENT_TYPES),
];

/// The members are the incumbent subscriptions as Marketplace's worker graph
/// declares them, so a change there fails here.
#[test]
fn the_replays_match_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| {
            MEMBERS
                .iter()
                .any(|(r, ..)| s["projectionName"] == json!(r.projection))
        })
        .collect();
    assert_eq!(found.len(), MEMBERS.len());
    for (replay, order, types) in MEMBERS {
        assert!(replay.valid());
        let lease = format!("projection-group:marketplace.{}", replay.projection);
        assert_eq!((replay.lease, replay.revision), (lease.as_str(), 1));
        let s = found
            .iter()
            .find(|s| s["checkpointKey"] == json!(replay.checkpoint))
            .unwrap();
        assert_eq!(s["projectionName"], json!(replay.projection));
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("reaction"));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(s["order"], json!(order));
        assert_eq!(
            s["checkpointBatchSize"],
            json!(replay.checkpoint_stride.get())
        );
        assert!(matches!(replay.cascades, Cascades::Disabled));
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["eventTypes"], json!(types));
        let handled: Vec<&String> = s["handlers"].as_object().unwrap().keys().collect();
        assert_eq!(handled.len(), types.len());
        assert!(handled.iter().all(|kind| types.contains(&kind.as_str())));
    }
}

/// Marketplace declares two replay-only reactions at revision 1. Only the orders'
/// has tables, which its reset keeps.
#[test]
fn the_context_declares_the_groups() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .collect();
    for (projection, tables, sources) in [
        (
            PROJECTION,
            OWNED_TABLES,
            &[ORDERING.source, INVENTORY.source][..],
        ),
        (REPLAY.projection, &[], &[REPLAY.source]),
    ] {
        let mut named = groups
            .iter()
            .filter(|g| g["projectionName"] == json!(projection));
        let group = named.next().unwrap();
        assert!(named.next().is_none());
        assert_eq!(group["handlerKind"], json!("reaction"));
        assert_eq!(group["resetStrategy"], json!("replay-only"));
        assert_eq!(group["ownedTables"], json!(tables));
        // Revision 1 is the default of a group that declares none.
        assert!(group.get("projectionRevision").is_none());
        assert_eq!(group["sourceContextNames"], json!(sources));
    }
}

/// The text of `source` from `from` until `until`.
fn between<'a>(source: &'a str, from: &str, until: &str) -> &'a str {
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let rest = &source[source.find(from).unwrap()..];
    match until {
        "" => rest,
        until => &rest[..rest.find(until).unwrap()],
    }
}

/// The incumbent's rules this crate repeats, as they were when it was written.
#[test]
fn the_rules_are_the_incumbents_text() {
    for (source, from, until, expected) in [
        (
            HANDLERS,
            "function orderedListings(",
            "",
            0x6671_5dac_4299_60c0,
        ),
        (
            SALE_HANDLERS,
            "export function buildChannelSaleQuantityReactionHandlers(",
            "",
            0x86c7_3b7d_5035_e405,
        ),
        (
            DOMAIN,
            "function countsOrders(",
            "export function assertNativeListingCommand(",
            0xddd2_824f_623f_a87d,
        ),
        (
            DOMAIN,
            "    case \"SellListingQuantity\": {",
            "    case \"EndChannelInboundDark\":",
            0xd0bc_1783_3c70_74c5,
        ),
        (
            FEE_LOCK,
            "function sameMoneyAmount(",
            "export function assertFeeLockTranchesPreserved(",
            0x7a7b_420a_b8f8_e8d8,
        ),
        (
            FEE_LOCK,
            "export function splitNewestFeeLockUnits(",
            "export function currentMarketplaceListingFeeLock(",
            0x98f1_f8b6_fa38_447e,
        ),
        (
            RUNTIME,
            "function unitsThatFit(",
            "function createMarketplaceSystemContext(",
            0x48c0_5523_fa5c_d43b,
        ),
        (
            RUNTIME,
            "      } else if (command.type === \"SellListingQuantity\" ||",
            "      try {\n        const results = await appendToStreams([",
            0xb490_0b0e_8fde_6746,
        ),
        (
            RUNTIME,
            "  async function readListingQuantityUses(",
            "  async function registeredInventoryListingIds(",
            0xc484_5130_c3ae_9805,
        ),
    ] {
        let source = source.replace('\r', "");
        let text = between(&source, from, until);
        let hash = text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash: u64, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        });
        assert_eq!(hash, expected, "{from} {hash:#x}");
    }
}

fn line(listing: &str, item: &str, quantity: i64) -> Value {
    json!({ "listingId": listing, "inventoryItemId": item, "quantity": quantity })
}

fn request(id: &str, item: &str) -> Value {
    json!({ "reservationRequestId": id, "inventoryItemId": item })
}

fn takes(request: &str, listing: &str, units: i64) -> Value {
    json!({ "reservationRequestId": request, "listingId": listing, "units": units })
}

#[test]
fn an_order_takes_each_listings_units_under_its_items_request() {
    let order = json!({
        "orderId": "ord_1",
        "lines": [
            line("lst_1", "inv_1", 1),
            line("lst_2", "inv_2", 2),
            line("lst_1", "inv_1", 3),
            // Lines that name no listing, or an item nothing was reserved of.
            { "inventoryItemId": "inv_1", "quantity": 1 },
            line("", "inv_1", 1),
            line("lst_3", "inv_3", 1),
            { "listingId": "lst_4", "quantity": 1 },
        ],
        "reservationRequests": [
            request("res_0", "inv_1"),
            request("res_2", "inv_2"),
            request("res_1", "inv_1"),
        ],
    });
    let listings = ordered(&fact(ORDERED, order)).unwrap();
    assert_eq!(
        listings,
        json!([takes("res_1", "lst_1", 4), takes("res_2", "lst_2", 2)])
    );
    assert_eq!(
        reserved(&listings, Some("res_2")).unwrap(),
        [("lst_2".to_owned(), json!(2))]
    );
    assert_eq!(reserved(&listings, Some("res_9")).unwrap(), []);
}

#[test]
fn an_order_without_lines_takes_nothing_and_one_without_requests_is_refused() {
    let none = json!({ "orderId": "ord_1", "reservationRequests": [] });
    assert_eq!(ordered(&fact(ORDERED, none)), Ok(json!([])));
    for refused in [
        json!({ "orderId": "ord_1", "lines": [] }),
        json!({ "orderId": "ord_1", "lines": [null], "reservationRequests": [] }),
        json!({ "orderId": "ord_1", "lines": [], "reservationRequests": [null] }),
    ] {
        assert_eq!(ordered(&fact(ORDERED, refused)), Err(Stop::Poison));
    }
    for odd in [
        json!([]),
        json!({ "orderId": "ord_1", "lines": {}, "reservationRequests": [] }),
        json!({
            "lines": [{ "listingId": "lst_1", "inventoryItemId": "inv_1", "quantity": {} }],
            "reservationRequests": [request("res_1", "inv_1")],
        }),
    ] {
        assert_eq!(ordered(&fact(ORDERED, odd)), Err(Stop::Stall));
    }
}

#[test]
fn only_a_cancelled_order_gives_units_back() {
    let released = |reason: Value| {
        let data = json!({
            "orderId": "ord_1",
            "reservationRequestId": "res_1",
            "holdId": "hold_1",
            "releaseReason": reason,
        });
        let row = fact(RELEASED, data);
        reservation(&row).unwrap().map(|reservation| {
            assert_eq!(reservation.order, Some("ord_1"));
            assert_eq!(reservation.request, Some("res_1"));
            assert_eq!(reservation.hold, Some("hold_1"));
            reservation.sold
        })
    };
    assert_eq!(released(json!("order-cancelled")), Some(false));
    assert_eq!(released(json!("payment-deadline")), Some(false));
    for reason in [json!("superseded"), json!("manual"), Value::Null] {
        assert_eq!(released(reason), None);
    }
    let confirmed = fact(CONFIRMED, json!({ "orderId": "ord_1", "holdId": {} }));
    assert_eq!(reservation(&confirmed), Err(Stop::Stall));
}

#[test]
fn a_channel_sale_is_a_stock_change_that_names_its_listing() {
    let sold = |delta: Value, sale: Value| {
        let data = json!({ "itemId": "inv_1", "quantityDelta": delta, "channelSale": sale });
        fact(ADJUSTED, data)
    };
    let named = json!({ "saleId": "sale_1", "listingId": "lst_1" });
    let row = sold(json!(-2), named.clone());
    let expected = Sale {
        item: "inv_1",
        listing: "lst_1",
        id: "sale_1",
        units: json!(2),
        at: AT,
    };
    assert_eq!(sale(&row).unwrap(), Some(expected));
    let mut timed = named.clone();
    timed["soldAt"] = json!("2026-11-30T00:00:00.000Z");
    let row = sold(json!(-1), timed);
    assert_eq!(sale(&row).unwrap().unwrap().at, "2026-11-30T00:00:00.000Z");
    for none in [
        sold(json!(2), named.clone()),
        sold(json!(0), named.clone()),
        sold(json!(-2), Value::Null),
    ] {
        assert_eq!(sale(&none), Ok(None));
    }
    for odd in [
        sold(json!({}), named.clone()),
        sold(json!(-1), json!({ "saleId": "sale_1" })),
        fact(ADJUSTED, json!([])),
    ] {
        assert_eq!(sale(&odd), Err(Stop::Stall));
    }
}

#[test]
fn a_cancellation_names_its_sale_and_the_stock_change() {
    let told = json!({
        "eventVersion": 1,
        "saleId": "sale_1",
        "accountId": "acc_1",
        "inventoryItemId": "inv_1",
        "listingId": "lst_1",
        "stockChange": { "eventId": "evt_7", "globalPosition": "42" },
    });
    let expected = Cancellation {
        sale: "sale_1",
        item: "inv_1",
        listing: "lst_1",
        change: "evt_7",
        position: 42,
    };
    let row = fact(CANCELLED, told.clone());
    assert_eq!(cancellation(&row), Ok(Some(expected)));
    assert_eq!(sale(&row), Ok(None));
    assert_eq!(cancellation(&fact(ADJUSTED, told.clone())), Ok(None));
    for (member, value) in [
        ("saleId", Value::Null),
        ("inventoryItemId", json!(1)),
        ("stockChange", Value::Null),
        (
            "stockChange",
            json!({ "eventId": "evt_7", "globalPosition": "4.2" }),
        ),
    ] {
        let mut odd = told.clone();
        odd[member] = value;
        assert_eq!(cancellation(&fact(CANCELLED, odd)), Err(Stop::Stall));
    }
}

fn lock(schedule: &str, units: i64) -> Value {
    json!({
        "unitCount": units,
        "terms": {
            "marketplaceSalesFeePercentageBps": 500,
            "marketplaceSalesFeeFixedAmount": "0.00",
            "marketplaceSalesFeeCapAmount": null,
            "shippingAllowancePercentageBps": 0,
            "termsScheduleId": schedule,
            "termsAgreementId": null,
            "termsResolvedAt": AT,
        },
        "marketplaceSalesFeeUnitAmount": "0.50",
        "sellerNetUnitAmount": "9.50",
        "feeQuoteFingerprint": format!("10.00|0.50|9.50|0|{schedule}|"),
    })
}

/// A listing on sale that offers the units of `locks`, and what came after.
fn offer(extra: Value, locks: Vec<Value>, after: &[(&str, Value)]) -> Offer {
    let cap: i64 = locks
        .iter()
        .map(|lock| lock["unitCount"].as_i64().unwrap())
        .sum();
    let mut created = json!({
        "listingId": "lst_1",
        "accountId": "acc_1",
        "inventoryItemId": "inv_1",
        "priceAmount": "10.00",
        "quantityCap": cap,
        "feeLocks": locks,
    });
    for (key, value) in extra.as_object().unwrap() {
        created[key] = value.clone();
    }
    let mut history = vec![
        fact("marketplace.listing.created", created),
        fact("marketplace.listing.published", json!({})),
    ];
    history.extend(
        after
            .iter()
            .map(|(kind, payload)| fact(kind, payload.clone())),
    );
    for (at, event) in history.iter_mut().enumerate() {
        event.version = i64::try_from(at).unwrap() + 1;
    }
    Offer::fold(history, "lst_1").unwrap().unwrap()
}

/// What a channel-only creation records besides the rest: it is refused in part.
fn channel_only() -> Value {
    let mut data = json!({
        "schemaVersion": 2,
        "publicationScope": "channel-only",
        "nativeVisibility": "disabled",
        "nativeFeeState": "not-enrolled",
        "shippingAllowancePercentageBps": 0,
        "evidence": [],
    });
    for key in [
        "catalogItemId",
        "productId",
        "itemLanguageCode",
        "itemTitle",
        "itemSubtitle",
        "selectedOptions",
        "productSummary",
        "productMeasureSnapshot",
        "gradedCard",
        "storageLocationName",
        "shipFromCode",
        "shipFromAddress",
        "priceCurrencyCode",
        "marketplaceSalesFeeUnitAmount",
        "sellerNetUnitAmount",
        "termsScheduleId",
        "termsAgreementId",
        "termsResolvedAt",
        "feeQuoteFingerprint",
        "purchaseLimits",
        "evidenceRequirements",
    ] {
        data[key] = Value::Null;
    }
    data
}

fn two_terms() -> Vec<Value> {
    vec![lock("cts_1", 2), lock("cts_2", 2)]
}

#[test]
fn an_order_takes_the_newest_units_first_and_gives_them_back() {
    let offer = offer(json!({}), two_terms(), &[]);
    let sold = offer.sell("ord_1", &json!(3)).unwrap();
    let [(UPDATED, data)] = sold.as_slice() else {
        panic!("units are left");
    };
    assert_eq!(data["quantityCap"], json!(1));
    assert_eq!(data["feeLocks"], json!([lock("cts_1", 1)]));
    assert_eq!(data["termsScheduleId"], json!("cts_1"));
    assert_eq!(
        data["quantityUse"],
        json!({
            "orderId": "ord_1",
            "change": "sold",
            "units": 3,
            "feeLocks": [lock("cts_1", 1), lock("cts_2", 2)],
        })
    );

    let next = offer.after(&sold).unwrap();
    assert_eq!(next.version(), offer.version() + 1);
    assert_eq!(next.sell("ord_1", &json!(3)).unwrap(), []);
    let back = next.give_back("ord_1", &[], 4).unwrap();
    assert_eq!(back[0].1["quantityCap"], json!(4));
    // Units on the same terms join.
    assert_eq!(back[0].1["feeLocks"], json!(two_terms()));
    let next = next.after(&back).unwrap();
    assert_eq!(next.give_back("ord_1", &[], 4).unwrap(), []);
    assert_eq!(next.give_back("ord_9", &[], 4).unwrap(), []);
}

#[test]
fn the_last_units_sell_a_listing_out_and_its_own_pause_stays() {
    let paused = |reason: &str| (PAUSED, json!({ "reason": reason }));
    let removed = ("marketplace.listing.auto-unlisted", json!({}));
    for (after, kept, then) in [
        (vec![], None, CAPACITY),
        (vec![paused(CAPACITY)], None, CAPACITY),
        (vec![paused("seller")], Some("seller"), "seller"),
        (vec![removed], Some("seller"), "seller"),
    ] {
        let offer = offer(json!({}), two_terms(), &after);
        let sold = offer.sell("ord_1", &json!(9)).unwrap();
        let [(PAUSED, data)] = sold.as_slice() else {
            panic!("nothing is left");
        };
        assert_eq!(data["reason"], json!(SOLD));
        assert_eq!(data.get("reasonBeforeSold"), kept.map(Value::from).as_ref());
        // Only what it had is used up.
        assert_eq!(data["quantityUse"]["units"], json!(4));
        assert_eq!(data["quantityUse"]["feeLocks"], json!(two_terms()));

        let next = offer.after(&sold).unwrap();
        assert!(next.listing.sold_out());
        assert_eq!(next.sell("ord_2", &json!(1)).unwrap(), []);
        let back = next.give_back("ord_1", &[], 4).unwrap();
        let [(UPDATED, cap), (PAUSED, pause)] = back.as_slice() else {
            panic!("the listing goes on with a pause");
        };
        assert_eq!(cap["quantityCap"], json!(4));
        assert_eq!(pause, &json!({ "reason": then }));
        let returned = next.after(&back).unwrap();
        assert_eq!(
            next.returns_to_sale(&returned, &[], 4),
            then == CAPACITY,
            "{after:?}"
        );
        assert!(!next.returns_to_sale(&returned, &[1], 4));
    }
}

#[test]
fn units_another_listing_offers_already_stay_away() {
    let on_sale = offer(json!({}), two_terms(), &[]);
    let sold = on_sale.sell("ord_1", &json!(3)).unwrap();
    let next = on_sale.after(&sold).unwrap();
    let offers = |others: &[i64], supply| {
        let back = next.give_back("ord_1", others, supply).unwrap();
        back.first().map(|(_, data)| data["quantityCap"].clone())
    };
    assert_eq!(offers(&[], 2), Some(json!(4)));
    assert_eq!(offers(&[2], 6), Some(json!(4)));
    assert_eq!(offers(&[2], 5), Some(json!(3)));
    assert_eq!(offers(&[2], 3), None);
    assert_eq!(offers(&[9], 3), None);
}

#[test]
fn a_listing_that_waits_for_photos_gives_its_units_back_as_far_as_they_fit() {
    let waits = (PAUSED, json!({ "reason": PHOTOS }));
    let waiting = offer(json!({}), two_terms(), &[waits]);
    let sold = waiting.sell("ord_1", &json!(3)).unwrap();
    let next = waiting.after(&sold).unwrap();
    assert!(next.listing.paused_for(PHOTOS));
    let offers = |others: &[i64], supply| {
        let back = next.give_back("ord_1", others, supply).unwrap();
        back.first().map(|(_, data)| data["quantityCap"].clone())
    };
    assert_eq!(offers(&[2], 6), Some(json!(4)));
    assert_eq!(offers(&[2], 5), Some(json!(3)));
    assert_eq!(offers(&[2], 3), None);

    // Sold out, it waits for photos again and has to fit whole.
    let sold = waiting.sell("ord_1", &json!(4)).unwrap();
    assert_eq!(sold[0].1["reasonBeforeSold"], json!(PHOTOS));
    let next = waiting.after(&sold).unwrap();
    let back = next.give_back("ord_1", &[2], 5).unwrap();
    let returned = next.after(&back).unwrap();
    assert_eq!(returned.listing.cap, 4);
    assert!(returned.listing.paused_for(PHOTOS));
    assert!(!next.returns_to_sale(&returned, &[], 4));
    assert!(next.overfills(&returned, &[2], 5));
    assert!(!next.overfills(&returned, &[2], 6));
    // One listing alone offers what is left.
    assert!(!next.overfills(&returned, &[], 1));
    assert!(next.overfills(&returned, &[], 0));
    // One that was not sold out is not paused for it.
    assert!(!waiting.overfills(&returned, &[2], 5));
}

#[test]
fn units_come_back_at_the_price_of_now() {
    let on_sale = offer(json!({}), two_terms(), &[]);
    let sold = on_sale.sell("ord_1", &json!(2)).unwrap();
    let mut history = on_sale.after(&sold).unwrap().history;
    let mut priced = history[0].clone();
    priced.kind = "marketplace.listing.price-updated".into();
    priced.version = 4;
    priced.payload = json!({ "priceAmount": "20.00", "feeLocks": [lock("cts_1", 2)] });
    history.push(priced);
    let next = Offer::fold(history, "lst_1").unwrap().unwrap();
    let back = next.give_back("ord_1", &[], 9).unwrap();
    assert_eq!(back[0].1["sellerNetUnitAmount"], json!("19.00"));
    assert_eq!(back[0].1["marketplaceSalesFeeUnitAmount"], json!("1.00"));
}

#[test]
fn orders_use_up_only_a_quantity_a_seller_typed() {
    let withdrawn = ("marketplace.listing.withdrawn", json!({}));
    for (extra, after) in [
        (json!({ "followsStock": true }), vec![]),
        (channel_only(), vec![]),
        (json!({}), vec![withdrawn]),
    ] {
        let offer = offer(extra, two_terms(), &after);
        assert_eq!(offer.sell("ord_1", &json!(1)).unwrap(), []);
    }
    assert!(Offer::fold(vec![], "lst_1").unwrap().is_none());
}

#[test]
fn only_its_seller_sets_a_quantity() {
    let day = |day: u8| format!("2026-12-{day:02}T00:00:00.000Z");
    let mut listed = offer(json!({}), two_terms(), &[]);
    listed.history[0].recorded_at = day(5);
    let set_since = |offer: &Offer, at: &str| offer.set_since(at).unwrap();
    assert!(set_since(&listed, &day(4)));
    assert!(!set_since(&listed, &day(5)));
    assert!(!set_since(&listed, &day(6)));

    // What an order takes and gives back is not the seller's.
    let mut next = listed
        .after(&listed.sell("ord_1", &json!(1)).unwrap())
        .unwrap();
    next.history.last_mut().unwrap().recorded_at = day(7);
    assert!(!set_since(&next, &day(6)));
    let mut typed = next.history[2].clone();
    typed.payload.as_object_mut().unwrap().remove("quantityUse");
    typed.recorded_at = day(9);
    next.history.push(typed);
    assert!(set_since(&next, &day(8)));
    assert!(!set_since(&next, &day(9)));
}

/// By the order in the listing's stream, whatever the times say.
#[test]
fn a_quantity_set_after_a_sale_keeps_its_units_away() {
    let listed = offer(json!({}), two_terms(), &[]);
    assert!(!listed.set_since_sold("sale_1"));
    let first = listed.sell("sale_1", &json!(1)).unwrap();
    let sold = listed.after(&first).unwrap();
    let more = sold.sell("sale_2", &json!(1)).unwrap();
    let mut next = sold.after(&more).unwrap();
    assert!(!next.set_since_sold("sale_1"));
    let mut typed = next.history[2].clone();
    typed.payload.as_object_mut().unwrap().remove("quantityUse");
    next.history.insert(3, typed);
    assert!(next.set_since_sold("sale_1"));
    assert!(!next.set_since_sold("sale_2"));
    assert!(!next.set_since_sold("sale_9"));
}

#[test]
fn units_that_are_none_and_locks_that_miss_some_are_refused() {
    let whole = offer(json!({}), two_terms(), &[]);
    for units in [json!(0), json!(-1), json!(1.5), json!("1"), Value::Null] {
        assert_eq!(whole.sell("ord_1", &units), Err(Stop::Poison), "{units}");
    }
    let short = offer(json!({ "quantityCap": 9 }), two_terms(), &[]);
    assert_eq!(short.sell("ord_1", &json!(5)), Err(Stop::Poison));
}
