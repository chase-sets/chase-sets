use super::decide::{Decision, decide, released};
use super::*;
use chase_sets_fulfillment_order_source_runner::admission;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const CONTRACT_JSON: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");
const INDEX: &str = include_str!("../../../../../../index.ts");
const SOURCE: &str = include_str!("../../shipment-group-admission-source.ts");
const RUNTIME: &str = include_str!("../../../../api/runtime.ts");
const DOMAIN: &str = include_str!("../../../../domain/domain.ts");
const ORDER_GROUPS: &str = include_str!("../../../../../../../../contracts/order-groups/index.ts");
const TYPED_IDS: &str = include_str!("../../../../../../../../contracts/primitives/typed-ids.ts");
const SUBSCRIPTIONS: &str =
    include_str!("../../../../../../../../infrastructure/bounded-context-runtime/subscriptions.ts");

const SHIPMENT: &str = "shp_01ARYZ6S41TSV4RRFFQ69G5FA1";
const ORDER: &str = "ord_01ARYZ6S41TSV4RRFFQ69G5FA1";
const MEMBER: &str = "ord_01ARYZ6S41TSV4RRFFQ69G5FA2";
const GROUP: &str = "ogr_01ARYZ6S41TSV4RRFFQ69G5FA1";

fn with(mut base: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

fn without(mut base: Value, name: &str) -> Value {
    base.as_object_mut().unwrap().remove(name).unwrap();
    base
}

fn fact(stream: String, version: i64, kind: &str, payload: Value) -> Fact {
    Fact {
        id: format!("evt_{version}"),
        stream,
        version,
        position: version * 10,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn identity() -> Value {
    json!({
        "contractVersion": "order-group-admission/v1", "sourceGeneration": 1, "requestId": "req",
        "draftKey": "draft", "anchorShipmentId": SHIPMENT, "anchorOrderId": ORDER,
        "proposedMemberOrderId": MEMBER, "groupId": GROUP, "quoteFingerprint": "print",
    })
}

/// A valid order group fact at a version of the anchor order.
fn payload(kind: &str, version: i64) -> Value {
    let own = match kind {
        REQUESTED => json!({ "requestedAt": AT }),
        ABORTED => json!({ "abortedAt": AT, "reason": "cancelled" }),
        FORMED => json!({
            "formedAt": AT, "stagedMemberOrderVersion": 1, "memberOrderIds": [ORDER, MEMBER],
        }),
        _ => {
            let at = if kind == DISSOLVED {
                "dissolvedAt"
            } else {
                "removedAt"
            };
            return json!({
                "contractVersion": "order-group-admission/v1", "requestId": "req",
                "groupId": GROUP, "anchorOrderId": ORDER, "anchorShipmentId": SHIPMENT,
                "memberOrderIds": [ORDER, MEMBER], "removedOrderId": MEMBER,
                "reason": "buyer-cancelled", "anchorOrderVersion": version, at: AT,
            });
        }
    };
    with(
        with(identity(), own),
        json!({ "anchorOrderVersion": version }),
    )
}

fn ordered(version: i64, kind: &str, payload: Value) -> Fact {
    fact(format!("ordering.order-{ORDER}"), version, kind, payload)
}

/// An anchor stream that starts with its order, then holds these facts.
fn prefix(kinds: &[&str]) -> Vec<Fact> {
    edited(kinds, |_, payload| payload)
}

fn edited(kinds: &[&str], edit: impl Fn(&str, Value) -> Value) -> Vec<Fact> {
    let mut stream = vec![ordered(
        1,
        "ordering.order.created",
        json!({ "orderId": ORDER }),
    )];
    for (kind, version) in kinds.iter().zip(2..) {
        stream.push(ordered(version, kind, edit(kind, payload(kind, version))));
    }
    stream
}

fn planned(prefix: &[Fact]) -> Result<Plan, Stop> {
    plan(&Decoded::of(prefix.last().unwrap())?, prefix)
}

fn shipment_with(events: &[(&str, Value)]) -> Vec<Fact> {
    let created = json!({
        "shipmentId": SHIPMENT, "orderId": ORDER, "buyerAccountId": "acc_b",
        "sellerAccountId": "acc_s", "createdAt": AT, "lines": [{
            "lineId": "spl_1", "orderLineId": "oln_1", "catalogItemId": "cat_1",
            "productId": "prd_1", "itemTitle": "Card", "quantity": 1,
        }],
    });
    let first = [(CREATED, created)];
    let events = first.iter().chain(events).zip(1..);
    events
        .map(|((kind, payload), version)| {
            let payload = if kind.starts_with("fulfillment.shipment-group.") {
                with(
                    with(identity(), json!({ "shipmentVersion": version })),
                    payload.clone(),
                )
            } else {
                payload.clone()
            };
            fact(
                format!("fulfillment.shipment-{SHIPMENT}"),
                version,
                kind,
                payload,
            )
        })
        .collect()
}

fn reserved() -> (&'static str, Value) {
    (admission::RESERVED, json!({ "reservedAt": AT }))
}

fn committed(version: i64) -> (&'static str, Value) {
    let own = json!({ "anchorOrderVersion": version, "committedAt": AT });
    (admission::COMMITTED, own)
}

fn release(reason: &str) -> (&'static str, Value) {
    (
        admission::RELEASED,
        json!({ "reason": reason, "releasedAt": AT }),
    )
}

fn refused() -> (&'static str, Value) {
    let own = json!({ "reason": "packing-started", "rejectedAt": AT });
    (admission::REJECTED, own)
}

fn packing() -> (&'static str, Value) {
    ("fulfillment.shipment.packing-started", json!({}))
}

fn conflict() -> (&'static str, Value) {
    let own = json!({ "orderId": ORDER, "origin": "order-cancelled" });
    ("fulfillment.shipment.cancellation-conflict-recorded", own)
}

/// What the facts decide on a shipment, and the shipment they leave.
fn decided(
    facts: &[Fact],
    events: &[(&str, Value)],
) -> Result<(Vec<Decision>, Shipment, Plan), Stop> {
    let plan = planned(facts)?;
    let history = shipment_with(events);
    let mut shipment = anchor(&Decoded::of(facts.last().unwrap())?, &history)?;
    let version = history.len() as i64;
    let decided = decide(&plan, &mut shipment, version, || Ok(AT.into()))?;
    Ok((decided, shipment, plan))
}

/// The decided types without their context, and each one's reason.
fn outcome(facts: &[Fact], events: &[(&str, Value)]) -> Result<Vec<String>, Stop> {
    let (decided, _, _) = decided(facts, events)?;
    let texts = decided.iter().map(|event| {
        let kind = event.kind.rsplit("admission-").next().unwrap();
        let reason = event.payload.get("reason").and_then(Value::as_str);
        reason.map_or_else(|| kind.to_owned(), |reason| format!("{kind} {reason}"))
    });
    Ok(texts.collect())
}

#[test]
fn the_replay_matches_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(CONTRACT_JSON).unwrap();
    let context: Value = serde_json::from_str(MANIFEST).unwrap();
    let named = |within: &Value, list: &str| -> Value {
        let entries = within[list].as_array().unwrap().iter();
        let found: Vec<_> = entries
            .filter(|entry| entry["projectionName"] == json!(PROJECTION))
            .collect();
        assert_eq!(found.len(), 1);
        found[0].clone()
    };
    assert!(REPLAY.valid());
    let runner = named(&contract, "runners");
    assert_eq!(runner["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(runner["handlerKind"], json!("projection"));
    assert_eq!(runner["sourceContextName"], json!(REPLAY.source));
    assert_eq!(runner["targetContextName"], json!(REPLAY.target));
    assert_eq!(runner["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(runner["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(runner["errorPolicy"], json!("strict-per-stream"));
    assert_eq!(
        runner["checkpointBatchSize"],
        json!(REPLAY.checkpoint_stride.get())
    );
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
        "streamPrefixes",
    ] {
        assert_eq!(runner[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(runner["inlineApply"], json!(false));
    assert_eq!(runner["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:{}.{}", REPLAY.target, REPLAY.projection)
    );
    let group = named(&context, "projectionGroups");
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(group["sideEffectOnly"], json!(true));
    assert_eq!(group["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(group["requiredDuringBootstrap"], json!(true));
    // Its handlers append, but it is not declared a reaction.
    assert!(group.get("handlerKind").is_none());
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let subscription = named(&context, "eventSubscriptions");
    assert_eq!(subscription["sourceContextName"], json!(REPLAY.source));
    assert_eq!(subscription["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(subscription["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(subscription["filterToEventTypes"], json!(true));
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. The order source runner pins the shipment's own. A change to a rule
/// fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            INDEX,
            "        \"ordering.fulfillment-order-group-admission-subscription\": () =>",
            "        \"identity.fulfillment-account-projection\"",
            0x6f38_c870_c076_5808,
        ),
        (SOURCE, "", "", 0x372c_62d3_468c_f1f8),
        (
            RUNTIME,
            "  async function loadAdmissionShipment(",
            "  const shipmentGroupAdmissionAuthority",
            0x52ac_0b68_8cd7_4b54,
        ),
        (
            RUNTIME,
            "  const shipmentGroupAdmissionHandlers =",
            "  async function requireSellerShipment(",
            0xb2b5_a5f6_dc67_70b4,
        ),
        (
            DOMAIN,
            "export function sameAdmissionIdentity(",
            "function normalizeShipmentLines(",
            0x6538_d8d3_6f06_d13d,
        ),
        (
            DOMAIN,
            "    case \"CancelShipment\":",
            "    case \"DispatchShipment\":",
            0x439c_33ef_2e25_8bcc,
        ),
        (ORDER_GROUPS, "", "", 0xd3ca_5c8a_07a5_cc12),
        (
            TYPED_IDS,
            "export function parseShipmentId(",
            "\n}\n",
            0xc16c_b059_7b21_15e7,
        ),
        (
            TYPED_IDS,
            "export function parseOrderId(",
            "\n}\n",
            0x6c2f_997d_0943_5d93,
        ),
        (
            SUBSCRIPTIONS,
            "  const sourceHistoryReader =",
            "        .filter((event) => matchesSubscriptionEvent(",
            0xf544_cf52_b455_28a1,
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
fn a_fact_passes_its_closed_schema_on_its_anchors_stream() {
    for kind in EVENT_TYPES {
        let good = payload(kind, 3);
        assert!(
            Decoded::of(&ordered(3, kind, good.clone())).is_ok(),
            "{kind}"
        );
        let members = good.as_object().unwrap().keys().cloned();
        for name in members.collect::<Vec<_>>() {
            let missing = ordered(3, kind, without(good.clone(), &name));
            assert_eq!(
                Decoded::of(&missing).err(),
                Some(Stop::Poison),
                "{kind} {name}"
            );
            let wrong = ordered(3, kind, with(good.clone(), json!({ name.as_str(): [] })));
            assert_eq!(
                Decoded::of(&wrong).err(),
                Some(Stop::Poison),
                "{kind} {name}"
            );
        }
        let more = ordered(3, kind, with(good.clone(), json!({ "extra": 1 })));
        assert_eq!(Decoded::of(&more).err(), Some(Stop::Poison));
        let later = ordered(4, kind, good.clone());
        assert_eq!(Decoded::of(&later).err(), Some(Stop::Poison));
        let foreign = fact(format!("ordering.order-{MEMBER}"), 3, kind, good);
        assert_eq!(Decoded::of(&foreign).err(), Some(Stop::Poison));
        assert_eq!(
            Decoded::of(&ordered(3, kind, json!([]))).err(),
            Some(Stop::Data)
        );
    }
    let other = "ord_01ARYZ6S41TSV4RRFFQ69G5FA3";
    for (kind, change) in [
        (REQUESTED, json!({ "proposedMemberOrderId": ORDER })),
        (FORMED, json!({ "memberOrderIds": [MEMBER, ORDER] })),
        (FORMED, json!({ "memberOrderIds": [ORDER, other] })),
        (FORMED, json!({ "memberOrderIds": [ORDER, MEMBER, other] })),
        (ABORTED, json!({ "reason": "fraud" })),
        (DISSOLVED, json!({ "memberOrderIds": [MEMBER, ORDER] })),
        (DISSOLVED, json!({ "removedOrderId": other })),
        (MEMBER_REMOVED, json!({ "reason": "aborted" })),
    ] {
        let changed = ordered(3, kind, with(payload(kind, 3), change.clone()));
        assert_eq!(
            Decoded::of(&changed).err(),
            Some(Stop::Poison),
            "{kind} {change}"
        );
    }
}

#[test]
fn a_member_leaves_for_every_reason_the_contract_names() {
    let named = ORDER_GROUPS
        .split_once("export const memberRemovalReasons = [")
        .and_then(|(_, rest)| rest.split_once("] as const;"))
        .unwrap()
        .0;
    let reasons: Vec<_> = named.split('"').skip(1).step_by(2).collect();
    assert_eq!(reasons.len(), 9);
    for reason in reasons {
        for kind in [MEMBER_REMOVED, DISSOLVED] {
            let left = ordered(3, kind, with(payload(kind, 3), json!({ "reason": reason })));
            assert!(Decoded::of(&left).is_ok(), "{kind} {reason}");
        }
    }
}

#[test]
fn a_request_is_reserved_or_refused_once() {
    let facts = prefix(&[REQUESTED]);
    let (events, _, _) = decided(&facts, &[]).unwrap();
    let base = with(
        identity(),
        json!({ "shipmentVersion": 2, "reservedAt": AT }),
    );
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].kind, admission::RESERVED);
    assert_eq!(
        chase_sets_projection_runner::js::stringify(&events[0].payload),
        chase_sets_projection_runner::js::stringify(&base)
    );
    let another = |mut event: (&'static str, Value), change: Value| {
        event.1 = with(event.1, change);
        event
    };
    let apart = json!({
        "requestId": "old", "groupId": "ogr_01ARYZ6S41TSV4RRFFQ69G5FA9",
        "quoteFingerprint": "old", "sourceGeneration": 0,
    });
    let of = |events: &[(&str, Value)]| outcome(&facts, events).unwrap().join(",");
    for done in [
        vec![reserved()],
        vec![reserved(), committed(2)],
        vec![reserved(), release("aborted")],
        vec![refused()],
    ] {
        assert_eq!(of(&done), "", "{done:?}");
    }
    let old = another(reserved(), apart.clone());
    assert_eq!(of(std::slice::from_ref(&old)), "rejected identity-conflict");
    let ended = [old, another(release("aborted"), apart.clone())];
    assert_eq!(of(&ended), "reserved");
    assert_eq!(of(&[conflict()]), "rejected identity-conflict");
    assert_eq!(of(&[packing()]), "rejected packing-started");
    let cancelled = ("fulfillment.shipment.cancelled", json!({}));
    assert_eq!(of(&[conflict(), cancelled]), "rejected cancelled");
    // An ended request that shares one of the four members with this one.
    for name in [
        "requestId",
        "groupId",
        "quoteFingerprint",
        "sourceGeneration",
    ] {
        let shared = with(apart.clone(), json!({ name: identity()[name] }));
        let ended = [
            another(reserved(), shared.clone()),
            another(release("aborted"), shared),
        ];
        assert_eq!(of(&ended), "rejected identity-conflict", "{name}");
    }
}

#[test]
fn a_later_fact_catches_the_shipment_up() {
    let of = |kinds: &[&str], events: &[(&str, Value)]| {
        outcome(&prefix(kinds), events).map(|kinds| kinds.join(","))
    };
    let formed = [REQUESTED, FORMED];
    assert_eq!(of(&formed, &[]).unwrap(), "reserved,committed");
    assert_eq!(of(&formed, &[reserved()]).unwrap(), "committed");
    assert_eq!(of(&formed, &[reserved(), committed(3)]).unwrap(), "");
    let ended = [reserved(), committed(3), release("group-dissolved")];
    assert_eq!(of(&formed, &ended).unwrap(), "");
    // Committed at another version, refused before, or no longer open.
    for events in [
        vec![reserved(), committed(2)],
        vec![refused()],
        vec![packing()],
    ] {
        assert_eq!(of(&formed, &events), Err(Stop::Poison), "{events:?}");
    }

    let aborted = [REQUESTED, ABORTED];
    assert_eq!(of(&aborted, &[]).unwrap(), "reserved,released aborted");
    assert_eq!(of(&aborted, &[reserved()]).unwrap(), "released aborted");
    assert_eq!(of(&aborted, &[reserved(), release("aborted")]).unwrap(), "");
    assert_eq!(of(&aborted, &[refused()]).unwrap(), "");
    assert_eq!(
        of(&aborted, &[packing()]).unwrap(),
        "rejected packing-started"
    );
    let grouped = [reserved(), committed(3)];
    assert_eq!(of(&aborted, &grouped), Err(Stop::Poison));

    let dissolved = [REQUESTED, FORMED, MEMBER_REMOVED, DISSOLVED];
    assert_eq!(
        of(&dissolved, &[]).unwrap(),
        "reserved,committed,released group-dissolved"
    );
    assert_eq!(
        of(&dissolved, &grouped).unwrap(),
        "released group-dissolved"
    );
    assert_eq!(of(&dissolved, &ended).unwrap(), "");
    // Only checked: the dissolution releases it.
    let removed = prefix(&dissolved[..3]);
    assert!(!planned(&removed).unwrap().writes);
    assert_eq!(outcome(&removed, &[packing()]), Err(Stop::Poison));
}

#[test]
fn a_lineage_that_contradicts_itself_throws() {
    let whole = [REQUESTED, FORMED, MEMBER_REMOVED, DISSOLVED];
    for kinds in [
        &[FORMED][..],
        &[REQUESTED, REQUESTED, FORMED],
        &[FORMED, REQUESTED, FORMED],
        &[REQUESTED, FORMED, FORMED],
        &[REQUESTED, FORMED, ABORTED],
        &[REQUESTED, ABORTED, ABORTED],
        &[REQUESTED, ABORTED, FORMED],
        &[REQUESTED, MEMBER_REMOVED],
        &[REQUESTED, FORMED, DISSOLVED],
        &[REQUESTED, MEMBER_REMOVED, FORMED, DISSOLVED],
        &[REQUESTED, FORMED, MEMBER_REMOVED, MEMBER_REMOVED],
        &[REQUESTED, FORMED, MEMBER_REMOVED, DISSOLVED, DISSOLVED],
    ] {
        assert_eq!(planned(&prefix(kinds)), Err(Stop::Poison), "{kinds:?}");
    }
    let other = "ogr_01ARYZ6S41TSV4RRFFQ69G5FA9";
    for (at, change) in [
        (FORMED, json!({ "quoteFingerprint": "foreign" })),
        (FORMED, json!({ "sourceGeneration": 2 })),
        (REQUESTED, json!({ "groupId": other })),
        (MEMBER_REMOVED, json!({ "removedOrderId": ORDER })),
        (MEMBER_REMOVED, json!({ "reason": "fraud" })),
        (MEMBER_REMOVED, json!({ "requestId": "other" })),
        (
            REQUESTED,
            json!({ "anchorShipmentId": "shp_01ARYZ6S41TSV4RRFFQ69G5FA9" }),
        ),
        (FORMED, json!({ "formedAt": "yesterday" })),
    ] {
        let facts = edited(&whole, |kind, payload| {
            if kind == at {
                with(payload, change.clone())
            } else {
                payload
            }
        });
        assert_eq!(planned(&facts), Err(Stop::Poison), "{at} {change}");
    }
    // Another request of the same shipment is no part of the lineage.
    let apart = json!({
        "requestId": "old", "groupId": other, "quoteFingerprint": "old", "sourceGeneration": 0,
    });
    let mut facts = prefix(&[REQUESTED, FORMED]);
    facts[1].payload = with(facts[1].payload.clone(), apart);
    let own = ordered(4, REQUESTED, payload(REQUESTED, 4));
    facts.push(own);
    facts.push(ordered(5, ABORTED, payload(ABORTED, 5)));
    facts[2].kind = "ordering.order.note".into();
    assert_eq!(
        planned(&facts).unwrap().commands,
        [Command::Reserve, Command::Abort]
    );
}

#[test]
fn a_dissolution_that_removed_the_anchor_cancels_its_shipment() {
    let whole = [REQUESTED, FORMED, MEMBER_REMOVED, DISSOLVED];
    let facts = edited(&whole, |kind, payload| {
        if [MEMBER_REMOVED, DISSOLVED].contains(&kind) {
            with(payload, json!({ "removedOrderId": ORDER }))
        } else {
            payload
        }
    });
    assert!(!planned(&prefix(&whole)).unwrap().cancels);
    let ended = || vec![reserved(), committed(3), release("group-dissolved")];
    let cancels = |events: Vec<(&str, Value)>| {
        let (_, shipment, plan) = decided(&facts, &events)?;
        assert!(plan.cancels);
        if !released(&shipment, &plan.identity) {
            return Ok(None);
        }
        let event = shipment.cancel_unsignalled(AT)?;
        Ok(event.map(|event| (event.kind, event.payload)))
    };
    let cancelled = json!({
        "shipmentId": SHIPMENT, "orderId": ORDER, "buyerAccountId": "acc_b",
        "sellerAccountId": "acc_s", "cancelledAt": AT,
    });
    let expected = Ok(Some(("fulfillment.shipment.cancelled", cancelled)));
    assert_eq!(cancels(vec![]), expected);
    assert_eq!(cancels(ended()), expected);
    let after = |mut events: Vec<(&'static str, Value)>, more: Vec<(&'static str, Value)>| {
        events.extend(more);
        cancels(events)
    };
    let done = ("fulfillment.shipment.cancelled", json!({}));
    assert_eq!(after(ended(), vec![done]), Ok(None));
    assert_eq!(after(ended(), vec![packing()]), Err(Stop::Poison));
    assert_eq!(after(ended(), vec![packing(), conflict()]), expected);
    let label = ("fulfillment.shipment.label-attached", json!({}));
    assert_eq!(
        after(ended(), vec![packing(), conflict(), label]),
        Err(Stop::Poison)
    );
    // Another request holds the shipment by now.
    let next = with(
        reserved().1,
        json!({
            "requestId": "next", "groupId": "ogr_01ARYZ6S41TSV4RRFFQ69G5FA9",
            "quoteFingerprint": "next", "sourceGeneration": 2,
        }),
    );
    assert_eq!(after(ended(), vec![(admission::RESERVED, next)]), Ok(None));
}

#[test]
fn a_shipment_that_contradicts_its_history_throws() {
    let facts = prefix(&[REQUESTED]);
    let request = Decoded::of(facts.last().unwrap()).unwrap();
    let good = || shipment_with(&[reserved()]);
    assert!(anchor(&request, &good()).is_ok());
    assert_eq!(anchor(&request, &[]).err(), Some(Stop::Poison));
    let changed = |index: usize, change: Value| {
        let mut history = good();
        history[index].payload = with(history[index].payload.clone(), change);
        anchor(&request, &history).err()
    };
    for (index, change) in [
        (0, json!({ "shipmentId": "shp_01ARYZ6S41TSV4RRFFQ69G5FA9" })),
        (0, json!({ "sellerAccountId": "" })),
        (0, json!({ "sellerAccountId": null })),
        (0, json!({ "orderId": MEMBER })),
        (1, json!({ "shipmentVersion": 3 })),
        (1, json!({ "requestId": " req" })),
    ] {
        assert_eq!(
            changed(index, change.clone()),
            Some(Stop::Poison),
            "{change}"
        );
    }
    let mut twice = good();
    let mut again = good().swap_remove(0);
    again.version = 3;
    twice.push(again);
    assert_eq!(anchor(&request, &twice).err(), Some(Stop::Poison));
    assert_eq!(anchor(&request, &good()[1..]).err(), Some(Stop::Poison));
}
