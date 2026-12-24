use super::*;

const AT: &str = "2026-12-01T00:00:00.000Z";
const LATER: &str = "2026-12-02T00:00:00.000Z";
const CASE: &str = "fbcase_01ARYZ6S410000000000000000";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "customer-feedback.csat-invitation-inv_1".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

/// `base` with members replaced; a member given as null is stored null.
fn with(mut base: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        base[key] = value.clone();
    }
    base
}

fn without(mut base: Value, member: &str) -> Value {
    base.as_object_mut().unwrap().remove(member).unwrap();
    base
}

fn submission(extra: Value) -> Value {
    with(
        json!({
            "eventSchemaVersion": 1,
            "invitationId": "inv_1",
            "subjectAccountId": " acc_1 ",
            "surveyVersion": { "surveyKind": "post-purchase", "surveyVersion": "1", "questionVersion": "1" },
            "rating": 2,
            "comment": "kept out",
            "followUpConsent": true,
            "followUpConsentVersion": " v1 ",
            "followUpConsentStatement": " You may write to me. ",
            "followUpConsentAt": AT,
            "followUpConsentSubjectAccountId": "acc_1",
            "followUpConsentPurpose": "case-specific-follow-up",
            "followUpConsentApplicability": "this-response-only",
            "submissionIdempotencyKey": " key ",
            "submittedAt": "2026-12-01T02:00:00+02:00",
        }),
        extra,
    )
}

fn open(payload: Value) -> Result<Vec<Decision>, Stop> {
    let row = fact(SUBMITTED, payload);
    match response(&row)? {
        Some(response) => {
            assert!(response.opens(None)?);
            response.open(CASE, "acc_audit")
        }
        None => Ok(vec![]),
    }
}

fn opened(extra: Value) -> Fact {
    fact(OPENED, open(submission(extra)).unwrap().remove(0).payload)
}

/// A case event by the name after its prefix.
fn case_event(name: &str, payload: Value) -> Fact {
    fact(&format!("customer-feedback.case.{name}"), payload)
}

fn case(events: Vec<Fact>) -> Case {
    fold(&events).unwrap().unwrap()
}

fn redact(case: Option<&Case>, extra: Value) -> Result<Vec<Decision>, Stop> {
    let payload = json!({
        "invitationId": "inv_1", "scope": "all-sensitive", "reason": " asked ",
        "actorId": " usr_1 ", "redactedAt": "2026-12-02T00:00:00Z",
    });
    let row = fact(RESPONSE_REDACTED, with(payload, extra));
    response(&row)?.unwrap().redact(case)
}

fn delivered(purpose: &str, extra: Value) -> Value {
    with(
        json!({
            "purpose": purpose, "caseId": CASE, "attentionId": "att_1", "digestId": "dig_1",
            "deliveryReference": "ref_1", "outcome": "sent", "channel": "email",
            "templateVersion": 2, "reportedAt": LATER,
        }),
        extra,
    )
}

/// What one of a case's reports appends.
fn recorded(purpose: &str, extra: Value, case: Option<&Case>) -> Result<Vec<Decision>, Stop> {
    let row = fact(DELIVERY_REPORTED, delivered(purpose, extra));
    match report(&row)? {
        Some(Report::Case { id, purpose, data }) => {
            assert_eq!(id, CASE);
            record(purpose, data, case)
        }
        Some(Report::Digest { .. }) => panic!("a digest"),
        None => Ok(vec![]),
    }
}

fn payloads(decided: Result<Vec<Decision>, Stop>) -> Vec<Value> {
    decided.unwrap().into_iter().map(|d| d.payload).collect()
}

#[test]
fn the_replays_match_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let named = |within: &Value, list: &str, key: &str, name: &str| -> Value {
        let found: Vec<_> = within[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|entry| entry[key] == json!(name))
            .collect();
        assert_eq!(found.len(), 1);
        found[0].clone()
    };
    for replay in [OPENING_REPLAY, DELIVERY_REPLAY] {
        assert!(replay.valid());
        let s = named(&contract, "runners", "projectionName", replay.projection);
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
        assert_eq!(s["eventTypes"], json!(replay.event_types));
        assert_eq!(
            replay.checkpoint,
            format!("{}:{}:v1", replay.projection, replay.source)
        );
        assert_eq!(
            replay.lease,
            format!("projection-group:customer-feedback.{}", replay.projection)
        );
        let g = named(
            &context,
            "projectionGroups",
            "projectionName",
            replay.projection,
        );
        assert_eq!(g["handlerKind"], json!("reaction"));
        assert_eq!(g["resetStrategy"], json!("replay-only"));
        assert_eq!(g["ownedTables"], json!(OWNED_TABLES));
        assert_eq!(g["sourceContextNames"], json!([replay.source]));
        assert!(g.get("projectionRevision").is_none());
        assert_eq!(replay.revision, 1);
        let r = named(
            &context,
            "eventReactions",
            "reactionName",
            replay.projection,
        );
        assert_eq!(r["sourceContextName"], json!(replay.source));
        assert_eq!(r["subscriptionVersion"], json!(replay.version));
        assert_eq!(r["eventTypes"], json!(replay.event_types));
    }
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let decider = include_str!("../../../domain/feedback-case-decider.ts");
    let runtime = include_str!("../../../api/runtime.ts");
    let attention = include_str!("../../../../attention/domain/attention.ts");
    let pins = [
        (
            include_str!("../../csat/submission-reaction.ts"),
            "",
            "",
            0x9ce5_6033_bcb3_b0fe,
        ),
        (
            include_str!("../../csat/redaction-reaction.ts"),
            "",
            "",
            0x7dd2_89e2_0bc6_1eb0,
        ),
        (
            include_str!("../../notifications/delivery-reaction.ts"),
            "",
            "",
            0x655f_c4a4_4dd2_c97a,
        ),
        (
            include_str!("../../../read-model/queries.ts"),
            "export async function getFeedbackCaseStreamId(",
            "",
            0x3c98_b839_29b1_1530,
        ),
        (
            runtime,
            "  const openFromSubmission = async",
            "    flagSubmittedResponse: async",
            0xed6a_bc47_7616_cfaf,
        ),
        (
            runtime,
            "    executeByCaseId: async",
            "    getByCaseId: async",
            0x5fe5_b610_0268_03c5,
        ),
        (
            runtime,
            "    protectFromResponseRedaction: async",
            "    commandHandler,\n",
            0x5832_b6b5_224c_de17,
        ),
        (
            runtime,
            "export function feedbackCaseStreamId(",
            "",
            0xf58b_471a_bcb7_2071,
        ),
        (
            decider,
            "export const decideFeedbackCase:",
            "    case \"TriageFeedbackCase\":",
            0x6dce_9aa7_d79c_d735,
        ),
        (
            decider,
            "    case \"RecordFeedbackCaseFollowUpDeliveryOutcome\": {",
            "    case \"RecordFeedbackCaseFollowUpOutcome\":",
            0xa9dd_59a9_dc51_029f,
        ),
        (
            decider,
            "    case \"ProtectFeedbackCaseAfterResponseRedaction\":",
            "    case \"CloseFeedbackCase\":",
            0xd525_514a_b1cd_445b,
        ),
        (
            decider,
            "function normalizeOpeningConsent(",
            "function requireOpen(",
            0xacf6_2adb_e8e9_99cd,
        ),
        (
            decider,
            "function requireFollowUpConsent(",
            "function requireFollowUpAllowedDisposition(",
            0xee58_0f61_248d_910f,
        ),
        (
            decider,
            "function workItemsEqual(",
            "function attributed<",
            0x8648_d24e_302b_ab17,
        ),
        (
            decider,
            "function requireText(",
            "function requireMember<",
            0xad52_dc34_796d_166b,
        ),
        (
            attention,
            "export const feedbackAttentionRule",
            "  triageSlaMinutes:",
            0xdd51_2f39_09a5_bc35,
        ),
        (
            attention,
            "export function classifyFeedbackAttention(",
            "export function triageDueAt(",
            0x323a_87ab_aa70_34a8,
        ),
        (
            include_str!(
                "../../../../attention/integrations/notifications/delivery-authorization.ts"
            ),
            "",
            "",
            0x5f9d_1773_ceab_29a0,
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

#[cfg(feature = "native-postgres")]
#[test]
fn a_case_is_found_with_the_incumbent_query() {
    let words = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let queries = words(include_str!("../../../read-model/queries.ts"));
    assert!(queries.contains(&format!("`{}`", postgres::CASE_STREAM)));
}

#[test]
fn a_low_score_opens_a_case_and_asks_for_attention() {
    let decided = open(submission(json!({}))).unwrap();
    assert_eq!(decided.len(), 2);
    assert_eq!(decided[0].kind, OPENED);
    assert_eq!(
        decided[0].payload,
        json!({
            "eventSchemaVersion": 1,
            "caseId": CASE,
            "sourceResponse": {
                "invitationId": "inv_1",
                "subjectAccountId": "acc_1",
                "surveyVersion": { "surveyKind": "post-purchase", "surveyVersion": "1", "questionVersion": "1" },
                "rating": 2,
                "submissionIdempotencyKey": " key ",
                "submittedAt": "2026-12-01T02:00:00+02:00",
            },
            "openReason": "low-score",
            "priority": "high",
            "consent": {
                "status": "granted",
                "version": "v1",
                "statement": "You may write to me.",
                "subjectAccountId": "acc_1",
                "purpose": "case-specific-follow-up",
                "applicability": "this-response-only",
                "grantedAt": AT,
                "withdrawnAt": null,
            },
            "actorId": "customer-feedback.case-opening-policy",
            "actedAt": AT,
        })
    );
    assert_eq!(decided[1].kind, ATTENTION_REQUESTED);
    assert_eq!(
        decided[1].payload,
        json!({
            "eventSchemaVersion": 1,
            "caseId": CASE,
            "attentionId": format!("{CASE}:opened"),
            "reason": "low-score",
            "ruleVersion": "low-score-v1",
            "rating": 2,
            "priority": "high",
            "ownerId": null,
            "dueAt": null,
            "adminHref": "/support/customer-feedback/attention",
            "actorId": "customer-feedback.case-opening-policy",
            "actedAt": AT,
        })
    );
    assert_eq!(
        case_stream("inv_1"),
        format!("customer-feedback.feedback-case-{}", sha256("inv_1"))
    );
    assert_eq!(
        sha256("abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
}

#[test]
fn the_score_decides_the_priority_and_the_attention() {
    for (rating, priority, events) in [
        (json!(1), "urgent", 2),
        (json!(1.0), "urgent", 2),
        (json!(2), "high", 2),
        (json!(2.5), "normal", 1),
        (json!(3), "normal", 1),
        (json!(0), "normal", 2),
    ] {
        let decided = payloads(open(submission(json!({ "rating": rating }))));
        assert_eq!(decided.len(), events, "{rating}");
        assert!(decided.iter().all(|d| d["priority"] == json!(priority)));
    }
    // Nothing of a high score is read.
    assert_eq!(open(json!({ "rating": 4 })), Ok(vec![]));
    for rating in [json!(null), json!("2"), json!([1])] {
        assert_eq!(
            open(submission(json!({ "rating": rating }))),
            Err(Stop::Shape)
        );
    }
    assert_eq!(
        open(without(submission(json!({})), "rating")),
        Err(Stop::Shape)
    );
}

#[test]
fn consent_is_granted_only_when_every_part_of_it_was_captured() {
    let consent = |payload: Value| payloads(open(payload))[0]["consent"].clone();
    for (extra, statement, account) in [
        (json!({ "followUpConsent": false }), true, true),
        (json!({ "followUpConsent": "" }), true, true),
        (
            json!({ "followUpConsentStatement": " \u{a0}" }),
            false,
            true,
        ),
        (json!({ "followUpConsentStatement": null }), false, true),
        (
            json!({ "followUpConsentSubjectAccountId": "" }),
            true,
            false,
        ),
        (json!({ "followUpConsentPurpose": "marketing" }), true, true),
        (json!({ "followUpConsentApplicability": null }), true, true),
    ] {
        let found = consent(submission(extra.clone()));
        assert_eq!(found["status"], json!("not-granted"), "{extra}");
        assert_eq!(found["grantedAt"], json!(null), "{extra}");
        assert_eq!(
            found["statement"] == json!("You may write to me."),
            statement,
            "{extra}"
        );
        assert_eq!(
            found["subjectAccountId"] == json!("acc_1"),
            account,
            "{extra}"
        );
    }
    // Consent without a stored time is granted, and JSON omits the time.
    let found = consent(without(submission(json!({})), "followUpConsentAt"));
    assert_eq!(found["status"], json!("granted"));
    assert!(found.get("grantedAt").is_none());
    assert_eq!(
        consent(without(
            submission(json!({})),
            "followUpConsentSubjectAccountId"
        ))["subjectAccountId"],
        json!("[unavailable]")
    );
}

#[test]
fn an_opening_takes_the_audit_account_and_omits_what_is_undefined() {
    for payload in [
        submission(json!({ "subjectAccountId": null })),
        without(submission(json!({})), "subjectAccountId"),
    ] {
        assert_eq!(
            payloads(open(payload))[0]["sourceResponse"]["subjectAccountId"],
            json!("acc_audit")
        );
    }
    let decided = payloads(open(without(submission(json!({})), "surveyVersion")));
    assert!(decided[0]["sourceResponse"].get("surveyVersion").is_none());
}

#[test]
fn what_the_opening_command_throws_on_is_poison() {
    for extra in [
        json!({ "invitationId": null }),
        json!({ "submittedAt": "" }),
        json!({ "submittedAt": null }),
        json!({ "submittedAt": " \u{a0}" }),
        json!({ "submissionIdempotencyKey": " " }),
        json!({ "submissionIdempotencyKey": 5 }),
        json!({ "followUpConsentAt": null }),
        json!({ "followUpConsentVersion": "" }),
        json!({ "followUpConsentStatement": 5 }),
        json!({ "followUpConsentSubjectAccountId": {} }),
        json!({ "subjectAccountId": "" }),
        json!({ "subjectAccountId": 7 }),
    ] {
        assert_eq!(
            open(submission(extra.clone())),
            Err(Stop::Poison),
            "{extra}"
        );
    }
    for at in [json!("1 December 2026"), json!(1_764_547_200_000_i64)] {
        assert_eq!(
            open(submission(json!({ "submittedAt": at }))),
            Err(Stop::Shape)
        );
    }
    let list = fact(SUBMITTED, json!([]));
    assert_eq!(response(&list).err(), Some(Stop::Data));
    let other = fact("customer-feedback.survey.opened", json!([]));
    assert!(response(&other).unwrap().is_none());
}

#[test]
fn an_open_case_is_kept_and_another_responses_stream_refused() {
    let held = case(vec![opened(json!({}))]);
    let row = fact(SUBMITTED, submission(json!({ "submittedAt": "" })));
    let again = response(&row).unwrap().unwrap();
    assert_eq!(again.opens(Some(&held)), Ok(false));
    let other = case(vec![opened(json!({ "invitationId": "inv_2" }))]);
    assert_eq!(again.opens(Some(&other)), Err(Stop::Poison));
}

#[test]
fn a_redacted_response_protects_its_case_once() {
    assert_eq!(redact(None, json!({ "redactedAt": "" })), Ok(vec![]));
    let mut events = vec![opened(json!({}))];
    let decided = redact(Some(&case(vec![opened(json!({}))])), json!({})).unwrap();
    assert_eq!(decided.len(), 1);
    assert_eq!(decided[0].kind, CASE_REDACTED);
    assert_eq!(
        decided[0].payload,
        json!({
            "eventSchemaVersion": 1, "caseId": CASE, "scope": "all-sensitive",
            "reason": "asked", "actorId": "usr_1", "actedAt": LATER,
        })
    );
    events.push(fact(CASE_REDACTED, decided[0].payload.clone()));
    let protected = case(events);
    // The reason of a repeated redaction is not read; its time and actor are.
    assert_eq!(
        redact(Some(&protected), json!({ "reason": "" })),
        Ok(vec![])
    );
    for extra in [
        json!({ "redactedAt": "infinity" }),
        json!({ "actorId": " " }),
    ] {
        assert_eq!(redact(Some(&protected), extra), Err(Stop::Poison));
    }
    let open = case(vec![opened(json!({}))]);
    assert_eq!(
        redact(Some(&open), json!({ "reason": 5 })),
        Err(Stop::Poison)
    );
    // A disposition alone does not protect a case, nor does a withdrawal.
    for events in [
        vec![
            opened(json!({})),
            case_event("disposition-set", json!({ "disposition": "redacted" })),
        ],
        vec![
            opened(json!({})),
            case_event("follow-up-consent-withdrawn", json!({})),
        ],
        // A case reopened after a redaction has no disposition.
        vec![
            opened(json!({})),
            fact(CASE_REDACTED, json!({})),
            case_event("reopened", json!({})),
        ],
    ] {
        assert_eq!(redact(Some(&case(events)), json!({})).unwrap().len(), 1);
    }
}

fn requested(extra: Value) -> Vec<Fact> {
    let request = with(json!({ "recipientAccountId": "acc_1" }), extra);
    vec![
        opened(json!({})),
        case_event("follow-up-requested", request),
    ]
}

#[test]
fn a_follow_up_outcome_is_recorded_on_a_requested_follow_up() {
    let held = case(requested(json!({})));
    assert_eq!(held.delivery_status, Some(json!("pending")));
    assert_eq!(
        payloads(recorded("follow-up", json!({}), Some(&held))),
        [json!({
            "eventSchemaVersion": 1, "caseId": CASE, "deliveryReference": "ref_1",
            "outcome": "sent", "channel": "email", "templateVersion": 2,
            "actorId": "notifications.delivery-reporter", "actedAt": LATER,
        })]
    );
    // What the report leaves out is the request's, or its default.
    let bare = json!({ "deliveryReference": null, "channel": null, "templateVersion": null, "outcome": "failed" });
    let decided = payloads(recorded("follow-up", bare.clone(), Some(&held)));
    assert_eq!(decided[0]["deliveryReference"], json!(null));
    assert_eq!(decided[0]["channel"], json!("web"));
    assert_eq!(decided[0]["templateVersion"], json!(1));
    let chosen = case(requested(json!({ "channel": "sms", "templateVersion": 4 })));
    let decided = payloads(recorded("follow-up", bare, Some(&chosen)));
    assert_eq!(decided[0]["channel"], json!("sms"));
    assert_eq!(decided[0]["templateVersion"], json!(4));
}

#[test]
fn a_follow_up_is_sent_only_as_its_case_still_asks() {
    let (subject, web, email) = (json!("acc_1"), json!("web"), json!("email"));
    let (first, second, version) = (json!(1), json!(2), "v1");
    let asked = Delivery {
        recipient: Some(&subject),
        channel: Some(&web),
        template: Some(&first),
        consent_version: version,
    };
    let after = |events: Vec<Fact>| {
        let mut whole = requested(json!({}));
        whole.extend(events);
        case(whole)
    };
    let held = after(vec![]);
    assert_eq!(asked.allowed(&held), Ok(true));
    let chosen = case(requested(
        json!({ "channel": "email", "templateVersion": 2 }),
    ));
    assert_eq!(asked.allowed(&chosen), Ok(false));
    let other = Delivery {
        channel: Some(&email),
        template: Some(&second),
        ..asked
    };
    assert_eq!(other.allowed(&chosen), Ok(true));
    let stranger = json!("acc_2");
    for refused in [
        Delivery {
            recipient: Some(&stranger),
            ..asked
        },
        Delivery {
            recipient: None,
            ..asked
        },
        Delivery {
            channel: Some(&email),
            ..asked
        },
        Delivery {
            template: Some(&second),
            ..asked
        },
        Delivery {
            consent_version: "v2",
            ..asked
        },
    ] {
        assert_eq!(refused.allowed(&held), Ok(false), "{refused:?}");
    }
    let disposed = |to: &str| case_event("disposition-set", json!({ "disposition": to }));
    for over in [
        disposed("duplicate"),
        disposed("spam"),
        disposed("redacted"),
        case_event("follow-up-consent-withdrawn", json!({})),
        case_event("response-redacted", json!({})),
        case_event("follow-up-sent", json!({ "deliveryReference": "ref_1" })),
        case_event("follow-up-outcome-recorded", json!({})),
    ] {
        let kind = over.kind.clone();
        assert_eq!(asked.allowed(&after(vec![over])), Ok(false), "{kind}");
    }
    assert_eq!(
        asked.allowed(&after(vec![disposed("actionable")])),
        Ok(true)
    );
    let unasked = case(vec![opened(json!({}))]);
    assert_eq!(asked.allowed(&unasked), Ok(false));
    let consent = json!({ "followUpConsent": false });
    let without = case(vec![
        opened(consent),
        case_event(
            "follow-up-requested",
            json!({ "recipientAccountId": "acc_1" }),
        ),
    ]);
    assert_eq!(asked.allowed(&without), Ok(false));
}

#[test]
fn a_follow_up_outcome_changes_a_case_only_forward() {
    let after = |outcomes: &[Value]| {
        let mut events = requested(json!({}));
        for outcome in outcomes {
            let case = case(events.iter().map(copy).collect());
            for decided in recorded("follow-up", outcome.clone(), Some(&case)).unwrap() {
                events.push(fact(decided.kind, decided.payload));
            }
        }
        (events.len() - 2, case(events))
    };
    // The same outcome again, with a number written another way, appends nothing.
    let (appended, sent) = after(&[json!({}), json!({ "templateVersion": 2.0 })]);
    assert_eq!((appended, sent.follow_up), (1, FollowUp::Sent));
    // A sent follow-up never goes back, though another sending is recorded.
    let (appended, _) = after(&[
        json!({}),
        json!({ "outcome": "failed" }),
        json!({ "deliveryReference": "ref_2" }),
    ]);
    assert_eq!(appended, 2);
    let (_, failed) = after(&[json!({ "outcome": "failed" })]);
    assert_eq!(failed.follow_up, FollowUp::Requested);
    for outcome in ["suppressed", "retry-exhausted", "no-recipient"] {
        let (appended, held) = after(&[json!({ "outcome": outcome }), json!({})]);
        assert_eq!((appended, held.follow_up), (2, FollowUp::Sent), "{outcome}");
    }
}

fn copy(event: &Fact) -> Fact {
    fact(&event.kind, event.payload.clone())
}

#[test]
fn a_follow_up_outcome_needs_a_case_a_request_and_for_a_sending_consent() {
    let refused = |case: Option<&Case>, extra: Value| {
        assert_eq!(recorded("follow-up", extra, case), Err(Stop::Poison));
    };
    refused(None, json!({}));
    refused(
        Some(&case(vec![opened(json!({}))])),
        json!({ "outcome": "failed" }),
    );
    let mut done = requested(json!({}));
    done.push(case_event("follow-up-outcome-recorded", json!({})));
    refused(Some(&case(done)), json!({ "outcome": "failed" }));
    refused(
        Some(&case(requested(json!({})))),
        json!({ "reportedAt": " " }),
    );
    // A withdrawal cancels the request; only a sending needs the consent.
    let mut withdrawn = requested(json!({}));
    withdrawn.push(case_event("follow-up-consent-withdrawn", json!({})));
    let withdrawn = case(withdrawn);
    assert_eq!(withdrawn.follow_up, FollowUp::Cancelled);
    refused(Some(&withdrawn), json!({}));
    let kept = recorded(
        "follow-up",
        json!({ "outcome": "failed" }),
        Some(&withdrawn),
    );
    assert_eq!(kept.unwrap().len(), 1);
    for (member, value) in [
        ("status", json!("not-granted")),
        ("grantedAt", json!(null)),
        ("statement", json!("")),
        ("subjectAccountId", json!(null)),
        ("purpose", json!("marketing")),
        ("applicability", json!("always")),
    ] {
        let mut events = requested(json!({}));
        events[0].payload["consent"][member] = value;
        refused(Some(&case(events)), json!({}));
    }
    let mut undated = requested(json!({}));
    let consent = undated[0].payload["consent"].as_object_mut().unwrap();
    consent.remove("grantedAt").unwrap();
    let undated = recorded("follow-up", json!({}), Some(&case(undated)));
    assert_eq!(undated.unwrap().len(), 1);
}

#[test]
fn an_attention_outcome_is_recorded_once_and_never_taken_back() {
    let mut events = vec![
        opened(json!({})),
        case_event("attention-requested", json!({ "ownerId": null })),
    ];
    let held = case(events.iter().map(copy).collect());
    assert_eq!(held.attention_status, Some(json!("no-recipient")));
    let padded = json!({ "attentionId": " att_1 ", "deliveryReference": " ref_1 " });
    let decided = recorded("attention", padded.clone(), Some(&held)).unwrap();
    assert_eq!(decided[0].kind, ATTENTION_OUTCOME);
    assert_eq!(
        decided[0].payload,
        json!({
            "eventSchemaVersion": 1, "caseId": CASE, "attentionId": " att_1 ",
            "deliveryReference": "ref_1", "outcome": "sent",
            "actorId": "notifications.delivery-reporter", "actedAt": LATER,
        })
    );
    events.push(fact(ATTENTION_OUTCOME, decided[0].payload.clone()));
    let sent = case(events);
    assert_eq!(recorded("attention", padded, Some(&sent)), Ok(vec![]));
    for (extra, appended) in [
        (json!({ "outcome": "failed" }), 0),
        (json!({ "deliveryReference": "ref_2" }), 1),
        (json!({ "deliveryReference": "" }), 1),
    ] {
        let decided = recorded("attention", extra.clone(), Some(&sent)).unwrap();
        assert_eq!(decided.len(), appended, "{extra}");
    }
    let unnamed = recorded("attention", json!({ "deliveryReference": 0 }), Some(&held));
    assert_eq!(payloads(unnamed)[0]["deliveryReference"], json!(null));
    for extra in [
        json!({ "attentionId": " " }),
        json!({ "attentionId": 5 }),
        json!({ "deliveryReference": " " }),
        json!({ "deliveryReference": 5 }),
        json!({ "reportedAt": null }),
    ] {
        assert_eq!(
            recorded("attention", extra.clone(), Some(&held)),
            Err(Stop::Poison),
            "{extra}"
        );
    }
}

#[test]
fn a_report_without_the_ids_its_purpose_needs_asks_for_nothing() {
    for (purpose, extra) in [
        ("follow-up", json!({ "caseId": null })),
        ("follow-up", json!({ "caseId": "" })),
        ("attention", json!({ "caseId": 0 })),
        ("attention", json!({ "attentionId": "" })),
        ("digest", json!({ "digestId": null })),
        ("receipt", json!({})),
    ] {
        let row = fact(DELIVERY_REPORTED, delivered(purpose, extra.clone()));
        assert_eq!(report(&row), Ok(None), "{purpose} {extra}");
    }
    let row = fact(
        DELIVERY_REPORTED,
        delivered("follow-up", json!({ "caseId": 5 })),
    );
    assert_eq!(report(&row), Err(Stop::Poison));
    assert_eq!(report(&fact(DELIVERY_REPORTED, json!(5))), Err(Stop::Data));
    assert_eq!(report(&fact("notifications.other", json!(5))), Ok(None));
}

#[test]
fn a_digest_outcome_has_a_stream_and_the_reported_time_of_its_own() {
    let digest = |extra: Value| {
        let row = fact(DELIVERY_REPORTED, delivered("digest", extra));
        match report(&row)? {
            Some(Report::Digest {
                stream,
                occurred,
                event,
            }) => Ok((stream, occurred.map(str::to_owned), event)),
            other => panic!("{other:?}"),
        }
    };
    let (stream, occurred, event) = digest(json!({ "caseId": null })).unwrap();
    assert_eq!(
        stream,
        format!(
            "customer-feedback.attention-digest-outcome-{}",
            sha256("evt_1")
        )
    );
    assert_eq!(occurred.as_deref(), Some(LATER));
    assert_eq!(event.kind, DIGEST_OUTCOME);
    assert_eq!(
        event.payload,
        json!({
            "eventSchemaVersion": 1, "digestId": "dig_1", "deliveryReference": "ref_1",
            "outcome": "sent", "reportedAt": LATER,
        })
    );
    let (_, occurred, event) = digest(json!({ "reportedAt": null })).unwrap();
    assert_eq!(
        (occurred, &event.payload["reportedAt"]),
        (None, &json!(null))
    );
    for at in [
        json!(""),
        json!("never"),
        json!("2 December 2026"),
        json!(5),
    ] {
        assert_eq!(digest(json!({ "reportedAt": at })), Err(Stop::Shape));
    }
}

#[test]
fn a_case_is_folded_as_the_incumbent_folds_it() {
    assert_eq!(fold(&[]), Ok(None));
    let followed = |events: Vec<Fact>| {
        let mut all = requested(json!({}));
        all.extend(events);
        case(all).follow_up
    };
    for disposition in ["duplicate", "spam", "redacted"] {
        let event = case_event("disposition-set", json!({ "disposition": disposition }));
        assert_eq!(followed(vec![event]), FollowUp::Cancelled);
    }
    let kept = case_event("disposition-set", json!({ "disposition": "no-action" }));
    assert_eq!(followed(vec![kept]), FollowUp::Requested);
    let reopened = vec![
        fact(CASE_REDACTED, json!({})),
        case_event("reopened", json!({})),
    ];
    assert_eq!(followed(reopened), FollowUp::NotRequested);
    // A redaction keeps a delivery that was sent and suppresses any other.
    for (sent, status) in [(true, "sent"), (false, "suppressed")] {
        let mut events = requested(json!({ "recipientAccountId": null }));
        if sent {
            events.push(case_event(
                "follow-up-sent",
                json!({ "deliveryReference": "r" }),
            ));
        }
        events.push(fact(CASE_REDACTED, json!({})));
        assert_eq!(case(events).delivery_status, Some(json!(status)));
    }
    let mut events = requested(json!({ "channel": "sms" }));
    events.push(case_event(
        "follow-up-sent",
        json!({ "templateVersion": 3 }),
    ));
    let sent = case(events);
    assert_eq!(
        (sent.delivery_reference, sent.channel, sent.template),
        (None, Some(json!("sms")), Some(json!(3)))
    );
    for quiet in [
        "triaged",
        "assigned",
        "unassigned",
        "priority-set",
        "due-date-set",
        "closed",
    ] {
        let before = case(vec![opened(json!({}))]);
        let after = case(vec![opened(json!({})), case_event(quiet, json!({}))]);
        assert_eq!(before, after, "{quiet}");
    }
}

#[test]
fn a_stream_the_incumbent_cannot_fold_is_poison_and_one_no_command_writes_a_stall() {
    let stop = |events: Vec<Fact>| fold(&events).unwrap_err();
    let unknown = |kind: &str| fact(kind, json!({}));
    assert_eq!(stop(vec![case_event("triaged", json!({}))]), Stop::Poison);
    for kind in [
        "customer-feedback.case.other",
        "customer-feedback.survey.sent",
    ] {
        assert_eq!(stop(vec![opened(json!({})), unknown(kind)]), Stop::Poison);
    }
    // A payload that is not an object fails the read of the whole stream.
    assert_eq!(
        stop(vec![
            fact(OPENED, json!({})),
            unknown("x"),
            fact("x", json!([]))
        ]),
        Stop::Poison
    );
    for member in ["caseId", "sourceResponse", "consent"] {
        let mut event = opened(json!({}));
        event.payload[member] = json!(5);
        assert_eq!(stop(vec![event]), Stop::Shape, "{member}");
    }
    for name in ["work-item-linked", "work-item-unlinked"] {
        let item = |payload| vec![opened(json!({})), case_event(name, payload)];
        assert_eq!(stop(item(json!({}))), Stop::Shape);
        assert!(fold(&item(json!({ "workItem": {} }))).is_ok());
    }
}

#[test]
fn two_lists_or_objects_are_not_compared() {
    let one = json!(1);
    let whole = json!(1.0);
    let list = json!([1]);
    assert_eq!(same(Some(&one), Some(&whole)), Ok(true));
    assert_eq!(same(Some(&one), Some(&json!("1"))), Ok(false));
    assert_eq!(same(None, Some(&Value::Null)), Ok(false));
    assert_eq!(same(None, None), Ok(true));
    assert_eq!(same(Some(&list), Some(&one)), Ok(false));
    assert_eq!(same(Some(&list), Some(&json!({}))), Err(Stop::Shape));
}
