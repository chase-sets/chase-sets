//! What an operator reads of payouts that are not finished, and of the work done on them:
//! `payouts/read-model/payout-operations.ts`, the operator reads of `payouts/read-model/queries.ts` and
//! `payouts/api/payout-reconciliation-jobs.ts`.

use crate::{Stop, milliseconds, not_found, objects, one, payouts::payout, seconds};
use chase_sets_api_mounts::job_events::{Job, Stored};
use chase_sets_event_store::{DbError, Param, Pool, Session, Type, now};
use serde_json::{Value, json};

/// A payout on its way, one nobody sent within 15 minutes, and a failed one while the wallet does not
/// have its money back or Stripe still has a transfer for it. One that can still move comes first.
const UNFINISHED: &str = concat!(
    "SELECT ",
    payout!(),
    " FROM settlement_payout_pages AS payout \
    WHERE ($1 IS NULL OR account_id = $1) AND ($2 IS NULL OR status = $2) AND (NOT $3 OR provider_payout_reference IS NULL) \
    AND (status = 'in-transit' \
        OR (status = 'requested' AND updated_at < NOW() - INTERVAL '15 minutes') \
        OR (status = 'failed' AND ( \
            0 < (SELECT COALESCE(SUM(CASE entry.direction WHEN 'debit' THEN entry.amount ELSE -entry.amount END), 0) \
                FROM settlement_ledger_entry_pages AS entry WHERE entry.payout_id = payout.payout_id) \
            OR ((provider_transfer_reference IS NOT NULL \
                    OR EXISTS (SELECT 1 FROM settlement_provider_operations AS sent WHERE sent.payout_id = payout.payout_id \
                        AND sent.operation_kind = 'platform-transfer-create' AND sent.provider_object_reference IS NOT NULL)) \
                AND NOT EXISTS (SELECT 1 FROM settlement_provider_operations AS returned WHERE returned.payout_id = payout.payout_id \
                    AND returned.operation_kind = 'platform-transfer-reversal' AND returned.status = 'succeeded'))))) \
    ORDER BY (status = 'failed'), updated_at, payout_id LIMIT $4"
);

const RUNS: &str = concat!(
    "SELECT ",
    object!(
        reconciliation_run_id,
        kind,
        checked_count,
        reconciled_count,
        ignored_count,
        skipped_count,
        error_count,
        status,
        summary,
        started_at time,
        completed_at time,
    ),
    " FROM settlement_reconciliation_runs ORDER BY completed_at DESC, reconciliation_run_id DESC LIMIT $1"
);

const KEYS: &str = concat!(
    "SELECT ",
    object!(
        operation_key,
        provider_name,
        operation_kind,
        account_id,
        payout_id,
        provider_object_reference,
        idempotency_key,
        created_at time,
    ),
    " FROM settlement_provider_idempotency_keys WHERE $1 IS NULL OR account_id = $1 \
    ORDER BY created_at DESC, operation_key DESC LIMIT $2"
);

const JOB: &str = concat!(
    "SELECT ",
    job!(),
    " FROM settlement_payout_reconciliation_jobs WHERE job_id = $1 AND ($2 IS NULL OR payload->>'accountId' = $2)"
);

/// How the list is narrowed: to one status, or to payouts Stripe has not named.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Filter {
    All,
    InTransit,
    Failed,
    StaleRequested,
    Unnamed,
}

impl Filter {
    /// A word that is no filter narrows nothing.
    fn read(word: Option<&str>) -> Self {
        match word {
            Some("in-transit") => Self::InTransit,
            Some("failed") => Self::Failed,
            Some("stale-requested") => Self::StaleRequested,
            Some("missing-provider-reference") => Self::Unnamed,
            _ => Self::All,
        }
    }

    const fn status(self) -> Option<&'static str> {
        match self {
            Self::InTransit => Some("in-transit"),
            Self::Failed => Some("failed"),
            Self::StaleRequested => Some("requested"),
            Self::All | Self::Unnamed => None,
        }
    }
}

/// `GET /payouts/reconciliation`: of every account where none is given.
pub async fn unfinished(
    db: &mut Session,
    account: Option<&str>,
    filter: Option<&str>,
    limit: i64,
) -> Result<Value, DbError> {
    let payouts = listed(db, account, Filter::read(filter), limit).await?;
    let attention = attention(&payouts, milliseconds(&now())?)?;
    let count = payouts.len();
    Ok(json!({
        "items": payouts.into_iter().map(told).collect::<Vec<_>>(),
        "attention": attention,
        "total": count,
        "count": count,
    }))
}

/// `listPayoutsNeedingReconciliation`: of every account where none is given.
pub async fn listed(
    db: &mut Session,
    account: Option<&str>,
    filter: Filter,
    limit: i64,
) -> Result<Vec<Value>, DbError> {
    let params: [Param<'_>; 4] = [
        (&account, Type::TEXT),
        (&filter.status(), Type::TEXT),
        (&(filter == Filter::Unnamed), Type::BOOL),
        (&limit, Type::INT8),
    ];
    objects(&db.query(UNFINISHED, &params).await?)
}

/// The payouts a run is to look at, of one account.
pub async fn due(db: &mut Session, account: &str, limit: i64) -> Result<Vec<Value>, DbError> {
    listed(db, Some(account), Filter::All, limit).await
}

fn is_unnamed(payout: &Value) -> bool {
    payout["provider_payout_reference"]
        .as_str()
        .is_none_or(str::is_empty)
}

/// `derivePayoutOperationsRow`: the payout with what is to be done about it, and how soon.
fn told(mut payout: Value) -> Value {
    let is_failed = payout["status"] == "failed";
    let state = if is_failed && !payout["next_retry_at"].is_null() {
        "retry-queued"
    } else if is_unnamed(&payout) {
        "needs-provider-reference"
    } else if payout["status"] == "in-transit" {
        "ready-to-reconcile"
    } else {
        "review"
    };
    let severity = if is_failed {
        "critical"
    } else if is_unnamed(&payout) {
        "warning"
    } else {
        "normal"
    };
    payout["operations_state"] = state.into();
    payout["operations_severity"] = severity.into();
    payout
}

const STALE_MINUTES: i64 = 30;

/// `buildPayoutOperationsResponse`: how many of the payouts here need what.
fn attention(payouts: &[Value], now: i64) -> Result<Value, DbError> {
    let mut stale = 0;
    for payout in payouts {
        let is_stale = match payout["last_reconciled_at"].as_str() {
            Some(at) => now - seconds(at)? > STALE_MINUTES * 60_000,
            None => payout["status"] != "requested",
        };
        stale += usize::from(is_stale);
    }
    let count = |counts: fn(&Value) -> bool| {
        let counted = payouts.iter().filter(|payout| counts(payout));
        counted.count()
    };
    Ok(json!({
        "failed": count(|payout| payout["status"] == "failed"),
        "missing_provider_reference": count(is_unnamed),
        "retry_queued": count(|payout| !payout["next_retry_at"].is_null()),
        "stale_reconciliation": stale,
        "stale_reconciliation_after_minutes": STALE_MINUTES,
        "stale_requested_after_minutes": 15,
        "basis": "returned-items",
    }))
}

/// `GET /payouts/reconciliation/runs`
pub async fn runs(db: &mut Session, limit: i64) -> Result<Value, DbError> {
    whole(db, RUNS, &[(&limit, Type::INT8)]).await
}

/// The last runs, as they are.
pub async fn last_runs(db: &mut Session, limit: i64) -> Result<Vec<Value>, DbError> {
    objects(&db.query(RUNS, &[(&limit, Type::INT8)]).await?)
}

/// `GET /payouts/provider-idempotency`: of every account where none is given.
pub async fn keys(db: &mut Session, account: Option<&str>, limit: i64) -> Result<Value, DbError> {
    whole(db, KEYS, &[(&account, Type::TEXT), (&limit, Type::INT8)]).await
}

/// A list whose rest is not counted.
async fn whole(db: &mut Session, sql: &str, params: &[Param<'_>]) -> Result<Value, DbError> {
    let items = objects(&db.query(sql, params).await?)?;
    let count = items.len();
    Ok(json!({ "items": items, "total": count, "count": count }))
}

/// `GET /payouts/reconciliation/jobs/:jobId`: another account's is not found.
pub async fn job(db: &mut Session, account: Option<&str>, job: &str) -> Result<Value, Stop> {
    let found = one(db, JOB, &[(&job, Type::TEXT), (&account, Type::TEXT)]).await?;
    found.ok_or_else(|| not_found(NO_JOB))
}

const JOB_EVENTS: &str = chase_sets_api_mounts::job_events!(
    "settlement_payout_reconciliation_jobs",
    "settlement_payout_reconciliation_job_events"
);

/// The job of `GET /payouts/reconciliation/jobs/:jobId/events`, which has been looked for.
pub fn watched(db: &Pool, account: Option<&str>, job: &str) -> impl Job + use<> {
    let of = (db.clone(), account.map(str::to_owned), job.to_owned());
    Stored::new(db, JOB_EVENTS, job, move || {
        let (db, account, job) = of.clone();
        async move {
            let of = [(&job as _, Type::TEXT), (&account as _, Type::TEXT)];
            Ok(one(&mut db.session().await?, JOB, &of).await?)
        }
    })
}

pub const NO_JOB: &str = "Payout reconciliation job not found.";

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_projection_runner::time;

    /// 2026-12-01T10:00:00Z
    const NOW: i64 = 1_796_119_200_000;

    fn payout(status: &str, named: Value, retry: Value, reconciled: Value) -> Value {
        json!({
            "status": status,
            "provider_payout_reference": named,
            "next_retry_at": retry,
            "last_reconciled_at": reconciled,
        })
    }

    fn at(ms: i64) -> Value {
        time::iso(ms).unwrap().into()
    }

    #[test]
    fn a_filter_names_a_status_or_payouts_without_a_reference() {
        for (word, read) in [
            (None, (None, false)),
            (Some("all"), (None, false)),
            (Some("Failed"), (None, false)),
            (Some("failed"), (Some("failed"), false)),
            (Some("in-transit"), (Some("in-transit"), false)),
            (Some("stale-requested"), (Some("requested"), false)),
            (Some("missing-provider-reference"), (None, true)),
        ] {
            let filter = Filter::read(word);
            assert_eq!(
                (filter.status(), filter == Filter::Unnamed),
                read,
                "{word:?}"
            );
        }
    }

    #[test]
    fn a_payout_says_what_is_to_be_done_about_it() {
        let read = |status, named, retry| {
            let told = told(payout(status, named, retry, Value::Null));
            let text = |key: &str| told[key].as_str().unwrap().to_owned();
            (text("operations_state"), text("operations_severity"))
        };
        let po = || json!("po_1");
        for (given, state, severity) in [
            (read("failed", po(), at(NOW)), "retry-queued", "critical"),
            (
                read("failed", Value::Null, Value::Null),
                "needs-provider-reference",
                "critical",
            ),
            (read("failed", po(), Value::Null), "review", "critical"),
            (
                read("in-transit", po(), at(NOW)),
                "ready-to-reconcile",
                "normal",
            ),
            (
                read("in-transit", json!(""), Value::Null),
                "needs-provider-reference",
                "warning",
            ),
            (
                read("requested", Value::Null, at(NOW)),
                "needs-provider-reference",
                "warning",
            ),
            (read("requested", po(), Value::Null), "review", "normal"),
        ] {
            assert_eq!(given, (state.to_owned(), severity.to_owned()));
        }
    }

    #[test]
    fn what_needs_attention_is_counted_among_the_payouts_here() {
        let half_an_hour = 30 * 60_000;
        let told = attention(
            &[
                payout("requested", Value::Null, Value::Null, Value::Null),
                payout("in-transit", json!("po_1"), Value::Null, Value::Null),
                payout("in-transit", json!("po_2"), at(NOW), at(NOW - half_an_hour)),
                // Its milliseconds do not count, so it is older than it says.
                payout("failed", json!(""), at(NOW), at(NOW - half_an_hour - 1)),
            ],
            NOW,
        );
        assert_eq!(
            told.unwrap(),
            json!({
                "failed": 1,
                "missing_provider_reference": 2,
                "retry_queued": 2,
                "stale_reconciliation": 2,
                "stale_reconciliation_after_minutes": 30,
                "stale_requested_after_minutes": 15,
                "basis": "returned-items",
            })
        );
        assert_eq!(attention(&[], NOW).unwrap()["stale_reconciliation"], 0);
    }
}
