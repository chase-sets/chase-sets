use std::io::{self, Write};
use std::pin::pin;
use std::task::{Context, Poll, Waker};

use chase_sets_bounded_context_runtime::{
    ApplicationClaim, ApplicationError, ApplicationEvent, ApplicationLease, ApplicationOperation,
    ApplicationReply, AppliedSubscriptionEvent, ApplySubscriptionEventCause,
    QuarantineSubscriptionEventError, QuarantinedSubscriptionEvent,
    SubscriptionApplicationTransaction, SubscriptionEvent, SubscriptionHandlerProgress,
    SubscriptionPoison, SubscriptionPoisonTarget, apply_subscription_event,
    claim_subscription_application, quarantine_failed_subscription_event,
};

const KEY: &str = "items:catalog:v3";
const OUTPUT_POSITION: i64 = 9_007_199_254_740_996;
const FENCE: i64 = 9_007_199_254_740_993;

struct FixtureEvent;
struct PoisonFixtureEvent;

impl SubscriptionEvent for PoisonFixtureEvent {
    fn application_identity(&self) -> ApplicationEvent<'static> {
        ApplicationEvent {
            id: "evt_poison",
            stream_version: 4,
            global_position: 9_007_199_254_740_997,
            ..FixtureEvent.application_identity()
        }
    }
}

impl SubscriptionEvent for FixtureEvent {
    fn application_identity(&self) -> ApplicationEvent<'static> {
        ApplicationEvent {
            id: "evt_fixture",
            stream_id: "catalog.items-1",
            stream_version: 3,
            global_position: 9_007_199_254_740_995,
            event_type: "ItemPublished",
        }
    }
}

fn main() {
    let scenario = std::env::args().nth(1).expect("scenario");
    if let Some(variant) = scenario.strip_prefix("db-poison-") {
        poison_database_fixture(variant);
        return;
    }
    if let Some(variant) = scenario.strip_prefix("db-") {
        database_fixture(variant);
        return;
    }
    let future = async {
        let claim = claim_subscription_application(
            KEY,
            FixtureEvent.application_identity(),
            ApplicationLease {
                owner_id: "worker",
                fencing_token: FENCE,
            },
            || true,
            async |op| {
                emit(op);
                Ok::<_, ()>(match op {
                    ApplicationOperation::Insert { .. } if scenario == "insert" => {
                        ApplicationReply::Status(Some("started".into()))
                    }
                    ApplicationOperation::Insert { .. } => ApplicationReply::Status(None),
                    ApplicationOperation::Lock { .. } => {
                        ApplicationReply::Status(match scenario.as_str() {
                            "applied" => Some("applied".into()),
                            "missing" => None,
                            _ => Some("transient".into()),
                        })
                    }
                    ApplicationOperation::Reclaim { .. } => {
                        ApplicationReply::Affected(u64::from(scenario != "stale"))
                    }
                    ApplicationOperation::Complete { .. }
                    | ApplicationOperation::ClearCascade { .. } => unreachable!(),
                })
            },
        )
        .await?;
        match claim {
            ApplicationClaim::AlreadyApplied => Ok("already-applied"),
            ApplicationClaim::Claimed(claim) => {
                claim
                    .complete(
                        Some(&[OUTPUT_POSITION]),
                        || true,
                        async |op| {
                            emit(op);
                            Ok(ApplicationReply::Affected(u64::from(
                                scenario != "stale-completion",
                            )))
                        },
                    )
                    .await?;
                Ok("applied")
            }
        }
    };
    let Poll::Ready(outcome) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
        panic!("fixture yielded");
    };
    println!(
        "outcome\t{}",
        match outcome {
            Ok(status) => status,
            Err(ApplicationError::MissingApplication) => "missing",
            Err(ApplicationError::StaleFence) => "stale",
            Err(other) => panic!("unexpected state: {other:?}"),
        }
    );
}

struct WireTransaction<'a>(&'a str);

fn response() -> Result<ApplicationReply, &'static str> {
    io::stdout().flush().map_err(|_| "wire")?;
    let mut reply = String::new();
    io::stdin().read_line(&mut reply).map_err(|_| "wire")?;
    match reply.trim_end_matches(['\n', '\r']).split_once('\t') {
        Some(("status", "-")) => Ok(ApplicationReply::Status(None)),
        Some(("status", status @ ("started" | "applied" | "transient" | "poison"))) => {
            Ok(ApplicationReply::Status(Some(status.into())))
        }
        Some(("affected", count)) => count
            .parse()
            .map(ApplicationReply::Affected)
            .map_err(|_| "wire"),
        _ => Err("wire"),
    }
}

fn control(step: &str) -> Result<(), &'static str> {
    println!("control\t{step}");
    if response()? == ApplicationReply::Affected(0) {
        Ok(())
    } else {
        Err("wire")
    }
}

impl<T: SubscriptionEvent> SubscriptionApplicationTransaction<T> for WireTransaction<'_> {
    type Error = &'static str;

    async fn begin(&mut self) -> Result<(), Self::Error> {
        control("begin")
    }
    async fn commit(&mut self) -> Result<(), Self::Error> {
        control("commit")
    }
    async fn rollback(&mut self) -> Result<(), Self::Error> {
        control("rollback")
    }

    async fn ledger(
        &mut self,
        op: ApplicationOperation<'_>,
    ) -> Result<ApplicationReply, Self::Error> {
        emit(op);
        response()
    }

    async fn apply(&mut self, _: &T) -> Result<SubscriptionHandlerProgress, Self::Error> {
        control("effect")?;
        match self.0 {
            "fail" => Err("fixture-handler"),
            "partial" => Ok(SubscriptionHandlerProgress::CascadeIncomplete { refreshed: 1 }),
            "finish" => Ok(SubscriptionHandlerProgress::Complete {
                output_global_positions: Some(vec![OUTPUT_POSITION]),
            }),
            _ => Err("unexpected-handler"),
        }
    }
}

impl SubscriptionPoisonTarget<PoisonFixtureEvent> for WireTransaction<'_> {
    async fn upsert_poison_event(
        &mut self,
        statement: &'static str,
        poison: SubscriptionPoison<'_>,
        event: ApplicationEvent<'_>,
    ) -> Result<(), Self::Error> {
        println!(
            "sql\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            condensed(statement),
            poison.projection_key,
            event.id,
            poison.projection_name,
            poison.target_context_name,
            poison.source_context_name,
            poison.subscription_version,
            event.stream_id,
            event.stream_version,
            event.event_type,
            event.global_position,
            poison.message,
            poison.stack.unwrap_or("null"),
        );
        acknowledged_upsert()
    }

    async fn upsert_poison_blocked_stream(
        &mut self,
        statement: &'static str,
        key: &str,
        stream_id: &str,
        position: i64,
        version: i64,
    ) -> Result<(), Self::Error> {
        println!(
            "sql\t{}\t{key}\t{stream_id}\t{position}\t{version}",
            condensed(statement)
        );
        acknowledged_upsert()
    }
}

fn acknowledged_upsert() -> Result<(), &'static str> {
    match response()? {
        ApplicationReply::Affected(1) => Ok(()),
        ApplicationReply::Affected(0) => Err("fixture-denial"),
        _ => Err("wire"),
    }
}

fn poison_database_fixture(variant: &str) {
    let token = match variant {
        "denied" => FENCE,
        "retry" => FENCE + 1,
        _ => panic!("unknown poison database fixture"),
    };
    let mut transaction = WireTransaction(variant);
    let future = quarantine_failed_subscription_event(
        &mut transaction,
        SubscriptionPoison {
            projection_key: KEY,
            projection_name: "items",
            target_context_name: "discovery",
            source_context_name: "catalog",
            subscription_version: 3,
            message: "fixture poison",
            stack: None,
        },
        &PoisonFixtureEvent,
        ApplicationLease {
            owner_id: "worker",
            fencing_token: token,
        },
        || true,
    );
    let Poll::Ready(outcome) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
        panic!("fixture yielded");
    };
    println!(
        "outcome\t{}",
        match outcome {
            Ok(QuarantinedSubscriptionEvent::Quarantined) => "quarantined",
            Err(QuarantineSubscriptionEventError::UpsertBlockedStream("fixture-denial")) =>
                "blocked-write-denied",
            _ => "unexpected",
        }
    );
}

fn database_fixture(variant: &str) {
    let token = match variant {
        "fail" | "partial" => FENCE,
        "stale" => FENCE - 1,
        "finish" | "repeat" => FENCE + 1,
        _ => panic!("unknown database fixture"),
    };
    let mut transaction = WireTransaction(variant);
    let future = apply_subscription_event(
        &mut transaction,
        KEY,
        &FixtureEvent,
        ApplicationLease {
            owner_id: "worker",
            fencing_token: token,
        },
        || true,
    );
    let Poll::Ready(outcome) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
        panic!("fixture yielded");
    };
    println!(
        "outcome\t{}",
        match outcome {
            Ok(AppliedSubscriptionEvent::Applied) => "applied",
            Ok(AppliedSubscriptionEvent::AlreadyApplied) => "already-applied",
            Ok(AppliedSubscriptionEvent::CascadeIncomplete { refreshed: 1 }) => "incomplete",
            Err(error) if error.rollback_failure.is_none() => match error.cause {
                ApplySubscriptionEventCause::Handler("fixture-handler") => "handler-error",
                ApplySubscriptionEventCause::Ledger(ApplicationError::StaleFence) => "stale",
                _ => "unexpected",
            },
            _ => "unexpected",
        }
    );
}

fn condensed(statement: &str) -> String {
    statement.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn emit(operation: ApplicationOperation<'_>) {
    let sql = condensed(operation.statement());
    print!("sql\t{sql}");
    match operation {
        ApplicationOperation::Insert { key, event, lease } => print!(
            "\t{key}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            event.id,
            event.stream_id,
            event.stream_version,
            event.global_position,
            event.event_type,
            lease.owner_id,
            lease.fencing_token,
        ),
        ApplicationOperation::Lock { key, event_id } => print!("\t{key}\t{event_id}"),
        ApplicationOperation::ClearCascade { key, event_id } => print!("\t{key}\t{event_id}"),
        ApplicationOperation::Reclaim {
            key,
            event_id,
            lease,
        } => {
            print!(
                "\t{key}\t{event_id}\t{}\t{}",
                lease.owner_id, lease.fencing_token
            )
        }
        ApplicationOperation::Complete {
            key,
            event_id,
            token,
            completion,
        } => {
            let positions = completion.output_positions().map(|positions| {
                format!(
                    "[{}]",
                    positions
                        .iter()
                        .map(i64::to_string)
                        .collect::<Vec<_>>()
                        .join(","),
                )
            });
            print!(
                "\t{key}\t{event_id}\t{}\t{}\t{token}\t{}",
                completion.status(),
                completion.error_message().unwrap_or("null"),
                positions.as_deref().unwrap_or("null"),
            );
        }
    }
    println!();
}
