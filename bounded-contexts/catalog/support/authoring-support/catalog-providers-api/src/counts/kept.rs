//! What the Catalog keeps of counts, read on one connection.

use crate::{daily::Connection, routes::Asking};
use catalog_scope_sync_count_quote::{
    AllocationRow, HistoricalResult, HistoricalResultsQuery, LatestDebitQuery, LatestObservation,
    PreparationAllocationsQuery, PreparationDebitRow, PreparationDebitsQuery, PreparationReads,
    QuoteStateQuery, QuoteStateRow, RetainedQuoteReads, StoredQuoteQuery, UsageAuthorityQuery,
    UsageAuthorityReads, UsageAuthorityRow, UsageHistoryQuery, UsageHistoryRow, UsageTotals,
    UsageTotalsQuery,
};
use chase_sets_catalog_api::requests::Stop;
use chase_sets_catalog_scope_sync_batch_runner::postgres::counts;
use chase_sets_projection_runner::postgres::Error;
use serde_json::value::RawValue;
use tokio::sync::Mutex;

pub struct Kept(Connection);

impl Kept {
    pub async fn open(asking: &Asking) -> Result<Self, Stop> {
        let db = asking.catalog.session().await?;
        Ok(Self(Connection(Mutex::new(db))))
    }
}

impl RetainedQuoteReads for Kept {
    type Error = Error;

    async fn stored_quote(
        &mut self,
        query: StoredQuoteQuery<'_>,
    ) -> Result<Option<Box<RawValue>>, Error> {
        counts::stored_quote(&self.0, query.bindings()).await
    }

    async fn historical_results(
        &mut self,
        query: HistoricalResultsQuery<'_>,
    ) -> Result<Vec<HistoricalResult>, Error> {
        counts::results(&self.0, query.bindings()).await
    }

    async fn latest_debits(
        &mut self,
        queries: &[LatestDebitQuery<'_>],
    ) -> Result<Vec<LatestObservation>, Error> {
        let mut latest = Vec::with_capacity(queries.len());
        for query in queries {
            latest.push(counts::latest(&self.0, query.bindings()).await?);
        }
        Ok(latest)
    }

    async fn quote_state(
        &mut self,
        query: QuoteStateQuery<'_>,
    ) -> Result<Option<QuoteStateRow>, Error> {
        let [quote] = query.bindings();
        counts::state(&self.0, quote).await
    }
}

impl UsageAuthorityReads<Error> for Kept {
    async fn usage_authority_row(
        &mut self,
        query: UsageAuthorityQuery<'_>,
    ) -> Result<Option<UsageAuthorityRow>, Error> {
        let [slot] = query.bindings();
        counts::usage(&self.0, slot).await
    }

    async fn usage_history_after(
        &mut self,
        query: UsageHistoryQuery<'_>,
    ) -> Result<Vec<UsageHistoryRow>, Error> {
        let [slot, after] = query.bindings();
        counts::usage_after(&self.0, slot, after).await
    }
}

impl PreparationReads for Kept {
    async fn usage_totals(
        &mut self,
        query: UsageTotalsQuery<'_>,
    ) -> Result<Option<UsageTotals>, Error> {
        counts::totals(&self.0, &query).await
    }

    async fn allocations(
        &mut self,
        query: PreparationAllocationsQuery<'_>,
    ) -> Result<Vec<AllocationRow>, Error> {
        counts::allocations(&self.0, &query).await
    }

    async fn quote_debits(
        &mut self,
        query: PreparationDebitsQuery<'_>,
    ) -> Result<Vec<PreparationDebitRow>, Error> {
        counts::debits(&self.0, query.bindings()).await
    }
}
