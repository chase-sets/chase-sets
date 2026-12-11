use serde_json::{Value, json, value::to_raw_value};

use super::super::tests::{DetailRead, now, parse, row, run, scope};
use super::*;

const ID: &str = "job/%+";
type Stored = StoredJobEvent<Box<RawValue>>;

struct History {
    calls: Vec<(String, i32)>,
    rows: Result<Vec<Stored>, &'static str>,
}

impl ReadEventPage for History {
    type Snapshot = Box<RawValue>;
    type Error = &'static str;

    async fn select_event_page(
        &mut self,
        statement: &str,
        job_id: &str,
        after_sequence: i32,
    ) -> Result<Vec<Stored>, Self::Error> {
        assert_eq!(
            statement.split_whitespace().collect::<Vec<_>>().join(" "),
            "SELECT sequence, event_name, snapshot, created_at FROM catalog_source_observation_integration_job_events WHERE job_id = $1 AND sequence > $2 ORDER BY sequence ASC LIMIT 100"
        );
        self.calls.push((job_id.to_owned(), after_sequence));
        std::mem::replace(&mut self.rows, Err("second query"))
    }
}

fn event(sequence: i32, snapshot: Value) -> Stored {
    StoredJobEvent {
        sequence,
        event_name: "job.status".into(),
        snapshot: to_raw_value(&snapshot).unwrap(),
        created_at: "2026-12-10T12:00:01.123Z".into(),
    }
}

fn history(rows: Vec<Stored>) -> History {
    History {
        rows: Ok(rows),
        calls: Vec::new(),
    }
}

#[test]
fn does_not_issue_a_replay_handle_for_unadmitted_detail() {
    let reads = IntegrationJobReads::from_installed_extensions(false);
    let context = scope();
    let admit = |rows| {
        run(IntegrationReplay::admit(
            &reads,
            DetailRead(rows),
            ID,
            &context,
            now,
        ))
    };
    assert!(admit(Ok(vec![])).unwrap().is_none());
    for (key, value) in [
        ("job_kind", json!("catalog-sync-scope")),
        ("job_kind", json!("extension-set-names")),
        ("event_context", Value::Null),
        (
            "event_context",
            json!({
                "tenantId": "tenant",
                "audit": {"forAccountId": "account", "performedByUserId": "foreign"}
            }),
        ),
    ] {
        let mut stored = row(ID);
        stored[key] = value;
        stored["payload"] = json!("unreachable");
        assert!(admit(Ok(vec![parse(stored)])).unwrap().is_none());
    }
    assert!(matches!(
        admit(Err("owner read unavailable")),
        Err(ReadFailure::Database("owner read unavailable"))
    ));
}

#[test]
fn reads_one_page_for_the_admitted_job_and_preserves_the_stored_public_snapshots() {
    let context = scope();
    let replay = run(IntegrationReplay::admit(
        &IntegrationJobReads::from_installed_extensions(false),
        DetailRead(Ok(vec![parse(row(ID))])),
        ID,
        &context,
        now,
    ))
    .unwrap()
    .unwrap();
    assert_eq!(replay.connection_key(), "account:account:user:actor");
    let running = json!({"jobId": ID, "status": "running", "result": null});
    let completed = json!({"jobId": ID, "status": "completed", "result": {"outcomes": [{"status": "accepted"}]}});
    let mut db = history(vec![
        event(8, json!(running.to_string())),
        event(12, completed.clone()),
    ]);
    let page = run(replay.read_page(&mut db, 7)).unwrap();
    assert_eq!(db.calls, [(ID.to_owned(), 7)]);
    assert_eq!(page[0].sequence, 8);
    assert_eq!(page[0].created_at, "2026-12-10T12:00:01.123Z");
    assert_eq!(page[0].event_name, "job.status");
    assert_eq!(from_str::<Value>(page[0].snapshot.get()).unwrap(), running);
    assert_eq!(page[1].sequence, 12);
    assert_eq!(
        from_str::<Value>(page[1].snapshot.get()).unwrap(),
        completed
    );
}

#[test]
fn rejects_invalid_history_instead_of_truncating_or_rebinding_it() {
    let context = scope();
    let replay = run(IntegrationReplay::admit(
        &IntegrationJobReads::from_installed_extensions(false),
        DetailRead(Ok(vec![parse(row(ID))])),
        ID,
        &context,
        now,
    ))
    .unwrap()
    .unwrap();
    let mut bad_name = event(8, json!({"jobId": ID, "status": "running"}));
    bad_name.event_name = "job.status\ndata: injected".into();
    for row in [
        bad_name,
        event(8, json!({"jobId": "other", "status": "running"})),
        event(8, json!({"jobId": ID, "status": "unknown"})),
        event(8, json!("not JSON")),
    ] {
        assert!(matches!(
            run(replay.read_page(&mut history(vec![row]), 7)),
            Err(HistoryFailure::InvalidSnapshot)
        ));
    }
    let mut db = history(vec![]);
    assert!(matches!(
        run(replay.read_page(&mut db, i32::MAX as u64 + 1)),
        Err(HistoryFailure::Query(EventHistoryError::CursorOutOfRange))
    ));
    assert!(db.calls.is_empty());
    let mut db = history(vec![event(6, json!({"jobId": ID, "status": "running"}))]);
    assert!(matches!(
        run(replay.read_page(&mut db, 7)),
        Err(HistoryFailure::Query(EventHistoryError::InvalidPage))
    ));
}
