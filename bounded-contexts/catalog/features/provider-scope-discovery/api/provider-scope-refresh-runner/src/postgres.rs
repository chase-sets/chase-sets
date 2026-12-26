//! One pass of the job on Catalog's database (`processScheduledRefresh`).
use crate::{
    http::Providers,
    profile::{self, Asking, Row},
    rollout::Rollout,
    text,
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{
    Handler,
    append::now,
    job::Schedule,
    steps::{Fault, Steps, Tally, run_steps_fenced},
};
use std::{num::NonZeroU32, sync::OnceLock, time::Duration};
use tokio_postgres::types::{FromSql, ToSql};

mod keeping;
mod reading;
#[cfg(test)]
mod tests;

const CATALOG: &str = "catalog";

/// No provider's turn starts later in a pass than this. One whose lists take their
/// longest is then still kept and recorded before the pass times out.
const STARTING: Duration = Duration::from_secs(15);
/// How long one provider's lists may take together.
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

/// `PROVIDER_REFRESH_CADENCE_CONFIG`: each provider, whether it is asked on a schedule
/// or only by an operator, whether asking it spends credits, and the hours between its
/// turns.
const CADENCES: [(&str, bool, bool, i64); 9] = [
    ("tcgdex", true, false, 6),
    ("mtgjson", true, false, 24),
    ("lorcanajson", true, false, 24),
    ("lorcast", true, false, 12),
    ("scryfall", true, false, 24),
    ("ygoprodeck", true, false, 24),
    ("ygojson", true, false, 24),
    ("scrydex", false, true, 7 * 24),
    ("tcgplayer", false, false, 7 * 24),
];

/// `reconcileProviderRefreshSchedules`, all at once.
const RECONCILE: &str = "INSERT INTO catalog_provider_refresh_schedule (
         provider_key, schedule_enabled, manual_only, credit_aware, interval_ms, paused, updated_at
       )
       SELECT provider_key, schedule_enabled, NOT schedule_enabled, credit_aware, interval_ms, false, now()
       FROM unnest($1::text[], $2::boolean[], $3::boolean[], $4::bigint[])
         AS cadence (provider_key, schedule_enabled, credit_aware, interval_ms)
       ON CONFLICT (provider_key) DO UPDATE SET
         schedule_enabled = EXCLUDED.schedule_enabled,
         manual_only = EXCLUDED.manual_only,
         credit_aware = EXCLUDED.credit_aware,
         interval_ms = EXCLUDED.interval_ms,
         updated_at = now()";
/// The providers `claimDueProviderRefreshes` would claim, the longest due first.
const DUE: &str = "SELECT provider_key
     FROM catalog_provider_refresh_schedule
     WHERE schedule_enabled = true
       AND manual_only = false
       AND paused = false
       AND (next_run_at IS NULL OR next_run_at <= $1::text::timestamptz)
     ORDER BY next_run_at NULLS FIRST, provider_key";
/// `claimDueProviderRefreshes` of one provider.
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
         last_run_triggered_by = 'schedule',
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
}

static SETTINGS: OnceLock<Settings> = OnceLock::new();

/// Names the settings once, before the first pass. False if they were named already.
pub fn keep(settings: Settings) -> bool {
    SETTINGS.set(settings).is_ok()
}

/// One leased pass of `catalog.provider-scope-refresh`, after the host has named the
/// settings.
///
/// Of the pass it returns, `due` counts the providers whose turn it was, `ran` those it
/// was done with and `acted` those whose lists it kept. `failed` names each other one;
/// why is on its schedule row. Those it did not reach stay due.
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
                };
                let due = turns(handler, &pass).await?;
                Ok((pass, due, counted(handler, settings).await?))
            })
            .await?;
        let mut done = Tally::of(due.len());
        if counted && !due.is_empty() {
            let waits = Fault::Failed("in-force".into());
            done.count("provider-send-window", Err(waits))?;
            return Ok(done.into());
        }
        for provider in &due {
            if steps.elapsed() >= STARTING {
                break;
            }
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

/// What a pass stores with everything it reads.
struct Pass {
    /// `scanId`.
    scan: String,
    /// When it began, which also names the turns it takes.
    began: String,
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
    steps: &mut Steps<'_>,
    settings: &Settings,
    pass: &Pass,
    provider: &str,
) -> Result<bool, Fault> {
    let claimed = steps
        .on(CATALOG, async |handler: &mut Handler<'_>| {
            claim(handler, settings, pass, provider).await
        })
        .await?;
    // Batches kept before a failure stay, so every run records how many options they were.
    let mut count = 0;
    let kept = match claimed {
        None => return Ok(false),
        Some(Err(says)) => Err(Stop::Failed(says)),
        Some(Ok(asking)) => ask(steps, settings, pass, asking, &mut count).await,
    };
    let came = match &kept {
        Ok(()) => Some(("succeeded", None)),
        // Its session cannot be used again.
        Err(Stop::Database(Error::Drain)) => return Err(Fault::Ends(Error::Drain)),
        // Whoever holds the lease now takes the turn again.
        Err(Stop::Database(Error::Lease)) => None,
        Err(stop) => Some(("failed", stop.says())),
    };
    let cut_short = matches!(kept, Err(Stop::OutOfTime | Stop::Database(Error::Lease)));
    steps
        .settle(CATALOG, async |handler: &mut Handler<'_>| {
            if let Some((status, says)) = &came {
                record(handler, pass, provider, (status, count, says.as_deref())).await?;
            }
            if cut_short {
                let give_back = handler.prepare(GIVE_BACK).await?;
                let turn: [&(dyn ToSql + Sync); 2] = [&provider, &pass.began];
                handler.execute(&give_back, &turn).await?;
            }
            Ok(())
        })
        .await?;
    kept.map(|()| true).map_err(Fault::from)
}

/// Asks a provider and keeps what it lists, counting it in `count`. Units an operator
/// stopped are left out, and fail the run once the others are kept.
async fn ask(
    steps: &mut Steps<'_>,
    settings: &Settings,
    pass: &Pass,
    asking: Asking,
    count: &mut i32,
) -> Result<(), Stop> {
    let left_out = asking.left_out();
    let listings = reading::read(steps, settings, asking.questions).await?;
    keeping::keep(steps, pass, &listings, count).await?;
    left_out.map_or(Ok(()), |says| Err(Stop::Failed(says)))
}

async fn reconcile(handler: &Handler<'_>) -> Result<(), Error> {
    let reconcile = handler.prepare(RECONCILE).await?;
    let hour = 60 * 60 * 1_000;
    handler
        .execute(
            &reconcile,
            &[
                &CADENCES.map(|(provider, ..)| provider).as_slice(),
                &CADENCES.map(|(_, scheduled, ..)| scheduled).as_slice(),
                &CADENCES.map(|(_, _, credits, _)| credits).as_slice(),
                &CADENCES.map(|(.., hours)| hours * hour).as_slice(),
            ],
        )
        .await
        .map(drop)
}

async fn turns(handler: &Handler<'_>, pass: &Pass) -> Result<Vec<String>, Error> {
    let due = handler.prepare(DUE).await?;
    let rows = handler.query(&due, &[&pass.began]).await?;
    rows.iter().map(|row| get(row, 0)).collect()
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
    let asking = profile::questions(provider, &rows, &settings.rollout);
    if asking.as_ref().is_ok_and(Asking::is_empty) {
        record(handler, pass, provider, ("skipped-no-targets", 0, None)).await?;
        return Ok(None);
    }
    Ok(Some(asking))
}

/// Records how a provider's turn came out: its status, how many options were kept and
/// why they were not.
async fn record(
    handler: &Handler<'_>,
    pass: &Pass,
    provider: &str,
    (status, count, says): (&str, i32, Option<&str>),
) -> Result<(), Error> {
    let record = handler.prepare(RECORD).await?;
    let completed = now()?;
    handler
        .execute(
            &record,
            &[&provider, &completed, &status, &count, &says, &pass.began],
        )
        .await
        .map(drop)
}

fn get<'a, T: FromSql<'a>>(row: &'a tokio_postgres::Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}
