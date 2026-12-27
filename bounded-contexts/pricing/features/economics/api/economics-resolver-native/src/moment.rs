use serde_json::{Map, Value, json};
use sha2::Sha256;

use crate::{
    Refused, Request, Resolution, Result,
    cost::{CostBasis, Stock},
    cycle::{Cycle, Margin},
    fact::{MAX_CENTS, begin, cents, finish, hash, money, named},
    instant::Instant,
    overrides::Overrides,
    policy::Policy,
    terms::Terms,
};

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
const REQUEST: Refused = Refused("request");

/// How far one of Pricing's projections had read, and when it last moved.
#[derive(Debug)]
pub(crate) struct Checkpoint {
    pub watermark: String,
    pub observed_at: Instant,
}

/// What every answer at one instant shares.
#[derive(Debug)]
pub(crate) struct Moment {
    pub at: Instant,
    pub policy: Policy,
    pub inventory: Checkpoint,
    pub sales: Checkpoint,
}

/// What every answer for one seller in one currency shares. No terms: they are
/// unavailable.
#[derive(Debug)]
pub(crate) struct Seller {
    terms: Option<Terms>,
    cycle: Cycle,
    overrides: Overrides,
    /// The members of a resolved revision no item changes.
    revision: Sha256,
}

impl Checkpoint {
    /// Of a checkpoint's position and time, or None when it had no row by then.
    pub fn new(key: &str, row: Option<(i64, &str)>) -> Result<Self> {
        let (position, observed_at) = match row {
            Some((position, updated_at)) => (position, Instant::stored(updated_at)),
            None => (0, Instant::parse("1970-01-01T00:00:00Z")),
        };
        let observed_at = observed_at.filter(|_| position >= 0);
        Ok(Self {
            watermark: format!("{key}@{position}"),
            observed_at: observed_at.ok_or(Refused("checkpoint"))?,
        })
    }
}

impl Moment {
    pub fn seller(
        &self,
        (account_id, currency): (&str, &str),
        terms: Option<Terms>,
        cycle: Cycle,
        overrides: Overrides,
    ) -> Result<Seller> {
        let coded = currency.len() == 3 && currency.bytes().all(|byte| byte.is_ascii_lowercase());
        if !named(account_id) || !coded {
            return Err(REQUEST);
        }
        let mut shared = self.sources();
        shared.insert("observations".into(), cycle.material(&self.policy));
        shared.insert("overrides".into(), overrides.material());
        shared.insert("providerIdentity".into(), Value::Null);
        Ok(Seller {
            terms,
            cycle,
            overrides,
            revision: begin(&shared.into()),
        })
    }

    /// The seller is the request's, and the stock its item's row, if it had one
    /// with units left by then.
    pub fn resolve(
        &self,
        seller: &Seller,
        request: &Request,
        stock: Option<&Stock>,
    ) -> Result<Resolution> {
        let price = cents(&request.unit_price).ok_or(REQUEST)?;
        if !named(&request.catalog_item_id)
            || !named(&request.inventory_item_id)
            || !(1..=MAX_SAFE_INTEGER).contains(&request.quantity)
        {
            return Err(REQUEST);
        }
        let currency = &request.currency;
        let cost = CostBasis::of(self, stock, price, currency, request.quantity)?;
        let terms = seller.terms.as_ref().filter(|terms| terms.quote(price));
        let margin = match terms {
            Some(terms) => self
                .margin(terms, price, request.quantity, cost.observed)?
                .ok_or("cost-basis-unavailable"),
            None => Err("terms-unavailable"),
        };
        let cycle = seller.cycle.facts(&self.policy, margin);

        let mut diagnostics = self.sources();
        diagnostics.extend(members([
            ("generatedAt", json!(self.at)),
            ("observedHoldDays", json!(cycle.observed_hold_days)),
            ("capitalCycleDays", json!(cycle.capital_cycle_days)),
            (
                "hurdleStatus",
                json!(if cycle.default_reason.is_some() {
                    "defaulted"
                } else {
                    "derived"
                }),
            ),
            ("hurdleReason", json!(cycle.default_reason)),
        ]));
        let mut facts = members([
            ("costBasisShareOfMarketBps", cost.share),
            ("costBasisCoverageBps", cost.coverage),
            ("costBasisDiscountPerUnitAmount", cost.discount),
            ("turnaroundDays", cycle.turnaround),
            ("dailyReturnHurdle", cycle.hurdle),
        ]);
        let mut answer = members([
            ("accountId", json!(request.account_id)),
            ("channel", marketplace()),
            ("currency", json!(currency)),
            ("effectiveAt", json!(self.at)),
            ("diagnostics", diagnostics.into()),
        ]);
        let revision = if let Some(terms) = terms {
            facts.extend(terms.facts(currency, &self.at));
            facts.extend(self.policy.handling_facts(currency));
            let own = json!({ "request": self.priced(request), "sourceFacts": facts });
            facts = seller.overridden(facts);
            finish(&seller.revision, &own)
        } else {
            facts = seller.overridden(facts);
            answer.insert("reason".into(), json!("terms-unavailable"));
            self.unavailable_revision(seller, request, &facts)
        };
        answer.insert("revision".into(), revision.into());
        answer.insert("facts".into(), facts.into());
        Ok(Resolution {
            resolved: terms.is_some(),
            answer: answer.into(),
        })
    }

    /// `quoteSellerOverhead` as far as `deriveCycleFacts` reads it. None: the
    /// stock's cost is not known well enough.
    fn margin(
        &self,
        terms: &Terms,
        price: i64,
        quantity: i64,
        cost_share: Option<i64>,
    ) -> Result<Option<Margin>> {
        let units = i128::from(quantity);
        let gross = i128::from(price) * units;
        let handling = self.policy.handling.share_capped(price);
        let overhead = (terms.fee.capped(price) + handling) * units;
        if gross > MAX_CENTS || overhead > MAX_CENTS {
            return Err(Refused("amount"));
        }
        Ok(cost_share.map(|share| {
            let unit = price as f64 * share as f64 / 10_000.0 - self.policy.discount as f64;
            Margin {
                net: gross - overhead,
                cost: quantity as f64 * unit,
            }
        }))
    }

    /// The request as a resolved answer's revision covers it.
    fn priced(&self, request: &Request) -> Value {
        json!({
            "accountId": request.account_id,
            "scope": marketplace(),
            "catalogItemId": request.catalog_item_id,
            "inventoryItemId": request.inventory_item_id,
            "currency": request.currency,
            "marketUnitPriceAmount": request.unit_price,
            "quantity": request.quantity,
            "effectiveAt": self.at,
        })
    }

    fn unavailable_revision(
        &self,
        seller: &Seller,
        request: &Request,
        facts: &Map<String, Value>,
    ) -> String {
        hash(&json!({
            "request": {
                "accountId": request.account_id,
                "scope": marketplace(),
                "catalogItemId": request.catalog_item_id,
                "inventoryItemId": request.inventory_item_id,
                "marketUnitPrice": money(&request.unit_price, &request.currency),
                "quantity": request.quantity,
                "effectiveAt": self.at,
            },
            "channel": marketplace(),
            "providerIdentity": null,
            "reason": "terms-unavailable",
            "policy": self.policy,
            "facts": facts,
            "observations": seller.cycle.json(&self.policy),
            "inventoryWatermark": self.inventory.watermark,
            "pricingWatermark": self.sales.watermark,
            "inventoryObservedAt": self.inventory.observed_at,
            "pricingObservedAt": self.sales.observed_at,
            "overrides": seller.overrides.material(),
        }))
    }

    /// How far the sources had read, and how old each was.
    fn sources(&self) -> Map<String, Value> {
        let age = |own: &Checkpoint| (self.at.ms() - own.observed_at.ms()) as f64 / 1_000.0;
        members([
            ("inventoryWatermark", json!(self.inventory.watermark)),
            ("pricingWatermark", json!(self.sales.watermark)),
            ("inventoryObservedAt", json!(self.inventory.observed_at)),
            ("pricingObservedAt", json!(self.sales.observed_at)),
            ("generatedAgeSeconds", json!(0)),
            ("inventorySourceAgeSeconds", json!(age(&self.inventory))),
            ("pricingSourceAgeSeconds", json!(age(&self.sales))),
        ])
    }
}

impl Seller {
    fn overridden(&self, facts: Map<String, Value>) -> Map<String, Value> {
        facts
            .into_iter()
            .map(|(name, fact)| {
                let fact = self.overrides.apply(&name, fact);
                (name, fact)
            })
            .collect()
    }
}

fn marketplace() -> Value {
    json!({ "kind": "native-marketplace" })
}

fn members<const N: usize>(members: [(&str, Value); N]) -> Map<String, Value> {
    members
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value))
        .collect()
}
