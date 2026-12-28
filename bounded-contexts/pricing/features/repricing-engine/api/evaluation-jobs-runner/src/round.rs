//! A round between its plan and its end: what each listing may be asked, and what the
//! evaluation of its policy then says of it. From `runtime.ts` and `domain/`.
use crate::policy::Policy;
use chase_sets_marketplace_listing_command_runner::{
    Decision, Key, Price,
    engine::{Least, Planned, Reprice},
};
use chase_sets_pricing_repricing_round_planner::{
    Action, Adjustment, Document, Economics, Evaluation, ForecastCurve, Listing, Refusal, Round,
    forecasts,
    money::{amount, cents},
    reads_demand_curve,
};
use chase_sets_projection_runner::{
    js,
    time::{Parsed, iso, parse},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{cmp::Ordering, collections::BTreeSet};

/// `repricingPolicyEvaluatedEventType`.
pub const EVALUATED: &str = "pricing.repricing-policy.evaluated";
/// `EVENT_STORE_MAX_PAYLOAD_BYTES`.
pub(crate) const MOST_BYTES: usize = 65_536;
/// `MARKETPLACE_REPRICING_KEY_MAX_LENGTH`.
const LONGEST_KEY: usize = 512;
const HOUR_MS: f64 = 3_600_000.0;
const PAUSED: &str = "paused";

/// `RepricingEvaluationJobPayload`.
#[derive(Clone, Debug, PartialEq)]
pub struct Job {
    pub item: String,
    pub product: String,
    trigger: Value,
    event: String,
    /// When the signal occurred, in milliseconds.
    occurred: i64,
}

impl Job {
    /// None for a payload no round can be planned from.
    pub fn read(payload: &Value) -> Option<Self> {
        let trigger = payload.get("trigger")?;
        let Parsed::Ms(occurred) = parse(text(trigger, "occurredAt")?) else {
            return None;
        };
        Some(Self {
            item: text(payload, "catalogItemId")?.into(),
            product: text(payload, "productId")?.into(),
            trigger: trigger.clone(),
            event: text(trigger, "eventId")?.into(),
            occurred,
        })
    }

    /// The key of the lease that admits one round of a product at a time.
    pub fn lease(&self) -> String {
        js::stringify(&json!(["pricing:product-round", self.item, self.product]))
    }

    /// `buildEvaluationId`. None for a revision that is no time.
    fn evaluation(&self, policy: &str, revision: &str) -> Option<String> {
        let Parsed::Ms(revised) = parse(revision) else {
            return None;
        };
        let (event, policy) = (encoded(&self.event), encoded(policy));
        Some(format!("{event}:{policy}:{revised}"))
    }

    /// `buildMarketplaceMutationIdempotencyKey` of a price.
    pub fn price_key(&self, listing: &str) -> Key {
        let [event, product, listing] = [&self.event, &self.product, listing].map(encoded);
        let key = format!("repricing:{event}:{product}:{listing}:price");
        Key::engine(if js::length(&key) <= LONGEST_KEY {
            key
        } else {
            format!("repricing:sha256:{}", hash(&key))
        })
    }

    /// The same of a pause or a publish.
    pub fn key(&self, listing: &str, action: &str) -> Key {
        let parts = json!(["repricing", self.event, self.product, listing, action]);
        Key::engine(hash(&js::stringify(&parts)))
    }
}

/// What a pause or its end asks of a listing before it gets a price.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Step {
    /// Only its price, if it has one.
    #[default]
    Price,
    /// It is paused and stays so: the wait for its input starts over.
    Reset,
    Pause,
    /// It was put back on sale too recently to be paused again.
    Cooling,
    /// Its input has not been there for long enough. `first` where the wait begins.
    Wait {
        first: bool,
    },
    /// It goes back on sale after its price.
    Resume,
}

/// A row of `pricing_repricing_policy_listing_pauses`, in milliseconds.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Pause {
    pub input_since: Option<i64>,
    pub resumed: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Applied,
    NoOp,
    Conflict,
    Error,
}

impl From<&Decision> for Outcome {
    fn from(decision: &Decision) -> Self {
        match decision {
            Decision::Succeeded { no_op: false, .. } => Self::Applied,
            Decision::Succeeded { no_op: true, .. } => Self::NoOp,
            Decision::Conflict(_) => Self::Conflict,
            Decision::Refused(_) | Decision::Unknown => Self::Error,
        }
    }
}

/// A listing of a round, what it was planned to become and what became of it.
#[derive(Clone, Debug, PartialEq)]
pub struct Line {
    pub evaluation: Evaluation,
    pub currency: Option<String>,
    pub planned: Planned,
    quantity: i64,
    /// `marketSource`.
    source: Option<&'static str>,
    /// Whether an earlier run of the job reserved a change of today for it.
    held: bool,
    allowed: bool,
    pub step: Step,
    pub outcome: Option<Outcome>,
}

impl Line {
    fn of(
        round: &Round,
        listing: &Listing,
        stored: &Value,
        evaluation: Evaluation,
    ) -> Option<Self> {
        let reads = reads_demand_curve(&listing.rules);
        let own = round.seller_market_curves.contains_key(&listing.listing_id);
        let source = match (own, &round.demand_curve) {
            _ if !reads => None,
            (true, _) => Some("seller-tcgplayer"),
            (false, Some(_)) => Some("chase-sets-baseline"),
            (false, None) => None,
        };
        Some(Self {
            evaluation,
            currency: listing.price_currency_code.clone(),
            planned: Planned {
                status: text(stored, "listingStatus")?.into(),
                reason: text(stored, "pauseReason").map(str::to_owned),
            },
            quantity: listing.quantity_cap,
            source,
            held: false,
            allowed: false,
            step: Step::Price,
            outcome: None,
        })
    }

    pub fn listing(&self) -> &str {
        &self.evaluation.listing_id
    }

    /// What the policy may do with it, `at` when its inputs were read.
    pub fn gate(&self, pause: Pause, at: i64, policy: &Policy) -> Step {
        let passed = |since: i64, hours: f64| (at - since) as f64 >= hours * HOUR_MS;
        let paused = self.planned.status == PAUSED;
        if self.evaluation.action == Action::Pause {
            return match pause.resumed {
                _ if paused => Step::Reset,
                Some(resumed) if !passed(resumed, policy.repause_hours) => Step::Cooling,
                _ => Step::Pause,
            };
        }
        if !paused || self.evaluation.target_price_amount.is_none() {
            return Step::Price;
        }
        match pause.input_since {
            None => Step::Wait { first: true },
            Some(since) if passed(since, policy.stable_hours) => Step::Resume,
            Some(_) => Step::Wait { first: false },
        }
    }

    /// The price Marketplace is asked for, unless the round has none to ask for. The
    /// currency of a listing without one is its seller's to add.
    pub fn reprice(&self) -> Result<Option<Reprice>, Refusal> {
        let target = self.evaluation.target_price_amount.as_ref();
        let (Some(target), Some(currency), true) = (target, &self.currency, self.allowed) else {
            return Ok(None);
        };
        if matches!(self.step, Step::Wait { .. }) {
            return Ok(None);
        }
        let least = match &self.evaluation.tolerance {
            Adjustment::Absolute { amount: least } => Least::Amount(amount(cents(least)?)?),
            // `Math.round`.
            Adjustment::Percent { percent } => Least::Share((percent * 100.0 + 0.5).floor() as i64),
        };
        Ok(Some(Reprice {
            price: Price {
                listing: self.listing().into(),
                amount: amount(cents(target)?)?,
                currency: currency.clone(),
            },
            from: amount(cents(&self.evaluation.current_price_amount)?)?,
            planned: self.planned.clone(),
            least,
        }))
    }

    /// The outcome and the reason its trace has. `stopped` where the policy or its
    /// seller ended the round's authority meanwhile.
    fn said(&self, frozen: bool, stopped: bool) -> (&'static str, Value) {
        let skipped = |reason: &str| ("skipped", json!(reason));
        if frozen {
            return skipped("spiral-breaker-frozen");
        }
        if stopped {
            return skipped("policy-precondition-failed");
        }
        match self.evaluation.action {
            Action::Pause => {
                return match (self.step, self.outcome) {
                    (Step::Cooling, _) => skipped("repause-cooldown"),
                    (_, Some(Outcome::Conflict)) => skipped("manual-edit-conflict"),
                    (_, Some(Outcome::Error)) => skipped("command-error"),
                    _ => ("pause-requested", json!("terminal-pause")),
                };
            }
            Action::NotifyOnly => return ("notify-only", json!("terminal-notify-only")),
            Action::UpdatePrice | Action::Hold | Action::NoReprice => {}
        }
        if self.evaluation.target_price_amount.is_none() {
            return match self.evaluation.skip_reason {
                Some(reason) => ("skipped", json!(reason)),
                None => skipped("anchor-chain-exhausted"),
            };
        }
        if !self.allowed {
            return skipped("budget-exhausted");
        }
        if matches!(self.step, Step::Wait { .. }) {
            return skipped("resume-hysteresis");
        }
        match self.outcome {
            Some(Outcome::Applied) => ("changed", Value::Null),
            Some(Outcome::Conflict) => skipped("manual-edit-conflict"),
            Some(Outcome::NoOp) => skipped("domain-no-op"),
            Some(Outcome::Error) | None => skipped("command-error"),
        }
    }

    /// `RepricingPolicyListingTrace`, priced `at`.
    fn trace(
        &self,
        said: (&str, Value),
        at: i64,
        curve: Option<&ForecastCurve<'_>>,
    ) -> Result<Value, Refusal> {
        let own = &self.evaluation;
        let mut trace = json!(own);
        if let Some(members) = trace.as_object_mut() {
            members.remove("tolerance");
            members.remove("action");
        }
        if let Some(source) = self.source {
            trace["marketSource"] = json!(source);
        }
        (trace["outcome"], trace["skipReason"]) = (json!(said.0), said.1);
        trace["quantity"] = json!(self.quantity);
        if let Some(currency) = &self.currency {
            trace["priceCurrencyCode"] = json!(currency);
        }
        let goal = own.anchor.as_ref().and_then(|anchor| anchor.goal.as_ref());
        if let (Some(goal), Some(price)) = (goal, &own.target_price_amount) {
            // The product's curve says nothing of one its seller's own market priced.
            let curve = curve.filter(|_| self.source != Some("seller-tcgplayer"));
            trace["forecasts"] = json!(forecasts(goal, price, at, curve)?);
        }
        Ok(trace)
    }
}

/// `RepricingGoalInputs` of a policy whose rules read the Demand Curve.
#[derive(Clone, Debug, Default, PartialEq)]
struct GoalInputs {
    reads: bool,
    own: bool,
    resolved: usize,
    unavailable: usize,
}

/// The listings of one policy, which one evaluation records.
#[derive(Clone, Debug, PartialEq)]
pub struct Plan {
    pub policy: String,
    pub revision: String,
    pub seller: String,
    /// `buildEvaluationId`.
    pub evaluation: String,
    /// `maxChangesPerDay`.
    pub limit: i64,
    pub lines: Vec<Line>,
    /// Whether it was no longer to price anything when its turn came.
    pub stopped: bool,
    inputs: GoalInputs,
}

impl Plan {
    /// `evaluationStreamId`.
    pub fn stream(&self) -> String {
        format!("pricing.repricing-evaluation-{}", self.evaluation)
    }

    /// The places of the listings with a price, by the listings' ids.
    pub fn priced(&self) -> Vec<usize> {
        let lines = self.lines.iter().enumerate();
        let priced = lines.filter(|(_, line)| line.evaluation.target_price_amount.is_some());
        let mut priced: Vec<_> = priced.collect();
        priced.sort_by(|(_, a), (_, b)| a.listing().cmp(b.listing()));
        priced.into_iter().map(|(at, _)| at).collect()
    }

    /// Notes which listings an earlier run of the job reserved a change of `day` for.
    pub fn hold(&mut self, reserved: &Value, day: &str) {
        let before = &reserved[&self.evaluation];
        let held = before["listingIds"]
            .as_array()
            .filter(|_| before["day"] == day);
        for line in &mut self.lines {
            line.held = held.is_some_and(|held| held.iter().any(|id| id == line.listing()));
            line.allowed = line.held;
        }
    }

    /// The places of the listings that still need a change reserved, in the order they
    /// get one.
    pub fn missing(&self) -> Vec<usize> {
        let priced = self.priced().into_iter();
        priced.filter(|at| !self.lines[*at].held).collect()
    }

    /// What the job keeps of `day` once the first `added` of those have one.
    pub fn reserved(&self, reserved: &Value, day: &str, added: usize) -> Value {
        let before = &reserved[&self.evaluation];
        let held = before["listingIds"]
            .as_array()
            .filter(|_| before["day"] == day);
        let mut ids = held.cloned().unwrap_or_default();
        let missing = self.missing().into_iter().take(added);
        ids.extend(missing.map(|at| json!(self.lines[at].listing())));
        json!({ "day": day, "listingIds": ids })
    }

    /// Lets the first `added` of `missing` have their prices.
    pub fn allow(&mut self, added: usize) {
        for at in self.missing().into_iter().take(added) {
            self.lines[at].allowed = true;
        }
    }

    /// The evaluation of the policy, priced and recorded `at`.
    pub fn evaluated(
        &self,
        job: &Job,
        market: &Market<'_>,
        frozen: Option<&str>,
        at: &str,
    ) -> Result<Evaluated, Refusal> {
        let Parsed::Ms(now) = parse(at) else {
            return Err(Refusal::Unread("a clock without a time"));
        };
        let (mut traces, mut net, mut changed) = (Vec::with_capacity(self.lines.len()), 0, 0);
        for line in &self.lines {
            let said = line.said(frozen.is_some(), self.stopped);
            if let ("changed", Some(target)) = (said.0, &line.evaluation.target_price_amount) {
                net += cents(target)? - cents(&line.evaluation.current_price_amount)?;
                changed += 1;
            }
            let mut trace = line.trace(said, now, market.curve.as_ref())?;
            if let Some(until) = frozen {
                trace["frozenUntil"] = json!(until);
            }
            traces.push(trace);
        }
        let mut data = json!({
            "schemaVersion": 1,
            "evaluationId": self.evaluation,
            "policyId": self.policy,
            "policyRevision": self.revision,
            "sellerAccountId": self.seller,
            "catalogItemId": job.item,
            "productId": job.product,
            "trigger": job.trigger,
            "listingsEvaluated": traces.len(),
            "listingsChanged": changed,
            "listingsSkipped": traces.len() - changed,
            "listings": traces,
            "signalToEvaluationLatencyMs": (now - job.occurred).clamp(0, i32::MAX.into()),
            "evaluatedAt": at,
        });
        if self.inputs.reads {
            data["goalInputs"] = json!({
                "curveVersion": market.version.filter(|_| !self.inputs.own),
                "economicsResolved": self.inputs.resolved,
                "economicsUnavailable": self.inputs.unavailable,
            });
        }
        if let Some(until) = frozen {
            data["spiralBreaker"] = json!({ "tripped": false, "frozenUntil": until });
        }
        let unused =
            |line: &&Line| line.allowed && !line.held && line.outcome != Some(Outcome::Applied);
        Ok(Evaluated {
            stream: self.stream(),
            seller: self.seller.clone(),
            unused: self.lines.iter().filter(unused).count(),
            changed,
            net,
            data,
        })
    }
}

/// What the forecasts and the goal inputs of a round say of its product's market.
#[derive(Clone, Copy, Debug, Default)]
pub struct Market<'a> {
    pub version: Option<i64>,
    pub curve: Option<ForecastCurve<'a>>,
}

/// What a round records of one policy, and what that leaves to do.
#[derive(Clone, Debug, PartialEq)]
pub struct Evaluated {
    pub stream: String,
    pub seller: String,
    /// The changes it reserved and did not use. One an earlier run of the job reserved
    /// stays used: that run may have made it.
    pub unused: usize,
    pub changed: usize,
    /// What its changes add up to, in cents.
    net: i128,
    data: Value,
}

impl Evaluated {
    pub fn listings(&self) -> usize {
        self.data["listings"].as_array().map_or(0, Vec::len)
    }

    /// The payloads to append: of the evaluation as it is, or as one whose round froze
    /// the product until then.
    pub fn payloads(&self, froze: Option<&str>) -> Vec<Value> {
        let mut data = self.data.clone();
        if let Some(until) = froze {
            data["spiralBreaker"] = json!({ "tripped": true, "frozenUntil": until });
            let traces = data["listings"].as_array_mut();
            for trace in traces.into_iter().flatten() {
                if let Some(flags) = trace["flags"].as_array_mut() {
                    flags.push(json!("spiral-breaker"));
                }
                trace["frozenUntil"] = json!(until);
            }
        }
        parts(data, MOST_BYTES)
    }
}

/// `evaluationParts`.
pub(crate) fn parts(evaluation: Value, most: usize) -> Vec<Value> {
    let bytes = |value: &Value| js::stringify(value).len();
    if bytes(&evaluation) <= most {
        return vec![evaluation];
    }
    let mut rest = evaluation;
    let listings = match rest["listings"].take() {
        Value::Array(listings) => listings,
        _ => Vec::new(),
    };
    rest["listings"] = json!([]);
    let id = rest["evaluationId"].as_str().unwrap_or_default().to_owned();
    let mut longest = rest.clone();
    longest["evaluationId"] = json!(format!("{id}:{}", listings.len()));
    // The rest alone may be too long: each listing then has a part, which the event
    // store refuses.
    let available = most.saturating_sub(bytes(&longest));
    let mut parts: Vec<Vec<Value>> = Vec::new();
    let mut used = usize::MAX;
    for listing in listings {
        let size = bytes(&listing) + 1;
        if used.saturating_add(size) > available {
            parts.push(Vec::new());
            used = 0;
        }
        used += size;
        if let Some(part) = parts.last_mut() {
            part.push(listing);
        }
    }
    let numbered = parts.into_iter().enumerate();
    numbered
        .map(|(at, listings)| {
            let changed = listings.iter().filter(|own| own["outcome"] == "changed");
            let changed = changed.count();
            let mut part = rest.clone();
            if at > 0 {
                part["evaluationId"] = json!(format!("{id}:{}", at + 1));
            }
            part["listingsEvaluated"] = json!(listings.len());
            part["listingsChanged"] = json!(changed);
            part["listingsSkipped"] = json!(listings.len() - changed);
            part["listings"] = json!(listings);
            part
        })
        .collect()
}

/// The round by policy, in the order its listings first name them. None where the
/// round has not what the planner does not read.
pub fn plans(
    job: &Job,
    round: &Document<Round>,
    evaluations: Vec<Evaluation>,
) -> Option<Vec<Plan>> {
    let stored = round.json()["listings"].as_array()?;
    let mut plans: Vec<Plan> = Vec::new();
    let listings = round.listings.iter().zip(stored).zip(evaluations);
    for ((listing, stored), evaluation) in listings {
        let policy = &listing.policy_id;
        let place = plans.iter().position(|plan| plan.policy == *policy);
        let place = match place {
            Some(place) => place,
            None => {
                let revision = text(stored, "policyRevision")?;
                plans.push(Plan {
                    policy: policy.clone(),
                    revision: revision.into(),
                    seller: listing.seller_account_id.clone(),
                    evaluation: job.evaluation(policy, revision)?,
                    limit: stored["maxChangesPerDay"].as_i64()?,
                    lines: Vec::new(),
                    stopped: false,
                    inputs: GoalInputs::default(),
                });
                plans.len() - 1
            }
        };
        let plan = &mut plans[place];
        plan.inputs.reads |= reads_demand_curve(&listing.rules);
        plan.inputs.own |= round.seller_market_curves.contains_key(&listing.listing_id);
        match listing.economics.as_deref() {
            Some(Economics::Resolved(_)) => plan.inputs.resolved += 1,
            Some(Economics::Unavailable) => plan.inputs.unavailable += 1,
            None => {}
        }
        plan.lines
            .push(Line::of(round, listing, stored, evaluation)?);
    }
    Some(plans)
}

/// `RepricingRoundDirection` of the changes of a round, or none.
pub fn direction(evaluated: &[Evaluated]) -> Option<&'static str> {
    let net: i128 = evaluated.iter().map(|own| own.net).sum();
    match net.cmp(&0) {
        Ordering::Greater => Some("up"),
        Ordering::Less => Some("down"),
        Ordering::Equal => None,
    }
}

/// How many sellers a round evaluated listings of.
pub fn sellers(evaluated: &[Evaluated]) -> usize {
    let sellers: BTreeSet<_> = evaluated.iter().map(|own| &own.seller).collect();
    sellers.len()
}

/// `ProductRoundState`, without when its next round may be.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct State {
    pub rounds: i32,
    pub direction: Option<String>,
    /// In milliseconds.
    pub frozen: Option<i64>,
    /// As PostgreSQL writes it, for the update that must find it unchanged.
    pub updated: String,
}

impl State {
    /// `activeProductFreeze`, in milliseconds.
    pub fn freeze(&self, now: i64) -> Option<i64> {
        self.frozen.filter(|until| *until > now)
    }
}

/// What the direction of a round does to its product.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Turn {
    /// Another round froze it meanwhile, which this one leaves alone.
    Frozen,
    Counted(i32),
    /// It was the last round of its direction the breaker lets through.
    Tripped {
        rounds: i32,
        until: String,
    },
}

/// `recordProductRoundDirection`. None for a freeze that ends beyond the calendar.
pub fn turn(state: &State, direction: Option<&str>, policy: &Policy, now: i64) -> Option<Turn> {
    if state.freeze(now).is_some() {
        return Some(Turn::Frozen);
    }
    let rounds = match direction {
        None => 0,
        Some(own) if state.direction.as_deref() == Some(own) => state.rounds.saturating_add(1),
        Some(_) => 1,
    };
    if direction.is_none() || rounds < policy.breaker_rounds {
        return Some(Turn::Counted(rounds));
    }
    let until = iso((now as f64 + policy.freeze_minutes * 60_000.0) as i64)?;
    Some(Turn::Tripped { rounds, until })
}

fn text<'a>(of: &'a Value, name: &str) -> Option<&'a str> {
    of.get(name)?.as_str()
}

/// The hexadecimal SHA-256 of a text.
fn hash(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `encodeURIComponent`.
fn encoded(text: impl AsRef<str>) -> String {
    let mut out = String::new();
    for byte in text.as_ref().bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}
