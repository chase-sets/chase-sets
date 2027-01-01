//! The schedule: with it the host polls, admits and recovers the groups the worker names
//! instead of being asked for each pass (see the crate `chase-sets-projection-schedule`).
//! Its socket takes two lines. `schedule.run`, then a JSON line for each group and one
//! that starts them: the groups are scheduled until the worker sends `stop` or hangs up,
//! and what happens to them is told as JSON lines meanwhile. The worker may tell of an event
//! with `look <context>`, which only hurries the next look there. `schedule.hold <group>`:
//! the schedule leaves that group alone while the connection is open, so that a pass the
//! worker asks for itself never meets a scheduled one. A third, `jobs.run`, starts the
//! schedule of the host's jobs (see `job_schedule`).
//!
//! A scheduled pass is a request to the group's own socket like any other, so one place
//! decides what runs, and a pass that ends uncertainly retires the host as ever.
use crate::guard::Told;
use crate::job_schedule::JobSchedule;
use crate::operator::{Asked as Target, Verbs};
use crate::reach::Refused;
use crate::{Accept, IO_LIMIT, read_frame, wait_stop};
use chase_sets_projection_runner::Replay;
use chase_sets_projection_schedule::{
    Cause,
    decide::{Group, Member, Reset},
    places::{Places, Share},
    postgres::Databases,
    schedule::{Beside, Event, Gate, Host, Looks, RunReply, Scheduled, StepReply, schedule},
    wire::{self, Asked},
};
use std::{
    cell::{Cell, RefCell},
    future::Future,
    path::Path,
    pin::Pin,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{Notify, watch},
    time::timeout,
};

/// One schedule, and one hold for each pass the worker asks for itself, most of which
/// wait for the admission.
const CONNECTIONS: usize = 256;
/// A line with a group's status names each of its subscriptions.
const LINE_LIMIT: u64 = 65_536;
/// The names of every group, from a worker that has them at hand.
const NAMING_LIMIT: Duration = Duration::from_secs(10);
/// A worker that takes no line for this long is gone.
const TELL_LIMIT: Duration = Duration::from_secs(30);
/// A group's own socket answers a pass or step within the admission's wait and the pass's
/// own limit, twice when another was under way.
const REPLY_WAIT: Duration = Duration::from_secs(330);
const REPLY_LIMIT: usize = 8_192;

/// A hosted group and the socket that runs it.
pub struct Hosted<'a> {
    pub name: &'static str,
    path: &'a Path,
    run: &'static str,
    recover: &'static str,
    /// What its socket takes that only an operator brings about.
    pub on_request: Verbs,
    attested: Arc<str>,
    group: Group,
    /// Every context its passes open a session on.
    pub uses: Vec<&'static str>,
    /// Those whose tables its handlers read or write: all but its sources, of which they
    /// see the events alone.
    tables: Vec<&'static str>,
}

impl<'a> Hosted<'a> {
    /// `verbs`: of a pass, of a recovery step, of an operator's rebuild and of their retry. `further`: the contexts it opens beyond
    /// its sources and target. None for a group without a subscription.
    pub fn new(
        name: &'static str,
        path: &'a Path,
        verbs: [&'static str; 4],
        attested: Arc<str>,
        replays: &[&'static Replay],
        further: impl IntoIterator<Item = &'static str>,
    ) -> Option<Self> {
        let first = replays.first()?;
        let sources = replays.iter().map(|replay| replay.source);
        let tables: Vec<_> = [first.target].into_iter().chain(further).collect();
        let [run, recover, rebuild, retry] = verbs;
        Some(Self {
            name,
            path,
            run,
            recover,
            on_request: Verbs { rebuild, retry },
            attested,
            group: Group {
                context: first.target,
                projection: first.projection,
                revision: first.revision.into(),
                // The worker says how the group resets when it names it.
                reset: Reset::Other,
                members: replays
                    .iter()
                    .map(|replay| Member {
                        checkpoint: replay.checkpoint,
                        source: replay.source,
                        event_types: replay.event_types,
                        cascade_budget: 0,
                    })
                    .collect(),
                awaits: awaits(name),
            },
            uses: sources.chain(tables.iter().copied()).collect(),
            tables,
        })
    }

    /// What the group needs beside another: its tables, and those of the groups it waits for,
    /// so that it never runs beside one of them. None where one of those is not hosted.
    pub fn share(&self, hosted: &[Hosted<'_>]) -> Option<Share> {
        let mut holds = self.tables.clone();
        for awaited in self.group.awaits {
            let has = |member: &Member| member.checkpoint == *awaited;
            let writer = hosted.iter().find(|h| h.group.members.iter().any(has))?;
            holds.push(writer.group.context);
        }
        let mut sources: Vec<_> = self.group.members.iter().map(|m| m.source).collect();
        for names in [&mut holds, &mut sources] {
            names.sort_unstable();
            names.dedup();
        }
        Some(Share {
            holds,
            // One for each source, for its target, for each further context and for its lease.
            sessions: sources.len() + self.tables.len() + 1,
        })
    }

    pub fn runner_name(&self) -> String {
        self.group.runner_name()
    }

    pub fn path(&self) -> &Path {
        self.path
    }

    pub fn attested(&self) -> &str {
        &self.attested
    }
}

/// The checkpoints a group's handlers ask for before they apply an event: until those are
/// past it the event is retried, so their groups have their turns first.
pub fn awaits(group: &str) -> &'static [&'static str] {
    match group {
        "admin-blueprint" => &[
            "catalog-blueprint-projection:catalog:v1",
            "catalog-component-projection:catalog:v1",
            "catalog-dimension-projection:catalog:v1",
            "catalog-field-projection:catalog:v1",
        ],
        "admin-category" => &[chase_sets_catalog_admin_category_runner::SOURCE_PROJECTION_KEY],
        "admin-component" => &[
            "catalog-component-projection:catalog:v1",
            "catalog-dimension-projection:catalog:v1",
            "catalog-field-projection:catalog:v1",
        ],
        "desired-state" => &[
            chase_sets_channels_desired_state_runner::MARKETPLACE_FACTS_KEY,
            chase_sets_channels_desired_state_runner::CATALOG_FACTS_KEY,
            chase_sets_channels_desired_state_runner::INVENTORY_FACTS_KEY,
            chase_sets_channels_desired_state_runner::CHANNELS_FACTS_KEY,
        ],
        "founders-window" => {
            &[chase_sets_commercial_terms_founders_window_runner::ACCOUNTS_CHECKPOINT]
        }
        "listing-photo" => {
            &[chase_sets_discovery_listing_photo_runner::MARKETPLACE_LISTING_PHOTOS_KEY]
        }
        "listing-stock" => &[chase_sets_marketplace_listing_stock_runner::SUPPLY_KEY],
        "channel-sold" | "sold-quantity" => {
            &[chase_sets_marketplace_listing_quantity_runner::SUPPLY_KEY]
        }
        "measure-publish" => &[chase_sets_catalog_measure_resolution_runner::ITEM_PROJECTION_KEY],
        _ => &[],
    }
}

pub struct Scheduler<'a> {
    attested: Arc<str>,
    hosted: &'a [Hosted<'a>],
    gates: Vec<Gate>,
    databases: Databases<'a>,
    /// The contexts whose database refuses the host.
    refused: watch::Receiver<Refused>,
    places: &'a Places,
    told: &'a Told,
    pub jobs: JobSchedule<'a>,
    /// What the running schedule is told of its sources.
    looks: Looks,
    running: Cell<bool>,
    /// The contexts the running schedule could not read when it last looked.
    unread: RefCell<Vec<&'static str>>,
}

/// The groups by index, as they are scheduled, and how often to look at them.
type Named = (Vec<usize>, Vec<Scheduled>, Duration, Beside);

type Connection<'a> = Pin<Box<dyn Future<Output = ()> + 'a>>;

impl<'a> Scheduler<'a> {
    pub fn new(
        attested: Arc<str>,
        hosted: &'a [Hosted<'a>],
        databases: Databases<'a>,
        refused: watch::Receiver<Refused>,
        places: &'a Places,
        told: &'a Told,
        jobs: JobSchedule<'a>,
    ) -> Self {
        Self {
            attested,
            gates: hosted.iter().map(|_| Gate::default()).collect(),
            hosted,
            databases,
            refused,
            places,
            told,
            jobs,
            looks: Looks::default(),
            running: Cell::new(false),
            unread: RefCell::default(),
        }
    }

    /// Whether a database it uses is known not to answer.
    fn unusable(&self, i: usize) -> bool {
        let uses = &self.hosted[i].uses;
        let refused = self.refused.borrow();
        let unread = self.unread.borrow();
        let mut known = refused
            .iter()
            .map(|(context, _)| context)
            .chain(unread.iter());
        known.any(|context| uses.contains(context))
    }

    /// Serves the socket until the host stops, then until the turn under way has ended.
    pub async fn serve<L: Accept>(
        &self,
        mut listener: L,
        stopping: watch::Receiver<bool>,
        on_stop: impl Fn(),
    ) -> Result<(), ()> {
        let mut connections: Vec<Connection<'_>> = Vec::new();
        let mut stopped = false;
        let mut status = Ok(());
        while !stopped || !connections.is_empty() {
            tokio::select! {
                biased;
                () = wait_stop(stopping.clone()), if !stopped => stopped = true,
                () = one_ends(&mut connections), if !connections.is_empty() => {}
                accepted = listener.accept(), if !stopped && connections.len() < CONNECTIONS => {
                    match accepted {
                        Ok(stream) => {
                            let (read, write) = tokio::io::split(stream);
                            let read = BufReader::new(read);
                            connections.push(Box::pin(self.answer(read, write, stopping.clone())));
                        }
                        Err(_) => {
                            stopped = true;
                            status = Err(());
                            on_stop();
                        }
                    }
                }
            }
        }
        status
    }

    async fn answer(
        &self,
        mut read: impl AsyncBufRead + Unpin,
        mut write: impl AsyncWrite + Unpin,
        stopping: watch::Receiver<bool>,
    ) {
        let Ok(Some(line)) = timeout(IO_LIMIT, line(&mut read)).await else {
            return;
        };
        let asked = line.strip_suffix(self.attested.trim_end());
        let asked = asked.and_then(|asked| asked.strip_suffix(' '));
        match (line.as_str(), asked) {
            ("live", _) => tell(&mut write, "live\n").await,
            ("ready", _) => tell(&mut write, "ready\n").await,
            ("fingerprint", _) => tell(&mut write, &self.attested).await,
            (_, Some("schedule.run")) => {
                if self.running.replace(true) {
                    tell(&mut write, "busy\n").await
                } else {
                    self.run(read, &mut write, stopping).await;
                    self.unread.take();
                    self.running.set(false);
                    true
                }
            }
            (_, Some("jobs.run")) => {
                let (databases, refused) = (&self.databases, self.refused.clone());
                self.jobs
                    .answer(databases, refused, read, &mut write, stopping)
                    .await;
                true
            }
            (_, Some(asked)) => {
                let name = asked.strip_prefix("schedule.hold ");
                let held = name.and_then(|name| self.hosted.iter().position(|h| h.name == name));
                match held {
                    Some(i) => self.hold(i, read, &mut write, stopping).await,
                    None => tell(&mut write, "refused\n").await,
                }
            }
            _ => tell(&mut write, "refused\n").await,
        };
        let _ = timeout(IO_LIMIT, write.shutdown()).await;
    }

    /// The groups, as these lines name them to the schedule. None when it would refuse one.
    pub async fn groups(&self, lines: &str) -> Option<Vec<(usize, Scheduled)>> {
        let (selected, scheduled, ..) = self.named(&mut lines.as_bytes()).await.ok()?;
        Some(selected.into_iter().zip(scheduled).collect())
    }

    /// One of them, as an operator's request reaches it.
    pub fn target<'t>(&'t self, i: usize, group: &'t Group) -> Target<'t> {
        Target {
            hosted: &self.hosted[i],
            group,
            gate: &self.gates[i],
        }
    }

    pub fn names(&self) -> Vec<&'static str> {
        self.hosted.iter().map(|hosted| hosted.name).collect()
    }

    /// Looks at a source at once if a schedule is under way.
    pub fn look(&self, source: &str) {
        self.looks.look_now(source);
    }

    pub fn databases(&self) -> &Databases<'a> {
        &self.databases
    }

    /// A schedule that this process starts itself, by the lines a worker would send to the socket,
    /// and what it answers, line by line. It ends after `stopping`, or when it was refused.
    pub async fn driven(
        &self,
        verb: &str,
        lines: &str,
        stopping: watch::Receiver<bool>,
        mut told: impl FnMut(&str),
    ) {
        let (near, far) = tokio::io::duplex(LINE_LIMIT as usize);
        let (read, write) = tokio::io::split(far);
        let answering = self.answer(BufReader::new(read), write, stopping);
        let asking = async {
            let (read, mut write) = tokio::io::split(near);
            let request = format!("{verb} {}{lines}", self.attested);
            // One that is refused before all is written still says why.
            let _ = write.write_all(request.as_bytes()).await;
            let mut read = BufReader::new(read);
            while let Some(line) = line(&mut read).await {
                told(&line);
            }
        };
        tokio::join!(answering, asking);
    }

    /// Keeps the schedule away from a group until the worker hangs up. `busy`: a recovery
    /// is under way, which can take many turns, or one of its databases does not answer.
    async fn hold(
        &self,
        i: usize,
        mut read: impl AsyncBufRead + Unpin,
        write: &mut (impl AsyncWrite + Unpin),
        stopping: watch::Receiver<bool>,
    ) -> bool {
        let mut over = std::pin::pin!(async {
            tokio::select! {
                _ = line(&mut read) => {}
                () = wait_stop(stopping) => {}
            }
        });
        let held = tokio::select! {
            biased;
            () = &mut over => return false,
            held = self.gates[i].hold() => held,
        };
        let Some(_held) = held.filter(|_| !self.unusable(i)) else {
            return tell(write, "busy\n").await;
        };
        let told = tell(write, "held\n").await;
        if told {
            over.await;
        }
        told
    }

    async fn run(
        &self,
        mut read: impl AsyncBufRead + Unpin,
        write: &mut (impl AsyncWrite + Unpin),
        stopping: watch::Receiver<bool>,
    ) {
        let named = timeout(NAMING_LIMIT, self.named(&mut read)).await;
        let (selected, scheduled, poll, beside) = match named {
            Ok(Ok(named)) => named,
            Ok(Err(Some(group))) => {
                tell(write, &format!("refused {group}\n")).await;
                return;
            }
            _ => {
                tell(write, "refused\n").await;
                return;
            }
        };
        if !tell(write, "started\n").await {
            return;
        }
        let names: Vec<String> = selected
            .iter()
            .map(|i| self.hosted[*i].name.to_owned())
            .collect();
        for name in &names {
            self.places.expect(name);
        }
        let gates: Vec<&Gate> = selected.iter().map(|i| &self.gates[*i]).collect();
        let mut told = self.told.open();
        let gone = Notify::new();
        let stop = async {
            tokio::select! {
                () = self.listen(&mut read) => {}
                () = wait_stop(stopping) => {}
                () = gone.notified() => {}
            }
        };
        let turns = Turns {
            shares: scheduled.iter().map(|group| group.share.clone()).collect(),
            hosted: selected.iter().map(|i| &self.hosted[*i]).collect(),
            names,
            refused: self.refused.clone(),
            unread: &self.unread,
            places: self.places,
            told: self.told,
        };
        let scheduling = async {
            tokio::select! {
                // First, so that the worker knows which refuse before anything else.
                biased;
                () = self.tell_refused() => {}
                () = schedule(
                    &scheduled, &gates, &self.databases, &turns, poll, beside, &self.looks, stop,
                ) => {}
            }
            self.told.close();
        };
        let telling = async {
            let mut listening = true;
            while let Some(line) = told.recv().await {
                if listening {
                    let sent = timeout(TELL_LIMIT, write.write_all(line.as_bytes())).await;
                    listening = matches!(sent, Ok(Ok(())));
                    if !listening {
                        gone.notify_one();
                    }
                }
            }
        };
        tokio::join!(scheduling, telling);
    }

    /// Passes on what the worker tells of its sources, until it says anything else or hangs up.
    async fn listen(&self, read: &mut (impl AsyncBufRead + Unpin)) {
        while let Some(line) = line(read).await {
            let Some(source) = line.strip_prefix("look ") else {
                return;
            };
            self.looks.look_now(source);
        }
    }

    /// Tells which contexts refuse, now and whenever that changes. Never ends by itself.
    async fn tell_refused(&self) {
        let mut refused = self.refused.clone();
        loop {
            let line = wire::refused(&refused.borrow_and_update());
            self.told.line(line);
            if refused.changed().await.is_err() {
                std::future::pending::<()>().await;
            }
        }
    }

    /// The groups the worker names, each once and as this host runs it, and how often to
    /// look at them. Else the group that is not, when that is what is wrong.
    async fn named(&self, read: &mut (impl AsyncBufRead + Unpin)) -> Result<Named, Option<String>> {
        let mut selected: Vec<usize> = Vec::new();
        let mut scheduled: Vec<Scheduled> = Vec::new();
        loop {
            let line = line(read).await.ok_or(None)?;
            match wire::asked(&line).ok_or(None)? {
                Asked::Start { poll, beside } => {
                    for (i, scheduled) in selected.iter().zip(&mut scheduled) {
                        let share = || self.hosted[*i].share(self.hosted);
                        let shares = beside != Beside::None;
                        scheduled.share = shares.then(share).flatten();
                    }
                    return Ok((selected, scheduled, poll, beside));
                }
                Asked::Group {
                    name,
                    reset,
                    cascade_budgets,
                    status,
                } => {
                    let i = self.hosted.iter().position(|hosted| hosted.name == name);
                    let i = i.filter(|i| !selected.contains(i));
                    let taken = i.and_then(|i| {
                        let group = self.hosted[i].group.clone();
                        wire::scheduled(group, reset, &cascade_budgets, status)
                    });
                    let (Some(i), Some(taken)) = (i, taken) else {
                        let plain = |b: u8| b.is_ascii_alphanumeric() || b == b'-';
                        return Err(Some(name).filter(|name| name.bytes().all(plain)));
                    };
                    scheduled.push(taken);
                    selected.push(i);
                }
            }
        }
    }
}

/// Completes once at least one of them has, and drops those.
pub async fn one_ends(connections: &mut Vec<Connection<'_>>) {
    std::future::poll_fn(|cx| {
        let open = connections.len();
        connections.retain_mut(|connection| connection.as_mut().poll(cx).is_pending());
        if connections.len() < open {
            std::task::Poll::Ready(())
        } else {
            std::task::Poll::Pending
        }
    })
    .await;
}

/// The next line without its end. None once the other side has hung up, and for a line that
/// is too long or no text.
pub async fn line(read: &mut (impl AsyncBufRead + Unpin)) -> Option<String> {
    let mut line = Vec::new();
    let mut limited = read.take(LINE_LIMIT);
    limited.read_until(b'\n', &mut line).await.ok()?;
    (line.pop() == Some(b'\n')).then_some(())?;
    String::from_utf8(line).ok()
}

pub async fn tell(write: &mut (impl AsyncWrite + Unpin), line: &str) -> bool {
    let sent = timeout(IO_LIMIT, write.write_all(line.as_bytes())).await;
    matches!(sent, Ok(Ok(())))
}

/// Runs the scheduled groups through their own sockets.
struct Turns<'a> {
    hosted: Vec<&'a Hosted<'a>>,
    shares: Vec<Option<Share>>,
    names: Vec<String>,
    refused: watch::Receiver<Refused>,
    unread: &'a RefCell<Vec<&'static str>>,
    places: &'a Places,
    told: &'a Told,
}

impl Turns<'_> {
    /// Asks the group's socket, and tells that its turn began and ended.
    async fn ask(&self, group: usize, verb: &str) -> Result<String, Cause> {
        let hosted = self.hosted[group];
        self.places.asks(hosted.name, self.shares[group].as_ref());
        self.told.line(wire::turn(hosted.name, false));
        let reply = ask(hosted.path, verb, &hosted.attested).await;
        self.told.line(wire::turn(hosted.name, true));
        reply
    }
}

impl Host for Turns<'_> {
    async fn run(&self, group: usize) -> RunReply {
        let hosted = self.hosted[group];
        match self.ask(group, hosted.run).await {
            Ok(reply) => wire::run_reply(&reply, hosted.group.members.len()),
            Err(cause) => RunReply::Failed(cause),
        }
    }

    async fn recover(&self, group: usize) -> StepReply {
        let hosted = self.hosted[group];
        match self.ask(group, hosted.recover).await {
            Ok(reply) => wire::step_reply(&reply),
            Err(cause) => StepReply::Failed(cause),
        }
    }

    fn refuses(&self, group: usize) -> Option<Cause> {
        let uses = &self.hosted[group].uses;
        let refused = self.refused.borrow();
        let found = refused.iter().find(|(context, _)| uses.contains(context));
        found.map(|(_, cause)| *cause)
    }

    fn due(&self, group: usize) -> u64 {
        self.places.due(self.hosted[group].name)
    }

    fn over(&self, group: usize, waits: bool) {
        self.places.over(self.hosted[group].name, waits);
    }

    fn report(&self, event: Event) {
        if let Event::Unread { contexts } = &event {
            self.unread.replace(contexts.clone());
        }
        self.told.line(wire::told(&event, &self.names));
    }
}

/// One request of a group's or job's socket, as the worker sends it.
pub async fn ask(path: &Path, verb: &str, attested: &str) -> Result<String, Cause> {
    let request = format!("{verb} {attested}");
    let sent = timeout(IO_LIMIT, async {
        let mut stream = connect(path).await?;
        stream.write_all(request.as_bytes()).await?;
        // A named pipe cannot half-close; there the line ends at its newline.
        #[cfg(unix)]
        stream.shutdown().await?;
        Ok::<_, std::io::Error>(stream)
    });
    let Ok(Ok(mut stream)) = sent.await else {
        return Err(Cause::NotRun);
    };
    let mut reply = Vec::new();
    let read = timeout(
        REPLY_WAIT,
        read_frame(&mut stream, REPLY_LIMIT, true, &mut reply),
    );
    match read.await {
        Ok(Ok(())) => String::from_utf8(reply).map_err(|_| Cause::Host),
        Ok(Err(_)) => Err(Cause::Host),
        Err(_) => Err(Cause::Deadline),
    }
}

#[cfg(unix)]
async fn connect(path: &Path) -> std::io::Result<tokio::net::UnixStream> {
    tokio::net::UnixStream::connect(path).await
}

/// Between two clients no instance of the pipe may be waiting for a moment.
#[cfg(windows)]
async fn connect(path: &Path) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeClient> {
    use tokio::net::windows::named_pipe::ClientOptions;
    use windows_sys::Win32::Foundation::ERROR_PIPE_BUSY;
    loop {
        match ClientOptions::new().open(path) {
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            opened => return opened,
        }
    }
}

#[cfg(test)]
#[path = "schedule_tests.rs"]
mod tests;
