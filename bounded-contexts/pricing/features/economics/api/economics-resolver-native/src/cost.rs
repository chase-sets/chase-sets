use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    Refused, Result,
    fact::{cents, fact, hash, money, named},
    instant::Instant,
    moment::Moment,
};

const UNREADABLE: Refused = Refused("stock");

/// A stock item's row of `pricing_inventory_item_inputs`.
#[derive(Debug, Deserialize)]
pub(crate) struct Stock {
    pub item_id: String,
    pub seller_account_id: String,
    pub catalog_catalog_item_id: String,
    pub total_quantity: i64,
    pub acquisition_cost_amount: Option<String>,
    pub acquisition_cost_currency_code: Option<String>,
    pub updated_at: String,
    pub last_stream_version: i64,
}

/// `InventoryCostLot`: Inventory keeps one cost for all of an item's stock.
struct Lot {
    id: String,
    quantity: i64,
    cost: Option<Cost>,
    observed_at: Instant,
    revision: String,
}

struct Cost {
    amount: String,
    cents: i64,
    currency: String,
}

/// `CostBasisFacts`.
pub(crate) struct CostBasis {
    /// What the stock cost of its price in basis points, None where the policy
    /// stands in.
    pub observed: Option<i64>,
    pub share: Value,
    pub coverage: Value,
    pub discount: Value,
}

impl Lot {
    /// `parseCost`.
    fn of(stock: &Stock) -> Result<Self> {
        if !named(&stock.item_id) || stock.total_quantity < 1 || stock.last_stream_version < 1 {
            return Err(UNREADABLE);
        }
        let observed_at = Instant::stored(&stock.updated_at).ok_or(UNREADABLE)?;
        let currency = stock
            .acquisition_cost_currency_code
            .as_deref()
            .filter(|code| code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_alphabetic()));
        let cost = match (&stock.acquisition_cost_amount, currency) {
            (Some(amount), Some(currency)) => Some(Cost {
                amount: amount.clone(),
                cents: cents(amount).ok_or(UNREADABLE)?,
                currency: currency.to_ascii_lowercase(),
            }),
            _ => None,
        };
        let revision = hash(&json!({
            "itemId": stock.item_id,
            "quantity": stock.total_quantity,
            "acquisitionCostAmount": stock.acquisition_cost_amount,
            "acquisitionCostCurrencyCode": stock.acquisition_cost_currency_code,
            "observedAt": observed_at,
            "streamVersion": stock.last_stream_version,
        }));
        Ok(Self {
            id: format!("{}:v{}", stock.item_id, stock.last_stream_version),
            quantity: stock.total_quantity,
            cost,
            observed_at,
            revision,
        })
    }
}

impl CostBasis {
    /// `deriveCostBasisFacts` for `quantity` units at a price in cents.
    pub fn of(
        moment: &Moment,
        stock: Option<&Stock>,
        price: i64,
        currency: &str,
        quantity: i64,
    ) -> Result<Self> {
        let policy = &moment.policy;
        let lot = stock.map(Lot::of).transpose()?;
        let taken = lot.as_ref().map_or(0, |lot| lot.quantity.min(quantity));
        let paid = lot
            .as_ref()
            .and_then(|lot| lot.cost.as_ref())
            .filter(|cost| cost.currency == currency);
        let material: Vec<_> = lot
            .iter()
            .map(|lot| {
                json!({
                    "lotId": lot.id,
                    "quantity": taken,
                    "cost": paid.map(|cost| &cost.amount),
                    "revision": lot.revision,
                })
            })
            .collect();
        let source = json!({
            "kind": "inventory-observation",
            "revision": hash(&json!({
                "inventoryWatermark": moment.inventory.watermark,
                "inventoryObservedAt": moment.inventory.observed_at,
                "material": material,
            })),
        });
        let observed_at = lot
            .as_ref()
            .map_or(&moment.inventory.observed_at, |lot| &lot.observed_at);

        let covered = i128::from(if paid.is_some() { taken } else { 0 });
        let coverage = nearest(covered, i128::from(quantity));
        let observed = paid
            .filter(|_| coverage >= policy.value.minimum_cost_basis_coverage_bps && price > 0)
            .map(|cost| {
                nearest(
                    i128::from(cost.cents) * covered,
                    i128::from(price) * covered,
                )
            })
            .filter(|share| *share <= 10_000);
        let share = match observed {
            Some(share) => fact(share, source.clone(), observed_at),
            None => policy.defaults(
                policy.value.default_cost_basis_share_of_market_bps,
                "cost-basis-unavailable",
            ),
        };
        let discount = money(&policy.value.cost_basis_discount_per_unit_amount, currency);
        Ok(Self {
            observed,
            share,
            coverage: fact(coverage, source, observed_at),
            discount: policy.states(discount),
        })
    }
}

/// A part of a whole in basis points, rounded to the nearest. One too large to
/// hold is far beyond the whole, which is all the caller asks of it.
fn nearest(part: i128, whole: i128) -> i64 {
    i64::try_from((part * 10_000 + whole / 2) / whole).unwrap_or(i64::MAX)
}
