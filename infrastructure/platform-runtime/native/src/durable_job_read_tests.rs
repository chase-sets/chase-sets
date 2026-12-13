use std::pin::pin;
use std::task::{Context, Poll, Waker};

use super::*;

const TABLE: &str = "discovery_google_shopping_sync_jobs";
const JOB_COLUMNS: &str = "job_id, job_kind, status, payload, progress, result, error_message, event_context, claim_owner_id, claimed_until, attempt_count, next_eligible_at, created_at, started_at, completed_at, updated_at";
const SCOPE_SQL: &str = "AND ($2::text IS NULL OR event_context->>'tenantId' = $2::text) AND ($3::text IS NULL OR event_context->'audit'->>'forAccountId' = $3::text) AND ($4::text IS NULL OR event_context->'audit'->>'performedByUserId' = $4::text)";

struct Connection<F>(F);

impl<F> DurableJobReadConnection for Connection<F>
where
    F: FnMut(&str, DurableJobReadBindings<'_>) -> Result<Vec<&'static str>, &'static str>,
{
    type Row = &'static str;
    type Error = &'static str;

    async fn select_jobs(
        &mut self,
        sql: &str,
        bindings: DurableJobReadBindings<'_>,
    ) -> Result<Vec<Self::Row>, Self::Error> {
        (self.0)(sql, bindings)
    }
}

fn reader<F>(check: F) -> DurableJobPostgresReader<Connection<F>>
where
    F: FnMut(&str, DurableJobReadBindings<'_>) -> Result<Vec<&'static str>, &'static str>,
{
    DurableJobPostgresReader::new(Connection(check), TABLE).unwrap()
}

fn ready<T>(operation: impl Future<Output = T>) -> T {
    match pin!(operation).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("recording connection must not block"),
    }
}

fn sql_matches(sql: &str, suffix: &str) {
    assert_eq!(
        sql.split_whitespace().collect::<Vec<_>>().join(" "),
        format!("SELECT {JOB_COLUMNS} FROM {TABLE} {suffix}")
    );
}

#[test]
fn by_id_select_validates_the_registered_table_and_keeps_the_id_bound() {
    let sql = durable_job_by_id_select(TABLE).unwrap();
    sql_matches(&sql, "WHERE job_id = $1");
    assert_eq!(
        durable_job_by_id_select("not.a.jobs.table"),
        Err(InvalidDurableJobIdentifier::JobsTable)
    );
}

#[test]
fn get_binds_opaque_job_id_returns_first_or_missing_and_propagates_errors() {
    let mut responses = [Ok(vec!["first", "second"]), Ok(vec![]), Err("db error")].into_iter();
    let mut reader = reader(|sql, bindings| {
        sql_matches(sql, "WHERE job_id = $1");
        assert_eq!(bindings, DurableJobReadBindings::JobId("job-'quoted'"));
        responses.next().unwrap()
    });
    assert_eq!(ready(reader.get("job-'quoted'")), Ok(Some("first")));
    assert_eq!(ready(reader.get("job-'quoted'")), Ok(None));
    assert_eq!(ready(reader.get("job-'quoted'")), Err("db error"));
}

#[test]
fn active_list_keeps_fixed_limit_order_and_null_for_empty_kinds() {
    let mut calls = 0;
    let mut reader = reader(|sql, bindings| {
        sql_matches(
            sql,
            "WHERE status IN ('queued', 'running') AND ($1::text[] IS NULL OR job_kind = ANY($1::text[])) ORDER BY created_at ASC LIMIT 50",
        );
        let expected = if calls == 0 {
            Some(&["z", "a", ""] as &[_])
        } else {
            None
        };
        assert_eq!(bindings, DurableJobReadBindings::Kinds(expected));
        calls += 1;
        Ok(vec!["oldest", "newer"])
    });
    assert_eq!(
        ready(reader.list_active(&["z", "a", "z", ""])),
        Ok(vec!["oldest", "newer"])
    );
    assert_eq!(ready(reader.list_active(&[])), Ok(vec!["oldest", "newer"]));
    assert_eq!(calls, 2);
}

#[test]
fn scoped_active_uses_one_extra_row_to_distinguish_exact_and_truncated_results() {
    let scope = DurableJobReadScope {
        tenant_id: Some("tenant-1"),
        for_account_id: Some("account-2"),
        performed_by_user_id: Some("actor-3"),
    };
    let mut responses = [
        vec![],
        vec!["oldest", "next"],
        vec!["oldest", "next", "extra"],
    ]
    .into_iter();
    let mut reader = reader(|sql, bindings| {
        sql_matches(
            sql,
            &format!(
                "WHERE status IN ('queued', 'running') AND ($1::text[] IS NULL OR job_kind = ANY($1::text[])) {SCOPE_SQL} ORDER BY created_at ASC, job_id ASC LIMIT $5"
            ),
        );
        assert_eq!(
            bindings,
            DurableJobReadBindings::Scoped {
                job_kinds: Some(&["x", "y"]),
                scope,
                limit: 3
            }
        );
        Ok(responses.next().unwrap())
    });
    let input = DurableJobScopedRead {
        job_kinds: &["x", "y", "x"],
        scope,
        limit: Some(2),
    };
    for (items, complete) in [
        (vec![], true),
        (vec!["oldest", "next"], true),
        (vec!["oldest", "next"], false),
    ] {
        assert_eq!(
            ready(reader.list_active_snapshot(input)),
            Ok(DurableJobActiveSnapshot { items, complete })
        );
    }
}

#[test]
fn recent_uses_its_own_order_and_preserves_independently_missing_scope_fields() {
    let scope = DurableJobReadScope {
        tenant_id: Some(""),
        for_account_id: None,
        performed_by_user_id: Some("user"),
    };
    let mut expected = [1, 50, 250].into_iter();
    let mut reader = reader(|sql, bindings| {
        sql_matches(
            sql,
            &format!(
                "WHERE ($1::text[] IS NULL OR job_kind = ANY($1::text[])) {SCOPE_SQL} ORDER BY updated_at DESC, created_at DESC, job_id ASC LIMIT $5"
            ),
        );
        assert_eq!(
            bindings,
            DurableJobReadBindings::Scoped {
                job_kinds: None,
                scope,
                limit: expected.next().unwrap()
            }
        );
        Ok(vec!["newest", "older"])
    });
    for limit in [Some(-10), None, Some(i32::MAX)] {
        assert_eq!(
            ready(reader.list_recent(DurableJobScopedRead {
                scope,
                limit,
                ..Default::default()
            })),
            Ok(vec!["newest", "older"])
        );
    }
}

#[test]
fn snapshot_adds_one_after_clamping_and_database_error_is_not_a_complete_snapshot() {
    let mut reader = reader(|_, bindings| {
        assert_eq!(
            bindings,
            DurableJobReadBindings::Scoped {
                job_kinds: None,
                scope: DurableJobReadScope::default(),
                limit: 251
            }
        );
        Err("query failed")
    });
    assert_eq!(
        ready(reader.list_active_snapshot(DurableJobScopedRead {
            limit: Some(500),
            ..Default::default()
        })),
        Err("query failed")
    );
}

#[test]
fn false_table_names_are_refused_before_any_query() {
    fn unreachable_query(
        _: &str,
        _: DurableJobReadBindings<'_>,
    ) -> Result<Vec<&'static str>, &'static str> {
        panic!("invalid statement must not reach the connection")
    }
    for invalid in ["other.jobs", "jobs;select", "UPPER", ""] {
        assert!(matches!(
            DurableJobPostgresReader::new(Connection(unreachable_query), invalid),
            Err(InvalidDurableJobIdentifier::JobsTable)
        ));
    }
}
