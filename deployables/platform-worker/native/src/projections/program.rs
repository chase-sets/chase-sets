//! The worker without Node: this program alone, with the worker's own settings. It starts the host in
//! its own process and does around it what the TypeScript worker does: it starts the two schedules,
//! works off what operators ask for, looks after the projections' tables, and shows itself through
//! the front (see the crate `chase-sets-worker-front`). Where a part that the settings ask for has
//! no native runner, or is not among those handed to it, it does not start and says which.
use crate::{
    care, check,
    config::Config,
    heard::{self, Heard, Of, Said},
    known,
    leased::{Leased, Pace, rest},
    operator::Requests,
    operator_runs::Runners,
    passes::Passes,
    relay::{Relay, Source, Sources},
    schedule::Scheduler,
    telemetry, wait_stop,
    worker::{Start, Worker},
};
use chase_sets_platform_runtime::WorkerLeaseRow;
use chase_sets_projection_runner::postgres::append;
use chase_sets_projection_schedule::{
    Cause, Failure,
    operations::Limits,
    postgres::{
        Address, Databases,
        operations::Operations,
        upkeep::Upkeep,
        wakes::{self, Commit},
    },
    schedule::{Scheduled, Store},
};
use chase_sets_worker_front::{
    Unverified,
    heartbeat::{self, Identity},
    postgres::Postgres,
    server::Server,
};
use chase_sets_worker_settings::{Profile, Settings, Turns};
use serde_json::{Map, Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
    process::ExitCode,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    net::TcpListener,
    sync::watch,
    time::{Instant, sleep, sleep_until},
};

const KIND: &str = "platform-worker";
/// How long requests that are still open may take once the work has ended.
const GRACE: Duration = Duration::from_secs(30);
/// Between two tries to write the first heartbeat.
const AGAIN: Duration = Duration::from_secs(1);
/// How long the read of a source's end may keep its appends waiting.
const PATIENCE: Duration = Duration::from_millis(250);
/// A schedule says at least every 30 seconds that it looks. One that says nothing for this long hangs.
const SILENT_LIMIT: Duration = Duration::from_secs(120);
/// How long it waits before it begins anew, as the TypeScript worker does with its host: twice as long
/// after each time that it had not run for a while.
const FIRST_PAUSE: Duration = Duration::from_secs(1);
const LONGEST_PAUSE: Duration = Duration::from_secs(60);
const A_WHILE: Duration = Duration::from_secs(300);
/// Tells the program that begins anew how often in a row that has happened.
const RESTARTS: &str = "CHASE_SETS_WORKER_RESTARTS";
pub struct Program {
    settings: Settings,
    /// Its name among the workers, by which its leases are its own.
    owner: String,
    /// What its host is started with.
    given: BTreeMap<String, String>,
    left_out: Vec<&'static str>,
    heard: RefCell<Heard>,
    passes: Passes,
    /// How often in a row it has begun anew, and how often with the next time, once that is due.
    restarts: u32,
    again: Cell<Option<u32>>,
    /// Whether its host is at work, and not in a pause or at its end.
    hosts: Cell<bool>,
}

/// The program once more in place of this process, which keeps its container. Nothing that is in memory
/// goes on. It has the same name, so the leases that the worker itself holds need not run out first.
pub struct Again {
    owner: String,
    restarts: u32,
}

impl Again {
    /// Comes back only when it cannot.
    #[cfg(unix)]
    pub fn begin(self) -> ExitCode {
        use std::os::unix::process::CommandExt;
        let Ok(program) = std::env::current_exe() else {
            return ExitCode::FAILURE;
        };
        let mut next = std::process::Command::new(program);
        next.arg("--worker").env("WORKER_ID", &self.owner);
        let failed = next.env(RESTARTS, self.restarts.to_string()).exec();
        // Nothing is exported any more.
        eprintln!(
            "The platform worker could not begin anew: {}.",
            failed.kind()
        );
        ExitCode::FAILURE
    }

    #[cfg(not(unix))]
    pub fn begin(self) -> ExitCode {
        let Self {
            owner: _,
            restarts: _,
        } = self;
        ExitCode::FAILURE
    }
}

impl Program {
    /// What these variables say, or one line for each thing that keeps the worker from starting. No
    /// line holds a value. `sockets` is the host's directory.
    pub fn read(
        env: &dyn Fn(&str) -> Option<String>,
        sockets: &str,
        has_file: &dyn Fn(&str) -> bool,
    ) -> Result<Self, Vec<String>> {
        let settings = Settings::read(env).map_err(|why| vec![format!("settings: {why}")])?;
        let owner = settings.worker_id.clone().unwrap_or_else(named);
        let worker = Worker {
            settings: &settings,
            env,
            owner: &owner,
            sockets,
            has_file,
        };
        let mut missing = check::held(&worker);
        let start = match worker.start() {
            Ok(start) if missing.is_empty() => start,
            Ok(_) => return Err(check::lines(missing)),
            Err(refused) => {
                missing.extend(refused);
                return Err(check::lines(missing));
            }
        };
        let restarts = env(RESTARTS).and_then(|times| times.parse().ok());
        let program = Self::new(settings, owner, start, restarts.unwrap_or(0));
        let lacks = match program.config() {
            None => "host: configuration",
            Some(config) if config.schedule_control().is_none() => "pools: not-asked",
            Some(config) if config.schedule_contexts().is_none() => "pools: not-asked",
            Some(_) => return Ok(program),
        };
        Err(vec![lacks.to_owned()])
    }

    fn new(settings: Settings, owner: String, start: Start, restarts: u32) -> Self {
        Self {
            owner,
            given: start.given,
            left_out: start.left_out,
            heard: RefCell::default(),
            passes: Passes::new(settings.deployment.name()),
            restarts,
            again: Cell::new(None),
            hosts: Cell::new(false),
            settings,
        }
    }

    fn config(&self) -> Option<Config> {
        Config::load(|name| self.given.get(name).cloned())
    }

    /// How often in a row it begins anew after a host that ran for so long, and the pause before that.
    fn pause(&self, ran: Duration) -> (u32, Duration) {
        let restarts = match ran >= A_WHILE {
            true => 1,
            false => self.restarts.saturating_add(1),
        };
        let pause = FIRST_PAUSE * 2_u32.pow((restarts - 1).min(6));
        (restarts, pause.min(LONGEST_PAUSE))
    }

    /// Whether `run` has ended in order to begin anew.
    pub fn is_due(&self) -> bool {
        self.again.get().is_some()
    }

    /// What follows then, after `last`, unless it is asked to end until that is done.
    pub async fn again(
        &self,
        asked: &watch::Receiver<bool>,
        last: impl AsyncFnOnce(),
    ) -> Option<Again> {
        let restarts = self.again.get()?;
        if *asked.borrow() {
            return None;
        }
        last().await;
        (!*asked.borrow()).then(|| Again {
            owner: self.owner.clone(),
            restarts,
        })
    }

    /// Runs `host` with its settings behind the worker's front, until it ends or `asked` to. Where the
    /// host ends by itself, the front stays for a pause, and `again` has what follows.
    pub async fn run(
        &self,
        asked: watch::Receiver<bool>,
        host: impl AsyncFnOnce(Config, watch::Receiver<bool>) -> Result<(), ()>,
    ) -> Result<(), ()> {
        for job in &self.left_out {
            telemetry::left_out(job);
        }
        let (own, hosts) = (self.config().ok_or(())?, self.config().ok_or(())?);
        let contexts = own.schedule_contexts().ok_or(())?;
        let board = Postgres::new(own.schedule_control().ok_or(())?, &contexts);
        let port = self.settings.port;
        let listener = TcpListener::bind(("0.0.0.0", port)).await;
        let listener = listener.map_err(|_| telemetry::no_port(port))?;
        telemetry::started(port, &self.owner, profile(self.settings.profile));

        let who = Identity {
            worker_id: &self.owner,
            worker_kind: KIND,
        };
        let ended = watch::Sender::new(false);
        let over = || {
            let (asked, ended) = (asked.clone(), ended.subscribe());
            async {
                tokio::select! {
                    () = wait_stop(asked) => {}
                    () = wait_stop(ended) => {}
                }
            }
        };
        let working = async {
            // Until its first line is there, nobody counts on what this worker can read.
            while let Err(failure) = heartbeat::beat(&board, who, self).await {
                telemetry::no_heartbeat(failure.cause);
                tokio::select! {
                    () = sleep(AGAIN) => {}
                    () = wait_stop(asked.clone()) => {}
                }
                if *asked.borrow() {
                    ended.send_replace(true);
                    return Ok(());
                }
            }
            let hosting = async {
                let began = Instant::now();
                self.hosts.set(true);
                let mut done = host(hosts, asked.clone()).await;
                self.hosts.set(false);
                if !*asked.borrow() {
                    let (restarts, pause) = self.pause(began.elapsed());
                    telemetry::restarts(restarts, pause);
                    rest(pause, &asked).await;
                    if *asked.borrow() {
                        done = Ok(());
                    } else {
                        self.again.set(Some(restarts));
                        done = Err(());
                    }
                }
                ended.send_replace(true);
                done
            };
            let lease = self.settings.pace.lease;
            let every = heartbeat::every(Duration::from_millis(whole(lease)));
            let failed = |failure: Failure| telemetry::no_heartbeat(failure.cause);
            let beating = heartbeat::keep(&board, who, self, every, over(), failed);
            tokio::join!(hosting, beating).0
        };
        let server = Server {
            worker: self,
            board: &board,
            grace: GRACE,
        };
        let drained = wait_stop(ended.subscribe());
        let serving = server.run(listener, over(), drained, telemetry::front);
        tokio::join!(working, serving).0
    }

    /// What the TypeScript worker asks of the host from outside. Once it is over, however that came,
    /// the host has nothing left to serve.
    pub async fn work(
        &self,
        scheduler: &Scheduler<'_>,
        config: &Config,
        stop: &watch::Sender<bool>,
    ) -> Result<(), ()> {
        until_over(stop, self.works(scheduler, config, stop)).await
    }

    /// Ends once all of it has ended after `stop`, which it says itself when a schedule ends before.
    async fn works(
        &self,
        scheduler: &Scheduler<'_>,
        config: &Config,
        stop: &watch::Sender<bool>,
    ) -> Result<(), ()> {
        let pace = self.settings.pace;
        let turns = word(self.settings.turns);
        let names = scheduler.names();
        let lines = known::schedule(&names, whole(pace.poll), turns);
        let lines = lines.map_err(telemetry::refused_group)?;
        let lines = lines.join("\n") + "\n";
        let groups = scheduler.groups(&lines).await.ok_or(())?;

        let targets = groups.iter();
        let targets = targets.map(|(i, scheduled)| scheduler.target(*i, &scheduled.group));
        let requests = Requests::new(targets.collect(), scheduler.databases());
        let control = config.schedule_control().ok_or(())?;
        let contexts = config.schedule_contexts().ok_or(())?;
        let is_read = |context: &str| contexts.iter().any(|(name, _)| *name == context);
        let mut unread = groups.iter();
        if let Some((i, _)) = unread.find(|(_, scheduled)| !is_read(scheduled.group.context)) {
            telemetry::refused_group(names[*i]);
            return Err(());
        }
        let limits = self.limits();
        let store = Operations::new(control, &self.owner, limits);
        let leased = || Leased {
            board: scheduler.databases().control,
            owner: &self.owner,
            pace: Pace {
                poll: Duration::from_millis(whole(pace.poll)),
                ttl_ms: whole(pace.lease),
                renew_ms: whole(pace.renewal),
            },
        };
        let runners = Runners {
            leased: leased(),
            store: &store,
            groups: &requests,
            limits,
        };
        let care = leased();

        let relay = Relay {
            leases: scheduler.databases().control,
            databases: scheduler.databases(),
            owner: &self.owner,
            pace: leased().pace,
            standby: Duration::from_millis(whole(self.settings.relay.standby)),
            backoff: [
                self.settings.relay.backoff,
                self.settings.relay.backoff_at_most,
            ]
            .map(|ms| Duration::from_millis(whole(ms))),
            sources: self.relayed(&contexts),
        };

        let spoke = [(); 2].map(|()| Cell::new(Some(Instant::now())));
        let [groups_spoke, jobs_spoke] = &spoke;
        let driven = async |verb: &str, lines: &str, spoke: &Cell<_>, told: &dyn Fn(&str)| {
            let told = |line: &str| {
                spoke.set(Some(Instant::now()));
                told(line);
            };
            scheduler.driven(verb, lines, stop.subscribe(), told).await;
            spoke.set(None);
            match stop.send_replace(true) {
                true => Ok(()),
                false => Err(()),
            }
        };
        let members = groups.iter().flat_map(|(_, of)| &of.group.members);
        let turns = crate::turns::Turns::new(members.collect(), telemetry::event_to_turn);
        let hear_groups = |line: &str| {
            turns.hear(line, since_epoch());
            self.hear_group(line);
        };
        let look = |source: &str, commits: &[Commit]| {
            scheduler.look(source);
            turns.told(source, commits, since_epoch());
        };
        let hear_jobs = |line: &str| hear_job(line, config);
        let jobs = self.jobs(scheduler.jobs.names());
        let tables = contexts.iter().map(|(context, address)| {
            let checkpoints = checkpoints(&groups, context);
            (*context, (*address, checkpoints))
        });
        let tables: Vec<(&str, Tables<'_>)> = tables
            .filter(|(_, (_, checkpoints))| !checkpoints.is_empty())
            .collect();
        let compact = async |(address, checkpoints): &Tables<'_>, goes_on: &dyn Fn() -> bool| {
            let upkeep = Upkeep::new(*address).ok_or(Cause::Refused)?;
            upkeep.compact(checkpoints, goes_on).await
        };
        let forget = async |(address, _): &Tables<'_>| {
            let upkeep = Upkeep::new(*address).ok_or(Cause::Refused)?;
            upkeep.forget().await
        };
        let refunds = async {
            let payments = contexts.iter().find(|(context, _)| *context == "payments");
            if let Some(payments) = payments.and_then(|(_, address)| Upkeep::new(*address)) {
                let environment = self.settings.deployment.name();
                let unread = telemetry::refunds_unread;
                care::refunds(&payments, environment, stop.subscribe(), unread).await;
            }
        };
        let names: Vec<&str> = scheduler.jobs.names().collect();
        let lateness = care::lateness(
            async || scheduler.databases().control.late(&names).await,
            self.settings.deployment.name(),
            stop.subscribe(),
            telemetry::late_jobs,
        );
        self.passes.export(since_epoch);
        let count = self.settings.operations.runners;
        let working = async {
            let (groups_ended, jobs_ended, (), (), (), (), ()) = tokio::join!(
                driven("schedule.run", &lines, groups_spoke, &hear_groups),
                driven("jobs.run", &jobs, jobs_spoke, &hear_jobs),
                runners.serve(
                    usize::try_from(whole(count)).unwrap_or(1),
                    stop.subscribe(),
                    &telemetry::worked
                ),
                care::upkeep(&care, stop.subscribe(), &tables, compact, forget),
                refunds,
                lateness,
                relay.serve(stop.subscribe(), look),
            );
            groups_ended.and(jobs_ended)
        };
        tokio::select! {
            ended = working => ended,
            () = silence(&spoke) => {
                // Its passes end here as in a worker that died: what they had not committed is undone.
                telemetry::silent();
                stop.send_replace(true);
                Err(())
            }
        }
    }

    /// What the wake relay listens to, unless it is off: every context that it reads in the TypeScript
    /// worker too, as far as a group here has to do with it.
    fn relayed(&self, contexts: &[(&'static str, Address<'_>)]) -> Vec<Source<'_>> {
        let listeners = &self.settings.databases.listeners;
        let sources = known::relayed().filter(|name| {
            let is_hosted = contexts.iter().any(|(context, _)| context == name);
            self.settings.relay.is_on && is_hosted
        });
        let sources = sources.map(|name| Source {
            name,
            listener: listeners
                .iter()
                .find(|named| named.context == name)
                .map(|named| named.url.as_str()),
        });
        sources.collect()
    }

    fn limits(&self) -> Limits {
        let of = |ms: f64| Duration::from_millis(whole(ms));
        let (pace, set) = (self.settings.pace, self.settings.operations);
        Limits {
            claim: of(pace.lease) * 4,
            renew: of(pace.renewal),
            retry: of(set.limit),
            rebuild: of(set.rebuild_limit),
            attempts: i32::try_from(whole(set.attempts)).unwrap_or(i32::MAX),
            first_wait: of(set.backoff),
            longest_wait: of(set.backoff_at_most),
            patience: of(set.lease_wait),
        }
    }

    /// The lines that start the schedule of these jobs.
    fn jobs(&self, names: impl Iterator<Item = &'static str>) -> String {
        let pace = self.settings.pace;
        let start = json!({ "start": {
            "pollMs": whole(pace.poll),
            "leaseTtlMs": whole(pace.lease),
            "leaseRenewMs": whole(pace.renewal),
        } });
        let jobs = names.map(|name| json!({ "job": name }));
        jobs.chain([start])
            .map(|line| format!("{line}\n"))
            .collect()
    }

    fn hear_group(&self, line: &str) {
        let said = match line {
            "started" => Some(Said::Started(Of::Groups)),
            line => {
                let now = || append::now().unwrap_or_default();
                self.passes.hear(line, since_epoch());
                match self.heard.borrow_mut().group(line, now) {
                    Some(said) => said,
                    None => return telemetry::refused_group(line),
                }
            }
        };
        said.iter().for_each(telemetry::said);
    }
}

impl Sources for Databases<'_> {
    async fn listen(&self, url: &str, heard: &dyn Fn(&[Commit])) -> Failure {
        wakes::listen(url, heard).await
    }

    async fn end(&self, source: &str) -> Result<Option<i64>, Failure> {
        self.head(source, PATIENCE).await
    }

    async fn keep(
        &self,
        lease: &WorkerLeaseRow,
        source: &str,
        position: i64,
    ) -> Result<bool, Failure> {
        self.control.keep_cursor(lease, source, position).await
    }
}

/// Nothing else of the host goes on without this.
pub async fn until_over(
    stop: &watch::Sender<bool>,
    work: impl Future<Output = Result<(), ()>>,
) -> Result<(), ()> {
    let done = work.await;
    stop.send_replace(true);
    done
}

/// Ends once one of the schedules under way has said nothing for too long.
async fn silence(spoke: &[Cell<Option<Instant>>]) {
    loop {
        let last = spoke.iter().filter_map(Cell::get).min();
        let limit = last.unwrap_or_else(Instant::now) + SILENT_LIMIT;
        if last.is_some() && Instant::now() >= limit {
            return;
        }
        sleep_until(limit).await;
    }
}

fn hear_job(line: &str, config: &Config) {
    if line == "started" {
        return telemetry::said(&Said::Started(Of::Jobs));
    }
    let interval = |name: &str| {
        let job = config.jobs.iter().find(|job| job.job.name() == name)?;
        Some(job.interval_ms)
    };
    match heard::job(line, interval) {
        Some(said) => said.iter().for_each(telemetry::said),
        None => telemetry::refused_job(line),
    }
}

/// Where a context's tables are, and the checkpoints of the groups that write it.
type Tables<'a> = (Address<'a>, Vec<&'a str>);

/// Those of the groups that write a context.
fn checkpoints<'g>(groups: &'g [(usize, Scheduled)], context: &str) -> Vec<&'g str> {
    let groups = groups.iter().map(|(_, scheduled)| &scheduled.group);
    let members = groups.filter(|group| group.context == context);
    let members = members.flat_map(|group| &group.members);
    members.map(|member| member.checkpoint).collect()
}

impl chase_sets_worker_front::Worker for Program {
    fn unverified(&self) -> Option<Unverified> {
        self.heard.borrow().unverified()
    }

    fn status(&self) -> Map<String, Value> {
        let heard = self.heard.borrow();
        let group = |name: &str| json!({ "mode": "native", "confirmed": heard.is_confirmed(name) });
        let groups = self.settings.groups.iter();
        let groups: Value = groups.map(|name| (name.clone(), group(name))).collect();
        let jobs = self.settings.jobs.iter();
        let jobs: Value = jobs
            .map(|name| (name.clone(), json!({ "mode": "native" })))
            .collect();
        let mut category = group("category");
        category["running"] = self.hosts.get().into();
        category["restarts"] = self.restarts.into();
        Map::from_iter([
            (
                "runtimeProfile".into(),
                profile(self.settings.profile).into(),
            ),
            ("workerKind".into(), KIND.into()),
            ("runtime".into(), "native".into()),
            ("discoveryCategoryHost".into(), category),
            ("discoverySearchHost".into(), group("search")),
            ("discoveryPickerHost".into(), json!({ "mode": "native" })),
            ("nativeProjectionGroups".into(), groups),
            ("nativeJobs".into(), jobs),
            ("nativeIdleCheck".into(), json!({ "mode": "native" })),
            (
                "nativeScheduler".into(),
                json!({
                    "mode": "native",
                    "turns": word(self.settings.turns),
                    "turning": heard.turning(),
                    "jobs": true,
                    "wakes": "told",
                }),
            ),
            ("nativeProjectionRecovery".into(), heard.health()),
        ])
    }

    fn heartbeat(&self) -> Map<String, Value> {
        Map::from_iter([
            (
                "runtimeProfile".into(),
                profile(self.settings.profile).into(),
            ),
            ("runtime".into(), "native".into()),
            ("consumedEventTypes".into(), known::consumed().clone()),
        ])
    }
}

fn word(turns: Turns) -> &'static str {
    match turns {
        Turns::One => "one",
        Turns::Small => "small",
        Turns::Any => "any",
    }
}

fn profile(profile: Profile) -> &'static str {
    match profile {
        Profile::Landing => "landing",
        Profile::Proof => "proof",
        Profile::Public => "public",
    }
}

/// The whole milliseconds or the count in a setting, which is above zero.
fn whole(number: f64) -> u64 {
    (number as u64).max(1)
}

/// As the TypeScript worker names itself: no two that live at once have one name.
fn named() -> String {
    format!(
        "{KIND}-{}-{}",
        std::process::id(),
        base36(since_epoch().as_millis())
    )
}

fn since_epoch() -> Duration {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
}

fn base36(mut number: u128) -> String {
    let mut digits = Vec::new();
    loop {
        digits.push(b"0123456789abcdefghijklmnopqrstuvwxyz"[(number % 36) as usize]);
        number /= 36;
        if number == 0 {
            break;
        }
    }
    digits
        .iter()
        .rev()
        .map(|digit| char::from(*digit))
        .collect()
}

/// A directory for the host's sockets that only this process's user can open. It goes with this.
pub struct Sockets(PathBuf);

impl Sockets {
    pub fn new() -> io::Result<Self> {
        let name = format!(
            "chase-sets-{}-{}",
            std::process::id(),
            base36(since_epoch().as_millis())
        );
        let path = std::env::temp_dir().join(name);
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&path)?;
        Ok(Self(path))
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Sockets {
    fn drop(&mut self) {
        // The host has removed what it put there. What another one left is not this one's.
        let _ = fs::remove_dir(&self.0);
    }
}

#[cfg(all(test, unix))]
#[path = "program_tests.rs"]
mod tests;
