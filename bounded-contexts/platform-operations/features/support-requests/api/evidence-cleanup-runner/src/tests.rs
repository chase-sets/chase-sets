use super::*;
use chase_sets_support_cleanup_locator_runner::operation::{
    CLEANUP_CLAIMED, CLEANUP_FAILED, CLEANUP_REQUIRED, DELETED_UNREFERENCED, PUT_SETTLED,
    REFERENCE_CLAIMED, REFERENCED, STAGED, STORED,
};

const CLEANUP: &str = include_str!("../../attachment-cleanup.ts");
const AUDIT: &str = include_str!("../../evidence-access-audit.ts");
const LOCATOR: &str = include_str!("../../../read-model/cleanup-locator.ts");

/// The incumbent files this port follows: name, length and FNV-1a.
const PINS: [(&str, usize, u64); 3] = [
    ("attachment-cleanup.ts", 25538, 0xcfd0_0989_08c0_de3c),
    ("evidence-access-audit.ts", 9708, 0x85de_a0b5_0f35_5b0e),
    ("cleanup-locator.ts", 5542, 0x7ca7_7d28_f3ae_0fdb),
];

const INSTANCE: &str = r#"["support-deployment-instance/v1","test","release-a"]"#;
const SHA: &str = "0123456789abcdef0123456789abcdef01234567";
const SCOPE: Scope<'_> = Scope {
    environment: "test",
    instance: Some(INSTANCE),
    implementation: Some(SHA),
};

fn declared() -> Value {
    json!({
        "version": 1,
        "environment": "test",
        "deploymentInstance": INSTANCE,
        "bindingId": "cleanup-a",
        "revision": 3,
        "active": true,
    })
}

fn parse(declared: &Value) -> Result<Binding, Denied> {
    Binding::parse(Some(&declared.to_string()), SCOPE)
}

/// The declaration with one member changed.
fn with(key: &str, value: Value) -> Value {
    let mut changed = declared();
    changed[key] = value;
    changed
}

/// The digests are the incumbent's own, of the same declarations.
#[test]
fn a_binding_is_known_by_the_digest_of_what_it_declares() {
    let digest = |binding: Binding| binding.receipt()["configDigest"].clone();
    let third = "sha256:8a6eb5b11494cf297d12eee9ab85318d6263c9fd9ef1d3c29a6280cb6a3b8a0b";
    for (revision, expected) in [
        (
            json!(1),
            "sha256:4f19cbf315c83e801796940344b87458d8437fdbefbc5174985fdc66b632330d",
        ),
        (json!(3), third),
        (json!(3.0), third),
        (
            json!(2_147_483_647),
            "sha256:f7ba33d6b7ce2577a2991e663440ac996d2e085556650fa6488fbaec99044703",
        ),
    ] {
        let binding = parse(&with("revision", revision)).unwrap();
        assert_eq!(digest(binding), json!(expected));
    }
    // The longest instance there is.
    let longest = json!([
        "support-deployment-instance/v1",
        "a".repeat(63),
        "0".repeat(63)
    ])
    .to_string();
    let mut of = with("deploymentInstance", json!(longest));
    of["environment"] = json!("production");
    let scope = Scope {
        environment: "production",
        instance: Some(&longest),
        ..SCOPE
    };
    assert_eq!(
        digest(Binding::parse(Some(&of.to_string()), scope).unwrap()),
        json!("sha256:a88736c57aa966505025fee8fbb852df6a53439829d7697c4ad4b148407660b2")
    );
}

#[test]
fn nothing_is_a_binding_that_was_not_declared_for_this_deployment() {
    for absent in [None, Some("")] {
        assert_eq!(Binding::parse(absent, SCOPE), Err(Denied::Absent));
    }
    assert_eq!(parse(&with("active", json!(false))), Err(Denied::Inactive));

    let long = |label: String| format!(r#"["support-deployment-instance/v1","{label}","b"]"#);
    for (key, value) in [
        ("version", json!(2)),
        ("version", json!("1")),
        ("version", json!(true)),
        ("environment", json!("staging")),
        ("environment", json!(null)),
        ("deploymentInstance", json!("release-a")),
        ("deploymentInstance", json!(long("a".into()))),
        ("bindingId", json!("")),
        ("bindingId", json!("Cleanup-a")),
        ("bindingId", json!("cleanup_a")),
        ("bindingId", json!("a".repeat(65))),
        ("bindingId", json!(["cleanup-a"])),
        ("revision", json!(0)),
        ("revision", json!(-1)),
        ("revision", json!(1.5)),
        ("revision", json!("3")),
        ("revision", json!(2_147_483_648_i64)),
        ("active", json!("true")),
        ("active", json!(1)),
        ("active", json!(null)),
        ("note", json!("one member too many")),
    ] {
        let changed = with(key, value);
        assert_eq!(parse(&changed), Err(Denied::Invalid), "{changed}");
    }
    let mut short = declared();
    short.as_object_mut().unwrap().remove("active");
    assert_eq!(parse(&short), Err(Denied::Invalid));
    // Only what could be a binding is one that is not active.
    let mut both = with("active", json!(false));
    both["revision"] = json!(0);
    assert_eq!(parse(&both), Err(Denied::Invalid));

    let whole = declared().to_string();
    for raw in [
        "{",
        "null",
        "[]",
        "1",
        "\"active\"",
        &format!("{whole}{whole}"),
    ] {
        assert_eq!(Binding::parse(Some(raw), SCOPE), Err(Denied::Invalid));
    }
    let filled = format!("{whole:<LONGEST$}");
    assert!(Binding::parse(Some(&filled), SCOPE).is_ok());
    let over = format!("{filled} ");
    assert_eq!(Binding::parse(Some(&over), SCOPE), Err(Denied::Invalid));

    // A deployment that does not say what it is has none.
    let upper = SHA.to_uppercase();
    for scope in [
        Scope {
            instance: None,
            ..SCOPE
        },
        Scope {
            instance: Some(""),
            ..SCOPE
        },
        Scope {
            implementation: None,
            ..SCOPE
        },
        Scope {
            implementation: Some(&SHA[1..]),
            ..SCOPE
        },
        Scope {
            implementation: Some(&upper),
            ..SCOPE
        },
        Scope {
            environment: "staging",
            ..SCOPE
        },
    ] {
        assert_eq!(Binding::parse(Some(&whole), scope), Err(Denied::Invalid));
    }
    let unknown = with("environment", json!("qa"));
    let scope = Scope {
        environment: "qa",
        ..SCOPE
    };
    assert_eq!(
        Binding::parse(Some(&unknown.to_string()), scope),
        Err(Denied::Invalid)
    );
    for instance in [
        long("a".repeat(64)),
        long("-a".into()),
        long("a-".into()),
        long("A".into()),
        long("a.b".into()),
        long(String::new()),
        long(r"\u0061".into()),
        INSTANCE.replace(',', ", "),
        INSTANCE.replace("/v1", "/v2"),
        INSTANCE.replace(r#","release-a""#, ""),
        INSTANCE.replace(']', r#","b"]"#),
    ] {
        let of = with("deploymentInstance", json!(instance));
        let scope = Scope {
            instance: Some(&instance),
            ..SCOPE
        };
        assert_eq!(
            Binding::parse(Some(&of.to_string()), scope),
            Err(Denied::Invalid),
            "{instance}"
        );
    }
    for denied in [Denied::Absent, Denied::Invalid, Denied::Inactive] {
        assert!(CLEANUP.contains(&format!("\"{}\"", denied.code())));
    }
}

const OPERATION_ID: &str = "sao_01JZ0000000000000000000000";
const FINGERPRINT: &str = "328488e04d1e71cdb1a3e20ee3de61c682b8b48c44866258542fd6e6968cc829";
const MINUTE: i64 = 60_000;
const START: i64 = 1_796_083_200_000;

/// `createAttachmentManifest` over two images, as the incumbent rendered it.
fn staged() -> Value {
    json!({
        "owner": { "tenantId": "tnt_1", "accountId": "acc_1", "supportRequestId": "sup_1", "operationId": OPERATION_ID },
        "profile": "support-evidence-raster/v1",
        "encoderFingerprint": {
            "profile": "support-evidence-raster/v1",
            "sharp": "0.34.1", "libvips": "8.16.1", "platform": "linux", "arch": "x64", "libc": "glibc",
        },
        "items": [
            {
                "index": 0,
                "attachmentId": "sea_ozwhg25wdzaffoup4fbsqcmhpklrhx36tnljdemorge73hzadyda",
                "canonicalSha256": "a".repeat(64),
                "contentType": "image/jpeg",
                "byteSize": 1024,
            },
            {
                "index": 1,
                "attachmentId": "sea_uv5jdygjxlkcusem7ad75kfzxisoys5y2ljelu4z43tddtazojua",
                "canonicalSha256": "b".repeat(64),
                "contentType": "image/webp",
                "byteSize": 10_485_760,
            },
        ],
        "manifestFingerprint": FINGERPRINT,
    })
}

/// What a case calls those images.
fn references() -> [String; 2] {
    [
        format!(
            "support-attachment:v1:sea_ozwhg25wdzaffoup4fbsqcmhpklrhx36tnljdemorge73hzadyda:{}:jpg",
            "a".repeat(64)
        ),
        format!(
            "support-attachment:v1:sea_uv5jdygjxlkcusem7ad75kfzxisoys5y2ljelu4z43tddtazojua:{}:webp",
            "b".repeat(64)
        ),
    ]
}

/// A stream's history, each fact a minute after the one before, from `START` on.
fn history(facts: &[(&str, Value)]) -> Vec<Fact> {
    facts
        .iter()
        .enumerate()
        .map(|(at, (kind, payload))| Fact {
            id: format!("evt_{at}"),
            stream: "support.stream-1".to_owned(),
            version: at as i64 + 1,
            position: at as i64 + 10,
            kind: (*kind).to_owned(),
            payload: payload.clone(),
            recorded_at: format!("2026-12-01T00:{at:02}:00.000Z"),
            occurred_at: "2026-12-01T00:00:00.000Z".to_owned(),
            trace_id: None,
        })
        .collect()
}

type Step = (&'static str, Value);

fn admitted(index: u32) -> Step {
    (PUT_ADMITTED, json!({ "index": index, "attempt": 1 }))
}
fn settled(index: u32) -> Step {
    let outcome = json!({ "index": index, "attempt": 1, "outcome": "completed" });
    (PUT_SETTLED, outcome)
}
fn stored(index: u32) -> Step {
    (STORED, json!({ "index": index }))
}
fn required() -> Step {
    (CLEANUP_REQUIRED, json!({ "reason": "human-request" }))
}
fn claimed(attempt: u32) -> Step {
    let claim = json!({
        "attempt": attempt,
        "manifestFingerprint": FINGERPRINT,
        "bindingId": "cleanup-a",
        "bindingRevision": 3,
        "claimedAt": "2026-12-01T00:30:00.000Z",
    });
    (CLEANUP_CLAIMED, claim)
}
fn reference() -> Step {
    let claim = json!({
        "evidenceId": "evidence_1",
        "attachments": references(),
        "submittedAt": "2026-12-01T00:30:00.000Z",
    });
    (REFERENCE_CLAIMED, claim)
}
/// Both images put and stored, the last put admitted at minute 4 and all done at minute 6.
fn complete() -> Vec<Step> {
    vec![
        (STAGED, staged()),
        admitted(0),
        settled(0),
        stored(0),
        admitted(1),
        settled(1),
        stored(1),
    ]
}
fn and(mut facts: Vec<Step>, more: &[Step]) -> Vec<Step> {
    facts.extend_from_slice(more);
    facts
}

fn owner() -> Owner {
    Owner {
        tenant: "tnt_1".into(),
        account: "acc_1".into(),
        request: "sup_1".into(),
        operation: OPERATION_ID.into(),
    }
}

/// What is due of an operation so long after `START`.
fn found(facts: &[Step], after: i64) -> Result<Option<Due>, Stop> {
    due(&history(facts), &owner(), START + after)
}

const YEAR: i64 = 365 * ABANDONMENT_MS;

#[test]
fn files_wait_a_day_untouched_or_for_the_last_put_to_have_failed_for_good() {
    assert_eq!(recorded(&history(&complete())[0]), Ok(START));
    // The first moment that `facts` are due, whether as abandoned and after how many claims.
    let from = |facts: &[Step], at: i64, abandoned: bool, claims: u32| {
        assert_eq!(found(facts, at - 1), Ok(None));
        let due = found(facts, at).unwrap().unwrap();
        assert_eq!(due.abandoned, abandoned);
        assert_eq!(due.operation.cleanup_attempts, claims);
        assert_eq!(due.manifest.fingerprint, FINGERPRINT);
    };
    from(&[(STAGED, staged())], ABANDONMENT_MS, true, 0);
    let partly = &complete()[..4];
    from(partly, 3 * MINUTE + ABANDONMENT_MS, true, 0);
    from(&complete(), 6 * MINUTE + ABANDONMENT_MS, true, 0);
    // Once cleanup is asked for, only a put that is still on its way is waited for.
    let grace = 4 * MINUTE + PUT_GRACE_MS;
    let asked = and(complete(), &[required()]);
    from(&asked, grace, false, 0);
    let cut_short = and(asked, &[claimed(1)]);
    from(&cut_short, grace, false, 1);
    let failure = json!({ "attempt": 1, "reason": "confirm-failed" });
    let failed = and(cut_short.clone(), &[(CLEANUP_FAILED, failure)]);
    from(&failed, grace, false, 1);
    // Nothing was put.
    let unput = [(STAGED, staged()), required()];
    assert!(found(&unput, 0).unwrap().is_some());

    let gone = and(
        cut_short,
        &[(DELETED_UNREFERENCED, json!({ "attempt": 1 }))],
    );
    let held = and(complete(), &[reference()]);
    let evidence = json!({ "evidenceId": "evidence_1" });
    let named = and(held.clone(), &[(REFERENCED, evidence)]);
    let unsettled = vec![(STAGED, staged()), admitted(0)];
    let unsettled_too = and(unsettled.clone(), &[required()]);
    for facts in [gone, held, named, unsettled, unsettled_too] {
        assert_eq!(found(&facts, YEAR), Ok(None), "{:?}", facts.last());
    }
}

#[test]
fn files_stay_where_their_history_leaves_a_doubt() {
    let twice = and(complete(), &[(STAGED, staged())]);
    let unknown = and(
        complete(),
        &[("support.attachment-operation.moved", json!({}))],
    );
    for facts in [vec![], vec![required()], twice, unknown] {
        assert_eq!(found(&facts, YEAR), Err(Stop::Invalid));
    }
    // They are due to somebody else, or recorded for somebody else.
    let asked = history(&and(complete(), &[required()]));
    let of = |owner: Owner| due(&asked, &owner, START + YEAR);
    assert!(of(owner()).unwrap().is_some());
    let other = String::from("tnt_2");
    for owner in [
        Owner {
            tenant: other.clone(),
            ..owner()
        },
        Owner {
            account: other.clone(),
            ..owner()
        },
        Owner {
            request: other.clone(),
            ..owner()
        },
        Owner {
            operation: other,
            ..owner()
        },
    ] {
        assert_eq!(of(owner), Err(Stop::Invalid));
    }
    // A time that cannot be read is no time that has passed.
    for at in [4, 6] {
        let mut unread = history(&complete());
        unread[at].recorded_at = "soon".into();
        assert_eq!(due(&unread, &owner(), START + YEAR), Err(Stop::Time));
    }
}

#[test]
fn a_case_keeps_every_file_that_any_of_its_evidence_names() {
    let manifest = found(&complete(), YEAR).unwrap().unwrap().manifest;
    let [first, second] = references();
    let evidence = |attachments: Value| {
        (
            EVIDENCE,
            json!({ "evidence": { "attachments": attachments } }),
        )
    };
    let refers = |case: &[Step]| refers(&history(case), &manifest);
    let opened = (
        "support.support-request.opened",
        json!({ "orderId": "ord_1" }),
    );
    for case in [
        vec![],
        vec![opened.clone()],
        vec![opened.clone(), evidence(json!([]))],
        vec![evidence(json!([
            first.replace(":jpg", ":png"),
            first.to_uppercase(),
            &first[1..],
            "https://photos.example.test/1.jpg",
        ]))],
        // Only evidence names files.
        vec![("support.support-request.noted", evidence(json!([first])).1)],
    ] {
        assert_eq!(refers(&case), Ok(false), "{case:?}");
    }
    for case in [
        vec![opened.clone(), evidence(json!([first]))],
        vec![evidence(json!(["other", second]))],
        vec![evidence(json!([second])), evidence(json!([])), opened],
    ] {
        assert_eq!(refers(&case), Ok(true), "{case:?}");
    }
    // What cannot be read may name them, whatever the rest says.
    for unread in [
        json!({}),
        json!({ "evidence": null }),
        json!({ "evidence": "photo" }),
        json!({ "evidence": [] }),
        json!({ "evidence": {} }),
        json!({ "evidence": { "attachments": null } }),
        json!({ "evidence": { "attachments": {} } }),
        json!({ "evidence": { "attachments": [1] } }),
    ] {
        for before in [json!([]), json!([first])] {
            let case = [evidence(before), (EVIDENCE, unread.clone())];
            assert_eq!(refers(&case), Err(Stop::Invalid), "{case:?}");
        }
    }
}

fn receipt_of(revision: u32, id: &str, digest: &Value) -> Step {
    let receipt = json!({
        "bindingId": id,
        "revision": revision,
        "configDigest": digest,
        "implementationSha": "f".repeat(40),
    });
    (RECEIPT, receipt)
}

#[test]
fn only_the_newest_binding_may_act() {
    let binding = parse(&declared()).unwrap();
    let own = binding.receipt()["configDigest"].clone();
    let other = json!(format!("sha256:{}", "0".repeat(64)));
    let standing = |receipts: &[Step]| standing(&binding, &history(receipts));
    let earlier = receipt_of(2, "cleanup-z", &other);
    // Its receipt may be from another release.
    let mine = receipt_of(3, "cleanup-a", &own);
    let later = receipt_of(4, "cleanup-a", &own);
    assert_eq!(standing(&[]), Ok(Standing::New));
    assert_eq!(standing(std::slice::from_ref(&earlier)), Ok(Standing::New));
    assert_eq!(
        standing(&[earlier.clone(), mine.clone()]),
        Ok(Standing::Current)
    );
    assert_eq!(standing(&[mine.clone(), later]), Ok(Standing::Superseded));

    let refused = |receipts: &[Step]| assert_eq!(standing(receipts), Err(Stop::Invalid));
    // The same revision was declared as something else.
    refused(&[receipt_of(3, "cleanup-a", &other)]);
    refused(&[receipt_of(3, "cleanup-b", &own)]);
    refused(&[mine.clone(), mine.clone()]);
    refused(&[mine.clone(), earlier.clone()]);
    refused(&[(ACCESS, mine.1.clone())]);
    for (key, value) in [
        ("bindingId", json!("Cleanup")),
        ("revision", json!(0)),
        ("revision", json!("2")),
        ("configDigest", json!("0".repeat(64))),
        ("configDigest", json!(format!("sha256:{}", "A".repeat(64)))),
        ("implementationSha", json!("f".repeat(39))),
        ("implementationSha", json!(null)),
        ("at", json!("2026-12-01T00:00:00.000Z")),
    ] {
        let mut changed = earlier.clone();
        changed.1[key] = value;
        // One that is refused is not forgotten for those after it.
        refused(&[changed, mine.clone()]);
    }
    let many = |count: usize| -> Vec<_> {
        (0..count)
            .map(|_| (ACCESS, json!({})))
            .collect::<Vec<Step>>()
    };
    let most: Vec<_> = (1..=MOST_RECEIPTS as u32)
        .map(|revision| receipt_of(revision, "cleanup-a", &own))
        .collect();
    assert_eq!(standing(&most), Ok(Standing::Superseded));
    refused(&many(MOST_RECEIPTS + 1));
}

#[test]
fn what_is_recorded_says_what_the_incumbent_s_says() {
    let binding = parse(&declared()).unwrap();
    assert_eq!(
        binding.receipt(),
        json!({
            "bindingId": "cleanup-a",
            "revision": 3,
            "configDigest": "sha256:8a6eb5b11494cf297d12eee9ab85318d6263c9fd9ef1d3c29a6280cb6a3b8a0b",
            "implementationSha": SHA,
        })
    );
    // A binding accepts the receipt it leaves.
    let left = history(&[(RECEIPT, binding.receipt())]);
    assert_eq!(standing(&binding, &left), Ok(Standing::Current));

    let at = "2026-12-01T00:30:00.000Z";
    let ids = [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-9222-222222222222",
    ];
    assert_eq!(
        binding.access("tnt_1", ids, at),
        Some(json!({
            "attemptId": ids[0],
            "action": "cleanup-audit-read",
            "decision": "allowed",
            "reason": "cleanup-binding",
            "tenantId": "tnt_1",
            "userId": null,
            "accountId": null,
            "membershipId": null,
            "participation": "service",
            "assignmentId": null,
            "assignmentVersion": null,
            "correlationId": ids[1],
            "at": at,
            "serviceBinding": { "bindingId": "cleanup-a", "revision": 3 },
        }))
    );
    // The incumbent could not read back any other, nor a longer one than this.
    let longest = format!("tnt_{}", "x".repeat(80));
    let of = with("bindingId", json!("b".repeat(64)));
    let named = parse(&of).unwrap().access(&longest, ids, at).unwrap();
    assert!(js::stringify(&named).len() < 1024);
    for tenant in ["", "tnt_", "acc_1", "tnt_a b", &format!("{longest}x")] {
        assert_eq!(binding.access(tenant, ids, at), None, "{tenant}");
    }

    // An operation takes the claim that is made for it, and none that was made before.
    let asked = and(complete(), &[required()]);
    let Due {
        operation,
        manifest,
        ..
    } = found(&asked, YEAR).unwrap().unwrap();
    let claim = binding.claim(&operation, &manifest, at);
    assert_eq!(claim, claimed(1).1);
    let after = operation.then(CLEANUP_CLAIMED, &claim).unwrap();
    assert_eq!(after.then(CLEANUP_CLAIMED, &claim), Err(Stop::Invalid));
    let again = binding.claim(&after, &manifest, at);
    assert_eq!(again, claimed(2).1);
    assert!(after.then(CLEANUP_CLAIMED, &again).is_ok());
    for (kind, outcome) in [
        (DELETED_UNREFERENCED, json!({ "attempt": 1 })),
        (
            CLEANUP_FAILED,
            json!({ "attempt": 1, "reason": "delete-failed" }),
        ),
        (
            CLEANUP_FAILED,
            json!({ "attempt": 1, "reason": "confirm-failed" }),
        ),
    ] {
        assert!(after.then(kind, &outcome).is_ok(), "{outcome}");
    }
}

/// FNV-1a over the text, a stable fingerprint of an incumbent file.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// Every file the port follows is pinned, so a change to any of them fails until the port is
/// revisited.
#[test]
fn the_port_follows_the_incumbent_files() {
    let files = [
        ("attachment-cleanup.ts", CLEANUP),
        ("evidence-access-audit.ts", AUDIT),
        ("cleanup-locator.ts", LOCATOR),
    ]
    .map(|(name, text)| {
        let text = text.replace("\r\n", "\n");
        (name, text.len(), fnv(&text))
    });
    assert_eq!(files, PINS, "an incumbent file changed: revisit the port");
    for (declared, name) in [
        ("SUPPORT_EVIDENCE_CLEANUP_BINDING_STREAM", RECEIPTS),
        ("RECEIPT_EVENT", RECEIPT),
        ("SERVICE_USER", USER),
        ("SERVICE_ACCOUNT", ACCOUNT),
    ] {
        assert!(CLEANUP.contains(&format!("const {declared} = \"{name}\";")));
    }
    assert!(CLEANUP.contains(&format!("event.eventType !== \"{EVIDENCE}\"")));
    assert!(CLEANUP.contains(&format!("raw, \"utf8\") > {LONGEST} ||")));
    assert!(CLEANUP.contains(&format!("maxEvents: {MOST_RECEIPTS},")));
    assert!(CLEANUP.contains(&format!("const environments = {ENVIRONMENTS:?};")));
    assert!(AUDIT.contains(&format!("EVIDENCE_ACCESS_EVENT = \"{ACCESS}\";")));
}

#[cfg(feature = "native-postgres")]
mod pass {
    use super::*;
    use crate::postgres::*;
    use chase_sets_object_storage::{Fault, LIMIT};
    use std::time::Duration;

    #[test]
    fn a_pass_is_the_incumbent_s_job_over_its_list() {
        let schedule = EvidenceCleanup::SCHEDULE;
        assert!(schedule.valid());
        assert!(CLEANUP.contains(&format!(
            "SUPPORT_EVIDENCE_CLEANUP_RUNNER = \"{}\";",
            schedule.name
        )));
        assert!(CLEANUP.contains(&format!(
            "SUPPORT_EVIDENCE_CLEANUP_MAX_OPERATIONS = {MOST};"
        )));
        // The last operation has its two calls and 25 seconds more for the database.
        let last = STARTING + 2 * LIMIT + Duration::from_secs(25);
        assert!(last <= schedule.pass_timeout);
        let listed = LISTED
            .strip_prefix("SELECT support_request_id, operation_id FROM (\n     ")
            .and_then(|listed| listed.split_once(") AS listed"))
            .map(|(listed, _)| listed.replace(", last_activity_at", ""))
            .unwrap()
            .replace("$1::text::timestamptz", "$1");
        assert!(
            LOCATOR
                .replace("\r\n", "\n")
                .contains(&format!("`{listed}`"))
        );
    }

    /// Whether the worker takes a code for a job's own words (`JOB_FAILURE`).
    fn readable(code: &str) -> bool {
        let words: Vec<_> = code.split('-').collect();
        (2..=4).contains(&words.len())
            && words.iter().all(|word| {
                (2..=20).contains(&word.len()) && word.bytes().all(|b| b.is_ascii_lowercase())
            })
    }

    #[test]
    fn every_failure_has_a_code_the_worker_reads() {
        let socket = include_str!(
            "../../../../../../../infrastructure/platform-runtime/projection-socket.ts"
        );
        assert!(socket.contains(r"|[a-z]{2,20}(?:-[a-z]{2,20}){1,3}(?:-\\d{3}(?:-"));
        for code in [
            STALE,
            UNADMITTED,
            OPERATION,
            CASE,
            UNANSWERED,
            STILL_THERE,
            NOT_RECORDED,
            REFUSED,
            UNAVAILABLE,
        ] {
            assert!(readable(code), "{code}");
        }
        for fault in [
            Fault::Deadline,
            Fault::Transport,
            Fault::Denied,
            Fault::Throttled,
            Fault::Provider,
            Fault::Invalid,
        ] {
            for step in ["delete", "confirm"] {
                let code = format!("{step}-{}", fault.code());
                assert!(readable(&code), "{code}");
            }
        }
    }
}
