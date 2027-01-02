//! `chase-sets-platform-api workers-stopped -- <command>`: runs a command while no worker does, for the Job that
//! prepares a release. It follows `bootstrap-quiesce.mjs` in the mode `helm-hook`.
//! README.md says what differs.
//!
//! The worker has to come back whatever happens, so whatever this changes carries its owner's name, and only that
//! owner takes it back. The log can be public: a line holds names, counts and statuses, never an answer or a token.

mod cluster;
#[cfg(test)]
mod tests;

use cluster::{Cluster, Deployment, Patched, Refused};
use std::{
    path::Path,
    time::{Duration, Instant},
};
use tokio::{
    process::{Child, Command},
    sync::watch,
    time::sleep,
};

/// The argument that asks for this in place of the host.
pub const COMMAND: &str = "workers-stopped";
const MARK: &str = "[workers-stopped]";
/// Where Kubernetes puts what a pod may ask with.
const ACCOUNT: &str = "/var/run/secrets/kubernetes.io/serviceaccount";

const MODE: &str = "CHASE_SETS_QUIESCE_MODE";
const OWNER: &str = "CHASE_SETS_QUIESCE_OWNER";
const DEPLOYMENTS: &str = "CHASE_SETS_QUIESCE_DEPLOYMENTS";
const PATIENCE: &str = "CHASE_SETS_QUIESCE_TIMEOUT_SECONDS";
const LONGEST: &str = "CHASE_SETS_BOOTSTRAP_COMMAND_TIMEOUT_SECONDS";
const PAUSE: &str = "CHASE_SETS_QUIESCE_POLL_INTERVAL_MS";
const AFTER_FAILURE: &str = "CHASE_SETS_QUIESCE_RESTORE_ON_FAILURE";
const AFTER_SUCCESS: &str = "CHASE_SETS_QUIESCE_RESTORE_ON_SUCCESS";
const MAY_LACK: &str = "CHASE_SETS_QUIESCE_IGNORE_MISSING_DEPLOYMENTS";
/// What the command is told: the deployments of which no pod is left.
const GONE: &str = "CHASE_SETS_QUIESCED_DEPLOYMENTS";

/// As `timeout` and the TypeScript say it.
const TOO_LONG: u8 = 124;
/// As a shell says that a process ended by SIGTERM.
const STOPPED: u8 = 143;
/// How often the worker is given back before this gives up.
const TRIES: usize = 3;

/// Whether somebody asked this process to stop.
#[derive(Clone)]
pub struct Stop(watch::Receiver<bool>);

impl Stop {
    /// From the signals Kubernetes and a terminal send. They are listened for when this returns: a process that
    /// cannot hear them must not stop a worker.
    pub fn from_signals() -> std::io::Result<Self> {
        let (tell, told) = watch::channel(false);
        let asked = asked_to_stop()?;
        tokio::spawn(async move {
            asked.await;
            let _ = tell.send(true);
        });
        Ok(Self(told))
    }

    async fn came(&self) {
        let mut told = self.0.clone();
        if told.wait_for(|is_told| *is_told).await.is_err() {
            std::future::pending::<()>().await;
        }
    }

    fn is_here(&self) -> bool {
        *self.0.borrow()
    }
}

#[cfg(unix)]
fn asked_to_stop() -> std::io::Result<impl Future<Output = ()> + Send + 'static> {
    use tokio::signal::unix::{SignalKind, signal};
    let (mut ended, mut interrupted) = (
        signal(SignalKind::terminate())?,
        signal(SignalKind::interrupt())?,
    );
    Ok(async move {
        tokio::select! {
            _ = ended.recv() => {}
            _ = interrupted.recv() => {}
        }
    })
}

#[cfg(not(unix))]
fn asked_to_stop() -> std::io::Result<impl Future<Output = ()> + Send + 'static> {
    let mut interrupted = tokio::signal::windows::ctrl_c()?;
    Ok(async move {
        let _ = interrupted.recv().await;
    })
}

#[derive(Debug)]
struct Options {
    owner: String,
    deployments: Vec<String>,
    command: Vec<String>,
    /// For the worker to go, and to come back.
    patience: Duration,
    /// For the command. None where it may take as long as it likes.
    longest: Option<Duration>,
    pause: Duration,
    after_failure: bool,
    after_success: bool,
    may_lack: bool,
}

impl Options {
    /// `parseQuiesceOptions` and `validateOptions`.
    fn read(
        arguments: &[String],
        setting: impl Fn(&str) -> Option<String>,
    ) -> Result<Self, String> {
        let setting = |name: &str| setting(name).filter(|value| !value.trim().is_empty());
        let number = |name: &str, usual: u64| match setting(name) {
            None => Ok(usual),
            Some(value) => {
                let number = value.trim().parse::<u64>();
                number.map_err(|_| format!("{name} is not a whole number"))
            }
        };
        if setting(MODE).is_some_and(|mode| mode != "helm-hook") {
            return Err(format!(
                "{MODE} is not helm-hook, and the TypeScript does the others"
            ));
        }
        let owner = setting(OWNER).unwrap_or_default();
        if owner
            .strip_prefix("helm-hook:")
            .is_none_or(|pod| pod.is_empty())
        {
            return Err(format!("{OWNER} is not helm-hook:<pod>"));
        }
        let deployments = setting(DEPLOYMENTS).unwrap_or_default();
        let deployments: Vec<_> = deployments
            .split(',')
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_owned)
            .collect();
        if deployments.is_empty() {
            return Err(format!("{DEPLOYMENTS} names no deployment"));
        }
        let command = match arguments {
            [separator, command @ ..] if separator == "--" && !command.is_empty() => command,
            _ => return Err(format!("usage: {COMMAND} -- <command>")),
        };
        let longest = Duration::from_secs(number(LONGEST, 780)?);
        Ok(Self {
            owner,
            deployments,
            command: command.to_vec(),
            patience: Duration::from_secs(number(PATIENCE, 300)?),
            longest: (!longest.is_zero()).then_some(longest),
            pause: Duration::from_millis(number(PAUSE, 2_000)?),
            after_failure: setting(AFTER_FAILURE).is_none_or(|value| value != "false"),
            after_success: setting(AFTER_SUCCESS).is_some_and(|value| value == "true"),
            may_lack: setting(MAY_LACK).is_none_or(|value| value != "false"),
        })
    }
}

impl Options {
    /// For the command, after so long a time before it. The Job's own deadline reckons with one `patience` there, so
    /// what goes beyond that is taken from the command.
    fn longest_after(&self, before: Duration) -> Option<Duration> {
        let late = before.saturating_sub(self.patience);
        self.longest.map(|longest| longest.saturating_sub(late))
    }
}

/// Why the command did not come to its end.
#[derive(Debug)]
enum End {
    Stopped,
    Failed(String),
}

impl From<Refused> for End {
    fn from(refused: Refused) -> Self {
        Self::Failed(refused.to_string())
    }
}

/// A deployment this has asked to go to none, or was about to.
struct Lowered<'a> {
    name: &'a str,
    /// How many it ran before.
    before: u64,
    /// Whether KEDA decides how many it runs. None while nobody knows.
    is_scaled: Option<bool>,
}

/// The exit code: that of the command, where there was one.
pub async fn run(
    arguments: &[String],
    setting: impl Fn(&str) -> Option<String>,
    stop: Stop,
    say: impl Fn(String),
) -> u8 {
    let say = |line: &str| say(format!("{MARK} {line}"));
    let options = Options::read(arguments, &setting);
    let ready = options.and_then(|options| {
        let cluster = Cluster::around(&setting, Path::new(ACCOUNT))?;
        Ok((options, cluster))
    });
    match ready {
        Ok((options, cluster)) => held(&options, &cluster, &stop, &say).await,
        Err(why) => {
            say(&format!("refused: {why}."));
            1
        }
    }
}

/// Runs the command while the workers are gone, and lets them come back after every end of it.
async fn held(options: &Options, cluster: &Cluster, stop: &Stop, say: &impl Fn(&str)) -> u8 {
    let mut lowered = Vec::new();
    let code = match work(options, cluster, stop, say, &mut lowered).await {
        Ok(code) => code,
        Err(End::Stopped) => {
            say("asked to stop");
            STOPPED
        }
        Err(End::Failed(why)) => {
            say(&format!("failed: {why}."));
            1
        }
    };
    let gives_counts = if code == 0 {
        options.after_success
    } else {
        options.after_failure
    };
    let is_back = give_back(options, cluster, stop, say, &lowered, gives_counts).await;
    match code {
        0 if is_back => {
            say("the command is done, and the rollout may go on");
            0
        }
        0 => 1,
        code => {
            say(&format!("ends with {code}"));
            code
        }
    }
}

async fn work<'a>(
    options: &'a Options,
    cluster: &Cluster,
    stop: &Stop,
    say: &impl Fn(&str),
    lowered: &mut Vec<Lowered<'a>>,
) -> Result<u8, End> {
    let begun = Instant::now();
    let mut found = Vec::new();
    for name in &options.deployments {
        let deadline = begun + options.patience;
        let looked = look(options, stop, say, deadline, || cluster.deployment(name));
        match looked.await? {
            Some(deployment) => found.push((name.as_str(), deployment)),
            None if options.may_lack => say(&format!(
                "there is no deployment {name}, so it has no worker to stop"
            )),
            None => return Err(End::Failed(format!("there is no deployment {name}"))),
        }
    }

    for (name, deployment) in &found {
        if stop.is_here() {
            return Err(End::Stopped);
        }
        say(&format!("stopping {name}"));
        // Written down before anything is asked: an answer that is lost may still have been a yes.
        lowered.push(Lowered {
            name,
            before: deployment.before(),
            is_scaled: None,
        });
        let is_scaled = cluster.pause(name, &options.owner).await?;
        if let Some(last) = lowered.last_mut() {
            last.is_scaled = Some(is_scaled);
        }
        if is_scaled {
            cluster.scale_to_none(name).await?;
        } else {
            say(&format!("KEDA does not scale {name}"));
            cluster.lower(name, &options.owner, deployment).await?;
        }
    }

    let deadline = Instant::now() + options.patience;
    for (name, _) in &found {
        let is_none =
            |deployment: &Deployment| deployment.running == 0 && deployment.available == 0;
        reaches(options, cluster, stop, say, name, "no replicas", is_none).await?;
    }

    // A deployment stops counting a pod that is on its way out, so only an empty list shows that every process
    // has ended. One that is still there does not fail the command: it is only not told that the worker is gone.
    let mut gone = Vec::new();
    for name in &options.deployments {
        let is_gone = match found.iter().any(|(known, _)| known == name) {
            false => true,
            true => match has_no_pods(options, cluster, stop, say, name, deadline).await {
                Ok(is_gone) => is_gone,
                Err(End::Stopped) => return Err(End::Stopped),
                Err(End::Failed(why)) => {
                    say(&format!("the pods of {name} cannot be listed: {why}"));
                    false
                }
            },
        };
        if is_gone {
            gone.push(name.as_str());
        } else {
            say(&format!(
                "pods of {name} may still run, and the command is not told that they are gone"
            ));
        }
    }
    if stop.is_here() {
        return Err(End::Stopped);
    }
    let longest = options.longest_after(begun.elapsed());
    command(options, &gone.join(","), longest, stop, say).await
}

/// Asks Kubernetes something that changes nothing, and again where it did not get to the question: a node that
/// has just begun may not reach it at once. An answer or a refusal stands. A change is never asked for through this.
async fn look<T, F>(
    options: &Options,
    stop: &Stop,
    say: &impl Fn(&str),
    deadline: Instant,
    mut ask: impl FnMut() -> F,
) -> Result<T, End>
where
    F: Future<Output = Result<T, Refused>>,
{
    loop {
        let answer = tokio::select! {
            biased;
            answer = ask() => answer,
            () = stop.came() => return Err(End::Stopped),
        };
        match answer {
            Ok(answer) => return Ok(answer),
            Err(refused) if refused.may_pass() && Instant::now() + options.pause < deadline => {
                say(&format!("{refused}, and is asked again"));
            }
            Err(refused) => return Err(refused.into()),
        }
        rest(options.pause, stop).await?;
    }
}

async fn rest(pause: Duration, stop: &Stop) -> Result<(), End> {
    tokio::select! {
        () = stop.came() => Err(End::Stopped),
        () = sleep(pause) => Ok(()),
    }
}

/// Waits until a deployment is as it should be.
async fn reaches(
    options: &Options,
    cluster: &Cluster,
    stop: &Stop,
    say: &impl Fn(&str),
    name: &str,
    what: &str,
    is_there: impl Fn(&Deployment) -> bool,
) -> Result<(), End> {
    let deadline = Instant::now() + options.patience;
    loop {
        let looked = look(options, stop, say, deadline, || cluster.deployment(name));
        match looked.await? {
            Some(deployment) if is_there(&deployment) => return Ok(()),
            Some(_) => {}
            None => return Err(End::Failed(format!("{name} is not there any more"))),
        }
        if Instant::now() >= deadline {
            return Err(End::Failed(format!("{name} did not reach {what} in time")));
        }
        rest(options.pause, stop).await?;
    }
}

async fn has_no_pods(
    options: &Options,
    cluster: &Cluster,
    stop: &Stop,
    say: &impl Fn(&str),
    name: &str,
    deadline: Instant,
) -> Result<bool, End> {
    let labels = look(options, stop, say, deadline, || cluster.deployment(name)).await?;
    let labels = labels.map(|deployment| deployment.labels);
    let Some(labels) = labels.filter(|labels| !labels.is_empty()) else {
        return Err(End::Failed(format!("{name} selects its pods by no label")));
    };
    loop {
        if look(options, stop, say, deadline, || cluster.pods(&labels)).await? == 0 {
            return Ok(true);
        }
        if Instant::now() >= deadline {
            return Ok(false);
        }
        rest(options.pause, stop).await?;
    }
}

/// Runs the command in a process group of its own, so that what it started ends with it.
async fn command(
    options: &Options,
    gone: &str,
    longest: Option<Duration>,
    stop: &Stop,
    say: &impl Fn(&str),
) -> Result<u8, End> {
    let [program, arguments @ ..] = options.command.as_slice() else {
        return Err(End::Failed("there is no command".into()));
    };
    let mut command = Command::new(program);
    command.args(arguments).env(GONE, gone).kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    let started = command.spawn();
    let mut child = started
        .map_err(|error| End::Failed(format!("the command did not start: {}", error.kind())))?;
    let too_long = async {
        match longest {
            Some(longest) => sleep(longest).await,
            None => std::future::pending().await,
        }
    };
    tokio::select! {
        ended = child.wait() => {
            let ended = ended.map_err(|error| {
                End::Failed(format!("the command was lost: {}", error.kind()))
            })?;
            // One that a signal ended has no code.
            Ok(ended.code().and_then(|code| u8::try_from(code).ok()).unwrap_or(1))
        }
        () = stop.came() => {
            end(&mut child).await;
            Err(End::Stopped)
        }
        () = too_long => {
            say("the command took too long and is ended");
            end(&mut child).await;
            Ok(TOO_LONG)
        }
    }
}

async fn end(child: &mut Child) {
    #[cfg(unix)]
    {
        use rustix::process::{Pid, Signal, kill_process_group};
        // The command has not been waited for, so the number is still its own.
        let group = child.id().and_then(|id| i32::try_from(id).ok());
        if let Some(group) = group.and_then(Pid::from_raw) {
            let _ = kill_process_group(group, Signal::KILL);
        }
    }
    let _ = child.kill().await;
}

/// Lets every worker come back that this has stopped, and nobody else since. Whether that worked.
async fn give_back(
    options: &Options,
    cluster: &Cluster,
    stop: &Stop,
    say: &impl Fn(&str),
    lowered: &[Lowered<'_>],
    gives_counts: bool,
) -> bool {
    let mut is_back = true;
    let mut raised = Vec::new();
    for one in lowered {
        let (name, owner) = (one.name, options.owner.as_str());
        if one.is_scaled != Some(false) {
            let resumed = again(options.pause, || cluster.resume(name, owner)).await;
            match resumed {
                Ok(Patched::Done) => say(&format!("KEDA scales {name} again")),
                Ok(Patched::NotMine) => {
                    say(&format!("the pause of {name} is no longer this run's"))
                }
                // KEDA had it a moment ago, unless its answer to the pause was lost.
                Ok(Patched::Missing) if one.is_scaled == Some(true) => say(&format!(
                    "KEDA does not scale {name} any more, and it stays at none until its count is set"
                )),
                Ok(Patched::Missing) => {}
                Err(refused) => {
                    is_back = false;
                    say(&format!("{name} is still paused: {refused}"));
                }
            }
        }
        if one.is_scaled == Some(false) {
            let count = one.before;
            if gives_counts && count > 0 {
                match again(options.pause, || cluster.raise(name, owner, count)).await {
                    Ok(Patched::Done) => {
                        say(&format!("{name} goes back to {count}"));
                        raised.push((name, count));
                        continue;
                    }
                    Ok(_) => say(&format!(
                        "{name} was changed by somebody else, and stays as it is"
                    )),
                    Err(refused) => {
                        is_back = false;
                        say(&format!("{name} did not go back to {count}: {refused}"));
                        // The note of how many it ran stays for the next run.
                        continue;
                    }
                }
            }
            // The rollout sets the count. Without the note, no later run can take this one's for its own.
            let forgotten = again(options.pause, || cluster.forget(name, owner)).await;
            if let Err(refused) = forgotten {
                say(&format!("{name} keeps the note of this run: {refused}"));
            }
        }
    }
    for (name, count) in raised {
        let is_there = |deployment: &Deployment| deployment.ready >= count;
        match reaches(options, cluster, stop, say, name, "its replicas", is_there).await {
            Ok(()) => {}
            // Asked to stop: the count is set, and nobody has to watch it.
            Err(End::Stopped) => break,
            Err(End::Failed(why)) => {
                is_back = false;
                say(&format!("{why}."));
            }
        }
    }
    is_back
}

async fn again<T, F>(pause: Duration, mut ask: impl FnMut() -> F) -> Result<T, Refused>
where
    F: Future<Output = Result<T, Refused>>,
{
    for _ in 1..TRIES {
        if let Ok(answer) = ask().await {
            return Ok(answer);
        }
        // A stop does not cut this short: the worker has to come back.
        sleep(pause).await;
    }
    ask().await
}
