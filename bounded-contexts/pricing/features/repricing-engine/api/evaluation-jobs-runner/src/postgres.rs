//! The lane: a round's transactions, and the commands between them.
use crate::round::{
    EVALUATED, Evaluated, Job, Market, Outcome, Plan, Step, Turn, direction, plans, sellers,
};
use chase_sets_marketplace_listing_command_runner::{
    Decision,
    postgres::{Prices, TARGET as MARKETPLACE, TERMS, pause, publish},
};
use chase_sets_pricing_repricing_round_inputs::postgres::{INVENTORY, Withheld};
use chase_sets_pricing_repricing_round_planner::{ForecastCurve, Refusal, plan_round};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
    sweeps::Done,
};
use chase_sets_projection_runner::{
    postgres::{
        Audit,
        append::{Append, Context, Decided, now},
        lane::{Claim, Ended, Halt, Held, Jobs, Lane, Record, run_lane_fenced},
    },
    time::iso,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    num::NonZeroU32,
    time::{Duration, Instant},
};
use tables::{Lease, Read, milliseconds};

mod tables;

/// The contexts a round works on beside Pricing's: Marketplace, for its listings and
/// its terms, and Inventory, for the names of a seller's stock.
pub const FURTHER: &[&str] = &[MARKETPLACE, TERMS, INVENTORY];

/// How long a slice sends commands no earlier slice sent.
const LIMIT: Duration = Duration::from_secs(20);
/// A third of what the product's lease lasts.
const RENEWAL: Duration = Duration::from_secs(10);

/// One leased pass of `pricing.repricing-evaluation-jobs`.
pub async fn run_evaluations(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    run_lane_fenced(&Evaluations, interval_ms, target, control, owner).await
}

/// Public so the host's registry reads its schedule.
pub struct Evaluations;

impl Lane for Evaluations {
    const SCHEDULE: Schedule = Schedule {
        name: "job:pricing.repricing-evaluation-jobs.lane-1",
        target: "pricing",
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
    const JOBS: Jobs = Jobs {
        snapshot,
        ..Jobs::new(
            "pricing_repricing_evaluation_jobs",
            "pricing_repricing_evaluation_job_events",
            &["repricing-evaluation"],
        )
    };
    const FAILED: &'static str = "This repricing round could not finish.";
    const TERMINALS: Option<&'static str> = Some(MARKETPLACE);

    /// `processNextEvaluationJob`.
    async fn run(&self, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
        let record = claim.job();
        let job = Job::read(&record.payload).ok_or(Error::Handler)?;
        let lease = Lease {
            key: job.lease(),
            holder: format!("{}:{}", record.id, record.attempt),
        };
        let mut session = Session {
            before: record.progress[SENT].as_u64().unwrap_or(0),
            lease,
            renewed: Instant::now(),
            began: Instant::now(),
            sent: 0,
            claim,
        };
        match session.round(&job).await {
            Ok(ended) => Ok(ended),
            Err(stop) => session.leave(stop).await,
        }
    }

    fn failed(&self, job: &Record, _: &str) -> Value {
        without(progress("failed", &job.progress), &[SENT])
    }
}

/// Which listings the job reserved a change for, by evaluation.
const RESERVED: &str = "changesReserved";
/// How many commands the job has sent, in all its slices.
const SENT: &str = "commandsSent";

/// `toDurableJobPublicSnapshot`, without what the job keeps for itself.
fn snapshot(job: &Record) -> Value {
    let mut shown = job.public();
    shown["progress"] = without(shown["progress"].take(), &[RESERVED, SENT]);
    shown
}

fn without(mut progress: Value, names: &[&str]) -> Value {
    if let Some(members) = progress.as_object_mut() {
        members.retain(|name, _| !names.contains(&name.as_str()));
    }
    progress
}

/// `RepricingEvaluationJobProgress` of a round without a result, which keeps what
/// `saved` says of the job's own.
fn progress(phase: &str, saved: &Value) -> Value {
    let mut progress = json!({
        "phase": phase,
        "policiesEvaluated": 0,
        "listingsEvaluated": 0,
        "listingsChanged": 0,
    });
    for name in [RESERVED, SENT] {
        if let Some(kept) = saved.get(name) {
            progress[name] = kept.clone();
        }
    }
    progress
}

/// Why a round stopped before its end.
enum Stop {
    Halt(Halt),
    /// Another round of the product has its lease.
    Contended,
}

impl From<Halt> for Stop {
    fn from(halt: Halt) -> Self {
        Self::Halt(halt)
    }
}

impl From<Error> for Stop {
    fn from(error: Error) -> Self {
        Self::Halt(error.into())
    }
}

impl From<Refusal> for Stop {
    fn from(refusal: Refusal) -> Self {
        Self::Halt(Halt::Fail(refusal.to_string()))
    }
}

/// A slice of a round, which writes only while it holds the product's lease.
struct Session<'c, 'a, 's> {
    claim: &'c mut Claim<'a, 's>,
    lease: Lease,
    renewed: Instant,
    began: Instant,
    /// How many commands this slice has sent, and how many the ones before it had.
    sent: u64,
    before: u64,
}

impl Session<'_, '_, '_> {
    /// Takes the product's lease and says that the round is under way.
    async fn begin(&mut self) -> Result<(), Stop> {
        let (at, lease) = (Instant::now(), &self.lease);
        let started = progress("evaluating", &self.claim.job().progress);
        let begun = self.claim.on(async |held: &mut Held<'_, '_>| {
            let acquired = lease.acquire(held).await?;
            if acquired {
                held.save(&started, None).await?;
            }
            Ok(acquired)
        });
        if !begun.await? {
            return Err(Stop::Contended);
        }
        self.renewed = at;
        Ok(())
    }

    /// `Claim::on`, only while the product's lease is held.
    async fn on<T>(
        &mut self,
        work: impl AsyncFn(&mut Held<'_, '_>) -> Result<T, Halt>,
    ) -> Result<T, Stop> {
        let (at, lease) = (Instant::now(), &self.lease);
        let done = self.claim.on(async |held: &mut Held<'_, '_>| {
            if !lease.renew(held).await? {
                return Ok(None);
            }
            work(held).await.map(Some)
        });
        let done = done.await?.ok_or(Stop::Contended)?;
        self.renewed = at;
        Ok(done)
    }

    /// Asked before each command: a slice sends again what the ones before it sent,
    /// one more, and what its time leaves room for.
    async fn command(&mut self) -> Result<(), Stop> {
        if self.sent > self.before {
            self.claim.check_since(self.began, LIMIT)?;
        }
        if self.renewed.elapsed() >= RENEWAL {
            self.on(async |_: &mut Held<'_, '_>| Ok(())).await?;
        }
        self.sent += 1;
        Ok(())
    }

    /// Gives up the product's lease, and the claim as the round stopped.
    async fn leave(&mut self, stop: Stop) -> Result<Ended, Halt> {
        let lease = &self.lease;
        let mut kept = self.claim.job().progress.clone();
        kept[SENT] = self.sent.max(self.before).into();
        match stop {
            // The job waits like one that failed for a passing reason. What it sent is
            // answered from its receipts when it is sent again.
            Stop::Contended => {
                let queued = progress("queued", &kept);
                let wait = async |held: &mut Held<'_, '_>| {
                    lease.release(held).await?;
                    held.save(&queued, None).await?;
                    held.requeue().await
                };
                self.claim.on(wait).await
            }
            Stop::Halt(Halt::Pause) => {
                let paused = progress("evaluating", &kept);
                let park = async |held: &mut Held<'_, '_>| {
                    lease.release(held).await?;
                    held.save(&paused, None).await
                };
                self.claim.on(park).await?;
                Err(Halt::Pause)
            }
            // Nothing more may be written for this claim or in this pass.
            Stop::Halt(halt) if ends(&halt) => Err(halt),
            Stop::Halt(halt) => {
                let release = async |held: &mut Held<'_, '_>| Ok(lease.release(held).await?);
                match self.claim.on(release).await {
                    Err(after) if ends(&after) => Err(after),
                    // One that was not released runs out.
                    _ => Err(halt),
                }
            }
        }
    }
}

fn ends(halt: &Halt) -> bool {
    matches!(halt, Halt::Lost | Halt::Error(Error::Drain | Error::Lease))
}

/// What a command came to. One that waits on an open request is not decided, and the
/// product's other listings still get their round.
fn outcome(sent: Result<Decision, Halt>) -> Result<Outcome, Halt> {
    match sent {
        Ok(decision) => Ok((&decision).into()),
        Err(Halt::Error(Error::Unsettled)) => Ok(Outcome::Error),
        Err(halt) => Err(halt),
    }
}

impl Session<'_, '_, '_> {
    /// `executeAdmittedProductRound`.
    async fn round(&mut self, job: &Job) -> Result<Ended, Stop> {
        self.begin().await?;
        let at = now()?;
        let read = self.on(async |held: &mut Held<'_, '_>| Ok(tables::read(held, job, &at).await?));
        let Read {
            policy,
            loaded,
            sales,
        } = read.await?;
        let round = &loaded.round;
        let evaluations = plan_round(round, &at, &tables::planned(&policy))?.evaluations;
        let plans = plans(job, round, evaluations).ok_or(Error::State)?;
        let day = at.get(..10).ok_or(Error::State)?;
        let (mut plans, state) = self
            .on(async |held: &mut Held<'_, '_>| {
                let plans = reserve(held, &plans, day).await?;
                Ok((plans, tables::state(held, job).await?))
            })
            .await?;
        let frozen = match &state {
            Some(state) => state.freeze(milliseconds(&now()?)?),
            None => None,
        };
        let frozen = frozen.map(|until| iso(until).ok_or(Error::State));
        let frozen = frozen.transpose()?;
        if frozen.is_none() {
            let gate = async |held: &mut Held<'_, '_>, plan: &Plan| {
                let read = (at.as_str(), milliseconds(&at)?);
                Ok(tables::gate(held, plan, read, &policy).await?)
            };
            for plan in &mut plans {
                let own = &*plan;
                let steps = self.on(async |held: &mut Held<'_, '_>| gate(held, own).await);
                match steps.await? {
                    None => plan.stopped = true,
                    Some(steps) => {
                        for (line, step) in plan.lines.iter_mut().zip(steps) {
                            line.step = step;
                        }
                        self.pauses(job, plan, &at).await?;
                    }
                }
            }
            self.prices(job, &mut plans, &at).await?;
        }

        let model = &round.json()["demandCurve"]["modelVersion"];
        let curve = round.demand_curve.as_ref().map(|curve| {
            Ok::<_, Error>(ForecastCurve {
                model: model.as_str().ok_or(Error::State)?,
                points: &curve.points,
                sales: &sales,
            })
        });
        let market = Market {
            version: round.demand_curve.as_ref().map(|curve| curve.version),
            curve: curve.transpose()?,
        };
        let evaluated_at = now()?;
        let of = |plan: &Plan| plan.evaluated(job, &market, frozen.as_deref(), &evaluated_at);
        let evaluated = plans.iter().map(of).collect::<Result<Vec<_>, _>>()?;
        // A product no policy prices any more ends its run of rounds, but not one whose
        // policies are only left out of this one.
        let none = round.listings.is_empty() && loaded.withheld.is_empty() && state.is_some();
        let follows = frozen.is_none() && (!evaluated.is_empty() || none);
        let lease = self.lease.clone();
        self.on(async |held: &mut Held<'_, '_>| {
            let turn = match follows {
                true => {
                    let direction = direction(&evaluated);
                    Some(tables::follow(held, job, direction, &policy).await?)
                }
                false => None,
            };
            record(held, &evaluated, turn.as_ref(), day).await?;
            lease.release(held).await?;
            if loaded.withheld.is_empty() {
                let result = result(job, &evaluated, turn.as_ref());
                let mut completed = result.clone();
                completed["phase"] = json!("completed");
                return held.complete(&completed, &result).await;
            }
            let failed = without(progress("failed", &held.job().progress), &[SENT]);
            held.fail(&failed, &left_out(&loaded.withheld)).await
        })
        .await
    }

    /// Pauses the listings of a policy that wait for an input.
    async fn pauses(&mut self, job: &Job, plan: &mut Plan, at: &str) -> Result<(), Stop> {
        let (seller, policy) = (&plan.seller, &plan.policy);
        for line in &mut plan.lines {
            if line.step != Step::Pause {
                continue;
            }
            self.command().await?;
            let listing = line.listing();
            let key = job.key(listing, "pause");
            let sent = pause(self.claim, seller, &key, listing, &line.planned).await;
            let outcome = outcome(sent)?;
            if matches!(outcome, Outcome::Applied | Outcome::NoOp) {
                self.on(async |held: &mut Held<'_, '_>| {
                    Ok(tables::paused(held, listing, policy, at).await?)
                })
                .await?;
            }
            line.outcome = Some(outcome);
        }
        Ok(())
    }

    /// Prices the listings that may change, one seller's after another's, and puts
    /// those on sale again whose input came back.
    async fn prices(&mut self, job: &Job, plans: &mut [Plan], at: &str) -> Result<(), Stop> {
        let mut sellers: Vec<String> = Vec::new();
        for plan in plans.iter().filter(|plan| !plan.stopped) {
            if !sellers.contains(&plan.seller) {
                sellers.push(plan.seller.clone());
            }
        }
        'sellers: for seller in &sellers {
            let mut terms: Option<Prices> = None;
            for plan in plans.iter_mut() {
                if plan.stopped || plan.seller != *seller {
                    continue;
                }
                for place in plan.priced() {
                    let line = &mut plan.lines[place];
                    let Some(asked) = line.reprice()? else {
                        continue;
                    };
                    self.command().await?;
                    let prices = match &terms {
                        Some(prices) => prices,
                        None => match Prices::open(self.claim, seller).await {
                            Ok(prices) => terms.insert(prices),
                            // None of the seller's listings can be priced by terms that
                            // cannot be read. The other sellers' can.
                            Err(Halt::Error(Error::Handler | Error::State | Error::Unsettled)) => {
                                continue 'sellers;
                            }
                            Err(halt) => return Err(halt.into()),
                        },
                    };
                    let listing = line.listing().to_owned();
                    let key = job.price_key(&listing);
                    let (sent, standing) = match prices.reprice(self.claim, &key, &asked).await {
                        Ok(repriced) => (Ok(repriced.decision), repriced.standing),
                        Err(halt) => (Err(halt), None),
                    };
                    let mut priced = outcome(sent)?;
                    let made = matches!(priced, Outcome::Applied | Outcome::NoOp);
                    if made && line.step == Step::Resume {
                        self.command().await?;
                        let key = job.key(&listing, "publish");
                        let sent = publish(self.claim, seller, &key, &listing, standing).await;
                        match outcome(sent)? {
                            Outcome::Applied | Outcome::NoOp => {
                                self.on(async |held: &mut Held<'_, '_>| {
                                    Ok(tables::resumed(held, &listing, at).await?)
                                })
                                .await?;
                                priced = Outcome::Applied;
                            }
                            // A price that was applied stays a change. The listing stays
                            // paused, and a later round tries again.
                            refused if priced == Outcome::NoOp => priced = refused,
                            _ => {}
                        }
                    }
                    line.outcome = Some(priced);
                }
            }
        }
        Ok(())
    }
}

/// The plans whose evaluations are not recorded yet, with the changes their sellers may
/// still make today. The job keeps which those are, so that it does not reserve them a
/// second time.
async fn reserve(held: &mut Held<'_, '_>, plans: &[Plan], day: &str) -> Result<Vec<Plan>, Halt> {
    let streams: Vec<_> = plans.iter().map(Plan::stream).collect();
    let recorded = tables::recorded(held, &streams).await?;
    let left = plans
        .iter()
        .filter(|plan| !recorded.contains(&plan.stream()));
    let mut plans: Vec<Plan> = left.cloned().collect();
    let mut progress = held.job().progress.clone();
    let mut reserved = progress[RESERVED].take();
    if !reserved.is_object() {
        reserved = json!({});
    }
    for plan in &mut plans {
        plan.hold(&reserved, day);
    }
    // Sellers in one order, so that two rounds never wait for each other's budgets.
    let mut order: Vec<&mut Plan> = plans.iter_mut().collect();
    order.sort_by(|a, b| a.seller.cmp(&b.seller));
    let mut saves = false;
    for plan in order {
        let asked = plan.missing().len();
        if asked == 0 {
            continue;
        }
        saves = true;
        let of = (plan.seller.as_str(), day);
        let added = tables::reserve(held, of, plan.limit, asked).await?;
        if added > 0 {
            reserved[&plan.evaluation] = plan.reserved(&reserved, day, added);
            plan.allow(added);
        }
    }
    if saves {
        progress[RESERVED] = reserved;
        held.save(&progress, None).await?;
    }
    Ok(plans)
}

/// Appends what the round did for each policy, and gives back the changes it reserved
/// and did not make.
async fn record(
    held: &mut Held<'_, '_>,
    evaluated: &[Evaluated],
    turn: Option<&Turn>,
    day: &str,
) -> Result<(), Halt> {
    let mut unused: BTreeMap<&str, usize> = BTreeMap::new();
    for own in evaluated {
        *unused.entry(&own.seller).or_default() += own.unused;
    }
    for (seller, unused) in unused {
        if unused > 0 {
            tables::refund(held, (seller, day), unused).await?;
        }
    }
    let froze = match turn {
        Some(Turn::Tripped { until, .. }) => Some(until.as_str()),
        _ => None,
    };
    let decided = |payload| Decided {
        kind: EVALUATED,
        payload,
    };
    let events = evaluated.iter().map(|own| {
        let payloads = own.payloads(froze).into_iter();
        payloads.map(decided).collect::<Vec<_>>()
    });
    let events: Vec<_> = events.collect();
    let writes = evaluated.iter().zip(&events).map(|(own, events)| Append {
        stream: &own.stream,
        loaded: 0,
        events,
    });
    let writes: Vec<_> = writes.collect();
    if !writes.is_empty() {
        held.append_all(&context(), &writes).await?;
    }
    Ok(())
}

/// `REPRICING_SYSTEM_CONTEXT`.
fn context() -> Context {
    Context {
        audit: Audit {
            performed_by_user_id: "usr_pricing_system".into(),
            for_account_id: "acc_pricing_system".into(),
            tenant_id: "tnt_identity".into(),
        },
        trace_id: None,
        span_id: None,
        parent_span_id: None,
        trace_state: None,
    }
}

/// `RepricingEvaluationJobResult`.
fn result(job: &Job, evaluated: &[Evaluated], turn: Option<&Turn>) -> Value {
    let trips = match turn {
        Some(Turn::Tripped { rounds, until }) => vec![json!({
            "direction": direction(evaluated),
            "roundCount": rounds,
            "frozenUntil": until,
            "catalogItemId": job.item,
            "productId": job.product,
            "affectedSellerCount": sellers(evaluated),
        })],
        _ => Vec::new(),
    };
    json!({
        "policiesEvaluated": evaluated.len(),
        "listingsEvaluated": evaluated.iter().map(Evaluated::listings).sum::<usize>(),
        "listingsChanged": evaluated.iter().map(|own| own.changed).sum::<usize>(),
        "spiralBreakerTrips": trips,
    })
}

/// Why the job fails though its other policies had their round.
fn left_out(withheld: &[Withheld]) -> String {
    let named = |own: &Withheld| format!("{} ({})", own.policy_id, own.code);
    let named: Vec<_> = withheld.iter().map(named).collect();
    format!("Not every policy could be evaluated: {}.", named.join(", "))
}
