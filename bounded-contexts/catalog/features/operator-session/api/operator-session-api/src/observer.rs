//! Who sends what the extension saw: the grant it calls with, and whose grant that is.
//! `authorizeObservationGrant`.

use crate::{
    OperatorSession, Refused,
    grants::{self, Hash, first},
    turn::{self, lost},
};
use chase_sets_catalog_provider_scope_refresh_runner::postgres::extension::Sender;
use chase_sets_event_store::{DbError, Param, Type};
use http::StatusCode;

/// The id is read as a text in this crate's statements, and sent as one.
pub const WHOSE: &str = "SELECT id::text, creator_user_id, creator_membership_id
           FROM catalog_operator_session_grants
          WHERE token_hash = $1 AND revoked_at IS NULL AND clock_timestamp() < idle_expires_at";
pub const LOSE: &str = "UPDATE catalog_operator_session_grants
            SET revoked_at = clock_timestamp(), revoke_reason = 'authority-lost'
          WHERE id = $1::uuid AND token_hash = $2 AND revoked_at IS NULL
          RETURNING id";
pub const RENEW: &str = "UPDATE catalog_operator_session_grants
              SET last_used_at = clock_timestamp(), idle_expires_at = clock_timestamp() + interval '30 days'
            WHERE id = $1::uuid AND token_hash = $2 AND revoked_at IS NULL AND clock_timestamp() < idle_expires_at
            RETURNING id";

impl OperatorSession {
    /// Takes the grant of a request for used just now, if who made it operates the platform still. A grant
    /// of somebody who does not is ended.
    pub async fn observer(&self, sent: Option<Hash>) -> Result<Sender, Refused> {
        let hash = sent.ok_or_else(Refused::no_grant)?;
        grants::unended(&self.catalog, &hash).await?;
        let hash = hash.0.as_slice();
        let hash: Param<'_> = (&hash, Type::BYTEA);
        let mut turn = turn::taken(&self.catalog, turn::GRANTS).await?;
        let found = first(&mut turn, WHOSE, &[(hash.0, hash.1.clone())]).await?;
        let mut found = found.ok_or_else(Refused::no_grant)?;
        let mut text = |name: &str| match found.remove(name) {
            Some(serde_json::Value::String(text)) => Ok(text),
            _ => Err(lost(DbError::Column)),
        };
        let grant = text("id")?;
        let (user, membership) = (text("creator_user_id")?, text("creator_membership_id")?);

        let operates =
            chase_sets_identity_api::operates_still(&self.identity, &user, &membership).await;
        let operates =
            operates.map_err(|_| Refused::no_authority("who made the grant cannot be read"))?;
        let own: [Param<'_>; 2] = [(&grant, Type::TEXT), hash];
        if !operates {
            turn.query(LOSE, &own).await.map_err(lost)?;
            // Where that is not stored, the next request finds the same.
            let _ = turn.commit().await;
            return Err(Refused::told(StatusCode::FORBIDDEN, "authority-lost"));
        }
        let renewed = turn.query(RENEW, &own).await.map_err(lost)?;
        if renewed.is_empty() {
            return Err(Refused::no_grant());
        }
        turn.commit().await.map_err(lost)?;
        Ok(Sender {
            grant,
            user,
            membership,
        })
    }
}
