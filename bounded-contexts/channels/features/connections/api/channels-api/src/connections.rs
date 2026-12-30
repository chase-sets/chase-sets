//! A seller's channel connections: `connections/api/route.ts` over `connections/read-model/queries.ts`,
//! and one of them as its events tell it, `loadOwned` of `runtime.ts`.

use crate::{NAME, Row, configuration::Which, cursor, refused, text, told};
use chase_sets_api_mounts::{
    Answer, Body, Commits, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_channels_connection_runner::{
    ACTIVATED, CONNECTED, Connected, DISCONNECTED, PAUSED, RESUMED, activated, connected,
    connection_only,
};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, StoreError, append, read_stream,
};
use http::StatusCode;
use serde_json::{Value, json};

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

/// `loadOwned`, `evolveChannelConnection` and `toPublicChannelConnection`
fn folded(events: &[(String, Value)], account: &str, id: &str) -> Result<Value, Untold> {
    let mut known: Option<Connected<'_>> = None;
    let mut status = "pending-setup";
    let mut locations = Vec::new();
    for (at, (kind, payload)) in events.iter().enumerate() {
        let data = payload.as_object().ok_or(Untold::Malformed)?;
        let named = match kind.as_str() {
            CONNECTED => {
                let first = connected(data).ok_or(Untold::Malformed)?;
                known = Some(first);
                first.connection
            }
            ACTIVATED => {
                let fact = activated(data).ok_or(Untold::Malformed)?;
                let ids = fact.bindings.as_array().into_iter().flatten();
                let ids = ids.filter_map(|binding| binding.get("storageLocationId")?.as_str());
                (status, locations) = ("active", ids.collect());
                fact.connection
            }
            PAUSED | RESUMED | DISCONNECTED => {
                match kind.as_str() {
                    PAUSED => status = "paused",
                    RESUMED => status = "active",
                    _ => (status, locations) = ("disconnected", Vec::new()),
                }
                connection_only(data).ok_or(Untold::Malformed)?
            }
            _ => return Err(Untold::Malformed),
        };
        let is_over = at + 1 < events.len() && status == "disconnected";
        if named != id || (kind == CONNECTED) != (at == 0) || is_over {
            return Err(Untold::Malformed);
        }
    }
    let known = known.filter(|known| known.account == account);
    known
        .map(|known| public(&known, status, locations))
        .ok_or(Untold::Absent)
}

/// `GET /connections/{id}`: what is committed, which a caller may ask for right after a change.
pub async fn committed(db: &Pool, account: &str, id: &str) -> Answer {
    if !is_opaque(account) || !is_opaque(id) {
        return refused(StatusCode::BAD_REQUEST, "invalid-request");
    }
    match events(db, id).await {
        Err(_) => failed(),
        Ok((events, _)) => folded(&events, account, id).map_or_else(Untold::answer, Answer::ok),
    }
}

fn failed() -> Answer {
    refused(StatusCode::INTERNAL_SERVER_ERROR, "internal-error")
}

fn stream(id: &str) -> String {
    format!("{NAME}.connection-{id}")
}

/// A connection's events, and the version of the last.
async fn events(db: &Pool, id: &str) -> Result<(Vec<(String, Value)>, i64), StoreError> {
    let stored = read_stream(&mut db.session().await?, &stream(id), usize::MAX).await?;
    let version = stored.last().map_or(0, |event| event.version);
    let told = stored.into_iter().map(|event| (event.kind, event.payload));
    Ok((told.collect(), version))
}

/// `POST /connections/{id}/pause`
pub async fn pause(
    db: &Pool,
    which: Which<'_>,
    body: Body,
    context: &Context,
    commits: &Commits,
) -> Answer {
    match body.read().await {
        // A text is read without the mark that may stand at its start.
        Ok(body) if matches!(&body[..], b"" | b"\xef\xbb\xbf") => {}
        Ok(_) => return refused(StatusCode::BAD_REQUEST, "invalid-request"),
        Err(refused) => return refused,
    }
    if !is_opaque(which.account) || !is_opaque(which.id) {
        return refused(StatusCode::BAD_REQUEST, "invalid-request");
    }
    // Whoever changed it between the look and the event may have paused or ended it.
    match paused(db, which, context, commits).await {
        Err(StoreError::Conflict) => paused(db, which, context, commits).await,
        answered => answered,
    }
    .unwrap_or_else(|_| failed())
}

/// `decideChannelConnection` of a pause, stored unless the connection is paused already.
async fn paused(
    db: &Pool,
    Which { account, id }: Which<'_>,
    context: &Context,
    commits: &Commits,
) -> Result<Answer, StoreError> {
    let (mut events, version) = events(db, id).await?;
    let connection = match folded(&events, account, id) {
        Ok(connection) => connection,
        Err(untold) => return Ok(untold.answer()),
    };
    match connection["status"].as_str() {
        Some("active") => {}
        Some("paused") => return Ok(Answer::ok(connection)),
        Some("disconnected") => {
            return Ok(refused(StatusCode::CONFLICT, "connection-disconnected"));
        }
        _ => return Ok(refused(StatusCode::CONFLICT, "invalid-transition")),
    }
    let event = NewEvent {
        kind: PAUSED,
        payload: json!({ "connectionId": id }),
        metadata: Value::Null,
    };
    let appending = Append {
        stream: &stream(id),
        expected: Expected::Version(version),
        context,
        events: std::slice::from_ref(&event),
    };
    let stored = append(&mut db.session().await?, appending).await?;
    commits.record(NAME, &stored);
    events.push((event.kind.to_owned(), event.payload));
    Ok(folded(&events, account, id).map_or_else(Untold::answer, Answer::ok))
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
            let told = folded(&history()[..events], "acc_1", "chn_1").unwrap();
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
}
