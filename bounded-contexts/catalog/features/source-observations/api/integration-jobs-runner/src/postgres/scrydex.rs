//! The sets of Scrydex, whose requests are paid for. What it answered is kept until the set has its outcome,
//! so a turn that goes on with it does not ask for that again.
use super::*;
use crate::{
    run::planned,
    scrydex::{Bound, Pages, Plan, Wanted, known},
};
use catalog_control_plane_readiness::{
    readiness::ProviderUsageObservation,
    scrydex_usage_cache::{CompletedUsage, ScrydexUsageCache},
    scrydex_usage_ledger::{ScrydexUsageLedgerError, retain_scrydex_usage_observation},
};
use catalog_scope_sync_count_quote::{
    COUNT_LEDGER_APPEND_SQL, COUNT_LEDGER_LOCK_SQL, CountLedgerAppend, CountLedgerEventStamp,
    CountLedgerLock, CountLedgerOperationError, CountLedgerTransaction, CountLedgerWriteError,
    CurrentCount, USAGE_AUTHORITY_UPSERT_SQL, UsageAuthorityQuery, UsageAuthorityReads,
    UsageAuthorityRow, UsageAuthorityWrite, UsageHistoryQuery, UsageHistoryRow,
    UsageLedgerTransaction,
};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::list;
use chase_sets_catalog_provider_scope_refresh_runner::{
    Mapping, Output,
    postgres::{Listed, store},
};
use chase_sets_catalog_scrydex::{Scrydex, Unread, account};
use chase_sets_catalog_sync_scope_planner::{gates::Usage, scrydex as counts};
use std::sync::{LazyLock, MutexGuard, PoisonError};

/// The most bytes Scrydex may send of one set, whose cards stay in memory until they are recorded.
const MOST: usize = 16 << 20;
/// A page is only asked for with so much of the turn left, since one that is cut off may be paid for.
const ENOUGH: Duration = Duration::from_secs(20);
/// For how long a job that does not go on may find what was sent for it.
const KEPT: Duration = Duration::from_secs(10 * 60);
/// The most bytes that are kept for all jobs together: of two such sets, or of many of the usual length.
const ROOM: usize = 2 * MOST;

/// Whether the import `$1` belongs to a batch that was cancelled, as its run says. For a run that does not
/// say, it is the batch linked to it, else the last one with the set that was there before the run.
const CANCELLED: &str = "SELECT 1 FROM (
         SELECT job.job_id, batch.batch_id
         FROM catalog_source_observation_integration_durable_jobs job
         JOIN catalog_source_observation_integration_durable_jobs run
           ON run.job_id = job.payload->>'syncRunId' AND run.job_kind = 'catalog-sync-scope'
         CROSS JOIN LATERAL (
           SELECT unit.batch_id, unit.scope_record_id
           FROM catalog_scope_sync_batch_units unit
           JOIN catalog_scope_sync_batches starter ON starter.batch_id = unit.batch_id
           WHERE unit.scope_record_id = run.payload->'scope'->'reference'->>'scopeRecordId'
             AND CASE WHEN run.payload ? 'batchId' THEN unit.batch_id = run.payload->>'batchId'
                      ELSE starter.created_at <= run.created_at END
             AND unit.plan->'participationPreview'->'units' @> jsonb_build_array(
                   jsonb_build_object('unitKey', job.payload->'scope'->'ingestionUnitKey', 'selected', true))
           ORDER BY (unit.sync_run_id = run.job_id) IS TRUE DESC, starter.created_at DESC
           LIMIT 1
         ) AS batch
         WHERE job.job_kind = 'import'
           AND job.status IN ('queued', 'running')
           AND lower(btrim(job.payload->'scope'->>'provider')) = 'scrydex'
     ) AS import
     JOIN catalog_scope_sync_batches batch ON batch.batch_id = import.batch_id
     WHERE import.job_id = $1 AND batch.status = 'cancelled'";

const KEYLESS: &str = "Scrydex usage check skipped because API key or team ID is missing.";
const NO_KEY: &str = "Shared Scrydex credentials are required for Scrydex provider transport.";

/// The account that Scrydex is asked with.
#[derive(Clone)]
pub(super) struct Account {
    /// None without a key and a team that can be sent.
    client: Option<Scrydex>,
    /// Whose checks and counts are kept.
    environment: String,
    /// For each job that is at a set, the one that was taken up last at the end.
    bought: Arc<Mutex<Vec<Bought>>>,
}

/// What Scrydex sent for the set that a job is at.
struct Bought {
    job: String,
    set: String,
    /// The key and the version of the profile that the estimate and the place are by.
    profile: [String; 2],
    /// When a turn last took it up.
    since: Instant,
    estimate: Estimate,
    /// Where its options are kept, until they are.
    place: Option<Arc<Place>>,
    /// What each address answered.
    answers: Vec<(String, Answer)>,
}

#[derive(Clone)]
enum Answer {
    /// The JSON, and how long it was when it came.
    Body(Arc<str>, usize),
    /// Words of a refusal. It may be that Scrydex does not know the set.
    Unknown(String),
}

impl Bought {
    fn size(&self) -> usize {
        let size = |(_, answer): &(String, Answer)| match answer {
            Answer::Body(body, _) => body.len(),
            Answer::Unknown(words) => words.len(),
        };
        self.answers.iter().map(size).sum()
    }
}

/// Drops what was kept too long, and what was taken up longest ago where all of it is more than `room`. The
/// last one stays.
fn sweep(bought: &mut Vec<Bought>, room: usize) {
    bought.retain(|of| of.since.elapsed() < KEPT);
    let mut size: usize = bought.iter().map(Bought::size).sum();
    while size > room && bought.len() > 1 {
        size -= bought.remove(0).size();
    }
}

/// The options that what was read of a whole set is kept as. A later count finds there how many there are.
struct List<'a> {
    place: &'a Place,
    /// The options as JSON, and how many they are.
    options: String,
    count: i32,
    pages: Option<(i32, i32)>,
    fetched_at: String,
}

/// Where the options of a set are kept: `scrydexOptionCacheIdentity`.
struct Place {
    key: String,
    provider: String,
    profile: String,
    version: String,
    kind: &'static str,
    language: String,
    output: Output,
}

/// Why something was not read.
enum Missed {
    /// It may be that Scrydex does not know the set.
    Unknown(String),
    Halted(Halt),
}

impl From<Missed> for Halt {
    fn from(missed: Missed) -> Self {
        match missed {
            Missed::Unknown(words) => Self::Fail(words),
            Missed::Halted(halt) => halt,
        }
    }
}

impl Account {
    pub(super) fn read(variable: impl Fn(&str) -> Option<String>, stand_in: Option<&str>) -> Self {
        let client = || {
            let (key, team) = (variable("SCRYDEX_API_KEY")?, variable("SCRYDEX_TEAM_ID")?);
            Scrydex::new(&key, &team, stand_in)
        };
        Self {
            client: client(),
            environment: counted::environment(&variable),
            bought: Arc::default(),
        }
    }

    fn bought(&self) -> MutexGuard<'_, Vec<Bought>> {
        self.bought.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The estimate of an earlier turn of `job` for this set by the same version of the profile. The answers for
    /// the set stay by any version, and those for another set of the job are dropped.
    fn goes_on(&self, job: &str, set: &str, profile: &[String; 2]) -> Option<Estimate> {
        let mut bought = self.bought();
        sweep(&mut bought, ROOM);
        let at = bought.iter().position(|of| of.job == job)?;
        let mut of = bought.remove(at);
        if of.set != set {
            return None;
        }
        of.since = Instant::now();
        let estimate = (of.profile == *profile).then(|| of.estimate.clone());
        bought.push(of);
        estimate
    }

    /// The set that the lane is at was estimated. What was answered for it before stays.
    fn begun(&self, mut begun: Bought) {
        let mut bought = self.bought();
        if let Some(at) = bought.iter().position(|of| of.job == begun.job) {
            begun.answers = bought.remove(at).answers;
        }
        bought.push(begun);
    }

    /// What is kept for the set that the lane is at.
    fn with<T>(&self, of: impl FnOnce(&mut Bought) -> T) -> Result<T, Error> {
        self.bought().last_mut().map(of).ok_or(Error::State)
    }

    /// What Scrydex answered at `url` before.
    fn answer(&self, url: &str) -> Result<Option<Answer>, Error> {
        self.with(|bought| {
            let mut answers = bought.answers.iter();
            answers.find_map(|(at, answer)| (at == url).then(|| answer.clone()))
        })
    }

    fn hears(&self, url: &str, answer: Answer) -> Result<(), Error> {
        self.with(|bought| bought.answers.push((url.to_owned(), answer)))?;
        sweep(&mut self.bought(), ROOM);
        Ok(())
    }

    /// The set that `job` is at has its outcome, or the job failed.
    pub(super) fn forget(&self, job: &str) {
        let mut bought = self.bought();
        bought.retain(|of| of.job != job);
        sweep(&mut bought, ROOM);
    }
}

impl Imports {
    /// Records a set of Scrydex: how many observations, and those that belong to a sync run.
    pub(super) async fn scrydex(
        &self,
        claim: &mut Claim<'_, '_>,
        turn: &Turn<'_>,
        chosen: &Stored,
    ) -> Result<(usize, Vec<Matchable>), Halt> {
        let account = &self.settings.scrydex;
        let (unit, values) = (&turn.version.unit, &turn.target.values);
        known(unit).map_err(Halt::Fail)?;
        let plan = match Plan::read(unit, values) {
            Ok(plan) => plan,
            Err(words) => {
                // The account is asked before anything is planned.
                account.check(claim).await?;
                return Err(Halt::Fail(words));
            }
        };
        let (job, set) = (claim.job().id.clone(), turn.target.id.clone());
        let profile = [turn.version.key.clone(), turn.version.version.clone()];
        let estimate = match account.goes_on(&job, &set, &profile) {
            Some(estimate) => estimate,
            None => {
                let (estimate, place) = account.begin(claim, turn, &plan).await?;
                account.begun(Bought {
                    job,
                    set,
                    profile,
                    since: Instant::now(),
                    estimate: estimate.clone(),
                    place: place.map(Arc::new),
                    answers: Vec::new(),
                });
                estimate
            }
        };
        let requests = estimate.requests;
        turn.plans(estimate);
        // A set that cannot be recorded is not asked for.
        let contract = chosen.contract().map_err(Halt::Fail)?;
        let (pages, total) = account.buy(claim, turn, &plan, requests).await?;
        if let Some(place) = account.with(|bought| bought.place.clone())? {
            let list = List::of(&place, &plan, &pages, total)?;
            let keep = async |held: &mut Held<'_, '_>| Ok(list.keep(held, &plan, turn).await?);
            claim.on(keep).await?;
            account.with(|bought| bought.place = None)?;
        }
        let mut recording = Recording::new(claim, turn, &contract)?;
        for (url, items) in &pages {
            for item in items {
                let payloads = match plan.wanted {
                    Wanted::Set => Ok(vec![plan.reference(item.clone(), url)]),
                    Wanted::Card | Wanted::Cards => plan.cards(item, url),
                    _ => plan.product(item, url).map(|payload| vec![payload]),
                };
                recording.take(claim, payloads).await?;
            }
        }
        recording.flush(claim).await?;
        Ok((recording.observed, recording.rows))
    }
}

impl Account {
    /// Asks what the account used, and keeps what it says.
    async fn check(&self, claim: &mut Claim<'_, '_>) -> Result<ProviderUsageObservation, Halt> {
        let slot = account::slot(&self.environment);
        if self.client.is_some() && slot.is_none() {
            // The host does not serve the lane with a key there.
            let words = "Imports from 'scrydex' are not served here.";
            return Err(Halt::Fail(words.into()));
        }
        let seen = match &self.client {
            Some(client) => client.live().await,
            None => keyless(),
        };
        let seen = seen.ok_or(Error::State)?;
        if let Some(slot) = &slot {
            // In a transaction of its own: whoever has the ledger may wait for the row of this job.
            let keep = async |handler: &mut Handler<'_>| retain(handler, slot, &seen).await;
            claim.steps().await?.on("catalog", keep).await?;
        }
        Ok(seen)
    }

    /// Checks the account, and estimates the import by what Catalog counted.
    async fn begin(
        &self,
        claim: &mut Claim<'_, '_>,
        turn: &Turn<'_>,
        plan: &Plan,
    ) -> Result<(Estimate, Option<Place>), Halt> {
        let seen = self.check(claim).await?;
        let (place, counted) = self.place(claim, turn, plan).await?;
        let usage = match &self.client {
            Some(_) => account::planned(&seen),
            None => Usage {
                check: "unavailable",
                credits: Some(KEYLESS),
                degraded: None,
            },
        };
        Ok((plan.estimate(counted, &usage), place))
    }

    /// All of the set. Scrydex is asked for what earlier turns did not get.
    async fn buy(
        &self,
        claim: &mut Claim<'_, '_>,
        turn: &Turn<'_>,
        plan: &Plan,
        planned: Option<u64>,
    ) -> Result<Whole, Halt> {
        let client = self.client.as_ref();
        let client = client.ok_or_else(|| Halt::Fail(NO_KEY.into()))?;
        let mut asking = Asking {
            client,
            account: self,
            until: turn.pace.began + READING,
            left: MOST,
            bound: Bound::new(planned),
            has_paid: &turn.pace.has_paid,
            has_got: false,
        };
        asking.all(claim, plan).await
    }

    /// Where the list of the set is kept, and what was counted of it: how much there is, and how much of
    /// it a page has. `scrydexOptionCacheIdentity` and `readScrydexExpansionEstimate`
    async fn place(
        &self,
        claim: &mut Claim<'_, '_>,
        turn: &Turn<'_>,
        plan: &Plan,
    ) -> Result<(Option<Place>, Option<(u64, u64)>), Halt> {
        if !plan.has_pages() {
            return Ok((None, None));
        }
        let (unit, kind) = (&turn.version.unit, kind(plan));
        let language = turn.target.values.get("languageCode").map(String::as_str);
        let look = async |held: &mut Held<'_, '_>| {
            let stored = versions(&**held, counts::PROVIDER).await?;
            let profiles: Vec<_> = stored.iter().map(planned).collect();
            let count = counts::count(&profiles, unit, plan.id(), language).map_err(Halt::Fail)?;
            let profile = counts::counted_by(&profiles, unit, kind);
            let Some((count, profile)) = count.zip(profile) else {
                return Ok((None, None));
            };
            let query = counted::query(&self.environment, &count).ok_or(Error::State)?;
            let slot = counted::slot(&self.environment);
            let cache = CurrentCount::of(&slot, &query).ok_or(Error::State)?.cache();
            let mut queries = list(&profile.record["profile"], "optionQueries").iter();
            let output = queries.find(|query| answers(query, kind));
            let output =
                output.and_then(|query| serde_json::from_value(query["output"].clone()).ok());
            let place = Place {
                key: cache.ok_or(Error::State)?.binding().to_owned(),
                provider: profile.provider().to_owned(),
                profile: js::trim(&count.profile_key).to_lowercase(),
                version: js::trim(&count.profile_version).to_owned(),
                kind,
                language: count.language,
                output: output.ok_or(Error::State)?,
            };
            let source = counted::current(&**held, &self.environment, &query).await?;
            let counted = source.and_then(|source| {
                let number = |member: &str| source[member].as_u64();
                number("totalCount").zip(number("pageSize"))
            });
            Ok((Some(place), counted))
        };
        claim.on(look).await
    }
}

/// The check of an account whose key or team is missing.
fn keyless() -> Option<ProviderUsageObservation> {
    let unavailable = CompletedUsage::Unavailable {
        code: Some("credential-missing".into()),
        degraded_diagnostic: None,
        credit_diagnostic: Some(KEYLESS.into()),
    };
    Some(ScrydexUsageCache::default().beside(now().ok()?, unavailable))
}

/// What the profile's list of a set is called.
fn kind(plan: &Plan) -> &'static str {
    match plan.wanted {
        Wanted::SealedProducts => "sealed-products",
        _ => "cards",
    }
}

/// `matchesOptionQuery`
fn answers(query: &Value, kind: &str) -> bool {
    query["queryKind"] == kind || list(query, "queryKeySynonyms").contains(&kind.into())
}

impl<'a> List<'a> {
    fn of(
        place: &'a Place,
        plan: &Plan,
        pages: &[(String, Vec<Value>)],
        total: Option<(u64, u64)>,
    ) -> Result<Self, Halt> {
        let items: Vec<Value> = pages.iter().flat_map(|(_, items)| items).cloned().collect();
        let records = plan.options(&items).map_err(Halt::Fail)?;
        let mapping = Mapping {
            provider: &place.provider,
            kind: place.kind,
            language: &place.language,
            parent: Some(plan.id()),
            output: &place.output,
        };
        let options = mapping.options(&records);
        let whole = |number: u64| i32::try_from(number).ok();
        Ok(Self {
            count: i32::try_from(options.len()).map_err(|_| Error::State)?,
            options: js::stringify(&Value::Array(options)),
            pages: total.and_then(|(total, size)| whole(total).zip(whole(size))),
            fetched_at: now()?,
            place,
        })
    }

    async fn keep(&self, handler: &Handler<'_>, plan: &Plan, turn: &Turn<'_>) -> Result<(), Error> {
        let place = self.place;
        let listed = Listed {
            cache_key: &place.key,
            provider_key: counts::PROVIDER,
            profile_key: &place.profile,
            profile_version: &place.version,
            unit_key: &turn.version.unit,
            query_kind: place.kind,
            language_code: &place.language,
            parent_value: plan.id(),
            options: &self.options,
            count: self.count,
            pages: self.pages,
            fetched_at: &self.fetched_at,
        };
        store(handler, &listed).await
    }
}

/// What is asked of Scrydex for one set.
struct Asking<'a> {
    client: &'a Scrydex,
    account: &'a Account,
    until: Instant,
    left: usize,
    bound: Bound,
    has_paid: &'a Cell<bool>,
    /// Whether this turn got an answer.
    has_got: bool,
}

/// The records of a set with their addresses, and how many there are and how many a page has where every
/// page said so.
type Whole = (Vec<(String, Vec<Value>)>, Option<(u64, u64)>);

impl Asking<'_> {
    async fn all(&mut self, claim: &mut Claim<'_, '_>, plan: &Plan) -> Result<Whole, Halt> {
        match plan.wanted {
            Wanted::Set => Ok((vec![self.set(claim, plan).await?], None)),
            Wanted::Card | Wanted::SealedProduct => {
                let url = plan.url();
                let body = self.ask(claim, &url).await?;
                Ok((vec![(url, vec![body])], None))
            }
            Wanted::Cards => Ok(self.pages(claim, plan.pages()).await?),
            Wanted::SealedProducts => self.sealed(claim, plan).await,
        }
    }

    /// `fetchScrydexExpansionForSetReference`
    async fn set(
        &mut self,
        claim: &mut Claim<'_, '_>,
        plan: &Plan,
    ) -> Result<(String, Vec<Value>), Halt> {
        let url = plan.url();
        let words = match self.ask(claim, &url).await {
            Ok(body) => match plan.set(&body) {
                Some(set) => return Ok((url, vec![set])),
                None => plan.nameless(),
            },
            Err(Missed::Unknown(words)) => words,
            Err(missed) => return Err(missed.into()),
        };
        let found = self.named(claim, plan).await?;
        let (url, set) = found.ok_or(Halt::Fail(words))?;
        Ok((url, vec![set]))
    }

    /// `fetchScrydexExpansionChildPagedJson` of sealed products.
    async fn sealed(&mut self, claim: &mut Claim<'_, '_>, plan: &Plan) -> Result<Whole, Halt> {
        let words = match self.pages(claim, plan.pages()).await {
            Err(Missed::Unknown(words)) => words,
            read => return Ok(read?),
        };
        let found = self.named(claim, plan).await?;
        let (_, set) = found.ok_or(Halt::Fail(words))?;
        match set["id"].as_str().filter(|id| *id != plan.id()) {
            // Scrydex knows the set, and no products of it.
            None => Ok((Vec::new(), None)),
            Some(id) => {
                let (pages, _) = self.pages(claim, plan.sealed(id)).await?;
                Ok((pages, None))
            }
        }
    }

    /// `findScrydexExpansionFromList`
    async fn named(
        &mut self,
        claim: &mut Claim<'_, '_>,
        plan: &Plan,
    ) -> Result<Option<(String, Value)>, Halt> {
        let (pages, _) = self.pages(claim, plan.sets()).await?;
        let mut pages = pages.into_iter();
        Ok(pages.find_map(|(url, sets)| Some((url, plan.named(&sets)?))))
    }

    async fn pages(
        &mut self,
        claim: &mut Claim<'_, '_>,
        mut pages: Pages,
    ) -> Result<Whole, Missed> {
        let fail = |words: String| Missed::Halted(Halt::Fail(words));
        let mut read = Vec::new();
        while let Some(url) = pages.next().map(str::to_owned) {
            let body = self.ask(claim, &url).await?;
            let items = pages.take(&body, &self.bound).map_err(fail)?.to_vec();
            read.push((url, items));
        }
        Ok((read, pages.total()))
    }

    /// What Scrydex answers at `url`. An address that an earlier turn has the answer of is counted and not
    /// asked for again.
    async fn ask(&mut self, claim: &mut Claim<'_, '_>, url: &str) -> Result<Value, Missed> {
        let fail = |words: String| Missed::Halted(Halt::Fail(words));
        let broken = |error: Error| Missed::Halted(error.into());
        self.bound.take(url).map_err(fail)?;
        match self.account.answer(url).map_err(broken)? {
            Some(Answer::Body(body, length)) => {
                self.left = self.left.saturating_sub(length);
                return serde_json::from_str(&body).map_err(|_| broken(Error::State));
            }
            Some(Answer::Unknown(words)) => return Err(Missed::Unknown(words)),
            None => {}
        }
        if self.until.saturating_duration_since(Instant::now()) < ENOUGH {
            return Err(Missed::Halted(Halt::Pause));
        }
        // Each page is paid for, so none is asked for once the batch was cancelled or the claim is lost.
        let job = claim.job().id.clone();
        let look = async |held: &mut Held<'_, '_>| {
            let rows = held.rows(CANCELLED, &[&job]).await?;
            Ok(!rows.is_empty())
        };
        if claim.on(look).await.map_err(Missed::Halted)? {
            let words = "The batch of this import was cancelled.";
            return Err(Missed::Halted(Halt::Fail(words.into())));
        }
        // Otherwise only a worker that stops ends it.
        let goes_on = claim.check_since(std::time::Instant::now(), Duration::MAX);
        goes_on.map_err(Missed::Halted)?;
        self.has_paid.set(true);
        let unread = match self.client.read(url, self.left, self.until).await {
            Ok((body, length)) => {
                self.left -= length;
                self.has_got = true;
                let kept = Answer::Body(body.to_string().into(), length);
                self.account.hears(url, kept).map_err(broken)?;
                return Ok(body);
            }
            // The next turn has more time for it.
            Err(Unread::Late) if self.has_got => return Err(Missed::Halted(Halt::Pause)),
            Err(unread) => unread,
        };
        let words = match unread {
            Unread::Refused(refusal) if refusal.may_be_unknown() => {
                let kept = Answer::Unknown(refusal.says.clone());
                self.account.hears(url, kept).map_err(broken)?;
                self.has_got = true;
                return Err(Missed::Unknown(refusal.says));
            }
            Unread::Refused(refusal) => refusal.says,
            Unread::Unasked => "Scrydex is not asked at an address of its own.".into(),
            Unread::Cut => "fetch failed".into(),
            Unread::Garbled => "Scrydex sent an answer that is no JSON.".into(),
            Unread::Endless => format!("The Scrydex set is longer than {} MiB.", MOST >> 20),
            Unread::Late => {
                let most = READING.as_millis();
                format!("Scrydex request did not finish within {most} ms.")
            }
        };
        Err(Missed::Halted(Halt::Fail(words)))
    }
}

/// The statements of the ledger with their times, numbers and documents bound as texts.
static APPEND: LazyLock<String> = LazyLock::new(|| {
    let typed = COUNT_LEDGER_APPEND_SQL.replace("$9::", "$9::text::");
    typed.replace("$10::", "$10::text::")
});
static AUTHORITY: LazyLock<String> = LazyLock::new(|| {
    let typed = USAGE_AUTHORITY_UPSERT_SQL.replace("$2::", "$2::text::");
    typed
        .replace("$3::", "$3::text::")
        .replace("$4::", "$4::text::")
});

/// Keeps one check of the account in the transaction of `handler`.
async fn retain(
    handler: &Handler<'_>,
    slot: &account::CountAccountSlot,
    seen: &ProviderUsageObservation,
) -> Result<(), Error> {
    let rows = handler.rows("SELECT gen_random_uuid()::text", &[]).await?;
    let event_id = Some(at(rows.first().ok_or(Error::State)?, 0)?);
    let open = async || Ok(Ledger { handler, event_id });
    let kept = retain_scrydex_usage_observation(slot, seen, open).await;
    kept.map_err(|unkept| match unkept {
        ScrydexUsageLedgerError::Open(error)
        | ScrydexUsageLedgerError::Ledger(
            CountLedgerWriteError::Commit(error)
            | CountLedgerWriteError::Rollback { error, .. }
            | CountLedgerWriteError::Operation(CountLedgerOperationError::Storage(error)),
        ) => error,
        _ => Error::State,
    })
}

/// The ledger of counts in a transaction that its caller ends.
struct Ledger<'a, 'h> {
    handler: &'a Handler<'h>,
    /// For the one event it keeps.
    event_id: Option<String>,
}

impl CountLedgerTransaction<Error> for Ledger<'_, '_> {
    async fn lock_headroom(&mut self, lock: CountLedgerLock) -> Result<(), Error> {
        let binding = lock.binding();
        let binds: [&(dyn ToSql + Sync); 1] = [&binding];
        let rows = self.handler.rows(COUNT_LEDGER_LOCK_SQL, &binds).await?;
        drop(rows);
        Ok(())
    }

    async fn append_count_event(&mut self, event: CountLedgerAppend<'_>) -> Result<(), Error> {
        let binds = event.bindings();
        let binds: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|bind| bind as _).collect();
        self.handler.run(&APPEND, &binds).await.map(drop)
    }

    fn now_unix_ms(&self) -> i64 {
        counted::millis()
    }

    fn new_event_stamp(&mut self) -> Result<CountLedgerEventStamp, Error> {
        Ok(CountLedgerEventStamp {
            event_id: self.event_id.take().ok_or(Error::State)?,
            now_unix_ms: counted::millis(),
        })
    }

    async fn commit(self) -> Result<(), Error> {
        Ok(())
    }

    /// Its caller is told of the error, and ends the transaction by it.
    async fn rollback(self) -> Result<(), Error> {
        Ok(())
    }
}

impl UsageAuthorityReads<Error> for Ledger<'_, '_> {
    async fn usage_authority_row(
        &mut self,
        query: UsageAuthorityQuery<'_>,
    ) -> Result<Option<UsageAuthorityRow>, Error> {
        let [slot] = query.bindings();
        counted::usage(self.handler, slot).await
    }

    async fn usage_history_after(
        &mut self,
        query: UsageHistoryQuery<'_>,
    ) -> Result<Vec<UsageHistoryRow>, Error> {
        let [slot, after] = query.bindings();
        counted::usage_after(self.handler, slot, after).await
    }
}

impl UsageLedgerTransaction<Error> for Ledger<'_, '_> {
    async fn write_usage_authority(&mut self, write: UsageAuthorityWrite<'_>) -> Result<(), Error> {
        let binds = write.bindings();
        let binds: Vec<&(dyn ToSql + Sync)> = binds.iter().map(|bind| bind as _).collect();
        self.handler.run(&AUTHORITY, &binds).await.map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const UNIT: &str = "scrydex:one-piece:single-card:source-observation-import";

    fn by(version: &str) -> [String; 2] {
        ["pirates".into(), version.into()]
    }

    fn take_up(account: &Account, job: &str, bytes: usize) {
        let values = std::collections::BTreeMap::from([("expansionId", "OP01".to_owned())]);
        let usage = Usage {
            check: "unavailable",
            credits: None,
            degraded: None,
        };
        account.begun(Bought {
            job: job.into(),
            set: "set:OP01".into(),
            profile: by("1"),
            since: Instant::now(),
            estimate: Plan::read(UNIT, &values).unwrap().estimate(None, &usage),
            place: None,
            answers: Vec::new(),
        });
        let body = Answer::Body("x".repeat(bytes).into(), bytes);
        assert!(account.hears(job, body).is_ok());
    }

    fn jobs(account: &Account) -> Vec<String> {
        account.bought().iter().map(|of| of.job.clone()).collect()
    }

    #[test]
    fn what_was_answered_is_kept_for_each_job_that_goes_on() {
        let account = Account::read(|_| None, None);
        for job in ["a", "b", "c"] {
            take_up(&account, job, 1);
        }
        assert!(account.goes_on("a", "set:OP01", &by("1")).is_some());
        assert!(matches!(account.answer("a"), Ok(Some(Answer::Body(..)))));
        assert!(matches!(account.answer("b"), Ok(None)));
        account.forget("c");
        assert_eq!(jobs(&account), ["b", "a"]);
        // By another version of the profile it is estimated anew, and nothing is asked for again.
        assert!(account.goes_on("b", "set:OP01", &by("2")).is_none());
        take_up(&account, "b", 1);
        let answers = account.with(|bought| bought.answers.len());
        assert!(matches!(answers, Ok(2)));
        // Another set of the job begins anew.
        assert!(account.goes_on("a", "set:OP02", &by("1")).is_none());
        assert_eq!(jobs(&account), ["b"]);
    }

    #[test]
    fn what_was_taken_up_longest_ago_makes_room() {
        let account = Account::read(|_| None, None);
        for job in ["a", "b"] {
            take_up(&account, job, MOST);
        }
        assert_eq!(jobs(&account), ["a", "b"]);
        assert!(account.goes_on("a", "set:OP01", &by("1")).is_some());
        take_up(&account, "c", 1);
        assert_eq!(jobs(&account), ["a", "c"]);
        let long_ago = Instant::now().checked_sub(KEPT);
        account.bought()[0].since = long_ago.expect("a clock that runs for 10 minutes");
        account.forget("none");
        assert_eq!(jobs(&account), ["c"]);
    }
}
