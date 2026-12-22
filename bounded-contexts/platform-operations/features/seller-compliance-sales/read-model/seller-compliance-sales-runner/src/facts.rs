//! The incumbent's pure rules: which defects a capture or refund carries,
//! when the order's and the payout's money agree, and the sale row the
//! retained facts make.
use crate::Stop;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

type Data = Map<String, Value>;

pub const CAPTURE_ANOMALIES: [&str; 8] = [
    "duplicate-capture-order-id",
    "extra-payout-component",
    "duplicate-payout-component",
    "missing-payout-component",
    "seller-mismatch",
    "currency-invalid",
    "canonical-money-invalid",
    "source-field-missing",
];
pub const REFUND_ANOMALIES: [&str; 9] = [
    "duplicate-refund-order-id",
    "refund-order-membership-invalid",
    "duplicate-refunded-amount-entry",
    "missing-refunded-amount-entry",
    "duplicate-refund-cap-entry",
    "missing-refund-cap-entry",
    "currency-invalid",
    "canonical-money-invalid",
    "source-field-missing",
];
/// `RECONCILIATION_MISMATCH_ORDER`.
pub const MISMATCHES: [&str; 5] = [
    "item-gross-vs-payout-split",
    "shipping-allowance-representation",
    "protection-representation",
    "protection-allowance-representation",
    "protection-overage-representation",
];
/// `CAPTURE_PAYOUT_MONEY_FIELDS`, the order the amounts are kept and bound in.
pub const PAYOUT_FIELDS: [&str; 8] = [
    "marketplaceSalesFeeAmount",
    "sellerItemNetAmount",
    "shippingAllowanceAmount",
    "sellerShippingPayoutAmount",
    "protectionAmount",
    "protectionAllowanceAmount",
    "protectionOverageAmount",
    "sellerPayoutAmount",
];
pub const MEMBERSHIP_INVALID: &str = "refund-order-membership-invalid";
const MISSING: &str = "source-field-missing";
const NOT_CANONICAL: &str = "canonical-money-invalid";
const CURRENCY: &str = "currency-invalid";
/// `CLASSIFICATION_INPUTS_VERSION`.
pub const INPUTS_VERSION: i32 = 1;

/// An order's amounts in `ORDER_MONEY_FIELDS` order: item subtotal, shipping
/// charge, shipping allowance, sales tax, authenticity fee, protection,
/// protection allowance, protection overage and order total.
pub type OrderMoney = [Option<String>; 9];
/// A payout's amounts in `PAYOUT_FIELDS` order, as its record holds them; an
/// absent one is null.
pub type PayoutMoney = [Value; 8];
/// A sale's admitted cents in the row's column order: item gross, shipping
/// charge, sales tax, authenticity fee, protection, protection allowance,
/// protection overage, order total, marketplace sales fee, seller item net,
/// shipping allowance, seller shipping payout and seller payout.
pub type SaleMoney = [i64; 13];

/// `isNonEmptyString`.
pub fn filled(value: Option<&Value>) -> Option<&str> {
    value?.as_str().filter(|text| !text.is_empty())
}

/// `sortedUnique`: the named members of a closed vocabulary, in its order.
fn ordered(found: &[&str], vocabulary: &[&str]) -> Vec<String> {
    vocabulary
        .iter()
        .filter(|name| found.contains(name))
        .map(|name| (*name).to_owned())
        .collect()
}

/// `canonicalCents` of a string: `isCanonicalMoneyAmount`, then
/// `moneyToCents`. At most ten whole digits keeps it at or below
/// `MONEY_AMOUNT_MAX`.
pub fn cents(text: &str) -> Option<i64> {
    let (whole, fraction) = text.split_once('.')?;
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    if !digits(whole)
        || !digits(fraction)
        || fraction.len() != 2
        || whole.len() > 10
        || (whole.len() > 1 && whole.starts_with('0'))
    {
        return None;
    }
    format!("{whole}{fraction}").parse().ok()
}

fn list(value: Option<&Value>) -> Option<&Vec<Value>> {
    value?.as_array()
}

/// `distinctOrderIds`.
pub fn distinct_order_ids(value: Option<&Value>) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for id in list(value).into_iter().flatten() {
        if let Some(id) = filled(Some(id))
            && !ids.iter().any(|seen| seen == id)
        {
            ids.push(id.to_owned());
        }
    }
    ids
}

/// Whether the ids are a non-empty array of non-empty strings.
pub fn whole_order_ids(value: Option<&Value>) -> bool {
    list(value)
        .is_some_and(|ids| !ids.is_empty() && ids.iter().all(|id| filled(Some(id)).is_some()))
}

/// How many of the ids are non-empty strings.
fn declared(value: Option<&Value>) -> usize {
    list(value)
        .into_iter()
        .flatten()
        .filter(|id| filled(Some(id)).is_some())
        .count()
}

/// The records of `entries` that name `order`.
fn entries<'a>(value: Option<&'a Value>, order: &str) -> Vec<&'a Data> {
    list(value)
        .into_iter()
        .flatten()
        .filter_map(Value::as_object)
        .filter(|entry| entry.get("orderId").and_then(Value::as_str) == Some(order))
        .collect()
}

fn currency(data: &Data, found: &mut Vec<&'static str>) {
    match filled(data.get("currencyCode")) {
        None => found.push(MISSING),
        Some("usd") => {}
        Some(_) => found.push(CURRENCY),
    }
}

/// `classifyCaptureAtomicAnomalies`: what the capture event alone decides.
pub fn capture_anomalies(data: &Data) -> Vec<String> {
    let mut found = Vec::new();
    let order_ids = data.get("orderIds");
    if filled(data.get("paymentId")).is_none()
        || filled(data.get("capturedAt")).is_none()
        || !whole_order_ids(order_ids)
        || list(data.get("sellerPayouts")).is_none()
    {
        found.push(MISSING);
    }
    currency(data, &mut found);
    let distinct = distinct_order_ids(order_ids);
    if declared(order_ids) != distinct.len() {
        found.push("duplicate-capture-order-id");
    }
    let payouts = data.get("sellerPayouts");
    let records = || list(payouts).into_iter().flatten();
    for payout in records() {
        let Some(order) = filled(payout.get("orderId")) else {
            continue;
        };
        if !distinct.iter().any(|id| id == order) {
            found.push("extra-payout-component");
        } else if entries(payouts, order).len() > 1 {
            found.push("duplicate-payout-component");
        }
    }
    if distinct.iter().any(|id| entries(payouts, id).is_empty()) {
        found.push("missing-payout-component");
    }
    for payout in records() {
        if filled(payout.get("orderId")).is_none()
            || filled(payout.get("sellerAccountId")).is_none()
        {
            found.push(MISSING);
            continue;
        }
        for field in PAYOUT_FIELDS {
            match filled(payout.get(field)) {
                None => found.push(MISSING),
                Some(amount) if cents(amount).is_none() => found.push(NOT_CANONICAL),
                Some(_) => {}
            }
        }
    }
    ordered(&found, &CAPTURE_ANOMALIES)
}

/// The capture's facts a sale row keeps, so either arrival order completes it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Capture {
    pub occurred_at: Option<String>,
    pub currency: Option<String>,
    pub payout_seller: Option<String>,
    pub payout: Option<PayoutMoney>,
    pub atomic: Vec<String>,
    pub version: Option<i64>,
}

/// The capture's facts for one of its orders. Its payout is kept only when
/// exactly one record names the order (`selectCapturePayout`).
pub fn capture(
    data: &Data,
    order: &str,
    atomic: &[String],
    occurred_at: &str,
    version: i64,
) -> Capture {
    let payout = match entries(data.get("sellerPayouts"), order)[..] {
        [payout] => Some(payout),
        _ => None,
    };
    Capture {
        occurred_at: Some(
            filled(data.get("capturedAt"))
                .unwrap_or(occurred_at)
                .to_owned(),
        ),
        currency: filled(data.get("currencyCode")).map(str::to_owned),
        payout_seller: payout
            .and_then(|payout| filled(payout.get("sellerAccountId")))
            .map(str::to_owned),
        payout: payout.map(|payout| {
            PAYOUT_FIELDS.map(|field| payout.get(field).cloned().unwrap_or_default())
        }),
        atomic: atomic.to_vec(),
        version: Some(version),
    }
}

/// The refund's facts a sale row keeps.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Refund {
    pub total: Option<i64>,
    pub cap: Option<i64>,
    pub observed_at: Option<String>,
    pub anomalies: Vec<String>,
    pub version: Option<i64>,
}

impl Refund {
    /// `invalidateRefundMembership`: a capture that does not name the order.
    pub fn outside_membership(self) -> Self {
        let mut found: Vec<&str> = self.anomalies.iter().map(String::as_str).collect();
        found.push(MEMBERSHIP_INVALID);
        Self {
            total: None,
            cap: None,
            anomalies: ordered(&found, &REFUND_ANOMALIES),
            ..self
        }
    }
}

/// `selectAffectedRefundFact`. `membership` is the captured orders, `None`
/// while no capture of the payment has been seen.
pub fn refund(
    data: &Data,
    order: &str,
    membership: Option<&[String]>,
    occurred_at: &str,
    version: i64,
) -> Refund {
    let mut found = Vec::new();
    let affected = data.get("orderIds");
    let (amounts, caps) = (
        data.get("refundedOrderAmounts"),
        data.get("orderRefundCaps"),
    );
    let refunded_at = filled(data.get("refundedAt"));
    if filled(data.get("paymentId")).is_none()
        || refunded_at.is_none()
        || !whole_order_ids(affected)
        || list(amounts).is_none()
        || list(caps).is_none()
    {
        found.push(MISSING);
    }
    currency(data, &mut found);
    if declared(affected) != distinct_order_ids(affected).len() {
        found.push("duplicate-refund-order-id");
    }
    if membership.is_some_and(|orders| !orders.iter().any(|id| id == order)) {
        found.push(MEMBERSHIP_INVALID);
    }
    let mut amount = |entries: Vec<&Data>, duplicate, missing| match entries[..] {
        [] => {
            found.push(missing);
            None
        }
        [entry] => {
            let Some(text) = filled(entry.get("amount")) else {
                found.push(MISSING);
                return None;
            };
            let value = cents(text);
            if value.is_none() {
                found.push(NOT_CANONICAL);
            }
            value
        }
        _ => {
            found.push(duplicate);
            None
        }
    };
    let total = amount(
        entries(amounts, order),
        "duplicate-refunded-amount-entry",
        "missing-refunded-amount-entry",
    );
    let cap = amount(
        entries(caps, order),
        "duplicate-refund-cap-entry",
        "missing-refund-cap-entry",
    );
    let anomalies = ordered(&found, &REFUND_ANOMALIES);
    let sound = anomalies.is_empty();
    Refund {
        total: total.filter(|_| sound),
        cap: cap.filter(|_| sound),
        observed_at: Some(refunded_at.unwrap_or(occurred_at).to_owned()),
        anomalies,
        version: Some(version),
    }
}
/// What Ordering owns about an order, as its row holds it.
#[derive(Clone, Debug, PartialEq)]
pub struct Order {
    pub seller: Option<String>,
    pub money: OrderMoney,
    pub inputs: Value,
    pub inputs_version: i32,
    /// The created event's stream version; `None` until it is seen.
    pub created: Option<i64>,
    /// The cancelled event's stream version.
    pub cancelled: Option<i64>,
    pub cancelled_at: Option<String>,
}

/// `String(value ?? "")` of a text, number or boolean.
fn text(value: Option<&Value>, name: &'static str) -> Result<String, Stop> {
    Ok(match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(scalar @ (Value::Number(_) | Value::Bool(_))) => js::stringify(scalar),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion(name)),
    })
}

/// `extractClassificationInputs`: one input per line that is a record.
pub fn classification_inputs(lines: Option<&Value>) -> Result<Value, Stop> {
    let mut inputs = Vec::new();
    for line in list(lines)
        .into_iter()
        .flatten()
        .filter_map(Value::as_object)
    {
        let mut options = Vec::new();
        for option in list(line.get("selectedOptions"))
            .into_iter()
            .flatten()
            .filter_map(Value::as_object)
        {
            options.push(json!({
                "dimensionId": text(option.get("dimensionId"), "dimensionId")?,
                "optionId": text(option.get("optionId"), "optionId")?,
            }));
        }
        let graded = match line.get("gradedCard").and_then(Value::as_object) {
            None => Value::Null,
            Some(card) => json!({
                "gradingCompany": text(card.get("gradingCompany"), "gradingCompany")?,
                "grade": text(card.get("grade"), "grade")?,
            }),
        };
        inputs.push(json!({
            "lineId": text(line.get("lineId"), "lineId")?,
            "catalogItemId": text(line.get("catalogItemId"), "catalogItemId")?,
            "productId": text(line.get("productId"), "productId")?,
            "selectedOptions": options,
            "quantity": line.get("quantity").filter(|q| q.is_number()).cloned().unwrap_or(json!(0)),
            "lineTotalAmount": text(line.get("lineTotalAmount"), "lineTotalAmount")?,
            "gradedCard": graded,
        }));
    }
    Ok(Value::Array(inputs))
}

/// The order after `ordering.order.created`: its creation facts replaced, a
/// cancellation already seen kept.
pub fn order_created(data: &Data, existing: Option<&Order>, version: i64) -> Result<Order, Stop> {
    let amount = |field: &str| filled(data.get(field)).map(str::to_owned);
    // Only an explicit null is Ordering's no-fee value; an absent or
    // malformed snapshot leaves the fee missing.
    let fee = match data.get("authenticityPlanSnapshot") {
        Some(Value::Null) => Some("0.00".to_owned()),
        plan => plan
            .and_then(Value::as_object)
            .and_then(|plan| filled(plan.get("feeAmount")))
            .map(str::to_owned),
    };
    Ok(Order {
        seller: amount("sellerAccountId"),
        money: [
            amount("itemSubtotalAmount"),
            amount("shippingChargeAmount"),
            amount("shippingAllowanceAmount"),
            amount("salesTaxAmount"),
            fee,
            amount("protectionAmount"),
            amount("protectionAllowanceAmount"),
            amount("protectionOverageAmount"),
            amount("totalAmount"),
        ],
        inputs: classification_inputs(data.get("lines"))?,
        inputs_version: INPUTS_VERSION,
        created: Some(version),
        cancelled: existing.and_then(|order| order.cancelled),
        cancelled_at: existing.and_then(|order| order.cancelled_at.clone()),
    })
}

/// The order after `ordering.order.cancelled`: only the cancellation moves.
pub fn order_cancelled(
    data: &Data,
    existing: Option<Order>,
    occurred_at: &str,
    version: i64,
) -> Order {
    let kept = existing.unwrap_or(Order {
        seller: None,
        money: Default::default(),
        inputs: json!([]),
        inputs_version: INPUTS_VERSION,
        created: None,
        cancelled: None,
        cancelled_at: None,
    });
    Order {
        // `orderMoneyFromRow`: an order not yet created has no money.
        money: if kept.created.is_some() {
            kept.money
        } else {
            Default::default()
        },
        inputs_version: INPUTS_VERSION,
        cancelled: Some(version),
        cancelled_at: Some(
            filled(data.get("cancelledAt"))
                .unwrap_or(occurred_at)
                .to_owned(),
        ),
        ..kept
    }
}

impl Order {
    /// The write's binds after the order id, up to the lifecycle state.
    pub fn binds(&self) -> Vec<Option<String>> {
        let lifecycle = if self.cancelled_at.is_some() {
            "cancelled-awaiting-capture"
        } else {
            "awaiting-capture"
        };
        let mut binds = vec![self.seller.clone()];
        binds.extend(self.money.iter().cloned());
        binds.extend([
            Some(js::stringify(&self.inputs)),
            Some(self.inputs_version.to_string()),
            self.created.map(|v| v.to_string()),
            self.cancelled.map(|v| v.to_string()),
            self.cancelled_at.clone(),
            Some(lifecycle.to_owned()),
        ]);
        binds
    }
}

/// `admitSaleMoney`'s answer for an order and its payout.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Admission {
    pub order_side: Vec<String>,
    pub mismatches: Vec<String>,
    pub money: Option<SaleMoney>,
}

/// `admitSaleMoney`: every amount present and canonical, the currency usd and
/// every amount both sources state equal. Nothing is inferred.
pub fn admit(
    order: Option<&OrderMoney>,
    payout: Option<&PayoutMoney>,
    currency: Option<&str>,
) -> Admission {
    let (Some(order), Some(payout)) = (order, payout) else {
        return Admission::default();
    };
    let mut found = Vec::new();
    let o = order.each_ref().map(|amount| match amount {
        None => {
            found.push(MISSING);
            None
        }
        Some(amount) => {
            let value = cents(amount);
            if value.is_none() {
                found.push(NOT_CANONICAL);
            }
            value
        }
    });
    let p = payout
        .each_ref()
        .map(|amount| amount.as_str().and_then(cents));
    let order_side = ordered(&found, &CAPTURE_ANOMALIES);
    let refused = Admission {
        order_side,
        ..Admission::default()
    };
    if currency != Some("usd") {
        return refused;
    }
    let (
        [
            Some(gross),
            Some(charge),
            Some(allowance),
            Some(tax),
            Some(fee),
            Some(protection),
            Some(protection_allowance),
            Some(overage),
            Some(total),
        ],
        [
            Some(sales_fee),
            Some(item_net),
            Some(paid_allowance),
            Some(shipping_payout),
            Some(paid_protection),
            Some(paid_protection_allowance),
            Some(paid_overage),
            Some(seller_payout),
        ],
    ) = (o, p)
    else {
        return refused;
    };
    let mismatches: Vec<String> = [
        gross != item_net + sales_fee,
        allowance != paid_allowance,
        protection != paid_protection,
        protection_allowance != paid_protection_allowance,
        overage != paid_overage,
    ]
    .iter()
    .zip(MISMATCHES)
    .filter(|(differs, _)| **differs)
    .map(|(_, name)| name.to_owned())
    .collect();
    let money = mismatches.is_empty().then_some([
        gross,
        charge,
        tax,
        fee,
        protection,
        protection_allowance,
        overage,
        total,
        sales_fee,
        item_net,
        paid_allowance,
        shipping_payout,
        seller_payout,
    ]);
    Admission {
        mismatches,
        money,
        ..refused
    }
}

/// `deriveCaptureAnomalies`. `seller` is the created order's own seller, or
/// `None` while that order has not been seen.
pub fn sale_anomalies(
    atomic: &[String],
    seller: Option<Option<&str>>,
    payout_seller: Option<&str>,
    order_side: &[String],
) -> Vec<String> {
    let mut found: Vec<&str> = atomic
        .iter()
        .chain(order_side)
        .map(String::as_str)
        .collect();
    match (seller, payout_seller) {
        (Some(None), _) => found.push(MISSING),
        (Some(Some(seller)), Some(paid)) if seller != paid => found.push("seller-mismatch"),
        _ => {}
    }
    ordered(&found, &CAPTURE_ANOMALIES)
}

/// A sale row's facts: what `materializeSale` computes and what a stored row
/// holds, in the material columns' order.
#[derive(Clone, Debug, PartialEq)]
pub struct Sale {
    pub seller: Option<String>,
    pub state: String,
    pub occurred_at: Option<String>,
    pub currency: Option<String>,
    pub payout_seller: Option<String>,
    pub payout: PayoutMoney,
    pub money: [Option<i64>; 13],
    pub refunded: Option<i64>,
    pub cap: Option<i64>,
    pub refund_observed_at: Option<String>,
    pub atomic: Vec<String>,
    pub anomalies: Vec<String>,
    pub refund_anomalies: Vec<String>,
    pub mismatches: Vec<String>,
    pub inputs: Value,
    pub inputs_version: i32,
    pub cancelled_at: Option<String>,
    pub created: Option<i64>,
    pub cancelled: Option<i64>,
    pub captured: Option<i64>,
    pub refund_version: Option<i64>,
}

impl Sale {
    /// `materializeSale`.
    pub fn of(order: Option<&Order>, capture: Capture, refund: Refund) -> Self {
        let order = order.filter(|order| order.created.is_some());
        let captured = capture.version.is_some();
        let admission = if captured && order.is_some() {
            admit(
                order.map(|order| &order.money),
                capture.payout.as_ref(),
                capture.currency.as_deref(),
            )
        } else {
            Admission::default()
        };
        let anomalies = if captured {
            sale_anomalies(
                &capture.atomic,
                order.map(|order| order.seller.as_deref()),
                capture.payout_seller.as_deref(),
                &admission.order_side,
            )
        } else {
            Vec::new()
        };
        let money = admission.money.filter(|_| anomalies.is_empty());
        let state = match (captured, order, money) {
            (false, _, _) => "awaiting-capture",
            (true, None, _) => "awaiting-order",
            (true, Some(_), Some(_)) => "captured",
            (true, Some(_), None) => "captured-unreconciled",
        };
        Self {
            seller: order.and_then(|order| order.seller.clone()),
            state: state.to_owned(),
            occurred_at: capture.occurred_at,
            currency: capture.currency,
            payout_seller: capture.payout_seller,
            payout: capture.payout.unwrap_or_default(),
            money: match money {
                None => [None; 13],
                Some(money) => money.map(Some),
            },
            refunded: refund.total,
            cap: refund.cap,
            refund_observed_at: refund.observed_at,
            atomic: capture.atomic,
            anomalies,
            refund_anomalies: refund.anomalies,
            mismatches: admission.mismatches,
            inputs: order.map_or_else(|| json!([]), |order| order.inputs.clone()),
            inputs_version: order.map_or(INPUTS_VERSION, |order| order.inputs_version),
            cancelled_at: order.and_then(|order| order.cancelled_at.clone()),
            created: order.and_then(|order| order.created),
            cancelled: order.and_then(|order| order.cancelled),
            captured: capture.version,
            refund_version: refund.version,
        }
    }

    /// `isCompletedState`.
    pub fn completed(&self) -> bool {
        matches!(self.state.as_str(), "captured" | "captured-unreconciled")
    }

    /// `retainedCaptureFacts`: a row without a payout seller keeps no payout.
    pub fn capture(&self) -> Capture {
        Capture {
            occurred_at: self.occurred_at.clone(),
            currency: self.currency.clone(),
            payout_seller: self.payout_seller.clone(),
            payout: self.payout_seller.is_some().then(|| self.payout.clone()),
            atomic: self.atomic.clone(),
            version: self.captured,
        }
    }

    /// `retainedRefundFacts`.
    pub fn refund(&self) -> Refund {
        Refund {
            total: self.refunded,
            cap: self.cap,
            observed_at: self.refund_observed_at.clone(),
            anomalies: self.refund_anomalies.clone(),
            version: self.refund_version,
        }
    }

    /// The write's binds from the seller to the refund's version. They are
    /// `materialTuple`'s members too, so a stored row's binds against a
    /// computed one's is the incumbent's material comparison.
    pub fn binds(&self) -> Result<Vec<Option<String>>, Stop> {
        let number = |value: Option<i64>| value.map(|value| value.to_string());
        let names = |names: &[String]| Some(js::stringify(&json!(names)));
        let mut binds = vec![
            self.seller.clone(),
            Some(self.state.clone()),
            self.occurred_at.clone(),
            self.currency.clone(),
            self.payout_seller.clone(),
        ];
        for (amount, field) in self.payout.iter().zip(PAYOUT_FIELDS) {
            binds.push(match amount {
                Value::Null => None,
                amount => Some(text(Some(amount), field)?),
            });
        }
        binds.extend(self.money.map(number));
        binds.extend([
            number(self.refunded),
            number(self.cap),
            self.refund_observed_at.clone(),
            names(&self.atomic),
            names(&self.anomalies),
            names(&self.refund_anomalies),
            names(&self.mismatches),
            Some(js::stringify(&self.inputs)),
            Some(self.inputs_version.to_string()),
            self.cancelled_at.clone(),
            number(self.created),
            number(self.cancelled),
            number(self.captured),
            number(self.refund_version),
        ]);
        Ok(binds)
    }
}
