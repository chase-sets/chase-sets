//! Local reads and assembly for the zero-send Catalog count-capture baseline.

use std::future::Future;

use serde::{Deserialize, Serialize};
use serde_json::{
    json,
    value::{RawValue, to_raw_value},
};

use crate::{
    CountAccountSlot, CountCaptureJournalError, CountCaptureJournalTransaction, CountCapturePhase,
    CountCaptureRequestBinding, CountCaptureUnit,
    capture_journal::{begin_owned_capture_baseline, finalize_owned_capture_baseline},
    capture_schema,
    schema::{instant_millis, utc_millis_iso},
};

pub const CAPTURE_BASELINE_SCOPE_SQL: &str =
    "SELECT scope_record_id,product_domain,scope_kind,lifecycle_status,
to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS updated_at
FROM catalog_scope_records WHERE scope_record_id = $1 ORDER BY scope_record_id ASC LIMIT 2";

// There are exactly three expected mappings. A fourth row is an overflow
// witness, not a truncated valid roster.
pub const CAPTURE_BASELINE_MAPPINGS_SQL: &str =
    "SELECT mapping_id,scope_record_id,provider_key,unit_key,set_id,
to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS updated_at
FROM catalog_provider_scope_mappings
WHERE scope_record_id = $1 AND review_status IN ('accepted', 'auto-accepted')
ORDER BY scope_record_id ASC,provider_key ASC,unit_key ASC LIMIT 4";

pub const CAPTURE_BASELINE_EFFECTS_SQL: &str = "SELECT
(SELECT count(*) FROM catalog_scope_sync_batches) AS batches,
(SELECT count(*) FROM catalog_scope_sync_batches WHERE status IN ('queued','running')
  AND COALESCE((budget->'creditedProviderRequestLimits'->>'scrydex')::bigint, 0) > 0) AS reservations,
(SELECT count(*) FROM catalog_source_observation_integration_durable_jobs WHERE job_kind = 'integration') AS jobs,
(SELECT count(*) FROM catalog_source_observation_integration_durable_jobs WHERE job_kind = 'catalog-sync-scope') AS enqueues,
(SELECT count(*) FROM catalog_source_observation_integration_work_units) AS imports";

pub struct CaptureBaselineScope<'a>(&'a str);

impl CaptureBaselineScope<'_> {
    pub fn binding(&self) -> &str {
        self.0
    }
}

#[derive(Deserialize)]
pub struct CaptureBaselineScopeRow {
    pub scope_record_id: String,
    pub product_domain: String,
    pub scope_kind: String,
    pub lifecycle_status: String,
    pub updated_at: String,
}

#[derive(Deserialize)]
pub struct CaptureBaselineMappingRow {
    pub mapping_id: String,
    pub scope_record_id: String,
    pub provider_key: String,
    pub unit_key: String,
    pub set_id: Option<String>,
    /// Keep the exact accepted-mapping version, including sub-millisecond digits.
    pub updated_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureBaselineProfileRow {
    pub profile_key: String,
    pub profile_version: String,
    pub active: bool,
    pub lifecycle: String,
    /// The owning profile reader derives this; it is not a caller-supplied hint.
    pub unit_key: Option<String>,
}

#[derive(Deserialize, Serialize)]
pub struct CaptureBaselineEffectCounts {
    pub batches: u64,
    pub reservations: u64,
    pub jobs: u64,
    pub enqueues: u64,
    pub imports: u64,
}

/// Adapter for local Catalog storage and the host clock. There is no provider
/// client, write or dispatch capability in this port.
pub trait CaptureBaselineReads {
    type Error;

    fn read_scope(
        &self,
        scope: CaptureBaselineScope<'_>,
    ) -> impl Future<Output = Result<Vec<CaptureBaselineScopeRow>, Self::Error>>;
    fn read_accepted_mappings(
        &self,
        scope: CaptureBaselineScope<'_>,
    ) -> impl Future<Output = Result<Vec<CaptureBaselineMappingRow>, Self::Error>>;
    fn read_scrydex_profile_versions(
        &self,
    ) -> impl Future<Output = Result<Vec<CaptureBaselineProfileRow>, Self::Error>>;
    fn read_retained_count_authority(
        &self,
        slot: &CountAccountSlot,
    ) -> impl Future<Output = Result<Box<RawValue>, Self::Error>>;
    fn read_effect_counts(
        &self,
    ) -> impl Future<Output = Result<CaptureBaselineEffectCounts, Self::Error>>;
    fn now_unix_ms(&self) -> i64;
}

#[derive(Debug, PartialEq, Eq)]
pub enum CaptureBaselineReadError<E> {
    Refused,
    Storage(E),
}

/// The additional authority needed by a staging baseline: open an exact
/// transaction on the Catalog journal. No caller-supplied roster or provider.
pub trait CaptureBaselineRuntime: CaptureBaselineReads {
    type Journal<'a>: CountCaptureJournalTransaction<Self::Error>
    where
        Self: 'a;

    fn journal_transaction(&self) -> impl Future<Output = Result<Self::Journal<'_>, Self::Error>>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum CaptureBaselineRecovery<E> {
    Stopped,
    OpenFailed(E),
    StopFailed(CountCaptureJournalError<E>),
    /// A failed commit/rollback acknowledgement is not a replay permission.
    NeedsReconciliation,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ExecuteCaptureBaselineError<E> {
    InvalidConfiguration,
    Open(E),
    Begin(CountCaptureJournalError<E>),
    Read {
        cause: CaptureBaselineReadError<E>,
        recovery: CaptureBaselineRecovery<E>,
    },
    Finish {
        cause: CountCaptureJournalError<E>,
        recovery: CaptureBaselineRecovery<E>,
    },
}

/// Execute the zero-send baseline for a server-admitted run and a fresh
/// server-generated request. Source reads happen outside the journal lock.
/// Return success only after both evidence and finished request are durable.
pub async fn execute_count_capture_baseline<R: CaptureBaselineRuntime>(
    runtime: &R,
    slot: &CountAccountSlot,
    account_revision: &str,
    run_id: &str,
    owner_hash: &str,
    request_id: &str,
) -> Result<Box<RawValue>, ExecuteCaptureBaselineError<R::Error>> {
    use ExecuteCaptureBaselineError::{Begin, Finish, InvalidConfiguration, Open, Read};
    if !configured_staging_slot(slot, account_revision) {
        return Err(InvalidConfiguration);
    }
    let binding = CountCaptureRequestBinding {
        run_id,
        owner_hash,
        request_id,
        phase: CountCapturePhase::Baseline,
    };
    let tx = runtime.journal_transaction().await.map_err(Open)?;
    let scope = begin_owned_capture_baseline(tx, slot, &binding)
        .await
        .map_err(Begin)?;
    let baseline = match read_count_capture_baseline(runtime, slot, &scope, account_revision).await
    {
        Ok(baseline) => baseline,
        Err(cause) => {
            return Err(Read {
                cause,
                recovery: stop_exact_baseline(runtime, slot, &binding).await,
            });
        }
    };
    let tx = match runtime.journal_transaction().await {
        Ok(tx) => tx,
        Err(error) => {
            return Err(Finish {
                cause: CountCaptureJournalError::Failed(
                    crate::CountCaptureJournalFailure::Storage(error),
                ),
                recovery: stop_exact_baseline(runtime, slot, &binding).await,
            });
        }
    };
    if let Err(cause) = finalize_owned_capture_baseline(tx, slot, &binding, Some(&baseline)).await {
        let recovery = if matches!(cause, CountCaptureJournalError::Failed(_)) {
            stop_exact_baseline(runtime, slot, &binding).await
        } else {
            CaptureBaselineRecovery::NeedsReconciliation
        };
        return Err(Finish { cause, recovery });
    }
    Ok(baseline)
}

async fn stop_exact_baseline<R: CaptureBaselineRuntime>(
    runtime: &R,
    slot: &CountAccountSlot,
    binding: &CountCaptureRequestBinding<'_>,
) -> CaptureBaselineRecovery<R::Error> {
    let tx = match runtime.journal_transaction().await {
        Ok(tx) => tx,
        Err(error) => return CaptureBaselineRecovery::OpenFailed(error),
    };
    match finalize_owned_capture_baseline(tx, slot, binding, None).await {
        Ok(()) => CaptureBaselineRecovery::Stopped,
        Err(error) => CaptureBaselineRecovery::StopFailed(error),
    }
}

fn identifier(s: &str) -> bool {
    to_raw_value(s).is_ok_and(|raw| capture_schema::id(&raw))
}

pub(crate) fn configured_staging_slot(slot: &CountAccountSlot, account_revision: &str) -> bool {
    slot.permits_preparation
        && slot.binding()
            == CountAccountSlot::from_configuration("staging", account_revision).binding()
        && identifier(account_revision)
}

fn unique<T>(mut rows: impl Iterator<Item = T>) -> Option<T> {
    let row = rows.next()?;
    rows.next().is_none().then_some(row)
}

#[derive(Serialize)]
pub(crate) struct CaptureRoster {
    selection: serde_json::Value,
    units: [serde_json::Value; 3],
}

/// The same local roster is used at admission and before later quote commands.
/// Does not read the usage ledger or effects.
pub(crate) async fn read_capture_roster<R: CaptureBaselineReads>(
    reads: &R,
    slot: &CountAccountSlot,
    scope_record_id: &str,
    account_revision: &str,
) -> Result<CaptureRoster, CaptureBaselineReadError<R::Error>> {
    use CaptureBaselineReadError::{Refused, Storage};
    if !configured_staging_slot(slot, account_revision)
        || !identifier(scope_record_id)
        || scope_record_id.trim() != scope_record_id
    {
        return Err(Refused);
    }
    let records = reads
        .read_scope(CaptureBaselineScope(scope_record_id))
        .await
        .map_err(Storage)?;
    let [record] = records.as_slice() else {
        return Err(Refused);
    };
    if record.scope_record_id != scope_record_id || record.lifecycle_status != "active" {
        return Err(Refused);
    }
    let mappings = reads
        .read_accepted_mappings(CaptureBaselineScope(scope_record_id))
        .await
        .map_err(Storage)?;
    let profiles = reads
        .read_scrydex_profile_versions()
        .await
        .map_err(Storage)?;
    if record.product_domain != "one-piece" || record.scope_kind != "set" || mappings.len() != 3 {
        return Err(Refused);
    }
    let scope_version = instant_millis(&record.updated_at)
        .and_then(utc_millis_iso)
        .ok_or(Refused)?;
    let units = [CountCaptureUnit::Set, CountCaptureUnit::Cards, CountCaptureUnit::Sealed].map(|unit| {
        let encoded = to_raw_value(&unit).ok()?;
        let key = crate::schema::string(&encoded)?;
        let mapping = unique(mappings.iter().filter(|mapping| {
            mapping.scope_record_id == scope_record_id
                && mapping.provider_key == "scrydex"
                && mapping.unit_key == key
                && mapping.set_id.as_deref() == Some("OP01")
        }))?;
        let profile = unique(profiles.iter().filter(|profile| {
            profile.active && profile.lifecycle == "active" && profile.unit_key.as_deref() == Some(key.as_str())
        }))?;
        Some(json!({
            "unitKey": unit, "profileKey": profile.profile_key, "profileVersion": profile.profile_version,
            "mappingId": mapping.mapping_id, "mappingVersion": mapping.updated_at, "setCoordinate": "OP01",
        }))
    });
    let [Some(set), Some(cards), Some(sealed)] = units else {
        return Err(Refused);
    };
    Ok(CaptureRoster {
        selection: json!({
            "scopeRecordId": scope_record_id, "scopeRecordVersion": scope_version, "accountRevision": account_revision,
            "productDomain": "one-piece", "parentValue": "OP01", "languageCode": "en",
        }),
        units: [set, cards, sealed],
    })
}

/// Assemble the journal payload for the trusted scope of an admitted staging
/// run. The journal still owns request identity and the right to append.
pub async fn read_count_capture_baseline<R: CaptureBaselineReads>(
    reads: &R,
    slot: &CountAccountSlot,
    scope_record_id: &str,
    account_revision: &str,
) -> Result<Box<RawValue>, CaptureBaselineReadError<R::Error>> {
    use CaptureBaselineReadError::{Refused, Storage};
    let CaptureRoster { selection, units } =
        read_capture_roster(reads, slot, scope_record_id, account_revision).await?;
    let recorded_at = utc_millis_iso(reads.now_unix_ms()).ok_or(Refused)?;
    let authority = reads
        .read_retained_count_authority(slot)
        .await
        .map_err(Storage)?;
    let effects_at = utc_millis_iso(reads.now_unix_ms()).ok_or(Refused)?;
    let effects = reads.read_effect_counts().await.map_err(Storage)?;
    let result = to_raw_value(&json!({
        "recordedAt": recorded_at,
        "selection": selection,
        "units": units,
        "countAuthority": authority,
        "effects": {"at": effects_at, "batches": effects.batches, "reservations": effects.reservations,
            "jobs": effects.jobs, "enqueues": effects.enqueues, "imports": effects.imports},
    })).map_err(|_| Refused)?;
    capture_schema::baseline(&result)
        .then_some(result)
        .ok_or(Refused)
}
