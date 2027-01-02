use super::*;
use crate::receipt::{Attempt, fingerprint};
use crate::stock::{Held, Item, Stored};

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "ordering.order-ord_1".into(),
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

fn asked(members: Value) -> Value {
    merged(
        json!({
            "reservationRequestId": "rsv_1", "sellerAccountId": "acc_1",
            "inventoryItemId": "itm_1", "quantity": 2, "holdId": null, "status": "confirmed",
        }),
        members,
    )
}

fn order(kind: &str, requests: Value) -> Fact {
    fact(
        kind,
        json!({
            "orderId": " ord_1 ", "reservationRequests": requests,
            "cancelledAt": format!(" {AT} "), "reason": " buyer-request ",
        }),
    )
}

/// What the decider makes of the one request of a created order.
fn with<T>(members: Value, check: impl FnOnce(&Request<'_>) -> T) -> T {
    let row = order(CREATED, json!([asked(members)]));
    let requests = created(&row).unwrap().unwrap();
    check(&requests[0])
}

/// A reservation's confirmation, which names what a cancelled order gives back.
fn confirmed(members: Value) -> Fact {
    let base = json!({
        "reservationRequestId": "rsv_1", "orderId": "ord_1", "sellerAccountId": "acc_1",
        "inventoryItemId": "itm_1", "quantity": 2, "holdId": "hld_1",
    });
    fact(CONFIRMED, merged(base, members))
}

/// What the decider makes of a cancelled order's one confirmed reservation. The
/// order itself never recorded the confirmation.
fn cancelling<T>(row: &Fact, members: Value, check: impl FnOnce(&Cancelled<'_>) -> T) -> T {
    let history = [confirmed(members)];
    let state = reservation(&history).unwrap().unwrap();
    let (data, ids) = cancelled(row).unwrap().unwrap();
    check(&state.cancelled(data, ids[0]).unwrap().unwrap())
}

fn with_cancelled<T>(members: Value, check: impl FnOnce(&Cancelled<'_>) -> T) -> T {
    let row = order(CANCELLED, json!([asked(json!({ "status": "pending" }))]));
    cancelling(&row, members, check)
}

fn placed(members: Value) -> Value {
    merged(
        json!({
            "holdId": "hld_1", "accountId": "acc_1", "itemId": "itm_1", "quantity": 2,
            "reason": "Checkout", "notes": null, "purpose": "checkout",
            "sourceRef": { "checkoutSessionId": "chk_1", "lineKey": "line_1" }, "expiresAt": AT,
        }),
        members,
    )
}

fn for_order(members: Value) -> Value {
    let base = json!({
        "purpose": "order", "expiresAt": null,
        "sourceRef": { "orderId": " ord_1 ", "reservationRequestId": "rsv_1" },
    });
    placed(merged(base, members))
}

fn stored(stream: &str, events: &[(&str, Value)]) -> Vec<Stored> {
    let head = Some(events.len() as i64);
    let stored = events
        .iter()
        .zip(1..)
        .map(|((kind, payload), version)| Stored {
            stream: stream.into(),
            version,
            head,
            kind: (*kind).into(),
            payload: payload.clone(),
            recorded: version * 10,
            ours: true,
            tenant: "tnt_1".into(),
            account: "acc_1".into(),
        });
    stored.collect()
}

#[test]
fn each_replay_matches_the_worker_graph_contract_and_the_context() {
    for replay in [REPLAY, DISPATCH_REPLAY] {
        matches_the_contract(&replay);
    }
}

fn matches_the_contract(replay: &Replay) {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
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
    assert_eq!(g["sideEffectOnly"], json!(true));
    assert_eq!(g["resetStrategy"], json!("replay-only"));
    assert_eq!(g["ownedTables"], json!([]));
    assert_eq!(g["requiredDuringBootstrap"], json!(false));
    assert_eq!(g["sourceContextNames"], json!([replay.source]));
    assert!(g.get("projectionRevision").is_none());
    assert_eq!(replay.revision, 1);
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let holds = include_str!("../../../../holds/domain/domain.ts");
    let holding = include_str!("../../../../holds/api/runtime.ts");
    let items = include_str!("../../../../inventory-items/domain/domain.ts");
    let common = include_str!("../../../../../support/runtime-support/common.ts");
    let attempts = include_str!("../../../../../support/runtime-support/mutation-attempt.ts");
    let intents = include_str!("../../../../../support/runtime-support/mutation-intent.ts");
    let snapshot = include_str!("../../../../../support/runtime-support/stock-snapshot.ts");
    let recovery = include_str!("../../../../../support/runtime-support/recovery-services.ts");
    let restock = include_str!("../../../../restock-decisions/domain/domain.ts");
    let deciding = include_str!("../../../../restock-decisions/api/runtime.ts");
    let index = include_str!("../../../../../index.ts");
    let workflow = include_str!("../../../api/order-reservation-workflow.ts");
    let history = include_str!("../../../../../support/runtime-support/stock-history.ts");
    let pins = [
        (
            include_str!("../../../../holds/api/order-dispatch-workflow.ts"),
            "",
            "",
            0x1b64_b39c_c552_b701,
        ),
        (
            holding,
            "async function consumeInventoryHoldAtomically(",
            "/** Fixed words, or a refusal",
            0xfe61_52ce_b1c4_c99a,
        ),
        (
            include_str!("../../../../holds/api/cleanup-authority.ts"),
            "export function inventoryHoldIdFromStreamId(",
            "export function createInventoryHoldCleanupAuthority(",
            0x9a44_2c98_9223_5824,
        ),
        (
            index,
            "\"ordering.inventory-order-reservation-workflow\"",
            "\"fulfillment.inventory-fulfillment-restock-workflow\"",
            0xd088_5e2f_a970_ab0a,
        ),
        (workflow, "", "", 0x3e60_8e00_4beb_c0d1),
        (
            include_str!("../../../domain/domain.ts"),
            "",
            "",
            0x89ec_bfad_8d8d_9939,
        ),
        (
            holding,
            "  const planCreateHold = async",
            "    createHold: async",
            0x4041_47dc_2753_49e8,
        ),
        (
            holding,
            "    releaseHold: async",
            "    expireDueCheckoutHolds: async",
            0xbe59_9f85_a9b0_8d7c,
        ),
        (
            holding,
            "  const getHoldState:",
            "  return {\n    commandHandler",
            0x627e_b3bd_9dec_1b98,
        ),
        (
            holds,
            "export const decideInventoryHold",
            "",
            0x7559_53bf_7a6b_1c31,
        ),
        (
            items,
            "    case \"ClaimInventoryStockAuthority\":",
            "    default:",
            0x6a10_c75a_ea3c_899e,
        ),
        (
            items,
            "export const evolveInventoryItem",
            "function requireCreatedInventoryItem(",
            0xa81a_394f_eb4d_e990,
        ),
        (history, "", "", 0x522e_f506_ca6b_1f0c),
        (
            include_str!("../../../../inventory-items/api/corrected-item.ts"),
            "",
            "",
            0x60c5_b359_5fcc_a9da,
        ),
        (
            snapshot,
            "export async function loadAuthoritativeInventoryStockSnapshot(",
            "export async function loadInventoryStockSnapshot(",
            0x866d_be46_34ff_ad28,
        ),
        (
            attempts,
            "export function withInventoryMutationTargetAccount(",
            "type Receipt",
            0xf50a_a017_9b05_554e,
        ),
        (
            attempts,
            "function validateReceipt(",
            "export function createInventoryMutationRuntime(",
            0x2724_84a2_f423_5a14,
        ),
        (
            attempts,
            "  async function execute<T>(",
            "  async function read(",
            0x5f69_bfd1_25ef_86ef,
        ),
        (
            attempts,
            "  async function child<T>(",
            "  return { db,",
            0xd5ea_1b02_3039_8a48,
        ),
        (
            intents,
            "    case \"hold-create\": {",
            "    case \"listing-stock-ensure\": {",
            0x01ed_e3dd_1b46_0b1c,
        ),
        (
            intents,
            "export function inventoryMutationFingerprint(",
            "",
            0xa5e2_2977_98f6_29bd,
        ),
        (
            recovery,
            "export function recoverInventoryHolds(",
            "export function recoverInventoryReductions(",
            0x0f49_2ab9_4b9e_1907,
        ),
        (
            restock,
            "    case \"MarkRestockDecisionPending\": {",
            "    case \"RecordRestockDecision\":",
            0x19ae_f9e7_a276_73ee,
        ),
        (
            restock,
            "function normalizePending(",
            "",
            0x5ecd_2231_e396_a51c,
        ),
        (
            deciding,
            "export function restockDecisionId(",
            "export function createRestockDecisionRuntime(",
            0x8ed2_ea0a_031d_adbd,
        ),
        (
            common,
            "export function assert(",
            "export function ensureNonNegativeInteger(",
            0xee4f_b64a_b19b_f7bf,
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

/// Each expected digest is Node's `createHash` over the incumbent's text.
#[test]
fn a_receipt_is_named_and_fingerprinted_as_the_incumbent_does() {
    with(json!({}), |request| {
        let target = request.target().unwrap();
        assert_eq!(target, "hld_order_reservation_rsv_1");
        let intent = request.intent(&target);
        let attempt = Attempt::new("evt_1", "reserve/rsv_1", "hold-create", &target, &intent);
        assert_eq!(
            attempt.key,
            "1cb5bdfcbb4b7afc97e9e7864e4f081e303fad1c136782ffc259fa77fcd0b485"
        );
        assert_eq!(
            attempt.intent,
            "342481b4004cf6d96986b46ba85029dbf43b3d91129b937c65ff4a0f02eb1772"
        );
        let child = attempt.child("planned-reservation");
        assert_eq!(
            child.key,
            "fc1f4ac92819b8ab5f3ecde448ee00790a4b24818e99c006f30e37f97dd84a24"
        );
        assert_eq!(
            (child.family, child.target, child.intent),
            (
                attempt.family,
                attempt.target.clone(),
                attempt.intent.clone()
            )
        );
        // A step of another family is a child with its own target and intent.
        let other = json!({ "accountId": "acc_1" });
        let step = attempt.step("item", "item-adjust", "inv_1", &other);
        assert_eq!(
            step.key,
            "dd434072671755ae7a08cd363bd42705ed4063a159b5cf71f41f288682a1f22e"
        );
        assert_eq!(
            (step.family, step.target.as_str(), step.intent),
            ("item-adjust", "inv_1", fingerprint(&other))
        );
    });
    with_cancelled(json!({}), |request| {
        let intent = request.intent().unwrap();
        assert_eq!(
            fingerprint(&intent),
            "d1fb8a9b58ce749ff3782c9a10675dd78bd0712d1a94ad460d3fe02f7224960c"
        );
        assert_eq!(
            receipt::releasing("acc_1", " hld_1 ", request.reason()),
            intent
        );
    });
    // Members sort by UTF-16 code units, not by code points.
    assert_eq!(
        fingerprint(&json!({ "\u{ffff}": 1, "\u{1f600}": [1.5, true, "\u{e9}\n"] })),
        "3049a6dc553f885a49705b74f43cc35b01c6b79923c1ad46cc14ef20fbb97790"
    );
}

#[test]
fn a_created_order_asks_for_each_request_or_is_refused_whole() {
    assert_eq!(created(&order(CANCELLED, json!([]))), Ok(None));
    assert_eq!(created(&fact(CREATED, json!([]))), Err(Stop::Data));
    for none in [json!(null), json!(""), json!([])] {
        assert_eq!(created(&order(CREATED, none)), Ok(Some(vec![])));
    }
    let row = order(
        CREATED,
        json!([asked(json!({})), asked(json!({ "holdId": "hld_9" }))]),
    );
    let requests = created(&row).unwrap().unwrap();
    assert_eq!(
        (requests[0].checkout(), requests[1].checkout()),
        (None, Some("hld_9"))
    );
    assert_eq!(requests[1].target().unwrap(), "hld_9");
    for refused in [
        json!({}),
        json!("rsv_1"),
        json!([null]),
        json!([asked(json!({ "sellerAccountId": " acc_1" }))]),
        json!([asked(json!({ "sellerAccountId": "" }))]),
        json!([asked(json!({ "inventoryItemId": null }))]),
        json!([asked(json!({ "reservationRequestId": 7 }))]),
        json!([asked(json!({ "quantity": 0 }))]),
        json!([asked(json!({ "quantity": 1.5 }))]),
        json!([asked(json!({ "quantity": "2" }))]),
        json!([asked(json!({ "holdId": 7 }))]),
        json!([asked(json!({})), asked(json!({ "quantity": -1 }))]),
    ] {
        assert_eq!(created(&order(CREATED, refused)), Err(Stop::Poison));
    }
}

/// An empty hold name is kept by the receipt, but the hold is the derived one.
#[test]
fn a_hold_is_named_by_the_request_or_after_it() {
    with(json!({ "holdId": "" }), |request| {
        assert_eq!(request.target().unwrap(), "");
        assert_eq!(request.checkout(), None);
        assert_eq!(request.derived().unwrap(), "hld_order_reservation_rsv_1");
    });
    with(json!({ "reservationRequestId": " rsv_1 " }), |request| {
        assert_eq!(request.derived().unwrap(), "hld_order_reservation_rsv_1");
    });
    for unsafe_id in ["", " ", "rsv-1", "rsv.1", "r\u{e9}sv"] {
        with(json!({ "reservationRequestId": unsafe_id }), |request| {
            assert_eq!(request.derived(), Err(Stop::Poison), "{unsafe_id:?}");
        });
    }
}

#[test]
fn a_placement_claims_the_item_and_holds_it_or_rejects_the_reservation() {
    let place = |members, available| with(members, |request| request.place("hld_1", available));
    let Ok(Place::Append { claim, placed }) =
        place(json!({ "inventoryItemId": " itm_1 " }), Some(2))
    else {
        panic!("not placed");
    };
    assert_eq!(
        (claim.kind, claim.payload),
        (
            CLAIMED,
            json!({ "itemId": " itm_1 ", "authorityRef": "hld_1", "operation": "hold-placement", "quantity": 2 })
        )
    );
    assert_eq!(
        (placed.kind, placed.payload),
        (
            PLACED,
            json!({
                "holdId": "hld_1", "accountId": "acc_1", "itemId": "itm_1", "quantity": 2,
                "reason": "Ordering commitment", "notes": null, "purpose": "order",
                "sourceRef": { "orderId": "ord_1", "reservationRequestId": "rsv_1" },
                "expiresAt": null,
            })
        )
    );
    for (available, reason) in [(None, MISSING), (Some(1), INSUFFICIENT)] {
        assert_eq!(
            place(json!({}), available),
            Ok(Place::Reject(Decision {
                kind: REJECTED,
                payload: json!({
                    "reservationRequestId": "rsv_1", "orderId": "ord_1", "sellerAccountId": "acc_1",
                    "inventoryItemId": "itm_1", "quantity": 2, "reason": reason,
                }),
            }))
        );
    }
    // The hold needs an order, but a rejection does not ask.
    let mut row = order(CREATED, json!([asked(json!({}))]));
    row.payload["orderId"] = " ".into();
    let request = &created(&row).unwrap().unwrap()[0];
    assert_eq!(request.place("hld_1", Some(2)), Err(Stop::Poison));
    assert!(matches!(request.place("hld_1", None), Ok(Place::Reject(_))));
}

/// `JSON.stringify` compares the source as the workflow passes it, untrimmed.
#[test]
fn a_hold_of_that_name_is_this_orders_or_a_conflict() {
    let already = |history: &[Fact]| with(json!({}), |request| request.placed(history));
    assert_eq!(already(&[]), Ok(false));
    assert_eq!(already(&[fact(PLACED, for_order(json!({})))]), Ok(true));
    let null = [fact(PLACED, for_order(json!({ "holdId": null })))];
    assert_eq!(already(&null), Ok(false));
    for other in [
        json!({ "accountId": "acc_2" }),
        json!({ "itemId": "itm_2" }),
        json!({ "quantity": 3 }),
        json!({ "purpose": "manual" }),
        json!({ "sourceRef": { "orderId": "ord_1", "reservationRequestId": "rsv_1" } }),
        json!({ "expiresAt": AT }),
    ] {
        let history = [fact(PLACED, for_order(other))];
        assert_eq!(already(&history), Err(Stop::Poison));
    }
    let mut unset = for_order(json!({}));
    unset.as_object_mut().unwrap().remove("expiresAt");
    assert_eq!(already(&[fact(PLACED, unset)]), Err(Stop::Poison));
    let released = [
        fact(PLACED, for_order(json!({}))),
        fact(HOLD_RELEASED, json!({})),
    ];
    assert_eq!(already(&released), Err(Stop::Poison));
    let unknown = [fact("inventory.hold.moved", json!({}))];
    assert_eq!(already(&unknown), Err(Stop::Poison));
}

#[test]
fn a_checkout_hold_converts_once_and_only_for_the_same_stock() {
    let convert = |history: &[Fact]| {
        with(json!({ "holdId": "hld_1" }), |request| {
            request.convert(history, "now")
        })
    };
    let checkout = || fact(PLACED, placed(json!({})));
    let Ok(Convert::Append(decided)) = convert(&[checkout()]) else {
        panic!("the checkout's hold converts");
    };
    assert_eq!(decided.kind, CONVERTED);
    assert_eq!(
        decided.payload,
        json!({
            "holdId": "hld_1", "convertedAt": "now", "purpose": "order",
            "sourceRef": { "orderId": "ord_1", "reservationRequestId": "rsv_1" }, "expiresAt": null,
        })
    );
    // A stored conversion keeps trimmed ids, so it is this order's only when
    // the order's own ids need no trimming.
    let source = json!({ "orderId": " ord_1 ", "reservationRequestId": "rsv_1" });
    let converted = |source: &Value| {
        let payload = json!({ "holdId": "hld_1", "purpose": "order", "sourceRef": source, "expiresAt": null });
        [checkout(), fact(CONVERTED, payload)]
    };
    assert_eq!(convert(&converted(&source)), Ok(Convert::Converted));
    assert_eq!(
        convert(&converted(&decided.payload["sourceRef"])),
        Ok(Convert::Unavailable)
    );
    let extended = [
        checkout(),
        fact("inventory.hold.extended", json!({ "expiresAt": "later" })),
    ];
    assert!(matches!(convert(&extended), Ok(Convert::Append(_))));
    for ended in [
        HOLD_RELEASED,
        "inventory.hold.expired",
        "inventory.hold.consumed",
    ] {
        let history = [checkout(), fact(ended, json!({}))];
        assert_eq!(convert(&history), Ok(Convert::Unavailable), "{ended}");
    }
    for other in [
        json!({ "accountId": "acc_2" }),
        json!({ "quantity": 1 }),
        json!({ "purpose": "manual" }),
        json!({ "holdId": null }),
    ] {
        let history = [fact(PLACED, placed(other))];
        assert_eq!(convert(&history), Ok(Convert::Unavailable));
    }
    assert_eq!(convert(&[]), Ok(Convert::Unavailable));
    assert_eq!(
        convert(&[fact("inventory.hold.unknown", json!({}))]),
        Err(Stop::Poison)
    );
}

#[test]
fn a_cancellation_names_every_request_whatever_the_order_recorded() {
    assert_eq!(cancelled(&order(CREATED, json!([]))), Ok(None));
    assert_eq!(cancelled(&fact(CANCELLED, json!([]))), Err(Stop::Data));
    let row = order(
        CANCELLED,
        json!([
            asked(json!({ "status": "rejected", "sellerAccountId": 7 })),
            { "reservationRequestId": "" },
            asked(json!({ "reservationRequestId": " rsv_2 ", "holdId": 7 })),
        ]),
    );
    let (data, ids) = cancelled(&row).unwrap().unwrap();
    assert_eq!((data, ids), (&row.payload, vec!["rsv_1", "", " rsv_2 "]));
    for refused in [
        json!([null]),
        json!(["text"]),
        json!({}),
        json!([asked(json!({ "reservationRequestId": null }))]),
        json!([asked(json!({ "reservationRequestId": 7 }))]),
    ] {
        assert_eq!(cancelled(&order(CANCELLED, refused)), Err(Stop::Poison));
    }
}

#[test]
fn a_cancellation_gives_back_what_the_reservation_confirmed() {
    let data = json!({});
    let read = |history: &[Fact]| {
        let state = reservation(history).unwrap().unwrap();
        let found = state.cancelled(&data, "rsv_1")?;
        Ok(found.map(|found| {
            (
                found.seller.to_owned(),
                found.item.to_owned(),
                found.hold.to_owned(),
            )
        }))
    };
    let named = |seller: &str| Some((seller.to_owned(), "itm_1".to_owned(), "hld_1".to_owned()));
    assert_eq!(read(&[confirmed(json!({}))]), Ok(named("acc_1")));
    for name in ["sellerAccountId", "inventoryItemId", "holdId"] {
        for none in [json!(null), json!("")] {
            assert_eq!(read(&[confirmed(json!({ name: none }))]), Ok(None));
        }
        let number = [confirmed(json!({ name: 7 }))];
        assert_eq!(read(&number), Err(Stop::Poison));
    }
    let released = [confirmed(json!({})), fact(RELEASED, json!({}))];
    assert_eq!(read(&released), Ok(None));
    assert_eq!(read(&[fact(REJECTED, json!({}))]), Ok(None));
    with_cancelled(json!({ "sellerAccountId": " acc_1" }), |request| {
        assert_eq!(request.intent(), Err(Stop::Poison));
    });
}

#[test]
fn a_cancellation_releases_only_an_active_hold_of_its_seller() {
    let kept = |history: &[Fact], wanted: Result<Kept<'_>, Stop>| {
        with_cancelled(json!({}), |request| {
            assert_eq!(request.kept(history), wanted);
        });
    };
    let hold = || fact(PLACED, for_order(json!({})));
    let ended = |kind: &str| [hold(), fact(kind, json!({}))];
    let item = json!("itm_1");
    kept(&[hold()], Ok(Kept::Active(&item)));
    kept(&[fact(PLACED, placed(json!({})))], Ok(Kept::Active(&item)));
    kept(&ended(HOLD_CONSUMED), Ok(Kept::Consumed));
    kept(&ended(HOLD_RELEASED), Ok(Kept::Nothing));
    kept(&ended("inventory.hold.expired"), Ok(Kept::Nothing));
    kept(&[], Ok(Kept::Nothing));
    kept(&[fact(HOLD_CONSUMED, json!({}))], Ok(Kept::Nothing));
    for other in [json!({ "accountId": "acc_2" }), json!({ "holdId": null })] {
        kept(&[fact(PLACED, for_order(other))], Ok(Kept::Nothing));
    }
    let unknown = [hold(), fact("inventory.hold.moved", json!({}))];
    kept(&unknown, Err(Stop::Poison));
}

#[test]
fn a_release_keeps_what_the_reservation_confirmed() {
    let confirmed = with(json!({}), |request| request.confirm(" hld_1 "));
    assert_eq!(confirmed.kind, CONFIRMED);
    assert_eq!(
        confirmed.payload,
        json!({
            "reservationRequestId": "rsv_1", "orderId": "ord_1", "sellerAccountId": "acc_1",
            "inventoryItemId": "itm_1", "quantity": 2, "holdId": "hld_1",
        })
    );
    let row = |members| merged(json!({ "cancelledAt": AT }), members);
    let release = |members: Value| {
        let history = [fact(CONFIRMED, confirmed.payload.clone())];
        let data = row(members);
        let state = reservation(&history).unwrap().unwrap();
        let request = state.cancelled(&data, "rsv_1").unwrap().unwrap();
        (request.release(), request.release_hold("now"))
    };
    let (released, _) = release(json!({ "cancelledAt": format!(" {AT} ") }));
    let released = released.unwrap();
    assert_eq!(released.kind, RELEASED);
    assert_eq!(
        released.payload,
        json!({
            "reservationRequestId": "rsv_1", "orderId": "ord_1", "holdId": "hld_1",
            "sellerAccountId": "acc_1", "releasedAt": AT, "releaseReason": "order-cancelled",
        })
    );
    let (_, hold) = release(json!({ "reason": "payment-deadline" }));
    assert_eq!(
        hold.payload,
        json!({ "holdId": "hld_1", "releasedAt": "now", "releaseReason": "payment-deadline" })
    );
    let (untimed, _) = release(json!({ "cancelledAt": null }));
    assert_eq!(untimed, Err(Stop::Poison));

    let ended = [fact(CONFIRMED, json!({})), fact(RELEASED, json!({}))];
    let state = reservation(&ended).unwrap().unwrap();
    assert_eq!(state.status, "released");
    assert_eq!(reservation(&[]), Ok(None));
    assert_eq!(reservation(&[fact(PLACED, json!({}))]), Err(Stop::Poison));
}

#[test]
fn only_an_order_lost_to_a_dispute_while_packed_keeps_its_units_out_of_stock() {
    let packed = |members: Value| {
        let mut row = order(CANCELLED, json!([asked(json!({}))]));
        row.payload["cancelledAt"] = AT.into();
        row.payload = merged(row.payload, members);
        cancelling(&row, json!({}), |request| request.packed())
    };
    let lost =
        |since: Value| json!({ "reason": "payment-dispute-lost", "packingStartedAt": since });
    assert_eq!(packed(lost(json!(AT))), Ok(Some(AT.to_owned())));
    assert_eq!(
        packed(json!({ "reason": "payment-dispute-lost" })),
        Ok(None)
    );
    for unpacked in [json!(null), json!("")] {
        assert_eq!(packed(lost(unpacked)), Ok(None));
    }
    for reason in ["payment-deadline", "seller-cannot-fulfill"] {
        let other = json!({ "reason": reason, "packingStartedAt": AT });
        assert_eq!(packed(other), Ok(None));
    }
    let untimed = merged(lost(json!(AT)), json!({ "cancelledAt": "soon" }));
    assert!(packed(untimed).is_err());
}

#[test]
fn stock_that_already_left_opens_one_restock_decision() {
    let mut row = order(CANCELLED, json!([asked(json!({ "quantity": 9 }))]));
    row.payload["orderId"] = "ord_1".into();
    let mark = |history: &[Fact]| cancelling(&row, json!({}), |request| request.mark(history));
    // Node's digest of `ord_1:itm_1`, cut to 24 digits.
    let decision = "rstk_059bfd815c748b57126905a9";
    let named = cancelling(&row, json!({}), |request| request.decision());
    assert_eq!(named.unwrap(), decision);
    let decided = mark(&[]).unwrap().unwrap();
    assert_eq!(decided.kind, PENDING);
    assert_eq!(
        decided.payload,
        json!({
            "decisionId": decision, "accountId": "acc_1",
            "orderId": "ord_1", "itemId": "itm_1", "quantity": 2.0,
            "source": "order-cancelled-after-dispatch",
            "sourceRef": { "orderId": "ord_1", "reservationRequestId": "rsv_1" },
            "shipmentId": null, "returnReason": "buyer-request", "pendingAt": AT,
        })
    );
    let marked = fact(PENDING, decided.payload.clone());
    assert_eq!(mark(&[marked, fact(RECORDED, json!({}))]), Ok(None));
    let other = fact(PENDING, merged(decided.payload, json!({ "quantity": 3 })));
    assert_eq!(mark(&[other]), Err(Stop::Poison));
    assert_eq!(mark(&[fact(PLACED, json!({}))]), Err(Stop::Poison));
}

#[test]
fn an_item_is_the_sellers_and_its_history_adds_up() {
    let created = json!({ "itemId": "itm_1", "accountId": "acc_1", "totalQuantity": 5, "storageLocationId": "loc_1" });
    let read = |events: &[(&str, Value)]| {
        stock::item(&stored("inventory.item-itm_1", events), "itm_1", "acc_1")
    };
    let adjust = |delta: i64| {
        (
            "inventory.item.adjusted",
            json!({ "itemId": "itm_1", "quantityDelta": delta, "reason": "count" }),
        )
    };
    let claimed = |members| {
        let base = json!({ "itemId": "itm_1", "authorityRef": "hld_1", "operation": "hold-placement", "quantity": 1 });
        (CLAIMED, merged(base, members))
    };
    let sold = (
        "inventory.item.offline-sale-recorded",
        json!({ "itemId": "itm_1", "quantity": 1 }),
    );
    let opened = ("inventory.item.created", created.clone());
    let item = Item {
        version: 4,
        total: 3,
        location: Some("loc_1".into()),
    };
    assert_eq!(
        read(&[opened.clone(), adjust(-2), claimed(json!({})), sold]),
        Ok(Some(item))
    );
    assert_eq!(read(&[]), Ok(None));
    let because = |reason: Value| {
        let change = json!({ "itemId": "itm_1", "quantityDelta": 1, "reason": reason });
        read(&[opened.clone(), ("inventory.item.adjusted", change)])
    };
    for blank in ["", " \t"] {
        assert_eq!(because(json!(blank)).unwrap().unwrap().total, 6);
    }
    for none in [Value::Null, json!(1)] {
        assert_eq!(because(none), Err(Stop::Poison));
    }
    let theirs = merged(created.clone(), json!({ "accountId": "acc_2" }));
    // Ownership is asked before the rest of the history is checked.
    assert_eq!(
        read(&[("inventory.item.created", theirs), adjust(-9)]),
        Ok(None)
    );
    let empty = merged(created, json!({ "totalQuantity": 0 }));
    for refused in [
        vec![opened.clone(), adjust(-6)],
        vec![opened.clone(), opened.clone()],
        vec![adjust(1), opened.clone()],
        vec![opened.clone(), claimed(json!({ "operation": "other" }))],
        vec![opened.clone(), claimed(json!({ "itemId": "itm_2" }))],
        vec![opened.clone(), claimed(json!({ "authorityRef": " " }))],
        vec![opened.clone(), ("inventory.item.moved", json!({}))],
        vec![("inventory.item.created", empty)],
    ] {
        assert_eq!(read(&refused), Err(Stop::Poison), "{refused:?}");
    }
    let mut events = stored("inventory.item-itm_1", &[opened]);
    events[0].ours = false;
    assert_eq!(stock::item(&events, "itm_1", "acc_1"), Err(Stop::Poison));
}

/// Only a change of an item's stock may, for the item's own account.
#[test]
fn an_items_history_may_carry_a_channels_label_and_a_holds_may_not() {
    let labelled = |events: &[Stored], at: usize, tenant: &str, account: &str| {
        let mut events = events.to_vec();
        events[at].ours = false;
        events[at].tenant = tenant.into();
        events[at].account = account.into();
        events
    };
    let item = stored(
        "inventory.item-itm_1",
        &[
            (
                "inventory.item.created",
                json!({ "itemId": "itm_1", "accountId": "acc_1", "totalQuantity": 5 }),
            ),
            (
                "inventory.item.adjusted",
                json!({ "itemId": "itm_1", "quantityDelta": -2, "reason": "count" }),
            ),
            (
                CLAIMED,
                json!({ "itemId": "itm_1", "authorityRef": "ref_1", "operation": "stock-reduction", "quantity": 2 }),
            ),
            (
                "inventory.item.offline-sale-recorded",
                json!({ "itemId": "itm_1", "quantity": 1 }),
            ),
        ],
    );
    let ended = json!({ "holdId": "hld_1", "releasedAt": AT, "releaseReason": "manual" });
    let hold = stored(
        "inventory.hold-hld_1",
        &[(PLACED, placed(json!({}))), (HOLD_RELEASED, ended)],
    );
    let read = |events: &[Stored]| stock::item(events, "itm_1", "acc_1");
    let total = Item {
        version: 4,
        total: 3,
        location: None,
    };
    let total = Ok(Some(total));
    assert_eq!(read(&item), total);
    for tenant in ["tnt_channels_worker", "tnt_channels_api"] {
        for change in [1, 2] {
            assert_eq!(read(&labelled(&item, change, tenant, "acc_1")), total);
            let theirs = labelled(&item, change, tenant, "acc_2");
            assert_eq!(read(&theirs), Err(Stop::Poison));
        }
        for other in [0, 3] {
            let refused = labelled(&item, other, tenant, "acc_1");
            assert_eq!(read(&refused), Err(Stop::Poison));
        }
        for at in [0, 1] {
            let hold = labelled(&hold, at, tenant, "acc_1");
            assert_eq!(stock::hold(&hold, "itm_1", "acc_1"), Err(Stop::Poison));
            assert_eq!(stock::active(&hold, "itm_1", "acc_1"), Err(Stop::Poison));
        }
    }
    for tenant in ["tnt_2", "tnt_channels", ""] {
        let refused = labelled(&item, 1, tenant, "acc_1");
        assert_eq!(read(&refused), Err(Stop::Poison), "{tenant:?}");
    }
}

#[test]
fn a_hold_counts_until_it_ends_and_an_unaccountable_one_is_refused() {
    let fold = |events: &[(&str, Value)]| {
        stock::hold(&stored("inventory.hold-hld_1", events), "itm_1", "acc_1")
    };
    let checkout = || (PLACED, placed(json!({})));
    let ordered = || (PLACED, for_order(json!({})));
    let manual =
        json!({ "purpose": "manual", "sourceRef": null, "expiresAt": null, "notes": "kept" });
    let source = json!({ "orderId": "ord_1", "reservationRequestId": "rsv_1" });
    let extended = |count: i64, until: &str| {
        (
            "inventory.hold.extended",
            json!({ "holdId": "hld_1", "extendedAt": AT, "expiresAt": until, "extensionCount": count }),
        )
    };
    let converted = || {
        (
            CONVERTED,
            json!({ "holdId": "hld_1", "convertedAt": AT, "purpose": "order", "sourceRef": source, "expiresAt": null }),
        )
    };
    let released = |reason: &str| {
        (
            HOLD_RELEASED,
            json!({ "holdId": "hld_1", "releasedAt": AT, "releaseReason": reason }),
        )
    };
    let expired = |at: &str| {
        (
            "inventory.hold.expired",
            json!({ "holdId": "hld_1", "expiredAt": at }),
        )
    };
    let consumed = || {
        (
            "inventory.hold.consumed",
            json!({ "holdId": "hld_1", "consumedAt": AT, "consumptionReason": "shipped", "sourceRef": source }),
        )
    };
    let later = "2026-12-01T01:00:00+00:30";
    let order = Some(["ord_1".to_owned(), "rsv_1".to_owned()]);
    // The id as it is stored.
    let spaced = Some([" ord_1 ".to_owned(), "rsv_1".to_owned()]);
    // Active, for the order, and committed when stored as the first, second or
    // third event.
    for (events, active, order, since) in [
        (vec![checkout()], true, None, 10),
        (vec![ordered()], true, spaced.clone(), 10),
        (vec![(PLACED, placed(manual.clone()))], true, None, 10),
        (
            vec![(PLACED, placed(json!({ "reason": " " })))],
            true,
            None,
            10,
        ),
        (
            vec![checkout(), extended(1, later), converted()],
            true,
            order.clone(),
            30,
        ),
        (vec![checkout(), converted(), consumed()], false, order, 20),
        (vec![checkout(), expired(AT)], false, None, 10),
        (vec![ordered(), released("superseded")], false, spaced, 10),
    ] {
        let held = Held {
            id: "hld_1".into(),
            quantity: 2,
            active,
            order,
            since,
        };
        assert_eq!(fold(&events), Ok(held), "{events:?}");
    }
    let mut unsourced = placed(manual);
    unsourced.as_object_mut().unwrap().remove("sourceRef");
    for refused in [
        vec![],
        vec![released("manual")],
        vec![(PLACED, placed(json!({ "extra": 1 })))],
        vec![(PLACED, placed(json!({ "holdId": "hld_2" })))],
        vec![(PLACED, placed(json!({ "itemId": "itm_2" })))],
        vec![(PLACED, placed(json!({ "purpose": "other" })))],
        vec![(PLACED, placed(json!({ "reason": null })))],
        vec![(PLACED, placed(json!({ "expiresAt": "2026-12-01" })))],
        vec![(PLACED, for_order(json!({ "expiresAt": AT })))],
        vec![(PLACED, unsourced)],
        vec![checkout(), extended(2, later)],
        vec![checkout(), extended(1, AT)],
        vec![checkout(), expired("2026-11-30T23:59:59Z")],
        vec![ordered(), converted()],
        vec![ordered(), expired(AT)],
        vec![ordered(), consumed()],
        vec![ordered(), released("other")],
        vec![ordered(), released("manual"), released("manual")],
    ] {
        assert_eq!(fold(&refused), Err(Stop::Poison), "{refused:?}");
    }
    // `Date.parse` rolls this over to March, which this port does not evaluate.
    let rolled = placed(json!({ "expiresAt": "2026-02-30T00:00:00Z" }));
    assert_eq!(fold(&[(PLACED, rolled)]), Err(Stop::Shape));
}

#[test]
fn only_active_holds_with_whole_histories_are_counted() {
    let hold = |id: &str, ended: bool| {
        let end = json!({ "holdId": id, "releasedAt": AT, "releaseReason": "manual" });
        let events = [
            (PLACED, placed(json!({ "holdId": id }))),
            (HOLD_RELEASED, end),
        ];
        let events = if ended { &events[..] } else { &events[..1] };
        stored(&format!("inventory.hold-{id}"), events)
    };
    let count = |events: &[Stored]| {
        stock::active(events, "itm_1", "acc_1").and_then(|holds| stock::held(&holds))
    };
    assert_eq!(count(&[]), Ok(0));
    let events = [hold("a", false), hold("b", true), hold("c", false)].concat();
    assert_eq!(count(&events), Ok(4));
    for head in [None, Some(2)] {
        let mut events = events.clone();
        events[0].head = head;
        assert_eq!(count(&events), Err(Stop::Poison));
    }
}

fn shipment(kind: &str, payload: Value) -> Fact {
    Fact {
        stream: "fulfillment.shipment-shp_1".into(),
        ..fact(kind, payload)
    }
}

#[test]
fn a_shipment_leaves_at_the_time_its_fact_names() {
    let [created, dispatched, delivered, returned] = dispatch::TYPES;
    let at = |kind: &str, payload: Value| dispatch::left(&shipment(kind, payload));
    for (kind, named) in [
        (dispatched, "dispatchedAt"),
        (delivered, "deliveredAt"),
        (returned, "returnedAt"),
    ] {
        // Stock history reads only this form, and a carrier's time may be another.
        let local = json!({ named: "2026-11-30T19:00:00-05:00" });
        assert_eq!(at(kind, local), Ok(Some(AT.into())));
        for (time, stop) in [
            (json!(""), Stop::Poison),
            (json!("Dec 1, 2026"), Stop::Shape),
            (json!(7), Stop::Shape),
        ] {
            assert_eq!(at(kind, json!({ named: time })), Err(stop));
        }
        // `new Date(null)` is the epoch, and `new Date(undefined)` no time.
        let epoch = Some("1970-01-01T00:00:00.000Z".into());
        assert_eq!(at(kind, json!({ named: null })), Ok(epoch));
        assert_eq!(at(kind, json!({})), Err(Stop::Poison));
        assert_eq!(at(kind, json!([])), Err(Stop::Data));
    }
    assert_eq!(at(created, json!({ "dispatchedAt": AT })), Ok(None));
    assert_eq!(at(created, json!([])), Err(Stop::Data));
}

#[test]
fn a_shipments_creation_names_its_order_and_seller() {
    let left = || shipment(dispatch::TYPES[1], json!({ "orderId": "ord_9" }));
    let named = |data: Value| {
        let history = [
            shipment("fulfillment.shipment.packing-started", json!({})),
            shipment(dispatch::SHIPMENT, data),
            left(),
        ];
        dispatch::order(&history).map(|(order, seller)| [order, seller].map(str::to_owned))
    };
    assert_eq!(
        named(json!({ "orderId": "ord_1", "sellerAccountId": "acc_1" })),
        Ok(["ord_1".into(), "acc_1".into()])
    );
    for refused in [
        json!({ "orderId": "ord_1" }),
        json!({ "orderId": 1, "sellerAccountId": "acc_1" }),
        json!({ "orderId": "ord_1", "sellerAccountId": "" }),
    ] {
        assert_eq!(named(refused), Err(Stop::Poison));
    }
    assert_eq!(dispatch::order(&[left()]), Err(Stop::Poison));
}

#[test]
fn only_the_sellers_active_order_hold_leaves() {
    let leaving = |events: &[(&str, Value)]| {
        let history: Vec<_> = events.iter().map(|(k, p)| fact(k, p.clone())).collect();
        dispatch::leaving(&history, "acc_1")
            .map(|found| found.map(|leaving| (leaving.item.to_owned(), leaving.quantity)))
    };
    let ordered = || (PLACED, for_order(json!({})));
    let taken = json!({
        "purpose": "order", "expiresAt": null,
        "sourceRef": { "orderId": "ord_1", "reservationRequestId": "rsv_1" },
    });
    let kept = Ok(Some(("itm_1".to_owned(), 2)));
    assert_eq!(leaving(&[ordered()]), kept);
    assert_eq!(
        leaving(&[(PLACED, placed(json!({}))), (CONVERTED, taken)]),
        kept
    );
    for ended in [HOLD_RELEASED, HOLD_CONSUMED, "inventory.hold.expired"] {
        assert_eq!(leaving(&[ordered(), (ended, json!({}))]), Ok(None));
    }
    assert_eq!(leaving(&[]), Ok(None));
    assert_eq!(leaving(&[(PLACED, placed(json!({})))]), Ok(None));
    let another = for_order(json!({ "accountId": "acc_2" }));
    assert_eq!(leaving(&[(PLACED, another)]), Ok(None));
    for refused in [
        json!({ "itemId": "" }),
        json!({ "quantity": 0 }),
        json!({ "sourceRef": null }),
    ] {
        assert_eq!(leaving(&[(PLACED, for_order(refused))]), Err(Stop::Poison));
    }
}

#[test]
fn a_consumption_lowers_the_item_and_ends_the_hold_as_one_pair() {
    let history = [fact(PLACED, for_order(json!({})))];
    let leaving = dispatch::leaving(&history, "acc_1").unwrap().unwrap();
    let [item, hold] = leaving.consume("hld_1", dispatch::Ends::shipped(AT), 7, 3);
    assert_eq!(
        (item.stream.as_str(), item.loaded),
        ("inventory.item-itm_1", 7)
    );
    assert_eq!(
        (hold.stream.as_str(), hold.loaded),
        ("inventory.hold-hld_1", 3)
    );
    let source = json!({ "orderId": " ord_1 ", "reservationRequestId": "rsv_1" });
    assert_eq!(item.event.kind, "inventory.item.adjusted");
    assert_eq!(
        item.event.payload,
        json!({
            "itemId": "itm_1", "quantityDelta": -2, "reason": "Stock consumed",
            "reasonCode": "sale-consumed", "sourceRef": source,
        })
    );
    assert_eq!(hold.event.kind, HOLD_CONSUMED);
    assert_eq!(
        hold.event.payload,
        json!({
            "holdId": "hld_1", "consumedAt": AT, "consumptionReason": "Order shipped",
            "sourceRef": source,
        })
    );
    let pair = |stream: &str, version: i64| {
        json!({ "inventoryConsumptionPair": {
            "pairId": "inventory-consumption:hld_1:4:8",
            "pairedStreamId": stream, "pairedStreamVersion": version,
        }})
    };
    assert_eq!(item.metadata, pair("inventory.hold-hld_1", 4));
    assert_eq!(hold.metadata, pair("inventory.item-itm_1", 8));
}

/// The cases of `slab-correction.db.test.ts` and those a history can hold besides.
#[test]
fn an_empty_item_whose_card_was_corrected_names_the_later_one() {
    let created = |total: i64| ("inventory.item.created", json!({ "totalQuantity": total }));
    let moved = |delta: i64| ("inventory.item.adjusted", json!({ "quantityDelta": delta }));
    let left = |later: Value| {
        let left = json!({ "quantityDelta": -1, "correctedToItemId": later });
        ("inventory.item.adjusted", left)
    };
    let claimed = (
        "inventory.item.stock-authority-claimed",
        json!({ "quantity": 1 }),
    );
    let to = |later: &str| left(later.into());
    for (events, later) in [
        (vec![created(1), to("itm_2")], Some("itm_2")),
        (vec![created(1), to("itm_2"), claimed], Some("itm_2")),
        (vec![created(2), moved(-1), to("itm_2")], Some("itm_2")),
        // A card that stayed is sold as this item.
        (vec![created(2), to("itm_2")], None),
        (vec![created(1), to("itm_2"), moved(1)], None),
        // What left since then was no correction.
        (vec![created(1), to("itm_2"), moved(1), moved(-1)], None),
        (
            vec![created(1), to("itm_2"), moved(1), to("itm_3")],
            Some("itm_3"),
        ),
        (vec![created(1), moved(-1)], None),
        (vec![created(1), left(json!(null))], None),
        (vec![created(1), left(json!(7))], None),
        (vec![], None),
    ] {
        let events = stored("inventory.item-itm_1", &events);
        assert_eq!(stock::corrected_to(&events), later, "{events:?}");
    }
    let most = include_str!("../../../../inventory-items/api/corrected-item.ts");
    let said = format!("maximumCorrectedItems = {};", stock::MOST_CORRECTED);
    assert!(most.contains(&said));
}
