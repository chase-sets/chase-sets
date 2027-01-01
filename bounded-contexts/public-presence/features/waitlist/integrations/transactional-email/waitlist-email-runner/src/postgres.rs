use crate::{
    ACCOUNT_STREAM_PREFIXES, ACCOUNTS, ACCOUNTS_ORDER, EMAIL_POLICY, LINK_KEY_SQL,
    POSTAL_ADDRESS_SQL, PROFILE_SQL, Profile, SIGNUP_STREAM_PREFIXES, SIGNUPS, SIGNUPS_ORDER,
    Statement, Stop, emails::Footer, founders_email, invitee, recipient, signup_emails,
};
use bytes::BytesMut;
pub use chase_sets_projection_runner::postgres::{
    BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Error, GroupApplied, GroupRecovered,
    GroupRecovery, MemberPass, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection},
    recovery::Reset,
};
use chrono::{SecondsFormat, Utc};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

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
        (Signups, Accounts),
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
        (Signups, Accounts),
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
        (Signups, Accounts),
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

/// The parameter of each read, and the columns of the postal address and of the link key.
pub const READ_PARAMS: [Type; 1] = [Type::TEXT];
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

struct Signups;
impl Projection for Signups {
    const REPLAY: Replay = SIGNUPS;
    const ORDER: u32 = SIGNUPS_ORDER;
    const STREAM_PREFIXES: &'static [&'static str] = SIGNUP_STREAM_PREFIXES;
    const RESET: Option<Reset> = RESET;
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(recipient) = recipient(row).map_err(stopped)? else {
            return Ok(());
        };
        let Some(footer) = read_mail(handler, &recipient.address, row).await? else {
            return Ok(());
        };
        for statement in signup_emails(row, &recipient, &footer, &now()).map_err(stopped)? {
            enqueue(handler, &statement).await?;
        }
        Ok(())
    }
}

struct Accounts;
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
            return Ok(());
        };
        let Some(footer) = read_mail(handler, &invitee.address, row).await? else {
            return Ok(());
        };
        let statement =
            founders_email(row, &invitee, &profile, &footer, &now()).map_err(stopped)?;
        enqueue(handler, &statement).await
    }
}

/// What an email to `address` ends with (`readWaitlistMail`), or none where no
/// commercial email may go: we have no postal address, which is logged, or the
/// address stopped these emails.
async fn read_mail(
    handler: &mut Handler<'_>,
    address: &str,
    row: &Fact,
) -> Result<Option<Footer>, Error> {
    let refused = |_| Error::Database;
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
    Ok((!stopped).then_some(Footer {
        link_key: choice.try_get(0).map_err(refused)?,
        postal_address,
    }))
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
