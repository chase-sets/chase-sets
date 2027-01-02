use super::*;

const AT: &str = "2026-12-01T10:00:00.000Z";

fn with(changes: Value) -> Value {
    let mut command = json!({
        "accountId": "acc_1", "inventoryItemId": "itm_1", "storageLocationId": "loc_1",
        "requestedQuantity": 3,
        "saleKey": {
            "version": "v1", "providerKey": "tcgplayer",
            "sellerEnvironmentLineage": r#"["tcgplayer-connector/v1","acc_1","chc_1"]"#,
            "orderLineIdentity": r#"["tcgplayer-order-line/v1","A-1","2","3"]"#,
        },
    });
    let members = changes.as_object().unwrap().clone();
    command.as_object_mut().unwrap().extend(members);
    command
}

fn command(changes: Value) -> Command {
    Command::read(&with(changes)).unwrap()
}

fn refused(changes: Value) -> bool {
    Command::read(&with(changes)).is_none()
}

fn hold(id: &str, quantity: i64, order: Option<&str>, since: i64) -> Held {
    Held {
        id: id.into(),
        quantity,
        active: true,
        order: order.map(|order| [order.to_owned(), format!("rsv_{id}")]),
        since,
    }
}

/// The names and digests are the incumbent's own for the same commands.
#[test]
fn a_sale_is_named_as_the_incumbent_names_it() {
    let line = "inventory.external-channel-sale-v1-HkTU-8NT0WxrngOrUlsxVZBBPm3_FxcSaQA7vgDa2Wo";
    let bare = "aaa19e22f799d119896a9a45a313ba0be453be7942665022a925206eb0577788";
    let accented = with(json!({}))["saleKey"].clone();
    let accented = {
        let mut key = accented;
        key["orderLineIdentity"] = "\u{e9}\u{1f600}".into();
        key
    };
    for (changes, stream, fingerprint, shortfall) in [
        (
            json!({
                "unitPriceAmount": "12.50", "shippingCollectedAmount": "1.31",
                "channelFeeAmount": "0.90", "currencyCode": "USD",
                "soldAt": "2026-12-01T10:00:00.5+01:00", "connectionAuditReference": "chc_1",
            }),
            line,
            "fe323f168a13aa64d689f9698452a747e0ac0faded631f7ac1d19c13ffc58bb5",
            "kGpNWCXyJTpSUuMTYjxXwtOSdhT1nzReXtp8m-ITduE",
        ),
        (
            json!({}),
            line,
            bare,
            "21NL4tPpjiy_wZH8-KMYdh2qRnwkXdwTQtM11KGJfhs",
        ),
        (
            json!({ "currencyCode": "USD" }),
            line,
            "827327e942b9902c012b50251a4ea3aad2afb2a12aa53541888756bb9f355f03",
            "3Vgaw57_Y-UYGuGWMB1lqH9hm3-k4m5NzaRkI9ud6sg",
        ),
        (
            json!({ "saleKey": accented }),
            "inventory.external-channel-sale-v1-dz6OMXEin6RxIrIICKoDhCa6zLyLKC0feKonvBQjaj4",
            bare,
            "fvraSmbvJ9NaRm9ioKPWSxLa1bcpZ-yNWUWwaQUkOq0",
        ),
    ] {
        let command = command(changes);
        assert_eq!(command.stream(), stream);
        assert_eq!(command.fingerprint(), fingerprint);
        let shortfall = format!("inventory.sale-shortfall-v1-{shortfall}");
        assert_eq!(command.shortfall(), shortfall);
    }
}

/// Each case is what the incumbent answers, except the year before 1000, which
/// it keeps.
#[test]
fn only_a_closed_and_canonical_command_is_read() {
    for name in [
        "accountId",
        "inventoryItemId",
        "storageLocationId",
        "saleKey",
        "requestedQuantity",
    ] {
        let mut missing = with(json!({}));
        missing.as_object_mut().unwrap().remove(name);
        assert!(Command::read(&missing).is_none(), "{name}");
    }
    assert!(refused(json!({ "extra": 1 })));
    assert!(refused(json!({ "listingId": null })));
    for (text, read) in [
        ("a".to_owned(), true),
        ("\u{e9}".into(), true),
        ("\u{200b}".into(), true),
        ("x".repeat(128), true),
        ("\u{1f600}".repeat(128), true),
        ("x".repeat(129), false),
        (String::new(), false),
        ("a ".into(), false),
        ("\u{a0}a".into(), false),
        ("\u{feff}".into(), false),
        ("\u{85}".into(), false),
        ("e\u{301}".into(), false),
        ("a\0".into(), false),
        ("\u{fdd0}".into(), false),
        ("\u{fffe}".into(), false),
        ("\u{1fffe}".into(), false),
    ] {
        for name in ["accountId", "connectionAuditReference", "listingId"] {
            assert_eq!(!refused(json!({ name: text })), read, "{text:?}");
        }
    }
    for units in [json!(0), json!(2_147_483_648_i64), json!(1.5), json!("1")] {
        assert!(refused(json!({ "requestedQuantity": units })), "{units}");
    }
    for (amount, read) in [
        ("0.00", true),
        ("9999999999.99", true),
        ("00.00", false),
        ("01.00", false),
        ("1.5", false),
        ("1.000", false),
        ("-1.00", false),
        (" 1.00", false),
        ("10000000000.00", false),
    ] {
        for name in [
            "unitPriceAmount",
            "shippingCollectedAmount",
            "channelFeeAmount",
        ] {
            let priced = json!({ name: amount, "currencyCode": "USD" });
            assert_eq!(!refused(priced), read, "{amount}");
            assert!(refused(json!({ name: amount })), "{amount} of no currency");
        }
    }
    for code in ["usd", "US", "USDT", "\u{c9}US"] {
        assert!(refused(json!({ "currencyCode": code })), "{code}");
    }
    for (at, read) in [
        ("2026-12-01T10:00:00Z", Some(AT)),
        (
            "2024-02-29T23:59:59.999-05:30",
            Some("2024-03-01T05:29:59.999Z"),
        ),
        (
            "2026-12-01T10:00:00+23:59",
            Some("2026-11-30T10:01:00.000Z"),
        ),
        ("2026-12-01T10:00:00.1234Z", None),
        ("2026-12-01T10:00:00.Z", None),
        ("2026-12-01t10:00:00Z", None),
        ("2026-12-01 10:00:00Z", None),
        ("2026-12-01T10:00:00z", None),
        ("2026-12-01T10:00Z", None),
        ("2026-12-01T10:00:00", None),
        ("2026-02-29T10:00:00Z", None),
        ("2026-12-01T24:00:00Z", None),
        ("2026-12-01T10:00:60Z", None),
        ("2026-12-01T10:00:00+24:00", None),
        ("2026-12-01T10:00:00+0100", None),
        ("0999-12-01T10:00:00Z", None),
        ("", None),
    ] {
        let command = Command::read(&with(json!({ "soldAt": at })));
        assert_eq!(command.as_ref().map(|sold| sold.text("soldAt")), read);
    }
    let key = |changes: Value| {
        let mut key = with(json!({}))["saleKey"].clone();
        let members = changes.as_object().unwrap().clone();
        key.as_object_mut().unwrap().extend(members);
        json!({ "saleKey": key })
    };
    for changed in [
        json!({ "version": "v2" }),
        json!({ "extra": "x" }),
        json!({ "providerKey": "TCGplayer" }),
        json!({ "providerKey": "9a" }),
        json!({ "providerKey": "a".repeat(65) }),
        json!({ "orderLineIdentity": "" }),
        json!({ "orderLineIdentity": "x ".repeat(2) }),
        json!({ "sellerEnvironmentLineage": "x".repeat(257) }),
        json!({ "sellerEnvironmentLineage": "\u{e9}".repeat(129) }),
        json!({ "sellerEnvironmentLineage": null }),
    ] {
        assert!(refused(key(changed.clone())), "{changed}");
    }
    assert!(!refused(key(json!({ "providerKey": "a".repeat(64) }))));
    assert!(!refused(key(
        json!({ "orderLineIdentity": "\u{e9}".repeat(128) })
    )));
}

#[test]
fn a_sale_takes_what_the_holds_leave_and_names_the_orders_they_protect() {
    let sold = command(json!({}));
    let holds = [
        hold("c", 1, Some("ord_2"), 20),
        hold("b", 1, None, 5),
        hold("d", 1, Some("ord_1"), 10),
        hold("a", 2, Some("ord_2"), 20),
    ];
    let whole = sold.take(8, 5, &holds);
    assert_eq!((whole.applied, whole.refused), (3, 0));
    assert!(whole.orders.is_empty() && sold.collision("itm_1", "ihc_1", AT, &whole).is_none());
    assert_eq!(
        sold.item_event("itm_1", &whole),
        (
            ADJUSTED,
            json!({
                "itemId": "itm_1", "quantityDelta": -3, "reason": "External channel sale",
                "reasonCode": "sold-external-channel", "sourceRef": null,
            })
        )
    );

    let some = sold.take(6, 5, &holds);
    assert_eq!((some.applied, some.refused), (1, 2));
    assert_eq!(some.protected().unwrap(), ["ord_1", "ord_2"]);
    let order = |hold: &str, order: &str, quantity: i64| {
        json!({
            "holdId": hold, "orderId": order, "reservationRequestId": format!("rsv_{hold}"),
            "quantity": quantity, "disposition": "protected",
        })
    };
    assert_eq!(
        sold.collision("itm_1", "ihc_1", AT, &some).unwrap(),
        (
            COLLIDED,
            json!({
                "collisionId": "ihc_1", "accountId": "acc_1", "itemId": "itm_1",
                "storageLocationId": "loc_1", "reason": "External channel sale",
                "mode": "protect-orders", "authorizedByRole": null, "requestedQuantity": 3,
                "appliedQuantity": 1, "refusedQuantity": 2, "heldQuantity": 5,
                "availableQuantity": 1, "releasedHoldQuantity": 0, "totalQuantityBefore": 6,
                "totalQuantityAfter": 5, "recordedAt": AT,
                "affectedOrders": [
                    order("d", "ord_1", 1), order("a", "ord_2", 2), order("c", "ord_2", 1),
                ],
            })
        )
    );

    let none = sold.take(5, 5, &holds);
    assert_eq!((none.applied, none.refused), (0, 3));
    assert_eq!(
        sold.item_event("itm_1", &none),
        (
            CLAIMED,
            json!({
                "itemId": "itm_1", "authorityRef": "collision:itm_1",
                "operation": "stock-reduction", "quantity": 3,
            })
        )
    );
    let spaced = [hold("a", 1, Some(" ord_1"), 1)];
    assert!(sold.take(1, 1, &spaced).protected().is_none());
    let id = |at: usize| format!("ord_{at:05}");
    assert!(listed(&(0..ORDERS).map(id).collect::<Vec<_>>()));
    assert!(!listed(&(0..=ORDERS).map(id).collect::<Vec<_>>()));
}

/// The card of a sale can be another item by then. Its stock is that item's, and the
/// sale stays the one that was named.
#[test]
fn a_corrected_cards_stock_is_told_of_the_item_it_is_now() {
    let sold = command(json!({ "listingId": "lst_1" }));
    let holds = [hold("a", 1, Some("ord_1"), 1)];
    let some = sold.take(3, 1, &holds);
    let (_, left) = sold.item_event("itm_2", &some);
    assert_eq!(
        (&left["itemId"], &left["quantityDelta"]),
        (&json!("itm_2"), &json!(-2))
    );
    assert_eq!(left["channelSale"]["saleId"], sold.stream());
    let (_, collided) = sold.collision("itm_2", "ihc_1", AT, &some).unwrap();
    assert_eq!(collided["itemId"], "itm_2");
    let (kind, claim) = sold.item_event("itm_2", &sold.take(1, 1, &holds));
    assert_eq!((kind, &claim["itemId"]), (CLAIMED, &json!("itm_2")));
    assert_eq!(claim["authorityRef"], "collision:itm_2");
    let sale = sold.sale("evt_2", AT, 2, Some("evt_1"), &["ord_1".to_owned()]);
    assert_eq!(sale["inventoryItemId"], "itm_1");

    let cancelled = Cancellation::read("acc_1", sold.given["saleKey"].clone()).unwrap();
    let named = |item| cancelled.event(item, "lst_1", ("evt_1", "1")).1["inventoryItemId"].clone();
    assert_eq!(named(Some("itm_2")), "itm_2");
    assert_eq!(named(None), Value::Null);
}

/// Every seller's stock is stored for one tenant, and the account is the seller's.
#[cfg(feature = "native-postgres")]
#[test]
fn a_sale_is_written_for_the_sellers_account_in_the_tenant_of_their_stock() {
    let context = crate::postgres::acting("acc_7");
    let audit = &context.audit;
    let said = [
        &audit.tenant_id,
        &audit.performed_by_user_id,
        &audit.for_account_id,
    ];
    assert_eq!(said, ["tnt_identity", "usr_channels_worker", "acc_7"]);
    assert_eq!(context.trace_id, None);
}

/// A caller that keeps no code still tells a refusal from a failure.
#[cfg(feature = "native-postgres")]
#[test]
fn a_refusal_is_the_handlers_and_a_failure_stays_what_it_is() {
    use crate::postgres::Stop;
    use chase_sets_projection_runner::postgres::Error;
    assert_eq!(Error::from(Stop::Refused("item-not-found")), Error::Handler);
    for error in [Error::Database, Error::Unsettled, Error::Lease] {
        assert_eq!(Error::from(Stop::from(error)), error);
    }
}

/// The listing is named on the units that left, and is no part of the sale.
#[test]
fn the_listing_sold_from_is_only_on_the_stock_change() {
    let facts = |more: Value| {
        let mut facts = json!({ "soldAt": "2026-12-01T11:00:00+01:00" });
        let more = more.as_object().unwrap().clone();
        facts.as_object_mut().unwrap().extend(more);
        facts
    };
    let (bare, listed) = (
        command(facts(json!({}))),
        command(facts(json!({ "listingId": "lst_1" }))),
    );
    assert_eq!(listed.given, bare.given);
    assert_eq!(listed.stream(), bare.stream());
    assert_eq!(listed.fingerprint(), bare.fingerprint());
    let named =
        |sold: &Command, applied: i64| sold.item_event("itm_1", &sold.take(applied, 0, &[])).1;
    let mut left = named(&bare, 2);
    assert_eq!(left["quantityDelta"], -2);
    assert_eq!(left.get("channelSale"), None);
    left["channelSale"] = json!({ "saleId": bare.stream(), "listingId": "lst_1", "soldAt": AT });
    assert_eq!(named(&listed, 2), left);
    let undated = command(json!({ "listingId": "lst_1" }));
    let sale = json!({ "saleId": undated.stream(), "listingId": "lst_1" });
    assert_eq!(named(&undated, 2)["channelSale"], sale);
    // Nothing left, so there is nothing to take off the listing.
    assert_eq!(named(&listed, 0), named(&bare, 0));

    // Whichever listing a later attempt names, it is the same sale.
    let sale = listed.sale("evt_2", AT, 3, Some("evt_1"), &[]);
    let event = listed.event(&sale);
    assert_eq!(event, bare.event(&sale));
    let stored = |payload: Value| Fact {
        id: "evt_2".into(),
        stream: bare.stream(),
        version: 1,
        position: 1,
        kind: RECORDED.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    };
    let later = command(facts(json!({ "listingId": "lst_2" })));
    for sold in [&bare, &listed, &later] {
        let found = sold.committed(&[stored(event.clone())], "acc_1");
        assert_eq!(found.as_ref(), Some(&sale));
    }
    let mut odd = event;
    odd["listingId"] = "lst_1".into();
    assert_eq!(bare.committed(&[stored(odd)], "acc_1"), None);
}

#[test]
fn a_stored_sale_is_only_its_own_commands() {
    let facts = json!({ "soldAt": AT, "unitPriceAmount": "1.00", "currencyCode": "USD" });
    let sold = command(facts.clone());
    let orders = ["ord_1".to_owned(), "ord_2".to_owned()];
    let sale = sold.sale("evt_2", AT, 1, Some("evt_1"), &orders);
    assert_eq!(sale["refusedQuantity"], 2);
    assert_eq!(sale["saleShortfallKey"], sold.shortfall());
    let stored = |payload: Value| Fact {
        id: "evt_2".into(),
        stream: sold.stream(),
        version: 1,
        position: 1,
        kind: RECORDED.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    };
    let event = sold.event(&sale);
    let read = |event: Fact| sold.committed(&[event], "acc_1");
    assert_eq!(read(stored(event.clone())), Some(sale.clone()));
    // What it was audited as is not part of what was sold.
    let mut audited = facts;
    audited["connectionAuditReference"] = "chc_9".into();
    let audited = command(audited);
    assert_eq!(
        audited.committed(&[stored(event.clone())], "acc_1"),
        Some(sale.clone())
    );
    let whole = sold.sale("evt_2", AT, 3, Some("evt_1"), &[]);
    assert_eq!(whole["saleShortfallKey"], Value::Null);
    assert_eq!(read(stored(sold.event(&whole))), Some(whole));
    let none = sold.sale("evt_2", AT, 0, None, &orders);
    assert_eq!(read(stored(sold.event(&none))), Some(none));

    assert_eq!(sold.committed(&[], "acc_1"), None);
    assert_eq!(sold.committed(&[stored(event.clone())], "acc_2"), None);
    let twice = [stored(event.clone()), stored(event.clone())];
    assert_eq!(sold.committed(&twice, "acc_1"), None);
    let other = command(json!({ "requestedQuantity": 2 }));
    assert_eq!(other.committed(&[stored(event.clone())], "acc_1"), None);
    for change in [
        |event: &mut Fact| event.version = 2,
        |event: &mut Fact| event.kind = ADJUSTED.into(),
        |event: &mut Fact| event.id = "evt_3".into(),
        |event: &mut Fact| event.occurred_at = "2026-12-01T10:00:00.001Z".into(),
    ] {
        let mut event = stored(event.clone());
        change(&mut event);
        assert_eq!(read(event), None);
    }
    for (path, value) in [
        ("/eventVersion", json!(2)),
        ("/commandFingerprint", json!("0".repeat(64))),
        ("/collisionMode", json!("honor-offline")),
        ("/collisionPolicyRevision", json!(2)),
        ("/reasonCode", json!("sold-offline")),
        ("/storageLocationId", json!("loc_2")),
        ("/soldAt", json!("2026-12-01T10:00:00Z")),
        ("/saleKey/orderLineIdentity", json!("other")),
        ("/result/saleStreamId", json!("other")),
        ("/result/appliedQuantity", json!(2)),
        ("/result/appliedQuantity", json!(4)),
        ("/result/refusedQuantity", json!(1)),
        ("/result/protectedOrderIds", json!(["ord_2", "ord_1"])),
        ("/result/protectedOrderIds", json!(["ord_1", 2])),
        ("/result/inventoryAdjustmentEventId", json!(null)),
        ("/result/inventoryAdjustmentEventId", json!("evt_2")),
        ("/result/inventoryAdjustmentEventId", json!("ihc_1")),
        ("/result/saleShortfallKey", json!(null)),
        ("/result/committedAt", json!("2026-12-01T10:00:00.001Z")),
    ] {
        let mut event = event.clone();
        *event.pointer_mut(path).unwrap() = value;
        assert_eq!(read(stored(event)), None, "{path}");
    }
    for place in ["", "/result", "/result/saleKey"] {
        let mut event = event.clone();
        event.pointer_mut(place).unwrap()["extra"] = json!(1);
        assert_eq!(read(stored(event)), None, "{place}");
    }
}

/// The stream's name is the incumbent's own for the same key, and the payload is the
/// one it stores.
#[test]
fn a_cancellation_names_the_sale_its_stock_change_and_its_listing() {
    let sold = command(json!({ "listingId": "lst_1" }));
    let key = sold.given["saleKey"].clone();
    let cancelled = Cancellation::read("acc_1", key.clone()).unwrap();
    assert_eq!(cancelled.sale(), sold.stream());
    assert_eq!(
        cancelled.stream(),
        "inventory.external-channel-sale-cancellation-v1-HkTU-8NT0WxrngOrUlsxVZBBPm3_FxcSaQA7vgDa2Wo"
    );
    assert_eq!(
        cancelled.event(Some("itm_1"), "lst_1", ("evt_1", "9007199254740993")),
        (
            CANCELLED,
            json!({
                "eventVersion": 1, "saleId": sold.stream(), "accountId": "acc_1",
                "inventoryItemId": "itm_1", "listingId": "lst_1",
                "stockChange": { "eventId": "evt_1", "globalPosition": "9007199254740993" },
            })
        )
    );
    let mut other = key.clone();
    other["version"] = "v2".into();
    assert!(Cancellation::read("acc_1", other).is_none());
    assert!(Cancellation::read(" acc_1", key).is_none());
}

#[test]
fn a_cancellation_gives_back_only_what_its_own_accounts_sale_took() {
    let sold = command(json!({}));
    let key = sold.given["saleKey"].clone();
    let stored = |sale: &Value| Fact {
        id: "evt_2".into(),
        stream: sold.stream(),
        version: 1,
        position: 1,
        kind: RECORDED.into(),
        payload: sold.event(sale),
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    };
    let of = |account: &str| Cancellation::read(account, key.clone()).unwrap();
    let whole = stored(&sold.sale("evt_2", AT, 3, Some("evt_1"), &[]));
    let taken = Ok(Some("evt_1".to_owned()));
    assert_eq!(of("acc_1").taken(std::slice::from_ref(&whole)), taken);
    // As the incumbent, it reads the first event and no other.
    assert_eq!(of("acc_1").taken(&[whole.clone(), whole.clone()]), taken);
    let none = stored(&sold.sale("evt_2", AT, 0, None, &[]));
    assert_eq!(of("acc_1").taken(&[none]), Ok(None));
    assert_eq!(of("acc_1").taken(&[]), Ok(None));
    assert_eq!(of("acc_2").taken(std::slice::from_ref(&whole)), Err(()));
    let mut odd = whole.clone();
    odd.payload["eventVersion"] = json!(2);
    assert_eq!(of("acc_1").taken(&[odd]), Err(()));
    let mut elsewhere = whole;
    elsewhere.stream = "inventory.external-channel-sale-v1-other".into();
    assert_eq!(of("acc_1").taken(&[elsewhere]), Err(()));
}

const CANCELLATION: &str = include_str!("../../cancellation.ts");
const OWNER_STREAMS: &str = include_str!(
    "../../../../../../../infrastructure/event-core-postgres/owner-stream-reservation.ts"
);
const STOCK_COUNT: &str = include_str!("../../../read-model/stock-count.ts");

/// The statements that are the incumbent's as they stand. The pins below cover
/// those that do two of its steps in one.
#[cfg(feature = "native-postgres")]
#[test]
fn the_statements_are_the_incumbents() {
    use crate::postgres::{APPLIED, CHANGE, COUNT, RESOURCE_LOCK};
    let plain = |sql: &str| sql.split_whitespace().collect::<Vec<_>>().join(" ");
    assert!(plain(CANCELLATION).contains(&plain(CHANGE)));
    for sql in [RESOURCE_LOCK, APPLIED] {
        assert!(plain(OWNER_STREAMS).contains(&plain(sql)), "{sql}");
    }
    // It names the reasons an import gives instead of binding them.
    let reasons = ["Import quantity adjustment", "Import exact quantity"];
    let adapters = include_str!("../../../../import-batches/domain/import-source-adapters.ts");
    let (_, given) = adapters
        .split_once("export const importAdjustmentReasons = {")
        .unwrap();
    let (given, _) = given.split_once('}').unwrap();
    let given: Vec<&str> = given.split('"').skip(1).step_by(2).collect();
    assert_eq!(given, reasons);
    let count = plain(COUNT);
    let (count, _) = count.split_once(") SELECT floor(").unwrap();
    let named = format!("ARRAY['{}']", reasons.join("','"));
    let count = count
        .replace(", counted AS (", "")
        .replace("card.step<=$3", "card.step<=$4")
        .replace(&named, "$3::text[]");
    assert!(plain(STOCK_COUNT).contains(&count), "{count}");
}

/// The decisions this crate translates. A changed one is read again before its pin
/// is moved.
#[test]
fn the_decisions_are_the_incumbents() {
    let between = |text: &'static str, from: &str, to: &str| {
        let (_, rest) = text.split_once(from).unwrap();
        rest.split_once(to).unwrap().0
    };
    let runtime = include_str!("../../runtime.ts");
    let validation = include_str!("../../../domain/validation.ts");
    let codec = include_str!("../../../domain/codec.ts");
    let collisions = include_str!("../../../../hold-collisions/api/runtime.ts");
    let plan = include_str!("../../../../hold-collisions/domain/domain.ts");
    let items = include_str!("../../../../inventory-items/domain/domain.ts");
    let evidence = include_str!("../../../../inventory-items/api/stock-reservations.ts");
    let journal =
        include_str!("../../../../../support/runtime-support/inventory-adjustment-idempotency.ts");
    for (name, text, pin) in [
        (
            "runtime.ts",
            runtime,
            "aca3aa990c8d098526b88609bd126ba5ce4cc672cb42c606e7dfece78e543556",
        ),
        (
            "cancellation.ts",
            CANCELLATION,
            "5800748bef8031bff5f42e28f1d8b17168944bb1ef0f4a025c898517b7b182fa",
        ),
        (
            "validation.ts",
            validation,
            "8a929355d6e3c89333dedde58eb5fdb5ed0258da17972d424a54db21fe0b2dc2",
        ),
        (
            "codec.ts",
            codec,
            "b0c4d3bf04a29442ab662647f9a997becdd71447da1a5b3889708e6e9e9e5d30",
        ),
        (
            "stock-count.ts",
            STOCK_COUNT,
            "6be60ae0fccd384a1af942a0d4c9edadc6fe6a17dced1671dcbfe7a09094adb7",
        ),
        (
            "reduceItem",
            between(
                collisions,
                "        for (let attempt = 1; attempt <= 3; attempt += 1) {",
                "            const results = await appendToStreams(appends);",
            ),
            "b903203944e85764ec5dc311afb17d7d515c7638cffa4b0e1d4ff4a7b7624652",
        ),
        (
            "loadReducedItem",
            between(
                collisions,
                "      async function loadReducedItem(",
                "\n      }\n",
            ),
            "e5a1d9d2cef8e05a6df5b5088c6f699f3b52fff310f496b4956b770177c3cf2d",
        ),
        (
            "loadActiveHolds",
            between(collisions, "async function loadActiveHolds(", "\n}\n"),
            "89c02683cb9e7f38180400b12aec94fd40deaad7140eea48b880525ec459cf8d",
        ),
        (
            "planInventoryHoldCollision",
            between(
                plan,
                "export function planInventoryHoldCollision(",
                "  assert(\n    input.actorRole !== null",
            ),
            "bf11568f945272b0e38d7bcb48c648a0abcb9e60ff00986e2b157b16fdad1889",
        ),
        (
            "decideInventoryHoldCollision",
            between(
                plan,
                "export const decideInventoryHoldCollision",
                "export const evolveInventoryHoldCollision",
            ),
            "efb416986460122446f7fcef02d043749ca3342462e9f94e44c8588a04b0e9c9",
        ),
        (
            "collisionOrder",
            between(plan, "function collisionOrder(", "\n}\n"),
            "df931ae3a4c6acb9c3bf29e4ad5b0facc99126f6265cfa786d8b2b3fc44a26b2",
        ),
        (
            "RecordExternalChannelSaleAdjustment",
            between(
                items,
                "    case \"RecordExternalChannelSaleAdjustment\"",
                "    case \"RecordOfflineSale\": {",
            ),
            "d2205a3003bf84b991ab6b3ba8b0ab5cfc6a5ce72e601fc4845936c8a9d06c36",
        ),
        (
            "ClaimInventoryStockAuthority",
            between(
                items,
                "    case \"ClaimInventoryStockAuthority\"",
                "    default:",
            ),
            "bdd711f00e87e94b6556d1b3d5a90cec694524a49cf8aba73505944580acdac3",
        ),
        (
            "recordInboundSale",
            between(evidence, "  async function recordInboundSale(", "\n  }\n"),
            "b93ce3b13f747310883895a1c38c263704846ac2ccf63d009495cd497fbb6c56",
        ),
        (
            "recordInboundEvidence",
            between(
                OWNER_STREAMS,
                "    recordInboundEvidence: (input) =>",
                "    settleInboundEvidence: (id)",
            ),
            "61ae859389401c1dd24797f4bed8945eb7603338aa72feeb75589e397e983dd0",
        ),
        (
            "externalChannelSale",
            between(
                journal,
                "  if (\"externalChannelSale\" in input) {",
                "\n  }\n",
            ),
            "34da4f5defb207a2b4b8673e28777aa45d876e053a11fc2935bb1f3aa3d5d85c",
        ),
        (
            "claimInventoryAdjustmentIdempotency",
            between(
                journal,
                "export async function claimInventoryAdjustmentIdempotency<",
                "\n}\n",
            ),
            "2fecf536aeacdba3506bcf76f22b351e2cd046245826b443ffe665b1275c733f",
        ),
        (
            "completeInventoryAdjustmentIdempotency",
            between(
                journal,
                "export async function completeInventoryAdjustmentIdempotency<",
                "\n}\n",
            ),
            "eca0ec3ddf9c6aea20091ab394ac400bb0c28f25b5a20a7f7ea965922a189e6e",
        ),
    ] {
        let digest = Sha256::digest(text);
        let digest: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(digest, pin, "{name}");
    }
}
