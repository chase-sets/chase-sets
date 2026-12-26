//! A listing's last sold price, from `domain/last-sold.ts`.

use std::collections::HashSet;

use serde::Serialize;

use crate::{Result, anchors::Missing, input::RecentSale, market::InputState, money};

/// How many sales it takes, each to a different buyer.
const SALES: usize = 3;

/// A sale that a last sold price counts.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CountedSale {
    pub amount: String,
    pub sold_at: String,
}

pub(crate) struct LastSold {
    pub amount: String,
    pub sales: Vec<CountedSale>,
}

impl LastSold {
    /// `resolveLastSold`: the middle price of the newest sales to different buyers,
    /// from sales ordered newest first. The seller's own sales and purchases do not
    /// count.
    pub(crate) fn resolve(
        recent: &[RecentSale],
        seller: &str,
        currency: &str,
    ) -> Result<Result<Self, Missing>> {
        let others = || {
            recent
                .iter()
                .filter(|sale| sale.seller_account_id != seller && sale.buyer_account_id != seller)
        };
        let mut buyers = HashSet::new();
        let counted: Vec<_> = others()
            .filter(|sale| sale.currency_code.as_deref() == Some(currency))
            .filter(|sale| buyers.insert(&sale.buyer_account_id))
            .take(SALES)
            .collect();
        if counted.len() == SALES {
            let mut ordered = counted
                .iter()
                .map(|sale| Ok((money::cents(&sale.amount)?, &sale.amount)))
                .collect::<Result<Vec<_>>>()?;
            ordered.sort_by_key(|(cents, _)| *cents);
            return Ok(Ok(Self {
                amount: ordered[SALES / 2].1.clone(),
                sales: counted
                    .iter()
                    .map(|sale| CountedSale {
                        amount: sale.amount.clone(),
                        sold_at: sale.sold_at.clone(),
                    })
                    .collect(),
            }));
        }
        let unknown = |sale: &RecentSale| sale.currency_code.as_deref().is_none_or(str::is_empty);
        Ok(Err(if others().next().is_none() {
            InputState::Absent.into()
        } else if others().any(unknown) {
            InputState::CurrencyIncomplete.into()
        } else if others().any(|sale| sale.currency_code.as_deref() != Some(currency)) {
            InputState::CurrencyMismatch.into()
        } else {
            Missing {
                state: InputState::Absent,
                reason: Some("too-few-sales"),
            }
        }))
    }
}
