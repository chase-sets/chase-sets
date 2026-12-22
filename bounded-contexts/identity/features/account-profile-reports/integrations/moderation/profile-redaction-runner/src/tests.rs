use super::*;

const RCA: &str = "rca_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ACC: &str = "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ENF: &str = "enf_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ENF2: &str = "enf_01ARZ3NDEKTSV4RRFFQ69G5FAW";
const SUP: &str = "sup_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const BEFORE: &str = "2026-12-01T00:00:00.000Z";
const ACTED: &str = "2026-12-02T00:00:00.000Z";
const AFTER: &str = "2026-12-03T00:00:00.000Z";

fn fact(kind: &str, at: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "any".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: at.into(),
        occurred_at: at.into(),
        trace_id: None,
    }
}

fn with(mut data: Value, extra: Value) -> Value {
    for (key, value) in extra.as_object().unwrap() {
        data[key] = value.clone();
    }
    data
}

/// An operator's recorded redaction of an account's display name, with members
/// replaced.
fn action(extra: Value) -> Fact {
    let data = json!({
        "actionId": RCA,
        "targetType": "account-profile",
        "targetId": ACC,
        "action": "redact-profile-display-name",
        "note": "Names a person",
        "operatorUserId": "usr_1",
        "recordedAt": ACTED,
    });
    fact(ACTION_RECORDED, ACTED, with(data, extra))
}

fn created(extra: Value) -> Fact {
    let data = json!({
        "accountId": ACC,
        "accountType": "business",
        "name": "Seller LLC",
        "displayName": "Seller",
    });
    fact(CREATED, BEFORE, with(data, extra))
}

fn event(kind: &str, payload: Value) -> Fact {
    fact(&format!("identity.account.{kind}"), BEFORE, payload)
}

fn renamed(at: &str, name: &str, display: &str) -> Fact {
    let data = json!({ "name": name, "displayName": display });
    fact(PROFILE_UPDATED, at, data)
}

fn enforced(kind: &str, extra: Value) -> Fact {
    let record = json!({
        "version": 1,
        "enforcementActionId": ENF,
        "reason": "operator-other",
        "reference": null,
    });
    event(kind, json!({ "enforcement": with(record, extra) }))
}

fn over(history: &[Fact]) -> Result<Vec<Decision>, Stop> {
    decide(history, false, &command(&action(json!({})))?.unwrap())
}

/// What a created account with these later events decides.
fn after(events: impl IntoIterator<Item = Fact>) -> Result<Vec<Decision>, Stop> {
    let history: Vec<Fact> = std::iter::once(created(json!({}))).chain(events).collect();
    over(&history)
}

fn redaction(name: Value) -> Vec<Decision> {
    vec![
        Decision {
            kind: REDACTED,
            payload: json!({ "actionId": RCA, "operatorUserId": "usr_1" }),
        },
        Decision {
            kind: PROFILE_UPDATED,
            payload: with(json!({ "displayName": "Name removed" }), name),
        },
    ]
}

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

/// Identity declares a replay-only reaction group that owns no table.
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
    let reaction = include_str!("../../profile-redaction-reaction.ts");
    let domain = include_str!("../../../../../accounts/domain/domain.ts");
    let fences = include_str!("../../../../../account-management/api/fences.ts");
    let epochs = include_str!("../../../../../accounts/api/owner-epochs.ts");
    let facts = include_str!(
        "../../../../../../../../contracts/event-core/public-event-payloads/identity.ts"
    );
    let pins = [
        (
            reaction,
            "function latestDisplayNameChange(",
            "",
            0x6ebb_7ed6_1675_e6cb,
        ),
        (
            domain,
            "export const initialAccountState",
            "export const accountBadgeKeys",
            0xee7c_6f71_4a7b_6dcf,
        ),
        (
            domain,
            "export const redactedAccountDisplayName",
            "export type AccountSuspendedEvent",
            0xc075_39eb_1a02_4515,
        ),
        (
            domain,
            "export const evolveAccount",
            "// An account's legal",
            0xe329_9b1b_9c50_4661,
        ),
        (
            domain,
            "export function parseAccountEnforcementData",
            "function parseNewAccountEnforcementData",
            0x987a_9e63_cde5_2e04,
        ),
        (
            domain,
            "function parseAccountEnforcementReference(",
            "function normalizeIsoTimestamp(",
            0xd6b2_6665_b986_429f,
        ),
        (
            domain,
            "function sortAccountBadges(",
            "",
            0x385d_7c39_4a2e_ef69,
        ),
        (
            fences,
            "export function eligibilityScopeKeys(",
            "async function connectBounded(",
            0x68b1_138d_4f12_729c,
        ),
        (
            fences,
            "  async function attempt<T>(",
            "        projectionPredicate: async (",
            0xc11b_4559_ad2f_bd02,
        ),
        (
            epochs,
            "export const identityAuthorityEventClassification",
            "export function identityOwnerKey(",
            0x4840_cad2_a3fe_fe1d,
        ),
        (
            facts,
            "export const accountEnforcementReasonCodes",
            "export type AccountEnforcementReference ",
            0xa5cd_d7e8_5bec_8b1f,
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
fn a_command_names_the_account_the_action_the_operator_and_its_time() {
    let offset = json!({ "recordedAt": "2026-12-02T02:00:00+02:00" });
    for extra in [json!({}), offset] {
        let command = command(&action(extra)).unwrap().unwrap();
        assert_eq!(
            command,
            Command {
                account: ACC.into(),
                action: RCA.into(),
                operator: "usr_1".into(),
                recorded_at: 1_796_169_600_000,
            }
        );
        assert_eq!(command.stream(), format!("identity.account-{ACC}"));
        assert_eq!(
            command.scope("tnt_1").to_string(),
            format!(r#"["identity","tnt_1","account","{ACC}"]"#)
        );
    }
}

#[test]
fn other_types_targets_actions_and_an_unnamed_operator_dispatch_nothing() {
    assert_eq!(
        command(&fact("platform-operations.csat", ACTED, json!([]))),
        Ok(None)
    );
    for other in [
        json!({ "action": "dismiss", "note": null }),
        json!({ "action": "contact-account" }),
        json!({ "action": "escalate-account-suspension" }),
        json!({ "targetType": "listing", "action": "unlist" }),
        json!({ "targetType": "review", "action": "redact-review-feedback" }),
        json!({ "operatorUserId": null }),
    ] {
        assert_eq!(command(&action(other.clone())), Ok(None), "{other}");
    }
}

#[test]
fn an_action_the_closed_reader_refuses_quarantines_and_an_unread_one_stalls() {
    for refused in [
        json!({ "extra": null }),
        json!({ "action": "unlist" }),
        json!({ "targetId": "acc_1" }),
        // The reader refuses a record before the handler looks at its target.
        json!({ "targetType": "listing", "action": "unlist", "actionId": "rca_1" }),
    ] {
        assert_eq!(command(&action(refused)), Err(Stop::Poison));
    }
    let early = json!({ "recordedAt": "0999-12-31T00:00:00Z" });
    assert_eq!(command(&action(early)), Err(Stop::Unported));
    let list = fact(ACTION_RECORDED, ACTED, json!([]));
    assert_eq!(command(&list), Err(Stop::Data));
}

#[test]
fn a_name_set_before_the_action_is_redacted_with_the_latest_legal_name() {
    let kept = json!({ "name": "Seller LLC" });
    assert_eq!(after([]), Ok(redaction(kept)));
    // A legal name changed after the action does not count as a new display name.
    assert_eq!(
        after([renamed(AFTER, "Seller Inc", "Seller")]),
        Ok(redaction(json!({ "name": "Seller Inc" })))
    );
    // An account stored without a legal name keeps none.
    let mut unnamed = created(json!({}));
    unnamed.payload.as_object_mut().unwrap().remove("name");
    assert_eq!(over(&[unnamed]), Ok(redaction(json!({}))));
}

#[test]
fn a_name_set_with_or_after_the_action_stays() {
    for at in [ACTED, AFTER] {
        assert_eq!(after([renamed(at, "Seller LLC", "New")]), Ok(vec![]));
    }
    // Setting the same name again after another one is a change too.
    let back = [
        renamed(BEFORE, "Seller LLC", "New"),
        renamed(AFTER, "Seller LLC", "Seller"),
    ];
    assert_eq!(after(back), Ok(vec![]));
    // The last change decides, even where the clock ran back.
    let earlier = [
        renamed(AFTER, "Seller LLC", "New"),
        renamed(BEFORE, "Seller LLC", "Newer"),
    ];
    assert_eq!(after(earlier).unwrap().len(), 2);
    // An account that never had a display name was never changed.
    let mut unnamed = created(json!({}));
    let data = unnamed.payload.as_object_mut().unwrap();
    data.remove("displayName");
    assert_eq!(over(&[unnamed]), Ok(vec![]));
}

#[test]
fn names_compare_as_the_incumbents_strict_equality_does() {
    let same = |first: Value, second: Value| {
        let mut again = renamed(AFTER, "Seller LLC", "");
        again.payload["displayName"] = second;
        let history = [created(json!({ "displayName": first })), again];
        !over(&history).unwrap().is_empty()
    };
    assert!(same(json!(null), json!(null)));
    assert!(same(json!(1), json!(1.0)));
    assert!(!same(json!("1"), json!(1)));
    // Two stored objects are never the same one.
    assert!(!same(json!({}), json!({})));
    assert!(!same(json!([]), json!([])));
}

#[test]
fn what_needs_no_redaction_decides_nothing() {
    let command = command(&action(json!({}))).unwrap().unwrap();
    assert_eq!(decide(&[], false, &command), Ok(vec![]));
    assert_eq!(decide(&[created(json!({}))], true, &command), Ok(vec![]));
    assert_eq!(after([event("closed", json!({}))]), Ok(vec![]));
    for other in [json!("acc_2"), json!(null)] {
        assert_eq!(over(&[created(json!({ "accountId": other }))]), Ok(vec![]));
    }
    // The action's own redaction is found before anything is folded.
    let done = event("display-name-redacted", json!({ "actionId": RCA }));
    assert_eq!(after([event("archived", json!({})), done]), Ok(vec![]));
    let another = event("display-name-redacted", json!({ "actionId": "rca_2" }));
    assert_eq!(after([another]).unwrap().len(), 2);
}

#[test]
fn a_stored_payload_that_is_no_object_quarantines_before_anything_else() {
    let command = command(&action(json!({}))).unwrap().unwrap();
    let list = [created(json!({})), event("closed", json!([]))];
    for foreign in [false, true] {
        assert_eq!(decide(&list, foreign, &command), Err(Stop::Poison));
    }
}

#[test]
fn enforcement_history_folds_as_the_incumbents() {
    let suspended = |extra| enforced("suspended", extra);
    let request = json!({ "kind": "support-request", "supportRequestId": SUP });
    let kept = [
        vec![event("suspended", json!({}))],
        vec![
            event("suspended", json!({})),
            event("reactivated", json!({})),
        ],
        vec![suspended(json!({ "reference": request, "version": 1.0 }))],
        // The same action recorded twice changes nothing.
        vec![suspended(json!({})), suspended(json!({}))],
        vec![
            suspended(json!({})),
            enforced(
                "reactivated",
                json!({ "enforcementActionId": ENF2, "reason": "appeal-upheld" }),
            ),
        ],
        vec![
            event("badge-assigned", json!({ "badgeKey": "trusted-seller" })),
            event("badge-assigned", json!({})),
            event("badge-removed", json!({ "badgeKey": 4 })),
            event("founders-window-opened", json!({})),
        ],
    ];
    for events in kept {
        assert_eq!(after(events).unwrap().len(), 2);
    }
    assert_eq!(after([enforced("closed", json!({}))]), Ok(vec![]));
    let refused = [
        vec![event("archived", json!({}))],
        vec![event("suspended", json!({ "reason": "payment-risk" }))],
        vec![event("suspended", json!({ "enforcement": null }))],
        vec![suspended(json!({ "note": "" }))],
        vec![suspended(json!({ "version": 2 }))],
        vec![suspended(json!({ "version": "1" }))],
        vec![suspended(json!({ "enforcementActionId": "enf_1" }))],
        vec![suspended(json!({ "enforcementActionId": SUP }))],
        vec![suspended(json!({ "reason": "appeal-upheld" }))],
        vec![suspended(json!({ "reason": null }))],
        vec![suspended(json!({ "reference": {} }))],
        vec![suspended(
            json!({ "reference": { "kind": "order", "supportRequestId": SUP } }),
        )],
        vec![suspended(
            json!({ "reference": { "kind": "support-request", "supportRequestId": ENF } }),
        )],
        // An id used for another action, and actions the status does not allow.
        vec![
            suspended(json!({})),
            suspended(json!({ "reason": "payment-risk" })),
        ],
        vec![suspended(json!({})), enforced("reactivated", json!({}))],
        vec![
            suspended(json!({})),
            suspended(json!({ "enforcementActionId": ENF2 })),
        ],
        vec![enforced("reactivated", json!({}))],
        vec![
            enforced("closed", json!({})),
            enforced("closed", json!({ "enforcementActionId": ENF2 })),
        ],
    ];
    for events in refused {
        let shown = format!("{events:?}");
        assert_eq!(after(events), Err(Stop::Poison), "{shown}");
    }
}

#[test]
fn an_account_without_a_legal_name_quarantines_and_an_unread_badge_stalls() {
    let null = json!({ "name": null });
    assert_eq!(over(&[created(null.clone())]), Err(Stop::Poison));
    // Nothing is checked for a name the owner has changed since.
    let since = [
        created(null),
        fact(
            PROFILE_UPDATED,
            AFTER,
            json!({ "name": null, "displayName": "New" }),
        ),
    ];
    assert_eq!(over(&since), Ok(vec![]));
    for badge in [json!(null), json!(4)] {
        let badge = event("badge-assigned", json!({ "badgeKey": badge }));
        assert_eq!(after([badge]), Err(Stop::Unported));
    }
}
