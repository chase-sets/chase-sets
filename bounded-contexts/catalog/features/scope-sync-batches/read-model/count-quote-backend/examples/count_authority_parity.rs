use std::{
    future::Future,
    io::{Read, stdin},
    task::Context,
};

use catalog_scope_sync_count_quote::{
    AllocationRow, CountAccountSlot, CountUsageReads, PreparationAllocationsQuery,
    UsageAuthorityQuery, UsageAuthorityReads, UsageAuthorityRow, UsageHistoryQuery,
    UsageHistoryRow, UsageTotals, UsageTotalsQuery, read_retained_count_authority,
};
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};

#[derive(Deserialize)]
struct WireTotals {
    debits: String,
    reserved: String,
}

#[derive(Deserialize)]
struct WireAllocation {
    quote_id: Option<String>,
    payload: Box<RawValue>,
    converted: String,
    recorded_at: String,
    ended_at: Option<String>,
}

#[derive(Deserialize)]
struct WireAuthority {
    payload: Box<RawValue>,
    folded_through: String,
}

#[derive(Deserialize)]
struct WireHistory {
    history_position: String,
    payload: Box<RawValue>,
    recorded_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    now_ms: i64,
    /// The stored usage authority summary and the history rows after it.
    authority: Option<WireAuthority>,
    #[serde(default)]
    history: Vec<WireHistory>,
    totals: Option<WireTotals>,
    allocations: Vec<WireAllocation>,
    #[serde(default)]
    refuse: String,
    #[serde(skip)]
    bindings: Vec<Value>,
}

impl Input {
    fn record(&mut self, kind: &str, params: Value) -> Result<(), &'static str> {
        self.bindings.push(json!({"kind":kind,"params":params}));
        if self.refuse == kind {
            Err("fixture storage refusal")
        } else {
            Ok(())
        }
    }
}

impl UsageAuthorityReads<&'static str> for Input {
    async fn usage_authority_row(
        &mut self,
        query: UsageAuthorityQuery<'_>,
    ) -> Result<Option<UsageAuthorityRow>, &'static str> {
        self.record("authority", json!(query.bindings()))?;
        Ok(self.authority.take().map(|row| UsageAuthorityRow {
            payload: row.payload,
            folded_through: row.folded_through,
        }))
    }

    async fn usage_history_after(
        &mut self,
        query: UsageHistoryQuery<'_>,
    ) -> Result<Vec<UsageHistoryRow>, &'static str> {
        self.record("history", json!(query.bindings()))?;
        Ok(std::mem::take(&mut self.history)
            .into_iter()
            .map(|row| UsageHistoryRow {
                history_position: row.history_position,
                payload: row.payload,
                recorded_at: row.recorded_at,
            })
            .collect())
    }
}

impl CountUsageReads<&'static str> for Input {
    async fn retained_usage_totals(
        &mut self,
        query: UsageTotalsQuery<'_>,
    ) -> Result<Option<UsageTotals>, &'static str> {
        self.record("totals", json!(query.bindings()))?;
        self.totals
            .take()
            .map(|row| {
                Ok(UsageTotals {
                    debits: row.debits.parse().map_err(|_| "fixture decode refused")?,
                    reserved: row.reserved.parse().map_err(|_| "fixture decode refused")?,
                })
            })
            .transpose()
    }

    async fn retained_recent_allocations(
        &mut self,
        query: PreparationAllocationsQuery<'_>,
    ) -> Result<Vec<AllocationRow>, &'static str> {
        self.record("allocations", json!(query.bindings()))?;
        std::mem::take(&mut self.allocations)
            .into_iter()
            .map(|row| {
                Ok(AllocationRow {
                    quote_id: row.quote_id,
                    payload: row.payload,
                    converted: row
                        .converted
                        .parse()
                        .map_err(|_| "fixture decode refused")?,
                    recorded_at: row.recorded_at,
                    ended_at: row.ended_at,
                })
            })
            .collect()
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut text = String::new();
    stdin().take(128 * 1024).read_to_string(&mut text)?;
    let mut input: Input = serde_json::from_str(&text)?;
    let slot = CountAccountSlot::from_configuration("staging", "fixture");
    let now = input.now_ms;
    let polled = std::pin::pin!(read_retained_count_authority(&mut input, &slot, || now))
        .as_mut()
        .poll(&mut Context::from_waker(std::task::Waker::noop()));
    let authority = match polled {
        std::task::Poll::Ready(Ok(authority)) => json!(authority),
        std::task::Poll::Ready(Err(_)) => Value::Null,
        std::task::Poll::Pending => return Err("unexpected fixture suspension".into()),
    };
    println!(
        "{}",
        json!({"authority": authority, "bindings": input.bindings})
    );
    Ok(())
}
