//! What a change a caller sent came to: `mutation-read-route.ts` and `read` of
//! `mutation-attempt.ts`. One answer stands for everything it does not tell.

use crate::{Row, digest, is_uuid, text, uncached};
use chase_sets_api_mounts::{
    Answer, Caller, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const UNAVAILABLE: &str = "Inventory result is unavailable.";

const RECEIPT: &str = "SELECT family, target_id, status, fingerprint_version, receipt_version, result, result_hash, completed_at \
    FROM inventory_mutation_attempts \
    WHERE attempt_key = $1 AND tenant_id = $2 AND actor_user_id = $3 \
        AND COALESCE(requesting_account_id, account_id) = $4";

/// `inventoryMutationFamilies`
pub const FAMILIES: [&str; 14] = [
    "item-create",
    "item-adjust",
    "stock-intake",
    "listing-stock-ensure",
    "hold-create",
    "hold-release",
    "location-create",
    "location-update",
    "location-archive",
    "restock-record",
    "import-create",
    "import-resolve-row",
    "import-commit",
    "import-commit-row",
];

/// What a caller, or a source this context derives one from, may name an attempt.
pub fn is_attempt(id: &str) -> bool {
    let derived = id
        .get(..4)
        .filter(|prefix| prefix.eq_ignore_ascii_case("iat_"));
    let is_derived = derived.is_some_and(|_| {
        let rest = &id.as_bytes()[4..];
        let is_plain = |byte: &u8| byte.is_ascii_alphanumeric() || b"_-".contains(byte);
        (32..=80).contains(&rest.len()) && rest.iter().all(is_plain)
    });
    is_derived || is_uuid(id)
}

/// `GET /mutation-attempts/{id}`
pub async fn single(db: &Pool, caller: &Caller, id: &str) -> Answer {
    let answer = match known(db, caller, id).await {
        Ok(Some(told)) => Answer::ok(told),
        Ok(None) | Err(_) => Answer::error(
            StatusCode::NOT_FOUND,
            "inventory_attempt_unavailable",
            UNAVAILABLE,
        ),
    };
    uncached(answer, "private, no-store")
}

pub async fn known(db: &Pool, caller: &Caller, id: &str) -> Result<Option<Value>, Failed> {
    if !is_attempt(id) {
        return Ok(None);
    }
    let key = digest(&format!("{id}\n"));
    let binds = [&key, &caller.tenant_id, &caller.user_id, &caller.account_id];
    let binds = binds.map(|text| Bind::Text(text));
    let row = rows::all(db, RECEIPT, &binds).await?.pop();
    row.map(|row| told(&row)).transpose().map(Option::flatten)
}

/// `validateReceipt`: whether a change was made, and the stored result is what it came to.
pub fn is_whole(row: &Row) -> Result<bool, Failed> {
    let result = row.get("result").ok_or_else(rows::unread)?;
    Ok(row["status"] == "succeeded"
        && row["receipt_version"] == 1
        && row["fingerprint_version"] == 1
        && FAMILIES.contains(&text(row, "family")?)
        && row["result_hash"] == fingerprint(result))
}

/// What a fingerprint is taken of begins with this.
pub const INTENT: &str = "inventory-intent/v1\n";

/// `inventoryMutationFingerprint`
pub fn fingerprint(value: &Value) -> String {
    digest(&format!("{INTENT}{}", js::identity(value)))
}

fn told(row: &Row) -> Result<Option<Value>, Failed> {
    let told = || {
        json!({
            "version": 1,
            "family": row["family"],
            "targetId": row["target_id"],
            "result": row["result"],
            "completedAt": row["completed_at"],
        })
    };
    Ok(is_whole(row)?.then(told))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_attempt_is_named_as_a_caller_or_a_source_names_it() {
        let derived = |length| format!("iat_{}", "a-_9".repeat(20).split_at(length).0);
        for (id, is_known) in [
            ("6f1e0f0a-1b2c-4d3e-8f90-0a1b2c3d4e5f", true),
            ("6F1E0F0A-1B2C-4D3E-BF90-0A1B2C3D4E5F", true),
            ("6f1e0f0a-1b2c-7d3e-8f90-0a1b2c3d4e5f", false),
            ("6f1e0f0a-1b2c-4d3e-7f90-0a1b2c3d4e5f", false),
            ("6f1e0f0a1b2c4d3e8f900a1b2c3d4e5f", false),
            (&derived(32), true),
            (&derived(80), true),
            (&derived(31), false),
            (&derived(80).replace("iat_", "IAT_"), true),
            (&format!("{}a", derived(80)), false),
            (&derived(32).replace('9', "."), false),
            ("iat\u{e9}", false),
            ("", false),
        ] {
            assert_eq!(is_attempt(id), is_known, "{id}");
        }
    }

    #[test]
    fn only_the_result_that_was_accepted_is_told() {
        let result = json!({ "b": [1, null], "a": "x" });
        let hash = digest("inventory-intent/v1\n{\"a\":\"x\",\"b\":[1,null]}");
        let row = |change: &dyn Fn(&mut Value)| {
            let mut row = json!({
                "family": "item-create", "target_id": "inv_1", "status": "succeeded", "fingerprint_version": 1,
                "receipt_version": 1, "result": result, "result_hash": hash, "completed_at": "2026-12-01T00:00:00.000Z",
            });
            change(&mut row);
            told(row.as_object().unwrap()).unwrap()
        };
        assert_eq!(
            row(&|_| ()).unwrap().to_string(),
            r#"{"version":1,"family":"item-create","targetId":"inv_1","result":{"b":[1,null],"a":"x"},"completedAt":"2026-12-01T00:00:00.000Z"}"#
        );
        for (column, value) in [
            ("status", json!("accepted")),
            ("fingerprint_version", json!(2)),
            ("receipt_version", json!(2)),
            ("family", json!("item-remove")),
            ("result", json!({ "a": "y", "b": [1, null] })),
        ] {
            assert_eq!(row(&|row| row[column] = value.clone()), None, "{column}");
        }
    }
}
