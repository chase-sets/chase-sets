use std::cell::Cell;
use std::pin::pin;
use std::task::{Context, Poll, Waker};

use chase_sets_platform_runtime::StartupRetry;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let policy = match args.next().as_deref() {
        Some("default") => StartupRetry::default(),
        Some("custom") => StartupRetry::new(
            args.next().ok_or("missing budget")?.parse()?,
            args.next().ok_or("missing delay")?.parse()?,
        ),
        _ => return Err("missing policy".into()),
    };
    let mut steps = args
        .map(|step| {
            let (time, outcome) = step.split_once(':').ok_or("missing outcome")?;
            Ok::<_, Box<dyn std::error::Error>>((time.parse::<u64>()?, outcome == "ok"))
        })
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .enumerate();
    let clock = Cell::new(100_u64);
    let run = policy.run(
        "fixture",
        async || {
            let (index, (time, ok)) = steps.next().ok_or("fixture ran out of attempts").unwrap();
            clock.set(time);
            println!("run:{}", index + 1);
            if ok { Ok(index + 1) } else { Err(index + 1) }
        },
        || clock.get(),
        async |delay| println!("sleep:{delay}"),
        |event| {
            let (kind, suffix) = match event.next_delay_ms {
                Some(delay) => ("retrying", format!(":{delay}")),
                None => ("exhausted", String::new()),
            };
            println!(
                "platform-worker.startup_retry.{kind}:{}:{}:{}:{}:{}{suffix}",
                event.operation_name, event.attempt, event.budget_ms, event.elapsed_ms, event.error,
            );
        },
    );
    match pin!(run).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(Ok(value)) => println!("ok:{value}"),
        Poll::Ready(Err(value)) => println!("error:{value}"),
        Poll::Pending => return Err("fixture futures must be immediately ready".into()),
    }
    Ok(())
}
