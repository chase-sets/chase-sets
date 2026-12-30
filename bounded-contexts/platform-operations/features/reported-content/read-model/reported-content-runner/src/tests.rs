use super::*;
use crate::facts::{action_status, strict_ulid};
use crate::policy::{
    self, Due, REPEAT_OWNER_PRIOR_DISPOSITIONS, REPEAT_OWNER_WINDOW_DAYS, Severity, business_day,
    due_times, reason_severity,
};
use crate::response::{self, Response, Row, derive};
use crate::time::{self, Parsed};

const AT: &str = "2026-12-01T00:00:00.000Z";
const SENT: &str = "2026-11-16T15:00:00.000Z";
const RPT: &str = "rpt_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const RCA: &str = "rca_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const LEA: &str = "lea_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ACC: &str = "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const REPORTER: &str = "acc_01ARZ3NDEKTSV4RRFFQ69G5FAW";

fn plan_of(kind: &str, payload: Value) -> Result<Option<Vec<Step>>, Stop> {
    plan(&Fact {
        id: "evt_1".into(),
        stream: "marketplace.listing-lst_marketplace.listing-1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: SENT.into(),
        trace_id: None,
    })
}

fn run(sql: &'static str, values: &[Option<&str>]) -> Step {
    Step::Run(Statement {
        sql,
        values: values.iter().map(|v| v.map(str::to_owned)).collect(),
    })
}

fn refresh(target_type: &str, target_id: &str) -> Step {
    Step::Refresh {
        target_type: target_type.into(),
        target_id: target_id.into(),
    }
}

/// The payload with one member replaced, or removed.
fn with(mut payload: Value, key: &str, value: Option<Value>) -> Value {
    let members = payload.as_object_mut().unwrap();
    match value {
        Some(value) => members.insert(key.into(), value),
        None => members.remove(key),
    };
    payload
}

fn profile_report() -> Value {
    json!({
        "version": 1,
        "reportId": RPT,
        "targetType": "account-profile",
        "targetId": ACC,
        "reporterAccountId": REPORTER,
        "reason": "other",
        "details": "It \"copies\" us",
        "submittedAt": SENT,
    })
}

fn listing_report() -> Value {
    json!({
        "reportId": "legacy 1",
        "targetType": "listing",
        "targetId": "lst_1",
        "targetOwnerAccountId": "acc_1",
        "reporterKind": "visitor",
        "reporterKey": "visitor:1",
        "reporterAccountId": null,
        "reporterUserId": null,
        "reason": "stolen-photos",
        "details": null,
        "sourceRoutePath": "/items/1",
        "submittedAt": SENT,
    })
}

fn enforcement(source: &str, source_action: &str) -> Value {
    json!({
        "version": 1,
        "listingEnforcementActionId": LEA,
        "accountId": "acc_1",
        "source": source,
        "sourceActionId": source_action,
        "occurredAt": SENT,
    })
}

fn auto_unlisted_payload() -> Value {
    json!({
        "reportId": RPT,
        "reportCount": 3,
        "threshold": 3,
        "autoUnlistedAt": SENT,
        "listingEnforcement": enforcement("automatic-report-threshold", RPT),
    })
}

fn action_payload(target_type: &str, target_id: &str, action: &str, note: Value) -> Value {
    json!({
        "actionId": RCA,
        "targetType": target_type,
        "targetId": target_id,
        "action": action,
        "note": note,
        "operatorUserId": "usr_1",
        "recordedAt": SENT,
    })
}

fn acknowledgement() -> Value {
    json!({
        "targetType": "listing",
        "targetId": "lst_1",
        "startedAt": SENT,
        "acknowledgedAt": "2026-11-16T16:00:00.000Z",
        "operatorUserId": "usr_1",
    })
}

/// The `jsonb` binds render their members sorted, where the incumbent keeps
/// its own order: `jsonb` stores neither.
#[test]
fn a_report_upserts_its_target_and_refreshes_it() {
    assert_eq!(
        plan_of(PROFILE_REPORTED, profile_report()),
        Ok(Some(vec![
            run(
                REPORT_SQL,
                &[
                    Some("account-profile"),
                    Some(ACC),
                    Some(ACC),
                    Some(&json!([{ "reason": "other", "count": 1 }]).to_string()),
                    Some(
                        &json!([{
                            "reportId": RPT,
                            "reporterKind": "account",
                            "reporterKey": format!("account:{REPORTER}"),
                            "reporterAccountId": REPORTER,
                            "reason": "other",
                            "details": "It \"copies\" us",
                            "submittedAt": SENT,
                        }])
                        .to_string(),
                    ),
                    Some(SENT),
                    Some(AT),
                ],
            ),
            refresh("account-profile", ACC),
        ]))
    );
    let marketplace = |target: &str, owner: Option<&str>| {
        Ok(Some(vec![
            run(
                REPORT_SQL,
                &[
                    Some(target),
                    Some("lst_1"),
                    owner,
                    Some(&json!([{ "reason": "stolen-photos", "count": 1 }]).to_string()),
                    Some(
                        &json!([{
                            "reportId": "legacy 1",
                            "reporterKind": "visitor",
                            "reporterKey": "visitor:1",
                            "reporterAccountId": null,
                            "reason": "stolen-photos",
                            "details": null,
                            "submittedAt": SENT,
                        }])
                        .to_string(),
                    ),
                    Some(SENT),
                    Some(AT),
                ],
            ),
            refresh(target, "lst_1"),
        ]))
    };
    assert_eq!(
        plan_of(REPORT_SUBMITTED, listing_report()),
        marketplace("listing", Some("acc_1"))
    );
    let review = with(listing_report(), "targetType", Some(json!("review")));
    assert_eq!(
        plan_of(
            REPORT_SUBMITTED,
            with(review, "targetOwnerAccountId", Some(Value::Null))
        ),
        marketplace("review", None)
    );
}

/// The listing is the stream's id with the prefix's first match removed.
#[test]
fn an_unlisting_updates_the_streams_listing_without_a_refresh() {
    let listing = Some("lst_marketplace.listing-1");
    let payload = json!({ "listingEnforcement": enforcement("operator-unlist", RCA) });
    assert_eq!(
        plan_of(OPERATOR_UNLISTED, payload),
        Ok(Some(vec![run(
            OPERATOR_UNLISTED_SQL,
            &[listing, Some(SENT)]
        )]))
    );
    assert_eq!(
        plan_of(AUTO_UNLISTED, auto_unlisted_payload()),
        Ok(Some(vec![run(
            AUTO_UNLISTED_SQL,
            &[listing, Some(SENT), Some(RPT), Some("3"), Some(AT)]
        )]))
    );
    // A historical one is bound as it is, whatever else it carries.
    let legacy = |payload: Value| plan_of(AUTO_UNLISTED, payload);
    let bound = |at: Option<&str>, report: Option<&str>, threshold: Option<&str>| {
        Ok(Some(vec![run(
            AUTO_UNLISTED_SQL,
            &[listing, at, report, threshold, Some(AT)],
        )]))
    };
    assert_eq!(
        legacy(json!({ "autoUnlistedAt": SENT, "reportId": "r", "threshold": 3.0, "x": [] })),
        bound(Some(SENT), Some("r"), Some("3"))
    );
    assert_eq!(
        legacy(json!({ "autoUnlistedAt": null, "threshold": true })),
        bound(None, None, Some("true"))
    );
    for name in ["autoUnlistedAt", "reportId", "threshold"] {
        for value in [json!([3]), json!({})] {
            assert_eq!(
                legacy(with(json!({}), name, Some(value))),
                Err(Stop::Coercion(name))
            );
        }
    }
}

#[test]
fn an_acknowledgement_is_appended_and_refreshes_its_target() {
    let expected = |operator: Value| {
        Ok(Some(vec![
            run(
                ACKNOWLEDGED_SQL,
                &[
                    Some("listing"),
                    Some("lst_1"),
                    Some("2026-11-16T16:00:00.000Z"),
                    Some(
                        &json!([{
                            "startedAt": SENT,
                            "acknowledgedAt": "2026-11-16T16:00:00.000Z",
                            "operatorUserId": operator,
                        }])
                        .to_string(),
                    ),
                ],
            ),
            refresh("listing", "lst_1"),
        ]))
    };
    assert_eq!(
        plan_of(ACKNOWLEDGED, acknowledgement()),
        expected(json!("usr_1"))
    );
    // The record is open and its operator only a string or null.
    assert_eq!(
        plan_of(
            ACKNOWLEDGED,
            with(
                with(acknowledgement(), "extra", Some(json!({}))),
                "operatorUserId",
                Some(json!(""))
            )
        ),
        expected(json!(""))
    );
}

/// A target's type, an identifier of it, and its actions with their statuses.
type Actions = (
    &'static str,
    &'static str,
    &'static [(&'static str, &'static str)],
);
const MATRIX: [Actions; 3] = [
    (
        "listing",
        "lst_1",
        &[
            ("dismiss", "dismissed"),
            ("contact-seller", "seller-contact-requested"),
            ("unlist", "manually-unlisted"),
            ("escalate-account-suspension", "suspension-escalated"),
        ],
    ),
    (
        "review",
        "rev 1",
        &[
            ("dismiss", "dismissed"),
            ("contact-seller", "seller-contact-requested"),
            ("withdraw-review", "review-withdrawn"),
            ("redact-review-feedback", "review-feedback-redacted"),
            ("withdraw-review-reply", "review-reply-withdrawn"),
            ("escalate-account-suspension", "suspension-escalated"),
        ],
    ),
    (
        "account-profile",
        ACC,
        &[
            ("dismiss", "dismissed"),
            ("contact-account", "account-contact-requested"),
            (
                "redact-profile-display-name",
                "profile-display-name-redacted",
            ),
            ("escalate-account-suspension", "suspension-escalated"),
        ],
    ),
];

#[test]
fn an_action_sets_its_status_records_its_history_and_refreshes() {
    for (target, id, actions) in MATRIX {
        for (action, status) in actions {
            assert_eq!(
                plan_of(
                    ACTION_RECORDED,
                    action_payload(target, id, action, json!("why"))
                ),
                Ok(Some(vec![
                    run(
                        ACTION_SQL,
                        &[
                            Some(target),
                            Some(id),
                            Some(status),
                            Some(action),
                            Some(SENT),
                            Some("why"),
                            Some("usr_1"),
                        ],
                    ),
                    run(
                        ACTION_HISTORY_SQL,
                        &[
                            Some(target),
                            Some(id),
                            Some(
                                &json!([{
                                    "actionId": RCA,
                                    "action": action,
                                    "recordedAt": SENT,
                                }])
                                .to_string(),
                            ),
                        ],
                    ),
                    refresh(target, id),
                ])),
                "{target} {action}"
            );
        }
        // Another target's action is refused, as is one no target has.
        for (action, _) in MATRIX.iter().flat_map(|(.., actions)| *actions) {
            let own = actions.iter().any(|(name, _)| name == action);
            assert_eq!(action_status(target, action).is_some(), own);
            let planned = plan_of(
                ACTION_RECORDED,
                action_payload(target, id, action, json!("why")),
            );
            assert_eq!(planned == Err(Stop::Poison), !own, "{target} {action}");
        }
    }
    assert_eq!(action_status("listing", "toString"), None);
}

#[test]
fn some_actions_must_state_a_reason() {
    for (target, id, actions) in MATRIX {
        for (action, _) in actions {
            let noted = matches!(
                *action,
                "withdraw-review"
                    | "redact-review-feedback"
                    | "withdraw-review-reply"
                    | "redact-profile-display-name"
            );
            for note in [json!(null), json!(""), json!(" \u{feff}\n")] {
                let planned = plan_of(ACTION_RECORDED, action_payload(target, id, action, note));
                assert_eq!(planned == Err(Stop::Poison), noted, "{target} {action}");
                assert!(noted || planned.is_ok());
            }
        }
    }
}

type Case = (&'static str, Option<Value>);

/// Each member replaced or removed quarantines, and so does an extra one.
fn refuses(kind: &str, payload: &Value, cases: Vec<Case>) {
    assert!(matches!(plan_of(kind, payload.clone()), Ok(Some(_))));
    let removed = payload
        .as_object()
        .unwrap()
        .keys()
        .map(|key| with(payload.clone(), key, None));
    let extra = with(payload.clone(), "extra", Some(json!(null)));
    let replaced = cases
        .into_iter()
        .map(|(key, value)| with(payload.clone(), key, value));
    for refused in removed.chain([extra]).chain(replaced) {
        assert_eq!(
            plan_of(kind, refused.clone()),
            Err(Stop::Poison),
            "{kind} {refused}"
        );
    }
}

fn each(key: &'static str, values: Vec<Value>) -> impl Iterator<Item = Case> {
    values.into_iter().map(move |value| (key, Some(value)))
}

#[test]
fn a_record_its_reader_refuses_quarantines_the_stream() {
    let text = || vec![json!(null), json!(1), json!(""), json!([])];
    let times = || {
        vec![
            json!(null),
            json!(1),
            json!("2026-11-16"),
            json!("2026-02-30T00:00:00Z"),
        ]
    };
    let mut cases: Vec<Case> = each("version", vec![json!(2), json!("1"), json!(null)]).collect();
    for key in ["reportId", "targetId", "reporterAccountId"] {
        cases.extend(each(key, text()));
        cases.extend(each(key, vec![json!("acc_"), json!(RCA)]));
    }
    cases.extend(each("reportId", vec![json!("acc_1")]));
    cases.extend(each(
        "targetId",
        vec![json!("acc_a.b"), json!(format!("acc_{}", "a".repeat(129)))],
    ));
    cases.extend(each("targetType", vec![json!("listing"), json!(null)]));
    cases.extend(each("reporterAccountId", vec![json!(ACC)]));
    cases.extend(each("reason", vec![json!("stolen-photos"), json!(null)]));
    let long = "\u{1f600}".repeat(501);
    cases.extend(each(
        "details",
        vec![
            json!(""),
            json!(" x"),
            json!("x\u{feff}"),
            json!(long),
            json!(1),
        ],
    ));
    cases.extend(each("submittedAt", times()));
    refuses(PROFILE_REPORTED, &profile_report(), cases);
    // An account may have a name of up to 128 characters in place of a ULID.
    let longest = format!("acc_{}", "a".repeat(128));
    for (key, id) in [
        ("targetId", "acc_system"),
        ("targetId", &longest),
        ("reporterAccountId", "acc_Seed-1"),
    ] {
        let named = with(profile_report(), key, Some(json!(id)));
        assert!(plan_of(PROFILE_REPORTED, named).is_ok(), "{id}");
    }
    // A thousand UTF-16 units is the longest.
    let longest = with(
        profile_report(),
        "details",
        Some(json!("\u{1f600}".repeat(500))),
    );
    assert!(plan_of(PROFILE_REPORTED, longest).is_ok());

    let mut cases: Vec<Case> = Vec::new();
    for key in ["reportId", "targetId", "reporterKey", "reason"] {
        cases.extend(each(key, text()));
    }
    cases.extend(each("sourceRoutePath", text()));
    cases.extend(each("targetType", vec![json!("account-profile")]));
    cases.extend(each("reporterKind", vec![json!("operator"), json!(null)]));
    for key in [
        "targetOwnerAccountId",
        "reporterAccountId",
        "reporterUserId",
        "details",
    ] {
        cases.extend(each(key, vec![json!(""), json!(0), json!({})]));
    }
    cases.extend(each("submittedAt", times()));
    cases.extend(each("recovery", vec![json!(null), json!([]), json!("x")]));
    refuses(REPORT_SUBMITTED, &listing_report(), cases);
    // A report sent as an attempt carries Marketplace's recovery record, and is the same report.
    let sent = with(
        listing_report(),
        "recovery",
        Some(json!({ "mutationKind": "listing.report" })),
    );
    assert_eq!(
        plan_of(REPORT_SUBMITTED, sent.clone()),
        plan_of(REPORT_SUBMITTED, listing_report())
    );
    assert_eq!(
        plan_of(REPORT_SUBMITTED, with(sent, "x", Some(json!(1)))),
        Err(Stop::Poison)
    );

    let mut cases: Vec<Case> = Vec::new();
    cases.extend(each("actionId", vec![json!(RPT), json!("rca_1")]));
    cases.extend(each("targetType", vec![json!("seller"), json!(null)]));
    cases.extend(each("targetId", text()));
    cases.extend(each("targetId", vec![json!("lst_1 ")]));
    cases.extend(each("action", vec![json!("contact-account"), json!(null)]));
    cases.extend(each("note", vec![json!(1), json!({})]));
    cases.extend(each("operatorUserId", vec![json!(""), json!(" u")]));
    cases.extend(each("recordedAt", times()));
    let dismissed = action_payload("listing", "lst_1", "dismiss", json!(null));
    refuses(ACTION_RECORDED, &dismissed, cases);
    // A profile's target is its account.
    for id in ["acc_", RPT] {
        assert_eq!(
            plan_of(
                ACTION_RECORDED,
                action_payload("account-profile", id, "dismiss", json!(null))
            ),
            Err(Stop::Poison)
        );
    }
}

#[test]
fn an_enforcement_record_must_match_its_fact() {
    let mut cases: Vec<Case> = Vec::new();
    cases.extend(each("version", vec![json!(2)]));
    cases.extend(each("listingEnforcementActionId", vec![json!(RCA)]));
    cases.extend(each("accountId", vec![json!(""), json!(" a"), json!(1)]));
    cases.extend(each("source", vec![json!("operator"), json!(null)]));
    cases.extend(each("sourceActionId", vec![json!(LEA), json!(null)]));
    cases.extend(each("occurredAt", vec![json!("2026-11-16T15:00Z")]));
    for (kind, record) in [
        (OPERATOR_UNLISTED, enforcement("operator-unlist", RCA)),
        (
            AUTO_UNLISTED,
            enforcement("automatic-report-threshold", RPT),
        ),
    ] {
        let payload = |record: Value| {
            if kind == OPERATOR_UNLISTED {
                json!({ "listingEnforcement": record })
            } else {
                with(auto_unlisted_payload(), "listingEnforcement", Some(record))
            }
        };
        assert!(plan_of(kind, payload(record.clone())).is_ok());
        let other = if kind == OPERATOR_UNLISTED {
            enforcement("automatic-report-threshold", RPT)
        } else {
            enforcement("operator-unlist", RCA)
        };
        let removed = record
            .as_object()
            .unwrap()
            .keys()
            .map(|key| with(record.clone(), key, None));
        let replaced = cases
            .iter()
            .map(|(key, value)| with(record.clone(), key, value.clone()));
        for refused in removed
            .chain(replaced)
            .chain([other, json!(null), json!([])])
        {
            assert_eq!(
                plan_of(kind, payload(refused.clone())),
                Err(Stop::Poison),
                "{kind} {refused}"
            );
        }
    }
    let extra = with(
        json!({ "listingEnforcement": enforcement("operator-unlist", RCA) }),
        "x",
        Some(json!(1)),
    );
    assert_eq!(plan_of(OPERATOR_UNLISTED, extra), Err(Stop::Poison));
    assert_eq!(plan_of(OPERATOR_UNLISTED, json!({})), Err(Stop::Poison));

    let auto = |key: &str, value: Value| {
        plan_of(
            AUTO_UNLISTED,
            with(auto_unlisted_payload(), key, Some(value)),
        )
    };
    for (key, values) in [
        ("reportId", vec![json!("rpt_01ARZ3NDEKTSV4RRFFQ69G5FAW")]),
        (
            "reportCount",
            vec![
                json!(2),
                json!(3.5),
                json!("3"),
                json!(9_007_199_254_740_992_u64),
            ],
        ),
        ("threshold", vec![json!(0), json!(4), json!(null)]),
        // The same instant in other text is not equal.
        ("autoUnlistedAt", vec![json!("2026-11-16T15:00:00Z")]),
        ("x", vec![json!(1)]),
    ] {
        for value in values {
            assert_eq!(auto(key, value.clone()), Err(Stop::Poison), "{key} {value}");
        }
    }
    assert!(auto("reportCount", json!(9_007_199_254_740_991_u64)).is_ok());
}
#[test]
fn an_acknowledgement_reads_any_time_v8_does_or_stalls() {
    let ack = |key: &str, value: Option<Value>| {
        plan_of(ACKNOWLEDGED, with(acknowledgement(), key, value))
    };
    for key in [
        "targetType",
        "targetId",
        "startedAt",
        "acknowledgedAt",
        "operatorUserId",
    ] {
        assert_eq!(ack(key, None), Err(Stop::Poison), "{key}");
        assert_eq!(ack(key, Some(json!(1))), Err(Stop::Poison), "{key}");
    }
    for (key, value) in [
        ("targetType", "seller"),
        ("targetId", " \u{feff}"),
        ("startedAt", ""),
        ("acknowledgedAt", " "),
    ] {
        assert_eq!(ack(key, Some(json!(value))), Err(Stop::Poison), "{key}");
    }
    for key in ["startedAt", "acknowledgedAt"] {
        for legacy in ["Mon, 16 Nov 2026 15:00:00 GMT", "2026-11-16", "soon"] {
            assert_eq!(ack(key, Some(json!(legacy))), Err(Stop::Time), "{legacy}");
        }
        assert!(ack(key, Some(json!("2026-11-16T15:00:00+05:30"))).is_ok());
    }
    // Another member's refusal decides over a time that is not read.
    let unread = with(acknowledgement(), "startedAt", Some(json!("soon")));
    for (key, value) in [
        ("operatorUserId", json!(1)),
        ("acknowledgedAt", json!("")),
        ("targetId", json!("")),
    ] {
        assert_eq!(
            plan_of(ACKNOWLEDGED, with(unread.clone(), key, Some(value))),
            Err(Stop::Poison)
        );
    }
}

#[test]
fn the_checked_instants_are_the_readers() {
    let submitted = |at: &str| {
        plan_of(
            PROFILE_REPORTED,
            with(profile_report(), "submittedAt", Some(json!(at))),
        )
    };
    for at in [
        "2026-11-16T15:00:00Z",
        "2026-11-16T15:00:00.1Z",
        "2026-11-16T15:00:00.123+23:59",
        "2024-02-29T23:59:59-00:00",
        "1000-01-01T00:00:00Z",
    ] {
        assert!(matches!(submitted(at), Ok(Some(_))), "{at}");
    }
    for at in [
        "",
        " 2026-11-16T15:00:00Z",
        "2026-11-16T15:00:00Z\n",
        "2026-11-16T15:00:00",
        "2026-11-16T15:00Z",
        "2026-11-16 15:00:00Z",
        "2026-11-16t15:00:00Z",
        "2026-11-16T15:00:00z",
        "2026-11-16T15:00:00.Z",
        "2026-11-16T15:00:00.1234Z",
        "2026-11-16T15:00:00+0530",
        "2026-11-16T15:00:00+05",
        "2026-11-16T15:00:00+24:00",
        "2026-11-16T15:00:00+05:60",
        "2026-11-16T15:00:00+05:300",
        "2026-11-16T24:00:00Z",
        "2026-11-16T15:60:00Z",
        "2026-11-16T15:00:60Z",
        "2025-02-29T00:00:00Z",
        "2026-13-01T00:00:00Z",
        "2026-00-10T00:00:00Z",
        "2026-11-00T00:00:00Z",
        "+002026-11-16T15:00:00Z",
        "0999-02-30T00:00:00Z",
        "2026-11-1\u{0666}T15:00:00Z",
    ] {
        assert_eq!(submitted(at), Err(Stop::Poison), "{at}");
    }
    for at in ["0999-12-31T00:00:00Z", "0026-11-16T15:00:00Z"] {
        assert_eq!(submitted(at), Err(Stop::Time), "{at}");
    }
}

#[test]
fn a_typed_id_is_a_canonical_ulid() {
    assert!(strict_ulid(RPT, "rpt"));
    assert!(strict_ulid("rpt_7ZZZZZZZZZZZZZZZZZZZZZZZZZ", "rpt"));
    for refused in [
        "rpt_8ZZZZZZZZZZZZZZZZZZZZZZZZZ",
        "rpt_01ARZ3NDEKTSV4RRFFQ69G5FA",
        "rpt_01ARZ3NDEKTSV4RRFFQ69G5FAVV",
        "rpt_01arz3ndektsv4rrffq69g5fav",
        "rpt_01ARZ3NDEKTSV4RRFFQ69G5FAI",
        "rpt_01ARZ3NDEKTSV4RRFFQ69G5FAL",
        "rpt_01ARZ3NDEKTSV4RRFFQ69G5FAO",
        "rpt_01ARZ3NDEKTSV4RRFFQ69G5FAU",
        "rpt01ARZ3NDEKTSV4RRFFQ69G5FAV",
        "rpt_",
        "",
    ] {
        assert!(!strict_ulid(refused, "rpt"), "{refused}");
    }
}

#[test]
fn other_types_are_unread_and_a_payload_that_is_no_object_stalls() {
    assert_eq!(
        plan_of("marketplace.listing.created", json!(null)),
        Ok(None)
    );
    for kind in PROFILES_EVENT_TYPES
        .iter()
        .chain(&MARKETPLACE_EVENT_TYPES)
        .chain(&OPERATORS_EVENT_TYPES)
    {
        for payload in [json!(null), json!([]), json!("x"), json!(1)] {
            assert_eq!(plan_of(kind, payload), Err(Stop::Data), "{kind}");
        }
    }
}

fn ms(text: &str) -> i64 {
    match time::parse(text) {
        Parsed::Ms(ms) => ms,
        other => panic!("{text}: {other:?}"),
    }
}

fn due(start: &str, severity: Severity) -> Option<[String; 2]> {
    match due_times(Some(ms(start)), severity).unwrap() {
        Due::By {
            acknowledge,
            disposition,
        } => Some([acknowledge, disposition].map(|at| time::iso(at).unwrap())),
        Due::Incomplete => None,
    }
}

/// Each start's deadlines from `reportedContentDueTimes` under Node 24, for
/// critical, high and standard in turn.
#[test]
fn the_deadlines_are_the_incumbents() {
    type Expected = [Option<[&'static str; 2]>; 3];
    let cases: [(&str, Expected); 12] = [
        // Across the weekend the clocks go forward, and back.
        (
            "2026-03-06T22:00:00.000Z",
            [
                Some(["2026-03-06T23:00:00.000Z", "2026-03-09T17:00:00.000Z"]),
                Some(["2026-03-09T17:00:00.000Z", "2026-03-07T22:00:00.000Z"]),
                Some(["2026-03-09T21:00:00.000Z", "2026-03-11T21:00:00.000Z"]),
            ],
        ),
        (
            "2026-10-30T21:00:00.000Z",
            [
                Some(["2026-10-30T22:00:00.000Z", "2026-11-02T18:00:00.000Z"]),
                Some(["2026-11-02T18:00:00.000Z", "2026-10-31T21:00:00.000Z"]),
                Some(["2026-11-02T22:00:00.000Z", "2026-11-04T22:00:00.000Z"]),
            ],
        ),
        // A millisecond around opening and closing.
        (
            "2026-11-16T14:59:59.999Z",
            [
                Some(["2026-11-16T16:00:00.000Z", "2026-11-16T19:00:00.000Z"]),
                Some(["2026-11-16T19:00:00.000Z", "2026-11-17T14:59:59.999Z"]),
                Some(["2026-11-16T23:00:00.000Z", "2026-11-18T23:00:00.000Z"]),
            ],
        ),
        (
            "2026-11-16T15:00:00.001Z",
            [
                Some(["2026-11-16T16:00:00.001Z", "2026-11-16T19:00:00.001Z"]),
                Some(["2026-11-16T19:00:00.001Z", "2026-11-17T15:00:00.001Z"]),
                Some(["2026-11-17T15:00:00.001Z", "2026-11-19T15:00:00.001Z"]),
            ],
        ),
        (
            "2026-11-16T23:00:00.000Z",
            [
                Some(["2026-11-17T16:00:00.000Z", "2026-11-17T19:00:00.000Z"]),
                Some(["2026-11-17T19:00:00.000Z", "2026-11-17T23:00:00.000Z"]),
                Some(["2026-11-17T23:00:00.000Z", "2026-11-19T23:00:00.000Z"]),
            ],
        ),
        // Thanksgiving, and a New Year's Day kept on the Friday before.
        (
            "2026-11-26T15:00:00.000Z",
            [
                Some(["2026-11-27T16:00:00.000Z", "2026-11-27T19:00:00.000Z"]),
                Some(["2026-11-27T19:00:00.000Z", "2026-11-27T15:00:00.000Z"]),
                Some(["2026-11-27T23:00:00.000Z", "2026-12-01T23:00:00.000Z"]),
            ],
        ),
        (
            "2027-12-31T15:00:00.000Z",
            [
                Some(["2028-01-03T16:00:00.000Z", "2028-01-03T19:00:00.000Z"]),
                Some(["2028-01-03T19:00:00.000Z", "2028-01-01T15:00:00.000Z"]),
                Some(["2028-01-03T23:00:00.000Z", "2028-01-05T23:00:00.000Z"]),
            ],
        ),
        // The next day's 01:30 comes twice: the first is taken.
        (
            "2026-10-31T06:30:00.250Z",
            [
                Some(["2026-11-02T16:00:00.000Z", "2026-11-02T19:00:00.000Z"]),
                Some(["2026-11-02T19:00:00.000Z", "2026-11-01T06:30:00.250Z"]),
                Some(["2026-11-02T23:00:00.000Z", "2026-11-04T23:00:00.000Z"]),
            ],
        ),
        // Its 02:30 never comes, so the policy cannot place it.
        (
            "2026-03-07T08:30:00.000Z",
            [
                Some(["2026-03-09T15:00:00.000Z", "2026-03-09T18:00:00.000Z"]),
                None,
                Some(["2026-03-09T22:00:00.000Z", "2026-03-11T22:00:00.000Z"]),
            ],
        ),
        (
            "2026-03-08T07:59:59.999Z",
            [
                Some(["2026-03-09T15:00:00.000Z", "2026-03-09T18:00:00.000Z"]),
                Some(["2026-03-09T18:00:00.000Z", "2026-03-09T06:59:59.999Z"]),
                Some(["2026-03-09T22:00:00.000Z", "2026-03-11T22:00:00.000Z"]),
            ],
        ),
        // The first and the last start this port reads.
        (
            "2007-01-01T00:00:00.000Z",
            [
                Some(["2007-01-02T16:00:00.000Z", "2007-01-02T19:00:00.000Z"]),
                Some(["2007-01-02T19:00:00.000Z", "2007-01-02T00:00:00.000Z"]),
                Some(["2007-01-02T23:00:00.000Z", "2007-01-04T23:00:00.000Z"]),
            ],
        ),
        (
            "9998-12-31T23:59:59.999Z",
            [
                Some(["9999-01-04T16:00:00.000Z", "9999-01-04T19:00:00.000Z"]),
                Some(["9999-01-04T19:00:00.000Z", "9999-01-01T23:59:59.999Z"]),
                Some(["9999-01-04T23:00:00.000Z", "9999-01-06T23:00:00.000Z"]),
            ],
        ),
    ];
    for (start, expected) in cases {
        let severities = [Severity::Critical, Severity::High, Severity::Standard];
        for (severity, expected) in severities.into_iter().zip(expected) {
            assert_eq!(
                due(start, severity),
                expected.map(|by| by.map(str::to_owned)),
                "{start} {severity:?}"
            );
        }
    }
}

#[test]
fn a_start_outside_the_policy_is_incomplete_or_unread() {
    for severity in [Severity::Critical, Severity::High, Severity::Standard] {
        for absent in [None, Some(-1), Some(ms("1969-12-31T23:59:59.999Z"))] {
            assert_eq!(due_times(absent, severity), Ok(Due::Incomplete));
        }
        for start in [
            "1970-01-01T00:00:00.000Z",
            "2006-12-31T23:59:59.999Z",
            "9999-01-01T00:00:00.000Z",
        ] {
            assert_eq!(
                due_times(Some(ms(start)), severity),
                Err(policy::Unread),
                "{start}"
            );
        }
    }
}
#[test]
fn the_severity_is_the_most_severe_reason_or_the_repeat_owners() {
    let policy = include_str!("../../response-policy.ts");
    let table = policy
        .split("export const REPORTED_CONTENT_REASON_POLICY")
        .nth(1)
        .and_then(|rest| rest.split("\n};").next())
        .unwrap();
    let mut named = 0;
    for line in table.lines().filter(|line| line.contains(": { category:")) {
        let (reason, entry) = line.trim().split_once(": {").unwrap();
        let reason = reason.trim_matches('"');
        let severity = reason_severity(reason).unwrap().text();
        assert!(
            entry.contains(&format!("severity: \"{severity}\"")),
            "{line}"
        );
        named += 1;
    }
    assert_eq!(named, 11);
    for unnamed in ["unknown", "__proto__", "Other", ""] {
        assert_eq!(reason_severity(unnamed), None);
    }
    let severity = |reasons: &[&str], prior: i32| policy::severity(reasons.iter().copied(), prior);
    assert_eq!(severity(&[], 0), Severity::Standard);
    let below = REPEAT_OWNER_PRIOR_DISPOSITIONS - 1;
    assert_eq!(severity(&["other"], below), Severity::Standard);
    assert_eq!(severity(&["other"], below + 1), Severity::High);
    assert_eq!(
        severity(&["other", "harassment-or-abuse", "other"], 0),
        Severity::High
    );
    assert_eq!(
        severity(&["personal-information", "other"], 2),
        Severity::Critical
    );
    assert_eq!(severity(&["other", "unknown"], 0), Severity::Critical);
    for text in [
        format!("PRIOR_DISPOSITIONS = {REPEAT_OWNER_PRIOR_DISPOSITIONS};"),
        format!("WINDOW_DAYS = {REPEAT_OWNER_WINDOW_DAYS};"),
        format!("revision: \"{}\",", policy::REVISION),
        format!("primaryRole: \"{}\",", policy::ROLE),
        "targets: { critical: [1, 4], high: [4, 1], standard: [1, 3] },".to_owned(),
    ] {
        assert!(policy.contains(&text), "{text}");
    }
}

#[test]
fn the_federal_holidays_and_weekends_are_not_staffed() {
    let day = |date: &str| ms(&format!("{date}T00:00:00Z")).div_euclid(86_400_000);
    for closed in [
        "2026-01-01",
        "2026-01-19",
        "2026-02-16",
        "2026-05-25",
        "2026-06-19",
        "2026-07-03",
        "2026-09-07",
        "2026-10-12",
        "2026-11-11",
        "2026-11-26",
        "2026-12-25",
        // The next year's New Year's Day, and holidays that fall on a Sunday.
        "2027-12-31",
        "2027-07-05",
        "2022-06-20",
        "2022-12-26",
        "2026-11-21",
        "2026-11-22",
    ] {
        assert!(!business_day(day(closed)), "{closed}");
    }
    for open in [
        "2026-01-02",
        "2026-01-12",
        "2026-05-18",
        "2026-07-06",
        "2026-11-27",
        "2026-12-31",
        "2027-06-21",
    ] {
        assert!(business_day(day(open)), "{open}");
    }
}

const FIRST: &str = "2026-11-16T15:00:00.000Z";
const SECOND: &str = "2026-11-17T15:00:00.000Z";

fn row() -> Row {
    Row {
        status: "stored".into(),
        reports: json!([{ "reason": "other", "submittedAt": FIRST }]),
        last_action: None,
        last_action_at: None,
        removed_at: None,
        acknowledgements: json!([]),
        prior_dispositions: 0,
    }
}

fn twice() -> Value {
    json!([
        { "reason": "sexual-exploitation", "submittedAt": SECOND },
        { "reason": "other", "submittedAt": FIRST },
    ])
}

fn acked(started: &str, at: &str) -> Value {
    json!({ "startedAt": started, "acknowledgedAt": at, "operatorUserId": null })
}

fn acting(action: &str, at: &str) -> Row {
    Row {
        reports: twice(),
        last_action: Some(action.into()),
        last_action_at: Some(at.into()),
        ..row()
    }
}

#[test]
fn an_unanswered_report_is_open_with_both_deadlines() {
    assert_eq!(
        derive(&row()),
        Ok(Response {
            severity: "standard",
            policy_revision: Some(policy::REVISION),
            policy_code: None,
            started_at: Some(FIRST.into()),
            acknowledged_at: None,
            acknowledge_due_at: Some("2026-11-16T23:00:00.000Z".into()),
            disposition_due_at: Some("2026-11-18T23:00:00.000Z".into()),
            accountable_role: "Founder",
            open: true,
            status: "stored".into(),
        })
    );
    // The earliest report starts the clock, and every report's reason counts.
    let both = derive(&Row {
        reports: twice(),
        ..row()
    })
    .unwrap();
    assert_eq!(both.started_at.as_deref(), Some(FIRST));
    assert_eq!(both.severity, "critical");
    assert_eq!(
        both.acknowledge_due_at.as_deref(),
        Some("2026-11-16T16:00:00.000Z")
    );
    let repeat = Row {
        prior_dispositions: 2,
        ..row()
    };
    assert_eq!(derive(&repeat).unwrap().severity, "high");
}

#[test]
fn the_earliest_acknowledgement_of_the_start_stops_its_clock() {
    let with_acks = |acknowledgements: Value| {
        let response = derive(&Row {
            acknowledgements,
            ..row()
        })
        .unwrap();
        assert!(response.open && response.disposition_due_at.is_some());
        assert_eq!(
            response.acknowledge_due_at.is_none(),
            response.acknowledged_at.is_some()
        );
        response.acknowledged_at
    };
    assert_eq!(with_acks(json!([acked(SECOND, SECOND)])), None);
    let late = "2026-11-16T18:00:00.000Z";
    let early = "2026-11-16T10:00:00-06:00";
    assert_eq!(
        with_acks(json!([
            acked(FIRST, late),
            // The same start and the same acknowledgement in other text.
            acked("2026-11-16T09:00:00-06:00", early),
            acked(FIRST, "2026-11-16T16:00:00.000Z"),
        ])),
        Some(early.into())
    );
}

#[test]
fn an_action_closes_the_response_until_a_later_report() {
    let after_both = "2026-11-17 15:00:00+00";
    let between = "2026-11-16 17:00:00.5+00";
    for action in [
        "dismiss",
        "contact-seller",
        "contact-account",
        "escalate-account-suspension",
        "unlist",
        "withdraw-review",
    ] {
        let closed = derive(&acting(action, after_both)).unwrap();
        assert!(!closed.open);
        assert_eq!(closed.started_at.as_deref(), Some(FIRST));
        assert_eq!(closed.status, "stored");
        assert_eq!(
            (closed.acknowledge_due_at, closed.disposition_due_at),
            (None, None)
        );
        assert_eq!(closed.policy_revision, Some(policy::REVISION));

        let reopens = !matches!(action, "unlist" | "withdraw-review");
        let later = derive(&acting(action, between)).unwrap();
        assert_eq!(later.open, reopens, "{action}");
        assert_eq!(
            later.started_at.as_deref(),
            Some(if reopens { SECOND } else { FIRST })
        );
        assert_eq!(
            later.status,
            if reopens { "needs-review" } else { "stored" }
        );
    }
    // A reopened response is its own cycle: the first one's acknowledgement
    // does not count.
    let reopened = derive(&Row {
        acknowledgements: json!([acked(FIRST, FIRST)]),
        ..acting("dismiss", between)
    })
    .unwrap();
    assert_eq!(reopened.acknowledged_at, None);
    assert!(reopened.acknowledge_due_at.is_some());
}

#[test]
fn a_removal_at_or_after_the_last_action_closes_it_for_good() {
    let removed = |at: &str, row: Row| {
        derive(&Row {
            removed_at: Some(at.into()),
            ..row
        })
        .unwrap()
    };
    let between = "2026-11-16 17:00:00.5+00";
    for (response, closed) in [
        (removed("2026-11-16 10:00:00+00", row()), true),
        (removed(between, acting("dismiss", between)), true),
        (
            removed("2026-11-16 17:00:00.499+00", acting("dismiss", between)),
            false,
        ),
    ] {
        assert_eq!(response.open, !closed);
        assert_eq!(response.disposition_due_at.is_none(), closed);
        assert_eq!(
            response.status,
            if closed {
                "manually-unlisted"
            } else {
                "needs-review"
            }
        );
    }
}

#[test]
fn a_response_the_policy_cannot_place_is_incomplete() {
    let single = |reason: &str, at: &str| {
        derive(&Row {
            reports: json!([{ "reason": reason, "submittedAt": at }]),
            ..row()
        })
    };
    // A reason the policy does not name keeps its critical deadlines.
    let unnamed = single("unknown", FIRST).unwrap();
    assert_eq!(unnamed.severity, "critical");
    assert_eq!(unnamed.policy_revision, Some(policy::REVISION));
    assert_eq!(unnamed.policy_code, Some("policy-incomplete"));
    assert!(unnamed.acknowledge_due_at.is_some());
    for (reason, at) in [
        ("harassment-or-abuse", "2026-03-07T08:30:00.000Z"),
        ("other", "1969-12-31T00:00:00.000Z"),
    ] {
        let incomplete = single(reason, at).unwrap();
        assert_eq!(incomplete.severity, "critical", "{at}");
        assert_eq!(incomplete.policy_revision, None);
        assert_eq!(incomplete.policy_code, Some("policy-incomplete"));
        assert_eq!(incomplete.started_at.as_deref(), Some(at));
        assert_eq!(
            (incomplete.acknowledge_due_at, incomplete.disposition_due_at),
            (None, None)
        );
        assert!(incomplete.open);
    }
    let none = derive(&Row {
        reports: json!([]),
        ..row()
    })
    .unwrap();
    assert_eq!((none.started_at, none.policy_revision), (None, None));
}

#[test]
fn a_stored_value_the_handlers_do_not_write_is_unread() {
    for reports in [
        json!({}),
        json!([null]),
        json!([{ "reason": "other" }]),
        json!([{ "reason": 1, "submittedAt": FIRST }]),
        json!([{ "reason": "other", "submittedAt": "soon" }]),
        json!([{ "reason": "other", "submittedAt": "2006-12-31T00:00:00.000Z" }]),
    ] {
        let stored = Row {
            reports: reports.clone(),
            ..row()
        };
        assert_eq!(derive(&stored), Err(response::Unread), "{reports}");
    }
    for acknowledgements in [
        json!(null),
        json!([acked("soon", FIRST)]),
        json!([acked(SECOND, "")]),
    ] {
        let stored = Row {
            acknowledgements,
            ..row()
        };
        assert_eq!(derive(&stored), Err(response::Unread));
    }
    assert_eq!(
        derive(&acting("dismiss", "infinity")),
        Err(response::Unread)
    );
}
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

fn pin(text: &str) -> (usize, u64) {
    (text.len(), fnv(text))
}

/// The one section of a source from a declaration up to a later one.
fn section<'a>(source: &'a str, from: &str, to: &str) -> &'a str {
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let start = source.find(from).unwrap();
    let length = source[start..].find(to).unwrap();
    &source[start..start + length]
}

/// Every statement is the incumbent's text, and the whole files that bind,
/// derive and place the deadlines are pinned, so a change to any of them
/// fails until the port is revisited.
#[test]
fn the_statements_and_derivation_are_the_incumbent_text() {
    let lf = |text: &str| text.replace("\r\n", "\n");
    let projection = lf(include_str!("../../projection.ts"));
    let state = lf(include_str!("../../response-state.ts"));
    for sql in [
        REPORT_SQL,
        OPERATOR_UNLISTED_SQL,
        AUTO_UNLISTED_SQL,
        ACKNOWLEDGED_SQL,
        ACTION_SQL,
        ACTION_HISTORY_SQL,
    ] {
        assert_eq!(projection.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    for sql in [TARGETS_SQL, RESPONSE_SQL] {
        assert_eq!(state.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(
        [
            pin(&projection),
            pin(&state),
            pin(&lf(include_str!("../../response-policy.ts"))),
            pin(&lf(include_str!("../../../api/acknowledgement.ts"))),
        ],
        [
            (14216, 0x490b_e2ae_1fc0_7a20),
            (5731, 0xd6d6_0ceb_666e_76e5),
            (8576, 0xc1ca_2971_0949_01cc),
            (1100, 0xfd67_e0e3_10b6_6f8c),
        ],
        "the incumbent projection changed: revisit the port"
    );
}

/// The payload readers and the status each action sets, as `facts.rs` ports
/// them.
#[test]
fn the_payload_readers_are_the_incumbents() {
    let sections = [
        (
            include_str!(
                "../../../../../../../contracts/event-core/public-event-payloads/identity.ts"
            ),
            "export const identityAccountProfileReportReasons",
            "export type IdentityEventPayloads",
            (4924, 0x97c1_312f_2a15_d8e8),
        ),
        (
            include_str!(
                "../../../../../../../contracts/event-core/public-event-payloads/marketplace.ts"
            ),
            "export const marketplaceListingEnforcementSources",
            "export type MarketplaceListingPriceTarget",
            (11142, 0xbe9d_9b43_d67f_1a4e),
        ),
        (
            include_str!(
                "../../../../../../../contracts/event-core/public-event-payloads/platform-operations.ts"
            ),
            "export const platformOperationsReportedContentActionsByTargetType",
            "export type PlatformOperationsListingRemovalDirectedPayload",
            (7062, 0x433a_e0c4_0fa2_ffdb),
        ),
        (
            include_str!("../../../../../../../contracts/primitives/typed-ids.ts"),
            "export function parseStrictTypedUlid",
            "export type EventId",
            (614, 0x0c75_33ce_1e42_af09),
        ),
        (
            include_str!("../../../../../../../contracts/primitives/typed-ids.ts"),
            "export function parseAccountId",
            "\n}\n",
            (251, 0x5e94_bbaf_df80_4b51),
        ),
        (
            include_str!("../../../api/contracts.ts"),
            "export const REPORTED_CONTENT_STATUS_BY_ACTION",
            "export function isReportedContentModerationAction",
            (564, 0x4cbb_40ca_1b36_0ac7),
        ),
    ];
    for (source, from, to, expected) in sections {
        let source = source.replace("\r\n", "\n");
        assert_eq!(
            pin(section(&source, from, to)),
            expected,
            "{from} changed: revisit the port"
        );
    }
}

const MEMBERS: [(Replay, u32, Option<&str>, &str, &str); 3] = [
    (
        PROFILES,
        PROFILES_ORDER,
        None,
        PROFILES_PATCH,
        "buildIdentityReportedContentProjectionHandlers",
    ),
    (
        MARKETPLACE,
        MARKETPLACE_ORDER,
        Some("when-mounted"),
        MARKETPLACE_PATCH,
        "buildMarketplaceReportedContentProjectionHandlers",
    ),
    (
        OPERATORS,
        OPERATORS_ORDER,
        None,
        OPERATORS_PATCH,
        "buildPlatformOperationsReportedContentProjectionHandlers",
    ),
];

/// Each member's patch is the wrapper's, named for its source, and the
/// incumbent wraps all three handler sets.
#[test]
fn each_member_invalidates_the_attention_queue_under_its_own_name() {
    let lf = |text: &str| text.replace("\r\n", "\n");
    let words = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let index = words(include_str!("../../../../../index.ts"));
    assert!(index.contains(&format!(
        "return publishOperationsAttentionSubscriptionChanges(handlers, db, {{ sourceContextName, projectionName: \"{PROJECTION}\", source: \"{ATTENTION_SOURCE}\", }});"
    )));
    for (replay, _, _, patch, builder) in MEMBERS {
        let source = replay.source;
        assert_eq!(patch, format!("{source}.{PROJECTION}"));
        let wired = format!(
            "\"{patch}\": () => publishReportedContentQueueChanges( {builder}(services.db), services.db, \"{source}\", ),"
        );
        assert_eq!(index.matches(&wired).count(), 1, "{source}");
    }
    assert_eq!(
        invalidation(PROFILES_PATCH),
        json!({
            "kind": "projection.patch",
            "context": "platform-operations",
            "projection": "identity.reported-content-queue-projection",
            "topics": ["platform-operations:admin:operations-attention"],
            "changes": [{
                "op": "summary",
                "entity": "platformOperations.operationsAttention",
                "id": "reported-content-response",
                "value": { "source": "reported-content-response" },
            }],
        })
    );
    assert!(attention_topic(ATTENTION_TOPIC));
    for other in ["", "platform-operations:admin:operations", "x:admin:y"] {
        assert!(!attention_topic(other), "{other}");
    }
    let topics = include_str!("../../../../operations-attention-queue/api/realtime-topics.ts");
    assert!(topics.contains(&format!(
        "export const OPERATIONS_ATTENTION_REALTIME_TOPIC = \"{ATTENTION_TOPIC}\";"
    )));
    assert!(topics.contains(
        "match: (topic) => (topic === OPERATIONS_ATTENTION_REALTIME_TOPIC ? { family: \"admin\" } : null),"
    ));
    assert_eq!(
        [
            pin(&lf(include_str!(
                "../../../../../support/runtime-support/operations-attention-realtime.ts"
            ))),
            pin(&lf(include_str!(
                "../../../../operations-attention-queue/api/realtime-invalidation.ts"
            ))),
        ],
        [(1979, 0x3652_7989_ec56_aa8b), (2522, 0x37d9_caad_e82c_c791)],
        "the attention invalidation changed: revisit the port"
    );
}
/// The replays are the incumbent subscriptions as Platform Operations' worker
/// graph declares them, so a change there fails here.
#[test]
fn the_replays_match_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let runners: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(runners.len(), MEMBERS.len());
    for (s, (replay, order, ..)) in runners.into_iter().zip(MEMBERS) {
        assert!(replay.valid());
        assert_eq!(
            replay.lease,
            format!("projection-group:platform-operations.{PROJECTION}")
        );
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{}:v{}", replay.source, replay.version)
        );
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(
            s["checkpointBatchSize"],
            json!(replay.checkpoint_stride.get())
        );
        assert_eq!(s["order"], json!(order));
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
        let mut handlers: Vec<&str> = s["handlers"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        handlers.sort_unstable();
        let mut types = replay.event_types.to_vec();
        types.sort_unstable();
        assert_eq!(handlers, types);
    }
}

/// The group runner stops after an order that leaves a stream blocked, so one
/// order for all keeps a blocked report from holding back the operators' facts.
#[test]
fn a_blocked_report_halts_no_other_member() {
    let orders = MEMBERS.map(|(_, order, ..)| order);
    assert!(orders.iter().all(|order| *order == orders[0]), "{orders:?}");
}

/// Platform Operations declares a replay-only group over the one table,
/// required during bootstrap, with Marketplace mounted only when present.
#[test]
fn the_context_declares_the_group_reset_and_table() {
    let manifest: Value =
        serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let named = |list: &str| -> Vec<Value> {
        manifest[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g["projectionName"] == json!(PROJECTION))
            .cloned()
            .collect()
    };
    let groups = named("projectionGroups");
    let [group] = groups.as_slice() else {
        panic!("one reported content group");
    };
    assert_eq!(
        group["sourceContextNames"],
        json!(MEMBERS.map(|(replay, ..)| replay.source))
    );
    assert_eq!(
        group["optionalSourceContextNames"],
        json!([MARKETPLACE.source])
    );
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    assert_eq!(group["requiredDuringBootstrap"], json!(true));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    let subscriptions = named("eventSubscriptions");
    assert_eq!(subscriptions.len(), MEMBERS.len());
    for (s, (replay, order, mount, ..)) in subscriptions.iter().zip(MEMBERS) {
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["eventTypes"], json!(replay.event_types));
        assert_eq!(s["order"], json!(order));
        assert_eq!(s.get("sourceContextMount").and_then(Value::as_str), mount);
        assert!(s.get("streamPrefixes").is_none());
        assert!(s.get("filterToEventTypes").is_none());
        assert_eq!(s["projectionHandlerSetNames"], json!([PROJECTION]));
    }
}
