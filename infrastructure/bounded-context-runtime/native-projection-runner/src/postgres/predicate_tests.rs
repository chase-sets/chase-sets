use super::*;

const MARKETPLACE: &str =
    include_str!("../../../../../bounded-contexts/marketplace/support/runtime-support/services.ts");
const CATALOG: &str =
    include_str!("../../../../../bounded-contexts/catalog/support/authoring-support/services.ts");
const PRICING: &str =
    include_str!("../../../../../bounded-contexts/pricing/support/runtime-support/services.ts");
const REPRICING_ENGINE: &str = include_str!(
    "../../../../../bounded-contexts/pricing/features/repricing-engine/domain/policy.ts"
);

const INVENTORY: &str = include_str!(
    "../../../../../bounded-contexts/inventory/features/inventory-items/api/stock-reservations.ts"
);

fn decided(kinds: &[&'static str]) -> Vec<Decided> {
    let event = |kind: &&'static str| Decided {
        kind,
        payload: json!({}),
    };
    kinds.iter().map(event).collect()
}

#[test]
fn closes_a_listing_for_the_events_marketplace_enrols() {
    let listed: Vec<&str> = MARKETPLACE
        .split_once("const listingPredicateEvents = new Set([")
        .and_then(|(_, rest)| rest.split_once("]);"))
        .map(|(listed, _)| listed.split('"').skip(1).step_by(2).collect())
        .unwrap();
    assert_eq!(listed, LISTING_EVENTS);
    assert!(MARKETPLACE.contains(
        r#"streamId.startsWith("marketplace.listing-") &&
          events.some((event) => listingPredicateEvents.has(event.eventType))
            ? [ownerPredicateKey("repricing-listing", streamId.slice("marketplace.listing-".length))]"#
    ));
    assert!(MARKETPLACE.contains("consumerPool: pool,"));

    let photos = "marketplace.listing.photos-added";
    for kind in LISTING_EVENTS {
        assert_eq!(
            keys("marketplace.listing-lst_\"1", &decided(&[photos, kind])),
            Ok(vec![
                r#"predicate:["repricing-listing","lst_\"1"]"#.to_owned()
            ])
        );
        assert_eq!(
            keys("marketplace.review-rev_1", &decided(&[kind])),
            Ok(vec![])
        );
    }
    assert_eq!(
        keys("marketplace.listing-lst_1", &decided(&[photos])),
        Ok(vec![])
    );
    assert_eq!(keys("marketplace.listing-lst_1", &[]), Ok(vec![]));
}

#[test]
fn closes_each_category_an_item_joins_or_leaves() {
    for kind in ITEM_EVENTS {
        assert!(CATALOG.contains(&format!("event.eventType !== \"{kind}\"")));
    }
    for text in [
        "!streamId.startsWith(\"catalog.item-\") ||",
        "if (typeof event.payload.categoryId !== \"string\")\n              throw new Error(",
        "\"repricing-catalog-category\",\n                streamId.slice(\"catalog.item-\".length),\n                event.payload.categoryId,\n",
    ] {
        assert!(CATALOG.contains(text), "{text}");
    }
    let [assigned, removed] = ITEM_EVENTS.map(|kind| {
        move |category: Value| Decided {
            kind,
            payload: json!({ "categoryId": category }),
        }
    });
    let tags = decided(&["catalog.catalog-item.tags-set"]).remove(0);
    let moved = [removed(json!("cat_1")), tags, assigned(json!("cat_2"))];
    let named = |category: &str| {
        format!(r#"predicate:["repricing-catalog-category","item_1","{category}"]"#)
    };
    assert_eq!(
        keys("catalog.item-item_1", &moved),
        Ok(vec![named("cat_1"), named("cat_2")])
    );
    assert_eq!(keys("catalog.item-item_1", &moved[1..2]), Ok(vec![]));
    assert_eq!(keys("catalog.category-cat_1", &moved), Ok(vec![]));
    for broken in [json!(null), json!(1)] {
        let broken = [assigned(json!("cat_1")), removed(broken)];
        assert_eq!(keys("catalog.item-item_1", &broken), Err(Error::Handler));
    }
}

#[test]
fn refuses_the_predicate_it_does_not_port() {
    assert!(PRICING.contains("event.payload.policyKey === repricingEnginePolicy.policyKey,"));
    assert!(REPRICING_ENGINE.contains(&format!("\n  policyKey: \"{ENROLLED_POLICY}\",\n")));
    for kind in POLICY_EVENTS {
        assert!(PRICING.contains(&format!("event.eventType === \"{kind}\"")));
        let policy = |policy: Value| {
            let payload = json!({ "policyKey": policy });
            keys("platform-policy.document-1", &[Decided { kind, payload }])
        };
        assert_eq!(policy(json!(ENROLLED_POLICY)), Err(Error::State));
        // Another policy's document closes nothing.
        for other in [json!("commercial-terms.agreement.acc-1"), json!(null)] {
            assert_eq!(policy(other), Ok(vec![]));
        }
    }
}

#[test]
fn finds_the_item_behind_each_stock_stream_inventory_enrols() {
    for text in [
        r#"if (input.streamId.startsWith("inventory.item-")) itemId = input.streamId.slice("inventory.item-".length);"#,
        r#"else if (input.streamId.startsWith("inventory.channel-stock-allocation-"))"#,
        r#"        input.streamId.startsWith("inventory.hold-") &&
        !input.streamId.startsWith("inventory.hold-collision-")"#,
        r#"const placed = input.events.find((event) => event.eventType === "inventory.hold.placed")?.payload;"#,
        r#"if (!first || typeof first.itemId !== "string")"#,
        "          writingAccount ??\n          stockAccounts.get(itemId) ??\n",
        r#"predicates.add(ownerPredicateKey("repricing-stock", retained, itemId));"#,
        "return [`inventory.channel-stock-allocation-${itemId}`, `inventory.item-${itemId}`];",
        "    await enrollOwnerPredicateWriteInTransaction(db, predicates);\n    await enrollInventoryStockStreamsInTransaction(db, streams);\n",
    ] {
        assert!(INVENTORY.contains(text), "{text}");
    }
    for stream in [
        "inventory.hold-collision-1",
        "inventory.reservation-1",
        "marketplace.listing-1",
    ] {
        assert!(!stocked(stream), "{stream}");
    }
    let hold = "inventory.hold-hld_1";
    let place = |item: Value| Decided {
        kind: HOLD_PLACED,
        payload: json!({ "itemId": item }),
    };
    let first = json!({ "itemId": "itm_2" });
    let itm = |id: &str| Ok(id.to_owned());
    assert!(stocked(hold));
    for (stream, events, first, item) in [
        ("inventory.item-itm_1", vec![], None, itm("itm_1")),
        (
            "inventory.channel-stock-allocation-itm_1",
            vec![],
            None,
            itm("itm_1"),
        ),
        (
            hold,
            vec![place(json!("itm_1"))],
            Some(&first),
            itm("itm_1"),
        ),
        (
            hold,
            vec![place(json!(1))],
            Some(&first),
            Err(Error::Handler),
        ),
        (
            hold,
            decided(&["inventory.hold.released"]),
            Some(&first),
            itm("itm_2"),
        ),
        (
            hold,
            decided(&["inventory.hold.released"]),
            None,
            Err(Error::Handler),
        ),
    ] {
        assert!(stocked(stream));
        assert_eq!(stock_item(stream, &events, first), item, "{stream}");
    }
    assert_eq!(account(&json!({ "accountId": "acc_1" })), Some("acc_1"));
    for none in [
        json!({ "accountId": "" }),
        json!({ "accountId": 1 }),
        json!([]),
    ] {
        assert_eq!(account(&none), None);
    }
}

/// A key a handler names for a write of its own is the incumbent's text:
/// `ownerPredicateKey` over the kind and its parts.
#[test]
fn names_a_handlers_own_predicate() {
    assert_eq!(
        named("repricing-product-freeze", &["cat_1", "prod \"1\""]),
        r#"predicate:["repricing-product-freeze","cat_1","prod \"1\""]"#
    );
}

/// A stored reservation's input and a terminal binding that owns it.
fn pair() -> (Value, Value) {
    let member = json!({
        "reservationId": "res_1", "operationId": "op_1", "ownerStreamId": "predicate:a",
        "purpose": "listing", "resourceKey": "predicate:a",
        "consumer": { "storeId": "store", "incarnation": "one", "requestId": "req_1" },
        "seal": { "version": 3, "storeIncarnation": "one" },
        "target": { "listingId": "lst_1", "price": 1.0 }, "commandFingerprint": "print",
    });
    let mut other = member.clone();
    other["reservationId"] = json!("res_2");
    let binding = json!({
        "consumerStoreId": "store", "consumerIncarnation": "one", "requestId": "req_1",
        "commandFingerprint": "print", "target": { "price": 1, "listingId": "lst_1" },
        "reservations": [other, member],
        "preparationDeadline": "2026-01-01T00:01:00.000Z",
    });
    (member, binding)
}

#[test]
fn a_terminal_owns_only_the_reservations_it_binds() {
    let (reservation, binding) = pair();
    assert!(owns(&binding, &reservation));
    // jsonb keeps `3.0`, which JavaScript reads as 3.
    let mut scaled = binding.clone();
    scaled["reservations"][1]["seal"]["version"] = json!(3.0);
    assert!(owns(&scaled, &reservation));

    for (path, value) in [
        ("/reservationId", json!("res_3")),
        ("/operationId", json!("op_2")),
        ("/purpose", json!("stock")),
        ("/seal/version", json!(4)),
        ("/target/price", json!(2)),
    ] {
        let mut stored = reservation.clone();
        *stored.pointer_mut(path).unwrap() = value;
        assert!(!owns(&binding, &stored), "{path}");
    }
    let mut extra = binding.clone();
    extra["reservations"][1]["note"] = json!("x");
    assert!(!owns(&extra, &reservation));
}

#[test]
fn a_binding_the_incumbent_refuses_owns_nothing() {
    let (reservation, binding) = pair();
    let long = "x".repeat(TEXT_MAX + 1);
    for (path, value) in [
        ("/consumerStoreId", json!("elsewhere")),
        ("/consumerIncarnation", json!("two")),
        ("/requestId", json!("")),
        ("/commandFingerprint", json!(null)),
        ("/target", json!({ "listingId": "lst_2", "price": 1 })),
        ("/preparationDeadline", json!("soon")),
        ("/preparationDeadline", json!(1)),
        // The other member is invalid, so the whole binding is.
        ("/reservations/0/operationId", json!(long)),
        ("/reservations/0/operationId", json!("op\0")),
        ("/reservations/0/reservationId", json!("res_1")),
        ("/reservations/0/seal/version", json!(1.5)),
        ("/reservations/0/seal/version", json!(-1)),
        ("/reservations/0/seal/storeIncarnation", json!(7)),
        ("/reservations/0/consumer/requestId", json!("req_2")),
        ("/reservations/0/target", json!(null)),
        ("/reservations/0", json!("res_2")),
        ("/reservations", json!([])),
        ("/reservations", json!({})),
    ] {
        let mut refused = binding.clone();
        *refused.pointer_mut(path).unwrap() = value.clone();
        assert!(!owns(&refused, &reservation), "{path} {value}");
    }
    let mut absent = binding.clone();
    absent.as_object_mut().unwrap().remove("target");
    assert!(!owns(&absent, &reservation));
}

#[test]
fn an_exact_preparation_window_is_checked_as_the_incumbent_checks_it() {
    let (reservation, binding) = pair();
    let with = |start: Value, end: &str| {
        let mut exact = binding.clone();
        exact["preparationNotBefore"] = start;
        exact["preparationDeadline"] = json!(end);
        owns(&exact, &reservation)
    };
    let end = "2026-01-01T00:01:00.000Z";
    assert!(with(json!("2026-01-01T00:00:00.000Z"), end));
    for start in [
        json!("2025-12-31T23:59:59.999Z"),
        json!(end),
        json!("2026-01-01T00:00:00Z"),
        json!(null),
    ] {
        assert!(!with(start.clone(), end), "{start}");
    }
    assert!(!with(
        json!("2026-01-01T00:00:00.000Z"),
        "2026-01-01T00:01:00Z"
    ));
}
