//! What each order paid for the postage bought here: Fulfillment's `read-model/order-postage.ts`.

use crate::{Row, column, text, texts, whole};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

pub const LABELS: &str = "SELECT label.subject_id AS lead, label.request_json->'orders' AS orders, NULL::text AS voided, NULL::text AS returned,
            COALESCE(label.provider_result_json->>'postageAmountCents', label.request_json->>'amountCents')::int AS cents
       FROM (SELECT DISTINCT COALESCE(request_json->>'combinedInto', subject_id) AS lead
               FROM fulfillment_postage_label_operations
              WHERE tenant_id=$1 AND seller_account_id=$2 AND subject_kind='channel-fulfillment-record'
                AND operation_kind='purchase-usps-label' AND subject_id=ANY($3::text[])
                AND status IN ('reserved','effect-applied')) AS held
       JOIN fulfillment_postage_label_operations label
         ON label.tenant_id=$1 AND label.seller_account_id=$2 AND label.subject_kind='channel-fulfillment-record'
        AND label.operation_kind='purchase-usps-label' AND label.subject_id=held.lead
      WHERE label.status='effect-applied' AND label.provider_mode='production'
        AND label.request_json->>'combinedInto' IS NULL
        AND COALESCE(label.provider_result_json->>'postageAmountCents', label.request_json->>'amountCents') IS NOT NULL
      UNION ALL
     SELECT label.subject_id, label.request_json->'orders', label.operation_id, NULL::text,
            COALESCE(label.provider_result_json->>'postageAmountCents', label.request_json->>'amountCents')::int
       FROM (SELECT DISTINCT COALESCE(request_json->>'combinedInto', subject_id) AS lead
               FROM fulfillment_postage_label_operations
              WHERE tenant_id=$1 AND seller_account_id=$2 AND subject_kind='channel-fulfillment-record'
                AND operation_kind='purchase-usps-label' AND subject_id=ANY($3::text[])
                AND status='failed-safe' AND closed_reason='label-voided') AS held
       JOIN fulfillment_postage_label_operations label
         ON label.tenant_id=$1 AND label.seller_account_id=$2 AND label.subject_kind='channel-fulfillment-record'
        AND label.operation_kind='purchase-usps-label' AND label.subject_id=held.lead
      WHERE label.status='failed-safe' AND label.closed_reason='label-voided' AND label.provider_mode='production'
        AND label.request_json->>'combinedInto' IS NULL
        AND COALESCE(label.provider_result_json->>'postageAmountCents', label.request_json->>'amountCents') IS NOT NULL
      UNION ALL
     SELECT subject_id, NULL::jsonb, NULL::text, NULL::text, NULL::int
       FROM fulfillment_postage_label_operations
      WHERE tenant_id=$1 AND seller_account_id=$2 AND subject_kind='channel-fulfillment-record'
        AND operation_kind='purchase-usps-label' AND subject_id=ANY($3::text[])
        AND status IN ('reserved','invoking','ambiguous','provider-succeeded','effect-applied')
      UNION ALL
     SELECT subject_id, NULL::jsonb, NULL::text, operation_id,
            CASE WHEN status='effect-applied'
              THEN COALESCE(provider_result_json->>'postageAmountCents', request_json->>'amountCents')::int END
       FROM fulfillment_postage_label_operations
      WHERE tenant_id=$1 AND seller_account_id=$2 AND subject_kind='channel-fulfillment-record'
        AND operation_kind='purchase-return-label' AND provider_mode='production' AND subject_id=ANY($3::text[])
        AND status IN ('reserved','invoking','ambiguous','provider-succeeded','effect-applied')";

/// `findPostageOperationsByDigests` of an order's record, and no more of each than is asked here.
pub const VOIDS: &str = "SELECT operation.key_digest, operation.status
     FROM fulfillment_postage_label_operations AS operation
     WHERE operation.tenant_id = $1
       AND operation.seller_account_id = $2
       AND operation.subject_kind = 'channel-fulfillment-record'
       AND operation.key_digest = ANY($3::text[])
       AND EXISTS (
    SELECT 1 FROM fulfillment_channel_fulfillment_record_tenant_resolutions AS authority
    WHERE authority.channel_fulfillment_record_id = operation.subject_id
      AND authority.status = 'resolved'
      AND authority.tenant_id = operation.tenant_id
      AND authority.seller_account_id = operation.seller_account_id
  )";

/// `OrderPostage`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Postage {
    Paid(i64),
    /// No label from here stands for the order.
    None,
    Unsettled,
}

fn hashed(text: &str) -> String {
    let hash = Sha256::digest(text.as_bytes());
    hash.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `channelFulfillmentRecordId`
pub fn record(connection: &str, provider: &str, order: &str) -> String {
    let key = js::stringify(&json!([connection, provider, order]));
    format!("cfr_{}", hashed(&key))
}

/// `channelLabelVoidDigest`
pub fn void(purchase: &str) -> String {
    hashed(&format!("channel-postage-void/v1\n{purchase}"))
}

/// `readOrderPostage`, of records in the order asked. A return label bought here is part of what the
/// order cost, but says nothing of one whose own postage was not bought here.
pub async fn read(
    db: &Pool,
    tenant: &str,
    account: &str,
    ids: &[String],
) -> Result<Vec<Postage>, Failed> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut asked: Vec<&str> = ids.iter().map(String::as_str).collect();
    asked.sort_unstable();
    asked.dedup();
    let (tenant, account) = (Bind::Text(tenant), Bind::Text(account));
    let labels = rows::all(db, LABELS, &[tenant, account, Bind::Texts(&asked)]).await?;
    let given_up = |label: &Row| {
        let purchase =
            ["voided", "returned"].map(|kind| label.get(kind).and_then(|of| of.as_str()));
        purchase.into_iter().flatten().next().map(void)
    };
    let voided: Vec<String> = labels.iter().filter_map(given_up).collect();
    let voids = if voided.is_empty() {
        Vec::new()
    } else {
        let voided: Vec<&str> = voided.iter().map(String::as_str).collect();
        rows::all(db, VOIDS, &[tenant, account, Bind::Texts(&voided)]).await?
    };
    settled(ids, &labels, &voids)
}

pub fn settled(ids: &[String], labels: &[Row], voids: &[Row]) -> Result<Vec<Postage>, Failed> {
    let mut answers = HashMap::new();
    for row in voids {
        answers.insert(text(row, "key_digest")?, text(row, "status")?);
    }
    let mut paid: HashMap<&str, i64> = HashMap::new();
    let mut unsettled = HashSet::new();
    let mut returns: HashMap<&str, i64> = HashMap::new();
    let mut returns_unsettled = HashSet::new();
    for label in labels {
        if let Some(returned) = column(label, "returned")?.as_str() {
            let lead = text(label, "lead")?;
            let cents = column(label, "cents")?;
            match answers.get(void(returned).as_str()).copied() {
                // Given back and refunded: it cost nothing.
                Some("effect-applied") => {}
                // Not asked for, or refused: it stays paid.
                None | Some("failed-safe") if !cents.is_null() => {
                    *returns.entry(lead).or_default() += whole(Some(cents))?;
                }
                _ => {
                    returns_unsettled.insert(lead);
                }
            }
            continue;
        }
        let mut members = texts(column(label, "orders")?);
        if members.is_empty() {
            members.push(text(label, "lead")?);
        }
        let voided = column(label, "voided")?.as_str();
        let refund = voided.and_then(|voided| answers.get(void(voided).as_str()).copied());
        if refund == Some("effect-applied") {
            continue;
        }
        let cents = column(label, "cents")?;
        if cents.is_null() || (voided.is_some() && refund != Some("failed-safe")) {
            unsettled.extend(members);
            continue;
        }
        let (cents, many) = (whole(Some(cents))?, members.len() as i64);
        for (position, id) in (0..).zip(members) {
            // The cents that do not divide go to the package's first orders.
            let share = cents.div_euclid(many) + i64::from(position < cents % many);
            *paid.entry(id).or_default() += share;
        }
    }
    let of = |id: &String| match paid.get(id.as_str()) {
        Some(_) if returns_unsettled.contains(id.as_str()) => Postage::Unsettled,
        Some(cents) => Postage::Paid(cents + returns.get(id.as_str()).unwrap_or(&0)),
        None if unsettled.contains(id.as_str()) => Postage::Unsettled,
        None => Postage::None,
    };
    Ok(ids.iter().map(of).collect())
}
