//! Priced lines become orders: one per seller and origin, and one per offer
//! without stock, for each buyer and destination, with the two events
//! `CreateOrder` decides over an empty stream.
use crate::{
    Stop,
    money::Cents,
    plan::{Priced, optional, required},
    rates::Rates,
};
use chase_sets_projection_runner::package_plan::{self, Line, Policy};
use serde_json::{Value, json};
use std::collections::HashMap;

/// `ORDER_PROTECTION_PERCENTAGE_BPS`.
const PROTECTION_BPS: i64 = 100;

/// The orders of one buyer to one destination, which the incumbent creates
/// together.
#[derive(Clone, Debug, PartialEq)]
pub struct Group {
    pub buyer: String,
    pub destination: Value,
    pub drafts: Vec<Draft>,
}

/// One order: a seller's lines from one origin, or one line without stock.
#[derive(Clone, Debug, PartialEq)]
pub struct Draft {
    pub seller: String,
    pub origin: Value,
    pub without_stock: Option<String>,
    pub lines: Vec<Priced>,
}

/// The offers grouped as `createOrdersFromAcceptedOfferBatch` groups them, each
/// group and order in the place of its first offer.
pub fn groups(offers: Vec<Priced>) -> Vec<Group> {
    let mut groups: Vec<Group> = Vec::new();
    for line in offers {
        let found = groups
            .iter()
            .position(|group| group.buyer == line.buyer && group.destination == line.destination);
        let at = found.unwrap_or_else(|| {
            groups.push(Group {
                buyer: line.buyer.clone(),
                destination: line.destination.clone(),
                drafts: Vec::new(),
            });
            groups.len() - 1
        });
        let drafts = &mut groups[at].drafts;
        let same = |draft: &&mut Draft| {
            draft.seller == line.seller
                && draft.origin == line.origin
                && draft.without_stock == line.without_stock
        };
        match drafts.iter_mut().find(same) {
            Some(draft) => draft.lines.push(line),
            None => drafts.push(Draft {
                seller: line.seller.clone(),
                origin: line.origin.clone(),
                without_stock: line.without_stock.clone(),
                lines: vec![line],
            }),
        }
    }
    groups
}

/// The ids minted for an order and each of its lines, and what it reserves.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ids {
    pub order: String,
    pub lines: Vec<String>,
    pub reservations: Vec<Reservation>,
}

/// Units of one item that an order asks Inventory for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reservation {
    pub id: String,
    pub item: String,
    pub quantity: i64,
    /// The hold these units are on already.
    pub hold: Option<String>,
}

/// The fee a buyer pays to have an order's cards checked, and what the order
/// records of it.
#[derive(Clone, Debug, PartialEq)]
pub struct Authenticity {
    pub fee: Cents,
    pub snapshot: Value,
}

/// The units one order takes of one listing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Units {
    pub order: String,
    pub seller: String,
    pub listing: String,
    pub count: i64,
}

impl Units {
    /// Its row for the statement that stores such claims.
    pub fn row(&self, source: &str) -> Value {
        json!({
            "attempt_id": self.order,
            "claim_id": self.order,
            "listing_id": self.listing,
            "source_id": source,
            "seller_account_id": self.seller,
            "units": self.count,
        })
    }
}

/// The units of every order in the group, those of one listing added up, as
/// `storeListingQuantityClaims` merges them.
pub fn units(group: &Group, minted: &[Ids]) -> Result<Vec<Units>, Stop> {
    let mut all: Vec<Units> = Vec::new();
    for (draft, ids) in group.drafts.iter().zip(minted) {
        for line in &draft.lines {
            let same =
                |units: &&mut Units| units.order == ids.order && units.listing == line.listing;
            match all.iter_mut().find(same) {
                Some(units) => {
                    units.count = units.count.checked_add(line.quantity).ok_or(Stop::Shape)?;
                }
                None => all.push(Units {
                    order: ids.order.clone(),
                    seller: draft.seller.clone(),
                    listing: line.listing.clone(),
                    count: line.quantity,
                }),
            }
        }
    }
    Ok(all)
}

/// What every order of one source shares.
#[derive(Clone, Debug)]
pub struct Terms {
    pub source_type: &'static str,
    /// The offer, the batch it came in, or the checkout.
    pub source: String,
    pub option: &'static str,
    pub authenticity: Option<Authenticity>,
    pub policy: Policy,
    pub rates: Rates,
    pub now: String,
    /// Catalog's known printing labels, read once before capacity is claimed.
    pub card_variants: HashMap<String, String>,
}

/// `calculateOrderFulfillmentEconomics`: the allowance pays the protection
/// first, then the postage. The buyer pays what is over it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Economics {
    pub allowance: Cents,
    pub overage: Cents,
    pub protection: Cents,
    pub protection_allowance: Cents,
    pub protection_overage: Cents,
    pub charge: Cents,
}

/// What one order's items cost, and to ship them in a package of their own.
#[derive(Clone, Debug, PartialEq)]
pub struct Quote {
    pub subtotal: Cents,
    pub package: Value,
    pub postage: Cents,
    pub economics: Economics,
    /// Without an authenticity check.
    pub total: Cents,
}

impl Quote {
    /// A product without a measure throws.
    pub fn of(
        subtotal: Cents,
        allowance_bps: i64,
        lines: &[Line],
        option: &str,
        policy: &Policy,
        rates: &Rates,
    ) -> Result<Self, Stop> {
        if lines.iter().any(|line| line.measure.is_none()) {
            return Err(Stop::Poison);
        }
        let declared = package_plan::money(&subtotal.to_string());
        let package = package_plan::build(&json!(option), declared, policy, lines);
        let postage = rates.quote(option, &package)?;
        let economics = Economics::of(subtotal, postage, allowance_bps)?;
        Ok(Self {
            subtotal,
            package,
            postage,
            economics,
            total: subtotal.plus(economics.charge)?,
        })
    }
}

impl Economics {
    fn of(subtotal: Cents, postage: Cents, allowance_bps: i64) -> Result<Self, Stop> {
        let limit = subtotal.share_down(allowance_bps)?;
        let protection = subtotal.share_up(PROTECTION_BPS)?;
        let protection_allowance = protection.min(limit);
        let allowance = postage.min(limit.less(protection_allowance)?);
        let overage = postage.less(allowance)?;
        let protection_overage = protection.less(protection_allowance)?;
        Ok(Self {
            allowance,
            overage,
            protection,
            protection_allowance,
            protection_overage,
            charge: overage.plus(protection_overage)?,
        })
    }
}

/// The value every line shares, or none.
fn shared(lines: &[Priced], of: fn(&Priced) -> Option<&str>) -> Option<&str> {
    let first = of(lines.first()?);
    lines
        .iter()
        .all(|line| of(line) == first)
        .then_some(first)
        .flatten()
}

/// The payloads of `ordering.order.created` and
/// `ordering.order.line-item-amounts-published`.
pub fn events(group: &Group, draft: &Draft, ids: &Ids, terms: &Terms) -> Result<[Value; 2], Stop> {
    let lines = &draft.lines;
    if ids.lines.len() != lines.len() {
        return Err(Stop::Shape);
    }
    let seller = required(&draft.seller)?;
    if group.buyer == seller {
        return Err(Stop::Poison);
    }
    let sum = |of: fn(&Priced) -> Cents| Cents::sum(lines.iter().map(of));
    let subtotal = sum(|line| line.total)?;
    let allowance_bps = lines.iter().map(|line| line.allowance_bps).min();
    let allowance_bps = allowance_bps.ok_or(Stop::Shape)?;
    let shipped: Vec<_> = lines.iter().map(shipped).collect();
    let quote = Quote::of(
        subtotal,
        allowance_bps,
        &shipped,
        terms.option,
        &terms.policy,
        &terms.rates,
    )?;
    let economics = &quote.economics;
    let authenticity = terms.authenticity.as_ref();
    let total = quote
        .total
        .plus(authenticity.map(|check| check.fee).unwrap_or_default())?;
    let (fee, net) = (sum(|line| line.fee_total)?, sum(|line| line.net_total)?);
    let payout = net
        .plus(economics.overage)?
        .less(economics.protection_allowance)?;
    let numbered = || lines.iter().zip(&ids.lines);
    let resolved_at = shared(lines, |line| line.resolved_at.as_deref()).unwrap_or(&terms.now);
    let upper = |name: &str| optional(group.destination[name].as_str()).map(str::to_uppercase);
    let created = json!({
        "orderId": ids.order,
        "sourceType": terms.source_type,
        "sourceReferenceId": optional(Some(&terms.source)),
        "buyerAccountId": group.buyer,
        "sellerAccountId": seller,
        "shippingOption": terms.option,
        "itemSubtotalAmount": subtotal,
        "shippingBaseAmount": quote.postage,
        "shippingDiscountAmount": economics.allowance,
        "shippingAllowanceAmount": economics.allowance,
        "shippingOverageAmount": economics.overage,
        "protectionAmount": economics.protection,
        "protectionAllowanceAmount": economics.protection_allowance,
        "protectionOverageAmount": economics.protection_overage,
        "shippingChargeAmount": economics.charge,
        "shippingPlanSnapshot": quote.package,
        "salesTaxAmount": Cents::default(),
        "totalAmount": total,
        // `zeroTaxQuoteResolver`, the only one there is.
        "taxSnapshot": {
            "taxableAmount": Cents::default(),
            "salesTaxAmount": Cents::default(),
            "jurisdictionCountry": upper("country"),
            "jurisdictionState": upper("state"),
            "rateBps": 0,
            "providerName": "ordering-zero-tax",
            "providerQuoteReference": null,
            "quotedAt": terms.now,
        },
        "commercialTermsSnapshot": {
            "marketplaceSalesFeeAmount": fee,
            "marketplaceSalesFeeLines": numbered()
                .map(|(line, id)| fee_line(line, id))
                .collect::<Vec<_>>(),
            "sellerNetAmount": net,
            "sellerItemNetAmount": net,
            "shippingAllowanceAmount": economics.allowance,
            "sellerShippingPayoutAmount": economics.overage,
            "protectionAmount": economics.protection,
            "protectionAllowanceAmount": economics.protection_allowance,
            "protectionOverageAmount": economics.protection_overage,
            "sellerPayoutAmount": payout,
            "shippingAllowancePercentageBps": allowance_bps,
            "shippingRates": terms.rates.snapshot,
            "termsScheduleId": optional(shared(lines, |line| line.schedule.as_deref())),
            "termsAgreementId": optional(shared(lines, |line| line.agreement.as_deref())),
            "termsResolvedAt": required(resolved_at)?,
        },
        "authenticityPlanSnapshot": authenticity.map(|check| &check.snapshot),
        "shippingDestinationSnapshot": group.destination,
        "shippingOriginSnapshot": draft.origin,
        "lines": numbered()
            .map(|(line, id)| {
                let mut line = order_line(line, id);
                if let Some(catalog) = line.get("catalogItemId").and_then(Value::as_str)
                    && let Some(variant) = terms.card_variants.get(catalog)
                {
                    line["cardVariant"] = json!(variant);
                }
                line
            })
            .collect::<Vec<_>>(),
        "reservationRequests": ids.reservations.iter()
            .map(|reservation| json!({
                "reservationRequestId": reservation.id,
                "inventoryItemId": reservation.item,
                "sellerAccountId": seller,
                "quantity": reservation.quantity,
                "holdId": reservation.hold,
            }))
            .collect::<Vec<_>>(),
    });
    let amounts = json!({
        "orderId": ids.order,
        "lineItems": numbered()
            .map(|(line, id)| json!({"lineId": id, "amount": line.total}))
            .collect::<Vec<_>>(),
    });
    Ok([created, amounts])
}

fn shipped(line: &Priced) -> Line {
    Line {
        product: line.product.clone(),
        quantity: line.quantity as f64,
        measure: line.measure.clone(),
    }
}

/// The members a line and its fee record share.
fn fee_line(line: &Priced, id: &str) -> Value {
    json!({
        "lineId": id,
        "unitPriceAmount": line.unit_price,
        "quantity": line.quantity,
        "marketplaceSalesFeePercentageBps": line.fee_bps,
        "marketplaceSalesFeeFixedAmount": line.fee_fixed,
        "marketplaceSalesFeeCapAmount": line.fee_cap,
        "marketplaceSalesFeeUnitAmount": line.fee_unit,
        "marketplaceSalesFeeTotalAmount": line.fee_total,
    })
}

fn order_line(line: &Priced, id: &str) -> Value {
    let mut whole = fee_line(line, id);
    for (name, value) in &line.described {
        whole[name] = value.clone();
    }
    whole["lineTotalAmount"] = json!(line.total);
    whole["sellerNetUnitAmount"] = json!(line.net_unit);
    whole["sellerNetTotalAmount"] = json!(line.net_total);
    whole
}
