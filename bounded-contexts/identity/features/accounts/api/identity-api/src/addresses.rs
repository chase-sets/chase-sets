//! Where an account has things sent: `shipping-addresses/api/route.ts` and its queries.

use crate::{id, list::told};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;

pub const COLUMNS: &str = "shipping_address_id, account_id, label, recipient_name, company, line1, line2, city, \
    state, postal_code, country, phone, email, verification, is_default, is_archived, created_at, updated_at";

/// `GET /accounts/{accountId}/shipping-addresses`
pub async fn all(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    given: &str,
    query: &Query,
) -> Result<Answer, Failed> {
    let account = match id(given, "acc", "accountId") {
        Ok(account) => account,
        Err(refused) => return Ok(refused),
    };
    if !is_admin && caller.account_id != account {
        return Ok(crate::forbidden());
    }
    let archived = match query.get("includeArchived") {
        Some("true") => "",
        _ => " AND is_archived = false",
    };
    let sql = format!(
        "SELECT {COLUMNS} FROM identity_shipping_addresses WHERE account_id = $1{archived} \
            ORDER BY is_default DESC, updated_at DESC, label ASC"
    );
    let items = rows::all(db, &sql, &[Bind::Text(account)]).await?;
    let total = items.len() as i64;
    Ok(told(items, total))
}
