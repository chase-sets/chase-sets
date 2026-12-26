//! What an answer writes (`settleInlineOperationBatch`, `endReplacedAttempt`,
//! `terminalize` and `recordRateResult`), and the end of the inline attempts
//! whose claim ran out (`recoverExpiredInlineAttempts`), one attempt to a
//! transaction.
use super::claims::block_lane;
use super::{Bind, Operation, count, one, required, rows, time};
use crate::budget::Budget;
use crate::settle::{self, Answer, Link, Plan, Rate};
use crate::sql;
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::{Value, json};
use std::future::Future;

/// `recordOutcome`: the outcome told to the listing's link in this
/// transaction, and whether the link took it.
pub trait Outcomes {
    fn record(
        &mut self,
        handler: &mut Handler<'_>,
        operation: &Operation,
        outcome: &Value,
    ) -> impl Future<Output = Result<Link, Error>>;
}

/// What a channel said, and the result the link is told: the
/// `ChannelPublicationResult`, or `{ kind: "outcome-unknown" }`.
#[derive(Debug, Clone, PartialEq)]
pub struct Said {
    pub answer: Answer,
    pub result: Value,
}

impl Said {
    pub fn unknown() -> Self {
        Self {
            answer: Answer::Unknown,
            result: json!({ "kind": "outcome-unknown" }),
        }
    }
}

/// The provider whose window an attempt spent, and its budget.
#[derive(Debug, Clone, PartialEq)]
pub struct Spent<'a> {
    pub provider: &'a str,
    pub environment: &'a str,
    pub budget: &'a Budget,
}

/// Settles one claimed attempt with what was said at `terminal_at`. The
/// attempt must still be the one claimed, or nothing is written
/// (`stale-fence`).
pub async fn settle_attempt(
    handler: &mut Handler<'_>,
    outcomes: &mut impl Outcomes,
    claimed: &Operation,
    spent: &Spent<'_>,
    said: &Said,
    terminal_at: &str,
) -> Result<(), Error> {
    let found = rows(
        handler,
        sql::LOCK_ATTEMPTS,
        &[Bind::texts([claimed.operation_id.as_str()])],
    )
    .await?;
    let locked = match found.as_slice() {
        [row] => Operation::read(row)?,
        _ => return Err(Error::State),
    };
    if !locked.same_attempt(claimed) {
        return Err(Error::State);
    }
    let (plan, rate) = settle::plan(&said.answer, locked.attempt_count, spent.budget);
    // The change that replaced it is sent next, so its link and its lane are left alone.
    if let Some(code) = plan.replaceable()
        && replaced(handler, &locked, code, terminal_at).await?
    {
        return record_rate(handler, spent, rate, terminal_at).await;
    }
    match plan {
        Plan::Retry { code, delay_ms } => {
            let due = time::iso(time::millis(terminal_at)? + delay_ms)?;
            let binds = [
                Bind::text(&locked.operation_id),
                Bind::int(locked.revision),
                Bind::of(locked.attempt_id.as_deref()),
                Bind::int(locked.claim_generation),
                Bind::text(code),
                Bind::text(due),
            ];
            one(handler, sql::RETRY, &binds).await?;
        }
        Plan::End(terminal) => {
            let link = outcomes.record(handler, &locked, &said.result).await?;
            terminalize(handler, &locked, &terminal, link, terminal_at).await?;
        }
    }
    record_rate(handler, spent, rate, terminal_at).await
}

/// `endReplacedAttempt`: whether a newer change to the same listing waits, which ends
/// this one.
async fn replaced(
    handler: &Handler<'_>,
    operation: &Operation,
    code: &str,
    at: &str,
) -> Result<bool, Error> {
    let binds = [
        Bind::text(&operation.operation_id),
        Bind::int(operation.revision),
        Bind::of(operation.attempt_id.as_deref()),
        Bind::int(operation.claim_generation),
        Bind::text(code),
        Bind::text(at),
    ];
    Ok(count(handler, sql::REPLACED, &binds).await? == 1)
}

/// `terminalize`, which also stops the listing's lane where it must.
pub(super) async fn terminalize(
    handler: &Handler<'_>,
    operation: &Operation,
    terminal: &settle::Terminal,
    link: Link,
    at: &str,
) -> Result<(), Error> {
    let status = if terminal.succeeded {
        "succeeded"
    } else {
        "failed"
    };
    let binds = [
        Bind::text(&operation.operation_id),
        Bind::int(operation.revision),
        Bind::of(operation.attempt_id.as_deref()),
        Bind::int(operation.claim_generation),
        Bind::text(status),
        Bind::of(terminal.reason.as_deref()),
        Bind::of(terminal.rejection.as_deref()),
        Bind::text(link.state()),
        Bind::text(at),
    ];
    one(handler, sql::TERMINALIZE, &binds).await?;
    match terminal.blocks(link) {
        Some(reason) => block_lane(handler, operation, &reason, at).await,
        None => Ok(()),
    }
}

/// `recordRateResult`.
async fn record_rate(
    handler: &Handler<'_>,
    spent: &Spent<'_>,
    rate: Rate,
    at: &str,
) -> Result<(), Error> {
    let identity = [Bind::text(spent.provider), Bind::text(spent.environment)];
    match rate {
        Rate::Unchanged => Ok(()),
        Rate::Limited => {
            let until = time::iso(time::millis(at)? + spent.budget.base_backoff_ms)?;
            let [provider, environment] = identity;
            let binds = [provider, environment, Bind::text(until), Bind::text(at)];
            one(handler, sql::RATE_LIMITED, &binds).await
        }
        Rate::Succeeded => {
            let [provider, environment] = identity;
            let binds = [
                provider,
                environment,
                Bind::int(spent.budget.max_requests_per_window),
            ];
            one(handler, sql::RATE_SUCCEEDED, &binds).await
        }
    }
}

/// One turn of `recoverExpiredInlineAttempts` at `at`: the next inline claim whose
/// time ran out and that is not in `failed`, told to its link as `outcome-unknown` and
/// failed with its lane stopped. `taken` is set to its id before anything can go wrong
/// with it, and stays as it was where none is left.
pub async fn recover_expired(
    handler: &mut Handler<'_>,
    outcomes: &mut impl Outcomes,
    at: &str,
    failed: &[String],
    taken: &mut Option<String>,
) -> Result<(), Error> {
    let failed = Bind::texts(failed.iter().map(String::as_str));
    let expired = rows(handler, sql::INLINE_EXPIRED, &[Bind::text(at), failed]).await?;
    let Some(row) = expired.first() else {
        return Ok(());
    };
    *taken = Some(required(row, "operation_id")?);
    let operation = Operation::read(row)?;
    let terminal = settle::Terminal {
        succeeded: false,
        reason: Some("outcome-unknown".into()),
        rejection: None,
    };
    let link = outcomes
        .record(handler, &operation, &Said::unknown().result)
        .await?;
    terminalize(handler, &operation, &terminal, link, at).await
}
