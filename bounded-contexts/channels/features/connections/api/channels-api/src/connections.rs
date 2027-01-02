//! A seller's channel connections: `connections/api/route.ts` over `connections/read-model/queries.ts`,
//! and one of them as its events tell it, `loadOwned` of `runtime.ts`.

pub mod ebay;
mod ending;
pub mod revoking;

use crate::{
    NAME, Row,
    closing::{Fence, Stop, stream},
    configuration::Which,
    cursor, holds_null, refused, safe, sent, text, told,
};
use chase_sets_api_mounts::{
    Answer, Body, Commits, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_channels_connection_runner::{
    ACTIVATED, CONNECTED, Connected, DISCONNECTED, PAUSED, RESUMED, activated, connected,
    connection_only,
};
use chase_sets_channels_ebay::Custody;
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, Session, StoreError, Stored, create_id, now,
    read_stream, room::changes_only_databases,
};
use chase_sets_policy_documents::{
    Definition,
    reads::{Policy, Wrong, in_force},
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};
use std::sync::Arc;

pub const LIST: &str =
    "SELECT connection_id, account_id, provider_key, environment, status, created_at, bindings
     FROM channel_connections
     WHERE account_id = $1
       AND status = ANY($2::text[])
       
     ORDER BY created_at_instant DESC, connection_id DESC
     LIMIT $3";

pub const AFTER: &str =
    "SELECT connection_id, account_id, provider_key, environment, status, created_at, bindings
     FROM channel_connections
     WHERE account_id = $1
       AND status = ANY($2::text[])
       AND (created_at_instant, connection_id) < ($4::timestamptz, $5::text)
     ORDER BY created_at_instant DESC, connection_id DESC
     LIMIT $3";

pub const ONE: &str =
    "SELECT connection_id, account_id, provider_key, environment, status, created_at, bindings
     FROM channel_connections
     WHERE account_id = $1 AND connection_id = $2";

/// `tcgplayerSellerAccountClosed`
pub const ENDED: &str = "SELECT 1 FROM channel_tcgplayer_seller_binding_accounts WHERE account_id=$1 AND closed_at IS NOT NULL";

const TCGPLAYER: &str = "tcgplayer";
const EBAY: &str = "ebay";

const STAGED_IMPORT: Definition = Definition {
    context: NAME,
    key: "channels.tcgplayer-staged-import",
    schema: "{ maxRowsPerBatch: safe integer 1-1000000 }",
    source: NAME,
};

/// `cursorVersion`
const VERSION: &str = "channels-connections/v1";

/// `channelConnectionStatuses`
const STATUSES: [&str; 4] = ["pending-setup", "active", "paused", "disconnected"];

/// The cursor of a list that names no status, and what that list has.
const USUAL: &str = "default";

/// `toPublicChannelConnection` and `allowedChannelConnectionActions`
fn public(connection: &Connected<'_>, status: &str, locations: Vec<&str>) -> Value {
    let actions: &[&str] = match status {
        "active" => &["pause", "disconnect"],
        "paused" => &["resume", "disconnect"],
        "pending-setup" => &["disconnect"],
        _ => &[],
    };
    json!({
        "connectionId": connection.connection,
        "providerKey": connection.provider,
        "environment": connection.environment,
        "status": status,
        "createdAt": connection.created_at,
        "allowedActions": actions,
        "storageLocationIds": locations,
    })
}

/// `rowToPublic`: a row that is no connection is not told in part.
fn told_of(row: &Row) -> Result<Value, Failed> {
    let known = json!({
        "connectionId": told(row, "connection_id")?,
        "accountId": told(row, "account_id")?,
        "providerKey": told(row, "provider_key")?,
        "environment": told(row, "environment")?,
        "createdAt": told(row, "created_at")?,
    });
    let known = known.as_object().and_then(connected);
    let known = known.ok_or_else(rows::unread)?;
    let status = text(row, "status")?;
    let bindings = row.get("bindings").and_then(Value::as_array);
    let ids = bindings.ok_or_else(rows::unread)?.iter().map(|binding| {
        let id = binding.get("storageLocationId")?.as_str()?;
        is_opaque(id).then_some(id)
    });
    let ids: Vec<&str> = ids.collect::<Option<_>>().ok_or_else(rows::unread)?;
    let is_once = |(at, id): (usize, &&str)| !ids[..at].contains(id);
    if !STATUSES.contains(&status) || ids.len() > 200 || !ids.iter().enumerate().all(is_once) {
        return Err(rows::unread());
    }
    Ok(public(&known, status, ids))
}

/// `assertOpaqueId` of a text a request carries.
pub fn is_opaque(id: &str) -> bool {
    (1..=128).contains(&id.chars().count())
}

/// `getPublicChannelConnection`: as the projection has it.
pub async fn projected(db: &Pool, account: &str, id: &str) -> Result<Option<Value>, Failed> {
    if !is_opaque(id) {
        return Err(Failed("an id is longer than any connection's".into()));
    }
    let row = rows::all(db, ONE, &[Bind::Text(account), Bind::Text(id)]).await?;
    row.first().map(told_of).transpose()
}

/// What a caller asks of the list.
#[derive(Debug, Eq, PartialEq)]
struct Asked<'a> {
    cursor: Option<&'a str>,
    limit: i64,
    status: Option<&'a str>,
}

impl<'a> Asked<'a> {
    /// `parseListQuery`
    fn read(query: &'a Query) -> Option<Self> {
        let is_known = |name| matches!(name, "cursor" | "limit" | "status");
        let is_once = |name| is_known(name) && query.all(name).count() == 1;
        if query.has_nameless() || !query.names().all(is_once) {
            return None;
        }
        let limit = match query.get("limit") {
            None => 50,
            Some(limit) if limit.starts_with(|c: char| matches!(c, '1'..='9')) => {
                let limit = limit.parse().ok()?;
                (1..=100).contains(&limit).then_some(limit)?
            }
            Some(_) => return None,
        };
        let cursor = query.get("cursor");
        let status = query.get("status");
        let is_page = cursor.is_none_or(|cursor| cursor::is_plain(cursor, 512))
            && status.is_none_or(|status| STATUSES.contains(&status));
        is_page.then_some(Self {
            cursor,
            limit,
            status,
        })
    }

    fn predicate(&self) -> &'a str {
        self.status.unwrap_or(USUAL)
    }
}

/// `encodeCursor`
fn next(account: &str, predicate: &str, created_at: &str, id: &str) -> String {
    cursor::written(&json!({
        "version": VERSION,
        "accountId": account,
        "predicate": predicate,
        "createdAt": created_at,
        "connectionId": id,
    }))
}

/// `decodeCursor`: when the last one told was made, and its id.
fn after(cursor: &str, account: &str, predicate: &str) -> Option<(String, String)> {
    let value = cursor::exactly(cursor)?;
    let names = [
        "version",
        "accountId",
        "predicate",
        "createdAt",
        "connectionId",
    ];
    let row = cursor::members(&value, &names)?;
    let said = |name: &str| row[name].as_str();
    // The rest of a connection only has to be one, for its time and id to be looked at.
    let known = json!({
        "connectionId": row["connectionId"],
        "accountId": row["accountId"],
        "providerKey": "none",
        "environment": "sandbox",
        "createdAt": row["createdAt"],
    });
    let known = known.as_object().and_then(connected)?;
    let is_ours = said("version") == Some(VERSION)
        && known.account == account
        && said("predicate") == Some(predicate);
    is_ours.then(|| (known.created_at.to_owned(), known.connection.to_owned()))
}

fn invalid_page() -> Answer {
    refused(StatusCode::BAD_REQUEST, "invalid-page")
}

/// `GET /connections`
pub async fn list(db: &Pool, account: &str, query: &Query) -> Result<Answer, Failed> {
    let Some(asked) = Asked::read(query) else {
        return Ok(invalid_page());
    };
    if !is_opaque(account) {
        return Err(Failed("an id is longer than any account's".into()));
    }
    let predicate = asked.predicate();
    let from = match asked.cursor {
        None => None,
        Some(cursor) => match after(cursor, account, predicate) {
            None => return Ok(invalid_page()),
            from => from,
        },
    };
    let statuses = asked
        .status
        .as_ref()
        .map_or(&STATUSES[..3], std::slice::from_ref);
    let mut binds = vec![
        Bind::Text(account),
        Bind::Texts(statuses),
        Bind::Whole(asked.limit + 1),
    ];
    let sql = match &from {
        None => LIST,
        Some((created_at, id)) => {
            binds.extend([Bind::Text(created_at), Bind::Text(id)]);
            AFTER
        }
    };
    let found = rows::all(db, sql, &binds).await?;
    let limit = asked.limit as usize;
    let page = &found[..found.len().min(limit)];
    let items: Vec<Value> = page.iter().map(told_of).collect::<Result<_, _>>()?;
    let mut body = json!({ "items": items });
    if let Some(last) = page.last().filter(|_| found.len() > limit) {
        let (created_at, id) = (text(last, "created_at")?, text(last, "connection_id")?);
        let next = next(account, predicate, created_at, id);
        if !cursor::is_plain(&next, 512) {
            return Ok(invalid_page());
        }
        body["nextCursor"] = next.into();
    }
    Ok(Answer::ok(body))
}

/// Why a connection's events do not tell of one.
#[derive(Debug, Eq, PartialEq)]
enum Untold {
    /// There is none, or it is another account's.
    Absent,
    /// `ChannelConnectionError("invalid-input")`
    Malformed,
}

impl Untold {
    /// `routeError`
    fn answer(self) -> Answer {
        match self {
            Self::Absent => refused(StatusCode::NOT_FOUND, "connection-not-found"),
            Self::Malformed => refused(StatusCode::BAD_REQUEST, "invalid-request"),
        }
    }
}

/// `ChannelConnectionState`: a connection as its events left it.
#[derive(Debug, PartialEq)]
struct Past<'a> {
    known: Connected<'a>,
    status: &'static str,
    /// Where its credential is kept.
    reference: Option<&'a str>,
    /// The places it sells from, and what the seller had of each when they chose it.
    places: Vec<(&'a str, i64)>,
}

impl Past<'_> {
    /// `toPublicChannelConnection`
    fn told(&self) -> Value {
        let ids = self.places.iter().map(|(id, _)| *id);
        public(&self.known, self.status, ids.collect())
    }
}

/// The bindings of an activated connection, which `activated` has looked at.
fn places(bindings: &Value) -> Option<Vec<(&str, i64)>> {
    let bindings = bindings.as_array()?.iter();
    let places = bindings.map(|binding| {
        let id = binding.get("storageLocationId")?.as_str()?;
        Some((id, safe(binding.get("revision")?.as_f64()?)?))
    });
    places.collect()
}

/// `loadOwned` and `evolveChannelConnection`
fn folded<'a>(events: &'a [(String, Value)], account: &str, id: &str) -> Result<Past<'a>, Untold> {
    let mut past: Option<Past<'a>> = None;
    for (at, (kind, payload)) in events.iter().enumerate() {
        let data = payload.as_object().ok_or(Untold::Malformed)?;
        if kind == CONNECTED {
            let known = connected(data).ok_or(Untold::Malformed)?;
            if at != 0 || known.connection != id {
                return Err(Untold::Malformed);
            }
            past = Some(Past {
                known,
                status: "pending-setup",
                reference: None,
                places: Vec::new(),
            });
            continue;
        }
        // Nothing comes before a connection is made, or after it has ended.
        let past = past.as_mut().filter(|past| past.status != "disconnected");
        let past = past.ok_or(Untold::Malformed)?;
        let named = match kind.as_str() {
            ACTIVATED => {
                let fact = activated(data).ok_or(Untold::Malformed)?;
                past.status = "active";
                past.reference = fact.reference;
                past.places = places(fact.bindings).ok_or(Untold::Malformed)?;
                fact.connection
            }
            PAUSED | RESUMED | DISCONNECTED => {
                past.status = match kind.as_str() {
                    PAUSED => "paused",
                    RESUMED => "active",
                    _ => "disconnected",
                };
                if past.status == "disconnected" {
                    (past.reference, past.places) = (None, Vec::new());
                }
                connection_only(data).ok_or(Untold::Malformed)?
            }
            _ => return Err(Untold::Malformed),
        };
        if named != id {
            return Err(Untold::Malformed);
        }
    }
    past.filter(|past| past.known.account == account)
        .ok_or(Untold::Absent)
}

/// How a connection of the account stands, as its events tell it.
pub async fn status(db: &Pool, which: Which<'_>) -> Result<&'static str, Failed> {
    let (events, _) = events(db, which.id).await?;
    let past = folded(&events, which.account, which.id);
    past.map(|past| past.status)
        .map_err(|why| Failed(format!("a connection is not told of: {why:?}")))
}

/// How a connection stands in the transaction of who has locked it.
pub struct Standing {
    status: &'static str,
    is_ebay: bool,
}

impl Standing {
    pub fn is_open(&self) -> bool {
        matches!(self.status, "active" | "paused")
    }

    pub fn is_active(&self) -> bool {
        self.status == "active"
    }

    /// `takesConnector`: eBay is asked with the seller's own access there, so an extension has nothing to do.
    pub fn takes_connector(&self) -> bool {
        !self.is_ebay && self.is_open()
    }
}

/// None when there is no such connection of the account.
pub async fn standing(session: &mut Session, which: Which<'_>) -> Result<Option<Standing>, Failed> {
    let (events, _) = events_on(session, which.id).await?;
    match folded(&events, which.account, which.id) {
        Ok(past) => Ok(Some(Standing {
            status: past.status,
            is_ebay: past.known.provider == EBAY,
        })),
        Err(Untold::Absent) => Ok(None),
        Err(Untold::Malformed) => Err(rows::unread()),
    }
}

/// The same, as a caller is told it.
fn told_now(events: &[(String, Value)], account: &str, id: &str) -> Answer {
    folded(events, account, id).map_or_else(Untold::answer, |past| Answer::ok(past.told()))
}

/// `GET /connections/{id}`: what is committed, which a caller may ask for right after a change.
pub async fn committed(db: &Pool, account: &str, id: &str) -> Answer {
    if !is_opaque(account) || !is_opaque(id) {
        return refused(StatusCode::BAD_REQUEST, "invalid-request");
    }
    match events(db, id).await {
        Err(_) => failed(),
        Ok((events, _)) => told_now(&events, account, id),
    }
}

fn failed() -> Answer {
    refused(StatusCode::INTERNAL_SERVER_ERROR, "internal-error")
}

fn conflict(code: &str) -> Answer {
    refused(StatusCode::CONFLICT, code)
}

/// A connection's events, and the version of the last.
async fn events(db: &Pool, id: &str) -> Result<(Vec<(String, Value)>, i64), StoreError> {
    events_on(&mut db.session().await?, id).await
}

async fn events_on(
    session: &mut Session,
    id: &str,
) -> Result<(Vec<(String, Value)>, i64), StoreError> {
    let stored = read_stream(session, &stream(id), usize::MAX).await?;
    let version = stored.last().map_or(0, |event| event.version);
    let told = stored.into_iter().map(|event| (event.kind, event.payload));
    Ok((told.collect(), version))
}

/// `loadDeploymentEnvironment` and `mapDeploymentEnvironment`: which of a channel's two a new connection is
/// to. None is a setting that names no environment, with which the TypeScript API does not start.
pub fn environment(deployment: Option<&str>, node: Option<&str>) -> Option<&'static str> {
    let deployment = deployment.map(js::trim).filter(|name| !name.is_empty());
    match deployment.map(str::to_lowercase).as_deref() {
        Some("production") => Some("production"),
        Some("staging" | "preview" | "test" | "dev" | "local" | "remote-dev") => Some("sandbox"),
        Some(_) => None,
        None if node == Some("production") => Some("production"),
        None => Some("sandbox"),
    }
}

/// `GET /connections/providers`: the channels there are to connect, for who may. `ebay` says to which of its
/// environments sellers can sign in here, or that they cannot. The TypeScript API answers while it says nothing.
pub fn providers(
    query: &Query,
    may_connect: bool,
    environment: Option<&str>,
    ebay: Option<&str>,
) -> Answer {
    if !query.is_empty() || query.has_nameless() {
        return refused(StatusCode::BAD_REQUEST, "invalid-request");
    }
    if !may_connect {
        return Answer::ok(json!({ "items": [] }));
    }
    let is_there = match ebay {
        Some("off") => false,
        Some(there @ ("sandbox" | "production")) => environment == Some(there),
        _ => return Answer::relayed(),
    };
    let Some(environment) = environment else {
        return failed();
    };
    let channels = [Some(TCGPLAYER), is_there.then_some(EBAY)];
    let items = channels.into_iter().flatten();
    let items = items.map(|key| json!({ "providerKey": key, "environment": environment }));
    Answer::ok(json!({ "items": items.collect::<Vec<_>>() }))
}

/// Who changes which connection, and where what it rests on is.
pub struct Changing<'a> {
    pub fence: Fence<'a>,
    pub auth: &'a Pool,
    pub inventory: &'a Pool,
    /// Without it the TypeScript API answers for the connections to eBay that are to sell or to end.
    pub ebay: Option<&'a Arc<Custody>>,
    pub which: Which<'a>,
    pub context: &'a Context,
    pub commits: &'a Commits,
}

impl Changing<'_> {
    /// `POST /connections`
    pub async fn connect(&self, body: Body, environment: Option<&str>) -> Answer {
        let sent = match sent(body).await {
            Ok(sent) => sent,
            Err(refused) => return refused,
        };
        let (db, account) = (self.fence.db, self.which.account);
        let id = create_id("chn");
        let provider = sent.as_ref().and_then(provider);
        let payload = json!({
            "connectionId": id,
            "accountId": account,
            "providerKey": provider,
            "environment": environment.unwrap_or("sandbox"),
            "createdAt": now(),
        });
        let is_known = payload.as_object().and_then(connected).is_some();
        // An account at eBay is connected by signing in there.
        if !is_known || provider == Some(EBAY) {
            return refused(StatusCode::BAD_REQUEST, "invalid-request");
        }
        if environment.is_none() {
            return failed();
        }
        match has_closed(db, account).await {
            Err(_) => return failed(),
            Ok(true) => return conflict("invalid-transition"),
            Ok(false) => {}
        }
        if provider != Some(TCGPLAYER) {
            return conflict("provider-setup-not-registered");
        }
        let event = NewEvent {
            kind: CONNECTED,
            payload,
            metadata: Value::Null,
        };
        let mut answer = ended(self.store(&id, Vec::new(), 0, event).await);
        if answer.status == StatusCode::OK {
            answer.status = StatusCode::CREATED;
        }
        answer
    }

    /// `POST /connections/{id}/activate`
    pub async fn activate(&self, body: Body) -> Answer {
        let sent = match sent(body).await {
            Ok(sent) => sent.unwrap_or_default(),
            Err(refused) => return refused,
        };
        let chosen =
            chosen(&sent).filter(|_| is_opaque(self.which.account) && is_opaque(self.which.id));
        let Some(chosen) = chosen else {
            return refused(StatusCode::BAD_REQUEST, "invalid-request");
        };
        if holds_null(&sent) {
            return refused(StatusCode::BAD_REQUEST, "invalid_input");
        }
        ended(self.activated(&chosen).await)
    }

    /// `POST /connections/{id}/pause`
    pub async fn pause(&self, body: Body) -> Answer {
        if let Err(refused) = self.says_nothing(body).await {
            return refused;
        }
        // Whoever changed it between the look and the event may have paused or ended it.
        ended(match self.paused().await {
            Err(Stop::Conflict) => self.paused().await,
            answered => answered,
        })
    }

    /// `POST /connections/{id}/resume`
    pub async fn resume(&self, body: Body) -> Answer {
        if let Err(refused) = self.says_nothing(body).await {
            return refused;
        }
        ended(match self.resumed().await {
            Err(Stop::Conflict) => self.resumed().await,
            answered => answered,
        })
    }

    async fn says_nothing(&self, body: Body) -> Result<(), Answer> {
        // A text is read without the mark that may stand at its start.
        let is_empty = matches!(&body.read().await?[..], b"" | b"\xef\xbb\xbf");
        if is_empty && is_opaque(self.which.account) && is_opaque(self.which.id) {
            return Ok(());
        }
        Err(refused(StatusCode::BAD_REQUEST, "invalid-request"))
    }

    /// One that never sold sells from these places on, as they are now.
    async fn activated(&self, chosen: &[&str]) -> Result<Answer, Stop> {
        let Which { account, id } = self.which;
        let (events, version) = events(self.fence.db, id).await?;
        let past = match folded(&events, account, id) {
            Ok(past) => past,
            Err(untold) => return Ok(untold.answer()),
        };
        let provider = past.known.provider;
        let ebay = match (past.status, provider) {
            ("disconnected", _) => return Ok(conflict("connection-disconnected")),
            ("pending-setup" | "active", EBAY) => match self.ebay {
                None => return Ok(left()),
                custody => custody,
            },
            ("pending-setup", _) => None,
            _ => return Ok(conflict("invalid-transition")),
        };
        if has_closed(self.fence.db, account)
            .await
            .map_err(|_| Stop::Failed)?
        {
            return Ok(conflict("invalid-transition"));
        }
        if let Some(custody) = ebay {
            return Ok(self.unnamed(custody, &past));
        }
        if provider != TCGPLAYER {
            return Ok(conflict("provider-setup-not-registered"));
        }
        if let Some(refused) = self.unready(chosen.is_empty()).await {
            return Ok(refused);
        }
        let Some(revisions) = revisions(self.inventory, account, chosen).await? else {
            return Ok(conflict("binding-not-current"));
        };
        let bindings = chosen
            .iter()
            .zip(revisions)
            .map(|(place, revision)| json!({ "storageLocationId": place, "revision": revision }));
        let event = NewEvent {
            kind: ACTIVATED,
            payload: json!({
                "connectionId": id,
                "credentialReference": null,
                "bindings": bindings.collect::<Vec<_>>(),
            }),
            metadata: Value::Null,
        };
        self.store(id, events, version, event).await
    }

    /// Why no connection to TCGplayer can sell now, or not one without a place.
    async fn unready(&self, is_placeless: bool) -> Option<Answer> {
        // Whatever keeps it from being read, the seller is told the same.
        let policy = in_force(self.fence.db, StagedImport).await;
        if !matches!(policy, Ok(Ok(_))) {
            return Some(conflict("required-policy-incomplete"));
        }
        is_placeless.then(|| conflict("binding-required"))
    }

    /// `decideChannelConnection` of a pause, stored unless the connection is paused already.
    async fn paused(&self) -> Result<Answer, Stop> {
        let Which { account, id } = self.which;
        let (events, version) = events(self.fence.db, id).await?;
        let past = match folded(&events, account, id) {
            Ok(past) => past,
            Err(untold) => return Ok(untold.answer()),
        };
        match past.status {
            "active" => {}
            "paused" => return Ok(Answer::ok(past.told())),
            "disconnected" => return Ok(conflict("connection-disconnected")),
            _ => return Ok(conflict("invalid-transition")),
        }
        self.store(id, events, version, only(PAUSED, id)).await
    }

    /// The same of one that sells again, once what it rests on is still as it was: `guardSetup`.
    async fn resumed(&self) -> Result<Answer, Stop> {
        let Which { account, id } = self.which;
        let (events, version) = events(self.fence.db, id).await?;
        let past = match folded(&events, account, id) {
            Ok(past) => past,
            Err(untold) => return Ok(untold.answer()),
        };
        let refused = match (past.status, past.known.provider) {
            ("disconnected", _) => return Ok(conflict("connection-disconnected")),
            // Only eBay keeps a credential here.
            ("paused", TCGPLAYER) if past.reference.is_some() => {
                Some(conflict("credential-not-current"))
            }
            ("paused", TCGPLAYER) => self.unready(past.places.is_empty()).await,
            ("paused", EBAY) => match self.ebay {
                None => return Ok(left()),
                Some(custody) => self.unallowed(custody, &past).await,
            },
            ("paused", _) => return Ok(conflict("provider-setup-not-registered")),
            _ => return Ok(conflict("invalid-transition")),
        };
        if let Some(refused) = refused {
            return Ok(refused);
        }
        let (chosen, seen): (Vec<&str>, Vec<i64>) = past.places.iter().copied().unzip();
        if revisions(self.inventory, account, &chosen).await? != Some(seen) {
            return Ok(conflict("binding-not-current"));
        }
        self.store(id, events, version, only(RESUMED, id)).await
    }

    /// Stores what happened to a connection, and tells it as it is then.
    async fn store(
        &self,
        id: &str,
        mut events: Vec<(String, Value)>,
        version: i64,
        event: NewEvent,
    ) -> Result<Answer, Stop> {
        let appending = Append {
            stream: &stream(id),
            expected: Expected::Version(version),
            context: self.context,
            events: std::slice::from_ref(&event),
        };
        let stored = self.fence.append(id, appending).await?;
        self.commits.record(NAME, &stored);
        events.push((event.kind.to_owned(), event.payload));
        Ok(told_now(&events, self.which.account, id))
    }
}

fn only(kind: &'static str, id: &str) -> NewEvent {
    NewEvent {
        kind,
        payload: json!({ "connectionId": id }),
        metadata: Value::Null,
    }
}

/// Leaves a change to the TypeScript API. Nothing was stored.
fn left() -> Answer {
    changes_only_databases();
    Answer::relayed()
}

/// `routeError`
fn ended(told: Result<Answer, Stop>) -> Answer {
    match told {
        Ok(answer) => answer,
        Err(Stop::Pending) => conflict("connection-change-pending"),
        Err(Stop::Conflict | Stop::Failed) => failed(),
    }
}

/// The channel of a body that names nothing else.
fn provider(sent: &Value) -> Option<&str> {
    let sent = sent.as_object()?;
    sent.get("providerKey")?
        .as_str()
        .filter(|_| sent.len() == 1)
}

/// The places of a body that names nothing else: `assertStorageLocationIds`.
fn chosen(sent: &Value) -> Option<Vec<&str>> {
    let sent = sent.as_object().filter(|sent| sent.len() == 1)?;
    let ids = sent.get("storageLocationIds")?.as_array()?;
    let ids: Vec<&str> = ids.iter().map(Value::as_str).collect::<Option<_>>()?;
    let is_once = |(at, id): (usize, &&str)| is_opaque(id) && !ids[..at].contains(id);
    (ids.len() <= 200 && ids.iter().enumerate().all(is_once)).then_some(ids)
}

/// `tcgplayerSellerAccountClosed`
async fn has_closed(db: &Pool, account: &str) -> Result<bool, Failed> {
    let closed = rows::all(db, ENDED, &[Bind::Text(account)]).await?;
    Ok(!closed.is_empty())
}

/// `createStorageLocationAuthority`: how the seller has each place now, or none when one of them is not theirs
/// or no longer in use.
async fn revisions(
    inventory: &Pool,
    account: &str,
    places: &[&str],
) -> Result<Option<Vec<i64>>, Stop> {
    let mut session = inventory.session().await.map_err(StoreError::from)?;
    let mut revisions = Vec::with_capacity(places.len());
    for id in places {
        let stream = format!("inventory.storage-location-{id}");
        let stored = match read_stream(&mut session, &stream, usize::MAX).await {
            // A place nobody can read is none.
            Err(StoreError::History) => return Ok(None),
            stored => stored?,
        };
        if !is_open(&stored, account, id) {
            return Ok(None);
        }
        revisions.push(stored.last().map_or(0, |event| event.version));
    }
    Ok(Some(revisions))
}

/// `evolveStorageLocation`: whether the events tell of this place of this account, still in use.
fn is_open(events: &[Stored], account: &str, id: &str) -> bool {
    let mut is_ours = false;
    for event in events {
        let says = |name: &str| event.payload.get(name).and_then(Value::as_str);
        is_ours = match event.kind.as_str() {
            "inventory.storage-location.created" => {
                says("storageLocationId") == Some(id) && says("accountId") == Some(account)
            }
            "inventory.storage-location.updated" => is_ours,
            "inventory.storage-location.archived" => false,
            _ => return false,
        };
    }
    is_ours
}

/// `tcgplayerStagedImportPolicy`, which has to be readable for a connection to TCGplayer to sell.
#[derive(Clone, Copy)]
struct StagedImport;

impl Policy for StagedImport {
    fn definition(self) -> Definition {
        STAGED_IMPORT
    }

    fn launch(self) -> Value {
        json!({ "maxRowsPerBatch": 500 })
    }

    fn decode(self, stored: Value) -> Result<Value, Wrong> {
        let most = stored.as_object().filter(|value| value.len() == 1);
        let most = most.and_then(|value| safe(value.get("maxRowsPerBatch")?.as_f64()?));
        match most {
            Some(1..=1_000_000) => Ok(stored),
            _ => Err(Wrong::Unread),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MADE: &str = "2026-12-01T00:00:00.000Z";

    fn asked(raw: &str) -> Option<(Option<String>, i64, Option<String>)> {
        let query = Query::parse(Some(raw));
        let asked = Asked::read(&query)?;
        let owned = |text: Option<&str>| text.map(str::to_owned);
        Some((owned(asked.cursor), asked.limit, owned(asked.status)))
    }

    #[test]
    fn a_list_takes_only_what_it_knows() {
        assert_eq!(asked(""), Some((None, 50, None)));
        let paused = Some((Some("abc".into()), 100, Some("paused".into())));
        assert_eq!(asked("limit=100&cursor=abc&status=paused"), paused);
        for raw in [
            "limit=0",
            "limit=101",
            "limit=07",
            "limit=%2B7",
            "limit=7&limit=7",
            "limit=",
            "cursor=",
            "cursor=a%2Bb",
            "status=gone",
            "status=default",
            "offset=1",
            "=1",
        ] {
            assert_eq!(asked(raw), None, "{raw}");
        }
    }

    #[test]
    fn a_cursor_belongs_to_one_list_of_one_account() {
        let cursor = next("acc_1", USUAL, MADE, "chn_1");
        let told = Some((MADE.to_owned(), "chn_1".to_owned()));
        assert_eq!(after(&cursor, "acc_1", USUAL), told);
        assert_eq!(after(&cursor, "acc_2", USUAL), None);
        assert_eq!(after(&cursor, "acc_1", "paused"), None);
        assert_eq!(
            after(&next("acc_1", USUAL, "then", "chn_1"), "acc_1", USUAL),
            None
        );
        assert_eq!(after(&next("acc_1", USUAL, MADE, ""), "acc_1", USUAL), None);
        assert_eq!(after("abc", "acc_1", USUAL), None);
    }

    fn row(status: &str, bindings: Value) -> Row {
        let row = json!({
            "connection_id": "chn_1",
            "account_id": "acc_1",
            "provider_key": "tcgplayer",
            "environment": "production",
            "status": status,
            "created_at": MADE,
            "bindings": bindings,
        });
        row.as_object().unwrap().clone()
    }

    #[test]
    fn a_connection_says_what_may_be_done_with_it() {
        let bindings = json!([{ "storageLocationId": "loc_1", "revision": 3 }]);
        for (status, actions) in [
            ("pending-setup", json!(["disconnect"])),
            ("active", json!(["pause", "disconnect"])),
            ("paused", json!(["resume", "disconnect"])),
            ("disconnected", json!([])),
        ] {
            let told = told_of(&row(status, bindings.clone())).unwrap();
            assert_eq!(told["allowedActions"], actions, "{status}");
            assert_eq!(told["storageLocationIds"], json!(["loc_1"]));
        }
    }

    #[test]
    fn a_row_that_is_no_connection_is_not_told() {
        let one = json!({ "storageLocationId": "loc_1" });
        assert!(told_of(&row("gone", json!([]))).is_err());
        assert!(told_of(&row("active", json!(null))).is_err());
        assert!(told_of(&row("active", json!([{}]))).is_err());
        assert!(told_of(&row("active", json!([one, one]))).is_err());
        let mut unnamed = row("active", json!([]));
        unnamed["provider_key"] = json!("TCGplayer");
        assert!(told_of(&unnamed).is_err());
    }

    fn event(kind: &str, payload: Value) -> (String, Value) {
        (kind.to_owned(), payload)
    }

    fn history() -> Vec<(String, Value)> {
        let bindings = json!([{ "storageLocationId": "loc_1", "revision": 0 }]);
        let only = json!({ "connectionId": "chn_1" });
        vec![
            event(
                CONNECTED,
                json!({
                    "connectionId": "chn_1",
                    "accountId": "acc_1",
                    "providerKey": "ebay",
                    "environment": "sandbox",
                    "createdAt": MADE,
                }),
            ),
            event(
                ACTIVATED,
                json!({
                    "connectionId": "chn_1",
                    "credentialReference": null,
                    "bindings": bindings,
                }),
            ),
            event(PAUSED, only.clone()),
            event(RESUMED, only.clone()),
            event(DISCONNECTED, only),
        ]
    }

    #[test]
    fn a_connection_is_what_its_events_left_it() {
        for (events, status, locations) in [
            (1, "pending-setup", json!([])),
            (2, "active", json!(["loc_1"])),
            (3, "paused", json!(["loc_1"])),
            (4, "active", json!(["loc_1"])),
            (5, "disconnected", json!([])),
        ] {
            let events = &history()[..events];
            let told = folded(events, "acc_1", "chn_1").unwrap().told();
            assert_eq!(told["status"], status);
            assert_eq!(told["storageLocationIds"], locations, "{status}");
        }
    }

    #[test]
    fn a_connection_that_is_not_the_callers_is_none() {
        assert_eq!(folded(&[], "acc_1", "chn_1"), Err(Untold::Absent));
        assert_eq!(folded(&history(), "acc_2", "chn_1"), Err(Untold::Absent));
    }

    #[test]
    fn events_that_are_no_history_of_a_connection_are_refused() {
        let malformed = |events: Vec<(String, Value)>| {
            let told = folded(&events, "acc_1", "chn_1");
            assert_eq!(told, Err(Untold::Malformed), "{events:?}");
        };
        let [made, activated, paused, _, gone] = history().try_into().unwrap();
        malformed(vec![activated.clone()]);
        malformed(vec![made.clone(), made.clone()]);
        malformed(vec![made.clone(), gone.clone(), paused]);
        malformed(vec![made.clone(), gone.clone(), gone]);
        malformed(vec![
            made.clone(),
            event("channels.connection.renamed", json!({})),
        ]);
        malformed(vec![
            made.clone(),
            event(PAUSED, json!({ "connectionId": "chn_2" })),
        ]);
        malformed(vec![made, event(PAUSED, json!([]))]);
        assert_eq!(folded(&history(), "acc_1", "chn_2"), Err(Untold::Malformed));
    }

    #[test]
    fn a_new_connection_is_to_the_channel_as_it_is_here() {
        for (deployment, node, right) in [
            (Some("production"), None, Some("production")),
            (Some(" Production\u{a0}"), Some("test"), Some("production")),
            (Some("staging"), Some("production"), Some("sandbox")),
            (Some("remote-dev"), None, Some("sandbox")),
            (Some("elsewhere"), Some("production"), None),
            (Some("  "), Some("production"), Some("production")),
            (None, Some("production"), Some("production")),
            (None, Some("Production"), Some("sandbox")),
            (None, None, Some("sandbox")),
        ] {
            assert_eq!(environment(deployment, node), right, "{deployment:?}");
        }
    }

    #[test]
    fn a_body_names_a_channel_and_nothing_else() {
        assert_eq!(provider(&json!({ "providerKey": "ebay" })), Some("ebay"));
        for body in [
            json!(null),
            json!([]),
            json!({}),
            json!({ "providerKey": null }),
            json!({ "providerKey": ["ebay"] }),
            json!({ "providerKey": "ebay", "more": 1 }),
        ] {
            assert_eq!(provider(&body), None, "{body}");
        }
    }

    #[test]
    fn the_channels_there_are_depend_on_where_sellers_sign_in_at_ebay() {
        let told = |raw: &str, may: bool, environment: Option<&str>, ebay: Option<&str>| {
            providers(&Query::parse(Some(raw)), may, environment, ebay)
        };
        let both = |environment: &str| {
            json!([
                { "providerKey": "tcgplayer", "environment": environment },
                { "providerKey": "ebay", "environment": environment },
            ])
        };
        let one = |environment: &str| json!([both(environment)[0]]);
        for (environment, ebay, right) in [
            ("sandbox", "sandbox", both("sandbox")),
            ("production", "production", both("production")),
            ("sandbox", "production", one("sandbox")),
            ("production", "sandbox", one("production")),
            ("sandbox", "off", one("sandbox")),
        ] {
            let answer = told("", true, Some(environment), Some(ebay));
            assert_eq!(answer, Answer::ok(json!({ "items": right })), "{ebay}");
        }
        // Whoever may not connect one is told of none, whatever is set.
        for ebay in [None, Some("off")] {
            assert_eq!(
                told("", false, None, ebay),
                Answer::ok(json!({ "items": [] }))
            );
        }
        for ebay in [None, Some(""), Some("Sandbox")] {
            assert!(told("", true, Some("sandbox"), ebay).is_relayed());
        }
        assert_eq!(told("", true, None, Some("off")), failed());
        for raw in ["a=1", "=1", "a"] {
            let answer = told(raw, false, Some("sandbox"), None);
            assert_eq!(answer.status, StatusCode::BAD_REQUEST, "{raw}");
        }
    }

    #[test]
    fn places_are_named_once_and_nothing_else_is() {
        let named = |ids: Value| json!({ "storageLocationIds": ids });
        let most: Vec<String> = (0..200).map(|n| format!("loc_{n}")).collect();
        for (ids, right) in [
            (json!([]), 0),
            (json!(["loc_1", "loc_2"]), 2),
            (json!(most), 200),
        ] {
            assert_eq!(chosen(&named(ids)).map(|ids| ids.len()), Some(right));
        }
        let mut more = most;
        more.push("loc_200".into());
        for body in [
            json!(null),
            json!([]),
            json!({}),
            json!({ "storageLocationIds": ["loc_1"], "more": 1 }),
            named(json!(null)),
            named(json!("loc_1")),
            named(json!([1])),
            named(json!([""])),
            named(json!(["loc_1", "loc_1"])),
            named(json!(["a".repeat(129)])),
            named(json!(more)),
        ] {
            assert_eq!(chosen(&body), None, "{body}");
        }
    }
    fn place(kind: &str, payload: Value) -> Stored {
        Stored {
            kind: format!("inventory.storage-location.{kind}"),
            payload,
            id: String::new(),
            version: 1,
            position: 1,
            metadata: Value::Null,
            performed_by_user_id: String::new(),
            for_account_id: String::new(),
        }
    }

    #[test]
    fn a_place_is_the_sellers_until_it_is_put_away() {
        let made = |id: &str, account: &str| {
            place(
                "created",
                json!({ "storageLocationId": id, "accountId": account }),
            )
        };
        let ours = |events: &[Stored]| is_open(events, "acc_1", "loc_1");
        assert!(ours(&[made("loc_1", "acc_1")]));
        assert!(ours(&[made("loc_1", "acc_1"), place("updated", json!({}))]));
        assert!(!ours(&[]));
        assert!(!ours(&[made("loc_2", "acc_1")]));
        assert!(!ours(&[made("loc_1", "acc_2")]));
        assert!(!ours(&[place("updated", json!({}))]));
        assert!(!ours(&[made("loc_1", "acc_1"), place("moved", json!({}))]));
        assert!(!ours(&[
            made("loc_1", "acc_1"),
            place("archived", json!({})),
            place("updated", json!({})),
        ]));
    }

    #[test]
    fn a_policy_of_imports_says_how_many_rows_and_nothing_else() {
        for good in [
            json!({ "maxRowsPerBatch": 1 }),
            json!({ "maxRowsPerBatch": 1e6 }),
        ] {
            assert!(StagedImport.decode(good).is_ok());
        }
        for bad in [
            json!(500),
            json!({}),
            json!({ "maxRowsPerBatch": 0 }),
            json!({ "maxRowsPerBatch": 1.5 }),
            json!({ "maxRowsPerBatch": 1_000_001 }),
            json!({ "maxRowsPerBatch": "500" }),
            json!({ "maxRowsPerBatch": 500, "more": 1 }),
        ] {
            assert!(StagedImport.decode(bad.clone()).is_err(), "{bad}");
        }
    }
}
