//! Disposable parity probe. This process has no database connection or client.
use std::{
    cell::RefCell,
    future::Future,
    io::{self, BufRead, BufReader, Read, Write},
    pin::pin,
    task::{Context, Poll, Waker},
};

use catalog_scope_sync_count_quote::*;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json, value::RawValue};

const FRAME_LIMIT: u64 = 512 * 1024;

fn invalid() -> io::Error {
    io::Error::other("invalid retained quote parity frame")
}

fn receive<T: DeserializeOwned>(input: &mut impl BufRead) -> io::Result<T> {
    let mut bytes = Vec::new();
    input.take(FRAME_LIMIT + 1).read_until(b'\n', &mut bytes)?;
    if bytes.len() as u64 > FRAME_LIMIT || !bytes.ends_with(b"\n") {
        return Err(invalid());
    }
    serde_json::from_slice(&bytes).map_err(|_| invalid())
}

fn send(frame: Value) -> io::Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, &frame).map_err(|_| invalid())?;
    writeln!(out)?;
    out.flush()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    view: View,
    quote_id: String,
    tenant: String,
    account: String,
    user: String,
    environment: String,
    now: String,
    now_ms: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum View {
    Ordinary,
    Preparation,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum WireRequest {
    Quote(Request),
    Spend(SpendRequest),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SpendRequest {
    view: SpendView,
    environment: String,
    now: String,
    before: Option<String>,
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum SpendView {
    Spend,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WireRow {
    raw: String,
    recorded_at: Option<String>,
    ended_at: Option<String>,
}

struct Reads {
    input: BufReader<io::Stdin>,
    now_ms: i64,
}

impl Reads {
    fn rows<T: DeserializeOwned>(
        &mut self,
        sql: &str,
        params: Value,
    ) -> io::Result<Vec<(T, WireRow)>> {
        send(json!({"sql": sql, "params": params}))?;
        let rows: Vec<WireRow> = receive(&mut self.input)?;
        rows.into_iter()
            .map(|row| {
                let parsed = serde_json::from_str(&row.raw).map_err(|_| invalid())?;
                Ok((parsed, row))
            })
            .collect()
    }

    fn single<T: DeserializeOwned>(&mut self, sql: &str, params: Value) -> io::Result<Option<T>> {
        let mut rows = self.rows::<T>(sql, params)?;
        if rows.len() > 1 {
            return Err(invalid());
        }
        Ok(rows.pop().map(|(value, _)| value))
    }
}

#[derive(Deserialize)]
struct Payload {
    payload: Box<RawValue>,
}

#[derive(Deserialize)]
struct History {
    query_key: Option<String>,
    debit_id: Option<String>,
    payload: Box<RawValue>,
}

#[derive(Deserialize)]
struct Latest {
    event_id: String,
    result: Option<Box<RawValue>>,
}

#[derive(Deserialize)]
struct State {
    approvals: String,
    outcomes: Option<Vec<Option<String>>>,
}

fn count(value: &str) -> io::Result<u64> {
    value.parse().map_err(|_| invalid())
}

impl RetainedQuoteReads for Reads {
    type Error = io::Error;

    async fn stored_quote(
        &mut self,
        query: StoredQuoteQuery<'_>,
    ) -> io::Result<Option<Box<RawValue>>> {
        Ok(self
            .single::<Payload>(STORED_QUOTE_SQL, json!(query.bindings()))?
            .map(|row| row.payload))
    }
    async fn historical_results(
        &mut self,
        query: HistoricalResultsQuery<'_>,
    ) -> io::Result<Vec<HistoricalResult>> {
        Ok(self
            .rows::<History>(HISTORICAL_RESULTS_SQL, json!(query.bindings()))?
            .into_iter()
            .map(|(row, _)| HistoricalResult {
                query_key: row.query_key,
                debit_id: row.debit_id,
                payload: row.payload,
            })
            .collect())
    }
    async fn latest_debits(
        &mut self,
        queries: &[LatestDebitQuery<'_>],
    ) -> io::Result<Vec<LatestObservation>> {
        queries
            .iter()
            .map(|query| {
                let debit = self
                    .single::<Latest>(LATEST_DEBIT_SQL, json!(query.bindings()))?
                    .map(|row| LatestDebit {
                        event_id: row.event_id,
                        result: row.result,
                    });
                Ok(LatestObservation {
                    read_at_ms: self.now_ms,
                    debit,
                })
            })
            .collect()
    }
    async fn quote_state(
        &mut self,
        query: QuoteStateQuery<'_>,
    ) -> io::Result<Option<QuoteStateRow>> {
        self.single::<State>(QUOTE_STATE_SQL, json!(query.bindings()))?
            .map(|row| {
                Ok(QuoteStateRow {
                    approvals: count(&row.approvals)?,
                    outcomes: row.outcomes.unwrap_or_default(),
                })
            })
            .transpose()
    }
}

#[derive(Deserialize)]
struct Totals {
    debits: String,
    reserved: String,
}

#[derive(Deserialize)]
struct Allocation {
    quote_id: Option<String>,
    payload: Box<RawValue>,
    converted: String,
}

#[derive(Deserialize)]
struct Debit {
    event_id: String,
    scope_record_id: Option<String>,
    count_kind: Option<String>,
    query_key: Option<String>,
    payload: Box<RawValue>,
    result: Option<Box<RawValue>>,
}

#[derive(Deserialize)]
struct Authority {
    payload: Box<RawValue>,
    folded_through: String,
}

#[derive(Deserialize)]
struct UsageHistory {
    history_position: String,
    payload: Box<RawValue>,
}

impl UsageAuthorityReads<io::Error> for Reads {
    async fn usage_authority_row(
        &mut self,
        query: UsageAuthorityQuery<'_>,
    ) -> io::Result<Option<UsageAuthorityRow>> {
        Ok(self
            .single::<Authority>(USAGE_AUTHORITY_SQL, json!(query.bindings()))?
            .map(|row| UsageAuthorityRow {
                payload: row.payload,
                folded_through: row.folded_through,
            }))
    }
    async fn usage_history_after(
        &mut self,
        query: UsageHistoryQuery<'_>,
    ) -> io::Result<Vec<UsageHistoryRow>> {
        self.rows::<UsageHistory>(USAGE_HISTORY_SQL, json!(query.bindings()))?
            .into_iter()
            .map(|(row, wire)| {
                Ok(UsageHistoryRow {
                    history_position: row.history_position,
                    payload: row.payload,
                    recorded_at: wire.recorded_at.ok_or_else(invalid)?,
                })
            })
            .collect()
    }
}

impl PreparationReads for Reads {
    async fn usage_totals(
        &mut self,
        query: UsageTotalsQuery<'_>,
    ) -> io::Result<Option<UsageTotals>> {
        self.single::<Totals>(USAGE_TOTALS_SQL, json!(query.bindings()))?
            .map(|row| {
                Ok(UsageTotals {
                    debits: count(&row.debits)?,
                    reserved: count(&row.reserved)?,
                })
            })
            .transpose()
    }
    async fn allocations(
        &mut self,
        query: PreparationAllocationsQuery<'_>,
    ) -> io::Result<Vec<AllocationRow>> {
        self.rows::<Allocation>(PREPARATION_ALLOCATIONS_SQL, json!(query.bindings()))?
            .into_iter()
            .map(|(row, wire)| {
                Ok(AllocationRow {
                    quote_id: row.quote_id,
                    payload: row.payload,
                    converted: count(&row.converted)?,
                    recorded_at: wire.recorded_at.ok_or_else(invalid)?,
                    ended_at: wire.ended_at,
                })
            })
            .collect()
    }
    async fn quote_debits(
        &mut self,
        query: PreparationDebitsQuery<'_>,
    ) -> io::Result<Vec<PreparationDebitRow>> {
        self.rows::<Debit>(PREPARATION_DEBITS_SQL, json!(query.bindings()))?
            .into_iter()
            .map(|(row, wire)| {
                Ok(PreparationDebitRow {
                    event_id: row.event_id,
                    scope_record_id: row.scope_record_id,
                    count_kind: row.count_kind,
                    query_key: row.query_key,
                    payload: row.payload,
                    result: row.result,
                    recorded_at: wire.recorded_at.ok_or_else(invalid)?,
                })
            })
            .collect()
    }
}

async fn replay(reads: &mut Reads, request: Request) -> io::Result<()> {
    let slot = CountAccountSlot::from_configuration(&request.environment, "synthetic");
    let owner = QuoteOwner::from_admitted_context(&request.tenant, &request.account, &request.user);
    let id = QuoteId::parse(&request.quote_id).ok_or_else(invalid)?;
    let result = match request.view {
        View::Ordinary => read_retained_quote(reads, &slot, &owner, id).await,
        View::Preparation => {
            read_preparation_quote(reads, &slot, &owner, id, || request.now.clone()).await
        }
    };
    match result {
        Ok(quote) => send(json!({"status": 200, "body": quote.get()})),
        Err(ReadRetainedQuoteError::Refused) => send(json!({"status": 409, "body": null})),
        Err(_) => Err(invalid()),
    }
}

#[derive(Deserialize)]
struct SpendRow {
    event_id: String,
    quote_id: Option<String>,
    count_kind: Option<String>,
    result: Option<Box<RawValue>>,
}

struct SpendReads<'a>(RefCell<&'a mut Reads>);

impl CountSpendHistoryReads for SpendReads<'_> {
    type Error = io::Error;

    async fn spend_history(
        &self,
        query: CountSpendHistoryQuery<'_>,
    ) -> io::Result<Vec<CountSpendHistoryRow>> {
        let (slot, before, limit) = query.bindings();
        self.0
            .borrow_mut()
            .rows::<SpendRow>(query.sql(), json!([slot, before, limit]))?
            .into_iter()
            .map(|(row, wire)| {
                Ok(CountSpendHistoryRow {
                    event_id: row.event_id,
                    quote_id: row.quote_id,
                    count_kind: row.count_kind,
                    recorded_at_iso: wire.recorded_at.ok_or_else(invalid)?,
                    result: row.result,
                })
            })
            .collect()
    }
}

async fn dispatch(reads: &mut Reads, request: WireRequest) -> io::Result<()> {
    match request {
        WireRequest::Quote(request) => replay(reads, request).await,
        WireRequest::Spend(SpendRequest {
            view: SpendView::Spend,
            environment,
            now,
            before,
            limit,
        }) => {
            let slot = CountAccountSlot::from_configuration(&environment, "synthetic");
            let reads = SpendReads(RefCell::new(reads));
            let rows =
                read_count_spend_history(&reads, &slot, limit, before.as_deref(), || now).await?;
            send(
                json!({"status": 200, "body": serde_json::to_string(&rows).map_err(|_| invalid())?}),
            )
        }
    }
}

fn main() -> io::Result<()> {
    if std::env::args_os().len() != 1 {
        return Err(invalid());
    }
    let mut input = BufReader::new(io::stdin());
    let request: WireRequest = receive(&mut input)?;
    let mut reads = Reads {
        input,
        now_ms: match &request {
            WireRequest::Quote(request) => request.now_ms,
            WireRequest::Spend(_) => 0,
        },
    };
    let mut call = pin!(dispatch(&mut reads, request));
    let Poll::Ready(result) = Future::poll(call.as_mut(), &mut Context::from_waker(Waker::noop()))
    else {
        return Err(invalid());
    };
    result
}
