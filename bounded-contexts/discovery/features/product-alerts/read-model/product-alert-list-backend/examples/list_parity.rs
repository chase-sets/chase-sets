use std::io::{self, Read};

use chase_sets_discovery_product_alert_list::{PgRow, ResolvedActor, for_actor};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Actor {
    account_id: String,
    permissions: Vec<String>,
}

#[derive(Deserialize)]
struct Case {
    actor: Option<Actor>,
    rows: Vec<PgRow>,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    const LIMIT: usize = 1024 * 1024;
    let mut raw = Vec::new();
    io::stdin().take((LIMIT + 1) as u64).read_to_end(&mut raw)?;
    if raw.len() > LIMIT {
        return Err(io::Error::other("Product Alert fixture input too large").into());
    }
    let Case { actor, rows } = serde_json::from_slice(&raw)?;
    let result = match for_actor(actor.as_ref().map(|actor| ResolvedActor {
        account_id: &actor.account_id,
        permissions: &actor.permissions,
    })) {
        Err(denial) => {
            let (status, code, message_key) = denial.problem();
            json!({ "kind": "denied", "status": status, "code": code, "messageKey": message_key })
        }
        Ok(read) => {
            let (sql, params) = read.statement();
            let body = read.map(rows);
            match body {
                Ok(body) => json!({ "kind": "listed", "sql": sql, "params": params, "body": body }),
                Err(_) => json!({ "kind": "refused" }),
            }
        }
    };
    serde_json::to_writer(io::stdout().lock(), &result)?;
    Ok(())
}
