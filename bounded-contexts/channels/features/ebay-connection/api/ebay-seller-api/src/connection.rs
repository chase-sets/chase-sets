//! How a seller's eBay connection stands (`detail` of `ebay-connection/api/runtime.ts`).

use crate::{Done, Of, Sellers, Stop, sales, within};
use chase_sets_channels_ebay::{Status, pairing::LOCK_STREAM, postgres::owner, read_connection};
use chase_sets_projection_runner::postgres::{Handler, row::node_row};
use serde_json::{Map, Value};

pub const ALLOWED: &str = r#"SELECT capabilities,NULL::text AS "remoteRevocation" FROM channels_ebay_seller_bindings WHERE current_connection_id=$1 AND account_id=$2
        UNION ALL SELECT '[]'::jsonb,remote_revocation FROM channels_ebay_disconnect_records WHERE connection_id=$1 AND account_id=$2"#;
/// `credentialRenewalStopped`
pub const STOPPED: &str = "SELECT 1 FROM channels_ebay_credential_refresh WHERE connection_id=$1 AND last_outcome IN ('terminal','exhausted')";

/// `GET /connections/{id}`: null for a connection that is not this seller's.
pub async fn shown(of: &Sellers, which: Of, sees_sales: bool) -> Result<Value, Stop> {
    let asked = which.clone();
    let found = within(&of.channels, async move |handler| {
        detail(handler, &asked).await
    })
    .await?;
    let Some(mut detail) = found else {
        return Ok(Value::Null);
    };
    let sales = match sees_sales {
        true => sales::status(&of.channels, &which).await?,
        false => Value::Null,
    };
    detail.insert("authorizationAvailable".into(), of.is_enabled().into());
    detail.insert("sales".into(), sales);
    Ok(Value::Object(detail))
}

async fn detail(handler: &Handler<'_>, of: &Of) -> Done<Option<Map<String, Value>>> {
    let Of {
        account,
        connection,
    } = of;
    let binding = owner(handler, connection).await?;
    let binding = binding.filter(|binding| binding.account.as_ref() == Some(account));
    let Some(binding) = binding else {
        return Ok(Ok(None));
    };
    let allowed = handler.rows(ALLOWED, &[connection, account]).await?;
    let stream = format!("channels.connection-{connection}");
    handler.rows(LOCK_STREAM, &[&stream]).await?;
    let history = handler.target_stream(&stream).await?;
    let known = match history.is_empty() {
        true => None,
        false => match read_connection(&history, connection) {
            None => return Ok(Err("invalid-input")),
            known => known,
        },
    };
    let known = known.filter(|known| known.account == *account);
    let (Some(allowed), Some(known)) = (allowed.first(), known) else {
        return Ok(Ok(None));
    };
    let mut detail = node_row(allowed)?;
    detail.insert("environment".into(), binding.environment.into());
    let status = match known.status {
        Status::PendingSetup => "pending-setup",
        Status::Active => "active",
        Status::Paused => "paused",
        Status::Disconnected => "disconnected",
    };
    detail.insert("status".into(), status.into());
    let stopped = handler.rows(STOPPED, &[connection]).await?;
    detail.insert("renewalNeeded".into(), (!stopped.is_empty()).into());
    Ok(Ok(Some(detail)))
}
