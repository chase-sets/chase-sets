//! How much memory the answers a host is making may hold at once.
//!
//! A request counts from its first row to the last byte its caller takes. It pays for what will be
//! made of a row, not for the row alone: the rows, the values made of them and the answer's text are
//! there at the same time. What a request holds first has room of its own, so a small answer does not
//! wait behind large ones.
//!
//! No read waits while it holds rows. One that finds no room gives up what it has, waits with empty
//! hands for room of the size it now knows it needs, and is run again. A write cannot be run again, so
//! it waits with what it has. It grows as it needs to while room for the largest request stays free,
//! and beyond that waits for all it may ever need in one piece, so writes never wait for each other's
//! room without end. What holds locks should hold little: rows that are read once and dropped count
//! only until then.
//!
//! What a request made of its rows cannot be seen here, so they count until it is answered. Only a
//! statement that is sent again counts once: a command that lost a race reads its stream anew.
//!
//! What another context is asked for meanwhile is read for that one's answer. Once that is there, only
//! the answer counts.
//!
//! What is made after an answer has begun to go out, such as the next chunk of a file, has a part of
//! its own. Nobody else can answer that, so it must not wait behind requests that somebody else can.
//!
//! The files a caller sends have one too, and nobody waits for it: a request that finds none there is
//! left to the other API with its body unread.

use crate::pool::{DbError, Param};
use serde_json::{Map, Value};
use std::{
    collections::HashMap,
    convert::Infallible,
    fmt::{self, Write},
    future::{Future, pending, poll_fn},
    hash::{DefaultHasher, Hash, Hasher},
    panic::resume_unwind,
    pin::{Pin, pin},
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    task::Poll,
    time::Duration,
};
use tokio::{
    sync::{self, Notify, OwnedSemaphorePermit, Semaphore},
    task::JoinSet,
    time::{Instant, sleep, timeout, timeout_at},
};
use tokio_postgres::{
    Row,
    types::{FromSql, Kind, Type},
};
use tracing::{Instrument, Span};

const MIB: usize = 1024 * 1024;
/// Memory is taken in pieces of this size.
const PIECE: usize = 64 * 1024;
/// How often the first of those who wait for room with nothing in hand looks for it.
const LOOKS: Duration = Duration::from_millis(5);

/// The sizes of the parts, in bytes.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Sizes {
    /// For requests that hold little.
    pub small: usize,
    /// How much one of those may hold.
    pub small_each: usize,
    /// How much of a request may use all of that part. More of it leaves `kept` to others.
    pub first: usize,
    pub kept: usize,
    /// For all others.
    pub large: usize,
    /// How much a read may hold.
    pub most: usize,
    /// For what is made after an answer has begun to go out.
    pub later: usize,
    /// For files that callers send. It comes on top of all others.
    pub files: usize,
}

/// Half of what the container has, and what files take. The rest is for the process, the relay and what
/// is not counted.
pub const SIZES: Sizes = Sizes {
    small: 16 * MIB,
    small_each: 2 * MIB,
    first: MIB / 4,
    kept: 4 * MIB,
    large: 32 * MIB,
    most: 24 * MIB,
    later: 16 * MIB,
    files: 64 * MIB,
};

impl Sizes {
    /// The same parts of more memory: each grows with it, but not how much a small request may hold and
    /// what is left to others, nor the room of files. None is less than [`SIZES`] share, which the
    /// fixed ones need, or more than can be counted.
    pub fn of(answers: usize) -> Option<Self> {
        let usual = SIZES.small + SIZES.large + SIZES.later;
        let most = PIECE * (u32::MAX as usize).min(Semaphore::MAX_PERMITS);
        if !(usual..=most).contains(&answers) {
            return None;
        }
        let large = answers / 2;
        Some(Self {
            small: answers / 4,
            large,
            most: large / 4 * 3,
            later: answers / 4,
            ..SIZES
        })
    }
}

impl Default for Sizes {
    fn default() -> Self {
        SIZES
    }
}

/// A limit of a route's own on what it takes, or keeps, of something. It grows with what answers may hold.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Most {
    /// With [`SIZES`].
    pub usual: usize,
    /// However much memory there is.
    pub ever: usize,
}

impl Most {
    /// A limit that stays what it is.
    pub const fn fixed(most: usize) -> Self {
        Self {
            usual: most,
            ever: most,
        }
    }

    pub fn of(self, sizes: Sizes) -> usize {
        let grown = self.usual as u128 * sizes.large as u128 / SIZES.large as u128;
        usize::try_from(grown).map_or(self.ever, |grown| grown.min(self.ever))
    }

    /// For the request being answered. Outside a [`Room`] it is the usual.
    pub fn here(self) -> usize {
        let sizes = SHARE.try_with(|share| share.parts.sizes);
        self.of(sizes.unwrap_or_default())
    }
}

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
    /// The rows of whole histories, of which an answer holds what they came to.
    pub(crate) const HISTORY: Self = Self {
        nested: 10,
        ..Self::ANSWER
    };
    /// Rows that are read once into something smaller, which is not counted, and dropped: they are there as they came, copied
    /// out of the row and once more as what is read from that.
    pub(crate) const PASSING: Self = Self {
        column: 120,
        plain: 4,
        nested: 4,
    };
    /// The few numbers an append is told. It holds locks that others wait for, so it waits for no room.
    pub(crate) const NOTHING: Self = Self {
        column: 0,
        plain: 0,
        nested: 0,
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

/// What a body is counted for before it is there.
fn expected_of(bytes: usize, sizes: Sizes) -> usize {
    let least = bytes.saturating_mul(COPIES);
    bytes.saturating_mul(BODY).min(sizes.most).max(least)
}

/// What a JSON body costs by what is in it. An object, a list and each member have a price whatever
/// they hold, so many small ones cost far more than their text. None is a body that is no JSON.
fn cost_of(body: &[u8]) -> Option<usize> {
    let text = body.strip_prefix("\u{feff}".as_bytes()).unwrap_or(body);
    let first = text.iter().find(|byte| !byte.is_ascii_whitespace());
    if !matches!(first, Some(b'{' | b'[')) {
        return None;
    }
    let mut cost = body.len().saturating_mul(COPIES);
    let (mut is_text, mut is_escaped) = (false, false);
    for byte in text {
        let price = match byte {
            _ if is_escaped => {
                is_escaped = false;
                0
            }
            b'\\' if is_text => {
                is_escaped = true;
                0
            }
            b'"' => {
                is_text = !is_text;
                16
            }
            _ if is_text => 0,
            // Room for three members, and where to find them.
            b'{' => 400,
            // Room for four.
            b'[' => 300,
            // One more, with the room that is made for those that may follow.
            b',' => 240,
            _ => 0,
        };
        cost += price;
    }
    Some(cost)
}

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
    /// Held by the first of those who wait for room in the large part and have none.
    line: sync::Mutex<()>,
    later: Arc<Semaphore>,
    files: Arc<Semaphore>,
}

impl Room {
    pub fn new(sizes: Sizes, wait: Duration) -> Self {
        Self(Arc::new(Parts {
            sizes,
            wait,
            small: Arc::new(Semaphore::new(pieces(sizes.small))),
            large: Arc::new(Semaphore::new(pieces(sizes.large))),
            line: sync::Mutex::default(),
            later: Arc::new(Semaphore::new(pieces(sizes.later))),
            files: Arc::new(Semaphore::new(pieces(sizes.files))),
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
            let taken = self.0.enters(pieces(expected));
            let taken = timeout_at(until, taken).await.ok()?;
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
            taken: Mutex::new(Taken {
                large,
                ..Taken::default()
            }),
            read: Mutex::default(),
            waiting: sync::Mutex::default(),
            short: Notify::new(),
            course: Course::default(),
        })
    }
}

impl Parts {
    /// Takes so many pieces of the large part for a request that has none of it, in the order they ask. It takes
    /// nothing until all are free at once: a semaphore gives who waits what there is, and a request that
    /// has room and needs more would find that gone to others who can't begin before it ends.
    async fn enters(&self, pieces: usize) -> OwnedSemaphorePermit {
        let _first = self.line.lock().await;
        loop {
            if let Ok(taken) = self.large.clone().try_acquire_many_owned(count(pieces)) {
                return taken;
            }
            sleep(LOOKS).await;
        }
    }
}

#[derive(Debug, Default)]
struct Taken {
    small: Option<OwnedSemaphorePermit>,
    large: Option<OwnedSemaphorePermit>,
    /// Of the files it came with, beside what is counted.
    files: Option<OwnedSemaphorePermit>,
}

impl Taken {
    fn pieces(&self) -> usize {
        let of = |permit: &Option<OwnedSemaphorePermit>| {
            permit.as_ref().map_or(0, OwnedSemaphorePermit::num_permits)
        };
        of(&self.small) + of(&self.large)
    }

    fn large(&self) -> usize {
        let large = self.large.as_ref();
        large.map_or(0, OwnedSemaphorePermit::num_permits)
    }

    /// Whether a write has all it can wait for.
    fn is_whole(&self, sizes: Sizes) -> bool {
        self.large() >= pieces(sizes.most)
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
    /// What each larger statement cost whose rows are kept.
    read: Mutex<HashMap<u64, usize>>,
    /// Held by whichever part of a write waits for room. Another part may need no more once it has it.
    waiting: sync::Mutex<()>,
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

/// Something is about to be sent that may be stored, whatever its sender hears of it. The databases say so
/// themselves; whoever asks somebody else for something says it here.
pub fn sends() {
    note(|course| &course.is_sent);
}

pub(crate) fn finds_no_connection() {
    note(|course| &course.has_no_connection);
    let _ = LOOKED_IN_VAIN.try_with(|is_so| is_so.store(true, Ordering::Relaxed));
}

/// What `work` answers, and whether it waited in vain for a connection. For what a host looks up before a
/// request has its room.
pub async fn looks<F: Future>(work: F) -> (F::Output, bool) {
    let work = async {
        let answer = work.await;
        (
            answer,
            LOOKED_IN_VAIN.with(|is_so| is_so.load(Ordering::Relaxed)),
        )
    };
    LOOKED_IN_VAIN.scope(AtomicBool::new(false), work).await
}

/// Whether the request being answered found no connection, or no room for what it read. Its host then
/// answers for it, or has it answered elsewhere, whatever its handler would make of that.
pub fn ran_short() -> bool {
    let is = |of: &AtomicBool| of.load(Ordering::Relaxed);
    let ran = SHARE
        .try_with(|share| is(&share.course.has_no_room) || is(&share.course.has_no_connection));
    ran.unwrap_or(false)
}

/// Whether another host may still be asked instead, because nothing the request asked for can have happened.
pub fn left_nothing() -> bool {
    SHARE
        .try_with(|share| share.left_nothing())
        .unwrap_or(false)
}

/// Says that the write being answered changes nothing but its own databases, and that no task of its
/// own does that, unless it said [`changes_elsewhere`] before. As long as it has sent nothing there,
/// another host may then answer it instead.
pub fn changes_only_databases() {
    note(|course| &course.is_only_there);
}

/// Says that what comes next may change something that is not seen here: at a provider, or by a task
/// that the write leaves to itself. From then on no other host answers it.
pub fn changes_elsewhere() {
    sends();
}

tokio::task_local! {
    static SHARE: Arc<Share>;
    static ASIDE: Arc<Aside>;
    static LOOKED_IN_VAIN: AtomicBool;
}

/// What a request holds for something it was asked for on the way to its own answer.
#[derive(Debug, Default)]
struct Aside {
    used: AtomicUsize,
    /// As [`Share::read`]. What is read again here may still be there from before.
    read: Mutex<HashMap<u64, usize>>,
}

fn counts(used: &AtomicUsize, more: usize, less: usize) -> usize {
    used.fetch_add(more, Ordering::Relaxed);
    let before = used.fetch_sub(less, Ordering::Relaxed);
    before - less
}

/// Runs `work`, whose rows are gone once it has answered: from then on the request counts for what the
/// answer costs by `keeps`, and never for more than was read for it.
pub fn aside<F: Future>(
    work: F,
    keeps: impl FnOnce(&F::Output) -> usize,
) -> impl Future<Output = F::Output> {
    // Whoever waits for it has only its address on the stack.
    let work = Box::pin(work);
    async move {
        let Ok(share) = SHARE.try_with(Arc::clone) else {
            return work.await;
        };
        let aside = Arc::new(Aside::default());
        let answer = ASIDE.scope(aside.clone(), work).await;
        let used = aside.used.load(Ordering::Relaxed);
        let kept = keeps(&answer).min(used);
        counts(&share.used, 0, used - kept);
        // This one may have been asked for by another.
        let _ = ASIDE.try_with(|outer| counts(&outer.used, kept, 0));
        answer
    }
}

/// Runs `work` as a task of its own, so it has a whole stack and not what its caller left of one. What it reads
/// counts for the request as before, and it ends with whoever waits for it.
pub async fn apart<T: Send + 'static>(work: Pin<Box<dyn Future<Output = T> + Send>>) -> T {
    let work = match ASIDE.try_with(Arc::clone) {
        Ok(aside) => Box::pin(ASIDE.scope(aside, work)),
        Err(_) => work,
    };
    let work = match SHARE.try_with(Arc::clone) {
        Ok(share) => Box::pin(SHARE.scope(share, work)),
        Err(_) => work,
    };
    let mut task = JoinSet::new();
    task.spawn(work.instrument(Span::current()));
    match task.join_next().await {
        Some(Ok(answer)) => answer,
        Some(Err(ended)) if ended.is_panic() => resume_unwind(ended.into_panic()),
        // Its runtime is ending, and whoever waits ends with it.
        _ => pending().await,
    }
}

/// What a value costs, as [`cost_of`] says for its text, without the text.
pub fn cost_of_value(value: &Value) -> usize {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => 0,
        Value::String(text) => 16 + text.len(),
        Value::Array(list) => {
            300 + list
                .iter()
                .map(|one| 240 + cost_of_value(one))
                .sum::<usize>()
        }
        Value::Object(fields) => cost_of_fields(fields),
    }
}

pub fn cost_of_fields(fields: &Map<String, Value>) -> usize {
    let each = |(name, one): (&String, &Value)| 256 + name.len() + cost_of_value(one);
    400 + fields.iter().map(each).sum::<usize>()
}

impl Share {
    /// Counts for so much more and so much less, and says what for in all.
    fn counts(&self, more: usize, less: usize) -> usize {
        let _ = ASIDE.try_with(|aside| counts(&aside.used, more, less));
        counts(&self.used, more, less)
    }

    /// What the larger statements cost that were read for the same answer.
    fn read<T>(&self, of: impl FnOnce(&mut HashMap<u64, usize>) -> T) -> T {
        let look = |read: &Mutex<HashMap<u64, usize>>| {
            of(&mut read.lock().unwrap_or_else(PoisonError::into_inner))
        };
        match ASIDE.try_with(Arc::clone) {
            Ok(aside) => look(&aside.read),
            Err(_) => look(&self.read),
        }
    }

    fn left_nothing(&self) -> bool {
        let Course {
            is_only_there,
            is_sent,
            ..
        } = &self.course;
        self.is_read || is_only_there.load(Ordering::Relaxed) && !is_sent.load(Ordering::Relaxed)
    }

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
        self.has(self.counts(bytes, 0))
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
        let Parts { small, large, .. } = &*self.parts;
        let take = |part: &Arc<Semaphore>| part.clone().try_acquire_many_owned(count(more)).ok();
        if taken.large.is_none() {
            let is_kept =
                used > sizes.first && small.available_permits() < more + pieces(sizes.kept);
            if used <= sizes.small_each
                && !is_kept
                && let Some(more) = take(small)
            {
                add(&mut taken.small, more);
                return true;
            }
            if self.is_read {
                return false;
            }
        }
        if used
            > if self.is_read {
                sizes.most
            } else {
                sizes.large
            }
        {
            return false;
        }
        let Some(more) = take(large) else {
            return false;
        };
        // What grows leaves room for the largest, for which it can then wait itself.
        let is_growing = !self.is_read && !taken.is_whole(sizes);
        if is_growing && large.available_permits() < pieces(sizes.most) {
            return false;
        }
        add(&mut taken.large, more);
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

    /// A write that holds little waits for its share of the small part, or like all others until it has
    /// as much of the large one as a read may hold. What it needs beyond that it waits for as well, each
    /// time anew. Only then may what is left be held by another that waits for it: the one that began to wait
    /// first ends with its time, and the other goes on.
    async fn waits(&self, bytes: usize) -> bool {
        if self.takes(bytes) {
            return true;
        }
        let Parts { sizes, wait, .. } = *self.parts;
        let until = Instant::now() + wait;
        let Ok(_waiting) = timeout_at(until, self.waiting.lock()).await else {
            return false;
        };
        // The one before waited in vain, so the request is over.
        if self.course.has_no_room.load(Ordering::Relaxed) {
            return false;
        }
        let used = self.used.load(Ordering::Relaxed);
        if self.has(used) {
            return true;
        }
        let (all, of_large, is_whole) = {
            let taken = self.taken();
            (taken.pieces(), taken.large(), taken.is_whole(sizes))
        };
        if used > sizes.large {
            return false;
        }
        let Parts { small, large, .. } = &*self.parts;
        let more = pieces(used).saturating_sub(all);
        let mut little = pin!(small.clone().acquire_many_owned(count(more)));
        let mut much = pin!(async {
            if of_large == 0 {
                return Ok(self.parts.enters(pieces(sizes.most.max(used))).await);
            }
            let most = if is_whole { 0 } else { pieces(sizes.most) };
            let much = more.max(most.saturating_sub(of_large));
            large.clone().acquire_many_owned(count(much)).await
        });
        let taking = poll_fn(|cx| {
            if of_large == 0
                && used <= sizes.small_each
                && let Poll::Ready(taken) = little.as_mut().poll(cx)
            {
                return Poll::Ready((true, taken));
            }
            much.as_mut().poll(cx).map(|taken| (false, taken))
        });
        let Ok((is_little, Ok(taken))) = timeout_at(until, taking).await else {
            return false;
        };
        let mut all = self.taken();
        let Taken { small, large, .. } = &mut *all;
        add(if is_little { small } else { large }, taken);
        true
    }

    /// Ends a read here. What runs it drops it, and all it holds.
    async fn give_up(&self) -> Infallible {
        self.course.has_no_room.store(true, Ordering::Relaxed);
        self.short.notify_one();
        pending().await
    }
}

/// The rows of one statement, or why they were not kept.
pub(crate) enum Rows {
    /// And what they are counted for.
    All(Vec<Row>, usize),
    /// A read found no room. The statement was read to its end and nothing of it is left.
    Short,
    /// A write found no room. The rest of the statement was not read.
    Refused,
}

/// The same for the same statement with the same parameters.
fn key(sql: &str, params: &[Param<'_>]) -> u64 {
    /// Takes a text as it is written, without a copy of it.
    struct Into(DefaultHasher);
    impl Write for Into {
        fn write_str(&mut self, text: &str) -> fmt::Result {
            self.0.write(text.as_bytes());
            Ok(())
        }
    }
    let mut hasher = Into(DefaultHasher::new());
    sql.hash(&mut hasher.0);
    for (value, _) in params {
        let _ = write!(hasher, "{value:?}\0");
    }
    hasher.0.finish()
}

/// Rows that were counted for `bytes` are gone. The request keeps their room for what it reads next.
pub(crate) fn gives_back(bytes: usize) {
    let _ = SHARE.try_with(|share| share.counts(0, bytes));
}

/// What the request being answered counts for, in MiB.
pub(crate) fn counted() -> usize {
    let used = SHARE.try_with(|share| share.used.load(Ordering::Relaxed));
    used.unwrap_or(0).div_ceil(MIB)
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
            let before =
                share.read(|read| (!read.is_empty()).then(|| read.remove(&key(sql, params))));
            if let Some(cost) = before.flatten() {
                share.counts(0, cost);
            }
        }
        counted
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
            share.counts(owed, 0);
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
        // They count from here on for whoever has them, or for how much there was.
        let cost = std::mem::take(&mut self.cost);
        if self.is_short {
            return Rows::Short;
        }
        let is_kept = cost >= PIECE && self.weight != Weight::PASSING;
        if let Some(share) = self.share.as_ref().filter(|_| is_kept) {
            share.read(|read| read.insert(key(self.sql, self.params), cost));
        }
        Rows::All(std::mem::take(&mut self.rows), cost)
    }
}

/// A statement that is dropped before its end, as when another part of the request fails, leaves no rows.
/// What a request without room had counted stays, to tell how much it needs.
impl Drop for Counted<'_> {
    fn drop(&mut self) {
        let goes_on = |share: &&Arc<Share>| !share.course.has_no_room.load(Ordering::Relaxed);
        if let Some(share) = self.share.as_ref().filter(goes_on) {
            share.counts(0, self.cost);
        }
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

/// Runs one of a request's many steps, whose answer holds little of what it read: the rows are gone
/// with it, and the request keeps their room for the next.
pub async fn step<F: Future>(work: F) -> F::Output {
    aside(work, |_| 0).await
}

/// Takes room for a request's body of `bytes`, before it is read. False is a body for which there was
/// no room in time, or never is. Outside a [`Room`] there always is.
pub async fn takes_in(bytes: usize) -> bool {
    let Ok(share) = SHARE.try_with(Arc::clone) else {
        return true;
    };
    let cost = expected_of(bytes, share.parts.sizes);
    cost <= share.parts.sizes.large && share.waits(cost).await
}

/// Takes room for a body of `bytes` that is files, before it is read, once for a request. It counts as
/// much as it is long, since a handler looks at it where it is. False is one for which there is no room
/// now. Outside a [`Room`] there always is.
pub fn takes_files(bytes: usize) -> bool {
    let Ok(share) = SHARE.try_with(Arc::clone) else {
        return true;
    };
    let room = share.parts.files.clone();
    let Ok(taken) = room.try_acquire_many_owned(count(pieces(bytes))) else {
        return false;
    };
    share.taken().files = Some(taken);
    true
}

/// Why a body that was read may not be made into anything.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Full {
    /// It would need more than one request may have.
    Never,
    /// There was no room for it in time.
    Now,
}

/// Takes what a body needs beyond what [`takes_in`] took for `bytes`, now that it can be looked at and
/// before it is parsed. Nothing is needed outside a [`Room`].
pub async fn holds(body: &[u8], bytes: usize) -> Result<(), Full> {
    let Ok(share) = SHARE.try_with(Arc::clone) else {
        return Ok(());
    };
    let Parts { sizes, .. } = *share.parts;
    let Some(cost) = cost_of(body) else {
        return Ok(());
    };
    if cost > sizes.large {
        return Err(Full::Never);
    }
    let more = cost.saturating_sub(expected_of(bytes, sizes));
    (more == 0 || share.waits(more).await)
        .then_some(())
        .ok_or(Full::Now)
}

/// What a request that was answered still holds.
#[derive(Debug)]
pub struct Held(Arc<Share>);

impl Held {
    /// Whether the request may be asked again, because nothing it asked for can have happened.
    pub fn left_nothing(&self) -> bool {
        self.0.left_nothing()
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
        let Taken {
            small,
            large,
            files,
        } = std::mem::take(&mut *self.0.taken());
        let all = [small, large, files].into_iter().flatten();
        Kept::of(all.collect(), bytes)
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
        first: 2 * PIECE,
        kept: 0,
        large: 16 * PIECE,
        most: 8 * PIECE,
        later: 4 * PIECE,
        files: 4 * PIECE,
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
            if let Ok(share) = SHARE.try_with(Arc::clone)
                && !counted.settle(share).await
            {
                return false;
            }
        }
        match counted.end().await {
            Rows::All(..) => true,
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
    async fn a_statement_that_is_left_halfway_counts_for_nothing() {
        let room = room();
        let halfway = || async {
            let mut counted = Counted::new("SELECT", &[], Weight::ANSWER);
            counted.owed = 6 * PIECE;
            counted.settle(SHARE.get()).await;
            pending::<()>().await
        };
        let work = || async {
            // Another part of the request fails meanwhile, and is told without this one.
            for _ in 0..3 {
                assert!(timeout(WAIT / 8, halfway()).await.is_err());
            }
            // So does a part whose rows would have gone with its answer.
            assert!(timeout(WAIT / 8, step(halfway())).await.is_err());
            // Or the answer is there without it.
            let first = async {
                tokio::select! {
                    () = halfway() => false,
                    () = tokio::task::yield_now() => true,
                }
            };
            assert!(step(first).await);
            rows(&[6]).await
        };
        let (answer, held) = room.read(work, || true).await.unwrap();
        assert!(answer);
        assert_eq!(held.0.used.load(Ordering::Relaxed), 6 * PIECE);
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
        // One of the small part, and of the large one what it needed by and by.
        assert_eq!(free(&room), (7, 2));
        drop(held);
        assert!(!room.write(rows(&[17])).await.0);
        assert!(!room.write(rows(&[9, 8])).await.0);
        assert_eq!(free(&room), (8, 16));
    }

    #[tokio::test]
    async fn a_write_waits_for_room_and_is_refused_after_a_while() {
        let room = room();
        let (_, first) = room.write(rows(&[9])).await;
        let (_, second) = room.write(rows(&[2])).await;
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
    async fn writes_that_grow_leave_room_for_the_largest() {
        let room = room();
        let mut grown = Vec::new();
        for _ in 0..2 {
            let from = Instant::now();
            let (stored, held) = room.write(rows(&[2, 2])).await;
            assert!(stored && from.elapsed() < WAIT);
            grown.push(held);
        }
        // Each has two of either part, and the most one may wait for is still free.
        assert_eq!(free(&room), (4, 12));
        let (stored, whole) = room.write(rows(&[2, 7, 1])).await;
        assert!(stored);
        assert_eq!(free(&room), (2, 3));
        // The next has to wait, and has all it can wait for once it goes on.
        let waiting = tokio::spawn({
            let room = room.clone();
            async move { room.write(rows(&[2, 3])).await }
        });
        tokio::task::yield_now().await;
        drop(whole);
        let (stored, held) = waiting.await.unwrap();
        assert!(stored && held.0.taken().is_whole(SMALL));
        drop((held, grown));
        assert_eq!(free(&room), (8, 16));
    }

    #[tokio::test]
    async fn who_waits_with_nothing_takes_nothing_from_those_who_need_more() {
        let room = Room::new(SMALL, Duration::from_secs(2));
        let (_, other) = room.read(|| rows(&[3]), || true).await.unwrap();
        // It has all that one waits for, and needs more later.
        let first = async {
            let all = rows(&[8]).await;
            sleep(LOOKS * 4).await;
            all && rows(&[4]).await
        };
        let (next, last) = (async { rows(&[8]).await }, || rows(&[7]));
        let from = Instant::now();
        let (first, next, last) = tokio::join!(
            async { room.write(first).await.0 },
            async { room.write(next).await.0 },
            async { room.read(last, || true).await.is_some() },
        );
        assert!(first && next && last && from.elapsed() < Duration::from_secs(1));
        drop(other);
        assert_eq!(free(&room), (8, 16));
    }

    #[tokio::test]
    async fn a_write_that_has_the_most_waits_for_more() {
        let room = room();
        let (_, other) = room.read(|| rows(&[7]), || true).await.unwrap();
        assert_eq!(free(&room), (8, 8));
        let work = async {
            assert!(rows(&[8]).await);
            let leaving = async {
                tokio::task::yield_now().await;
                drop(other);
            };
            tokio::join!(rows(&[3]), leaving).0
        };
        let (stored, held) = room.write(work).await;
        assert!(stored);
        assert_eq!(free(&room), (8, 5));
        drop(held);
        assert_eq!(free(&room), (8, 16));
    }

    #[tokio::test]
    async fn parts_of_one_write_that_wait_at_once_share_what_it_gets() {
        let room = room();
        let (_, first) = room.write(rows(&[9])).await;
        let (_, other) = room.read(|| rows(&[3]), || true).await.unwrap();
        assert_eq!(free(&room), (8, 3));
        let both = async {
            let (one, two) = (rows(&[3]), rows(&[4]));
            let leaving = async {
                tokio::task::yield_now().await;
                drop(first);
            };
            let from = Instant::now();
            let (one, two, ()) = tokio::join!(one, two, leaving);
            one && two && from.elapsed() < WAIT
        };
        let (stored, held) = room.write(both).await;
        assert!(stored);
        assert_eq!(free(&room), (8, 4));
        drop((held, other));
        assert_eq!(free(&room), (8, 16));
    }

    #[tokio::test]
    async fn parts_that_wait_behind_one_that_found_no_room_end_with_it() {
        let wait = Duration::from_secs(1);
        let room = Room::new(SMALL, wait);
        let (_, first) = room.write(rows(&[9])).await;
        let from = Instant::now();
        let later = async {
            tokio::time::sleep(wait / 2).await;
            rows(&[4]).await
        };
        let all = async { tokio::join!(rows(&[3]), rows(&[5]), later) };
        let (stored, held) = room.write(all).await;
        assert_eq!(stored, (false, false, false));
        assert!((wait..wait * 7 / 5).contains(&from.elapsed()));
        drop((first, held));
        assert_eq!(free(&room), (8, 16));
    }

    #[tokio::test]
    async fn a_part_that_is_dropped_while_it_waits_lets_the_next_one_wait() {
        let room = room();
        let (_, first) = room.write(rows(&[9])).await;
        let work = async {
            assert!(timeout(WAIT / 8, rows(&[3])).await.is_err());
            let leaving = async {
                tokio::task::yield_now().await;
                drop(first);
            };
            tokio::join!(rows(&[4]), leaving).0
        };
        let (stored, held) = room.write(work).await;
        assert!(stored);
        drop(held);
        assert_eq!(free(&room), (8, 16));
    }

    /// Reads rows that pass, each time so many bytes, and drops them.
    async fn passing(sql: &str, bytes: usize) -> bool {
        let mut counted = Counted::new(sql, &[], Weight::PASSING);
        counted.owed = bytes;
        let Rows::All(_, cost) = counted.end().await else {
            return false;
        };
        tokio::task::yield_now().await;
        gives_back(cost);
        true
    }

    #[tokio::test]
    async fn rows_that_are_dropped_make_room_for_the_next() {
        // The small ones hold no less in all than the large ones.
        for (bytes, times, left) in [(2 * PIECE, 40, (6, 16)), (PIECE / 8, 640, (7, 16))] {
            let room = room();
            let many = async {
                for n in 0..times {
                    if !passing(&format!("statement {n}"), bytes).await {
                        return false;
                    }
                }
                true
            };
            let (stored, held) = room.write(many).await;
            assert!(stored, "{bytes}");
            let used = held.0.used.load(Ordering::Relaxed);
            assert_eq!((used, free(&room)), (0, left), "{bytes}");
        }
    }

    #[tokio::test]
    async fn a_step_that_ended_makes_room_for_the_next() {
        let room = room();
        let steps = async {
            // Read again by a step, it is still held by what came before.
            let mut all = rows(&[1]).await;
            for n in 0..40 {
                let first = async { rows(&[1]).await && passing(&format!("{n}"), PIECE).await };
                all &= step(async { first.await && rows(&[2, 3]).await }).await;
            }
            all
        };
        let (all, held) = room.write(steps).await;
        assert!(all);
        assert_eq!(held.0.used.load(Ordering::Relaxed), PIECE);
        drop(held);
        assert_eq!(free(&room), (8, 16));
        assert_eq!(step(async { 1 }).await, 1, "outside a room");
    }

    #[tokio::test]
    async fn a_step_that_finds_no_room_ends_its_write() {
        let room = room();
        let steps = async { (step(rows(&[17])).await, step(rows(&[1])).await) };
        let (stored, held) = room.write(steps).await;
        assert_eq!(stored, (false, true));
        assert!(held.had_no_room());
    }

    #[tokio::test]
    async fn the_same_rows_read_twice_at_once_are_both_given_back() {
        let room = room();
        let both = async { tokio::join!(passing("same", PIECE), passing("same", PIECE)) };
        let (stored, held) = room.write(both).await;
        assert_eq!(stored, (true, true));
        assert_eq!(held.0.used.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn what_was_read_for_another_answer_goes_when_that_is_there() {
        let room = room();
        let used = || SHARE.with(|share| share.used.load(Ordering::Relaxed) / PIECE);
        let keeps = |pieces: usize| move |_: &bool| pieces * PIECE;
        let asking = async {
            assert!(rows(&[3]).await);
            // More than the request could hold of all of them together.
            for _ in 0..50 {
                assert!(aside(rows(&[3]), keeps(0)).await);
                assert_eq!(used(), 3, "its own rows are still there");
            }
            let one_that_asks = async {
                let all = rows(&[1]).await && aside(rows(&[4]), keeps(2)).await;
                assert_eq!(used(), 3 + 1 + 2);
                all
            };
            assert!(aside(one_that_asks, keeps(9)).await);
            assert_eq!(used(), 6, "no more than was read for it");
            assert!(rows(&[3]).await);
            assert_eq!(used(), 6, "the same statement as at first");
            true
        };
        let (all, held) = room.write(asking).await;
        assert!(all && !held.had_no_room());
        drop(held);
        assert_eq!(free(&room), (8, 16));
        assert!(aside(rows(&[99]), keeps(0)).await, "outside of a room");
    }

    #[tokio::test]
    async fn work_apart_counts_for_its_request_and_ends_with_it() {
        let room = room();
        let used = || SHARE.with(|share| share.used.load(Ordering::Relaxed) / PIECE);
        let asking = async {
            assert!(apart(Box::pin(rows(&[3]))).await);
            assert_eq!(used(), 3);
            assert!(aside(apart(Box::pin(rows(&[4]))), |_| PIECE).await);
            assert_eq!(used(), 3 + 1, "what was read aside is gone");
            true
        };
        let (all, held) = room.write(asking).await;
        assert!(all);
        drop(held);
        assert_eq!(free(&room), (8, 16));
        assert!(apart(Box::pin(rows(&[99]))).await, "outside of a room");

        let (ends, mut ended) = sync::oneshot::channel::<()>();
        let endless = Box::pin(async move {
            let _ends = ends;
            pending::<()>().await
        });
        let waited = timeout(Duration::from_millis(5), apart(endless)).await;
        assert!(waited.is_err());
        assert!(timeout(Duration::from_secs(5), &mut ended).await.is_ok());
    }

    #[tokio::test]
    async fn work_apart_has_a_stack_of_its_own() {
        // On one stack these would take 3 MiB, and a thread has 2.
        fn nested(left: usize) -> Pin<Box<dyn Future<Output = usize> + Send>> {
            if left == 0 {
                return Box::pin(async { 0 });
            }
            let mut next = Box::pin(apart(nested(left - 1)));
            Box::pin(poll_fn(move |context| {
                let held = std::hint::black_box([1_u8; 32 * 1024]);
                let told = next.as_mut().poll(context);
                told.map(|told| told + usize::from(held[told]))
            }))
        }
        assert_eq!(nested(100).await, 100);
    }

    #[test]
    fn a_value_costs_no_less_than_its_members() {
        let one = serde_json::json!({ "name": "0123456789", "more": [1, null, { "a": "b" }] });
        let text = one.to_string();
        let whole = cost_of(text.as_bytes()).unwrap() - COPIES * text.len();
        let cost = cost_of_value(&one);
        assert!((whole..2 * whole).contains(&cost), "{cost} for {whole}");
    }

    #[tokio::test]
    async fn only_a_write_that_sent_nothing_and_says_so_may_be_asked_again() {
        let room = room();
        let nothing: fn() = || ();
        for (says_so, does, may) in [
            (true, nothing, true),
            (false, nothing, false),
            (true, sends, false),
            (true, changes_elsewhere, false),
        ] {
            let work = async {
                if says_so {
                    changes_only_databases();
                }
                does();
                rows(&[17]).await
            };
            let (stored, held) = room.write(work).await;
            assert!(!stored && held.had_no_room() && !held.had_no_connection());
            assert_eq!(held.left_nothing(), may);
        }
        let (_, held) = room.write(rows(&[3])).await;
        assert!(!held.had_no_room());
        let begin = || async {
            assert!(!ran_short());
            finds_no_connection();
            assert!(ran_short());
        };
        let (_, held) = room.read(begin, || true).await.unwrap();
        assert!(held.left_nothing() && held.had_no_connection());

        let looked = looks(async { finds_no_connection() }).await;
        assert_eq!((looked, ran_short()), (((), true), false));
        assert_eq!(looks(async { 1 }).await, (1, false));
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

    /// What a list of so many of these members holds, by the sizes of `serde_json` on 64 bits.
    #[test]
    fn a_body_costs_what_its_members_need() {
        let list = |of: &str, times: usize| format!("[{}]", vec![of; times].join(","));
        let many = 10_000;
        for (of, least) in [("0", 72), (r#"{"":0}"#, 72 + 3 * 104), ("[0]", 5 * 72)] {
            let body = list(of, many);
            let cost = cost_of(body.as_bytes()).unwrap();
            assert!(cost >= least * many, "{of}");
            assert!(serde_json::from_str::<serde_json::Value>(&body).is_ok());
        }
        assert!(size_of::<serde_json::Value>() <= 72);
        // What is in a text is one.
        let text = format!(r#"{{"file":"{}\"{{"}}"#, "a,b,c\\n".repeat(many));
        assert_eq!(cost_of(text.as_bytes()), Some(3 * text.len() + 400 + 64));
        for none in ["", " ", "1,2,3", r#""{""#, "null"] {
            assert_eq!(cost_of(none.as_bytes()), None);
        }
        assert_eq!(cost_of("\u{feff} [1]".as_bytes()), Some(3 * 7 + 300));
    }

    #[tokio::test]
    async fn a_body_with_many_members_takes_more_before_it_is_parsed() {
        let room = room();
        assert_eq!(holds(b"[1]", 0).await, Ok(()));
        let list = |members: usize| format!("[{}0]", "0,".repeat(members));
        // About 246 for each member.
        for (members, told, left) in [
            (10, Ok(()), (7, 16)),
            (400, Ok(()), (6, 16)),
            (1_000, Ok(()), (7, 13)),
            (4_400, Err(Full::Never), (7, 16)),
        ] {
            let body = list(members);
            let work = async {
                assert!(takes_in(100).await);
                holds(body.as_bytes(), 100).await
            };
            let (answer, held) = room.write(work).await;
            assert_eq!((answer, free(&room)), (told, left), "{members}");
            drop(held);
        }
        let (_, large) = room.write(rows(&[9])).await;
        let body = list(1_000);
        let (answer, _) = room.write(holds(body.as_bytes(), 0)).await;
        assert_eq!(answer, Err(Full::Now));
        drop(large);
        assert_eq!(free(&room), (8, 16));
    }

    #[tokio::test]
    async fn what_a_request_holds_first_finds_room_beside_larger_ones() {
        let sizes = Sizes {
            small_each: 4 * PIECE,
            first: PIECE,
            kept: 3 * PIECE,
            ..SMALL
        };
        let room = Room::new(sizes, WAIT);
        let (_, one) = room.read(|| rows(&[1, 3]), || true).await.unwrap();
        assert_eq!(free(&room), (4, 16));
        // The next leaves the small part to others.
        let (_, two) = room.read(|| rows(&[1, 3]), || true).await.unwrap();
        assert_eq!(free(&room), (4, 11));
        let mut small = Vec::new();
        for _ in 0..4 {
            small.push(room.read(|| rows(&[1]), || true).await.unwrap());
        }
        assert_eq!(free(&room), (0, 11));
        drop((one, two, small));
        assert_eq!(free(&room), (8, 16));
    }

    #[tokio::test]
    async fn a_write_that_holds_little_waits_for_little() {
        let room = room();
        let mut others = Vec::new();
        for _ in 0..4 {
            others.push(room.write(rows(&[2])).await.1);
        }
        let (_, large) = room.read(|| rows(&[8]), || true).await.unwrap();
        let (_, more) = room.read(|| rows(&[3]), || true).await.unwrap();
        assert_eq!(free(&room).0, 0);
        let waiting = tokio::spawn({
            let room = room.clone();
            async move { room.write(rows(&[1])).await }
        });
        tokio::task::yield_now().await;
        others.pop();
        let (stored, held) = waiting.await.unwrap();
        assert!(stored && held.0.taken().large.is_none());
        assert_eq!(free(&room).0, 1);
        drop((held, others, large, more));
        assert_eq!(free(&room), (8, 16));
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

    #[tokio::test]
    async fn files_have_room_of_their_own_at_once_or_not_at_all() {
        let room = room();
        assert!(takes_files(usize::MAX));
        let files = || room.0.files.available_permits();
        let takes = |bytes: usize| async move { takes_files(bytes) };
        let (is_there, one) = room.write(takes(2 * PIECE + 1)).await;
        assert!(is_there);
        assert_eq!((files(), free(&room)), (1, (8, 16)));
        let from = Instant::now();
        let (is_there, other) = room.write(takes(2 * PIECE)).await;
        assert!(!is_there && from.elapsed() < WAIT);
        assert!(!other.had_no_room());
        drop(other);
        // A body that goes on to somebody else keeps its room, and a short answer gives it back.
        let kept = one.keep(2 * PIECE + 1);
        assert_eq!(files(), 1);
        drop(kept);
        let (_, one) = room.write(takes(4 * PIECE)).await;
        assert_eq!(files(), 0);
        let _kept = one.keep(1);
        assert_eq!(files(), 3);
    }

    #[test]
    fn the_parts_leave_half_of_the_container_to_the_rest() {
        let Sizes {
            small,
            small_each,
            first,
            kept,
            large,
            most,
            later,
            files: _,
        } = SIZES;
        assert_eq!(small + large + later, 64 * MIB);
        assert!(first < small_each && 8 * first <= kept && 2 * kept < small);
        assert!(small_each < most && most <= large && 8 * small_each <= small);
    }

    #[test]
    fn more_memory_is_shared_as_the_usual_is() {
        assert_eq!(Sizes::of(64 * MIB), Some(SIZES));
        let twice = Sizes {
            small: 32 * MIB,
            large: 64 * MIB,
            most: 48 * MIB,
            later: 32 * MIB,
            ..SIZES
        };
        assert_eq!(Sizes::of(128 * MIB), Some(twice));
        for wrong in [0, 64 * MIB - 1, usize::MAX] {
            assert_eq!(Sizes::of(wrong), None, "{wrong}");
        }
        // The largest there is can be made.
        let most = PIECE * (u32::MAX as usize).min(Semaphore::MAX_PERMITS);
        let sizes = Sizes::of(most).expect("the most that can be counted");
        Room::new(sizes, Duration::ZERO);
    }

    #[tokio::test]
    async fn a_limit_of_a_route_grows_with_the_memory_up_to_its_most() {
        let most = Most {
            usual: 8 * MIB,
            ever: 18 * MIB,
        };
        let of = |mib: usize| most.of(Sizes::of(mib * MIB).unwrap()) / MIB;
        assert_eq!([64, 96, 128, 256].map(of), [8, 12, 16, 18]);
        assert_eq!(Most::fixed(3).of(Sizes::of(256 * MIB).unwrap()), 3);
        let all = PIECE * (u32::MAX as usize).min(Semaphore::MAX_PERMITS);
        assert_eq!(most.of(Sizes::of(all).unwrap()), 18 * MIB);

        // A handler has the limit of its host, whether it reads or writes.
        assert_eq!(most.here(), 8 * MIB);
        let room = Room::new(Sizes::of(128 * MIB).unwrap(), Duration::ZERO);
        assert_eq!(room.write(async { most.here() }).await.0, 16 * MIB);
        let read = room.read(async || most.here(), || true).await;
        assert_eq!(read.map(|(here, _)| here), Some(16 * MIB));
    }
}
