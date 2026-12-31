use super::*;
use crate::follower::Follower;
use crate::terms::{Account, Cents, Policy, Unquoted, requote, tranche};
use serde_json::json;

const AT: &str = "2026-12-24T08:00:00.000Z";

fn fact(stream: &str, kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn listing(kind: &str, payload: Value) -> Fact {
    let kind = format!("marketplace.listing.{kind}");
    fact("marketplace.listing-lst_1", &kind, payload)
}

/// Each member is the incumbent subscription as Marketplace's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_members_match_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let runners = contract["runners"].as_array().unwrap();
    let found: Vec<&Value> = runners
        .iter()
        .filter(|s| s["projectionName"] == PROJECTION)
        .collect();
    assert_eq!(found.len(), 2);
    for (s, member) in found.into_iter().zip([STOCK, LISTINGS]) {
        assert!(member.valid());
        assert_eq!(
            member.lease,
            format!("projection-group:marketplace.{PROJECTION}")
        );
        assert_eq!(s["subscriptionName"], member.subscription);
        assert_eq!(s["handlerKind"], "reaction");
        assert_eq!(s["sourceContextName"], member.source);
        assert_eq!(s["targetContextName"], member.target);
        assert_eq!(s["subscriptionVersion"], member.version);
        assert_eq!(s["checkpointKey"], member.checkpoint);
        assert_eq!(s["errorPolicy"], "strict-per-stream");
        assert_eq!(s["checkpointBatchSize"], member.checkpoint_stride.get());
        assert_eq!(s["order"], ORDER);
        for unset in [
            "projectionCascadeChunkSize",
            "projectionTransactionTimeoutMs",
            "projectionStatementTimeoutMs",
            "streamPrefixes",
        ] {
            assert_eq!(s[unset], "<undefined>", "{unset}");
        }
        assert_eq!(s["inlineApply"], false);
        assert_eq!(s["eventTypes"], json!(member.event_types));
        let handled: Vec<&String> = s["handlers"].as_object().unwrap().keys().collect();
        assert_eq!(handled.len(), member.event_types.len());
        assert!(
            handled
                .iter()
                .all(|kind| member.event_types.contains(&kind.as_str()))
        );
    }
}

#[test]
fn the_group_declares_a_replay_only_reset() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let groups = context["projectionGroups"].as_array().unwrap();
    let found: Vec<&Value> = groups
        .iter()
        .filter(|g| g["projectionName"] == PROJECTION)
        .collect();
    let [group] = found.as_slice() else {
        panic!("one group");
    };
    assert_eq!(group["resetStrategy"], "replay-only");
    assert_eq!(
        group["sourceContextNames"],
        json!([STOCK.source, LISTINGS.source])
    );
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    assert!(group.get("projectionRevision").is_none());
}

#[test]
fn only_added_stock_raises_an_items_listings() {
    let adjusted = |payload| fact("inventory.item-inv_1", ADJUSTED, payload);
    let more = adjusted(json!({ "itemId": "inv_1", "quantityDelta": 2 }));
    assert_eq!(subject(&more), Ok(Subject::Item("inv_1")));
    for nothing in [
        json!({ "itemId": "inv_1", "quantityDelta": 0 }),
        json!({ "itemId": "inv_1", "quantityDelta": -2 }),
        json!({ "itemId": "inv_1", "quantityDelta": null }),
        json!({ "itemId": "inv_1" }),
        json!({ "itemId": "", "quantityDelta": 2 }),
        json!({ "quantityDelta": 2 }),
    ] {
        assert_eq!(subject(&adjusted(nothing)), Ok(Subject::Nothing));
    }
    // JavaScript would compare a text with zero; no command writes one.
    let text = adjusted(json!({ "itemId": "inv_1", "quantityDelta": "2" }));
    assert_eq!(subject(&text), Err(Stop::Stall));
    assert_eq!(subject(&adjusted(json!([]))), Err(Stop::Stall));
}

#[test]
fn every_other_fact_names_a_hold_or_a_listing() {
    for kind in [RELEASED, EXPIRED] {
        let ended = fact("inventory.hold-h", kind, json!({ "holdId": "hold_1" }));
        assert_eq!(subject(&ended), Ok(Subject::Hold("hold_1")));
        let unnamed = fact("inventory.hold-h", kind, json!({}));
        assert_eq!(subject(&unnamed), Ok(Subject::Nothing));
    }
    let published = listing("published", json!({}));
    assert_eq!(subject(&published), Ok(Subject::Listing("lst_1")));
    for kind in ["quantity-cap-updated", "withdrawn"] {
        let changed = listing(kind, json!({}));
        assert_eq!(subject(&changed), Ok(Subject::Beside("lst_1")));
    }
    let foreign = fact("marketplace.offer-1", WITHDRAWN, json!({}));
    assert_eq!(subject(&foreign), Err(Stop::Poison));
}

fn lock(units: i64) -> Value {
    json!({ "unitCount": units, "kept": true })
}

fn created() -> Value {
    json!({
        "inventoryItemId": "inv_1", "priceAmount": "10.00", "feeLocks": [lock(2)],
        "purchaseLimits": { "maxUnitsPerOrder": 1, "maxUnitsPerDay": null, "maxUnitsPerCustomerAccount": 2 },
        "followsStock": true,
    })
}

fn folded(history: &[Fact]) -> Follower {
    Follower::fold(history).unwrap().unwrap()
}

#[test]
fn a_listing_follows_stock_until_its_quantity_says_otherwise() {
    assert_eq!(Follower::fold(&[listing("published", json!({}))]), Ok(None));
    let mut data = created();
    assert!(folded(&[listing("created", data.clone())]).follows);
    let cap = |follows: Value| {
        listing(
            "quantity-cap-updated",
            json!({ "feeLocks": [], "followsStock": follows }),
        )
    };
    let history = |last: Fact| [listing("created", created()), last];
    assert!(folded(&history(cap(Value::Null))).follows);
    assert!(!folded(&history(cap(json!(false)))).follows);
    data["followsStock"] = Value::Null;
    let first = listing("created", data);
    assert!(!folded(std::slice::from_ref(&first)).follows);
    assert!(folded(&[first, cap(json!(true))]).follows);
    assert_eq!(
        Follower::fold(&history(cap(json!("yes")))),
        Err(Stop::Stall)
    );
}

#[test]
fn a_raise_adds_a_tranche_at_the_newest_price_and_limits() {
    let limits =
        json!({ "maxUnitsPerOrder": 2, "maxUnitsPerDay": 2, "maxUnitsPerCustomerAccount": null });
    let history = [
        listing("created", created()),
        listing(
            "price-updated",
            json!({ "priceAmount": "12.00", "feeLocks": [lock(1), lock(1)] }),
        ),
        listing(
            "purchase-limits-updated",
            json!({ "purchaseLimits": limits }),
        ),
    ];
    let follower = folded(&history);
    assert_eq!(follower.item(), Some("inv_1"));
    assert_eq!(follower.price(), Ok("12.00"));
    let added = json!({
        "unitCount": 3, "marketplaceSalesFeeUnitAmount": "1.00", "sellerNetUnitAmount": "11.00",
        "feeQuoteFingerprint": "print",
        "terms": {
            "shippingAllowancePercentageBps": 500, "termsScheduleId": "sch_1",
            "termsAgreementId": null, "termsResolvedAt": AT,
        },
    });
    let raised = follower.raise(2, 5, added.clone()).unwrap();
    assert_eq!(
        raised,
        json!({
            "quantityCap": 5, "purchaseLimits": limits,
            "marketplaceSalesFeeUnitAmount": "1.00", "sellerNetUnitAmount": "11.00",
            "shippingAllowancePercentageBps": 500, "termsScheduleId": "sch_1",
            "termsAgreementId": null, "termsResolvedAt": AT, "feeQuoteFingerprint": "print",
            "feeLocks": [lock(1), lock(1), added],
        })
    );
    // Locks that do not cover what is listed cannot be made up by the tranche.
    assert_eq!(follower.raise(3, 5, added.clone()), Err(Stop::Poison));
    let old = listing("price-updated", json!({ "priceAmount": null }));
    let unlocked = folded(&[listing("created", created()), old]);
    assert_eq!(unlocked.price(), Err(Stop::Poison));
    assert_eq!(unlocked.raise(2, 5, added), Err(Stop::Poison));
}

#[test]
fn a_raise_stops_at_what_a_page_can_store() {
    let most = i64::from(i32::MAX);
    let follower = folded(&[listing("created", created())]);
    let raised = follower.raise(2, most, json!({})).unwrap();
    assert_eq!(raised["quantityCap"], most);
    let over = follower.raise(2, most + 1, json!({}));
    assert_eq!(over, Err(Stop::Poison));
    // What is raised can be read again.
    let again = json!({ "quantityCap": most, "feeLocks": raised["feeLocks"] });
    assert!(
        Follower::fold(&[
            listing("created", created()),
            listing("quantity-cap-updated", again)
        ])
        .is_ok()
    );
}

#[test]
fn stored_limits_are_checked_against_the_raised_quantity() {
    let with = |limits: Value| {
        let mut data = created();
        data["purchaseLimits"] = limits;
        folded(&[listing("created", data)]).raise(2, 5, json!({}))
    };
    // A listing without limits has none of each.
    let none = with(Value::Null).unwrap();
    assert_eq!(
        none["purchaseLimits"],
        json!({ "maxUnitsPerOrder": null, "maxUnitsPerDay": null, "maxUnitsPerCustomerAccount": null })
    );
    assert!(with(json!({ "maxUnitsPerOrder": 5 })).is_ok());
    for refused in [
        json!({ "maxUnitsPerOrder": 6 }),
        json!({ "maxUnitsPerOrder": 0 }),
        json!({ "maxUnitsPerOrder": 1.5 }),
        json!({ "maxUnitsPerOrder": "1" }),
        json!({ "maxUnitsPerOrder": 3, "maxUnitsPerCustomerAccount": 2 }),
    ] {
        assert_eq!(with(refused.clone()), Err(Stop::Poison), "{refused}");
    }
}

fn seller() -> Account {
    Account {
        kind: Some("business".into()),
        status: Some("active".into()),
        founders: (None, None),
    }
}

fn schedule() -> Policy {
    Policy {
        id: "sch_1".into(),
        bps: Some(950),
        fixed: Some("0.30".into()),
        cap: Some("25.00".into()),
        shipping: Some(600),
    }
}

fn agreement(bps: i32, fixed: &str) -> Policy {
    Policy {
        id: "agr_1".into(),
        bps: Some(bps),
        fixed: Some(fixed.into()),
        cap: None,
        shipping: None,
    }
}

#[test]
fn added_units_lock_the_schedule_in_force() {
    let quote = |price| tranche(3, price, &seller(), Some(&schedule()), None, AT);
    assert_eq!(
        quote("10.00").unwrap(),
        json!({
            "unitCount": 3,
            "terms": {
                "marketplaceSalesFeePercentageBps": 950, "marketplaceSalesFeeFixedAmount": "0.30",
                "marketplaceSalesFeeCapAmount": "25.00", "shippingAllowancePercentageBps": 600,
                "termsScheduleId": "sch_1", "termsAgreementId": null, "termsResolvedAt": AT,
            },
            "marketplaceSalesFeeUnitAmount": "1.25", "sellerNetUnitAmount": "8.75",
            "feeQuoteFingerprint": "10.00|1.25|8.75|600|sch_1|",
        })
    );
    let fee = |price| quote(price).unwrap()["marketplaceSalesFeeUnitAmount"].clone();
    // A part of a cent is a whole one, and the cap ends the fee.
    assert_eq!(fee("10.01"), "1.26");
    assert_eq!(fee("260.00"), "25.00");
    // A fee above the price leaves the seller less than nothing.
    assert_eq!(quote("0.10"), Err(Unquoted::Fee));
    assert_eq!(Stop::from(Unquoted::Fee), Stop::Poison);
}

#[test]
fn an_agreement_comes_before_the_schedule_and_has_no_cap() {
    let agreed = agreement(500, "0.10");
    let quote = tranche(
        1,
        "1000.00",
        &seller(),
        Some(&schedule()),
        Some(&agreed),
        AT,
    )
    .unwrap();
    assert_eq!(quote["marketplaceSalesFeeUnitAmount"], "50.10");
    assert_eq!(quote["terms"]["marketplaceSalesFeeCapAmount"], Value::Null);
    // What the agreement leaves out is the schedule's, and then the default.
    assert_eq!(quote["terms"]["shippingAllowancePercentageBps"], 600);
    assert_eq!(
        quote["feeQuoteFingerprint"],
        "1000.00|50.10|949.90|600|sch_1|agr_1"
    );
    let alone = tranche(1, "1000.00", &seller(), None, Some(&agreed), AT).unwrap();
    assert_eq!(alone["terms"]["shippingAllowancePercentageBps"], 500);
    assert_eq!(alone["terms"]["termsScheduleId"], Value::Null);
}

#[test]
fn terms_nobody_can_sell_at_are_refused() {
    let of = |account: &Account, schedule: Option<&Policy>| {
        tranche(1, "10.00", account, schedule, None, AT)
    };
    let sch = schedule();
    let refused = Err(Unquoted::Stopped(Stop::Poison));
    assert_eq!(of(&seller(), None), refused);
    for (kind, status) in [
        (None, "active"),
        (Some("guest"), "active"),
        (Some("personal"), "closed"),
    ] {
        let account = Account {
            kind: kind.map(str::to_owned),
            status: Some(status.into()),
            ..seller()
        };
        assert_eq!(of(&account, Some(&sch)), refused);
    }
    for odd in [
        Policy {
            bps: Some(10_001),
            ..schedule()
        },
        Policy {
            shipping: Some(-1),
            ..schedule()
        },
        Policy {
            fixed: Some("0.301".into()),
            ..schedule()
        },
        Policy {
            cap: Some("0.00".into()),
            ..schedule()
        },
    ] {
        assert_eq!(of(&seller(), Some(&odd)), refused, "{odd:?}");
    }
}

#[test]
fn a_founder_needs_a_free_agreement_while_the_window_is_open() {
    let quote = |start: &str, end: &str, agreed: Option<&Policy>| {
        let account = Account {
            founders: (Some(start.into()), Some(end.into())),
            ..seller()
        };
        tranche(1, "10.00", &account, Some(&schedule()), agreed, AT).is_ok()
    };
    let open = ("2026-12-01 00:00:00+00", "2027-01-30 00:00:00+00");
    assert!(!quote(open.0, open.1, None));
    assert!(!quote(open.0, open.1, Some(&agreement(0, "0.30"))));
    assert!(!quote(open.0, open.1, Some(&agreement(0, "0"))));
    assert!(quote(open.0, open.1, Some(&agreement(0, "0.00"))));
    assert!(quote(
        "2026-10-01 00:00:00+00",
        "2026-11-30 00:00:00+00",
        None
    ));
    // Its start is in a window and its end is not, to the millisecond.
    let (now, next) = ("2026-12-24 08:00:00.0009+00", "2026-12-24 08:00:00.001+00");
    assert!(!quote(now, open.1, None));
    assert!(quote(next, open.1, None));
    assert!(!quote(open.0, next, None));
    assert!(quote(open.0, now, None));
    assert!(!quote(
        "2026-12-24 02:00:00-06",
        "2026-12-24 09:00:00+00",
        None
    ));
    // An end that is no time refuses a window that has begun.
    let free = agreement(0, "0.00");
    assert!(!quote(open.0, "infinity", Some(&free)));
    assert!(quote(next, "infinity", None));
}

/// The terms in force at another price are not asked for.
#[test]
fn a_stored_lock_is_quoted_again_by_its_own_terms() {
    let at = |price: &str| tranche(3, price, &seller(), Some(&schedule()), None, AT).unwrap();
    let requoted = |lock: &Value, price: &str| requote(lock, Cents::parse(price).unwrap());
    for price in ["10.00", "10.01", "260.00"] {
        assert_eq!(requoted(&at("10.00"), price), Ok(at(price)));
    }
    let agreed = agreement(500, "0.10");
    let agreed = |price| tranche(1, price, &seller(), None, Some(&agreed), AT).unwrap();
    assert_eq!(requoted(&agreed("10.00"), "1000"), Ok(agreed("1000.00")));
    // A fee above the price leaves the seller less than nothing.
    assert_eq!(requoted(&at("10.00"), "0.10"), Err(Unquoted::Fee));
    let refused = Err(Unquoted::Stopped(Stop::Poison));

    let terms = "/terms/marketplaceSalesFeePercentageBps";
    for (member, odd) in [
        ("/unitCount", json!(0)),
        ("/unitCount", json!(1.5)),
        (terms, json!(10_001)),
        (terms, json!("950")),
        ("/terms/marketplaceSalesFeeFixedAmount", Value::Null),
        ("/terms/marketplaceSalesFeeCapAmount", json!("0.00")),
        ("/terms/shippingAllowancePercentageBps", json!(-1)),
        ("/terms/termsResolvedAt", json!(" ")),
    ] {
        let mut lock = at("10.00");
        *lock.pointer_mut(member).unwrap() = odd;
        assert_eq!(requoted(&lock, "10.00"), refused, "{member}");
    }
    let mut uncapped = at("10.00");
    let terms = uncapped["terms"].as_object_mut().unwrap();
    terms.remove("marketplaceSalesFeeCapAmount");
    assert_eq!(requoted(&uncapped, "10.00"), refused);
}

#[test]
fn money_is_read_in_whole_cents() {
    let read = |text| Cents::parse(text).map(|cents| cents.to_string());
    for (text, cents) in [
        ("10", "10.00"),
        (" 10.5 ", "10.50"),
        ("007.05", "7.05"),
        ("9999999999.99", "9999999999.99"),
    ] {
        assert_eq!(read(text).as_deref(), Ok(cents));
    }
    for refused in ["", ".5", "5.", "1.234", "-1", "1e3", "10000000000.00"] {
        assert_eq!(read(refused), Err(Stop::Poison), "{refused}");
    }
}
