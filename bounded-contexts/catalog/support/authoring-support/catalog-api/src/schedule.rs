//! When each provider is asked what it offers, and whether an operator has stopped that.
//! `provider-scope-discovery/api/route.ts` and `refresh-schedule-store.ts`.

use crate::{Stop, keys::Open, sent};
use chase_sets_api_mounts::{
    Answer, Body, Caller,
    rows::unread,
};
use chase_sets_catalog_provider_scope_refresh_runner::cadence::{RECONCILE, cadences};
use chase_sets_event_store::{Param, Pool, StoreError, Type};
use chase_sets_projection_runner::{js, postgres::row::node_row};
use http::StatusCode;
use serde_json::{Value, json};

pub const ALL: &str = "/api/catalog/provider-scope-discovery/refresh-schedule";
pub const PAUSE: &str =
    "/api/catalog/provider-scope-discovery/refresh-schedule/{providerKey}/pause";
pub const RESUME: &str =
    "/api/catalog/provider-scope-discovery/refresh-schedule/{providerKey}/resume";

pub const NOT_FOUND: &str = "No refresh schedule exists for that provider.";

/// `toScheduleRecord`
const TOLD: &str = r#"provider_key AS "providerKey", schedule_enabled AS "scheduleEnabled", manual_only AS "manualOnly", credit_aware AS "creditAware", to_jsonb(interval_ms) AS "intervalMs", paused, paused_by AS "pausedBy", paused_reason AS "pausedReason", paused_at AS "pausedAt", next_run_at AS "nextRunAt", last_run_started_at AS "lastRunStartedAt", last_run_completed_at AS "lastRunCompletedAt", last_run_status AS "lastRunStatus", last_run_observation_count AS "lastRunObservationCount", last_run_error AS "lastRunError", last_run_triggered_by AS "lastRunTriggeredBy""#;

/// `setProviderRefreshPaused`
const SET: &str = "UPDATE catalog_provider_refresh_schedule SET paused = $2, paused_by = CASE WHEN $2 THEN $3 ELSE NULL END, paused_reason = CASE WHEN $2 THEN $4 ELSE NULL END, paused_at = CASE WHEN $2 THEN now() ELSE NULL END, updated_at = now() WHERE provider_key = $1 RETURNING";

/// Every provider the Catalog knows has a row, which says what the code says of it now.
async fn reconciled(db: &Pool) -> Result<Open, StoreError> {
    let Open(mut db) = Open::begin(db).await?;
    let (providers, scheduled, credits, intervals) = cadences();
    let known: [Param<'_>; 4] = [
        (&providers, Type::TEXT_ARRAY),
        (&scheduled, Type::BOOL_ARRAY),
        (&credits, Type::BOOL_ARRAY),
        (&intervals, Type::INT8_ARRAY),
    ];
    db.execute(RECONCILE, &known).await?;
    Ok(Open(db))
}

/// `listRefreshSchedules`
pub async fn list(db: &Pool) -> Result<Value, Stop> {
    let Open(mut db) = reconciled(db).await?;
    let sql =
        format!("SELECT {TOLD} FROM catalog_provider_refresh_schedule ORDER BY provider_key ASC");
    let stored = db.query(&sql, &[]).await?;
    let items = stored.iter().map(node_row).collect::<Result<Vec<_>, _>>();
    let items = items.map_err(|_| unread())?;
    db.commit().await?;
    Ok(json!({ "items": items, "total": items.len(), "count": items.len() }))
}

/// Why an operator stops asking a provider, which a body need not say.
async fn reason(body: Body) -> Result<Option<String>, Stop> {
    let sent = sent::any(body).await?.unwrap_or_default();
    let reason = sent.get("reason").and_then(Value::as_str).map(js::trim);
    let reason = reason.filter(|reason| !reason.is_empty());
    Ok(reason.map(str::to_owned))
}

/// `setRefreshPaused`. Resuming reads no body.
pub async fn set(
    db: &Pool,
    provider: &str,
    caller: &Caller,
    paused: Option<Body>,
) -> Result<Answer, Stop> {
    let is_paused = paused.is_some();
    let reason = match paused {
        Some(body) => reason(body).await?,
        None => None,
    };
    let provider = js::trim(provider).to_lowercase();
    sent::without_nul(&json!(provider))?;
    let actor = format!("user:{}", caller.user_id);
    let Open(mut db) = reconciled(db).await?;
    let asked: [Param<'_>; 4] = [
        (&provider, Type::TEXT),
        (&is_paused, Type::BOOL),
        (&actor, Type::TEXT),
        (&reason, Type::TEXT),
    ];
    let stored = db.query(&format!("{SET} {TOLD}"), &asked).await?;
    let told = stored.first().map(node_row).transpose();
    let told = told.map_err(|_| unread())?;
    db.commit().await?;
    Ok(told.map_or_else(
        || {
            let code = "provider_refresh_schedule_not_found";
            Answer::error(StatusCode::NOT_FOUND, code, NOT_FOUND)
        },
        |row| Answer::ok(Value::Object(row)),
    ))
}
