use std::cell::RefCell;
use std::io::{self, BufRead, Read, Write};

use chase_sets_bounded_context_runtime::{
    ApplicationCompletion, ApplicationEvent, ApplicationLease, ApplicationOperation,
    ApplicationReply, BlockedStreamRow, CheckpointOperation, CheckpointRecoveryRow,
    IdleCheckpointClock, SubscriptionApplicationTransaction, SubscriptionHandlerProgress,
    SubscriptionPageTarget, SubscriptionPoison, SubscriptionPoisonTarget, SubscriptionStreamTarget,
};
use chase_sets_event_core_postgres_read_model::{EventPageParam, EventPageStatement};
use chase_sets_identity_founders_cohort_worker::{
    FounderClaimPgRow, FounderClaimSource, FounderClaimTarget, FounderPassResult,
    OwnedFounderCohortEvent, run_claim_pass, upsert_founder_claim,
};
use serde_json::Value;

const LEASE: ApplicationLease<'static> = ApplicationLease {
    owner_id: "founder-native-fixture",
    fencing_token: 17,
};

type WireError = &'static str;

/// The fixture never writes the account identifier. The claim step checks the
/// native binding against the account in the event payload the parent sent and
/// reports this fixed token; the parent binds its own expected account.
const ACCOUNT_IS_PAYLOAD: &str = "account:payload";

thread_local! {
    static PAYLOAD_ACCOUNT: RefCell<Option<String>> = const { RefCell::new(None) };
}

pub async fn replay_one_claim() -> Result<(), WireError> {
    let result = run_claim_pass(
        &mut Target,
        &Source,
        LEASE,
        false,
        &mut IdleCheckpointClock::default(),
        || 0,
        || true,
        |_| panic!("the hand-back fixture accepts only a successful handler"),
    )
    .await
    .map_err(|_| "replay pass refused")?;
    match result {
        FounderPassResult::Applied(page)
            if page.processed == 1
                && page.last_checkpointed_global_position == page.last_global_position
                && !page.cascade_in_progress =>
        {
            Ok(())
        }
        _ => Err("expected a freshly applied and checkpointed fixture event"),
    }
}

struct Source;

impl FounderClaimSource for Source {
    type Error = WireError;

    async fn read_head(
        &self,
        statement: &'static str,
        lock: i64,
        table: &'static str,
    ) -> Result<Option<String>, Self::Error> {
        sql("read-head", statement, &[&lock.to_string(), table]);
        reply_json("head")?
            .as_str()
            .map(|head| Some(head.to_owned()))
            .ok_or("invalid head reply")
    }

    async fn read_claim_rows(
        &self,
        page: EventPageStatement<'_>,
    ) -> Result<Vec<FounderClaimPgRow>, Self::Error> {
        use EventPageParam::{LikePrefix, Limit, Position, Text, TextArray};
        let [
            Position(after),
            Position(through),
            TextArray(types),
            Text(context),
            LikePrefix(prefix),
            Limit(limit),
        ] = page.params()
        else {
            return Err("invalid page bindings");
        };
        let [event_type] = types.as_slice() else {
            return Err("invalid event type selection");
        };
        sql(
            "read-page",
            page.sql(),
            &[
                &after.to_string(),
                &through.to_string(),
                event_type,
                context,
                prefix,
                &limit.to_string(),
            ],
        );
        let mut row = reply_json("event")?;
        let account = row
            .pointer("/payload/accountId")
            .and_then(Value::as_str)
            .ok_or("missing payload account")?
            .to_owned();
        PAYLOAD_ACCOUNT.with_borrow_mut(|stored| *stored = Some(account));
        Ok(vec![FounderClaimPgRow {
            event_id: string_field(&row, "event_id")?.into(),
            stream_id: string_field(&row, "stream_id")?.into(),
            stream_version: integer_field(&row, "stream_version")?,
            global_position: integer_field(&row, "global_position")?,
            event_type: string_field(&row, "event_type")?.into(),
            payload: row
                .as_object_mut()
                .and_then(|row| row.remove("payload"))
                .ok_or("missing payload")?,
        }])
    }
}

struct Target;

impl FounderClaimTarget for Target {
    async fn read_checkpoint_recovery(
        &mut self,
        statement: &'static str,
        key: &str,
    ) -> Result<Option<CheckpointRecoveryRow>, Self::Error> {
        sql("read-recovery", statement, &[key]);
        let row = reply_json("recovery")?;
        Ok(Some(CheckpointRecoveryRow {
            last_global_position: integer_field(&row, "last_global_position")?,
            recovery_global_position: match row.get("recovery_global_position") {
                Some(Value::Null) => None,
                _ => Some(integer_field(&row, "recovery_global_position")?),
            },
        }))
    }
}

impl SubscriptionStreamTarget<OwnedFounderCohortEvent> for Target {
    async fn read_blocked_stream(
        &mut self,
        statement: &'static str,
        key: &str,
        stream: &str,
    ) -> Result<Option<BlockedStreamRow>, Self::Error> {
        sql("read-blocked", statement, &[key, stream]);
        (read_reply()? == "blocked\tnone")
            .then_some(None)
            .ok_or("expected a fresh unblocked stream")
    }

    async fn record_deferred(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
        _: i64,
        _: i64,
    ) -> Result<(), Self::Error> {
        Err("unexpected deferred event")
    }
}

impl SubscriptionPoisonTarget<OwnedFounderCohortEvent> for Target {
    async fn upsert_poison_event(
        &mut self,
        _: &'static str,
        _: SubscriptionPoison<'_>,
        _: ApplicationEvent<'_>,
    ) -> Result<(), Self::Error> {
        Err("unexpected poison event")
    }

    async fn upsert_poison_blocked_stream(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
        _: i64,
        _: i64,
    ) -> Result<(), Self::Error> {
        Err("unexpected poisoned stream")
    }
}

impl SubscriptionPageTarget<OwnedFounderCohortEvent> for Target {
    async fn write_checkpoint(
        &mut self,
        operation: CheckpointOperation<'_>,
    ) -> Result<u64, Self::Error> {
        match operation {
            CheckpointOperation::Begin => control("begin-checkpoint"),
            CheckpointOperation::Commit => control("commit-checkpoint"),
            CheckpointOperation::Rollback => control("rollback-checkpoint"),
            CheckpointOperation::Lock(key) => sql("lock-checkpoint", operation.statement(), &[key]),
            CheckpointOperation::Save(b) => sql(
                "save-checkpoint",
                operation.statement(),
                &[
                    b.key,
                    b.projection,
                    b.source_context,
                    &b.subscription_version.to_string(),
                    &b.global_position.to_string(),
                    b.owner,
                    &b.fencing_token.to_string(),
                ],
            ),
        }
        affected()
    }

    async fn read_application_age_ms(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
    ) -> Result<Option<f64>, Self::Error> {
        Err("unexpected application age read")
    }
}

impl SubscriptionApplicationTransaction<OwnedFounderCohortEvent> for Target {
    type Error = WireError;

    async fn begin(&mut self) -> Result<(), Self::Error> {
        transaction("begin-application")
    }

    async fn commit(&mut self) -> Result<(), Self::Error> {
        transaction("commit-application")
    }

    async fn rollback(&mut self) -> Result<(), Self::Error> {
        transaction("rollback-application")
    }

    async fn ledger(
        &mut self,
        operation: ApplicationOperation<'_>,
    ) -> Result<ApplicationReply, Self::Error> {
        let statement = operation.statement();
        match operation {
            ApplicationOperation::Insert { key, event, lease } => {
                sql(
                    "insert",
                    statement,
                    &[
                        key,
                        event.id,
                        event.stream_id,
                        &event.stream_version.to_string(),
                        &event.global_position.to_string(),
                        event.event_type,
                        lease.owner_id,
                        &lease.fencing_token.to_string(),
                    ],
                );
                let status = read_reply()?;
                match status.as_str() {
                    "status\tstarted" => Ok(ApplicationReply::Status(Some("started".into()))),
                    "status\t-" => Ok(ApplicationReply::Status(None)),
                    _ => Err("invalid receipt reply"),
                }
            }
            ApplicationOperation::ClearCascade { key, event_id } => {
                sql("clear", statement, &[key, event_id]);
                affected().map(ApplicationReply::Affected)
            }
            ApplicationOperation::Complete {
                key,
                event_id,
                token,
                completion:
                    ApplicationCompletion::Applied {
                        output_positions: None,
                    },
            } => {
                sql(
                    "complete",
                    statement,
                    &[key, event_id, "applied", "null", &token.to_string(), "null"],
                );
                affected().map(ApplicationReply::Affected)
            }
            _ => Err("the hand-back fixture accepts only a fresh event"),
        }
    }

    async fn apply(
        &mut self,
        event: &OwnedFounderCohortEvent,
    ) -> Result<SubscriptionHandlerProgress, Self::Error> {
        upsert_founder_claim(event, async |statement, b| {
            PAYLOAD_ACCOUNT
                .with_borrow(|account| account.as_deref() == Some(b.claim.account_id))
                .then_some(())
                .ok_or("claim account differs from the event payload")?;
            sql(
                "claim",
                statement,
                &[
                    ACCOUNT_IS_PAYLOAD,
                    &b.claim.founder_number.to_string(),
                    b.claim.qualifying_act_type,
                    b.claim.qualifying_act_id,
                    b.claim.claimed_at,
                    &b.last_stream_version.to_string(),
                ],
            );
            (affected()? == 1)
                .then_some(())
                .ok_or("fixture claim did not write")
        })
        .await
        .map_err(|_| "founder claim refused")?;
        Ok(SubscriptionHandlerProgress::Complete {
            output_global_positions: None,
        })
    }
}

fn sql(step: &str, statement: &str, bindings: &[&str]) {
    let statement = statement.split_whitespace().collect::<Vec<_>>().join(" ");
    println!("sql\t{step}\t{statement}\t{}", bindings.join("\t"));
}

fn control(step: &str) {
    println!("control\t{step}");
}

fn transaction(step: &str) -> Result<(), WireError> {
    control(step);
    (affected()? == 0)
        .then_some(())
        .ok_or("invalid transaction reply")
}

fn affected() -> Result<u64, WireError> {
    read_reply()?
        .strip_prefix("affected\t")
        .and_then(|count| count.parse().ok())
        .ok_or("invalid affected-row reply")
}

fn reply_json(kind: &str) -> Result<Value, WireError> {
    let reply = read_reply()?;
    let (tag, body) = reply.split_once('\t').ok_or("missing reply tag")?;
    if tag != kind {
        return Err("unexpected reply");
    }
    serde_json::from_str(body).map_err(|_| "invalid fixture JSON")
}

fn string_field<'a>(row: &'a Value, key: &str) -> Result<&'a str, WireError> {
    row.get(key)
        .and_then(Value::as_str)
        .ok_or("invalid fixture field")
}

fn integer_field(row: &Value, key: &str) -> Result<i64, WireError> {
    string_field(row, key)?
        .parse()
        .map_err(|_| "invalid fixture integer")
}

fn read_reply() -> Result<String, WireError> {
    io::stdout().flush().map_err(|_| "fixture output closed")?;
    let mut reply = String::new();
    io::stdin()
        .lock()
        .take(8_192)
        .read_line(&mut reply)
        .map_err(|_| "fixture input closed")?;
    if !reply.ends_with('\n') {
        return Err("incomplete fixture reply");
    }
    reply.truncate(reply.trim_end_matches(['\r', '\n']).len());
    Ok(reply)
}
