use super::{ProjectionError, project};
use futures_util::future::{try_join, try_join3};
use serde_json::{Map, Value};
use std::future::Future;

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum CommercialTermsPolicy {
    MarketplaceSalesFee,
    CheckoutProcessingFee,
}

impl CommercialTermsPolicy {
    pub const fn key(self) -> &'static str {
        match self {
            Self::MarketplaceSalesFee => "commercial-terms.marketplace-sales-fee-schedule",
            Self::CheckoutProcessingFee => "commercial-terms.checkout-processing-fee",
        }
    }
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum SettlementPolicy {
    Clearance,
    PayoutBounds,
    PayoutFee,
}

impl SettlementPolicy {
    pub const fn key(self) -> &'static str {
        match self {
            Self::Clearance => "settlement.clearance-window",
            Self::PayoutBounds => "settlement.payout-bounds",
            Self::PayoutFee => "settlement.payout-fee",
        }
    }
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum PlatformOperationsPolicy {
    RateLimits,
    SupportDeadlines,
}

impl PlatformOperationsPolicy {
    pub const fn key(self) -> &'static str {
        match self {
            Self::RateLimits => "platform-operations.rate-limits",
            Self::SupportDeadlines => "platform-operations.support-deadlines",
        }
    }
}

pub struct FreshPolicyWindow {
    /// The instant supplied to the owning resolver, not a document timestamp.
    pub resolved_at: String,
    /// Current and upcoming values decoded by the owning policy definition.
    pub snapshot: Value,
}

#[derive(Debug, Clone, Eq, PartialEq)]
pub enum OwnerReadError {
    /// Why, for the host's log. It is never told to a caller.
    Unavailable(String),
    /// Only the same client-safe domain failure an incumbent owner exposes.
    /// Do not propagate driver, transport, or internal diagnostics here.
    ValidationFailed(String),
}

/// Owners retain effective-window resolution, decoding and defaults. This
/// capability must read fresh; a cache hit or a generic policy document lookup
/// does not implement this contract.
pub trait OwnedPolicyWindows<K>: Sync {
    fn fresh_window(
        &self,
        policy: K,
        at: &str,
    ) -> impl Future<Output = Result<FreshPolicyWindow, OwnerReadError>> + Send;
}

#[derive(Debug, Eq, PartialEq)]
pub enum PublicPolicyReadError {
    Unavailable {
        policy_key: &'static str,
        why: String,
    },
    ValidationFailed {
        policy_key: &'static str,
        message: String,
    },
    WrongResolvedInstant {
        policy_key: &'static str,
    },
    Projection(ProjectionError),
}

async fn fetch<K: Send, P: OwnedPolicyWindows<K>>(
    owner: &P,
    policy: K,
    policy_key: &'static str,
    at: &str,
) -> Result<(String, Value), PublicPolicyReadError> {
    let window = owner
        .fresh_window(policy, at)
        .await
        .map_err(|error| match error {
            OwnerReadError::Unavailable(why) => {
                PublicPolicyReadError::Unavailable { policy_key, why }
            }
            OwnerReadError::ValidationFailed(message) => PublicPolicyReadError::ValidationFailed {
                policy_key,
                message,
            },
        })?;
    if window.resolved_at != at {
        return Err(PublicPolicyReadError::WrongResolvedInstant { policy_key });
    }
    Ok((policy_key.into(), window.snapshot))
}

/// Read exactly the public roster. The host clock is sampled once, and no
/// request input selects an owner, a policy key, or a resolution instant.
pub async fn read<C, S, O>(
    commercial: &C,
    settlement: &S,
    operations: &O,
    server_now: impl FnOnce() -> String,
) -> Result<Value, PublicPolicyReadError>
where
    C: OwnedPolicyWindows<CommercialTermsPolicy>,
    S: OwnedPolicyWindows<SettlementPolicy>,
    O: OwnedPolicyWindows<PlatformOperationsPolicy>,
{
    use CommercialTermsPolicy::{CheckoutProcessingFee, MarketplaceSalesFee};
    use PlatformOperationsPolicy::{RateLimits, SupportDeadlines};
    use SettlementPolicy::{Clearance, PayoutBounds, PayoutFee};

    let at = server_now();
    let ((sales, processing), (clearance, bounds, fee), (deadlines, limits)) = try_join3(
        try_join(
            fetch(
                commercial,
                MarketplaceSalesFee,
                MarketplaceSalesFee.key(),
                &at,
            ),
            fetch(
                commercial,
                CheckoutProcessingFee,
                CheckoutProcessingFee.key(),
                &at,
            ),
        ),
        try_join3(
            fetch(settlement, Clearance, Clearance.key(), &at),
            fetch(settlement, PayoutBounds, PayoutBounds.key(), &at),
            fetch(settlement, PayoutFee, PayoutFee.key(), &at),
        ),
        try_join(
            fetch(operations, SupportDeadlines, SupportDeadlines.key(), &at),
            fetch(operations, RateLimits, RateLimits.key(), &at),
        ),
    )
    .await?;
    let snapshots = Map::from_iter([sales, processing, clearance, bounds, fee, deadlines, limits]);
    project(&snapshots, &at).map_err(PublicPolicyReadError::Projection)
}

#[cfg(test)]
mod tests;
