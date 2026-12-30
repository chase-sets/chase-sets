use super::*;
use Group::{Hold, Scoring};

const AT: &str = "2026-12-01T00:00:00.000Z";
const LATER: &str = "2026-12-02T00:00:00.000Z";

fn fact(kind: &str, version: i64, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "support.support-request-sup_1".into(),
        version,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

/// A support fact's data for one request, with members added or replaced.
fn data(request: &str, extra: Value) -> Value {
    let mut data = json!({ "supportRequestId": request, "orderId": "ord_1" });
    for (key, value) in extra.as_object().unwrap() {
        data[key] = value.clone();
    }
    data
}

fn opened(request: &str, version: i64, at: &str) -> Fact {
    fact(OPENED, version, data(request, json!({ "openedAt": at })))
}

fn resolved(request: &str, version: i64, resolution: Value) -> Fact {
    fact(
        RESOLVED,
        version,
        data(request, json!({ "resolution": resolution })),
    )
}

fn cancelled(request: &str, version: i64, at: &str) -> Fact {
    fact(
        CANCELLED,
        version,
        data(request, json!({ "cancelledAt": at })),
    )
}

/// Applies one support fact to an order's stream, appending what it decides.
fn step(group: Group, stream: &mut Vec<Fact>, row: &Fact) -> Result<Option<Decision>, Stop> {
    let Some(command) = command(row)? else {
        return Ok(None);
    };
    let decided = decide(group, stream, &command)?;
    if let Some(event) = &decided {
        let version = i64::try_from(stream.len()).unwrap() + 1;
        stream.push(fact(event.kind, version, event.payload.clone()));
    }
    Ok(decided)
}

/// The last event a run of support facts decides, each decision's type beside it.
fn run(group: Group, rows: &[Fact]) -> (Vec<&'static str>, Value) {
    let mut stream = Vec::new();
    let mut kinds = Vec::new();
    let mut last = Value::Null;
    for row in rows {
        match step(group, &mut stream, row).unwrap() {
            Some(event) => {
                kinds.push(event.kind.rsplit_once('.').unwrap().1);
                last = event.payload;
            }
            None => kinds.push("none"),
        }
    }
    (kinds, last)
}

/// What one fact does to an order without a history.
fn first(group: Group, row: &Fact) -> Result<Option<Decision>, Stop> {
    step(group, &mut Vec::new(), row)
}

#[test]
fn the_replays_match_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    for replay in [HOLD_REPLAY, SCORING_REPLAY] {
        assert!(replay.valid());
        let found: Vec<&Value> = contract["runners"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["projectionName"] == json!(replay.projection))
            .collect();
        assert_eq!(found.len(), 1);
        let s = found[0];
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("reaction"));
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
        assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
        assert_eq!(
            replay.checkpoint,
            format!("{}:{}:v1", replay.projection, replay.source)
        );
        assert_eq!(
            replay.lease,
            format!("projection-group:marketplace.{}", replay.projection)
        );
    }
}

/// Marketplace declares two replay-only reaction groups that own no table.
#[test]
fn the_context_declares_the_reactions_and_their_reset() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    for replay in [HOLD_REPLAY, SCORING_REPLAY] {
        let named = |list: &str, key: &str| -> Vec<Value> {
            context[list]
                .as_array()
                .unwrap()
                .iter()
                .filter(|g| g[key] == json!(replay.projection))
                .cloned()
                .collect()
        };
        let groups = named("projectionGroups", "projectionName");
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["handlerKind"], json!("reaction"));
        assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
        assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
        assert_eq!(groups[0]["sourceContextNames"], json!([replay.source]));
        assert!(groups[0].get("projectionRevision").is_none());
        assert_eq!(replay.revision, 1);
        let reactions = named("eventReactions", "reactionName");
        assert_eq!(reactions.len(), 1);
        assert_eq!(reactions[0]["sourceContextName"], json!(replay.source));
        assert_eq!(reactions[0]["subscriptionVersion"], json!(replay.version));
        assert_eq!(reactions[0]["eventTypes"], json!(EVENT_TYPES));
    }
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let hold_reaction = include_str!("../../review-hold-reaction.ts");
    let scoring_reaction = include_str!("../../review-scoring-reaction.ts");
    let hold = include_str!("../../../../domain/review-hold.ts");
    let scoring = include_str!("../../../../domain/review-scoring.ts");
    let direction = include_str!("../../../../domain/directional-review-disposition.ts");
    let common = include_str!("../../../../domain/common.ts");
    let runtime = include_str!("../../../../api/runtime.ts");
    let pins = [
        (
            hold_reaction,
            "function eventContext(",
            "",
            0x8e19_e89f_1aee_3019,
        ),
        (
            scoring_reaction,
            "function eventContext(",
            "",
            0x2cfe_b1b9_e9d7_d1e7,
        ),
        (
            hold,
            "function normalizeDirections(",
            "export function isReviewDirectionHeld(",
            0xabcc_e7a3_d4b3_a64e,
        ),
        (
            scoring,
            "const recognizedResponsibilities",
            "export function reviewScoringForAuthorRole(",
            0xf1ee_c161_5c94_4636,
        ),
        (
            direction,
            "export function decideReviewScoringForDirection(",
            "function ineligibleDisposition(",
            0x8662_aac4_38f6_5b38,
        ),
        (
            common,
            "export function normalizeRequiredText(",
            "export function normalizeOptionalText(",
            0x958c_6081_0f57_cb94,
        ),
        (
            common,
            "export function ensureIsoTimestamp(",
            "export function normalizeReviewStatus(",
            0x952e_6409_6848_bbd8,
        ),
        (
            runtime,
            "  async function recordReviewHold(",
            "  /** The id the next Review of this order and direction takes",
            0xe615_96b0_b0e2_3ffd,
        ),
        (
            runtime,
            "    recordSupportRequestOpened: async",
            "    recordDeliveredShipmentReviewEligibility: async",
            0xb5cf_4587_c75b_e579,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let start = text.find(from).unwrap();
            let end = match *to {
                "" => text.len(),
                to => start + text[start..].find(to).unwrap(),
            };
            let hash = text[start..end]
                .bytes()
                .filter(|b| *b != b'\r')
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
    let version =
        include_str!("../../../../../../../../contracts/event-core/review-scoring-facts.ts");
    assert!(version.contains(&format!(
        "marketplaceReviewScoringPolicyVersion = \"{POLICY_VERSION}\" as const;"
    )));
}

#[test]
fn a_command_names_the_orders_two_streams_and_carries_the_facts_time() {
    let row = fact(
        RESOLVED,
        4,
        json!({
            "supportRequestId": " sup_1 ",
            "orderId": " ord_1\n",
            "openedAt": AT,
            "reviewDirections": ["seller-to-buyer"],
            "resolution": {"resolvedAt": LATER, "responsibility": 5, "resolutionType": "cancel-order"},
        }),
    );
    let command = command(&row).unwrap().unwrap();
    assert_eq!(command.stream(Hold), "marketplace.review-hold-ord_1");
    assert_eq!(command.stream(Scoring), "marketplace.review-scoring-ord_1");
    assert_eq!(
        command,
        Command {
            order: "ord_1".into(),
            request: Some(json!(" sup_1 ")),
            status: Status::Resolved,
            at: json!(LATER),
            version: 4,
            directions: None,
            responsibility: Some(json!(5)),
            resolution_type: Some(json!("cancel-order")),
        }
    );
}

#[test]
fn a_fact_without_its_time_or_of_another_type_dispatches_nothing() {
    for payload in [
        json!({}),
        json!({ "openedAt": null }),
        json!({ "openedAt": "" }),
        json!({ "openedAt": 0 }),
        json!({ "openedAt": -0.0 }),
        json!({ "openedAt": false }),
        json!({ "resolvedAt": AT, "cancelledAt": AT }),
    ] {
        assert_eq!(command(&fact(OPENED, 1, payload)), Ok(None));
    }
    for resolution in [json!(null), json!("x"), json!([1]), json!({ "at": AT })] {
        assert_eq!(command(&resolved("sup_1", 1, resolution)), Ok(None));
    }
    assert_eq!(command(&fact(RESOLVED, 1, json!({}))), Ok(None));
    assert_eq!(
        command(&fact(CANCELLED, 1, json!({ "openedAt": AT }))),
        Ok(None)
    );
    assert_eq!(command(&fact("support.closed", 1, json!([]))), Ok(None));
}

#[test]
fn the_incumbents_throws_quarantine_and_unevaluated_values_stall() {
    assert_eq!(command(&fact(OPENED, 1, json!([]))), Err(Stop::Data));
    for order in [json!(null), json!(5), json!(["ord_1"]), json!(" \u{feff}")] {
        let row = fact(
            OPENED,
            1,
            data("sup_1", json!({ "orderId": order, "openedAt": AT })),
        );
        assert_eq!(command(&row), Err(Stop::Poison));
    }
    let with = |extra: Value| {
        let row = fact(OPENED, 1, data("sup_1", extra));
        (first(Hold, &row), first(Scoring, &row))
    };
    // The hold command trims its request id; the scoring command never reads it
    // as text, so a value that is none is not evaluated there.
    for request in [json!(null), json!(5)] {
        assert_eq!(
            with(json!({ "supportRequestId": request, "openedAt": AT })),
            (Err(Stop::Poison), Err(Stop::Shape))
        );
    }
    let (hold, scoring) = with(json!({ "supportRequestId": "  ", "openedAt": AT }));
    assert_eq!(hold, Err(Stop::Poison));
    assert_eq!(
        scoring.unwrap().unwrap().payload["supportFacts"][0]["supportRequestId"],
        "  "
    );
    for (at, stop) in [
        (json!("  "), Stop::Poison),
        (json!("infinity"), Stop::Poison),
        (json!("yesterday"), Stop::Shape),
        (json!(" 2026-12-01T00:00:00Z"), Stop::Shape),
        (json!(5), Stop::Shape),
        (json!([AT]), Stop::Shape),
    ] {
        let (hold, scoring) = with(json!({ "openedAt": at }));
        assert_eq!(hold.unwrap_err(), stop);
        assert_eq!(scoring.unwrap_err(), stop);
    }
    // A stored event that is no object refuses the stream's read.
    for group in [Hold, Scoring] {
        let command = command(&opened("sup_1", 1, AT)).unwrap().unwrap();
        for (payload, stop) in [(json!([]), Stop::Poison), (json!({}), Stop::Shape)] {
            assert_eq!(
                decide(group, &[fact("any", 1, payload)], &command),
                Err(stop)
            );
        }
    }
}

#[test]
fn a_hold_is_placed_extended_reduced_and_released() {
    let rows = [
        opened("sup_b", 1, AT),
        // Already open: whatever its time, nothing changes.
        opened("sup_b", 2, LATER),
        fact(
            OPENED,
            1,
            data(
                "sup_a",
                json!({ "openedAt": LATER, "reviewDirections": ["seller-to-buyer"] }),
            ),
        ),
    ];
    let (kinds, last) = run(Hold, &rows);
    assert_eq!(kinds, ["placed", "none", "extended"]);
    assert_eq!(
        last,
        json!({
            "orderId": "ord_1",
            "supportRequestId": "sup_a",
            "requestStatus": "open",
            "requestDirections": ["seller-to-buyer"],
            "lifecycleAt": LATER,
            "activeSupportRequestIds": ["sup_a", "sup_b"],
            "heldDirections": DIRECTIONS,
            "holdStartedAt": AT,
        })
    );
    let mut rows = Vec::from(rows);
    rows.push(resolved("sup_b", 3, json!({ "resolvedAt": LATER })));
    let (kinds, last) = run(Hold, &rows);
    assert_eq!(kinds.last(), Some(&"reduced"));
    assert_eq!(
        last,
        json!({
            "orderId": "ord_1",
            "supportRequestId": "sup_b",
            "requestStatus": "resolved",
            "requestDirections": DIRECTIONS,
            "lifecycleAt": LATER,
            "activeSupportRequestIds": ["sup_a"],
            "heldDirections": ["seller-to-buyer"],
            "holdStartedAt": AT,
        })
    );
    rows.push(cancelled("sup_a", 2, LATER));
    let (kinds, last) = run(Hold, &rows);
    assert_eq!(kinds.last(), Some(&"released"));
    assert_eq!(last["requestDirections"], json!(["seller-to-buyer"]));
    assert_eq!(last["requestStatus"], "cancelled");
    assert_eq!(last["activeSupportRequestIds"], json!([]));
    assert_eq!(last["heldDirections"], json!([]));
    assert_eq!(last["holdStartedAt"], Value::Null);
}

#[test]
fn a_hold_ignores_a_lifecycle_time_its_stream_has_reached() {
    let at = |day: u8| format!("2026-12-{day:02}T00:00:00Z");
    // A terminal fact first, then openings no later than it, then a reopening.
    let (kinds, last) = run(
        Hold,
        &[
            cancelled("sup_1", 1, &at(5)),
            opened("sup_1", 2, &at(4)),
            opened("sup_1", 3, "2026-12-05T02:00:00+02:00"),
            opened("sup_1", 4, &at(6)),
            // Before the opening it would end.
            cancelled("sup_1", 5, &at(5)),
            cancelled("sup_1", 6, &at(6)),
            // The same terminal time again, whatever its status.
            resolved("sup_1", 7, json!({ "resolvedAt": at(6) })),
            resolved("sup_1", 8, json!({ "resolvedAt": at(7) })),
        ],
    );
    assert_eq!(
        kinds,
        [
            "terminal-recorded",
            "none",
            "none",
            "placed",
            "none",
            "released",
            "none",
            "terminal-recorded"
        ]
    );
    assert_eq!(last["lifecycleAt"], json!(at(7)));
    assert_eq!(last["holdStartedAt"], Value::Null);
}

#[test]
fn directions_follow_javascripts_includes() {
    let held = |directions: Value| {
        first(
            Hold,
            &fact(
                OPENED,
                1,
                data(
                    "sup_1",
                    json!({ "openedAt": AT, "reviewDirections": directions }),
                ),
            ),
        )
        .map(|event| event.unwrap().payload["requestDirections"].clone())
    };
    for both in [
        json!(null),
        json!(0),
        json!(""),
        json!([]),
        json!(["sideways"]),
        json!("neither"),
        json!(["seller-to-buyer", "buyer-to-seller"]),
    ] {
        assert_eq!(held(both), Ok(json!(DIRECTIONS)));
    }
    assert_eq!(
        held(json!(["seller-to-buyer", 5])),
        Ok(json!(["seller-to-buyer"]))
    );
    assert_eq!(
        held(json!("only buyer-to-seller")),
        Ok(json!(["buyer-to-seller"]))
    );
    for thrown in [json!(5), json!(true), json!({ "buyer-to-seller": true })] {
        assert_eq!(held(thrown), Err(Stop::Poison));
    }
}

#[test]
fn a_scoring_fact_replaces_its_request_and_publishes_every_fact() {
    let (kinds, last) = run(
        Scoring,
        &[
            opened("sup_b", 1, AT),
            resolved(
                "sup_a",
                2,
                json!({ "resolvedAt": AT, "responsibility": "seller", "resolutionType": 1e21 }),
            ),
            // The same support stream version again.
            opened("sup_b", 1, LATER),
            cancelled("sup_b", 3, LATER),
        ],
    );
    assert_eq!(kinds, ["v1", "v1", "none", "v1"]);
    assert_eq!(
        last,
        json!({
            "factSchemaVersion": 1,
            "orderId": "ord_1",
            "policyVersion": "resolution-aware-v1",
            "supportFacts": [
                {"supportRequestId": "sup_a", "sourceStreamVersion": 2, "status": "resolved",
                 "responsibility": "seller", "resolutionType": 1e21, "lifecycleAt": AT},
                {"supportRequestId": "sup_b", "sourceStreamVersion": 3, "status": "cancelled",
                 "responsibility": null, "resolutionType": null, "lifecycleAt": LATER},
            ],
            "sourceFactVersions": [
                {"supportRequestId": "sup_a", "sourceStreamVersion": 2, "status": "resolved"},
                {"supportRequestId": "sup_b", "sourceStreamVersion": 3, "status": "cancelled"},
            ],
            "buyerToSeller": {"scoringDisposition": "included", "reasonCode": "subject-responsible"},
            "sellerToBuyer": {"scoringDisposition": "context-only", "reasonCode": "reviewer-responsible"},
            "operationalSignal": null,
            "projectedAt": LATER,
        })
    );
}

/// Each reason code, for the buyer's and the seller's review, with the
/// operational signal.
#[test]
fn scoring_follows_the_resolved_responsibilities() {
    let decided = |parties: &[Value]| {
        let rows: Vec<_> = parties
            .iter()
            .zip(1..)
            .map(|(party, n)| {
                resolved(
                    &format!("sup_{n}"),
                    1,
                    json!({ "resolvedAt": AT, "responsibility": party }),
                )
            })
            .collect();
        let last = run(Scoring, &rows).1;
        (
            last["buyerToSeller"]["reasonCode"].clone(),
            last["sellerToBuyer"]["reasonCode"].clone(),
            last["operationalSignal"].clone(),
        )
    };
    let both = |reason: &str, signal: Value| (json!(reason), json!(reason), signal);
    assert_eq!(
        decided(&[json!("buyer")]),
        (
            json!("reviewer-responsible"),
            json!("subject-responsible"),
            json!(null)
        )
    );
    for external in ["carrier", "platform"] {
        assert_eq!(
            decided(&[json!(external)]),
            both("external-responsibility", json!(null))
        );
    }
    assert_eq!(
        decided(&[json!("shared")]),
        both("non-directional-responsibility", json!(null))
    );
    assert_eq!(
        decided(&[json!("undetermined")]),
        both("responsibility-undetermined", json!(null))
    );
    let missing = json!("responsibility-missing");
    assert_eq!(
        decided(&[json!(null)]),
        both("responsibility-undetermined", missing.clone())
    );
    // A missing responsibility counts as undetermined, and differs from another.
    assert_eq!(
        decided(&[json!("undetermined"), json!(null)]),
        both("responsibility-undetermined", missing.clone())
    );
    assert_eq!(
        decided(&[json!("seller"), json!(null)]),
        both("multiple-responsibilities", missing)
    );
    for party in [json!("Seller"), json!(""), json!(5), json!({ "a": 1 })] {
        assert_eq!(
            decided(&[json!("seller"), party]),
            both(
                "responsibility-unrecognized",
                json!("responsibility-unrecognized")
            )
        );
    }
    // An open request holds both directions back, and signals nothing itself.
    let (_, last) = run(
        Scoring,
        &[
            resolved(
                "sup_1",
                1,
                json!({ "resolvedAt": AT, "responsibility": "x" }),
            ),
            opened("sup_2", 1, AT),
        ],
    );
    assert_eq!(last["buyerToSeller"]["reasonCode"], "support-request-open");
    assert_eq!(last["sellerToBuyer"]["scoringDisposition"], "context-only");
    assert_eq!(last["operationalSignal"], "responsibility-unrecognized");
    // A cancelled request alone is a normal completion.
    let (_, last) = run(Scoring, &[cancelled("sup_1", 1, AT)]);
    assert_eq!(last["buyerToSeller"]["reasonCode"], "normal-completion");
}

/// A fact stored without members this version writes is published as stored.
#[test]
fn a_stored_scoring_fact_keeps_its_own_shape() {
    let stored = json!({
        "supportRequestId": "sup_1", "sourceStreamVersion": 1, "status": "resolved", "lifecycleAt": AT,
    });
    let history = [fact(PROJECTED, 1, json!({ "supportFacts": [stored] }))];
    let command = command(&opened("sup_2", 1, AT)).unwrap().unwrap();
    let event = decide(Scoring, &history, &command).unwrap().unwrap();
    assert_eq!(event.payload["supportFacts"][0], stored);
    assert_eq!(event.payload["operationalSignal"], "responsibility-missing");
}

/// The order Node 24's `localeCompare` gave these.
#[test]
fn request_ids_sort_as_locale_compare_does() {
    let measured = [
        "", "_", "__", "_-", "_0", "-", "-_", "0", "1x", "9", "a", "A", "a_b", "a-b", "a0", "ab",
        "aB", "Ab", "AB", "b_", "sup_1", "sup_10", "sup_2", "sup_a", "sup_A", "sup_b", "z", "Z",
    ];
    for (i, left) in measured.iter().enumerate() {
        for (j, right) in measured.iter().enumerate() {
            assert_eq!(
                locale_compare(left, right),
                Some(i.cmp(&j)),
                "{left} {right}"
            );
        }
    }
    assert_eq!(locale_compare("a", "é"), None);
    // One id outside those characters needs no comparison; two stall.
    let mut rows = vec![opened("sup é", 1, AT)];
    for group in [Hold, Scoring] {
        assert_eq!(run(group, &rows).0.len(), 1);
    }
    rows.push(opened("sup_1", 1, AT));
    for group in [Hold, Scoring] {
        let mut stream = Vec::new();
        step(group, &mut stream, &rows[0]).unwrap();
        assert_eq!(step(group, &mut stream, &rows[1]), Err(Stop::Collation));
    }
}
