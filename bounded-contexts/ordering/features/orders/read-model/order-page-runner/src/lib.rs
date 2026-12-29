//! The leased replay passes of Ordering's order pages and of what it keeps of an
//! order's shipment to decide a cancellation, with their replay-only recovery and
//! the operator's blocked-stream retry. No bootstrap, readiness or serving
//! change. Each stored fact becomes the statements of the incumbent
//! `buildOrderingOrderProjectionHandlers` or
//! `buildOrderingFulfillmentCancellationProjectionHandlers` with node-postgres's
//! binds over the passthrough payload. A cancelled order and a dispatched
//! shipment also end the order's Open Order claim, and the seller's At Capacity
//! signal follows as `reconcileAndSignalSellerCapacity` decides it. See the
//! README for what this does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const CANCELLED: &str = "ordering.order.cancelled";
pub const CREATED: &str = "ordering.order.created";
pub const PENDING_PAYMENT: &str = "ordering.order.pending-payment-recorded";
pub const READY: &str = "ordering.order.ready-for-fulfillment-recorded";
pub const RESERVATION_CONFIRMED: &str = "ordering.order.reservation-confirmed";
pub const RESERVATION_RELEASED: &str = "ordering.order.reservation-released";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const ORDER_EVENT_TYPES: [&str; 6] = [
    CANCELLED,
    CREATED,
    PENDING_PAYMENT,
    READY,
    RESERVATION_CONFIRMED,
    RESERVATION_RELEASED,
];
pub const SHIPMENT_CREATED: &str = "fulfillment.shipment.created";
pub const PACKING_STARTED: &str = "fulfillment.shipment.packing-started";
pub const PACKAGE_PREPARED: &str = "fulfillment.shipment.package-prepared";
pub const LABEL_ATTACHED: &str = "fulfillment.shipment.label-attached";
pub const DISPATCHED: &str = "fulfillment.shipment.dispatched";
pub const SHIPMENT_CANCELLED: &str = "fulfillment.shipment.cancelled";
/// The manifest subscription's types in its order.
pub const SHIPMENT_EVENT_TYPES: [&str; 6] = [
    SHIPMENT_CREATED,
    PACKING_STARTED,
    PACKAGE_PREPARED,
    LABEL_ATTACHED,
    DISPATCHED,
    SHIPMENT_CANCELLED,
];
/// The order handler set's default `streamPrefixes`: the context's own streams.
/// The shipment subscription declares none.
pub const ORDER_STREAM_PREFIXES: &[&str] = &["ordering."];

/// The events that say whether a seller is at capacity.
pub const REACHED: &str = "ordering.seller-capacity.reached";
pub const CLEARED: &str = "ordering.seller-capacity.cleared";

const fn replay(
    subscription: &'static str,
    projection: &'static str,
    source: &'static str,
    checkpoint: &'static str,
    lease: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription,
        projection,
        source,
        target: "ordering",
        version: 1,
        revision: 1,
        checkpoint,
        lease,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "ordering order page mutation rejected",
        interrupted: "ordering order page transaction interrupted",
    }
}

pub const ORDER_REPLAY: Replay = replay(
    "ordering.ordering-order-projection",
    "ordering-order-projection",
    "ordering",
    "ordering-order-projection:ordering:v1",
    "projection-group:ordering.ordering-order-projection",
    &ORDER_EVENT_TYPES,
);
pub const SHIPMENT_REPLAY: Replay = replay(
    "ordering.fulfillment-cancellation-inputs",
    "ordering-fulfillment-cancellation-inputs",
    "fulfillment",
    "ordering-fulfillment-cancellation-inputs:fulfillment:v1",
    "projection-group:ordering.ordering-fulfillment-cancellation-inputs",
    &SHIPMENT_EVENT_TYPES,
);

/// The group a pass or plan is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    Orders,
    Shipments,
}

impl Group {
    pub const fn replay(self) -> &'static Replay {
        match self {
            Group::Orders => &ORDER_REPLAY,
            Group::Shipments => &SHIPMENT_REPLAY,
        }
    }

    /// The group's `ownedTables`. Its reset is replay-only, and the claims and
    /// capacity rows its handlers also move belong to the checkout command.
    pub const fn owned_tables(self) -> &'static [&'static str] {
        match self {
            Group::Orders => &[
                "ordering_order_pages",
                "ordering_order_line_pages",
                "ordering_order_hold_pages",
            ],
            Group::Shipments => &["ordering_fulfillment_cancellation_inputs"],
        }
    }
}

// The incumbent's statements, byte for byte.
/// An order as created, or created again over its page.
pub const CREATED_SQL: &str = r#"INSERT INTO ordering_order_pages (
           order_id,
           display_reference,
           source_type,
           source_reference_id,
           buyer_account_id,
           seller_account_id,
           shipping_option,
           item_subtotal_amount,
           shipping_base_amount,
           shipping_discount_amount,
           shipping_allowance_amount,
           shipping_overage_amount,
           protection_amount,
           protection_allowance_amount,
           protection_overage_amount,
           shipping_charge_amount,
           sales_tax_amount,
           taxable_amount,
           tax_jurisdiction_country,
           tax_jurisdiction_state,
           tax_rate_bps,
           tax_provider_name,
           tax_provider_quote_reference,
           tax_quoted_at,
           total_amount,
           marketplace_sales_fee_amount,
           seller_net_amount,
           seller_item_net_amount,
           seller_payout_amount,
           shipping_allowance_percentage_bps,
           terms_schedule_id,
           terms_agreement_id,
           terms_resolved_at,
           shipping_destination_snapshot,
           shipping_origin_snapshot,
           shipping_plan_snapshot,
           status,
           created_at,
           updated_at,
           cancelled_at,
           cancellation_reason,
           ready_for_fulfillment_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, 'pending-reservation', $37, $37, NULL, NULL, NULL
         )
         ON CONFLICT (order_id) DO UPDATE
         SET display_reference = EXCLUDED.display_reference,
             source_type = EXCLUDED.source_type,
             source_reference_id = EXCLUDED.source_reference_id,
             buyer_account_id = EXCLUDED.buyer_account_id,
             seller_account_id = EXCLUDED.seller_account_id,
             shipping_option = EXCLUDED.shipping_option,
             item_subtotal_amount = EXCLUDED.item_subtotal_amount,
             shipping_base_amount = EXCLUDED.shipping_base_amount,
             shipping_discount_amount = EXCLUDED.shipping_discount_amount,
             shipping_allowance_amount = EXCLUDED.shipping_allowance_amount,
             shipping_overage_amount = EXCLUDED.shipping_overage_amount,
             protection_amount = EXCLUDED.protection_amount,
             protection_allowance_amount = EXCLUDED.protection_allowance_amount,
             protection_overage_amount = EXCLUDED.protection_overage_amount,
             shipping_charge_amount = EXCLUDED.shipping_charge_amount,
             sales_tax_amount = EXCLUDED.sales_tax_amount,
             taxable_amount = EXCLUDED.taxable_amount,
             tax_jurisdiction_country = EXCLUDED.tax_jurisdiction_country,
             tax_jurisdiction_state = EXCLUDED.tax_jurisdiction_state,
             tax_rate_bps = EXCLUDED.tax_rate_bps,
             tax_provider_name = EXCLUDED.tax_provider_name,
             tax_provider_quote_reference = EXCLUDED.tax_provider_quote_reference,
             tax_quoted_at = EXCLUDED.tax_quoted_at,
             total_amount = EXCLUDED.total_amount,
             marketplace_sales_fee_amount = EXCLUDED.marketplace_sales_fee_amount,
             seller_net_amount = EXCLUDED.seller_net_amount,
             seller_item_net_amount = EXCLUDED.seller_item_net_amount,
             seller_payout_amount = EXCLUDED.seller_payout_amount,
             shipping_allowance_percentage_bps = EXCLUDED.shipping_allowance_percentage_bps,
             terms_schedule_id = EXCLUDED.terms_schedule_id,
             terms_agreement_id = EXCLUDED.terms_agreement_id,
             terms_resolved_at = EXCLUDED.terms_resolved_at,
             shipping_destination_snapshot = EXCLUDED.shipping_destination_snapshot,
             shipping_origin_snapshot = EXCLUDED.shipping_origin_snapshot,
             shipping_plan_snapshot = EXCLUDED.shipping_plan_snapshot,
             status = EXCLUDED.status,
             updated_at = EXCLUDED.updated_at,
             cancellation_reason = EXCLUDED.cancellation_reason,
             ready_for_fulfillment_at = EXCLUDED.ready_for_fulfillment_at"#;
/// A creation replaces the order's lines.
pub const DELETE_LINES_SQL: &str = r#"DELETE FROM ordering_order_line_pages WHERE order_id = $1"#;
/// And its holds.
pub const DELETE_HOLDS_SQL: &str = r#"DELETE FROM ordering_order_hold_pages WHERE order_id = $1"#;
/// One line of a created order.
pub const LINE_SQL: &str = r#"INSERT INTO ordering_order_line_pages (
             order_id,
             line_id,
             line_index,
             listing_id,
             inventory_item_id,
             catalog_catalog_item_id,
             product_id,
             item_title,
             item_subtitle,
             selected_options,
             product_summary,
             unit_price_amount,
             quantity,
             line_total_amount,
             marketplace_sales_fee_percentage_bps,
             marketplace_sales_fee_fixed_amount,
             marketplace_sales_fee_cap_amount,
             marketplace_sales_fee_unit_amount,
             marketplace_sales_fee_total_amount,
             seller_net_unit_amount,
             seller_net_total_amount,
             listing_evidence_snapshot,
             card_variant
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23
           )
           ON CONFLICT (order_id, line_id) DO UPDATE
           SET line_index = EXCLUDED.line_index,
               listing_id = EXCLUDED.listing_id,
               inventory_item_id = EXCLUDED.inventory_item_id,
               catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
               product_id = EXCLUDED.product_id,
               item_title = EXCLUDED.item_title,
               item_subtitle = EXCLUDED.item_subtitle,
               selected_options = EXCLUDED.selected_options,
               product_summary = EXCLUDED.product_summary,
               unit_price_amount = EXCLUDED.unit_price_amount,
               quantity = EXCLUDED.quantity,
               line_total_amount = EXCLUDED.line_total_amount,
               marketplace_sales_fee_percentage_bps = EXCLUDED.marketplace_sales_fee_percentage_bps,
               marketplace_sales_fee_fixed_amount = EXCLUDED.marketplace_sales_fee_fixed_amount,
               marketplace_sales_fee_cap_amount = EXCLUDED.marketplace_sales_fee_cap_amount,
               marketplace_sales_fee_unit_amount = EXCLUDED.marketplace_sales_fee_unit_amount,
               marketplace_sales_fee_total_amount = EXCLUDED.marketplace_sales_fee_total_amount,
               seller_net_unit_amount = EXCLUDED.seller_net_unit_amount,
               seller_net_total_amount = EXCLUDED.seller_net_total_amount,
               listing_evidence_snapshot = EXCLUDED.listing_evidence_snapshot,
               card_variant = EXCLUDED.card_variant"#;
/// A reservation the seller's inventory holds.
pub const HOLD_SQL: &str = r#"INSERT INTO ordering_order_hold_pages (
           hold_id,
           order_id,
           seller_account_id,
           inventory_item_id,
           quantity,
           status,
           created_at,
           released_at
         ) VALUES (
           $1, $2, $3, $4, $5, 'active', $6, NULL
         )
         ON CONFLICT (hold_id) DO UPDATE
         SET order_id = EXCLUDED.order_id,
             seller_account_id = EXCLUDED.seller_account_id,
             inventory_item_id = EXCLUDED.inventory_item_id,
             quantity = EXCLUDED.quantity,
             status = EXCLUDED.status,
             created_at = EXCLUDED.created_at,
             released_at = EXCLUDED.released_at"#;
/// An order waiting for its payment.
pub const PENDING_PAYMENT_SQL: &str = r#"UPDATE ordering_order_pages
          SET status = 'pending-payment',
              pending_payment_at = $2,
              payment_deadline_at = $3,
              payment_deadline_policy = $4,
              updated_at = $2
          WHERE order_id = $1"#;
/// A cancelled order.
pub const CANCELLED_SQL: &str = r#"UPDATE ordering_order_pages
         SET status = 'cancelled',
             cancelled_at = $2,
             cancellation_reason = $3,
             updated_at = $2
         WHERE order_id = $1"#;
/// A hold given back.
pub const HOLD_RELEASED_SQL: &str = r#"UPDATE ordering_order_hold_pages
         SET status = 'released',
             released_at = $2
         WHERE hold_id = $1"#;
/// An order its seller can fulfill.
pub const READY_SQL: &str = r#"UPDATE ordering_order_pages
         SET status = 'ready-for-fulfillment',
             ready_for_fulfillment_at = $2,
             updated_at = $2
         WHERE order_id = $1"#;
/// What Ordering keeps of an order's shipment, over an earlier one.
pub const SHIPMENT_CREATED_SQL: &str = r#"INSERT INTO ordering_fulfillment_cancellation_inputs (
           order_id,
           shipment_id,
           shipment_status,
           package_status,
           created_at,
           updated_at,
           packing_started_at,
           package_prepared_at,
           cancelled_at
         ) VALUES ($1, $2, 'awaiting-package', 'awaiting-package', $3, $3, NULL, NULL, NULL)
         ON CONFLICT (order_id) DO UPDATE
         SET shipment_id = EXCLUDED.shipment_id,
             shipment_status = EXCLUDED.shipment_status,
             package_status = EXCLUDED.package_status,
             updated_at = EXCLUDED.updated_at,
             packing_started_at = NULL,
             package_prepared_at = NULL,
             cancelled_at = NULL"#;
/// Packing begins.
pub const PACKING_STARTED_SQL: &str = r#"UPDATE ordering_fulfillment_cancellation_inputs
         SET shipment_status = 'packing',
             package_status = 'packing',
             packing_started_at = $2,
             updated_at = $2
         WHERE shipment_id = $1"#;
/// A package ready for its label.
pub const PACKAGE_PREPARED_SQL: &str = r#"UPDATE ordering_fulfillment_cancellation_inputs
         SET shipment_status = 'awaiting-label',
             package_status = 'packed',
             package_prepared_at = $2,
             updated_at = $2
         WHERE shipment_id = $1"#;
/// A labelled package.
pub const LABEL_ATTACHED_SQL: &str = r#"UPDATE ordering_fulfillment_cancellation_inputs
         SET shipment_status = 'label-attached',
             package_status = 'packed',
             updated_at = $2
         WHERE shipment_id = $1"#;
/// A dispatched shipment, whose order is no longer open.
pub const DISPATCHED_SQL: &str = r#"UPDATE ordering_fulfillment_cancellation_inputs
         SET shipment_status = 'dispatched',
             package_status = 'packed',
             updated_at = $2
         WHERE shipment_id = $1
         RETURNING order_id"#;
/// A cancelled shipment.
pub const SHIPMENT_CANCELLED_SQL: &str = r#"UPDATE ordering_fulfillment_cancellation_inputs
         SET shipment_status = 'cancelled',
             cancelled_at = $2,
             updated_at = $2
         WHERE shipment_id = $1"#;
/// `releaseSellerOrderCapacityClaim`: an order's Open Order claim, once.
pub const RELEASE_SQL: &str = r#"UPDATE ordering_seller_open_order_claims
     SET status = 'released',
         released_at = $2
     WHERE order_id = $1
       AND status = 'claimed'
     RETURNING seller_account_id"#;
/// `seedAndLockCapacityRow`: the row whose lock orders a seller's claims and
/// releases.
pub const SEED_CAPACITY_SQL: &str = r#"INSERT INTO ordering_seller_order_capacity_inputs (seller_account_id, max_open_orders, updated_at)
     VALUES ($1, NULL, now())
     ON CONFLICT (seller_account_id) DO NOTHING"#;
/// And the lock itself, with the seller's cap.
pub const LOCK_CAPACITY_SQL: &str = r#"SELECT max_open_orders
     FROM ordering_seller_order_capacity_inputs
     WHERE seller_account_id = $1
     FOR UPDATE"#;
/// `countOpenClaims`.
pub const COUNT_CLAIMS_SQL: &str = r#"SELECT count(*)::integer AS open_count
     FROM ordering_seller_open_order_claims
     WHERE seller_account_id = $1
       AND status = 'claimed'"#;
/// The typed-id prefixes `deriveDisplayReference` accepts and their display form.
pub const DISPLAY_PREFIXES: [(&str, &str); 5] = [
    ("ord", "ORD"),
    ("shp", "SHP"),
    ("pyo", "PYO"),
    ("sup", "SUP"),
    ("wad", "WAD"),
];
/// The suffix the incumbent tries first. A collision on it raises 23505 inside
/// the projection transaction, so the incumbent's retries with ten and twelve
/// characters run in an aborted transaction and fail (25P02): both sides
/// quarantine the stream, and this port never retries.
pub const DISPLAY_SUFFIX: usize = 8;

/// `deriveDisplayReferenceOrRaw(id, { suffixLength: 8 })`: the display prefix
/// and the last eight characters of the upper-cased ULID, or the id itself
/// where it is not a typed ULID with a display prefix.
pub fn display_reference(id: &str) -> String {
    let parts: Vec<&str> = id.split('_').collect();
    let [prefix, ulid] = parts.as_slice() else {
        return id.to_owned();
    };
    let Some((_, display)) = DISPLAY_PREFIXES.iter().find(|(p, _)| p == prefix) else {
        return id.to_owned();
    };
    // `String.prototype.toUpperCase`, whose full mapping Rust shares.
    let upper = ulid.to_uppercase();
    let crockford = |b: u8| b.is_ascii_digit() || (b.is_ascii_uppercase() && !b"ILOU".contains(&b));
    if upper.len() != 26 || !upper.bytes().all(crockford) {
        return id.to_owned();
    }
    format!("{display}-{}", &upper[26 - DISPLAY_SUFFIX..])
}

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What a fact does: its statements in order, then the Open Order claim it ends.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    pub statements: Vec<Statement>,
    pub release: Option<Release>,
}

/// The end of an order's Open Order claim.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Release {
    pub order: Ended,
    pub at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Ended {
    /// The order the fact names, as it is bound.
    Named(Option<String>),
    /// The first order the fact's own statement returns, unless its id is empty.
    Returned,
}

impl Release {
    /// The claim's release, or `None` where the fact ended no order. `returned`
    /// is the order the fact's own statement returned first.
    pub fn statement(&self, returned: Option<String>) -> Option<Statement> {
        let order = match &self.order {
            Ended::Named(order) => order.clone(),
            Ended::Returned => Some(returned.filter(|order| !order.is_empty())?),
        };
        Some(Statement {
            sql: RELEASE_SQL,
            values: vec![order, self.at.clone()],
        })
    }
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent throws, which quarantines the stream.
    Poison,
    /// An array or object where the incumbent binds a scalar. This port does
    /// not build node-postgres's text for one; the group stalls.
    Coercion(&'static str),
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion(name)),
    })
}

/// JavaScript's `ToBoolean` of a member.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// A member that is neither undefined nor null, as `??` reads it.
fn present(value: Option<&Value>) -> Option<&Value> {
    value.filter(|value| !value.is_null())
}

/// The members of a stored value the incumbent reads by name. Of null or
/// undefined that throws; of a value that is not an object each is undefined.
struct Members<'a>(Option<&'a Map<String, Value>>);

impl<'a> Members<'a> {
    fn of(value: Option<&'a Value>) -> Result<Self, Stop> {
        present(value)
            .map(|value| Self(value.as_object()))
            .ok_or(Stop::Poison)
    }
    fn get(&self, name: &str) -> Option<&'a Value> {
        self.0.and_then(|members| members.get(name))
    }
    fn text(&self, name: &'static str) -> Result<Option<String>, Stop> {
        bind(self.get(name), name)
    }
    /// `member ?? fallback`, for a fallback already bound.
    fn text_or(
        &self,
        name: &'static str,
        fallback: Option<String>,
    ) -> Result<Option<String>, Stop> {
        match present(self.get(name)) {
            Some(value) => bind(Some(value), name),
            None => Ok(fallback),
        }
    }
}

/// The incumbent's writes for a fact, or `None` for a type the group does not
/// handle.
pub fn plan(group: Group, row: &Fact) -> Result<Option<Plan>, Stop> {
    let kind = row.kind.as_str();
    if !group.replay().event_types.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let get = |name| bind(data.get(name), name);
    let one = |sql, names: &[&'static str]| {
        Ok::<_, Stop>(vec![Statement {
            sql,
            values: names
                .iter()
                .map(|name| get(name))
                .collect::<Result<_, _>>()?,
        }])
    };
    let mut release = None;
    let statements = match kind {
        CREATED => created(data, &row.recorded_at)?,
        RESERVATION_CONFIRMED => {
            let mut statements = one(
                HOLD_SQL,
                &[
                    "holdId",
                    "orderId",
                    "sellerAccountId",
                    "inventoryItemId",
                    "quantity",
                ],
            )?;
            statements[0].values.push(Some(row.recorded_at.clone()));
            statements
        }
        PENDING_PAYMENT => one(
            PENDING_PAYMENT_SQL,
            &[
                "orderId",
                "pendingPaymentAt",
                "paymentDeadlineAt",
                "paymentDeadlinePolicy",
            ],
        )?,
        CANCELLED => {
            release = Some(Release {
                order: Ended::Named(get("orderId")?),
                at: get("cancelledAt")?,
            });
            one(CANCELLED_SQL, &["orderId", "cancelledAt", "reason"])?
        }
        RESERVATION_RELEASED => one(HOLD_RELEASED_SQL, &["holdId", "releasedAt"])?,
        READY => one(READY_SQL, &["orderId", "readyForFulfillmentAt"])?,
        SHIPMENT_CREATED => one(
            SHIPMENT_CREATED_SQL,
            &["orderId", "shipmentId", "createdAt"],
        )?,
        PACKING_STARTED => one(PACKING_STARTED_SQL, &["shipmentId", "startedAt"])?,
        PACKAGE_PREPARED => one(PACKAGE_PREPARED_SQL, &["shipmentId", "preparedAt"])?,
        LABEL_ATTACHED => one(LABEL_ATTACHED_SQL, &["shipmentId", "attachedAt"])?,
        DISPATCHED => {
            release = Some(Release {
                order: Ended::Returned,
                at: get("dispatchedAt")?,
            });
            one(DISPATCHED_SQL, &["shipmentId", "dispatchedAt"])?
        }
        _ => one(SHIPMENT_CANCELLED_SQL, &["shipmentId", "cancelledAt"])?,
    };
    Ok(Some(Plan {
        statements,
        release,
    }))
}

/// The page, the removal of its lines and holds, and its lines. The incumbent
/// throws where the tax snapshot, the commercial terms or a line is null, or
/// `lines` is not an array.
fn created(data: &Map<String, Value>, recorded_at: &str) -> Result<Vec<Statement>, Stop> {
    let order = Members(Some(data));
    let tax = Members::of(data.get("taxSnapshot"))?;
    let terms = Members::of(data.get("commercialTermsSnapshot"))?;
    let zero = || Some("0.00".to_owned());
    // `data.name ?? data.commercialTermsSnapshot.name ?? "0.00"`.
    let protection = |name| match present(order.get(name)) {
        Some(value) => bind(Some(value), name),
        None => terms.text_or(name, zero()),
    };
    // `JSON.stringify(undefined)` is undefined, bound as NULL.
    let json = |name| data.get(name).map(js::stringify);
    let id = order.text("orderId")?;
    let mut statements = vec![
        Statement {
            sql: CREATED_SQL,
            values: vec![
                id.clone(),
                // Only a string derives a reference: any other id makes
                // `id.split` throw, which returns the id itself.
                match data.get("orderId") {
                    Some(Value::String(id)) => Some(display_reference(id)),
                    _ => id.clone(),
                },
                order.text("sourceType")?,
                order.text("sourceReferenceId")?,
                order.text("buyerAccountId")?,
                order.text("sellerAccountId")?,
                order.text("shippingOption")?,
                order.text("itemSubtotalAmount")?,
                order.text("shippingBaseAmount")?,
                order.text("shippingDiscountAmount")?,
                order.text_or(
                    "shippingAllowanceAmount",
                    order.text("shippingChargeAmount")?,
                )?,
                order.text_or("shippingOverageAmount", zero())?,
                protection("protectionAmount")?,
                protection("protectionAllowanceAmount")?,
                protection("protectionOverageAmount")?,
                order.text("shippingChargeAmount")?,
                order.text("salesTaxAmount")?,
                tax.text("taxableAmount")?,
                tax.text("jurisdictionCountry")?,
                tax.text("jurisdictionState")?,
                tax.text("rateBps")?,
                tax.text("providerName")?,
                tax.text("providerQuoteReference")?,
                tax.text("quotedAt")?,
                order.text("totalAmount")?,
                terms.text("marketplaceSalesFeeAmount")?,
                terms.text("sellerNetAmount")?,
                terms.text_or("sellerItemNetAmount", terms.text("sellerNetAmount")?)?,
                terms.text_or("sellerPayoutAmount", terms.text("sellerNetAmount")?)?,
                terms.text_or("shippingAllowancePercentageBps", Some("500".to_owned()))?,
                terms.text("termsScheduleId")?,
                terms.text("termsAgreementId")?,
                terms.text("termsResolvedAt")?,
                json("shippingDestinationSnapshot"),
                json("shippingOriginSnapshot"),
                Some(
                    present(data.get("shippingPlanSnapshot"))
                        .map_or_else(|| "{}".to_owned(), js::stringify),
                ),
                Some(recorded_at.to_owned()),
            ],
        },
        Statement {
            sql: DELETE_LINES_SQL,
            values: vec![id.clone()],
        },
        Statement {
            sql: DELETE_HOLDS_SQL,
            values: vec![id.clone()],
        },
    ];
    let lines = data
        .get("lines")
        .and_then(Value::as_array)
        .ok_or(Stop::Poison)?;
    for (index, line) in lines.iter().enumerate() {
        let line = Members::of(Some(line))?;
        let options = line.get("selectedOptions").filter(|v| v.is_array());
        let evidence = line.get("listingEvidenceSnapshot");
        statements.push(Statement {
            sql: LINE_SQL,
            values: vec![
                id.clone(),
                line.text("lineId")?,
                Some(index.to_string()),
                line.text("listingId")?,
                line.text("inventoryItemId")?,
                line.text("catalogItemId")?,
                line.text("productId")?,
                line.text("itemTitle")?,
                line.text("itemSubtitle")?,
                Some(options.map_or_else(|| "[]".to_owned(), js::stringify)),
                line.text("productSummary")?,
                line.text("unitPriceAmount")?,
                line.text("quantity")?,
                line.text("lineTotalAmount")?,
                line.text_or("marketplaceSalesFeePercentageBps", Some("0".to_owned()))?,
                line.text_or(
                    "marketplaceSalesFeeFixedAmount",
                    line.text("marketplaceSalesFeeUnitAmount")?,
                )?,
                line.text("marketplaceSalesFeeCapAmount")?,
                line.text("marketplaceSalesFeeUnitAmount")?,
                line.text("marketplaceSalesFeeTotalAmount")?,
                line.text("sellerNetUnitAmount")?,
                line.text("sellerNetTotalAmount")?,
                evidence.filter(|_| truthy(evidence)).map(js::stringify),
                line.text("cardVariant")?,
            ],
        });
    }
    Ok(statements)
}

/// The stream that holds a seller's At Capacity signal.
pub fn signal_stream(seller: &str) -> String {
    format!("ordering.seller-capacity-{seller}")
}

/// What `MarkSellerAtCapacity` or `ClearSellerAtCapacity` decides over the
/// signal's complete history (`decideSellerCapacitySignal`,
/// `evolveSellerCapacitySignal`): the event of a crossing and its payload, or
/// `None` where the signal already says so.
pub fn signal(
    history: &[Fact],
    seller: &str,
    at_capacity: bool,
) -> Result<Option<(&'static str, Value)>, Stop> {
    let mut signalled = false;
    for event in history {
        // The incumbent's stream read throws on a payload that is not an object,
        // and its fold on a type it does not know.
        signalled = match event.kind.as_str() {
            _ if !event.payload.is_object() => return Err(Stop::Poison),
            REACHED => true,
            CLEARED => false,
            _ => return Err(Stop::Poison),
        };
    }
    let account = js::trim(seller);
    if account.is_empty() {
        return Err(Stop::Poison);
    }
    if signalled == at_capacity {
        return Ok(None);
    }
    let kind = if at_capacity { REACHED } else { CLEARED };
    Ok(Some((kind, json!({ "accountId": account }))))
}
