use crate::{CONFIRM_SQL, FLAG_SQL, POLICIES, POLICIES_ORDER, REVIEWS, REVIEWS_ORDER, Step, plan};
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
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

/// Commercial Terms, then Platform Operations under the group lease, each
/// from its own source endpoint. None means contention. The result is
/// returned only once the drain and the lease release are confirmed.
pub async fn run_group_fenced(
    policies: Endpoint<'_>,
    reviews: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Option<GroupApplied>, Error> {
    postgres::run_group_fenced(
        (Policies, Reviews),
        &[policies, reviews],
        target,
        control,
        owner,
    )
    .await
}

/// One leased step of the group's replay-only reset and replay over both
/// subscriptions (see the shared runner's `recover_group_fenced`).
pub async fn recover_group_fenced(
    policies: Endpoint<'_>,
    reviews: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<GroupRecovered>, Error> {
    postgres::recover_group_fenced(
        (Policies, Reviews),
        &[policies, reviews],
        target,
        control,
        owner,
        request,
    )
    .await
}

/// An operator's retry of one blocked stream of the member whose checkpoint is
/// `checkpoint` (see the shared runner's `retry_group_fenced`).
#[allow(clippy::too_many_arguments)]
pub async fn retry_group_fenced(
    policies: Endpoint<'_>,
    reviews: Endpoint<'_>,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    checkpoint: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_group_fenced(
        (Policies, Reviews),
        &[policies, reviews],
        target,
        control,
        owner,
        checkpoint,
        stream,
    )
    .await
}

/// A value bound as node-postgres binds it: in text format, with null and
/// undefined as SQL NULL, for the types the server infers for the statement's
/// placeholders.
struct TextBind<'a>(Option<&'a str>);

impl std::fmt::Debug for TextBind<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TextBind")
    }
}
impl ToSql for TextBind<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::TEXT | Type::TIMESTAMPTZ)
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(
        &self,
        _: &Type,
        out: &mut BytesMut,
    ) -> Result<IsNull, Box<dyn std::error::Error + Sync + Send>> {
        Ok(match self.0 {
            None => IsNull::Yes,
            Some(s) => {
                out.extend_from_slice(s.as_bytes());
                IsNull::No
            }
        })
    }
    to_sql_checked!();
}

/// The placeholder types PostgreSQL infers for each incumbent statement.
const FLAG_TYPES: &[Type] = &[
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TIMESTAMPTZ,
];
const CONFIRM_TYPES: &[Type] = &[
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TEXT,
    Type::TIMESTAMPTZ,
    Type::TEXT,
];

/// Runs the fact's incumbent statements in order. A shape this port does not
/// render stalls the member.
async fn apply(handler: &Handler<'_>, row: &Fact) -> Result<(), Error> {
    let statements = match plan(row) {
        None => return Ok(()),
        Some(Step::Stall(_)) => return Err(Error::State),
        Some(Step::Run(statements)) => statements,
    };
    for statement in statements {
        let types = match statement.sql {
            FLAG_SQL => FLAG_TYPES,
            CONFIRM_SQL => CONFIRM_TYPES,
            _ => return Err(Error::State),
        };
        if statement.values.len() != types.len() {
            return Err(Error::State);
        }
        let stmt = handler.prepare(statement.sql).await?;
        if stmt.params() != types {
            return Err(Error::State);
        }
        let binds: Vec<TextBind<'_>> = statement
            .values
            .iter()
            .map(|v| TextBind(v.as_deref()))
            .collect();
        let params: Vec<&(dyn ToSql + Sync)> =
            binds.iter().map(|b| b as &(dyn ToSql + Sync)).collect();
        handler.execute(&stmt, &params).await?;
    }
    Ok(())
}

struct Policies;
impl Projection for Policies {
    const REPLAY: Replay = POLICIES;
    const ORDER: u32 = POLICIES_ORDER;
    // context.json: the group resets by replay alone, over both subscriptions.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

struct Reviews;
impl Projection for Reviews {
    const REPLAY: Replay = REVIEWS;
    const ORDER: u32 = REVIEWS_ORDER;
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        apply(handler, row).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bind_is_sent_as_text_or_null() {
        let mut out = BytesMut::new();
        let bind = TextBind(Some("en"));
        assert!(matches!(bind.encode_format(&Type::TEXT), Format::Text));
        assert!(matches!(bind.to_sql(&Type::TEXT, &mut out), Ok(IsNull::No)));
        assert_eq!(&out[..], b"en");
        assert!(matches!(
            TextBind(None).to_sql(&Type::TEXT, &mut out),
            Ok(IsNull::Yes)
        ));
        assert!(TextBind::accepts(&Type::TIMESTAMPTZ));
        for ty in [
            Type::JSONB,
            Type::NUMERIC,
            Type::INT4,
            Type::TEXT_ARRAY,
            Type::TIMESTAMP,
        ] {
            assert!(!TextBind::accepts(&ty));
        }
    }
}
