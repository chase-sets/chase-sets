//! What an operator does with a fact about added funds that waits to be applied: `setAsideKeptFundingFact` and
//! `returnKeptFundingFacts` of `wallets/api/runtime.ts`, with the store they use. Neither moves money. One statement
//! changes the facts and records who did it and why.

use crate::{Stop, milliseconds, operator::Operator};
use chase_sets_api_mounts::{Answer, Body, coerce};
use chase_sets_event_store::{DbError, Type, column, now};
use chase_sets_projection_runner::js;
use chase_sets_settlement_fulfillment_source_runner::wallet::{
    Wallet,
    funding::Lost,
    refund::{Refund, Report},
};
use http::StatusCode;
use serde_json::{Value, json};

/// `KEPT_FACT_OPERATOR_HOLD_REASON`
const SET_ASIDE: &str = "set-aside-by-operator";
/// `KEPT_FACT_SET_ASIDE_MIN_ATTEMPTS`
const ATTEMPTS: i32 = 3;
pub const LONGEST_REASON: usize = 500;

const FIND: &str = concat!(
    "SELECT account_id, funding_id, event_type, event_data, held_reason, attempt_count, ",
    iso!("applying_until"),
    " FROM settlement_wallet_funding_kept_facts WHERE event_id = $1"
);

const HOLD: &str = "WITH held AS ( \
        UPDATE settlement_wallet_funding_kept_facts \
        SET held_reason = $2, operator_user_id = $3, operator_action_at = $4::timestamptz \
        WHERE event_id = $1 AND held_reason IS NULL AND attempt_count >= $6 \
            AND (applying_until IS NULL OR applying_until <= $4::timestamptz) \
        RETURNING event_id, event_type, account_id, funding_id \
    ), recorded AS ( \
        INSERT INTO settlement_wallet_funding_kept_fact_actions (event_id, event_type, account_id, funding_id, action, fact_count, operator_user_id, reason, acted_at) \
        SELECT event_id, event_type, account_id, funding_id, 'set-aside', 1, $3, $5, $4::timestamptz \
        FROM held \
    ) \
    SELECT account_id, funding_id FROM held";

const RETURN: &str = "WITH returned AS ( \
        UPDATE settlement_wallet_funding_kept_facts kept \
        SET held_reason = NULL, attempt_count = 0, next_attempt_at = NULL, \
            applying_until = NULL, last_failure_reason = NULL, \
            operator_user_id = $3, operator_action_at = $4::timestamptz \
        FROM settlement_wallet_funding_kept_facts named \
        WHERE named.event_id = $1 AND named.held_reason = $2 \
            AND kept.account_id = named.account_id AND kept.funding_id = named.funding_id \
            AND kept.held_reason = $2 \
        RETURNING named.event_id, named.event_type, kept.account_id, kept.funding_id \
    ), recorded AS ( \
        INSERT INTO settlement_wallet_funding_kept_fact_actions (event_id, event_type, account_id, funding_id, action, fact_count, operator_user_id, reason, acted_at) \
        SELECT event_id, event_type, account_id, funding_id, 'returned', COUNT(*)::int, $3, $5, $4::timestamptz \
        FROM returned \
        GROUP BY event_id, event_type, account_id, funding_id \
    ) \
    SELECT COUNT(*)::int FROM returned";

/// `KeptFactState`
#[derive(Clone, Debug)]
struct Kept {
    account: String,
    funding: String,
    kind: String,
    data: Value,
    held: Option<String>,
    attempts: i32,
    /// Until when a pass that has begun to apply it may still finish.
    until: Option<String>,
}

impl Kept {
    /// `keptFactSetAsideRefusal`: why it cannot be set aside at a time.
    fn refusal(&self, at: &str) -> Result<Option<Value>, DbError> {
        if self.held.is_some() {
            return Ok(Some(json!({ "reason": "already-held" })));
        }
        if self.attempts < ATTEMPTS {
            return Ok(Some(json!({ "reason": "not-failing" })));
        }
        match &self.until {
            Some(until) if milliseconds(until)? > milliseconds(at)? => Ok(Some(
                json!({ "reason": "being-applied", "retry_at": until }),
            )),
            _ => Ok(None),
        }
    }

    /// `walletShowsFact`. Figures nobody can read are figures the wallet does not show.
    fn is_shown_by(&self, wallet: &Wallet) -> bool {
        self.shown(wallet).unwrap_or(false)
    }

    fn shown(&self, wallet: &Wallet) -> Option<bool> {
        let text = |name: &str| self.data.get(name)?.as_str();
        let cents = |name, may_be_zero| crate::cents(text(name)?, "Amount", may_be_zero).ok();
        let report = || {
            // Payments reports US dollars only, and a wallet has no other money.
            let currency = js::trim(text("currencyCode")?).to_lowercase();
            (currency == "usd").then_some(())?;
            Some(Report {
                refund: Refund {
                    funding: text("fundingId")?,
                    refund: text("refundId")?,
                    cents: cents("refundAmount", false)?,
                },
                reservation: text("reservationId")?,
                reference: text("processorRefundReference")?,
                fact: text("factId")?,
            })
        };
        Some(match self.kind.as_str() {
            "payments.wallet-funding-captured" => {
                wallet.shows_funding(&self.funding, cents("requestedAmount", false)?)
            }
            "payments.wallet-funding-refunded" => wallet.shows_paid(&report()?),
            "payments.wallet-funding-refund-failed" => wallet.shows_returned(&report()?),
            "payments.wallet-funding-dispute-recorded" => wallet.shows_lost(&Lost {
                id: text("disputeId")?,
                funding: text("fundingId")?,
                cents: cents("disputeAmount", true)?,
                fee: cents("disputeFeeAmount", true)?,
            }),
            _ => return None,
        })
    }
}

/// `operatorReason`: why an operator does it, which has to be said.
pub async fn reason(body: Body) -> Result<String, Stop> {
    let body = coerce::parse(&body.read().await?).unwrap_or_default();
    stated(&body).ok_or_else(invalid)
}

/// `boundedReason`
pub fn stated(body: &Value) -> Option<String> {
    let reason = js::trim(body.get("reason")?.as_str()?);
    let is_one = !reason.is_empty() && js::length(reason) <= LONGEST_REASON;
    is_one.then(|| reason.to_owned())
}

pub fn invalid() -> Stop {
    Answer::refused(StatusCode::BAD_REQUEST, "validation_failed", None).into()
}

/// `keptFactActionStatus`
fn refused(why: Value) -> Answer {
    let status = if why["reason"] == "not-found" {
        StatusCode::NOT_FOUND
    } else {
        StatusCode::CONFLICT
    };
    let mut told = json!({ "outcome": "refused" });
    if let (Value::Object(told), Value::Object(why)) = (&mut told, why) {
        told.extend(why);
    }
    Answer::new(status, told)
}

fn because(reason: &str) -> Answer {
    refused(json!({ "reason": reason }))
}

impl Operator {
    async fn kept(&self, event: &str) -> Result<Option<Kept>, Stop> {
        let mut session = self.db.session().await?;
        let rows = session.query(FIND, &[(&event, Type::TEXT)]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        Ok(Some(Kept {
            account: column(row, 0)?,
            funding: column(row, 1)?,
            kind: column(row, 2)?,
            data: column(row, 3)?,
            held: column(row, 4)?,
            attempts: column(row, 5)?,
            until: column(row, 6)?,
        }))
    }

    /// `POST /wallet/prepaid/kept-facts/:eventId/set-aside`
    pub async fn set_aside(&self, event: &str, reason: &str) -> Result<Answer, Stop> {
        let at = now();
        let Some(before) = self.kept(event).await? else {
            return Ok(because("not-found"));
        };
        if let Some(why) = before.refusal(&at)? {
            return Ok(refused(why));
        }
        // It may be applied although its row is still there, where a pass stopped between the two.
        let (wallet, _) = self.wallet(&before.account).await?;
        if before.is_shown_by(&wallet) {
            return Ok(because("already-applied"));
        }
        // The statement decides, for a pass may have begun since.
        let held = {
            let mut session = self.db.session().await?;
            session
                .query(
                    HOLD,
                    &[
                        (&event, Type::TEXT),
                        (&SET_ASIDE, Type::TEXT),
                        (&self.user, Type::TEXT),
                        (&at, Type::TEXT),
                        (&reason, Type::TEXT),
                        (&ATTEMPTS, Type::INT4),
                    ],
                )
                .await?
        };
        if let Some(row) = held.first() {
            let (account, funding): (String, String) = (column(row, 0)?, column(row, 1)?);
            return Ok(Answer::ok(json!({
                "outcome": "set-aside",
                "event_id": event,
                "account_id": account,
                "funding_id": funding,
            })));
        }
        Ok(match self.kept(event).await? {
            None => because("already-applied"),
            Some(after) => match after.refusal(&at)? {
                Some(why) => refused(why),
                None => because("changed"),
            },
        })
    }

    /// `POST /wallet/prepaid/kept-facts/:eventId/return`
    pub async fn put_back(&self, event: &str, reason: &str) -> Result<Answer, Stop> {
        let at = now();
        let returned: i32 = {
            let mut session = self.db.session().await?;
            let rows = session
                .query(
                    RETURN,
                    &[
                        (&event, Type::TEXT),
                        (&SET_ASIDE, Type::TEXT),
                        (&self.user, Type::TEXT),
                        (&at, Type::TEXT),
                        (&reason, Type::TEXT),
                    ],
                )
                .await?;
            column(rows.first().ok_or(DbError::Column)?, 0)?
        };
        if returned > 0 {
            return Ok(Answer::ok(
                json!({ "outcome": "returned", "returned_fact_count": returned }),
            ));
        }
        Ok(match self.kept(event).await? {
            Some(_) => because("not-set-aside"),
            None => because("not-found"),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-12-01T00:00:00.000Z";

    fn kept(kind: &str, data: Value) -> Kept {
        Kept {
            account: "acc_1".into(),
            funding: "wfp_1".into(),
            kind: format!("payments.wallet-funding-{kind}"),
            data,
            held: None,
            attempts: 3,
            until: None,
        }
    }

    #[test]
    fn only_a_fact_that_keeps_failing_is_set_aside() {
        let one = kept("captured", json!({}));
        let told = |kept: &Kept| kept.refusal(AT).unwrap();
        assert_eq!(told(&one), None);
        let until = |until: &str| Kept {
            until: Some(until.into()),
            ..one.clone()
        };
        assert_eq!(told(&until(AT)), None);
        let later = "2026-12-01T00:00:00.001Z";
        assert_eq!(
            told(&until(later)),
            Some(json!({ "reason": "being-applied", "retry_at": later }))
        );
        let twice = Kept {
            attempts: 2,
            ..until(later)
        };
        assert_eq!(told(&twice), Some(json!({ "reason": "not-failing" })));
        let held = Kept {
            held: Some("any".into()),
            ..twice
        };
        assert_eq!(told(&held), Some(json!({ "reason": "already-held" })));
    }

    #[test]
    fn a_fact_the_wallet_has_is_known_by_its_figures() {
        let mut wallet = Wallet::default();
        for (kind, payload) in [
            (
                "opened",
                json!({ "accountId": "acc_1", "currencyCode": "usd", "openedAt": AT }),
            ),
            (
                "prepaid-funded.v1",
                json!({ "fundingId": "wfp_1", "requestedAmount": "10.00", "capturedAt": AT }),
            ),
            (
                "prepaid-dispute-lost-recorded.v1",
                json!({ "disputeId": "dp_1", "fundingId": "wfp_1", "disputeAmount": "10.00", "disputeFeeAmount": "0.00", "recordedAt": AT }),
            ),
        ] {
            wallet
                .apply(&format!("settlement.wallet.{kind}"), &payload)
                .unwrap();
        }
        let lost = |fee: &str| json!({ "disputeId": "dp_1", "fundingId": "wfp_1", "disputeAmount": "10", "disputeFeeAmount": fee });
        let refunded = json!({
            "fundingId": "wfp_1", "refundId": "wfr_1", "refundAmount": "5.00", "currencyCode": "usd",
            "reservationId": "prr_wfp_1_wfr_1", "processorRefundReference": "re_1", "factId": "fact_1",
        });
        for (one, right) in [
            (kept("captured", json!({ "requestedAmount": " 10 " })), true),
            (
                kept("captured", json!({ "requestedAmount": "10.01" })),
                false,
            ),
            (kept("captured", json!({ "requestedAmount": 10 })), false),
            (kept("captured", json!({ "requestedAmount": "0" })), false),
            (kept("dispute-recorded", lost("0")), true),
            (kept("dispute-recorded", lost("15.00")), false),
            (kept("refunded", refunded.clone()), false),
            (kept("refund-failed", refunded), false),
            (kept("other", json!({})), false),
        ] {
            assert_eq!(one.is_shown_by(&wallet), right, "{}", one.kind);
        }
    }

    #[test]
    fn a_refusal_tells_why() {
        assert_eq!(because("not-found").status, StatusCode::NOT_FOUND);
        let told = refused(json!({ "reason": "being-applied", "retry_at": AT }));
        assert_eq!(told.status, StatusCode::CONFLICT);
        assert_eq!(
            js::stringify(&told.body),
            format!(r#"{{"outcome":"refused","reason":"being-applied","retry_at":"{AT}"}}"#)
        );
    }

    #[tokio::test]
    async fn an_operator_says_why() {
        let read = |body: String| reason(Body::new(async move { Ok(body.into()) }));
        let long = "\u{1f409}".repeat(250);
        for (given, told) in [(" No. ", "No."), (&*long, &*long)] {
            let body = json!({ "reason": given }).to_string();
            assert_eq!(read(body).await.unwrap(), told);
        }
        let longer = json!({ "reason": format!("{long}x") }).to_string();
        for body in [
            "",
            "null",
            "[]",
            r#"{"reason":" "}"#,
            r#"{"reason":5}"#,
            &longer,
        ] {
            let Err(Stop::Refused(refused)) = read(body.to_owned()).await else {
                panic!("it was not refused");
            };
            let error = json!({ "error": { "code": "validation_failed" } });
            assert_eq!(
                (refused.status, refused.body),
                (StatusCode::BAD_REQUEST, error)
            );
        }
    }
}
