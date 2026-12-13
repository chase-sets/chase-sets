use std::{
    future::{Future, ready},
    pin::pin,
    task::{Context, Poll, Waker},
};

use chase_sets_platform_runtime::DurableJobReadBindings;
use serde_json::json;

use super::*;

const NOW: &str = "2026-12-10T12:00:00.000Z";

struct RecordingRead {
    rows: Result<Vec<Row>, &'static str>,
    active: bool,
    extensions: bool,
}

impl DurableJobReadConnection for RecordingRead {
    type Row = Row;
    type Error = &'static str;

    fn select_jobs(
        &mut self,
        sql: &str,
        bindings: DurableJobReadBindings<'_>,
    ) -> impl Future<Output = Result<Vec<Row>, Self::Error>> {
        assert!(sql.starts_with("SELECT "));
        assert!(sql.contains("FROM catalog_source_observation_integration_durable_jobs WHERE "));
        assert!(sql.contains("job_kind = ANY($1::text[])"));
        assert!(sql.contains("event_context->>'tenantId' = $2::text"));
        assert!(sql.contains("event_context->'audit'->>'forAccountId' = $3::text"));
        assert!(sql.contains("event_context->'audit'->>'performedByUserId' = $4::text"));
        assert_eq!(sql.contains("status IN ('queued', 'running')"), self.active);
        assert!(sql.ends_with(if self.active {
            "ORDER BY created_at ASC, job_id ASC LIMIT $5"
        } else {
            "ORDER BY updated_at DESC, created_at DESC, job_id ASC LIMIT $5"
        }));
        assert_eq!(
            bindings,
            DurableJobReadBindings::Scoped {
                job_kinds: Some(if self.extensions {
                    &[
                        "import",
                        "reapply",
                        "extension-set-names",
                        "extension-sealed-products",
                    ]
                } else {
                    &["import", "reapply"]
                }),
                scope: DurableJobReadScope {
                    tenant_id: Some("tenant"),
                    for_account_id: Some("account"),
                    performed_by_user_id: Some("actor"),
                },
                limit: if self.active { 51 } else { 50 },
            }
        );
        ready(std::mem::replace(&mut self.rows, Err("second query")))
    }
}

pub(super) fn run<T>(f: impl Future<Output = T>) -> T {
    match pin!(f).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(output) => output,
        Poll::Pending => panic!("fixture SELECT must resolve immediately"),
    }
}

pub(super) fn scope() -> JobScope {
    JobScope::from_admitted_context("tenant".into(), "account".into(), "actor".into())
}

pub(super) fn now() -> i128 {
    timestamp_ms(NOW).expect("valid fixture timestamp")
}

pub(super) fn row(id: impl ToString) -> Value {
    json!({
        "job_id": id.to_string(),
        "job_kind": "import",
        "status": "queued",
        "payload": {
            "action": "import",
            "scope": {"provider": "  tcgplayer ", "profileKey": "  "},
            "internalPayload": "not a public field"
        },
        "progress": {"phase": "queued", "total": 2},
        "event_context": {
            "tenantId": "tenant", "audit": {"forAccountId": "account", "performedByUserId": "actor"}
        },
        "created_at": NOW, "updated_at": NOW,
    })
}

pub(super) fn parse(value: Value) -> Row {
    from_str(&value.to_string()).unwrap()
}

fn jobs(stored: &[StoredJob]) -> Vec<Value> {
    stored
        .iter()
        .map(|stored| {
            assert_eq!(stored.owner.as_ref(), Some(&scope()));
            from_str(stored.job.get()).unwrap()
        })
        .collect()
}

pub(super) struct DetailRead(pub(super) Result<Vec<Row>, &'static str>);

impl DurableJobReadConnection for DetailRead {
    type Row = Row;
    type Error = &'static str;

    fn select_jobs(
        &mut self,
        sql: &str,
        bindings: DurableJobReadBindings<'_>,
    ) -> impl Future<Output = Result<Vec<Row>, Self::Error>> {
        assert!(sql.starts_with("SELECT "));
        assert!(sql.ends_with(
            "FROM catalog_source_observation_integration_durable_jobs WHERE job_id = $1"
        ));
        assert_eq!(bindings, DurableJobReadBindings::JobId("job/%+"));
        ready(std::mem::replace(&mut self.0, Err("second query")))
    }
}

#[test]
fn detail_requires_exact_requested_id_kind_and_owner_before_projection() {
    let source = IntegrationJobReads::from_installed_extensions(false);
    let read = |rows| run(source.detail(DetailRead(rows), "job/%+", &scope(), now));
    let stored = read(Ok(vec![parse(row("job/%+"))])).unwrap().unwrap();
    let view: Value = from_str(stored.get()).unwrap();
    assert_eq!(view["jobId"], "job/%+");
    assert_eq!(view["action"], "import");
    assert_eq!(view["scope"], json!({"provider":"tcgplayer"}));
    assert!(read(Ok(vec![])).unwrap().is_none());
    assert!(matches!(
        read(Err("offline")),
        Err(ReadFailure::Database("offline"))
    ));

    for (key, replacement) in [
        ("job_id", json!("not-requested")),
        ("job_kind", json!("catalog-sync-scope")),
        ("job_kind", json!("extension-set-names")),
        ("event_context", Value::Null),
        (
            "event_context",
            json!({"tenantId": "foreign", "audit": {
                "forAccountId": "account", "performedByUserId": "actor"
            }}),
        ),
    ] {
        let mut stored = row("job/%+");
        stored[key] = replacement;
        stored["payload"] = json!("not a valid public payload");
        assert!(read(Ok(vec![parse(stored)])).unwrap().is_none());
    }
}

#[test]
fn active_window_probes_one_extra_and_does_not_refill_after_scope_filtering() {
    let mut foreign = row(0);
    foreign["event_context"]["audit"]["performedByUserId"] = json!("other");
    foreign["payload"] = json!("not even decodable");
    let rows = std::iter::once(parse(foreign))
        .chain((1..51).map(|index| parse(row(index))))
        .collect();
    let source = IntegrationJobReads::from_installed_extensions(false);
    let over = run(source.active(
        RecordingRead {
            rows: Ok(rows),
            active: true,
            extensions: false,
        },
        &scope(),
        now,
    ))
    .unwrap();
    assert!(matches!(over.completeness, Completeness::Incomplete));
    let over = jobs(&over.jobs);
    assert_eq!(over.len(), 49);
    assert_eq!(over.first().unwrap()["jobId"], "1");
    assert_eq!(over.last().unwrap()["jobId"], "49");

    let within = run(source.active(
        RecordingRead {
            rows: Ok(vec![parse(row(1))]),
            active: true,
            extensions: false,
        },
        &scope(),
        now,
    ))
    .unwrap();
    assert!(matches!(within.completeness, Completeness::Complete));
    assert_eq!(within.jobs.len(), 1);
}

#[test]
fn recent_rechecks_all_owner_fields_before_decoding_the_public_job() {
    let mut tenant = row("foreign-tenant");
    tenant["event_context"]["tenantId"] = json!("different");
    let mut account = row("foreign-account");
    account["event_context"]["audit"]["forAccountId"] = json!("different");
    let mut actor = row("foreign-actor");
    actor["event_context"]["audit"]["performedByUserId"] = json!("different");
    let mut missing = row("missing");
    missing["event_context"] = Value::Null;
    let mut kind = row("not-installed");
    kind["job_kind"] = json!("extension-set-names");
    let invalid = [tenant, account, actor, missing, kind].map(|mut entry| {
        entry["payload"] = json!("invalid");
        parse(entry)
    });
    let mut owned = row("visible");
    for key in ["payload", "progress", "event_context"] {
        owned[key] = json!(owned[key].to_string());
    }
    let stored = run(
        IntegrationJobReads::from_installed_extensions(false).recent(
            RecordingRead {
                rows: Ok(invalid.into_iter().chain([parse(owned)]).collect()),
                active: false,
                extensions: false,
            },
            &scope(),
            now,
        ),
    )
    .unwrap();
    assert_eq!(
        jobs(&stored),
        [json!({
            "jobId": "visible", "syncRunId": null, "action": "import",
            "scope": {"provider": "tcgplayer"}, "profileSnapshot": null, "reapplyProfileMode": null,
            "status": "queued", "operatorStatus": "queued",
            "consistency": {
                "duplicateSubmissionPolicy": "reuse-active-job",
                "profileSnapshotPolicy": "snapshotted-at-enqueue",
                "retryResumePolicy": "skip-completed-outcomes",
                "partialFailurePolicy": "mixed-outcomes",
                "workUnitClaimPolicy": "leased-job-turns"
            },
            "progress": {"phase": "queued", "total": 2}, "result": null,
            "errorMessage": null, "createdAt": NOW, "startedAt": null, "completedAt": null, "updatedAt": NOW
        })]
    );
}

#[test]
fn scoped_results_keep_database_order_and_incumbent_operator_status_precedence() {
    let mut states = Vec::new();
    let cases = [
        (
            "same-lease",
            "running",
            "fetching",
            Some(NOW),
            None,
            None,
            "stale",
        ),
        (
            "live-lease",
            "queued",
            "fetching",
            Some("2026-12-10T12:00:00.001Z"),
            None,
            None,
            "running",
        ),
        (
            "bad-lease",
            "running",
            "fetching",
            Some("invalid"),
            None,
            None,
            "stale",
        ),
        (
            "cancelled",
            "failed",
            "completed",
            None,
            Some(CANCELLED),
            Some(1),
            "cancelled",
        ),
        (
            "not-cancelled",
            "failed",
            "completed",
            None,
            Some("Operator cancelled provider import job"),
            None,
            "failed",
        ),
        (
            "partial",
            "completed",
            "failed",
            None,
            None,
            Some(1),
            "partial",
        ),
        (
            "completed-phase",
            "queued",
            "completed",
            None,
            None,
            Some(0),
            "completed",
        ),
        (
            "failed-phase",
            "running",
            "failed",
            None,
            None,
            None,
            "failed",
        ),
    ];
    for (id, status, phase, lease, error, failed, _) in cases {
        let mut value = row(id);
        value["status"] = json!(status);
        value["progress"]["phase"] = json!(phase);
        value["claimed_until"] = json!(lease);
        value["error_message"] = json!(error);
        if let Some(failed) = failed {
            value["result"] = json!({"failed": failed});
        }
        states.push(parse(value));
    }
    let mut sealed = row("extension");
    sealed["job_kind"] = json!("extension-sealed-products");
    sealed["status"] = json!("running");
    sealed["progress"]["phase"] = json!("waiting-for-extension");
    sealed["payload"] = json!({
        "action": "reapply", "syncRunId": "run", "scope": {
            "provider": "\u{feff}provider ",
            "execution": "extension-sealed-products",
            "setName": "  Sealed Name  ",
            "productId": "\u{85}id\u{85}",
        },
        "profileSnapshot": {"profileKey": "sealed"},
        "reapplyProfileMode": "original-source-profile",
    });
    states.push(parse(sealed));
    let stored = run(IntegrationJobReads::from_installed_extensions(true).recent(
        RecordingRead {
            rows: Ok(states),
            active: false,
            extensions: true,
        },
        &scope(),
        now,
    ))
    .unwrap();
    let stored = jobs(&stored);
    assert_eq!(stored.len(), cases.len() + 1);
    for (entry, (id, _, _, _, _, _, operator_status)) in stored.iter().zip(cases) {
        assert_eq!(entry["jobId"], id);
        assert_eq!(entry["operatorStatus"], operator_status);
    }
    let extension = stored.last().unwrap();
    assert_eq!(extension["jobId"], "extension");
    assert_eq!(extension["operatorStatus"], "running");
    assert_eq!(
        extension["scope"],
        json!({
            "provider": "provider", "execution": "extension-sealed-products", "setName": "  Sealed Name  ",
            "productId": "\u{85}id\u{85}"
        })
    );
    assert_eq!(
        extension["profileSnapshot"],
        json!({"profileKey": "sealed"})
    );
    assert_eq!(extension["syncRunId"], "run");
    assert_eq!(extension["reapplyProfileMode"], "original-source-profile");
    assert_eq!(
        extension["consistency"]["workUnitClaimPolicy"],
        "leased-work-units"
    );
}

#[test]
fn source_errors_do_not_look_like_empty_windows() {
    let source = IntegrationJobReads::from_installed_extensions(false);
    assert!(matches!(
        run(source.recent(
            RecordingRead {
                rows: Err("SELECT failed"),
                active: false,
                extensions: false,
            },
            &scope(),
            now
        )),
        Err(ReadFailure::Database("SELECT failed"))
    ));
    let mut malformed = row("owned");
    malformed["payload"] = json!({"action": "import", "scope": {"productId": 12}});
    assert!(matches!(
        run(source.recent(
            RecordingRead {
                rows: Ok(vec![parse(malformed)]),
                active: false,
                extensions: false,
            },
            &scope(),
            now
        )),
        Err(ReadFailure::Row(_))
    ));
}
