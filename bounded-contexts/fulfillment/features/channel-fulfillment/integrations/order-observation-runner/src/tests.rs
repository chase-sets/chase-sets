use super::*;

const AT: &str = "2026-12-01T00:00:00.000Z";
const AUTHOR: Author<'_> = Author {
    tenant: "tnt_1",
    account: "acc_1",
};

fn fact(version: i64, kind: &str, payload: Value) -> Fact {
    Fact {
        id: format!("evt_{version}"),
        stream: format!("{STREAM}cfr_1"),
        version,
        position: version,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn stored(version: i64, kind: &str, payload: Value) -> Stored {
    Stored {
        fact: fact(version, kind, payload),
        tenant: "tnt_1".into(),
        account: "acc_1".into(),
    }
}

fn accepted() -> Value {
    json!({
        "accountId": "acc_1", "providerKey": "tcgplayer", "connectionId": "con_1",
        "externalOrderReference": "ord_1", "acceptedAt": "2026-11-30T00:00:00.000Z",
        "orderedAt": "2026-11-29T00:00:00.000Z", "status": "active", "shippingOption": "standard",
        "shipTo": { "name": "A", "line1": "1 St", "line2": "", "city": "C", "state": "IL",
            "postalCode": "60601", "country": "US", "email": "dropped" },
        "lines": [{
            "saleKey": { "providerKey": "tcgplayer" }, "storageLocationId": "loc_1",
            "productId": "prod_1", "quantity": 2,
        }],
        "productAmount": "20.00", "shippingAmount": "1.00", "currencyCode": "USD",
    })
}

fn status(status: &str) -> Value {
    json!({
        "accountId": "acc_1", "providerKey": "tcgplayer", "connectionId": "con_1",
        "externalOrderReference": "ord_1", "status": status,
    })
}

/// `value` with members replaced, or removed by null.
fn with(mut value: Value, changes: Value) -> Value {
    let fields = value.as_object_mut().unwrap();
    for (key, change) in changes.as_object().unwrap() {
        match change {
            Value::Null => fields.remove(key),
            change => fields.insert(key.clone(), change.clone()),
        };
    }
    value
}

fn reads() -> Reads {
    Reads {
        policy: None,
        measures: vec![("prod_1".into(), Some(measure()))],
        origins: vec![("loc_1".into(), Some(json!({ "line1": "9 Ave" })))],
    }
}

fn measure() -> Value {
    json!({
        "unitLengthInches": 3.5, "unitWidthInches": 2.5, "unitHeightInches": 0.012,
        "unitWeightOunces": 0.07, "physicalFlags": ["bendable"], "stackBehavior": "stackable",
        "measureVersion": "m1",
    })
}

fn planned(data: &Value, reads: &Reads) -> Result<Value, Stop> {
    record(data.as_object().unwrap(), reads)
}

/// The stream an acceptance of `data` made, and whatever follows.
fn created(data: &Value, after: &[(&str, Value)]) -> Vec<Stored> {
    let mut history: Vec<Stored> = creation(planned(data, &reads()).unwrap())
        .into_iter()
        .zip(1..)
        .map(|((kind, payload), version)| stored(version, kind, payload))
        .collect();
    for (kind, payload) in after {
        history.push(stored(history.len() as i64 + 1, kind, payload.clone()));
    }
    history
}

fn decided(data: &Value, history: &[Stored]) -> Result<Decision, Stop> {
    let row = fact(9, ACCEPTED, data.clone());
    decide(&row, data.as_object().unwrap(), AUTHOR, history)
}

/// The kind a fact appends, or none.
fn appends(data: &Value, history: &[Stored]) -> Option<&'static str> {
    match decided(data, history).unwrap() {
        Decision::Nothing => None,
        Decision::Create => Some(CREATED),
        Decision::Append(kind, _) => Some(kind),
    }
}

#[test]
fn the_replay_matches_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let named = |within: &Value, list: &str| -> Value {
        let entries = within[list].as_array().unwrap().iter();
        let found: Vec<_> = entries
            .filter(|entry| entry["projectionName"] == json!(PROJECTION))
            .collect();
        assert_eq!(found.len(), 1, "{list}");
        found[0].clone()
    };
    assert!(REPLAY.valid());
    let s = named(&contract, "runners");
    assert_eq!(s["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(s["handlerKind"], json!("projection"));
    assert_eq!(s["sourceContextName"], json!(REPLAY.source));
    assert_eq!(s["targetContextName"], json!(REPLAY.target));
    assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(s["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
    // Narrower than the incumbent's: see REPLAY.
    assert_eq!(s["checkpointBatchSize"], json!(100));
    assert_eq!(REPLAY.checkpoint_stride.get(), 1);
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(REPLAY.event_types));
    assert_eq!(CHECKPOINT, format!("{PROJECTION}:{}:v1", REPLAY.source));
    assert_eq!(LEASE, format!("projection-group:fulfillment.{PROJECTION}"));
    let g = named(&context, "projectionGroups");
    assert!(g.get("handlerKind").is_none());
    assert_eq!(g["sideEffectOnly"], json!(true));
    assert_eq!(g["resetStrategy"], json!("replay-only"));
    assert_eq!(g["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(g["sourceContextNames"], json!([REPLAY.source]));
    assert!(g.get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            include_str!("../../observations.ts"),
            "",
            "",
            0xfaea_b74f_e4cf_5b96,
        ),
        (
            include_str!("../../accepted-order.ts"),
            "",
            "",
            0x355b_b136_25d2_0eff,
        ),
        (
            include_str!("../../snapshot.ts"),
            "",
            "",
            0x2b57_d519_9257_a981,
        ),
        (
            include_str!("../../../domain/record.ts"),
            "",
            "",
            0x750a_2ce3_d01a_d0ec,
        ),
        (
            include_str!("../../../../../../../contracts/product-measures/index.ts"),
            "export const defaultPackagePlanPolicy",
            "",
            0x2f06_baba_ce02_f2cc,
        ),
        (
            include_str!(
                "../../../../../../ordering/features/postage-policies/read-model/queries.ts"
            ),
            "export async function getActivePostagePolicy",
            "\n}\n",
            0x7119_58fa_dc41_423d,
        ),
        (
            include_str!("../../../../../../ordering/features/postage-policies/api/runtime.ts"),
            "export async function getActivePolicy",
            "\n}\n",
            0xaa9d_6afb_7194_a4b9,
        ),
        (
            include_str!(
                "../../../../../../catalog/features/product-measures/read-model/queries.ts"
            ),
            "export async function listResolvedProductMeasuresByProductIds",
            "\n}\n",
            0x7ef5_d3ff_c138_638b,
        ),
        (
            include_str!(
                "../../../../../../inventory/features/storage-locations/read-model/queries.ts"
            ),
            "export async function getStorageLocation",
            "\n}\n",
            0x01b2_1a92_f916_9f38,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let text = text.replace('\r', "");
            let start = text.find(from).unwrap();
            let end = match *to {
                "" => text.len(),
                to => start + text[start..].find(to).unwrap(),
            };
            let hash = text[start..end]
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from}|{to} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

#[test]
fn a_record_is_named_by_its_connection_provider_and_order() {
    let id = record_id(accepted().as_object().unwrap());
    assert_eq!(
        id,
        format!(
            "cfr_{}",
            hex(&Sha256::digest(r#"["con_1","tcgplayer","ord_1"]"#))
        )
    );
    let other = with(accepted(), json!({ "accountId": "acc_2" }));
    assert_eq!(id, record_id(other.as_object().unwrap()));
    // `JSON.stringify` writes a missing member of a list as null.
    let unnamed = with(accepted(), json!({ "providerKey": null }));
    assert_eq!(
        record_id(unnamed.as_object().unwrap()),
        format!("cfr_{}", hex(&Sha256::digest(r#"["con_1",null,"ord_1"]"#)))
    );
}

#[test]
fn other_facts_and_a_payload_that_is_no_object_are_not_observations() {
    assert_eq!(observation(&fact(1, "channels.other", json!({}))), Ok(None));
    // A part does nothing until the acceptance that completes its order.
    assert_eq!(observation(&fact(1, ACCEPTED_PART, json!({}))), Ok(None));
    for kind in EVENT_TYPES {
        assert_eq!(observation(&fact(1, kind, json!([]))), Err(Stop::Data));
    }
}

/// What Channels reports of an order in parts: each part, then the acceptance
/// that completes them.
fn reported(order: &Value, parts: usize) -> Vec<(&'static str, Value)> {
    let text = js::stringify(order);
    let named = |data| {
        let names = json!({
            "accountId": order["accountId"], "connectionId": order["connectionId"],
            "providerKey": order["providerKey"],
            "externalOrderReference": order["externalOrderReference"],
        });
        with(names, data)
    };
    let slices = text.as_bytes().chunks(text.len().div_ceil(parts));
    let mut events: Vec<_> = slices
        .enumerate()
        .map(|(index, slice)| {
            let part = json!({ "partIndex": index, "bytes": STANDARD.encode(slice) });
            (ACCEPTED_PART, named(part))
        })
        .collect();
    assert_eq!(events.len(), parts);
    let completed = json!({
        "status": order["status"], "partCount": parts,
        "orderSha256": hex(&Sha256::digest(&text)),
    });
    events.push((ACCEPTED, named(completed)));
    events
}

fn stream(events: Vec<(&str, Value)>) -> Vec<Stored> {
    let numbered = events.into_iter().zip(1..);
    numbered
        .map(|((kind, payload), version)| stored(version, kind, payload))
        .collect()
}

/// The order that the last event of a source stream completes.
fn read_back(stream: &[Stored]) -> Result<Value, Stop> {
    let row = &stream.last().unwrap().fact;
    let data = observation(row).unwrap().unwrap();
    assert!(in_parts(row, data));
    whole_order(data, stream).map(Value::Object)
}

#[test]
fn an_order_in_parts_is_read_back_whole() {
    for (order, parts) in [(large(), 6), (accepted(), 1), (accepted(), 9)] {
        let mut events = reported(&order, parts);
        let whole = read_back(&stream(events.clone())).unwrap();
        // Its text too: a record over the payload limit is hashed as its text.
        assert_eq!(js::stringify(&whole), js::stringify(&order));
        // Its stream may hold other events before the parts.
        events.insert(0, (STATUS_CHANGED, status("active")));
        assert_eq!(read_back(&stream(events)), Ok(whole));
    }
    // A whole order has no parts, nor has a status that counts some.
    let counted = with(status("active"), json!({ "partCount": 1 }));
    for (kind, data) in [(ACCEPTED, accepted()), (STATUS_CHANGED, counted)] {
        let row = fact(1, kind, data);
        assert!(!in_parts(&row, observation(&row).unwrap().unwrap()));
    }
}

#[test]
fn an_acceptance_that_does_not_follow_exactly_its_parts_is_poison() {
    let events = reported(&accepted(), 3);
    let [first, second, third, last] = <[_; 4]>::try_from(events.clone()).unwrap();
    let earlier = (STATUS_CHANGED, status("active"));
    let list = |events: &[&(&'static str, Value)]| -> Vec<(&'static str, Value)> {
        events.iter().map(|event| (*event).clone()).collect()
    };
    let part = |change| {
        let part = (ACCEPTED_PART, with(first.1.clone(), change));
        list(&[&part, &second, &third, &last])
    };
    let completed = |change| {
        let last = (ACCEPTED, with(last.1.clone(), change));
        list(&[&earlier, &first, &second, &third, &last])
    };
    // One part with this text, under its own digest.
    let holding = |text: &str| {
        let change = json!({ "partCount": 1, "orderSha256": hex(&Sha256::digest(text)) });
        vec![
            part(json!({ "bytes": STANDARD.encode(text) })).remove(0),
            completed(change).remove(4),
        ]
    };
    let order = |change| js::stringify(&with(accepted(), change));
    // The digest is of the first part alone, so it does not show the second's.
    let mut unread = holding(&order(json!({})));
    let second_part = with(second.1.clone(), json!({ "bytes": null }));
    unread.insert(1, (ACCEPTED_PART, second_part));
    unread[2].1["partCount"] = json!(2);
    for whole in [
        part(json!({})),
        completed(json!({})),
        holding(&order(json!({}))),
    ] {
        assert_eq!(read_back(&stream(whole)), Ok(accepted()));
    }
    for (damage, events) in [
        ("no parts", list(&[&last])),
        ("no first part", list(&[&second, &third, &last])),
        ("no middle part", list(&[&earlier, &first, &third, &last])),
        ("no last part", list(&[&earlier, &first, &second, &last])),
        ("a part twice", list(&[&first, &first, &third, &last])),
        (
            "parts out of order",
            list(&[&second, &first, &third, &last]),
        ),
        (
            "an event after its parts",
            list(&[&first, &second, &third, &earlier, &last]),
        ),
        (
            "another event for a part",
            list(&[&(STATUS_CHANGED, first.1.clone()), &second, &third, &last]),
        ),
        ("a part of another index", part(json!({ "partIndex": 3 }))),
        ("a part without bytes", part(json!({ "bytes": null }))),
        ("a part without bytes under a digest that fits", unread),
        ("a part that is not base64", part(json!({ "bytes": "?" }))),
        (
            "a changed part",
            part(json!({ "bytes": second.1["bytes"] })),
        ),
        (
            "a part of another order",
            part(json!({ "externalOrderReference": "ord_2" })),
        ),
        ("a part of no seller", part(json!({ "accountId": null }))),
        ("no part counted", completed(json!({ "partCount": 0 }))),
        ("too few counted", completed(json!({ "partCount": 2 }))),
        ("too many counted", completed(json!({ "partCount": 4 }))),
        ("a half counted", completed(json!({ "partCount": 3.5 }))),
        (
            "a count that is text",
            completed(json!({ "partCount": "3" })),
        ),
        (
            "another digest",
            completed(json!({ "orderSha256": "0".repeat(64) })),
        ),
        ("no digest", completed(json!({ "orderSha256": null }))),
        ("another status", completed(json!({ "status": "refunded" }))),
        ("no status", completed(json!({ "status": null }))),
        ("parts that are not JSON", holding("{")),
        ("parts that are no order", holding("[]")),
        (
            "the parts of another order",
            holding(&order(json!({ "externalOrderReference": "ord_2" }))),
        ),
        (
            "the parts of an order without a connection",
            holding(&order(json!({ "connectionId": null }))),
        ),
    ] {
        assert_eq!(read_back(&stream(events)), Err(Stop::Poison), "{damage}");
    }
    type Change = fn(&mut Stored);
    let changes: [(&str, Change); 4] = [
        ("stream", |part| part.fact.stream.push('2')),
        ("version", |part| part.fact.version = 0),
        ("tenant", |part| part.tenant = "tnt_2".into()),
        ("account", |part| part.account = "acc_2".into()),
    ];
    for (other, change) in changes {
        let mut stream = stream(events.clone());
        change(&mut stream[0]);
        assert_eq!(
            read_back(&stream),
            Err(Stop::Poison),
            "a part of another {other}"
        );
    }
}

#[test]
fn an_order_is_accepted_once_and_a_status_waits_for_it() {
    assert_eq!(appends(&accepted(), &[]), Some(CREATED));
    assert_eq!(decided(&status("cancelled"), &[]), Err(Stop::Waiting));
    let history = created(&accepted(), &[]);
    assert_eq!(appends(&accepted(), &history), None);
    assert_eq!(appends(&status("active"), &history), None);
}

#[test]
fn a_status_cancels_before_the_label_and_flags_after_it() {
    let label = (LABELLED, json!({}));
    let dispatch = (DISPATCHED, json!({}));
    let flag = |status| (FLAGGED, json!({ "providerStatus": status }));
    for (after, reported, kind) in [
        (vec![], "cancelled", Some(CANCELLED)),
        (vec![], "refunded", Some(CANCELLED)),
        (vec![label.clone()], "cancelled", Some(FLAGGED)),
        (vec![label.clone(), dispatch], "refunded", Some(FLAGGED)),
        (vec![label.clone(), flag("cancelled")], "cancelled", None),
        (
            vec![label.clone(), flag("cancelled")],
            "refunded",
            Some(FLAGGED),
        ),
        (
            vec![label.clone(), (DELIVERED, json!({}))],
            "refunded",
            None,
        ),
        (vec![(CANCELLED, json!({})), label], "refunded", None),
    ] {
        let history = created(&accepted(), &after);
        assert_eq!(
            appends(&status(reported), &history),
            kind,
            "{after:?} {reported}"
        );
    }
    let history = created(&accepted(), &[]);
    let id = record_id(accepted().as_object().unwrap());
    assert_eq!(
        decided(&status("refunded"), &history),
        Ok(Decision::Append(
            CANCELLED,
            json!({
                "channelFulfillmentRecordId": id, "sellerAccountId": "acc_1",
                "providerStatus": "refunded", "changedAt": AT,
            })
        ))
    );
    // One the channel had already cancelled when it was accepted.
    let ended = with(accepted(), json!({ "status": "refunded" }));
    assert_eq!(appends(&status("cancelled"), &created(&ended, &[])), None);
}

#[test]
fn an_order_that_is_not_the_records_own_quarantines_it_once() {
    let history = created(&accepted(), &[]);
    let line = |change| with(accepted()["lines"][0].clone(), change);
    let lines = |change| with(accepted(), json!({ "lines": [line(change)] }));
    for foreign in [
        with(accepted(), json!({ "accountId": "acc_2" })),
        lines(json!({ "quantity": 3 })),
        with(accepted(), json!({ "lines": [] })),
        with(status("cancelled"), json!({ "accountId": "acc_2" })),
    ] {
        assert_eq!(appends(&foreign, &history), Some(QUARANTINED), "{foreign}");
    }
    // A double equal to the stored one is the same quantity.
    assert_eq!(appends(&lines(json!({ "quantity": 2.0 })), &history), None);
    let elsewhere = lines(json!({ "saleKey": { "providerKey": "ebay" } }));
    assert_eq!(appends(&elsewhere, &[]), Some(QUARANTINED));
    assert_eq!(
        decided(&lines(json!({ "saleKey": null })), &[]),
        Err(Stop::Poison)
    );
    let row = fact(1, ACCEPTED, accepted());
    let tenant = Author {
        tenant: "tnt_2",
        ..AUTHOR
    };
    let decision = decide(&row, accepted().as_object().unwrap(), tenant, &history);
    assert!(matches!(decision, Ok(Decision::Append(QUARANTINED, _))));
    let ended = created(&accepted(), &[(QUARANTINED, json!({}))]);
    for data in [accepted(), status("cancelled"), elsewhere] {
        assert_eq!(appends(&data, &ended), None);
    }
}

fn large() -> Value {
    let line = |n: usize| {
        let title = "\u{96ea}".repeat(74);
        with(
            accepted()["lines"][0].clone(),
            json!({ "productId": format!("prod_{n:040}"), "itemTitle": title }),
        )
    };
    with(
        accepted(),
        json!({ "lines": (0..500).map(line).collect::<Vec<_>>() }),
    )
}

#[test]
fn a_record_over_the_payload_limit_is_split_and_read_back() {
    let history = created(&large(), &[]);
    assert!(history.len() > 2);
    for event in &history {
        assert!(js::stringify(&event.fact.payload).len() <= PAYLOAD_LIMIT);
    }
    let whole = planned(&large(), &reads()).unwrap();
    assert_eq!(snapshot(&history).unwrap(), Some(whole));
    assert_eq!(appends(&large(), &history), None);
    // Each broken proof of the whole leaves a record that proves nothing.
    let broken = |change: fn(&mut Vec<Stored>)| {
        let mut history = created(&large(), &[]);
        change(&mut history);
        appends(&large(), &history)
    };
    let changes: [fn(&mut Vec<Stored>); 8] = [
        |history| history[0].tenant = "tnt_2".into(),
        |history| history[1].account = "acc_2".into(),
        |history| history[0].fact.payload["partIndex"] = json!(1),
        |history| history[0].fact.payload["bytes"] = json!("AAAA"),
        |history| history[1].fact.payload["channelFulfillmentRecordId"] = json!("x"),
        |history| history.last_mut().unwrap().fact.payload["partCount"] = json!(1),
        |history| history.last_mut().unwrap().fact.payload["createdAt"] = json!("x"),
        |history| {
            let (version, part) = (history.len() as i64 + 1, &history[0].fact.payload);
            history.push(stored(version, PART, part.clone()));
        },
    ];
    for change in changes {
        assert_eq!(broken(change), Some(QUARANTINED));
    }
}

#[test]
fn the_record_keeps_the_order_and_drops_what_the_channel_need_not_send() {
    let record = planned(&accepted(), &reads()).unwrap();
    let names: Vec<&String> = record.as_object().unwrap().keys().collect();
    assert_eq!(
        names,
        [
            "sellerAccountId",
            "connectionId",
            "providerKey",
            "externalOrderReference",
            "orderedAt",
            "acceptedAt",
            "status",
            "shippingOption",
            "lines",
            "shipTo",
            "productAmount",
            "shippingAmount",
            "currencyCode",
            "channelFulfillmentRecordId",
            "createdAt",
            "origins",
            "packagePlan",
            "exceptions",
        ]
    );
    assert_eq!(
        js::stringify(&record["shipTo"]),
        r#"{"name":"A","line1":"1 St","city":"C","state":"IL","postalCode":"60601","country":"US"}"#
    );
    assert_eq!(
        record["packagePlan"]["packages"][0]["mailpieceClass"],
        "letter"
    );
    assert_eq!(record["exceptions"], json!([]));
    // The channel keeps the address and asks for tracking.
    let mut kept = with(accepted(), json!({ "label": "tracked" }));
    kept["shipTo"] = Value::Null;
    let record = planned(&kept, &reads()).unwrap();
    assert_eq!(
        (&record["shipTo"], &record["label"]),
        (&Value::Null, &json!("tracked"))
    );
    assert_eq!(
        record["packagePlan"]["packages"][0]["mailpieceClass"],
        "parcel"
    );
}

#[test]
fn what_the_plan_misses_is_an_exception_and_a_known_flag_still_signs() {
    let mut data = accepted();
    let line = with(data["lines"][0].clone(), json!({ "productId": "prod_2" }));
    data["lines"].as_array_mut().unwrap().push(line);
    let mut reads = reads();
    // A stored JSON null is no measure and no address.
    reads.measures.push(("prod_2".into(), Some(Value::Null)));
    reads.origins = vec![("loc_1".into(), None)];
    let policy = |flags| {
        json!({
            "signatureRequiredShippingOptions": [], "signatureRequiredPhysicalFlags": flags,
        })
    };
    reads.policy = Some(policy(json!(["bendable"])));
    let record = planned(&data, &reads).unwrap();
    assert_eq!(
        record["exceptions"],
        json!(["ship-from-unresolved", "missing-product-measures"])
    );
    assert_eq!(
        record["packagePlan"]["missingProductIds"],
        json!(["prod_2"])
    );
    let signed = &record["packagePlan"]["postagePolicySnapshot"];
    assert_eq!(
        signed["signatureReasons"],
        json!(["product-type-requires-signature"])
    );
    assert_eq!(signed["shippingEvidenceTier"], "signature-confirmed");
    reads.policy = Some(policy(json!([])));
    let record = planned(&data, &reads).unwrap();
    assert_eq!(
        record["packagePlan"]["postagePolicySnapshot"]["signatureRequired"],
        false
    );
    // A policy the incumbent's plan throws over is retried, not quarantined.
    reads.policy = Some(json!({}));
    assert_eq!(planned(&data, &reads), Err(Stop::Waiting));
}

/// A line of a card that is not linked to a product.
fn unlinked_card(single: bool) -> Value {
    json!({
        "saleKey": { "providerKey": "tcgplayer", "orderLineIdentity": "line_2" },
        "inventoryItemId": null, "storageLocationId": "loc_1", "catalogItemId": null,
        "productId": null, "quantity": 1,
        "listing": { "condition": "Near Mint", "singleCard": single },
    })
}

#[test]
fn a_card_not_linked_to_a_product_is_packed_as_a_single_card() {
    let linked = accepted()["lines"][0].clone();
    let order = |lines: Value| with(accepted(), json!({ "lines": lines }));
    // Two linked cards at 0.07 oz, one unlinked at 0.064 and the 0.4 oz envelope, rounded up.
    for (lines, weight) in [
        (json!([linked, unlinked_card(true)]), 0.61),
        (json!([unlinked_card(true)]), 0.47),
    ] {
        let record = planned(&order(lines), &reads()).unwrap();
        assert_eq!(record["exceptions"], json!([]));
        assert_eq!(record["packagePlan"]["missingProductIds"], json!([]));
        let package = &record["packagePlan"]["packages"][0];
        assert_eq!(package["mailpieceClass"], "letter");
        assert_eq!(package["weightOunces"], weight);
    }
    let record = planned(&order(json!([linked, unlinked_card(false)])), &reads()).unwrap();
    assert_eq!(record["exceptions"], json!(["missing-product-measures"]));
    assert_eq!(
        record["packagePlan"]["missingProductIds"],
        json!(["line_2"])
    );
    assert_eq!(record["packagePlan"]["packages"], json!([]));
    // The incumbent's plan throws over one with no listing, and retries it.
    let bare = with(unlinked_card(true), json!({ "listing": null }));
    assert_eq!(planned(&order(json!([bare])), &reads()), Err(Stop::Waiting));
    // A line that says nothing of its product is not one without a product.
    let silent = with(linked.clone(), json!({ "productId": null }));
    let silent = planned(&order(json!([silent])), &reads());
    assert_eq!(silent, Err(Stop::Coercion("productId")));
    let both = order(json!([unlinked_card(true), linked]));
    assert_eq!(products(both.as_object().unwrap()), Ok(vec!["prod_1"]));
}

#[test]
fn each_name_is_asked_for_once_in_the_lines_order() {
    let data = json!({ "lines": [{ "a": "x" }, { "a": "y" }, { "a": "x" }] });
    let data = data.as_object().unwrap();
    assert_eq!(distinct(data, "a"), Ok(vec!["x", "y"]));
    assert_eq!(distinct(data, "b"), Err(Stop::Coercion("b")));
    let homeless = json!({ "lines": [{ "storageLocationId": null }] });
    assert_eq!(
        distinct(homeless.as_object().unwrap(), "storageLocationId"),
        Err(Stop::Coercion("storageLocationId"))
    );
}
