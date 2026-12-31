use std::collections::HashMap;

use serde::Deserialize;
use serde_json::Value;

use crate::{
    Refused, Resolution, Result,
    cost::Stock,
    cycle::{Acquisition, Cycle, Sale},
    fact::{cents, named},
    instant::Instant,
    moment::{Checkpoint, Moment, Seller},
    overrides::{Overrides, stream_id},
    place::Place,
    policy::{Document, Policy},
    terms::{Account, Rates, SCHEDULE_KEY, Terms, agreement_key},
};

/// `economicsInventoryCheckpointKey` and `economicsSalesCheckpointKey`.
pub(crate) const INVENTORY_CHECKPOINT: &str = "pricing-inventory-input-projection:inventory:v3";
pub(crate) const SALES_CHECKPOINT: &str = "pricing-market-trades-projection:ordering:v3";

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
pub(crate) const REQUEST: Refused = Refused("request");

/// A stock item of a seller, and the price to judge it at.
#[derive(Clone, Debug, Deserialize)]
pub struct Request {
    pub account_id: String,
    pub catalog_item_id: String,
    pub inventory_item_id: String,
    pub unit_price: String,
    pub currency: String,
    pub quantity: i64,
}

impl Request {
    /// `parseResolveEconomicsRequest`, but for the place and the time.
    pub fn is_sound(&self) -> bool {
        self.is_of_a_seller() && self.price().is_some()
    }

    pub(crate) fn is_of_a_seller(&self) -> bool {
        let currency = &self.currency;
        let is_coded = currency.len() == 3 && currency.bytes().all(|it| it.is_ascii_lowercase());
        is_coded && named(&self.account_id)
    }

    /// The price in cents, unless something else about the item is wrong.
    pub(crate) fn price(&self) -> Option<i64> {
        let is_item = named(&self.catalog_item_id)
            && named(&self.inventory_item_id)
            && (1..=MAX_SAFE_INTEGER).contains(&self.quantity);
        cents(&self.unit_price).filter(|_| is_item)
    }
}

/// The rows that answer some requests, all read for one instant.
#[derive(Debug, Default, Deserialize)]
pub struct Evidence {
    /// The active documents of the policy, the latest first.
    pub(crate) documents: Vec<Document>,
    /// The position and time of each checkpoint, by its key.
    pub(crate) checkpoints: HashMap<String, (i64, String)>,
    /// By item.
    pub(crate) stock: HashMap<String, Stock>,
    /// By account.
    pub(crate) acquisitions: HashMap<String, Vec<Acquisition>>,
    pub(crate) sales: HashMap<String, Vec<Sale>>,
    pub(crate) accounts: HashMap<String, Account>,
    /// The fee documents in force, by policy key.
    pub(crate) rates: HashMap<String, Vec<Rates>>,
    /// The type and payload of every event of a seller's overrides, by stream.
    pub(crate) overrides: HashMap<String, Vec<(String, Value)>>,
}

impl Evidence {
    /// `createEconomicsRuntime`'s `resolve` of each request at `at`, on the marketplace.
    /// What the requests share is worked out once.
    pub fn resolve(&self, at: &str, requests: &[Request]) -> Vec<Result<Resolution>> {
        self.resolve_in(&Place::marketplace(), at, requests)
    }

    /// `resolve` where the seller sells.
    pub(crate) fn resolve_in(
        &self,
        place: &Place,
        at: &str,
        requests: &[Request],
    ) -> Vec<Result<Resolution>> {
        let moment = match self.moment(at) {
            Ok(moment) => moment,
            Err(refused) => return vec![Err(refused); requests.len()],
        };
        let mut sellers = HashMap::new();
        requests
            .iter()
            .map(|request| {
                if !request.is_of_a_seller() {
                    return Err(REQUEST);
                }
                let (account_id, currency) = (&request.account_id, &request.currency);
                let seller = sellers
                    .entry((account_id, currency))
                    .or_insert_with(|| self.seller(&moment, place, account_id, currency))
                    .as_ref()
                    .map_err(|refused| *refused)?;
                let stock = self.stock.get(&request.inventory_item_id).filter(|own| {
                    own.seller_account_id == request.account_id
                        && own.catalog_catalog_item_id == request.catalog_item_id
                });
                moment.resolve(seller, request, stock)
            })
            .collect()
    }

    fn moment(&self, at: &str) -> Result<Moment> {
        let at = Instant::parse(at).ok_or(REQUEST)?;
        Ok(Moment {
            policy: Policy::in_force(&self.documents, &at)?,
            inventory: self.checkpoint(INVENTORY_CHECKPOINT)?,
            sales: self.checkpoint(SALES_CHECKPOINT)?,
            at,
        })
    }

    fn checkpoint(&self, key: &str) -> Result<Checkpoint> {
        let row = self.checkpoints.get(key);
        Checkpoint::new(key, row.map(|(position, at)| (*position, at.as_str())))
    }

    fn seller(
        &self,
        moment: &Moment,
        place: &Place,
        account_id: &str,
        currency: &str,
    ) -> Result<Seller> {
        let acquisitions = rows(&self.acquisitions, account_id);
        let sales = rows(&self.sales, account_id);
        let history = rows(
            &self.overrides,
            &stream_id(account_id, &place.key, currency),
        );
        Ok(moment.seller(
            place,
            self.terms(account_id, &moment.at),
            Cycle::observe(&moment.policy, &moment.at, acquisitions, sales)?,
            Overrides::replay(account_id, &place.key, currency, history, &moment.at)?,
        ))
    }

    fn terms(&self, account_id: &str, at: &Instant) -> Option<Terms> {
        let agreements = rows(&self.rates, &agreement_key(account_id)?);
        let schedules = rows(&self.rates, SCHEDULE_KEY);
        Terms::resolve(self.accounts.get(account_id)?, schedules, agreements, at)
    }
}

fn rows<'a, T>(all: &'a HashMap<String, Vec<T>>, key: &str) -> &'a [T] {
    all.get(key).map_or(&[], Vec::as_slice)
}
