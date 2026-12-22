//! The leased Fulfillment return shipment replay pass, its replay-only recovery
//! and the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored fact becomes the statements of the incumbent
//! `buildFulfillmentReturnShipmentProjectionHandlers` with node-postgres's binds
//! over the passthrough payload. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "fulfillment.fulfillment-return-shipment-projection";
pub const PROJECTION: &str = "fulfillment-return-shipment-projection";
pub const CHECKPOINT: &str = "fulfillment-return-shipment-projection:fulfillment:v1";
pub const LEASE: &str = "projection-group:fulfillment.fulfillment-return-shipment-projection";
pub const CANCELLED: &str = "fulfillment.return-shipment.cancelled.v1";
pub const CARRIER_ACCEPTED: &str = "fulfillment.return-shipment.carrier-accepted.v1";
pub const DELIVERED: &str = "fulfillment.return-shipment.delivered.v1";
pub const DUPLICATE_SCAN: &str = "fulfillment.return-shipment.duplicate-intake-scan-observed.v1";
pub const EXCEPTION_RAISED: &str = "fulfillment.return-shipment.exception-raised.v1";
pub const EXPIRED: &str = "fulfillment.return-shipment.expired.v1";
pub const INTAKE_COMPLETED: &str = "fulfillment.return-shipment.facility-intake-completed.v1";
pub const INTAKE_CORRECTED: &str = "fulfillment.return-shipment.facility-intake-corrected.v1";
pub const IN_TRANSIT: &str = "fulfillment.return-shipment.in-transit-recorded.v1";
pub const LABEL_FAILED: &str = "fulfillment.return-shipment.label-purchase-failed.v1";
pub const LABEL_READY: &str = "fulfillment.return-shipment.label-ready.v1";
pub const LABEL_VOIDED: &str = "fulfillment.return-shipment.label-voided.v1";
pub const REQUESTED: &str = "fulfillment.return-shipment.requested.v1";
pub const REQUESTED_V2: &str = "fulfillment.return-shipment.requested.v2";
pub const PACKAGE_RECONCILED: &str = "fulfillment.unidentified-return-package.reconciled.v1";
pub const PACKAGE_RECORDED: &str = "fulfillment.unidentified-return-package.recorded.v1";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 16] = [
    CANCELLED,
    CARRIER_ACCEPTED,
    DELIVERED,
    DUPLICATE_SCAN,
    EXCEPTION_RAISED,
    EXPIRED,
    INTAKE_COMPLETED,
    INTAKE_CORRECTED,
    IN_TRANSIT,
    LABEL_FAILED,
    LABEL_READY,
    LABEL_VOIDED,
    REQUESTED,
    REQUESTED_V2,
    PACKAGE_RECONCILED,
    PACKAGE_RECORDED,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["fulfillment."];
/// The group's `ownedTables`. Its reset is replay-only, and the provider event
/// table is the API's: no handler writes it.
pub const OWNED_TABLES: &[&str] = &[
    "fulfillment_return_shipment_customer_pages",
    "fulfillment_return_shipment_operator_pages",
    "fulfillment_unidentified_return_package_pages",
    "fulfillment_return_shipment_provider_events",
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
    rejected: "fulfillment return shipment mutation rejected",
    interrupted: "fulfillment return shipment transaction interrupted",
};

// The incumbent's statements, byte for byte once its templates are filled.
/// `advanceStatus` on the operator page: the status, its time, one more
/// milestone, and the time's own column where it has one.
macro_rules! advance_operator {
    ($($column:literal)?) => {
        concat!(
            "UPDATE fulfillment_return_shipment_operator_pages\n       SET ",
            "status = $2, updated_at = $3, milestones = milestones || $4::jsonb",
            $(", ", $column, " = $3",)?
            "\n       WHERE return_shipment_id = $1"
        )
    };
}
/// `advanceStatus` on the customer page.
macro_rules! advance_customer {
    ($($column:literal)?) => {
        concat!(
            "UPDATE fulfillment_return_shipment_customer_pages\n       SET ",
            "status = $2, updated_at = $3",
            $(", ", $column, " = $3",)?
            "\n       WHERE return_shipment_id = $1"
        )
    };
}
/// A requested return on the operator page. Over a kept row it restarts the lists
/// and the scan count, and keeps the status and times.
pub const REQUESTED_OPERATOR_SQL: &str = r#"INSERT INTO fulfillment_return_shipment_operator_pages (
           return_shipment_id, remedy_id, support_request_id, order_id, outbound_shipment_id,
           return_directive, status, ship_from_snapshot, destination_snapshot, facility_id,
           facility_config_version, selection_policy_version, package_requirements, label_status,
           cost_payer, cost_allocation_reference, ship_by_deadline_at, return_by_deadline_at,
           policy_version, idempotency_key, milestones, exceptions, affected_order_line_ids, requested_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'requested', $7::jsonb, $8::jsonb, $9, $10, $11, $12::jsonb,
           'pending', $13, $14, $15::timestamptz, $16::timestamptz, $17, $18, $19::jsonb, '[]'::jsonb,
           $21::jsonb, $20::timestamptz, $20::timestamptz)
         ON CONFLICT (return_shipment_id) DO UPDATE SET
           remedy_id = EXCLUDED.remedy_id,
           support_request_id = EXCLUDED.support_request_id,
           order_id = EXCLUDED.order_id,
           outbound_shipment_id = EXCLUDED.outbound_shipment_id,
           affected_order_line_ids = EXCLUDED.affected_order_line_ids,
           return_directive = EXCLUDED.return_directive,
           ship_from_snapshot = EXCLUDED.ship_from_snapshot,
           destination_snapshot = EXCLUDED.destination_snapshot,
           facility_id = EXCLUDED.facility_id,
           facility_config_version = EXCLUDED.facility_config_version,
           selection_policy_version = EXCLUDED.selection_policy_version,
           package_requirements = EXCLUDED.package_requirements,
           cost_payer = EXCLUDED.cost_payer,
           cost_allocation_reference = EXCLUDED.cost_allocation_reference,
           ship_by_deadline_at = EXCLUDED.ship_by_deadline_at,
           return_by_deadline_at = EXCLUDED.return_by_deadline_at,
           policy_version = EXCLUDED.policy_version,
           idempotency_key = EXCLUDED.idempotency_key,
           milestones = EXCLUDED.milestones,
           exceptions = EXCLUDED.exceptions,
           intake_corrections = DEFAULT,
           duplicate_intake_scan_count = DEFAULT"#;
/// A requested return on the customer page.
pub const REQUESTED_CUSTOMER_SQL: &str = r#"INSERT INTO fulfillment_return_shipment_customer_pages (
           return_shipment_id, remedy_id, status, destination_display_name,
           destination_display_instructions, destination_region, destination_city, destination_state,
           ship_by_deadline_at, return_by_deadline_at, requested_at, updated_at
         )
         VALUES ($1, $2, 'requested', $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz, $10::timestamptz, $10::timestamptz)
         ON CONFLICT (return_shipment_id) DO UPDATE SET
           remedy_id = EXCLUDED.remedy_id,
           destination_display_name = EXCLUDED.destination_display_name,
           destination_display_instructions = EXCLUDED.destination_display_instructions,
           destination_region = EXCLUDED.destination_region,
           destination_city = EXCLUDED.destination_city,
           destination_state = EXCLUDED.destination_state,
           ship_by_deadline_at = EXCLUDED.ship_by_deadline_at,
           return_by_deadline_at = EXCLUDED.return_by_deadline_at"#;
/// A purchased label and its postage.
pub const LABEL_READY_OPERATOR_SQL: &str = r#"UPDATE fulfillment_return_shipment_operator_pages
         SET status = 'ready-to-ship', label_status = 'ready', carrier_name = $2, tracking_identifier = $3,
             label_provider_reference = $4, label_document_url = $5, postage_provider_name = $6,
             postage_provider_mode = $7, postage_provider_shipment_id = $8, postage_provider_label_id = $9,
             postage_amount_cents = $10, estimated_postage_amount_cents = $11, postage_currency = $12,
             label_failure_reason = NULL, label_failure_detail = NULL, label_ready_at = $13, updated_at = $13,
             milestones = milestones || $14::jsonb
         WHERE return_shipment_id = $1"#;
/// The label the customer prints.
pub const LABEL_READY_CUSTOMER_SQL: &str = r#"UPDATE fulfillment_return_shipment_customer_pages
         SET status = 'ready-to-ship', label_status = 'ready', carrier_name = $2, tracking_identifier = $3,
             label_document_url = $4, label_failure_reason = NULL, updated_at = $5
         WHERE return_shipment_id = $1"#;
/// A label the provider refused.
pub const LABEL_FAILED_OPERATOR_SQL: &str = r#"UPDATE fulfillment_return_shipment_operator_pages
         SET label_status = 'failed', label_failure_reason = $2, label_failure_detail = $3,
             label_failed_at = $4, updated_at = $4
         WHERE return_shipment_id = $1"#;
/// The refusal's reason, without its detail.
pub const LABEL_FAILED_CUSTOMER_SQL: &str = r#"UPDATE fulfillment_return_shipment_customer_pages
         SET label_status = 'failed', label_failure_reason = $2, updated_at = $3
         WHERE return_shipment_id = $1"#;
/// A voided label and its refund.
pub const LABEL_VOIDED_OPERATOR_SQL: &str = r#"UPDATE fulfillment_return_shipment_operator_pages
         SET label_status = 'voided', label_refund_status = $2, label_refund_reference = $3,
             label_voided_at = $4, updated_at = $4
         WHERE return_shipment_id = $1"#;
/// A void withdraws the customer's label.
pub const LABEL_VOIDED_CUSTOMER_SQL: &str = r#"UPDATE fulfillment_return_shipment_customer_pages
         SET label_status = 'voided', label_document_url = NULL, updated_at = $2
         WHERE return_shipment_id = $1"#;
/// A package received at the facility, which ends its exception.
pub const INTAKE_OPERATOR_SQL: &str = r#"UPDATE fulfillment_return_shipment_operator_pages
         SET status = 'received', received_at = $2, updated_at = $2,
             current_exception_type = NULL, current_exception_notes = NULL,
             facility_intake = $3::jsonb,
             milestones = milestones || $4::jsonb
         WHERE return_shipment_id = $1"#;
/// The receipt the customer sees.
pub const INTAKE_CUSTOMER_SQL: &str = r#"UPDATE fulfillment_return_shipment_customer_pages
         SET status = 'received', received_at = $2, updated_at = $2, current_exception_type = NULL
         WHERE return_shipment_id = $1"#;
/// A correction of the recorded intake: only the members it names change.
pub const CORRECTED_SQL: &str = r#"UPDATE fulfillment_return_shipment_operator_pages
         SET intake_corrections = intake_corrections || $2::jsonb,
             facility_intake = jsonb_set(
               jsonb_set(
                 jsonb_set(facility_intake, '{custodyIdentifier}',
                   COALESCE(to_jsonb($3::text), facility_intake->'custodyIdentifier')),
                 '{discrepancies}',
                 COALESCE((
                   SELECT jsonb_agg(
                     jsonb_set(jsonb_set(entry, '{owner}', COALESCE(to_jsonb($4::text), entry->'owner')),
                       '{nextAction}', COALESCE(to_jsonb($5::text), entry->'nextAction'))
                   ) FROM jsonb_array_elements(facility_intake->'discrepancies') entry
                 ), '[]'::jsonb)),
               '{lastCorrectedAt}', to_jsonb($6::text)),
             updated_at = $6::timestamptz
         WHERE return_shipment_id = $1"#;
/// One more scan of a package already received.
pub const DUPLICATE_SCAN_SQL: &str = r#"UPDATE fulfillment_return_shipment_operator_pages
         SET duplicate_intake_scan_count = duplicate_intake_scan_count + 1,
             updated_at = GREATEST(updated_at, $2::timestamptz)
         WHERE return_shipment_id = $1"#;
/// The return's current exception and one more entry in its history.
pub const EXCEPTION_OPERATOR_SQL: &str = r#"UPDATE fulfillment_return_shipment_operator_pages
         SET current_exception_type = $2, current_exception_notes = $3, updated_at = $4,
             exceptions = exceptions || $5::jsonb
         WHERE return_shipment_id = $1"#;
/// The exception's type, without its notes.
pub const EXCEPTION_CUSTOMER_SQL: &str = r#"UPDATE fulfillment_return_shipment_customer_pages
         SET current_exception_type = $2, updated_at = $3
         WHERE return_shipment_id = $1"#;
/// A package no return matches.
pub const PACKAGE_RECORDED_SQL: &str = r#"INSERT INTO fulfillment_unidentified_return_package_pages (
           unidentified_package_id, facility_id, station_id, operator_user_id, received_at,
           package_condition, seal_condition, measured_weight_ounces, evidence, custody_identifier,
           notes, owner, next_action, updated_at
         ) VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $5::timestamptz)
         ON CONFLICT (unidentified_package_id) DO UPDATE SET
           facility_id = EXCLUDED.facility_id,
           station_id = EXCLUDED.station_id,
           operator_user_id = EXCLUDED.operator_user_id,
           received_at = EXCLUDED.received_at,
           package_condition = EXCLUDED.package_condition,
           seal_condition = EXCLUDED.seal_condition,
           measured_weight_ounces = EXCLUDED.measured_weight_ounces,
           evidence = EXCLUDED.evidence,
           custody_identifier = EXCLUDED.custody_identifier,
           notes = EXCLUDED.notes,
           owner = EXCLUDED.owner,
           next_action = EXCLUDED.next_action,
           updated_at = EXCLUDED.updated_at"#;
/// The return a package was matched to.
pub const PACKAGE_RECONCILED_SQL: &str = r#"UPDATE fulfillment_unidentified_return_package_pages
         SET return_shipment_id = $2, reconciled_by_user_id = $3, reconciled_at = $4::timestamptz,
             reconciliation_reason = $5, updated_at = $4::timestamptz
         WHERE unidentified_package_id = $1"#;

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
    /// The incumbent handler throws where it reads a member of a missing or
    /// null destination, address, metadata, intake or correction, which
    /// quarantines the stream.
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

/// The value whose members the handler reads, or its throw over undefined or
/// null.
fn read(value: Option<&Value>) -> Result<&Value, Stop> {
    value.filter(|value| !value.is_null()).ok_or(Stop::Poison)
}

/// A member of a value that is neither undefined nor null; a primitive or array
/// has none of the names read here.
fn member<'a>(value: &'a Value, name: &str) -> Option<&'a Value> {
    value.as_object().and_then(|members| members.get(name))
}

/// `JSON.stringify([{ ... }])` over members in the incumbent's order, without
/// the undefined ones.
fn entry(members: &[(&str, Option<&Value>)]) -> String {
    let members: Vec<String> = members
        .iter()
        .filter_map(|(name, value)| value.map(|v| format!("\"{name}\":{}", js::stringify(v))))
        .collect();
    format!("[{{{}}}]", members.join(","))
}

/// `milestoneJson`.
fn milestone(status: &str, at: Option<&Value>, detail: Option<&Value>) -> Option<String> {
    let status = Value::from(status);
    Some(entry(&[
        ("status", Some(&status)),
        ("occurredAt", at),
        ("detail", detail),
    ]))
}

/// The incumbent's statements for a handled fact, in order, or `None` for
/// another type.
pub fn plan(row: &Fact) -> Result<Option<Vec<Statement>>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let get = |name| bind(data.get(name), name);
    let all = |sql, names: &[&'static str]| -> Result<Statement, Stop> {
        let values = names
            .iter()
            .map(|name| get(name))
            .collect::<Result<_, _>>()?;
        Ok(Statement { sql, values })
    };
    // `advanceStatus`: both pages' status and time, and the operator's milestone.
    let advance = |status: &str, at, detail, operator, customer| -> Result<Vec<Statement>, Stop> {
        let id = get("returnShipmentId")?;
        let time = get(at)?;
        let status_bind = Some(status.to_owned());
        Ok(vec![
            Statement {
                sql: operator,
                values: vec![
                    id.clone(),
                    status_bind.clone(),
                    time.clone(),
                    milestone(status, data.get(at), data.get(detail)),
                ],
            },
            Statement {
                sql: customer,
                values: vec![id, status_bind, time],
            },
        ])
    };
    Ok(Some(match kind {
        REQUESTED | REQUESTED_V2 => requested(data)?,
        LABEL_READY => {
            let mut operator = all(
                LABEL_READY_OPERATOR_SQL,
                &[
                    "returnShipmentId",
                    "carrierName",
                    "trackingIdentifier",
                    "labelProviderReference",
                    "labelDocumentUrl",
                    "postageProviderName",
                    "postageProviderMode",
                    "postageProviderShipmentId",
                    "postageProviderLabelId",
                    "postageAmountCents",
                    "estimatedPostageAmountCents",
                    "postageCurrency",
                    "readyAt",
                ],
            )?;
            operator.values.push(milestone(
                "ready-to-ship",
                data.get("readyAt"),
                Some(&Value::Null),
            ));
            let customer = all(
                LABEL_READY_CUSTOMER_SQL,
                &[
                    "returnShipmentId",
                    "carrierName",
                    "trackingIdentifier",
                    "labelDocumentUrl",
                    "readyAt",
                ],
            )?;
            vec![operator, customer]
        }
        LABEL_FAILED => vec![
            all(
                LABEL_FAILED_OPERATOR_SQL,
                &[
                    "returnShipmentId",
                    "failureReason",
                    "failureDetail",
                    "failedAt",
                ],
            )?,
            all(
                LABEL_FAILED_CUSTOMER_SQL,
                &["returnShipmentId", "failureReason", "failedAt"],
            )?,
        ],
        LABEL_VOIDED => vec![
            all(
                LABEL_VOIDED_OPERATOR_SQL,
                &[
                    "returnShipmentId",
                    "refundStatus",
                    "refundReference",
                    "voidedAt",
                ],
            )?,
            all(LABEL_VOIDED_CUSTOMER_SQL, &["returnShipmentId", "voidedAt"])?,
        ],
        CARRIER_ACCEPTED => advance(
            "carrier-accepted",
            "occurredAt",
            "detail",
            advance_operator!("carrier_accepted_at"),
            advance_customer!(),
        )?,
        IN_TRANSIT => advance(
            "in-transit",
            "occurredAt",
            "detail",
            advance_operator!(),
            advance_customer!(),
        )?,
        DELIVERED => advance(
            "delivered",
            "deliveredAt",
            "detail",
            advance_operator!("delivered_at"),
            advance_customer!("delivered_at"),
        )?,
        CANCELLED => advance(
            "cancelled",
            "cancelledAt",
            "reason",
            advance_operator!("cancelled_at"),
            advance_customer!("cancelled_at"),
        )?,
        EXPIRED => advance(
            "expired",
            "expiredAt",
            "reason",
            advance_operator!("return_expired_at"),
            advance_customer!("return_expired_at"),
        )?,
        INTAKE_COMPLETED => {
            let intake = read(data.get("intake"))?;
            let received = member(intake, "receivedAt");
            let id = get("returnShipmentId")?;
            let time = bind(received, "receivedAt")?;
            vec![
                Statement {
                    sql: INTAKE_OPERATOR_SQL,
                    values: vec![
                        id.clone(),
                        time.clone(),
                        Some(js::stringify(intake)),
                        milestone("received", received, member(intake, "disposition")),
                    ],
                },
                Statement {
                    sql: INTAKE_CUSTOMER_SQL,
                    values: vec![id, time],
                },
            ]
        }
        INTAKE_CORRECTED => {
            let correction = read(data.get("correction"))?;
            let text = |name| bind(member(correction, name), name);
            vec![Statement {
                sql: CORRECTED_SQL,
                values: vec![
                    get("returnShipmentId")?,
                    Some(format!("[{}]", js::stringify(correction))),
                    text("custodyIdentifier")?,
                    text("owner")?,
                    text("nextAction")?,
                    text("correctedAt")?,
                ],
            }]
        }
        DUPLICATE_SCAN => vec![all(
            DUPLICATE_SCAN_SQL,
            &["returnShipmentId", "observedAt"],
        )?],
        EXCEPTION_RAISED => {
            let mut operator = all(
                EXCEPTION_OPERATOR_SQL,
                &["returnShipmentId", "exceptionType", "notes", "raisedAt"],
            )?;
            operator.values.push(Some(entry(
                &["exceptionType", "notes", "raisedAt"].map(|name| (name, data.get(name))),
            )));
            let customer = all(
                EXCEPTION_CUSTOMER_SQL,
                &["returnShipmentId", "exceptionType", "raisedAt"],
            )?;
            vec![operator, customer]
        }
        PACKAGE_RECORDED => {
            let mut recorded = all(
                PACKAGE_RECORDED_SQL,
                &[
                    "unidentifiedPackageId",
                    "facilityId",
                    "stationId",
                    "operatorUserId",
                    "receivedAt",
                    "packageCondition",
                    "sealCondition",
                    "measuredWeightOunces",
                    "custodyIdentifier",
                    "notes",
                    "owner",
                    "nextAction",
                ],
            )?;
            // `JSON.stringify(undefined)` is undefined, bound as NULL.
            let evidence = data.get("evidence").map(js::stringify);
            recorded.values.insert(8, evidence);
            vec![recorded]
        }
        _ => vec![all(
            PACKAGE_RECONCILED_SQL,
            &[
                "unidentifiedPackageId",
                "returnShipmentId",
                "reconciledByUserId",
                "reconciledAt",
                "reason",
            ],
        )?],
    }))
}

/// Both pages of a requested return. The handler throws where the destination,
/// its address or the metadata is missing or null; the first write is rolled
/// back with the fact.
fn requested(data: &Map<String, Value>) -> Result<Vec<Statement>, Stop> {
    let get = |name| bind(data.get(name), name);
    let json = |name| data.get(name).map(js::stringify);
    let destination = read(data.get("destinationSnapshot"))?;
    let metadata = read(data.get("metadata"))?;
    let address = read(member(destination, "postalAddress"))?;
    let at = |name| bind(member(destination, name), name);
    let (facility, config, policy) = match member(destination, "destinationType") {
        Some(Value::String(kind)) if kind == "platform-facility" => (
            at("facilityId")?,
            at("configVersion")?,
            at("selectionPolicyVersion")?,
        ),
        _ => (None, at("snapshotVersion")?, at("snapshotVersion")?),
    };
    let id = get("returnShipmentId")?;
    Ok(vec![
        Statement {
            sql: REQUESTED_OPERATOR_SQL,
            values: vec![
                id.clone(),
                get("remedyId")?,
                get("supportRequestId")?,
                get("orderId")?,
                get("outboundShipmentId")?,
                get("returnDirective")?,
                json("shipFromSnapshot"),
                Some(js::stringify(destination)),
                facility,
                config,
                policy,
                json("packageRequirements"),
                get("costPayer")?,
                get("costAllocationReference")?,
                get("shipByDeadlineAt")?,
                get("returnByDeadlineAt")?,
                bind(member(metadata, "policyVersion"), "policyVersion")?,
                bind(member(metadata, "idempotencyKey"), "idempotencyKey")?,
                milestone("requested", data.get("requestedAt"), Some(&Value::Null)),
                get("requestedAt")?,
                // Version 1 has no lines.
                json("affectedOrderLineIds").or_else(|| Some("[]".to_owned())),
            ],
        },
        Statement {
            sql: REQUESTED_CUSTOMER_SQL,
            values: vec![
                id,
                get("remedyId")?,
                at("displayName")?,
                at("displayInstructions")?,
                at("region")?,
                bind(member(address, "city"), "city")?,
                bind(member(address, "state"), "state")?,
                get("shipByDeadlineAt")?,
                get("returnByDeadlineAt")?,
                get("requestedAt")?,
            ],
        },
    ])
}
