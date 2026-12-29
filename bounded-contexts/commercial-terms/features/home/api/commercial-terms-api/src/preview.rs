//! What a sale of some amount costs an account: `POST /resolutions/preview`, and the example a new
//! schedule is answered with. `resolutions/read-model/resolve.ts`.

use crate::{body, changes::agreement_policy};
use chase_sets_api_mounts::{Acting, Answer, Caller, money};
use chase_sets_commercial_terms_public_fee_windows::Policy;
use chase_sets_event_store::{DbError, Param, Pool, Row, Type, column, now};
use chase_sets_policy_documents::{Stop, body::Fields, instant::instant, rows};
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::{Value, json};

/// `DEFAULT_SHIPPING_ALLOWANCE_PERCENTAGE_BPS`
const SHIPPING: i32 = 500;

const ACCOUNT: &str = "\
SELECT account_type, status, founders_window_started_at::text, founders_window_ends_at::text \
FROM commercial_terms_account_pages WHERE account_id = $1";

const IN_FORCE: &str = "\
SELECT document_id, (value->>'marketplaceSalesFeePercentageBps')::integer, \
    value->>'marketplaceSalesFeeFixedAmount', value->>'marketplaceSalesFeeCapAmount', \
    (value->>'shippingAllowancePercentageBps')::integer \
FROM platform_policy_documents \
WHERE policy_key = $1 AND status = 'active' AND effective_from <= $2::timestamptz \
  AND (effective_until IS NULL OR effective_until > $2::timestamptz) \
ORDER BY effective_from DESC, updated_at DESC, document_id DESC LIMIT 2";

/// `POST /resolutions/preview`. A listing and an order cost the same.
pub async fn answer(
    db: &Pool,
    body: &Value,
    caller: &Caller,
    acting: &Acting,
) -> Result<Answer, Stop> {
    let body = Fields::of(body, "scope")?;
    let named = body.get("accountId").filter(|named| !named.is_null());
    let account = match named {
        Some(_) if acting.is_platform_admin() => body.text("accountId")?,
        _ => caller.account_id.clone(),
    };
    let amount = body.text("amount")?;
    let at = body.get("effectiveAt").and_then(Value::as_str);
    let at = at.map_or_else(now, str::to_owned);
    resolve(db, &account, &amount, &at).await.map(Answer::ok)
}

pub fn not_available(account: &str) -> Stop {
    Stop::Refused(format!(
        "Account {account} is not available for commercial terms."
    ))
}

/// A schedule or an agreement that is in force.
#[derive(Clone, Debug, Default)]
struct Terms {
    id: String,
    share: Option<i32>,
    fixed: Option<String>,
    cap: Option<String>,
    shipping: Option<i32>,
}

impl Terms {
    fn read(row: &Row) -> Result<Self, DbError> {
        Ok(Self {
            id: column(row, 0)?,
            share: column(row, 1)?,
            fixed: column(row, 2)?,
            cap: column(row, 3)?,
            shipping: column(row, 4)?,
        })
    }
}

/// What a caller is told of a time that PostgreSQL does not take. It has no value of the caller but the
/// time.
fn refused_time(error: DbError, at: &str) -> Stop {
    let told = match &error {
        DbError::Refused(code) => match code.as_str() {
            "22007" => "invalid input syntax for type timestamp with time zone",
            "22008" => "date/time field value out of range",
            "22009" => "time zone displacement out of range",
            "22023" => "time zone not recognized",
            _ => return error.into(),
        },
        _ => return error.into(),
    };
    Stop::Refused(format!("{told}: \"{at}\""))
}

async fn in_force(
    db: &Pool,
    policy: &str,
    at: &str,
    overlapping: impl Fn() -> String,
) -> Result<Option<Terms>, Stop> {
    let params: [Param<'_>; 2] = [(&policy, Type::TEXT), (&at, Type::TEXT)];
    let rows = rows(db, IN_FORCE, &params).await;
    let rows = rows.map_err(|error| refused_time(error, at))?;
    if rows.len() > 1 {
        return Err(Stop::Refused(overlapping()));
    }
    Ok(rows.first().map(Terms::read).transpose()?)
}

/// `resolveTerms`
pub async fn resolve(db: &Pool, account: &str, amount: &str, at: &str) -> Result<Value, Stop> {
    let found = rows(db, ACCOUNT, &[(&account, Type::TEXT)]).await?;
    let row = found.first().ok_or_else(|| not_available(account))?;
    let text = |at| column::<Option<String>>(row, at);
    let (kind, status) = (text(0)?.unwrap_or_default(), text(1)?.unwrap_or_default());
    let founders = (text(2)?, text(3)?);
    if status != "active" {
        return Err(Stop::Refused(format!("Account {account} is not active.")));
    }
    if !["personal", "business", "enterprise"].contains(&kind.as_str()) {
        let told = format!("Account {account} is missing account type.");
        return Err(Stop::Refused(told));
    }
    let schedule = in_force(db, Policy::Marketplace.key(), at, || {
        "Overlapping active marketplace sales fee schedules were found.".into()
    });
    let schedule = schedule.await?;
    let policy = agreement_policy(account)?;
    let agreement = in_force(db, &policy, at, || {
        format!("Overlapping active commercial agreements were found for account {account}.")
    });
    let agreement = agreement.await?;
    if schedule.is_none() && agreement.is_none() {
        let told = format!("No active commercial terms were found for account {account}.");
        return Err(Stop::Refused(told));
    }
    let is_free = |terms: &Terms| terms.share == Some(0) && terms.fixed.as_deref() == Some("0.00");
    if is_founder(&founders, at, account)? && !agreement.as_ref().is_some_and(is_free) {
        return Err(Stop::Refused(format!(
            "Founders window agreement is not ready for account {account}."
        )));
    }
    let quote = Quote::of(schedule.as_ref(), agreement.as_ref());
    let (amount, fee, net) = quote.of_amount(amount)?;
    Ok(json!({
        "accountId": account,
        "accountType": kind,
        "basisAmount": money::amount(amount),
        "marketplaceSalesFeeUnitAmount": money::amount(fee),
        "sellerNetUnitAmount": money::amount(net),
        "marketplaceSalesFeePercentageBps": quote.share,
        "marketplaceSalesFeeFixedAmount": quote.fixed,
        "marketplaceSalesFeeCapAmount": quote.cap,
        "shippingAllowancePercentageBps": quote.shipping,
        "scheduleId": schedule.map(|terms| terms.id),
        "agreementId": agreement.map(|terms| terms.id),
        "resolvedAt": at,
    }))
}

/// Whether a founders window, in PostgreSQL's text, holds at a time.
fn is_founder(
    (start, end): &(Option<String>, Option<String>),
    at: &str,
    account: &str,
) -> Result<bool, Stop> {
    let (Some(start), Some(end)) = (start, end) else {
        return Ok(false);
    };
    let read = |text: &str| match (instant(text), time::parse(text)) {
        (Some(at), _) | (None, Parsed::Ms(at)) => Ok(at),
        _ => Err(Stop::Refused(format!(
            "Founders window times are not readable for account {account}."
        ))),
    };
    Ok(read(start)? <= read(at)? && read(end)? > read(at)?)
}

/// What a sale costs. An agreement comes before the schedule, one part at a time, and has no cap.
#[derive(Clone, Debug)]
struct Quote {
    share: i32,
    fixed: String,
    cap: Option<String>,
    shipping: i32,
}

impl Quote {
    fn of(schedule: Option<&Terms>, agreement: Option<&Terms>) -> Self {
        let first = |part: fn(&Terms) -> Option<i32>| {
            agreement.and_then(part).or_else(|| schedule.and_then(part))
        };
        let fixed = |terms: &Terms| terms.fixed.clone();
        let fixed = agreement
            .and_then(fixed)
            .or_else(|| schedule.and_then(fixed));
        Self {
            share: first(|terms| terms.share).unwrap_or(0),
            fixed: fixed.unwrap_or_else(|| "0.00".into()),
            cap: match agreement {
                Some(_) => None,
                None => schedule.and_then(|terms| terms.cap.clone()),
            },
            shipping: first(|terms| terms.shipping).unwrap_or(SHIPPING),
        }
    }

    /// The amount, the fee and what is left for the seller, in cents.
    fn of_amount(&self, amount: &str) -> Result<(i64, i64, i64), Stop> {
        let amount = body::amount(amount, "Commercial terms amount")?;
        if !(0..=10_000).contains(&self.share) {
            let told = "Basis points must be an integer between 0 and 10000.";
            return Err(Stop::refused(told));
        }
        let stored = |text: &str| {
            body::amount(text, "").map_err(|_| {
                Stop::refused(
                    "Money amount must be a non-negative decimal at or below 9999999999.99.",
                )
            })
        };
        // The share is rounded up to a whole cent.
        let share = (amount * i64::from(self.share) + 9_999) / 10_000;
        let fee = money::within(share + stored(&self.fixed)?)
            .ok_or_else(|| Stop::refused("Money cents must be between 0 and 999999999999."))?;
        let fee = match &self.cap {
            Some(cap) => fee.min(stored(cap)?),
            None => fee,
        };
        if fee > amount {
            let told = "Marketplace sales fee cannot exceed the basis amount.";
            return Err(Stop::refused(told));
        }
        Ok((amount, fee, amount - fee))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn terms(share: i32, fixed: &str, cap: Option<&str>) -> Terms {
        Terms {
            id: "x".into(),
            share: Some(share),
            fixed: Some(fixed.into()),
            cap: cap.map(str::to_owned),
            shipping: None,
        }
    }

    #[test]
    fn an_agreement_comes_before_the_schedule_and_has_no_cap() {
        let schedule = Terms {
            shipping: Some(400),
            ..terms(500, "0.05", Some("25.00"))
        };
        let agreement = Terms {
            fixed: None,
            ..terms(0, "", Some("1.00"))
        };
        let both = Quote::of(Some(&schedule), Some(&agreement));
        assert_eq!(
            (both.share, both.fixed.as_str(), both.shipping),
            (0, "0.05", 400)
        );
        assert_eq!(both.cap, None);
        let alone = Quote::of(Some(&schedule), None);
        assert_eq!((alone.share, alone.cap.as_deref()), (500, Some("25.00")));
        let bare = Quote::of(None, Some(&Terms::default()));
        assert_eq!(
            (bare.share, bare.fixed.as_str(), bare.shipping),
            (0, "0.00", 500)
        );
    }

    #[test]
    fn a_fee_is_rounded_up_and_ends_at_its_cap() {
        let of = |amount: &str, terms: Terms| Quote::of(Some(&terms), None).of_amount(amount);
        assert_eq!(of(" 0.01 ", terms(500, "0", None)), Ok((1, 1, 0)));
        assert_eq!(of("10", terms(850, "0.10", None)), Ok((1_000, 95, 905)));
        assert_eq!(
            of("1000", terms(500, "0", Some("25"))),
            Ok((100_000, 2_500, 97_500))
        );
        assert_eq!(
            of("9999999999.99", terms(0, "0", Some("0"))),
            Ok((999_999_999_999, 0, 999_999_999_999))
        );
        let bad = "Money amount must be a non-negative decimal at or below 9999999999.99.";
        for (amount, terms, wrong) in [
            (
                "-1",
                terms(1, "0", None),
                "Commercial terms amount must be a valid decimal.",
            ),
            (
                "1",
                terms(10_001, "0", None),
                "Basis points must be an integer between 0 and 10000.",
            ),
            ("1", terms(1, "x", None), bad),
            ("1", terms(1, "0", Some("-1")), bad),
            (
                "9999999999.99",
                terms(10_000, "0.01", None),
                "Money cents must be between 0 and 999999999999.",
            ),
            (
                "0",
                terms(0, "0.01", None),
                "Marketplace sales fee cannot exceed the basis amount.",
            ),
        ] {
            assert_eq!(of(amount, terms), Err(Stop::refused(wrong)));
        }
    }

    #[test]
    fn a_founders_window_holds_from_its_start_until_its_end() {
        let window = (
            Some("2026-07-01 14:00:00+00".to_owned()),
            Some("2026-08-01 14:00:00.5+00".to_owned()),
        );
        let is = |at| is_founder(&window, at, "acc_1");
        assert_eq!(is("2026-07-01T13:59:59.999Z"), Ok(false));
        assert_eq!(is("2026-07-01T14:00:00Z"), Ok(true));
        assert_eq!(is("2026-08-01 14:00"), Ok(true));
        assert_eq!(is("2026-08-01T14:00:00.500Z"), Ok(false));
        let odd = "Founders window times are not readable for account acc_1.";
        assert_eq!(is("now"), Err(Stop::refused(odd)));
        assert_eq!(
            is_founder(&(window.0.clone(), None), "now", "acc_1"),
            Ok(false)
        );
    }

    #[test]
    fn a_time_the_database_refuses_is_the_only_thing_that_is_told() {
        let told = |code: &str| refused_time(DbError::Refused(code.into()), "x");
        let syntax = "invalid input syntax for type timestamp with time zone: \"x\"";
        assert_eq!(told("22007"), Stop::refused(syntax));
        assert!(matches!(told("22P02"), Stop::Failed(_)));
        assert!(matches!(refused_time(DbError::Lost, "x"), Stop::Failed(_)));
    }
}
