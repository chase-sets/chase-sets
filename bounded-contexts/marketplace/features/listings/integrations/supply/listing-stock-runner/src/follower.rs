//! The parts of `MarketplaceListingState` a raise reads that a reconciliation
//! does not.
use crate::Stop;
use chase_sets_projection_runner::Fact;
use serde_json::{Map, Value, json};

/// `purchaseLimits`, each no more than the next that is set.
const LIMITS: [&str; 3] = [
    "maxUnitsPerOrder",
    "maxUnitsPerDay",
    "maxUnitsPerCustomerAccount",
];

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Follower {
    /// `followsStock`: the listing offers everything in stock.
    pub follows: bool,
    item: Value,
    price: Value,
    locks: Value,
    limits: Value,
}

impl Follower {
    /// `evolveMarketplaceListing` over a stream the supply runner's fold also
    /// checks. `None` for a listing that was never created.
    pub fn fold(history: &[Fact]) -> Result<Option<Self>, Stop> {
        let mut state: Option<Self> = None;
        for event in history {
            let data = &event.payload;
            let kind = event.kind.strip_prefix("marketplace.listing.");
            if kind == Some("created") {
                state = Some(Self {
                    follows: follows(data)?.unwrap_or(false),
                    item: data["inventoryItemId"].clone(),
                    price: data["priceAmount"].clone(),
                    locks: data["feeLocks"].clone(),
                    limits: match &data["purchaseLimits"] {
                        // `initialMarketplaceListingState.purchaseLimits`.
                        Value::Null => LIMITS.iter().map(|name| (*name, Value::Null)).collect(),
                        limits => limits.clone(),
                    },
                });
                continue;
            }
            let Some(state) = state.as_mut() else {
                continue;
            };
            match kind {
                Some("price-updated") => {
                    state.price = data["priceAmount"].clone();
                    state.locks = data["feeLocks"].clone();
                }
                Some("purchase-limits-updated") => state.limits = data["purchaseLimits"].clone(),
                Some("quantity-cap-updated") => {
                    state.follows = follows(data)?.unwrap_or(state.follows);
                    state.locks = data["feeLocks"].clone();
                    if !data["purchaseLimits"].is_null() {
                        state.limits = data["purchaseLimits"].clone();
                    }
                }
                _ => {}
            }
        }
        Ok(state)
    }

    /// `inventoryItemId`, none where it is empty.
    pub fn item(&self) -> Option<&str> {
        self.item.as_str().filter(|item| !item.is_empty())
    }

    /// The fee lock of each unit it offers, the newest last.
    pub fn locks(&self) -> Result<&[Value], Stop> {
        self.locks.as_array().map(Vec::as_slice).ok_or(Stop::Poison)
    }

    /// `purchaseLimits`, as its seller typed them.
    pub fn limits(&self) -> &Value {
        &self.limits
    }

    /// The price added units are quoted at, which the incumbent requires.
    pub fn price(&self) -> Result<&str, Stop> {
        let price = self.price.as_str().filter(|price| !price.is_empty());
        price.ok_or(Stop::Poison)
    }

    /// `UpdateListingQuantityCap` from `cap` to `raised`, whose added units take
    /// `tranche`. The units already listed keep their own. More than a listing's page can store is refused.
    pub fn raise(&self, cap: i64, raised: i64, tranche: Value) -> Result<Value, Stop> {
        if raised > i64::from(i32::MAX) {
            return Err(Stop::Poison);
        }
        let limits = limits(&self.limits, raised)?;
        let mut locks = self.locks.as_array().ok_or(Stop::Poison)?.clone();
        let units = locks.iter().map(|lock| whole(&lock["unitCount"]));
        // `resizeMarketplaceListingFeeLocks` refuses a tranche that does not make
        // up the difference.
        if units.sum::<Option<i64>>().ok_or(Stop::Stall)? != cap {
            return Err(Stop::Poison);
        }
        let terms = &tranche["terms"];
        let mut data = json!({
            "quantityCap": raised,
            "purchaseLimits": limits,
            "marketplaceSalesFeeUnitAmount": tranche["marketplaceSalesFeeUnitAmount"],
            "sellerNetUnitAmount": tranche["sellerNetUnitAmount"],
            "shippingAllowancePercentageBps": terms["shippingAllowancePercentageBps"],
            "termsScheduleId": terms["termsScheduleId"],
            "termsAgreementId": terms["termsAgreementId"],
            "termsResolvedAt": terms["termsResolvedAt"],
            "feeQuoteFingerprint": tranche["feeQuoteFingerprint"],
        });
        locks.push(tranche);
        data["feeLocks"] = Value::Array(locks);
        Ok(data)
    }
}

fn follows(data: &Value) -> Result<Option<bool>, Stop> {
    match &data["followsStock"] {
        Value::Null => Ok(None),
        Value::Bool(follows) => Ok(Some(*follows)),
        _ => Err(Stop::Stall),
    }
}

/// A whole number, as `Number.isInteger` has it.
fn whole(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= f64::from(i32::MAX)).then_some(number as i64)
}

/// `normalizePurchaseLimits`.
fn limits(stored: &Value, cap: i64) -> Result<Value, Stop> {
    let mut limits = Map::new();
    let mut set = Vec::new();
    for name in LIMITS {
        let limit = match &stored[name] {
            Value::Null => None,
            value => {
                let limit = whole(value).filter(|n| (1..=cap).contains(n));
                Some(limit.ok_or(Stop::Poison)?)
            }
        };
        set.extend(limit);
        limits.insert(name.into(), limit.into());
    }
    if !set.is_sorted() {
        return Err(Stop::Poison);
    }
    Ok(Value::Object(limits))
}
