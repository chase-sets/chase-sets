use crate::{
    ACTIVATION_SQL, Label, Outcome, REPLAY, Refund, SOURCE_SQL, Settled, Statement, Step, Stop,
    activated, bind, plan,
    wallet::{
        self, Event, Posting, Rule, Wallet,
        waiting::{Reads, Rows, Unread},
    },
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay, notes,
    postgres::{
        self, Handler, Projection,
        append::{Context, Decided},
        contexts::Reader,
        row::node_row,
    },
    recovery::Reset,
};
use serde_json::{Map, Value};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(FulfillmentSources, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(FulfillmentSources, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(FulfillmentSources, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(FulfillmentSources, endpoints, owner, stream).await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses it for the placeholder's inferred type exactly as it
/// parses the incumbent's.
#[derive(Debug)]
struct TextBind<'a>(Option<&'a str>);

/// The types a planned statement's placeholders infer.
const BOUND: [Type; 7] = [
    Type::TEXT,
    Type::BOOL,
    Type::TIMESTAMPTZ,
    Type::INT4,
    Type::INT8,
    Type::NUMERIC,
    Type::JSONB,
];

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        BOUND.contains(ty)
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, DriverError> {
        Ok(match self.0 {
            None => IsNull::Yes,
            Some(text) => {
                out.extend_from_slice(text.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

/// A throw in the incumbent quarantines the stream on both sides. A fact the
/// incumbent reads and this port does not stalls the group instead.
pub fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison => Error::Handler,
        Stop::Data | Stop::Coercion | Stop::Time => Error::State,
    }
}

/// The contexts that say when money added by card can be spent.
pub const PAYMENTS: &str = "payments";
pub const IDENTITY: &str = "identity";

/// Public so the host's registry reads that this group signals.
pub struct FulfillmentSources;
impl Projection for FulfillmentSources {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay re-applies each fact over the kept
    // rows, and a label that is already recorded posts nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // The incumbent registers a projection whose handlers also post to the
    // wallet, not a reaction, so its ledger records no output position.
    const SIGNALS: bool = true;
    const READS: &'static [&'static str] = &[PAYMENTS, IDENTITY];
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        match plan(row).map_err(stopped)? {
            None | Some(Step::Nothing) => Ok(()),
            Some(Step::Row(statement)) => run(handler, &statement).await.map(drop),
            Some(Step::Attached(data)) => attached(handler, row, data).await,
            Some(Step::Refund(data)) => {
                let refund = Refund::read(row, data).map_err(stopped)?;
                refunded(handler, &refund).await
            }
        }
    }
}

/// `recordLabelAttached`: the label's row once, and with it the seller's debit.
async fn attached(
    handler: &mut Handler<'_>,
    row: &Fact,
    data: &Map<String, Value>,
) -> Result<(), Error> {
    let activation = Statement {
        sql: ACTIVATION_SQL,
        values: vec![],
    };
    let started = activated(first(handler, &activation).await?.as_ref()).map_err(stopped)?;
    let source = Statement {
        sql: SOURCE_SQL,
        values: vec![bind(data.get("shipmentId")).map_err(stopped)?],
    };
    let source = first(handler, &source).await?.ok_or(Error::Handler)?;
    let label = Label::read(row, data, &source, started).map_err(stopped)?;
    // The wallet is read only for a label its currency can still refuse.
    let mut opened = None;
    let outcome = match label.cents() {
        Err(outcome) => outcome,
        Ok(cents) => {
            let loaded = load(handler, &label.seller).await?;
            let outcome = label
                .outcome(cents, loaded.wallet.currency())
                .map_err(stopped)?;
            opened = Some(loaded);
            outcome
        }
    };
    let insert = label.insert(outcome).map_err(stopped)?;
    if run(handler, &insert).await?.is_empty() {
        let recorded = label.recorded().map_err(stopped)?;
        let recorded = first(handler, &recorded).await?;
        let conflict = label
            .conflict(recorded.as_ref(), outcome)
            .map_err(stopped)?;
        if let Some(conflict) = conflict {
            run(handler, &conflict).await?;
        }
        return Ok(());
    }
    match (outcome, opened) {
        (Outcome::Posted(cents), Some(loaded)) => {
            let posting = label.debit(cents).map_err(stopped)?;
            post(handler, loaded, &posting).await
        }
        _ => Ok(()),
    }
}

/// `recordLabelRefundStatus`: the label's refund status, and once it is refunded
/// the seller's credit.
async fn refunded(handler: &mut Handler<'_>, refund: &Refund<'_>) -> Result<(), Error> {
    let label = refund.label().map_err(stopped)?;
    let label = first(handler, &label).await?;
    let update = match refund.settle(label.as_ref()).map_err(stopped)? {
        Settled::Status(update) => update,
        Settled::Linked(posting, update) => {
            let loaded = load(handler, &posting.account).await?;
            loaded.wallet.matches(&posting).map_err(stopped)?;
            update
        }
        Settled::Credit(posting, update) => {
            let loaded = load(handler, &posting.account).await?;
            post(handler, loaded, &posting).await?;
            update
        }
    };
    run(handler, &update).await.map(drop)
}

/// An account's wallet and the version of its stream it stands at.
pub struct Loaded {
    stream: String,
    version: i64,
    pub wallet: Wallet,
}

impl Loaded {
    /// Appends what a command decided from this wallet, with the applied fact's
    /// tenant, audit and trace.
    pub async fn append(
        &mut self,
        handler: &mut Handler<'_>,
        decided: impl IntoIterator<Item = Event>,
    ) -> Result<(), Error> {
        let events: Vec<_> = decided.into_iter().collect();
        if events.is_empty() {
            return Ok(());
        }
        let context = handler.source_context().await?;
        self.append_as(handler, &context, events).await
    }

    /// `append` with the tenant, audit and trace of another fact.
    pub async fn append_as(
        &mut self,
        handler: &mut Handler<'_>,
        context: &Context,
        events: Vec<Event>,
    ) -> Result<(), Error> {
        if events.is_empty() {
            return Ok(());
        }
        self.wallet.record(&events).map_err(stopped)?;
        let events: Vec<_> = events
            .into_iter()
            .map(|(kind, payload)| Decided { kind, payload })
            .collect();
        handler
            .append(context, &self.stream, self.version, &events)
            .await?;
        self.version += events.len() as i64;
        Ok(())
    }

    /// `ensureWallet`: a wallet nobody opened is opened by an append of its own.
    pub async fn open(
        &mut self,
        handler: &mut Handler<'_>,
        account: &str,
        at: Option<&Value>,
    ) -> Result<(), Error> {
        let opened = self.wallet.open(account, at).map_err(stopped)?;
        self.append(handler, opened).await
    }
}

pub async fn load(handler: &Handler<'_>, account: &str) -> Result<Loaded, Error> {
    let stream = wallet::stream(account);
    let history = handler.target_stream(&stream).await?;
    Ok(Loaded {
        stream,
        version: history.last().map_or(0, |event| event.version),
        wallet: Wallet::fold(&history).map_err(stopped)?,
    })
}

/// How a handler reads when added money can be spent. Identity is always another context than
/// the group's own.
pub struct Asking<'a, 'h> {
    pub handler: &'a Handler<'h>,
    /// Whether Payments is the group's source, whose session the pass has open.
    pub is_from_payments: bool,
}

impl Asking<'_, '_> {
    async fn rows(&self, context: &str, sql: &str, params: &[&str]) -> Result<Rows, Unread> {
        let binds: Vec<_> = params
            .iter()
            .map(|own| own as &(dyn ToSql + Sync))
            .collect();
        let read = if self.is_from_payments && context == PAYMENTS {
            self.handler.source_rows(sql, &binds).await
        } else {
            let read = async |reader: &Reader| reader.rows(sql, &binds).await;
            self.handler.read_context(context, read).await
        };
        let unread = |_| format!("{context} did not answer");
        let texts = |row: &tokio_postgres::Row| (0..row.len()).map(|at| row.try_get(at)).collect();
        let rows = read.map_err(unread)?;
        let rows: Result<Rows, tokio_postgres::Error> = rows.iter().map(texts).collect();
        rows.map_err(|_| format!("{context} answered something else"))
    }
}

impl Reads for Asking<'_, '_> {
    async fn payments(&mut self, sql: &'static str, params: &[&str]) -> Result<Rows, Unread> {
        self.rows(PAYMENTS, sql, params).await
    }
    async fn identity(&mut self, sql: &'static str, params: &[&str]) -> Result<Rows, Unread> {
        self.rows(IDENTITY, sql, params).await
    }
}

/// The rule for an entry (`settledSpendRule`). Nobody is asked about one that is no spend, is
/// posted already or is covered by its hold, and nobody while an earlier fact's posting holds
/// Settlement's append lock: the fact is then applied again in a transaction of its own.
pub async fn spend_rule(
    mut asking: Asking<'_, '_>,
    wallet: &Wallet,
    posting: &Posting<'_>,
) -> Result<Rule, Error> {
    let fundings = wallet.fundings_of(posting).map_err(stopped)?;
    if !fundings.is_empty() && asking.handler.follows_append() {
        return Err(Error::Source);
    }
    let at = posting.at.and_then(Value::as_str).unwrap_or_default();
    let warn = |line: &str| notes::warn(line);
    Ok(Rule::asked(&mut asking, &posting.account, at, &fundings, warn).await)
}

/// `postEntry`: the wallet is open, then the entry is appended. The incumbent's
/// two commands do the same.
async fn post(
    handler: &mut Handler<'_>,
    mut loaded: Loaded,
    posting: &Posting<'_>,
) -> Result<(), Error> {
    let asking = Asking {
        handler,
        is_from_payments: false,
    };
    let rule = spend_rule(asking, &loaded.wallet, posting).await?;
    loaded.open(handler, &posting.account, posting.at).await?;
    let events = loaded.wallet.post_exactly_once(posting, &rule);
    loaded.append(handler, events.map_err(stopped)?).await
}

/// The statement's first row, as node-postgres renders it.
pub async fn first(
    handler: &Handler<'_>,
    planned: &Statement,
) -> Result<Option<Map<String, Value>>, Error> {
    run(handler, planned)
        .await?
        .first()
        .map(node_row)
        .transpose()
}

/// Runs a planned statement in the pass's transaction.
pub async fn run(
    handler: &Handler<'_>,
    planned: &Statement,
) -> Result<Vec<tokio_postgres::Row>, Error> {
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params().len() != planned.values.len() || !stmt.params().iter().all(TextBind::accepts) {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = planned
        .values
        .iter()
        .map(|v| TextBind(v.as_deref()))
        .collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.query(&stmt, &refs).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("shp_1"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"shp_1");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        for ty in BOUND {
            assert!(TextBind::accepts(&ty));
        }
        for ty in [Type::INT2, Type::JSON, Type::TIMESTAMP] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        for stall in [Stop::Data, Stop::Coercion, Stop::Time] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }

    #[test]
    fn it_signals_and_is_not_a_reaction() {
        const { assert!(FulfillmentSources::SIGNALS && !FulfillmentSources::REACTION) }
        assert!(FulfillmentSources::STREAM_PREFIXES.is_empty());
    }
}
