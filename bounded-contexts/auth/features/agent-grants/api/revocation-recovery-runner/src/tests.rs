use super::*;
use crate::epoch::{Consumer, Entry, Guard, Journal, Source, blocked_record};

const AT: &str = "2026-12-24T12:00:00.000Z";
const OPERATION: &str = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

fn payload() -> Value {
    json!({
        "operationId": OPERATION,
        "accountId": "acc_1",
        "grantId": "gnt_1",
        "revokedAt": AT,
        "reason": "token_revocation",
        "provenance": "token",
    })
}

fn event(version: i64, kind: &str, payload: Value) -> Stored {
    Stored {
        version,
        kind: kind.into(),
        payload,
        tenant: "tnt_1".into(),
        user: "usr_1".into(),
        account: "acc_1".into(),
    }
}

fn history(phases: usize) -> Vec<Stored> {
    Phase::ALL[..phases]
        .iter()
        .enumerate()
        .map(|(at, phase)| event(at as i64 + 1, phase.kind(), payload()))
        .collect()
}

fn read(history: &[Stored]) -> Result<Option<Revocation>, Refused> {
    Revocation::read(history, "acc_1", "gnt_1")
}

#[test]
fn a_revocation_is_as_far_as_its_last_event_and_keeps_whom_it_is_for() {
    assert_eq!(read(&[]), Ok(None));
    for (at, phase) in Phase::ALL.into_iter().enumerate() {
        let found = read(&history(at + 1)).unwrap().unwrap();
        assert_eq!((found.phase, found.payload()), (phase, payload()));
        assert_eq!((&*found.tenant, &*found.user), ("tnt_1", "usr_1"));
    }
    assert_eq!(Phase::Completed.next(), None);
    let mut untold = history(2);
    for event in &mut untold {
        event.payload["reason"] = Value::Null;
    }
    assert_eq!(read(&untold).unwrap().unwrap().reason, None);
}

#[test]
fn a_history_the_incumbent_would_not_have_written_is_refused() {
    let refused = |change: &dyn Fn(&mut Vec<Stored>)| {
        let mut history = history(3);
        change(&mut history);
        assert_eq!(read(&history), Err(Refused), "{history:?}");
    };
    refused(&|h| h[1].version = 3);
    refused(&|h| h.swap(1, 2));
    refused(&|h| h[2].kind = Phase::Completed.kind().into());
    refused(&|h| h[2].account = "acc_2".into());
    refused(&|h| h[2].tenant = "tnt_2".into());
    refused(&|h| h[2].payload["revokedAt"] = json!("2026-12-24T12:00:00.001Z"));
    refused(&|h| {
        *h = history(5);
        h.push(event(6, Phase::Completed.kind(), payload()));
    });
    // What every event says must itself be a revocation of this grant.
    for (field, value) in [
        ("operationId", json!("op_1")),
        ("operationId", Value::Null),
        ("accountId", json!("acc_2")),
        ("grantId", json!("gnt_2")),
        ("revokedAt", json!("2026-12-24T12:00:00Z")),
        ("revokedAt", json!("2026-02-30T12:00:00.000Z")),
        ("reason", json!("")),
        ("reason", json!("r".repeat(129))),
        ("reason", json!(1)),
        ("provenance", json!("operator")),
        ("extra", json!(1)),
    ] {
        refused(&|h| h.iter_mut().for_each(|e| e.payload[field] = value.clone()));
    }
    refused(&|h| {
        for event in h {
            event.payload.as_object_mut().unwrap().remove("reason");
        }
    });
}

#[test]
fn a_revoked_grant_without_a_record_is_adopted_for_nobody_in_particular() {
    let adopt = |operation: &str, at: &str, reason: Option<&str>| {
        let (operation, at) = (operation.to_owned(), at.to_owned());
        Revocation::adopt("acc_1", "gnt_1", operation, at, reason.map(str::to_owned))
    };
    let adopted = adopt(OPERATION, AT, None).unwrap();
    assert_eq!(
        (adopted.phase, &*adopted.provenance),
        (Phase::Admitted, "adoption")
    );
    assert_eq!((&*adopted.tenant, &*adopted.user), ADOPTED_FOR);
    assert_eq!(adopted.payload()["reason"], Value::Null);
    // It is never recorded unless it can be read back.
    assert_eq!(
        adopt(OPERATION, "2026-12-24 12:00:00+00", None),
        Err(Refused)
    );
    assert_eq!(adopt("op_1", AT, None), Err(Refused));
    // Whatever text the grant holds, the reason on record is one that can be read back.
    let (most, face) = ("r".repeat(REASON), "\u{1f600}");
    for (held, kept) in [
        ("token_revocation", Some("token_revocation")),
        ("", None),
        (" \n\t\u{a0}\u{feff}", None),
        (" padded ", Some(" padded ")),
        (&*most, Some(&*most)),
        (&*format!("{most}r"), Some(&*most)),
        // A character of two units is kept whole or not at all.
        (
            &*format!("{}{face}", &most[2..]),
            Some(&*format!("{}{face}", &most[2..])),
        ),
        (&*format!("{}{face}rest", &most[1..]), Some(&most[1..])),
    ] {
        let adopted = adopt(OPERATION, AT, Some(held)).unwrap();
        assert_eq!(adopted.reason.as_deref(), kept, "{held:?}");
        let admitted = Stored {
            tenant: ADOPTED_FOR.0.into(),
            user: ADOPTED_FOR.1.into(),
            ..event(1, Phase::Admitted.kind(), adopted.payload())
        };
        assert_eq!(read(&[admitted]), Ok(Some(adopted)));
    }
}

/// The digest is what Node makes of the same two ids.
#[test]
fn the_streams_are_named_as_the_incumbent_names_them() {
    let digest = digest("acc_1", "gnt_\"\u{e9}\u{1f600}");
    assert_eq!(
        digest,
        "550403e4032ba50e4e6d416581c3f3b859232d6f6dc1f6dad345027b7bb40cac"
    );
    let found = read(&history(1)).unwrap().unwrap();
    let digest = super::digest("acc_1", "gnt_1");
    assert_eq!(
        found.stream(),
        format!("identity.agent-grant-revocation-{digest}")
    );
    assert_eq!(
        found.cleanup_stream(),
        format!("payments.agent-grant-cleanup-{digest}")
    );
}

#[test]
fn only_a_cleanup_of_this_very_revocation_counts() {
    let found = read(&history(2)).unwrap().unwrap();
    let done = event(1, CLEANED, found.cleanup());
    assert_eq!(found.cleaned(&[]), Ok(false));
    assert_eq!(found.cleaned(std::slice::from_ref(&done)), Ok(true));
    // Whoever recorded it does not matter, unlike the tenant and the account.
    let user = "usr_2".to_owned();
    assert_eq!(
        found.cleaned(&[Stored {
            user,
            ..done.clone()
        }]),
        Ok(true)
    );
    let mut other = found.cleanup();
    other["operationId"] = json!("3f2504e0-4f89-41d3-9a0c-0305e82c3302");
    for wrong in [
        vec![event(1, CLEANED, other)],
        vec![event(2, CLEANED, found.cleanup())],
        vec![event(1, PUBLISHED, found.cleanup())],
        vec![Stored {
            tenant: "tnt_2".into(),
            ..done.clone()
        }],
        vec![Stored {
            account: "acc_2".into(),
            ..done.clone()
        }],
        vec![done.clone(), done.clone()],
    ] {
        assert_eq!(found.cleaned(&wrong), Err(Refused), "{wrong:?}");
    }
    let nobody = Revocation {
        user: String::new(),
        ..found
    };
    assert_eq!(nobody.cleaned(&[]), Err(Refused));
}

fn proof() -> Value {
    let (commit, digest) = ("a".repeat(40), format!("sha256:{}", "b".repeat(64)));
    let replica = |id: &str, uid: &str, role: &str| {
        json!({
            "id": id, "uid": uid, "role": role,
            "commit": commit, "digest": digest, "supportVersion": 1,
        })
    };
    json!({
        "environment": "staging",
        "namespace": "chase-sets",
        "releaseCommit": commit,
        "imageDigest": digest,
        "evidenceId": "run/1",
        "fenceId": "fence:1",
        "capturedAt": AT,
        "expectedReplicas": ["worker-1", "api-1"],
        "replicas": [
            replica("api-1", "uid-a", "platform-api"),
            replica("worker-1", "uid-w", "platform-worker"),
        ],
    })
}

fn release(proof: Value) -> Stored {
    let digest = hash(&[&js::identity(&proof)]);
    let payload = json!({
        "supportVersion": 1,
        "proof": proof,
        "proofDigest": digest,
        "reconciledDormantRequests": 0,
    });
    event(1, ACTIVATED, payload)
}

#[test]
fn recovery_is_on_only_with_a_proof_that_holds() {
    let on = release(proof());
    assert_eq!(activated(&[]), Ok(false));
    assert_eq!(activated(std::slice::from_ref(&on)), Ok(true));
    // What Node makes of the same proof (`revocationActivationProofDigest`).
    assert_eq!(
        on.payload["proofDigest"],
        "12dc84d2a9bd4acc14dd88c52159e78e1d3aeae4479b89e207de382256d74239"
    );
    assert_eq!(activated(&[on.clone(), on.clone()]), Err(Refused));
    let refused = |change: &dyn Fn(&mut Stored)| {
        let mut event = on.clone();
        change(&mut event);
        assert_eq!(activated(&[event.clone()]), Err(Refused), "{event:?}");
    };
    refused(&|e| e.version = 2);
    refused(&|e| e.kind = CLEANED.into());
    refused(&|e| e.payload["supportVersion"] = json!(2));
    refused(&|e| e.payload["reconciledDormantRequests"] = json!(-1));
    refused(&|e| e.payload["proofDigest"] = json!("0".repeat(64)));
    refused(&|e| e.payload["proof"]["fenceId"] = json!("fence:2"));
    refused(&|e| e.payload["extra"] = json!(1));
    // Each with a digest that fits, so that only the proof itself is wrong.
    for (at, value) in [
        ("/environment", json!("preview")),
        ("/namespace", json!("chase sets")),
        ("/evidenceId", json!("")),
        ("/fenceId", json!("f".repeat(257))),
        ("/releaseCommit", json!("A".repeat(40))),
        ("/imageDigest", json!("b".repeat(64))),
        ("/capturedAt", json!("2026-12-24")),
        ("/expectedReplicas", json!([])),
        ("/expectedReplicas", json!(["api-1", "api-1"])),
        ("/expectedReplicas", json!(["api-1", "worker-2"])),
        ("/replicas/0/id", json!("worker-1")),
        ("/replicas/0/uid", json!("uid-w")),
        ("/replicas/0/uid", json!("uid_a")),
        ("/replicas/0/role", json!("platform-worker")),
        ("/replicas/0/commit", json!("c".repeat(40))),
        ("/replicas/0/digest", json!("sha256:")),
        ("/replicas/0/supportVersion", json!(2)),
        ("/replicas/0", json!("api-1")),
        ("/replicas", json!([])),
    ] {
        let mut proof = proof();
        *proof.pointer_mut(at).unwrap() = value;
        assert_eq!(
            activated(&[release(proof.clone())]),
            Err(Refused),
            "{proof}"
        );
    }
}

#[test]
fn a_delivery_goes_out_only_under_a_grant_that_is_active_for_its_client() {
    let active = HashSet::from([("client_a".to_owned(), "gnt_2".to_owned())]);
    let permitted = |grants: Value| super::permitted(Some(&grants), "client_a", &active);
    assert!(permitted(json!(["gnt_1", "gnt_2"])));
    assert!(!permitted(json!(["gnt_1"])));
    let other = json!(["gnt_2"]);
    assert!(!super::permitted(Some(&other), "client_b", &active));
    // One that does not say, or says it in a way nobody writes, never does.
    assert!(!super::permitted(None, "client_a", &active));
    for grants in [
        json!([]),
        json!(["gnt_2", "gnt_2"]),
        json!(["gnt_2", 1]),
        json!("gnt_2"),
        Value::Null,
    ] {
        assert!(!permitted(grants.clone()), "{grants}");
    }
    let many = |count: usize| {
        let ids = (2..count + 2).map(|id| format!("gnt_{id}"));
        json!(ids.collect::<Vec<_>>())
    };
    assert!(permitted(many(GRANTS)));
    assert!(!permitted(many(GRANTS + 1)));
}

#[test]
fn checkout_is_told_of_a_payment_method_as_the_incumbent_tells_it() {
    let row = json!({
        "instrument_id": "ins_1",
        "account_id": "acc_1",
        "agent_grant_id": "gnt_2",
        "payment_method_category": "card",
        "provider": "stripe",
        "provider_customer_reference": "cus_1",
        "provider_reference": "pm_1",
        "provider_fingerprint": "fp_1",
        "display_label": "Visa 4242",
        "confirmation_experience": "off-session-token",
        "is_default": true,
        "readiness": "ready",
        "removed_at": null,
        "created_at": AT,
        "updated_at": AT,
    });
    let told = |changed: &[(&str, Value)]| {
        let mut row = row.as_object().unwrap().clone();
        for (field, value) in changed {
            row.insert((*field).to_owned(), value.clone());
        }
        affordance(&row)
    };
    let method = json!({
        "instrumentId": "ins_1",
        "paymentMethodCategory": "card",
        "instrumentRiskClusterKey":
            "instrument:c799a75100684a6be2627b873609319b7e20ff8460ef0ec338db0792ef749a85",
        "displayLabel": "Visa 4242",
        "confirmationExperience": "off-session-token",
        "readiness": "ready",
        "checkoutEligible": true,
        "isDefault": true,
        "removedAt": null,
        "createdAt": AT,
        "updatedAt": AT,
    });
    assert_eq!(told(&[]), method);
    for (field, value) in [
        ("readiness", json!("removed")),
        ("readiness", json!("setup-required")),
        ("provider_customer_reference", Value::Null),
        ("provider_reference", json!(" ")),
    ] {
        assert_eq!(
            told(&[(field, value)])["checkoutEligible"],
            false,
            "{field}"
        );
    }
    for (field, value) in [
        ("provider_fingerprint", Value::Null),
        ("provider_fingerprint", json!("")),
        ("payment_method_category", json!("platform-credit")),
    ] {
        let cluster = &told(&[(field, value)])["instrumentRiskClusterKey"];
        assert_eq!(cluster, &Value::Null, "{field}");
    }
}

/// A method as checkout is told of it, with a label of that many `x`.
fn told(id: &str, readiness: &str, label: usize) -> Value {
    json!({"instrumentId": id, "displayLabel": "x".repeat(label), "readiness": readiness})
}

fn many(count: usize, prefix: &str, readiness: &str, label: usize) -> Vec<Value> {
    let ids = (0..count).map(|at| format!("{prefix}-{at:04}"));
    ids.map(|id| told(&id, readiness, label)).collect()
}

fn list(methods: Vec<Value>) -> Vec<Value> {
    affordances("acc_1", methods, AT)
}

fn size(payload: &Value) -> usize {
    js::stringify(payload).len()
}

#[test]
fn a_list_of_methods_that_fits_is_one_event_up_to_the_last_byte() {
    let with = |label: usize| {
        let mut methods = many(20, "ready", "ready", 100);
        methods.extend(many(60, "removed", "removed", 100));
        methods.push(told("last", "removed", label));
        methods
    };
    let fits = EVENT - size(&list(with(0))[0]);
    for methods in [vec![], many(3, "ready", "ready", 9), with(fits)] {
        let whole = json!({
            "accountId": "acc_1",
            "savedCheckoutInstruments": methods,
            "publishedAt": AT,
        });
        assert_eq!(list(methods), [whole]);
    }
    assert_eq!(size(&list(with(fits))[0]), EVENT);
    let split = list(with(fits + 1));
    assert_eq!(split.len(), 2);
    assert!(split.iter().all(|part| size(part) <= EVENT));
}

#[test]
fn a_longer_list_keeps_what_is_not_removed_in_every_event_and_tells_the_rest_once() {
    let ids = |methods: &[Value]| -> Vec<String> {
        let ids = methods
            .iter()
            .map(|of| of["instrumentId"].as_str().unwrap());
        ids.map(str::to_owned).collect()
    };
    let mixed = [
        many(30, "ready", "ready", 200),
        many(300, "removed", "removed", 200),
    ]
    .concat();
    let large = [
        many(300, "ready", "ready", 200),
        vec![told("large", "removed", 60_000)],
    ]
    .concat();
    let mut wide = many(300, "ready", "ready", 0);
    for method in &mut wide {
        method["displayLabel"] = json!("\u{30ab}\"\u{1f4b3}".repeat(20));
    }
    // How many each event repeats and holds is what the incumbent's function makes of them.
    for (methods, kept, held) in [
        (mixed, 30, vec![241, 119]),
        (many(400, "removed", "removed", 200), 0, vec![240, 160]),
        (
            many(400, "ready", "ready", 200),
            183,
            vec![244, 244, 244, 217],
        ),
        (large, 20, vec![244, 76, 21]),
        (wide, 198, vec![263, 235]),
    ] {
        let parts = list(methods.clone());
        let lists: Vec<_> = parts
            .iter()
            .map(|part| {
                assert!(size(part) <= EVENT);
                assert_eq!(
                    (&part["accountId"], &part["publishedAt"]),
                    (&json!("acc_1"), &json!(AT))
                );
                ids(part["savedCheckoutInstruments"].as_array().unwrap())
            })
            .collect();
        assert_eq!(lists.iter().map(Vec::len).collect::<Vec<_>>(), held);
        let all = ids(&methods);
        for list in &lists {
            assert_eq!(list[..kept], all[..kept]);
        }
        // No list repeats more than that, and together they tell of every method.
        let others: Vec<_> = lists
            .iter()
            .flat_map(|list| &list[kept..])
            .cloned()
            .collect();
        assert_eq!(others, all[kept..]);
    }
    // One that no event holds is left for the event store to refuse.
    let huge = [
        many(3, "ready", "ready", 9),
        vec![told("huge", "removed", EVENT)],
    ]
    .concat();
    let over = list(huge).iter().filter(|part| size(part) > EVENT).count();
    assert_eq!(over, 1);
}

/// A key's whole way through both journals. Each text and digest is Node's, linked as
/// `appendJournal` links them.
const SOURCE: [(&str, &str); 5] = [
    (
        r#"{"kind":"REGISTERED","consumer":{"storeId":"marketplace","incarnation":"inc-m"}}"#,
        "aedbf9f9404f0d4712d22da7334ffaae6a63a7d50293b9fbb75c8d90aed60833",
    ),
    (
        r#"{"kind":"CLOSING","epoch":0,"topologyRevision":1}"#,
        "0f313ebd74c5f77bd3e8983afe5ff73d01399c4555450e996c9a9f8a05873705",
    ),
    (
        r#"{"kind":"BLOCKED","reason":"consumer marketplace closure unavailable"}"#,
        "81064e422b9c244f1adc143e4428a454b341c3fd7a0af77c6a39aa1ad692adb5",
    ),
    (
        r#"{"kind":"RECEIPT","epoch":0,"topologyRevision":1,"consumer":{"storeId":"marketplace","incarnation":"inc-m"}}"#,
        "066f2f38a4f20e84c3e860d4d21cf77a80ec05e085847ffee35f7f0adecc1fcd",
    ),
    (
        r#"{"kind":"APPLIED","epoch":0,"topologyRevision":1}"#,
        "60163d8173e6b40c4d4a2fdcd215334ba0f50e61ec85bdbdc5b5081e298edcb6",
    ),
];
const CLOSED: (&str, &str) = (
    r#"{"kind":"CLOSED_THROUGH","guard":{"sourceIncarnation":"inc-i","keyCreationEpoch":0,"closedThroughEpoch":0,"topologyRevision":1}}"#,
    "026896ef63399edf30951be67a498736347b6826cd213f5fdc08ec16ab41fa20",
);

fn entries(records: &[(&str, &str)]) -> Vec<Entry> {
    records
        .iter()
        .enumerate()
        .map(|(at, (record, digest))| Entry {
            sequence: at as i64 + 1,
            record: (*record).into(),
            digest: (*digest).into(),
        })
        .collect()
}

/// The journal of those records, with the head that belongs to it.
fn journal(records: &[(&str, &str)]) -> Journal {
    let entries = entries(records);
    let head = entries.last().map(|e| (e.sequence, e.digest.clone()));
    Journal::read(head, &entries).unwrap()
}

/// One of records whose digests do not matter.
fn made(records: &[Value]) -> Journal {
    let mut journal = Journal::default();
    for record in records {
        journal.add(record.to_string()).unwrap();
    }
    journal
}

#[test]
fn a_key_closes_in_every_store_before_the_grant_may_change() {
    let marketplace = Consumer {
        store: "marketplace".into(),
        incarnation: "inc-m".into(),
    };
    let mut journal = journal(&SOURCE[..1]);
    let open = Source::read(&journal, "inc-i").unwrap();
    assert!(!open.closing);
    let mut add = |record: String, at: usize| {
        let entry = journal.add(record).unwrap();
        assert_eq!((&*entry.record, &*entry.digest), SOURCE[at]);
        assert_eq!(entry.sequence, at as i64 + 1);
        open.after(&journal).unwrap()
    };
    let closing = add(open.closing_record(), 1);
    assert!(closing.closing && closing.closes(&closing));
    assert_eq!(closing.pending(), [&marketplace]);
    assert_eq!(closing.guard().record(), CLOSED.0);
    let reason = "consumer marketplace closure unavailable";
    assert!(!closing.blocked_by(reason));
    let blocked = add(blocked_record(reason), 2);
    assert!(blocked.blocked_by(reason) && !blocked.blocked_by("other"));
    // A store that closes it after all ends the wait.
    let received = add(closing.receipt_record(&marketplace), 3);
    assert!(received.pending().is_empty() && received.closing);
    let applied = add(received.applied_record(), 4);
    assert!(!applied.closing && !applied.closes(&closing) && !applied.blocked_by(reason));
    // The next change closes the epoch after it.
    assert_eq!(
        applied.closing_record(),
        r#"{"kind":"CLOSING","epoch":1,"topologyRevision":1}"#
    );
    assert!(applied.guard().follows(Some(&closing.guard())));
}

#[test]
fn a_journal_that_was_cut_or_changed_is_refused() {
    let whole = entries(&SOURCE);
    let head = Some((5, SOURCE[4].1.to_owned()));
    assert!(Journal::read(head.clone(), &whole).is_ok());
    assert_eq!(Journal::read(None, &[]), Ok(Journal::default()));
    assert_eq!(Journal::read(head.clone(), &[]), Err(Refused));
    assert_eq!(Journal::read(None, &whole), Err(Refused));
    assert_eq!(Journal::read(head.clone(), &whole[..4]), Err(Refused));
    assert_eq!(Journal::read(head.clone(), &whole[1..]), Err(Refused));
    let mut changed = whole.clone();
    changed[2].record = blocked_record("something else");
    assert_eq!(Journal::read(head, &changed), Err(Refused));
}

#[test]
fn a_record_that_does_not_follow_is_refused() {
    let consumer =
        |incarnation: &str| json!({"storeId": "marketplace", "incarnation": incarnation});
    let registered = json!({"kind": "REGISTERED", "consumer": consumer("inc-m")});
    let moves = |kind: &str, epoch: i64, topology: i64| json!({"kind": kind, "epoch": epoch, "topologyRevision": topology});
    let receipt = |incarnation: &str| {
        let mut receipt = moves("RECEIPT", 0, 1);
        receipt["consumer"] = consumer(incarnation);
        receipt
    };
    let created = json!({"kind": "CREATED", "sourceIncarnation": "inc-i", "keyCreationEpoch": 0});
    let read = |records: &[Value]| Source::read(&made(records), "inc-i");
    let closing = [registered.clone(), moves("CLOSING", 0, 1)];
    let after = |then: &[Value]| read(&[&closing, then].concat());
    assert!(read(&[]).is_ok() && read(std::slice::from_ref(&created)).is_ok());
    assert!(after(&[receipt("inc-m"), moves("APPLIED", 0, 1)]).is_ok());
    let retired = json!({"kind": "RETIRED", "consumer": consumer("inc-m")});
    assert!(read(&[registered.clone(), retired.clone()]).is_ok());
    for wrong in [
        // The change without its store, a store nobody knows, one twice, another epoch.
        after(&[moves("APPLIED", 0, 1)]),
        after(&[receipt("inc-x")]),
        after(&[receipt("inc-m"), receipt("inc-m")]),
        after(&[receipt("inc-m"), moves("APPLIED", 1, 1)]),
        after(&[moves("CLOSING", 0, 1)]),
        after(std::slice::from_ref(&registered)),
        after(std::slice::from_ref(&retired)),
        read(&[moves("CLOSING", 1, 0)]),
        read(&[moves("CLOSING", 0, 1)]),
        read(&[json!({"kind": "BLOCKED", "reason": "r"})]),
        read(&[registered.clone(), registered.clone()]),
        read(std::slice::from_ref(&retired)),
        read(&[registered.clone(), created.clone()]),
        read(&[json!({"kind": "REPAINTED"})]),
        read(&[json!({"kind": "REGISTERED", "consumer": {"storeId": "marketplace"}})]),
        Source::read(&made(&[created]), "inc-2"),
        Source::read(&Journal::default(), ""),
    ] {
        assert_eq!(wrong, Err(Refused));
    }
}

#[test]
fn a_store_never_opens_again_what_it_closed() {
    let closed = |through: i64, topology: i64, source: &str| {
        json!({"kind": "CLOSED_THROUGH", "guard": {
            "sourceIncarnation": source, "keyCreationEpoch": 0,
            "closedThroughEpoch": through, "topologyRevision": topology,
        }})
    };
    let read = |records: &[Value]| Guard::read(&made(records));
    assert_eq!(read(&[]), Ok(None));
    let last = Guard::read(&journal(&[CLOSED])).unwrap().unwrap();
    assert_eq!(last.record(), CLOSED.0);
    let first = closed(0, 1, "inc-i");
    assert!(read(&[first.clone(), closed(2, 1, "inc-i")]).is_ok());
    for then in [
        closed(0, 1, "inc-i"),
        closed(1, 0, "inc-i"),
        closed(1, 1, "inc-2"),
        closed(-1, 1, "inc-i"),
        json!({"kind": "CLOSING", "epoch": 0, "topologyRevision": 1}),
    ] {
        assert_eq!(read(&[first.clone(), then.clone()]), Err(Refused), "{then}");
        assert!(!last.follows(Some(&last)));
    }
}

#[test]
fn a_key_is_a_grant_s_and_one_the_incumbent_accepts() {
    assert_eq!(epoch::key("gnt_1"), Ok("delegation/gnt_1".into()));
    assert!(epoch::key(&"g".repeat(501)).is_ok());
    assert_eq!(epoch::key(&"g".repeat(502)), Err(Refused));
}

/// The words are the incumbent's, wherever it keeps them.
#[test]
fn the_names_are_the_incumbent_s() {
    let owner = include_str!("../../../../../../identity/features/agent-grants/api/revocation.ts");
    let release =
        include_str!("../../../../../../identity/features/agent-grants/api/revocation-release.ts");
    let payments = include_str!("../../../../../../payments/features/payments/api/runtime.ts");
    let phases = owner.split("REVOCATION_PHASES = [").nth(1).unwrap();
    let phases = phases.split(']').next().unwrap();
    let phases: Vec<_> = phases.split('"').skip(1).step_by(2).collect();
    let kinds: Vec<_> = Phase::ALL.iter().map(|phase| phase.kind()).collect();
    let named: Vec<_> = phases
        .iter()
        .map(|phase| format!("identity.agent-grant-revocation.{phase}"))
        .collect();
    assert_eq!(kinds, named);
    for (source, name) in [
        (release, RELEASE),
        (release, ACTIVATED),
        (payments, PUBLISHED),
        (payments, CLEANED),
        (owner, ADOPTED_FOR.0),
        (owner, ADOPTED_FOR.1),
        (owner, READS_ORDERS),
    ] {
        assert!(source.contains(&format!("\"{name}\"")), "{name}");
    }
    assert!(owner.contains(&format!("grantIds.length > {GRANTS} ")));
}

/// Rules that are written again here rather than read from a row. A change to one of the
/// texts has to be made in both.
#[test]
fn the_rules_are_the_incumbent_s_text() {
    let line = |source: &str| source.split_whitespace().collect::<Vec<_>>().join(" ");
    let owner = include_str!("../../../../../../identity/features/agent-grants/api/revocation.ts");
    assert!(owner.contains(&format!("const MAX_REASON_LENGTH = {REASON};")));
    let reason = owner
        .split("export function adoptedRevocationReason")
        .nth(1);
    let reason = reason.unwrap().split("\n}").next().unwrap();
    assert_eq!(
        hash(&[&line(reason)]),
        "eb699b7ed29e3eda288aafb9e7dcb4354e0f2126331eccc4f51bc6dfbc2dbc3b"
    );
    let list =
        include_str!("../../../../../../payments/features/payments/api/checkout-affordances.ts");
    assert_eq!(
        hash(&[&line(list)]),
        "338b2bac3d05671658024dde6e736577a2d8754c47c93559956e705ba966eb4b"
    );
    assert!(list.contains(&format!("KEPT_METHODS_MAX_BYTES = {} * 1024;", KEPT / 1024)));
    let store =
        include_str!("../../../../../../../infrastructure/event-core-postgres/event-store.ts");
    let limit = format!("EVENT_STORE_MAX_PAYLOAD_BYTES = {} * 1024;", EVENT / 1024);
    assert!(store.contains(&limit));
}

#[cfg(feature = "native-postgres")]
mod sql {
    use crate::{closing::*, postgres::*};

    /// The text without the casts that carry a time or JSON as text, on one line.
    fn plain(sql: &str) -> String {
        let sql = sql
            .replace("::text::timestamptz", "::timestamptz")
            .replace("::text::json", "::json");
        sql.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    fn holds(source: &str, sql: &str) {
        let sql = plain(sql);
        assert!(plain(source).contains(&sql), "{sql}");
    }

    #[test]
    fn the_statements_are_the_incumbent_s() {
        let owner =
            include_str!("../../../../../../identity/features/agent-grants/api/revocation.ts");
        for sql in [GRANT, REVOKE, COMPLETE] {
            holds(owner, sql);
        }
        let epochs = include_str!(
            "../../../../../../../infrastructure/event-core-postgres/configuration-epoch.ts"
        );
        for sql in [LOCK_KEY, STORE, ADD_ENTRY, MOVE_HEAD] {
            holds(epochs, sql);
        }
        for sql in [HEAD, ENTRIES] {
            holds(
                &epochs.replace("sequence::text", "sequence"),
                &sql.replace("record::text", "record"),
            );
        }
        let queries =
            include_str!("../../../../../../payments/features/payments/read-model/queries.ts");
        holds(queries, INSTRUMENTS);
        holds(queries, ASSIGN);
        holds(
            &queries.replace("VALUES ($1, $2, $3)", "VALUES ($1, $2, $3::timestamptz)"),
            MARK,
        );
    }

    /// Every change to an account's methods in Payments waits for the same lock.
    #[test]
    fn the_account_is_locked_as_payments_locks_it() {
        let runtime = include_str!("../../../../../../payments/features/payments/api/runtime.ts");
        holds(
            runtime,
            "deps.runPaymentTransaction(async (transaction) => { await transaction.lock(`account:${accountId}`);",
        );
        let transaction =
            include_str!("../../../../../../payments/features/payments/api/webhook-transaction.ts");
        holds(
            transaction,
            &format!("client.query(\"{LOCK_ACCOUNT}\", [`payments:${{key}}`]);"),
        );
        assert_eq!(account_key("acc_1"), "payments:account:acc_1");
        // Its first transaction finds the grant's methods as well.
        holds(
            runtime,
            "await withAccountLock(accountId, async ({ db }) => { await recordRevokedAgentGrant(db, { accountId, agentGrantId, revokedAt }); await assignSavedCheckoutInstrumentsToSetupGrant(db, { accountId, agentGrantId }); });",
        );
    }

    /// Those that take several rows at once keep what the incumbent asks of each.
    #[test]
    fn the_statements_for_several_rows_ask_what_the_incumbent_asks_of_one() {
        let owner =
            include_str!("../../../../../../identity/features/agent-grants/api/revocation.ts");
        let due = "WHERE completed = false AND next_attempt_at <= now() ORDER BY next_attempt_at, position LIMIT 50 FOR UPDATE SKIP LOCKED";
        let leased = "SET next_attempt_at = now() + interval '30 seconds' FROM due WHERE work.account_id = due.account_id AND work.grant_id = due.grant_id RETURNING work.account_id, work.grant_id";
        let active = "WHERE account_id = $1 AND client_id = $2 AND authorization_id = ANY($3::text[]) AND status = 'active' AND scopes ? $4 ORDER BY authorization_id FOR SHARE";
        for sql in [due, leased, active] {
            holds(owner, sql);
        }
        for sql in [due, leased] {
            holds(LEASE, sql);
        }
        let of_all = active
            .replace(" AND client_id = $2", "")
            .replace("$3", "$2");
        holds(ACTIVE, &of_all.replace("$4", "$3"));
        let queries =
            include_str!("../../../../../../payments/features/payments/read-model/queries.ts");
        let removed = "SET readiness = 'removed', is_default = false, removed_at = COALESCE(removed_at, $3::timestamptz), updated_at = $3::timestamptz WHERE account_id = $1 AND";
        let listed = "(readiness <> 'removed' OR removed_at = $3::timestamptz OR (removed_at IS NULL AND is_default))";
        let audited = "(audit_id, instrument_id, account_id, action, reason, performed_by_account_id, created_at)";
        for sql in [
            removed,
            listed,
            audited,
            "ON CONFLICT (audit_id) DO NOTHING",
        ] {
            holds(queries, sql);
            holds(REMOVE, sql);
        }
        assert!(
            queries.contains(
                "`audit_agent_grant_revoked_${params.agentGrantId}_${params.instrumentId}`"
            )
        );
        holds(
            REMOVE,
            "'audit_agent_grant_revoked_' || $2 || '_' || instrument_id",
        );
        let outbox = include_str!(
            "../../../../../support/ucp-support/agent-webhooks/agent-webhook-outbox.ts"
        )
        .replace("${tableName}", "identity_agent_webhook_deliveries");
        holds(&outbox, WAITING);
        let ended = plain(EXCLUDE)
            .replace("$2::timestamptz", "$2")
            .replace("delivery_id = ANY($1::text[])", "delivery_id = $1");
        holds(&outbox, &ended);
    }

    #[test]
    fn the_schedule_is_the_incumbent_s_and_every_context_has_its_own_name() {
        let schedule = RevocationRecovery::SCHEDULE;
        assert!(schedule.valid());
        let worker = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
        assert!(worker.contains(&format!("name: \"{}\",", schedule.name)));
        assert!(!FURTHER.contains(&schedule.target));
    }
}
