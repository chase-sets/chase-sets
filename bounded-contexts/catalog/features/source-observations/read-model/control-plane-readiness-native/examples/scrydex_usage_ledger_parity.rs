//! Disposable proof only. The parent owns the marked database and admits fixed
//! statements; the native binding has no client or connection information.

use std::io::{self, BufRead, BufReader, Read, Write};

use catalog_control_plane_readiness::{
    readiness::ProviderUsageObservation,
    scrydex_usage_ledger::{ScrydexUsageLedgerError, retain_scrydex_usage_observation},
};
use catalog_scope_sync_count_quote::*;
use futures_util::FutureExt;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json, value::RawValue};

const LIMIT: u64 = 512 * 1024;

fn invalid() -> io::Error {
    io::Error::other("invalid Scrydex usage-ledger parity exchange")
}

fn receive<T: DeserializeOwned>(input: &mut impl BufRead) -> io::Result<T> {
    let mut bytes = Vec::new();
    input.take(LIMIT + 1).read_until(b'\n', &mut bytes)?;
    if bytes.len() as u64 > LIMIT || !bytes.ends_with(b"\n") {
        return Err(invalid());
    }
    serde_json::from_slice(&bytes).map_err(|_| invalid())
}

fn send(frame: Value) -> io::Result<()> {
    let bytes = serde_json::to_vec(&frame).map_err(|_| invalid())?;
    if bytes.len() as u64 >= LIMIT {
        return Err(invalid());
    }
    let mut out = io::stdout().lock();
    out.write_all(&bytes)?;
    out.write_all(b"\n")?;
    out.flush()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    environment: String,
    revision: String,
    now_ms: i64,
    event_id: String,
    snapshot: ProviderUsageObservation,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum ReplyKind {
    Ack,
    Row,
    Error,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reply {
    kind: ReplyKind,
    #[serde(default, deserialize_with = "present_raw")]
    payload: Option<Box<RawValue>>,
}

fn present_raw<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Box<RawValue>>, D::Error> {
    Box::<RawValue>::deserialize(d).map(Some)
}

struct WireTransaction {
    input: BufReader<io::Stdin>,
    now_ms: i64,
    event_id: String,
}

impl WireTransaction {
    fn exchange(&mut self, frame: Value) -> io::Result<Reply> {
        send(frame)?;
        receive(&mut self.input)
    }

    fn row<T: DeserializeOwned>(&mut self, frame: Value) -> io::Result<T> {
        match self.exchange(frame)? {
            Reply {
                kind: ReplyKind::Row,
                payload: Some(payload),
            } => serde_json::from_str(payload.get()).map_err(|_| invalid()),
            _ => Err(invalid()),
        }
    }

    fn ack(&mut self, frame: Value) -> io::Result<()> {
        match self.exchange(frame)? {
            Reply {
                kind: ReplyKind::Ack,
                payload: None,
            } => Ok(()),
            _ => Err(invalid()),
        }
    }
}

impl CountLedgerWriteTransaction<io::Error> for WireTransaction {
    async fn lock_headroom(&mut self, statement: CountLedgerLock) -> io::Result<()> {
        self.ack(json!({"kind":"lock","sql":COUNT_LEDGER_LOCK_SQL,"params":[statement.binding()]}))
    }

    async fn read_quote_payload(
        &mut self,
        _: CountLedgerQuoteKey<'_>,
    ) -> io::Result<Option<Box<RawValue>>> {
        Err(invalid())
    }

    async fn has_approval(&mut self, _: CountLedgerQuoteKey<'_>) -> io::Result<bool> {
        Err(invalid())
    }

    async fn has_result_debit(&mut self, _: CountResultDebitKey<'_>) -> io::Result<bool> {
        Err(invalid())
    }

    async fn read_allocations(
        &mut self,
        _: CountLedgerQuoteKey<'_>,
    ) -> io::Result<Vec<CountLedgerAllocationRow>> {
        Err(invalid())
    }

    async fn append_count_event(&mut self, event: CountLedgerAppend<'_>) -> io::Result<()> {
        self.ack(json!({"kind":"append","sql":COUNT_LEDGER_APPEND_SQL,"params":event.bindings()}))
    }

    fn now_unix_ms(&self) -> i64 {
        self.now_ms
    }

    fn new_event_stamp(&mut self) -> io::Result<CountLedgerEventStamp> {
        Ok(CountLedgerEventStamp {
            event_id: self.event_id.clone(),
            now_unix_ms: self.now_ms,
        })
    }

    async fn commit(mut self) -> io::Result<()> {
        self.ack(json!({"kind":"commit"}))
    }

    async fn rollback(mut self) -> io::Result<()> {
        self.ack(json!({"kind":"rollback"}))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AuthorityRow {
    payload: Box<RawValue>,
    folded_through: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct HistoryRow {
    history_position: String,
    payload: Box<RawValue>,
    recorded_at: String,
}

impl UsageAuthorityReads<io::Error> for WireTransaction {
    async fn usage_authority_row(
        &mut self,
        query: UsageAuthorityQuery<'_>,
    ) -> io::Result<Option<UsageAuthorityRow>> {
        let row: Option<AuthorityRow> = self.row(json!({
            "kind":"read-authority","sql":USAGE_AUTHORITY_SQL,"params":query.bindings()
        }))?;
        Ok(row.map(|row| UsageAuthorityRow {
            payload: row.payload,
            folded_through: row.folded_through,
        }))
    }

    async fn usage_history_after(
        &mut self,
        query: UsageHistoryQuery<'_>,
    ) -> io::Result<Vec<UsageHistoryRow>> {
        let rows: Vec<HistoryRow> = self.row(json!({
            "kind":"read-history","sql":USAGE_HISTORY_SQL,"params":query.bindings()
        }))?;
        Ok(rows
            .into_iter()
            .map(|row| UsageHistoryRow {
                history_position: row.history_position,
                payload: row.payload,
                recorded_at: row.recorded_at,
            })
            .collect())
    }
}

impl CountLedgerAdmissionTransaction<io::Error> for WireTransaction {
    async fn count_executions(&mut self, _: CountLedgerQuoteKey<'_>) -> io::Result<u64> {
        Err(invalid())
    }

    async fn count_ordinary_debits(&mut self, _: CountLedgerQuoteKey<'_>) -> io::Result<u64> {
        Err(invalid())
    }

    async fn has_sealed_approval(&mut self, _: CountSealedApproval<'_>) -> io::Result<bool> {
        Err(invalid())
    }

    async fn read_claim_spend(
        &mut self,
        _: CountClaimSpendKey<'_>,
    ) -> io::Result<Option<CountClaimSpend>> {
        Err(invalid())
    }

    async fn read_claim_latest(
        &mut self,
        _: CountClaimLatestKey<'_>,
    ) -> io::Result<Option<CountClaimLatestDebit>> {
        Err(invalid())
    }

    async fn write_usage_authority(&mut self, write: UsageAuthorityWrite<'_>) -> io::Result<()> {
        self.ack(json!({
            "kind":"write-authority","sql":USAGE_AUTHORITY_UPSERT_SQL,"params":write.bindings()
        }))
    }

    async fn read_usage_totals(
        &mut self,
        _: UsageTotalsQuery<'_>,
    ) -> io::Result<Option<UsageTotals>> {
        Err(invalid())
    }

    async fn read_recent_allocations(
        &mut self,
        _: PreparationAllocationsQuery<'_>,
    ) -> io::Result<Vec<AllocationRow>> {
        Err(invalid())
    }

    async fn read_period_credits(
        &mut self,
        _: CountPeriodCreditsKey<'_>,
    ) -> io::Result<Option<CountPeriodCredits>> {
        Err(invalid())
    }
}

fn main() -> io::Result<()> {
    let mut input = BufReader::new(io::stdin());
    let request: Request = receive(&mut input)?;
    let slot = CountAccountSlot::from_configuration(&request.environment, &request.revision);
    let mut opened = false;
    let result = retain_scrydex_usage_observation(&slot, &request.snapshot, || {
        opened = true;
        std::future::ready(Ok(WireTransaction {
            input,
            now_ms: request.now_ms,
            event_id: request.event_id,
        }))
    })
    .now_or_never()
    .ok_or_else(invalid)?;
    let outcome = match result {
        Ok(()) if opened => "retained",
        Err(ScrydexUsageLedgerError::Refused) if !opened => "refused",
        Err(ScrydexUsageLedgerError::Ledger(CountLedgerWriteError::Operation(
            CountLedgerOperationError::Storage(_),
        ))) if opened => "storage",
        _ => return Err(invalid()),
    };
    send(json!({ "kind": "result", "outcome": outcome }))
}
