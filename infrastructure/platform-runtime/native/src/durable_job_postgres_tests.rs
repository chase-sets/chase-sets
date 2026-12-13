use std::pin::pin;
use std::task::{Context, Poll, Waker};

use serde_json::json;

use super::*;

const JOBS: &str = "discovery_google_shopping_sync_jobs";
const EVENTS: &str = "discovery_google_shopping_sync_job_events";
const CLAIM: DurableJobClaim<'static> = DurableJobClaim {
    job_id: "job-1",
    owner_id: "worker-1",
    ttl_ms: 1501,
};

struct Transaction {
    calls: Vec<&'static str>,
    drained: bool,
    fail: Option<&'static str>,
    fail_rollback: bool,
    expected_job: String,
    row_job: Option<String>,
    sequence: Option<i32>,
    renew_rows: u64,
    results: Vec<Option<Value>>,
    projected_state: Option<(&'static str, Value)>,
    release_backoff: (i32, i32),
    cancellations: Vec<Vec<String>>,
    requeues: Vec<RequeueReceipt>,
    enqueued_contexts: Vec<Option<Value>>,
}

#[derive(Debug, Eq, PartialEq)]
struct RequeueReceipt {
    result: Option<Value>,
    error_message: Option<String>,
    statuses: Vec<String>,
    expired_only: bool,
}

impl Default for Transaction {
    fn default() -> Self {
        Self {
            calls: vec![],
            drained: true,
            fail: None,
            fail_rollback: false,
            expected_job: CLAIM.job_id.into(),
            row_job: Some(CLAIM.job_id.into()),
            sequence: Some(3),
            renew_rows: 1,
            results: vec![],
            projected_state: None,
            release_backoff: (1_000, 60_000),
            cancellations: vec![],
            requeues: vec![],
            enqueued_contexts: vec![],
        }
    }
}

impl Transaction {
    fn call(&mut self, name: &'static str) -> Result<(), &'static str> {
        self.calls.push(name);
        if self.fail == Some(name) {
            Err(name)
        } else {
            Ok(())
        }
    }
}

impl DurableJobProgressTransaction for Transaction {
    type Row = Value;
    type Error = &'static str;

    fn drained(&self) -> bool {
        self.drained
    }

    async fn renew_autocommit(
        &mut self,
        sql: &str,
        claim: DurableJobClaim<'_>,
    ) -> Result<u64, Self::Error> {
        assert!(self.drained);
        assert_eq!(claim, CLAIM);
        let sql = sql.split_whitespace().collect::<Vec<_>>().join(" ");
        assert_eq!(
            sql,
            "UPDATE discovery_google_shopping_sync_jobs SET claimed_until = now() + ($3::text || ' milliseconds')::interval, updated_at = now() WHERE job_id = $1 AND claim_owner_id = $2 AND status = 'running' AND claimed_until > now()"
        );
        self.call("renew")?;
        Ok(self.renew_rows)
    }

    async fn begin(&mut self) -> Result<(), Self::Error> {
        assert!(self.drained);
        self.call("begin")?;
        self.drained = false;
        Ok(())
    }

    async fn update(
        &mut self,
        sql: &str,
        claim: DurableJobClaim<'_>,
        progress: &Value,
        result: Option<&Value>,
    ) -> Result<Option<(String, Self::Row)>, Self::Error> {
        assert!(!self.drained);
        assert_eq!(
            (claim.job_id, claim.owner_id, claim.ttl_ms),
            (self.expected_job.as_str(), CLAIM.owner_id, CLAIM.ttl_ms)
        );
        let sql = sql.split_whitespace().collect::<Vec<_>>().join(" ");
        assert_eq!(
            sql,
            "UPDATE discovery_google_shopping_sync_jobs SET progress = $3::jsonb, result = COALESCE($4::jsonb, result), claimed_until = now() + ($5::text || ' milliseconds')::interval, updated_at = now() WHERE job_id = $1 AND claim_owner_id = $2 AND status = 'running' AND claimed_until > now() RETURNING job_id, job_kind, status, payload, progress, result, error_message, event_context, claim_owner_id, claimed_until, attempt_count, next_eligible_at, created_at, started_at, completed_at, updated_at"
        );
        self.call("update")?;
        self.results.push(result.cloned());
        Ok(self
            .row_job
            .clone()
            .map(|id| (id, json!({ "progress": progress, "payload": "private" }))))
    }

    async fn append_status(
        &mut self,
        sql: &str,
        job_id: &str,
        snapshot: &Value,
    ) -> Result<Option<i32>, Self::Error> {
        assert!(!self.drained);
        assert_eq!(job_id, self.expected_job);
        let mut expected = json!({ "progress": { "completed": 7 } });
        if let Some((status, field)) = &self.projected_state {
            expected["status"] = json!(status);
            expected["outcome"] = field.clone();
        }
        assert_eq!(snapshot, &expected);
        let sql = sql.split_whitespace().collect::<Vec<_>>().join(" ");
        assert_eq!(
            sql,
            "INSERT INTO discovery_google_shopping_sync_job_events (job_id, sequence, event_name, snapshot, created_at) SELECT $1, coalesce(max(sequence), 0) + 1, 'status', $2::jsonb, now() FROM discovery_google_shopping_sync_job_events WHERE job_id = $1 RETURNING sequence"
        );
        self.call("append")?;
        Ok(self.sequence)
    }

    async fn notify_status(
        &mut self,
        sql: &'static str,
        channel: &str,
        payload: &str,
    ) -> Result<(), Self::Error> {
        assert!(!self.drained);
        assert_eq!(sql, "SELECT pg_notify($1, $2)");
        assert_eq!(channel, EVENTS);
        let expected = r#"{"schemaVersion":1,"payloadVersion":1,"kind":"durable-job.event","source":"durable-job-store","emittedAt":"1970-01-01T00:00:00.000Z","payload":{"jobId":"job-1","sequence":3}}"#;
        assert_eq!(
            payload,
            expected.replace(
                "\"sequence\":3",
                &format!("\"sequence\":{}", self.sequence.unwrap())
            )
        );
        self.call("notify")
    }

    async fn commit(&mut self) -> Result<(), Self::Error> {
        assert!(!self.drained);
        self.call("commit")?;
        self.drained = true;
        Ok(())
    }

    async fn rollback(&mut self) -> Result<(), Self::Error> {
        assert!(!self.drained);
        self.call("rollback")?;
        if self.fail_rollback {
            return Err("rollback");
        }
        self.drained = true;
        Ok(())
    }
}

impl DurableJobEnqueueTransaction for Transaction {
    async fn insert_job(
        &mut self,
        sql: &str,
        bindings: DurableJobEnqueueRequest<'_>,
    ) -> Result<Option<(String, Self::Row)>, Self::Error> {
        assert!(!self.drained);
        assert_eq!(bindings.job_id, self.expected_job);
        assert_eq!(bindings.job_kind, "google-shopping-sync");
        assert_eq!(bindings.payload, &json!({ "item": "private" }));
        assert_eq!(
            sql.split_whitespace().collect::<Vec<_>>().join(" "),
            "INSERT INTO discovery_google_shopping_sync_jobs ( job_id, job_kind, status, payload, progress, event_context, created_at, updated_at ) VALUES ($1, $2, 'queued', $3::jsonb, $4::jsonb, $5::jsonb, now(), now()) RETURNING job_id, job_kind, status, payload, progress, result, error_message, event_context, claim_owner_id, claimed_until, attempt_count, next_eligible_at, created_at, started_at, completed_at, updated_at"
        );
        self.call("insert")?;
        self.enqueued_contexts.push(bindings.event_context.cloned());
        self.projected_state = Some(("queued", Value::Null));
        Ok(self.row_job.clone().map(|id| {
            let row = json!({
                "jobId": id,
                "status": "queued",
                "progress": bindings.progress,
                "payload": bindings.payload,
                "eventContext": bindings.event_context,
            });
            (id, row)
        }))
    }
}

impl DurableJobTerminalTransaction for Transaction {
    async fn finalize(
        &mut self,
        sql: &str,
        job_id: &str,
        owner_id: &str,
        progress: &Value,
        outcome: DurableJobTerminalOutcome<'_>,
    ) -> Result<Option<(String, Self::Row)>, Self::Error> {
        assert!(!self.drained);
        assert_eq!(
            (job_id, owner_id),
            (self.expected_job.as_str(), CLAIM.owner_id)
        );
        let (status, field, expected_sql) = match outcome {
            DurableJobTerminalOutcome::Completed(result) => (
                "completed",
                result.clone(),
                "UPDATE discovery_google_shopping_sync_jobs SET status = 'completed', progress = $3::jsonb, result = $4::jsonb, error_message = NULL, claimed_until = NULL, completed_at = now(), updated_at = now() WHERE job_id = $1 AND claim_owner_id = $2 AND status = 'running' AND claimed_until > now() RETURNING job_id, job_kind, status, payload, progress, result, error_message, event_context, claim_owner_id, claimed_until, attempt_count, next_eligible_at, created_at, started_at, completed_at, updated_at",
            ),
            DurableJobTerminalOutcome::Failed(error) => (
                "failed",
                json!(error),
                "UPDATE discovery_google_shopping_sync_jobs SET status = 'failed', progress = $3::jsonb, error_message = $4, claim_owner_id = NULL, claimed_until = NULL, completed_at = now(), updated_at = now() WHERE job_id = $1 AND claim_owner_id = $2 AND status = 'running' AND claimed_until > now() RETURNING job_id, job_kind, status, payload, progress, result, error_message, event_context, claim_owner_id, claimed_until, attempt_count, next_eligible_at, created_at, started_at, completed_at, updated_at",
            ),
        };
        assert_eq!(
            sql.split_whitespace().collect::<Vec<_>>().join(" "),
            expected_sql
        );
        self.call("finalize")?;
        self.projected_state = Some((status, field.clone()));
        Ok(self.row_job.clone().map(|id| (
            id,
            json!({"progress": progress, "status": status, "outcome": field, "payload": "private"}),
        )))
    }
}

impl DurableJobCancelTransaction for Transaction {
    async fn cancel_job(
        &mut self,
        sql: &str,
        job_id: &str,
        progress: &Value,
        error_message: &str,
        allowed_statuses: &[&str],
    ) -> Result<Option<(String, Self::Row)>, Self::Error> {
        assert!(!self.drained);
        assert_eq!(job_id, self.expected_job);
        assert_eq!(error_message, "Operator cancelled job.");
        let sql = sql.split_whitespace().collect::<Vec<_>>().join(" ");
        assert_eq!(
            sql,
            "UPDATE discovery_google_shopping_sync_jobs SET status = 'failed', progress = $2::jsonb, error_message = $3, claim_owner_id = NULL, claimed_until = NULL, completed_at = now(), updated_at = now() WHERE job_id = $1 AND status = ANY($4::text[]) RETURNING job_id, job_kind, status, payload, progress, result, error_message, event_context, claim_owner_id, claimed_until, attempt_count, next_eligible_at, created_at, started_at, completed_at, updated_at"
        );
        self.cancellations.push(
            allowed_statuses
                .iter()
                .map(|status| (*status).to_owned())
                .collect(),
        );
        self.call("cancel")?;
        Ok(self.row_job.clone().map(|id| {
            (
                id,
                json!({
                    "status": "failed",
                    "outcome": error_message,
                    "progress": progress,
                    "payload": "private",
                }),
            )
        }))
    }
}

impl DurableJobRequeueTransaction for Transaction {
    async fn requeue_job(
        &mut self,
        sql: &str,
        bindings: DurableJobRequeueBindings<'_>,
    ) -> Result<Option<(String, Self::Row)>, Self::Error> {
        assert!(!self.drained);
        assert_eq!(bindings.job_id, self.expected_job);
        assert_eq!(
            sql.split_whitespace().collect::<Vec<_>>().join(" "),
            "UPDATE discovery_google_shopping_sync_jobs SET status = 'queued', progress = $2::jsonb, result = COALESCE($3::jsonb, result), error_message = $4, claim_owner_id = NULL, claimed_until = NULL, attempt_count = 0, next_eligible_at = now(), completed_at = NULL, updated_at = now() WHERE job_id = $1 AND status = ANY($5::text[]) AND ($6::boolean = false OR claimed_until IS NULL OR claimed_until <= now()) RETURNING job_id, job_kind, status, payload, progress, result, error_message, event_context, claim_owner_id, claimed_until, attempt_count, next_eligible_at, created_at, started_at, completed_at, updated_at"
        );
        self.requeues.push(RequeueReceipt {
            result: bindings.result.cloned(),
            error_message: bindings.error_message.map(str::to_owned),
            statuses: bindings
                .allowed_statuses
                .iter()
                .map(|status| (*status).to_owned())
                .collect(),
            expired_only: bindings.require_expired_claim,
        });
        self.call("requeue")?;
        Ok(self.row_job.clone().map(|id| {
            (
                id,
                json!({"progress": bindings.progress, "status": "queued", "outcome": null}),
            )
        }))
    }
}

impl DurableJobReleaseTransaction for Transaction {
    async fn release_claim(
        &mut self,
        sql: &str,
        bindings: DurableJobReleaseBindings<'_>,
    ) -> Result<Option<(String, Self::Row)>, Self::Error> {
        assert!(!self.drained);
        assert_eq!(
            (bindings.job_id, bindings.owner_id),
            (self.expected_job.as_str(), CLAIM.owner_id),
        );
        assert_eq!(
            (bindings.backoff_base_ms, bindings.backoff_max_ms),
            self.release_backoff
        );
        assert_eq!(
            sql.split_whitespace().collect::<Vec<_>>().join(" "),
            "UPDATE discovery_google_shopping_sync_jobs AS job SET status = 'queued', progress = $3::jsonb, result = COALESCE($4::jsonb, result), claim_owner_id = NULL, claimed_until = NULL, next_eligible_at = now() + (LEAST($6::numeric, $5::numeric * power(2::numeric, LEAST(GREATEST(job.attempt_count - 1, 0), 10)) )::integer::text || ' milliseconds')::interval, updated_at = now() WHERE job_id = $1 AND claim_owner_id = $2 AND status = 'running' AND claimed_until > now() RETURNING job.job_id, job.job_kind, job.status, job.payload, job.progress, job.result, job.error_message, job.event_context, job.claim_owner_id, job.claimed_until, job.attempt_count, job.next_eligible_at, job.created_at, job.started_at, job.completed_at, job.updated_at",
        );
        self.call("release")?;
        self.results.push(bindings.result.cloned());
        self.projected_state = Some(("queued", Value::Null));
        Ok(self.row_job.clone().map(|id| {
            (
                id,
                json!({"progress": bindings.progress, "status": "queued", "outcome": null}),
            )
        }))
    }
}

fn store(db: Transaction) -> DurableJobPostgresStore<Transaction, impl FnMut(&Value) -> Value> {
    DurableJobPostgresStore::new(
        db,
        DurableJobClaimStatements::new(JOBS, EVENTS, EVENTS).unwrap(),
        |row: &Value| {
            let mut public = json!({ "progress": row["progress"] });
            if let Some(status) = row.get("status") {
                public["status"] = status.clone();
                public["outcome"] = row["outcome"].clone();
            }
            public
        },
        || OffsetDateTime::UNIX_EPOCH,
    )
}

fn ready<T>(operation: impl Future<Output = T>) -> T {
    match pin!(operation).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("recording transaction must not block"),
    }
}

#[test]
fn enqueue_binds_the_owner_context_and_commits_the_first_status_and_wake() {
    let mut store = store(Transaction {
        sequence: Some(1),
        ..Default::default()
    });
    let (payload, progress) = (json!({ "item": "private" }), json!({ "completed": 7 }));
    let context = json!({ "correlationId": "private-context" });
    for (provided, bound) in [
        (None, None),
        (Some(&Value::Null), None),
        (Some(&context), Some(&context)),
    ] {
        store.db.calls.clear();
        let row = ready(store.enqueue(DurableJobEnqueueRequest {
            job_id: CLAIM.job_id,
            job_kind: "google-shopping-sync",
            payload: &payload,
            progress: &progress,
            event_context: provided,
        }))
        .unwrap();
        assert_eq!(row["jobId"], CLAIM.job_id);
        assert_eq!(row["status"], "queued");
        assert_eq!(row["payload"], payload);
        assert_eq!(row["progress"], progress);
        assert_eq!(row["eventContext"], bound.unwrap_or(&Value::Null).clone());
        assert_eq!(store.db.enqueued_contexts.last().unwrap(), &bound.cloned());
        assert_eq!(
            store.db.calls,
            ["begin", "insert", "append", "notify", "commit"]
        );
        assert!(store.db.drained);
    }
}

#[test]
fn enqueue_never_returns_a_row_after_empty_wrong_or_unconfirmed_writes() {
    use DurableJobPostgresFailure::*;
    let payload = json!({ "item": "private" });
    let progress = json!({ "completed": 7 });
    let request = || DurableJobEnqueueRequest {
        job_id: CLAIM.job_id,
        job_kind: "google-shopping-sync",
        payload: &payload,
        progress: &progress,
        event_context: None,
    };
    for (row_job, fail, cause, calls) in [
        (
            None,
            None,
            MissingEnqueuedJob,
            &["begin", "insert", "commit"][..],
        ),
        (
            Some("different-job"),
            None,
            UnexpectedJob,
            &["begin", "insert", "rollback"][..],
        ),
        (
            Some(CLAIM.job_id),
            Some("insert"),
            Enqueue("insert"),
            &["begin", "insert", "rollback"][..],
        ),
        (
            Some(CLAIM.job_id),
            Some("commit"),
            CommitUnconfirmed("commit"),
            &["begin", "insert", "append", "notify", "commit", "rollback"][..],
        ),
    ] {
        let mut store = store(Transaction {
            row_job: row_job.map(str::to_owned),
            fail,
            ..Default::default()
        });
        assert_eq!(
            ready(store.enqueue(request())),
            Err(DurableJobWriteError {
                cause,
                rollback_failure: None,
            })
        );
        assert_eq!(store.db.calls, calls);
        assert!(store.db.drained);
    }
}

#[test]
fn renew_is_autocommit_but_progress_appends_and_notifies_before_commit() {
    let mut store = store(Transaction::default());
    assert_eq!(ready(store.renew_claim(CLAIM)), Ok(true));
    let progress = json!({ "completed": 7 });
    let result = json!({ "written": 7 });
    for result in [None, Some(None), Some(Some(&result))] {
        assert_eq!(
            ready(store.update_progress(CLAIM, &progress, result)),
            Ok(true)
        );
    }
    assert_eq!(
        store.db.calls,
        [
            "renew", "begin", "update", "append", "notify", "commit", "begin", "update", "append",
            "notify", "commit", "begin", "update", "append", "notify", "commit"
        ]
    );
    assert_eq!(store.db.results, [None, Some(Value::Null), Some(result)]);
}

#[test]
fn stale_claim_never_publishes_and_wrong_job_or_missing_sequence_rolls_back() {
    use DurableJobPostgresFailure::*;
    let mut stale = store(Transaction {
        row_job: None,
        renew_rows: 0,
        ..Transaction::default()
    });
    assert_eq!(ready(stale.renew_claim(CLAIM)), Ok(false));
    assert_eq!(
        ready(stale.update_progress(CLAIM, &Value::Null, None)),
        Ok(false)
    );
    assert_eq!(stale.db.calls, ["renew", "begin", "update", "commit"]);
    let mut wrong = store(Transaction {
        row_job: Some("job-2".into()),
        ..Transaction::default()
    });
    assert_eq!(
        ready(wrong.update_progress(CLAIM, &Value::Null, None))
            .unwrap_err()
            .cause,
        UnexpectedJob
    );
    assert_eq!(wrong.db.calls, ["begin", "update", "rollback"]);
    let mut bad_sequence = store(Transaction {
        sequence: Some(0),
        ..Transaction::default()
    });
    assert_eq!(
        ready(bad_sequence.update_progress(CLAIM, &json!({ "completed": 7 }), None))
            .unwrap_err()
            .cause,
        InvalidSequence
    );
    assert_eq!(
        bad_sequence.db.calls,
        ["begin", "update", "append", "rollback"]
    );
}

#[test]
fn failed_publication_cannot_acknowledge_progress_or_reuse_an_undrained_connection() {
    use DurableJobPostgresFailure::*;
    for (fail, cause) in [
        ("append", Append("append")),
        ("notify", Notify("notify")),
        ("commit", CommitUnconfirmed("commit")),
    ] {
        let mut store = store(Transaction {
            fail: Some(fail),
            fail_rollback: true,
            ..Transaction::default()
        });
        let progress = json!({ "completed": 7 });
        assert_eq!(
            ready(store.update_progress(CLAIM, &progress, None)),
            Err(DurableJobWriteError {
                cause,
                rollback_failure: Some("rollback")
            })
        );
        assert_eq!(store.db.calls.last(), Some(&"rollback"));
        let before = store.db.calls.len();
        assert_eq!(
            ready(store.renew_claim(CLAIM)).unwrap_err().cause,
            DrainUnconfirmed
        );
        assert_eq!(
            ready(store.update_progress(CLAIM, &progress, None))
                .unwrap_err()
                .cause,
            DrainUnconfirmed
        );
        assert_eq!(store.db.calls.len(), before);
    }
}

#[test]
fn identifiers_refuse_non_owner_input_before_any_transaction() {
    use InvalidDurableJobIdentifier::*;
    for value in [
        "",
        "schema.jobs",
        "jobs\"; SELECT",
        "JOB",
        "jobs_\u{e9}",
        &"a".repeat(64),
    ] {
        assert_eq!(
            DurableJobClaimStatements::new(value, EVENTS, EVENTS).err(),
            Some(JobsTable)
        );
        assert_eq!(
            DurableJobClaimStatements::new(JOBS, value, EVENTS).err(),
            Some(EventsTable)
        );
        assert_eq!(
            DurableJobClaimStatements::new(JOBS, EVENTS, value).err(),
            Some(NotifyChannel)
        );
    }
}

#[test]
fn notification_preserves_incumbent_escaping_and_utc_milliseconds() {
    let offset = UtcOffset::from_hms(-5, 0, 0).unwrap();
    let pre_epoch = OffsetDateTime::from_unix_timestamp_nanos(-1_000_000)
        .unwrap()
        .to_offset(offset);
    assert_eq!(
        durable_job_status_notice::<()>("job\"\\\n\u{1f640}", i32::MAX, pre_epoch).unwrap(),
        concat!(
            r#"{"schemaVersion":1,"payloadVersion":1,"kind":"durable-job.event","source":"durable-job-store","emittedAt":"1969-12-31T23:59:59.999Z","payload":{"jobId":"job\"\\\n"#,
            "\u{1f640}",
            r#"","sequence":2147483647}}"#,
        )
    );
}

#[test]
fn notification_limit_is_on_encoded_utf8_bytes_not_raw_job_id_length() {
    let notice = |id: &str| durable_job_status_notice::<()>(id, 1, OffsetDateTime::UNIX_EPOCH);
    let overhead = notice("").unwrap().len();
    let prefix = "x".repeat(4096 - overhead - 2);
    assert_eq!(notice(&format!("{prefix}\u{e9}")).unwrap().len(), 4096);
    assert_eq!(notice(&format!("{prefix}\"")).unwrap().len(), 4096);
    assert_eq!(
        notice(&format!("{prefix}\u{20ac}")),
        Err(DurableJobPostgresFailure::NoticeTooLarge)
    );
    assert_eq!(
        notice(&format!("{prefix}\"x")),
        Err(DurableJobPostgresFailure::NoticeTooLarge)
    );
}

#[test]
fn an_oversized_notice_aborts_the_update_and_append_before_commit() {
    let job = "x".repeat(4096);
    let mut store = store(Transaction {
        expected_job: job.clone(),
        row_job: Some(job.clone()),
        ..Transaction::default()
    });
    let claim = DurableJobClaim {
        job_id: &job,
        ..CLAIM
    };
    let error = ready(store.update_progress(claim, &json!({ "completed": 7 }), None)).unwrap_err();
    assert_eq!(error.cause, DurableJobPostgresFailure::NoticeTooLarge);
    assert_eq!(error.rollback_failure, None);
    assert_eq!(store.db.calls, ["begin", "update", "append", "rollback"]);
}

#[test]
fn terminal_writes_keep_distinct_result_and_error_bindings_and_publish_one_event() {
    let progress = json!({"completed": 7});
    let result = json!({"success": true});
    for (outcome, expected) in [
        (
            DurableJobTerminalOutcome::Completed(&result),
            ("completed", result.clone()),
        ),
        (
            DurableJobTerminalOutcome::Failed("worker failure"),
            ("failed", json!("worker failure")),
        ),
    ] {
        let mut store = store(Transaction::default());
        assert_eq!(ready(store.finish(CLAIM, &progress, outcome)), Ok(true));
        assert_eq!(store.db.projected_state, Some(expected));
        assert_eq!(
            store.db.calls,
            ["begin", "finalize", "append", "notify", "commit"]
        );
    }
}

#[test]
fn release_queues_one_status_event_with_store_retry_defaults_and_preserves_null_choice() {
    let mut store = store(Transaction {
        release_backoff: (2_000, 9_000),
        ..Transaction::default()
    })
    .with_retry_defaults(DurableJobAcquirePolicy::new(7, 2_000, 9_000));
    let progress = json!({"completed":7});
    assert_eq!(ready(store.release(CLAIM, &progress, None)), Ok(true));
    assert_eq!(ready(store.release(CLAIM, &progress, Some(None))), Ok(true));
    assert_eq!(store.db.results, [None, Some(Value::Null)]);
    assert_eq!(
        store.db.calls,
        [
            "begin", "release", "append", "notify", "commit", "begin", "release", "append",
            "notify", "commit"
        ],
    );
}

#[test]
fn release_does_not_publish_after_claim_refusal_or_acknowledge_a_failed_write() {
    let progress = json!({"completed":7});
    let mut refused = store(Transaction {
        row_job: None,
        ..Transaction::default()
    });
    assert_eq!(ready(refused.release(CLAIM, &progress, None)), Ok(false));
    assert_eq!(refused.db.calls, ["begin", "release", "commit"]);

    let mut failed = store(Transaction {
        fail: Some("release"),
        ..Transaction::default()
    });
    let err = ready(failed.release(CLAIM, &progress, None)).unwrap_err();
    assert_eq!(err.cause, DurableJobPostgresFailure::Release("release"));
    assert_eq!(err.rollback_failure, None);
    assert_eq!(failed.db.calls, ["begin", "release", "rollback"]);
}

#[test]
fn cancel_defaults_to_active_statuses_deduplicates_explicit_values_and_returns_the_committed_row() {
    use DurableJobStatus::*;
    let message = "Operator cancelled job.";
    let progress = json!({"completed": 7});
    let mut store = store(Transaction {
        projected_state: Some(("failed", json!(message))),
        ..Transaction::default()
    });
    for statuses in [&[][..], &[Running, Queued, Running, Failed][..]] {
        assert_eq!(
            ready(store.cancel(CLAIM.job_id, &progress, message, statuses)),
            Ok(Some(json!({
                "status": "failed", "outcome": message, "progress": progress, "payload": "private",
            })))
        );
    }
    assert_eq!(
        store.db.cancellations,
        [
            vec!["queued", "running"],
            vec!["running", "queued", "failed"]
        ]
    );
    assert_eq!(
        store.db.calls,
        [
            "begin", "cancel", "append", "notify", "commit", "begin", "cancel", "append", "notify",
            "commit"
        ]
    );
}

#[test]
fn cancel_does_not_publish_for_a_status_miss_or_return_a_row_on_failed_commit() {
    let progress = json!({"completed": 7});
    let message = "Operator cancelled job.";
    let mut refused = store(Transaction {
        row_job: None,
        ..Transaction::default()
    });
    assert_eq!(
        ready(refused.cancel(CLAIM.job_id, &progress, message, &[])),
        Ok(None)
    );
    assert_eq!(refused.db.calls, ["begin", "cancel", "commit"]);

    let mut failed = store(Transaction {
        fail: Some("commit"),
        projected_state: Some(("failed", json!(message))),
        ..Transaction::default()
    });
    let error = ready(failed.cancel(CLAIM.job_id, &progress, message, &[])).unwrap_err();
    assert_eq!(
        error.cause,
        DurableJobPostgresFailure::CommitUnconfirmed("commit")
    );
    assert_eq!(error.rollback_failure, None);
    assert_eq!(
        failed.db.calls,
        ["begin", "cancel", "append", "notify", "commit", "rollback"]
    );
}

#[test]
fn requeue_resets_attempts_preserves_result_presence_and_binds_the_expired_claim_gate() {
    use DurableJobStatus::*;
    let progress = json!({"completed": 7});
    let request = DurableJobRequeueRequest {
        job_id: CLAIM.job_id,
        progress: &progress,
        result: None,
        error_message: None,
        allowed_statuses: &[],
        require_expired_claim: false,
    };
    let mut runtime = store(Transaction {
        projected_state: Some(("queued", Value::Null)),
        ..Transaction::default()
    });
    assert_eq!(
        ready(runtime.requeue(request)),
        Ok(Some(
            json!({"progress": progress, "status": "queued", "outcome": null})
        ))
    );
    assert!(
        ready(runtime.requeue(DurableJobRequeueRequest {
            result: Some(None),
            error_message: Some("Stale job retried."),
            allowed_statuses: &[Running, Failed, Running],
            require_expired_claim: true,
            ..request
        }))
        .unwrap()
        .is_some()
    );
    assert_eq!(
        runtime.db.requeues,
        [
            RequeueReceipt {
                result: None,
                error_message: None,
                statuses: vec!["failed".into(), "completed".into()],
                expired_only: false,
            },
            RequeueReceipt {
                result: Some(Value::Null),
                error_message: Some("Stale job retried.".into()),
                statuses: vec!["running".into(), "failed".into()],
                expired_only: true,
            },
        ]
    );
    assert_eq!(
        runtime.db.calls,
        [
            "begin", "requeue", "append", "notify", "commit", "begin", "requeue", "append",
            "notify", "commit"
        ]
    );
}

#[test]
fn requeue_does_not_publish_for_an_expiry_miss_or_succeed_on_a_write_error() {
    let progress = json!({"completed": 7});
    let request = DurableJobRequeueRequest {
        job_id: CLAIM.job_id,
        progress: &progress,
        result: None,
        error_message: None,
        allowed_statuses: &[DurableJobStatus::Running],
        require_expired_claim: true,
    };
    let mut refused = store(Transaction {
        row_job: None,
        ..Transaction::default()
    });
    assert_eq!(ready(refused.requeue(request)), Ok(None));
    assert_eq!(refused.db.calls, ["begin", "requeue", "commit"]);
    let mut failed = store(Transaction {
        fail: Some("requeue"),
        ..Transaction::default()
    });
    assert_eq!(
        ready(failed.requeue(request)),
        Err(DurableJobWriteError {
            cause: DurableJobPostgresFailure::Requeue("requeue"),
            rollback_failure: None,
        })
    );
    assert_eq!(failed.db.calls, ["begin", "requeue", "rollback"]);
}

#[test]
fn terminal_refusal_and_unconfirmed_commit_never_report_success() {
    let progress = json!({"completed": 7});
    let outcome = DurableJobTerminalOutcome::Failed("worker failure");
    let mut stale = store(Transaction {
        row_job: None,
        ..Transaction::default()
    });
    assert_eq!(ready(stale.finish(CLAIM, &progress, outcome)), Ok(false));
    assert_eq!(stale.db.calls, ["begin", "finalize", "commit"]);

    let mut failed = store(Transaction {
        fail: Some("commit"),
        ..Transaction::default()
    });
    let observed = ready(failed.finish(CLAIM, &progress, outcome)).unwrap_err();
    assert_eq!(
        observed.cause,
        DurableJobPostgresFailure::CommitUnconfirmed("commit")
    );
    assert_eq!(observed.rollback_failure, None);
    assert_eq!(
        failed.db.calls,
        [
            "begin", "finalize", "append", "notify", "commit", "rollback"
        ]
    );
}
