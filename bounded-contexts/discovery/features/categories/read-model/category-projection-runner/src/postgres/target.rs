use super::{Error, Session};
use crate::{KEY, envelope::Fact};
use chase_sets_bounded_context_runtime::*;
use chase_sets_discovery_category_projection::apply::{Bind, apply};
use chrono::{DateTime, Utc};
use std::collections::HashSet;
use tokio_postgres::{
    Row,
    types::{ToSql, Type},
};

// Take both row locks on the writer connection and retain them through commit.
// Rebuild/settlement changes those same rows.
const GENERATION: &str = "SELECT g.active_generation FROM event_projection_group_generations g JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE g.target_context_name='discovery' AND g.projection_name='discovery-category-projection' AND r.projection_revision=1 AND g.state='active' AND g.rebuilding_generation IS NULL FOR SHARE OF g,r";
#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    Idle,
    Open,
    Uncertain,
}
pub(crate) struct Target<'a> {
    session: Session,
    state: State,
    generation: i64,
    active: &'a dyn Fn() -> bool,
}
impl<'a> Target<'a> {
    pub(super) async fn new(session: Session, active: &'a dyn Fn() -> bool) -> Result<Self, Error> {
        let generation = Self::generation(&session).await?;
        Ok(Self {
            session,
            state: State::Idle,
            generation,
            active,
        })
    }
    async fn generation(s: &Session) -> Result<i64, Error> {
        s.db.client()
            .query_opt(GENERATION, &[])
            .await
            .map_err(|_| Error::Generation)?
            .and_then(|r| r.try_get(0).ok())
            .filter(|g| *g > 0)
            .ok_or(Error::Generation)
    }
    pub fn drained(&self) -> bool {
        self.state == State::Idle
    }
    fn guard(&self) -> Result<(), Error> {
        if !(self.active)() {
            Err(Error::Lease)
        } else if self.state == State::Uncertain {
            Err(Error::Drain)
        } else {
            Ok(())
        }
    }
    async fn exec(&self, s: &str, p: &[&(dyn ToSql + Sync)]) -> Result<u64, Error> {
        self.guard()?;
        if self.state != State::Open {
            return Err(Error::State);
        }
        self.session
            .db
            .client()
            .execute(s, p)
            .await
            .map_err(|_| Error::Database)
    }
    pub async fn recovery(&self, s: &str, k: &str) -> Result<Option<CheckpointRecoveryRow>, Error> {
        self.guard()?;
        self.session
            .db
            .client()
            .query_opt(s, &[&k])
            .await
            .map_err(|_| Error::Recovery)?
            .map(|r| {
                Ok(CheckpointRecoveryRow {
                    last_global_position: r.try_get(0).map_err(|_| Error::Recovery)?,
                    recovery_global_position: r.try_get(1).map_err(|_| Error::Recovery)?,
                })
            })
            .transpose()
    }
    async fn start(&mut self) -> Result<(), Error> {
        self.guard()?;
        if self.state != State::Idle {
            return Err(Error::State);
        }
        self.state = State::Uncertain;
        self.session.db.client().batch_execute("BEGIN; SET LOCAL statement_timeout='5s'; SET LOCAL idle_in_transaction_session_timeout='8s'").await.map_err(|_|Error::Drain)?;
        self.state = State::Open;
        if Self::generation(&self.session).await? != self.generation {
            return Err(Error::Generation);
        }
        if load_checkpoint_recovery_state(KEY, async |s, k| self.recovery(s, k).await)
            .await
            .map_err(|_| Error::Recovery)?
            .recovery_required
        {
            return Err(Error::Recovery);
        }
        self.guard()
    }
    async fn finish(&mut self) -> Result<(), Error> {
        self.guard()?;
        if self.state != State::Open {
            return Err(Error::State);
        }
        self.state = State::Uncertain;
        self.session
            .db
            .client()
            .batch_execute("COMMIT")
            .await
            .map_err(|_| Error::Drain)?;
        self.state = State::Idle;
        Ok(())
    }
    async fn undo(&mut self) -> Result<(), Error> {
        match self.state {
            State::Idle => Ok(()),
            State::Uncertain => Err(Error::Drain),
            State::Open => {
                self.state = State::Uncertain;
                self.session
                    .db
                    .client()
                    .batch_execute("ROLLBACK")
                    .await
                    .map_err(|_| Error::Drain)?;
                self.state = State::Idle;
                Ok(())
            }
        }
    }
    async fn write(&mut self, s: &str, p: &[&(dyn ToSql + Sync)]) -> Result<(), Error> {
        if self.state == State::Open {
            return self.exec(s, p).await.map(|_| ());
        }
        let r = async {
            self.start().await?;
            self.exec(s, p).await?;
            self.finish().await
        }
        .await;
        if r.is_err() {
            self.undo().await?
        }
        r
    }
    async fn project(&mut self, row: &Fact) -> Result<SubscriptionHandlerProgress, Error> {
        self.guard()?;
        if self.state != State::Open {
            return Err(Error::State);
        }
        let plan = row.plan().map_err(|_| Error::Handler)?;
        enum Value {
            Text(String),
            Nullable(Option<String>),
            Integer(i32),
        }
        let mut commands = Vec::new();
        apply(&plan, |s, args| {
            commands.push((
                s,
                args.iter()
                    .map(|arg| match arg {
                        Bind::Text(v) => Value::Text((*v).to_owned()),
                        Bind::Nullable(v) => Value::Nullable(v.map(str::to_owned)),
                        Bind::Integer(i) => Value::Integer(*i),
                    })
                    .collect::<Vec<_>>(),
            ));
            Ok::<_, Error>(())
        })?;
        for (sql, values) in commands {
            self.guard()?;
            let stmt = self
                .session
                .db
                .client()
                .prepare(sql)
                .await
                .map_err(|_| Error::Database)?;
            if stmt.params().len() != values.len() {
                return Err(Error::State);
            }
            let time: DateTime<Utc> = row.recorded_at.parse().map_err(|_| Error::State)?;
            let params = values
                .iter()
                .zip(stmt.params())
                .map(|(v, t)| -> Result<&(dyn ToSql + Sync), Error> {
                    match (v, t) {
                        (Value::Text(s), &Type::TIMESTAMPTZ) if s == &row.recorded_at => Ok(&time),
                        (Value::Text(s), &Type::TEXT) => Ok(s),
                        (Value::Nullable(s), &Type::TEXT) => Ok(s),
                        (Value::Integer(i), &Type::INT4) => Ok(i),
                        _ => Err(Error::State),
                    }
                })
                .collect::<Result<Vec<_>, _>>()?;
            self.guard()?;
            self.session
                .db
                .client()
                .execute(&stmt, &params)
                .await
                .map_err(|e| {
                    // Only a server rejection in the handler can be poison. A
                    // transport loss, failed bind, or missing acknowledgement cannot.
                    match e.as_db_error() {
                        Some(db)
                            if crate::rejection_kind(db.code().code(), db.message())
                                == SubscriptionHandlerFailureKind::Permanent =>
                        {
                            Error::Handler
                        }
                        _ => Error::Database,
                    }
                })?;
        }
        Ok(SubscriptionHandlerProgress::Complete {
            output_global_positions: None,
        })
    }
}
impl SubscriptionApplicationTransaction<Fact> for Target<'_> {
    type Error = Error;
    async fn begin(&mut self) -> Result<(), Error> {
        self.start().await
    }
    async fn commit(&mut self) -> Result<(), Error> {
        self.finish().await
    }
    async fn rollback(&mut self) -> Result<(), Error> {
        self.undo().await
    }
    async fn apply(&mut self, e: &Fact) -> Result<SubscriptionHandlerProgress, Error> {
        self.project(e).await
    }
    async fn ledger(&mut self, op: ApplicationOperation<'_>) -> Result<ApplicationReply, Error> {
        self.guard()?;
        if self.state != State::Open {
            return Err(Error::State);
        }
        let sql = op.statement();
        use ApplicationOperation::*;
        let status = |row: Option<Row>| {
            row.map(|r| r.try_get(0))
                .transpose()
                .map(ApplicationReply::Status)
                .map_err(|_| Error::Database)
        };
        Ok(match op {
            Insert {
                key,
                event: e,
                lease: l,
            } => {
                return status(
                    self.session
                        .db
                        .client()
                        .query_opt(
                            sql,
                            &[
                                &key,
                                &e.id,
                                &e.stream_id,
                                &e.stream_version,
                                &e.global_position,
                                &e.event_type,
                                &l.owner_id,
                                &l.fencing_token,
                            ],
                        )
                        .await
                        .map_err(|_| Error::Database)?,
                );
            }
            Lock { key, event_id } => {
                return status(
                    self.session
                        .db
                        .client()
                        .query_opt(sql, &[&key, &event_id])
                        .await
                        .map_err(|_| Error::Database)?,
                );
            }
            Reclaim {
                key,
                event_id,
                lease: l,
            } => ApplicationReply::Affected(
                self.exec(sql, &[&key, &event_id, &l.owner_id, &l.fencing_token])
                    .await?,
            ),
            Complete {
                key,
                event_id,
                token,
                completion: c,
            } => ApplicationReply::Affected(
                self.exec(
                    sql,
                    &[
                        &key,
                        &event_id,
                        &c.status(),
                        &c.error_message(),
                        &token,
                        &c.output_positions(),
                    ],
                )
                .await?,
            ),
            ClearCascade { key, event_id } => {
                ApplicationReply::Affected(self.exec(sql, &[&key, &event_id]).await?)
            }
        })
    }
}
impl SubscriptionStreamTarget<Fact> for Target<'_> {
    async fn read_blocked_stream(
        &mut self,
        s: &'static str,
        key: &str,
        id: &str,
    ) -> Result<Option<BlockedStreamRow>, Error> {
        self.guard()?;
        self.session
            .db
            .client()
            .query_opt(s, &[&key, &id])
            .await
            .map_err(|_| Error::Database)?
            .map(|r| {
                Ok(BlockedStreamRow {
                    projection_key: r.try_get(0)?,
                    stream_id: r.try_get(1)?,
                    first_blocked_global_position: r.try_get(2)?,
                    first_blocked_stream_version: r.try_get(3)?,
                    last_seen_global_position: r.try_get(4)?,
                    deferred_event_count: i64::from(r.try_get::<_, i32>(5)?),
                    state: r.try_get(6)?,
                })
            })
            .transpose()
            .map_err(|_: tokio_postgres::Error| Error::Database)
    }
    async fn record_deferred(
        &mut self,
        s: &'static str,
        k: &str,
        id: &str,
        pos: i64,
        version: i64,
    ) -> Result<(), Error> {
        self.write(s, &[&k, &id, &pos, &version]).await
    }
}
impl SubscriptionBatchTarget<Fact> for Target<'_> {
    async fn blocked_streams(
        &mut self,
        s: &'static str,
        k: &str,
        ids: &[&str],
    ) -> Result<HashSet<String>, Error> {
        self.guard()?;
        let ids = ids
            .iter()
            .copied()
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        self.session
            .db
            .client()
            .query(s, &[&k, &ids])
            .await
            .map_err(|_| Error::Database)?
            .iter()
            .map(|r| r.try_get(0).map_err(|_| Error::Database))
            .collect()
    }
    async fn defer(
        &mut self,
        s: &'static str,
        k: &str,
        e: ApplicationEvent<'_>,
    ) -> Result<(), Error> {
        self.record_deferred(s, k, e.stream_id, e.global_position, e.stream_version)
            .await
    }
    async fn apply_in_page(
        &mut self,
        e: &Fact,
        _: bool,
    ) -> Result<(SubscriptionHandlerProgress, bool), Error> {
        Ok((self.project(e).await?, false))
    }
}
impl SubscriptionPoisonTarget<Fact> for Target<'_> {
    async fn upsert_poison_event(
        &mut self,
        s: &'static str,
        p: SubscriptionPoison<'_>,
        e: ApplicationEvent<'_>,
    ) -> Result<(), Error> {
        self.write(
            s,
            &[
                &p.projection_key,
                &e.id,
                &p.projection_name,
                &p.target_context_name,
                &p.source_context_name,
                &p.subscription_version,
                &e.stream_id,
                &e.stream_version,
                &e.event_type,
                &e.global_position,
                &p.message,
                &p.stack,
            ],
        )
        .await
    }
    async fn upsert_poison_blocked_stream(
        &mut self,
        s: &'static str,
        k: &str,
        id: &str,
        pos: i64,
        ver: i64,
    ) -> Result<(), Error> {
        self.write(s, &[&k, &id, &pos, &ver]).await
    }
}
impl SubscriptionPageTarget<Fact> for Target<'_> {
    async fn write_checkpoint(&mut self, op: CheckpointOperation<'_>) -> Result<u64, Error> {
        let s = op.statement();
        match op {
            CheckpointOperation::Begin => self.start().await.map(|_| 0),
            CheckpointOperation::Commit => self.finish().await.map(|_| 0),
            CheckpointOperation::Rollback => self.undo().await.map(|_| 0),
            CheckpointOperation::Lock(k) => self.exec(s, &[&k]).await,
            CheckpointOperation::Save(b) => {
                self.exec(
                    s,
                    &[
                        &b.key,
                        &b.projection,
                        &b.source_context,
                        &b.subscription_version,
                        &b.global_position,
                        &b.owner,
                        &b.fencing_token,
                    ],
                )
                .await
            }
        }
    }
    async fn read_application_age_ms(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
    ) -> Result<Option<f64>, Error> {
        // Not admitted: only stride-one or bounded cascades use age escalation.
        Err(Error::State)
    }
}
