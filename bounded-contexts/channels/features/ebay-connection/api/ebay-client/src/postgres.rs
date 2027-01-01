//! A seller's binding and its current credential, read as the incumbent's
//! `current` reads them and rewritten as its `credentials.replace` does.
use crate::{Custody, Envelope, Keyring, PROVIDER, Sealed, TokenSet};
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};
use zeroize::Zeroizing;

/// The context whose tables and streams all of this is in.
pub const CHANNELS: &str = "channels";

/// `lockEbayConnectionBinding`. The credential is read by a second statement: one
/// that waited here for a rewrite would still see what stood before it.
pub(crate) const BINDING: &str = "SELECT binding_id, account_id, environment, current_connection_id, credential_reference, capabilities
    FROM channels_ebay_seller_bindings
    WHERE current_connection_id=$1 OR binding_id=(SELECT binding_id FROM channels_ebay_disconnect_records WHERE connection_id=$1)
    FOR UPDATE";
const CREDENTIAL: &str = "SELECT provider_key, environment, account_id, connection_id, key_id, created_at, updated_at, token_generation, envelope_revision, iv, ciphertext, tag FROM channels_connection_credentials WHERE row_id = $1";
/// The comparisons the incumbent also makes are with columns that nothing changes.
pub(crate) const REWRITE: &str = "UPDATE channels_connection_credentials
      SET token_generation = $1, envelope_revision = $2, key_id = $3, iv = $4, ciphertext = $5, tag = $6, updated_at = $7
      WHERE row_id = $8 AND token_generation = $9 AND envelope_revision = $10";

/// The credential a binding's current Connection uses.
pub struct Credential {
    pub binding_id: String,
    pub envelope: Envelope,
    pub sealed: Sealed,
    /// What the seller let Chase Sets do with it, by its names here.
    capabilities: Value,
}

impl Credential {
    pub fn allows(&self, capability: &str) -> bool {
        let allowed = self.capabilities.as_array();
        allowed.is_some_and(|allowed| allowed.iter().any(|name| name == capability))
    }
}

/// Whose a Connection of eBay's is, one that ended too.
pub struct Owner {
    pub account: Option<String>,
    pub environment: String,
}

/// `lockEbayConnectionBinding`: it stays locked until the transaction ends.
pub async fn owner(handler: &Handler<'_>, connection: &str) -> Result<Option<Owner>, Error> {
    let rows = handler.rows(BINDING, &[&connection]).await?;
    let owner = rows.first().map(|binding| {
        Ok(Owner {
            account: binding.try_get(1)?,
            environment: binding.try_get(2)?,
        })
    });
    let owner: Result<_, tokio_postgres::Error> = owner.transpose();
    owner.map_err(|_| Error::State)
}

/// The credential of `connection`, whose binding stays locked. None where the
/// incumbent refuses with `stale-authorization`: the Connection is not the
/// binding's current one, or its credential is missing or not its own.
pub async fn current(
    handler: &Handler<'_>,
    account: &str,
    connection: &str,
) -> Result<Option<Credential>, Error> {
    let binding = handler.prepare(BINDING).await?;
    let rows = handler.query(&binding, &[&connection]).await?;
    let Some(binding) = rows.first() else {
        return Ok(None);
    };
    let text = |at: usize| {
        binding
            .try_get::<_, Option<String>>(at)
            .map_err(|_| Error::State)
    };
    let (Some(binding_id), environment, Some(row_id)) = (text(0)?, text(2)?, text(4)?) else {
        return Ok(None);
    };
    if text(1)?.as_deref() != Some(account) || text(3)?.as_deref() != Some(connection) {
        return Ok(None);
    }
    let capabilities = binding.try_get(5).map_err(|_| Error::State)?;
    let credential = handler.prepare(CREDENTIAL).await?;
    let rows = handler.query(&credential, &[&row_id]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    let text = |at: usize| row.try_get::<_, String>(at).map_err(|_| Error::State);
    let bytes = |at: usize| row.try_get::<_, Vec<u8>>(at).map_err(|_| Error::State);
    let envelope = Envelope {
        row_id,
        provider: text(0)?,
        environment: text(1)?,
        account: text(2)?,
        connection: text(3)?,
        key_id: text(4)?,
        created_at: text(5)?,
        updated_at: text(6)?,
        generation: row.try_get(7).map_err(|_| Error::State)?,
        revision: row.try_get(8).map_err(|_| Error::State)?,
    };
    let sealed = Sealed {
        iv: bytes(9)?,
        ciphertext: bytes(10)?,
        tag: bytes(11)?,
    };
    let own = envelope.provider == PROVIDER
        && envelope.account == account
        && envelope.connection == connection
        && Some(&envelope.environment) == environment.as_ref();
    Ok(own.then_some(Credential {
        binding_id,
        envelope,
        sealed,
        capabilities,
    }))
}

/// What a seller must have allowed for eBay to be asked about their setup, listings and
/// orders.
pub(crate) const SELLER_SETUP: &str = "sellerSetup";

/// What eBay can be asked with for a seller now.
pub struct Grant {
    /// Its envelope says which grant this is, and it knows what else the seller allows.
    pub credential: Credential,
    pub access_token: Zeroizing<String>,
}

/// Why eBay cannot be asked about a seller.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ungranted {
    /// This deployment has no eBay application or no key that opens the credential.
    Here,
    /// `current` finds no credential.
    Missing,
    /// eBay's other environment issued it, it does not allow `sellerSetup`, or its access token
    /// is past its time.
    NotCurrent,
}

/// The grant of `connection`, whose binding stays locked until the caller's transaction
/// ends (`withSellerSetupCredential`). eBay is asked after that, never within it. None where
/// the incumbent refuses.
pub async fn grant(
    handler: &Handler<'_>,
    custody: &Custody,
    account: &str,
    connection: &str,
) -> Result<Option<Grant>, Error> {
    let granted = granted(handler, custody, account, connection).await?;
    Ok(granted.ok())
}

/// `grant`, and why there is none.
pub async fn granted(
    handler: &Handler<'_>,
    custody: &Custody,
    account: &str,
    connection: &str,
) -> Result<Result<Grant, Ungranted>, Error> {
    if custody.ebay.is_none() {
        return Ok(Err(Ungranted::Here));
    }
    let Some(credential) = current(handler, account, connection).await? else {
        return Ok(Err(Ungranted::Missing));
    };
    if !custody.issued(&credential.envelope) || !credential.allows(SELLER_SETUP) {
        return Ok(Err(Ungranted::NotCurrent));
    }
    let keyring = custody.keyring.as_ref();
    let opened = keyring.map(|keyring| keyring.open(&credential.envelope, &credential.sealed));
    let Some(Ok(tokens)) = opened else {
        return Ok(Err(Ungranted::Here));
    };
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    let now = since.map_err(|_| Error::State)?.as_millis();
    let good = tokens
        .access()
        .is_some_and(|(_, ends)| u128::try_from(ends).is_ok_and(|ends| ends > now));
    Ok(if good {
        Ok(Grant {
            credential,
            access_token: tokens.access_token,
        })
    } else {
        Err(Ungranted::NotCurrent)
    })
}

/// Stores `tokens` in a credential whose binding is locked and that held `before`, and
/// returns what its row then says (`Keyring::reseal`).
pub async fn replace(
    handler: &Handler<'_>,
    keyring: &Keyring,
    envelope: &Envelope,
    before: &TokenSet,
    tokens: &TokenSet,
    at: &str,
) -> Result<Envelope, Error> {
    let (after, sealed) = keyring
        .reseal(envelope, before, tokens, at)
        .ok_or(Error::State)?;
    let rewrite = handler.prepare(REWRITE).await?;
    let rewritten = handler
        .execute(
            &rewrite,
            &[
                &after.generation,
                &after.revision,
                &after.key_id,
                &sealed.iv,
                &sealed.ciphertext,
                &sealed.tag,
                &after.updated_at,
                &envelope.row_id,
                &envelope.generation,
                &envelope.revision,
            ],
        )
        .await?;
    (rewritten == 1).then_some(after).ok_or(Error::State)
}
