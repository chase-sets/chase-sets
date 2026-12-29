use super::*;
use chase_sets_platform_policy_projection_runner::{Bind, plan_document};

const AT: &str = "2026-01-02T03:04:05.006Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "commercial-terms.schedule-cts_1".into(),
        version: 3,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

/// `data` with members added or replaced, and those given null in `gone` removed.
fn with(mut data: Value, extra: Value, gone: &[&str]) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        data[key] = value.clone();
    }
    for key in gone {
        data.as_object_mut().unwrap().remove(*key);
    }
    data
}

fn schedule() -> Value {
    json!({
        "scheduleId": "cts_1",
        "label": "Personal Default",
        "accountType": "personal",
        "marketplaceSalesFeePercentageBps": 900,
        "marketplaceSalesFeeFixedAmount": "0.15",
        "shippingAllowancePercentageBps": 450,
        "status": "active",
        "effectiveFrom": "2026-01-01T00:00:00.000Z",
        "effectiveUntil": null,
        "createdByUserId": "usr_author",
    })
}

fn agreement() -> Value {
    with(
        schedule(),
        json!({ "agreementId": "cag_1", "accountId": "acc_01ABC_x" }),
        &["scheduleId", "accountType"],
    )
}

fn prior(value: Value) -> Prior {
    Prior {
        value,
        policy_key: "commercial-terms.schedule.business".into(),
    }
}

#[test]
fn the_replay_matches_the_worker_graph_contract() {
    assert!(REPLAY.valid());
    let contract: Value =
        serde_json::from_str(include_str!("../../../../tests/worker-graph.contract.json")).unwrap();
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
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(REPLAY.event_types, EVENT_TYPES);
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["handlers"].as_object().unwrap().len(), EVENT_TYPES.len());
}

#[test]
fn the_context_declares_the_group_and_its_reset() {
    let context: Value = serde_json::from_str(include_str!("../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let common = include_str!("../../common.ts");
    let pins = [
        (
            include_str!("../../legacy-policy-events.ts"),
            "export function upcastLegacyScheduleCreated(",
            "",
            0xf012_94be_b390_cc75,
        ),
        (
            include_str!("../../policy-runtime.ts"),
            "export function buildCommercialTermsPolicyProjectionHandlers(",
            "export type CommercialTermsPolicyRuntimeDeps",
            0x44bb_a524_2818_c523,
        ),
        (
            include_str!("../../terms-policy.ts"),
            "export function commercialTermsSchedulePolicyKey(",
            "function decodeTermsBase(",
            0x6e87_6a44_3815_caaa,
        ),
        (
            common,
            "export function normalizeCommercialAccountId(",
            "export function numberToMoneyAmount(",
            0x90ba_7b68_e200_464f,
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
    assert!(common.contains(&format!(
        "export const DEFAULT_SHIPPING_ALLOWANCE_PERCENTAGE_BPS = {DEFAULT_ALLOWANCE};"
    )));
}

#[test]
fn a_created_schedule_is_the_shared_fact_it_stands_for() {
    let row = fact(SCHEDULE_CREATED, schedule());
    assert!(names_actor(&row));
    assert_eq!(revises(&row), Ok(None));
    let made = document(&row, None, None).unwrap();
    assert_eq!(made.kind, CREATED);
    assert_eq!(
        (&made.id, made.version, &made.recorded_at),
        (&row.id, row.version, &row.recorded_at)
    );
    assert_eq!(
        made.payload,
        json!({
            "documentId": "cts_1",
            "policyKey": "commercial-terms.schedule.personal",
            "contextName": "commercial-terms",
            "schemaSummary": SCHEDULE.schema_summary,
            "status": "active",
            "value": {
                "label": "Personal Default",
                "accountType": "personal",
                "marketplaceSalesFeePercentageBps": 900,
                "marketplaceSalesFeeFixedAmount": "0.15",
                "shippingAllowancePercentageBps": 450,
            },
            "effectiveFrom": "2026-01-01T00:00:00.000Z",
            "effectiveUntil": null,
            "actorUserId": "usr_author",
        })
    );
    // The shared plan writes the document and its history from it.
    let planned = plan_document(&made).unwrap().unwrap();
    assert_eq!(planned.len(), 2);
    assert_eq!(planned[0].values[0], Bind::Text("cts_1"));
    assert_eq!(planned[1].values[4], Bind::Text("usr_author"));
}

#[test]
fn a_created_agreement_is_keyed_by_its_account() {
    for (account, key) in [
        ("acc_01ABC_x", "commercial-terms.agreement.acc-01abc-x"),
        ("\u{feff} acc_1\n", "commercial-terms.agreement.acc-1"),
        ("acc_", "commercial-terms.agreement.acc-"),
    ] {
        let row = fact(
            AGREEMENT_CREATED,
            with(agreement(), json!({ "accountId": account }), &[]),
        );
        let made = document(&row, None, None).unwrap();
        assert_eq!(made.payload["policyKey"], json!(key));
        // The value keeps the account as it was stored.
        assert_eq!(made.payload["value"]["accountId"], json!(account));
        assert_eq!(made.payload["documentId"], json!("cag_1"));
        assert_eq!(
            made.payload["schemaSummary"],
            json!(AGREEMENT.schema_summary)
        );
    }
    for account in [
        json!("usr_1"),
        json!("ACC_1"),
        json!(""),
        json!(5),
        Value::Null,
    ] {
        let row = fact(
            AGREEMENT_CREATED,
            with(agreement(), json!({ "accountId": account }), &[]),
        );
        assert_eq!(document(&row, None, None).err(), Some(Stop::Poison));
    }
}

/// Terms created before the allowance existed get the default one. A revision
/// is recorded as it was stored.
#[test]
fn only_created_terms_get_the_default_allowance() {
    let absent = with(schedule(), json!({}), &["shippingAllowancePercentageBps"]);
    let null = with(
        schedule(),
        json!({ "shippingAllowancePercentageBps": null }),
        &[],
    );
    let standing = prior(json!({ "accountType": "business" }));
    for (stored, revised) in [(absent, None), (null, Some(&Value::Null))] {
        let made = document(&fact(SCHEDULE_CREATED, stored.clone()), None, None).unwrap();
        assert_eq!(
            made.payload["value"]["shippingAllowancePercentageBps"],
            json!(500)
        );
        let made = document(&fact(SCHEDULE_REVISED, stored), Some(&standing), None).unwrap();
        assert_eq!(
            made.payload["value"].get("shippingAllowancePercentageBps"),
            revised
        );
    }
}

#[test]
fn a_revision_takes_its_target_and_key_from_the_document() {
    let row = fact(
        SCHEDULE_REVISED,
        with(
            schedule(),
            json!({ "accountType": "enterprise", "revisedByUserId": "usr_reviser" }),
            &["effectiveUntil"],
        ),
    );
    assert_eq!(revises(&row), Ok(Some("cts_1")));
    let made = document(
        &row,
        Some(&prior(json!({ "accountType": "business" }))),
        None,
    )
    .unwrap();
    assert_eq!(made.kind, REVISED);
    assert_eq!(
        made.payload,
        json!({
            "documentId": "cts_1",
            "policyKey": "commercial-terms.schedule.business",
            "status": "active",
            "value": {
                "label": "Personal Default",
                "accountType": "business",
                "marketplaceSalesFeePercentageBps": 900,
                "marketplaceSalesFeeFixedAmount": "0.15",
                "shippingAllowancePercentageBps": 450,
            },
            "effectiveFrom": "2026-01-01T00:00:00.000Z",
            "actorUserId": "usr_reviser",
        })
    );
    // A document whose value has no such member leaves it out.
    for value in [json!({}), json!([1]), json!("text"), json!(5)] {
        let made = document(&row, Some(&prior(value)), None).unwrap();
        assert!(made.payload["value"].get("accountType").is_none());
    }
    // Without a document, or a value to read, the revision is refused.
    for prior in [None, Some(prior(Value::Null))] {
        assert_eq!(
            document(&row, prior.as_ref(), None).err(),
            Some(Stop::Poison)
        );
    }
}

#[test]
fn a_fact_without_an_actor_is_its_appenders() {
    let standing = prior(json!({}));
    for (kind, member, stored) in [
        (SCHEDULE_CREATED, "createdByUserId", schedule()),
        (AGREEMENT_CREATED, "createdByUserId", agreement()),
        (SCHEDULE_REVISED, "revisedByUserId", schedule()),
        (AGREEMENT_REVISED, "revisedByUserId", agreement()),
        (CREATED, "actorUserId", json!({ "documentId": "pol_1" })),
        (REVISED, "actorUserId", json!({ "documentId": "pol_1" })),
    ] {
        let made = |stored: Value| {
            let row = fact(kind, stored);
            let appender = (!names_actor(&row)).then_some("usr_audit");
            document(&row, Some(&standing), appender).unwrap().payload["actorUserId"].clone()
        };
        assert_eq!(
            made(with(stored.clone(), json!({}), &[member])),
            "usr_audit"
        );
        assert_eq!(
            made(with(stored.clone(), json!({ member: null }), &[])),
            "usr_audit"
        );
        assert_eq!(
            made(with(stored.clone(), json!({ member: "usr_named" }), &[])),
            "usr_named"
        );
        // An empty one is still named.
        assert_eq!(made(with(stored, json!({ member: "" }), &[])), "");
    }
}

/// Schedules and agreements record shared facts on their own streams since.
#[test]
fn a_shared_fact_is_planned_as_it_is_stored() {
    let stored = json!({
        "documentId": "cts_1",
        "policyKey": "commercial-terms.schedule.personal",
        "contextName": "commercial-terms",
        "schemaSummary": "summary",
        "status": "active",
        "value": { "accountType": "personal" },
        "effectiveFrom": AT,
        "effectiveUntil": null,
        "actorUserId": "usr_author",
    });
    for kind in [CREATED, REVISED] {
        let row = fact(kind, stored.clone());
        assert_eq!(revises(&row), Ok(None));
        let made = document(&row, None, None).unwrap();
        assert_eq!((made.kind, made.payload), (row.kind, row.payload));
    }
}

#[test]
fn what_this_port_does_not_spell_stalls() {
    let refused = |kind: &str, stored: Value| {
        let row = fact(kind, stored);
        revises(&row).and_then(|_| document(&row, Some(&prior(json!({}))), None))
    };
    for kind in EVENT_TYPES {
        assert_eq!(
            refused(kind, json!("text")).err(),
            Some(Stop::Data),
            "{kind}"
        );
    }
    for account_type in [json!(5), json!(["personal"]), Value::Null] {
        let stored = with(schedule(), json!({ "accountType": account_type }), &[]);
        assert_eq!(
            refused(SCHEDULE_CREATED, stored).err(),
            Some(Stop::Unported)
        );
    }
    let absent = with(schedule(), json!({}), &["accountType"]);
    assert_eq!(
        refused(SCHEDULE_CREATED, absent).err(),
        Some(Stop::Unported)
    );
    // A revision that names no document finds none.
    for (id, stop) in [
        (json!(5), Stop::Unported),
        (json!(["cts_1"]), Stop::Unported),
        (Value::Null, Stop::Poison),
    ] {
        let stored = with(schedule(), json!({ "scheduleId": id }), &[]);
        assert_eq!(refused(SCHEDULE_REVISED, stored).err(), Some(stop));
    }
    // The shared plan refuses the other members that are not text.
    let stored = with(schedule(), json!({ "status": 5 }), &[]);
    let made = refused(SCHEDULE_CREATED, stored).unwrap();
    assert!(plan_document(&made).is_err());
}
