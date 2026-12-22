use super::*;

const RCA: &str = "rca_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AT: &str = "2026-12-01T00:00:00.000Z";
const NOW: &str = "2026-12-02T00:00:00.000Z";

fn fact(kind: &str, version: i64, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "any".into(),
        version,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn with(mut data: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        data[key] = value.clone();
    }
    data
}

/// An operator's recorded action on a review, with members replaced.
fn action(extra: Value) -> Fact {
    let data = json!({
        "actionId": RCA,
        "targetType": "review",
        "targetId": "rvw_1",
        "action": "withdraw-review",
        "note": " spam\n",
        "operatorUserId": "usr_1",
        "recordedAt": AT,
    });
    fact(ACTION_RECORDED, 1, with(data, extra))
}

fn submitted(extra: Value) -> Fact {
    let data = json!({
        "reviewId": "rvw_1",
        "authorRole": "buyer",
        "rating": 4,
        "feedback": "Quick and careful.",
        "submittedAt": AT,
    });
    fact("marketplace.review.submitted", 1, with(data, extra))
}

fn event(kind: &str, payload: Value) -> Fact {
    fact(&format!("marketplace.review.{kind}"), 2, payload)
}

fn replied() -> Fact {
    event(
        "reply-submitted",
        json!({ "replyId": "rpl_1", "feedback": "Thanks" }),
    )
}

/// What an action decides over a review's history.
fn over(history: &[Fact], name: &str) -> Result<Option<Decision>, Stop> {
    let command = command(&action(json!({ "action": name })))?.unwrap();
    decide(history, &command, NOW)
}

const ACTIONS: [&str; 3] = [
    "withdraw-review",
    "redact-review-feedback",
    "withdraw-review-reply",
];

#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    assert!(REPLAY.valid());
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(found.len(), 1);
    let s = found[0];
    assert_eq!(s["subscriptionName"], json!(SUBSCRIPTION));
    assert_eq!(s["handlerKind"], json!("reaction"));
    assert_eq!(s["sourceContextName"], json!(REPLAY.source));
    assert_eq!(s["targetContextName"], json!(REPLAY.target));
    assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(s["checkpointKey"], json!(CHECKPOINT));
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
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(
        CHECKPOINT,
        format!("{PROJECTION}:{}:v{}", REPLAY.source, REPLAY.version)
    );
    assert_eq!(
        LEASE,
        format!("projection-group:{}.{PROJECTION}", REPLAY.target)
    );
}

/// Marketplace declares a replay-only reaction group that owns no table.
#[test]
fn the_context_declares_the_reaction_and_its_reset() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let named = |list: &str, key: &str| -> Vec<Value> {
        context[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g[key] == json!(PROJECTION))
            .cloned()
            .collect()
    };
    let groups = named("projectionGroups", "projectionName");
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["handlerKind"], json!("reaction"));
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let reactions = named("eventReactions", "reactionName");
    assert_eq!(reactions.len(), 1);
    assert_eq!(reactions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(reactions[0]["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(reactions[0]["eventTypes"], json!(EVENT_TYPES));
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let reaction = include_str!("../../moderation-reaction.ts");
    let domain = include_str!("../../../../domain/domain.ts");
    let common = include_str!("../../../../domain/common.ts");
    let runtime = include_str!("../../../../api/runtime.ts");
    let pins = [
        (
            reaction,
            "function subscriptionEventContext(",
            "",
            0x8eb1_a636_89a4_328e,
        ),
        (
            domain,
            "export const initialReviewState",
            "export type SubmitReviewCommand",
            0x1bba_8555_7ac7_2c54,
        ),
        (
            domain,
            "    case \"OperatorWithdrawReview\": {",
            "    case \"SubmitReviewReply\": {",
            0x0eb2_904d_609e_f5ae,
        ),
        (
            domain,
            "    case \"OperatorWithdrawReviewReply\": {",
            "    default:",
            0x2e14_eedd_3160_80bf,
        ),
        (
            domain,
            "export const evolveReview",
            "",
            0x8d83_210c_0f62_29e0,
        ),
        (
            common,
            "export function normalizeRequiredText(",
            "/** Adds `days` whole days",
            0x9c5b_4e82_a15f_20d3,
        ),
        (
            common,
            "export function normalizeRating(",
            "// A subject reply is never optional",
            0x25b2_fd08_80f4_069f,
        ),
        (
            runtime,
            "    async operatorWithdrawReview(",
            "    async submitReviewReply(",
            0xd990_9eb0_6fe0_e74b,
        ),
        (
            runtime,
            "    async operatorWithdrawReviewReply(",
            "    async sweepReviewWindowExpirations(",
            0xe9fd_e5d3_4267_89c9,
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
}

#[test]
fn a_command_names_the_review_the_operator_and_the_trimmed_note() {
    for (name, moderation) in ACTIONS.into_iter().zip([
        Moderation::WithdrawReview,
        Moderation::RedactFeedback,
        Moderation::WithdrawReply,
    ]) {
        assert_eq!(
            command(&action(json!({ "action": name }))),
            Ok(Some(Command {
                stream: "marketplace.review-rvw_1".into(),
                moderation,
                operator: "usr_1".into(),
                reason: "spam".into(),
            }))
        );
    }
    let unnamed = command(&action(json!({ "operatorUserId": null })));
    assert_eq!(unnamed.unwrap().unwrap().operator, "unknown-operator");
}

#[test]
fn other_types_targets_and_actions_dispatch_nothing() {
    assert_eq!(
        command(&fact("platform-operations.csat", 1, json!([]))),
        Ok(None)
    );
    for other in [
        json!({ "action": "dismiss", "note": null }),
        json!({ "action": "contact-seller" }),
        json!({ "action": "escalate-account-suspension" }),
        json!({ "targetType": "listing", "action": "unlist" }),
        json!({
            "targetType": "account-profile",
            "targetId": "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV",
            "action": "redact-profile-display-name",
        }),
    ] {
        assert_eq!(command(&action(other.clone())), Ok(None), "{other}");
    }
}

#[test]
fn an_action_the_closed_reader_refuses_quarantines_and_an_unread_one_stalls() {
    for refused in [
        json!({ "extra": null }),
        json!({ "note": " " }),
        json!({ "action": "unlist" }),
        // The reader refuses a record before the handler looks at its target.
        json!({ "targetType": "listing", "action": "unlist", "actionId": "rca_1" }),
    ] {
        assert_eq!(command(&action(refused)), Err(Stop::Poison));
    }
    let early = json!({ "recordedAt": "0999-12-31T00:00:00Z" });
    assert_eq!(command(&action(early)), Err(Stop::Time));
    let list = fact(ACTION_RECORDED, 1, json!([]));
    assert_eq!(command(&list), Err(Stop::Data));
}

#[test]
fn each_action_decides_its_own_event() {
    let history = [submitted(json!({})), replied()];
    let decided = |name| over(&history, name).unwrap().unwrap();
    assert_eq!(
        decided("withdraw-review"),
        Decision {
            kind: WITHDRAWN,
            payload: json!({
                "reviewId": "rvw_1", "withdrawnAt": NOW, "actorType": "operator",
                "operatorUserId": "usr_1", "reason": "spam",
            }),
        }
    );
    assert_eq!(
        decided("redact-review-feedback"),
        Decision {
            kind: REDACTED,
            payload: json!({
                "reviewId": "rvw_1", "redactedAt": NOW, "operatorUserId": "usr_1", "reason": "spam",
            }),
        }
    );
    assert_eq!(
        decided("withdraw-review-reply"),
        Decision {
            kind: REPLY_WITHDRAWN,
            payload: json!({
                "reviewId": "rvw_1", "withdrawnAt": NOW, "operatorUserId": "usr_1", "reason": "spam",
            }),
        }
    );
}

#[test]
fn what_is_already_done_decides_nothing() {
    let settled = [
        ("withdraw-review", vec![event("withdrawn", json!({}))]),
        (
            "redact-review-feedback",
            vec![event("feedback-redacted", json!({}))],
        ),
        (
            "redact-review-feedback",
            vec![event(
                "updated",
                json!({ "rating": 1, "feedback": " \u{feff}" }),
            )],
        ),
        (
            "withdraw-review-reply",
            vec![replied(), event("reply-withdrawn", json!({}))],
        ),
    ];
    for (name, after) in settled {
        let mut history = vec![submitted(json!({}))];
        history.extend(after);
        assert_eq!(over(&history, name), Ok(None), "{name}");
        // Its reason is checked only when it decides an event.
        let long = json!({ "action": name, "note": "x".repeat(1001) });
        let command = command(&action(long)).unwrap().unwrap();
        assert_eq!(decide(&history, &command, NOW), Ok(None));
    }
    for none in [json!({ "feedback": null }), json!({ "feedback": "" })] {
        let history = [submitted(none)];
        assert_eq!(over(&history, "redact-review-feedback"), Ok(None));
    }
}

#[test]
fn a_later_event_reopens_what_an_earlier_one_settled() {
    let restored = [
        submitted(json!({ "feedback": null })),
        event("updated", json!({ "rating": 2, "feedback": "Late" })),
    ];
    assert!(over(&restored, "redact-review-feedback").unwrap().is_some());
    let replied_again = [
        submitted(json!({})),
        replied(),
        event("reply-withdrawn", json!({})),
        replied(),
    ];
    assert!(
        over(&replied_again, "withdraw-review-reply")
            .unwrap()
            .is_some()
    );
    // A submission starts the review over.
    let again = [
        submitted(json!({})),
        event("withdrawn", json!({})),
        replied(),
        submitted(json!({})),
    ];
    assert!(over(&again, "withdraw-review").unwrap().is_some());
    assert_eq!(over(&again, "withdraw-review-reply"), Err(Stop::Poison));
}

#[test]
fn the_deciders_throws_quarantine() {
    // No review, and no reply.
    for name in ACTIONS {
        assert_eq!(over(&[], name), Err(Stop::Poison), "{name}");
    }
    assert_eq!(
        over(&[submitted(json!({}))], "withdraw-review-reply"),
        Err(Stop::Poison)
    );
    // A withdrawn review is not redacted, even with nothing left to redact.
    let withdrawn = [
        submitted(json!({ "feedback": null })),
        event("withdrawn", json!({})),
    ];
    assert_eq!(
        over(&withdrawn, "redact-review-feedback"),
        Err(Stop::Poison)
    );
    let history = [submitted(json!({})), replied()];
    for name in ACTIONS {
        for (note, decided) in [
            (format!(" {} ", "x".repeat(1000)), true),
            ("x".repeat(1001), false),
            // Two UTF-16 units each.
            ("\u{1f0cf}".repeat(500), true),
            ("\u{1f0cf}".repeat(501), false),
        ] {
            let command = command(&action(json!({ "action": name, "note": note })))
                .unwrap()
                .unwrap();
            assert_eq!(decide(&history, &command, NOW).is_ok(), decided);
        }
    }
}

#[test]
fn a_history_the_aggregate_refuses_quarantines() {
    let after = |event: Fact| [submitted(json!({})), event];
    for kept in [
        after(event("revealed", json!({ "reason": " window-expired " }))),
        after(event(
            "revealed",
            json!({ "reason": "counterpart-submitted" }),
        )),
        after(event("updated", json!({ "rating": 5.0 }))),
        after(fact("marketplace.csat-outcome-fact.v1", 2, json!({}))),
    ] {
        assert!(over(&kept, "withdraw-review").unwrap().is_some());
    }
    for refused in [
        after(event("revealed", json!({}))),
        after(event("revealed", json!({ "reason": "bored" }))),
        after(event("updated", json!({}))),
        after(event("archived", json!({}))),
        after(event("withdrawn", json!([]))),
        after(fact("marketplace.csat-outcome-fact.v1", 2, json!([]))),
        after(submitted(json!({ "authorRole": "platform" }))),
        after(submitted(json!({ "authorRole": null }))),
        after(submitted(json!({ "rating": 4.5 }))),
        after(submitted(json!({ "rating": 6 }))),
        after(submitted(json!({ "rating": 0 }))),
        after(submitted(json!({ "rating": "4" }))),
        after(submitted(json!({ "feedback": 4 }))),
        after(submitted(json!({ "feedback": "x".repeat(1001) }))),
    ] {
        assert_eq!(over(&refused, "withdraw-review"), Err(Stop::Poison));
    }
}

/// `state.reviewId !== null` holds for a review stored without the member,
/// whose event then omits it; a reply names whatever id its stream has.
#[test]
fn a_review_stored_without_its_id_is_moderated_as_the_incumbent_does() {
    let mut unnamed = submitted(json!({}));
    unnamed.payload.as_object_mut().unwrap().remove("reviewId");
    let decided = over(&[unnamed], "withdraw-review").unwrap().unwrap();
    assert!(decided.payload.get("reviewId").is_none());
    let null = [submitted(json!({ "reviewId": null }))];
    assert_eq!(over(&null, "withdraw-review"), Err(Stop::Poison));
    let decided = over(&[replied()], "withdraw-review-reply")
        .unwrap()
        .unwrap();
    assert_eq!(decided.payload["reviewId"], Value::Null);
    let without_reply = [event("reply-submitted", json!({ "replyId": null }))];
    assert_eq!(
        over(&without_reply, "withdraw-review-reply"),
        Err(Stop::Poison)
    );
}
