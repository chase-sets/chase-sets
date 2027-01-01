//! What the host tells its worker on standard error, for the worker's own log: one JSON line
//! each, which `native-host-lines.ts` reads. A pass never waits for the worker to read them.
use chase_sets_projection_runner::notes::Level;
use serde_json::json;
use std::{
    io::Write,
    sync::{
        OnceLock,
        atomic::{AtomicU64, Ordering},
        mpsc::{Sender, SyncSender, channel, sync_channel},
    },
    thread,
    time::Duration,
};

const LONGEST: usize = 2_000;
const WAITING: usize = 64;
/// How long the host's end waits for what is left to be written.
const LAST: Duration = Duration::from_secs(1);

enum Order {
    Write(Level, &'static str, String),
    /// Everything before it is written once this is dropped.
    Done(Sender<()>),
}

static ORDERS: OnceLock<SyncSender<Order>> = OnceLock::new();
static MISSED: AtomicU64 = AtomicU64::new(0);

pub fn start() {
    let (orders, waiting) = sync_channel(WAITING);
    let write = move || {
        for order in waiting {
            match order {
                Order::Write(level, kind, text) => {
                    let line = line(level, kind, &text, MISSED.swap(0, Ordering::Relaxed));
                    // A worker that is gone reads nothing any more.
                    let _ = std::io::stderr().write_all(line.as_bytes());
                }
                Order::Done(done) => drop(done),
            }
        }
    };
    if thread::Builder::new().spawn(write).is_ok() {
        let _ = ORDERS.set(orders);
    }
}

/// Says a line, unless too many wait already. The next one tells how many were missed.
pub fn say(level: Level, kind: &'static str, text: &str) {
    let Some(orders) = ORDERS.get() else { return };
    let mut short: String = text.chars().take(LONGEST).collect();
    if short.len() < text.len() {
        short.push_str("...");
    }
    if orders.try_send(Order::Write(level, kind, short)).is_err() {
        MISSED.fetch_add(1, Ordering::Relaxed);
    }
}

/// Waits until what was said is written, but not for long.
pub fn finish() {
    let (done, written) = channel();
    if let Some(orders) = ORDERS.get()
        && orders.try_send(Order::Done(done)).is_ok()
    {
        let _ = written.recv_timeout(LAST);
    }
}

fn line(level: Level, kind: &str, text: &str, missed: u64) -> String {
    let level = match level {
        Level::Info => "info",
        Level::Warning => "warn",
        Level::Error => "error",
    };
    let line = json!({ "level": level, "type": kind, "text": text, "missed": missed });
    format!("{line}\n")
}

#[cfg(test)]
#[test]
fn a_line_is_one_line_whatever_it_says() {
    let said = line(Level::Warning, "native-host.noted", "a\nb \"c\"", 2);
    assert_eq!(said.matches('\n').count(), 1);
    let read: serde_json::Value = serde_json::from_str(&said).unwrap();
    let told = json!({
        "level": "warn", "type": "native-host.noted", "text": "a\nb \"c\"", "missed": 2,
    });
    assert_eq!(read, told);
}
