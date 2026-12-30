//! Whether what sells on a channel reaches Chase Sets by itself: `readInboundCoverage` of a sync by hand over
//! `readAuthority` of the connector feed. It does while the seller's extension is paired and its grant is good.
//!
//! Who asks also ends a pairing that is over, as the TypeScript does: the grant first, in Auth, and then the pairing.

use crate::{NAME, Row, column, configuration::Which, connections, count, millis, text};
use chase_sets_api_mounts::{
    Commits, Failed,
    rows::{self, Bind},
};
use chase_sets_channels_ebay::pairing::{AUTH, LOCK_CONNECTION, LOCK_STREAM, Pairing};
use chase_sets_event_store::{Client, Pool, now};
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::{Value, json};
use std::sync::Arc;

/// `latest`, for who only looks.
pub const LAST: &str =
    "SELECT pairing_id,user_id,state,revision,grant_id,code_expires_at FROM channel_connector_pairings WHERE connection_id = $1
      ORDER BY created_sequence DESC LIMIT 1";
/// `readGrant`, but for the secrets of the row.
pub const GRANT: &str = "SELECT connection_id,account_id,pairing_id,user_id,revoked_at,expires_at FROM auth_connector_grants WHERE grant_id = $1";

/// How often a pairing that others change is looked at.
const LOOKS: usize = 3;

/// `ChannelInboundCoverage`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Coverage {
    Live,
    Unpaired,
    Revoked,
}

impl Coverage {
    pub fn told(self) -> Value {
        let (state, reason) = match self {
            Self::Live => ("live", None),
            Self::Unpaired => ("dark", Some("no-inbound-authority")),
            Self::Revoked => ("dark", Some("inbound-authority-revoked")),
        };
        json!({ "state": state, "reason": reason })
    }
}

/// `readAuthorityLocked`: what a pairing comes to at a time, or none for one that is to be closed.
fn covers(
    status: &str,
    which: Which<'_>,
    pairing: Option<&Row>,
    grant: Option<&Row>,
    now: i64,
) -> Result<Option<Coverage>, Failed> {
    let Some(pairing) = pairing else {
        return Ok(Some(Coverage::Unpaired));
    };
    let is_good = match grant {
        None => false,
        Some(grant) => {
            text(grant, "connection_id")? == which.id
                && text(grant, "account_id")? == which.account
                && text(grant, "pairing_id")? == text(pairing, "pairing_id")?
                && text(grant, "user_id")? == text(pairing, "user_id")?
                && column(grant, "revoked_at")?.is_null()
                && millis(text(grant, "expires_at")?)? > now
        }
    };
    let is_connected = matches!(status, "active" | "paused");
    Ok(match text(pairing, "state")? {
        "closed" => Some(Coverage::Revoked),
        _ if !is_connected => None,
        "code" => {
            let is_open = millis(text(pairing, "code_expires_at")?)? > now;
            is_open.then_some(Coverage::Unpaired)
        }
        "paired" => is_good.then_some(Coverage::Live),
        _ => return Err(rows::unread()),
    })
}

/// One connection, and where its pairing and the grant of it are.
#[derive(Clone, Copy)]
pub struct Inbound<'a> {
    pub db: &'a Pool,
    pub auth: &'a Pool,
    pub which: Which<'a>,
    pub commits: &'a Commits,
}

impl Inbound<'_> {
    /// `readInboundCoverage`
    pub async fn coverage(&self) -> Result<Coverage, Failed> {
        for _ in 0..LOOKS {
            let status = connections::status(self.db, self.which).await?;
            let last = rows::all(self.db, LAST, &[Bind::Text(self.which.id)]).await?;
            let last = last.first();
            let grant = last.and_then(|pairing| pairing.get("grant_id")?.as_str());
            let grant = match grant {
                Some(id) => rows::all(self.auth, GRANT, &[Bind::Text(id)]).await?,
                None => Vec::new(),
            };
            if let Some(covers) = covers(status, self.which, last, grant.first(), millis(&now())?)?
            {
                return Ok(covers);
            }
            let over = last.ok_or_else(rows::unread)?;
            let revision = i32::try_from(count(over, "revision")?).map_err(|_| rows::unread())?;
            if self.end(text(over, "pairing_id")?, revision).await? {
                return Ok(Coverage::Revoked);
            }
        }
        Err(Failed("a pairing changed at every look".into()))
    }

    /// `close`: ends a pairing that is over. False when somebody else changed it first. What made it over lasts,
    /// so nothing of that is looked at again.
    async fn end(&self, id: &str, revision: i32) -> Result<bool, Failed> {
        let (connection, id) = (Arc::<str>::from(self.which.id), id.to_owned());
        let of = Arc::clone(&connection);
        let look = async move |handler: &mut Handler<'_>| {
            let last = locked(handler, &of).await?;
            Ok(last.filter(|last| last.is(&id, revision)))
        };
        let Some(pairing) = on(self.db, NAME, look).await?.0 else {
            return Ok(false);
        };
        let pairing = Arc::new(pairing);
        let over = Arc::clone(&pairing);
        let end = async move |handler: &mut Handler<'_>| over.end_grant(handler).await;
        on(self.auth, AUTH, end).await?;
        let close = async move |handler: &mut Handler<'_>| {
            let is_same = locked(handler, &connection).await?.as_ref() == Some(&*pairing);
            if is_same {
                pairing.close(handler).await?;
            }
            Ok(is_same)
        };
        let (is_closed, events) = on(self.db, NAME, close).await?;
        self.commits.record_ids(NAME, events);
        Ok(is_closed)
    }
}

/// `transact`: the last pairing of a connection that nobody changes meanwhile.
async fn locked(handler: &Handler<'_>, connection: &str) -> Result<Option<Pairing>, Error> {
    let stream = crate::closing::stream(connection);
    handler.rows(LOCK_STREAM, &[&stream]).await?;
    handler.rows(LOCK_CONNECTION, &[&connection]).await?;
    Pairing::last(handler, connection).await
}

/// One transaction of a context, and the events it stored.
async fn on<T, F>(
    pool: &Pool,
    context: &'static str,
    work: F,
) -> Result<(T, Vec<(String, i64)>), Failed>
where
    T: Send + 'static,
    F: AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error> + Send + 'static,
{
    let wakes = pool.wakes().is_some();
    let mut session = pool.session().await?;
    session.begin().await?;
    let lent = async move |client: &Client, awaited: &dyn Fn() -> bool| {
        let mut handler = Handler::for_request(client, awaited, context, wakes);
        let done = work(&mut handler).await?;
        Ok::<_, Error>((done, handler.told()))
    };
    let (mut session, done) = session.lend(lent).await?;
    let done = done.map_err(|error| Failed(format!("a pairing was not ended: {error:?}")))?;
    session.commit().await?;
    Ok(done)
}

#[cfg(test)]
mod tests {
    use super::*;

    const WHICH: Which<'_> = Which {
        account: "acc_1",
        id: "chn_1",
    };
    const NOW: i64 = 1_782_900_000_000;
    const PAST: &str = "2026-07-01T09:59:59.999Z";
    const LATER: &str = "2026-07-01T10:00:00.001Z";

    fn row(value: Value) -> Row {
        value.as_object().unwrap().clone()
    }

    fn paired(state: &str) -> Row {
        row(json!({
            "pairing_id": "pair_1", "user_id": "usr_1", "state": state, "revision": 2,
            "grant_id": "cc_grant_1", "code_expires_at": PAST,
        }))
    }

    fn granted() -> Row {
        row(json!({
            "connection_id": "chn_1", "account_id": "acc_1", "pairing_id": "pair_1", "user_id": "usr_1",
            "revoked_at": null, "expires_at": LATER,
        }))
    }

    #[test]
    fn a_pairing_covers_while_its_grant_is_good() {
        let of = |status, pairing: &Row, grant: Option<&Row>| {
            covers(status, WHICH, Some(pairing), grant, NOW).unwrap()
        };
        let (pairing, grant) = (paired("paired"), granted());
        for status in ["active", "paused"] {
            assert_eq!(of(status, &pairing, Some(&grant)), Some(Coverage::Live));
        }
        for status in ["pending-setup", "disconnected"] {
            assert_eq!(of(status, &pairing, Some(&grant)), None);
        }
        assert_eq!(of("active", &pairing, None), None);
        for (name, value) in [
            ("connection_id", "chn_2"),
            ("account_id", "acc_2"),
            ("pairing_id", "pair_2"),
            ("user_id", "usr_2"),
            ("revoked_at", PAST),
            ("expires_at", "2026-07-01T10:00:00.000Z"),
        ] {
            let mut grant = granted();
            grant[name] = value.into();
            assert_eq!(of("active", &pairing, Some(&grant)), None, "{name}");
        }
    }

    #[test]
    fn a_code_lasts_until_its_time_and_only_while_connected() {
        let of = |status, pairing: &Row| covers(status, WHICH, Some(pairing), None, NOW).unwrap();
        assert_eq!(of("active", &paired("code")), None);
        let mut code = paired("code");
        code["code_expires_at"] = LATER.into();
        assert_eq!(of("active", &code), Some(Coverage::Unpaired));
        assert_eq!(of("disconnected", &code), None);
        assert_eq!(
            of("disconnected", &paired("closed")),
            Some(Coverage::Revoked)
        );
        let none = covers("active", WHICH, None, None, NOW).unwrap();
        assert_eq!(none, Some(Coverage::Unpaired));
    }
}
