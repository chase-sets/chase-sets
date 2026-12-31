//! `POST /wallet/negative-balances/evaluate-collections`: collections open for the accounts that have owed too much
//! for too long. `evaluateNegativeBalanceCollections` of `wallets/api/runtime.ts`.

use crate::{NAME, Stop, cents, operator::Operator};
use chase_sets_api_mounts::{Answer, Failed, coerce};
use chase_sets_event_store::{DbError, NewEvent, Type, column, now};
use chase_sets_projection_runner::js;
use chase_sets_settlement_fulfillment_source_runner::wallet::stream;
use http::StatusCode;
use serde_json::{Value, json};

/// `defaultNegativeBalancePolicy`
const THRESHOLD: &str = "100.00";
const DAYS: f64 = 14.0;
const USUAL: f64 = 250.0;
const MOST: f64 = 1_000.0;

/// `listNegativeBalanceCollectionsCandidates`
const CANDIDATES: &str = "SELECT account_id FROM settlement_wallet_pages \
    WHERE negative_balance_status = 'negative' \
    AND available_balance_amount <= -($2::numeric) \
    AND negative_balance_started_at <= ($1::timestamptz - ($3::text || ' days')::interval) \
    ORDER BY negative_balance_started_at ASC, account_id ASC \
    LIMIT $4";

const AMOUNT: &str = "SELECT $1::numeric";

/// Who owes how much for how long, and how many of them.
#[derive(Clone, Debug, PartialEq)]
pub struct Asked {
    threshold: String,
    days: f64,
    limit: f64,
}

impl Asked {
    /// None where the TypeScript fails on the body.
    pub fn read(body: &Value) -> Option<Self> {
        if body.is_null() {
            return None;
        }
        let number = |name, usual| body.get(name).map_or(Some(usual), coerce::number);
        let limit = number("limit", USUAL)?;
        let threshold = body.get("collectionsThresholdAmount");
        let threshold = threshold.and_then(Value::as_str).unwrap_or(THRESHOLD);
        Some(Self {
            threshold: threshold.to_owned(),
            days: number("collectionsGracePeriodDays", DAYS)?,
            // What is no number stays none.
            limit: limit.clamp(1.0, MOST),
        })
    }

    /// `normalizeMoneyAmount` and the check of the days, which are made when there is somebody to look at.
    fn rule(&self) -> Result<(i64, i64), Stop> {
        let threshold = cents(&self.threshold, "Collections threshold amount", false);
        let threshold = threshold.map_err(|message| refused(&message))?;
        if self.days.fract() != 0.0 || self.days < 0.0 {
            return Err(refused(
                "Collections grace period must be a whole number of days.",
            ));
        }
        Ok((threshold, self.days as i64))
    }

    /// The database's words for what it cannot read.
    fn unread(&self, code: &str) -> Option<String> {
        let days = text(self.days);
        Some(match code {
            "22021" => "invalid byte sequence for encoding \"UTF8\": 0x00".into(),
            "22P02" => format!(
                "invalid input syntax for type numeric: \"{}\"",
                self.threshold
            ),
            "22003" => "value overflows numeric format".into(),
            "22007" => format!("invalid input syntax for type interval: \"{days} days\""),
            "22008" | "22015" => format!("interval field value out of range: \"{days} days\""),
            _ => return None,
        })
    }
}

/// `String(number)`
fn text(number: f64) -> String {
    if number.is_finite() {
        js::stringify(&number.into())
    } else if number.is_nan() {
        "NaN".into()
    } else if number > 0.0 {
        "Infinity".into()
    } else {
        "-Infinity".into()
    }
}

/// Every error of this route is answered as a wrong request.
fn refused(message: &str) -> Stop {
    Stop::Refused(Answer::error(
        StatusCode::BAD_REQUEST,
        "validation_failed",
        message,
    ))
}

impl Operator {
    async fn candidates(&self, asked: &Asked, at: &str) -> Result<Vec<String>, Stop> {
        let unread = |error| match error {
            DbError::Refused(code) => match asked.unread(&code) {
                Some(message) => refused(&message),
                None => DbError::Refused(code).into(),
            },
            error => error.into(),
        };
        let mut session = self.db.session().await?;
        if asked.limit.fract() != 0.0 {
            // The database reads the amount before the limit, and the days after it.
            let params = &[(&asked.threshold as _, Type::TEXT)];
            session.query(AMOUNT, params).await.map_err(unread)?;
            let limit = text(asked.limit);
            return Err(refused(&format!(
                "invalid input syntax for type bigint: \"{limit}\""
            )));
        }
        let (days, limit) = (text(asked.days), asked.limit as i64);
        let params = &[
            (&at as _, Type::TEXT),
            (&asked.threshold as _, Type::TEXT),
            (&days as _, Type::TEXT),
            (&limit as _, Type::INT8),
        ];
        let rows = session.query(CANDIDATES, params).await.map_err(unread)?;
        let accounts = rows.iter().map(|row| column(row, 0));
        Ok(accounts.collect::<Result<_, _>>()?)
    }

    /// One account after the other. What was opened stays open when a later one is refused.
    pub async fn evaluate_collections(&self, asked: &Asked) -> Result<Value, Stop> {
        let at = now();
        let (mut escalated, mut skipped) = (0, 0);
        for account in self.candidates(asked, &at).await? {
            let (wallet, version) = self.wallet(&account).await?;
            if wallet.account().is_none() {
                return Err(refused("Wallet must be opened first."));
            }
            let (threshold, days) = asked.rule()?;
            let decided = wallet
                .collect(threshold, days, &at)
                .map_err(|_| Failed("a wallet could not decide on collections".into()))?;
            let Some((kind, payload)) = decided.into_iter().next() else {
                skipped += 1;
                continue;
            };
            let opened = NewEvent {
                kind,
                payload,
                metadata: Value::Null,
            };
            let stream = stream(&account);
            let events = [(stream.as_str(), version as usize, opened)];
            // Another writer who was first is a refusal too.
            if let Err(stop) = self.maker.append(&self.db, NAME, &events).await {
                return Err(Stop::Refused(stop.answer()?));
            }
            escalated += 1;
        }
        Ok(json!({ "escalated": escalated, "skipped": skipped }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(body: Value) -> Asked {
        Asked::read(&body).unwrap()
    }

    #[test]
    fn a_body_that_says_nothing_asks_for_the_usual() {
        let usual = Asked {
            threshold: "100.00".into(),
            days: 14.0,
            limit: 250.0,
        };
        for body in [
            json!({}),
            json!([]),
            json!("x"),
            json!({ "collectionsThresholdAmount": 5 }),
        ] {
            assert_eq!(read(body), usual);
        }
        assert_eq!(usual.rule().ok(), Some((10_000, 14)));
        assert!(Asked::read(&Value::Null).is_none());
        assert!(Asked::read(&json!({ "limit": { "toString": 1 } })).is_none());
    }

    #[test]
    fn numbers_are_read_as_in_javascript() {
        for (given, limit) in [
            (json!(null), 1.0),
            (json!("7"), 7.0),
            (json!(1e9), 1_000.0),
            (json!("Infinity"), 1_000.0),
        ] {
            assert_eq!(read(json!({ "limit": given })).limit, limit);
        }
        assert!(read(json!({ "limit": "x" })).limit.is_nan());
        for (number, told) in [
            (14.0, "14"),
            (1.5, "1.5"),
            (-0.0, "0"),
            (1e21, "1e+21"),
            (f64::NAN, "NaN"),
            (f64::NEG_INFINITY, "-Infinity"),
        ] {
            assert_eq!(text(number), told);
        }
    }

    #[test]
    fn a_rule_is_an_amount_and_whole_days() {
        let whole = "Collections grace period must be a whole number of days.";
        for (threshold, days, told) in [
            (
                "x",
                1.5,
                "Collections threshold amount must be a valid decimal.",
            ),
            (
                "-0",
                1.0,
                "Collections threshold amount must be a valid decimal.",
            ),
            (
                "0",
                1.0,
                "Collections threshold amount must be greater than zero.",
            ),
            ("1", 1.5, whole),
            ("1", -1.0, whole),
        ] {
            let asked = read(json!({
                "collectionsThresholdAmount": threshold,
                "collectionsGracePeriodDays": days,
            }));
            let Err(Stop::Refused(refused)) = asked.rule() else {
                panic!("it was not refused");
            };
            assert_eq!(refused.status, StatusCode::BAD_REQUEST);
            assert_eq!(refused.body["error"]["message"], told);
        }
    }
}
