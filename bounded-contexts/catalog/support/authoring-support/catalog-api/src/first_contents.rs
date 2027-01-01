//! What can be in a product, and how sure it is: `seedProductContentConfiguration`. Each bootstrap writes these over
//! what is there. No route leads here.

use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{Pool, Type};
use serde_json::Value;

/// What the code says of each. `native-first-records.test.ts` writes it.
const IN_CODE: &str = include_str!("first/contents.json");

const TYPES: &str = "INSERT INTO catalog_product_content_types (content_type_id, key, display_name, status, sort_order, discovery_search_weight, updated_at) SELECT one.\"contentTypeId\", one.key, one.\"displayName\", 'active', one.\"sortOrder\", one.\"discoverySearchWeight\", now() FROM jsonb_to_recordset($1::text::jsonb) AS one(\"contentTypeId\" text, key text, \"displayName\" jsonb, \"sortOrder\" integer, \"discoverySearchWeight\" numeric) ON CONFLICT (content_type_id) DO UPDATE SET key = EXCLUDED.key, display_name = EXCLUDED.display_name, status = EXCLUDED.status, sort_order = EXCLUDED.sort_order, discovery_search_weight = EXCLUDED.discovery_search_weight, updated_at = EXCLUDED.updated_at RETURNING 1";
const POLICIES: &str = "INSERT INTO catalog_product_content_inclusion_policies (inclusion_policy_id, key, display_name, status, sort_order, updated_at) SELECT one.\"inclusionPolicyId\", one.key, one.\"displayName\", 'active', one.\"sortOrder\", now() FROM jsonb_to_recordset($1::text::jsonb) AS one(\"inclusionPolicyId\" text, key text, \"displayName\" jsonb, \"sortOrder\" integer) ON CONFLICT (inclusion_policy_id) DO UPDATE SET key = EXCLUDED.key, display_name = EXCLUDED.display_name, status = EXCLUDED.status, sort_order = EXCLUDED.sort_order, updated_at = EXCLUDED.updated_at RETURNING 1";

/// How many are as the code has them.
pub async fn make_sure(db: &Pool) -> Result<usize, Failed> {
    let in_code: Value = serde_json::from_str(IN_CODE).expect("the first contents are JSON");
    let mut db = db.session().await?;
    let mut stored = 0;
    for (sql, kind) in [(TYPES, "types"), (POLICIES, "policies")] {
        let all = in_code[kind].to_string();
        stored += db.query(sql, &[(&all as _, Type::TEXT)]).await?.len();
    }
    Ok(stored)
}
