//! Whether an account's payouts are held for review, and what an operator decides about it:
//! `payout-review-hold-runtime.ts`. `native-payout-review-hold` has the rules of a decision.

use crate::{Stop, memberships, one, operator::Operator};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::{Session, Type};
use chase_sets_policy_documents::Stop as Refusal;
pub use chase_sets_settlement_payout_review_hold::Decision;
use chase_sets_settlement_payout_review_hold::{Decider, Source, Told, stream};
use http::StatusCode;
use serde_json::{Value, json};

pub const OWN_ACCOUNT: &str =
    "You cannot place or release a payout review hold on an account you belong to.";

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
    let stream =
        stream(account).ok_or_else(|| Failed("a payout review hold needs an account".into()))?;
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

impl Operator {
    /// `POST` and `DELETE /accounts/:accountId/payout-review-hold`
    pub async fn hold(
        &self,
        account: &str,
        decision: Decision,
        body: &Value,
    ) -> Result<Answer, Stop> {
        if body.is_null() {
            let refused = Refusal::refused("Cannot read properties of null (reading 'reason')");
            return Ok(refused.answer()?);
        }
        let decider = Decider {
            settlement: &self.db,
            identity: &self.identity,
            user: &self.user,
            account: &self.account,
            maker: &self.maker,
        };
        let told = decider.decide(account, decision, Source::Operator, body);
        Ok(match told.await {
            Ok(told) => answered(told),
            Err(refused) => refused.answer()?,
        })
    }
}

fn answered(told: Told) -> Answer {
    let (status, outcome, version) = match told {
        Told::Placed(version) => (StatusCode::CREATED, "placed", version),
        Told::Released(version) => (StatusCode::OK, "released", version),
        Told::Unchanged(version) => (StatusCode::OK, "noop", version),
        Told::OwnAccount => {
            return Answer::error(
                StatusCode::FORBIDDEN,
                "authorization_forbidden",
                OWN_ACCOUNT,
            );
        }
        Told::AccountsUnread => {
            return Answer::error(
                StatusCode::SERVICE_UNAVAILABLE,
                memberships::UNREAD_CODE,
                memberships::UNREAD,
            );
        }
    };
    let told = json!({ "outcome": outcome, "version": version });
    Answer::new(status, told)
}
