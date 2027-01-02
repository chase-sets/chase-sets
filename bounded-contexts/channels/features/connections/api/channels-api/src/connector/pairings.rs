//! The pairing of a connection with the seller's extension: `runtime.ts` of the connector feed.
//!
//! Whoever looks at one locks the connection's stream, the connection and its last pairing, in this order, and only
//! then asks Auth. What Auth stores is committed there first, so what fails afterwards leaves a pairing without a
//! grant, which the next look closes, and never a grant without a pairing that knows of it.

use super::{
    BRIEFLY, Connector, Identity, Refusal, Seller, finish,
    grants::{self, Binding, Exchange, Grant, after, now_ms, random, uuid},
    said::{Asked, plain},
};
use crate::{
    NAME, Row, closing::stream, configuration::Which, connections, count, iso, millis, read_on,
    text,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_auth_request_actor::hashed;
use chase_sets_auth_request_actor::is_member;
use chase_sets_channels_ebay::pairing::{
    CLOSE_PAIRING, END_LIVENESS as MOVE_LIVENESS, LIVENESS, LOCK_CONNECTION, LOCK_STREAM, OPENING,
    PAIRING_CLOSED, START_LIVENESS,
};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Param, Session, Type, append, column, now,
};
use serde_json::{Value, json};
use std::{
    ops::{Deref, DerefMut},
    time::Instant,
};

pub const LATEST: &str = "SELECT * FROM channel_connector_pairings WHERE connection_id = $1
      ORDER BY created_sequence DESC LIMIT 1 FOR UPDATE";
pub const SEEN: &str =
    "SELECT last_seen_at FROM channel_connector_liveness_authority WHERE connection_id=$1";
pub const OPEN: &str = "INSERT INTO channel_connector_pairings
        (pairing_id, connection_id, account_id, user_id, state, revision, code_hash, code_expires_at, created_at)
        VALUES ($1,$2,$3,$4,'code',1,$5,$6::timestamptz,$7::timestamptz)";
/// The pairings a seller has given a code for and that are still their connection's last. Two are too many.
pub const WAITING: &str = "SELECT p.* FROM channel_connector_pairings p
         WHERE p.account_id = $1 AND p.user_id = $2 AND p.state = 'code'
           AND (SELECT event_type FROM event_store_events
             WHERE stream_id = 'channels.connection-' || p.connection_id
             ORDER BY stream_version DESC LIMIT 1)
             IN ('channels.connection.activated', 'channels.connection.paused', 'channels.connection.resumed')
           AND (p.code_expires_at <= $3::timestamptz) = $4
           AND NOT EXISTS (SELECT 1 FROM channel_connector_pairings newer
             WHERE newer.connection_id = p.connection_id AND newer.created_sequence > p.created_sequence)
         ORDER BY p.created_sequence DESC LIMIT 2";
pub const PAIR: &str = "UPDATE channel_connector_pairings SET state = 'paired', code_hash = NULL,
        grant_id = $1, revision = revision + 1 WHERE pairing_id = $2 AND revision = $3 AND state = 'code' RETURNING pairing_id";
/// `retryAfterConnectorRecovery`: what waited for the seller to sign in is tried again.
pub const RETRY: &str = "UPDATE channel_outbound_operations AS operation
     SET staged_hold_count=0, last_rejection_code=NULL,
         next_attempt_at=CASE WHEN operation.status='pending' THEN $2::timestamptz ELSE operation.next_attempt_at END,
         revision=CASE WHEN operation.status='pending' THEN operation.revision+1 ELSE operation.revision END
     FROM (
       SELECT operation_id FROM channel_outbound_operations
       WHERE connection_id=$1 AND status IN ('pending','in-flight') AND last_rejection_code = ANY($3::text[])
         AND ($4::timestamptz IS NULL OR (staged_hold_revision = revision AND staged_hold_at < $4::timestamptz))
       ORDER BY operation_id FOR UPDATE
     ) AS locked
     WHERE operation.operation_id=locked.operation_id";
/// And what is on its way now, whose reports may still say so.
pub const REMEMBER: &str = "UPDATE channel_connector_pairings SET session_recovered_reservations = ARRAY(
         SELECT DISTINCT reservation_id FROM channel_outbound_operations
         WHERE connection_id=$1 AND status='in-flight' AND claimant_kind='connector' AND reservation_id IS NOT NULL
         ORDER BY reservation_id)
       WHERE connection_id=$1 AND state='paired'";

const CODE_CREATED: &str = "channels.connector-pairing.code-created";
const PAIRED: &str = "channels.connector-pairing.paired";
/// How long a seller's code lasts.
pub const CODE_MS: i64 = 600_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum State {
    Code,
    Paired,
    Closed,
}

impl State {
    fn name(self) -> &'static str {
        match self {
            Self::Code => "code",
            Self::Paired => "paired",
            Self::Closed => "closed",
        }
    }
}

/// A row of `channel_connector_pairings`, but for the code of it.
struct Pairing {
    id: String,
    connection: String,
    account: String,
    user: String,
    state: State,
    revision: i64,
    code_ends: i64,
    grant: Option<String>,
}

impl Pairing {
    fn of(row: &Row) -> Result<Self, Failed> {
        let own = |name| text(row, name).map(str::to_owned);
        Ok(Self {
            id: own("pairing_id")?,
            connection: own("connection_id")?,
            account: own("account_id")?,
            user: own("user_id")?,
            state: match text(row, "state")? {
                "code" => State::Code,
                "paired" => State::Paired,
                "closed" => State::Closed,
                _ => return Err(rows::unread()),
            },
            revision: count(row, "revision")?,
            code_ends: millis(text(row, "code_expires_at")?)?,
            grant: row["grant_id"].as_str().map(str::to_owned),
        })
    }

    fn binding(&self) -> Binding<'_> {
        Binding {
            connection: &self.connection,
            account: &self.account,
            pairing: &self.id,
            user: &self.user,
        }
    }

    /// Whether this grant is the one it was given.
    fn has(&self, which: Which<'_>, grant: &Grant) -> Result<bool, Failed> {
        let of = grant.binding()?;
        Ok(of.connection == which.id
            && of.account == which.account
            && of.pairing == self.id
            && of.user == self.user
            && Some(grant.id()?) == self.grant.as_deref())
    }

    fn revision(&self) -> Result<i32, Failed> {
        i32::try_from(self.revision).map_err(|_| rows::unread())
    }
}

/// What a pairing comes to (`readAuthorityLocked`).
#[derive(Debug, Eq, PartialEq)]
enum Comes {
    Nothing,
    /// It is to be closed.
    Over,
    Live,
}

fn comes(state: State, is_open: bool, has_time: bool, is_granted: bool) -> Comes {
    match state {
        State::Closed => Comes::Nothing,
        _ if !is_open => Comes::Over,
        State::Code if has_time => Comes::Nothing,
        State::Paired if is_granted => Comes::Live,
        _ => Comes::Over,
    }
}

/// A connection to Auth beside one that is held. Where both are one database that one is used again, because
/// whoever holds one must not wait for another.
enum Beside<'a> {
    Held(&'a mut Session),
    Own(Box<Session>),
}

impl Deref for Beside<'_> {
    type Target = Session;
    fn deref(&self) -> &Session {
        match self {
            Self::Held(session) => session,
            Self::Own(session) => session,
        }
    }
}

impl DerefMut for Beside<'_> {
    fn deref_mut(&mut self) -> &mut Session {
        match self {
            Self::Held(session) => session,
            Self::Own(session) => session,
        }
    }
}

/// A connection nobody else changes before the transaction ends (`transact`).
pub struct Held {
    pub db: Session,
    pub standing: connections::Standing,
}

impl Connector {
    async fn beside<'a>(&self, held: &'a mut Session) -> Result<Beside<'a>, Refusal> {
        if self.auth.shares_connections_with(&self.db) {
            return Ok(Beside::Held(held));
        }
        Ok(Beside::Own(Box::new(self.auth.session().await?)))
    }

    pub async fn hold(&self, which: Which<'_>) -> Result<Held, Refusal> {
        plain(which.account)?;
        plain(which.id)?;
        let mut db = self.db.session().await?;
        db.begin().await?;
        match lock(&mut db, which).await {
            Ok(standing) => Ok(Held { db, standing }),
            Err(refusal) => finish(db, Err(refusal)).await,
        }
    }

    /// Ends a pairing and what it lets in (`close`).
    async fn close(&self, db: &mut Session, pairing: &Pairing) -> Result<(), Refusal> {
        if pairing.state == State::Closed {
            return Ok(());
        }
        change_liveness(db, &pairing.connection, None).await?;
        grants::end(&mut *self.beside(db).await?, pairing.binding()).await?;
        let (at, state) = (now(), pairing.state.name());
        let params: [Param<'_>; 4] = [
            (&at, Type::TEXT),
            (&pairing.id, Type::TEXT),
            (&pairing.revision()?, Type::INT4),
            (&state, Type::TEXT),
        ];
        if db.query(CLOSE_PAIRING, &params).await?.len() != 1 {
            return Err(Refusal::Conflict);
        }
        let grant = pairing.grant.as_deref();
        publish(
            db,
            pairing.binding(),
            State::Closed,
            pairing.revision + 1,
            grant,
        )
        .await
    }

    /// The grant of a pairing that lets an extension in now. One that is over is closed.
    async fn live(&self, held: &mut Held, which: Which<'_>) -> Result<Option<Grant>, Refusal> {
        let Some(pairing) = latest(&mut held.db, which.id).await? else {
            return Ok(None);
        };
        let grant = match &pairing.grant {
            Some(id) => grants::by_id(&mut *self.beside(&mut held.db).await?, id).await?,
            None => None,
        };
        let now = now_ms()?;
        let grant = match grant {
            Some(grant) if pairing.has(which, &grant)? && grant.is_valid(now)? => Some(grant),
            _ => None,
        };
        let is_open = held.standing.is_open();
        let has_time = pairing.code_ends > now;
        match comes(pairing.state, is_open, has_time, grant.is_some()) {
            Comes::Live => Ok(grant),
            Comes::Nothing => Ok(None),
            Comes::Over => {
                self.close(&mut held.db, &pairing).await?;
                Ok(None)
            }
        }
    }

    /// `connectorGrantorActive`: whether who paired an extension that is let in is still of the account.
    async fn has_grantor(
        &self,
        held: &mut Held,
        which: Which<'_>,
    ) -> Result<Option<bool>, Refusal> {
        let Some(grant) = self.live(held, which).await? else {
            return Ok(None);
        };
        let of = grant.binding()?;
        let mut auth = self.beside(&mut held.db).await?;
        Ok(Some(is_member(&mut auth, of.user, of.account).await?))
    }

    /// `withAuthority` for what an extension asks for, which who paired it has to be of the account for. Until when its
    /// token lasts, is told.
    pub async fn let_in(
        &self,
        held: &mut Held,
        which: Which<'_>,
        by: (&str, &Grant),
        identity: &mut Identity,
    ) -> Result<i64, Refusal> {
        let (until, is_one) = self.known(held, which, by, identity).await?;
        is_one.then_some(until).ok_or(Refusal::NotAllowed)
    }

    /// `withAuthority` for what it brings. Its token stood for this grant before the connection was held, and has to do
    /// so still, as the one of the last pairing. Until when it does is told, and whether who paired it is still of the
    /// account.
    pub async fn known(
        &self,
        held: &mut Held,
        which: Which<'_>,
        (token, grant): (&str, &Grant),
        identity: &mut Identity,
    ) -> Result<(i64, bool), Refusal> {
        let current = {
            let mut auth = self.beside(&mut held.db).await?;
            grants::by_access(&mut auth, token).await?
        };
        let live = self.live(held, which).await?;
        let (current, live) = current.zip(live).ok_or(Refusal::InvalidCredential)?;
        let (of, before) = (live.binding()?, grant.binding()?);
        if current.id()? != live.id()? || of.pairing != before.pairing {
            return Err(Refusal::InvalidCredential);
        }
        identity.is(which.id, Some(of.pairing));
        let mut auth = self.beside(&mut held.db).await?;
        let is_one = is_member(&mut auth, of.user, of.account).await?;
        Ok((current.access_ends()?, is_one))
    }

    /// `sellerAllowed`. Who asks acts for this account and may change its connections.
    async fn is_allowed(&self, seller: &Seller) -> Result<(), Refusal> {
        let mut auth = self.auth.session().await?;
        allowed(&mut auth, seller).await
    }

    /// `detail`
    pub async fn detail(
        &self,
        which: Which<'_>,
        identity: &mut Identity,
    ) -> Result<Value, Refusal> {
        let mut held = self.hold(which).await?;
        let done = self.told(&mut held, which, identity).await;
        finish(held.db, done).await
    }

    async fn told(
        &self,
        held: &mut Held,
        which: Which<'_>,
        identity: &mut Identity,
    ) -> Result<Value, Refusal> {
        identity.is(which.id, None);
        let before = latest(&mut held.db, which.id).await?;
        let grantor = self.has_grantor(held, which).await?;
        let pairing = latest(&mut held.db, which.id).await?;
        identity.is(which.id, pairing.as_ref().map(|pairing| &*pairing.id));
        let now = now_ms()?;
        let has_expired = before.is_some_and(|it| it.state == State::Code && it.code_ends <= now);
        let seen = read_on(&mut held.db, SEEN, &[(&which.id, Type::TEXT)]).await?;
        let seen = seen.first().and_then(|row| row["last_seen_at"].as_str());
        let state = match &pairing {
            _ if has_expired => "expired",
            None => "unpaired",
            Some(pairing) if pairing.state == State::Closed => "unpaired",
            Some(pairing) => pairing.state.name(),
        };
        let pairing = pairing.as_ref();
        Ok(json!({
            "state": state,
            "pairingId": pairing.map(|it| &it.id),
            "revision": pairing.map(|it| it.revision),
            "codeExpiresAt": pairing.map(|it| iso(it.code_ends)).transpose()?,
            "lastSeenAt": seen.map(|at| iso(millis(at)?)).transpose()?,
            // One whose grantor left still takes what comes in, but is refused work.
            "grantorActive": grantor.filter(|_| state == "paired"),
        }))
    }

    /// `createPairingCode`: a code for ten minutes, which ends the pairing there was. With `keeps`, one that a
    /// member of the account has paired stays, and the seller is told.
    pub async fn create(
        &self,
        which: Which<'_>,
        seller: &Seller,
        keeps: bool,
        identity: &mut Identity,
    ) -> Result<Value, Refusal> {
        self.is_allowed(seller).await?;
        let mut held = self.hold(which).await?;
        let done = self.created(&mut held, which, seller, keeps, identity);
        let done = done.await;
        finish(held.db, done).await
    }

    async fn created(
        &self,
        held: &mut Held,
        which: Which<'_>,
        seller: &Seller,
        keeps: bool,
        identity: &mut Identity,
    ) -> Result<Value, Refusal> {
        identity.is(which.id, None);
        let of: [Param<'_>; 1] = [(&which.account, Type::TEXT)];
        // Closing an account ends the pairings it finds. This refuses one asked for while that goes on.
        if !held.standing.takes_connector()
            || !held.db.query(connections::ENDED, &of).await?.is_empty()
        {
            return Err(Refusal::NotAllowed);
        }
        if keeps && self.has_grantor(held, which).await? == Some(true) {
            return Err(Refusal::Conflict);
        }
        let db = &mut held.db;
        if let Some(previous) = latest(db, which.id).await? {
            self.close(db, &previous).await?;
        }
        let id = format!("pair_{}", uuid()?);
        change_liveness(db, which.id, Some(&id)).await?;
        let code = URL_SAFE_NO_PAD.encode(random::<32>()?);
        let at = now_ms()?;
        let ends = after(at, CODE_MS)?;
        let params: [Param<'_>; 7] = [
            (&id, Type::TEXT),
            (&which.id, Type::TEXT),
            (&which.account, Type::TEXT),
            (&seller.user, Type::TEXT),
            (&hashed(&code), Type::TEXT),
            (&ends, Type::TEXT),
            (&after(at, 0)?, Type::TEXT),
        ];
        db.execute(OPEN, &params).await?;
        let of = Binding {
            connection: which.id,
            account: which.account,
            pairing: &id,
            user: &seller.user,
        };
        publish(db, of, State::Code, 1, None).await?;
        identity.is(which.id, Some(&id));
        Ok(json!({ "pairingId": id, "revision": 1, "code": code, "expiresAt": ends }))
    }

    /// The one pairing this seller has given a code for, or that they have none or several.
    async fn waiting(&self, seller: &Seller) -> Result<Pairing, Refusal> {
        let at = now();
        for has_expired in [false, true] {
            let binds = [
                Bind::Text(&seller.account),
                Bind::Text(&seller.user),
                Bind::Text(&at),
                Bind::Flag(has_expired),
            ];
            let found = rows::all(&self.db, WAITING, &binds).await?;
            if found.len() > 1 && !has_expired {
                return Err(Refusal::Ambiguous);
            }
            if let Some(row) = found.first() {
                return Ok(Pairing::of(row)?);
            }
        }
        Err(Refusal::InvalidCredential)
    }

    /// `authorizePairing`: lets in the extension that asks, and answers the code it is given tokens for. What it
    /// asked is known to be ours.
    pub async fn authorize(
        &self,
        asked: &Asked,
        seller: &Seller,
        identity: &mut Identity,
    ) -> Result<String, Refusal> {
        self.is_allowed(seller).await?;
        let found = self.waiting(seller).await?;
        let which = Which {
            account: &found.account,
            id: &found.connection,
        };
        let mut held = self.hold(which).await?;
        let done = self.granted(&mut held, asked, seller, &found, identity);
        let done = done.await;
        finish(held.db, done).await
    }

    async fn granted(
        &self,
        held: &mut Held,
        asked: &Asked,
        seller: &Seller,
        found: &Pairing,
        identity: &mut Identity,
    ) -> Result<String, Refusal> {
        let db = &mut held.db;
        allowed(&mut *self.beside(db).await?, seller).await?;
        let pairing = latest(db, &found.connection).await?;
        let is_same = |it: &Pairing| {
            it.id == found.id
                && it.state == State::Code
                && it.revision == found.revision
                && it.user == seller.user
                && it.account == seller.account
        };
        let pairing = pairing.filter(is_same).ok_or(Refusal::Conflict)?;
        identity.is(&pairing.connection, Some(&pairing.id));
        if pairing.code_ends <= now_ms()? {
            return Err(Refusal::Expired);
        }
        if !held.standing.takes_connector() {
            return Err(Refusal::NotAllowed);
        }
        let lifetimes = self.lifetimes()?;
        change_liveness(db, &pairing.connection, Some(&pairing.id)).await?;
        // Auth keeps the grant before the pairing names it. Left over, it is ended with the next code.
        let (grant, code) = {
            let mut auth = self.beside(db).await?;
            let since = seller.signed_in_at.as_deref();
            grants::authorize(&mut auth, asked, pairing.binding(), since, lifetimes).await?
        };
        let params: [Param<'_>; 3] = [
            (&grant, Type::TEXT),
            (&pairing.id, Type::TEXT),
            (&pairing.revision()?, Type::INT4),
        ];
        if db.query(PAIR, &params).await?.len() != 1 {
            return Err(Refusal::Conflict);
        }
        let next = pairing.revision + 1;
        publish(db, pairing.binding(), State::Paired, next, Some(&grant)).await?;
        Ok(code)
    }

    /// `unpair`
    pub async fn unpair(
        &self,
        which: Which<'_>,
        seller: &Seller,
        (id, revision): (&str, i64),
        identity: &mut Identity,
    ) -> Result<(), Refusal> {
        self.is_allowed(seller).await?;
        let mut held = self.hold(which).await?;
        let done = self.unpaired(&mut held.db, which, (id, revision), identity);
        let done = done.await;
        finish(held.db, done).await
    }

    async fn unpaired(
        &self,
        db: &mut Session,
        which: Which<'_>,
        (id, revision): (&str, i64),
        identity: &mut Identity,
    ) -> Result<(), Refusal> {
        identity.is(which.id, None);
        let pairing = latest(db, which.id).await?;
        let pairing = pairing.filter(|it| it.id == id).ok_or(Refusal::Conflict)?;
        identity.is(which.id, Some(id));
        if pairing.state != State::Closed && pairing.revision != revision {
            return Err(Refusal::Conflict);
        }
        self.close(db, &pairing).await
    }

    /// `exchange`: new tokens for an extension that is still let in. Auth gives them last, because that ends the
    /// ones it has. Until then whatever fails leaves those good, and the extension may ask again.
    pub async fn exchange(&self, sent: Value, identity: &mut Identity) -> Result<Value, Refusal> {
        let begun = Instant::now();
        let exchange = Exchange::of(sent)?;
        let is_first = matches!(exchange.read()?.1, grants::By::Code { .. });
        let lifetimes = self.lifetimes()?;
        let grant = grants::shown(&self.auth, &exchange).await?;
        let of = grant.binding()?;
        let which = Which {
            account: of.account,
            id: of.connection,
        };
        let mut held = self.hold(which).await?;
        let done = self.recovered(&mut held, which, &grant, is_first).await;
        finish(held.db, done).await?;
        // The pairing may have ended since. That ends its grant too, and then there is nothing to exchange.
        let mut tokens = grants::exchange(&self.auth, &exchange, lifetimes, begun).await?;
        identity.is(of.connection, Some(of.pairing));
        tokens["connection_id"] = of.connection.into();
        Ok(tokens)
    }

    async fn recovered(
        &self,
        held: &mut Held,
        which: Which<'_>,
        grant: &Grant,
        is_first: bool,
    ) -> Result<(), Refusal> {
        let live = self.live(held, which).await?;
        let live = live.ok_or(Refusal::InvalidCredential)?;
        // Another exchange may have used the same token up since it was looked at. Then this one is refused before it
        // releases what was held after that.
        if live.id()? != grant.id()? || live.revision()? != grant.revision()? {
            return Err(Refusal::InvalidCredential);
        }
        let reasons = ["staged-session", "staged-signIn"];
        let reasons = if is_first {
            &reasons[..]
        } else {
            &reasons[..1]
        };
        let (at, never) = (now(), None::<&str>);
        let params: [Param<'_>; 4] = [
            (&which.id, Type::TEXT),
            (&at, Type::TEXT),
            (&reasons, Type::TEXT_ARRAY),
            (&never, Type::TEXT),
        ];
        held.db.execute(RETRY, &params).await?;
        held.db.execute(REMEMBER, &params[..1]).await?;
        Ok(())
    }

    /// `revoke`: an extension gives its access up. Only a token with nothing to end is told to be none.
    pub async fn revoke(&self, token: &str, identity: &mut Identity) -> Result<(), Refusal> {
        let grant = grants::to_end(&mut self.auth.session().await?, token).await?;
        let grant = grant.ok_or(Refusal::InvalidCredential)?;
        let of = grant.binding()?;
        let which = Which {
            account: of.account,
            id: of.connection,
        };
        let mut held = self.hold(which).await?;
        let done = self.revoked(&mut held.db, &grant, identity).await;
        finish(held.db, done).await
    }

    async fn revoked(
        &self,
        db: &mut Session,
        grant: &Grant,
        identity: &mut Identity,
    ) -> Result<(), Refusal> {
        let of = grant.binding()?;
        let id = grant.id()?;
        let pairing = latest(db, of.connection).await?;
        let is_its_own = |it: &Pairing| it.id == of.pairing && it.grant.as_deref() == Some(id);
        let pairing = pairing.filter(is_its_own);
        let pairing = pairing.ok_or(Refusal::InvalidCredential)?;
        identity.is(of.connection, Some(of.pairing));
        self.close(db, &pairing).await
    }
}

async fn allowed(auth: &mut Session, seller: &Seller) -> Result<(), Refusal> {
    let is_one = is_member(auth, &seller.user, &seller.account).await?;
    is_one.then_some(()).ok_or(Refusal::NotAllowed)
}

async fn lock(db: &mut Session, which: Which<'_>) -> Result<connections::Standing, Refusal> {
    db.batch(BRIEFLY).await?;
    db.query(LOCK_STREAM, &[(&stream(which.id), Type::TEXT)])
        .await?;
    let standing = connections::standing(db, which).await?;
    let standing = standing.ok_or(Refusal::NotFound)?;
    db.query(LOCK_CONNECTION, &[(&which.id, Type::TEXT)])
        .await?;
    Ok(standing)
}

async fn latest(db: &mut Session, connection: &str) -> Result<Option<Pairing>, Failed> {
    let found = read_on(db, LATEST, &[(&connection, Type::TEXT)]).await?;
    found.first().map(Pairing::of).transpose()
}

/// `changeConnectorLivenessPairing`: whose heartbeats count from now on.
async fn change_liveness(
    db: &mut Session,
    connection: &str,
    pairing: Option<&str>,
) -> Result<(), Refusal> {
    let params: [Param<'_>; 2] = [(&connection, Type::TEXT), (&pairing, Type::TEXT)];
    if !db.query(START_LIVENESS, &params).await?.is_empty() {
        return Ok(());
    }
    let found = db.query(LIVENESS, &params[..1]).await?;
    let generation: i64 = column(found.first().ok_or(Refusal::Conflict)?, 0)?;
    let params: [Param<'_>; 3] = [
        (&connection, Type::TEXT),
        (&pairing, Type::TEXT),
        (&generation, Type::INT8),
    ];
    let moved = db.query(MOVE_LIVENESS, &params).await?;
    (moved.len() == 1).then_some(()).ok_or(Refusal::Conflict)
}

/// `publishPairing`: each revision of a pairing is one event of its stream, written as the connection's first.
async fn publish(
    db: &mut Session,
    of: Binding<'_>,
    state: State,
    revision: i64,
    grant: Option<&str>,
) -> Result<(), Refusal> {
    let connection = stream(of.connection);
    let opening = db.query(OPENING, &[(&connection, Type::TEXT)]).await?;
    let opening = opening.first().ok_or(Refusal::NotFound)?;
    let context = Context {
        tenant_id: column(opening, 0)?,
        performed_by_user_id: of.user.to_owned(),
        for_account_id: column(opening, 1)?,
        trace: None,
    };
    let event = NewEvent {
        kind: match state {
            State::Code => CODE_CREATED,
            State::Paired => PAIRED,
            State::Closed => PAIRING_CLOSED,
        },
        payload: json!({
            "pairingId": of.pairing,
            "connectionId": of.connection,
            "accountId": of.account,
            "userId": of.user,
            "state": state.name(),
            "revision": revision,
            "grantId": grant,
            "occurredAt": now(),
        }),
        metadata: Value::Null,
    };
    let stream = format!("{NAME}.connector-pairing-{}", of.pairing);
    let events = Append {
        stream: &stream,
        expected: Expected::Version(revision - 1),
        context: &context,
        events: &[event],
    };
    append(db, events).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pairing_lasts_while_its_connection_its_code_and_its_grant_do() {
        use Comes::{Live, Nothing, Over};
        for (state, is_open, has_time, is_granted, what) in [
            (State::Closed, false, false, false, Nothing),
            (State::Closed, true, true, true, Nothing),
            (State::Code, true, true, false, Nothing),
            (State::Code, true, false, false, Over),
            (State::Code, false, true, false, Over),
            // A code's time says nothing of who has paired with it.
            (State::Paired, true, false, true, Live),
            (State::Paired, true, true, false, Over),
            (State::Paired, false, true, true, Over),
        ] {
            assert_eq!(
                comes(state, is_open, has_time, is_granted),
                what,
                "{state:?}"
            );
        }
    }
}
