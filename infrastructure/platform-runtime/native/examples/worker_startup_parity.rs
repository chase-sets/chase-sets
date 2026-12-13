use std::cell::Cell;
use std::pin::pin;
use std::task::{Context, Poll, Waker};

use chase_sets_platform_runtime::{
    RunnerCapacity, RunnerGroupCapacity, StartupRetry, WorkerStartup,
};

fn parse_group(raw: &str) -> Result<RunnerGroupCapacity<'_>, Box<dyn std::error::Error>> {
    let fields: Vec<_> = raw.split(':').collect();
    let [name, count, concurrency, slots, reserved, shared] = fields.as_slice() else {
        return Err("expected six group fields".into());
    };
    Ok(RunnerGroupCapacity {
        name,
        runner_count: count.parse()?,
        max_concurrent_runners: concurrency.parse()?,
        reserved_runner_slots: slots.parse()?,
        reserved_runner_count: reserved.parse()?,
        shared_runner_count: shared.parse()?,
    })
}

fn print_capacity(capacity: &RunnerCapacity<'_>) {
    println!(
        "capacity:{}:{}:{}:{}",
        capacity.database_pool_max,
        capacity.configured_runner_concurrency,
        capacity.reserved_runner_slots,
        capacity.over_pool_capacity,
    );
    for group in capacity.groups {
        println!(
            "group:{}:{}:{}:{}:{}:{}",
            group.name,
            group.runner_count,
            group.max_concurrent_runners,
            group.reserved_runner_slots,
            group.reserved_runner_count,
            group.shared_runner_count,
        );
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let database_pool_max = args.next().ok_or("missing pool budget")?.parse()?;
    let allow_over_pool_capacity = args.next().ok_or("missing pool override")?.parse()?;
    let outcome = args.next().ok_or("missing heartbeat outcome")?;
    if !matches!(outcome.as_str(), "ok" | "retry" | "refuse") {
        return Err("unknown heartbeat outcome".into());
    }
    let group_args: Vec<_> = args.collect();
    let groups: Vec<_> = group_args
        .iter()
        .map(|value| parse_group(value))
        .collect::<Result<_, _>>()?;
    let config = WorkerStartup {
        name: "Platform worker",
        database_pool_max,
        groups: &groups,
        allow_over_pool_capacity,
        retry: StartupRetry::new(5, 10),
    };
    let now = Cell::new(0);
    let mut calls = 0;
    let run = config.start(
        async |capacity| {
            calls += 1;
            if calls == 1 {
                print_capacity(capacity);
            }
            println!("heartbeat:{calls}");
            if outcome == "refuse" || (outcome == "retry" && calls == 1) {
                return Err(if calls == 1 {
                    "first failure"
                } else {
                    "last failure"
                });
            }
            Ok(())
        },
        |_| println!("start"),
        || now.get(),
        async |delay| {
            println!("sleep:{delay}");
            now.set(now.get() + delay);
        },
        |_| {},
    );
    match pin!(run).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(Ok(_)) => println!("ready"),
        Poll::Ready(Err(error)) => println!("refused:{error}"),
        Poll::Pending => return Err("fixture futures must be immediately ready".into()),
    }
    Ok(())
}
