//! The wait a read makes for the write its caller has just made: `attachReadConsistencyMiddleware`.
//! A plain projection's checkpoint is the whole answer, unless the request that wrote may have applied
//! the projection itself. A reaction is followed to what it appended.
//!
//! A receipt is only a hint about timing. It names positions, never data, and one that is malformed,
//! too old or from the future is no receipt, so the read answers with what is there.

use crate::{
    Answer, Failed, Hosted, Mount, Rule, applied, coerce,
    handled::{self, Behind, HandledEventWaits, Requirement, Selection},
    reaction::{Following, Reaction, Seen},
};
use chase_sets_event_store::{Pool, Type};
use http::{HeaderMap, Method, StatusCode};
use serde_json::{Value, json};
use std::{
    cmp::Ordering,
    collections::{BTreeMap, BTreeSet, HashMap},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub const READ_AFTER_WRITE: &str = "chase-sets-read-after-write";

/// `DEFAULT_FRESH_WRITE_MAX_AGE_MS` and its companion for a clock that runs ahead.
const OLDEST_MS: f64 = 30_000.0;
const AHEAD_MS: f64 = 5_000.0;

/// Where each checkpoint is. One with no recovery marker, or a lower one, was lost with the
/// unlogged table it describes, so it counts as nothing applied.
const STATUS: &str = "SELECT wanted.key, \
    CASE WHEN checkpoint.last_global_position = 0 OR recovery.last_global_position >= checkpoint.last_global_position \
        THEN checkpoint.last_global_position ELSE 0 END, \
    EXISTS (SELECT 1 FROM event_projection_blocked_streams WHERE projection_key = wanted.key AND state IN ('blocked', 'retrying')) \
        OR EXISTS (SELECT 1 FROM event_projection_poison_events WHERE projection_key = wanted.key AND state IN ('blocked', 'retrying')) \
    FROM unnest($1::text[]) AS wanted (key) \
    LEFT JOIN event_subscription_checkpoints AS checkpoint ON checkpoint.checkpoint_key = wanted.key \
    LEFT JOIN event_projection_recovery_markers AS recovery ON recovery.projection_kind = 'subscription' AND recovery.projection_key = wanted.key";

/// One source a projection reads, and the key of its checkpoint.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Subscription {
    pub source: &'static str,
    pub checkpoint: &'static str,
}

/// A projection, or a reaction as far as its own checkpoint, which is all `Waits::All` waits for.
/// `Waits::On` must not name a reaction. `Waits::Through` does.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Projection {
    /// `targetContextName`
    pub context: &'static str,
    pub name: &'static str,
    pub subscriptions: &'static [Subscription],
}

/// What a read waits for when its caller names a write to read after.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Waits {
    /// Nothing: a write, or a read of streams rather than projections.
    None,
    /// `exact-dependency`: these projections of the mount, of other contexts too.
    On(&'static [&'static str]),
    /// The same with one reaction among them: also for what those projections make of the events it
    /// appended.
    Through {
        on: &'static [&'static str],
        reaction: &'static Reaction,
    },
    /// `target-context`: every projection of the mount's own context.
    All,
}

/// `READ_CONSISTENCY_TIMEOUT_MS`, `READ_CONSISTENCY_POLL_INTERVAL_MS` and
/// `READ_CONSISTENCY_HANDLED_EVENTS_ENABLED`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Patience {
    pub timeout: Duration,
    pub poll: Duration,
    /// Wait only for events a projection handles. Off, its checkpoint has to reach the receipt.
    pub handled_events_only: bool,
}

impl Patience {
    /// Where the environment says nothing.
    pub const USUAL: Self = Self {
        timeout: Duration::from_millis(2_500),
        poll: Duration::from_millis(75),
        handled_events_only: false,
    };
}

/// How a wait went.
#[derive(Debug, PartialEq)]
pub struct Waited {
    /// Whether there was anything to wait for: a receipt that names what the read depends on.
    pub has_looked: bool,
    /// None unless the read waited by handled events and something was behind.
    pub handled: Option<HandledEventWaits>,
    /// None when nothing is counted: a read that waits for nothing, or one whose wait broke.
    pub audit: Option<Audit>,
    pub outcome: Result<(), Unfresh>,
}

/// What is counted of a wait: `ReadConsistencyAuditRecord`.
#[derive(Clone, Debug, PartialEq)]
pub struct Audit {
    /// `fresh`, `timeout`, `failed` or `missing-receipt`.
    pub outcome: &'static str,
    /// The projections the route names, each with its context. Empty when it waits for all of its mount's.
    pub on: Vec<(&'static str, &'static str)>,
    /// The contexts the receipt names, as its caller wrote them.
    pub sources: Vec<String>,
    /// How many events the receipt names.
    pub events: usize,
    /// What it stopped waiting for.
    pub pending: Vec<Pending>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Pending {
    pub context: &'static str,
    pub projection: &'static str,
    pub source: &'static str,
    pub state: &'static str,
    /// `globalPositionLag`
    pub lag: f64,
}

impl Audit {
    /// `missing-receipt` is counted for a route that names its projections, and for no other.
    fn of(mount: &Mount, waits: Waits, sources: &[Source]) -> Option<Self> {
        let named = |name: &&str| {
            let of = mount.projections.iter().find(|one| one.name == *name)?;
            Some((of.context, of.name))
        };
        let on: Vec<_> = match waits {
            Waits::None => return None,
            Waits::On(names) | Waits::Through { on: names, .. } => {
                names.iter().filter_map(named).collect()
            }
            Waits::All if sources.is_empty() => return None,
            Waits::All => Vec::new(),
        };
        Some(Self {
            outcome: if sources.is_empty() {
                "missing-receipt"
            } else {
                "fresh"
            },
            on,
            sources: sources.iter().map(|one| one.context.clone()).collect(),
            events: sources.iter().map(|one| one.events.len()).sum(),
            pending: Vec::new(),
        })
    }

    /// The read ended without these.
    fn without(&mut self, outcome: &'static str, items: &[Item]) {
        self.outcome = outcome;
        self.pending = items.iter().map(Item::pending).collect();
    }
}

impl Waited {
    fn stopped(&mut self, outcome: &'static str, items: &[Item]) {
        if let Some(audit) = &mut self.audit {
            audit.without(outcome, items);
        }
    }
}

/// Why a read did not go on.
#[derive(Clone, Debug, PartialEq)]
pub enum Unfresh {
    /// Not in time, or an event it needs was refused. The caller is told which projection it is.
    Told(Answer),
    Failed(Failed),
}

/// What a receipt says of one context's events.
#[derive(Debug, Eq, PartialEq)]
pub(crate) struct Source {
    pub context: String,
    /// Decimal text without a leading zero.
    pub position: String,
    /// Empty when the write was too large to list them.
    pub events: Vec<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Status {
    position: String,
    degraded: bool,
}

impl Status {
    pub fn has_reached(&self, position: &str) -> bool {
        compare(&self.position, position) != Ordering::Less
    }
}

/// By checkpoint.
#[derive(Debug, Default)]
pub(crate) struct Statuses(HashMap<String, Status>);

impl Statuses {
    /// A checkpoint that was never written has applied nothing.
    pub fn of(&self, checkpoint: &str) -> Status {
        self.0.get(checkpoint).cloned().unwrap_or(Status {
            position: "0".into(),
            degraded: false,
        })
    }

    /// Takes a later reading of a checkpoint.
    fn advance(&mut self, checkpoint: &str, position: i64) {
        let mut status = self.of(checkpoint);
        status.position = position.to_string();
        self.0.insert(checkpoint.to_owned(), status);
    }
}

/// One projection a read waits for, as its caller is told of it.
#[derive(Debug)]
pub(crate) struct Item {
    pub context: &'static str,
    pub projection: &'static str,
    pub source: &'static str,
    pub required: String,
    pub status: Status,
}

impl Item {
    fn state(&self) -> &'static str {
        // A reaction may be past an event and still not have recorded what it made of it.
        match self.status.has_reached(&self.required) {
            _ if self.status.degraded => "degraded",
            true => "caught-up",
            false => "behind",
        }
    }

    fn pending(&self) -> Pending {
        // One infinite lag would make the sum of all of them so. A caller writes what is required.
        let number = |position: &str| match position.parse::<f64>() {
            Ok(number) if number.is_finite() => number,
            _ => 0.0,
        };
        Pending {
            context: self.context,
            projection: self.projection,
            source: self.source,
            state: self.state(),
            lag: (number(&self.required) - number(&self.status.position)).max(0.0),
        }
    }

    fn json(&self) -> Value {
        json!({
            "targetContextName": self.context,
            "projectionName": self.projection,
            "sourceContextName": self.source,
            "requiredGlobalPosition": self.required,
            "lastGlobalPosition": self.status.position,
            "state": self.state(),
            "lastError": null,
        })
    }
}

/// Returns once every projection the rule names has applied what the request's receipt names. A route
/// with limits of its own waits by those, not by the host's.
pub async fn wait(
    mount: &Mount,
    rule: &Rule,
    headers: &HeaderMap,
    hosted: &Hosted,
    patience: Patience,
) -> Waited {
    let patience = patience.of(rule.path);
    let mut waited = Waited {
        has_looked: false,
        handled: None,
        audit: None,
        outcome: Ok(()),
    };
    if rule.method != Method::GET || rule.waits == Waits::None {
        return waited;
    }
    let receipt = crate::text_of(headers, READ_AFTER_WRITE);
    let sources = receipt.and_then(|text| sources(&text, now_ms()));
    let sources = sources.unwrap_or_default();
    waited.audit = Audit::of(mount, rule.waits, &sources);
    waited.outcome = until_fresh(mount, rule, &sources, hosted, patience, &mut waited).await;
    if matches!(waited.outcome, Err(Unfresh::Failed(_))) {
        waited.audit = None;
    }
    waited
}

/// Whether a projection has applied what a request's receipt names of one of its sources: for a change that reads
/// one and has an answer of its own where that is behind. It waits as long as `waitForProjectionFreshness` where nobody
/// says otherwise. A checkpoint that cannot be read is behind.
pub async fn has_caught_up(db: &Pool, headers: &HeaderMap, of: &Subscription) -> bool {
    let receipt = crate::text_of(headers, READ_AFTER_WRITE);
    let sources = receipt.and_then(|text| sources(&text, now_ms()));
    let mut wanted = sources.unwrap_or_default();
    wanted.retain(|one| one.context == of.source);
    if wanted.is_empty() {
        return true;
    }
    let has_read = |statuses: &Statuses| {
        let status = statuses.of(of.checkpoint);
        wanted.iter().all(|one| status.has_reached(&one.position))
    };
    in_time(db, &[of.checkpoint], has_read).await
}

/// The receipt a request came with, as it was sent, where it still counts and names a source: for a change that
/// asks another route to read after the same write.
pub fn receipt_of(headers: &HeaderMap) -> Option<String> {
    let receipt = crate::text_of(headers, READ_AFTER_WRITE)?;
    let sources = sources(&receipt, now_ms())?;
    (!sources.is_empty()).then_some(receipt)
}

/// The same of all these checkpoints, each of which has to reach one position: for a page that comes next and
/// reads what was just stored.
pub async fn have_reached(db: &Pool, checkpoints: &[&str], position: i64) -> bool {
    let position = position.to_string();
    let have_read = |statuses: &Statuses| {
        let mut each = checkpoints.iter();
        each.all(|one| statuses.of(one).has_reached(&position))
    };
    in_time(db, checkpoints, have_read).await
}

/// `waitForProjectionFreshness` where nobody says how long.
async fn in_time(db: &Pool, checkpoints: &[&str], is_so: impl Fn(&Statuses) -> bool) -> bool {
    const TIMEOUT: Duration = Duration::from_millis(2_500);
    const POLL: Duration = Duration::from_millis(75);
    let started = Instant::now();
    loop {
        let Ok(statuses) = read(db, checkpoints).await else {
            return false;
        };
        if is_so(&statuses) {
            return true;
        }
        let left = TIMEOUT.saturating_sub(started.elapsed());
        if left.is_zero() {
            return false;
        }
        tokio::time::sleep(POLL.min(left)).await;
    }
}

async fn until_fresh(
    mount: &Mount,
    rule: &Rule,
    sources: &[Source],
    hosted: &Hosted,
    patience: Patience,
    waited: &mut Waited,
) -> Result<(), Unfresh> {
    let wanted = wanted(mount, rule.waits, sources);
    let home = home(mount);
    let mut following = match rule.waits {
        Waits::Through { reaction, .. } => Following::of(home, reaction, sources),
        Waits::None | Waits::On(_) | Waits::All => None,
    };
    if wanted.is_empty() && following.is_none() {
        return Ok(());
    }
    waited.has_looked = true;
    let db = hosted.database(home);
    // A projection's checkpoint is in the database of its own context.
    let mut keys: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for one in &wanted {
        let of = keys.entry(one.projection.context).or_default();
        of.insert(one.checkpoint);
    }
    let followed = following.iter().flat_map(Following::checkpoints);
    for checkpoint in followed {
        keys.entry(home).or_default().insert(checkpoint);
    }
    let started = Instant::now();
    let mut requirements = BTreeMap::new();
    loop {
        let mut statuses = Statuses::default();
        for (context, keys) in &keys {
            let keys: Vec<&str> = keys.iter().copied().collect();
            let read = read(&hosted.database(context), &keys).await;
            statuses.0.extend(read.map_err(Unfresh::Failed)?.0);
        }
        let seen = match &mut following {
            Some(following) => following
                .look(hosted, &db, &statuses)
                .await
                .map_err(Unfresh::Failed)?,
            None => Seen::default(),
        };
        if !seen.failed.is_empty() {
            waited.stopped("failed", &seen.failed);
            return Err(Unfresh::Told(REFUSED.answer(
                mount,
                rule.waits,
                &seen.failed,
            )));
        }
        let mut pending = seen.reaction;
        let mut late = behind(&wanted, &statuses, &requirements);
        let applied = applied(hosted, &wanted, &late).await;
        late.retain(|(at, _)| !applied.contains(at));
        let count = pending.len() + late.len() + seen.readers.len();
        if patience.handled_events_only && waited.handled.is_none() && count > 0 {
            // What a reaction appends comes after the receipt, which cannot say what its readers need.
            let (mut found, mut query_failed) = (BTreeMap::new(), false);
            for context in keys.keys() {
                let asked = late.iter().map(|(at, _)| wanted[*at].behind(*at));
                let asked: Vec<_> = match rule.waits {
                    Waits::Through { .. } => break,
                    _ => asked.filter(|one| one.context == *context).collect(),
                };
                if asked.is_empty() {
                    continue;
                }
                let db = hosted.database(context);
                let (more, has_failed) = handled::requirements(hosted, &db, &asked).await;
                found.extend(more);
                query_failed |= has_failed;
            }
            let is_skipped = |one: &&Requirement| one.required == one.judged;
            waited.handled = Some(HandledEventWaits {
                skipped: found.values().filter(is_skipped).count(),
                kept_checkpoint_rule: count - found.len(),
                query_failed,
            });
            for (at, one) in &found {
                statuses.advance(wanted[*at].checkpoint, one.judged);
            }
            requirements = found;
            late = behind(&wanted, &statuses, &requirements);
            late.retain(|(at, _)| !applied.contains(at));
        }
        pending.extend(late.into_iter().map(|(_, item)| item));
        pending.extend(seen.readers);
        if pending.is_empty() {
            return Ok(());
        }
        let left = patience.timeout.saturating_sub(started.elapsed());
        if left.is_zero() {
            waited.stopped("timeout", &pending);
            return Err(Unfresh::Told(LATE.answer(mount, rule.waits, &pending)));
        }
        tokio::time::sleep(patience.poll.min(left)).await;
    }
}

struct Wanted<'a> {
    projection: &'static Projection,
    subscribed: &'static str,
    checkpoint: &'static str,
    source: &'a Source,
}

impl Wanted<'_> {
    fn behind(&self, at: usize) -> Behind<'_> {
        Behind {
            at,
            context: self.projection.context,
            projection: self.projection.name,
            checkpoint: self.checkpoint,
            source: self.subscribed,
            receipt: &self.source.position,
        }
    }

    /// `requiredPositionFor`: the position its checkpoint has to reach.
    fn required(&self, requirement: Option<&Requirement>, status: &Status) -> String {
        requirement
            .filter(|one| status.has_reached(&one.judged.to_string()))
            .map_or_else(
                || self.source.position.clone(),
                |one| one.required.to_string(),
            )
    }
}

/// The context a mount waits in. One that is no context waits for the projections of one.
fn home(mount: &Mount) -> &'static str {
    let mut contexts = mount.projections.iter().map(|one| one.context);
    let first = contexts.clone().next();
    match contexts.any(|context| context == mount.name) {
        true => mount.name,
        false => first.unwrap_or(mount.name),
    }
}

/// In the order the TypeScript API reports them: by projection, then as the receipt lists them.
fn wanted<'a>(mount: &Mount, waits: Waits, sources: &'a [Source]) -> Vec<Wanted<'a>> {
    let home = home(mount);
    let counts = |projection: &Projection| match waits {
        Waits::None => false,
        Waits::On(names) => names.contains(&projection.name),
        Waits::Through { on, reaction } => {
            on.contains(&projection.name) && projection.name != reaction.name
        }
        Waits::All => projection.context == home,
    };
    let mut wanted = Vec::new();
    for projection in mount.projections.iter().filter(|one| counts(one)) {
        for source in sources {
            for subscription in projection.subscriptions {
                if subscription.source == source.context {
                    wanted.push(Wanted {
                        projection,
                        subscribed: subscription.source,
                        checkpoint: subscription.checkpoint,
                        source,
                    });
                }
            }
        }
    }
    wanted
}

async fn read(db: &Pool, keys: &[&str]) -> Result<Statuses, Failed> {
    let mut db = db.session().await?;
    let rows = db.query(STATUS, &[(&keys, Type::TEXT_ARRAY)]).await?;
    rows.iter()
        .map(|row| {
            let position: i64 = row.try_get(1).ok()?;
            let status = Status {
                position: position.to_string(),
                degraded: row.try_get(2).ok()?,
            };
            Some((row.try_get(0).ok()?, status))
        })
        .collect::<Option<_>>()
        .map(Statuses)
        .ok_or_else(|| Failed("a projection checkpoint is unreadable".into()))
}

/// Those that have not got as far as they must, each with its place in `wanted`.
fn behind(
    wanted: &[Wanted<'_>],
    statuses: &Statuses,
    requirements: &BTreeMap<usize, Requirement>,
) -> Vec<(usize, Item)> {
    let behind = wanted.iter().enumerate().filter_map(|(at, one)| {
        let status = statuses.of(one.checkpoint);
        let item = Item {
            context: one.projection.context,
            projection: one.projection.name,
            source: one.subscribed,
            required: one.required(requirements.get(&at), &status),
            status,
        };
        (!item.status.has_reached(&item.required)).then_some((at, item))
    });
    behind.collect()
}

/// Which of those that are behind have applied all they select of the write all the same, each by its
/// place in `wanted`. One whose applications cannot be read has not.
async fn applied(
    hosted: &Hosted,
    wanted: &[Wanted<'_>],
    late: &[(usize, Item)],
) -> BTreeSet<usize> {
    let mut found = BTreeSet::new();
    for (at, _) in late {
        let one = &wanted[*at];
        let selection = Selection::of(one.projection.context, one.checkpoint);
        let Some(selection) = selection.filter(Selection::is_inline) else {
            continue;
        };
        let events = &one.source.events;
        let db = hosted.database(one.projection.context);
        if let Ok(true) = applied::are_applied(&db, one.checkpoint, events, &selection).await {
            found.insert(*at);
        }
    }
    found
}

/// How a wait ends without what it waited for.
struct Ending {
    status: StatusCode,
    code: &'static str,
    message: &'static str,
}

const LATE: Ending = Ending {
    status: StatusCode::SERVICE_UNAVAILABLE,
    code: "projection_freshness_timeout",
    message: "Projection read model did not catch up to the requested write receipt before the freshness timeout.",
};
const REFUSED: Ending = Ending {
    status: StatusCode::INTERNAL_SERVER_ERROR,
    code: "internal_error",
    message: "A required event application failed.",
};

impl Ending {
    fn answer(&self, mount: &Mount, waits: Waits, items: &[Item]) -> Answer {
        let (mode, dependencies) = match waits {
            Waits::On(names) | Waits::Through { on: names, .. } => {
                let named = |name: &&str| {
                    let of = mount.projections.iter().find(|one| one.name == *name)?;
                    Some(json!({ "targetContextName": of.context, "projectionName": name }))
                };
                ("exact-dependency", names.iter().filter_map(named).collect())
            }
            Waits::None | Waits::All => ("target-context", Vec::new()),
        };
        let body = json!({ "error": {
            "code": self.code,
            "message": self.message,
            "pending": items.iter().map(Item::json).collect::<Vec<_>>(),
            "waitMode": mode,
            "dependencies": dependencies,
        }});
        Answer::new(self.status, body)
    }
}

/// `decodeFreshWriteReceipt`, and of the receipt only what a wait needs.
fn sources(text: &str, now: f64) -> Option<Vec<Source>> {
    let receipt = coerce::parse(coerce::decode_uri_component(text)?.as_bytes())?;
    let receipt = receipt.as_object()?;
    let observed = coerce::number(receipt.get("observedAtMs")?)?;
    let age = now - observed;
    if !observed.is_finite() || !(-AHEAD_MS..=OLDEST_MS).contains(&age) {
        return None;
    }
    if let Some(position) = receipt.get("commitPosition") {
        decimal(position)?;
    }
    receipt
        .get("sources")?
        .as_array()?
        .iter()
        .map(source)
        .collect()
}

fn source(value: &Value) -> Option<Source> {
    let context = value.get("sourceContextName")?.as_str()?;
    let named = |event: &Value| Some(event.as_str().filter(|id| !id.is_empty())?.to_owned());
    let events: Option<_> = value
        .get("eventIds")?
        .as_array()?
        .iter()
        .map(named)
        .collect();
    (!context.is_empty()).then_some(Source {
        context: context.to_owned(),
        position: decimal(value.get("maxGlobalPosition")?)?.to_owned(),
        events: events?,
    })
}

/// `/^(0|[1-9]\d*)$/`
fn decimal(value: &Value) -> Option<&str> {
    let text = value.as_str()?;
    let digits = !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    (digits && (text == "0" || !text.starts_with('0'))).then_some(text)
}

/// Two decimal texts of any length, as `BigInt` compares them.
fn compare(left: &str, right: &str) -> Ordering {
    left.len().cmp(&right.len()).then_with(|| left.cmp(right))
}

fn now_ms() -> f64 {
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    since.as_millis() as f64
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Access, Limits, Refusals};
    use std::sync::Arc;

    const MOUNT: Mount = Mount {
        name: "lists",
        rules: &[],
        relayed: &[],
        projections: &[
            Projection {
                context: "lists",
                name: "lists-page",
                subscriptions: &[
                    Subscription {
                        source: "lists",
                        checkpoint: "lists-page:lists:v1",
                    },
                    Subscription {
                        source: "pricing",
                        checkpoint: "lists-page:pricing:v1",
                    },
                ],
            },
            Projection {
                context: "lists",
                name: "lists-names",
                subscriptions: &[Subscription {
                    source: "lists",
                    checkpoint: "lists-names:lists:v1",
                }],
            },
        ],
    };

    #[test]
    fn a_wait_is_counted_by_what_the_route_and_the_receipt_name() {
        let from = |context: &str, events: usize| Source {
            context: context.into(),
            position: "12".into(),
            events: vec!["evt_1".into(); events],
        };
        let sources = [from("lists", 2), from("elsewhere", 1)];
        let on = Waits::On(&["lists-names"]);
        let mut audit = Audit::of(&MOUNT, on, &sources).unwrap();
        assert_eq!(
            audit,
            Audit {
                outcome: "fresh",
                on: vec![("lists", "lists-names")],
                sources: vec!["lists".into(), "elsewhere".into()],
                events: 3,
                pending: Vec::new(),
            }
        );
        let item = |required: &str, position: &str| Item {
            context: "lists",
            projection: "lists-names",
            source: "lists",
            required: required.into(),
            status: Status {
                position: position.into(),
                degraded: false,
            },
        };
        audit.without("timeout", &[item("12", "5"), item("12", "20")]);
        let told = audit.pending.iter().map(|one| (one.state, one.lag));
        assert!(told.eq([("behind", 7.0), ("caught-up", 0.0)]));
        assert_eq!(audit.outcome, "timeout");
        assert_eq!(item(&"9".repeat(400), "5").pending().lag, 0.0);
        // A route that names nothing has no receipt to miss.
        let missing = Audit::of(&MOUNT, on, &[]).map(|one| one.outcome);
        assert_eq!(missing, Some("missing-receipt"));
        assert_eq!(Audit::of(&MOUNT, Waits::All, &[]), None);
        assert_eq!(Audit::of(&MOUNT, Waits::None, &sources), None);
        let all = Audit::of(&MOUNT, Waits::All, &sources).unwrap();
        assert!(all.on.is_empty());
    }

    fn receipt(observed: &str, rest: &str) -> String {
        format!(r#"{{"observedAtMs":{observed}{rest}}}"#).replace('"', "%22")
    }

    const ONE: &str = r#","sources":[{"sourceContextName":"lists","maxGlobalPosition":"12","eventIds":["evt_1"]}]"#;

    #[test]
    fn a_receipt_counts_while_it_is_recent_and_whole() {
        let one = || {
            Some(vec![Source {
                context: "lists".into(),
                position: "12".into(),
                events: vec!["evt_1".into()],
            }])
        };
        for (observed, given) in [
            ("100000", one()),
            ("70000", one()),
            ("69999", None),
            ("105000", one()),
            ("105001", None),
            (r#""100000""#, one()),
            ("null", None),
            ("{}", None),
        ] {
            assert_eq!(
                sources(&receipt(observed, ONE), 100_000.0),
                given,
                "{observed}"
            );
        }
        for rest in [
            "",
            r#","sources":null"#,
            r#","sources":[{"sourceContextName":"","maxGlobalPosition":"12","eventIds":[]}]"#,
            r#","sources":[{"sourceContextName":"lists","maxGlobalPosition":"012","eventIds":[]}]"#,
            r#","sources":[{"sourceContextName":"lists","maxGlobalPosition":12,"eventIds":[]}]"#,
            r#","sources":[{"sourceContextName":"lists","maxGlobalPosition":"12","eventIds":[""]}]"#,
            r#","sources":[{"sourceContextName":"lists","maxGlobalPosition":"12"}]"#,
            r#","commitPosition":7,"sources":[]"#,
        ] {
            assert_eq!(sources(&receipt("100000", rest), 100_000.0), None, "{rest}");
        }
        for text in ["", "%", "%ff", "not json", "[]", "null", "7"] {
            assert_eq!(sources(text, 100_000.0), None, "{text}");
        }
    }

    #[test]
    fn positions_are_compared_as_numbers_of_any_length() {
        for (left, right, order) in [
            ("9", "10", Ordering::Less),
            ("10", "9", Ordering::Greater),
            ("12", "12", Ordering::Equal),
            (
                "99999999999999999999",
                "100000000000000000000",
                Ordering::Less,
            ),
        ] {
            assert_eq!(compare(left, right), order, "{left} {right}");
        }
    }

    fn names(waits: Waits, sources: &[Source]) -> Vec<&'static str> {
        wanted(&MOUNT, waits, sources)
            .iter()
            .map(|one| one.checkpoint)
            .collect()
    }

    #[test]
    fn a_read_waits_for_its_own_projections_and_the_sources_named() {
        let of = |context: &str| Source {
            context: context.into(),
            position: "5".into(),
            events: Vec::new(),
        };
        let both = [of("pricing"), of("lists")];
        assert_eq!(
            names(Waits::All, &both),
            [
                "lists-page:pricing:v1",
                "lists-page:lists:v1",
                "lists-names:lists:v1"
            ]
        );
        assert_eq!(
            names(Waits::On(&["lists-names"]), &both),
            ["lists-names:lists:v1"]
        );
        // A reaction is waited for through what it wrote.
        static REACTION: Reaction = Reaction {
            name: "lists-page",
            source: "pricing",
            checkpoint: "lists-page:pricing:v1",
            handles: &[],
            readers: &[],
        };
        let through = Waits::Through {
            on: &["lists-page", "lists-names"],
            reaction: &REACTION,
        };
        assert_eq!(names(through, &both), ["lists-names:lists:v1"]);
        assert_eq!(names(Waits::All, &[of("ordering")]), [""; 0]);
        assert_eq!(names(Waits::None, &both), [""; 0]);
    }

    #[test]
    fn a_read_that_gives_up_says_what_is_behind() {
        let sources = [Source {
            context: "lists".into(),
            position: "12".into(),
            events: Vec::new(),
        }];
        let waits = Waits::On(&["lists-page", "lists-names"]);
        let wanted = wanted(&MOUNT, waits, &sources);
        let at = |position: &str, degraded| Status {
            position: position.into(),
            degraded,
        };
        let mut statuses = Statuses(HashMap::from([
            ("lists-page:lists:v1".to_owned(), at("11", true)),
            ("lists-names:lists:v1".to_owned(), at("12", false)),
        ]));
        let none = BTreeMap::new();
        let late = |statuses: &Statuses| -> Vec<Item> {
            let late = behind(&wanted, statuses, &none).into_iter();
            late.map(|(_, item)| item).collect()
        };
        let answer = LATE.answer(&MOUNT, waits, &late(&statuses));
        assert_eq!(answer.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            answer.body["error"]["pending"],
            json!([{
                "targetContextName": "lists",
                "projectionName": "lists-page",
                "sourceContextName": "lists",
                "requiredGlobalPosition": "12",
                "lastGlobalPosition": "11",
                "state": "degraded",
                "lastError": null,
            }])
        );
        assert_eq!(
            answer.body["error"]["dependencies"],
            json!([
                { "targetContextName": "lists", "projectionName": "lists-page" },
                { "targetContextName": "lists", "projectionName": "lists-names" },
            ])
        );
        statuses
            .0
            .insert("lists-page:lists:v1".into(), at("12", true));
        assert!(late(&statuses).is_empty());
        // A checkpoint that was never written has applied nothing.
        assert_eq!(late(&Statuses::default()).len(), 2);
        for (position, degraded, state) in [
            ("11", false, "behind"),
            ("12", false, "caught-up"),
            ("12", true, "degraded"),
        ] {
            let item = Item {
                context: "lists",
                projection: "lists-page",
                source: "lists",
                required: "12".into(),
                status: at(position, degraded),
            };
            assert_eq!(item.json()["state"], state);
        }
    }

    #[test]
    fn a_requirement_replaces_the_receipt_s_position_until_the_checkpoint_is_reset() {
        let sources = [Source {
            context: "lists".into(),
            position: "12".into(),
            events: Vec::new(),
        }];
        let wanted = wanted(&MOUNT, Waits::On(&["lists-page"]), &sources);
        let only = Requirement {
            judged: 8,
            required: 10,
        };
        let requirements = BTreeMap::from([(0, only)]);
        let mut statuses = Statuses::default();
        for (position, required) in [
            (8, Some("10")),
            (9, Some("10")),
            (10, None),
            (11, None),
            (7, Some("12")),
        ] {
            statuses.advance("lists-page:lists:v1", position);
            let late = behind(&wanted, &statuses, &requirements);
            let late = late.first().map(|(_, item)| item.required.as_str());
            assert_eq!(late, required, "{position}");
        }
    }

    #[test]
    fn a_read_waits_for_another_context_only_where_it_names_it() {
        let from = |context: &str| Source {
            context: context.into(),
            position: "12".into(),
            events: Vec::new(),
        };
        let elsewhere = Projection {
            context: "agreed",
            name: "agreed-page",
            subscriptions: &[Subscription {
                source: "agreed",
                checkpoint: "agreed-page:agreed:v1",
            }],
        };
        let projections = [elsewhere, MOUNT.projections[0], MOUNT.projections[1]];
        let mount = Mount {
            projections: Box::leak(Box::new(projections)),
            ..MOUNT
        };
        assert_eq!(home(&mount), "lists");
        assert_eq!(home(&MOUNT), "lists");
        let beside = Mount {
            name: "beside",
            ..MOUNT
        };
        assert_eq!(home(&beside), "lists");
        let sources = [from("lists"), from("agreed")];
        let asked = |waits| -> Vec<&str> {
            let wanted = wanted(&mount, waits, &sources);
            wanted.iter().map(|one| one.checkpoint).collect()
        };
        assert_eq!(
            asked(Waits::All),
            ["lists-page:lists:v1", "lists-names:lists:v1"]
        );
        assert_eq!(
            asked(Waits::On(&["lists-names", "agreed-page"])),
            ["agreed-page:agreed:v1", "lists-names:lists:v1"]
        );
    }

    /// The pool has no database behind it, so any wait would fail.
    #[tokio::test]
    async fn a_write_or_a_read_without_a_receipt_asks_the_database_nothing() {
        let limits = chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::from_secs(1),
            wait: Duration::from_millis(50),
            idle_transaction: None,
        };
        let db = Pool::new("postgresql://nobody@localhost:1/none", limits);
        let kept = Arc::new(Limits::new(db.clone()));
        let hosted = Hosted::new(HashMap::from([("lists", db)]), HashMap::new(), kept);
        let patience = Patience {
            timeout: Duration::ZERO,
            poll: Duration::ZERO,
            handled_events_only: true,
        };
        let rule = |method, waits| Rule {
            method,
            path: "/api/lists",
            access: Access::Open,
            refusals: Refusals::default(),
            waits,
        };
        let now = now_ms().to_string();
        let mut headers = HeaderMap::new();
        let read = rule(Method::GET, Waits::All);
        assert_eq!(
            wait(&MOUNT, &read, &headers, &hosted, patience).await,
            NOTHING
        );
        headers.insert(READ_AFTER_WRITE, receipt(&now, ONE).parse().unwrap());
        for passes in [
            rule(Method::POST, Waits::All),
            rule(Method::GET, Waits::None),
        ] {
            assert_eq!(
                wait(&MOUNT, &passes, &headers, &hosted, patience).await,
                NOTHING
            );
        }
        // A change that asks for itself asks about the source it names alone.
        let db = &hosted.database("lists");
        let [lists, pricing] = MOUNT.projections[0].subscriptions else {
            unreachable!("one of each source");
        };
        assert!(has_caught_up(db, &HeaderMap::new(), lists).await);
        assert!(has_caught_up(db, &headers, pricing).await);
        assert!(!has_caught_up(db, &headers, lists).await);
        let waited = wait(&MOUNT, &read, &headers, &hosted, patience).await;
        assert!(matches!(waited.outcome, Err(Unfresh::Failed(_))));
        assert_eq!((waited.has_looked, waited.handled), (true, None));
        assert_eq!(waited.audit, None);
        assert_eq!(receipt_of(&headers), Some(receipt(&now, ONE)));
        assert_eq!(receipt_of(&HeaderMap::new()), None);
        for sent in [receipt("1", ONE), receipt(&now, r#","sources":[]"#)] {
            let sent = [(READ_AFTER_WRITE, sent)]
                .map(|(name, sent)| (http::HeaderName::from_static(name), sent.parse().unwrap()));
            assert_eq!(receipt_of(&HeaderMap::from_iter(sent)), None);
        }
        // One that is no context looks where the projections are.
        let beside = Mount {
            name: "beside",
            ..MOUNT
        };
        let same = wait(&beside, &read, &headers, &hosted, patience).await;
        assert_eq!(same, waited);
        // A second receipt makes neither one the caller's.
        headers.append(READ_AFTER_WRITE, receipt(&now, ONE).parse().unwrap());
        assert_eq!(
            wait(&MOUNT, &read, &headers, &hosted, patience).await,
            NOTHING
        );
    }

    const NOTHING: Waited = Waited {
        has_looked: false,
        handled: None,
        audit: None,
        outcome: Ok(()),
    };
}
