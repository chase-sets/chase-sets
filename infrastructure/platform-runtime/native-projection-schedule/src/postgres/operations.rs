//! The rows of the operations that an operator asked for: `control-plane.ts` and this crate
//! claim, renew and end them by the same statements.
use super::{Address, Cause, Failure, Param, Pooled, STEP_LIMIT, Session, begin, cell, failure};
use crate::operations::{Failed, Limits, Operation, Store};
use serde_json::{Value, json};
use std::time::Duration;
use tokio_postgres::Row;
use tokio_postgres::types::Type;

const COLUMNS: &str = "operation_id,operation_kind,context_name,projection_name,projection_key,\
    stream_id,claim_fencing_token,attempt_count,progress::text";

/// Those that have used up their attempts, a lost claim counted, end here.
const EXHAUST: &str = "WITH exhausted AS (
           SELECT operation_id
           FROM platform_projection_operations
           WHERE (
               state = 'queued'
               OR (
                 state = 'running'
                 AND (
                   claimed_until <= now()
                   OR (
                     claimed_until IS NULL
                     AND COALESCE(started_at, updated_at) <= now() - ($3::text || ' milliseconds')::interval
                   )
                 )
               )
             )
             AND attempt_count >= $2::integer
             AND ($1::text[] IS NULL OR operation_kind = ANY($1::text[]))
           ORDER BY requested_at ASC
           LIMIT 25
           FOR UPDATE SKIP LOCKED
         )
         UPDATE platform_projection_operations AS operation
         SET state = 'failed',
             error = COALESCE(
                 operation.error,
                 jsonb_build_object('message', 'Projection operation retry attempts were exhausted.')
               ) || jsonb_build_object('code', 'attempts_exhausted'),
             claim_owner_id = NULL,
             claimed_until = NULL,
             completed_at = COALESCE(operation.completed_at, now()),
             updated_at = now()
         FROM exhausted
         WHERE operation.operation_id = exhausted.operation_id";

const CLAIM: &str = "WITH claimable AS (
           SELECT operation_id
           FROM platform_projection_operations
           WHERE (
               state = 'queued'
               OR (
                 state = 'running'
                 AND (
                   claimed_until <= now()
                   OR (
                     claimed_until IS NULL
                     AND COALESCE(started_at, updated_at) <= now() - ($2::text || ' milliseconds')::interval
                   )
                 )
               )
             )
             AND attempt_count < $4::integer
             AND next_eligible_at <= now()
             AND ($3::text[] IS NULL OR operation_kind = ANY($3::text[]))
           ORDER BY requested_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE platform_projection_operations AS operation
         SET state = 'running',
             claim_owner_id = $1,
             claim_fencing_token = COALESCE(operation.claim_fencing_token, 0) + 1,
             claimed_until = now() + ($2::text || ' milliseconds')::interval,
             attempt_count = operation.attempt_count + 1,
             next_eligible_at =
               now()
               + ($2::text || ' milliseconds')::interval
               + (
                 LEAST(
                   $6::numeric,
                   $5::numeric * power(2::numeric, LEAST(GREATEST(operation.attempt_count, 0), 10))
                 )::integer::text || ' milliseconds'
               )::interval,
             started_at = COALESCE(operation.started_at, now()),
             updated_at = now()
         FROM claimable
         WHERE operation.operation_id = claimable.operation_id";

const KEEP: &str = "UPDATE platform_projection_operations
         SET progress = $4::jsonb,
             claimed_until = now() + ($5::text || ' milliseconds')::interval,
             updated_at = now()
         WHERE operation_id = $1
           AND claim_owner_id = $2
           AND claim_fencing_token = $3::bigint
           AND state IN ('running', 'cancel_requested')
           AND claimed_until > now()";

const END: &str = "UPDATE platform_projection_operations
         SET state = CASE WHEN state = 'cancel_requested' THEN 'cancelled' ELSE 'succeeded' END,
             result = $4::jsonb,
             error = NULL,
             claimed_until = NULL,
             completed_at = now(),
             updated_at = now()
         WHERE operation_id = $1
           AND claim_owner_id = $2
           AND claim_fencing_token = $3::bigint
           AND state IN ('running', 'cancel_requested')
           AND claimed_until > now()";

const FAIL: &str = "UPDATE platform_projection_operations AS operation
         SET state = CASE
               WHEN $4 = 'queued' AND operation.state = 'cancel_requested' THEN 'cancelled'
               ELSE $4
             END,
             error = $5::jsonb,
             claim_owner_id = CASE WHEN $4 = 'queued' THEN NULL ELSE operation.claim_owner_id END,
             claimed_until = NULL,
             attempt_count = CASE
               WHEN $8::boolean THEN GREATEST(operation.attempt_count - 1, 0)
               ELSE operation.attempt_count
             END,
             next_eligible_at = CASE
               WHEN $8::boolean THEN now()
               WHEN $4 = 'queued' THEN
                 now()
                 + (
                   LEAST(
                     $7::numeric,
                     $6::numeric * power(2::numeric, LEAST(GREATEST(operation.attempt_count - 1, 0), 10))
                   )::integer::text || ' milliseconds'
                 )::interval
               ELSE operation.next_eligible_at
             END,
             completed_at = CASE
               WHEN $4 = 'failed' OR operation.state = 'cancel_requested' THEN now()
               ELSE operation.completed_at
             END,
             updated_at = now()
         WHERE operation_id = $1
           AND claim_owner_id = $2
           AND claim_fencing_token = $3::bigint
           AND state IN ('running', 'cancel_requested')
           AND claimed_until > now()";

const STATE: &str = "SELECT state FROM platform_projection_operations WHERE operation_id = $1";

/// A time as `Date.toISOString` writes it.
macro_rules! iso {
    ($column:literal) => {
        concat!(
            "to_char(",
            $column,
            " AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')"
        )
    };
}

/// An object, or else nothing.
macro_rules! object {
    ($column:literal) => {
        concat!(
            "CASE WHEN jsonb_typeof(",
            $column,
            ")='object' THEN ",
            $column,
            " END"
        )
    };
}

/// `appendProjectionOperationEvent` of each of these: what it is now, under the next number, and a
/// notice that names it and no more.
const TELL: &str = concat!(
    "WITH told AS (
       UPDATE platform_projection_operations SET event_sequence=event_sequence+1
       WHERE operation_id=ANY($1::text[]) RETURNING *
     ), said AS (
       INSERT INTO platform_projection_operation_events (operation_id,sequence,event_name,snapshot,created_at)
       SELECT operation_id,event_sequence,'status',jsonb_build_object(
         'operationId',operation_id,'operationKind',operation_kind,'state',state,'contextName',context_name,
         'projectionName',projection_name,'projectionKey',projection_key,'streamId',stream_id,
         'requestedByUserId',requested_by_user_id,'requestedByAccountId',requested_by_account_id,
         'claimOwnerId',claim_owner_id,'claimFencingToken',claim_fencing_token::text,
         'claimedUntil',",
    iso!("claimed_until"),
    ",'attemptCount',attempt_count,'nextEligibleAt',",
    iso!("next_eligible_at"),
    ",'progress',COALESCE(",
    object!("progress"),
    ",'{}'::jsonb),'result',",
    object!("result"),
    ",'error',",
    object!("error"),
    ",'requestedAt',",
    iso!("requested_at"),
    ",'startedAt',",
    iso!("started_at"),
    ",'updatedAt',",
    iso!("updated_at"),
    ",'completedAt',",
    iso!("completed_at"),
    "),now() FROM told
     )
     SELECT pg_notify('platform_projection_operation_events',json_build_object(
       'schemaVersion',1,'payloadVersion',1,'kind','projection-operation.event',
       'source','platform-control-plane','emittedAt',",
    iso!("clock_timestamp()"),
    ",'payload',json_build_object('operationId',operation_id,'sequence',event_sequence))::text) FROM told"
);

/// The operations of a control database, for one owner. It has a connection of its own: a
/// transaction here is several questions long, and the admission's renewal must not wait for it.
pub struct Operations<'a> {
    pooled: Pooled<'a>,
    owner: &'a str,
    limits: Limits,
}

impl<'a> Operations<'a> {
    pub fn new(address: Address<'a>, owner: &'a str, limits: Limits) -> Self {
        Self {
            pooled: Pooled::new(address),
            owner,
            limits,
        }
    }

    /// Whether the statement still found the claim.
    async fn moved(&self, sql: &str, params: &[Param<'_>]) -> Result<bool, Failure> {
        self.pooled
            .with(STEP_LIMIT, async |db| {
                start(db).await?;
                let rows = told(db, sql, params).await?;
                commit(db).await?;
                Ok(!rows.is_empty())
            })
            .await
    }
}

/// What fails before the `COMMIT` costs the connection, and with it the transaction.
async fn start(db: &Session<'_>) -> Result<(), Failure> {
    let begun = db.client.batch_execute(&begin(db.limit)).await;
    begun.map_err(failure)
}

/// No statement before it has failed, so PostgreSQL has no reason to answer `ROLLBACK`.
async fn commit(db: &Session<'_>) -> Result<(), Failure> {
    db.client.batch_execute("COMMIT").await.map_err(failure)
}

/// Runs the statement and tells of each operation it changed.
async fn told(db: &Session<'_>, sql: &str, params: &[Param<'_>]) -> Result<Vec<Row>, Failure> {
    let of = match sql.contains(" AS operation") {
        true => "operation.",
        false => "",
    };
    let returned: Vec<String> = COLUMNS
        .split(',')
        .map(|name| format!("{of}{name}"))
        .collect();
    let sql = format!("{sql} RETURNING {}", returned.join(","));
    let rows = db.client.query_typed(&sql, params).await;
    let rows = rows.map_err(failure)?;
    if rows.is_empty() {
        return Ok(rows);
    }
    let ids: Result<Vec<&str>, Failure> = rows.iter().map(|row| cell(row, 0)).collect();
    let ids = ids?;
    let given: [Param<'_>; 1] = [(&ids, Type::TEXT_ARRAY)];
    let said = db.client.query_typed(TELL, &given).await;
    match said.map_err(failure)?.len() == ids.len() {
        true => Ok(rows),
        false => Err(Cause::Refused.into()),
    }
}

fn read(row: &Row) -> Result<Operation, Failure> {
    let refused = || Failure::from(Cause::Refused);
    let progress: &str = cell(row, 8)?;
    let progress: Value = serde_json::from_str(progress).map_err(|_| refused())?;
    Ok(Operation {
        id: cell(row, 0)?,
        kind: cell(row, 1)?,
        context: cell(row, 2)?,
        projection: cell(row, 3)?,
        key: cell(row, 4)?,
        stream: cell(row, 5)?,
        token: cell(row, 6)?,
        attempt: cell(row, 7)?,
        progress: match progress.is_object() {
            true => progress,
            false => json!({}),
        },
    })
}

fn ms(time: Duration) -> String {
    time.as_millis().to_string()
}

impl Store for Operations<'_> {
    async fn claim(&self) -> Result<Option<Operation>, Failure> {
        let limits = &self.limits;
        let (claim, attempts) = (ms(limits.claim), limits.attempts.to_string());
        let (first, longest) = (
            ms(limits.first_wait),
            ms(limits.longest_wait.max(limits.first_wait)),
        );
        let any: Option<Vec<&str>> = None;
        let exhausted: [Param<'_>; 3] = [
            (&any, Type::TEXT_ARRAY),
            (&attempts, Type::TEXT),
            (&claim, Type::TEXT),
        ];
        let claimed: [Param<'_>; 6] = [
            (&self.owner, Type::TEXT),
            (&claim, Type::TEXT),
            (&any, Type::TEXT_ARRAY),
            (&attempts, Type::TEXT),
            (&first, Type::TEXT),
            (&longest, Type::TEXT),
        ];
        self.pooled
            .with(STEP_LIMIT, async |db| {
                start(db).await?;
                told(db, EXHAUST, &exhausted).await?;
                let rows = told(db, CLAIM, &claimed).await?;
                commit(db).await?;
                rows.first().map(read).transpose()
            })
            .await
    }

    async fn keep(&self, operation: &Operation, progress: &Value) -> Result<bool, Failure> {
        let (token, progress) = (operation.token.to_string(), progress.to_string());
        let claim = ms(self.limits.claim);
        let params: [Param<'_>; 5] = [
            (&operation.id, Type::TEXT),
            (&self.owner, Type::TEXT),
            (&token, Type::TEXT),
            (&progress, Type::TEXT),
            (&claim, Type::TEXT),
        ];
        self.moved(KEEP, &params).await
    }

    async fn end(&self, operation: &Operation, result: &Value) -> Result<bool, Failure> {
        let (token, result) = (operation.token.to_string(), result.to_string());
        let params: [Param<'_>; 4] = [
            (&operation.id, Type::TEXT),
            (&self.owner, Type::TEXT),
            (&token, Type::TEXT),
            (&result, Type::TEXT),
        ];
        self.moved(END, &params).await
    }

    async fn fail(&self, operation: &Operation, failed: &Failed) -> Result<bool, Failure> {
        let (token, error) = (operation.token.to_string(), failed.error.to_string());
        let limits = &self.limits;
        let (first, longest) = (
            ms(limits.first_wait),
            ms(limits.longest_wait.max(limits.first_wait)),
        );
        let state = if failed.again { "queued" } else { "failed" };
        let refund = (failed.again && failed.refund).to_string();
        let params: [Param<'_>; 8] = [
            (&operation.id, Type::TEXT),
            (&self.owner, Type::TEXT),
            (&token, Type::TEXT),
            (&state, Type::TEXT),
            (&error, Type::TEXT),
            (&first, Type::TEXT),
            (&longest, Type::TEXT),
            (&refund, Type::TEXT),
        ];
        self.moved(FAIL, &params).await
    }

    async fn state(&self, id: &str) -> Result<Option<String>, Failure> {
        self.pooled
            .with(STEP_LIMIT, async |db| {
                let rows = super::query(db, STATE, &[(&id, Type::TEXT)]).await?;
                rows.first().map(|row| cell(row, 0)).transpose()
            })
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Both workers keep the same rows.
    #[test]
    fn the_statements_are_the_typescript_ones() {
        let words = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
        let control = words(include_str!("../../../control-plane.ts"));
        for statement in [EXHAUST, CLAIM, KEEP, END, FAIL] {
            assert!(
                control.contains(&format!("{} RETURNING", words(statement))),
                "{statement}"
            );
        }
        let columns = control
            .split("PROJECTION_OPERATION_COLUMN_NAMES = [")
            .nth(1);
        let columns = columns.and_then(|rest| rest.split(']').next()).unwrap();
        let columns: Vec<&str> = columns.split('"').skip(1).step_by(2).collect();
        assert_eq!(columns.len(), 21);
        for column in columns {
            let mut member = String::new();
            for (at, word) in column.split('_').enumerate() {
                let (first, rest) = word.split_at(1);
                member += &if at == 0 {
                    first.into()
                } else {
                    first.to_uppercase()
                };
                member += rest;
            }
            let (_, rest) = TELL.split_once(&format!("'{member}',")).expect(column);
            let value = rest.split(",'").next().unwrap();
            assert!(value.contains(column), "{column}: {value}");
        }
    }
}
