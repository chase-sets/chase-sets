use super::*;
use serde_json::json;

const ENF: &str = "enf_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const SUP: &str = "sup_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const LEA: &str = "lea_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const RCA: &str = "rca_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const RPT: &str = "rpt_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ACCOUNT: &str = "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const AT: &str = "2026-12-01T00:00:00.000Z";

fn stored(kind: &str, stream: &str, version: i64, payload: Value) -> Result<Option<Action>, Stop> {
    action(&Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    })
}

fn account(kind: &str, payload: Value) -> Result<Option<Action>, Stop> {
    stored(kind, &format!("identity.account-{ACCOUNT}"), 2, payload)
}

fn listing(kind: &str, payload: Value) -> Result<Option<Action>, Stop> {
    stored(kind, "marketplace.listing-lst_1", 4, payload)
}

fn enforcement(kind: &str) -> Value {
    let reason = if kind == REACTIVATED {
        "appeal-upheld"
    } else {
        "policy-violation"
    };
    json!({ "version": 1, "enforcementActionId": ENF, "reason": reason, "reference": null })
}

fn listing_enforcement(source: &str, source_action: &str) -> Value {
    json!({
        "version": 1,
        "listingEnforcementActionId": LEA,
        "accountId": ACCOUNT,
        "source": source,
        "sourceActionId": source_action,
        "occurredAt": AT,
    })
}

fn operator() -> Value {
    json!({ "listingEnforcement": listing_enforcement("operator-unlist", RCA) })
}

fn automatic() -> Value {
    json!({
        "reportId": RPT,
        "reportCount": 3,
        "threshold": 3,
        "autoUnlistedAt": AT,
        "listingEnforcement": listing_enforcement("automatic-report-threshold", RPT),
    })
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

#[test]
fn an_account_enforcement_names_its_action_and_the_streams_account() {
    for kind in ACCOUNTS_EVENT_TYPES {
        assert_eq!(
            account(kind, json!({ "enforcement": enforcement(kind) })),
            Ok(Some(Action {
                id: ENF.into(),
                owner: ACCOUNT.into(),
                source: kind.into(),
                stream: format!("identity.account-{ACCOUNT}"),
                version: 2,
            })),
            "{kind}"
        );
        // Exactly empty data predates enforcement records.
        assert_eq!(account(kind, json!({})), Ok(None), "{kind}");
    }
}

#[test]
fn a_listing_removal_names_its_action_and_the_record_s_account() {
    for (kind, payload) in [
        (OPERATOR_UNLISTED, operator()),
        (AUTO_UNLISTED, automatic()),
    ] {
        assert_eq!(
            listing(kind, payload),
            Ok(Some(Action {
                id: LEA.into(),
                owner: ACCOUNT.into(),
                source: kind.into(),
                stream: "marketplace.listing-lst_1".into(),
                version: 4,
            })),
            "{kind}"
        );
    }
    // An automatic removal without a record is historical, whatever else it holds.
    for payload in [
        with(automatic(), "listingEnforcement", None),
        json!({}),
        json!({ "autoUnlistedAt": { "a": 1 }, "other": [1] }),
    ] {
        assert_eq!(listing(AUTO_UNLISTED, payload), Ok(None));
    }
    assert_eq!(listing(OPERATOR_UNLISTED, json!({})), Err(Stop::Poison));
}

#[test]
fn every_reason_is_accepted_only_by_its_own_facts() {
    let accepted = |kind: &str, reason: &str| {
        let record = with(enforcement(kind), "reason", Some(json!(reason)));
        account(kind, json!({ "enforcement": record })).is_ok()
    };
    for kind in ACCOUNTS_EVENT_TYPES {
        for reason in REASONS.into_iter().chain(REVERSAL_REASONS) {
            let own: &[&str] = if kind == REACTIVATED {
                &REVERSAL_REASONS
            } else {
                &REASONS
            };
            assert_eq!(
                accepted(kind, reason),
                own.contains(&reason),
                "{kind} {reason}"
            );
        }
        assert!(!accepted(kind, "other"), "{kind}");
    }
}

#[test]
fn a_malformed_account_enforcement_quarantines_the_stream() {
    for kind in ACCOUNTS_EVENT_TYPES {
        let record = |key: &str, value: Option<Value>| {
            account(
                kind,
                json!({ "enforcement": with(enforcement(kind), key, value) }),
            )
        };
        for key in ["version", "enforcementActionId", "reason", "reference"] {
            assert_eq!(record(key, None), Err(Stop::Poison), "{kind} {key}");
        }
        for (key, value) in [
            ("version", json!(2)),
            ("version", json!("1")),
            ("version", json!(true)),
            ("enforcementActionId", json!(LEA)),
            ("enforcementActionId", json!(ENF.to_lowercase())),
            ("enforcementActionId", json!("enf_1")),
            ("enforcementActionId", json!(null)),
            ("reason", json!(null)),
            ("reference", json!("sup_1")),
            ("reference", json!([])),
            ("reference", json!({})),
            ("reference", json!({ "kind": "support-request" })),
            (
                "reference",
                json!({ "kind": "other", "supportRequestId": SUP }),
            ),
            (
                "reference",
                json!({ "kind": "support-request", "supportRequestId": "sup_1" }),
            ),
            (
                "reference",
                json!({ "kind": "support-request", "supportRequestId": SUP, "x": 1 }),
            ),
            ("extra", json!(null)),
        ] {
            assert_eq!(
                record(key, Some(value.clone())),
                Err(Stop::Poison),
                "{kind} {key} {value}"
            );
        }
        // The version is read as a JavaScript number, and a full reference is accepted.
        assert!(matches!(record("version", Some(json!(1.0))), Ok(Some(_))));
        for request in [SUP, "sup_0123456789abcdef0123456789", "sup_seed_case_1"] {
            let reference = json!({ "kind": "support-request", "supportRequestId": request });
            assert!(
                matches!(record("reference", Some(reference)), Ok(Some(_))),
                "{request}"
            );
        }
        for payload in [
            json!({ "enforcement": null }),
            json!({ "enforcement": [] }),
            json!({ "reason": "policy-violation" }),
            json!({ "enforcement": enforcement(kind), "extra": null }),
        ] {
            assert_eq!(
                account(kind, payload.clone()),
                Err(Stop::Poison),
                "{kind} {payload}"
            );
        }
    }
}

#[test]
fn an_action_must_be_attributed_completely() {
    let suspended = |stream: &str, version: i64| {
        stored(
            SUSPENDED,
            stream,
            version,
            json!({ "enforcement": enforcement(SUSPENDED) }),
        )
    };
    // A seeded account is a valid owner.
    let seeded = suspended("identity.account-acc_seed_dormant", 1)
        .unwrap()
        .unwrap();
    assert_eq!(seeded.owner, "acc_seed_dormant");
    for stream in [
        "identity.account-",
        "identity.account-acc_",
        "identity.account-acc_1 ",
        "identity.account-acc_1\u{feff}",
        "identity.account-usr_1",
        "identity.user-acc_1",
    ] {
        assert_eq!(suspended(stream, 1), Err(Stop::Poison), "{stream}");
    }
    let whole = format!("identity.account-{ACCOUNT}");
    for version in [0, -1, MAX_SAFE_INTEGER + 1] {
        assert_eq!(suspended(&whole, version), Err(Stop::Poison), "{version}");
    }
    assert!(suspended(&whole, MAX_SAFE_INTEGER).is_ok());
    for (kind, payload) in [
        (OPERATOR_UNLISTED, operator()),
        (AUTO_UNLISTED, automatic()),
    ] {
        for stream in ["marketplace.listing-", "marketplace.offer-lst_1"] {
            assert_eq!(
                stored(kind, stream, 1, payload.clone()),
                Err(Stop::Poison),
                "{stream}"
            );
        }
        for owner in ["usr_1", "acc_"] {
            let mut other = payload.clone();
            other["listingEnforcement"]["accountId"] = json!(owner);
            assert_eq!(listing(kind, other), Err(Stop::Poison), "{kind} {owner}");
        }
        let mut other = payload.clone();
        other["listingEnforcement"]["listingEnforcementActionId"] = json!(ENF);
        assert_eq!(listing(kind, other), Err(Stop::Poison), "{kind}");
    }
}

/// An enforcement time only this port cannot place stalls; one the incumbent
/// refuses quarantines.
#[test]
fn a_time_outside_the_ported_years_stalls() {
    let at = |time: &str| {
        let mut payload = operator();
        payload["listingEnforcement"]["occurredAt"] = json!(time);
        listing(OPERATOR_UNLISTED, payload)
    };
    assert_eq!(at("0999-12-01T00:00:00.000Z"), Err(Stop::Time));
    assert_eq!(at("yesterday"), Err(Stop::Poison));
}

#[test]
fn other_types_are_unread_and_a_payload_that_is_no_object_stalls() {
    assert_eq!(account("identity.account.created", json!(1)), Ok(None));
    for payload in [json!(null), json!([]), json!("x")] {
        assert_eq!(
            account(SUSPENDED, payload.clone()),
            Err(Stop::Data),
            "{payload}"
        );
        assert_eq!(listing(AUTO_UNLISTED, payload), Err(Stop::Data));
    }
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

/// The registry's own statements are the incumbent's text, and its handlers
/// and the readers they call are pinned, so a change to any of them fails
/// until the port is revisited.
#[test]
fn the_statements_and_readers_are_the_incumbents() {
    let projection = include_str!("../../projection.ts").replace("\r\n", "\n");
    let handlers = section(
        &projection,
        "const IDENTITY_SOURCES = [",
        "/**\n * Returns the typed action only for a present",
    );
    for sql in [INSERT_SQL, STORED_SQL] {
        assert_eq!(handlers.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    // The incumbent's marker writes the first tuple whole, because its page may
    // have rolled that back; a pass here has already committed it.
    assert!(handlers.contains(
        "ON CONFLICT (appealable_action_id) DO UPDATE SET conflict_state = 'conflicted'"
    ));
    assert_eq!(handlers.matches(".query").count(), 3);
    let sections = [
        (
            handlers,
            "const IDENTITY_SOURCES = [",
            None,
            (11628, 0x4f59_6e8f_0d25_fe58),
        ),
        (
            include_str!(
                "../../../../../../../contracts/event-core/public-event-payloads/identity.ts"
            ),
            "export const accountEnforcementReasonCodes = [",
            Some("export type AccountEnforcementReversalReasonCode"),
            (539, 0x0dd6_ea30_ca52_8d4b),
        ),
        (
            include_str!(
                "../../../../../../../contracts/event-core/public-event-payloads/marketplace.ts"
            ),
            "export const marketplaceListingEnforcementSources",
            Some("export type MarketplaceListingPriceTarget"),
            (11142, 0xbe9d_9b43_d67f_1a4e),
        ),
        (
            include_str!("../../../../../../../contracts/primitives/typed-ids.ts"),
            "export function parseTypedId",
            Some("export type EventId"),
            (1007, 0x245c_6d08_cc98_70df),
        ),
        (
            include_str!("../../../../../../../contracts/primitives/typed-ids.ts"),
            "export function parseSupportRequestId",
            Some("\n}\n"),
            (216, 0xb8f4_3e48_aa69_7ba7),
        ),
    ];
    for (source, from, to, expected) in sections {
        let source = source.replace("\r\n", "\n");
        let text = to.map_or(source.as_str(), |to| section(&source, from, to));
        assert_eq!(pin(text), expected, "{from} changed: revisit the port");
    }
}

const MEMBERS: [(Replay, u32, Option<&str>); 2] = [
    (ACCOUNTS, ACCOUNTS_ORDER, None),
    (LISTINGS, LISTINGS_ORDER, Some("when-mounted")),
];

/// Both handler sets are registered bare: this projection tells no page about
/// its writes, so the port sends no patch.
#[test]
fn the_handler_sets_publish_no_change() {
    let index = include_str!("../../../../../index.ts")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    for (replay, ..) in MEMBERS {
        let source = replay.source;
        let wired = format!(
            "\"{source}.{PROJECTION}\": () => buildAccountAppealInterestProjectionHandlers(services.db, \"{source}\"),"
        );
        assert_eq!(index.matches(&wired).count(), 1, "{source}");
    }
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

/// Platform Operations declares a replay-only group over the one table,
/// required during bootstrap, with Marketplace mounted only when present.
#[test]
fn the_context_declares_the_group_reset_and_tables() {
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
        panic!("one appeal interest group");
    };
    assert_eq!(
        group["sourceContextNames"],
        json!(MEMBERS.map(|(replay, ..)| replay.source))
    );
    assert_eq!(
        group["optionalSourceContextNames"],
        json!([LISTINGS.source])
    );
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    assert_eq!(group["requiredDuringBootstrap"], json!(true));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    let subscriptions = named("eventSubscriptions");
    assert_eq!(subscriptions.len(), MEMBERS.len());
    for (s, (replay, order, mount)) in subscriptions.iter().zip(MEMBERS) {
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
