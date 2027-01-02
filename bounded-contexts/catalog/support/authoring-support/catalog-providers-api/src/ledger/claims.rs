//! What a count is admitted by, read in the transaction that keeps it.

use super::{Books, passing, unread};
use catalog_scope_sync_count_quote::{
    AllocationRow, COUNT_LEDGER_APPROVAL_SQL, COUNT_LEDGER_CLAIM_SPEND_SQL,
    COUNT_LEDGER_DEBIT_ID_SQL, COUNT_LEDGER_EXECUTIONS_SQL, COUNT_LEDGER_ORDINARY_DEBITS_SQL,
    COUNT_LEDGER_SEALED_APPROVAL_SQL, CountClaimLatestDebit, CountClaimLatestKey, CountClaimSpend,
    CountClaimSpendKey, CountLedgerAdmissionTransaction, CountLedgerAllocationRow,
    CountLedgerQuoteKey, CountLedgerWriteTransaction, CountPeriodCredits, CountPeriodCreditsKey,
    CountResultDebitKey, CountSealedApproval, PreparationAllocationsQuery, UsageTotals,
    UsageTotalsQuery,
};
use chase_sets_api_mounts::Failed;
use chase_sets_catalog_scope_sync_batch_runner::postgres::counts;
use chase_sets_event_store::{Param, Row, Type, column};
use serde_json::value::RawValue;

impl Books {
    /// Rows of statements that bind texts alone.
    async fn rows<const N: usize>(
        &mut self,
        sql: &str,
        binds: [&str; N],
    ) -> Result<Vec<Row>, Failed> {
        let binds = binds.each_ref().map(|bind| (bind as _, Type::TEXT));
        let binds: &[Param<'_>] = &binds;
        Ok(passing(self.session(), sql, binds).await?)
    }

    async fn counted<const N: usize>(
        &mut self,
        sql: &str,
        binds: [&str; N],
    ) -> Result<u64, Failed> {
        let rows = self.rows(sql, binds).await?;
        // A count always has its one row.
        number(rows.first().ok_or_else(uncounted)?, 0)
    }
}

fn uncounted() -> Failed {
    Failed("a number of what is kept of counts could not be read".into())
}

fn number(row: &Row, at: usize) -> Result<u64, Failed> {
    let text: String = column(row, at)?;
    text.parse().map_err(|_| uncounted())
}

impl CountLedgerWriteTransaction<Failed> for Books {
    async fn read_quote_payload(
        &mut self,
        key: CountLedgerQuoteKey<'_>,
    ) -> Result<Option<Box<RawValue>>, Failed> {
        let quote = counts::stored_quote(&self.session, key.bindings()).await;
        quote.map_err(unread)
    }

    async fn has_approval(&mut self, key: CountLedgerQuoteKey<'_>) -> Result<bool, Failed> {
        let rows = self.rows(COUNT_LEDGER_APPROVAL_SQL, key.bindings()).await?;
        Ok(!rows.is_empty())
    }

    async fn has_result_debit(&mut self, key: CountResultDebitKey<'_>) -> Result<bool, Failed> {
        let rows = self.rows(COUNT_LEDGER_DEBIT_ID_SQL, key.bindings()).await?;
        Ok(!rows.is_empty())
    }

    async fn read_allocations(
        &mut self,
        key: CountLedgerQuoteKey<'_>,
    ) -> Result<Vec<CountLedgerAllocationRow>, Failed> {
        let held = counts::held(&self.session, key.allocation_bindings()).await;
        held.map_err(unread)
    }
}

impl CountLedgerAdmissionTransaction<Failed> for Books {
    async fn count_executions(&mut self, key: CountLedgerQuoteKey<'_>) -> Result<u64, Failed> {
        self.counted(COUNT_LEDGER_EXECUTIONS_SQL, key.bindings())
            .await
    }

    async fn count_ordinary_debits(&mut self, key: CountLedgerQuoteKey<'_>) -> Result<u64, Failed> {
        self.counted(COUNT_LEDGER_ORDINARY_DEBITS_SQL, key.bindings())
            .await
    }

    async fn has_sealed_approval(&mut self, key: CountSealedApproval<'_>) -> Result<bool, Failed> {
        let rows = self.rows(COUNT_LEDGER_SEALED_APPROVAL_SQL, key.bindings());
        Ok(!rows.await?.is_empty())
    }

    async fn read_claim_spend(
        &mut self,
        key: CountClaimSpendKey<'_>,
    ) -> Result<Option<CountClaimSpend>, Failed> {
        let rows = self.rows(COUNT_LEDGER_CLAIM_SPEND_SQL, key.bindings());
        let rows = rows.await?;
        let read = |row: &Row| {
            Ok(CountClaimSpend {
                aggregate: number(row, 0)?,
                per_scope: number(row, 1)?,
                per_kind: number(row, 2)?,
            })
        };
        rows.first().map(read).transpose()
    }

    async fn read_claim_latest(
        &mut self,
        key: CountClaimLatestKey<'_>,
    ) -> Result<Option<CountClaimLatestDebit>, Failed> {
        let latest = counts::claimed(&self.session, key.bindings()).await;
        latest.map_err(unread)
    }

    async fn read_usage_totals(
        &mut self,
        key: UsageTotalsQuery<'_>,
    ) -> Result<Option<UsageTotals>, Failed> {
        counts::totals(&self.session, &key).await.map_err(unread)
    }

    async fn read_recent_allocations(
        &mut self,
        key: PreparationAllocationsQuery<'_>,
    ) -> Result<Vec<AllocationRow>, Failed> {
        let recent = counts::allocations(&self.session, &key).await;
        recent.map_err(unread)
    }

    async fn read_period_credits(
        &mut self,
        key: CountPeriodCreditsKey<'_>,
    ) -> Result<Option<CountPeriodCredits>, Failed> {
        let credits = counts::period(&self.session, &key).await;
        credits.map_err(unread)
    }
}
