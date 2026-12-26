//! Whether a connector's Live export shows the stock that a seller's cutover
//! counted (`verifyCutoverShadow` of read-model/cutover.ts).
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// How many differences a baseline keeps.
pub const KEPT: usize = 50;

/// An item in the seller's stock, with their SKUs that name its product and no
/// other.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Holding {
    pub skus: Vec<String>,
    pub product: Option<String>,
    pub available: i64,
}

/// A row of the export.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Shown {
    /// The seller's own, which a Live export has none of.
    pub sku: Option<String>,
    /// TCGplayer's.
    pub listing: Option<String>,
    /// The Product that TCGplayer's resolved to.
    pub product: Option<String>,
    pub quantity: i64,
}

/// `normalizeInventoryImportSellerSku`.
pub fn plain_sku(sku: &str) -> String {
    js::trim(sku).to_lowercase()
}

/// What the export shows otherwise than the stock, in the order it is found. A
/// row without a seller SKU is compared by its Product. `ambiguous` are the plain
/// SKUs that name more than one product.
pub fn drift(export: &[Shown], stock: &[Holding], ambiguous: &HashSet<String>) -> Vec<Value> {
    let mut named: HashMap<String, Vec<usize>> = HashMap::new();
    let mut products: HashMap<&str, Vec<usize>> = HashMap::new();
    for (at, holding) in stock.iter().enumerate() {
        if let Some(product) = holding.product.as_deref() {
            products.entry(product).or_default().push(at);
        }
        for sku in &holding.skus {
            let items = named.entry(plain_sku(sku)).or_default();
            if items.last() != Some(&at) {
                items.push(at);
            }
        }
    }
    let (mut seen, mut matched) = (HashSet::new(), HashSet::<usize>::new());
    let mut drift = Vec::new();
    for row in export {
        let sku = plain_sku(row.sku.as_deref().unwrap_or_default());
        let sku = (!sku.is_empty()).then_some(sku);
        let name = sku.as_deref().or(row.listing.as_deref());
        let product = row.product.as_deref().filter(|id| !id.is_empty());
        let (identity, items) = match (&sku, product) {
            (Some(sku), _) => ((true, sku.clone()), named.get(sku)),
            (None, Some(product)) => ((false, product.to_owned()), products.get(product)),
            (None, None) => {
                drift.push(json!({ "reason": "unresolved", "sku": name }));
                continue;
            }
        };
        if !seen.insert(identity) {
            let sku = row.sku.as_ref().or(row.listing.as_ref());
            drift.push(json!({ "reason": "duplicate", "sku": sku }));
            continue;
        }
        let Some(items) = items else {
            if row.quantity != 0 {
                let known = sku.as_ref().is_some_and(|sku| ambiguous.contains(sku));
                let reason = if known { "ambiguous" } else { "unresolved" };
                drift.push(json!({ "reason": reason, "sku": name }));
            }
            continue;
        };
        if items.iter().any(|at| matched.contains(at)) {
            drift.push(json!({ "reason": "ambiguous", "sku": name }));
            continue;
        }
        matched.extend(items);
        let expected: i64 = items.iter().map(|at| stock[*at].available).sum();
        if expected != row.quantity {
            let available = row.quantity;
            drift.push(json!({ "reason": "quantity", "sku": name, "expected": expected, "available": available }));
        }
    }
    for (at, holding) in stock.iter().enumerate() {
        if holding.available != 0 && !matched.contains(&at) {
            drift.push(json!({ "reason": "missing", "sku": holding.skus.first() }));
        }
    }
    drift
}
