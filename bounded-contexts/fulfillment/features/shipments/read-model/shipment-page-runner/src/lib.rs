//! The leased Fulfillment shipment page replay pass, its replay-only recovery
//! and the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored fact becomes the statements of the incumbent
//! `buildFulfillmentShipmentProjectionHandlers` with node-postgres's binds over
//! the passthrough payload. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "fulfillment.fulfillment-shipment-projection";
pub const PROJECTION: &str = "fulfillment-shipment-projection";
pub const CHECKPOINT: &str = "fulfillment-shipment-projection:fulfillment:v1";
pub const LEASE: &str = "projection-group:fulfillment.fulfillment-shipment-projection";
pub const CANCELLATION_CONFLICT: &str = "fulfillment.shipment.cancellation-conflict-recorded";
pub const CANCELLED: &str = "fulfillment.shipment.cancelled";
pub const CREATED: &str = "fulfillment.shipment.created";
pub const DELIVERED: &str = "fulfillment.shipment.delivered";
pub const DISPATCHED: &str = "fulfillment.shipment.dispatched";
pub const EXCEPTION_RAISED: &str = "fulfillment.shipment.exception-raised";
pub const LABEL_ATTACHED: &str = "fulfillment.shipment.label-attached";
pub const LABEL_PURCHASE_FAILED: &str = "fulfillment.shipment.label-purchase-failed";
pub const LABEL_REFUND_STATUS: &str = "fulfillment.shipment.label-refund-status-recorded";
pub const LABEL_VOIDED: &str = "fulfillment.shipment.label-voided";
pub const PACKAGE_PREPARED: &str = "fulfillment.shipment.package-prepared";
pub const PACKING_LINE_CONFIRMED: &str = "fulfillment.shipment.packing-line-confirmed";
pub const PACKING_LINE_QUANTITY_SET: &str = "fulfillment.shipment.packing-line-quantity-set";
pub const PACKING_LINE_UNCONFIRMED: &str = "fulfillment.shipment.packing-line-unconfirmed";
pub const PACKING_STARTED: &str = "fulfillment.shipment.packing-started";
pub const RETURNED: &str = "fulfillment.shipment.returned";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 16] = [
    CANCELLATION_CONFLICT,
    CANCELLED,
    CREATED,
    DELIVERED,
    DISPATCHED,
    EXCEPTION_RAISED,
    LABEL_ATTACHED,
    LABEL_PURCHASE_FAILED,
    LABEL_REFUND_STATUS,
    LABEL_VOIDED,
    PACKAGE_PREPARED,
    PACKING_LINE_CONFIRMED,
    PACKING_LINE_QUANTITY_SET,
    PACKING_LINE_UNCONFIRMED,
    PACKING_STARTED,
    RETURNED,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["fulfillment."];
/// The group's `ownedTables`. Its reset is replay-only, and the two postage
/// tables are the API's: no handler writes them.
pub const OWNED_TABLES: &[&str] = &[
    "fulfillment_shipment_pages",
    "fulfillment_shipment_line_pages",
    "fulfillment_shipment_exception_pages",
    "fulfillment_shipment_conflict_pages",
    "fulfillment_label_address_override_audit_pages",
    "fulfillment_postage_label_operations",
    "fulfillment_postage_provider_events",
    "fulfillment_shipment_tenant_resolutions",
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "fulfillment",
    target: "fulfillment",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "fulfillment shipment mutation rejected",
    interrupted: "fulfillment shipment transaction interrupted",
};

// The incumbent's statements, byte for byte once its templates are filled.
/// A new shipment, or the same one again over its page, which keeps its status.
pub const CREATED_SQL: &str = r#"INSERT INTO fulfillment_shipment_pages (
           shipment_id,
           tenant_id,
           order_id,
           buyer_account_id,
           seller_account_id,
           shipping_option,
           shipping_destination_snapshot,
           shipping_origin_snapshot,
           shipping_plan_snapshot,
           shipping_method,
           carrier_name,
           display_reference,
           label_reference,
           label_document_url,
           tracking_identifier,
           postage_provider_name,
           postage_provider_mode,
           postage_provider_shipment_id,
           postage_provider_label_id,
           postage_rate_id,
           postage_service_level,
           postage_amount_cents,
           postage_currency,
           label_status,
           label_error_code,
           label_error_message,
           label_refund_status,
           label_refund_reference,
           status,
           package_status,
           package_count,
           current_exception_type,
           current_exception_notes,
           created_at,
           updated_at,
           packing_started_at,
           package_prepared_at,
           label_attached_at,
           label_voided_at,
           cancelled_at,
           dispatched_at,
           delivered_at,
           returned_at,
           exception_raised_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, NULL, $10, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'not-purchased', NULL, NULL, NULL, NULL, 'awaiting-package', 'awaiting-package', NULL, NULL, NULL, $11, $11, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
         )
         ON CONFLICT (shipment_id) DO UPDATE
         SET order_id = EXCLUDED.order_id,
             tenant_id = EXCLUDED.tenant_id,
             buyer_account_id = EXCLUDED.buyer_account_id,
             seller_account_id = EXCLUDED.seller_account_id,
             shipping_option = EXCLUDED.shipping_option,
             shipping_destination_snapshot = EXCLUDED.shipping_destination_snapshot,
             shipping_origin_snapshot = EXCLUDED.shipping_origin_snapshot,
             shipping_plan_snapshot = EXCLUDED.shipping_plan_snapshot,
             display_reference = EXCLUDED.display_reference,
             updated_at = EXCLUDED.updated_at"#;
/// `upsertPostageSubjectAuthority` for a shipment: its tenant and seller,
/// quarantined when a later creation names another.
pub const AUTHORITY_SQL: &str = r#"INSERT INTO fulfillment_shipment_tenant_resolutions (
       shipment_id, tenant_id, seller_account_id, status, reason_code, resolved_at
     ) VALUES ($1, $2, $3, 'resolved', 'authoritative-history', $4)
     ON CONFLICT (shipment_id) DO UPDATE
     SET status = CASE
           WHEN fulfillment_shipment_tenant_resolutions.status = 'resolved'
                AND fulfillment_shipment_tenant_resolutions.tenant_id = EXCLUDED.tenant_id
                AND fulfillment_shipment_tenant_resolutions.seller_account_id = EXCLUDED.seller_account_id
           THEN 'resolved' ELSE 'quarantined' END,
         reason_code = CASE
           WHEN fulfillment_shipment_tenant_resolutions.status = 'resolved'
                AND fulfillment_shipment_tenant_resolutions.tenant_id = EXCLUDED.tenant_id
                AND fulfillment_shipment_tenant_resolutions.seller_account_id = EXCLUDED.seller_account_id
           THEN 'authoritative-history' ELSE 'projection-identity-mismatch' END,
         resolved_at = CASE
           WHEN fulfillment_shipment_tenant_resolutions.status = 'resolved'
                AND fulfillment_shipment_tenant_resolutions.tenant_id = EXCLUDED.tenant_id
                AND fulfillment_shipment_tenant_resolutions.seller_account_id = EXCLUDED.seller_account_id
           THEN EXCLUDED.resolved_at ELSE fulfillment_shipment_tenant_resolutions.resolved_at END"#;
/// A creation replaces the shipment's lines.
pub const DELETE_LINES_SQL: &str =
    r#"DELETE FROM fulfillment_shipment_line_pages WHERE shipment_id = $1"#;
/// One line of a created shipment.
pub const LINE_SQL: &str = r#"INSERT INTO fulfillment_shipment_line_pages (
             shipment_id,
             line_id,
             line_index,
             order_line_id,
             catalog_catalog_item_id,
             product_id,
             item_title,
             item_subtitle,
             product_summary,
             quantity,
             packing_confirmed_quantity,
             packing_confirmed_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12
           )"#;
/// Packing begins.
pub const PACKING_STARTED_SQL: &str = r#"UPDATE fulfillment_shipment_pages
         SET status = 'packing',
             package_status = 'packing',
             packing_started_at = $2,
             updated_at = $2
         WHERE shipment_id = $1"#;
/// A line packed whole.
pub const LINE_CONFIRMED_SQL: &str = r#"UPDATE fulfillment_shipment_line_pages
         SET packing_confirmed_quantity = quantity,
             packing_confirmed_at = $3
         WHERE shipment_id = $1
           AND line_id = $2"#;
/// The page time each packing line fact moves.
pub const TOUCHED_SQL: &str = r#"UPDATE fulfillment_shipment_pages
         SET updated_at = $2
         WHERE shipment_id = $1"#;
/// A line unpacked.
pub const LINE_UNCONFIRMED_SQL: &str = r#"UPDATE fulfillment_shipment_line_pages
         SET packing_confirmed_quantity = 0,
             packing_confirmed_at = NULL
         WHERE shipment_id = $1
           AND line_id = $2"#;
/// A line packed to a quantity.
pub const LINE_QUANTITY_SQL: &str = r#"UPDATE fulfillment_shipment_line_pages
         SET packing_confirmed_quantity = $3,
             packing_confirmed_at = $4
         WHERE shipment_id = $1
           AND line_id = $2"#;
/// A package ready for its label.
pub const PACKAGE_PREPARED_SQL: &str = r#"UPDATE fulfillment_shipment_pages
         SET status = 'awaiting-label',
             package_status = 'packed',
             package_count = $2,
             package_prepared_at = $3,
             updated_at = $3
         WHERE shipment_id = $1"#;
/// A purchased label.
pub const LABEL_ATTACHED_SQL: &str = r#"UPDATE fulfillment_shipment_pages
         SET status = 'label-attached',
             shipping_method = $2,
             carrier_name = $3,
             label_reference = $4,
             label_document_url = $5,
             tracking_identifier = $6,
             postage_provider_name = $7,
             postage_provider_mode = $8,
             postage_provider_shipment_id = $9,
             postage_provider_label_id = $10,
             postage_rate_id = $11,
             postage_service_level = $12,
             postage_amount_cents = $13,
             postage_currency = $14,
             label_status = 'purchased',
             label_error_code = NULL,
             label_error_message = NULL,
             label_refund_status = NULL,
             label_refund_reference = NULL,
             label_attached_at = $15,
             label_voided_at = NULL,
             updated_at = $15
         WHERE shipment_id = $1"#;
/// The audit of a label bought with changed addresses.
pub const ADDRESS_OVERRIDE_SQL: &str = r#"INSERT INTO fulfillment_label_address_override_audit_pages (
             shipment_id,
             recorded_at,
             changed_side,
             reason,
             actor,
             original_sender_snapshot,
             submitted_sender_address,
             original_recipient_snapshot,
             submitted_recipient_address
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (shipment_id, recorded_at) DO UPDATE SET
             changed_side = EXCLUDED.changed_side,
             reason = EXCLUDED.reason,
             actor = EXCLUDED.actor,
             original_sender_snapshot = EXCLUDED.original_sender_snapshot,
             submitted_sender_address = EXCLUDED.submitted_sender_address,
             original_recipient_snapshot = EXCLUDED.original_recipient_snapshot,
             submitted_recipient_address = EXCLUDED.submitted_recipient_address"#;
/// A label the provider refused.
pub const LABEL_PURCHASE_FAILED_SQL: &str = r#"UPDATE fulfillment_shipment_pages
         SET label_status = 'purchase-error',
             postage_provider_name = $2,
             postage_provider_mode = $3,
             label_error_code = $4,
             label_error_message = $5,
             updated_at = $6
         WHERE shipment_id = $1"#;
/// A void and the refund it starts.
pub const LABEL_VOIDED_SQL: &str = r#"UPDATE fulfillment_shipment_pages
         SET status = $2,
              label_status = $3,
              label_refund_status = $4,
              label_refund_reference = $5,
              label_voided_at = $6,
              updated_at = $6
          WHERE shipment_id = $1"#;
/// A refund's outcome, only while its void is open and for its own label.
pub const LABEL_REFUND_SQL: &str = r#"UPDATE fulfillment_shipment_pages
         SET status = $2,
             label_status = $3,
             label_refund_status = $4,
             label_refund_reference = $5,
             updated_at = $6
         WHERE shipment_id = $1
           AND label_status = 'void-requested'
           AND ($7::text IS NULL OR postage_provider_label_id = $7)"#;
/// A cancelled shipment.
pub const CANCELLED_SQL: &str = r#"UPDATE fulfillment_shipment_pages
         SET status = 'cancelled',
             cancelled_at = $2,
             updated_at = $2
         WHERE shipment_id = $1"#;
/// A dispatched shipment.
pub const DISPATCHED_SQL: &str = r#"UPDATE fulfillment_shipment_pages
         SET status = 'dispatched',
             dispatched_at = $2,
             updated_at = $2
         WHERE shipment_id = $1"#;
/// A delivered shipment, whose exception is over.
pub const DELIVERED_SQL: &str = r#"UPDATE fulfillment_shipment_pages
         SET status = 'delivered',
             delivered_at = $2,
             current_exception_type = NULL,
             current_exception_notes = NULL,
             exception_raised_at = NULL,
             updated_at = $2
         WHERE shipment_id = $1"#;
/// A returned shipment, whose exception is over.
pub const RETURNED_SQL: &str = r#"UPDATE fulfillment_shipment_pages
         SET status = 'returned',
             returned_at = $2,
             current_exception_type = NULL,
             current_exception_notes = NULL,
             exception_raised_at = NULL,
             updated_at = $2
         WHERE shipment_id = $1"#;
/// A cancellation that came too late; the first record of each origin stays.
pub const CONFLICT_SQL: &str = r#"INSERT INTO fulfillment_shipment_conflict_pages (
           shipment_id,
           order_id,
           conflict_kind,
           origin,
           reason,
           shipment_status,
           detected_at
         ) VALUES ($1, $2, 'cancellation', $3, $4, $5, $6)
         ON CONFLICT (shipment_id, order_id, conflict_kind, origin) DO NOTHING"#;
/// The shipment's current exception.
pub const EXCEPTION_SQL: &str = r#"UPDATE fulfillment_shipment_pages
         SET status = 'exception',
             current_exception_type = $2,
             current_exception_notes = $3,
             exception_raised_at = $4,
             updated_at = $4
         WHERE shipment_id = $1"#;
/// The exception's own history row.
pub const EXCEPTION_PAGE_SQL: &str = r#"INSERT INTO fulfillment_shipment_exception_pages (
           shipment_id,
           raised_at,
           exception_type,
           notes
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (shipment_id, raised_at) DO UPDATE
         SET exception_type = EXCLUDED.exception_type,
             notes = EXCLUDED.notes"#;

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

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent handler throws over the created lines, which quarantines
    /// the stream.
    Poison,
    /// An array or object where the incumbent binds a scalar. This port does
    /// not build node-postgres's text for one; the group stalls.
    Coercion(&'static str),
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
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

/// Whether the incumbent's handler reads `event.tenantId`.
pub fn reads_tenant(kind: &str) -> bool {
    kind == CREATED
}

/// The incumbent's statements for a handled fact, in order, or `None` for
/// another type. `tenant` is the stored event's, read only for a kind that
/// `reads_tenant`.
pub fn plan(row: &Fact, tenant: &str) -> Result<Option<Vec<Statement>>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let get = |name| bind(data.get(name), name);
    let all = |names: &[&'static str]| -> Result<Vec<_>, Stop> {
        names.iter().map(|name| get(name)).collect()
    };
    let one = |sql, names: &[&'static str]| {
        Ok::<_, Stop>(vec![Statement {
            sql,
            values: all(names)?,
        }])
    };
    let line = |sql, names: &[&'static str], at: &'static str| {
        Ok::<_, Stop>(vec![
            Statement {
                sql,
                values: all(names)?,
            },
            Statement {
                sql: TOUCHED_SQL,
                values: all(&["shipmentId", at])?,
            },
        ])
    };
    Ok(Some(match kind {
        CREATED => created(data, tenant)?,
        PACKING_STARTED => one(PACKING_STARTED_SQL, &["shipmentId", "startedAt"])?,
        PACKING_LINE_CONFIRMED => line(
            LINE_CONFIRMED_SQL,
            &["shipmentId", "lineId", "confirmedAt"],
            "confirmedAt",
        )?,
        PACKING_LINE_UNCONFIRMED => line(
            LINE_UNCONFIRMED_SQL,
            &["shipmentId", "lineId"],
            "unconfirmedAt",
        )?,
        PACKING_LINE_QUANTITY_SET => line(
            LINE_QUANTITY_SQL,
            &["shipmentId", "lineId", "confirmedQuantity", "confirmedAt"],
            "setAt",
        )?,
        PACKAGE_PREPARED => one(
            PACKAGE_PREPARED_SQL,
            &["shipmentId", "packageCount", "preparedAt"],
        )?,
        LABEL_ATTACHED => {
            let mut statements = one(
                LABEL_ATTACHED_SQL,
                &[
                    "shipmentId",
                    "shippingMethod",
                    "carrierName",
                    "labelReference",
                    "labelDocumentUrl",
                    "trackingIdentifier",
                    "postageProviderName",
                    "postageProviderMode",
                    "postageProviderShipmentId",
                    "postageProviderLabelId",
                    "postageRateId",
                    "postageServiceLevel",
                    "postageAmountCents",
                    "postageCurrency",
                    "attachedAt",
                ],
            )?;
            if truthy(data.get("addressOverrideAudit")) {
                statements.push(address_override(data)?);
            }
            statements
        }
        LABEL_PURCHASE_FAILED => one(
            LABEL_PURCHASE_FAILED_SQL,
            &[
                "shipmentId",
                "postageProviderName",
                "postageProviderMode",
                "errorCode",
                "errorMessage",
                "failedAt",
            ],
        )?,
        LABEL_VOIDED | LABEL_REFUND_STATUS => {
            let (shipment, label) = refund(data.get("refundStatus"));
            let mut values = vec![
                get("shipmentId")?,
                Some(shipment.to_owned()),
                Some(label.to_owned()),
                get("refundStatus")?,
                get("refundReference")?,
            ];
            let sql = if kind == LABEL_VOIDED {
                values.push(get("voidedAt")?);
                LABEL_VOIDED_SQL
            } else {
                values.push(get("resolvedAt")?);
                values.push(get("postageProviderLabelId")?);
                LABEL_REFUND_SQL
            };
            vec![Statement { sql, values }]
        }
        CANCELLED => one(CANCELLED_SQL, &["shipmentId", "cancelledAt"])?,
        DISPATCHED => one(DISPATCHED_SQL, &["shipmentId", "dispatchedAt"])?,
        DELIVERED => one(DELIVERED_SQL, &["shipmentId", "deliveredAt"])?,
        RETURNED => one(RETURNED_SQL, &["shipmentId", "returnedAt"])?,
        CANCELLATION_CONFLICT => {
            let mut values = all(&[
                "shipmentId",
                "orderId",
                "origin",
                "reason",
                "shipmentStatus",
            ])?;
            values.push(Some(row.occurred_at.clone()));
            vec![Statement {
                sql: CONFLICT_SQL,
                values,
            }]
        }
        _ => vec![
            Statement {
                sql: EXCEPTION_SQL,
                values: all(&["shipmentId", "exceptionType", "notes", "raisedAt"])?,
            },
            Statement {
                sql: EXCEPTION_PAGE_SQL,
                values: all(&["shipmentId", "raisedAt", "exceptionType", "notes"])?,
            },
        ],
    }))
}

/// The shipment and label status a refund status leaves
/// (`shipmentStatusFromRefundStatus`, `labelStatusFromRefundStatus`).
fn refund(status: Option<&Value>) -> (&'static str, &'static str) {
    match status.and_then(Value::as_str) {
        Some("refunded") => ("awaiting-label", "voided"),
        Some("rejected") => ("label-attached", "void-rejected"),
        _ => ("awaiting-label", "void-requested"),
    }
}

/// The page, its authority and its lines. The incumbent throws where `lines`
/// is not an array or a line is null.
fn created(data: &Map<String, Value>, tenant: &str) -> Result<Vec<Statement>, Stop> {
    let get = |name| bind(data.get(name), name);
    // `JSON.stringify(undefined)` is undefined, bound as NULL.
    let json = |name| data.get(name).map(js::stringify);
    let id = get("shipmentId")?;
    let mut statements = vec![
        Statement {
            sql: CREATED_SQL,
            values: vec![
                id.clone(),
                Some(tenant.to_owned()),
                get("orderId")?,
                get("buyerAccountId")?,
                get("sellerAccountId")?,
                get("shippingOption")?,
                json("shippingDestinationSnapshot"),
                json("shippingOriginSnapshot"),
                Some(
                    present(data.get("shippingPlanSnapshot"))
                        .map_or_else(|| "{}".to_owned(), js::stringify),
                ),
                // Only a string derives a reference: any other id makes
                // `id.split` throw, which returns the id itself.
                match data.get("shipmentId") {
                    Some(Value::String(id)) => Some(display_reference(id)),
                    _ => id.clone(),
                },
                get("createdAt")?,
            ],
        },
        Statement {
            sql: AUTHORITY_SQL,
            values: vec![
                id.clone(),
                Some(tenant.to_owned()),
                get("sellerAccountId")?,
                get("createdAt")?,
            ],
        },
        Statement {
            sql: DELETE_LINES_SQL,
            values: vec![id.clone()],
        },
    ];
    let lines = data
        .get("lines")
        .and_then(Value::as_array)
        .ok_or(Stop::Poison)?;
    for (index, line) in lines.iter().enumerate() {
        if line.is_null() {
            return Err(Stop::Poison);
        }
        let member = |name: &str| line.as_object().and_then(|line| line.get(name));
        let text = |name| bind(member(name), name);
        let confirmed = member("packingConfirmedAt");
        let quantity = match present(member("packingConfirmedQuantity")) {
            Some(quantity) => bind(Some(quantity), "packingConfirmedQuantity")?,
            None if truthy(confirmed) => text("quantity")?,
            None => Some("0".to_owned()),
        };
        statements.push(Statement {
            sql: LINE_SQL,
            values: vec![
                id.clone(),
                text("lineId")?,
                Some(index.to_string()),
                text("orderLineId")?,
                text("catalogItemId")?,
                text("productId")?,
                text("itemTitle")?,
                text("itemSubtitle")?,
                text("productSummary")?,
                text("quantity")?,
                quantity,
                text("packingConfirmedAt")?,
            ],
        });
    }
    Ok(statements)
}

/// The label's address audit. A truthy audit that is not an object has none of
/// its members, so each binds NULL.
fn address_override(data: &Map<String, Value>) -> Result<Statement, Stop> {
    let audit = data.get("addressOverrideAudit").and_then(Value::as_object);
    let member = |name: &str| audit.and_then(|audit| audit.get(name));
    let text = |name| bind(member(name), name);
    let json = |name| member(name).map(js::stringify);
    Ok(Statement {
        sql: ADDRESS_OVERRIDE_SQL,
        values: vec![
            bind(data.get("shipmentId"), "shipmentId")?,
            text("timestamp")?,
            text("changedSide")?,
            text("reason")?,
            text("actor")?,
            json("originalSenderSnapshot"),
            json("submittedSenderAddress"),
            json("originalRecipientSnapshot"),
            json("submittedRecipientAddress"),
        ],
    })
}
