//! What the help pages say of the policies of other contexts: `features/help/api/public-policy-values.ts`.
//! Which values are public is Public Presence's to say, and what a stored one means its owner's.

use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_commercial_terms_public_fee_windows as fees;
use chase_sets_event_store::{Pool, now};
use chase_sets_native_fresh_policy_window::{ActivePolicyRow, FreshWindow, WindowError};
use chase_sets_platform_public_rate_limit_window as limits;
use chase_sets_platform_support_deadline_window as deadlines;
use chase_sets_public_policy_values::{
    CommercialTermsPolicy, FreshPolicyWindow, OwnedPolicyWindows, OwnerReadError,
    PlatformOperationsPolicy, PublicPolicyReadError, SettlementPolicy, read,
};
use chase_sets_settlement_clearance_window as clearance;
use chase_sets_settlement_payout_policy_windows as payouts;
use http::{HeaderValue, StatusCode, header};
use serde_json::{Value, json};
use std::fmt::Display;

/// The databases of the contexts whose policies are told.
pub struct Owners {
    pub commercial: Commercial,
    pub settlement: Settlement,
    pub operations: Operations,
}

pub struct Commercial(pub Pool);
pub struct Settlement(pub Pool);
pub struct Operations(pub Pool);

/// `GET /policy-values`
pub async fn told(owners: &Owners) -> Result<Answer, Failed> {
    let read = read(
        &owners.commercial,
        &owners.settlement,
        &owners.operations,
        now,
    );
    let why = match read.await {
        Ok(values) => {
            let mut answer = Answer::ok(values);
            let kept = HeaderValue::from_static("no-store");
            answer.headers.push((header::CACHE_CONTROL, kept));
            return Ok(answer);
        }
        Err(PublicPolicyReadError::ValidationFailed { message, .. }) => {
            return Ok(Answer::error(
                StatusCode::BAD_REQUEST,
                "validation_failed",
                &message,
            ));
        }
        Err(PublicPolicyReadError::Unavailable { policy_key, why }) => {
            format!("the policy {policy_key} was not read: {why}")
        }
        Err(PublicPolicyReadError::WrongResolvedInstant { policy_key }) => {
            format!("the policy {policy_key} was read as of another time")
        }
        Err(PublicPolicyReadError::Projection(why)) => {
            format!("a policy lacks a value the help pages tell: {why:?}")
        }
    };
    Err(Failed(why))
}

/// The active documents of one policy, in the order the database gives them.
async fn documents(db: &Pool, sql: &str, key: &str) -> Result<Vec<ActivePolicyRow<Value>>, Failed> {
    let found = rows::all(db, sql, &[Bind::Text(key)]).await?;
    let read = found.into_iter().map(|mut row| {
        let mut time = |column: &str| match row.remove(column) {
            Some(Value::String(at)) => Some(at),
            _ => None,
        };
        let (from, until) = (time("effective_from"), time("effective_until"));
        Ok(ActivePolicyRow {
            value: row.remove("value").unwrap_or_default(),
            effective_from: from.ok_or_else(rows::unread)?,
            effective_until: until,
        })
    });
    read.collect()
}

impl fees::CommercialTermsFeeDocuments for Commercial {
    type Error = Failed;

    async fn select(
        &self,
        read: fees::FeePolicyRead,
    ) -> Result<Vec<ActivePolicyRow<Value>>, Failed> {
        documents(&self.0, read.statement(), read.policy_key()).await
    }
}

impl clearance::SettlementClearanceDocuments for Settlement {
    type Error = Failed;

    async fn select(
        &self,
        read: clearance::ClearanceDocumentsRead,
    ) -> Result<Vec<ActivePolicyRow<Value>>, Failed> {
        documents(&self.0, read.sql(), read.policy_key()).await
    }
}

impl payouts::SettlementPayoutDocuments for Settlement {
    type Error = Failed;

    async fn select(
        &self,
        read: payouts::PayoutPolicyRead,
    ) -> Result<Vec<ActivePolicyRow<Value>>, Failed> {
        documents(&self.0, read.statement(), read.policy_key()).await
    }
}

impl limits::RateLimitPolicyDocuments for Operations {
    type Error = Failed;

    async fn select(
        &self,
        read: limits::RateLimitPolicyRead,
    ) -> Result<Vec<ActivePolicyRow<Value>>, Failed> {
        documents(&self.0, read.statement(), read.policy_key()).await
    }
}

impl deadlines::SupportDeadlineDocuments for Operations {
    type Error = Failed;

    async fn select(
        &self,
        read: deadlines::SupportDeadlineRead,
    ) -> Result<Vec<ActivePolicyRow<Value>>, Failed> {
        documents(&self.0, read.statement(), read.policy_key()).await
    }
}

/// A window as the help pages take it. What an owner refuses is told in its words, but for a value it
/// could not even make a number or a text of (`is_thrown`).
fn window<T, E: Display>(
    read: Result<FreshWindow<T>, WindowError<Failed, E>>,
    value: impl Fn(T) -> Value,
    is_thrown: impl Fn(&E) -> bool,
) -> Result<FreshPolicyWindow, OwnerReadError> {
    let read = read.map_err(|error| match error {
        WindowError::CurrentDecode(error) | WindowError::UpcomingDecode(error)
            if !is_thrown(&error) =>
        {
            OwnerReadError::ValidationFailed(error.to_string())
        }
        WindowError::CurrentRead(Failed(why)) | WindowError::UpcomingRead(Failed(why)) => {
            OwnerReadError::Unavailable(why)
        }
        _ => OwnerReadError::Unavailable("a document of it cannot be read".into()),
    })?;
    let upcoming = read.upcoming.into_iter().map(|next| {
        json!({
            "value": value(next.value),
            "effectiveFrom": next.effective_from,
            "effectiveUntil": next.effective_until,
        })
    });
    let upcoming: Vec<_> = upcoming.collect();
    Ok(FreshPolicyWindow {
        resolved_at: read.resolved_at,
        snapshot: json!({
            "current": {
                "value": value(read.current.value),
                "effectiveFrom": read.current.effective_from,
            },
            "upcoming": upcoming,
        }),
    })
}

impl OwnedPolicyWindows<CommercialTermsPolicy> for Commercial {
    async fn fresh_window(
        &self,
        policy: CommercialTermsPolicy,
        at: &str,
    ) -> Result<FreshPolicyWindow, OwnerReadError> {
        let policy = match policy {
            CommercialTermsPolicy::MarketplaceSalesFee => fees::Policy::Marketplace,
            CommercialTermsPolicy::CheckoutProcessingFee => fees::Policy::Checkout,
        };
        let read = fees::read(self, policy, at).await;
        window(
            read,
            |value| value,
            |error| matches!(error, fees::DecodeError::Coercion),
        )
    }
}

impl OwnedPolicyWindows<SettlementPolicy> for Settlement {
    async fn fresh_window(
        &self,
        policy: SettlementPolicy,
        at: &str,
    ) -> Result<FreshPolicyWindow, OwnerReadError> {
        let policy = match policy {
            SettlementPolicy::PayoutBounds => payouts::Policy::Bounds,
            SettlementPolicy::PayoutFee => payouts::Policy::Fee,
            SettlementPolicy::Clearance => {
                return window(
                    clearance::read_public_clearance_window(self, at).await,
                    |value| {
                        json!({
                            "baseClearanceDays": value.base_clearance_days,
                            "extendedClearanceDays": value.extended_clearance_days,
                            "highValueThresholdAmount": value.high_value_threshold_amount,
                        })
                    },
                    |error| matches!(error, clearance::DecodeError::Coercion),
                );
            }
        };
        let read = payouts::read(self, policy, at).await;
        window(
            read,
            |value| value,
            |error| matches!(error, payouts::DecodeError::Coercion),
        )
    }
}

impl OwnedPolicyWindows<PlatformOperationsPolicy> for Operations {
    async fn fresh_window(
        &self,
        policy: PlatformOperationsPolicy,
        at: &str,
    ) -> Result<FreshPolicyWindow, OwnerReadError> {
        match policy {
            PlatformOperationsPolicy::RateLimits => window(
                limits::read(self, at).await,
                |value| value,
                |error| matches!(error, limits::DecodeError::Coercion),
            ),
            PlatformOperationsPolicy::SupportDeadlines => {
                window(deadlines::read(self, at).await, Value::Object, |error| {
                    matches!(error, deadlines::DecodeError::Coercion)
                })
            }
        }
    }
}
