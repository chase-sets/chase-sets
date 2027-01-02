use std::{
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

use catalog_source_observation_run_status::{
    RunStatus,
    linked_run::{
        LINKED_RUN_SQL, LinkedRun, LinkedRunError, LinkedRunQuery, LinkedRunRead, LinkedRunRow,
        RunOwner, observe_linked_run,
    },
};
use serde_json::{Value, json};

struct Store {
    reply: Result<Option<LinkedRunRow>, &'static str>,
    calls: usize,
}

impl LinkedRunRead for Store {
    type Error = &'static str;

    async fn linked_run(
        &mut self,
        query: LinkedRunQuery<'_>,
    ) -> Result<Option<LinkedRunRow>, Self::Error> {
        assert_eq!(
            query.bindings(),
            [
                "cat-run",
                "tenant",
                "acc_a",
                "usr_a",
                "Operator cancelled provider import job."
            ]
        );
        self.calls += 1;
        std::mem::replace(&mut self.reply, Err("unexpected second read"))
    }
}

fn run<T>(future: impl Future<Output = T>) -> T {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("synthetic adapter unexpectedly blocked"),
    }
}

fn owner() -> RunOwner<'static> {
    RunOwner::from_admitted_context("tenant", "acc_a", "usr_a")
}

fn row(selected: usize, links: Vec<Value>) -> Value {
    json!({ "job_id": "cat-run", "fanout": "completed", "selected": selected, "links": links })
}

fn linked(job: Value) -> Value {
    json!({ "link": "attached-to-child-payload", "job": job })
}

fn job(status: &str, phase: &str) -> Value {
    json!({
        "status": status, "phase": phase, "extension_scope": false,
        "lease_expired": false, "failed_outcomes": false, "operator_cancelled": false,
    })
}

fn observe(value: Value) -> Result<Option<LinkedRun>, LinkedRunError<&'static str>> {
    let mut store = Store {
        reply: Ok(Some(serde_json::from_value(value).unwrap())),
        calls: 0,
    };
    let result = run(observe_linked_run(&mut store, "cat-run", owner()));
    assert_eq!(store.calls, 1);
    result
}

#[test]
fn fixed_statement_derives_child_ids_exclusively_from_the_actor_bound_parent() {
    assert!(LINKED_RUN_SQL.contains("parent.job_id = $1"));
    assert!(LINKED_RUN_SQL.contains("parent.job_kind = 'catalog-sync-scope'"));
    for side in ["parent", "child"] {
        for (field, param) in [
            ("'tenantId'", 2),
            ("'audit'->'forAccountId'", 3),
            ("'audit'->'performedByUserId'", 4),
        ] {
            assert!(LINKED_RUN_SQL.contains(&format!(
                "{side}.event_context->{field} = to_jsonb(${param}::text)"
            )));
        }
    }
    assert!(LINKED_RUN_SQL.contains("child.job_id = link.value->>'childJobId'"));
    assert!(LINKED_RUN_SQL.contains("parent.result->'childJobs'"));
    assert!(LINKED_RUN_SQL.contains("ORDER BY link.ordinality"));
    assert!(LINKED_RUN_SQL.contains("child.error_message = $5"));
    assert!(!LINKED_RUN_SQL.contains("SELECT *"));
}

#[test]
fn absent_parent_and_storage_error_are_distinct_and_incomplete_identity_never_reads() {
    let mut store = Store {
        reply: Ok(None),
        calls: 0,
    };
    for invalid in [
        RunOwner::from_admitted_context("", "acc_a", "usr_a"),
        RunOwner::from_admitted_context("tenant", "", "usr_a"),
        RunOwner::from_admitted_context("tenant", "acc_a", ""),
    ] {
        assert_eq!(
            run(observe_linked_run(&mut store, "cat-run", invalid)),
            Err(LinkedRunError::InvalidRequest),
        );
    }
    assert_eq!(
        run(observe_linked_run(&mut store, "", owner())),
        Err(LinkedRunError::InvalidRequest),
    );
    assert_eq!(store.calls, 0);
    assert_eq!(
        run(observe_linked_run(&mut store, "cat-run", owner())),
        Ok(None)
    );
    store.reply = Err("unavailable");
    assert_eq!(
        run(observe_linked_run(&mut store, "cat-run", owner())),
        Err(LinkedRunError::Storage("unavailable")),
    );
}

#[test]
fn one_snapshot_distinguishes_an_unsettled_child_from_a_pruned_settled_reuse() {
    let settled = json!({ "link": "reused-settled-child-job", "job": null });
    for (snapshot, status) in [
        (row(1, vec![]), RunStatus::Queued),
        (row(1, vec![linked(Value::Null)]), RunStatus::Queued),
        (
            row(2, vec![settled.clone(), linked(Value::Null)]),
            RunStatus::Running,
        ),
        (
            row(
                2,
                vec![settled.clone(), linked(job("completed", "completed"))],
            ),
            RunStatus::Completed,
        ),
        (row(2, vec![settled]), RunStatus::Partial),
    ] {
        assert_eq!(
            observe(snapshot),
            Ok(Some(LinkedRun {
                run_id: "cat-run".into(),
                status,
                support_diagnostic: (status == RunStatus::Partial)
                    .then(|| "Scope Sync Run ended partial.".into()),
            })),
        );
    }
}

#[test]
fn preserves_the_operator_cancellation_and_extension_cases() {
    let mut cancelled = job("failed", "completed");
    cancelled["operator_cancelled"] = json!(true);
    let mut extension = job("running", "waiting-for-extension");
    extension["extension_scope"] = json!(true);
    extension["lease_expired"] = json!(true);
    let mut partial = job("completed", "completed");
    partial["failed_outcomes"] = json!(true);
    for (facts, status) in [
        (cancelled, RunStatus::Cancelled),
        (extension, RunStatus::Running),
        (partial, RunStatus::Partial),
    ] {
        assert_eq!(
            observe(row(1, vec![linked(facts)])),
            Ok(Some(LinkedRun {
                run_id: "cat-run".into(),
                status,
                support_diagnostic: match status {
                    RunStatus::Cancelled => Some("Scope Sync Run ended cancelled.".into()),
                    RunStatus::Partial => Some("Scope Sync Run ended partial.".into()),
                    _ => None,
                },
            }))
        );
    }
}

#[test]
fn reports_only_the_classified_owned_result_from_the_status_snapshot() {
    let mut child = job("completed", "completed");
    child["job_error"] = json!("SYNTHDATA");
    child["failed_outcomes"] = json!(true);
    child["result_failed"] = json!(2);
    child["failed_reasons"] = json!([
        "MTGJSON request failed with HTTP 503. SYNTHDATA",
        "Catalog provider 'scrydex' source observation normalization failed at normalizedObservation.fields.setName.0: SYNTHDATA"
    ]);
    let mut link = linked(child);
    link["provider"] = json!("scrydex");
    link["unit"] = json!("scrydex:lorcana:single-card");
    link["link_error"] = json!("SYNTHDATA");
    let mut snapshot = row(1, vec![link]);
    snapshot["run_error"] = json!("SYNTHDATA");
    assert_eq!(
        observe(snapshot),
        Ok(Some(LinkedRun {
            run_id: "cat-run".into(),
            status: RunStatus::Partial,
            support_diagnostic: Some(
                "source-observation-normalization-failed: normalizedObservation.fields.setName"
                    .into(),
            ),
        }))
    );
}

#[test]
fn a_unit_linked_to_the_job_of_another_one_has_failed() {
    let of = |unit: Value, asked: Value| {
        let mut child = job("completed", "completed");
        child["asked_unit"] = asked;
        child["result_failed"] = json!(0);
        let mut link = linked(child);
        link["provider"] = json!("tcgplayer");
        link["unit"] = unit;
        link
    };
    let own = || of(json!("cards"), json!(" cards "));
    let said = |links| observe(row(2, links)).unwrap().unwrap();
    for other in [
        own(),
        of(json!("more"), json!(" ")),
        of(json!("more"), Value::Null),
    ] {
        assert_eq!(said(vec![own(), other]).status, RunStatus::Completed);
    }
    for other in [
        of(json!("more"), json!("cards")),
        of(Value::Null, json!("cards")),
    ] {
        assert_eq!(said(vec![own(), other]).status, RunStatus::Partial);
    }
    // Nothing of the other unit's job is told of this one.
    let mut other = of(json!("more"), json!("cards"));
    other["job"]["job_error"] = json!("extension-unavailable");
    let run = said(vec![other]);
    assert_eq!(run.status, RunStatus::Failed);
    assert_eq!(
        run.support_diagnostic.as_deref(),
        Some("Scope Sync Run ended failed: tcgplayer / more (failed).")
    );
}

#[test]
fn malformed_or_wrong_run_snapshots_never_report_completion() {
    let mut foreign = row(1, vec![linked(job("completed", "completed"))]);
    foreign["job_id"] = json!("different-run");
    let mut malformed_links = row(1, vec![]);
    malformed_links["links"] = Value::Null;
    let mut missing_selection = row(1, vec![]);
    missing_selection["selected"] = Value::Null;
    for snapshot in [
        foreign,
        malformed_links,
        missing_selection,
        row(0, vec![linked(job("completed", "completed"))]),
        row(1, vec![linked(job("completed", "invented"))]),
        row(1, vec![json!({ "link": "invented", "job": null })]),
        row(
            1,
            vec![json!({ "link": "child-enqueue-failed", "job": job("completed", "completed") })],
        ),
    ] {
        assert_eq!(observe(snapshot), Err(LinkedRunError::InvalidSnapshot));
    }
}
