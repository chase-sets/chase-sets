//! Who pays for a completed refund: `decideRefundLiability` for a refund with a
//! recorded authorization, and how a seller's share is split over the payment's
//! orders. Amounts are cents.
use crate::{Payout, Stop, largest_remainder, unsigned};
use chase_sets_projection_runner::js;
use chase_sets_settlement_fulfillment_source_runner::wallet::amount;
use serde_json::{Map, Value};

/// A refund's recorded authorization, as its row renders it.
#[derive(Clone, Debug, PartialEq)]
pub struct Allocation {
    pub remedy: String,
    pub coverage: Option<String>,
    pub seller: String,
    pub platform: String,
    pub currency: String,
    pub funding: String,
}

impl Allocation {
    pub fn read(row: &Map<String, Value>) -> Result<Self, Stop> {
        Ok(Self {
            remedy: column(row, "remedy_id")?,
            coverage: nullable(row, "coverage_id")?,
            seller: column(row, "seller_funded_amount")?,
            platform: column(row, "platform_funded_amount")?,
            currency: column(row, "currency_code")?,
            funding: column(row, "funding_kind")?,
        })
    }

    /// The coverage it names, unless that is null or empty.
    pub fn named(&self) -> Option<&str> {
        self.coverage.as_deref().filter(|id| !id.is_empty())
    }
}

/// `CoverageReservationState`, without what no branch reads.
#[derive(Clone, Debug, PartialEq)]
pub struct Reservation {
    pub reserved: String,
    pub status: String,
    pub refund: Option<String>,
    pub policy: String,
}

impl Reservation {
    pub fn read(row: &Map<String, Value>) -> Result<Self, Stop> {
        Ok(Self {
            reserved: column(row, "reserved_amount")?,
            status: column(row, "status")?,
            refund: nullable(row, "refund_id")?,
            policy: column(row, "policy_version")?,
        })
    }
}

/// `RefundLiabilityDecision` of a refund that was authorized.
#[derive(Clone, Debug, PartialEq)]
pub enum Decision {
    Allocated {
        seller: i64,
        platform: i64,
        /// This refund consumed its coverage before.
        settled: bool,
        /// What each payout gives back, once `shared`.
        shares: Vec<i64>,
    },
    Quarantined {
        reason: &'static str,
        detail: String,
    },
}

/// `decideRefundLiability` for the completed cents in `currency`.
pub fn decide(
    refund: &str,
    allocation: &Allocation,
    completed: i64,
    currency: &Value,
    reservation: Option<&Reservation>,
) -> Result<Decision, Stop> {
    let quarantined = |reason, detail| Ok(Decision::Quarantined { reason, detail });
    let completed_currency = code(currency.as_str().ok_or(Stop::Poison)?)?;
    let seller = unsigned(&allocation.seller)?;
    let platform = unsigned(&allocation.platform)?;
    let authorized_currency = code(&allocation.currency)?;
    if authorized_currency != completed_currency {
        return quarantined(
            "currency-mismatch",
            format!(
                "Authorized allocation currency {authorized_currency} does not match completed refund currency {completed_currency}."
            ),
        );
    }
    let (seller_amount, platform_amount) = (amount(seller)?, amount(platform)?);
    if seller + platform != completed {
        return quarantined(
            "amount-mismatch",
            format!(
                "Authorized allocation ({seller_amount} + {platform_amount}) does not sum to the completed refund {}.",
                amount(completed)?
            ),
        );
    }
    let allocated = |settled| {
        Ok(Decision::Allocated {
            seller,
            platform,
            settled,
            shares: Vec::new(),
        })
    };
    if platform == 0 {
        return allocated(false);
    }
    let coverage = allocation.coverage.as_deref();
    let Some(coverage) = coverage.filter(|id| !js::trim(id).is_empty()) else {
        return quarantined(
            "coverage-missing",
            "A platform-funded refund requires an approved coverage id.".into(),
        );
    };
    let Some(held) = reservation else {
        return quarantined(
            "coverage-not-reserved",
            format!("Coverage {coverage} has no protection reservation to consume."),
        );
    };
    match held.status.as_str() {
        "settled" if held.refund.as_deref() == Some(refund) => allocated(true),
        "settled" => quarantined(
            "coverage-already-settled",
            format!(
                "Coverage {coverage} is already settled against refund {}.",
                held.refund.as_deref().unwrap_or("unknown")
            ),
        ),
        "reserved" if unsigned(&held.reserved)? == platform => allocated(false),
        "reserved" => quarantined(
            "reservation-mismatch",
            format!(
                "Platform-funded portion {platform_amount} does not equal the reserved coverage amount {}.",
                held.reserved
            ),
        ),
        status => quarantined(
            "coverage-not-reserved",
            format!("Coverage {coverage} is {status} and cannot be consumed."),
        ),
    }
}

impl Decision {
    /// `distributeSellerFundedPortion`: an allocated refund with the sellers' cents
    /// split by what each payout is worth, or quarantined when no payout can take
    /// them.
    pub fn shared(self, payouts: &[Payout]) -> Self {
        let Self::Allocated {
            seller,
            platform,
            settled,
            ..
        } = self
        else {
            return self;
        };
        let weights: Vec<_> = payouts.iter().map(|payout| payout.worth).collect();
        let shares = largest_remainder(seller, &weights);
        if shares.iter().sum::<i64>() != seller {
            let seller = amount(seller).unwrap_or_default();
            return Self::Quarantined {
                reason: "no-seller-exposure",
                detail: format!(
                    "Seller-funded portion {seller} has no seller exposure to post against."
                ),
            };
        }
        Self::Allocated {
            seller,
            platform,
            settled,
            shares,
        }
    }
}
/// `normalizePlatformCoverageCurrencyCode`.
fn code(text: &str) -> Result<String, Stop> {
    let code = js::trim(text).to_lowercase();
    if code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_lowercase()) {
        Ok(code)
    } else {
        Err(Stop::Poison)
    }
}

/// A NOT NULL text column.
fn column(row: &Map<String, Value>, name: &str) -> Result<String, Stop> {
    nullable(row, name)?.ok_or(Stop::Data)
}

fn nullable(row: &Map<String, Value>, name: &str) -> Result<Option<String>, Stop> {
    match row.get(name) {
        Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        _ => Err(Stop::Data),
    }
}
