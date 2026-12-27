//! What an order's postage cost its seller, less what they were paid for
//! shipping it. From `net-shipping.ts`.

use std::collections::{BTreeSet, HashMap};

use chase_sets_pricing_repricing_round_planner::ShippingObservation;
use serde::Deserialize;

const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

/// The lines of an order, and what Pricing recorded of its sale, its payout and
/// its shipments. A fact of a kind or shape this port does not know is no order
/// it can read.
#[derive(Debug, Deserialize)]
pub struct Order {
    pub lines: Vec<Line>,
    facts: Vec<OrderFact>,
    postage: Vec<ShipmentFact>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Line {
    line_id: String,
    /// Its stock item.
    sku: Option<String>,
    pub unit_cents: i64,
    pub quantity: i64,
    shipment_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum OrderFact {
    Order(Sale),
    Payout(Payout),
    Package(Package),
    /// Cancelled, refunded or disputed.
    Excluded,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sale {
    seller: String,
    subtotal: i64,
    buyer_shipping: i64,
    lines: usize,
}

#[derive(Debug, Deserialize)]
struct Payout {
    seller: String,
    currency: String,
    shipping: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Package {
    seller: String,
    shipment_id: String,
    /// None when its shipment was planned as several.
    package_id: Option<String>,
    members: Vec<Member>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Member {
    line_id: String,
    quantity: i64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShipmentFact {
    shipment_id: String,
    #[serde(flatten)]
    postage: Postage,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum Postage {
    /// How many packages the shipment was packed in.
    Count {
        count: i64,
    },
    Label {
        label: String,
        cents: i64,
        currency: String,
        version: i64,
    },
    Void {
        version: i64,
    },
    Refund {
        label: String,
        /// Whether the carrier gave the postage back.
        refunded: bool,
    },
    Excluded,
}

impl Order {
    /// `netShipping`, less its split over the lines. None unless the facts agree
    /// on one sale, one payout and one package for each shipment.
    pub fn net_shipping(&self, seller: &str, currency: &str) -> Option<ShippingObservation> {
        let (mut sale, mut payout, mut packages) = (None, None, Vec::new());
        for fact in &self.facts {
            match fact {
                OrderFact::Order(own) if own.seller == seller && sale.is_none() => sale = Some(own),
                OrderFact::Payout(own) if own.seller == seller && payout.is_none() => {
                    payout = Some(own);
                }
                OrderFact::Package(own) if own.seller == seller => packages.push(own),
                _ => return None,
            }
        }
        let (sale, payout) = (sale?, payout?);
        let subtotal: i128 = self
            .lines
            .iter()
            .map(|line| i128::from(line.unit_cents) * i128::from(line.quantity))
            .sum();
        let shipments: BTreeSet<_> = self.lines.iter().map(|line| &line.shipment_id).collect();
        let unknown = |line: &Line| line.unit_cents <= 0 || is_empty(line.sku.as_deref());
        if payout.currency != currency
            || !(0..=sale.buyer_shipping).contains(&payout.shipping)
            || self.lines.len() != sale.lines
            || self.lines.iter().any(unknown)
            || subtotal != i128::from(sale.subtotal)
            || packages.len() != shipments.len()
        {
            return None;
        }

        let mut labelled = HashMap::new();
        for ShipmentFact {
            shipment_id,
            postage,
        } in &self.postage
        {
            if let Postage::Label { label, .. } = postage
                && *labelled.entry(label).or_insert(shipment_id) != shipment_id
            {
                return None;
            }
        }
        let mut net_cents = -payout.shipping;
        for shipment_id in shipments {
            // There are as many packages as shipments, so this is its only one.
            let package = packages
                .iter()
                .find(|own| own.shipment_id == *shipment_id)?;
            let mut lines = self
                .lines
                .iter()
                .filter(|line| line.shipment_id == *shipment_id);
            let packed = |line: &Line| {
                let mut members = package.members.iter();
                members.any(|own| own.line_id == line.line_id && own.quantity == line.quantity)
            };
            if is_empty(package.package_id.as_deref())
                || lines.clone().count() != package.members.len()
                || !lines.all(packed)
            {
                return None;
            }
            let facts = self
                .postage
                .iter()
                .filter(|fact| fact.shipment_id == *shipment_id);
            net_cents += postage_cents(facts.map(|fact| &fact.postage), currency)?;
        }
        Some(ShippingObservation {
            subtotal: sale.subtotal,
            net_cents,
        })
    }
}

fn is_empty(id: Option<&str>) -> bool {
    id.is_none_or(str::is_empty)
}

/// `postageCents`: what the labels of a shipment cost, less those refunded. None
/// unless exactly one label can be on its package.
fn postage_cents<'a>(facts: impl Iterator<Item = &'a Postage>, currency: &str) -> Option<i64> {
    let mut labels = HashMap::new();
    let mut refunds = HashMap::new();
    let (mut last_void, mut last_purchase) = (0, 0);
    for fact in facts {
        match fact {
            Postage::Count { count: 1 } => {}
            Postage::Count { .. } | Postage::Excluded => return None,
            Postage::Void { version } => last_void = last_void.max(*version),
            Postage::Label {
                label,
                cents,
                currency: own,
                version,
            } => {
                last_purchase = last_purchase.max(*version);
                if label.is_empty()
                    || own != currency
                    || !(1..=MAX_SAFE_INTEGER).contains(cents)
                    || labels
                        .insert(label, *cents)
                        .is_some_and(|before| before != *cents)
                {
                    return None;
                }
            }
            Postage::Refund { label, refunded } => {
                let before = refunds.insert(label, *refunded);
                if before.is_some_and(|before| before != *refunded) {
                    return None;
                }
            }
        }
    }
    let refunded = |label: &String| refunds.get(label) == Some(&true);
    // A void does not name its label, so only a later purchase is on the package.
    // A refund still pending could be of either of two labels.
    if last_purchase <= last_void
        || refunds.keys().any(|label| !labels.contains_key(label))
        || labels.len() > refunds.len() + 1
        || labels.keys().all(|label| refunded(label))
    {
        return None;
    }
    let kept = labels.iter().filter(|(label, _)| !refunded(label));
    Some(kept.map(|(_, cents)| cents).sum())
}
