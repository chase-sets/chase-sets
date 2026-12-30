use crate::{
    ACCOUNTS_PER_ARRIVAL, APPLIED_AFTER, APPLYING_SECONDS, CAPTURED, CONTRADICTED, Command,
    FIRST_RETRY_SECONDS, LONGEST_RETRY_SECONDS, MOVING, REFUNDED, REPLAY, Reported, SET_ASIDE,
    Standing, Stop, UNASKED, UNCHECKED, UNREADABLE, UNRESERVED, UNSETTLED, funding_stream, sql,
    standing,
};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{
        self, Audit, Handler, Projection,
        append::{Context, now},
        row::node_row,
    },
    recovery::Reset,
};
use chase_sets_settlement_fulfillment_source_runner::{
    Statement,
    postgres::{Loaded, first, load, run},
};
use serde_json::{Map, Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::OnceLock,
};

mod scheduled;
pub use scheduled::{CaughtUp, catch_up_kept};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(FundingSource, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(FundingSource, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(FundingSource, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(FundingSource, endpoints, owner, stream).await
}

static PREPAID: OnceLock<bool> = OnceLock::new();

/// Says, once, whether Settlement holds added funds
/// (`SETTLEMENT_PREPAID_BALANCE_ENABLED`). Whether this was the first time.
pub fn prepaid_balance(on: bool) -> bool {
    PREPAID.set(on).is_ok()
}

fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Data => Error::State,
        Stop::Poison => Error::Handler,
    }
}

/// Why a fact was not applied.
enum Fault {
    /// The incumbent throws, and says this.
    Thrown(&'static str),
    /// The pass ends, whichever fact it was at.
    Ends(Error),
}

impl From<Error> for Fault {
    fn from(error: Error) -> Self {
        Self::Ends(error)
    }
}

impl From<Stop> for Fault {
    fn from(stop: Stop) -> Self {
        Self::Ends(stopped(stop))
    }
}

/// What throws in the incumbent while it reads a history or decides from it.
fn thrown(why: &'static str) -> impl Fn(Error) -> Fault {
    move |error| match error {
        Error::Handler => Fault::Thrown(why),
        error => Fault::Ends(error),
    }
}

/// Why an account's facts were not all applied.
enum Halted {
    /// `WaitingFactsFailed`: a kept fact, or an arriving one that has to wait.
    Waiting(&'static str),
    /// The arriving fact itself, which quarantines its stream.
    Arriving,
    Ends(Error),
}

impl From<Error> for Halted {
    fn from(error: Error) -> Self {
        Self::Ends(error)
    }
}

/// Where the history of a funding in Payments is read.
#[derive(Clone, Copy)]
enum Payments<'a> {
    /// On the pass's source session.
    Source,
    /// It was read before the transaction.
    Read(&'a Answers),
}

/// What Payments had on record when it was asked before the transaction.
#[derive(Default)]
struct Answers {
    /// The refund failures it was asked about. A later one may follow a report that these
    /// histories do not have yet, so nothing is decided about it from them.
    asked: BTreeSet<String>,
    /// By stream. One that its context refuses is `None`, and one that was not read is
    /// missing.
    histories: BTreeMap<String, Option<Vec<Fact>>>,
}

impl Answers {
    fn history(&self, event: &str, stream: &str) -> Result<&[Fact], Fault> {
        if !self.asked.contains(event) {
            return Err(Fault::Ends(Error::State));
        }
        let read = self.histories.get(stream).ok_or(Fault::Thrown(UNASKED))?;
        read.as_deref().ok_or(Fault::Thrown(UNREADABLE))
    }
}

/// How many facts were applied, and how many were held for an operator.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Tally {
    applied: usize,
    held: usize,
}

/// A fact, and the tenant, audit and trace its commands are given.
struct Received {
    fact: Reported,
    context: Context,
}

/// Public so the host's registry reads that this group signals.
pub struct FundingSource;
impl Projection for FundingSource {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay gives each command again, and a funding,
    // a refund or a dispute that is already decided changes nothing.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    // The incumbent registers a projection whose handlers also append to the
    // wallet, not a reaction, so its ledger records no output position.
    const SIGNALS: bool = true;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(fact) = Reported::arriving(row).map_err(stopped)? else {
            return Ok(());
        };
        // Nothing may be decided before the worker said whether it is on.
        let on = *PREPAID.get().ok_or(Error::State)?;
        let context = handler.source_context().await?;
        let arriving = Received { fact, context };
        if !on {
            return keep(handler, &arriving, None).await;
        }
        let account = &arriving.fact.account;
        if waits(handler, account).await? {
            keep(handler, &arriving, None).await?;
        } else {
            let (arrived, mut tally) = (Some(&arriving), Tally::default());
            match settle(handler, Payments::Source, account, arrived, &mut tally).await {
                Ok(()) => {}
                Err(Halted::Arriving) => return Err(Error::Handler),
                Err(Halted::Ends(error)) => return Err(error),
                Err(Halted::Waiting(why)) => {
                    keep(handler, &arriving, None).await?;
                    failed(handler, account, why).await?;
                }
            }
        }
        catch_up(handler).await
    }
}

/// `applyKeptWalletFundingFacts`: the waiting facts of the accounts that are due.
/// One that cannot be applied waits longer, and the others go on.
async fn catch_up(handler: &mut Handler<'_>) -> Result<(), Error> {
    let due = rows(handler, sql::DUE, [ACCOUNTS_PER_ARRIVAL, &now()?]).await?;
    for row in &due {
        let account = text(row, "account_id")?;
        let mut tally = Tally::default();
        match settle(handler, Payments::Source, account, None, &mut tally).await {
            Ok(()) => {}
            Err(Halted::Waiting(why)) => failed(handler, account, why).await?,
            // Nothing arrives here.
            Err(Halted::Arriving) => return Err(Error::State),
            Err(Halted::Ends(error)) => return Err(error),
        }
    }
    Ok(())
}

/// `applyAccountFacts`: an account's waiting facts in the order they came, and then
/// the arriving one.
async fn settle(
    handler: &mut Handler<'_>,
    payments: Payments<'_>,
    account: &str,
    arriving: Option<&Received>,
    tally: &mut Tally,
) -> Result<(), Halted> {
    let waiting: Vec<_> = rows(handler, sql::WAITING, [account])
        .await?
        .iter()
        .map(|row| received(row.get("fact")))
        .collect::<Result<_, _>>()?;
    let mut held = BTreeMap::new();
    for row in rows(handler, sql::HELD_FUNDINGS, [account, CONTRADICTED]).await? {
        let of = |name| text(&row, name).map(str::to_owned);
        held.insert(of("funding_id")?, of("held_reason")?);
    }
    let kept = apply_waiting(
        handler, payments, account, &waiting, arriving, &mut held, tally,
    )
    .await;
    kept.map_err(|fault| match fault {
        Fault::Thrown(why) => Halted::Waiting(why),
        Fault::Ends(error) => Halted::Ends(error),
    })?;
    let Some(arriving) = arriving else {
        return Ok(());
    };
    if let Some(why) = held.get(&arriving.fact.funding) {
        return Ok(keep(handler, arriving, Some(why)).await?);
    }
    // One that has to wait is kept, like one behind a fact that failed.
    let contradicted = contradicted(handler, payments, &arriving.fact).await;
    let contradicted = contradicted.map_err(|fault| match fault {
        Fault::Thrown(why) => Halted::Waiting(why),
        Fault::Ends(error) => Halted::Ends(error),
    })?;
    if contradicted {
        return Ok(keep(handler, arriving, Some(CONTRADICTED)).await?);
    }
    apply(handler, arriving).await.map_err(|fault| match fault {
        Fault::Thrown(_) => Halted::Arriving,
        Fault::Ends(error) => Halted::Ends(error),
    })
}

/// Applies the waiting facts, oldest first, up to one that cannot be. The facts of a
/// held funding are held with it, for the reason in `held`.
async fn apply_waiting(
    handler: &mut Handler<'_>,
    payments: Payments<'_>,
    account: &str,
    waiting: &[Received],
    arriving: Option<&Received>,
    held: &mut BTreeMap<String, String>,
    tally: &mut Tally,
) -> Result<(), Fault> {
    // A paid refund of a funding nobody credited is of money that has left, so the
    // funding is not credited. One the wallet already holds was credited before.
    let credited_later = |funding: &str| {
        let mut facts = waiting.iter().map(|own| &own.fact);
        facts.any(|own| own.kind == CAPTURED && own.funding == funding)
    };
    let refunded: Vec<_> = waiting
        .iter()
        .chain(arriving)
        .map(|own| &own.fact)
        .filter(|own| own.kind == REFUNDED && credited_later(&own.funding))
        .collect();
    if !refunded.is_empty() {
        let own = load(handler, account).await.map_err(thrown(UNREADABLE))?;
        for fact in refunded {
            if !own.wallet.has_funding(&fact.funding) {
                let why = held.entry(fact.funding.clone());
                why.or_insert_with(|| UNRESERVED.into());
            }
        }
    }
    for own in waiting {
        let (event, funding) = (own.fact.event.as_str(), &own.fact.funding);
        if let Some(why) = held.get(funding) {
            write(handler, sql::HOLD, [event, why]).await?;
            tally.held += 1;
            continue;
        }
        if contradicted(handler, payments, &own.fact).await? {
            write(handler, sql::HOLD, [event, CONTRADICTED]).await?;
            tally.held += 1;
            continue;
        }
        match begin(handler, event).await? {
            Begun::Yes => {}
            // Another worker applied it and removed it.
            Begun::Gone => continue,
            Begun::Held(why) => {
                // The later facts of its funding are held with it, except by a reason
                // that is only its own.
                if why != CONTRADICTED {
                    held.insert(funding.clone(), why);
                }
                continue;
            }
        }
        apply(handler, own).await?;
        let applied = [event, &now()?, APPLIED_AFTER, SET_ASIDE];
        write(handler, sql::REMOVE, applied).await?;
        tally.applied += 1;
    }
    Ok(())
}

/// `refundFailureGate`: whether a failed refund has to be held, because Payments also
/// has it on record that it was paid. It waits while that is unchecked.
async fn contradicted(
    handler: &Handler<'_>,
    payments: Payments<'_>,
    fact: &Reported,
) -> Result<bool, Fault> {
    let Some(refund) = fact.failed_refund()? else {
        return Ok(false);
    };
    let stream = funding_stream(&fact.funding);
    let read;
    let history = match payments {
        Payments::Source => {
            let history = handler.source_history(&stream).await;
            read = history.map_err(thrown(UNREADABLE))?;
            read.as_slice()
        }
        Payments::Read(answers) => answers.history(&fact.event, &stream)?,
    };
    let found = standing(history, refund).map_err(stopped);
    match found.map_err(thrown(UNREADABLE))? {
        None => Ok(false),
        Some(Standing::Contradicted) => Ok(true),
        Some(Standing::Unverified) => Err(Fault::Thrown(UNCHECKED)),
    }
}

enum Begun {
    Yes,
    Gone,
    Held(String),
}

/// `beginApplying`: twice, because a fact that was held and returned between the two
/// statements waits again.
async fn begin(handler: &Handler<'_>, event: &str) -> Result<Begun, Fault> {
    let at = now()?;
    for _ in 0..2 {
        let begun = rows(handler, sql::BEGIN, [event, &at, APPLYING_SECONDS]).await?;
        if !begun.is_empty() {
            return Ok(Begun::Yes);
        }
        let Some(row) = first(handler, &statement(sql::HELD, [event])).await? else {
            return Ok(Begun::Gone);
        };
        if row.get("held_reason") != Some(&Value::Null) {
            return Ok(Begun::Held(text(&row, "held_reason")?.into()));
        }
    }
    Err(Fault::Thrown(MOVING))
}

/// `applyWalletFundingFact`: the wallet is open, and then it decides. Each is an
/// append of its own, so a wallet opened for a command it refuses stays open.
async fn apply(handler: &mut Handler<'_>, received: &Received) -> Result<(), Fault> {
    let Received { fact, context } = received;
    let command = fact.command()?;
    let (account, at) = (fact.account.as_str(), fact.at());
    let mut own: Loaded = load(handler, account).await.map_err(thrown(UNREADABLE))?;
    let refused = thrown(command.refused());
    let wallet =
        |stop| refused(chase_sets_settlement_fulfillment_source_runner::postgres::stopped(stop));
    let opened = own.wallet.open(account, at).map_err(&wallet)?;
    own.append_as(handler, context, opened).await?;
    let decided = match &command {
        Command::Credit(funding) => own.wallet.credit_funding(funding, at),
        Command::Commit(report) => own.wallet.commit_refund(account, report, at),
        Command::Return(report, failure) => own.wallet.credit_refund(account, report, failure, at),
        Command::Lose(lost) => own.wallet.lose_dispute(lost, at),
    };
    let decided = decided.map_err(&wallet)?;
    Ok(own.append_as(handler, context, decided).await?)
}

/// `keep`, and with a reason `hold` at once.
async fn keep(handler: &Handler<'_>, own: &Received, held: Option<&str>) -> Result<(), Error> {
    let Received { fact, context } = own;
    let mut keep = statement(
        sql::KEEP,
        [&fact.event, &fact.kind, &fact.account, &fact.funding].map(String::as_str),
    );
    keep.values.extend([
        Some(js::stringify(&Value::Object(fact.data.clone()))),
        Some(written(context).to_string()),
        held.map(str::to_owned),
    ]);
    run(handler, &keep).await.map(drop)
}

/// `waitsAfterFailure`.
async fn waits(handler: &Handler<'_>, account: &str) -> Result<bool, Error> {
    let row = first(handler, &statement(sql::WAITS, [account, &now()?])).await?;
    Ok(row.is_some_and(|row| row.get("waits") == Some(&Value::Bool(true))))
}

/// `recordFailure`.
async fn failed(handler: &Handler<'_>, account: &str, why: &str) -> Result<(), Error> {
    let at = now()?;
    let values = [
        account,
        &at,
        FIRST_RETRY_SECONDS,
        LONGEST_RETRY_SECONDS,
        why,
    ];
    write(handler, sql::FAILED, values).await
}

/// The incumbent's `EventStoreContext` as it is kept: a trace has only what it has.
fn written(context: &Context) -> Value {
    let traced = [
        ("traceId", &context.trace_id),
        ("spanId", &context.span_id),
        ("parentSpanId", &context.parent_span_id),
        ("traceState", &context.trace_state),
    ];
    let traced = traced.into_iter().filter_map(|(name, value)| {
        let value = value.as_ref().filter(|value| !value.is_empty())?;
        Some((name.to_owned(), Value::from(value.as_str())))
    });
    json!({
        "tenantId": context.audit.tenant_id,
        "audit": {
            "performedByUserId": context.audit.performed_by_user_id,
            "forAccountId": context.audit.for_account_id,
        },
        "trace": traced.collect::<Map<_, _>>(),
    })
}

fn read(context: &Value) -> Result<Context, Error> {
    let required = |value: &Value| value.as_str().map(str::to_owned).ok_or(Error::State);
    let traced = |name: &str| match &context["trace"][name] {
        Value::Null => Ok(None),
        value => required(value).map(Some),
    };
    Ok(Context {
        audit: Audit {
            tenant_id: required(&context["tenantId"])?,
            performed_by_user_id: required(&context["audit"]["performedByUserId"])?,
            for_account_id: required(&context["audit"]["forAccountId"])?,
        },
        trace_id: traced("traceId")?,
        span_id: traced("spanId")?,
        parent_span_id: traced("parentSpanId")?,
        trace_state: traced("traceState")?,
    })
}

fn received(kept: Option<&Value>) -> Result<Received, Error> {
    let (fact, context) = Reported::kept(kept.ok_or(Error::State)?).map_err(stopped)?;
    let context = read(context)?;
    Ok(Received { fact, context })
}

fn statement<const N: usize>(sql: &'static str, values: [&str; N]) -> Statement {
    Statement {
        sql,
        values: values.map(|value| Some(value.to_owned())).into(),
    }
}

async fn write<const N: usize>(
    handler: &Handler<'_>,
    sql: &'static str,
    values: [&str; N],
) -> Result<(), Error> {
    run(handler, &statement(sql, values)).await.map(drop)
}

async fn rows<const N: usize>(
    handler: &Handler<'_>,
    sql: &'static str,
    values: [&str; N],
) -> Result<Vec<Map<String, Value>>, Error> {
    let found = run(handler, &statement(sql, values)).await?;
    found.iter().map(node_row).collect()
}

fn text<'a>(row: &'a Map<String, Value>, name: &str) -> Result<&'a str, Error> {
    row.get(name).and_then(Value::as_str).ok_or(Error::State)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn context(traced: Option<&str>) -> Context {
        let traced = traced.map(str::to_owned);
        Context {
            audit: Audit {
                tenant_id: "tnt_1".into(),
                performed_by_user_id: "usr_1".into(),
                for_account_id: "acc_1".into(),
            },
            trace_id: traced.clone(),
            span_id: traced,
            parent_span_id: None,
            trace_state: None,
        }
    }

    #[test]
    fn a_context_is_kept_as_the_incumbent_keeps_it_and_read_back() {
        let audit = json!({ "performedByUserId": "usr_1", "forAccountId": "acc_1" });
        for (own, trace) in [
            (context(None), json!({})),
            (
                context(Some("t1")),
                json!({ "traceId": "t1", "spanId": "t1" }),
            ),
        ] {
            let kept = written(&own);
            let expected = json!({ "tenantId": "tnt_1", "audit": audit, "trace": trace });
            assert_eq!(kept, expected);
            assert_eq!(read(&kept).unwrap(), own);
        }
        // One that names no tenant is nothing the incumbent keeps.
        let audited = json!({ "audit": audit, "trace": {} });
        assert!(matches!(read(&audited), Err(Error::State)));
    }

    #[test]
    fn only_a_throw_is_the_facts_own() {
        assert!(matches!(stopped(Stop::Poison), Error::Handler));
        assert!(matches!(stopped(Stop::Data), Error::State));
        let faulty = thrown(UNREADABLE);
        assert!(matches!(faulty(Error::Handler), Fault::Thrown(UNREADABLE)));
        for error in [Error::Source, Error::Database, Error::State, Error::Lease] {
            assert!(matches!(faulty(error), Fault::Ends(_)));
        }
    }

    #[test]
    fn a_refund_failure_is_judged_only_by_what_was_asked_for_it() {
        let asked = ["asked", "unread", "refused"].map(str::to_owned).into();
        let histories = [("read".into(), Some(Vec::new())), ("refused".into(), None)].into();
        let answers = Answers { asked, histories };
        assert!(answers.history("asked", "read").is_ok_and(<[_]>::is_empty));
        // The same funding, whose second failure was kept after Payments was asked.
        let later = answers.history("later", "read");
        assert!(matches!(later, Err(Fault::Ends(Error::State))));
        let unread = answers.history("unread", "elsewhere");
        assert!(matches!(unread, Err(Fault::Thrown(UNASKED))));
        let refused = answers.history("refused", "refused");
        assert!(matches!(refused, Err(Fault::Thrown(UNREADABLE))));
    }

    #[test]
    fn it_signals_and_is_not_a_reaction() {
        const { assert!(FundingSource::SIGNALS && !FundingSource::REACTION) }
        assert!(FundingSource::STREAM_PREFIXES.is_empty());
    }
}
