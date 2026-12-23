//! One reconciliation of a connection's listings: `reconciliation.ts` over the
//! events `codecs.ts` admits, and the ids of a run and its stream.
use crate::shape::{
    self, TEXT, check, closed, count, is_digest, member, nullable, record, text,
};
use crate::{Stop, id};
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Value, json};

pub const ENQUEUED: &str = "channels.channel-listing-reconciliation.run-enqueued";
pub const DRAINED: &str = "channels.channel-listing-reconciliation.chunk-drained";
pub const SETTLED: &str = "channels.channel-listing-reconciliation.run-settled";
const STREAM: &str = "channels.channel-listing-reconciliation-scope-";
/// The listings one event of a run composes.
pub const LIMIT: usize = 100;

/// `ChannelListingReconciliationScope`.
pub const CONNECTION: &str = "connection";
pub const ACCOUNT: &str = "account";
pub const CATALOG_ITEM: &str = "catalog-item";
pub const INVENTORY_ITEM: &str = "inventory-item";
const SCOPES: [&str; 4] = [CONNECTION, ACCOUNT, CATALOG_ITEM, INVENTORY_ITEM];

/// Which listings a run composes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Scope {
    pub connection: String,
    pub kind: &'static str,
    pub key: String,
}

impl Scope {
    /// The scope an enqueue is asked for. Its ids are bounded there.
    pub fn new(connection: &str, kind: &'static str, key: &str) -> Result<Self, Stop> {
        Ok(Self {
            connection: id(connection)?.into(),
            kind,
            key: id(key)?.into(),
        })
    }

    /// `reconciliationScopeStreamId`.
    pub fn stream(&self) -> String {
        let framed = js::stringify(&json!([self.connection, self.kind, self.key]));
        format!("{STREAM}{}", shape::sha256(&framed))
    }
}

/// `runStreamId`: the stream of a run's scope, from the run's own id.
pub fn stream_of(run: &str) -> Result<String, Stop> {
    let named = id(run)?.strip_prefix("clr_");
    let (digest, generation) = named
        .and_then(|rest| rest.split_once('_'))
        .ok_or(Stop::Poison)?;
    let numbered = !generation.is_empty() && generation.bytes().all(|b| b.is_ascii_digit());
    check(is_digest(digest) && numbered)?;
    Ok(format!("{STREAM}{digest}"))
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum State {
    #[default]
    Empty,
    /// Pending or draining.
    Live,
    /// Complete or failed.
    Settled,
}

/// `ChannelListingReconciliationState`.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Run {
    /// The newest run of the scope, None while the stream has none.
    run: Option<(String, Scope)>,
    pub cursor: Option<String>,
    pub restart: bool,
    pub processed: i64,
    state: State,
    /// The stream's version.
    pub version: i64,
}

impl Run {
    /// The scope's stream, or the refusal of an event the codec does not admit.
    pub fn load(history: &[Fact]) -> Result<Self, Stop> {
        let mut run = Self::default();
        for event in history {
            run.evolve(event)?;
            run.version += 1;
        }
        Ok(run)
    }

    fn evolve(&mut self, event: &Fact) -> Result<(), Stop> {
        let data = record(Some(&event.payload))?;
        match event.kind.as_str() {
            ENQUEUED => {
                closed(data, &["runId", "connectionId", "scope", "scopeKey"])?;
                let name = text(data, "runId", TEXT)?;
                let scope = Scope {
                    connection: text(data, "connectionId", TEXT)?.into(),
                    kind: member(data, "scope", &SCOPES)?,
                    key: text(data, "scopeKey", TEXT)?.into(),
                };
                if self.state == State::Live {
                    self.restart = true;
                } else {
                    *self = Self {
                        run: Some((name.into(), scope)),
                        state: State::Live,
                        version: self.version,
                        ..Self::default()
                    };
                }
            }
            DRAINED => {
                let keys = [
                    "runId",
                    "fromCursor",
                    "toCursor",
                    "processedCount",
                    "remaining",
                ];
                closed(data, &keys)?;
                text(data, "runId", TEXT)?;
                nullable(data, "fromCursor")?;
                let to = nullable(data, "toCursor")?;
                let processed = count(data, "processedCount")?;
                check(data["remaining"].is_boolean())?;
                if to.is_none() && processed == 0 {
                    self.restart = false;
                    self.processed = 0;
                } else {
                    self.processed = self.processed.saturating_add(processed);
                }
                self.cursor = to.map(Into::into);
                self.state = State::Live;
            }
            SETTLED => {
                closed(data, &["runId", "outcome"])?;
                text(data, "runId", TEXT)?;
                let outcome = record(data.get("outcome"))?;
                if member(outcome, "kind", &["complete", "failed"])? == "complete" {
                    closed(outcome, &["kind", "processedCount"])?;
                    count(outcome, "processedCount")?;
                } else {
                    closed(outcome, &["kind", "code"])?;
                    text(outcome, "code", TEXT)?;
                }
                self.restart = false;
                self.state = State::Settled;
            }
            _ => return Err(Stop::Poison),
        }
        Ok(())
    }

    /// The event that enqueues `scope` on its stream: the live run again, or
    /// the stream's next.
    pub fn enqueued(&self, scope: &Scope, stream: &str) -> Value {
        let run = match &self.run {
            Some((run, _)) if self.state == State::Live => run.clone(),
            _ => format!("clr_{}_{}", &stream[STREAM.len()..], self.version + 1),
        };
        json!({
            "runId": run,
            "connectionId": scope.connection,
            "scope": scope.kind,
            "scopeKey": scope.key,
        })
    }

    /// The scope of `run` while it is the stream's newest and is not settled.
    pub fn live(&self, run: &str) -> Option<&Scope> {
        let (name, scope) = self.run.as_ref()?;
        (name == run && self.state == State::Live).then_some(scope)
    }

    /// The chunk that starts the run over.
    pub fn restarted(&self, run: &str) -> Value {
        chunk(run, self.cursor.as_deref(), None, 0)
    }

    /// The chunk that goes on after the last of `page`.
    pub fn drained(&self, run: &str, page: &[String]) -> Value {
        let from = self.cursor.as_deref();
        let to = page.last().map(String::as_str).or(from);
        chunk(run, from, to, page.len())
    }

    /// How the run ends after its last `page`, of the scope's `total` listings.
    pub fn settled(&self, run: &str, page: usize, total: i64) -> Value {
        let processed = self.processed.saturating_add(page as i64);
        let outcome = if processed == total {
            json!({ "kind": "complete", "processedCount": processed })
        } else {
            json!({ "kind": "failed", "code": "affected-count-mismatch" })
        };
        json!({ "runId": run, "outcome": outcome })
    }
}

fn chunk(run: &str, from: Option<&str>, to: Option<&str>, processed: usize) -> Value {
    json!({
        "runId": run,
        "fromCursor": from,
        "toCursor": to,
        "processedCount": processed,
        "remaining": true,
    })
}
