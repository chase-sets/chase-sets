use super::*;

const AT: &str = "2026-12-01T00:00:00.000Z";
const STREAM: &str = "identity.account-acc_1";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: STREAM.into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn created() -> Fact {
    fact(CREATED, json!({ "accountId": "acc_1" }))
}

fn badge(kind: &str, key: &str) -> Fact {
    fact(kind, json!({ "badgeKey": key }))
}

/// A stored fact of the hold, as `source` recorded it.
fn hold(kind: &str, source: &str) -> Fact {
    fact(kind, json!({ "accountId": "acc_1", "source": source }))
}

fn payload() -> Value {
    json!({
        "factSchemaVersion": 1, "accountId": "acc_1",
        "reason": "Migrated manual-payout-review badge",
        "source": "badge-migration", "sourceReference": "evt_9",
    })
}
#[test]
fn the_replay_matches_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let named = |within: &Value, list: &str| -> Value {
        let found: Vec<_> = within[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|entry| entry["projectionName"] == json!(PROJECTION))
            .collect();
        assert_eq!(found.len(), 1, "{list}");
        found[0].clone()
    };
    assert!(REPLAY.valid());
    let s = named(&contract, "runners");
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
    assert_eq!(s["eventTypes"], json!(REPLAY.event_types));
    assert_eq!(CHECKPOINT, format!("{PROJECTION}:{}:v1", REPLAY.source));
    assert_eq!(LEASE, format!("projection-group:settlement.{PROJECTION}"));
    let g = named(&context, "projectionGroups");
    assert!(g.get("handlerKind").is_none());
    assert_eq!(g["sideEffectOnly"], json!(true));
    assert_eq!(g["resetStrategy"], json!("replay-only"));
    assert_eq!(g["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(g["sourceContextNames"], json!([REPLAY.source]));
    assert!(g.get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. A change to a rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let accounts = include_str!("../../../../../../../identity/features/accounts/domain/domain.ts");
    let pins = [
        (
            include_str!("../../payout-review-hold-migration.ts"),
            "",
            "",
            0x495e_fffd_2841_b2cb,
        ),
        (
            include_str!("../../../../api/payout-review-hold-runtime.ts"),
            "",
            "",
            0xb33a_2953_5393_4c64,
        ),
        (
            include_str!("../../../../domain/payout-review-hold.ts"),
            "",
            "",
            0xdfea_529b_62b6_e077,
        ),
        (
            include_str!(
                "../../../../../../../../contracts/event-core/payout-review-hold-facts.ts"
            ),
            "",
            "",
            0x9176_9bb4_4000_a722,
        ),
        (
            include_str!("../../../../../../../../contracts/event-core/stream-id.ts"),
            "",
            "",
            0x550d_8799_6e62_3ed2,
        ),
        (
            include_str!(
                "../../../../../../../identity/support/runtime-support/payout-review-badge.ts"
            ),
            "",
            "",
            0xf2d5_6aa4_efbd_218c,
        ),
        (
            include_str!("../../../../../../../identity/features/accounts/api/runtime.ts"),
            "function createAccountAggregate(",
            "export function createAccountRuntime(",
            0xa009_63cd_8212_e09a,
        ),
        (
            accounts,
            "export const initialAccountState",
            "export const accountBadgeKeys",
            0xee7c_6f71_4a7b_6dcf,
        ),
        (
            accounts,
            "export const evolveAccount:",
            "function requireCreatedAccount(",
            0xb944_160f_bc1d_710e,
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
fn either_change_of_the_payout_review_badge_names_its_account() {
    for kind in EVENT_TYPES {
        assert_eq!(account(&badge(kind, BADGE)), Ok(Some("acc_1")));
        for other in ["trusted-seller", "Manual-payout-review", ""] {
            assert_eq!(account(&badge(kind, other)), Ok(None));
        }
        for unread in [json!({}), json!({ "badgeKey": [BADGE] })] {
            assert_eq!(account(&fact(kind, unread)), Ok(None));
        }
        for payload in [json!([]), json!("text"), Value::Null] {
            assert_eq!(account(&fact(kind, payload)), Err(Stop::Data));
        }
        // Another badge on any stream is passed by before the stream is read.
        let mut elsewhere = badge(kind, BADGE);
        elsewhere.stream = "identity.profile-acc_1".into();
        assert_eq!(account(&elsewhere), Err(Stop::Poison));
        elsewhere.payload = json!({ "badgeKey": "trusted-seller" });
        assert_eq!(account(&elsewhere), Ok(None));
    }
    assert_eq!(account(&fact(CREATED, json!([]))), Ok(None));
}

#[test]
fn the_badge_is_the_one_the_account_carries_now() {
    let on = || badge(ASSIGNED, BADGE);
    let off = || badge(REMOVED, BADGE);
    for (case, (events, expected)) in [
        (vec![created()], false),
        (vec![created(), on()], true),
        (vec![created(), on(), on(), off()], false),
        (vec![created(), on(), off(), on()], true),
        (vec![created(), off()], false),
        (
            vec![created(), on(), badge(REMOVED, "trusted-seller")],
            true,
        ),
        (vec![created(), badge(ASSIGNED, "trusted-seller")], false),
        // A second creation starts the account over.
        (vec![created(), on(), created()], false),
        (vec![on(), created(), on()], true),
    ]
    .into_iter()
    .enumerate()
    {
        assert_eq!(badged(&events), Ok(expected), "case {case}");
    }
    for kind in ELSEWHERE {
        let events = [created(), on(), fact(kind, json!({}))];
        assert_eq!(badged(&events), Ok(true), "{kind}");
    }
}

#[test]
fn an_account_without_a_readable_badge_is_unavailable() {
    let on = || badge(ASSIGNED, BADGE);
    assert_eq!(badged(&[]), Err(Stop::Unavailable));
    assert_eq!(badged(&[on()]), Err(Stop::Unavailable));
    for blank in [
        json!({}),
        json!({ "accountId": "" }),
        json!({ "accountId": 0 }),
    ] {
        let events = [created(), fact(CREATED, blank), on()];
        assert_eq!(badged(&events), Err(Stop::Unavailable));
    }
    let odd = fact("identity.account.merged", json!({}));
    assert_eq!(badged(&[created(), on(), odd]), Err(Stop::Unavailable));
}

#[test]
fn a_hold_is_brought_to_the_badge() {
    let decided = |history: &[Fact], badged| decide(history, "acc_1", badged, "evt_9");
    let placed = || hold(PLACED, MIGRATION);
    let released = || hold(RELEASED, MIGRATION);
    assert_eq!(decided(&[], true), Ok(Some((PLACED, payload()))));
    assert_eq!(decided(&[], false), Ok(None));
    assert_eq!(decided(&[placed()], true), Ok(None));
    assert_eq!(decided(&[placed()], false), Ok(Some((RELEASED, payload()))));
    let ended = [placed(), released()];
    assert_eq!(decided(&ended, false), Ok(None));
    assert_eq!(decided(&ended, true), Ok(Some((PLACED, payload()))));
    // Any other fact of the hold leaves it inactive.
    let other = [
        placed(),
        hold("settlement.payout-review-hold.noted", MIGRATION),
    ];
    assert_eq!(decided(&other, false), Ok(None));
    assert_eq!(decided(&other, true), Ok(Some((PLACED, payload()))));
}

#[test]
fn a_hold_an_operator_or_a_risk_alert_ever_decided_is_left_alone() {
    let sources = [
        json!("operator"),
        json!("risk-alert"),
        json!(5),
        Value::Null,
    ];
    for source in sources {
        for kind in [PLACED, RELEASED] {
            let theirs = || fact(kind, json!({ "accountId": 5, "source": source }));
            let since = [theirs(), hold(PLACED, MIGRATION)];
            for badged in [true, false] {
                assert_eq!(decide(&[theirs()], "acc_1", badged, "evt_9"), Ok(None));
                assert_eq!(decide(&since, "acc_1", badged, "evt_9"), Ok(None));
            }
        }
    }
    let unsourced = [fact(PLACED, json!({ "accountId": "acc_1" }))];
    assert_eq!(decide(&unsourced, "acc_1", false, "evt_9"), Ok(None));
}

#[test]
fn a_hold_kept_for_another_account_quarantines_only_what_would_change_it() {
    let kept = |account: Value| {
        let mut row = hold(PLACED, MIGRATION);
        row.payload["accountId"] = account;
        [row]
    };
    for odd in [json!("acc_2"), json!("acc_1 "), json!(5), json!(["acc_1"])] {
        let history = kept(odd);
        assert_eq!(decide(&history, "acc_1", false, "evt_9"), Err(Stop::Poison));
        assert_eq!(decide(&history, "acc_1", true, "evt_9"), Ok(None));
    }
    let nobody = kept(Value::Null);
    assert_eq!(
        decide(&nobody, "acc_1", false, "evt_9"),
        Ok(Some((RELEASED, payload())))
    );
    let absent = [fact(PLACED, json!({ "source": MIGRATION }))];
    assert_eq!(decide(&absent, "acc_1", false, "evt_9"), Err(Stop::Poison));
}

#[test]
fn the_hold_is_named_and_recorded_for_the_trimmed_account() {
    assert_eq!(
        stream(" acc_1\u{feff}"),
        Ok("settlement.payout-review-hold-acc_1".into())
    );
    for blank in ["", " \u{2003}"] {
        assert_eq!(stream(blank), Err(Stop::Poison));
    }
    let spaced = decide(&[], " acc_1", true, " evt_9 ");
    assert_eq!(spaced, Ok(Some((PLACED, payload()))));
    assert_eq!(decide(&[], "acc_1", true, " "), Err(Stop::Poison));
    // The fold's own account is the trimmed one, which is not this one.
    let history = [hold(PLACED, MIGRATION)];
    assert_eq!(
        decide(&history, " acc_1", false, "evt_9"),
        Err(Stop::Poison)
    );
}
