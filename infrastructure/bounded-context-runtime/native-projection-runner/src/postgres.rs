use chase_sets_managed_postgres::{ManagedClient, connect};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::task::JoinHandle;

use crate::{Fact, Replay};
use std::future::Future;
pub mod append;
mod clock;
mod deferred;
mod handler;
mod later;
pub mod rewrite;
pub use handler::{Cursor, Handler, Read, Sent};
pub use source::Audit;

/// The database that holds the request terminals of the owner keys a
/// projection's writes close: the incumbent's `consumerPool`. The role that
/// settles there updates them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Terminals {
    /// The target's own, as for Marketplace.
    Target,
    /// The source's, as for Pricing, whose terminals are Marketplace's.
    Source,
    /// Another context's, which the host names once (`contexts::keep`),
    /// as for Inventory, whose terminals are Marketplace's too.
    Context(&'static str),
}

/// A projection supplies fixed replay metadata and only its own handler.
/// The handler never owns the transaction, checkpoint or session.
pub trait Projection {
    const REPLAY: Replay;
    /// How `recover_fenced` resets this group; None: it does not recover it.
    const RESET: Option<crate::recovery::Reset> = None;
    /// The incumbent's `streamPrefixes`: when set, a page reads only events on
    /// streams with one of these prefixes, as the incumbent's page read does.
    const STREAM_PREFIXES: &'static [&'static str] = &[];
    /// Subscribed types the incumbent has no handler for: it reads them but
    /// neither claims nor applies them, so neither does a pass or retry.
    const UNHANDLED: &'static [&'static str] = &[];
    /// The subscription's manifest `order` within a group of several
    /// subscriptions (see `run_group_fenced`). A single-subscription group
    /// leaves it unset.
    const ORDER: u32 = 0;
    /// The incumbent's `handlerKind: "reaction"`: its handler appends events
    /// to the target context (`Handler::append`), and each ledger row records
    /// their positions, an empty list when it appended none. Its `REPLAY` must
    /// have a checkpoint stride of 1 and no cascades.
    const REACTION: bool = false;
    /// A projection whose handler also signals: it appends events to the target
    /// context through a command, as a reaction does, but its ledger rows record
    /// no positions, as the incumbent's do for every projection. It keeps its
    /// own checkpoint stride and has no cascades. Never set with `REACTION`.
    const SIGNALS: bool = false;
    /// Its handler asks something outside the database, such as Stripe. A page that
    /// failed for a passing reason is then left to the next pass, not applied
    /// again in this one, which would ask twice. One whose append can meet a
    /// reserved owner key (`Error::Unsettled`) is still applied twice.
    const ASKS: bool = false;
    /// A reaction whose handler writes and locks no row itself: it reads, and appends.
    /// Events for which it appends nothing then share a transaction, which ends right
    /// after the first event that appends something. Each event keeps its own ledger row,
    /// and an append holds its locks no longer than it does alone. `Handler::execute` is
    /// refused, and a query must not lock rows either. Not together with `ASKS`.
    const ONLY_READS: bool = false;
    /// Where the request terminals of the owner keys its writes close are.
    const TERMINALS: Terminals = Terminals::Target;
    /// The further contexts its handler reads (`Handler::read_context`) and the work
    /// it defers writes (`Steps::on`), which the host binds, names once
    /// (`contexts::keep`) and attests. None of them is the source, the target or the
    /// control plane.
    const READS: &'static [&'static str] = &[];
    /// The incumbent's `independentSources`: the sources of its group of several do not
    /// build on each other, so one that cannot go on, because an event waits for another
    /// projection (`Error::Waiting`) or has blocked its stream, does not hold back the
    /// ones after it. Every member of the group says the same.
    const INDEPENDENT: bool = false;
    /// `leaves` is asked about the page's next event whatever its stream, unless that
    /// stream is blocked. What is left then has to be kept by the projection, and the
    /// next event's handler does all of it, also when it has nothing to do with its own.
    const LEAVES_ACROSS_STREAMS: bool = false;
    fn apply(
        &self,
        handler: &mut Handler<'_>,
        event: &Fact,
    ) -> impl Future<Output = Result<(), Error>>;
    /// Whether `event`'s handler may leave work to `next` (`Handler::may_leave`), its
    /// stream's next event (or see `LEAVES_ACROSS_STREAMS`), which the same transaction
    /// applies right after it or not at all. Nobody else ever sees the state between the
    /// two. `next`'s handler does whatever was left, and finds the events that left it in
    /// `Handler::left`.
    /// Each event keeps its own ledger row, and a rejection is recorded for the event
    /// it belongs to: when `next` cannot answer for one before it, its handler returns
    /// a transient error, and the page's events run again one by one. Never for a
    /// reaction or a signalling projection. With cascades, neither event may visit a
    /// site: one that does ends the page the same way.
    fn leaves(&self, event: &Fact, next: &Fact) -> bool {
        let _ = (event, next);
        false
    }
    /// What `event`'s handler left for after its transaction (`Handler::defer`),
    /// in transactions of its own under the group's lease. It must be safe to
    /// repeat, and end well within the pass timeout. `Error::Handler` quarantines
    /// the event's stream, and any other failure has a later pass try again.
    fn after_rollback(
        &self,
        steps: &mut steps::Steps<'_>,
        event: &Fact,
    ) -> impl Future<Output = Result<(), Error>> {
        let _ = (steps, event);
        async { Err(Error::State) }
    }
    /// The group's own reset of its read model (the incumbent's `group.reset`),
    /// run in the reset transaction after the rebuild starts and before the
    /// subscription is cleared. The handler has no cascade budget or cursor.
    fn reset(&self, handler: &mut Handler<'_>) -> impl Future<Output = Result<(), Error>> {
        let _ = handler;
        async { Ok(()) }
    }
}

/// The incumbent's default `truncate-owned-tables` reset, for a group's
/// `Projection::reset`: `truncate` must be exactly `TRUNCATE TABLE` over
/// `owned`, comma separated, each a plain lowercase identifier. A table outside
/// `owned` that holds a foreign key to one of them is reset by the incumbent
/// with its own group; this port refuses that reset (`Error::State`), so the
/// group stalls until a handback. Unlike the incumbent, the reset keeps the
/// session's statement timeout, so a long lock wait refuses rather than blocks.
pub async fn truncate_owned_tables(
    handler: &mut Handler<'_>,
    truncate: &'static str,
    owned: &'static [&'static str],
) -> Result<(), Error> {
    let identifier = |name: &&str| {
        !name.is_empty()
            && name
                .bytes()
                .all(|b| b == b'_' || b.is_ascii_lowercase() || b.is_ascii_digit())
            && !name.as_bytes()[0].is_ascii_digit()
    };
    if owned.is_empty()
        || !owned.iter().all(identifier)
        || truncate != format!("TRUNCATE TABLE {}", owned.join(", "))
    {
        return Err(Error::Identity);
    }
    let dependents = handler
        .prepare(crate::recovery::TRUNCATE_DEPENDENTS)
        .await?;
    if !handler.query(&dependents, &[&owned]).await?.is_empty() {
        return Err(Error::State);
    }
    let statement = handler.prepare(truncate).await?;
    handler.execute(&statement, &[]).await?;
    Ok(())
}

pub mod contexts;
pub mod drain;
mod group;
mod group_recovery;
pub mod handoffs;
pub mod holds;
pub mod idle;
pub mod job;
pub mod lane;
mod lease;
#[cfg(feature = "measures")]
pub mod measures;
mod member;
pub mod policy;
pub mod predicate;
pub mod realtime;
mod recovery;
mod reference;
mod retry;
pub mod row;
pub(crate) mod source;
mod statements;
pub mod steps;
pub mod sweeps;
pub(crate) mod target;
pub mod tasks;
pub mod terminal_recovery;
pub use group::{GroupApplied, MemberPass, Members, run_group_fenced};
pub use group_recovery::{GroupRecovered, GroupRecovery, recover_group_fenced, retry_group_fenced};
pub use lease::{run_fenced, run_once};
pub use member::Member;
pub use recovery::{Recovered, Recovery, Request, recover_fenced};
pub use reference::{
    REFERENCE_ROW_LIMIT, copy_reference_rows, copy_stream_history, count_stream_history,
};
pub use retry::{
    BlockedStreamRetried, BlockedStreamRetryState, Retried, STREAM_ID_LIMIT, StillBlocked,
    retry_fenced,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    Identity,
    Session,
    Lease,
    Source,
    Generation,
    Recovery,
    State,
    Handler,
    TransactionBudget,
    /// The pass's time ran out before the event it was at was done, or while it
    /// waited. Nothing of that event is left behind or recorded.
    Overrun,
    /// A write's owner predicate still waits on an open reservation.
    Unsettled,
    /// A handler waits for another projection to apply the fact first, as the
    /// incumbent's dependency wait does. A group with `Projection::INDEPENDENT`
    /// sources goes on past it, and one with `Projection::ONLY_READS` does not try the
    /// fact again in the same pass. A pass that ends with it says so, and the schedule
    /// asks again within a few polls instead of after up to a minute.
    Waiting,
    Database,
    Cursor,
    Drain,
}

#[derive(Clone, Copy)]
pub struct Endpoint<'a> {
    pub url: &'a str,
    pub database: &'a str,
    pub role: &'a str,
    pub schema: &'a str,
    pub database_comment: Option<&'a str>,
}
pub struct Endpoints<'a> {
    pub source: Endpoint<'a>,
    pub target: Endpoint<'a>,
    pub control: Endpoint<'a>,
}
/// Set by an offline census before its first pass, never by a deployed host:
/// from then on every session this process opens on a source, or on a further
/// context (`contexts::keep`), refuses writes for its whole life
/// (default_transaction_read_only), so replaying a deployed
/// environment's stored facts into a disposable target can only read that
/// environment. The source reads (pages, the fenced head, streams, audits and
/// projection checks) are plain reads and an advisory lock, which a read-only
/// session allows. No statement of such a session goes on for more than 5 s:
/// the server ends it, also when the census has given up on it or is gone.
static READ_ONLY_SOURCES: AtomicBool = AtomicBool::new(false);

/// Makes every such session this process opens from now on read-only and limited. There
/// is no way back: a census process sets it once at start.
pub fn read_only_sources() {
    READ_ONLY_SOURCES.store(true, Ordering::SeqCst);
}

pub(crate) fn sources_read_only() -> bool {
    READ_ONLY_SOURCES.load(Ordering::SeqCst)
}

impl Endpoint<'_> {
    /// Startup check only. Every pass reopens and revalidates its sessions.
    pub async fn verify(self) -> Result<(), Error> {
        Session::open(self).await.map(drop)
    }
}
#[derive(Debug, PartialEq, Eq)]
pub struct Applied {
    pub owner_id: String,
    pub fencing_token: i64,
    pub checkpoint: i64,
    pub processed: u64,
}
#[derive(Debug, PartialEq, Eq)]
pub enum Receipt {
    Contended,
    Applied { checkpoint: i64, processed: u64 },
}

struct Session {
    db: ManagedClient,
    driver: JoinHandle<()>,
    /// The schema this session's role writes, as its endpoint declares.
    schema: String,
}
impl Drop for Session {
    fn drop(&mut self) {
        self.driver.abort();
    }
}
impl Session {
    async fn open(e: Endpoint<'_>) -> Result<Self, Error> {
        let (db, driver) = tokio::time::timeout(Duration::from_secs(5), connect(e.url))
            .await
            .map_err(|_| Error::Session)?
            .map_err(|_| Error::Session)?;
        let s = Self {
            db,
            driver: tokio::spawn(async move {
                let _ = driver.await;
            }),
            schema: e.schema.to_owned(),
        };
        let row=s.db.client().query_one("SELECT current_database()::text=$1 AND current_user::text=$2 AND session_user=current_user AND current_schema()::text=$3 AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls) AND ($4::text IS NULL OR shobj_description(d.oid,'pg_database')=$4) FROM pg_catalog.pg_roles JOIN pg_catalog.pg_database d ON d.datname=current_database() WHERE rolname=current_user",
            &[&e.database,&e.role,&e.schema,&e.database_comment]).await.map_err(|_|Error::Identity)?;
        if row.try_get::<_, bool>(0).ok() != Some(true) {
            return Err(Error::Identity);
        }
        s.db.client()
            .query_one(
                "SELECT set_config('search_path',format('pg_catalog,%I',$1::text),false)",
                &[&e.schema],
            )
            .await
            .map_err(|_| Error::Identity)?;
        Ok(s)
    }

    /// Refuses writes for the rest of this session and confirms it: any
    /// statement that would write fails with SQLSTATE 25006.
    /// The setting governs transactions that start after it, so a second
    /// statement confirms it. In a census the server also ends every statement
    /// of the session after 5 s, with SQLSTATE 57014.
    async fn read_only(&self) -> Result<(), Error> {
        let client = self.db.client();
        client
            .query_one(
                "SELECT set_config('default_transaction_read_only','on',false)",
                &[],
            )
            .await
            .map_err(|_| Error::Identity)?;
        let limited = sources_read_only();
        if limited {
            client
                .query_one("SELECT set_config('statement_timeout','5s',false)", &[])
                .await
                .map_err(|_| Error::Identity)?;
        }
        let row = client
            .query_one(
                "SELECT current_setting('transaction_read_only')='on' AND (NOT $1::bool OR current_setting('statement_timeout')='5s')",
                &[&limited],
            )
            .await
            .map_err(|_| Error::Identity)?;
        if row.try_get::<_, bool>(0).ok() != Some(true) {
            return Err(Error::Identity);
        }
        Ok(())
    }
}
