//! The zero-send baseline command for the host's admitted Catalog session.
//! The host still authenticates the actor and derives owner, clock, and IDs.

use std::future::Future;

use serde_json::{
    Value, from_str, json,
    value::{RawValue, to_raw_value},
};

use crate::{
    CaptureBaselineRuntime, CountAccountSlot, CountCaptureAdmission,
    CountCaptureAdmissionTransaction, CountCaptureJournalError, CountCaptureRunKey,
    ExecuteCaptureBaselineError, admit_count_capture,
    capture_journal::capture_baseline_readback,
    capture_schema, execute_count_capture_baseline,
    schema::{utc_millis_iso, valid_uuid},
};

pub trait CaptureBaselineCommandRuntime: CaptureBaselineRuntime {
    type Admission<'a>: CountCaptureAdmissionTransaction<Self::Error>
    where
        Self: 'a;

    fn admission_transaction(
        &self,
    ) -> impl Future<Output = Result<Self::Admission<'_>, Self::Error>>;

    /// Read the exact run after the finishing transaction acknowledged commit.
    fn read_committed_baseline_run(
        &self,
        key: CountCaptureRunKey<'_>,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, Self::Error>>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum CaptureBaselineCommandError<E> {
    InvalidConfiguration,
    OpenAdmission(E),
    Admission(CountCaptureJournalError<E>),
    Baseline(ExecuteCaptureBaselineError<E>),
    /// The baseline already committed. Read failure is not replay permission.
    ReadBack(E),
    UnusableReadBack,
}

/// Admit the run, journal its provider-free baseline, and return the incumbent
/// response. Supply only server-issued IDs and the owner derived by the host
/// from the checked staging Admin session. Do not expose this as a raw input.
pub async fn run_count_capture_baseline<R: CaptureBaselineCommandRuntime>(
    runtime: &R,
    slot: &CountAccountSlot,
    account_revision: &str,
    admission: &CountCaptureAdmission<'_>,
    request_id: &str,
) -> Result<Box<RawValue>, CaptureBaselineCommandError<R::Error>> {
    use CaptureBaselineCommandError::*;

    let checked_at =
        utc_millis_iso(admission.authority_checked_at_ms).ok_or(InvalidConfiguration)?;
    if !crate::capture_baseline::configured_staging_slot(slot, account_revision)
        || !valid_uuid(request_id)
    {
        return Err(InvalidConfiguration);
    }
    let tx = runtime
        .admission_transaction()
        .await
        .map_err(OpenAdmission)?;
    let admitted = admit_count_capture(tx, slot, admission)
        .await
        .map_err(Admission)?;
    let baseline = execute_count_capture_baseline(
        runtime,
        slot,
        account_revision,
        admission.run_id,
        admission.owner_hash,
        request_id,
    )
    .await
    .map_err(Baseline)?;

    let retained = runtime
        .read_committed_baseline_run(CountCaptureRunKey(admission.run_id))
        .await
        .map_err(ReadBack)?
        .ok_or(UnusableReadBack)?;
    let (observed, sends) =
        capture_baseline_readback(&retained, admission.run_id, admission.owner_hash)
            .ok_or(UnusableReadBack)?;
    let decode = |value: &RawValue| from_str::<Value>(value.get()).map_err(|_| UnusableReadBack);
    if decode(observed)? != decode(&baseline)? {
        return Err(UnusableReadBack);
    }
    let admitted = capture_schema::envelope(&admitted).ok_or(UnusableReadBack)?;
    to_raw_value(&json!({
        "authority": admission.authority,
        "admittedAt": admitted["admittedAt"],
        "expiresAt": admitted["expiresAt"],
        "host": admitted["host"],
        "access": {
            "originHost": "admin.staging.chasesets.com",
            "role": "platform-admin",
            "permissions": ["catalog.view", "catalog.manage"],
            "ownerMatch": true,
            "checkedAt": checked_at,
        },
        "baseline": baseline,
        "providerSends": sends,
    }))
    .map_err(|_| UnusableReadBack)
}
