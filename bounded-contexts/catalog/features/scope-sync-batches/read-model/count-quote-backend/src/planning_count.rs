//! No-send planning for a Catalog-owned Scrydex One Piece card set/expansion.

use serde_json::{Value, json};

use crate::{
    CountAccountSlot, CurrentCountError, CurrentCountReads, PreparationReads,
    ReadRetainedQuoteError, RetainedQuoteReads, ScrydexCountKind, ScrydexCountRequest,
    current_count::{count_deadline, evidence_time, trim},
    preparation::read_planning_headroom,
    read_current_count,
};

const UNIT: &str = "scrydex:one-piece:single-card:source-observation-import";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OnePieceCardScopeKind {
    Set,
    Expansion,
}

/// Construct from the current owned active profile and accepted mapping, after
/// Catalog has resolved the requested scope. Not a browser request or a grant.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct OnePieceCardPlanningTarget<'a> {
    pub scope_record_id: &'a str,
    pub scope_kind: OnePieceCardScopeKind,
    pub profile_key: &'a str,
    pub profile_version: &'a str,
    pub mapping_id: &'a str,
    pub mapping_version: &'a str,
    pub provider_set: &'a str,
    pub language_code: &'a str,
}

/// Estimate only. It authorizes neither a reservation nor a provider request.
#[derive(Debug, PartialEq)]
pub struct RetainedOnePieceCardPlan<'a> {
    pub target: OnePieceCardPlanningTarget<'a>,
    pub count_source: Value,
    pub estimated_request_count: u64,
    pub observed_at_ms: i64,
    /// Exclusive upper bound across both the usage ledger and count proof.
    pub expires_at_ms: i64,
}

#[derive(Debug, PartialEq, Eq)]
pub enum RetainedPlanningError<E> {
    InvalidTarget,
    Usage(ReadRetainedQuoteError<E>),
    Count(CurrentCountError<E>),
}

/// Use the Catalog-owned read session for both ledger and count evidence.
/// Environment and revision must come from trusted configuration. Bind the
/// read capability to one snapshot before using the result for preparation.
pub async fn read_retained_one_piece_card_plan<'a, R>(
    reads: &mut R,
    environment: &str,
    account_revision: &str,
    target: OnePieceCardPlanningTarget<'a>,
    now_ms: impl Fn() -> i64,
) -> Result<
    Option<RetainedOnePieceCardPlan<'a>>,
    RetainedPlanningError<<R as CurrentCountReads>::Error>,
>
where
    R: CurrentCountReads
        + PreparationReads
        + RetainedQuoteReads<Error = <R as CurrentCountReads>::Error>,
{
    let query = count_query(environment, account_revision, target)
        .ok_or(RetainedPlanningError::InvalidTarget)?;
    let slot = CountAccountSlot::from_configuration(environment, account_revision);
    let Some(usage) = read_planning_headroom(reads, &slot, &now_ms)
        .await
        .map_err(RetainedPlanningError::Usage)?
    else {
        return Ok(None);
    };
    let count = read_current_count(reads, &slot, &query, &now_ms)
        .await
        .map_err(RetainedPlanningError::Count)?;
    let at = now_ms();
    Ok((|| {
        let count_source = count?;
        if count_source["query"] != query {
            return None;
        }
        let count_observed = evidence_time(&count_source, "observedAt")?;
        let count_expires =
            count_deadline(count_observed, evidence_time(&count_source, "expiresAt")?)?;
        let observed_at_ms = usage.observed_at_ms.max(count_observed);
        let expires_at_ms = usage.expires_at_ms.min(count_expires);
        let total = count_source["totalCount"].as_u64()?;
        let size = count_source["pageSize"].as_u64().filter(|size| *size > 0)?;
        let estimated_request_count = total.div_ceil(size).max(1);
        (observed_at_ms <= at && at < expires_at_ms && estimated_request_count <= usage.available)
            .then_some(RetainedOnePieceCardPlan {
                target,
                count_source,
                estimated_request_count,
                observed_at_ms,
                expires_at_ms,
            })
    })())
}

fn count_query(
    environment: &str,
    account_revision: &str,
    target: OnePieceCardPlanningTarget<'_>,
) -> Option<Value> {
    let parent = target.provider_set;
    if [
        environment,
        account_revision,
        target.scope_record_id,
        target.profile_key,
        target.profile_version,
        target.mapping_id,
        target.mapping_version,
        parent,
        target.language_code,
    ]
    .iter()
    .any(|text| text.is_empty() || trim(text) != *text)
        || matches!(parent, "." | "..")
    {
        return None;
    }
    let request = ScrydexCountRequest::page_one(ScrydexCountKind::OnePieceCards, parent)?;
    Some(json!({
        "environment": environment, "accountRevision": account_revision, "providerKey": "scrydex",
        "productDomain": "one-piece", "profileKey": target.profile_key, "profileVersion": target.profile_version,
        "unitKey": UNIT, "kind": "cards", "languageCode": target.language_code, "parentValue": parent,
        "requestFingerprint": request.fingerprint().ok()?,
    }))
}
