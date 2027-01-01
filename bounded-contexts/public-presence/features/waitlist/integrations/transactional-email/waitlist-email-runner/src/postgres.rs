use crate::{
    ACCOUNT_STREAM_PREFIXES, ACCOUNTS, ACCOUNTS_ORDER, EMAIL_POLICY, LINK_KEY_SQL,
    NO_POSTAL_ADDRESS, NO_SIGNUP, POSTAL_ADDRESS_SQL, PROFILE_SQL, Profile, SIGNUP_STREAM_PREFIXES,
    SIGNUPS, SIGNUPS_ORDER, STOPPED, Statement, Stop, WITHHELD_SQL, WITHHOLD_SQL, emails::Footer,
    founders_email, invitee, recipient, signup_emails,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay, js,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use chrono::{SecondsFormat, Utc};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};
use url::Url;

/// The public site's setting of its own origin, and what an unset one means there.
pub const PUBLIC_ORIGIN_ENV: &str = "CHASE_SETS_PUBLIC_ORIGIN";
pub const DEFAULT_PUBLIC_ORIGIN: &str = "https://chasesets.com";

/// `publicSiteOrigin`: the site every link leads to, or none for a setting that is no origin.
pub fn public_origin(configured: Option<&str>) -> Option<String> {
    let configured = js::trim(configured.unwrap_or_default()).trim_end_matches('/');
    if configured.is_empty() {
        return Some(DEFAULT_PUBLIC_ORIGIN.to_owned());
    }
    let url = Url::parse(configured).ok()?;
    (matches!(url.scheme(), "https" | "http") && url.origin().ascii_serialization() == configured)
        .then(|| configured.to_owned())
}

/// The group's two members. The incumbent's process does not start with a setting that is no origin; here the group
/// stalls on it.
fn members() -> Result<(Signups, Accounts), Error> {
    let configured = match std::env::var(PUBLIC_ORIGIN_ENV) {
        Ok(configured) => Some(configured),
        Err(std::env::VarError::NotPresent) => None,
        Err(std::env::VarError::NotUnicode(_)) => return Err(Error::State),
    };
    let origin = public_origin(configured.as_deref()).ok_or(Error::State)?;
    Ok((Signups(origin.clone()), Accounts(origin)))
}

/// Public Presence's signups, then Identity's accounts, under the group lease:
/// each from its own source endpoint, in that order. None means contention.
/// The result is returned only once the drain and the lease release are
/// confirmed.
pub async fn run_group_fenced(
    public_presence: Endpoint<'_>,
    identity: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        members()?,
        &[public_presence, identity],
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's replay-only recovery over both subscriptions
/// (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    public_presence: Endpoint<'_>,
    identity: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        members()?,
        &[public_presence, identity],
        target,
        control,
        owner,
        request,
    )
    .await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
pub async fn retry_group_fenced(
    public_presence: Endpoint<'_>,
    identity: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        members()?,
        &[public_presence, identity],
        target,
        control,
        owner,
        checkpoint,
        stream,
    )
    .await
}

type DriverError = Box<dyn std::error::Error + Sync + Send>;

/// The parameter types PostgreSQL infers for the enqueue, in order. The
/// statement is refused unless the server infers exactly these.
pub const PARAMS: [Type; 15] = [
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::INT8,
    Type::TIMESTAMPTZ,
    Type::TEXT,
    Type::INT4,
    Type::TIMESTAMPTZ,
    Type::TIMESTAMPTZ,
];

/// The profile read's columns.
pub const PROFILE_COLUMNS: [Type; 4] = [Type::TEXT, Type::JSONB, Type::BOOL, Type::TEXT];

/// The parameters of the record of a withheld email.
pub const WITHHOLD_PARAMS: [Type; 2] = [Type::TEXT, Type::TEXT];

/// The parameter of each read, and the columns of a withheld email's reason, the postal address and the link key.
pub const READ_PARAMS: [Type; 1] = [Type::TEXT];
pub const WITHHELD_COLUMNS: [Type; 1] = [Type::TEXT];
pub const POSTAL_ADDRESS_COLUMNS: [Type; 1] = [Type::TEXT];
pub const LINK_KEY_COLUMNS: [Type; 2] = [Type::TEXT, Type::BOOL];

/// One planned value sent in text format, as node-postgres sends every bind,
/// so PostgreSQL parses the position, the attempts and the times exactly as
/// it parses the incumbent's (a malformed time fails on both sides).
#[derive(Debug)]
struct TextBind<'a>(&'a str);

impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        PARAMS.contains(ty)
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(&self, _: &Type, out: &mut BytesMut) -> Result<IsNull, DriverError> {
        out.extend_from_slice(self.0.as_bytes());
        Ok(IsNull::No)
    }
    to_sql_checked!();
}

/// A throw in the incumbent quarantines the stream on both sides. A row the
/// incumbent's page read refuses itself, or a value this port does not
/// evaluate, stalls the group.
fn stopped(stop: Stop) -> Error {
    match stop {
        Stop::Poison(_) => Error::Handler,
        Stop::Data | Stop::Unported(_) => Error::State,
    }
}

/// The outbox clock's `new Date().toISOString()`.
fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

// context.json declares `append-only-no-reset`: like a replay-only group, a
// reset clears both subscriptions and keeps every outbox row. A replayed
// delivery upserts the same row, keeping a sent one's message and schedule.
const RESET: Option<Reset> = Some(Reset::ReplayOnly);

struct Signups(String);
impl Projection for Signups {
    const REPLAY: Replay = SIGNUPS;
    const ORDER: u32 = SIGNUPS_ORDER;
    const STREAM_PREFIXES: &'static [&'static str] = SIGNUP_STREAM_PREFIXES;
    const RESET: Option<Reset> = RESET;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(recipient) = recipient(row).map_err(stopped)? else {
            return Ok(());
        };
        let Some(footer) = read_mail(handler, &self.0, &recipient.address, row).await? else {
            return Ok(());
        };
        for statement in signup_emails(row, &recipient, &footer, &now()).map_err(stopped)? {
            enqueue(handler, &statement).await?;
        }
        Ok(())
    }
}

struct Accounts(String);
impl Projection for Accounts {
    const REPLAY: Replay = ACCOUNTS;
    const ORDER: u32 = ACCOUNTS_ORDER;
    const STREAM_PREFIXES: &'static [&'static str] = ACCOUNT_STREAM_PREFIXES;
    const RESET: Option<Reset> = RESET;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(invitee) = invitee(row).map_err(stopped)? else {
            return Ok(());
        };
        let Some(profile) = read_profile(handler, &invitee.signup_id).await? else {
            return withhold(handler, &row.id, NO_SIGNUP).await;
        };
        let Some(footer) = read_mail(handler, &self.0, &invitee.address, row).await? else {
            return Ok(());
        };
        let statement =
            founders_email(row, &invitee, &profile, &footer, &now()).map_err(stopped)?;
        enqueue(handler, &statement).await
    }
}

/// What an email to `address` ends with (`readWaitlistMail`), or none where no
/// commercial email may go: we have no postal address, which is logged, or the
/// address stopped these emails. That is recorded, and holds for the fact from
/// then on.
async fn read_mail(
    handler: &mut Handler<'_>,
    public_origin: &str,
    address: &str,
    row: &Fact,
) -> Result<Option<Footer>, Error> {
    let refused = |_| Error::Database;
    if one(handler, WITHHELD_SQL, &row.id, &WITHHELD_COLUMNS)
        .await?
        .is_some()
    {
        return Ok(None);
    }
    let found = one(
        handler,
        POSTAL_ADDRESS_SQL,
        EMAIL_POLICY,
        &POSTAL_ADDRESS_COLUMNS,
    )
    .await?;
    let postal_address: Option<String> = match found {
        Some(policy) => policy.try_get(0).map_err(refused)?,
        None => None,
    };
    let Some(postal_address) = postal_address else {
        withhold(handler, &row.id, NO_POSTAL_ADDRESS).await?;
        tracing::warn!(
            event_id = %row.id,
            event_type = %row.kind,
            "A waitlist email was not queued: the policy {EMAIL_POLICY} has no postal address."
        );
        return Ok(None);
    };
    let choice = one(handler, LINK_KEY_SQL, address, &LINK_KEY_COLUMNS)
        .await?
        .ok_or(Error::State)?;
    let stopped: bool = choice.try_get(1).map_err(refused)?;
    if stopped {
        withhold(handler, &row.id, STOPPED).await?;
        return Ok(None);
    }
    Ok(Some(Footer {
        public_origin: public_origin.to_owned(),
        link_key: choice.try_get(0).map_err(refused)?,
        postal_address,
    }))
}

/// Records that the fact's email is never to be sent.
async fn withhold(handler: &mut Handler<'_>, fact: &str, reason: &str) -> Result<(), Error> {
    let stmt = handler.prepare(WITHHOLD_SQL).await?;
    if stmt.params() != WITHHOLD_PARAMS {
        return Err(Error::State);
    }
    handler
        .execute(&stmt, &[&TextBind(fact), &TextBind(reason)])
        .await
        .map(drop)
}

/// The first row of a statement with one text parameter, unless the server infers other types.
async fn one(
    handler: &mut Handler<'_>,
    sql: &'static str,
    bind: &str,
    columns: &[Type],
) -> Result<Option<tokio_postgres::Row>, Error> {
    let stmt = handler.prepare(sql).await?;
    if stmt.params() != READ_PARAMS || !stmt.columns().iter().map(|c| c.type_()).eq(columns) {
        return Err(Error::State);
    }
    Ok(handler.query(&stmt, &[&TextBind(bind)]).await?.pop())
}

/// The invited signup as the incumbent reads it inside the handler's
/// transaction, or none.
async fn read_profile(handler: &mut Handler<'_>, signup: &str) -> Result<Option<Profile>, Error> {
    let Some(row) = one(handler, PROFILE_SQL, signup, &PROFILE_COLUMNS).await? else {
        return Ok(None);
    };
    let refused = |_| Error::Database;
    Ok(Some(Profile {
        role: row.try_get(0).map_err(refused)?,
        games: row.try_get(1).map_err(refused)?,
        has_store_link: row.try_get(2).map_err(refused)?,
        inventory_size: row.try_get(3).map_err(refused)?,
    }))
}

async fn enqueue(handler: &mut Handler<'_>, planned: &Statement) -> Result<(), Error> {
    let stmt = handler.prepare(planned.sql).await?;
    if stmt.params() != PARAMS || planned.values.len() != PARAMS.len() {
        return Err(Error::State);
    }
    let binds: Vec<TextBind<'_>> = planned.values.iter().map(|v| TextBind(v)).collect();
    let refs: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
    handler.execute(&stmt, &refs).await.map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text() {
        let mut out = BytesMut::new();
        let bind = TextBind("2026-12-01T00:00:00.000Z");
        assert!(matches!(
            bind.encode_format(&Type::TIMESTAMPTZ),
            Format::Text
        ));
        assert!(matches!(
            bind.to_sql(&Type::TIMESTAMPTZ, &mut out),
            Ok(IsNull::No)
        ));
        assert_eq!(&out[..], b"2026-12-01T00:00:00.000Z");
        for ty in PARAMS.iter().chain(&READ_PARAMS) {
            assert!(TextBind::accepts(ty));
        }
        for ty in [Type::JSONB, Type::NUMERIC, Type::BOOL, Type::TEXT_ARRAY] {
            assert!(!TextBind::accepts(&ty));
        }
    }

    /// The cases of the incumbent's own test.
    #[test]
    fn the_public_origin_is_the_setting_or_the_public_sites_default() {
        for unset in [None, Some(""), Some("  ")] {
            assert_eq!(public_origin(unset).as_deref(), Some(DEFAULT_PUBLIC_ORIGIN));
        }
        for (configured, origin) in [
            (
                "https://staging.chasesets.com",
                "https://staging.chasesets.com",
            ),
            (
                " https://staging.chasesets.com/ ",
                "https://staging.chasesets.com",
            ),
            ("http://localhost:6174", "http://localhost:6174"),
        ] {
            assert_eq!(public_origin(Some(configured)).as_deref(), Some(origin));
        }
        for refused in [
            "staging.chasesets.com",
            "https://staging.chasesets.com/welcome",
            "https://staging.chasesets.com?x=1",
            "https://user@staging.chasesets.com",
            "ftp://staging.chasesets.com",
        ] {
            assert_eq!(public_origin(Some(refused)), None, "{refused}");
        }
    }

    #[test]
    fn the_clock_renders_as_to_iso_string() {
        let at = now();
        assert_eq!(at.len(), 24, "{at}");
        assert!(at.ends_with('Z'), "{at}");
        assert_eq!(&at[19..20], ".");
    }

    #[test]
    fn only_a_throw_quarantines() {
        assert!(matches!(
            stopped(Stop::Poison("recordedAt")),
            Error::Handler
        ));
        for stall in [Stop::Data, Stop::Unported("signupId")] {
            assert!(matches!(stopped(stall), Error::State));
        }
    }
}
