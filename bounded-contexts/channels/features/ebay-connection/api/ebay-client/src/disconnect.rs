//! What disconnects a Connection for a job (`disconnectChannelConnectionInTransaction`
//! with `"unconfirmed"`): its connector's pairing is closed, an eBay Connection loses
//! its credential and what was kept for it, the seller's market evidence is withdrawn
//! and the disconnect is written to the Connection's history. No provider is asked.
//!
//! All of it but `Pairing::end_grant` belongs in one transaction of `closure::change`.
use crate::{
    DISCONNECTED, PROVIDER, Status,
    postgres::{Credential, current},
    read_connection,
};
use chase_sets_projection_runner::postgres::{
    Audit, Error, Handler,
    append::{Context, Decided, now},
};
use serde_json::json;

/// Where a connector's grant is ended before its pairing is.
pub const AUTH: &str = "auth";

pub(crate) const LOCK_STREAM: &str =
    "SELECT stream_id FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";
pub(crate) const LOCK_CONNECTION: &str =
    "SELECT connection_id FROM channel_connections WHERE connection_id=$1 FOR SHARE";
pub(crate) const PAIRING: &str =
    "SELECT pairing_id,account_id,user_id,state,revision,grant_id FROM channel_connector_pairings WHERE connection_id = $1
      ORDER BY created_sequence DESC LIMIT 1 FOR UPDATE";

/// What the incumbent's `close` does to a pairing, in its order but for the second, which
/// Auth has committed before.
pub(crate) const START_LIVENESS: &str = "INSERT INTO channel_connector_liveness_authority
      (connection_id,authority_generation,live_pairing_id,heartbeat_revision) VALUES ($1,1,$2,0)
     ON CONFLICT (connection_id) DO NOTHING RETURNING connection_id";
pub(crate) const LIVENESS: &str = "SELECT authority_generation FROM channel_connector_liveness_authority WHERE connection_id=$1 FOR UPDATE";
pub(crate) const END_LIVENESS: &str =
    "UPDATE channel_connector_liveness_authority SET authority_generation=authority_generation+1,
      live_pairing_id=$2, last_seen_at=NULL, served_poll_window_seconds=NULL,
      served_policy_identity=NULL, heartbeat_due_at=NULL
     WHERE connection_id=$1 AND authority_generation=$3 RETURNING connection_id";
pub(crate) const END_GRANT: &str = "UPDATE auth_connector_grants SET revoked_at = $5::text::timestamptz, revision = revision + 1,
        code_hash = NULL, access_hash = NULL, refresh_hash = NULL
        WHERE connection_id = $1 AND account_id = $2 AND pairing_id = $3 AND user_id = $4 AND revoked_at IS NULL";
pub(crate) const CLOSE_PAIRING: &str = "UPDATE channel_connector_pairings SET state = 'closed', closed_at = $1::text::timestamptz,
      code_hash = NULL, revision = revision + 1 WHERE pairing_id = $2 AND revision = $3 AND state = $4 RETURNING pairing_id";
/// Whose a Connection's first event is: a pairing's events are written as theirs.
pub(crate) const OPENING: &str = "SELECT tenant_id,for_account_id FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version LIMIT 1";
pub(crate) const PAIRING_CLOSED: &str = "channels.connector-pairing.closed";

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

/// A connector's pairing with a Connection that is not closed.
#[derive(PartialEq, Eq)]
pub struct Pairing {
    connection: String,
    id: String,
    account: String,
    user: String,
    state: String,
    revision: i32,
    grant: Option<String>,
}

impl Pairing {
    /// The Connection's last pairing, unless it is closed (`latest`).
    async fn open(handler: &Handler<'_>, connection: &str) -> Result<Option<Self>, Error> {
        let rows = handler.rows(PAIRING, &[&connection]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
        let pairing = Self {
            connection: connection.to_owned(),
            id: text(0)?,
            account: text(1)?,
            user: text(2)?,
            state: text(3)?,
            revision: row.try_get(4).map_err(|_| Error::State)?,
            grant: row.try_get(5).map_err(|_| Error::State)?,
        };
        Ok((pairing.state != "closed").then_some(pairing))
    }

    /// Ends the connector's access, in a transaction on `AUTH` that commits before the
    /// pairing is closed (`revokeConnectorPairing`). Doing so twice changes nothing.
    pub async fn end_grant(&self, handler: &Handler<'_>) -> Result<(), Error> {
        let Self {
            connection,
            account,
            id,
            user,
            ..
        } = self;
        handler
            .run(END_GRANT, &[connection, account, id, user, &now()?])
            .await?;
        Ok(())
    }

    /// Closes it, once its grant has ended (`close`).
    pub async fn close(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        let connection = &self.connection;
        let nobody: Option<&str> = None;
        let started = handler.rows(START_LIVENESS, &[connection, &nobody]).await?;
        if started.is_empty() {
            let rows = handler.rows(LIVENESS, &[connection]).await?;
            let row = rows.first().ok_or(Error::State)?;
            let generation: i64 = row.try_get(0).map_err(|_| Error::State)?;
            let ended = handler
                .rows(END_LIVENESS, &[connection, &nobody, &generation])
                .await?;
            if ended.len() != 1 {
                return Err(Error::State);
            }
        }
        let at = now()?;
        let closed = handler
            .rows(CLOSE_PAIRING, &[&at, &self.id, &self.revision, &self.state])
            .await?;
        if closed.len() != 1 {
            return Err(Error::State);
        }

        let rows = handler.rows(OPENING, &[&stream(connection)]).await?;
        let opening = rows.first().ok_or(Error::State)?;
        let text = |at: usize| opening.try_get(at).map_err(|_| Error::State);
        let context = Context {
            audit: Audit {
                performed_by_user_id: self.user.clone(),
                for_account_id: text(1)?,
                tenant_id: text(0)?,
            },
            trace_id: None,
            span_id: None,
            parent_span_id: None,
            trace_state: None,
        };
        let event = Decided {
            kind: PAIRING_CLOSED,
            payload: json!({
                "pairingId": self.id,
                "connectionId": connection,
                "accountId": self.account,
                "userId": self.user,
                "state": "closed",
                "revision": self.revision + 1,
                "grantId": self.grant,
                "occurredAt": at,
            }),
        };
        // Each revision of a pairing is one event of its stream.
        let stream = format!("channels.connector-pairing-{}", self.id);
        handler
            .append(&context, &stream, self.revision.into(), &[event])
            .await
    }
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
    let pairing = Pairing::open(handler, connection).await?;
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

fn stream(connection: &str) -> String {
    format!("channels.connection-{connection}")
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
