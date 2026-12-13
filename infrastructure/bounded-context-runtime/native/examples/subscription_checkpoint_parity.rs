use std::cell::Cell;
use std::io::{self, Write};
use std::pin::pin;
use std::task::{Context, Poll, Waker};

use chase_sets_bounded_context_runtime::{
    CheckpointOperation, CheckpointRecoveryReadError, CheckpointRecoveryRow, CheckpointWriteCause,
    FencedCheckpoint, load_checkpoint_recovery_state,
};
use chase_sets_event_core_postgres_read_model::{
    EventPage, EventPageInput, EventPageParam, EventPageRefusal, ReadEventStoreHeadError,
    read_gap_safe_event_store_head,
};

fn main() {
    let mut args = std::env::args().skip(1);
    let scenario = args.next().expect("expected scenario");
    if scenario == "page" {
        let variant = args.next().expect("expected page variant");
        let result = async {
            let mut input = EventPageInput {
                after: 9_007_199_254_740_993,
                through: None,
                tenant_id: None,
                event_types: &[],
                stream_prefixes: &[],
                limit: 100,
            };
            match variant.as_str() {
                "plain" => (),
                "scoped" => {
                    input.tenant_id = Some("tenant-a");
                    input.through = Some(9_007_199_254_740_995);
                    input.event_types = &["Created", "Changed", "Created"];
                    input.stream_prefixes =
                        &["catalog.items_%\\", ".legacy", "plain", "catalog.items_%\\"];
                }
                "past-fence" => input.through = Some(9_007_199_254_740_997),
                "invalid-limit" => input.limit = 501,
                "empty-tenant" => input.tenant_id = Some(""),
                _ => panic!("unknown page variant"),
            }
            let page = EventPage::new(input)?;
            let head = read_gap_safe_event_store_head(async |sql, append_lock, table| {
                let sql = sql.split_whitespace().collect::<Vec<_>>().join(" ");
                println!("sql\t{sql}\t{append_lock}\t{table}");
                Ok::<_, ()>(Some("9007199254740996".into()))
            })
            .await
            .unwrap();
            let query = page.at(head)?;
            println!("sql\t{}", query.sql());
            for param in query.params() {
                match param {
                    EventPageParam::Position(value) => println!("param\ttext\t{value}"),
                    EventPageParam::Text(value) => println!("param\ttext\t{value}"),
                    EventPageParam::LikePrefix(value) => println!("param\ttext\t{value}"),
                    EventPageParam::TextArray(values) => {
                        println!("param\ttext-array\t{}", values.join("\t"))
                    }
                    EventPageParam::Limit(value) => println!("param\tinteger\t{value}"),
                }
            }
            Ok(())
        };
        let Poll::Ready(result) = pin!(result).poll(&mut Context::from_waker(Waker::noop())) else {
            panic!("fixture unexpectedly yielded");
        };
        let outcome = match result {
            Ok(()) => "queried",
            Err(EventPageRefusal::InvalidLimit) => "invalid-limit",
            Err(EventPageRefusal::HorizonUnavailable { .. }) => "past-fence",
            Err(EventPageRefusal::EmptyTenant) => "empty-tenant",
            Err(EventPageRefusal::InvalidPosition) => "invalid-position",
        };
        println!("outcome\t{outcome}");
        return;
    }
    if scenario == "head" {
        let row = args.next().expect("expected head response");
        let read = read_gap_safe_event_store_head(async |sql, append_lock, table| {
            let sql = sql.split_whitespace().collect::<Vec<_>>().join(" ");
            println!("sql\t{sql}\t{append_lock}\t{table}");
            match row.as_str() {
                "absent" | "null" => Ok(None),
                "query-error" => Err("query-error"),
                _ => Ok(Some(row)),
            }
        });
        let Poll::Ready(result) = pin!(read).poll(&mut Context::from_waker(Waker::noop())) else {
            panic!("fixture unexpectedly yielded");
        };
        match result {
            Ok(head) => println!("outcome\t{}", head.global_position()),
            Err(ReadEventStoreHeadError::Query(error)) => println!("outcome\t{error}"),
            Err(ReadEventStoreHeadError::InvalidPosition) => println!("outcome\tinvalid-position"),
        }
        return;
    }
    if scenario == "read" {
        let key = args.next().expect("expected checkpoint key");
        let row = match args.next().as_deref() {
            Some("absent") => Ok(None),
            Some("query-error") => Err("query-error"),
            Some(checkpoint) => Ok(Some(CheckpointRecoveryRow {
                last_global_position: checkpoint.parse().expect("checkpoint bigint"),
                recovery_global_position: match args.next().as_deref() {
                    Some("null") => None,
                    Some(marker) => Some(marker.parse().expect("marker bigint")),
                    None => panic!("expected marker"),
                },
            })),
            None => panic!("expected checkpoint"),
        };
        let read = load_checkpoint_recovery_state(&key, async |sql, key| {
            let sql = sql.split_whitespace().collect::<Vec<_>>().join(" ");
            println!("sql\t{sql}\t{key}");
            row
        });
        let Poll::Ready(result) = pin!(read).poll(&mut Context::from_waker(Waker::noop())) else {
            panic!("fixture unexpectedly yielded");
        };
        match result {
            Ok(state) => println!(
                "outcome\t{}\t{}",
                state
                    .checkpoint
                    .map_or_else(|| "null".into(), |position| position.to_string()),
                state.recovery_required
            ),
            Err(CheckpointRecoveryReadError::Query(error)) => println!("outcome\t{error}"),
            Err(CheckpointRecoveryReadError::NegativePosition) => {
                println!("outcome\tinvalid-position")
            }
        }
        return;
    }
    let database_fixture = matches!(scenario.as_str(), "db" | "db-lost-after-save");
    let (position, token) = if database_fixture {
        (
            args.next()
                .expect("expected position")
                .parse()
                .expect("position integer"),
            args.next()
                .expect("expected token")
                .parse()
                .expect("token integer"),
        )
    } else {
        (
            9_007_199_254_740_995,
            if scenario == "invalid" {
                0
            } else {
                9_007_199_254_740_993
            },
        )
    };
    let Some(checkpoint) = FencedCheckpoint::new(
        "catalog.items",
        "catalog",
        3,
        position,
        "worker-fixture",
        token,
    ) else {
        println!("outcome\tinvalid");
        return;
    };
    let active = Cell::new(scenario != "lost-before");
    let write = checkpoint.persist(
        || active.get(),
        async |operation: CheckpointOperation<'_>| {
            let sql = operation
                .statement()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            print!("sql\t{sql}");
            match operation {
                CheckpointOperation::Lock(key) => print!("\t{key}"),
                CheckpointOperation::Save(p) => print!(
                    "\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                    p.key,
                    p.projection,
                    p.source_context,
                    p.subscription_version,
                    p.global_position,
                    p.owner,
                    p.fencing_token
                ),
                _ => (),
            }
            println!();
            if database_fixture {
                io::stdout().flush().map_err(|_| "wire-error")?;
                let mut response = String::new();
                io::stdin()
                    .read_line(&mut response)
                    .map_err(|_| "wire-error")?;
                if scenario == "db-lost-after-save"
                    && matches!(operation, CheckpointOperation::Save(_))
                {
                    active.set(false);
                }
                return response
                    .trim_end()
                    .parse::<u64>()
                    .map_err(|_| "database-execution-error");
            }
            match (operation, scenario.as_str()) {
                (CheckpointOperation::Lock(_), "lost-after-lock")
                | (CheckpointOperation::Save(_), "lost-after-save") => active.set(false),
                (CheckpointOperation::Save(_), "stale" | "stale-and-rollback-error") => {
                    return Ok(0);
                }
                (CheckpointOperation::Save(_), "write-error") => return Err("write-error"),
                (CheckpointOperation::Commit, "commit-error") => return Err("commit-error"),
                (CheckpointOperation::Rollback, "stale-and-rollback-error") => {
                    return Err("rollback-error");
                }
                _ => (),
            }
            Ok(1)
        },
    );
    let Poll::Ready(result) = pin!(write).poll(&mut Context::from_waker(Waker::noop())) else {
        panic!("fixture unexpectedly yielded");
    };
    let (outcome, cleanup) = match result {
        Ok(()) => ("committed", None),
        Err(error) => (
            match error.cause {
                CheckpointWriteCause::LeaseLost => "lease-lost",
                CheckpointWriteCause::StaleFence => "stale",
                CheckpointWriteCause::Transport(detail) => detail,
                CheckpointWriteCause::CommitUnconfirmed(_) => "commit-unconfirmed",
            },
            error.rollback_failure,
        ),
    };
    println!(
        "outcome\t{outcome}{}",
        cleanup.map_or(String::new(), |error| format!("\t{error}"))
    );
}
