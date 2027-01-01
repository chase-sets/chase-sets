//! What a seller's sign-in at eBay comes to: a connection of theirs, or new access for the one they have
//! (`callback` of `ebay-connection/api/runtime.ts`).
//!
//! eBay is asked while no transaction is open. Everything that is kept is then one transaction.

use crate::{
    By, CHANNELS, Done, INVALID, STALE, Sellers, Stop, UNAVAILABLE, closed, fence_failed, finished,
    now, signing_in,
    signing_in::{Attempt, admitted},
};
use chase_sets_channels_api::for_ebay::{Fence, stream};
use chase_sets_channels_ebay::{
    CONNECTED, Custody, Envelope, Environment, PROVIDER, Status, TokenSet,
    pairing::LOCK_STREAM,
    postgres::{create, current, name, supersede},
    read_connection,
};
use chase_sets_channels_ebay_credential_refresh_runner::postgres::schedule_given;
use chase_sets_event_store::{Expected, room};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Error, Handler,
        append::{Context, Decided, now as instant},
    },
};
use serde_json::{Value, json};
use std::sync::Arc;
use zeroize::Zeroizing;

/// The most UTF-16 units eBay's code may have.
const CODE: usize = 8192;

pub const STILL: &str = "SELECT 1 FROM channels_ebay_oauth_attempts
          WHERE state_hash=$1 AND account_id=$2 AND candidate_connection_id=$3
          AND consumed_at IS NOT NULL AND expires_at>$4 FOR UPDATE";
pub const BIND: &str = "INSERT INTO channels_ebay_seller_bindings
          (binding_id,account_id,environment,subject_fingerprint,subject_key_id,iv,ciphertext,tag,capabilities)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'[]') ON CONFLICT (environment,subject_fingerprint) DO NOTHING";
pub const BOUND: &str = "SELECT * FROM channels_ebay_seller_bindings WHERE environment=$1 AND subject_fingerprint=$2 FOR UPDATE";
/// Whether eBay is still being asked to end what an earlier connection was allowed.
pub const REVOKING: &str = "SELECT 1 FROM channels_ebay_account_deletion_leases WHERE lease_key=$1 AND expires_at>clock_timestamp()";
pub const ENDED_SINCE: &str = "SELECT 1 FROM channels_ebay_disconnect_records WHERE binding_id=$1 AND disconnected_at >= $2 LIMIT 1";
pub const NAME_CONNECTION: &str = "UPDATE channels_ebay_seller_bindings SET current_connection_id=$2,credential_reference='pending' WHERE binding_id=$1";
pub const NAME_CREDENTIAL: &str = "UPDATE channels_ebay_seller_bindings SET credential_reference=$2,capabilities=$3 WHERE binding_id=$1";

/// `POST /callback`
pub async fn called_back(
    of: &Sellers,
    account: String,
    by: &By<'_>,
    sent: &Value,
) -> Result<Value, Stop> {
    let sent = closed(sent, ["state", "code"]).map(|sent| sent.map(Value::as_str));
    let Some([Some(state), Some(code)]) = sent else {
        return Err(INVALID);
    };
    let ebay = of.custody.ebay.as_ref().ok_or(UNAVAILABLE)?;
    if !(1..=CODE).contains(&js::length(code)) {
        return Err(INVALID);
    }
    let attempt = signing_in::consumed(of, account.clone(), state).await?;
    // Whatever becomes of this request, no other host may begin it anew.
    room::sends();
    let (tokens, user) = ebay
        .sign_in(code, &of.settings.ru_name)
        .await
        .map_err(|why| Stop::Refused(why.code()))?;
    let keyring = of.custody.keyring.as_ref();
    let fingerprint = keyring.and_then(|keyring| keyring.fingerprint(&user));
    let signed_in = SignedIn {
        environment: ebay.environment(),
        fingerprint: fingerprint.ok_or(UNAVAILABLE)?,
        context: by.made(&account),
        asker: by.context(&account),
        account,
        attempt,
        tokens,
        user,
    };
    let fence = Fence {
        db: &of.channels,
        marketplace: &of.marketplace,
    };
    let session = fence
        .open(&signed_in.attempt.candidate, Expected::Any)
        .await;
    let session = session.map_err(fence_failed)?;
    let (custody, wakes) = (Arc::clone(&of.custody), of.channels.wakes().is_some());
    let connection = finished(session, CHANNELS, wakes, async move |handler| {
        signed_in.keep(handler, &custody).await
    })
    .await?;
    Ok(json!({ "connectionId": connection }))
}

/// A seller as eBay tells of them, with what they gave.
struct SignedIn {
    account: String,
    environment: Environment,
    attempt: Attempt,
    tokens: TokenSet,
    user: Zeroizing<String>,
    fingerprint: String,
    context: Context,
    /// Who gave it, as the renewals are told of them.
    asker: Value,
}

/// An eBay seller that is this account's.
struct Seller {
    binding: String,
    connection: Option<String>,
}

impl SignedIn {
    /// Keeps the access for the connection the seller has or begins here, and tells which that is.
    async fn keep(&self, handler: &mut Handler<'_>, custody: &Custody) -> Done<String> {
        let seller = match self.seller(handler, custody).await? {
            Ok(seller) => seller,
            Err(why) => return Ok(Err(why)),
        };
        let envelope = match &seller.connection {
            Some(connection) => match self.renewed(handler, custody, connection).await? {
                Ok(envelope) => envelope,
                Err(why) => return Ok(Err(why)),
            },
            None => self.connected(handler, custody, &seller.binding).await?,
        };
        let allowed = &self.attempt.capabilities;
        handler
            .run(
                NAME_CREDENTIAL,
                &[&seller.binding, &envelope.row_id, allowed],
            )
            .await?;
        let is_scheduled = schedule_given(handler, &envelope, &self.tokens, &self.asker).await?;
        Ok(match is_scheduled {
            true => Ok(envelope.connection),
            false => Err("unavailable"),
        })
    }

    /// Who signed in, whose row stays locked. They are another account's for good once they are one's.
    async fn seller(&self, handler: &Handler<'_>, custody: &Custody) -> Done<Seller> {
        let Self {
            account,
            attempt,
            fingerprint,
            ..
        } = self;
        if let Err(why) = admitted(handler, account).await? {
            return Ok(Err(why));
        }
        let (hash, candidate) = (&attempt.hash, &attempt.candidate);
        let still = handler
            .rows(STILL, &[hash, account, candidate, &now()])
            .await?;
        if still.is_empty() {
            return Ok(Err(STALE));
        }
        let keyring = custody.keyring.as_ref().ok_or(Error::State)?;
        let environment = self.environment.as_str();
        let binding = name(handler).await?;
        let sealed = keyring.seal_subject(&binding, &self.user);
        let sealed = sealed.ok_or(Error::State)?;
        handler
            .run(
                BIND,
                &[
                    &binding,
                    account,
                    &environment,
                    fingerprint,
                    &sealed.key_id,
                    &sealed.iv,
                    &sealed.ciphertext,
                    &sealed.tag,
                ],
            )
            .await?;
        let rows = handler.rows(BOUND, &[&environment, fingerprint]).await?;
        let row = rows.first().ok_or(Error::State)?;
        let text = |name: &str| {
            let text = row.try_get::<_, Option<String>>(name);
            text.map_err(|_| Error::State)
        };
        if text("account_id")?.as_ref() != Some(account) {
            return Ok(Err("seller-conflict"));
        }
        if !text("subject_key_id")?.is_some_and(|key| keyring.has(&key)) {
            return Ok(Err("unavailable"));
        }
        let connection = text("current_connection_id")?;
        let renews = attempt.renews.as_ref().filter(|id| !id.is_empty());
        if renews.is_some() && renews != connection.as_ref() {
            return Ok(Err(STALE));
        }
        let binding = text("binding_id")?.ok_or(Error::State)?;
        // The lease first: who holds it moves the time of the disconnect before giving it back.
        let lease = format!("ebay-revocation:{binding}");
        let is_revoking = !handler.rows(REVOKING, &[&lease]).await?.is_empty();
        let ended = handler
            .rows(ENDED_SINCE, &[&binding, &attempt.created_at])
            .await?;
        if is_revoking || !ended.is_empty() {
            return Ok(Err(STALE));
        }
        Ok(Ok(Seller {
            binding,
            connection,
        }))
    }

    /// Gives the connection the seller has what they allowed now.
    async fn renewed(
        &self,
        handler: &Handler<'_>,
        custody: &Custody,
        connection: &str,
    ) -> Done<Envelope> {
        let Some(known) = current(handler, &self.account, connection).await? else {
            return Ok(Err(STALE));
        };
        let expected = self.attempt.generation;
        if expected.is_some_and(|expected| expected != known.envelope.generation) {
            return Ok(Err(STALE));
        }
        let stream = stream(connection);
        handler.rows(LOCK_STREAM, &[&stream]).await?;
        let history = handler.target_stream(&stream).await?;
        if history.is_empty() {
            return Ok(Err(STALE));
        }
        let Some(stands) = read_connection(&history, connection) else {
            return Ok(Err("invalid-input"));
        };
        if stands.status == Status::Disconnected || stands.account != self.account {
            return Ok(Err(STALE));
        }
        let keyring = custody.keyring.as_ref().ok_or(Error::State)?;
        let (envelope, tokens) = (&known.envelope, &self.tokens);
        let envelope = supersede(handler, keyring, envelope, tokens, &instant()?).await?;
        Ok(Ok(envelope))
    }

    /// Begins the connection this sign-in is for.
    async fn connected(
        &self,
        handler: &mut Handler<'_>,
        custody: &Custody,
        binding: &str,
    ) -> Result<Envelope, Error> {
        let (account, connection) = (&self.account, &self.attempt.candidate);
        handler
            .run(NAME_CONNECTION, &[&binding, connection])
            .await?;
        let keyring = custody.keyring.as_ref().ok_or(Error::State)?;
        let of = (account.as_str(), connection.as_str(), self.environment);
        let envelope = create(handler, keyring, of, &self.tokens, &instant()?).await?;
        let connected = [Decided {
            kind: CONNECTED,
            payload: json!({
                "connectionId": connection,
                "accountId": account,
                "providerKey": PROVIDER,
                "environment": self.environment.as_str(),
                "createdAt": instant()?,
            }),
        }];
        let stream = stream(connection);
        handler
            .append(&self.context, &stream, 0, &connected)
            .await?;
        Ok(envelope)
    }
}
