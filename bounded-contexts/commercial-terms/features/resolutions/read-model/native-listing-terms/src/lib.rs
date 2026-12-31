//! What a sale of some amount costs a seller: `resolve.ts` beside this crate. README.md says who asks, and what of
//! the database that needs.

#[cfg(test)]
mod incumbent_tests;

use chase_sets_api_mounts::money;
use chase_sets_commercial_terms_public_fee_windows::Policy;
use chase_sets_event_store::{DbError, Param, Pool, Row, Stored, Type, column};
use chase_sets_identity_account_state::{Status, fold};
use chase_sets_policy_documents::{Stop, history, instant::instant, rows, unknown};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use opentelemetry::{KeyValue, global};
use serde_json::Value;

/// `DEFAULT_SHIPPING_ALLOWANCE_PERCENTAGE_BPS`
const SHIPPING: i32 = 500;

const ACCOUNT: &str = "\
SELECT account_type, status, founders_window_started_at::text, founders_window_ends_at::text \
FROM commercial_terms_account_pages WHERE account_id = $1";

const IN_FORCE: &str = "\
SELECT document_id, (value->>'marketplaceSalesFeePercentageBps')::integer, \
    value->>'marketplaceSalesFeeFixedAmount', value->>'marketplaceSalesFeeCapAmount', \
    (value->>'shippingAllowancePercentageBps')::integer, value->>'label', updated_at::text \
FROM platform_policy_documents \
WHERE policy_key = $1 AND status = 'active' AND effective_from <= $2::timestamptz \
  AND (effective_until IS NULL OR effective_until > $2::timestamptz) \
ORDER BY effective_from DESC, updated_at DESC, document_id DESC LIMIT 2";

/// `normalizeCommercialAccountId`
pub fn account_id(text: &str) -> Result<&str, Stop> {
    let account = js::trim(text);
    if !account.starts_with("acc_") {
        return Err(Stop::refused("Account ID must start with acc_."));
    }
    Ok(account)
}

/// `commercialTermsAgreementPolicyKey`
pub fn agreement_policy(account: &str) -> Result<String, Stop> {
    let account = account_id(account)?.to_lowercase().replace('_', "-");
    Ok(format!("commercial-terms.agreement.{account}"))
}

pub fn not_available(account: &str) -> Stop {
    Stop::Refused(format!(
        "Account {account} is not available for commercial terms."
    ))
}

/// An amount in cents, which may be nothing: `normalizeMoneyAmount` with `allowZero`.
pub fn amount(text: &str, field: &str) -> Result<i64, Stop> {
    let text = js::trim(text);
    money::cents(text)
        .filter(|_| !text.starts_with('-'))
        .ok_or_else(|| Stop::Refused(format!("{field} must be a valid decimal.")))
}

/// A schedule or an agreement that is in force.
#[derive(Clone, Debug, Default)]
struct Terms {
    id: String,
    share: Option<i32>,
    fixed: Option<String>,
    cap: Option<String>,
    shipping: Option<i32>,
    label: Option<String>,
    updated_at: String,
}

impl Terms {
    fn read(row: &Row) -> Result<Self, DbError> {
        Ok(Self {
            id: column(row, 0)?,
            share: column(row, 1)?,
            fixed: column(row, 2)?,
            cap: column(row, 3)?,
            shipping: column(row, 4)?,
            label: column(row, 5)?,
            updated_at: column(row, 6)?,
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

/// `failOnActivePolicyOverlap`. An alert is raised by the first one.
fn overlap(kind: &'static str, told: String) -> Stop {
    let labels = overlap_labels(kind).map(|(name, value)| KeyValue::new(name, value));
    global::meter("@chase-sets/observability")
        .u64_counter("chase_sets_post_write_consistency_events_total")
        .build()
        .add(1, &labels);
    Stop::Refused(told)
}

/// `postWriteConsistencyEventAttributes` of it.
fn overlap_labels(kind: &'static str) -> [(&'static str, &'static str); 16] {
    [
        ("type", "post-write.consistency"),
        ("context", "commercial-terms"),
        ("surface", "commercial-terms-resolution"),
        ("strategy", "active-policy-overlap-detection"),
        ("outcome", "reconciliation"),
        ("route_id", "none"),
        ("route_template", "none"),
        ("correction_source", kind),
        ("actor_mode", "none"),
        ("recovery_action", "none"),
        ("freshness_outcome", "none"),
        ("source_context", "none"),
        ("projection", "none"),
        ("read_model_table", "none"),
        ("fallback_id", "none"),
        ("fallback_category", "none"),
    ]
}

async fn in_force(
    db: &Pool,
    policy: &str,
    at: &str,
    overlapping: impl Fn() -> Stop,
) -> Result<Option<Terms>, Stop> {
    let params: [Param<'_>; 2] = [(&policy, Type::TEXT), (&at, Type::TEXT)];
    let rows = rows(db, IN_FORCE, &params).await;
    let rows = rows.map_err(|error| refused_time(error, at))?;
    if rows.len() > 1 {
        return Err(overlapping());
    }
    Ok(rows.first().map(Terms::read).transpose()?)
}

/// `getActiveSchedule`
async fn schedule(db: &Pool, at: &str) -> Result<Option<Terms>, Stop> {
    let overlapping = || {
        let told = "Overlapping active marketplace sales fee schedules were found.";
        overlap("overlapping-active-schedules", told.into())
    };
    in_force(db, Policy::Marketplace.key(), at, overlapping).await
}

/// What is known of a seller. The times of a founders window are texts.
#[derive(Clone, Debug, Default, PartialEq)]
struct Account {
    kind: String,
    status: String,
    founders: (Option<String>, Option<String>),
}

impl Account {
    fn read(row: &Row) -> Result<Self, DbError> {
        let text = |at| column::<Option<String>>(row, at);
        Ok(Self {
            kind: text(0)?.unwrap_or_default(),
            status: text(1)?.unwrap_or_default(),
            founders: (text(2)?, text(3)?),
        })
    }

    /// `createIdentityCommercialTermsAccountSource`: an account as its own events have it.
    fn told(history: &[Stored]) -> Result<Option<Self>, Stop> {
        let events = history.iter().map(|event| (&*event.kind, &event.payload));
        let account = fold(events).map_err(|_| unknown())?;
        let text = |value: Option<&Value>| match value {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(text)) => Ok(Some(text.clone()).filter(|text| !text.is_empty())),
            Some(_) => Err(unknown()),
        };
        let (Some(_), Some(kind)) = (text(account.id)?, text(account.account_type)?) else {
            return Ok(None);
        };
        let status = match account.status {
            Status::Active => "active",
            Status::Suspended => "suspended",
            Status::Closed => "closed",
        };
        let window = account.window;
        Ok(Some(Self {
            kind,
            status: status.into(),
            founders: (
                text(window.and_then(|window| window.started_at))?,
                text(window.and_then(|window| window.ends_at))?,
            ),
        }))
    }
}

/// `getCommercialTermsAccount`
async fn account(db: &Pool, identity: Option<&Pool>, id: &str) -> Result<Option<Account>, Stop> {
    let found = rows(db, ACCOUNT, &[(&id, Type::TEXT)]).await?;
    if let Some(row) = found.first() {
        return Ok(Some(Account::read(row)?));
    }
    match identity {
        Some(identity) => {
            Account::told(&history(identity, &format!("identity.account-{id}")).await?)
        }
        None => Ok(None),
    }
}

/// What a sale costs one account: `ResolvedCommercialTerms`.
#[derive(Clone, Debug, PartialEq)]
pub struct Resolved {
    pub account_type: String,
    pub schedule: Option<String>,
    pub agreement: Option<String>,
    pub fees: Fees,
    pub cost: Cost,
}

impl Resolved {
    /// The same terms for a sale of another amount.
    pub fn of_amount(&self, amount: &str) -> Result<Self, Unquoted> {
        let cost = self.fees.of_amount(amount)?;
        Ok(Self {
            cost,
            ..self.clone()
        })
    }
}

/// Why a sale has no cost that can be told.
#[derive(Clone, Debug, PartialEq)]
pub enum Unquoted {
    /// The fee would be more than the amount: `SalesFeeExceedsPriceError`.
    Fee,
    Stopped(Stop),
}

impl From<Stop> for Unquoted {
    fn from(stop: Stop) -> Self {
        Self::Stopped(stop)
    }
}

/// For whoever tells its callers no more of it than the words.
impl From<Unquoted> for Stop {
    fn from(why: Unquoted) -> Self {
        match why {
            Unquoted::Fee => Self::refused("Marketplace sales fee cannot exceed the basis amount."),
            Unquoted::Stopped(stop) => stop,
        }
    }
}

/// `resolveTerms`: what a sale of `amount` costs `id` at a time. Where Commercial Terms does not have the account
/// yet, Identity is asked.
pub async fn resolve(
    db: &Pool,
    identity: Option<&Pool>,
    id: &str,
    amount: &str,
    at: &str,
) -> Result<Resolved, Unquoted> {
    let account = account(db, identity, id).await?;
    let account = account.ok_or_else(|| not_available(id))?;
    if account.status != "active" {
        return Err(Stop::Refused(format!("Account {id} is not active.")).into());
    }
    if !["personal", "business", "enterprise"].contains(&account.kind.as_str()) {
        let told = format!("Account {id} is missing account type.");
        return Err(Stop::Refused(told).into());
    }
    let schedule = schedule(db, at).await?;
    let policy = agreement_policy(id)?;
    let agreement = in_force(db, &policy, at, || {
        let told = format!("Overlapping active commercial agreements were found for account {id}.");
        overlap("overlapping-active-agreements", told)
    });
    let agreement = agreement.await?;
    if schedule.is_none() && agreement.is_none() {
        let told = format!("No active commercial terms were found for account {id}.");
        return Err(Stop::Refused(told).into());
    }
    let is_free = |terms: &Terms| terms.share == Some(0) && terms.fixed.as_deref() == Some("0.00");
    if is_founder(&account.founders, at, id)? && !agreement.as_ref().is_some_and(is_free) {
        let told = format!("Founders window agreement is not ready for account {id}.");
        return Err(Stop::Refused(told).into());
    }
    let fees = Fees::of(schedule.as_ref(), agreement.as_ref());
    let cost = fees.of_amount(amount)?;
    Ok(Resolved {
        account_type: account.kind,
        schedule: schedule.map(|terms| terms.id),
        agreement: agreement.map(|terms| terms.id),
        fees,
        cost,
    })
}

/// What a sale costs a seller without an agreement: `ResolvedPublicStandardCommercialTerms`.
#[derive(Clone, Debug, PartialEq)]
pub struct Standard {
    pub cost: Cost,
    pub shipping: Option<i32>,
    pub label: Option<String>,
    pub updated_at: String,
}

/// `resolvePublicStandardTerms`
pub async fn standard(db: &Pool, amount: &str, at: &str) -> Result<Standard, Unquoted> {
    let cents = in_cents(amount)?;
    let schedule = schedule(db, at).await?.ok_or_else(|| {
        Stop::refused("No active published marketplace sales fee schedule was found.")
    })?;
    let cost = published(&schedule)
        .ok_or_else(|| Stop::from(unknown()))?
        .of_cents(cents)?;
    Ok(Standard {
        cost,
        shipping: schedule.shipping,
        label: schedule.label,
        updated_at: schedule.updated_at,
    })
}

/// The fees of the published schedule. None where it leaves one out.
fn published(schedule: &Terms) -> Option<Fees> {
    let is_whole = schedule.share.is_some() && schedule.fixed.is_some() && schedule.cap.is_some();
    is_whole.then(|| Fees::of(Some(schedule), None))
}

/// Whether a founders window, in texts, holds at a time.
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

/// What is taken of a sale. An agreement comes before the schedule, one part at a time, and has no cap.
#[derive(Clone, Debug, PartialEq)]
pub struct Fees {
    /// In basis points.
    pub share: i32,
    pub fixed: String,
    pub cap: Option<String>,
    /// What the seller is allowed for shipping, in basis points.
    pub shipping: i32,
}

/// An amount, the fee and what is left for the seller, in cents.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Cost {
    pub amount: i64,
    pub fee: i64,
    pub net: i64,
}

fn in_cents(text: &str) -> Result<i64, Stop> {
    amount(text, "Commercial terms amount")
}

impl Fees {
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

    fn of_amount(&self, amount: &str) -> Result<Cost, Unquoted> {
        self.of_cents(in_cents(amount)?)
    }

    fn of_cents(&self, amount: i64) -> Result<Cost, Unquoted> {
        if !(0..=10_000).contains(&self.share) {
            let told = "Basis points must be an integer between 0 and 10000.";
            return Err(Stop::refused(told).into());
        }
        let stored = |text: &str| {
            self::amount(text, "").map_err(|_| {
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
            return Err(Unquoted::Fee);
        }
        Ok(Cost {
            amount,
            fee,
            net: amount - fee,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn terms(share: i32, fixed: &str, cap: Option<&str>) -> Terms {
        Terms {
            share: Some(share),
            fixed: Some(fixed.into()),
            cap: cap.map(str::to_owned),
            ..Terms::default()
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
        let both = Fees::of(Some(&schedule), Some(&agreement));
        assert_eq!(
            (both.share, both.fixed.as_str(), both.shipping),
            (0, "0.05", 400)
        );
        assert_eq!(both.cap, None);
        let alone = Fees::of(Some(&schedule), None);
        assert_eq!((alone.share, alone.cap.as_deref()), (500, Some("25.00")));
        let bare = Fees::of(None, Some(&Terms::default()));
        assert_eq!(
            (bare.share, bare.fixed.as_str(), bare.shipping),
            (0, "0.00", 500)
        );
    }

    #[test]
    fn a_published_schedule_says_every_part_of_its_fee() {
        assert!(published(&terms(500, "0.00", Some("25.00"))).is_some());
        assert_eq!(published(&terms(500, "0.00", None)), None);
        let without = |change: fn(&mut Terms)| {
            let mut terms = terms(500, "0.00", Some("25.00"));
            change(&mut terms);
            published(&terms)
        };
        assert_eq!(without(|terms| terms.share = None), None);
        assert_eq!(without(|terms| terms.fixed = None), None);
    }

    #[test]
    fn a_fee_is_rounded_up_and_ends_at_its_cap() {
        let of = |amount: &str, terms: Terms| {
            let cost = Fees::of(Some(&terms), None).of_amount(amount);
            cost.map(|cost| (cost.amount, cost.fee, cost.net))
        };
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
        ] {
            assert_eq!(of(amount, terms), Err(Stop::refused(wrong).into()));
        }
        // All of a price may be taken, but no more than that.
        assert_eq!(of("0.05", terms(0, "0.05", None)), Ok((5, 5, 0)));
        for (amount, fixed) in [("0", "0.01"), ("0.05", "0.06")] {
            assert_eq!(of(amount, terms(0, fixed, None)), Err(Unquoted::Fee));
        }
        let told = Stop::refused("Marketplace sales fee cannot exceed the basis amount.");
        assert_eq!(Stop::from(Unquoted::Fee), told);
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

    fn event(kind: &str, payload: Value) -> Stored {
        Stored {
            id: "evt_1".into(),
            version: 1,
            position: 1,
            kind: format!("identity.account.{kind}"),
            payload,
            metadata: json!({}),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        }
    }

    #[test]
    fn an_account_is_known_by_its_own_events_too() {
        let created = |kind: Value| {
            let fields = json!({ "accountId": "acc_1", "name": "A", "displayName": "A", "accountType": kind });
            event("created", fields)
        };
        let window = json!({
            "betaAccessStartedAt": "2026-07-01T14:00:00.000Z",
            "foundersWindowEndsAt": "2026-08-01T14:00:00.000Z",
        });
        let told = |history: &[Stored]| Account::told(history);
        let known = Account {
            kind: "business".into(),
            status: "active".into(),
            founders: (None, None),
        };
        assert_eq!(told(&[created(json!("business"))]), Ok(Some(known.clone())));
        let founder = Account {
            founders: (
                Some("2026-07-01T14:00:00.000Z".into()),
                Some("2026-08-01T14:00:00.000Z".into()),
            ),
            ..known.clone()
        };
        let history = [
            created(json!("business")),
            event("founders-window-opened", window),
        ];
        assert_eq!(told(&history), Ok(Some(founder)));
        for (what, status) in [("suspended", "suspended"), ("closed", "closed")] {
            let history = [created(json!("business")), event(what, json!({}))];
            let known = Account {
                status: status.into(),
                ..known.clone()
            };
            assert_eq!(told(&history), Ok(Some(known)));
        }
        assert_eq!(told(&[]), Ok(None));
        assert_eq!(told(&[created(Value::Null)]), Ok(None));
        assert_eq!(told(&[created(json!(""))]), Ok(None));
        let odd = [created(json!("business")), event("else", json!({}))];
        assert_eq!(told(&odd), Err(unknown().into()));
    }

    #[test]
    fn a_policy_of_an_account_is_named_by_its_id() {
        let key = "commercial-terms.agreement.acc-01hx";
        assert_eq!(agreement_policy(" acc_01HX "), Ok(key.into()));
        let wrong = Stop::refused("Account ID must start with acc_.");
        assert_eq!(agreement_policy("usr_1"), Err(wrong));
    }
}
