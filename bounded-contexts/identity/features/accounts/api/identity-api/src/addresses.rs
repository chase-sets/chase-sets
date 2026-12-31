//! Where an account has things sent: `shipping-addresses/api/route.ts` and its queries.

use crate::{
    books::Book,
    commands::{Commands, Ended, refused},
    id,
    list::told,
};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::json;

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

/// `POST /accounts/:accountId/shipping-addresses/:shippingAddressId/default`, and `/archive`, without a key
pub async fn change(
    commands: &Commands<'_>,
    account: &str,
    id: &str,
    is_kept: bool,
    now: i64,
) -> Result<Answer, Ended> {
    let done = commands.carry_out(account, |book: &Book| {
        let is_archived = book.is_archived(id);
        let is_archived = is_archived.ok_or_else(|| refused("Shipping address not found."))?;
        if !is_kept {
            return Ok(book.archived(account, id, now)?);
        }
        if is_archived {
            let why = "Archived shipping addresses cannot be default.";
            return Err(refused(why));
        }
        Ok(book.chosen(account, id, now)?)
    });
    let version = done.await?.version;
    let status = if is_kept { "default-set" } else { "archived" };
    Ok(Answer::ok(
        json!({ "id": id, "version": version, "status": status }),
    ))
}
