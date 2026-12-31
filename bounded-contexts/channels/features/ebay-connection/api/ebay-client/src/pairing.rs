//! The pairing of a seller's browser extension with a Connection, and how it ends (`latest` and `close` of the
//! connector feed's `runtime.ts`).
use chase_sets_projection_runner::postgres::{
    Audit, Error, Handler,
    append::{Context, Decided, now},
};
use serde_json::json;

/// Where a connector's grant is ended before its pairing is.
pub const AUTH: &str = "auth";

/// What `transact` locks before anything else.
pub const LOCK_STREAM: &str =
    "SELECT stream_id FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";
pub const LOCK_CONNECTION: &str =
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

/// A connector's pairing with a Connection.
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
    /// The Connection's last pairing (`latest`), which nobody else changes before the transaction ends.
    pub async fn last(handler: &Handler<'_>, connection: &str) -> Result<Option<Self>, Error> {
        let rows = handler.rows(PAIRING, &[&connection]).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
        Ok(Some(Self {
            connection: connection.to_owned(),
            id: text(0)?,
            account: text(1)?,
            user: text(2)?,
            state: text(3)?,
            revision: row.try_get(4).map_err(|_| Error::State)?,
            grant: row.try_get(5).map_err(|_| Error::State)?,
        }))
    }

    pub fn is_closed(&self) -> bool {
        self.state == "closed"
    }

    /// Whether it is this one, as it was then.
    pub fn is(&self, id: &str, revision: i32) -> bool {
        self.id == id && self.revision == revision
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

pub(crate) fn stream(connection: &str) -> String {
    format!("channels.connection-{connection}")
}
