use super::case::{Case, Decision, EFFECT_RECORDED, REFUND_RELEASED, REMEDY_COMPLETED};
use super::*;
use serde_json::{Value, json};

const AT: &str = "2026-12-01T00:00:00.000Z";
const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");
const INDEX: &str = include_str!("../../../../../../index.ts");
const PROJECTION_TS: &str = include_str!("../../source-projection.ts");
const RUNTIME: &str = include_str!("../../../../api/runtime.ts");
const DOMAIN: &str = include_str!("../../../../domain/domain.ts");
const REMEDY: &str = include_str!("../../../../domain/remedy.ts");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "fulfillment.return-shipment-rsh_1".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn with(mut base: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

fn written(kind: &str, data: Value) -> Result<(&'static str, Vec<Option<String>>), Stop> {
    match plan(&fact(kind, data))? {
        Some(Planned::Write(Statement { sql, values })) => Ok((sql, values)),
        other => panic!("{other:?}"),
    }
}

/// The payload of a return shipment fact on case sup_1.
fn milestone(extra: Value) -> Value {
    with(
        json!({
            "returnShipmentId": "rsh_1", "supportRequestId": "sup_1", "remedyId": "rmd_1",
            "metadata": { "idempotencyKey": "k1" }, "occurredAt": AT, "deliveredAt": AT,
            "intake": { "idempotencyKey": "k1", "receivedAt": AT },
        }),
        extra,
    )
}

/// What the command decides over a case with this history.
fn decide(kind: &str, data: Value, history: &[(&str, Value)]) -> Result<Vec<Decision>, Stop> {
    let row = fact(kind, data);
    let Some(Planned::Effect(effect)) = plan(&row)? else {
        panic!("{kind}");
    };
    let history: Vec<_> = history
        .iter()
        .map(|(name, payload)| fact(&format!("support.support-request.{name}"), payload.clone()))
        .collect();
    Case::fold(&history)?.record(&effect)
}

fn opened() -> (&'static str, Value) {
    ("opened", json!({ "supportRequestId": "sup_1" }))
}

/// A seller-funded remedy whose refund waits for trigger.
fn authorized(trigger: &str, extra: Value) -> (&'static str, Value) {
    let data = json!({
        "supportRequestId": "sup_1", "remedyId": "rmd_1", "coverageId": null,
        "remedy": { "kind": "full-refund", "amount": "6.00", "currencyCode": "usd" },
        "allocation": { "fundingKind": "seller-funded" }, "returnDirective": "no-return",
        "refundTrigger": trigger, "policyVersion": "v1", "reasonCode": "goodwill",
        "idempotencyKey": "authorize", "occurredAt": AT,
    });
    ("remedy-authorized.v1", with(data, extra))
}

fn recorded(effect: &str, key: &str) -> (&'static str, Value) {
    (
        "remedy-effect-recorded",
        json!({
            "supportRequestId": "sup_1", "remedyId": "rmd_1", "coverageId": null,
            "fact": {
                "effect": effect, "outcome": "satisfied", "sourceFactId": key,
                "idempotencyKey": key, "occurredAt": AT, "refundId": "rfd_1",
            },
        }),
    )
}

fn kinds(decided: &[Decision]) -> Vec<&'static str> {
    decided.iter().map(|event| event.kind).collect()
}

#[test]
fn the_replay_matches_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    let context: Value = serde_json::from_str(MANIFEST).unwrap();
    let named = |within: &Value, list: &str| -> Value {
        let found: Vec<_> = within[list]
            .as_array()
            .unwrap()
            .iter()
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
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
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
    assert_eq!(group["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(group["requiredDuringBootstrap"], json!(true));
    // Its handlers append, but it is not declared a reaction.
    assert!(group.get("handlerKind").is_none());
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let subscription = named(&context, "eventSubscriptions");
    assert_eq!(subscription["subscriptionName"], json!(SUBSCRIPTION));
    assert_eq!(subscription["sourceContextName"], json!(REPLAY.source));
    assert_eq!(subscription["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(subscription["eventTypes"], json!(EVENT_TYPES));
    for unset in ["streamPrefixes", "filterToEventTypes"] {
        assert!(subscription.get(unset).is_none(), "{unset}");
    }
    // The command is there: without it the milestones would do nothing.
    let index = INDEX.replace('\r', "");
    assert_eq!(
        index
            .matches("        \"fulfillment.support-shipment-source-projection\": () =>\n          buildSupportShipmentSourceProjectionHandlers(services.db, services.supportRequests),\n")
            .count(),
        1
    );
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. The page runner pins the remedy, approval and resolution rules it
/// shares. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            PROJECTION_TS,
            "export function buildSupportShipmentSourceProjectionHandlers(",
            "",
            0x098e_4a87_b60f_b20d,
        ),
        (
            RUNTIME,
            "  const { commandHandler: aggregateCommandHandler }",
            "  const references =",
            0x920f_e37d_0423_bc78,
        ),
        (
            RUNTIME,
            "  const commandHandler: SupportRequestServices[\"commandHandler\"]",
            "    const history =",
            0x8711_1cc1_9744_3df0,
        ),
        (
            RUNTIME,
            "    recordRemedyEffect: async",
            "    overrideRemedyEffect: async",
            0xdeac_1391_0741_eb3d,
        ),
        (
            RUNTIME,
            "    getAuthorizedRefundTrigger: async",
            "    closeSupportRequest: async",
            0x6efb_c542_f8db_939a,
        ),
        (
            DOMAIN,
            "const AUTO_CLOSE_DAYS_AFTER_RESOLUTION",
            "function statusForOpenedRequest(",
            0x488b_78c9_9143_23df,
        ),
        (
            DOMAIN,
            "    case \"RecordSupportRemedyEffect\": {",
            "    case \"OverrideSupportRemedyEffect\": {",
            0xf327_d7e2_51b6_feb1,
        ),
        (
            DOMAIN,
            "export const evolveSupportRequest:",
            "",
            0xb2b0_26c4_5afa_c71e,
        ),
        (
            REMEDY,
            "function requiredText(",
            "function requiredEffectKinds(",
            0x8d65_a6a1_ae2c_2679,
        ),
        (
            REMEDY,
            "export function remedyHasProcessedFact(",
            "export function normalizeRemedyAuthorization(",
            0x004f_8c5a_6903_9ca2,
        ),
        (
            REMEDY,
            "function effectSatisfied(",
            "export function applyRemedyLifecycleEvent(",
            0x80cb_f515_aef1_46a6,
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
fn every_statement_is_the_incumbent_text() {
    let source = PROJECTION_TS.replace('\r', "");
    for sql in [
        CREATED_SQL,
        DISPATCHED_SQL,
        DELIVERED_SQL,
        RETURNED_SQL,
        EXCEPTION_SQL,
        TRIGGER_SQL,
    ] {
        assert_eq!(source.matches(&format!("`{sql}`,\n")).count(), 1, "{sql}");
    }
}

#[test]
fn a_shipment_fact_binds_its_members_in_order() {
    let data = json!({
        "shipmentId": "shp_1", "orderId": "ord_1", "buyerAccountId": "acc_b",
        "sellerAccountId": "acc_s", "createdAt": "at-1", "dispatchedAt": "at-2",
        "trackingIdentifier": "1Z", "deliveredAt": "at-3", "returnedAt": "at-4",
        "reason": "Refused", "exceptionType": "lost", "notes": "Gone", "raisedAt": "at-5",
    });
    for (kind, sql, values) in [
        (
            CREATED,
            CREATED_SQL,
            &["shp_1", "ord_1", "acc_b", "acc_s", "at-1"][..],
        ),
        (DISPATCHED, DISPATCHED_SQL, &["shp_1", "at-2"]),
        (DELIVERED, DELIVERED_SQL, &["shp_1", "1Z", "at-3"]),
        (RETURNED, RETURNED_SQL, &["shp_1", "at-4", "Refused"]),
        (
            EXCEPTION_RAISED,
            EXCEPTION_SQL,
            &["shp_1", "lost", "Gone", "at-5"],
        ),
    ] {
        let values = values.iter().map(|value| s(value)).collect();
        assert_eq!(written(kind, data.clone()), Ok((sql, values)), "{kind}");
        // An absent member and a null one are both NULL.
        let (_, absent) = written(kind, json!({})).unwrap();
        assert!(absent.iter().all(Option::is_none), "{kind}");
    }
    assert_eq!(
        written(
            DELIVERED,
            json!({ "shipmentId": 7, "trackingIdentifier": null, "deliveredAt": false })
        ),
        Ok((DELIVERED_SQL, vec![s("7"), None, s("false")]))
    );
    assert!(written(CREATED, json!({ "orderId": ["ord_1"] })).is_err());
}

#[test]
fn another_type_passes_by_and_a_payload_that_is_no_object_stalls() {
    for kind in [
        "fulfillment.shipment.packed",
        "fulfillment.return-shipment.in-transit-recorded.v1",
        "fulfillment.return-shipment.delivered.v2",
    ] {
        assert_eq!(plan(&fact(kind, json!(1))), Ok(None));
    }
    for kind in EVENT_TYPES {
        for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
            assert_eq!(plan(&fact(kind, payload)), Err(Stop::Data));
        }
    }
}

#[test]
fn a_milestone_reads_the_trigger_its_page_must_name() {
    for (kind, trigger) in [
        (CARRIER_ACCEPTED, "carrier-accepted"),
        (RETURN_DELIVERED, "delivered"),
    ] {
        let row = fact(kind, milestone(json!({})));
        let Some(Planned::Effect(effect)) = plan(&row).unwrap() else {
            panic!("{kind}");
        };
        let values = vec![s("sup_1"), s("rmd_1")];
        let sql = TRIGGER_SQL;
        assert_eq!(
            effect.lookup(),
            Ok(Some((Statement { sql, values }, trigger)))
        );
        assert_eq!(
            effect.stream().as_deref(),
            Ok("support.support-request-sup_1")
        );
        // Without its metadata it throws before the page is read.
        for metadata in [json!(null), json!({})] {
            let throws = metadata.is_null();
            let row = fact(kind, milestone(json!({ "metadata": metadata })));
            assert_eq!(plan(&row).is_err(), throws, "{kind}");
        }
    }
    let row = fact(FACILITY_INTAKE, milestone(json!({})));
    let Some(Planned::Effect(effect)) = plan(&row).unwrap() else {
        panic!();
    };
    assert_eq!(effect.lookup(), Ok(None));
    let row = fact(FACILITY_INTAKE, milestone(json!({ "intake": null })));
    assert_eq!(plan(&row), Err(Stop::Poison));
    let row = fact(
        FACILITY_INTAKE,
        milestone(json!({ "supportRequestId": [] })),
    );
    let Some(Planned::Effect(effect)) = plan(&row).unwrap() else {
        panic!();
    };
    assert_eq!(effect.stream(), Err(Stop::Coercion));
}

#[test]
fn the_awaited_effect_is_recorded_and_releases_the_refund() {
    for (kind, trigger, effect, reason) in [
        (
            CARRIER_ACCEPTED,
            "carrier-accepted",
            "carrier-accepted",
            "return-carrier-accepted",
        ),
        (
            RETURN_DELIVERED,
            "delivered",
            "return-delivered",
            "return-delivered",
        ),
        (
            FACILITY_INTAKE,
            "facility-intake",
            "facility-intake",
            "facility-intake-completed",
        ),
    ] {
        let decided = decide(
            kind,
            milestone(json!({})),
            &[opened(), authorized(trigger, json!({}))],
        )
        .unwrap();
        assert_eq!(
            decided,
            [
                Decision {
                    kind: EFFECT_RECORDED,
                    payload: json!({
                        "supportRequestId": "sup_1", "remedyId": "rmd_1", "coverageId": null,
                        "fact": {
                            "effect": effect, "outcome": "satisfied", "sourceFactType": kind,
                            "sourceFactId": "evt_1", "idempotencyKey": "k1", "occurredAt": AT,
                            "reasonCode": reason, "refundId": null, "amount": null,
                            "currencyCode": null, "allocation": null,
                        },
                    }),
                },
                Decision {
                    kind: REFUND_RELEASED,
                    payload: json!({
                        "factSchemaVersion": 1, "supportRequestId": "sup_1", "remedyId": "rmd_1",
                        "coverageId": null, "refundAmount": "6.00", "currencyCode": "usd",
                        "allocation": { "fundingKind": "seller-funded" }, "refundTrigger": trigger,
                        "idempotencyKey": "authorize:refund-released", "causationId": "evt_1",
                        "policyVersion": "v1", "occurredAt": AT,
                    }),
                },
            ],
            "{kind}"
        );
    }
}

#[test]
fn the_last_effect_completes_the_remedy() {
    let mut history = vec![
        opened(),
        authorized("delivered", json!({})),
        recorded("refund-completion", "r"),
        recorded("settlement-reconciliation", "t"),
    ];
    let decided = decide(RETURN_DELIVERED, milestone(json!({})), &history).unwrap();
    assert_eq!(
        kinds(&decided),
        [EFFECT_RECORDED, REFUND_RELEASED, REMEDY_COMPLETED]
    );
    assert_eq!(
        decided[2].payload,
        json!({
            "factSchemaVersion": 1, "supportRequestId": "sup_1", "remedyId": "rmd_1",
            "coverageId": null, "refundId": "rfd_1", "allocation": { "fundingKind": "seller-funded" },
            "returnDirective": "no-return", "completedAt": AT,
            "idempotencyKey": "authorize:remedy-completed", "causationId": "evt_1",
            "policyVersion": "v1", "occurredAt": AT,
        })
    );
    // A refund already released is not released again.
    history.push((
        "refund-released.v1",
        json!({ "remedyId": "rmd_1", "occurredAt": AT }),
    ));
    let decided = decide(RETURN_DELIVERED, milestone(json!({})), &history).unwrap();
    assert_eq!(kinds(&decided), [EFFECT_RECORDED, REMEDY_COMPLETED]);
    // Nor is a remedy completed twice.
    history.push((
        "remedy-completed.v1",
        json!({ "remedyId": "rmd_1", "completedAt": AT, "refundId": "rfd_1" }),
    ));
    let decided = decide(RETURN_DELIVERED, milestone(json!({})), &history).unwrap();
    assert_eq!(kinds(&decided), [EFFECT_RECORDED]);
    history.last_mut().unwrap().1["completedAt"] = json!("soon");
    assert!(decide(RETURN_DELIVERED, milestone(json!({})), &history).is_err());
}

#[test]
fn a_refund_waits_for_its_coverage_and_its_own_trigger() {
    let funded =
        json!({ "coverageId": "cov_1", "allocation": { "fundingKind": "platform-funded" } });
    let mut history = vec![opened(), authorized("delivered", funded)];
    let decide = |history: &[(&str, Value)]| {
        kinds(&decide(RETURN_DELIVERED, milestone(json!({})), history).unwrap())
    };
    assert_eq!(decide(&history), [EFFECT_RECORDED]);
    history.push(recorded("coverage-reservation", "c"));
    assert_eq!(decide(&history), [EFFECT_RECORDED, REFUND_RELEASED]);
    // An intake the return needs, with a refund that waits for an operator.
    let returned = json!({ "returnDirective": "return-to-platform" });
    let history = [opened(), authorized("operator-release", returned)];
    let decided = super::tests::decide(FACILITY_INTAKE, milestone(json!({})), &history).unwrap();
    assert_eq!(kinds(&decided), [EFFECT_RECORDED]);
}

#[test]
fn an_effect_is_recorded_once_by_its_trimmed_key() {
    let known = [
        vec![
            opened(),
            authorized("delivered", json!({})),
            recorded("return-delivered", "k1"),
        ],
        // Kept for a remedy that is not authorized yet.
        vec![opened(), recorded("return-delivered", "k1")],
        // Kept, then given to the remedy.
        vec![
            opened(),
            recorded("return-delivered", "k1"),
            authorized("delivered", json!({})),
        ],
    ];
    for history in &known {
        for key in ["k1", " k1\u{a0}"] {
            let data = milestone(json!({ "metadata": { "idempotencyKey": key } }));
            assert_eq!(decide(RETURN_DELIVERED, data, history), Ok(vec![]), "{key}");
        }
    }
    // A repeated effect of a remedy it does not belong to is still a repeat.
    let other = milestone(json!({ "remedyId": "rmd_2" }));
    assert_eq!(decide(RETURN_DELIVERED, other, &known[0]), Ok(vec![]));
    // Before a remedy the effect is only kept.
    let decided = decide(FACILITY_INTAKE, milestone(json!({})), &[opened()]).unwrap();
    assert_eq!(kinds(&decided), [EFFECT_RECORDED]);
}

/// What `getAuthorizedRefundTrigger` answers where the page has no trigger.
#[test]
fn the_case_itself_tells_the_trigger_of_its_remedy() {
    let trigger = |history: &[(&str, Value)], id: Value| {
        let mut case = Case::default();
        for (kind, data) in history {
            case.evolve(&format!("support.support-request.{kind}"), data)?;
        }
        case.refund_trigger(Some(&id)).map(|found| found.cloned())
    };
    let case = [opened(), authorized("delivered", json!({}))];
    let id = case[1].1["remedyId"].clone();
    assert_eq!(trigger(&case, id.clone()), Ok(Some(json!("delivered"))));
    // Another remedy, one not authorized yet, and a case that is not there.
    assert_eq!(trigger(&case, json!("rmd_other")), Ok(None));
    assert_eq!(trigger(&case[..1], id.clone()), Ok(None));
    assert_eq!(trigger(&[], id), Ok(None));
    // Without a remedy an absent id equals its absent one, and the read of its trigger throws.
    assert_eq!(Case::default().refund_trigger(None), Err(Stop::Poison));
}

#[test]
fn what_the_command_refuses_quarantines() {
    let history = [opened(), authorized("delivered", json!({}))];
    let refused = |kind: &str, extra: Value, history: &[(&str, Value)]| {
        decide(kind, milestone(extra), history).unwrap_err()
    };
    assert_eq!(refused(RETURN_DELIVERED, json!({}), &[]), Stop::Poison);
    assert_eq!(
        refused(RETURN_DELIVERED, json!({ "remedyId": "rmd_2" }), &history),
        Stop::Poison
    );
    assert_eq!(refused(FACILITY_INTAKE, json!({}), &history), Stop::Poison);
    for key in [json!("  "), json!(null), json!(5)] {
        let metadata = json!({ "metadata": { "idempotencyKey": key } });
        assert_eq!(refused(RETURN_DELIVERED, metadata, &history), Stop::Poison);
    }
    for at in [json!(null), json!(" "), json!("infinity")] {
        let at = json!({ "deliveredAt": at });
        assert_eq!(refused(RETURN_DELIVERED, at, &history), Stop::Poison);
    }
    // What the port does not decide stalls.
    for at in ["8 July 2026", "2026-13-45T00:00:00Z"] {
        let at = json!({ "deliveredAt": at });
        assert_eq!(refused(RETURN_DELIVERED, at, &history), Stop::Time);
    }
    assert_eq!(
        refused(FACILITY_INTAKE, json!({ "remedyId": 7 }), &[opened()]),
        Stop::Coercion
    );
}

#[test]
fn a_stream_folds_as_the_incumbent_does() {
    let read = |name: &str, payload: Value| {
        decide(
            FACILITY_INTAKE,
            milestone(json!({})),
            &[opened(), (name, payload)],
        )
    };
    // What changes nothing here.
    for name in [
        "escalated",
        "closed",
        "cancelled",
        "participant-attempt-recorded",
    ] {
        assert!(read(name, json!({})).is_ok(), "{name}");
    }
    for (name, part, at) in [
        ("evidence-submitted", "evidence", "submittedAt"),
        ("response-recorded", "response", "submittedAt"),
        ("offer-accepted", "offer", "decidedAt"),
        ("offer-declined", "offer", "decidedAt"),
    ] {
        assert!(read(name, json!({ part: { at: AT } })).is_ok(), "{name}");
        assert_eq!(read(name, json!({})), Err(Stop::Poison), "{name}");
    }
    assert_eq!(read("resolved", json!({})), Err(Stop::Poison));
    assert_eq!(read("reopened", json!({})), Err(Stop::Poison));
    let case = |kind: &str| Case::fold(&[fact(kind, json!({}))]);
    assert_eq!(
        case("platform-operations.csat-outcome-fact.v1"),
        Ok(Case::default())
    );
    assert_eq!(case("platform-operations.other.v1"), Err(Stop::Poison));
    assert_eq!(case("support.support-request.opened"), Err(Stop::Coercion));
    // An opening starts the case again.
    let again = [opened(), authorized("delivered", json!({})), opened()];
    let decided = decide(RETURN_DELIVERED, milestone(json!({})), &again).unwrap();
    assert_eq!(kinds(&decided), [EFFECT_RECORDED]);
}

#[test]
fn a_waived_effect_counts_as_satisfied() {
    let waived = |effect: &str| {
        (
            "remedy-effect-waived",
            json!({
                "remedyId": "rmd_1", "effect": effect,
                "waiver": { "idempotencyKey": effect, "waivedAt": AT },
            }),
        )
    };
    let history = [
        opened(),
        authorized(
            "delivered",
            json!({ "returnDirective": "return-to-seller" }),
        ),
        waived("return-label-available"),
        recorded("refund-completion", "r"),
        recorded("settlement-reconciliation", "t"),
    ];
    let decided = decide(RETURN_DELIVERED, milestone(json!({})), &history).unwrap();
    assert_eq!(
        kinds(&decided),
        [EFFECT_RECORDED, REFUND_RELEASED, REMEDY_COMPLETED]
    );
    let unwaived = [&history[..2], &history[3..]].concat();
    let decided = decide(RETURN_DELIVERED, milestone(json!({})), &unwaived).unwrap();
    assert_eq!(kinds(&decided), [EFFECT_RECORDED, REFUND_RELEASED]);
}
