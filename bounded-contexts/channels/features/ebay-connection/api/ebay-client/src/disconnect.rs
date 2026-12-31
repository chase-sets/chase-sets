//! What disconnects a Connection for a job (`disconnectChannelConnectionInTransaction`
//! with `"unconfirmed"`): its connector's pairing is closed, an eBay Connection loses
//! its credential and what was kept for it, the seller's market evidence is withdrawn
//! and the disconnect is written to the Connection's history. No provider is asked.
//!
//! All of it but `Pairing::end_grant` belongs in one transaction of `closure::change`.
use crate::{
    DISCONNECTED, PROVIDER, Status,
    pairing::{LOCK_CONNECTION, LOCK_STREAM, stream},
    postgres::{Credential, current},
    read_connection,
};
use chase_sets_projection_runner::postgres::{
    Audit, Error, Handler,
    append::{Context, Decided, now},
};
use serde_json::json;

pub use crate::pairing::{AUTH, Pairing};

/// What the incumbent's `disconnectEffect` does to a Connection, in its order. The
/// first is `credentials.delete`, whose other comparisons are with columns that take
/// one value.
pub(crate) const DROP_CREDENTIAL: &str = "DELETE FROM channels_connection_credentials
        WHERE row_id = $1 AND token_generation = $2 AND envelope_revision = $3 AND account_id = $4
        AND connection_id = $5 AND provider_key = $6 AND environment = $7 AND key_id = $8
        AND created_at = $9";
pub(crate) const FORGET: [&str; 7] = [
    "DELETE FROM channels_ebay_credential_refresh WHERE connection_id=$1",
    "DELETE FROM channels_ebay_order_reads WHERE connection_id=$1",
    "DELETE FROM channels_ebay_order_lines WHERE connection_id=$1",
    "DELETE FROM channels_ebay_sale_links WHERE connection_id=$1",
    "DELETE FROM channel_order_attention WHERE connection_id=$1",
    "UPDATE channel_fulfillment_orders SET provider_order_status=NULL,revision=revision+1
     WHERE connection_id=$1 AND provider_order_status->>'surface'='ebay' AND provider_order_status->>'value'<>'closed'",
    "DELETE FROM channels_ebay_new_listings WHERE connection_id=$1",
];
pub(crate) const FAIL_OPERATIONS: &str = "UPDATE channel_outbound_operations SET status='failed',revision=revision+1,terminal_reason='connection-disconnected',terminal_at=$2::text::timestamptz
        WHERE connection_id=$1 AND status IN ('pending','in-flight')";
pub(crate) const RECORD: &str = "INSERT INTO channels_ebay_disconnect_records (connection_id,binding_id,account_id,remote_revocation,seller_instruction,disconnected_at)
        VALUES ($1,$2,$3,'unconfirmed','remove-chase-sets-access',$4::text::timestamptz)";
pub(crate) const UNBIND: &str = "UPDATE channels_ebay_seller_bindings SET current_connection_id=NULL,credential_reference=NULL,capabilities='[]' WHERE binding_id=$1";

/// `withdrawSellerMarketEvidence`, in its order.
pub const NAME_ACCOUNT: &str = "INSERT INTO channel_tcgplayer_seller_binding_accounts (account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING";
pub const LOCK_ACCOUNT: &str = "SELECT (closed_at IS NOT NULL) AS closed FROM channel_tcgplayer_seller_binding_accounts WHERE account_id=$1 FOR UPDATE";
pub(crate) const DROP_REQUESTS: &str =
    "DELETE FROM channel_seller_market_evidence_requests WHERE connection_id=$1 AND account_id=$2";
pub(crate) const FORGET_SCANNED: &str = "UPDATE channel_order_history_scans SET seller=NULL
     WHERE account_id=$1 AND ($2::text IS NULL OR connection_id=$2) AND seller IS NOT NULL";
pub(crate) const DROP_SELLER: &str = "DELETE FROM channel_tcgplayer_seller_bindings WHERE account_id=$1 AND ($2::text IS NULL OR connection_id=$2)";
pub(crate) const DROP_SUBJECT: &str =
    "DELETE FROM channel_seller_market_evidence_subjects WHERE connection_id=$1 AND account_id=$2
       RETURNING subject::text AS subject";
pub(crate) const QUEUE_WITHDRAWAL: &str = "INSERT INTO channel_seller_market_evidence_pending_withdrawals (subject,reason) VALUES ($1::text::uuid,'disconnected')
     ON CONFLICT (subject) DO NOTHING";
pub(crate) const DROP_CHECKS: &str = "DELETE FROM channels_ebay_listing_checks WHERE binding_id=$1";
pub(crate) const FORGET_SUBJECT: &str =
    "UPDATE channels_ebay_seller_bindings SET subject_fingerprint=NULL,subject_key_id=NULL,
                iv=NULL,ciphertext=NULL,tag=NULL WHERE binding_id=$1";

/// How a Connection stands to being removed.
pub enum Stand {
    /// It was disconnected before and has no credential any more.
    Ended,
    /// The length of its history, and an eBay Connection's credential.
    Connected(i64, Option<Box<Credential>>),
    /// Its records are not what the incumbent writes, for this reason.
    Refused(&'static str),
}

/// Locks a Connection of `account` at `provider` as the incumbent's `transact` does and
/// finds how it stands, and its pairing if that is open.
pub async fn stand(
    handler: &Handler<'_>,
    account: &str,
    provider: &str,
    connection: &str,
) -> Result<(Stand, Option<Pairing>), Error> {
    let ebay = provider == PROVIDER;
    let credential = match ebay {
        true => current(handler, account, connection).await?,
        false => None,
    };
    let stream = stream(connection);
    handler.rows(LOCK_STREAM, &[&stream]).await?;
    let history = handler.target_stream(&stream).await?;
    let Some(state) = read_connection(&history, connection)
        .filter(|state| state.account == account && state.provider == provider)
    else {
        return Ok((Stand::Refused("history-refused"), None));
    };
    handler.rows(LOCK_CONNECTION, &[&connection]).await?;
    let pairing = Pairing::last(handler, connection).await?;
    let pairing = pairing.filter(|pairing| !pairing.is_closed());
    let stand = match (state.status, credential) {
        (Status::Disconnected, None) => Stand::Ended,
        (Status::Disconnected, Some(_)) => Stand::Refused("credential-mismatch"),
        (_, None) if ebay => Stand::Refused("credential-mismatch"),
        (_, credential) => Stand::Connected(state.version, credential.map(Box::new)),
    };
    Ok((stand, pairing))
}

/// Disconnects a Connection whose pairing is closed, and forgets what was kept for it.
pub async fn disconnect(
    handler: &mut Handler<'_>,
    account: &str,
    connection: &str,
    version: i64,
    credential: Option<&Credential>,
) -> Result<(), Error> {
    if let Some(credential) = credential {
        forget_ebay(handler, account, connection, credential).await?;
    }
    withdraw_evidence(handler, account, connection).await?;
    let event = Decided {
        kind: DISCONNECTED,
        payload: json!({ "connectionId": connection }),
    };
    handler
        .append(&acting(account), &stream(connection), version, &[event])
        .await
}

/// `disconnectEffect` with `"unconfirmed"`.
async fn forget_ebay(
    handler: &Handler<'_>,
    account: &str,
    connection: &str,
    credential: &Credential,
) -> Result<(), Error> {
    let at = now()?;
    let envelope = &credential.envelope;
    let dropped = handler
        .run(
            DROP_CREDENTIAL,
            &[
                &envelope.row_id,
                &envelope.generation,
                &envelope.revision,
                &envelope.account,
                &envelope.connection,
                &envelope.provider,
                &envelope.environment,
                &envelope.key_id,
                &envelope.created_at,
            ],
        )
        .await?;
    if dropped != 1 {
        return Err(Error::State);
    }
    for sql in FORGET {
        handler.run(sql, &[&connection]).await?;
    }
    handler.run(FAIL_OPERATIONS, &[&connection, &at]).await?;
    let binding = &credential.binding_id;
    handler
        .run(RECORD, &[&connection, binding, &account, &at])
        .await?;
    handler.run(UNBIND, &[binding]).await?;
    Ok(())
}

/// `withdrawSellerMarketEvidence`.
async fn withdraw_evidence(
    handler: &Handler<'_>,
    account: &str,
    connection: &str,
) -> Result<(), Error> {
    handler.run(NAME_ACCOUNT, &[&account]).await?;
    handler.rows(LOCK_ACCOUNT, &[&account]).await?;
    handler.run(DROP_REQUESTS, &[&connection, &account]).await?;
    handler
        .run(FORGET_SCANNED, &[&account, &connection])
        .await?;
    handler.run(DROP_SELLER, &[&account, &connection]).await?;
    for row in handler.rows(DROP_SUBJECT, &[&connection, &account]).await? {
        let subject: String = row.try_get(0).map_err(|_| Error::State)?;
        handler.run(QUEUE_WITHDRAWAL, &[&subject]).await?;
    }
    Ok(())
}

/// Forgets who a binding's seller is at eBay (`forgetEbaySeller`).
pub async fn forget_seller(handler: &Handler<'_>, binding: &str) -> Result<(), Error> {
    handler.run(DROP_CHECKS, &[&binding]).await?;
    handler.run(FORGET_SUBJECT, &[&binding]).await?;
    Ok(())
}

/// `accountScopedWorkerContext`.
fn acting(account: &str) -> Context {
    Context {
        audit: Audit {
            performed_by_user_id: "usr_channels_worker".into(),
            for_account_id: account.into(),
            tenant_id: "tnt_channels_worker".into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}
