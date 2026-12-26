//! Whether an account's payouts are held for review: `payout-review-hold-runtime.ts`.

use crate::{Stop, one};
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{Session, Type};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// What the last fact of the hold's own stream left. No projection is read.
const HOLD: &str = concat!(
    "SELECT json_build_object('accountId', payload->'accountId', \
        'active', event_type = 'settlement.payout-review-hold.placed', \
        'streamExists', TRUE, \
        'hasNonMigrationEvent', EXISTS (SELECT 1 FROM event_store_events AS fact WHERE fact.stream_id = $1 AND fact.payload->>'source' IS DISTINCT FROM 'badge-migration'), \
        'reason', CASE jsonb_typeof(payload->'reason') WHEN 'string' THEN payload->'reason' END, \
        'source', CASE WHEN payload->>'source' IN ('operator', 'risk-alert', 'badge-migration') THEN payload->'source' END, \
        'sourceReference', CASE jsonb_typeof(payload->'sourceReference') WHEN 'string' THEN payload->'sourceReference' END, \
        'actorUserId', performed_by_user_id, \
        'occurredAt', ",
    iso!("occurred_at"),
    ", 'version', stream_version) \
    FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version DESC LIMIT 1"
);

/// `GET /accounts/:accountId/payout-review-hold`: an account nobody has decided about has none.
pub async fn read(db: &mut Session, account: &str) -> Result<Value, Stop> {
    let account = js::trim(account);
    if account.is_empty() {
        return Err(Failed("a payout review hold needs an account".into()).into());
    }
    let stream = format!("settlement.payout-review-hold-{account}");
    let hold = one(db, HOLD, &[(&stream, Type::TEXT)]).await?;
    Ok(hold.unwrap_or_else(|| {
        json!({
            "accountId": null,
            "active": false,
            "streamExists": false,
            "hasNonMigrationEvent": false,
            "reason": null,
            "source": null,
            "sourceReference": null,
            "actorUserId": null,
            "occurredAt": null,
            "version": 0,
        })
    }))
}
