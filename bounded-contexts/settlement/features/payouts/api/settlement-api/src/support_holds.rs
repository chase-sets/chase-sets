//! What holds the sales of an account, and an operator's release of one such hold:
//! `support-hold-operator-release-route.ts`, the runtime and the domain behind it, and `support-holds.ts`.
//! A release moves no money. It ends the version of the hold the operator saw, and no later one.

use crate::{NAME, Stop, conflict, memberships, objects, one, operator::Operator};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::{DbError, NewEvent, Session, Type, now};
use chase_sets_policy_documents::{self as documents, Stop as Refusal};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

const RELEASED: &str = "settlement.support-hold-operator-release.recorded";
/// `MAX_COMMIT_ATTEMPTS`
const ATTEMPTS: usize = 4;
/// `SUPPORT_HOLD_RELEASE_REASON_MAX_LENGTH`
pub const LONGEST_REASON: usize = 500;
/// `Number.MAX_SAFE_INTEGER`
pub const LARGEST: f64 = 9_007_199_254_740_991.0;

macro_rules! hold {
    ($($more:expr),* $(,)?) => {
        concat!(
            "json_build_object('support_request_id', hold.support_request_id, 'hold_version', hold.last_stream_version, \
                'order_id', hold.order_id, 'buyer_account_id', hold.buyer_account_id, 'seller_account_id', hold.seller_account_id, \
                'flow_type', hold.flow_type, 'status', hold.status, 'resolution_type', hold.resolution_type, 'active', hold.active, \
                'opened_at', ",
            iso!("hold.opened_at"),
            ", 'updated_at', ",
            iso!("hold.updated_at"),
            $($more,)*
            ")"
        )
    };
}

/// `listAccountSupportHolds`: the longest first, and beside each how many there are in all.
const HOLDING: &str = concat!(
    "SELECT ",
    hold!(", 'total', count(*) OVER ()"),
    " FROM settlement_support_holds AS hold \
    WHERE hold.seller_account_id = $1 AND hold.active = TRUE \
        AND NOT EXISTS (SELECT 1 FROM settlement_support_hold_releases AS release WHERE release.support_request_id = hold.support_request_id) \
        AND NOT EXISTS (SELECT 1 FROM settlement_support_hold_operator_releases AS release \
            WHERE release.support_request_id = hold.support_request_id AND release.hold_stream_version = hold.last_stream_version) \
    ORDER BY hold.opened_at ASC, hold.support_request_id ASC LIMIT 100"
);

/// `getSupportHold`: one by its id, and whether its own dispute or refund has already ended it.
const HOLD: &str = concat!(
    "SELECT ",
    hold!(
        ", 'released_automatically', EXISTS (SELECT 1 FROM settlement_support_hold_releases AS release \
            WHERE release.support_request_id = hold.support_request_id)"
    ),
    " FROM settlement_support_holds AS hold WHERE hold.support_request_id = $1"
);

pub const TOO_LONG: &str = "A release reason must be at most 500 characters.";
pub const UNREAD: &str = "We could not check which accounts you belong to, so the hold stays. Try again in a few minutes.";

/// Why nothing is released.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kept {
    NotFound,
    OwnSale,
    Unread,
    Stale,
    NotHeld,
    InProgress,
}

impl Kept {
    /// The word `ReleaseSupportHoldResult` has for it.
    pub fn word(self) -> &'static str {
        match self {
            Self::NotFound => "not-found",
            Self::OwnSale => "own-sale",
            Self::Unread => "accounts-unread",
            Self::Stale => "stale",
            Self::NotHeld => "not-held",
            Self::InProgress => "in-progress",
        }
    }

    pub fn answer(self) -> Answer {
        let (status, code, message) = match self {
            Self::NotFound => (
                StatusCode::NOT_FOUND,
                "not_found",
                "This account has no such hold.",
            ),
            Self::OwnSale => (
                StatusCode::FORBIDDEN,
                "authorization_forbidden",
                "You cannot release a hold on a sale that one of your accounts is part of.",
            ),
            Self::Unread => (
                StatusCode::SERVICE_UNAVAILABLE,
                memberships::UNREAD_CODE,
                UNREAD,
            ),
            Self::Stale => (
                StatusCode::CONFLICT,
                "hold_changed",
                "This hold changed since you saw it. Read it again.",
            ),
            Self::NotHeld => (
                StatusCode::CONFLICT,
                "hold_ended",
                "This hold no longer holds the sale.",
            ),
            Self::InProgress => (
                StatusCode::CONFLICT,
                "hold_in_progress",
                "This hold follows a dispute, review or support request that has not finished, so it cannot be released.",
            ),
        };
        Answer::error(status, code, message)
    }
}

/// `operatorReleaseRefusal`: an operator ends only what nothing else will end.
fn refusal(hold: &Value) -> Option<Kept> {
    if hold["active"] != true {
        return Some(Kept::NotHeld);
    }
    let ends_with = match hold["flow_type"].as_str() {
        Some("stripe-early-fraud-warning") => return None,
        Some("stripe-chargeback") => "lost",
        Some("stripe-radar-review") => return Some(Kept::InProgress),
        _ => "closed",
    };
    (hold["status"] != ends_with).then_some(Kept::InProgress)
}

/// Whether an account is part of the sale.
fn is_party(hold: &Value, account: &str) -> bool {
    hold["seller_account_id"] == account || hold["buyer_account_id"] == account
}

/// What the runtime refuses before it asks its store. `operators` are the accounts of whoever asks, if they are known.
fn kept(hold: &Value, operators: Option<&[String]>, seen: f64) -> Option<Kept> {
    let Some(operators) = operators else {
        return Some(Kept::Unread);
    };
    if operators.iter().any(|account| is_party(hold, account)) {
        return Some(Kept::OwnSale);
    }
    if hold["hold_version"].as_f64() != Some(seen) {
        return Some(Kept::Stale);
    }
    let is_ended = hold["released_automatically"] == true;
    refusal(hold).or(is_ended.then_some(Kept::NotHeld))
}

/// `GET /accounts/:accountId/support-holds`
pub async fn all(db: &mut Session, account: &str) -> Result<Value, DbError> {
    let rows = db.query(HOLDING, &[(&account, Type::TEXT)]).await?;
    let mut total = json!(0);
    let items = objects(&rows)?.into_iter().map(|mut hold| {
        if let Some(fields) = hold.as_object_mut() {
            total = fields.shift_remove("total").unwrap_or_default();
        }
        hold["releasable"] = refusal(&hold).is_none().into();
        hold
    });
    let items: Vec<Value> = items.collect();
    Ok(json!({ "total": total, "items": items }))
}

fn invalid(message: &str) -> Stop {
    let status = StatusCode::BAD_REQUEST;
    Stop::Refused(Answer::error(status, "validation_failed", message))
}

/// The version of the hold the operator saw, and why they release it.
fn read(body: &Value) -> Result<(f64, &str), Stop> {
    let version = body.get("holdVersion").and_then(Value::as_f64);
    let version = version
        .filter(|version| version.fract() == 0.0 && version.abs() <= LARGEST)
        .ok_or_else(|| invalid("The version of the hold you saw is required."))?;
    let stated = body.get("reason").and_then(Value::as_str);
    let reason = js::trim(stated.unwrap_or_default());
    if reason.is_empty() {
        return Err(invalid("A reason is required to release a hold."));
    }
    if js::length(reason) > LONGEST_REASON {
        return Err(invalid(TOO_LONG));
    }
    Ok((version, reason))
}

/// A store that cannot take what was decided. The reason is of the caller, and not in this.
fn unstored(refused: Refusal) -> Failed {
    match refused {
        Refusal::Refused(why) => Failed(why),
        Refusal::Overtaken => Failed("another release of a hold was first".into()),
        Refusal::Failed(failed) => failed,
    }
}

impl Operator {
    /// `POST /accounts/:accountId/support-holds/:supportRequestId/release`
    pub async fn release_support_hold(
        &self,
        account: &str,
        request: &str,
        body: &Value,
    ) -> Result<Answer, Stop> {
        let (seen, reason) = read(body)?;
        let done = self.release(account, request, seen, reason).await?;
        Ok(done.map_or_else(Kept::answer, Answer::ok))
    }

    /// What was released, or why nothing was. `reason` is trimmed and no longer than it may be.
    pub async fn release(
        &self,
        account: &str,
        request: &str,
        seen: f64,
        reason: &str,
    ) -> Result<Result<Value, Kept>, Stop> {
        let hold = {
            let mut session = self.db.session().await?;
            one(&mut session, HOLD, &[(&request, Type::TEXT)]).await?
        };
        let Some(hold) = hold.filter(|hold| hold["seller_account_id"] == account) else {
            return Ok(Err(Kept::NotFound));
        };
        if is_party(&hold, &self.account) {
            return Ok(Err(Kept::OwnSale));
        }
        let operators = self.accounts().await;
        if let Some(kept) = kept(&hold, operators.as_deref(), seen) {
            return Ok(Err(kept));
        }
        let mut attempt = 1;
        let outcome = loop {
            match self.released(&hold, reason).await {
                Ok(true) => break "released",
                Ok(false) => break "already-released",
                Err(Refusal::Overtaken) if attempt < ATTEMPTS => attempt += 1,
                Err(Refusal::Overtaken) => {
                    return Err(conflict(
                        "Expected stream version does not match current version.",
                    ));
                }
                Err(refused) => return Err(unstored(refused).into()),
            }
        };
        Ok(Ok(json!({
            "outcome": outcome,
            "support_request_id": hold["support_request_id"],
            "hold_version": hold["hold_version"],
        })))
    }

    /// Whether this version of the hold, or a later one, was not released before.
    async fn released(&self, hold: &Value, reason: &str) -> Result<bool, Refusal> {
        let request = hold["support_request_id"].as_str().unwrap_or_default();
        let stream = format!("settlement.support-hold-operator-release-{request}");
        let history = documents::history(&self.db, &stream).await?;
        if is_released(history.last().map(|event| &event.payload), hold) {
            return Ok(false);
        }
        let payload = json!({
            "supportRequestId": request,
            "holdVersion": hold["hold_version"],
            "orderId": hold["order_id"],
            "sellerAccountId": hold["seller_account_id"],
            "flowType": hold["flow_type"],
            "holdStatus": hold["status"],
            "reason": reason,
            "releasedAt": now(),
        });
        let event = NewEvent {
            kind: RELEASED,
            payload,
            metadata: Value::Null,
        };
        let events = [(stream.as_str(), history.len(), event)];
        self.maker.append(&self.db, NAME, &events).await?;
        Ok(true)
    }
}

/// `decideSupportHoldOperatorRelease` on the last release of the hold.
fn is_released(last: Option<&Value>, hold: &Value) -> bool {
    let furthest = last.and_then(|payload| payload.get("holdVersion")?.as_f64());
    let version = hold["hold_version"].as_f64();
    furthest
        .zip(version)
        .is_some_and(|(furthest, version)| version <= furthest)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hold(flow: &str, status: &str, active: bool) -> Value {
        json!({
            "support_request_id": "sup_1",
            "hold_version": 3,
            "order_id": "ord_1",
            "buyer_account_id": "acc_buyer",
            "seller_account_id": "acc_seller",
            "flow_type": flow,
            "status": status,
            "active": active,
            "released_automatically": false,
        })
    }

    #[test]
    fn an_operator_ends_what_nothing_else_will() {
        for (flow, status, right) in [
            ("stripe-early-fraud-warning", "opened", None),
            ("stripe-chargeback", "lost", None),
            ("stripe-chargeback", "opened", Some(Kept::InProgress)),
            ("stripe-chargeback", "closed", Some(Kept::InProgress)),
            ("stripe-radar-review", "opened", Some(Kept::InProgress)),
            ("stripe-radar-review", "closed", Some(Kept::InProgress)),
            ("return", "closed", None),
            ("return", "lost", Some(Kept::InProgress)),
            ("return", "opened", Some(Kept::InProgress)),
        ] {
            assert_eq!(
                refusal(&hold(flow, status, true)),
                right,
                "{flow} is {status}"
            );
            let ended = refusal(&hold(flow, status, false));
            assert_eq!(ended, Some(Kept::NotHeld), "{flow} was {status}");
        }
    }

    #[test]
    fn a_hold_is_looked_at_in_one_order() {
        let running = hold("return", "opened", true);
        let closed = hold("return", "closed", true);
        let mut ended = closed.clone();
        ended["released_automatically"] = true.into();
        let mut both = running.clone();
        both["released_automatically"] = true.into();
        let own = |accounts: &[&str]| {
            let own: Vec<String> = accounts.iter().map(|&account| account.into()).collect();
            Some(own)
        };
        let other = || own(&["acc_1", "acc_2"]);
        for (hold, operators, seen, right) in [
            (&closed, None, 9.0, Some(Kept::Unread)),
            (
                &closed,
                own(&["acc_1", "acc_seller"]),
                9.0,
                Some(Kept::OwnSale),
            ),
            (
                &closed,
                own(&["acc_buyer", "acc_1"]),
                9.0,
                Some(Kept::OwnSale),
            ),
            (&running, other(), 2.0, Some(Kept::Stale)),
            (&running, other(), 3.0, Some(Kept::InProgress)),
            (&both, other(), 3.0, Some(Kept::InProgress)),
            (&ended, other(), 3.0, Some(Kept::NotHeld)),
            (&closed, other(), 3.0, None),
        ] {
            assert_eq!(kept(hold, operators.as_deref(), seen), right);
        }
        for (account, right) in [("acc_seller", true), ("acc_buyer", true), ("acc_1", false)] {
            assert_eq!(is_party(&closed, account), right, "{account}");
        }
    }

    #[test]
    fn a_version_is_released_once_and_a_later_one_again() {
        let hold = hold("return", "closed", true);
        for (last, right) in [
            (None, false),
            (Some(json!({ "holdVersion": 2 })), false),
            (Some(json!({ "holdVersion": 3 })), true),
            (Some(json!({ "holdVersion": 4 })), true),
            (Some(json!({})), false),
        ] {
            assert_eq!(is_released(last.as_ref(), &hold), right, "{last:?}");
        }
    }

    #[test]
    fn a_release_names_the_version_that_was_seen_and_why() {
        let longest = "\u{1f409}".repeat(250);
        for (body, right) in [
            (
                json!({ "holdVersion": 3, "reason": "\u{a0}Done.\n" }),
                (3.0, "Done."),
            ),
            (
                json!({ "holdVersion": 3.0, "reason": longest }),
                (3.0, longest.as_str()),
            ),
        ] {
            assert!(read(&body).is_ok_and(|told| told == right), "{body}");
        }
        for (body, message) in [
            (json!(null), "version of the hold"),
            (json!([]), "version of the hold"),
            (json!({ "reason": "Done." }), "version of the hold"),
            (json!({ "holdVersion": "3" }), "version of the hold"),
            (json!({ "holdVersion": 3.5 }), "version of the hold"),
            (json!({ "holdVersion": 1e16 }), "version of the hold"),
            (json!({ "holdVersion": 3 }), "A reason is required"),
            (
                json!({ "holdVersion": 3, "reason": 5 }),
                "A reason is required",
            ),
            (
                json!({ "holdVersion": 3, "reason": " \t" }),
                "A reason is required",
            ),
            (
                json!({ "holdVersion": 3, "reason": format!("{longest}.") }),
                "at most 500",
            ),
        ] {
            let Err(Stop::Refused(refused)) = read(&body) else {
                panic!("{body} is taken");
            };
            assert_eq!(refused.status, StatusCode::BAD_REQUEST);
            let said = refused.body["error"]["message"].as_str().unwrap();
            assert!(said.contains(message), "{body}: {said}");
        }
    }
}
