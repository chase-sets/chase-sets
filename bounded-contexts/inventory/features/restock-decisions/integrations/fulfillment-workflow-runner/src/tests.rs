use super::*;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "fulfillment.shipment-shp_1".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn merged(mut base: Value, members: Value) -> Value {
    for (name, value) in members.as_object().unwrap() {
        base[name] = value.clone();
    }
    base
}

fn reservation(quantity: i32) -> Reservation {
    Reservation {
        request: " rsv_1 ".into(),
        order: "ord_1".into(),
        seller: "acc_1".into(),
        item: "itm_1".into(),
        quantity,
    }
}

fn returned_as(members: Value) -> Value {
    merged(
        json!({ "shipmentId": "shp_1", "reason": "refused", "returnedAt": AT }),
        members,
    )
}

fn intake_with(intake: Value, members: Value) -> Fact {
    let base = json!({
        "facilityId": "fac_1", "stationId": "st_1", "custodyIdentifier": "CUST-1",
        "receivedAt": AT, "disposition": "quarantine",
        "evidence": [{ "attachmentId": "att_1" }],
        "discrepancies": [{ "type": "expected", "observedItemReference": null }],
    });
    let data = json!({
        "returnShipmentId": "rsh_1", "remedyId": "rmd_1", "supportRequestId": "sup_1",
        "intake": merged(base, intake), "metadata": { "policyVersion": "returns-1" },
    });
    fact(INTAKE, merged(data, members))
}

fn create(row: &Fact, history: &[Fact]) -> Result<Option<Value>, Stop> {
    let decided = intake(row)?.unwrap().create(history)?;
    Ok(decided.map(|Decision { kind, payload }| {
        assert_eq!(kind, ITEM_CREATED);
        payload
    }))
}

#[test]
fn the_replays_match_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    for (replay, reset, tables) in [
        (RESTOCK_REPLAY, "truncate-owned-tables", RESTOCK_TABLES),
        (INTAKE_REPLAY, "replay-only", &[][..]),
    ] {
        let named = |within: &Value, list: &str| -> Value {
            let found: Vec<_> = within[list]
                .as_array()
                .unwrap()
                .iter()
                .filter(|entry| entry["projectionName"] == json!(replay.projection))
                .collect();
            assert_eq!(found.len(), 1, "{list}");
            found[0].clone()
        };
        assert!(replay.valid());
        let s = named(&contract, "runners");
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(
            s["checkpointBatchSize"],
            json!(replay.checkpoint_stride.get())
        );
        assert!(matches!(replay.cascades, Cascades::Disabled));
        for unset in [
            "projectionCascadeChunkSize",
            "projectionTransactionTimeoutMs",
            "projectionStatementTimeoutMs",
            "streamPrefixes",
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{unset}");
        }
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["eventTypes"], json!(replay.event_types));
        let projection = replay.projection;
        assert_eq!(
            replay.checkpoint,
            format!("{projection}:{}:v1", replay.source)
        );
        assert_eq!(
            replay.lease,
            format!("projection-group:inventory.{projection}")
        );
        let g = named(&context, "projectionGroups");
        assert!(g.get("handlerKind").is_none());
        assert_eq!(g["resetStrategy"], json!(reset));
        assert_eq!(g["ownedTables"], json!(tables));
        assert_eq!(g["requiredDuringBootstrap"], json!(false));
        assert_eq!(g["sourceContextNames"], json!([replay.source]));
        assert!(g.get("projectionRevision").is_none());
        assert_eq!(replay.revision, 1);
    }
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let restock = include_str!("../../../domain/domain.ts");
    let recovered = include_str!("../../../../recovered-items/domain/recovered-item.ts");
    let common = include_str!("../../../../../support/runtime-support/common.ts");
    let runtime = include_str!("../../../api/runtime.ts");
    let pins = [
        (
            include_str!("../../../../../index.ts"),
            "\"fulfillment.inventory-fulfillment-restock-workflow\"",
            "seed: seedInventoryDatabase",
            0x661c_64e5_9a72_d082,
        ),
        (restock, "", "", 0x02c1_33e9_355a_4fae),
        (
            runtime,
            "export function restockDecisionId(",
            "    recordDecision: async",
            0x5cb4_cc24_601c_5b58,
        ),
        (
            include_str!("../../../read-model/projection.ts"),
            "export function buildInventoryFulfillmentSourceProjectionHandlers(",
            "",
            0x28af_7683_af45_cff6,
        ),
        (
            include_str!("../../../read-model/queries.ts"),
            "export async function getFulfillmentShipmentSource(",
            "",
            0x3a16_8b45_32ee_a779,
        ),
        (
            recovered,
            "function required(",
            "function assertActive(",
            0xb4a2_6515_07f8_79ba,
        ),
        (
            recovered,
            "    case \"CreateRecoveredItem\": {",
            "    case \"IdentifyRecoveredItem\":",
            0xb108_402e_de5c_a088,
        ),
        (
            recovered,
            "export const evolveRecoveredItem",
            "",
            0x5080_a149_8475_17de,
        ),
        (
            include_str!("../../../../recovered-items/api/runtime.ts"),
            "export function recoveredItemIdForReturnShipment(",
            "    execute: async",
            0xcc56_f72d_f16a_cae5,
        ),
        (
            common,
            "export function assert(",
            "export function ensureNonNegativeInteger(",
            0x8119_08a2_d72e_f1a1,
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
fn the_ids_are_the_incumbents() {
    // printf 'ord_1:itm_1' | sha256sum, and of rsh_1.
    assert_eq!(reservation(1).decision(), "rstk_059bfd815c748b57126905a9");
    let row = intake_with(json!({}), json!({}));
    assert_eq!(
        intake(&row).unwrap().unwrap().item(),
        "rcv_ad5b2af2ce3c2ff00a603087"
    );
}

#[test]
fn a_created_shipment_binds_what_the_incumbent_does() {
    let row = |data| fact(CREATED, data);
    let data = json!({ "shipmentId": "shp_1", "orderId": " ord_1", "sellerAccountId": "acc_1", "createdAt": AT });
    assert_eq!(
        created(&row(data)).unwrap().unwrap(),
        [Some("shp_1"), Some(" ord_1"), None, Some("acc_1"), Some(AT)]
    );
    let number = row(json!({ "shipmentId": 5 }));
    assert_eq!(created(&number), Err(Stop::Shape));
    assert_eq!(created(&row(json!([]))), Err(Stop::Data));
    assert_eq!(created(&fact(RETURNED, json!([]))), Ok(None));
}

#[test]
fn a_return_is_looked_up_by_its_shipment() {
    let row = |data| fact(RETURNED, data);
    let found = row(json!({ "shipmentId": " shp_1" }));
    assert_eq!(returned(&found), Ok(Some(" shp_1")));
    assert_eq!(returned(&row(json!({}))), Err(Stop::Poison));
    let number = row(json!({ "shipmentId": 5 }));
    assert_eq!(returned(&number), Err(Stop::Shape));
    assert_eq!(returned(&row(json!("shp_1"))), Err(Stop::Data));
    assert_eq!(returned(&fact(CREATED, json!([]))), Ok(None));
}

#[test]
fn a_return_marks_each_reservation_pending_once() {
    let said = returned_as(json!({ "reason": " \n", "returnedAt": " 3 December " }));
    let marked = reservation(2).mark(&[], &said).unwrap().unwrap();
    let expected = json!({
        "decisionId": reservation(2).decision(), "accountId": "acc_1", "orderId": "ord_1",
        "itemId": "itm_1", "quantity": 2, "source": "shipment-returned",
        "sourceRef": { "orderId": "ord_1", "reservationRequestId": "rsv_1" },
        "shipmentId": "shp_1", "returnReason": null, "pendingAt": "3 December",
    });
    assert_eq!(marked.kind, PENDING);
    assert_eq!(marked.payload, expected);

    // The same stock again, whatever the return says and even once decided.
    let pending = || {
        fact(
            PENDING,
            merged(expected.clone(), json!({ "quantity": 2.0 })),
        )
    };
    let again = returned_as(json!({ "shipmentId": "shp_2" }));
    assert_eq!(reservation(2).mark(&[pending()], &again), Ok(None));
    let decided = [pending(), fact(RECORDED, json!({}))];
    assert_eq!(reservation(2).mark(&decided, &again), Ok(None));
}

#[test]
fn a_return_the_incumbent_throws_on_quarantines() {
    let refused = |quantity, history: &[Fact], members| {
        let mark = reservation(quantity).mark(history, &returned_as(members));
        assert_eq!(mark, Err(Stop::Poison));
    };
    let kept = |members| {
        let base =
            json!({ "accountId": "acc_1", "orderId": "ord_1", "itemId": "itm_1", "quantity": 1 });
        fact(PENDING, merged(base, members))
    };
    assert_eq!(
        reservation(1).mark(&[kept(json!({}))], &returned_as(json!({}))),
        Ok(None)
    );
    refused(2, &[kept(json!({}))], json!({}));
    for other in ["accountId", "orderId", "itemId"] {
        refused(1, &[kept(json!({ other: "other" }))], json!({}));
    }
    refused(1, &[fact(RECORDED, json!({}))], json!({}));
    refused(
        1,
        &[fact("inventory.restock-decision.other", json!({}))],
        json!({}),
    );
    refused(1, &[], json!({ "returnedAt": null }));
    refused(1, &[], json!({ "reason": 5 }));
}

#[test]
fn an_intake_creates_one_recovered_item() {
    let row = intake_with(
        json!({
            "facilityId": " fac_1", "stationId": "st_1 ", "custodyIdentifier": " CUST-1 ",
            "receivedAt": " 3 December 2026 ",
            "evidence": [{ "attachmentId": " att_2" }, { "attachmentId": " " }, { "attachmentId": "att_2" }, { "attachmentId": "att_1" }],
            "discrepancies": [
                { "type": "expected", "observedItemReference": "" },
                { "type": "damaged", "observedItemReference": " line_1 " },
                { "type": "extra", "observedItemReference": "line_2" },
            ],
        }),
        json!({ "remedyId": " rmd_1" }),
    );
    let created = create(&row, &[]).unwrap().unwrap();
    let item = intake(&row).unwrap().unwrap().item();
    assert_eq!(
        created,
        json!({
            "recoveredItemId": item, "returnShipmentId": "rsh_1", "remedyId": "rmd_1",
            "custodyLocationId": "fac_1:st_1", "custodyIdentifier": "CUST-1",
            "evidenceReferences": ["att_2", "att_1"], "intakeDisposition": "quarantine",
            "hasDiscrepancy": true, "observedItemReference": "line_1",
            "policyVersion": "returns-1", "receivedAt": "3 December 2026",
        })
    );

    // Whatever became of the item since, unless its source was corrected.
    let plain = intake_with(json!({}), json!({}));
    let first = || fact(ITEM_CREATED, create(&plain, &[]).unwrap().unwrap());
    let later = |kind| [first(), fact(kind, json!({}))];
    for kind in ITEM_OTHERS {
        assert_eq!(create(&plain, &later(kind)), Ok(None), "{kind}");
    }
    let corrected = |to: &str| {
        let data = json!({ "correctedReturnShipmentId": to });
        [first(), fact(SOURCE_CORRECTED, data)]
    };
    assert_eq!(create(&plain, &corrected("rsh_1")), Ok(None));
    assert_eq!(create(&plain, &corrected("rsh_2")), Err(Stop::Poison));
    // The command compares the ids as the fact has them.
    let spaced = intake_with(json!({}), json!({ "remedyId": "rmd_1 " }));
    assert_eq!(create(&spaced, &[first()]), Err(Stop::Poison));
    assert_eq!(
        create(&plain, &later("inventory.recovered-item.other")),
        Err(Stop::Poison)
    );
}

#[test]
fn an_intake_reads_its_lists_as_the_handler_does() {
    let seen = |discrepancies: Value| {
        let row = intake_with(json!({ "discrepancies": discrepancies }), json!({}));
        create(&row, &[]).map(|created| {
            let created = created.unwrap();
            (
                created["hasDiscrepancy"] == true,
                created["observedItemReference"].clone(),
            )
        })
    };
    assert_eq!(seen(json!([])), Ok((false, Value::Null)));
    assert_eq!(seen(json!([5])), Ok((true, Value::Null)));
    // Both searches stop before the null.
    let stops = json!([{ "type": "extra", "observedItemReference": "line_1" }, null]);
    assert_eq!(seen(stops), Ok((true, json!("line_1"))));
    let reaches = json!([{ "type": "extra", "observedItemReference": 0 }, null]);
    assert_eq!(seen(reaches), Err(Stop::Poison));
    let number = json!([{ "type": "expected", "observedItemReference": 5 }]);
    assert_eq!(seen(number), Err(Stop::Poison));
}

#[test]
fn an_intake_the_incumbent_throws_on_quarantines_and_an_unread_one_stalls() {
    let stop = |intake, members| create(&intake_with(intake, members), &[]).unwrap_err();
    for intake in [
        json!({ "evidence": null }),
        json!({ "evidence": [] }),
        json!({ "evidence": [null] }),
        json!({ "evidence": [{}] }),
        json!({ "evidence": [{ "attachmentId": " " }] }),
        json!({ "discrepancies": {} }),
        json!({ "custodyIdentifier": " " }),
        json!({ "receivedAt": " " }),
        json!({ "receivedAt": null }),
        json!({ "facilityId": 5, "custodyIdentifier": " " }),
    ] {
        assert_eq!(stop(intake.clone(), json!({})), Stop::Poison, "{intake}");
    }
    for members in [
        json!({ "intake": null }),
        json!({ "metadata": null }),
        json!({ "metadata": {} }),
        json!({ "returnShipmentId": null }),
        json!({ "returnShipmentId": " " }),
        json!({ "remedyId": null }),
    ] {
        assert_eq!(stop(json!({}), members.clone()), Stop::Poison, "{members}");
    }
    assert_eq!(stop(json!({ "stationId": 5 }), json!({})), Stop::Shape);
    assert_eq!(intake(&fact(INTAKE, json!([]))).unwrap_err(), Stop::Data);
    assert!(intake(&fact(RETURNED, json!([]))).unwrap().is_none());

    // An item that exists is compared before the rest of the intake is read.
    let first = fact(
        ITEM_CREATED,
        create(&intake_with(json!({}), json!({})), &[])
            .unwrap()
            .unwrap(),
    );
    let blank = intake_with(json!({ "evidence": [], "receivedAt": null }), json!({}));
    assert_eq!(create(&blank, &[first]), Ok(None));
}
