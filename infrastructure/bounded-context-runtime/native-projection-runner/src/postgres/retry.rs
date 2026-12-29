use super::{
    Endpoints, Error, Projection, Session,
    clock::Clock,
    lease::fenced,
    member::{Boxed, Member},
    source::Source,
    target::Target,
};
use crate::{Fact, pass::classify};
use chase_sets_bounded_context_runtime::{
    ApplicationLease, BlockedStreamRetry, RetryBlockedStreamError, retry_blocked_stream,
};
pub use chase_sets_bounded_context_runtime::{
    BlockedStreamRetried, BlockedStreamRetryState, StillBlocked,
};
use chase_sets_platform_runtime::WorkerLeaseWork;
use std::num::NonZeroU16;
use tokio_postgres::types::ToSql;

/// The longest stream id a retry accepts, in bytes.
pub const STREAM_ID_LIMIT: usize = 512;

/// This revision's unfinished rebuild, if there is one. A retry applies into it,
/// since the rebuild cannot settle while a stream is blocked.
const REBUILDING: &str = "SELECT rebuilding_generation, started_at::text FROM event_projection_group_generations WHERE target_context_name = $1 AND projection_name = $2 AND state = 'rebuilding' AND target_projection_revision = $3";

/// What one leased retry did.
#[derive(Debug, PartialEq, Eq)]
pub struct Retried {
    pub owner_id: String,
    pub fencing_token: i64,
    pub retry: BlockedStreamRetried,
}

/// An operator's retry of one blocked stream of this group (the incumbent's
/// `retry-blocked-stream`) under the group lease, into the serving generation
/// or this revision's unfinished rebuild; every target transaction rechecks that
/// generation. Any other generation, or a group needing recovery, refuses. None
/// means contention. Like a pass, the result is returned only once both drain
/// and release are confirmed.
pub async fn retry_fenced<P: Projection>(
    projection: P,
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    if stream.is_empty() || stream.len() > STREAM_ID_LIMIT {
        return Err(Error::Identity);
    }
    retry(Member::of(&projection), endpoints, owner, stream).await
}

fn retry<'a>(
    member: Member<'a>,
    endpoints: Endpoints<'a>,
    owner: &'a str,
    stream: &'a str,
) -> Boxed<'a, Option<Retried>> {
    Box::pin(fenced(
        member.replay,
        endpoints,
        owner,
        async move |source, session, active, owner_id, token| {
            retry_on(member, source, session, active, owner_id, token, stream).await
        },
    ))
}

/// The retry itself, on sessions already opened under the group lease: one
/// subscription's projection and its own source. A group's retry runs the
/// member whose checkpoint names the blocked stream's projection key.
pub(super) async fn retry_on(
    member: Member<'_>,
    source: &Source,
    session: Session,
    active: &dyn Fn() -> bool,
    owner_id: &str,
    token: i64,
    stream: &str,
) -> WorkerLeaseWork<Result<Retried, Error>> {
    let config = member.replay;
    if stream.is_empty() || stream.len() > STREAM_ID_LIMIT {
        return WorkerLeaseWork::Drained(Err(Error::Identity));
    }
    let clock = Clock::new(config.pass_timeout);
    let mut target = match open(session, active, member, &clock).await {
        Ok(t) => t.with_source(source),
        Err(e) => return WorkerLeaseWork::Drained(Err(e)),
    };
    let r = tokio::time::timeout_at(
        clock.backstop(),
        retry_blocked_stream(
            &mut target,
            BlockedStreamRetry {
                projection_key: config.checkpoint,
                projection_name: config.projection,
                source_context_name: config.source,
                target_context_name: config.target,
                subscription_version: config.version,
                lease: ApplicationLease {
                    owner_id,
                    fencing_token: token,
                },
                batch: NonZeroU16::new(100).unwrap(),
            },
            stream,
            active,
            async |from, limit| clock.read(source.stream(stream, from, limit)).await?,
            |e: &Fact| {
                let kind = e.kind.as_str();
                config.event_types.contains(&kind) && !member.unhandled.contains(&kind)
            },
            |err| classify(&config, err),
            // Stop between events at half the pass deadline, as recovery does.
            || clock.elapsed() < config.pass_timeout / 2,
        ),
    )
    .await;
    match r {
        Ok(out) if target.drained() => WorkerLeaseWork::Drained(
            out.map(|retry| Retried {
                owner_id: owner_id.to_owned(),
                fencing_token: token,
                retry,
            })
            .map_err(|e| match e {
                RetryBlockedStreamError::InvalidRequest => Error::Identity,
                _ => target.ended(Error::Database),
            }),
        ),
        _ => WorkerLeaseWork::DrainUnconfirmed(Err(Error::Drain)),
    }
}

async fn open<'a>(
    session: Session,
    active: &'a dyn Fn() -> bool,
    member: Member<'a>,
    clock: &'a Clock,
) -> Result<Target<'a>, Error> {
    let config = member.replay;
    let revision = i32::try_from(config.revision).map_err(|_| Error::Identity)?;
    if !active() {
        return Err(Error::Lease);
    }
    let ids: [&(dyn ToSql + Sync); 3] = [&config.target, &config.projection, &revision];
    let rebuilding = session.db.client().query_opt(REBUILDING, &ids);
    let rebuilding = clock
        .read(rebuilding)
        .await?
        .map_err(|_| Error::Generation)?
        .map(|row| {
            Ok::<_, tokio_postgres::Error>((
                row.try_get::<_, Option<i64>>(0)?,
                row.try_get::<_, Option<String>>(1)?,
            ))
        })
        .transpose()
        .map_err(|_| Error::Generation)?;
    match rebuilding {
        None => Target::new(session, active, member, clock).await,
        Some((Some(generation), Some(started_at))) if member.reset.is_some() => {
            Target::rebuilding(session, active, member, generation, started_at, clock).await
        }
        Some(_) => Err(Error::Generation),
    }
}
