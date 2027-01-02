//! One pass of the job on Catalog's database (`processScheduledRefresh`).
use crate::{
    cadence::{RECONCILE, cadences},
    http::Providers,
    profile::{self, Asking, Row},
    rollout::Rollout,
    text,
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{
    Handler,
    append::{Context, now},
    job::Schedule,
    steps::{Fault, Steps, Tally, run_steps_fenced},
};
use std::{num::NonZeroU32, sync::OnceLock, time::Duration};
use tokio_postgres::types::{FromSql, ToSql};

mod asked;
pub mod extension;
mod keeping;
mod reading;
#[cfg(test)]
mod tests;

pub use asked::{Order, Ran, run_now};

const CATALOG: &str = "catalog";

/// How long one provider's lists may take together. What they say is then still kept and
/// recorded before the pass times out.
const READING: Duration = Duration::from_secs(40);
/// Nothing more of a list is stored once a pass has run this long.
const KEEPING: Duration = Duration::from_secs(60);

/// The longest reason a run records, in characters.
const REASON: usize = 1_000;

/// Refreshes what the providers list. Public so the host's registry reads its schedule.
pub struct ScopeRefresh;

impl ScopeRefresh {
    pub const SCHEDULE: Schedule = Schedule {
        name: "catalog.provider-scope-refresh",
        target: CATALOG,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(70),
    };
}

/// The provider `claimDueProviderRefreshes` would claim: the one that is due the longest.
const DUE: &str = "SELECT provider_key
     FROM catalog_provider_refresh_schedule
     WHERE schedule_enabled = true
       AND manual_only = false
       AND paused = false
       AND (next_run_at IS NULL OR next_run_at <= $1::text::timestamptz)
     ORDER BY next_run_at NULLS FIRST, provider_key
     LIMIT 1";
/// `claimDueProviderRefreshes` of that provider.
const CLAIM: &str = "UPDATE catalog_provider_refresh_schedule
     SET next_run_at = $1::text::timestamptz + make_interval(secs => interval_ms / 1000.0),
         last_run_started_at = $1::text::timestamptz,
         updated_at = now()
     WHERE schedule_enabled = true
       AND manual_only = false
       AND paused = false
       AND (next_run_at IS NULL OR next_run_at <= $1::text::timestamptz)
       AND provider_key = $2";
/// `listProfileVersions` of one provider, as far as discovery reads them.
const PROFILES: &str =
    "SELECT profile_key, profile_version, COALESCE(ingestion_unit_key, ''), profile_json::text
     FROM catalog_provider_integration_profile_versions
     WHERE provider_key = $1 AND active = true AND lifecycle = 'active'
     ORDER BY profile_version DESC, profile_key ASC";
/// Whether the send ledger would answer `unarmed` (`createPostgresProviderSendLedger`).
const UNARMED: &str = "SELECT count(*) = 1 AND bool_and(window_id IS NULL)
       AND NOT EXISTS (SELECT FROM catalog_provider_send_windows)
     FROM catalog_provider_send_authority WHERE singleton = true";
/// `recordProviderRefreshRun`, of the turn that began at `$6` only.
const RECORD: &str = "UPDATE catalog_provider_refresh_schedule
     SET last_run_completed_at = $2::text::timestamptz,
         last_run_status = $3,
         last_run_observation_count = $4,
         last_run_error = $5,
         last_run_triggered_by = $7,
         updated_at = now()
     WHERE provider_key = $1 AND last_run_started_at = $6::text::timestamptz";
/// Makes a provider due again whose turn was cut short.
const GIVE_BACK: &str = "UPDATE catalog_provider_refresh_schedule
     SET next_run_at = last_run_started_at,
         updated_at = now()
     WHERE provider_key = $1 AND last_run_started_at = $2::text::timestamptz";

/// The settings that stop a question to a provider.
pub use crate::rollout::SETTINGS as STOPS;
/// The setting that lets a send window be armed.
pub const WINDOWS: &str = "CATALOG_PROVIDER_SEND_WINDOW_ENABLED";
const ENVIRONMENT: &str = "DEPLOYMENT_ENVIRONMENT";

/// What the worker's environment says about asking providers.
pub struct Settings {
    rollout: Rollout,
    /// Whether a send window may be armed here, during which each request is counted.
    windows: bool,
    providers: Providers,
}

impl Settings {
    /// Reads the variables the incumbent reads. A test names a `stand_in` on this machine
    /// that answers for every provider.
    ///
    /// An error names the one that cannot be read. The incumbent refuses it too.
    pub fn read(
        variable: impl Fn(&str) -> Option<String>,
        stand_in: Option<&str>,
    ) -> Result<Self, &'static str> {
        let stops = STOPS.map(&variable);
        let staging = || variable(ENVIRONMENT).as_deref() == Some("staging");
        Ok(Self {
            rollout: Rollout::read(stops.each_ref().map(Option::as_deref))?,
            windows: match variable(WINDOWS).as_deref() {
                None | Some("false") => false,
                Some("true") if staging() => true,
                Some(_) => return Err(WINDOWS),
            },
            providers: Providers::new(stand_in).ok_or("stand-in")?,
        })
    }

    /// Reads at most `bytes` of a list, for a process with less room than a worker.
    pub fn with_lists_of(mut self, bytes: usize) -> Self {
        self.providers = self.providers.with_lists_of(bytes);
        self
    }
}

static SETTINGS: OnceLock<Settings> = OnceLock::new();

/// Names the settings once, before the first pass. False if they were named already.
pub fn keep(settings: Settings) -> bool {
    SETTINGS.set(settings).is_ok()
}

/// One leased pass of `catalog.provider-scope-refresh`, after the host has named the
/// settings.
///
/// A pass takes the turn of one provider, so that a worker holds the lists of one at a time.
/// The others that are due stay so for later passes.
///
/// Of the pass it returns, `due` is 1 where it was a provider's turn, `ran` where it was
/// done with it and `acted` where it kept its lists. `failed` names it otherwise; why is
/// on its schedule row.
pub async fn run_scope_refresh(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let settings = SETTINGS.get().ok_or(Error::Session)?;
    let sweep = async |steps: &mut Steps<'_>| {
        let (pass, due, counted) = steps
            .on(CATALOG, async |handler: &mut Handler<'_>| {
                reconcile(handler).await?;
                let pass = Pass {
                    scan: handler.mint("job").await?,
                    began: now()?,
                    by: "schedule".into(),
                    context: None,
                };
                let due = turn(handler, &pass).await?;
                Ok((pass, due, counted(handler, settings).await?))
            })
            .await?;
        let mut done = Tally::of(usize::from(due.is_some()));
        if counted && due.is_some() {
            let waits = Fault::Failed("in-force".into());
            done.count("provider-send-window", Err(waits))?;
            return Ok(done.into());
        }
        if let Some(provider) = &due {
            done.count(provider, refresh(steps, settings, &pass, provider).await)?;
        }
        Ok(done.into())
    };
    run_steps_fenced(
        &ScopeRefresh::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        sweep,
    )
    .await
}

/// Where a run is kept: on Catalog's database, a transaction at a time.
#[expect(async_fn_in_trait, reason = "each caller knows its own future")]
pub trait Place {
    /// Commits only what succeeded.
    async fn on<T>(
        &mut self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error>;

    /// `on` for what has to be recorded whatever became of the run.
    async fn settle<T>(
        &mut self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error>;

    /// How long it has run.
    fn elapsed(&self) -> Duration;
}

impl Place for Steps<'_> {
    async fn on<T>(
        &mut self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        Steps::on(self, CATALOG, work).await
    }

    async fn settle<T>(
        &mut self,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        Steps::settle(self, CATALOG, work).await
    }

    fn elapsed(&self) -> Duration {
        Steps::elapsed(self)
    }
}

/// What a pass stores with everything it reads.
struct Pass {
    /// `scanId`.
    scan: String,
    /// When it began, which also names the turns it takes.
    began: String,
    /// `triggeredBy`
    by: String,
    /// Who asked for it. The worker stores as the system.
    context: Option<Context>,
}

/// What was kept of a provider's lists.
#[derive(Clone, Copy, Default)]
pub struct Count {
    pub options: i32,
    /// Those nobody had seen before.
    pub new: i32,
    /// The mappings that were proposed for them.
    pub proposed: i32,
}

/// Why a provider's lists were not all kept.
enum Stop {
    /// For a reason its run records.
    Failed(String),
    OutOfTime,
    Database(Error),
}

impl From<Error> for Stop {
    fn from(error: Error) -> Self {
        Self::Database(error)
    }
}

impl From<Stop> for Fault {
    fn from(stop: Stop) -> Self {
        match stop {
            Stop::Failed(_) => Self::Failed("refresh-failed".into()),
            Stop::OutOfTime => Self::Failed("out-of-time".into()),
            Stop::Database(error) => error.into(),
        }
    }
}

impl Stop {
    /// What its run records.
    fn says(&self) -> Option<String> {
        reason(match self {
            Self::Failed(says) => says,
            Self::OutOfTime => {
                "The refresh ran out of time before everything the provider listed was stored. It goes on at the next pass."
            }
            Self::Database(Error::Handler) => {
                "Catalog's database refused what the provider listed."
            }
            Self::Database(Error::State) => {
                "What Catalog stored about the provider before could not be read."
            }
            Self::Database(_) => {
                "Catalog's database was not available while what the provider listed was stored."
            }
        })
    }
}

/// A reason as a row can hold it. None where it says nothing.
fn reason(says: &str) -> Option<String> {
    let says = says.chars().filter(|c| *c != '\0').take(REASON);
    text::filled(&says.collect::<String>()).map(str::to_owned)
}

/// One provider's turn (`refreshProvider`). True when its lists were kept.
async fn refresh(
    place: &mut impl Place,
    settings: &Settings,
    pass: &Pass,
    provider: &str,
) -> Result<bool, Fault> {
    let claimed = place
        .on(async |handler: &mut Handler<'_>| claim(handler, settings, pass, provider).await)
        .await?;
    let Some(asking) = claimed else {
        return Ok(false);
    };
    // Batches kept before a failure stay, so every run records how many options they were.
    let mut count = Count::default();
    let kept = carry_out(place, settings, pass, asking, &mut count).await;
    let came = match &kept {
        Ok(()) => Some(("succeeded", None)),
        // Its session cannot be used again.
        Err(Stop::Database(Error::Drain)) => return Err(Fault::Ends(Error::Drain)),
        // Whoever holds the lease now takes the turn again.
        Err(Stop::Database(Error::Lease)) => None,
        Err(stop) => Some(("failed", stop.says())),
    };
    let cut_short = matches!(kept, Err(Stop::OutOfTime | Stop::Database(Error::Lease)));
    let came = came.as_ref();
    let came = came.map(|(status, says)| (*status, count.options, says.as_deref()));
    end(place, pass, provider, (came, cut_short)).await?;
    kept.map(|()| true).map_err(Fault::from)
}

/// A turn's status, how many options it found, and why it failed.
type Came<'a> = (&'a str, i32, Option<&'a str>);

/// Records how a turn came out, and gives one back that was cut short.
async fn end(
    place: &mut impl Place,
    pass: &Pass,
    provider: &str,
    (came, cut_short): (Option<Came<'_>>, bool),
) -> Result<(), Error> {
    place
        .settle(async |handler: &mut Handler<'_>| {
            if let Some(came) = came {
                record(handler, pass, provider, came).await?;
            }
            if cut_short {
                let give_back = handler.prepare(GIVE_BACK).await?;
                let turn: [&(dyn ToSql + Sync); 2] = [&provider, &pass.began];
                handler.execute(&give_back, &turn).await?;
            }
            Ok(())
        })
        .await
}

/// Keeps what a provider lists, or says why it is asked nothing.
async fn carry_out(
    place: &mut impl Place,
    settings: &Settings,
    pass: &Pass,
    asking: Result<Asking, String>,
    count: &mut Count,
) -> Result<(), Stop> {
    let asking = asking.map_err(Stop::Failed)?;
    ask(place, settings, pass, asking, count).await
}

/// Asks a provider and keeps what it lists, counting it in `count`. Units an operator
/// stopped are left out, and fail the run once the others are kept.
async fn ask(
    place: &mut impl Place,
    settings: &Settings,
    pass: &Pass,
    asking: Asking,
    count: &mut Count,
) -> Result<(), Stop> {
    let left_out = asking.left_out();
    let listings = reading::read(place, settings, asking.questions).await?;
    keeping::keep(place, pass, &listings, count).await?;
    left_out.map_or(Ok(()), |says| Err(Stop::Failed(says)))
}

async fn reconcile(handler: &Handler<'_>) -> Result<(), Error> {
    let reconcile = handler.prepare(RECONCILE).await?;
    let (providers, scheduled, credits, intervals) = cadences();
    handler
        .execute(&reconcile, &[&providers, &scheduled, &credits, &intervals])
        .await
        .map(drop)
}

/// Whose turn it is. None where no provider is due.
async fn turn(handler: &Handler<'_>, pass: &Pass) -> Result<Option<String>, Error> {
    let due = handler.prepare(DUE).await?;
    let rows = handler.query(&due, &[&pass.began]).await?;
    rows.first().map(|row| get(row, 0)).transpose()
}

/// Whether a send window counts the requests that leave now, so that none may from here.
async fn counted(handler: &Handler<'_>, settings: &Settings) -> Result<bool, Error> {
    if !settings.windows {
        return Ok(false);
    }
    let unarmed = handler.prepare(UNARMED).await?;
    let rows = handler.query(&unarmed, &[]).await?;
    let row = rows.first().ok_or(Error::State)?;
    get::<bool>(row, 0).map(|unarmed| !unarmed)
}

/// Takes a provider's turn, with what it is asked or why it cannot be. None where there
/// is nothing to do: the turn was taken or put off meanwhile, a window was armed, or its
/// profiles list no scopes, which is recorded.
async fn claim(
    handler: &Handler<'_>,
    settings: &Settings,
    pass: &Pass,
    provider: &str,
) -> Result<Option<Result<Asking, String>>, Error> {
    if counted(handler, settings).await? {
        return Ok(None);
    }
    let claim = handler.prepare(CLAIM).await?;
    if handler.execute(&claim, &[&pass.began, &provider]).await? == 0 {
        return Ok(None);
    }
    let asking = questions(handler, settings, provider).await?;
    if asking.as_ref().is_ok_and(Asking::is_empty) {
        record(handler, pass, provider, ("skipped-no-targets", 0, None)).await?;
        return Ok(None);
    }
    Ok(Some(asking))
}

/// What a provider is asked by its profiles in force, or why it cannot be.
async fn questions(
    handler: &Handler<'_>,
    settings: &Settings,
    provider: &str,
) -> Result<Result<Asking, String>, Error> {
    let profiles = handler.prepare(PROFILES).await?;
    let rows = handler.query(&profiles, &[&provider]).await?;
    let rows = rows.iter().map(|row| {
        Ok(Row {
            profile_key: get(row, 0)?,
            version: get(row, 1)?,
            unit_key: get(row, 2)?,
            profile: get(row, 3)?,
        })
    });
    let rows = rows.collect::<Result<Vec<_>, Error>>()?;
    Ok(profile::questions(provider, &rows, &settings.rollout))
}

/// Records how a provider's turn came out: its status, how many options were kept and
/// why they were not.
async fn record(
    handler: &Handler<'_>,
    pass: &Pass,
    provider: &str,
    (status, count, says): Came<'_>,
) -> Result<(), Error> {
    let record = handler.prepare(RECORD).await?;
    let completed = now()?;
    handler
        .execute(
            &record,
            &[
                &provider,
                &completed,
                &status,
                &count,
                &says,
                &pass.began,
                &pass.by,
            ],
        )
        .await
        .map(drop)
}

fn get<'a, T: FromSql<'a>>(row: &'a tokio_postgres::Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}
