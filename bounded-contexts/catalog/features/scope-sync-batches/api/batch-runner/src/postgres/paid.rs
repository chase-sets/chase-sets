//! Scrydex, whose requests are paid for: what Catalog counted of its sets, and what may still be
//! asked for. Everything is read from Catalog's own rows, and Scrydex is not asked.
use super::{Settings, start::at};
use crate::spend::Import;
use catalog_scope_sync_count_quote::{
    AllocationRow, COUNT_LEDGER_LOCK_SQL, COUNT_LEDGER_PERIOD_CREDITS_SQL, CountAccountSlot,
    CountLedgerAllocationRow, CountPeriodCredits, CountPeriodCreditsKey, CurrentCount,
    ImportCreditReads, LATEST_DEBIT_SQL, LatestDebit, LatestObservation, OPTION_CACHE_SQL,
    OptionCacheQuery, OptionCacheRow, PREPARATION_ALLOCATIONS_SQL, PreparationAllocationsQuery,
    ScrydexCountKind, ScrydexCountRequest, USAGE_AUTHORITY_SQL, USAGE_HISTORY_SQL,
    USAGE_TOTALS_SQL, UsageAuthorityQuery, UsageAuthorityReads, UsageAuthorityRow,
    UsageHistoryQuery, UsageHistoryRow, UsageTotals, UsageTotalsQuery, count_ledger_lock,
    hold_credits, read_import_credits, recent_allocations,
};
use catalog_source_observation_run_status::import_credits::NOT_CONFIRMED;
use chase_sets_catalog_integration_jobs_runner::postgres::{Reads, texts};
use chase_sets_catalog_sync_scope_planner::{
    profile::Profile,
    scrydex::{Count, Counts, Kind, PROVIDER, counts},
};
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::{Value, json, value::RawValue};
use std::{
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio_postgres::{
    Row,
    types::{ToSql, Type},
};

/// Catalog's one revision of the account, `countAccountRevision`.
const REVISION: &str = "runtime";
pub(super) const ISO: &str = "'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'";

/// The shared statements, with their times and documents as text.
struct Statements {
    cache: String,
    debit: String,
    usage: String,
    history: String,
    totals: String,
    allocations: String,
    period: String,
}
static SQL: LazyLock<Statements> = LazyLock::new(|| {
    let iso = |time: &str| format!("to_char({time} AT TIME ZONE 'UTC', {ISO})");
    // A time is bound as milliseconds, since the text of one would be read in the session's way.
    let millis = |sql: &str, bind: &str| {
        sql.replace(
            &format!("{bind}::timestamptz"),
            &format!("('epoch'::timestamptz + {bind}::bigint * interval '1 millisecond')"),
        )
    };
    Statements {
        cache: format!(
            "SELECT cache_key, provider_key, profile_key, profile_version, ingestion_unit_key,
                    query_kind, language_code, parent_value, items_json, item_count, total_count,
                    page_size, {}, {}, {} FROM ({OPTION_CACHE_SQL}) AS cache",
            iso("fetched_at"),
            iso("expires_at"),
            iso("stale_until"),
        ),
        debit: format!("SELECT event_id, result::text FROM ({LATEST_DEBIT_SQL}) AS debit"),
        usage: format!(
            "SELECT payload::text, folded_through FROM ({USAGE_AUTHORITY_SQL}) AS usage"
        ),
        history: format!(
            "SELECT history_position, payload::text, {}
             FROM ({USAGE_HISTORY_SQL}) AS history ORDER BY history_position::bigint",
            iso("recorded_at"),
        ),
        totals: millis(USAGE_TOTALS_SQL, "$2"),
        allocations: format!(
            "SELECT quote_id, payload::text, converted, {}, {}, event_id FROM ({}) AS allocation",
            iso("recorded_at"),
            iso("ended_at"),
            millis(PREPARATION_ALLOCATIONS_SQL, "$3"),
        ),
        period: millis(COUNT_LEDGER_PERIOD_CREDITS_SQL, "$2")
            .replace("$4::timestamptz", "$4::text::timestamptz"),
    }
});

/// What the imports at Scrydex took or may take: those of batch `$1`, and those since `$2` that no
/// other batch's limit holds. Each takes what it was planned with, what the operator confirmed or
/// what it asked, whichever is most, and that for each of its attempts. One that nobody planned is
/// known only once it has completed and each of its sets says what it asked. One that ended before
/// it began took nothing. The last two columns say how many there are of which nothing is known.
const IMPORTS: &str = "WITH import AS (
         SELECT job.payload->'scope'->>'ingestionUnitKey' AS unit_key,
                job.status, job.result, job.attempt_count, job.completed_at,
                run.job_id AS run_id, run.payload->'preview'->'units' AS units,
                run.payload->'scope'->'reference'->>'scopeRecordId' AS scope_record_id,
                run.created_at >= batch.created_at AS is_since_batch
         FROM catalog_source_observation_integration_durable_jobs AS job
         JOIN catalog_scope_sync_batches AS batch ON batch.batch_id = $1
         LEFT JOIN catalog_source_observation_integration_durable_jobs AS run
           ON run.job_id = job.payload->>'syncRunId' AND run.job_kind = 'catalog-sync-scope'
         WHERE job.job_kind = 'import'
           AND lower(btrim(job.payload->'scope'->>'provider')) = 'scrydex'
           AND NOT (job.started_at IS NULL AND job.completed_at IS NOT NULL)
           AND (run.created_at >= batch.created_at OR job.completed_at IS NULL
                OR job.completed_at > 'epoch'::timestamptz + $2::bigint * interval '1 millisecond')
     ), estimate AS (
         SELECT import.*,
                (own.batch_id IS NOT NULL AND import.is_since_batch) IS TRUE AS is_own,
                import.completed_at IS NULL OR $2::bigint IS NULL
                    OR import.completed_at > 'epoch'::timestamptz + $2::bigint * interval '1 millisecond'
                    AS is_since,
                EXISTS (
                    SELECT FROM catalog_scope_sync_batch_units AS other
                    JOIN catalog_scope_sync_batches AS holder ON holder.batch_id = other.batch_id
                    WHERE other.sync_run_id = import.run_id AND other.batch_id <> $1
                      AND (holder.status IN ('queued', 'running') OR $2::bigint IS NULL
                           OR holder.updated_at > 'epoch'::timestamptz + $2::bigint * interval '1 millisecond')
                ) AS is_held,
                (SELECT max((planned->'estimate'->'estimatedRequestCount')::text::numeric)
                 FROM (SELECT jsonb_array_elements(CASE jsonb_typeof(of.units) WHEN 'array' THEN of.units END) AS planned
                       FROM (VALUES (import.units), (own.plan->'participationPreview'->'units')) AS of(units)) AS every
                 WHERE planned->>'unitKey' = import.unit_key
                   AND jsonb_typeof(planned->'estimate'->'estimatedRequestCount') = 'number') AS planned,
                (SELECT sum((outcome->'providerUsageEvidence'->'actualRequestCount')::text::numeric)
                 FROM jsonb_array_elements(CASE jsonb_typeof(import.result->'outcomes')
                     WHEN 'array' THEN import.result->'outcomes' END) AS outcome
                 WHERE jsonb_typeof(outcome->'providerUsageEvidence'->'actualRequestCount') = 'number') AS actual,
                import.status = 'completed' AND NOT EXISTS (
                    SELECT FROM jsonb_array_elements(CASE jsonb_typeof(import.result->'outcomes')
                        WHEN 'array' THEN import.result->'outcomes' END) AS outcome
                    WHERE jsonb_typeof(outcome->'providerUsageEvidence'->'actualRequestCount') IS DISTINCT FROM 'number'
                ) AS is_told
         FROM import
         LEFT JOIN catalog_scope_sync_batch_units AS own
           ON own.batch_id = $1 AND own.scope_record_id = import.scope_record_id
     ), took AS (
         SELECT is_own, is_since AND (is_own OR NOT is_held) AS is_open,
                CASE WHEN planned IS NOT NULL OR is_told THEN ceil(greatest(planned, actual)) END
                    * greatest(attempt_count, 1) AS requests
         FROM estimate
     )
     SELECT coalesce(sum(requests) FILTER (WHERE is_own), 0)::bigint,
            coalesce(sum(requests) FILTER (WHERE is_open), 0)::bigint,
            count(*) FILTER (WHERE is_own AND requests IS NULL),
            count(*) FILTER (WHERE is_open AND requests IS NULL)
     FROM took";

/// Whose account asks: that of the environment, as the counts are kept.
pub(super) fn environment(variable: impl Fn(&str) -> Option<String>) -> String {
    let set = |name| {
        let value = variable(name)?;
        let value = chase_sets_projection_runner::js::trim(&value);
        (!value.is_empty()).then(|| value.to_owned())
    };
    set("DEPLOYMENT_ENVIRONMENT")
        .or_else(|| set("NODE_ENV"))
        .unwrap_or_else(|| "runtime".into())
}

pub(super) fn slot(environment: &str) -> CountAccountSlot {
    CountAccountSlot::from_configuration(environment, REVISION)
}

/// The counts that a plan made without them asks for, of those that are current.
pub(super) async fn counted(
    db: &impl Reads,
    environment: &str,
    plan: &Value,
    profiles: &[Profile],
) -> Result<Counts, Error> {
    let mut found = Counts::new();
    for count in counts(plan, profiles) {
        let query = query(environment, &count).ok_or(Error::State)?;
        if let Some(source) = current(db, environment, &query).await? {
            found.insert(count.unit, source);
        }
    }
    Ok(found)
}

/// The newest count of a set, where it is still current.
pub(super) async fn current(
    db: &impl Reads,
    environment: &str,
    query: &Value,
) -> Result<Option<Value>, Error> {
    let slot = slot(environment);
    let wanted = CurrentCount::of(&slot, query).ok_or(Error::State)?;
    let started = millis();
    let cache = match wanted.cache() {
        Some(query) => cached(db, &query).await?.map(|row| (row, millis())),
        None => None,
    };
    let debit = latest(db, wanted.debit().bindings()).await?;
    Ok(wanted.answer(cache, &debit, started))
}

/// Whether a batch of these plans may be stored: no quote that was admitted whole still holds credits,
/// and each count that a plan was made by is still the current one. Its caller has the ledger.
pub(super) async fn may_reserve(
    db: &impl Reads,
    environment: &str,
    plans: &[&Value],
    profiles: &[Profile],
) -> Result<bool, Error> {
    let slot = slot(environment);
    let now = millis();
    if hold_credits(
        &allocations(db, &recent_allocations(&slot, now)).await?,
        now,
    ) {
        return Ok(false);
    }
    for plan in plans {
        let units = plan["units"].as_array().into_iter().flatten();
        let units = units.filter(|unit| {
            unit["selected"] == true
                && unit["providerKey"] == PROVIDER
                && !unit["estimate"]["countSource"].is_null()
        });
        let by: Vec<&Value> = units.collect();
        if by.is_empty() {
            continue;
        }
        let current = counted(db, environment, plan, profiles).await?;
        let is_current = |unit: &&Value| {
            let current = unit["unitKey"].as_str().and_then(|key| current.get(key));
            current == Some(&unit["estimate"]["countSource"])
        };
        if !by.iter().all(is_current) {
            return Ok(false);
        }
    }
    Ok(true)
}

/// `scrydexCountQuery`
pub(super) fn query(environment: &str, count: &Count) -> Option<Value> {
    let (kind, domain, what) = match count.kind {
        Kind::OnePieceCards => (ScrydexCountKind::OnePieceCards, "one-piece", "cards"),
        Kind::LorcanaCards => (ScrydexCountKind::LorcanaCards, "lorcana", "cards"),
        Kind::OnePieceSealed => (ScrydexCountKind::OnePieceSealed, "one-piece", "sealed"),
    };
    let request = ScrydexCountRequest::page_one(kind, &count.set)?;
    Some(json!({
        "environment": environment,
        "accountRevision": REVISION,
        "providerKey": PROVIDER,
        "productDomain": domain,
        "profileKey": count.profile_key,
        "profileVersion": count.profile_version,
        "unitKey": count.unit,
        "kind": what,
        "languageCode": count.language,
        "parentValue": count.set,
        "requestFingerprint": request.fingerprint().ok()?,
    }))
}

/// The batch an import is asked for by, as far as its cost goes.
pub(super) struct Purse<'a> {
    pub batch: &'a str,
    pub budget: &'a Value,
    /// The units as the operator confirmed them.
    pub confirmed: &'a Value,
}

/// Takes the ledger of what is paid for. Until this transaction ends nobody else counts a set, starts a paid
/// import, or stores, stops or takes up again a batch. Whoever wants the row of a batch or of one of its
/// scopes too takes this first: `lockCountHeadroom`.
pub(super) async fn hold(handler: &Handler<'_>, settings: &Settings) -> Result<(), Error> {
    let key = count_ledger_lock(&slot(&settings.environment));
    handler.rows(COUNT_LEDGER_LOCK_SQL, &[&key]).await?;
    Ok(())
}

/// The import that a run has asked Scrydex for of a unit already, however it ended. A run that asks the
/// operator's extension too can be gone on with by another worker.
const ASKED: &str = "SELECT 1 FROM catalog_source_observation_integration_durable_jobs
     WHERE job_kind = 'import' AND payload->>'syncRunId' = $1 AND payload->'scope'->>'ingestionUnitKey' = $2
     LIMIT 1";
pub(crate) const ASKED_ALREADY: &str = "This run already asked Scrydex for the set. Retry the set.";

/// Why `run` may not ask for an import of `unit`, as the scope is planned now, if so: `storeBatchImport`.
/// This transaction has the ledger, and the scope with its batch, so they stand as they were read.
pub(super) async fn refusal(
    db: &impl Reads,
    settings: &Settings,
    purse: &Purse<'_>,
    run: &str,
    unit: &Value,
) -> Result<Option<String>, Error> {
    let key = unit["unitKey"].as_str().unwrap_or_default();
    if !db.read(ASKED, &texts([&run, &key])).await?.is_empty() {
        return Ok(Some(ASKED_ALREADY.into()));
    }
    // Other batches are kept off only what the operator confirmed here.
    let confirmed = purse.confirmed.as_array().into_iter().flatten();
    let is_confirmed = |one: &&Value| one["unitKey"] == unit["unitKey"] && one["selected"] == true;
    let confirmed: Vec<_> = confirmed.filter(is_confirmed).collect();
    if confirmed.is_empty() {
        return Ok(Some(NOT_CONFIRMED.into()));
    }
    let slot = slot(&settings.environment);
    let credits = read_import_credits(&mut Books(db), &slot, millis()).await;
    let credits = credits.map_err(|_| Error::Database)?;
    let since = credits.map(|credits| credits.since_ms);
    let binds: [(&(dyn ToSql + Sync), Type); 2] =
        [(&purse.batch, Type::TEXT), (&since, Type::INT8)];
    let rows = db.read(IMPORTS, &binds).await?;
    let row = rows.first().ok_or(Error::State)?;
    let [own, open, own_unknown, open_unknown] =
        [at(row, 0)?, at(row, 1)?, at(row, 2)?, at(row, 3)?];
    let took = |requests: i64, unknown: i64| {
        let requests = u64::try_from(requests).map_err(|_| Error::State)?;
        Ok::<_, Error>((unknown == 0).then_some(requests))
    };

    let limit = purse.budget["creditedProviderRequestLimits"][PROVIDER].as_f64();
    let limit = limit.unwrap_or(0.0) as u64;
    let requests = |of: &Value| of["estimate"]["estimatedRequestCount"].as_u64();
    let import = Import {
        needs: requests(unit).max(confirmed.into_iter().filter_map(requests).max()),
        limit,
        asked: took(own, own_unknown)?,
        // The ledger holds the whole limit of the batch. Of that only what it asked for counts here.
        left: credits
            .zip(took(open, open_unknown)?)
            .map(|(credits, open)| credits.left + i128::from(limit) - i128::from(open)),
    };
    Ok(import.refusal())
}

pub(super) fn millis() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.map_or(0, |since| i64::try_from(since.as_millis()).unwrap_or(0))
}

/// Catalog's ledger of counts and usage.
struct Books<'a, D>(&'a D);

pub(super) fn raw(row: &Row, column: usize) -> Result<Box<RawValue>, Error> {
    RawValue::from_string(at(row, column)?).map_err(|_| Error::State)
}

pub(super) fn number(row: &Row, column: usize) -> Result<u64, Error> {
    at::<String>(row, column)?.parse().map_err(|_| Error::State)
}

async fn cached(
    db: &impl Reads,
    query: &OptionCacheQuery,
) -> Result<Option<OptionCacheRow>, Error> {
    let rows = db
        .read(&SQL.cache, &[(&query.binding(), Type::TEXT)])
        .await?;
    let read = |row: &Row| {
        Ok(OptionCacheRow {
            cache_key: at(row, 0)?,
            provider_key: at(row, 1)?,
            profile_key: at(row, 2)?,
            profile_version: at(row, 3)?,
            ingestion_unit_key: at(row, 4)?,
            query_kind: at(row, 5)?,
            language_code: at(row, 6)?,
            parent_value: at(row, 7)?,
            items: at(row, 8)?,
            item_count: at(row, 9)?,
            total_count: at(row, 10)?,
            page_size: at(row, 11)?,
            fetched_at: at(row, 12)?,
            expires_at: at(row, 13)?,
            stale_until: at(row, 14)?,
        })
    };
    rows.first().map(read).transpose()
}

pub async fn latest(db: &impl Reads, [slot, key]: [&str; 2]) -> Result<LatestObservation, Error> {
    let rows = db
        .read(&SQL.debit, &[(&slot, Type::TEXT), (&key, Type::TEXT)])
        .await?;
    let read = |row: &Row| -> Result<LatestDebit, Error> {
        let result = at::<Option<String>>(row, 1)?.map(RawValue::from_string);
        Ok(LatestDebit {
            event_id: at(row, 0)?,
            result: result.transpose().map_err(|_| Error::State)?,
        })
    };
    Ok(LatestObservation {
        read_at_ms: millis(),
        debit: rows.first().map(read).transpose()?,
    })
}

pub async fn allocations(
    db: &impl Reads,
    query: &PreparationAllocationsQuery<'_>,
) -> Result<Vec<AllocationRow>, Error> {
    let held = held(db, query.bindings()).await?;
    Ok(held.into_iter().map(|one| one.allocation).collect())
}

/// What quotes hold of the credits, each under the id it was stored with.
pub async fn held(
    db: &impl Reads,
    (slot, quote, since): (&str, Option<&str>, Option<i64>),
) -> Result<Vec<CountLedgerAllocationRow>, Error> {
    let binds: [(&(dyn ToSql + Sync), Type); 3] = [
        (&slot, Type::TEXT),
        (&quote, Type::TEXT),
        (&since, Type::INT8),
    ];
    let rows = db.read(&SQL.allocations, &binds).await?;
    let read = |row: &Row| {
        Ok(CountLedgerAllocationRow {
            execution_id: at(row, 5)?,
            allocation: AllocationRow {
                quote_id: at(row, 0)?,
                payload: raw(row, 1)?,
                converted: number(row, 2)?,
                recorded_at: at(row, 3)?,
                ended_at: at(row, 4)?,
            },
        })
    };
    rows.iter().map(read).collect()
}

/// What was made of the checks of the account so far.
pub async fn usage(db: &impl Reads, slot: &str) -> Result<Option<UsageAuthorityRow>, Error> {
    let rows = db.read(&SQL.usage, &[(&slot, Type::TEXT)]).await?;
    let read = |row: &Row| {
        Ok(UsageAuthorityRow {
            payload: raw(row, 0)?,
            folded_through: at(row, 1)?,
        })
    };
    rows.first().map(read).transpose()
}

/// The checks that nothing was made of yet.
pub async fn usage_after(
    db: &impl Reads,
    slot: &str,
    after: &str,
) -> Result<Vec<UsageHistoryRow>, Error> {
    let after: i64 = after.parse().map_err(|_| Error::State)?;
    let binds: [(&(dyn ToSql + Sync), Type); 2] = [(&slot, Type::TEXT), (&after, Type::INT8)];
    let rows = db.read(&SQL.history, &binds).await?;
    let read = |row: &Row| {
        Ok(UsageHistoryRow {
            history_position: at(row, 0)?,
            payload: raw(row, 1)?,
            recorded_at: at(row, 2)?,
        })
    };
    rows.iter().map(read).collect()
}

pub async fn totals(
    db: &impl Reads,
    query: &UsageTotalsQuery<'_>,
) -> Result<Option<UsageTotals>, Error> {
    let (slot, since) = query.bindings();
    let binds: [(&(dyn ToSql + Sync), Type); 2] = [(&slot, Type::TEXT), (&since, Type::INT8)];
    let rows = db.read(&SQL.totals, &binds).await?;
    let read = |row: &Row| {
        Ok(UsageTotals {
            debits: number(row, 0)?,
            reserved: number(row, 1)?,
        })
    };
    rows.first().map(read).transpose()
}

/// What was spent in the billing period beside what the account's last check knew.
pub async fn period(
    db: &impl Reads,
    key: &CountPeriodCreditsKey<'_>,
) -> Result<Option<CountPeriodCredits>, Error> {
    let (run, since, slot, starts) = key.bindings();
    let binds: [(&(dyn ToSql + Sync), Type); 4] = [
        (&run, Type::TEXT),
        (&since, Type::INT8),
        (&slot, Type::TEXT),
        (&starts, Type::TEXT),
    ];
    let rows = db.read(&SQL.period, &binds).await?;
    let read = |row: &Row| {
        Ok(CountPeriodCredits {
            credits: number(row, 0)?,
            uncertain: number(row, 1)?,
        })
    };
    rows.first().map(read).transpose()
}

impl<D: Reads> UsageAuthorityReads<Error> for Books<'_, D> {
    async fn usage_authority_row(
        &mut self,
        query: UsageAuthorityQuery<'_>,
    ) -> Result<Option<UsageAuthorityRow>, Error> {
        let [slot] = query.bindings();
        usage(self.0, slot).await
    }

    async fn usage_history_after(
        &mut self,
        query: UsageHistoryQuery<'_>,
    ) -> Result<Vec<UsageHistoryRow>, Error> {
        let [slot, after] = query.bindings();
        usage_after(self.0, slot, after).await
    }
}

impl<D: Reads> ImportCreditReads<Error> for Books<'_, D> {
    async fn import_usage_totals(
        &mut self,
        query: UsageTotalsQuery<'_>,
    ) -> Result<Option<UsageTotals>, Error> {
        totals(self.0, &query).await
    }

    async fn import_allocations(
        &mut self,
        query: PreparationAllocationsQuery<'_>,
    ) -> Result<Vec<AllocationRow>, Error> {
        allocations(self.0, &query).await
    }

    async fn import_period_credits(
        &mut self,
        key: CountPeriodCreditsKey<'_>,
    ) -> Result<Option<CountPeriodCredits>, Error> {
        period(self.0, &key).await
    }
}
