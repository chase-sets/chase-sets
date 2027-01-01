use super::command::{self, Command, Image};
use super::operation::*;
use super::*;
use serde_json::{Value, json};

const OPERATION: &str = "sao_01JZ0000000000000000000000";

/// The incumbent files this port follows: name, length and FNV-1a.
const PINS: [(&str, usize, u64); 4] = [
    ("cleanup-locator.ts", 6072, 0xb44e_3f88_1180_ef28),
    ("attachment-operation.ts", 24103, 0xe5d6_4cc7_a66a_3eb1),
    ("attachment-policy.ts", 567, 0xee6f_6016_ee2a_33c8),
    ("attachment-reference.ts", 1450, 0xb12e_bf57_c338_57d8),
];

/// `createAttachmentManifest` over two images, as the incumbent rendered it.
fn staged() -> Value {
    json!({
        "owner": { "tenantId": "tnt_1", "accountId": "acc_1", "supportRequestId": "sup_1", "operationId": OPERATION },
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
const FINGERPRINT: &str = "328488e04d1e71cdb1a3e20ee3de61c682b8b48c44866258542fd6e6968cc829";

/// `attachmentManifestReferences` of that manifest.
fn references() -> Value {
    json!([
        format!(
            "support-attachment:v1:sea_ozwhg25wdzaffoup4fbsqcmhpklrhx36tnljdemorge73hzadyda:{}:jpg",
            "a".repeat(64)
        ),
        format!(
            "support-attachment:v1:sea_uv5jdygjxlkcusem7ad75kfzxisoys5y2ljelu4z43tddtazojua:{}:webp",
            "b".repeat(64)
        ),
    ])
}

/// One operation's history, each fact a minute after the one before.
fn history(facts: &[(&str, Value)]) -> Vec<Fact> {
    facts
        .iter()
        .enumerate()
        .map(|(at, (kind, payload))| Fact {
            id: format!("evt_{at}"),
            stream: format!("support.attachment-operation-sup_1-{OPERATION}"),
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

fn admitted(index: u32, attempt: u32) -> (&'static str, Value) {
    (PUT_ADMITTED, json!({ "index": index, "attempt": attempt }))
}
fn settled(index: u32, attempt: u32, outcome: &str) -> (&'static str, Value) {
    (
        PUT_SETTLED,
        json!({ "index": index, "attempt": attempt, "outcome": outcome }),
    )
}
fn stored(index: u32) -> (&'static str, Value) {
    (STORED, json!({ "index": index }))
}
fn required() -> (&'static str, Value) {
    (CLEANUP_REQUIRED, json!({ "reason": "human-request" }))
}
fn claimed(attempt: u32) -> (&'static str, Value) {
    (
        CLEANUP_CLAIMED,
        json!({
            "attempt": attempt,
            "manifestFingerprint": FINGERPRINT,
            "bindingId": "primary-1",
            "bindingRevision": 3,
            "claimedAt": "2026-12-01T00:30:00.000Z",
        }),
    )
}
fn reference() -> (&'static str, Value) {
    (
        REFERENCE_CLAIMED,
        json!({
            "evidenceId": "evidence_1",
            "attachments": references(),
            "submittedAt": "2026-12-01T00:30:00.000Z",
        }),
    )
}
/// Both images put and stored.
fn complete() -> Vec<(&'static str, Value)> {
    vec![
        (STAGED, staged()),
        admitted(0, 1),
        settled(0, 1, "completed"),
        stored(0),
        admitted(1, 1),
        settled(1, 1, "completed"),
        stored(1),
    ]
}
fn with(
    mut facts: Vec<(&'static str, Value)>,
    more: &[(&'static str, Value)],
) -> Vec<(&'static str, Value)> {
    facts.extend_from_slice(more);
    facts
}

fn located(facts: &[(&str, Value)]) -> (&'static str, Option<String>) {
    let locator = locate(&history(facts)).unwrap().unwrap();
    assert_eq!(locator.version, facts.len() as i64);
    assert_eq!(
        locator.last_activity_at,
        format!("2026-12-01T00:{:02}:00.000Z", facts.len() - 1)
    );
    (locator.state, locator.eligible_at)
}
fn refused(facts: &[(&str, Value)]) -> bool {
    located(facts) == ("invalid-history", None)
}
fn at(text: &str) -> Option<String> {
    Some(text.to_owned())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(
        REPLAY.checkpoint,
        format!("{PROJECTION}:platform-operations:v1")
    );
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:platform-operations.{PROJECTION}")
    );
    assert_eq!(
        REPLAY.subscription,
        format!("platform-operations.{PROJECTION}")
    );
}

#[test]
fn a_stream_id_gives_its_request_and_operation() {
    let id = |request: &str, operation: &str| {
        format!("support.attachment-operation-{request}-{operation}")
    };
    let split = |stream: &str| stream_ids(stream).map(|(a, b)| (a.to_owned(), b.to_owned()));
    let hundred = format!("sup_{}", "x".repeat(100));
    for request in ["sup_1", "sup_a-b_C", "sup_-", hundred.as_str()] {
        assert_eq!(
            split(&id(request, OPERATION)),
            Some((request.to_owned(), OPERATION.to_owned()))
        );
    }
    // The pattern takes any 26 of the alphabet, not only a ULID in range.
    let late = format!("sao_{}", "Z".repeat(26));
    assert!(split(&id("sup_1", &late)).is_some());
    let long = format!("sup_{}", "x".repeat(101));
    for stream in [
        id("sup_", OPERATION),
        id(&long, OPERATION),
        id("sup_a.b", OPERATION),
        id("sup_\u{e9}", OPERATION),
        id("acc_1", OPERATION),
        id("sup_1", "sao_01JZ000000000000000000000I"),
        id("sup_1", "sao_01jz0000000000000000000000"),
        id("sup_1", "sup_01JZ0000000000000000000000"),
        format!("{}0", id("sup_1", OPERATION)),
        "support.attachment-operation-".to_owned(),
        format!("support.attachment-operation-{OPERATION}"),
        format!("support.request-sup_1-{OPERATION}"),
        format!(
            "support.attachment-operation-sup_1\u{e9}{}",
            &OPERATION[1..]
        ),
    ] {
        assert_eq!(stream_ids(&stream), None, "{stream}");
    }
}

#[test]
fn every_state_derives_from_the_complete_history() {
    assert_eq!(locate(&[]), Ok(None));
    // Open: a day after the last fact, or the grace after the last put.
    assert_eq!(
        located(&[(STAGED, staged())]),
        ("open", at("2026-12-02T00:00:00.000Z"))
    );
    assert_eq!(
        located(&complete()),
        ("open", at("2026-12-02T00:06:00.000Z"))
    );
    assert_eq!(
        located(&[(STAGED, staged()), admitted(0, 1)]),
        ("retained-unsettled", None)
    );
    // Cleanup is pending from the first fact, or the grace after the last put.
    assert_eq!(
        located(&[(STAGED, staged()), required()]),
        ("cleanup-pending", at("2026-12-01T00:00:00.000Z"))
    );
    let pending = with(complete(), &[required()]);
    assert_eq!(
        located(&pending),
        ("cleanup-pending", at("2026-12-01T00:09:30.000Z"))
    );
    let claim = with(pending, &[claimed(1)]);
    assert_eq!(
        located(&claim),
        ("cleanup-pending", at("2026-12-01T00:09:30.000Z"))
    );
    let failed = with(
        claim.clone(),
        &[(
            CLEANUP_FAILED,
            json!({ "attempt": 1, "reason": "delete-failed" }),
        )],
    );
    assert_eq!(located(&failed).0, "cleanup-pending");
    assert_eq!(
        located(&with(
            failed,
            &[
                claimed(2),
                claimed(3),
                (DELETED_UNREFERENCED, json!({ "attempt": 3 }))
            ]
        )),
        ("deleted-unreferenced", None)
    );
    let held = with(complete(), &[reference()]);
    assert_eq!(located(&held), ("reference-held", None));
    let evidence = json!({ "evidenceId": "evidence_1" });
    assert_eq!(
        located(&with(held.clone(), &[(REFERENCED, evidence.clone())])),
        ("reference-held", None)
    );
    let released = with(held, &[(REFERENCE_CLAIM_RELEASED, evidence)]);
    assert_eq!(located(&released).0, "open");
    assert_eq!(located(&with(released, &[reference()])).0, "reference-held");
    // Cleanup of an operation that never staged anything.
    assert_eq!(located(&[required()]), ("unstaged", None));
    // An admitted put may settle after cleanup is required.
    let late = [(STAGED, staged()), admitted(0, 1), required()];
    assert_eq!(located(&late), ("retained-unsettled", None));
    assert_eq!(
        located(&with(late.to_vec(), &[settled(0, 1, "failed")])).0,
        "cleanup-pending"
    );
}

#[test]
fn a_manifest_is_only_the_one_the_incumbent_builds() {
    let edited = |edit: &dyn Fn(&mut Value)| {
        let mut manifest = staged();
        edit(&mut manifest);
        refused(&[(STAGED, manifest)])
    };
    assert!(!edited(&|_| {}));
    // Member order and a whole number's form are not part of a JSON value.
    assert!(!edited(&|m| m["items"][0]["byteSize"] = json!(1024.0)));
    type Edit<'a> = &'a dyn Fn(&mut Value);
    let edits: [(&str, Edit<'_>); 19] = [
        ("tenant", &|m| m["owner"]["tenantId"] = json!("tnt_2")),
        ("prefix", &|m| m["owner"]["accountId"] = json!("usr_1")),
        ("operation", &|m| {
            m["owner"]["operationId"] = json!("sao_81JZ0000000000000000000000")
        }),
        ("owner member", &|m| m["owner"]["extra"] = json!(1)),
        ("profile", &|m| {
            m["profile"] = json!("support-evidence-raster/v2")
        }),
        ("encoder profile", &|m| {
            m["encoderFingerprint"]["profile"] = json!("other")
        }),
        ("encoder empty", &|m| {
            m["encoderFingerprint"]["libc"] = json!("")
        }),
        ("encoder long", &|m| {
            m["encoderFingerprint"]["libc"] = json!("x".repeat(101))
        }),
        ("encoder number", &|m| {
            m["encoderFingerprint"]["libc"] = json!(1)
        }),
        ("no items", &|m| m["items"] = json!([])),
        ("items", &|m| m["items"] = json!({})),
        ("order", &|m| m["items"].as_array_mut().unwrap().swap(0, 1)),
        ("attachment", &|m| {
            m["items"][0]["attachmentId"] = json!("sea_1")
        }),
        ("sha", &|m| {
            m["items"][0]["canonicalSha256"] = json!("A".repeat(64))
        }),
        ("type", &|m| {
            m["items"][0]["contentType"] = json!("image/gif")
        }),
        ("size", &|m| m["items"][0]["byteSize"] = json!(10_485_761)),
        ("fraction", &|m| m["items"][0]["byteSize"] = json!(1.5)),
        ("fingerprint", &|m| {
            m["manifestFingerprint"] = json!("0".repeat(64))
        }),
        ("missing", &|m| {
            m.as_object_mut().unwrap().remove("manifestFingerprint");
        }),
    ];
    for (name, edit) in edits {
        assert!(edited(edit), "{name}");
    }
}

#[test]
fn a_fact_the_incumbent_refuses_makes_the_history_invalid() {
    let staged_only = || vec![(STAGED, staged())];
    let cleanup = || with(complete(), &[required()]);
    let claim = |key: &str, value: Value| {
        let (kind, mut data) = claimed(1);
        data[key] = value;
        with(cleanup(), &[(kind, data)])
    };
    let hold = |key: &str, value: Value| {
        let (kind, mut data) = reference();
        data[key] = value;
        with(complete(), &[(kind, data)])
    };
    let cases: Vec<(&str, Vec<(&str, Value)>)> = vec![
        ("restaged", with(staged_only(), &[(STAGED, staged())])),
        ("unstaged put", vec![admitted(0, 1)]),
        ("index", with(staged_only(), &[admitted(2, 1)])),
        ("attempt", with(staged_only(), &[admitted(0, 2)])),
        (
            "extra member",
            with(
                staged_only(),
                &[(STORED, json!({ "index": 0, "attempt": 1 }))],
            ),
        ),
        (
            "text index",
            with(staged_only(), &[(STORED, json!({ "index": "0" }))]),
        ),
        ("array", with(staged_only(), &[(STORED, json!([0]))])),
        ("stored twice", with(staged_only(), &[stored(0), stored(0)])),
        (
            "put after stored",
            with(staged_only(), &[stored(0), admitted(0, 1)]),
        ),
        (
            "unknown attempt",
            with(staged_only(), &[admitted(0, 1), settled(0, 2, "completed")]),
        ),
        (
            "settled twice",
            with(
                staged_only(),
                &[
                    admitted(0, 1),
                    settled(0, 1, "completed"),
                    settled(0, 1, "completed"),
                ],
            ),
        ),
        (
            "outcome",
            with(staged_only(), &[admitted(0, 1), settled(0, 1, "lost")]),
        ),
        (
            "work after a failed put",
            with(
                staged_only(),
                &[admitted(0, 1), settled(0, 1, "failed"), admitted(1, 1)],
            ),
        ),
        (
            "other type",
            with(
                staged_only(),
                &[("support.attachment-operation.moved", json!({}))],
            ),
        ),
        ("reason", {
            with(
                staged_only(),
                &[(CLEANUP_REQUIRED, json!({ "reason": "tidy" }))],
            )
        }),
        ("cleanup twice", with(cleanup(), &[required()])),
        ("stored in cleanup", {
            with(staged_only(), &[required(), stored(0)])
        }),
        ("claim before cleanup", with(complete(), &[claimed(1)])),
        ("claim attempt", with(cleanup(), &[claimed(2)])),
        (
            "claim fingerprint",
            claim("manifestFingerprint", json!("0".repeat(64))),
        ),
        ("claim binding", claim("bindingId", json!("Primary"))),
        ("claim revision", claim("bindingRevision", json!(0))),
        (
            "claim revision range",
            claim("bindingRevision", json!(2_147_483_648_i64)),
        ),
        (
            "claim time form",
            claim("claimedAt", json!("2026-12-01T00:30:00Z")),
        ),
        (
            "claim time date",
            claim("claimedAt", json!("2026-02-30T00:30:00.000Z")),
        ),
        (
            "claim with an unsettled put",
            with(staged_only(), &[admitted(0, 1), required(), claimed(1)]),
        ),
        (
            "deletion of another attempt",
            with(
                cleanup(),
                &[claimed(1), (DELETED_UNREFERENCED, json!({ "attempt": 2 }))],
            ),
        ),
        (
            "failure reason",
            with(
                cleanup(),
                &[
                    claimed(1),
                    (CLEANUP_FAILED, json!({ "attempt": 1, "reason": "late" })),
                ],
            ),
        ),
        (
            "settling under a claim",
            with(cleanup(), &[claimed(1), settled(0, 1, "completed")]),
        ),
        (
            "partly stored reference",
            with(staged_only(), &[stored(0), reference()]),
        ),
        ("evidence", hold("evidenceId", json!("evidence 1"))),
        ("attachments", hold("attachments", json!([]))),
        ("blank time", hold("submittedAt", json!(""))),
        ("numeric time", hold("submittedAt", json!(5))),
        (
            "another evidence",
            with(
                complete(),
                &[reference(), (REFERENCED, json!({ "evidenceId": "e2" }))],
            ),
        ),
        (
            "cleanup of a held reference",
            with(complete(), &[reference(), required()]),
        ),
    ];
    for (name, facts) in cases {
        assert!(refused(&facts), "{name}");
        // Nothing after a refused fact makes the history valid again.
        assert!(refused(&with(facts, &[required()])), "{name}");
    }
}

/// What the evidence cleanup takes from an operation beside its state.
#[test]
fn an_operation_names_its_owner_and_its_files_and_goes_on_from_there() {
    let operation = replay(&history(&with(complete(), &[required()]))).unwrap();
    let manifest = operation.manifest.as_ref().unwrap();
    assert_eq!(
        manifest.owner,
        Owner {
            tenant: "tnt_1".to_owned(),
            account: "acc_1".to_owned(),
            request: "sup_1".to_owned(),
            operation: OPERATION.to_owned(),
        }
    );
    assert_eq!(manifest.fingerprint, FINGERPRINT);
    assert_eq!(
        json!(manifest.references().collect::<Vec<_>>()),
        references()
    );
    assert_eq!(
        manifest.storage_keys(),
        [
            format!(
                "support-evidence/sup_1/sea_ozwhg25wdzaffoup4fbsqcmhpklrhx36tnljdemorge73hzadyda/{}.jpg",
                "a".repeat(64)
            ),
            format!(
                "support-evidence/sup_1/sea_uv5jdygjxlkcusem7ad75kfzxisoys5y2ljelu4z43tddtazojua/{}.webp",
                "b".repeat(64)
            ),
        ]
    );
    let attachments = include_str!("../../../api/attachments.ts");
    assert!(attachments.contains("return `support-evidence/${storageSegment(supportRequestId)}/${attachmentId}/${sha256}.${supportEvidenceAttachmentExtension(contentType)}`;"));
    assert!(attachments.contains(r#"return value.trim().replace(/[^a-zA-Z0-9_-]/g, "_");"#));

    let (kind, claim) = claimed(1);
    let next = operation.then(kind, &claim).unwrap();
    assert_eq!(
        (next.status, next.cleanup_attempts),
        (Status::CleanupClaimed, 1)
    );
    // The operation it came from is as it was.
    assert_eq!(
        (operation.status, operation.cleanup_attempts),
        (Status::CleanupRequired, 0)
    );
    let (kind, second) = claimed(2);
    assert_eq!(operation.then(kind, &second), Err(Stop::Invalid));
    assert_eq!(next.then(kind, &second).unwrap().cleanup_attempts, 2);
}

#[test]
fn a_time_form_the_port_does_not_evaluate_stops_the_pass() {
    let (kind, mut data) = reference();
    data["submittedAt"] = json!("1 Dec 2026");
    let facts = with(complete(), &[(kind, data)]);
    assert_eq!(locate(&history(&facts)), Err(Stop::Time));
    let mut unread = history(&complete());
    unread.last_mut().unwrap().recorded_at = "soon".to_owned();
    assert_eq!(locate(&unread), Err(Stop::Time));
}

/// The replay is the incumbent subscription as Platform Operations' worker
/// graph contract records it.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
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
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
}

/// Platform Operations declares a truncating group over the one table, with no
/// revision or manifest subscription of its own, read from itself. The handler
/// set reads its histories from the context's own event store.
#[test]
fn the_context_declares_the_truncating_group() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("optionalSourceContextNames").is_none());
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(TRUNCATE, format!("TRUNCATE TABLE {}", OWNED_TABLES[0]));
    assert!(
        context["eventSubscriptions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|g| g["projectionName"] != json!(PROJECTION))
    );
    let runtime = include_str!("../../../api/runtime.ts").replace("\r\n", "\n");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        ...supportEvidenceCleanupLocatorProjection,
        handlers: buildSupportEvidenceCleanupLocatorHandlers(deps.db, deps.eventStore),
      }),"#
    ));
}

/// FNV-1a over the text, a stable fingerprint of an incumbent file.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// The statement is the incumbent's text, and every file the port follows is
/// pinned, so a change to any of them fails until the port is revisited.
#[test]
fn the_port_follows_the_incumbent_files() {
    let locator = include_str!("../../cleanup-locator.ts").replace("\r\n", "\n");
    assert!(locator.contains(&format!("`{UPSERT_SQL}`,\n")));
    let files = [
        ("cleanup-locator.ts", locator.as_str()),
        (
            "attachment-operation.ts",
            include_str!("../../../domain/attachment-operation.ts"),
        ),
        (
            "attachment-policy.ts",
            include_str!("../../../domain/attachment-policy.ts"),
        ),
        (
            "attachment-reference.ts",
            include_str!("../../../domain/attachment-reference.ts"),
        ),
    ]
    .map(|(name, text)| {
        let text = text.replace("\r\n", "\n");
        (name, text.len(), fnv(&text))
    });
    assert_eq!(files, PINS, "an incumbent file changed: revisit the port");
}

fn owner() -> Owner {
    Owner {
        tenant: "tnt_1".into(),
        account: "acc_1".into(),
        request: "sup_1".into(),
        operation: OPERATION.into(),
    }
}

#[test]
fn a_manifest_is_made_as_the_incumbent_makes_it() {
    let (a, b) = ("a".repeat(64), "b".repeat(64));
    let image = |sha256, content_type, length| Image {
        sha256,
        content_type,
        length,
    };
    let images = [
        image(a.as_str(), "image/jpeg", 1024),
        image(b.as_str(), "image/webp", 10_485_760),
    ];
    let encoder = staged()["encoderFingerprint"].clone();
    let made = command::staged(&owner(), &encoder, &images).unwrap();
    assert_eq!(made, staged());
    let long = image(a.as_str(), "image/jpeg", 10_485_761);
    for images in [&[][..], &[long], &[images[0]; 6]] {
        let refused = command::staged(&owner(), &encoder, images);
        assert_eq!(refused, Err(Stop::Invalid));
    }
    let nobody = Owner {
        operation: "sao_1".into(),
        ..owner()
    };
    assert!(command::staged(&nobody, &encoder, &images).is_err());
}

#[test]
fn an_upload_is_decided_as_the_incumbent_decides_it() {
    let after = |facts: &[(&str, Value)]| replay(&history(facts)).unwrap();
    let begun = (STAGED, staged());
    let mut other = staged();
    other["encoderFingerprint"]["libc"] = json!("musl");
    let mut rest = other.clone();
    rest.as_object_mut().unwrap().remove("manifestFingerprint");
    other["manifestFingerprint"] = json!(fingerprint(&rest));
    let manifest = staged();
    let same = Command::Stage(&manifest);
    let different = Command::Stage(&other);
    let admit = |index, attempt| Command::Admit { index, attempt };
    let settle = |index, attempt, is_completed| Command::Settle {
        index,
        attempt,
        is_completed,
    };
    let clean = Command::RequireCleanup("put-failed");
    let put = || vec![begun.clone(), admitted(0, 1)];
    let failed = with(put(), &[settled(0, 1, "failed")]);
    let cleaning = with(put(), &[required()]);
    let held = with(complete(), &[reference()]);
    let claim = with(vec![begun.clone(), required()], &[claimed(1)]);
    // What it says, None for nothing, and an error for a refusal.
    for (facts, command, said) in [
        (vec![], same, Ok(Some(STAGED))),
        (vec![], admit(0, 1), Err(Stop::Invalid)),
        (vec![], Command::Stored(0), Err(Stop::Invalid)),
        (put(), same, Ok(None)),
        (put(), different, Err(Stop::Invalid)),
        (complete(), same, Ok(None)),
        (held.clone(), same, Ok(None)),
        (cleaning.clone(), same, Err(Stop::Invalid)),
        (claim.clone(), same, Err(Stop::Invalid)),
        (put(), admit(0, 2), Ok(Some(PUT_ADMITTED))),
        (put(), admit(0, 1), Err(Stop::Invalid)),
        (put(), admit(2, 1), Err(Stop::Invalid)),
        (complete(), admit(0, 2), Err(Stop::Invalid)),
        (failed.clone(), admit(0, 2), Err(Stop::Invalid)),
        (cleaning.clone(), admit(0, 2), Err(Stop::Invalid)),
        (held.clone(), admit(0, 2), Err(Stop::Invalid)),
        (put(), settle(0, 1, true), Ok(Some(PUT_SETTLED))),
        (put(), settle(0, 2, true), Err(Stop::Invalid)),
        (put(), settle(0, 0, true), Err(Stop::Invalid)),
        (put(), settle(1, 1, true), Err(Stop::Invalid)),
        (failed.clone(), settle(0, 1, false), Ok(None)),
        (failed.clone(), settle(0, 1, true), Err(Stop::Invalid)),
        (cleaning.clone(), settle(0, 1, true), Ok(Some(PUT_SETTLED))),
        (
            with(failed.clone(), &[required()]),
            settle(0, 1, false),
            Ok(None),
        ),
        (claim.clone(), settle(0, 1, true), Err(Stop::Invalid)),
        (held.clone(), settle(0, 1, true), Err(Stop::Invalid)),
        (put(), Command::Stored(0), Ok(Some(STORED))),
        (complete(), Command::Stored(0), Ok(None)),
        (held.clone(), Command::Stored(0), Ok(None)),
        (failed.clone(), Command::Stored(0), Err(Stop::Invalid)),
        (cleaning.clone(), Command::Stored(0), Err(Stop::Invalid)),
        (vec![begun.clone()], clean, Ok(Some(CLEANUP_REQUIRED))),
        (failed, clean, Ok(Some(CLEANUP_REQUIRED))),
        (cleaning, clean, Ok(None)),
        (claim, clean, Ok(None)),
        (held, clean, Err(Stop::Invalid)),
    ] {
        let before = after(&facts);
        let decided = before.decide(command);
        let told = decided.clone().map(|made| made.map(|(kind, ..)| kind));
        assert_eq!(told, said, "{command:?} after {}", facts.len());
        if let Ok(Some((kind, data, next))) = decided {
            assert_eq!(next, after(&with(facts, &[(kind, data)])));
        }
    }
}
