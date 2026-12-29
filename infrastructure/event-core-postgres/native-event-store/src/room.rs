//! How much memory the answers a host is making may hold at once.
//!
//! A request counts from its first row to the last byte its caller takes. It pays for what will be
//! made of a row, not for the row alone: the rows, the values made of them and the answer's text are
//! there at the same time. A small answer has room of its own, so it never waits behind a large one.
//!
//! No read waits while it holds rows. One that finds no room gives up what it has, waits with empty
//! hands for room of the size it now knows it needs, and is run again. A write cannot be run again, so
//! it waits with what it has, for all it may ever need in one piece.
//!
//! What a request made of its rows cannot be seen here, so they count until it is answered. Only a
//! statement that is sent again counts once: a command that lost a race reads its stream anew.
//!
//! What is made after an answer has begun to go out, such as the next chunk of a file, has a part of
//! its own. Nobody else can answer that, so it must not wait behind requests that somebody else can.

use crate::pool::{DbError, Param};
use std::{
    collections::HashMap,
    convert::Infallible,
    future::{Future, pending, poll_fn},
    hash::{DefaultHasher, Hash, Hasher},
    pin::pin,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    task::Poll,
    time::Duration,
};
use tokio::{
    sync::{Notify, OwnedSemaphorePermit, Semaphore},
    time::{Instant, timeout, timeout_at},
};
use tokio_postgres::{
    Row,
    types::{FromSql, Kind, Type},
};

const MIB: usize = 1024 * 1024;
/// Memory is taken in pieces of this size.
const PIECE: usize = 64 * 1024;

/// The sizes of the parts, in bytes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Sizes {
    /// For requests that hold little.
    pub small: usize,
    /// How much one of those may hold.
    pub small_each: usize,
    /// For all others.
    pub large: usize,
    /// How much a read may hold.
    pub most: usize,
    /// For what is made after an answer has begun to go out.
    pub later: usize,
}

/// Half of what the container has. The rest is for the process, the relay and what is not counted.
pub const SIZES: Sizes = Sizes {
    small: 16 * MIB,
    small_each: 2 * MIB,
    large: 32 * MIB,
    most: 24 * MIB,
    later: 16 * MIB,
};

/// What a row costs, by its columns and their bytes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Weight {
    column: usize,
    /// For each byte of a text or a number.
    plain: usize,
    /// For each byte of JSON or an array, whose members become values of their own.
    nested: usize,
}

impl Weight {
    /// A row, its values, a read model made of them, the answer made of that and its text.
    pub(crate) const ANSWER: Self = Self {
        column: 200,
        plain: 4,
        nested: 20,
    };
    /// A stored event: its row is dropped once it is read, and its payload is there once.
    pub(crate) const EVENT: Self = Self {
        column: 48,
        plain: 2,
        nested: 8,
    };

    fn of(self, row: &Row) -> usize {
        let columns = row.columns().iter().enumerate();
        columns.fold(0, |sum, (at, column)| {
            let bytes = match row.try_get::<_, Option<Length>>(at) {
                Ok(Some(Length(bytes))) => bytes,
                _ => 0,
            };
            let ty = column.type_();
            let is_nested =
                matches!(*ty, Type::JSON | Type::JSONB) || matches!(ty.kind(), Kind::Array(_));
            let each = if is_nested { self.nested } else { self.plain };
            sum + self.column + each * bytes
        })
    }
}

/// The bytes a column has on the wire, whatever its type.
struct Length(usize);

impl<'a> FromSql<'a> for Length {
    fn from_sql(_: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        Ok(Self(raw.len()))
    }

    fn accepts(_: &Type) -> bool {
        true
    }
}

/// What one JSON body costs for each of its bytes, as [`Weight::nested`] of an answer.
const BODY: usize = 20;
/// How often a body of any size is there: as it came, and as what was read from it.
const COPIES: usize = 3;

fn pieces(bytes: usize) -> usize {
    bytes.div_ceil(PIECE)
}

/// A number of pieces as a semaphore takes it. No part is so large that this cuts it short.
fn count(pieces: usize) -> u32 {
    u32::try_from(pieces).unwrap_or(u32::MAX)
}

/// The room all requests of a host share.
#[derive(Clone, Debug)]
pub struct Room(Arc<Parts>);

#[derive(Debug)]
struct Parts {
    sizes: Sizes,
    /// How long a request waits for room.
    wait: Duration,
    small: Arc<Semaphore>,
    large: Arc<Semaphore>,
    later: Arc<Semaphore>,
}

impl Room {
    pub fn new(sizes: Sizes, wait: Duration) -> Self {
        Self(Arc::new(Parts {
            sizes,
            wait,
            small: Arc::new(Semaphore::new(pieces(sizes.small))),
            large: Arc::new(Semaphore::new(pieces(sizes.large))),
            later: Arc::new(Semaphore::new(pieces(sizes.later))),
        }))
    }

    /// Runs a read, again from its beginning when it needs more room than it had. None is a read that
    /// holds more than one may, that found no room in time, or that `may_repeat` says not to run
    /// again.
    pub async fn read<F: Future>(
        &self,
        mut begin: impl FnMut() -> F,
        may_repeat: impl Fn() -> bool,
    ) -> Option<(F::Output, Held)> {
        let Parts { sizes, wait, .. } = *self.0;
        let until = Instant::now() + wait;
        let mut share = self.share(true, None);
        let mut expected = 0;
        loop {
            if let Some(answer) = share.run(begin()).await {
                return Some((answer, Held(share)));
            }
            let used = share.used.load(Ordering::Relaxed);
            drop(share);
            if used > sizes.most || !may_repeat() {
                return None;
            }
            // More rows may follow those that were counted.
            expected = (used + used / 4).max(expected * 2).min(sizes.most);
            let room = self.0.large.clone();
            let taken = room.acquire_many_owned(count(pieces(expected)));
            let taken = timeout_at(until, taken).await.ok()?.ok()?;
            share = self.share(true, Some(taken));
        }
    }

    /// Runs a write, once and to its end. A statement for whose rows there is no room fails.
    pub async fn write<F: Future>(&self, work: F) -> (F::Output, Held) {
        let share = self.share(false, None);
        let answer = SHARE.scope(share.clone(), work).await;
        (answer, Held(share))
    }

    /// Runs `work` once, with `bytes` of room for all it holds, and waits for them before it begins.
    /// None is work for which there was no room in time, or never is. Nothing in it is counted.
    pub async fn part<F: Future>(
        &self,
        bytes: usize,
        work: impl FnOnce() -> F,
    ) -> Option<(F::Output, Part)> {
        if bytes > self.0.sizes.later {
            return None;
        }
        let room = self.0.later.clone();
        let taking = room.acquire_many_owned(count(pieces(bytes)));
        let taken = timeout(self.0.wait, taking).await.ok()?.ok()?;
        Some((work().await, Part(taken)))
    }

    fn share(&self, is_read: bool, large: Option<OwnedSemaphorePermit>) -> Arc<Share> {
        Arc::new(Share {
            parts: self.0.clone(),
            is_read,
            used: AtomicUsize::new(0),
            taken: Mutex::new(Taken { small: None, large }),
            read: Mutex::default(),
            short: Notify::new(),
            course: Course::default(),
        })
    }
}

#[derive(Debug, Default)]
struct Taken {
    small: Option<OwnedSemaphorePermit>,
    large: Option<OwnedSemaphorePermit>,
}

impl Taken {
    fn pieces(&self) -> usize {
        let of = |permit: &Option<OwnedSemaphorePermit>| {
            permit.as_ref().map_or(0, OwnedSemaphorePermit::num_permits)
        };
        of(&self.small) + of(&self.large)
    }
}

fn add(to: &mut Option<OwnedSemaphorePermit>, more: OwnedSemaphorePermit) {
    match to {
        Some(permit) => permit.merge(more),
        None => *to = Some(more),
    }
}

/// One request's part of the room.
#[derive(Debug)]
struct Share {
    parts: Arc<Parts>,
    is_read: bool,
    /// What the request holds by its count, also where there was no room for it.
    used: AtomicUsize,
    taken: Mutex<Taken>,
    /// What each larger statement cost.
    read: Mutex<HashMap<u64, usize>>,
    /// Told when a read has to give up.
    short: Notify,
    course: Course,
}

/// What happened to a request at its databases, as far as it decides who else may answer it.
#[derive(Debug, Default)]
struct Course {
    /// Its handler says that it changes nothing outside them.
    is_only_there: AtomicBool,
    /// Something was sent that may have been stored.
    is_sent: AtomicBool,
    /// There was no room for rows it needs.
    has_no_room: AtomicBool,
    /// Every connection of a pool stayed in use for as long as one waits.
    has_no_connection: AtomicBool,
}

fn note(of: impl FnOnce(&Course) -> &AtomicBool) {
    let _ = SHARE.try_with(|share| of(&share.course).store(true, Ordering::Relaxed));
}

/// Something is about to be sent that may be stored, whatever its sender hears of it.
pub(crate) fn sends() {
    note(|course| &course.is_sent);
}

pub(crate) fn finds_no_connection() {
    note(|course| &course.has_no_connection);
}

/// Says that the write being answered changes nothing but its own databases, and that no task of its
/// own does that. As long as it has sent nothing there, another host may then answer it instead.
pub fn changes_only_databases() {
    note(|course| &course.is_only_there);
}

tokio::task_local! {
    static SHARE: Arc<Share>;
}

impl Share {
    /// What `work` answers, or None when it has to give up. It holds nothing any more then.
    async fn run<F: Future>(self: &Arc<Self>, work: F) -> Option<F::Output> {
        let mut work = pin!(SHARE.scope(self.clone(), work));
        let mut short = pin!(self.short.notified());
        poll_fn(|cx| {
            if let Poll::Ready(answer) = work.as_mut().poll(cx) {
                return Poll::Ready(Some(answer));
            }
            short.as_mut().poll(cx).map(|()| None)
        })
        .await
    }

    fn taken(&self) -> MutexGuard<'_, Taken> {
        self.taken.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Counts `bytes` more, and says whether there was room for them now.
    fn takes(&self, bytes: usize) -> bool {
        let used = self.used.fetch_add(bytes, Ordering::Relaxed) + bytes;
        self.has(used)
    }

    fn has(&self, used: usize) -> bool {
        let Parts { sizes, .. } = *self.parts;
        let mut taken = self.taken();
        let Some(more) = pieces(used).checked_sub(taken.pieces()) else {
            return true;
        };
        if more == 0 {
            return true;
        }
        let is_small = taken.large.is_none();
        let (part, most) = match (is_small, self.is_read) {
            (true, _) => (&self.parts.small, sizes.small_each),
            (false, true) => (&self.parts.large, sizes.most),
            (false, false) => (&self.parts.large, sizes.large),
        };
        if used > most {
            return false;
        }
        let Ok(more) = part.clone().try_acquire_many_owned(count(more)) else {
            return false;
        };
        let to = if is_small {
            &mut taken.small
        } else {
            &mut taken.large
        };
        add(to, more);
        true
    }

    /// The same for a write, which is ended without it.
    async fn needs(&self, bytes: usize) -> bool {
        let has_room = self.waits(bytes).await;
        if !has_room {
            self.course.has_no_room.store(true, Ordering::Relaxed);
        }
        has_room
    }

    /// A write waits once, for as much as a read may hold.
    async fn waits(&self, bytes: usize) -> bool {
        if self.takes(bytes) {
            return true;
        }
        if self.taken().large.is_some() {
            return false;
        }
        let Parts { sizes, wait, .. } = *self.parts;
        let used = self.used.load(Ordering::Relaxed);
        if used > sizes.large {
            return false;
        }
        let room = self.parts.large.clone();
        let taking = room.acquire_many_owned(count(pieces(sizes.most.max(used))));
        let Ok(Ok(taken)) = timeout(wait, taking).await else {
            return false;
        };
        add(&mut self.taken().large, taken);
        true
    }

    /// Ends a read here. What runs it drops it, and all it holds.
    async fn give_up(&self) -> Infallible {
        self.short.notify_one();
        pending().await
    }
}

/// The rows of one statement, or why they were not kept.
pub(crate) enum Rows {
    All(Vec<Row>),
    /// A read found no room. The statement was read to its end and nothing of it is left.
    Short,
    /// A write found no room. The rest of the statement was not read.
    Refused,
}

/// Counts rows as they come. Outside a [`Room`] nothing is counted.
pub(crate) struct Counted<'a> {
    share: Option<Arc<Share>>,
    sql: &'a str,
    params: &'a [Param<'a>],
    weight: Weight,
    rows: Vec<Row>,
    /// Counted and not yet taken.
    owed: usize,
    /// Taken for this statement.
    cost: usize,
    is_short: bool,
}

impl<'a> Counted<'a> {
    pub(crate) fn new(sql: &'a str, params: &'a [Param<'a>], weight: Weight) -> Self {
        let counted = Self {
            share: SHARE.try_with(Arc::clone).ok(),
            sql,
            params,
            weight,
            rows: Vec::new(),
            owed: 0,
            cost: 0,
            is_short: false,
        };
        if let Some(share) = &counted.share {
            let mut read = share.read.lock().unwrap_or_else(PoisonError::into_inner);
            let before = (!read.is_empty()).then(|| read.remove(&counted.key()));
            if let Some(cost) = before.flatten() {
                share.used.fetch_sub(cost, Ordering::Relaxed);
            }
        }
        counted
    }

    /// The same for the same statement with the same parameters.
    fn key(&self) -> u64 {
        let mut hasher = DefaultHasher::new();
        self.sql.hash(&mut hasher);
        for (value, _) in self.params {
            format!("{value:?}").hash(&mut hasher);
        }
        hasher.finish()
    }

    /// Whether to go on reading. A read that can have no room at all does not come back.
    pub(crate) async fn push(&mut self, row: Row) -> bool {
        let Some(share) = &self.share else {
            self.rows.push(row);
            return true;
        };
        self.owed += self.weight.of(&row);
        if !self.is_short {
            self.rows.push(row);
        }
        self.owed < PIECE || self.settle(share.clone()).await
    }

    async fn settle(&mut self, share: Arc<Share>) -> bool {
        let owed = std::mem::take(&mut self.owed);
        self.cost += owed;
        if !share.is_read {
            return share.needs(owed).await;
        }
        if self.is_short {
            share.used.fetch_add(owed, Ordering::Relaxed);
        } else if !share.takes(owed) {
            // The rest is read to know how much there is, and to leave the connection clean.
            self.is_short = true;
            self.rows = Vec::new();
        }
        if share.used.load(Ordering::Relaxed) > share.parts.sizes.most {
            share.give_up().await;
        }
        true
    }

    pub(crate) async fn end(mut self) -> Rows {
        if let Some(share) = self.share.clone().filter(|_| self.owed > 0)
            && !self.settle(share).await
        {
            return Rows::Refused;
        }
        if self.is_short {
            return Rows::Short;
        }
        if let Some(share) = self.share.as_ref().filter(|_| self.cost >= PIECE) {
            let mut read = share.read.lock().unwrap_or_else(PoisonError::into_inner);
            read.insert(self.key(), self.cost);
        }
        Rows::All(self.rows)
    }
}

/// Ends the read whose rows were [`Rows::Short`].
pub(crate) async fn give_up() -> Infallible {
    match SHARE.try_with(Arc::clone) {
        Ok(share) => share.give_up().await,
        Err(_) => unreachable!("only a read in a room is short"),
    }
}

/// Counts what a request is about to make by itself, where that can be much larger than the rows it is
/// made of. A read without room for it does not come back, as from a statement without any.
pub async fn makes(bytes: usize) -> Result<(), DbError> {
    let Ok(share) = SHARE.try_with(Arc::clone) else {
        return Ok(());
    };
    if share.is_read {
        if !share.takes(bytes) {
            share.give_up().await;
        }
        return Ok(());
    }
    share.needs(bytes).await.then_some(()).ok_or(DbError::Lost)
}

/// Takes room for a request's body of `bytes`, before it is read. False is a body for which there was
/// no room in time, or never is. Outside a [`Room`] there always is.
pub async fn takes_in(bytes: usize) -> bool {
    let Ok(share) = SHARE.try_with(Arc::clone) else {
        return true;
    };
    let Parts { sizes, .. } = *share.parts;
    let least = bytes.saturating_mul(COPIES);
    if least > sizes.large {
        return false;
    }
    let cost = bytes.saturating_mul(BODY).min(sizes.most).max(least);
    share.waits(cost).await
}

/// What a request that was answered still holds.
#[derive(Debug)]
pub struct Held(Arc<Share>);

impl Held {
    /// Whether the request may be asked again, because nothing it asked for can have happened.
    pub fn left_nothing(&self) -> bool {
        let Course {
            is_only_there,
            is_sent,
            ..
        } = &self.0.course;
        self.0.is_read || is_only_there.load(Ordering::Relaxed) && !is_sent.load(Ordering::Relaxed)
    }

    /// Whether a write was ended because there was no room for what it needs.
    pub fn had_no_room(&self) -> bool {
        self.0.course.has_no_room.load(Ordering::Relaxed)
    }

    /// Whether a connection was waited for in vain.
    pub fn had_no_connection(&self) -> bool {
        self.0.course.has_no_connection.load(Ordering::Relaxed)
    }

    /// Keeps the room an answer of `bytes` needs until it is dropped, and gives the rest back.
    pub fn keep(self, bytes: usize) -> Kept {
        // An answer without rows was not counted. It is there now, so it goes out either way.
        self.0.has(bytes);
        let Taken { small, large } = std::mem::take(&mut *self.0.taken());
        Kept::of([small, large].into_iter().flatten().collect(), bytes)
    }
}

/// The room of one [`Room::part`].
#[derive(Debug)]
pub struct Part(OwnedSemaphorePermit);

impl Part {
    /// As [`Held::keep`], but never more than the part had.
    pub fn keep(self, bytes: usize) -> Kept {
        Kept::of(vec![self.0], bytes)
    }
}

/// Room that comes free when this is dropped.
#[derive(Debug)]
pub struct Kept(#[expect(dead_code, reason = "held for its drop")] Vec<OwnedSemaphorePermit>);

impl Kept {
    fn of(mut permits: Vec<OwnedSemaphorePermit>, bytes: usize) -> Self {
        let all: usize = permits.iter().map(OwnedSemaphorePermit::num_permits).sum();
        let mut spare = all.saturating_sub(pieces(bytes));
        for permit in &mut permits {
            let less = spare.min(permit.num_permits());
            drop(permit.split(less));
            spare -= less;
        }
        Self(permits)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SMALL: Sizes = Sizes {
        small: 8 * PIECE,
        small_each: 2 * PIECE,
        large: 16 * PIECE,
        most: 8 * PIECE,
        later: 4 * PIECE,
    };
    const WAIT: Duration = Duration::from_millis(200);

    fn room() -> Room {
        Room::new(SMALL, WAIT)
    }

    fn free(room: &Room) -> (usize, usize) {
        let Parts { small, large, .. } = &*room.0;
        (small.available_permits(), large.available_permits())
    }

    /// What a statement does with rows that cost so many pieces. False is a write that was refused.
    async fn rows(costs: &[usize]) -> bool {
        let sql = format!("{costs:?}");
        let mut counted = Counted::new(&sql, &[], Weight::ANSWER);
        for cost in costs {
            counted.owed += cost * PIECE;
            if !counted.settle(SHARE.get()).await {
                return false;
            }
        }
        match counted.end().await {
            Rows::All(_) => true,
            Rows::Short => match give_up().await {},
            Rows::Refused => false,
        }
    }

    #[tokio::test]
    async fn a_statement_sent_again_counts_once() {
        let room = room();
        let again = async {
            let mut all = true;
            for _ in 0..5 {
                all &= rows(&[6]).await;
            }
            all && rows(&[7]).await
        };
        let (all, held) = room.write(again).await;
        assert!(all);
        assert_eq!(held.0.used.load(Ordering::Relaxed), 13 * PIECE);
        drop(held);
        assert_eq!(free(&room), (8, 16));
    }

    #[tokio::test]
    async fn a_small_read_runs_once_and_keeps_what_its_answer_needs() {
        let room = room();
        let (answer, held) = room.read(|| rows(&[1, 1]), || true).await.unwrap();
        assert!(answer);
        assert_eq!(free(&room), (6, 16));
        let kept = held.keep(PIECE);
        assert_eq!(free(&room), (7, 16));
        drop(kept);
        assert_eq!(free(&room), (8, 16));
    }

    #[tokio::test]
    async fn a_larger_read_is_run_again_with_room_for_all_of_it() {
        let room = room();
        let mut runs = 0;
        let begin = || {
            runs += 1;
            rows(&[1, 1, 1, 1])
        };
        let (_, held) = room.read(begin, || true).await.unwrap();
        assert_eq!(runs, 2);
        // Four, and a quarter more for what may follow.
        assert_eq!(free(&room), (8, 11));
        drop(held);
        assert_eq!(free(&room), (8, 16));
    }

    #[tokio::test]
    async fn a_read_with_more_statements_than_expected_asks_for_more() {
        let room = room();
        let mut runs = 0;
        let begin = || {
            runs += 1;
            let others_hold_it = runs == 2;
            async move {
                // As much as another request would have taken meanwhile.
                let all = Arc::clone(&SHARE.get().parts.large);
                let _other = others_hold_it.then(|| all.try_acquire_many_owned(12).unwrap());
                rows(&[3]).await && rows(&[4]).await
            }
        };
        let (_, held) = room.read(begin, || true).await.unwrap();
        assert_eq!(runs, 3);
        assert_eq!(free(&room), (8, 8));
        drop(held);
    }

    #[tokio::test]
    async fn a_read_over_the_most_or_not_to_be_repeated_is_given_up_at_once() {
        let room = room();
        let from = Instant::now();
        assert!(room.read(|| rows(&[9]), || true).await.is_none());
        assert!(room.read(|| rows(&[4, 9]), || true).await.is_none());
        assert!(room.read(|| rows(&[3]), || false).await.is_none());
        assert!(from.elapsed() < WAIT);
        assert_eq!(free(&room), (8, 16));
    }

    #[tokio::test]
    async fn a_small_read_passes_large_ones_and_a_large_one_waits_so_long() {
        let room = room();
        let mut large = Vec::new();
        for _ in 0..2 {
            large.push(room.read(|| rows(&[7]), || true).await.unwrap());
        }
        assert_eq!(free(&room), (8, 0));
        assert!(room.read(|| rows(&[2]), || true).await.is_some());
        let from = Instant::now();
        assert!(room.read(|| rows(&[7]), || true).await.is_none());
        assert!(from.elapsed() >= WAIT);

        let waiting = tokio::spawn({
            let room = room.clone();
            async move { room.read(|| rows(&[7]), || true).await.is_some() }
        });
        tokio::task::yield_now().await;
        large.pop();
        assert!(waiting.await.unwrap());
        drop(large);
        assert_eq!(free(&room), (8, 16));
    }

    #[tokio::test]
    async fn many_reads_at_once_are_all_answered() {
        let room = Room::new(SMALL, Duration::from_secs(20));
        let reads: Vec<_> = (0..64)
            .map(|number| {
                let room = room.clone();
                tokio::spawn(async move {
                    let begin = || async move {
                        let all = rows(&[1 + number % 7]).await;
                        tokio::task::yield_now().await;
                        all
                    };
                    room.read(begin, || true).await.is_some()
                })
            })
            .collect();
        for read in reads {
            assert!(read.await.unwrap());
        }
        assert_eq!(free(&room), (8, 16));
    }

    #[tokio::test]
    async fn a_reader_who_leaves_gives_everything_back() {
        let room = room();
        for costs in [[1, 0], [5, 1]] {
            let begin = || async move {
                rows(&costs).await;
                pending::<()>().await
            };
            let left = timeout(WAIT / 4, room.read(begin, || true)).await;
            assert!(left.is_err());
            assert_eq!(free(&room), (8, 16));
        }
    }

    #[tokio::test]
    async fn a_write_is_never_run_again_and_may_hold_more_than_a_read() {
        let room = room();
        let (stored, held) = room.write(rows(&[1, 3, 5, 6])).await;
        assert!(stored);
        // One of the small part, eight in one piece, and what was still free for the rest.
        assert_eq!(free(&room), (7, 2));
        drop(held);
        assert!(!room.write(rows(&[17])).await.0);
        assert!(!room.write(rows(&[9, 8])).await.0);
        assert_eq!(free(&room), (8, 16));
    }

    #[tokio::test]
    async fn a_write_waits_for_room_and_is_refused_after_a_while() {
        let room = room();
        let (_, first) = room.write(rows(&[3])).await;
        let (_, second) = room.write(rows(&[3])).await;
        assert!(room.write(rows(&[2])).await.0);
        let from = Instant::now();
        assert!(!room.write(rows(&[3])).await.0);
        assert!(from.elapsed() >= WAIT);
        let went_on = AtomicBool::new(false);
        let waiting = room.write(async {
            let all = rows(&[3]).await;
            went_on.store(true, Ordering::Relaxed);
            all
        });
        let leaving = async {
            tokio::task::yield_now().await;
            assert!(!went_on.load(Ordering::Relaxed));
            drop(first);
        };
        let ((stored, _), ()) = tokio::join!(waiting, leaving);
        assert!(stored);
        drop(second);
        assert_eq!(free(&room), (8, 16));
    }

    #[tokio::test]
    async fn only_a_write_that_sent_nothing_and_says_so_may_be_asked_again() {
        let room = room();
        for (says_so, sends_it, may) in [
            (true, false, true),
            (false, false, false),
            (true, true, false),
        ] {
            let work = async {
                if says_so {
                    changes_only_databases();
                }
                if sends_it {
                    sends();
                }
                rows(&[17]).await
            };
            let (stored, held) = room.write(work).await;
            assert!(!stored && held.had_no_room() && !held.had_no_connection());
            assert_eq!(held.left_nothing(), may);
        }
        let (_, held) = room.write(rows(&[3])).await;
        assert!(!held.had_no_room());
        let begin = || async { finds_no_connection() };
        let (_, held) = room.read(begin, || true).await.unwrap();
        assert!(held.left_nothing() && held.had_no_connection());
    }

    #[tokio::test]
    async fn what_a_request_makes_by_itself_counts_as_its_rows_do() {
        let room = room();
        makes(usize::MAX).await.unwrap();
        let (made, held) = room.read(|| makes(7 * PIECE), || true).await.unwrap();
        assert_eq!((made, free(&room)), (Ok(()), (8, 8)));
        drop(held);
        assert!(room.read(|| makes(9 * PIECE), || true).await.is_none());
        let (made, held) = room.write(makes(17 * PIECE)).await;
        assert_eq!(made, Err(DbError::Lost));
        assert!(held.had_no_room());
    }

    #[tokio::test]
    async fn a_body_has_its_room_before_it_is_read() {
        let room = room();
        // Outside a room nothing is counted.
        assert!(takes_in(usize::MAX).await);
        for (bytes, is_there, left) in [
            (0, true, (8, 16)),
            (PIECE / 20, true, (7, 16)),
            (PIECE, true, (8, 8)),
            // Three times this is all there is.
            (16 * PIECE / 3, true, (8, 0)),
            (16 * PIECE / 3 + 1, false, (8, 16)),
            (usize::MAX, false, (8, 16)),
        ] {
            let (taken, held) = room.write(takes_in(bytes)).await;
            assert_eq!((taken, free(&room)), (is_there, left), "{bytes}");
            drop(held);
        }
    }

    #[tokio::test]
    async fn a_later_part_waits_for_its_own_room_only_and_keeps_what_it_made() {
        let room = room();
        let later = || room.0.later.available_permits();
        let (_, large) = room.write(rows(&[9])).await;
        assert!(room.part(5 * PIECE, || async {}).await.is_none());
        let (made, part) = room.part(3 * PIECE, || async { 7 }).await.unwrap();
        assert_eq!((made, later()), (7, 1));

        let from = Instant::now();
        let has_begun = AtomicBool::new(false);
        let begin = || async { has_begun.store(true, Ordering::Relaxed) };
        assert!(room.part(2 * PIECE, begin).await.is_none());
        assert!(from.elapsed() >= WAIT && !has_begun.load(Ordering::Relaxed));

        let kept = part.keep(PIECE + 1);
        assert_eq!(later(), 2);
        let (_, other) = room.part(2 * PIECE, begin).await.unwrap();
        let more = other.keep(9 * PIECE);
        assert_eq!(later(), 0);
        drop((kept, more, large));
        assert_eq!((later(), free(&room)), (4, (8, 16)));
    }

    #[test]
    fn the_parts_leave_half_of_the_container_to_the_rest() {
        let Sizes {
            small,
            small_each,
            large,
            most,
            later,
        } = SIZES;
        assert_eq!(small + large + later, 64 * MIB);
        assert!(small_each < most && most <= large && 8 * small_each <= small);
    }
}
