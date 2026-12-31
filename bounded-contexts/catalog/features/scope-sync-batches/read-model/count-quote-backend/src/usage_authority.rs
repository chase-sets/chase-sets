//! The retained Scrydex usage authority: the most conservative view of every usage
//! response retained for the latest known billing period, as the incumbent's
//! domain/scrydex-usage-authority.ts folds it. One summary row per account slot is
//! rewritten under the headroom lock in the transaction that retains each usage
//! observation; readers fold any history the summary has not yet folded.

use std::future::Future;

use serde_json::{
    Value, from_str, json,
    value::{RawValue, to_raw_value},
};

use crate::{
    billing_period::{BillingPeriod, billing_period},
    count_fingerprint,
    fingerprint::Fields,
    preparation::{SAFE_INTEGER, bounded_integer},
    schema::{instant_millis, one_of, shape, string},
};

pub const USAGE_AUTHORITY_SQL: &str = "SELECT payload,folded_through::text AS folded_through FROM catalog_scope_sync_count_usage_authority WHERE account_slot=$1";

pub const USAGE_HISTORY_SQL: &str = "SELECT h.position::text AS history_position,h.event_id,h.payload,h.recorded_at
      FROM catalog_scope_sync_count_history h
      WHERE h.account_slot=$1 AND h.event_kind='usage' AND h.position > $2::bigint ORDER BY h.position";

pub const USAGE_AUTHORITY_UPSERT_SQL: &str = "INSERT INTO catalog_scope_sync_count_usage_authority (account_slot,payload,folded_through,updated_at)
          VALUES ($1,$2::jsonb,$3::bigint,$4::timestamptz)
          ON CONFLICT (account_slot) DO UPDATE SET payload=EXCLUDED.payload,folded_through=EXCLUDED.folded_through,
            updated_at=EXCLUDED.updated_at";

/// The retained summary for one account slot.
pub struct UsageAuthorityRow {
    pub payload: Box<RawValue>,
    /// The last folded history position, as the decimal text of a bigint.
    pub folded_through: String,
}

/// One retained usage observation after the summary's position.
pub struct UsageHistoryRow {
    /// The history position, as the decimal text of a bigint.
    pub history_position: String,
    pub payload: Box<RawValue>,
    /// The database timestamp decoded to the Date.toISOString wire.
    pub recorded_at: String,
}

pub struct UsageAuthorityQuery<'a>(pub(crate) &'a str);
pub struct UsageHistoryQuery<'a>(pub(crate) &'a str, pub(crate) String);
pub struct UsageAuthorityWrite<'a> {
    slot: &'a str,
    payload: Box<RawValue>,
    folded_through: String,
    updated_at: String,
}

impl UsageAuthorityQuery<'_> {
    pub fn bindings(&self) -> [&str; 1] {
        [self.0]
    }
}

impl UsageHistoryQuery<'_> {
    /// The second binding is the bigint position as decimal text.
    pub fn bindings(&self) -> [&str; 2] {
        [self.0, &self.1]
    }
}

impl UsageAuthorityWrite<'_> {
    /// The slot, the JSON payload text, the bigint position as decimal text and
    /// the ISO update time.
    pub fn bindings(&self) -> [&str; 4] {
        [
            self.slot,
            self.payload.get(),
            &self.folded_through,
            &self.updated_at,
        ]
    }
}

/// The two reads every authority reader makes, in one session.
pub trait UsageAuthorityReads<E> {
    fn usage_authority_row(
        &mut self,
        query: UsageAuthorityQuery<'_>,
    ) -> impl Future<Output = Result<Option<UsageAuthorityRow>, E>>;

    fn usage_history_after(
        &mut self,
        query: UsageHistoryQuery<'_>,
    ) -> impl Future<Output = Result<Vec<UsageHistoryRow>, E>>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Instant {
    pub(crate) text: String,
    pub(crate) millis: i64,
}

impl Instant {
    pub(crate) fn parse(text: &str) -> Option<Self> {
        Some(Self {
            millis: instant_millis(text)?,
            text: text.to_owned(),
        })
    }

    fn from_raw(raw: &RawValue) -> Option<Self> {
        Self::parse(&string(raw)?)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Period {
    pub(crate) starts_at: Instant,
    pub(crate) ends_at: Instant,
}

/// The incumbent's ScrydexUsageAuthority.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct UsageAuthority {
    pub(crate) period: Option<Period>,
    pub(crate) resets_at: Option<Instant>,
    pub(crate) allowance: Option<u64>,
    remaining: Option<u64>,
    consumed: Option<u64>,
    pub(crate) overage: u64,
    pub(crate) checked_at: Option<Instant>,
    failed_at: Option<Instant>,
}

impl UsageAuthority {
    pub(crate) const EMPTY: Self = Self {
        period: None,
        resets_at: None,
        allowance: None,
        remaining: None,
        consumed: None,
        overage: 0,
        checked_at: None,
        failed_at: None,
    };

    /// The incumbent's strict retained schema; anything else is unreadable.
    pub(crate) fn parse(raw: &RawValue) -> Option<Self> {
        let fields: Fields<'_> = from_str(raw.get()).ok()?;
        if !shape(
            &fields,
            &[
                "period",
                "resetsAt",
                "allowance",
                "remaining",
                "consumed",
                "overage",
                "checkedAt",
                "failedAt",
            ],
            &[],
        ) {
            return None;
        }
        let instant = |name: &str| {
            let raw = fields[name];
            if raw.get() == "null" {
                Some(None)
            } else {
                Instant::from_raw(raw).map(Some)
            }
        };
        let credits = |name: &str| {
            let raw = fields[name];
            if raw.get() == "null" {
                Some(None)
            } else {
                bounded_integer(raw, 0, SAFE_INTEGER).map(Some)
            }
        };
        let period = if fields["period"].get() == "null" {
            None
        } else {
            let period: Fields<'_> = from_str(fields["period"].get()).ok()?;
            if !shape(&period, &["startsAt", "endsAt"], &[]) {
                return None;
            }
            Some(Period {
                starts_at: Instant::from_raw(period["startsAt"])?,
                ends_at: Instant::from_raw(period["endsAt"])?,
            })
        };
        Some(Self {
            period,
            resets_at: instant("resetsAt")?,
            allowance: credits("allowance")?,
            remaining: credits("remaining")?,
            consumed: credits("consumed")?,
            overage: bounded_integer(fields["overage"], 0, SAFE_INTEGER)?,
            checked_at: instant("checkedAt")?,
            failed_at: instant("failedAt")?,
        })
    }

    pub(crate) fn to_json(&self) -> Value {
        json!({
            "period": self.period_json(),
            "resetsAt": self.resets_at.as_ref().map(|value| &value.text),
            "allowance": self.allowance,
            "remaining": self.remaining,
            "consumed": self.consumed,
            "overage": self.overage,
            "checkedAt": self.checked_at.as_ref().map(|value| &value.text),
            "failedAt": self.failed_at.as_ref().map(|value| &value.text),
        })
    }

    fn period_json(&self) -> Value {
        self.period.as_ref().map_or(
            Value::Null,
            |period| json!({ "startsAt": period.starts_at.text, "endsAt": period.ends_at.text }),
        )
    }

    /// What the provider said is left at the least. Contradictory evidence leaves
    /// none known; any overage leaves zero.
    pub(crate) fn balance(&self) -> Option<u64> {
        if self.overage > 0 {
            return Some(0);
        }
        let bound = i128::from(self.remaining?)
            .min(i128::from(self.allowance?) - i128::from(self.consumed?));
        u64::try_from(bound).ok()
    }

    /// The period gate's billing period: the held period with the aggregate overage.
    pub(crate) fn billing_period(&self) -> Option<BillingPeriod> {
        let period = self.period.as_ref()?;
        let raw = to_raw_value(&json!({
            "startsAt": period.starts_at.text,
            "endsAt": period.ends_at.text,
            "overageCreditsConsumed": self.overage,
        }))
        .ok()?;
        billing_period(&raw)
    }
}

/// The incumbent's ScrydexUsageObservation, read from a retained usage row.
pub(crate) struct UsageObservation {
    checked: bool,
    remaining: Option<u64>,
    allowance: Option<u64>,
    used: Option<u64>,
    observed_at: Option<Instant>,
    period: Option<(Period, u64)>,
    /// When the read was sent; rows retained before it was recorded omit it.
    pub(crate) attempted_at: Option<Instant>,
}

impl UsageObservation {
    const UNAVAILABLE: Self = Self {
        checked: false,
        remaining: None,
        allowance: None,
        used: None,
        observed_at: None,
        period: None,
        attempted_at: None,
    };

    /// The incumbent store's strict usage row schema.
    pub(crate) fn parse(raw: &RawValue) -> Option<Self> {
        let fields: Fields<'_> = from_str(raw.get()).ok()?;
        if !shape(
            &fields,
            &[
                "remainingCredits",
                "totalCredits",
                "observedAt",
                "attemptState",
            ],
            &["usedCredits", "billingPeriod", "attemptedAt"],
        ) || !one_of(
            fields["attemptState"],
            &["checked", "unavailable", "not-configured"],
        ) {
            return None;
        }
        let nullable = |raw: Option<&&RawValue>, max: u64| match raw {
            None => Some(None),
            Some(raw) if raw.get() == "null" => Some(None),
            Some(raw) => bounded_integer(raw, 0, max).map(Some),
        };
        let observed = fields["observedAt"];
        let period = match fields
            .get("billingPeriod")
            .filter(|raw| raw.get() != "null")
        {
            None => None,
            Some(raw) => {
                let parsed = billing_period(raw)?;
                Some((
                    Period {
                        starts_at: Instant::parse(&parsed.starts_at)?,
                        ends_at: Instant::parse(&parsed.ends_at)?,
                    },
                    parsed.overage_credits_consumed,
                ))
            }
        };
        Some(Self {
            checked: one_of(fields["attemptState"], &["checked"]),
            remaining: nullable(fields.get("remainingCredits"), i32::MAX as u64)?,
            allowance: nullable(fields.get("totalCredits"), i32::MAX as u64)?,
            used: nullable(fields.get("usedCredits"), SAFE_INTEGER)?,
            observed_at: if observed.get() == "null" {
                None
            } else {
                Some(Instant::from_raw(observed)?)
            },
            period,
            attempted_at: match fields.get("attemptedAt") {
                None => None,
                Some(raw) => Some(Instant::from_raw(raw)?),
            },
        })
    }
}

fn newest(held: Option<&Instant>, next: &Instant) -> Instant {
    match held {
        Some(held) if next.millis <= held.millis => held.clone(),
        _ => next.clone(),
    }
}

fn least(held: Option<u64>, next: u64) -> u64 {
    held.map_or(next, |held| held.min(next))
}

fn most(held: Option<u64>, next: u64) -> u64 {
    held.map_or(next, |held| held.max(next))
}

/// Folds one retained observation into the authority, as foldScrydexUsage does.
/// attempted_at dates a failed read: a failure's own observedAt is the last
/// successful read, not the failure.
pub(crate) fn fold_usage(
    held: &UsageAuthority,
    observation: &UsageObservation,
    attempted_at: &Instant,
) -> UsageAuthority {
    // A failed read carries only the last success's values, which are not new evidence.
    let Some(observed_at) = observation
        .observed_at
        .as_ref()
        .filter(|_| observation.checked)
    else {
        return UsageAuthority {
            failed_at: Some(newest(held.failed_at.as_ref(), attempted_at)),
            ..held.clone()
        };
    };
    let (remaining, allowance) = (observation.remaining, observation.allowance);
    let period = observation.period.as_ref();
    let consistent = matches!((remaining, allowance), (Some(r), Some(a)) if r <= a);
    let complete = consistent && period.is_some();
    // Reported consumption counts whenever present, whatever else the read omitted.
    let derived = if consistent {
        Some(allowance.unwrap_or(0) - remaining.unwrap_or(0))
    } else {
        None
    };
    let consumed = match (observation.used, derived) {
        (None, derived) => derived,
        (Some(reported), None) => Some(reported),
        (Some(reported), Some(derived)) => Some(reported.max(derived)),
    };
    let overage = period.map_or(0, |(_, overage)| *overage);
    let failed_at = if complete {
        held.failed_at.clone()
    } else {
        Some(newest(held.failed_at.as_ref(), attempted_at))
    };
    if let (Some((period, _)), Some(held_period)) = (period, held.period.as_ref()) {
        if period.ends_at.millis <= held_period.starts_at.millis {
            return UsageAuthority {
                failed_at,
                ..held.clone()
            };
        }
        let resets = held.resets_at.as_ref().unwrap_or(&held_period.ends_at);
        if period.starts_at.millis >= resets.millis {
            return UsageAuthority {
                period: Some(period.clone()),
                resets_at: Some(period.ends_at.clone()),
                allowance,
                remaining,
                consumed,
                overage,
                checked_at: complete.then(|| observed_at.clone()),
                failed_at,
            };
        }
    }
    // The same or an overlapping period, or the first period learned for periodless
    // evidence. The held start stays; the gate's end is the earliest reported, while
    // resets_at keeps the latest so an overlap never brings a reset forward.
    let merged = match (held.period.as_ref(), period) {
        (Some(held_period), Some((period, _)))
            if period.ends_at.millis < held_period.ends_at.millis =>
        {
            Some(Period {
                starts_at: held_period.starts_at.clone(),
                ends_at: period.ends_at.clone(),
            })
        }
        (Some(held_period), _) => Some(held_period.clone()),
        (None, period) => period.map(|(period, _)| period.clone()),
    };
    UsageAuthority {
        period: merged,
        resets_at: match period {
            None => held.resets_at.clone(),
            Some((period, _)) => Some(newest(held.resets_at.as_ref(), &period.ends_at)),
        },
        allowance: allowance.map_or(held.allowance, |next| Some(least(held.allowance, next))),
        remaining: remaining.map_or(held.remaining, |next| Some(least(held.remaining, next))),
        consumed: consumed.map_or(held.consumed, |next| Some(most(held.consumed, next))),
        overage: held.overage.max(overage),
        checked_at: if complete {
            Some(newest(held.checked_at.as_ref(), observed_at))
        } else {
            held.checked_at.clone()
        },
        failed_at,
    }
}

/// The incumbent's scrydexUsageAuthorityView.
pub(crate) struct UsageAuthorityView {
    pub(crate) open: bool,
    pub(crate) balance: Option<u64>,
    pub(crate) fingerprint: String,
}

/// Whether authority is open, the balance it allows, and a fingerprint of the
/// conservative aggregate. The fingerprint carries no timestamps. Contradictory
/// evidence (more consumed than the lowest allowance) leaves no balance; any
/// overage leaves zero.
pub(crate) fn usage_authority_view(
    held: Option<&UsageAuthority>,
) -> Result<UsageAuthorityView, serde_json::Error> {
    let open = held.is_some_and(|held| match (&held.checked_at, &held.failed_at) {
        (None, _) => false,
        (Some(_), None) => true,
        (Some(checked), Some(failed)) => checked.millis > failed.millis,
    });
    let balance = held.and_then(UsageAuthority::balance);
    let fingerprinted = held.map_or(Value::Null, |held| {
        json!({
            "period": held.period_json(),
            "allowance": held.allowance,
            "remaining": held.remaining,
            "consumed": held.consumed,
            "overage": held.overage,
            "open": open,
        })
    });
    Ok(UsageAuthorityView {
        open,
        balance: if open { balance } else { None },
        fingerprint: count_fingerprint(&to_raw_value(&fingerprinted)?)?,
    })
}

/// Folds the history rows after the summary into it, in history order, and
/// returns the authority with the last position folded.
pub(crate) fn fold_history(
    held: UsageAuthority,
    position: String,
    rows: &[UsageHistoryRow],
) -> Option<(UsageAuthority, String)> {
    rows.iter()
        .try_fold((held, position), |(authority, _), row| {
            let observation = UsageObservation::parse(&row.payload);
            // A row retained without its attempt time is dated when it was recorded.
            let attempted_at = match observation
                .as_ref()
                .and_then(|value| value.attempted_at.clone())
            {
                Some(at) => at,
                None => Instant::parse(&row.recorded_at)?,
            };
            let folded = fold_usage(
                &authority,
                observation
                    .as_ref()
                    .unwrap_or(&UsageObservation::UNAVAILABLE),
                &attempted_at,
            );
            Some((folded, row.history_position.clone()))
        })
}

/// A bigint position as PostgreSQL writes its decimal text.
fn position(text: &str) -> Option<String> {
    text.parse::<i64>().ok().map(|value| value.to_string())
}

/// The retained authority caught up with any history it has not folded yet;
/// None when none was retained or it is unreadable, which closes authority.
pub(crate) async fn read_usage_authority<E, R: UsageAuthorityReads<E>>(
    reads: &mut R,
    slot: &str,
) -> Result<Result<Option<UsageAuthority>, InvalidUsageHistory>, E> {
    let Some(row) = reads.usage_authority_row(UsageAuthorityQuery(slot)).await? else {
        return Ok(Ok(None));
    };
    let (Some(held), Some(through)) = (
        UsageAuthority::parse(&row.payload),
        position(&row.folded_through),
    ) else {
        return Ok(Ok(None));
    };
    let history = reads
        .usage_history_after(UsageHistoryQuery(slot, through.clone()))
        .await?;
    Ok(fold_history(held, through, &history)
        .map(|(authority, _)| Some(authority))
        .ok_or(InvalidUsageHistory))
}

/// A history row whose recording time is not an instant: the database or its
/// decoder is not the one the incumbent reads, so nothing is decided from it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InvalidUsageHistory;

/// The summary to write after appending an observation: the stored summary
/// caught up, or the whole history refolded when it is missing or unreadable.
pub(crate) fn next_usage_authority_write<'a>(
    slot: &'a str,
    folded: (UsageAuthority, String),
    updated_at: String,
) -> Result<UsageAuthorityWrite<'a>, serde_json::Error> {
    Ok(UsageAuthorityWrite {
        slot,
        payload: to_raw_value(&folded.0.to_json())?,
        folded_through: folded.1,
        updated_at,
    })
}

/// The stored summary's starting point for a writer: the summary and its
/// position, or the empty authority from position 0 when it is missing or unreadable.
pub(crate) fn writer_start(row: Option<&UsageAuthorityRow>) -> (UsageAuthority, String) {
    row.and_then(|row| {
        Some((
            UsageAuthority::parse(&row.payload)?,
            position(&row.folded_through)?,
        ))
    })
    .unwrap_or_else(|| (UsageAuthority::EMPTY, "0".to_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view_json(view: &UsageAuthorityView) -> Value {
        json!({ "open": view.open, "balance": view.balance, "fingerprint": view.fingerprint })
    }

    #[test]
    fn shared_incumbent_usage_authority_folds() {
        let fixtures: Value =
            from_str(include_str!("../tests/usage-authority-cases.json")).unwrap();
        assert_eq!(UsageAuthority::EMPTY.to_json(), fixtures["initial"]);
        assert_eq!(
            view_json(&usage_authority_view(None).unwrap()),
            fixtures["closedNull"]
        );
        for case in fixtures["cases"].as_array().unwrap() {
            let name = &case["name"];
            let folded = case["steps"].as_array().unwrap().iter().fold(
                UsageAuthority::EMPTY,
                |held, step| {
                    let observation =
                        UsageObservation::parse(&to_raw_value(&step["observation"]).unwrap())
                            .unwrap_or_else(|| panic!("{name}: unreadable observation"));
                    let attempted_at =
                        Instant::parse(step["attemptedAt"].as_str().unwrap()).unwrap();
                    fold_usage(&held, &observation, &attempted_at)
                },
            );
            assert_eq!(folded.to_json(), case["authority"], "{name}");
            let reparsed = UsageAuthority::parse(&to_raw_value(&case["authority"]).unwrap())
                .unwrap_or_else(|| panic!("{name}: unreadable authority"));
            assert_eq!(reparsed, folded, "{name}");
            assert_eq!(
                view_json(&usage_authority_view(Some(&folded)).unwrap()),
                case["view"],
                "{name}"
            );
        }
    }
}
