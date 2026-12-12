use std::pin::pin;
use std::task::{Context, Poll, Waker};

use serde_json::json;
use time::OffsetDateTime;

use super::super::DurableJobClaimStatements;
use super::*;
use crate::DurableJobClaim;

struct Db {
    calls: Vec<String>,
    open: bool,
    fail_hook: bool,
    fail_commit: bool,
    count: usize,
    claim: bool,
    expected_kinds: Option<Vec<&'static str>>,
    policy: DurableJobAcquirePolicy,
}

impl Default for Db {
    fn default() -> Self {
        Self {
            calls: vec![],
            open: false,
            fail_hook: false,
            fail_commit: false,
            count: 1,
            claim: true,
            expected_kinds: None,
            policy: DurableJobAcquirePolicy::default(),
        }
    }
}

impl DurableJobProgressTransaction for Db {
    type Row = Value;
    type Error = &'static str;

    fn drained(&self) -> bool {
        !self.open
    }

    async fn renew_autocommit(
        &mut self,
        _sql: &str,
        _claim: DurableJobClaim<'_>,
    ) -> Result<u64, Self::Error> {
        panic!("claim batch must not renew")
    }

    async fn begin(&mut self) -> Result<(), Self::Error> {
        assert!(!self.open);
        self.open = true;
        self.calls.push("begin".into());
        Ok(())
    }

    async fn update(
        &mut self,
        _sql: &str,
        _claim: DurableJobClaim<'_>,
        _progress: &Value,
        _result: Option<&Value>,
    ) -> Result<Option<(String, Self::Row)>, Self::Error> {
        panic!("claim batch must not use the progress statement")
    }

    async fn append_status(
        &mut self,
        _sql: &str,
        job_id: &str,
        snapshot: &Value,
    ) -> Result<Option<i32>, Self::Error> {
        assert!(self.open);
        assert_eq!(snapshot["jobId"], job_id);
        self.calls.push(format!("append:{job_id}"));
        Ok(Some(19))
    }

    async fn notify_status(
        &mut self,
        sql: &'static str,
        channel: &str,
        payload: &str,
    ) -> Result<(), Self::Error> {
        assert!(self.open);
        assert_eq!(sql, "SELECT pg_notify($1, $2)");
        assert_eq!(channel, "discovery_google_shopping_sync_job_events");
        let envelope: Value = serde_json::from_str(payload).unwrap();
        assert_eq!(envelope["payload"]["sequence"], 19);
        let job_id = envelope["payload"]["jobId"].as_str().unwrap();
        self.calls.push(format!("wake:{job_id}"));
        Ok(())
    }

    async fn commit(&mut self) -> Result<(), Self::Error> {
        assert!(self.open);
        self.calls.push("commit".into());
        if self.fail_commit {
            Err("commit")
        } else {
            self.open = false;
            Ok(())
        }
    }

    async fn rollback(&mut self) -> Result<(), Self::Error> {
        assert!(self.open);
        self.open = false;
        self.calls.push("rollback".into());
        Ok(())
    }
}

impl DurableJobAcquireTransaction for Db {
    async fn exhaust_jobs(
        &mut self,
        sql: &str,
        kinds: Option<&[&str]>,
        attempts: i32,
        reason: &'static str,
    ) -> Result<Vec<(String, Self::Row)>, Self::Error> {
        assert!(self.open);
        assert!(sql.contains("AND attempt_count >= $2::integer"));
        assert!(sql.contains("AND ($1::text[] IS NULL OR job_kind = ANY($1::text[]))"));
        assert!(sql.contains("LIMIT 25 FOR UPDATE SKIP LOCKED"));
        assert_eq!(kinds, self.expected_kinds.as_deref());
        assert_eq!(attempts, self.policy.max_attempts);
        assert_eq!(reason, "Durable job retry attempts exhausted.");
        self.calls.push("exhaust".into());
        Ok((0..self.count)
            .map(|n| {
                let id = format!("old-{n}");
                (id.clone(), json!({"jobId":id, "status":"failed"}))
            })
            .collect())
    }

    async fn on_claim_exhausted(
        &mut self,
        row: &Self::Row,
        reason: &'static str,
    ) -> Result<(), Self::Error> {
        assert!(self.open);
        assert_eq!(row["status"], "failed");
        assert_eq!(reason, "Durable job retry attempts exhausted.");
        self.calls
            .push(format!("hook:{}", row["jobId"].as_str().unwrap()));
        if self.fail_hook { Err("hook") } else { Ok(()) }
    }

    async fn claim_candidate(
        &mut self,
        sql: &str,
        bindings: DurableJobAcquireBindings<'_>,
    ) -> Result<Option<(String, Self::Row)>, Self::Error> {
        assert!(self.open);
        assert!(sql.contains("AND attempt_count < $4::integer"));
        assert!(sql.contains("AND ($3::text[] IS NULL OR job_kind = ANY($3::text[]))"));
        assert!(sql.contains("LIMIT 1 FOR UPDATE SKIP LOCKED"));
        assert!(sql.contains("LEAST(GREATEST(job.attempt_count, 0), 10)"));
        assert_eq!(bindings.owner_id, "owner");
        assert_eq!(bindings.ttl_ms, 15_000);
        assert_eq!(bindings.job_kinds, self.expected_kinds.as_deref());
        assert_eq!(bindings.max_attempts, self.policy.max_attempts);
        assert_eq!(bindings.backoff_base_ms, self.policy.backoff_base_ms);
        assert_eq!(bindings.backoff_max_ms, self.policy.backoff_max_ms);
        self.calls.push("claim".into());
        Ok(self
            .claim
            .then(|| ("new".into(), json!({"jobId":"new","status":"running"}))))
    }
}

fn store(db: Db) -> DurableJobPostgresStore<Db, impl FnMut(&Value) -> Value> {
    DurableJobPostgresStore::new(
        db,
        DurableJobClaimStatements::new(
            "discovery_google_shopping_sync_jobs",
            "discovery_google_shopping_sync_job_events",
            "discovery_google_shopping_sync_job_events",
        )
        .unwrap(),
        Value::clone,
        || OffsetDateTime::UNIX_EPOCH,
    )
}

fn ready<T>(operation: impl Future<Output = T>) -> T {
    match pin!(operation).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("transaction fixture must not block"),
    }
}

fn request<'a>(
    job_kinds: &'a [&'a str],
    policy: DurableJobAcquirePolicy,
) -> DurableJobAcquireRequest<'a> {
    DurableJobAcquireRequest {
        owner_id: "owner",
        ttl_ms: 15_000,
        job_kinds,
        policy,
    }
}

#[test]
fn commits_the_exhaustion_events_and_hooks_before_returning_the_new_claim() {
    let policy = DurableJobAcquirePolicy::new(0, 4_000, 500);
    assert_eq!(
        (
            policy.max_attempts,
            policy.backoff_base_ms,
            policy.backoff_max_ms
        ),
        (1, 4_000, 4_000)
    );
    let mut store = store(Db {
        expected_kinds: Some(vec!["full-sync", "replay"]),
        count: 2,
        policy,
        ..Db::default()
    });
    let claimed =
        ready(store.claim_next(request(&["full-sync", "replay", "full-sync"], policy))).unwrap();
    assert_eq!(
        claimed,
        Some(("new".into(), json!({"jobId":"new","status":"running"})))
    );
    assert_eq!(
        store.db.calls,
        [
            "begin",
            "exhaust",
            "append:old-0",
            "wake:old-0",
            "hook:old-0",
            "append:old-1",
            "wake:old-1",
            "hook:old-1",
            "claim",
            "append:new",
            "wake:new",
            "commit"
        ]
    );
}

#[test]
fn no_candidate_can_still_commit_exhaustion_but_hook_failure_stops_the_batch() {
    let policy = DurableJobAcquirePolicy::default();
    let mut empty = store(Db {
        claim: false,
        ..Db::default()
    });
    assert_eq!(ready(empty.claim_next(request(&[], policy))), Ok(None));
    assert_eq!(
        empty.db.calls,
        [
            "begin",
            "exhaust",
            "append:old-0",
            "wake:old-0",
            "hook:old-0",
            "claim",
            "commit"
        ]
    );

    let mut failed = store(Db {
        fail_hook: true,
        ..Db::default()
    });
    assert_eq!(
        ready(failed.claim_next(request(&[], policy)))
            .unwrap_err()
            .cause,
        DurableJobPostgresFailure::ExhaustedHook("hook")
    );
    assert_eq!(
        failed.db.calls,
        [
            "begin",
            "exhaust",
            "append:old-0",
            "wake:old-0",
            "hook:old-0",
            "rollback"
        ]
    );

    let mut over = store(Db {
        count: 26,
        ..Db::default()
    });
    assert_eq!(
        ready(over.claim_next(request(&[], policy)))
            .unwrap_err()
            .cause,
        DurableJobPostgresFailure::UnexpectedExhaustedCount(26)
    );
    assert_eq!(over.db.calls, ["begin", "exhaust", "rollback"]);
}

#[test]
fn commit_failure_never_delivers_the_claim() {
    let policy = DurableJobAcquirePolicy::new(u32::MAX, u32::MAX, u32::MAX);
    assert_eq!(
        (
            policy.max_attempts,
            policy.backoff_base_ms,
            policy.backoff_max_ms
        ),
        (i32::MAX, i32::MAX, i32::MAX)
    );
    let mut store = store(Db {
        count: 0,
        fail_commit: true,
        policy,
        ..Db::default()
    });
    assert_eq!(
        ready(store.claim_next(request(&[], policy)))
            .unwrap_err()
            .cause,
        DurableJobPostgresFailure::CommitUnconfirmed("commit")
    );
    assert_eq!(
        store.db.calls,
        [
            "begin",
            "exhaust",
            "claim",
            "append:new",
            "wake:new",
            "commit",
            "rollback"
        ]
    );
}
