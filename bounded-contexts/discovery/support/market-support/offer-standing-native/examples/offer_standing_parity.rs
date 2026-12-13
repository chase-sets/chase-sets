use std::{
    collections::{BTreeMap, VecDeque},
    future::{Future, ready},
    io::{self, Read},
    pin::pin,
    task::{Context, Poll, Waker},
};

use chase_sets_discovery_offer_standing::{Effect, Event, StandingTransaction, project};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
struct Case {
    event: Event,
    changed: bool,
    pages: VecDeque<Vec<String>>,
    offers: BTreeMap<String, Value>,
}

struct Fixture {
    changed: bool,
    pages: VecDeque<Vec<String>>,
    offers: BTreeMap<String, Value>,
    statements: Vec<Value>,
    effects: Vec<Value>,
}

impl StandingTransaction for Fixture {
    type Error = ();

    fn update(
        &mut self,
        sql: &'static str,
        account: &str,
        away: bool,
        version: i32,
    ) -> impl Future<Output = Result<bool, ()>> + Send {
        self.statements
            .push(json!({"sql": sql, "values": [account, away, version]}));
        ready(Ok(self.changed))
    }

    fn submitted_after(
        &mut self,
        sql: &'static str,
        account: &str,
        cursor: &str,
    ) -> impl Future<Output = Result<Vec<String>, ()>> + Send {
        self.statements
            .push(json!({"sql": sql, "values": [account, cursor]}));
        ready(self.pages.pop_front().ok_or(()))
    }

    fn load(
        &mut self,
        sql: &'static str,
        offer_id: &str,
    ) -> impl Future<Output = Result<Option<Value>, ()>> + Send {
        self.statements
            .push(json!({"sql": sql, "values": [offer_id]}));
        ready(Ok(self.offers.get(offer_id).cloned()))
    }

    fn record(&mut self, effect: Effect<'_>) -> impl Future<Output = Result<(), ()>> + Send {
        self.effects.push(json!(effect));
        ready(Ok(()))
    }
}

fn compare() -> Option<Value> {
    const MAX_BYTES: u64 = 256 * 1024;
    let mut input = Vec::new();
    io::stdin()
        .take(MAX_BYTES + 1)
        .read_to_end(&mut input)
        .ok()?;
    if input.len() as u64 > MAX_BYTES {
        return None;
    }
    let Case {
        event,
        changed,
        pages,
        offers,
    } = serde_json::from_slice(&input).ok()?;
    let mut tx = Fixture {
        changed,
        pages,
        offers,
        statements: vec![],
        effects: vec![],
    };
    let outcome = pin!(project(&mut tx, &event)).poll(&mut Context::from_waker(Waker::noop()));
    match outcome {
        Poll::Ready(Ok(())) if tx.pages.is_empty() => Some(json!({
            "statements": tx.statements, "effects": tx.effects,
        })),
        _ => None,
    }
}

fn main() -> Result<(), &'static str> {
    println!("{}", compare().ok_or("Offer standing fixture refused")?);
    Ok(())
}
