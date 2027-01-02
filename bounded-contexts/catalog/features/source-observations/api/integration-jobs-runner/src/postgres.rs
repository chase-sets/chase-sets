//! The lane: its statements and transactions, and how a set is read.
use crate::{
    candidates::Row as Matchable,
    job::{self, Estimate, Outcome, RETIRED, Scope, Told, UNCLAIMED, progress},
    lorcanajson, lorcast, mtgjson,
    normalize::{Contract, Observation},
    profile::{self, Stored},
    record::{STREAM, State},
    scryfall::{self, Plan},
    sync::{self, Unit},
    target::{Target, every_set, targets},
    tcgdex, ygojson, ygoprodeck,
};
use chase_sets_catalog_bulk_review_jobs_runner::postgres::{
    FURTHER, Settings as Promotions, keep_aliases, pictures::Studio, promote,
};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{
    Refusal,
    aliases::Alias,
    alike, item,
    profile::{Row as Stated, Version},
    rollout::{self, Rollout, Work},
    text,
};
use chase_sets_catalog_provider_scope_refresh_runner::http::{Providers, Unread};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
    sweeps::Done,
};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Handler,
        append::{Append, Context, Decided, now},
        lane::{
            Claim, DurableJobStatus, Ended, Halt, Held, Jobs, Lane, Parent, Reconciled, Record,
            Unit as WorkUnit, UnitState, Units, run_lane_fenced,
        },
        steps::{Steps, run_steps_fenced},
    },
};
use serde_json::{Value, value::RawValue};
use std::{
    borrow::Cow,
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
    future::Future,
    num::NonZeroU32,
    pin::Pin,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tokio::time::Instant;
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql, Type},
};

mod candidates;
mod cards;
pub mod counted;
mod files;
mod listed;
mod patience;
mod reads;
mod reapply;
mod scrydex;
pub use listed::{held, listed};
use patience::Patience;
pub use reads::{Reads, Writes, texts};

/// How long a set may take to be read.
const READING: Duration = Duration::from_secs(40);
/// A turn that has written something leaves the rest to the lane's next pass after this long.
const TURN: Duration = Duration::from_secs(45);
/// The most bytes a provider may send of one set.
const LONGEST: usize = 64 << 20;
/// How many observations are recorded together.
const BATCH: usize = 25;
/// A turn that has recorded this many again, and nothing new, ends at `TURN` too. Its attempt
/// counts, since a provider that never sends the same twice would have it begin again forever.
const AGAIN: usize = BATCH;
/// How often a batch is tried whose streams moved meanwhile.
const TRIES: usize = 3;
/// On this attempt and any later one a set fails that the database did not take, or that changed
/// too much each time, so that the other sets of its job have their turn.
const ATTEMPTS: i32 = 5;

/// `listProfileVersions` of one provider, or of all.
pub const PROFILES: &str = "SELECT provider_key, profile_key, profile_version, ingestion_unit_key,
            lifecycle, active, profile_json,
            executable_mapping_contract_json #>> '{ingestionUnitIdentity,unitKey}',
            executable_mapping_contract_json,
            row_number() OVER (
                PARTITION BY provider_key
                ORDER BY activated_at DESC NULLS LAST, profile_version DESC)
     FROM catalog_provider_integration_profile_versions
     WHERE $1 = '' OR provider_key = $1
     ORDER BY provider_key ASC, profile_version DESC, profile_key ASC";
/// The streams of a batch. What the provider sent of earlier revisions, megabytes for each card
/// of some sets, stays in the database.
const STREAMS: &str = "SELECT stream_id, stream_version, event_type,
            CASE WHEN payload ? 'sourcePayload'
                THEN payload || '{\"sourcePayload\": null}'::jsonb
                ELSE payload - 'encodedPayload' END,
            metadata->>'correctedByCandidateId'
     FROM event_store_events
     WHERE stream_id = ANY($1)
     ORDER BY stream_id, stream_version";
/// The rest of `saveIntegrationJobTurnProgress`: a turn that ended a set gives the job its
/// attempts back. The lane holds the claim and the row.
const PROGRESSED: &str = "UPDATE catalog_source_observation_integration_durable_jobs
     SET attempt_count = 0
     WHERE job_id = $1 AND status = 'running'";
const PARENT: &str = "SELECT payload
     FROM catalog_source_observation_integration_durable_jobs
     WHERE job_id = $1 AND job_kind = 'catalog-sync-scope'";
/// `failCatalogScopeSyncUnitsLinkedToJob`
const FAIL_LINKED: &str = "UPDATE catalog_scope_sync_state
     SET state = 'failed',
         last_operator_status = 'failed',
         error_message = $2,
         observed_count = COALESCE($3, observed_count),
         changed_count = COALESCE($4, changed_count),
         requested_count = COALESCE($5, requested_count),
         failed_count = COALESCE($6, failed_count),
         last_started_at = COALESCE($7::text::timestamptz, last_started_at),
         last_completed_at = COALESCE($8::text::timestamptz, last_completed_at),
         updated_at = $9::text::timestamptz
     WHERE last_job_id = $1";
/// `upsertCatalogScopeSyncUnitState`
const KEEP_UNIT: &str = "INSERT INTO catalog_scope_sync_state (
         scope_key, provider_key, unit_key, product_domain, product_form, language_code,
         reference_kind, scope_record_id, display_name, role, requirement, child_execution_scope,
         state, last_sync_run_id, last_job_id, last_operator_status, observed_count, changed_count,
         requested_count, failed_count, error_message, last_started_at, last_completed_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
         $19, $20, $21, $22::text::timestamptz, $23::text::timestamptz, $24::text::timestamptz)
     ON CONFLICT (scope_key, provider_key, unit_key) DO UPDATE SET
         product_domain = EXCLUDED.product_domain,
         product_form = EXCLUDED.product_form,
         language_code = EXCLUDED.language_code,
         reference_kind = EXCLUDED.reference_kind,
         scope_record_id = EXCLUDED.scope_record_id,
         display_name = EXCLUDED.display_name,
         role = EXCLUDED.role,
         requirement = EXCLUDED.requirement,
         child_execution_scope = EXCLUDED.child_execution_scope,
         state = EXCLUDED.state,
         last_sync_run_id = EXCLUDED.last_sync_run_id,
         last_job_id = EXCLUDED.last_job_id,
         last_operator_status = EXCLUDED.last_operator_status,
         observed_count = COALESCE(EXCLUDED.observed_count, catalog_scope_sync_state.observed_count),
         changed_count = COALESCE(EXCLUDED.changed_count, catalog_scope_sync_state.changed_count),
         requested_count = COALESCE(EXCLUDED.requested_count, catalog_scope_sync_state.requested_count),
         failed_count = COALESCE(EXCLUDED.failed_count, catalog_scope_sync_state.failed_count),
         error_message = EXCLUDED.error_message,
         last_started_at = COALESCE(EXCLUDED.last_started_at, catalog_scope_sync_state.last_started_at),
         last_completed_at = COALESCE(EXCLUDED.last_completed_at, catalog_scope_sync_state.last_completed_at),
         updated_at = EXCLUDED.updated_at";

/// Every variable that `Settings::read` asks for, beside those that name the environment.
pub fn settings() -> impl Iterator<Item = &'static str> {
    let stops = rollout::IMPORT_SETTINGS.into_iter();
    stops
        .chain(rollout::REAPPLIES)
        .chain([rollout::WORKER_MODE])
}

/// Whether a worker of this environment that has an account at Scrydex may ask with it: what was asked has to be
/// kept, and the ledger takes it in staging and production alone.
pub fn may_ask_scrydex(environment: &str) -> bool {
    chase_sets_catalog_scrydex::account::slot(environment).is_some()
}

/// What the worker is set up with.
#[derive(Clone)]
pub struct Settings {
    imports: Rollout,
    /// What may be asked of a provider.
    transport: Rollout,
    works: bool,
    scryfall: Providers,
    tcgdex: Providers,
    mtgjson: Providers,
    ygojson: Providers,
    ygoprodeck: Providers,
    lorcast: Providers,
    lorcanajson: Providers,
    scrydex: scrydex::Account,
    /// What brings promoted observations up to date.
    promotions: Promotions,
    /// How long the set it is at has waited for its provider. The host has to keep the settings
    /// from one pass to the next.
    patience: Arc<Mutex<Vec<Patience>>>,
}

impl Settings {
    /// Reads the variables the incumbent reads. A test names a `stand_in` on this machine that
    /// answers for every provider. An error names the one that cannot be read, which the
    /// incumbent refuses too.
    pub fn read(
        variable: impl Fn(&str) -> Option<String>,
        stand_in: Option<&str>,
    ) -> Result<Self, &'static str> {
        let below = |host| Providers::below(host, stand_in).ok_or("stand-in");
        Ok(Self {
            imports: Rollout::read(Work::Import, &variable)?,
            transport: Rollout::read(Work::Transport, &variable)?,
            works: rollout::may_work(&variable)?,
            scryfall: below(scryfall::HOST)?,
            tcgdex: below(tcgdex::HOST)?,
            mtgjson: below(mtgjson::HOST)?,
            ygojson: below(ygojson::HOST)?,
            ygoprodeck: below(ygoprodeck::HOST)?,
            lorcast: below(lorcast::HOST)?,
            lorcanajson: below(lorcanajson::HOST)?,
            scrydex: scrydex::Account::read(&variable, stand_in),
            promotions: Promotions {
                reapplies: Rollout::read(Work::Reapply, &variable)?,
                ..Promotions::default()
            },
            patience: Arc::default(),
        })
    }

    /// Has the lane make the pictures of cards. Without this, one whose picture has to be made stays
    /// as it is.
    pub fn with_pictures(mut self, studio: Arc<Studio>) -> Self {
        self.promotions.pictures = Some(studio);
        self
    }
}

static SETTINGS: OnceLock<Settings> = OnceLock::new();

/// Names the settings once, before the first pass. False if they were named already.
pub fn set_up(settings: Settings) -> bool {
    SETTINGS.set(settings).is_ok()
}

/// What the lane sees to before each job it claims, for the worker it is told.
pub type Before = for<'a> fn(
    &'a mut Steps<'_>,
    &'a str,
) -> Pin<Box<dyn Future<Output = Result<Done, Error>> + 'a>>;

/// One leased pass of `catalog.source-observation-integration-jobs`, after the host has named the
/// settings.
pub async fn run_imports(
    before: Before,
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let settings = SETTINGS.get().ok_or(Error::Session)?.clone();
    run_joined(before, interval_ms, target, control, owner, settings).await
}

/// The same with the settings at hand, for the parity fixture.
pub async fn run_joined(
    before: Before,
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    settings: Settings,
) -> Result<Done, Error> {
    if !settings.works {
        // What comes before the jobs goes on.
        let work = async |steps: &mut Steps<'_>| before(steps, owner).await;
        let schedule = &<Imports as Lane>::SCHEDULE;
        return run_steps_fenced(schedule, interval_ms, target, control, owner, work).await;
    }
    let before = Some((before, owner.to_owned()));
    let lane = Imports { settings, before };
    run_lane_fenced(&lane, interval_ms, target, control, owner).await
}

/// One leased pass of the jobs alone, for the parity fixture.
pub async fn run_served(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    settings: Settings,
) -> Result<Done, Error> {
    if !settings.works {
        return Ok(JobPass::NotDue.into());
    }
    let before = None;
    let lane = Imports { settings, before };
    run_lane_fenced(&lane, interval_ms, target, control, owner).await
}

pub struct Imports {
    settings: Settings,
    before: Option<(Before, String)>,
}

impl Lane for Imports {
    const SCHEDULE: Schedule = Schedule {
        name: "job:catalog.source-observation-integration-jobs.lane-1",
        target: "catalog",
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(70),
    };
    const JOBS: Jobs = Jobs {
        channel: "catalog_source_observation_durable_job_events",
        whole_first: true,
        units: Some(Units {
            table: reapply::WORK_UNITS,
            kinds: reapply::KINDS,
            workflow_limit: 1,
            job_limit: 1,
        }),
        reconciled: reapply::KINDS,
        snapshot,
        ..Jobs::new(
            "catalog_source_observation_integration_durable_jobs",
            "catalog_source_observation_integration_job_events",
            &["import"],
        )
    };
    const FAILED: &'static str = "Integration job failed.";
    /// An Item that a reapply has join or leave a category closes what repricing requests have
    /// reserved of it.
    const TERMINALS: Option<&'static str> = Some(FURTHER[0]);

    async fn before(&self, steps: &mut Steps<'_>) -> Result<Done, Error> {
        match &self.before {
            Some((before, owner)) => before(steps, owner).await,
            None => Ok(JobPass::NotDue.into()),
        }
    }

    /// `processIntegrationImportJobTurn`, and what its caller makes of its end.
    async fn run(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let words = match Box::pin(self.turn(claim)).await {
            Err(Halt::Fail(words)) => words,
            Err(Halt::Error(Error::Handler | Error::State)) => Self::FAILED.to_owned(),
            ended => return ended,
        };
        // An operator may ask for the same job again.
        self.forget_patience();
        self.settings.scrydex.forget(&claim.job().id);
        let stopped = job::stopped(&claim.job().progress);
        end_failed(claim, &stopped, &words, None).await
    }

    /// `processIntegrationReapplyWorkUnit`
    async fn unit(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        match Box::pin(promote(self, claim)).await {
            // Here its job says whose the observation is.
            Err(Halt::Error(Error::Handler | Error::State)) => reapply::failed(self, claim).await,
            ended => ended,
        }
    }

    async fn parent(&self, held: &mut Held<'_, '_>, _ended: UnitState) -> Result<Parent, Halt> {
        reapply::parent(held).await
    }

    async fn reconcile(
        &self,
        handler: &mut Handler<'_>,
        job: &Record,
    ) -> Result<Reconciled, Error> {
        reapply::reconcile(self, handler, job).await
    }

    fn unit_failed(&self, unit: &WorkUnit, message: &str) -> Option<Value> {
        Some(reapply::lost(&unit.payload, message))
    }

    fn unit_stopped(&self, _job: &Record) -> &'static str {
        reapply::FAILED
    }

    async fn exhausted(&self, handler: &mut Handler<'_>, job: &Record) -> Result<(), Error> {
        // A scope is told of imports only.
        if !reapply::KINDS.contains(&job.kind.as_str()) {
            fail_linked(handler, job, job.result.as_ref(), &job.updated_at).await?;
        }
        Ok(())
    }
}

/// What a turn is about, once its job said enough.
struct Turn<'a> {
    context: Context,
    run: Option<String>,
    version: &'a Version,
    target: &'a Target,
    pace: Pace,
    asked: RefCell<Asked>,
}

/// What the provider of a set was asked for it, where that one says what a question costs.
#[derive(Default)]
struct Asked {
    estimate: Option<Estimate>,
    /// The addresses its records came from.
    addresses: HashSet<String>,
}

impl Turn<'_> {
    fn plans(&self, estimate: Estimate) {
        self.asked.borrow_mut().estimate = Some(estimate);
    }

    /// A record that the provider sent, before anything is made of it.
    fn was_sent(&self, payload: &Value) {
        let mut asked = self.asked.borrow_mut();
        let address = payload["sourceUrl"].as_str().map(js::trim);
        if let Some(address) = address.filter(|address| !address.is_empty())
            && asked.estimate.is_some()
            && !asked.addresses.contains(address)
        {
            asked.addresses.insert(address.to_owned());
        }
    }

    fn evidence(&self) -> Option<Value> {
        let asked = self.asked.borrow();
        let estimate = asked.estimate.as_ref()?;
        Some(estimate.evidence(&self.version.unit, asked.addresses.len()))
    }
}

/// How long a turn has taken, and what the next one will find done.
struct Pace {
    began: Instant,
    has_written: Cell<bool>,
    /// How many observations it recorded again whose facts changed since the job or its sync run
    /// did.
    again: Cell<usize>,
    has_tired: Cell<bool>,
    /// Whether it waited for the provider's list of sets.
    has_waited: Cell<bool>,
    /// Whether it asked for something that is paid for.
    has_paid: Cell<bool>,
}

impl Pace {
    fn new() -> Self {
        Self {
            began: Instant::now(),
            has_written: Cell::new(false),
            again: Cell::new(0),
            has_tired: Cell::new(false),
            has_waited: Cell::new(false),
            has_paid: Cell::new(false),
        }
    }

    /// Asked before each step. A turn that wrote nothing the next one can do without goes on
    /// however late it is, or none would come any further.
    fn may_go_on(&self, claim: &Claim<'_, '_>) -> Result<(), Halt> {
        let limit = match self.has_written.get() {
            true => TURN,
            false => Duration::MAX,
        };
        claim.check_since(self.began.into_std(), limit)?;
        Ok(())
    }

    /// Asked before each batch of observations. The candidates that follow them are progress, so
    /// only a turn that is still recording ends for what it recorded again.
    fn may_record(&self, claim: &Claim<'_, '_>) -> Result<(), Halt> {
        self.may_go_on(claim)?;
        if self.tires(self.began.elapsed()) {
            self.has_tired.set(true);
            return Err(Halt::Pause);
        }
        Ok(())
    }

    /// Whether it ends for what it only recorded again.
    fn tires(&self, after: Duration) -> bool {
        after >= TURN && !self.has_written.get() && self.again.get() >= AGAIN
    }

    /// Whether there is time to do a step again that others were in the way of.
    fn may_try_again(&self) -> bool {
        self.began.elapsed() < TURN
    }

    fn wrote(&self) {
        self.has_written.set(true);
    }

    fn wrote_again(&self, count: usize) {
        self.again.set(self.again.get() + count);
    }
}

impl Imports {
    async fn turn(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let pace = Pace::new();
        let context = claim.job().context();
        let context = context.ok_or_else(|| Halt::Fail(UNCLAIMED.into()))?;
        let payload = claim.job().payload.clone();
        let scope = Scope::read(&payload["scope"]);
        if scope.is_tcgplayer() {
            // The scope is told of the one set that failed, and the job keeps no result.
            let provider = scope.of("provider").unwrap_or_default();
            let failed = Outcome::failed(RETIRED).value([provider, "", ""], None);
            let told = job::result(1, &[failed]);
            let stopped = progress((1, 1), None, Some("failed"), "failed");
            return end_failed(claim, &stopped, RETIRED, Some(&told)).await;
        }
        let provider = scope.of("provider");
        let allowed = |rollout: &Rollout| rollout.allows_provider(provider).map_err(fail);
        allowed(&self.settings.imports)?;
        allowed(&self.settings.transport)?;

        let snapshot = payload.get("profileSnapshot").filter(|of| !of.is_null());
        let of = snapshot.map_or(provider, |snapshot| text(snapshot, "providerKey"));
        let of = js::trim(of.unwrap_or_default()).to_lowercase();
        let stored = claim.on(async |held: &mut Held<'_, '_>| versions(&**held, &of).await);
        let stored = stored.await?;
        let chosen = profile::chosen(&stored, &scope, snapshot).map_err(Halt::Fail)?;
        let version = &chosen.version;
        self.settings.imports.allows(version).map_err(fail)?;

        self.wait_out(claim).await?;
        // Each set is taken once per job: a failed one keeps its outcome.
        let every = every_set(&scope, version).filter(|_| version.provider == "tcgdex");
        let targets = match every {
            Some(query) => self.sets(claim, &scope, version, query, &pace).await?,
            None => targets(&scope, version).map_err(Halt::Fail)?,
        };
        let mut outcomes = job::latest(claim.job().result.as_ref());
        let is_open = |target: &&Target| {
            let is_it = |outcome: &Value| outcome["expansionId"] == target.id.as_str();
            !outcomes.iter().any(is_it)
        };
        let open: Vec<&Target> = targets.iter().filter(is_open).collect();
        let left: HashSet<&str> = open.iter().map(|target| target.id.as_str()).collect();
        let requested = outcomes.len() + left.len();
        let Some(target) = open.first().copied() else {
            return complete(claim, requested, &outcomes).await;
        };

        let begun = (outcomes.len(), requested);
        let begun = progress(begun, Some(&target.name), None, "processing");
        if !alike(&claim.job().progress, &begun) {
            let save = async |held: &mut Held<'_, '_>| held.save(&begun, None).await;
            claim.on(save).await?;
        }
        let turn = Turn {
            context,
            run: text(&payload, "syncRunId")
                .map(|run| js::trim(run).to_owned())
                .filter(|run| !run.is_empty()),
            version,
            target,
            pace,
            asked: RefCell::default(),
        };
        let outcome = match self.import(claim, &turn, chosen).await {
            Ok(outcome) => outcome,
            Err(Halt::Fail(words)) => Outcome::failed(words),
            Err(Halt::Error(Error::Handler | Error::State)) => {
                Outcome::failed("Provider adapter import failed.")
            }
            Err(Halt::Error(Error::Database)) if claim.job().attempt >= ATTEMPTS => {
                let words = "Catalog's database did not take what the provider sent.";
                Outcome::failed(words)
            }
            // A worker that did not keep what it paid for would pay again.
            Err(Halt::Pause) if turn.pace.has_tired.get() || turn.pace.has_paid.get() => {
                if claim.job().attempt < ATTEMPTS {
                    let back = async |held: &mut Held<'_, '_>| held.requeue().await;
                    return claim.on(back).await;
                }
                Outcome::failed(match turn.pace.has_tired.get() {
                    true => "Too many cards changed while the set was recorded.",
                    false => "Scrydex was asked for the set too often.",
                })
            }
            Err(halt) => return Err(halt),
        };
        self.forget_patience();
        self.settings.scrydex.forget(&claim.job().id);
        let of = [version.provider.as_str(), &target.language, &target.id];
        outcomes.push(outcome.value(of, turn.evidence()));
        if left.len() == 1 {
            return complete(claim, requested, &outcomes).await;
        }
        let result = job::result(requested, &outcomes);
        let come = (outcomes.len(), requested);
        let come = progress(come, Some(&target.name), Some(outcome.status), "processing");
        let next = async |held: &mut Held<'_, '_>| {
            held.save(&come, Some(&result)).await?;
            if held.run(PROGRESSED, &[&held.job().id]).await? == 0 {
                return Err(Halt::Lost);
            }
            held.requeue().await
        };
        claim.on(next).await
    }

    /// `importProviderAdapterIntegrationTarget`. `Halt::Fail` is why the set failed.
    async fn import(
        &self,
        claim: &mut Claim<'_, '_>,
        turn: &Turn<'_>,
        chosen: &Stored,
    ) -> Result<Outcome, Halt> {
        let (observed, rows, missing) = match turn.version.provider.as_str() {
            "scryfall" => {
                let (observed, rows) = self.scryfall(claim, turn, chosen).await?;
                (observed, rows, Vec::new())
            }
            "tcgdex" => self.tcgdex(claim, turn, chosen).await?,
            "mtgjson" | "ygojson" | "ygoprodeck" | "lorcast" | "lorcanajson" => {
                let (observed, rows) = self.files(claim, turn, chosen).await?;
                (observed, rows, Vec::new())
            }
            "scrydex" => {
                let (observed, rows) = self.scrydex(claim, turn, chosen).await?;
                (observed, rows, Vec::new())
            }
            provider => {
                let words = format!("Imports from '{provider}' are not served here.");
                return Err(Halt::Fail(words));
            }
        };
        if observed == 0 && missing.is_empty() {
            let name = &turn.target.name;
            return Ok(Outcome {
                status: "skipped",
                observed,
                reason: Some(format!("No provider payloads found for {name}.")),
            });
        }
        let reason = match rows.is_empty() {
            true => None,
            false => candidates::persist(claim, turn, &rows).await?,
        };
        // A set that lacks something is not finished, though what it has is recorded.
        let status = match missing.is_empty() {
            true => "imported",
            false => "failed",
        };
        let reasons: Vec<_> = missing.into_iter().chain(reason).collect();
        Ok(Outcome {
            status,
            observed,
            reason: (!reasons.is_empty()).then(|| reasons.join(" ")),
        })
    }

    /// Records the cards of Scryfall: how many observations, and those that belong to a sync run.
    async fn scryfall(
        &self,
        claim: &mut Claim<'_, '_>,
        turn: &Turn<'_>,
        chosen: &Stored,
    ) -> Result<(usize, Vec<Matchable>), Halt> {
        let version = turn.version;
        let plan = Plan::read(&version.unit, &turn.target.values).map_err(Halt::Fail)?;
        let contract = chosen.contract().map_err(Halt::Fail)?;
        // The claim is held for the whole time the provider is asked.
        claim.renew().await?;
        let cards = self.read(claim, &plan).await?;
        if let Some(words) = plan.refused(&cards) {
            return Err(Halt::Fail(words));
        }

        let mut recording = Recording::new(claim, turn, &contract)?;
        for card in cards {
            let payloads = crate::scryfall::payloads(&plan, &version.unit, &card);
            for payload in recording.or_stop(claim, payloads).await? {
                let of = contract.observation(&payload);
                let of = recording.or_stop(claim, of).await?;
                recording.add(claim, vec![of]).await?;
            }
        }
        recording.flush(claim).await?;
        Ok((recording.observed, recording.rows))
    }

    /// The cards of every page, as they were sent. A page that cannot be read ends the set
    /// before any of them is recorded.
    async fn read(&self, claim: &Claim<'_, '_>, plan: &Plan) -> Result<Vec<Box<RawValue>>, Halt> {
        let until = Instant::now() + READING;
        let again = |code: Option<&'static str>| code.is_some_and(|code| code != "ENOTFOUND");
        let (mut cards, mut left) = (Vec::new(), LONGEST);
        let (mut next, mut page) = (Some(plan.url()), 1);
        while let Some(url) = next {
            // Only a worker that stops ends it: what was read is not kept.
            claim.check_since(std::time::Instant::now(), Duration::MAX)?;
            let place = plan.place(page);
            let read = self.settings.scryfall.read(&url, left, until, again).await;
            let (status, body) = match read {
                Ok(read) => read,
                Err(unread) => return Err(Halt::Fail(refusal(&place, unread))),
            };
            left -= body.len();
            let body = String::from_utf8_lossy(&body);
            let read = plan.cards(body.strip_prefix('\u{feff}').unwrap_or(&body));
            let Some((more, further)) = read else {
                let words = format!("Scryfall {place} returned invalid JSON (HTTP {status}).");
                return Err(Halt::Fail(words));
            };
            cards.extend(more);
            next = further;
            page += 1;
        }
        Ok(cards)
    }
}

/// Why a page could not be read.
fn refusal(place: &str, unread: Unread) -> String {
    let coded = |code: Option<&str>| code.map(|code| format!(" ({code})")).unwrap_or_default();
    match unread {
        Unread::Unasked => format!("Scryfall {place} is not at an address of its own."),
        Unread::Unreached(code) => format!("Scryfall {place} failed{}.", coded(code)),
        Unread::Refused(status, _) => format!("Scryfall {place} failed (HTTP {status})."),
        Unread::Cut(status, code) => {
            let code = code.map(|code| format!(", {code}")).unwrap_or_default();
            format!("Scryfall {place} returned invalid JSON (HTTP {status}{code}).")
        }
        Unread::Endless => {
            let most = LONGEST >> 20;
            format!("Scryfall {place} was not read: the set is longer than {most} MiB.")
        }
        Unread::Late => {
            let most = READING.as_secs();
            format!("Scryfall {place} was not read: the set took longer than {most} seconds.")
        }
    }
}

/// The observations of a set on their way to their streams.
struct Recording<'a> {
    turn: &'a Turn<'a>,
    contract: &'a Contract,
    observed_at: String,
    /// Those this pass wrote. One that is sent again is recorded again, as the incumbent does.
    kept: HashSet<String>,
    batch: Vec<Observation>,
    /// What English calls those of the batch, kept in the transaction that records them.
    english: Vec<Alias>,
    /// Whether this turn recorded what this job or its sync run had not.
    has_new: bool,
    observed: usize,
    /// All of them for the Merge Candidates, if they belong to a sync run.
    rows: Vec<Matchable>,
}

/// What a transaction did with a batch.
#[derive(Default)]
struct Recorded {
    written: Vec<String>,
    /// How many of those this job or its sync run had recorded before, as they were then.
    again: usize,
    /// When those were seen that were there already.
    earlier: HashMap<String, String>,
    refused: Option<String>,
}

impl<'a> Recording<'a> {
    fn new(
        claim: &Claim<'_, '_>,
        turn: &'a Turn<'a>,
        contract: &'a Contract,
    ) -> Result<Self, Error> {
        let started = claim.job().started_at.clone().unwrap_or_default();
        Ok(Self {
            turn,
            contract,
            observed_at: now()?.max(started),
            kept: HashSet::new(),
            batch: Vec::with_capacity(BATCH),
            english: Vec::new(),
            has_new: false,
            observed: 0,
            rows: Vec::new(),
        })
    }

    /// What was read of a card. A card that cannot be read ends its set, after those before it.
    async fn or_stop<T>(
        &mut self,
        claim: &mut Claim<'_, '_>,
        read: Result<T, String>,
    ) -> Result<T, Halt> {
        match read {
            Ok(read) => Ok(read),
            Err(words) => {
                self.flush(claim).await?;
                Err(Halt::Fail(words))
            }
        }
    }

    /// Adds what is recorded in one transaction.
    async fn add(
        &mut self,
        claim: &mut Claim<'_, '_>,
        several: Vec<Observation>,
    ) -> Result<(), Halt> {
        let is_there = |of: &Observation| self.batch.iter().any(|one| one.id == of.id);
        if several.iter().any(is_there) || self.batch.len() + several.len() > BATCH {
            self.flush(claim).await?;
        }
        self.batch.extend(several);
        Ok(())
    }

    /// An observation as the Merge Candidates look at it.
    fn row(&self, observed_at: String, of: Observation) -> Matchable {
        let contract = self.contract;
        Matchable {
            observed_at,
            id: of.id,
            run: self.turn.run.clone(),
            provider: contract.provider.clone(),
            external: of.external,
            language: of.language,
            hash: of.hash,
            profile: contract.profile.clone(),
            version: contract.version.clone(),
            fingerprint: contract.fingerprint.clone(),
            normalized: Arc::new(of.normalized),
            status: "observed".into(),
            item: None,
        }
    }

    /// Records the batch. `Halt::Fail` says why one of it was refused, and those before it are
    /// kept.
    async fn flush(&mut self, claim: &mut Claim<'_, '_>) -> Result<(), Halt> {
        if self.batch.is_empty() {
            return Ok(());
        }
        self.turn.pace.may_record(claim)?;
        let mut tries = 0;
        let Recorded {
            written,
            again,
            mut earlier,
            refused,
        } = loop {
            tries += 1;
            let recorded = claim
                .on(async |held: &mut Held<'_, '_>| self.record(held).await)
                .await;
            match recorded {
                // Another worker's write, most likely. What it wrote is read again.
                Err(Halt::Error(Error::Database)) if tries < TRIES => {}
                recorded => break recorded?,
            }
        };
        if let Some(words) = refused {
            return Err(Halt::Fail(words));
        }
        self.observed += self.batch.len();
        self.english.clear();
        for of in std::mem::take(&mut self.batch) {
            if self.turn.run.is_some() {
                let at = earlier.remove(&of.id);
                let at = at.unwrap_or_else(|| self.observed_at.clone());
                self.rows.push(self.row(at, of));
            }
        }
        if written.len() > again {
            self.has_new = true;
            self.turn.pace.wrote();
        }
        self.turn.pace.wrote_again(again);
        self.kept.extend(written);
        Ok(())
    }

    /// One transaction of the batch, which stops at the first that is refused.
    async fn record(&self, held: &mut Held<'_, '_>) -> Result<Recorded, Halt> {
        let streams = self.batch.iter().map(|of| format!("{STREAM}{}", of.id));
        let streams: Vec<String> = streams.collect();
        let mut stored = histories(held, &streams).await?;
        let started = held.job().started_at.clone().unwrap_or_default();
        let run = self.turn.run.as_deref();
        let (mut writes, mut recorded) = (Vec::new(), Recorded::default());
        for (of, stream) in self.batch.iter().zip(&streams) {
            let mut is_new = true;
            let decided = match stored.remove(stream) {
                None => self.decide(&State::default(), of).map(|events| (events, 0)),
                Some(Ok((state, length))) => {
                    is_new = !state.is_of(self.contract, run, &started);
                    // It is as an earlier pass or import left it.
                    let is_done = !is_new && state.is_same(self.contract, of);
                    if is_done && !self.kept.contains(&of.id) {
                        let at = state.observed_at.unwrap_or_default();
                        recorded.earlier.insert(of.id.clone(), at);
                        continue;
                    }
                    self.decide(&state, of).map(|events| (events, length))
                }
                Some(Err(words)) => Err(words),
            };
            match decided {
                Ok((events, length)) => writes.push((stream, length, events)),
                Err(words) => {
                    recorded.refused = Some(words);
                    break;
                }
            }
            recorded.written.push(of.id.clone());
            recorded.again += usize::from(!is_new);
        }
        // Before the append, whose lock a promotion asks for when it has the rows of its names.
        let is_kept = |name: &&Alias| {
            let of = name.observation.as_ref();
            of.is_some_and(|of| recorded.written.contains(of) || recorded.earlier.contains_key(of))
        };
        let english: Vec<Alias> = self.english.iter().filter(is_kept).cloned().collect();
        if !english.is_empty() {
            keep_aliases(held, &self.turn.context, english, &self.observed_at).await?;
        }
        let writes: Vec<_> = writes
            .iter()
            .map(|(stream, loaded, events)| Append {
                stream,
                loaded: *loaded,
                events,
            })
            .collect();
        if !writes.is_empty() {
            held.append_all(&self.turn.context, &writes).await?;
        }
        Ok(recorded)
    }

    fn decide(&self, state: &State, of: &Observation) -> Result<Vec<Decided>, String> {
        let run = self.turn.run.as_deref();
        let events = state.recorded(self.contract, of, run, &self.observed_at)?;
        let events = events.into_iter();
        Ok(events
            .map(|(kind, payload)| Decided { kind, payload })
            .collect())
    }
}

/// The events that commands wrote to an Item.
fn decided(events: Vec<item::Written>) -> Result<Vec<Decided>, Error> {
    let events = events.into_iter().map(|event| match event.kind {
        Cow::Borrowed(kind) => Ok(Decided {
            kind,
            payload: event.payload,
        }),
        Cow::Owned(_) => Err(Error::State),
    });
    events.collect()
}

/// What the streams say that hold anything, and how many events each has.
type Histories = HashMap<String, Result<(State, i64), String>>;

async fn histories(handler: &Handler<'_>, streams: &[String]) -> Result<Histories, Error> {
    let mut histories = Histories::new();
    for row in handler.rows(STREAMS, &[&streams]).await? {
        let (stream, version): (String, i64) = (at(&row, 0)?, at(&row, 1)?);
        let held = histories.entry(stream).or_insert(Ok((State::default(), 0)));
        let Ok((state, length)) = held else { continue };
        if version != *length + 1 {
            return Err(Error::Handler);
        }
        *length = version;
        let event: Value = at(&row, 3)?;
        if let Err(words) = state.follow(at(&row, 2)?, &event) {
            *held = Err(words);
        }
    }
    Ok(histories)
}

/// The stored versions of a provider's profiles, or of every provider for an empty key. `Halt::Fail` says
/// which cannot be read.
pub async fn versions(db: &impl Reads, provider: &str) -> Result<Vec<Stored>, Halt> {
    let rows = db.read(PROFILES, &texts([&provider])).await?;
    rows.iter().map(|row| stored(row)?.map_err(fail)).collect()
}

/// A row of `PROFILES`. The refusal says which cannot be read.
pub fn stored(row: &Row) -> Result<Result<Stored, Refusal>, Error> {
    let version = Version::read(Stated {
        provider: at(row, 0)?,
        key: at(row, 1)?,
        version: at(row, 2)?,
        unit: at::<Option<String>>(row, 3)?.unwrap_or_default(),
        lifecycle: at(row, 4)?,
        is_active: at(row, 5)?,
        profile: at(row, 6)?,
        contract_unit: at(row, 7)?,
        seal: String::new(),
    });
    let contract = match at::<Option<Value>>(row, 8)?.unwrap_or_default() {
        // An older row keeps its JSON as a text.
        Value::String(json) => crate::json::parse(&json).unwrap_or_default(),
        contract => contract,
    };
    let place = at(row, 9)?;
    Ok(version.map(|version| Stored {
        version,
        contract,
        place,
    }))
}

fn at<'a, T: FromSql<'a>>(row: &'a Row, column: usize) -> Result<T, Error> {
    row.try_get(column).map_err(|_| Error::Database)
}

fn fail(refusal: Refusal) -> Halt {
    Halt::Fail(refusal.words)
}

/// Ends a job each of whose sets has an outcome.
async fn complete(
    claim: &mut Claim<'_, '_>,
    requested: usize,
    outcomes: &[Value],
) -> Result<Ended, Halt> {
    let result = job::result(requested, outcomes);
    let done = progress((requested, requested), None, None, "completed");
    let status = match result["failed"] == 0 {
        true => "completed",
        false => "partial",
    };
    let end = async |held: &mut Held<'_, '_>| {
        let ended = held.complete(&done, &result).await?;
        let job = held.job().clone();
        keep_unit(held, &job, Some(&result), status, &now()?).await?;
        Ok(ended)
    };
    claim.on(end).await
}

/// Fails a job. Its scope is told of `counts`, or of what the job had come to.
async fn end_failed(
    claim: &mut Claim<'_, '_>,
    stopped: &Value,
    words: &str,
    counts: Option<&Value>,
) -> Result<Ended, Halt> {
    let end = async |held: &mut Held<'_, '_>| {
        let ended = held.fail(stopped, words).await?;
        let job = held.job().clone();
        let counts = counts.or(job.result.as_ref());
        let at = now()?;
        if !fail_linked(held, &job, counts, &at).await? {
            keep_unit(held, &job, counts, "failed", &at).await?;
        }
        Ok(ended)
    };
    claim.on(end).await
}

/// The counts a scope keeps of an import: observed, imported, requested and failed.
pub fn counted(result: Option<&Value>) -> [Option<i32>; 4] {
    ["observed", "imported", "requested", "failed"].map(|member| {
        let count = result?.get(member)?.as_i64()?;
        i32::try_from(count).ok()
    })
}

/// `recordCatalogScopeSyncFailureForLinkedJob`: whether a scope names the job.
async fn fail_linked(
    handler: &Handler<'_>,
    job: &Record,
    counts: Option<&Value>,
    at: &str,
) -> Result<bool, Error> {
    let [observed, changed, requested, failed] = counted(counts);
    let linked = handler
        .run(
            FAIL_LINKED,
            &[
                &job.id,
                &job.error_message,
                &observed,
                &changed,
                &requested,
                &failed,
                &job.started_at,
                &job.completed_at,
                &at,
            ],
        )
        .await?;
    Ok(linked != 0)
}

/// The rest of `recordCatalogScopeSyncStateForChildJob`.
async fn keep_unit(
    handler: &Handler<'_>,
    job: &Record,
    counts: Option<&Value>,
    status: &str,
    at_: &str,
) -> Result<(), Error> {
    let Some(run) = text(&job.payload, "syncRunId").filter(|run| !run.is_empty()) else {
        return Ok(());
    };
    let rows = handler.rows(PARENT, &[&run]).await?;
    let Some(row) = rows.first() else {
        return Ok(());
    };
    let Some(unit) = sync::unit(&at(row, 0)?, &Scope::read(&job.payload["scope"])) else {
        return Ok(());
    };
    let stand = Stand {
        state: if status == "completed" {
            "settled"
        } else {
            "failed"
        },
        run,
        job: Some(&job.id),
        status,
        counts: counted(counts),
        error: job.error_message.as_deref(),
        started: job.started_at.as_deref(),
        completed: job.completed_at.as_deref(),
        at: at_,
    };
    keep(handler, &unit, &stand).await
}

/// How the import of a unit stands.
pub struct Stand<'a> {
    pub state: &'a str,
    pub run: &'a str,
    pub job: Option<&'a str>,
    /// What the operator is told of it.
    pub status: &'a str,
    /// Those of `counted`.
    pub counts: [Option<i32>; 4],
    pub error: Option<&'a str>,
    pub started: Option<&'a str>,
    pub completed: Option<&'a str>,
    pub at: &'a str,
}

/// `upsertCatalogScopeSyncUnitState`
pub async fn keep(db: &impl Writes, unit: &Unit, stand: &Stand<'_>) -> Result<(), Error> {
    let [observed, changed, requested, failed] = &stand.counts;
    let binds: [(&(dyn ToSql + Sync), Type); 24] = [
        (&unit.scope, Type::TEXT),
        (&unit.provider, Type::TEXT),
        (&unit.unit, Type::TEXT),
        (&unit.domain, Type::TEXT),
        (&unit.form, Type::TEXT),
        (&unit.language, Type::TEXT),
        (&unit.kind, Type::TEXT),
        (&unit.record, Type::TEXT),
        (&unit.name, Type::TEXT),
        (&unit.role, Type::TEXT),
        (&unit.requirement, Type::TEXT),
        (&unit.child, Type::JSONB),
        (&stand.state, Type::TEXT),
        (&stand.run, Type::TEXT),
        (&stand.job, Type::TEXT),
        (&stand.status, Type::TEXT),
        (observed, Type::INT4),
        (changed, Type::INT4),
        (requested, Type::INT4),
        (failed, Type::INT4),
        (&stand.error, Type::TEXT),
        (&stand.started, Type::TEXT),
        (&stand.completed, Type::TEXT),
        (&stand.at, Type::TEXT),
    ];
    db.change(KEEP_UNIT, &binds).await.map(drop)
}
/// `toSourceObservationIntegrationJobEventSnapshot`
fn snapshot(job: &Record) -> Value {
    let status = match job.status {
        DurableJobStatus::Queued => "queued",
        DurableJobStatus::Running => "running",
        DurableJobStatus::Completed => "completed",
        DurableJobStatus::Failed => "failed",
    };
    let told = Told {
        status,
        progress: &job.progress,
        result: job.result.as_ref(),
        message: job.error_message.as_deref(),
    };
    let mut snapshot = job::snapshot(&job.id, &job.payload, &told);
    for (member, at) in [
        ("createdAt", Some(&job.created_at)),
        ("startedAt", job.started_at.as_ref()),
        ("completedAt", job.completed_at.as_ref()),
        ("updatedAt", Some(&job.updated_at)),
    ] {
        snapshot.insert(member.to_owned(), at.map(String::as_str).into());
    }
    snapshot.into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::candidates::plan::TOGETHER;

    #[test]
    fn a_page_that_was_not_read_is_said_as_the_incumbent_says_it() {
        for (unread, words) in [
            (Unread::Unreached(None), "failed."),
            (
                Unread::Unreached(Some("ECONNRESET")),
                "failed (ECONNRESET).",
            ),
            (Unread::Refused(429, Duration::ZERO), "failed (HTTP 429)."),
            (Unread::Cut(200, None), "returned invalid JSON (HTTP 200)."),
            (
                Unread::Cut(200, Some("UND_ERR_SOCKET")),
                "returned invalid JSON (HTTP 200, UND_ERR_SOCKET).",
            ),
            (Unread::Unasked, "is not at an address of its own."),
            (
                Unread::Endless,
                "was not read: the set is longer than 64 MiB.",
            ),
            (
                Unread::Late,
                "was not read: the set took longer than 40 seconds.",
            ),
        ] {
            let words = format!("Scryfall /cards/:id {words}");
            assert_eq!(refusal("/cards/:id", unread), words);
        }
    }

    #[test]
    fn a_turn_that_only_records_changed_cards_again_ends_too() {
        let pace = Pace::new();
        pace.wrote_again(AGAIN - 1);
        assert!(!pace.tires(TURN));
        pace.wrote_again(1);
        assert!(!pace.tires(TURN - Duration::from_millis(1)));
        assert!(pace.tires(TURN));
        // One that got further is parked, and no attempt counts.
        pace.wrote();
        assert!(!pace.tires(TURN));
    }

    #[test]
    fn a_set_ends_well_within_the_lanes_pass() {
        // Measured with 2 ms added to each question to the database: 35 ms for a candidate, and
        // 6 s from a set of 5,000 cards that was read, and recorded before, to its first commit.
        let at_once = Duration::from_millis(35) * u32::try_from(TOGETHER).unwrap();
        let first = TURN.max(READING + Duration::from_secs(6));
        // The slice may be over just as the job is claimed.
        assert!(Imports::SLICE + first + at_once < Imports::SCHEDULE.pass_timeout);
        assert!(Imports::SCHEDULE.pass_timeout < Duration::from_secs(75));
    }
}
