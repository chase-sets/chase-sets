use super::*;
use crate::{
    health::*,
    liveness::{Authority, Heartbeat, evaluate, happened},
};
use chase_sets_channels_connection_runner::ACTIVATED;
use serde_json::{Value, json};

const SEEN: &str = "2026-10-07T12:00:00.000Z";
const DUE: &str = "2026-10-07T12:01:00.000Z";

fn at(instant: &str) -> i64 {
    millis(instant).unwrap()
}

fn revised() -> String {
    "b".repeat(64)
}

fn authority() -> Authority {
    Authority {
        connection: "connection_liveness".into(),
        status: "active".into(),
        pairing: Some("pair_first".into()),
        revision: 1,
        heartbeat: Some(Heartbeat {
            seen_ms: at(SEEN),
            window_seconds: 60,
            policy: "a".repeat(64),
        }),
    }
}

fn swept(authority: &Authority, open: Option<&Reason>, now: &str) -> Option<Observation> {
    evaluate(authority, open, at(now), &revised(), 1).unwrap()
}

fn failure() -> Observation {
    swept(&authority(), None, DUE).unwrap()
}

fn open() -> Reason {
    Reason::observe(None, &failure(), 1, &Policy::LAUNCH)
}

#[test]
fn a_late_connector_fails_once_for_each_window_it_missed() {
    assert_eq!(swept(&authority(), None, "2026-10-07T12:00:59.999Z"), None);
    assert_eq!(
        serde_json::to_value(failure()).unwrap(),
        json!({
            "schemaVersion": "ChannelHealthObservation/v1",
            "sourceKind": "connector-liveness",
            "sourceWorkId": format!(r#"["connector-liveness","connection_liveness","pair_first",1,"{}"]"#, "a".repeat(64)),
            "sourceAttempt": 1,
            "resultOrdinal": 1,
            "policyRevision": revised(),
            "evaluationGeneration": 1,
            "connectionId": "connection_liveness",
            "reasonCode": "connector-liveness",
            "fingerprint": "pair_first",
            "outcome": "failure",
            "occurredAt": DUE,
        })
    );
    let later = Observation {
        source_attempt: 2,
        occurred_at: "2026-10-07T12:02:00.000Z".into(),
        ..failure()
    };
    let late = swept(&authority(), None, "2026-10-07T12:02:30.000Z");
    assert_eq!(late, Some(later));
}

#[test]
fn an_open_reason_closes_by_its_own_opening() {
    let heartbeat = Heartbeat {
        seen_ms: at("2026-10-07T13:00:00.000Z"),
        window_seconds: 60,
        policy: "c".repeat(64),
    };
    // Resumed, then superseded, then removed.
    for (pairing, ordinal) in [(Some("pair_first"), 2), (Some("pair_second"), 3), (None, 4)] {
        let changed = Authority {
            pairing: pairing.map(Into::into),
            revision: 9,
            heartbeat: Some(heartbeat.clone()),
            ..authority()
        };
        let closing = Observation {
            outcome: Outcome::Success,
            result_ordinal: ordinal,
            ..failure()
        };
        for now in [DUE, "2030-01-01T00:00:00.000Z"] {
            assert_eq!(swept(&changed, Some(&open()), now), Some(closing.clone()));
        }
    }
    // One the connector has not polled since.
    for now in [SEEN, DUE, "2030-01-01T00:00:00.000Z"] {
        assert_eq!(swept(&authority(), Some(&open()), now), None);
    }
}

#[test]
fn a_connection_without_a_served_poll_is_not_late() {
    let unserved = Authority {
        heartbeat: None,
        ..authority()
    };
    let unpaired = Authority {
        pairing: None,
        ..unserved.clone()
    };
    for authority in [&unserved, &unpaired] {
        assert_eq!(swept(authority, None, "2026-10-07T13:00:00.000Z"), None);
    }
    for status in ["paused", "disconnected"] {
        let stopped = Authority {
            status: status.into(),
            ..unpaired.clone()
        };
        for open in [None, Some(&open())] {
            assert_eq!(swept(&stopped, open, DUE), None);
        }
    }
    // Setup may close a reason but opens none.
    let setup = Authority {
        status: "pending-setup".into(),
        ..authority()
    };
    assert_eq!(swept(&setup, None, DUE), None);
    let resumed = Authority {
        revision: 2,
        ..setup
    };
    let closing = swept(&resumed, Some(&open()), DUE).unwrap();
    assert_eq!(closing.result_ordinal, 2);
}

#[test]
fn an_observation_ahead_of_the_clock_waits() {
    assert_eq!(happened(&failure(), at(DUE)), Ok(true));
    assert_eq!(happened(&failure(), at(DUE) - 1), Ok(false));
}

#[test]
fn one_silent_window_fails_and_a_later_series_opens_the_next_generation() {
    let open = open();
    assert_eq!(
        serde_json::to_value(&open).unwrap(),
        json!({
            "reasonCode": "connector-liveness",
            "generation": 1,
            "fingerprint": "pair_first",
            "state": "failing",
            "consecutiveFailures": 1,
            "trailingFailures": 1,
            "opening": {
                "sourceWorkId": failure().source_work_id,
                "sourceAttempt": 1,
                "occurredAt": DUE,
            },
            "lastOccurredAt": DUE,
        })
    );
    let next = Authority {
        revision: 2,
        ..authority()
    };
    let success = swept(&next, Some(&open), DUE).unwrap();
    let closed = Reason::observe(Some(&open), &success, 1, &Policy::LAUNCH);
    assert_eq!(closed.state, State::Closed);
    assert_eq!((closed.generation, closed.consecutive_failures), (1, 0));
    assert_eq!(closed.opening, open.opening);
    let again = swept(&next, None, DUE).unwrap();
    assert_ne!(again.source_work_id, failure().source_work_id);
    let reopened = Reason::observe(Some(&closed), &again, 1, &Policy::LAUNCH);
    assert_eq!((reopened.generation, reopened.state), (2, State::Failing));
    assert_eq!(reopened.opening.source_work_id, again.source_work_id);
    // The same series again stays in its generation.
    let same = Reason::observe(Some(&closed), &failure(), 1, &Policy::LAUNCH);
    assert_eq!(same.generation, 1);
    // Another pairing's failure does not release the pause.
    let other = Observation {
        fingerprint: "pair_second".into(),
        ..failure()
    };
    let moved = Reason::observe(Some(&open), &other, 0, &Policy::LAUNCH);
    assert_eq!((moved.generation, moved.state), (2, State::Failing));
    assert_eq!(moved.consecutive_failures, 1);
}

fn polling(state: State, consecutive_failures: i64, trailing_failures: i64) -> Reason {
    Reason {
        reason_code: "polling".into(),
        generation: 1,
        fingerprint: "d".repeat(64),
        state,
        consecutive_failures,
        trailing_failures,
        opening: Opening {
            source_work_id: "e".repeat(64),
            source_attempt: 1,
            occurred_at: SEEN.into(),
        },
        last_occurred_at: SEEN.into(),
    }
}

#[test]
fn a_changed_policy_judges_only_a_degraded_reason_again() {
    let judged = |state, consecutive, trailing| {
        let reason = polling(state, consecutive, trailing);
        reason.evaluate(&Policy::LAUNCH).state
    };
    assert_eq!(judged(State::Degraded, 2, 4), State::Degraded);
    assert_eq!(judged(State::Degraded, 3, 0), State::Failing);
    assert_eq!(judged(State::Degraded, 0, 5), State::Failing);
    assert_eq!(judged(State::Closed, 9, 9), State::Closed);
    assert_eq!(judged(State::Failing, 0, 0), State::Failing);
}

#[test]
fn health_follows_from_its_reasons() {
    let closed = |code: &&str| Reason {
        reason_code: (*code).into(),
        ..polling(State::Closed, 0, 0)
    };
    let ordinary = REASONS.iter().filter(|code| **code != LIVENESS);
    let mut reasons: Vec<_> = ordinary.map(closed).collect();
    assert_eq!(rollup(&[]), "unknown");
    assert_eq!(rollup(&reasons[1..]), "unknown");
    assert_eq!(rollup(&reasons), "healthy");
    reasons[0].state = State::Degraded;
    assert_eq!(rollup(&reasons), "degraded");
    reasons.push(open());
    assert_eq!(rollup(&reasons), "failing");
}

#[test]
fn stored_reasons_are_read_as_the_incumbent_reads_them() {
    let read = |reasons: Value| Reason::list(&reasons.to_string());
    let stored = |reason: &Reason| serde_json::to_value(reason).unwrap();
    let both = [open(), polling(State::Degraded, 2, 0)];
    assert_eq!(read(json!(both)), Ok(both.to_vec()));
    assert_eq!(read(json!([])), Ok(vec![]));
    assert_eq!(read(json!([open(), open()])), Err(Invalid));
    assert_eq!(read(json!({})), Err(Invalid));
    let series = |heartbeat: i64| Series {
        connection: "connection_liveness".into(),
        pairing: "pair_first".into(),
        heartbeat,
        policy: "a".repeat(64),
    };
    let work = failure().source_work_id;
    assert_eq!(series(1).render(), work);
    assert_eq!(Series::parse(&work), Ok(series(1)));
    for text in [
        "a".repeat(64),
        series(0).render(),
        work.replace(',', ", "),
        work.replace(LIVENESS, "polling"),
        work.replace("pair_first", "pair first"),
        work.replace(&"a".repeat(64), "a"),
    ] {
        assert_eq!(Series::parse(&text), Err(Invalid), "{text}");
    }
    for (pointer, value) in [
        ("/fingerprint", json!("pair_other")),
        ("/reasonCode", json!("polling")),
        ("/reasonCode", json!("other")),
        ("/generation", json!(0)),
        ("/generation", json!(1.5)),
        ("/state", json!("open")),
        ("/consecutiveFailures", json!(-1)),
        ("/trailingFailures", json!(null)),
        ("/opening/sourceAttempt", json!(0)),
        ("/opening/occurredAt", json!("yesterday")),
        ("/lastOccurredAt", json!("")),
    ] {
        let mut changed = stored(&open());
        *changed.pointer_mut(pointer).unwrap() = value;
        assert_eq!(read(json!([changed])), Err(Invalid), "{pointer}");
    }
    for member in ["opening", "lastOccurredAt"] {
        let mut changed = stored(&open());
        changed.as_object_mut().unwrap().remove(member);
        assert_eq!(read(json!([changed])), Err(Invalid), "{member}");
    }
    let mut more = stored(&open());
    more["more"] = json!(1);
    assert_eq!(read(json!([more])), Err(Invalid));
}

/// The digests are recorded from `healthDigest`.
#[test]
fn work_and_what_failed_are_named_as_the_incumbent_names_them() {
    assert_eq!(
        health_digest(&json!(["ebay-credential-reason", "chn_1", 1])),
        "749a9412d63f11818e434367028aa8c8464ae6db64a2714f66756f72d58aa4bf"
    );
    let identity = include_str!("../../../domain/identity.ts");
    let rule = "return createHash(\"sha256\").update(JSON.stringify(value)).digest(\"hex\");";
    assert!(identity.contains(rule));
}

/// The digests are recorded from `healthDigest`.
#[test]
fn a_policy_s_revision_is_the_incumbent_s() {
    assert_eq!(
        revision(None, &Policy::LAUNCH),
        "9fa8a08c7f8cdbb68fe7a576a5345522a543b910e3b8b4a0dddc50181bb0a463"
    );
    let source = Source {
        document: "pol_\u{e9}\"1".into(),
        from: "2026-01-01T00:00:00.000Z".into(),
        until: None,
        updated: "2026-10-07T12:00:00.123Z".into(),
        event: "evt_1".into(),
    };
    let policy =
        json!({"failureBudgetCount": 2, "windowSeconds": 60, "consecutiveFailureThreshold": 1});
    assert_eq!(
        revision(Some(&source), &Policy::decode(policy).unwrap()),
        "8b9694116b728c4a0ca6382e1a660ce6d3bb3546083d1655aa06e9a18d57f523"
    );
}

#[test]
fn a_policy_out_of_its_range_is_refused() {
    let decode = |window: Value| {
        Policy::decode(json!({
            "windowSeconds": window,
            "consecutiveFailureThreshold": 3,
            "failureBudgetCount": 5,
        }))
    };
    assert_eq!(decode(json!(900)), Ok(Policy::LAUNCH));
    assert!(decode(json!(2_592_000)).is_ok());
    for window in [
        json!(0),
        json!(2_592_001),
        json!(1.5),
        json!("900"),
        json!(null),
    ] {
        assert_eq!(decode(window.clone()), Err(Invalid), "{window}");
    }
    for policy in [
        json!({}),
        json!([]),
        json!({"windowSeconds": 900, "consecutiveFailureThreshold": 3}),
        json!({"windowSeconds": 900, "consecutiveFailureThreshold": 3, "failureBudgetCount": 5, "more": 1}),
    ] {
        assert_eq!(Policy::decode(policy.clone()), Err(Invalid), "{policy}");
    }
}

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "channels.connection-chn_1".into(),
        version: 1,
        position: 1,
        kind: kind.into(),
        payload,
        recorded_at: SEEN.into(),
        occurred_at: SEEN.into(),
        trace_id: None,
    }
}

#[test]
fn a_connection_is_what_its_stream_says() {
    let connected = || {
        fact(
            CONNECTED,
            json!({
                "connectionId": "chn_1",
                "accountId": "acc_1",
                "providerKey": "tcgplayer",
                "environment": "production",
                "createdAt": SEEN,
            }),
        )
    };
    let activated = json!({
        "connectionId": "chn_1",
        "credentialReference": null,
        "bindings": [{"storageLocationId": "loc_1", "revision": 1}],
    });
    let only = |kind| fact(kind, json!({"connectionId": "chn_1"}));
    let mut history = vec![connected()];
    let mut then = |next: Option<Fact>| {
        history.extend(next);
        Connection::fold(&history).unwrap().status
    };
    assert_eq!(then(None), "pending-setup");
    assert_eq!(then(Some(fact(ACTIVATED, activated))), "active");
    assert_eq!(then(Some(only(PAUSED))), "paused");
    assert_eq!(then(Some(only(RESUMED))), "active");
    assert_eq!(then(Some(only(DISCONNECTED))), "disconnected");
    let whole = Connection::fold(&history).unwrap();
    assert_eq!((&*whole.id, &*whole.account), ("chn_1", "acc_1"));
    for refused in [
        vec![],
        vec![only(PAUSED)],
        vec![connected(), only("channels.connection.renamed")],
        vec![connected(), fact(PAUSED, json!({}))],
        vec![connected(), fact(PAUSED, json!([]))],
    ] {
        assert_eq!(Connection::fold(&refused), Err(Invalid));
    }
}

fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// The one section of a source from a declaration up to a later one.
fn section<'a>(source: &'a str, from: &str, to: &str) -> &'a str {
    assert_eq!(source.matches(from).count(), 1, "{from}");
    let start = source.find(from).unwrap();
    let length = source[start..].find(to).unwrap();
    &source[start..start + length]
}

const SWEEP_TS: &str = include_str!("../../connector-liveness.ts");
const POLICY_TS: &str = include_str!("../../policy.ts");
const RUNTIME_TS: &str = include_str!("../../runtime.ts");
const FEED_TS: &str = include_str!("../../../../connector-feed/read-model/liveness.ts");
const ATTENTION_TS: &str = include_str!("../../../../connection-attention/api/lifecycle.ts");

/// What this port copies in Rust. A change to any of it fails here until the
/// port has been looked at again.
#[test]
fn the_incumbent_s_code_is_the_code_this_port_follows() {
    let codecs = include_str!("../../../domain/codecs.ts");
    let sections = [
        ("the sweep", SWEEP_TS),
        ("the policy's resolver", POLICY_TS),
        ("the policy", include_str!("../../../domain/policy.ts")),
        ("the reducer", include_str!("../../../domain/reducer.ts")),
        (
            "the evaluation",
            include_str!("../../../domain/connector-liveness.ts"),
        ),
        (
            "the codecs",
            section(
                codecs,
                "export function closed(",
                "export function decodeChannelHealthRead(",
            ),
        ),
        (
            "the transaction",
            section(
                RUNTIME_TS,
                "  async function transact<T>(",
                "  function read(",
            ),
        ),
        (
            "the submission",
            section(
                RUNTIME_TS,
                "  async function submitObservationInTransaction(",
                "async function persist(",
            ),
        ),
        (
            "a stale observation",
            &RUNTIME_TS[RUNTIME_TS.find("async function staleObservation(").unwrap()..],
        ),
        (
            "the authority",
            section(
                FEED_TS,
                "export async function readConnectorLivenessAuthorityInTransaction(",
                "export function createConnectorLivenessReader(",
            ),
        ),
        ("the attention", ATTENTION_TS),
    ];
    let pins = sections.map(|(name, text)| (name, text.len(), fnv(text)));
    assert_eq!(
        pins,
        [
            ("the sweep", 7598, 0xe089_ca42_4128_a88e),
            ("the policy's resolver", 1847, 0x0090_809a_0824_ff17),
            ("the policy", 813, 0x6f8d_ed4e_fb80_b9c4),
            ("the reducer", 4126, 0x08c7_3c4b_944e_6ba0),
            ("the evaluation", 2797, 0xd069_360f_3d52_0cc1),
            ("the codecs", 6044, 0x0bea_0515_9dff_333c),
            ("the transaction", 5446, 0x7d74_1249_c3f4_e9c3),
            ("the submission", 4368, 0xfcbb_cb1f_a738_7b3b),
            ("a stale observation", 685, 0xae0d_7c3d_5ed1_b5eb),
            ("the authority", 2046, 0xe003_60b9_a179_2072),
            ("the attention", 3994, 0x29ef_49a7_6e47_1f9f),
        ]
    );
}

#[cfg(feature = "native-postgres")]
mod statements {
    use super::*;
    use crate::postgres::*;
    use chase_sets_projection_runner::postgres::job::Job;

    const STORE_TS: &str = include_str!("../../../read-model/store.ts");

    /// A statement without its casts and line breaks. This port casts more,
    /// because its client binds a parameter by the type a statement gives it.
    fn bare(sql: &str) -> String {
        let words = sql.split_whitespace().collect::<Vec<_>>().join(" ");
        ["::text", "::timestamptz", "::jsonb"]
            .iter()
            .fold(words, |sql, cast| sql.replace(cast, ""))
    }

    /// The template literal that begins so in a source, found once.
    fn literal<'a>(source: &'a str, begins: &str) -> &'a str {
        let marker = format!("`{begins}");
        assert_eq!(source.matches(&marker).count(), 1, "{begins}");
        let start = source.find(&marker).unwrap() + 1;
        source[start..].split('`').next().unwrap()
    }

    #[test]
    fn are_the_incumbent_s() {
        for (native, incumbent) in [
            (
                CREATE_HEALTH,
                literal(RUNTIME_TS, "INSERT INTO channel_connection_health"),
            ),
            (
                RECORD,
                literal(RUNTIME_TS, "INSERT INTO channel_health_observations"),
            ),
            (ATTEMPTS, literal(RUNTIME_TS, "SELECT observation FROM")),
            (
                LATER_ATTEMPT,
                literal(RUNTIME_TS, "SELECT 1 FROM channel_health_observations"),
            ),
            (
                OPEN_ATTENTION,
                literal(ATTENTION_TS, "INSERT INTO channel_connection_attention"),
            ),
            (
                RESOLVE_ATTENTION,
                literal(ATTENTION_TS, "UPDATE channel_connection_attention"),
            ),
        ] {
            assert_eq!(bare(native), bare(incumbent));
        }
        let changed = literal(SWEEP_TS, "SELECT h.connection_id FROM");
        let beside = "h.connection_id <> ALL ($1)";
        let after = "h.connection_id > $1";
        assert_eq!(bare(CHANGED), bare(changed).replace(after, beside));
        let failures = literal(STORE_TS, "SELECT reason_code, reason_generation");
        assert_eq!(bare(FAILURES), bare(failures).replace(" AS failures", ""));
        // The row this port writes is locked, so its comparisons are not needed.
        let save = bare(literal(STORE_TS, "UPDATE channel_connection_health"));
        assert!(save.starts_with(&format!("{} AND policy_revision = $7", bare(SAVE_HEALTH))));
        for (source, quoted) in [
            (SWEEP_TS, LOCK_STREAM),
            (SWEEP_TS, OPENED_FOR),
            (FEED_TS, HAS_AUTHORITY),
            (FEED_TS, LOCK_CONNECTION),
            (POLICY_TS, LOCK_POLICY),
        ] {
            assert!(source.contains(&format!("\"{quoted}\"")), "{quoted}");
        }
        let event = "(SELECT h.event_id FROM platform_policy_document_history h WHERE h.document_id = d.document_id ORDER BY h.history_id DESC LIMIT 1)";
        assert!(bare(POLICY_SOURCE).contains(event));
        assert!(bare(POLICY_TS).contains(event));
    }

    #[test]
    fn list_as_many_late_connections_as_the_incumbent() {
        let incumbent = bare(literal(
            FEED_TS,
            "SELECT ${columns} FROM channel_connector_liveness_authority a\n     JOIN",
        ));
        let (filter, order) = bare(LATE)
            .split_once(" AND NOT EXISTS (")
            .map(|(filter, rest)| {
                let order = rest.split_once("ORDER BY").unwrap().1.to_owned();
                (filter.split_once(" FROM ").unwrap().1.to_owned(), order)
            })
            .unwrap();
        assert!(incumbent.contains(&filter), "{filter}");
        assert!(incumbent.ends_with(&order.replace("$2", "$4")), "{order}");
        let jobs = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
        let sweep = section(
            jobs,
            "export function createChannelsConnectorLivenessSweepRunners(",
            "export function createChannelsEbayListingCheckRunners(",
        );
        assert!(sweep.contains(&format!("limit: {LIMIT},")));
        let name = <ConnectorLiveness as Job>::SCHEDULE.name;
        assert!(sweep.contains(&format!("\"{name}\"")));
    }
}
