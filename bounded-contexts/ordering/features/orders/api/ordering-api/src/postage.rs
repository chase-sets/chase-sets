//! The postage policies of an operator: `features/postage-policies`.

use crate::{Row, counted, not_found, page};
use chase_sets_api_mounts::{
    Answer, Failed, Query, coerce,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{Pool, now};
use serde_json::{Value, json};

/// `selectPostagePolicySql`
macro_rules! policy {
    ($rest:literal) => {
        concat!(
            "\
SELECT
  policy_id,
  label,
  status,
  policy_version,
  payload,
  effective_from,
  effective_until,
  activation_reason,
  created_by_user_id,
  created_at,
  updated_at,
  activated_at,
  retired_at
FROM ordering_postage_policy_pages
",
            $rest
        )
    };
}

const POLICIES: &str = policy!(
    "ORDER BY status ASC, effective_from DESC, updated_at DESC
LIMIT $1 OFFSET $2"
);
const COUNT: &str = "SELECT COUNT(*) AS count FROM ordering_postage_policy_pages";
pub(crate) const POLICY: &str = policy!("WHERE policy_id = $1");
/// The time comes as text, as node-postgres sends it.
const ACTIVE: &str = policy!(
    "WHERE status = 'active'
  AND effective_from <= $1::text::timestamptz
  AND (effective_until IS NULL OR effective_until > $1::text::timestamptz)
ORDER BY activated_at DESC NULLS LAST, updated_at DESC
LIMIT 1"
);
const HISTORY: &str = "\
SELECT
  history_id::text,
  policy_id,
  event_type,
  actor_user_id,
  reason,
  status,
  policy_version,
  payload,
  effective_from,
  effective_until,
  recorded_at
FROM ordering_postage_policy_history
WHERE policy_id = $1
ORDER BY recorded_at DESC, ordering_postage_policy_history.history_id DESC";

pub(crate) const NOT_FOUND: &str = "Postage policy not found.";

/// `comparableFields`
const COMPARED: [&str; 14] = [
    "policyVersion",
    "maxLetterUnits",
    "maxLetterWeightOunces",
    "maxLetterThicknessInches",
    "maxLetterDeclaredValueAmount",
    "letterEnvelopeWeightOunces",
    "parcelPackagingWeightOunces",
    "parcelRequiredShippingOptions",
    "letterRequiredPhysicalFlags",
    "parcelRequiredPhysicalFlags",
    "signatureRequiredShippingOptions",
    "signatureRequiredDeclaredValueAmount",
    "signatureRequiredPhysicalFlags",
    "insuranceRequiredDeclaredValueAmount",
];

pub async fn list(db: &Pool, query: &Query) -> Result<Answer, Failed> {
    let page = match page(query) {
        Ok(page) => page,
        Err(refused) => return Ok(refused),
    };
    let total = all(db, COUNT, &[]).await?;
    let binds = [Bind::Whole(page.limit), Bind::Whole(page.offset)];
    let items = all(db, POLICIES, &binds).await?;
    Ok(Answer::ok(json!({
        "total": counted(total.first(), "count")?,
        "count": items.len(),
        "items": items,
    })))
}

/// The policy in force at a time, or now.
pub(crate) async fn active(db: &Pool, at: Option<&str>) -> Result<Option<Row>, Failed> {
    let now = now();
    let binds = [Bind::Text(at.unwrap_or(&now))];
    Ok(all(db, ACTIVE, &binds).await?.into_iter().next())
}

pub async fn in_force(db: &Pool, at: Option<&str>) -> Result<Answer, Failed> {
    let payload = match active(db, at).await? {
        Some(row) => row.get("payload").cloned().ok_or_else(unread)?,
        None => usual(),
    };
    Ok(Answer::ok(json!({ "payload": payload })))
}

/// `defaultPostagePolicy`
pub(crate) fn usual() -> Value {
    json!({
        "maxLetterUnits": 8,
        "maxLetterWeightOunces": 3.5,
        "maxLetterThicknessInches": 0.25,
        "maxLetterDeclaredValueAmount": 50,
        "letterEnvelopeWeightOunces": 0.4,
        "parcelPackagingWeightOunces": 2,
        "policyVersion": "default-postage-policy-v3",
        "parcelRequiredShippingOptions": ["expedited", "priority"],
        "letterRequiredPhysicalFlags": ["bendable"],
        "parcelRequiredPhysicalFlags": ["rigid", "metal", "jumbo", "irregular"],
        "signatureRequiredShippingOptions": ["priority"],
        "signatureRequiredDeclaredValueAmount": 250,
        "signatureRequiredPhysicalFlags": [],
        "insuranceRequiredDeclaredValueAmount": 500,
    })
}

pub async fn single(db: &Pool, id: &str) -> Result<Answer, Failed> {
    let of = [Bind::Text(id)];
    let Some(mut policy) = all(db, POLICY, &of).await?.into_iter().next() else {
        return Ok(not_found(NOT_FOUND));
    };
    let history = all(db, HISTORY, &of).await?;
    let active = active(db, None).await?;
    let other = active.filter(|active| active.get("policy_id") != policy.get("policy_id"));
    let compared = match other {
        Some(active) => compared(&active["payload"], &policy["payload"]),
        None => Vec::new(),
    };
    policy.insert("history".into(), json!(history));
    policy.insert("activeComparison".into(), compared.into());
    Ok(Answer::ok(Value::Object(policy)))
}

/// `comparePostagePolicies`
fn compared(active: &Value, candidate: &Value) -> Vec<Value> {
    let fields = COMPARED.iter().filter_map(|field| {
        let [active, candidate] = [active, candidate].map(|policy| written(&policy[*field]));
        (active != candidate)
            .then(|| json!({ "field": field, "activeValue": active, "candidateValue": candidate }))
    });
    fields.collect()
}

/// `formatComparableValue`
fn written(value: &Value) -> String {
    let text = |value: &Value| match value {
        Value::Null => String::new(),
        value => coerce::string(value).unwrap_or_default(),
    };
    let told = match value {
        Value::Array(items) => items.iter().map(text).collect::<Vec<_>>().join(", "),
        value if !value.is_null() => return text(value),
        _ => String::new(),
    };
    match told.as_str() {
        "" => "none".into(),
        _ => told,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_differs_is_compared() {
        let mut candidate = usual();
        candidate["maxLetterUnits"] = json!(4.0);
        candidate["signatureRequiredPhysicalFlags"] = json!(["metal", "jumbo"]);
        candidate["insuranceRequiredDeclaredValueAmount"] = Value::Null;
        candidate["note"] = json!("not compared");
        let told = |field: &str, active: &str, candidate: &str| json!({ "field": field, "activeValue": active, "candidateValue": candidate });
        assert!(compared(&usual(), &usual()).is_empty());
        let mut active = usual();
        active["maxLetterUnits"] = json!(3.5);
        assert_eq!(
            compared(&active, &candidate),
            [
                told("maxLetterUnits", "3.5", "4"),
                told("signatureRequiredPhysicalFlags", "none", "metal, jumbo"),
                told("insuranceRequiredDeclaredValueAmount", "500", "none"),
            ]
        );
        assert_eq!(written(&json!("")), "");
        assert_eq!(written(&json!(["a", null])), "a, ");
    }
}
