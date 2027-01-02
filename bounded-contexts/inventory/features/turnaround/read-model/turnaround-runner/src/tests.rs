use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "inventory.item-itm_1".into(),
        version: 1,
        position: 1,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: "2026-11-30T00:00:00.000Z".into(),
        trace_id: None,
    }
}

fn plan(kind: &str, payload: Value) -> Result<Vec<Statement>, Refusal> {
    statements(&fact(kind, payload))
}

fn some(values: &[Option<&str>]) -> Vec<Option<String>> {
    values.iter().map(|v| v.map(str::to_owned)).collect()
}

fn sale_data() -> Value {
    json!({
        "accountId": "acc_1",
        "inventoryItemId": "itm_1",
        "currencyCode": "USD",
        "unitPriceAmount": "2.50",
        "channelFeeAmount": "0.3",
        "soldAt": "2026-11-29T00:00:00.000Z",
        "result": {"appliedQuantity": 3, "refusedQuantity": 1},
    })
}

fn receipt() -> Value {
    json!({"quantity": 2, "status": "actual", "currencyCode": "USD", "totalCents": "500"})
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:inventory:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:inventory.{PROJECTION}")
    );
    assert_eq!(REPLAY.subscription, format!("inventory.{PROJECTION}"));
}

/// The replay is the incumbent subscription as Inventory's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(found.len(), 1);
    let s = found[0];
    assert_eq!(s["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(s["handlerKind"], json!("projection"));
    assert_eq!(s["sourceContextName"], json!(REPLAY.source));
    assert_eq!(s["targetContextName"], json!(REPLAY.target));
    assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(s["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
    assert_eq!(
        s["checkpointBatchSize"],
        json!(REPLAY.checkpoint_stride.get())
    );
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["handlers"].as_object().map(|h| h.len()), Some(4));
}

/// The incumbent group truncates its three owned tables, with no linked reset.
#[test]
fn the_group_declares_its_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    let index = include_str!("../../../../../index.ts");
    let linked = index
        .split("const linkedReadModelResets")
        .nth(1)
        .and_then(|rest| rest.split("};").next())
        .unwrap();
    assert!(linked.contains("inventory-storage-location-projection"));
    assert!(!linked.contains(PROJECTION));
}

/// The statements are the incumbent's text, so a change there fails here.
#[test]
fn the_statements_are_the_incumbent_text() {
    let source = include_str!("../../projection.ts");
    for sql in [ITEM, RECEIPT_ENTRY, SALE] {
        assert!(source.contains(&format!("`{sql}`")), "{sql}");
    }
}

/// So are the rules for an item, a sale, a receipt and a correction, by the
/// FNV-1a hash of their text. A change there fails here: port it, then pin the
/// new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let facts = include_str!("../../../domain/facts.ts");
    let (source, from, to, pinned) = (
        facts,
        "export function turnaroundItemFact(",
        "export function turnaroundListingFact(",
        0xed6a_baf0_28b7_3023,
    );
    let rules = &source[source.find(from).unwrap()..source.find(to).unwrap()];
    let found = rules.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    });
    assert_eq!(found, pinned, "{found:#x}");
}

#[test]
fn money_parses_as_money_to_cents_does() {
    for (text, cents) in [
        ("0", 0),
        ("2.5", 250),
        ("2.50", 250),
        ("0002.05", 205),
        (" \u{a0}\u{feff}12.34\u{2028}\n", 1234),
        ("9999999999.99", 999_999_999_999),
        ("00009999999999.99", 999_999_999_999),
    ] {
        assert_eq!(money_to_cents(text), Some(cents), "{text:?}");
    }
    for text in [
        "",
        " ",
        "1.",
        ".5",
        "1.234",
        "-1",
        "+1",
        "1e2",
        "1,00",
        "1.2.3",
        "10000000000",
        "10000000000.00",
        "99999999999999999999999",
        "\u{85}1",
        "\u{661}",
        "\u{ff11}",
    ] {
        assert_eq!(money_to_cents(text), None, "{text:?}");
    }
}

#[test]
fn a_sale_binds_gross_for_the_applied_units_and_the_fee() {
    let planned = plan(SALE_RECORDED, sale_data()).unwrap();
    assert_eq!(
        planned,
        vec![Statement {
            sql: SALE,
            values: some(&[
                Some("evt_1"),
                Some("acc_1"),
                Some("itm_1"),
                Some("USD"),
                Some("750"),
                Some("3"),
                Some("1"),
                Some("30"),
                Some("2026-11-29T00:00:00.000Z"),
                Some(AT),
            ]),
        }]
    );
}

#[test]
fn a_sale_without_amounts_binds_null_and_never_reads_gross() {
    let mut data = sale_data();
    let map = data.as_object_mut().unwrap();
    for absent in [
        "unitPriceAmount",
        "channelFeeAmount",
        "currencyCode",
        "soldAt",
    ] {
        map.remove(absent);
    }
    // Without a unit price, `BigInt` never sees the applied quantity.
    map.insert("result".into(), json!({"appliedQuantity": "3"}));
    let values = &plan(SALE_RECORDED, data).unwrap()[0].values;
    assert_eq!(
        values,
        &some(&[
            Some("evt_1"),
            Some("acc_1"),
            Some("itm_1"),
            None,
            None,
            Some("3"),
            None,
            None,
            None,
            Some(AT),
        ])
    );
}

#[test]
fn a_sale_multiplies_exactly_beyond_the_safe_integers() {
    let mut data = sale_data();
    data["unitPriceAmount"] = json!("9999999999.99");
    data["result"]["appliedQuantity"] = json!(9007199254740993_u64);
    // JSON.parse reads 2^53 + 1 as 2^53.
    let values = &plan(SALE_RECORDED, data.clone()).unwrap()[0].values;
    assert_eq!(values[4].as_deref(), Some("9007199254731984800745259008"));
    assert_eq!(values[5].as_deref(), Some("9007199254740992"));
    data["result"]["appliedQuantity"] = json!(-2);
    data["unitPriceAmount"] = json!("0");
    let values = &plan(SALE_RECORDED, data.clone()).unwrap()[0].values;
    assert_eq!(values[4].as_deref(), Some("0"));
    data["unitPriceAmount"] = json!("1");
    let values = &plan(SALE_RECORDED, data.clone()).unwrap()[0].values;
    assert_eq!(values[4].as_deref(), Some("-200"));
    data["result"]["appliedQuantity"] = json!(1e30);
    assert_eq!(
        plan(SALE_RECORDED, data),
        Err(Refusal::Coercion("appliedQuantity"))
    );
}

#[test]
fn a_sale_throws_where_the_incumbent_throws() {
    let cases: [(&str, Value, &str); 9] = [
        ("unitPriceAmount", json!("2.555"), "unitPriceAmount"),
        ("unitPriceAmount", json!(null), "unitPriceAmount"),
        ("unitPriceAmount", json!(2.5), "unitPriceAmount"),
        ("channelFeeAmount", json!("-1"), "channelFeeAmount"),
        ("channelFeeAmount", json!(["1"]), "channelFeeAmount"),
        ("result", json!(null), "result"),
        ("result", json!(5), "appliedQuantity"),
        ("result", json!({"appliedQuantity": 1.5}), "appliedQuantity"),
        (
            "result",
            json!({"appliedQuantity": null}),
            "appliedQuantity",
        ),
    ];
    for (member, value, thrown) in cases {
        let mut data = sale_data();
        data[member] = value;
        assert_eq!(
            plan(SALE_RECORDED, data),
            Err(Refusal::Throws(thrown)),
            "{member}"
        );
    }
    let mut data = sale_data();
    data.as_object_mut().unwrap().remove("result");
    assert_eq!(plan(SALE_RECORDED, data), Err(Refusal::Throws("result")));
    // A throw comes before any bind refusal.
    let mut data = sale_data();
    data["accountId"] = json!({"id": 1});
    data["unitPriceAmount"] = json!("x");
    assert_eq!(
        plan(SALE_RECORDED, data),
        Err(Refusal::Throws("unitPriceAmount"))
    );
}

#[test]
fn a_sale_result_that_is_not_an_object_reads_undefined_members() {
    let mut data = sale_data();
    data.as_object_mut().unwrap().remove("unitPriceAmount");
    data["result"] = json!([3, 1]);
    let values = &plan(SALE_RECORDED, data).unwrap()[0].values;
    assert_eq!(
        (values[4].clone(), values[5].clone(), values[6].clone()),
        (None, None, None)
    );
}

#[test]
fn a_sale_stalls_on_coercions_and_member_binds_it_does_not_build() {
    for (applied, refusal) in [
        (json!("3"), Refusal::Coercion("appliedQuantity")),
        (json!(true), Refusal::Coercion("appliedQuantity")),
        (json!([3]), Refusal::Coercion("appliedQuantity")),
    ] {
        let mut data = sale_data();
        data["result"]["appliedQuantity"] = applied;
        assert_eq!(plan(SALE_RECORDED, data), Err(refusal));
    }
    let mut data = sale_data();
    data["soldAt"] = json!({"at": 1});
    assert_eq!(
        plan(SALE_RECORDED, data),
        Err(Refusal::ObjectBind("soldAt"))
    );
    let mut data = sale_data();
    data["currencyCode"] = json!(["USD"]);
    assert_eq!(
        plan(SALE_RECORDED, data),
        Err(Refusal::ArrayBind("currencyCode"))
    );
}

#[test]
fn a_creation_writes_the_item_then_its_receipt_with_the_acquisition_time() {
    let planned = plan(
        ITEM_CREATED,
        json!({
            "itemId": "itm_1",
            "accountId": 42,
            "receipt": receipt(),
            "acquisitionOccurrence": {
                "kind": "occurred",
                "occurredAt": "2026-11-01T00:00:00.000Z",
                "source": "seller-supplied",
            },
        }),
    )
    .unwrap();
    assert_eq!(
        planned,
        vec![
            Statement {
                sql: ITEM,
                values: some(&[Some("itm_1"), Some("42")]),
            },
            Statement {
                sql: RECEIPT_ENTRY,
                values: some(&[
                    Some("evt_1"),
                    Some("evt_1"),
                    None,
                    Some("itm_1"),
                    Some("2"),
                    Some("actual"),
                    Some("USD"),
                    Some("500"),
                    Some("2026-11-01T00:00:00.000Z"),
                    Some("seller-supplied"),
                    Some(AT),
                ]),
            },
        ]
    );
}

/// The incumbent writes the item before it reads the receipt, so a receipt
/// throw outranks an item bind this port does not build.
#[test]
fn a_creation_throws_on_its_receipt_before_refusing_an_item_bind() {
    assert_eq!(
        plan(
            ITEM_CREATED,
            json!({"itemId": ["i"], "accountId": "a", "receipt": null})
        ),
        Err(Refusal::Throws("receipt"))
    );
    assert_eq!(
        plan(ITEM_CREATED, json!({"itemId": "i", "accountId": {"id": 1}})),
        Err(Refusal::ObjectBind("accountId"))
    );
    assert_eq!(
        plan(
            ITEM_CREATED,
            json!({"itemId": ["i"], "receipt": {"quantity": "2"}})
        ),
        Err(Refusal::ArrayBind("itemId"))
    );
}

#[test]
fn a_stock_event_without_a_positive_receipt_writes_no_entry() {
    let item = |receipt: Option<Value>| {
        let mut data = json!({"itemId": "itm_1", "accountId": "acc_1"});
        if let Some(receipt) = receipt {
            data["receipt"] = receipt;
        }
        data
    };
    assert_eq!(plan(ITEM_CREATED, item(None)).unwrap().len(), 1);
    for quantity in [json!(0), json!(-1), json!(null), json!(false)] {
        let receipt = json!({"quantity": quantity, "status": "actual"});
        assert_eq!(
            plan(ITEM_CREATED, item(Some(receipt.clone())))
                .unwrap()
                .len(),
            1
        );
        assert_eq!(plan(ITEM_ADJUSTED, item(Some(receipt))).unwrap(), vec![]);
    }
    assert_eq!(plan(ITEM_ADJUSTED, item(None)).unwrap(), vec![]);
}

#[test]
fn a_corrected_card_keeps_the_receipt_of_the_item_it_was_before() {
    for from in [json!("itm_0"), json!(""), json!(null)] {
        for receipt in [receipt(), json!(null), json!({"quantity": "2"})] {
            let data = json!({
                "itemId": "itm_1",
                "accountId": "acc_1",
                "correctedFromItemId": from,
                "receipt": receipt,
            });
            assert_eq!(
                plan(ITEM_CREATED, data.clone()).unwrap(),
                vec![Statement {
                    sql: ITEM,
                    values: some(&[Some("itm_1"), Some("acc_1")]),
                }],
                "{data}"
            );
            assert_eq!(plan(ITEM_ADJUSTED, data).unwrap(), vec![]);
        }
    }
}

#[test]
fn a_corrected_card_goes_on_from_the_entry_its_receipt_names() {
    let data = |from: Value, receipt: Value| {
        json!({
            "itemId": "itm_1",
            "accountId": "acc_1",
            "correctedFromItemId": "itm_0",
            "correctedFromReceipt": from,
            "receipt": receipt,
            "acquisitionOccurrence": {
                "kind": "occurred",
                "occurredAt": "2026-11-01T00:00:00.000Z",
                "source": "seller-supplied",
            },
        })
    };
    let entry = |receipt: Option<&str>, corrects: Option<&str>| Statement {
        sql: RECEIPT_ENTRY,
        values: some(&[
            Some("evt_1"),
            receipt,
            corrects,
            Some("itm_1"),
            Some("2"),
            Some("actual"),
            Some("USD"),
            Some("500"),
            None,
            None,
            Some(AT),
        ]),
    };
    let from = json!({"receiptId": "evt_0", "entryId": "evt_00"});
    let planned = plan(ITEM_CREATED, data(from.clone(), receipt())).unwrap();
    assert_eq!(planned.len(), 2);
    assert_eq!(planned[1], entry(Some("evt_0"), Some("evt_00")));
    for loose in [json!("evt_0"), json!({})] {
        let planned = plan(ITEM_CREATED, data(loose, receipt())).unwrap();
        assert_eq!(planned[1], entry(None, None));
    }
    let nothing = json!({"quantity": 0});
    for from in [from.clone(), json!(null)] {
        let planned = plan(ITEM_CREATED, data(from, nothing.clone())).unwrap();
        assert_eq!(planned.len(), 1);
    }
    for (from, receipt, thrown) in [
        (from, json!(null), "receipt"),
        (json!(null), receipt(), "correctedFromReceipt"),
    ] {
        assert_eq!(
            plan(ITEM_CREATED, data(from, receipt)),
            Err(Refusal::Throws(thrown))
        );
    }
    // Without the item it was before, it is a purchase of its own.
    let mut bought = data(json!(null), receipt());
    bought
        .as_object_mut()
        .unwrap()
        .remove("correctedFromItemId");
    let values = &plan(ITEM_CREATED, bought).unwrap()[1].values;
    assert_eq!(values[1..3], some(&[Some("evt_1"), None]));
    assert_eq!(values[9].as_deref(), Some("seller-supplied"));
}

#[test]
fn a_receipt_the_incumbent_reads_loosely_binds_what_it_reads() {
    // An undefined quantity compares as NaN, so the entry is written with
    // NULLs, which PostgreSQL then refuses on both sides; a string receipt
    // reads every member as undefined; `true` compares as 1.
    let adjusted = |receipt: Value, occurrence: Value| {
        plan(
            ITEM_ADJUSTED,
            json!({"itemId": "itm_1", "receipt": receipt, "acquisitionOccurrence": occurrence}),
        )
        .unwrap()
        .remove(0)
        .values
    };
    let values = adjusted(json!({"status": "unknown"}), json!({"kind": "recorded"}));
    assert_eq!(values[4], None);
    assert_eq!(values[5].as_deref(), Some("unknown"));
    assert_eq!((values[8].clone(), values[9].clone()), (None, None));
    let values = adjusted(json!("receipt"), json!("occurred"));
    assert_eq!(
        values[3..10],
        some(&[Some("itm_1"), None, None, None, None, None, None])
    );
    let values = adjusted(json!({"quantity": true}), json!(null));
    assert_eq!(values[4].as_deref(), Some("true"));
    assert_eq!(
        plan(ITEM_ADJUSTED, json!({"receipt": null})),
        Err(Refusal::Throws("receipt"))
    );
    assert_eq!(
        plan(ITEM_ADJUSTED, json!({"receipt": {"quantity": "2"}})),
        Err(Refusal::Coercion("quantity"))
    );
    assert_eq!(
        plan(
            ITEM_ADJUSTED,
            json!({"receipt": {"quantity": 1, "totalCents": {"n": 1}}})
        ),
        Err(Refusal::ObjectBind("totalCents"))
    );
}

#[test]
fn a_correction_names_the_entry_it_replaces_and_carries_no_time() {
    let planned = plan(
        COST_CORRECTED,
        json!({
            "itemId": "itm_1",
            "receiptId": "evt_0",
            "correctsEntryId": "evt_0",
            "reason": "typo",
            "receipt": {"quantity": 2, "status": "estimated", "currencyCode": null, "totalCents": 1.5e3},
        }),
    )
    .unwrap();
    assert_eq!(
        planned,
        vec![Statement {
            sql: RECEIPT_ENTRY,
            values: some(&[
                Some("evt_1"),
                Some("evt_0"),
                Some("evt_0"),
                Some("itm_1"),
                Some("2"),
                Some("estimated"),
                None,
                Some("1500"),
                None,
                None,
                Some(AT),
            ]),
        }]
    );
    for receipt in [None, Some(json!(null))] {
        let mut data = json!({"itemId": "itm_1"});
        if let Some(receipt) = receipt {
            data["receipt"] = receipt;
        }
        assert_eq!(plan(COST_CORRECTED, data), Err(Refusal::Throws("receipt")));
    }
}

#[test]
fn other_types_write_nothing_and_a_non_object_payload_stalls() {
    assert_eq!(plan("inventory.item.deleted", json!(null)).unwrap(), vec![]);
    for kind in EVENT_TYPES {
        assert_eq!(plan(kind, json!([])), Err(Refusal::Data));
        assert_eq!(plan(kind, json!("x")), Err(Refusal::Data));
    }
}
