use std::{
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

use catalog_source_observation_run_status::{
    linked_run::RunOwner,
    public_run::{
        PUBLIC_RUN_SQL, PublicRunError, PublicRunQuery, PublicRunRead, PublicRunRow,
        read_public_run,
    },
};
use serde_json::{Value, json};

struct Store {
    reply: Result<Option<PublicRunRow>, &'static str>,
    calls: usize,
}

impl PublicRunRead for Store {
    type Error = &'static str;

    async fn public_run(
        &mut self,
        query: PublicRunQuery<'_>,
    ) -> Result<Option<PublicRunRow>, Self::Error> {
        self.calls += 1;
        assert_eq!(query.bindings(), ["run/%+", "tnt", "acc", "usr"]);
        std::mem::replace(&mut self.reply, Err("unexpected second query"))
    }
}

fn run<T>(future: impl Future<Output = T>) -> T {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("fixture unexpectedly blocked"),
    }
}

fn owner() -> RunOwner<'static> {
    RunOwner::from_admitted_context("tnt", "acc", "usr")
}

fn context(user: &str) -> Value {
    json!({ "tenantId": "tnt", "audit": { "forAccountId": "acc", "performedByUserId": user } })
}

fn fixture() -> Value {
    json!({
        "parent": {
            "jobId": "run/%+", "jobKind": "catalog-sync-scope", "status": "completed",
            "eventContext": context("usr"),
            "payload": json!({ "scope": {}, "selectedUnits": [{}], "preview": {} }).to_string(),
            "result": json!({ "childJobs": [{
                "providerKey": "fixture", "unitKey": "unit", "profileKey": "profile", "profileVersion": "v1",
                "displayName": "Fixture", "childExecutionScope": {},
                "childJobId": "child", "syncRunLinkState": "reused-settled-child-job",
                "errorMessage": null
            }] }).to_string(),
            "createdAt": "2026-01-02T10:11:12.345Z", "updatedAt": "2026-01-02T10:11:13.456Z"
        },
        "children": {"child": {
            "lease_expired": true,
            "record": {
                "jobId": "child", "status": "completed", "eventContext": context("usr"),
                "payload": json!({ "action": "import", "scope": { "provider": " fixture " } }).to_string(),
                "progress": json!({ "phase": "completed", "completed": 3, "total": 4 }).to_string(),
                "result": json!({ "failed": 0 }).to_string(), "errorMessage": null,
                "createdAt": "2026-01-02T10:11:12.345Z", "updatedAt": "2026-01-02T10:11:13.456Z"
            }
        }}
    })
}

fn read(row: Value) -> Result<Option<Value>, PublicRunError<&'static str>> {
    let mut store = Store {
        reply: Ok(Some(serde_json::from_value(row).unwrap())),
        calls: 0,
    };
    let result = run(read_public_run(&mut store, "run/%+", owner()));
    assert_eq!(store.calls, 1);
    result
}

#[test]
fn statement_binds_both_actors_and_only_reads_children_named_by_the_parent() {
    assert!(PUBLIC_RUN_SQL.contains("parent.job_id = $1"));
    assert!(PUBLIC_RUN_SQL.contains("parent.job_kind = 'catalog-sync-scope'"));
    assert!(PUBLIC_RUN_SQL.contains("child.job_id = linked.id"));
    assert!(PUBLIC_RUN_SQL.contains("decoded.result->'childJobs'"));
    for side in ["decoded", "identity"] {
        for (path, binding) in [
            ("'tenantId'", 2),
            ("'audit'->'forAccountId'", 3),
            ("'audit'->'performedByUserId'", 4),
        ] {
            assert!(PUBLIC_RUN_SQL.contains(&format!(
                "{side}.owner->{path} = to_jsonb(${binding}::text)"
            )));
        }
    }
    assert!(!PUBLIC_RUN_SQL.contains("SELECT *"));
    assert!(!PUBLIC_RUN_SQL.contains("claim_owner_id"));
    assert!(!PUBLIC_RUN_SQL.contains("reused-settled-child-job")); // Own settled rows still have a public snapshot.
    assert!(PUBLIC_RUN_SQL.contains("statement_timestamp()"));
    assert!(PUBLIC_RUN_SQL.contains("AT TIME ZONE 'UTC'"));
}

#[test]
fn not_found_storage_failure_and_malformed_row_remain_distinct() {
    let mut store = Store {
        reply: Err("database unavailable"),
        calls: 0,
    };
    for input in [
        RunOwner::from_admitted_context("", "acc", "usr"),
        RunOwner::from_admitted_context("tnt", "", "usr"),
        RunOwner::from_admitted_context("tnt", "acc", ""),
    ] {
        assert_eq!(
            run(read_public_run(&mut store, "run/%+", input)),
            Err(PublicRunError::InvalidRequest)
        );
    }
    assert_eq!(
        run(read_public_run(&mut store, "", owner())),
        Err(PublicRunError::InvalidRequest)
    );
    assert_eq!(store.calls, 0);
    assert_eq!(
        run(read_public_run(&mut store, "run/%+", owner())),
        Err(PublicRunError::Storage("database unavailable"))
    );
    store.reply = Ok(None);
    assert_eq!(
        run(read_public_run(&mut store, "run/%+", owner())),
        Ok(None)
    );
    let mut bad = fixture();
    bad["parent"]["jobId"] = json!("different");
    assert_eq!(read(bad), Err(PublicRunError::InvalidSnapshot));
    let mut bad = fixture();
    bad["parent"]["eventContext"] = context("foreign");
    assert_eq!(read(bad), Err(PublicRunError::InvalidSnapshot));
    let mut bad = fixture();
    bad["parent"]["result"] = json!("broken");
    assert_eq!(read(bad), Err(PublicRunError::InvalidSnapshot));
}

#[test]
fn settled_keeps_owned_targets_and_refuses_foreign_rows_before_payload_decode() {
    let mut row = fixture();
    let visible = read(row.clone()).unwrap().unwrap();
    assert_eq!(visible["status"], "completed");
    assert_eq!(
        visible["progress"]["providerTargets"],
        json!({"completed":3,"total":4})
    );
    assert_eq!(
        visible["childJobs"][0]["job"]["scope"],
        json!({"provider":"fixture"})
    );
    assert!(visible["childJobs"][0]["job"].get("eventContext").is_none());

    row["children"]["child"]["record"]["eventContext"] = context("foreign");
    row["children"]["child"]["record"]["payload"] = json!("foreign intentionally not decoded");
    row["children"]["child"]["record"]["errorMessage"] = json!("foreign error");
    let foreign = read(row.clone()).unwrap().unwrap();
    row["children"] = json!({});
    assert_eq!(read(row).unwrap().unwrap(), foreign);
    assert_eq!(foreign["status"], "completed");
    assert_eq!(foreign["childJobs"][0]["job"], Value::Null);
    assert_eq!(
        foreign["progress"]["providerTargets"],
        json!({"completed":1,"total":1})
    );
}

#[test]
fn a_unit_linked_to_the_job_of_another_one_has_failed_and_is_told_nothing_of_it() {
    for (asked, is_own) in [(" unit ", true), (" ", true), ("another", false)] {
        let mut row = fixture();
        let scope = json!({ "provider": "fixture", "ingestionUnitKey": asked });
        row["children"]["child"]["record"]["payload"] =
            json!({ "action": "import", "scope": scope });
        let run = read(row).unwrap().unwrap();
        let child = &run["childJobs"][0];
        assert_eq!(child["job"].is_null(), !is_own);
        let (status, words, targets) = match is_own {
            true => ("completed", Value::Null, json!({"completed":3,"total":4})),
            false => (
                "failed",
                json!("This unit was not asked for. Sync it again."),
                json!({"completed":1,"total":1}),
            ),
        };
        assert_eq!(run["status"], status);
        assert_eq!(child["status"], status);
        assert_eq!(child["errorMessage"], words);
        assert_eq!(run["progress"]["providerTargets"], targets);
    }
}

#[test]
fn absent_child_array_keeps_the_selected_unit_count() {
    for result in [Value::Null, json!({}), json!({ "childJobs": null })] {
        let mut row = fixture();
        row["parent"]["result"] = result;
        let response = read(row).unwrap().unwrap();
        assert_eq!(response["status"], "queued");
        assert_eq!(response["childJobs"], json!([]));
        assert_eq!(
            response["progress"]["providerTargets"],
            json!({"completed":0,"total":1})
        );
    }
}
