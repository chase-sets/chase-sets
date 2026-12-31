//! Whether an account's payouts are held for review, and what an operator decides about it:
//! `payout-review-hold-runtime.ts` and `payout-review-hold.ts`.

use crate::{NAME, Stop, memberships, one, operator::Operator};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::{NewEvent, Session, Type};
use chase_sets_policy_documents::{self as documents, Stop as Refusal};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

const PLACED: &str = "settlement.payout-review-hold.placed";
const RELEASED: &str = "settlement.payout-review-hold.released";
/// How often a decision is made anew because somebody else decided first.
const ATTEMPTS: usize = 4;
const LONGEST_REASON: usize = 500;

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

/// `payoutReviewHoldStreamId`. None where no account is named.
fn stream(account: &str) -> Option<String> {
    let account = js::trim(account);
    (!account.is_empty()).then(|| format!("settlement.payout-review-hold-{account}"))
}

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

/// What an operator wants of a hold.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Decision {
    Place,
    Release,
}

/// The last fact of a hold's stream, as far as a decision looks at it.
#[derive(Debug)]
struct Last<'a> {
    kind: &'a str,
    account: Option<&'a Value>,
}

impl Decision {
    /// `decidePayoutReviewHold` of an operator: what is stored, or nothing where it is so already. The first
    /// release of an account nobody has held is stored too, so that nothing older than it can hold the account.
    fn of(
        self,
        last: Option<&Last<'_>>,
        account: &str,
        body: &Value,
    ) -> Result<Option<(&'static str, Value)>, Refusal> {
        let is_of_another = last.is_some_and(|last| match last.account {
            Some(Value::Null) => false,
            of => of.and_then(Value::as_str) != Some(account),
        });
        if is_of_another {
            return Err(Refusal::refused(
                "Payout review hold stream account does not match command.",
            ));
        }
        let payload = fact(account, body)?;
        let is_active = last.is_some_and(|last| last.kind == PLACED);
        Ok(match self {
            Self::Place if !is_active => Some((PLACED, payload)),
            Self::Release if is_active || last.is_none() => Some((RELEASED, payload)),
            _ => None,
        })
    }
}

/// `normalizePayoutReviewHoldPayload` of an operator's words.
fn fact(account: &str, body: &Value) -> Result<Value, Refusal> {
    let text = |name: &str| body.get(name).and_then(Value::as_str).map(js::trim);
    let reason = text("reason").unwrap_or_default();
    if reason.is_empty() || js::length(reason) > LONGEST_REASON {
        return Err(Refusal::refused(
            "Payout review hold reason must be 1\u{2013}500 characters.",
        ));
    }
    let reference = match body.get("sourceReference") {
        None | Some(Value::Null) => None,
        Some(_) => match text("sourceReference") {
            Some(reference) if !reference.is_empty() => Some(reference),
            _ => {
                return Err(Refusal::refused(
                    "Payout review hold sourceReference is invalid.",
                ));
            }
        },
    };
    Ok(json!({
        "factSchemaVersion": 1,
        "accountId": js::trim(account),
        "reason": reason,
        "source": "operator",
        "sourceReference": reference,
    }))
}

/// `refusal` of the routes, for an operator who may not decide about the account.
fn own() -> Answer {
    Answer::error(
        StatusCode::FORBIDDEN,
        "authorization_forbidden",
        OWN_ACCOUNT,
    )
}

fn unread() -> Answer {
    Answer::error(
        StatusCode::SERVICE_UNAVAILABLE,
        memberships::UNREAD_CODE,
        memberships::UNREAD,
    )
}

impl Operator {
    /// `requireOtherAccount`: what is said to a person who belongs to the account, whichever one they are signed
    /// in to, and while that cannot be told.
    async fn may_not_decide(&self, account: &str) -> Option<Answer> {
        if account == self.account {
            return Some(own());
        }
        let Some(accounts) = self.accounts().await else {
            return Some(unread());
        };
        let is_own = accounts.iter().any(|own| own == account);
        is_own.then(own)
    }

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
        // The stream is named after the trimmed id, so that is the account to look at and to decide about.
        let account = js::trim(account);
        if let Some(refused) = self.may_not_decide(account).await {
            return Ok(refused);
        }
        let mut attempt = 1;
        let told = loop {
            match self.decided(account, decision, body).await {
                Err(Refusal::Overtaken) if attempt < ATTEMPTS => attempt += 1,
                told => break told,
            }
        };
        Ok(told.or_else(Refusal::answer)?)
    }

    async fn decided(
        &self,
        account: &str,
        decision: Decision,
        body: &Value,
    ) -> Result<Answer, Refusal> {
        let stream = stream(account)
            .ok_or_else(|| Refusal::refused("Payout review hold stream requires an account id."))?;
        let history = documents::history(&self.db, &stream).await?;
        let last = history.last().map(|event| Last {
            kind: &event.kind,
            account: event.payload.get("accountId"),
        });
        let version = history.len();
        let Some((kind, payload)) = decision.of(last.as_ref(), account, body)? else {
            let told = json!({ "outcome": "noop", "version": version });
            return Ok(Answer::ok(told));
        };
        let event = NewEvent {
            kind,
            payload,
            metadata: Value::Null,
        };
        let events = [(stream.as_str(), version, event)];
        self.maker.append(&self.db, NAME, &events).await?;
        let (status, outcome) = match decision {
            Decision::Place => (StatusCode::CREATED, "placed"),
            Decision::Release => (StatusCode::OK, "released"),
        };
        let told = json!({ "outcome": outcome, "version": version + 1 });
        Ok(Answer::new(status, told))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told(refused: Result<impl std::fmt::Debug, Refusal>) -> String {
        match refused {
            Err(Refusal::Refused(message)) => message,
            other => panic!("it is {other:?}"),
        }
    }

    #[test]
    fn a_hold_is_changed_once() {
        let body = json!({ "reason": " Look. " });
        let own = json!("acc_1");
        let last = |kind| Last {
            kind,
            account: Some(&own),
        };
        for (decision, last, kind) in [
            (Decision::Place, None, Some(PLACED)),
            (Decision::Place, Some(last(RELEASED)), Some(PLACED)),
            (Decision::Place, Some(last(PLACED)), None),
            (Decision::Release, None, Some(RELEASED)),
            (Decision::Release, Some(last(PLACED)), Some(RELEASED)),
            (Decision::Release, Some(last(RELEASED)), None),
        ] {
            let stored = decision.of(last.as_ref(), "acc_1", &body).unwrap();
            assert_eq!(stored.map(|(kind, _)| kind), kind, "{decision:?} {last:?}");
        }
    }

    #[test]
    fn a_stream_of_another_account_is_not_decided_about() {
        let mismatch = "Payout review hold stream account does not match command.";
        let nobody = Value::Null;
        let own = json!("acc_1");
        let of = |account| {
            let last = Last {
                kind: RELEASED,
                account,
            };
            // It is found before anything is said of the words.
            Decision::Place.of(Some(&last), " acc_1", &json!({}))
        };
        assert_eq!(told(of(Some(&own))), mismatch);
        assert_eq!(told(of(None)), mismatch);
        assert_ne!(told(of(Some(&nobody))), mismatch);
    }

    #[test]
    fn a_fact_says_why_in_words_without_the_spaces_around_them() {
        let longest = "\u{1f409}".repeat(250);
        for (body, reason, reference) in [
            (json!({ "reason": "\u{a0}Look.\n" }), "Look.", Value::Null),
            (
                json!({ "reason": "Look.", "sourceReference": null }),
                "Look.",
                Value::Null,
            ),
            (
                json!({ "reason": longest, "sourceReference": " case 1 ", "source": "risk-alert" }),
                longest.as_str(),
                json!("case 1"),
            ),
        ] {
            let stored = json!({
                "factSchemaVersion": 1,
                "accountId": "acc_1",
                "reason": reason,
                "source": "operator",
                "sourceReference": reference,
            });
            assert_eq!(fact(" acc_1 ", &body), Ok(stored));
        }
        for body in [
            json!({}),
            json!([]),
            json!("Look."),
            json!({ "reason": 5 }),
            json!({ "reason": " \t" }),
            json!({ "reason": format!("{longest}."), "sourceReference": "" }),
        ] {
            let said = told(fact("acc_1", &body));
            assert_eq!(
                said,
                "Payout review hold reason must be 1\u{2013}500 characters."
            );
        }
        for reference in [json!(""), json!(" "), json!(5), json!(["x"]), json!(false)] {
            let said = told(fact(
                "acc_1",
                &json!({ "reason": "Look.", "sourceReference": reference }),
            ));
            assert_eq!(said, "Payout review hold sourceReference is invalid.");
        }
    }
}
