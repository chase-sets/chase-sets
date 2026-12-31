//! A set whose cards are asked for one after another, as TCGdex sends them.
use super::patience::{Patience, wait};
use super::*;
use crate::tcgdex::{Entity, Plan, Set, aliases, english_name, has_number, sets::Sets};
use chase_sets_catalog_bulk_review_jobs_runner::{
    postgres::{BUSY_PROMOTION, Provided, provide},
    promotion::list,
};
use serde_json::value::Value;
use tokio::time::sleep;

/// Nothing is recorded in this time, so that a set which is read within it and one of whose cards
/// cannot be, leaves none of them.
const HOLD: Duration = Duration::from_secs(20);
/// How long a turn waits for someone else who creates sets, and how often it looks.
const WAIT: Duration = Duration::from_secs(30);
const LOOK: Duration = Duration::from_secs(1);
/// How long English is waited for when it is asked for one name.
const ENGLISH: Duration = Duration::from_secs(5);
/// How many cards ask for the English name of their set or series while no answer comes.
const ASKS: u32 = 3;
/// How many streams are read together.
const STREAMS_AT_ONCE: usize = 100;

/// Why something was not read.
enum Missed {
    /// The turn has no more time to read.
    Late,
    /// It has none for the pause before the next try.
    Later,
    Told(String),
    /// The wait ended with the job or the worker.
    Halted(Halt),
}

/// What English says of an id.
enum Said {
    /// Its name, or that it has none.
    Told(Option<String>),
    /// Nothing this time.
    Lost,
}

/// The English name of the set or the series, which is asked for until English told it.
struct Shared {
    asks: u32,
    name: Option<String>,
}

/// The observations of a card, or why it has none, and what English calls them.
type Read = (Result<Vec<Observation>, String>, Vec<Alias>);

/// The set as far as this turn has come.
struct Reading<'a> {
    recording: Recording<'a>,
    /// The cards that were read and are not recorded yet.
    waiting: Vec<Read>,
    /// What the first card of the set says of it.
    first: Option<Value>,
    has_set: bool,
    /// What the cards call themselves and their set, in the order of the set.
    names: Vec<Alias>,
    /// What English calls the set and the series.
    set: Shared,
    series: Shared,
}

/// What is left of the time and the size a set may take.
struct Left {
    until: Instant,
    bytes: usize,
    patience: Patience,
    /// Whether this turn waited for the provider. Then it is not the last for coming no further.
    has_waited: bool,
    /// What the job's readers are told before the first wait, if they were told something else.
    says: Option<Value>,
}

impl Imports {
    /// Records the cards of TCGdex, but for those an earlier turn has recorded: how many
    /// observations the set has, those that belong to a sync run, and what the set lacks.
    pub(super) async fn tcgdex(
        &self,
        claim: &mut Claim<'_, '_>,
        turn: &Turn<'_>,
        chosen: &Stored,
    ) -> Result<(usize, Vec<Matchable>, Vec<String>), Halt> {
        let mut left = Left {
            until: turn.pace.began + READING,
            bytes: LONGEST,
            patience: self.patience_of(&claim.job().id, Some(&turn.target.id)),
            has_waited: turn.pace.has_waited.get(),
            says: None,
        };
        let read = self.cards(claim, turn, chosen, &mut left).await;
        if matches!(read, Err(Halt::Pause)) {
            self.keep_patience(left.patience);
        }
        read
    }

    async fn cards(
        &self,
        claim: &mut Claim<'_, '_>,
        turn: &Turn<'_>,
        chosen: &Stored,
        left: &mut Left,
    ) -> Result<(usize, Vec<Matchable>, Vec<String>), Halt> {
        let (version, profile) = (turn.version, &turn.version.profile);
        let plan = Plan::read(&version.unit, &turn.target.values, profile).map_err(Halt::Fail)?;
        let contract = chosen.contract().map_err(Halt::Fail)?;
        claim.renew().await?;
        let url = plan.set_url();
        let sent = self.patient(claim, &url, left, missed).await;
        let sent = sent.map_err(|missed| missed.halt(left.has_waited))?;
        let set = Set::read(&sent);
        let set = set.ok_or_else(|| Halt::Fail(format!("TCGdex sent no set for {url}.")))?;

        let mut done = recorded(claim, turn, &contract, &plan, &set).await?;
        // A worker of another kind records the variants of a card one after another, so the last
        // card may lack some.
        let last = done.keys().max().copied();
        let mut places = HashMap::new();
        let mut reading = Reading {
            recording: Recording::new(claim, turn, &contract)?,
            waiting: Vec::new(),
            first: None,
            has_set: false,
            names: Vec::new(),
            set: Shared::default(),
            series: Shared::default(),
        };
        // They are not recorded, so each turn asks for them and knows of them.
        let mut unnumbered = Vec::new();
        let mut late = None;
        for (at, card) in set.cards.iter().enumerate() {
            let earlier = done.remove(&at);
            if let Some(rows) = earlier.as_ref().filter(|_| Some(at) != last) {
                reading.found(rows);
                place(&mut places, at, rows.iter().map(|(_, of)| of));
                reading.named(rows.iter().map(|(_, of)| of));
                continue;
            }
            // Only a worker that stops ends it: a card that waits is asked for again.
            claim.check_since(std::time::Instant::now(), Duration::MAX)?;
            let url = plan.card_url(card);
            let sent = match self.patient(claim, &url, left, missed).await {
                Ok(sent) => sent,
                Err(missed @ (Missed::Late | Missed::Later)) => {
                    late = Some(missed);
                    break;
                }
                Err(missed) => return Err(missed.halt(false)),
            };
            let sent = crate::json::parse(&sent).unwrap_or_default();
            if !sent.is_null() && !has_number(&sent) {
                unnumbered.push(card.as_str());
                continue;
            }
            let Some(payloads) = plan.payloads(profile, &set, &url, &sent) else {
                return Err(Halt::Fail(format!("TCGdex sent no card for {url}.")));
            };
            let several = payloads.iter().map(|payload| contract.observation(payload));
            let several = several.collect::<Result<Vec<_>, _>>();
            let come = several.as_deref().unwrap_or_default();
            let numbers = &sent["dexId"];
            let english = self.english(&plan, &mut reading, come, numbers, left);
            let english = match english.await {
                Ok(english) => english,
                Err(missed @ (Missed::Late | Missed::Later)) => {
                    late = Some(missed);
                    break;
                }
                Err(missed) => return Err(missed.halt(false)),
            };
            place(&mut places, at, come);
            reading.named(come);
            reading.waiting.push((several, english));
            if turn.pace.began.elapsed() >= HOLD {
                reading.keep(claim).await?;
            }
        }
        reading.keep(claim).await?;
        reading.recording.flush(claim).await?;
        if let Some(missed) = late {
            // The next turn begins with the first card that is missing. One that was read again adds
            // nothing, so a turn of nothing else is the last, unless it waited: a set does that for
            // two minutes at most.
            return Err(missed.halt(reading.recording.has_new || left.has_waited));
        }
        reading.provide(claim).await?;
        reading.keep_names(claim).await?;
        let Recording {
            observed, mut rows, ..
        } = reading.recording;
        rows.sort_by_key(|row| places.get(&row.id).copied());
        Ok((observed, rows, set.missing(&unnumbered)))
    }

    /// The sets of a language or a series as TCGdex lists them now. Every turn asks for them, and
    /// again after a pause where TCGdex could not answer just now.
    pub(super) async fn sets(
        &self,
        claim: &mut Claim<'_, '_>,
        scope: &Scope,
        version: &Version,
        query: &Value,
        pace: &Pace,
    ) -> Result<Vec<Target>, Halt> {
        let sets = Sets::read(scope, version, query).map_err(Halt::Fail)?;
        let mut says = claim.job().progress.clone();
        if let Some(says) = says.as_object_mut() {
            says.insert("phase".into(), "processing".into());
        }
        let mut left = Left {
            until: pace.began + READING,
            bytes: LONGEST,
            patience: self.patience_of(&claim.job().id, None),
            has_waited: false,
            says: Some(says),
        };
        let url = &sets.url;
        let sent = self.patient(claim, url, &mut left, unlisted).await;
        let has_waited = left.has_waited;
        let sent = match sent {
            Ok(sent) => sent,
            Err(Missed::Told(words)) => return Err(Halt::Fail(words)),
            Err(Missed::Halted(halt)) => return Err(halt),
            Err(Missed::Late) if !has_waited => {
                let most = READING.as_secs();
                return Err(Halt::Fail(format!(
                    "TCGdex was not read: its list of sets took longer than {most} seconds."
                )));
            }
            Err(Missed::Late | Missed::Later) => {
                self.keep_patience(left.patience);
                return Err(Halt::Pause);
            }
        };
        // What the list waited counts until the set it is read for has its outcome.
        self.keep_patience(left.patience);
        pace.has_waited.set(has_waited);
        // Only a worker that stops ends it here.
        claim.check_since(std::time::Instant::now(), Duration::MAX)?;
        let targets = sets.targets(&sent);
        targets.ok_or_else(|| Halt::Fail(format!("TCGdex sent no sets for {url}.")))
    }

    /// What is at an address, asked for again where TCGdex could not answer just now.
    /// `missed` says why it was not read.
    async fn patient(
        &self,
        claim: &mut Claim<'_, '_>,
        url: &str,
        left: &mut Left,
        missed: fn(&str, Unread) -> Missed,
    ) -> Result<String, Missed> {
        loop {
            let unread = match self.read_text(url, left).await {
                Err(unread) => unread,
                Ok(sent) => {
                    left.patience.has_read(url);
                    return Ok(sent);
                }
            };
            let Some(until) = left.patience.after(url, unread, Instant::now()) else {
                return Err(missed(url, unread));
            };
            let says = left.says.take();
            if let Some(says) = says.filter(|says| !alike(&claim.job().progress, says)) {
                let save = async |held: &mut Held<'_, '_>| held.save(&says, None).await;
                claim.on(save).await.map_err(Missed::Halted)?;
            }
            if until >= left.until {
                return Err(Missed::Later);
            }
            left.has_waited = true;
            wait(claim, until).await.map_err(Missed::Halted)?;
        }
    }

    /// What is at an address, asked for once.
    async fn read_text(&self, url: &str, left: &mut Left) -> Result<String, Unread> {
        let provider = &self.settings.tcgdex;
        let read = provider.read(url, left.bytes, left.until, |_| false);
        let (_, body) = read.await?;
        left.bytes -= body.len();
        let body = String::from_utf8_lossy(&body);
        Ok(body.strip_prefix('\u{feff}').unwrap_or(&body).to_owned())
    }

    /// `resolveEnglishMatches` for the observations of a card: the card is asked for once, and the
    /// set and the series until English told their names.
    async fn english(
        &self,
        plan: &Plan,
        reading: &mut Reading<'_>,
        come: &[Observation],
        numbers: &Value,
        left: &mut Left,
    ) -> Result<Vec<Alias>, Missed> {
        let names = come.first().and_then(aliases::Names::of);
        let names = names.filter(|names| !names.is_english() && reading.keeps_names());
        let Some(names) = names else {
            return Ok(Vec::new());
        };
        let set = &mut reading.set;
        if set.asks > 0 {
            set.hears(self.same(plan, Entity::Set, &names.set.0, left).await?);
        }
        let series = &mut reading.series;
        if let Some((id, _)) = names.series.as_ref().filter(|_| series.asks > 0) {
            series.hears(self.same(plan, Entity::Series, id, left).await?);
        }
        let english = aliases::English {
            card: match self.same(plan, Entity::Card, &names.card.0, left).await? {
                Said::Told(name) => name,
                Said::Lost => None,
            },
            set: set.name.clone(),
            series: series.name.clone(),
        };
        let contract = reading.recording.contract;
        let several = come.iter();
        let several = several.map(|of| aliases::mirrored(contract, of, numbers, &english));
        Ok(several.flatten().collect())
    }

    /// `fetchTcgdexEnglishMirrorEntity`: the name English has for an id. It has none for one that is
    /// not there, and none for one it takes too long for.
    async fn same(
        &self,
        plan: &Plan,
        of: Entity,
        id: &str,
        left: &mut Left,
    ) -> Result<Said, Missed> {
        let Some(url) = plan.english_url(of, id) else {
            return Ok(Said::Told(None));
        };
        let turn = left.until;
        left.until = turn.min(Instant::now() + ENGLISH);
        let read = self.read_text(&url, left).await;
        left.until = turn;
        match read {
            Ok(sent) => Ok(Said::Told(english_name(&sent, id))),
            Err(Unread::Late) if Instant::now() < turn => Ok(Said::Told(None)),
            Err(unread @ (Unread::Late | Unread::Endless)) => Err(missed(&url, unread)),
            Err(Unread::Unasked | Unread::Refused(404, _)) => Ok(Said::Told(None)),
            Err(_) => Ok(Said::Lost),
        }
    }
}

impl Default for Shared {
    fn default() -> Self {
        let name = None;
        Self { asks: ASKS, name }
    }
}

impl Shared {
    fn hears(&mut self, said: Said) {
        match said {
            Said::Told(name) => *self = Self { asks: 0, name },
            Said::Lost => self.asks -= 1,
        }
    }
}

impl Missed {
    /// How the turn ends, where the next one `comes_further` or does not.
    fn halt(self, comes_further: bool) -> Halt {
        match self {
            Self::Later => Halt::Pause,
            Self::Late if comes_further => Halt::Pause,
            Self::Late => {
                let most = READING.as_secs();
                Halt::Fail(format!(
                    "TCGdex was not read: its answers took longer than {most} seconds."
                ))
            }
            Self::Told(words) => Halt::Fail(words),
            Self::Halted(halt) => halt,
        }
    }
}

fn missed(url: &str, unread: Unread) -> Missed {
    match unread {
        Unread::Late => Missed::Late,
        unread => Missed::Told(words(url, unread)),
    }
}

/// The same for a list of sets.
fn unlisted(url: &str, unread: Unread) -> Missed {
    match unread {
        Unread::Refused(status @ 500..=599, _) => Missed::Told(format!(
            "TCGdex option query failed with upstream HTTP {status}."
        )),
        unread => missed(url, unread),
    }
}

fn words(url: &str, unread: Unread) -> String {
    match unread {
        Unread::Unasked => format!("TCGdex is not asked for {url}."),
        Unread::Unreached(_) => "fetch failed".into(),
        Unread::Refused(status, _) => format!("TCGdex request failed with {status} for {url}."),
        Unread::Cut(..) => "terminated".into(),
        Unread::Endless => {
            let most = LONGEST >> 20;
            format!("TCGdex was not read: the set is longer than {most} MiB.")
        }
        Unread::Late => format!("TCGdex took too long for {url}."),
    }
}

/// Where in the set each observation of a card is.
fn place<'a>(
    places: &mut HashMap<String, (usize, usize)>,
    card: usize,
    several: impl IntoIterator<Item = &'a Observation>,
) {
    for (at, of) in several.into_iter().enumerate() {
        places.entry(of.id.clone()).or_insert((card, at));
    }
}

impl Reading<'_> {
    /// Takes the observations of a card as they were recorded, and when they were.
    fn found(&mut self, rows: &[(String, Observation)]) {
        self.recording.observed += rows.len();
        for (observed_at, of) in rows {
            self.first.get_or_insert_with(|| of.normalized.clone());
            if self.recording.turn.run.is_some() {
                let row = self.recording.row(observed_at.clone(), of.clone());
                self.recording.rows.push(row);
            }
        }
    }

    fn named<'o>(&mut self, several: impl IntoIterator<Item = &'o Observation>) {
        let contract = self.recording.contract;
        let names = several.into_iter();
        self.names
            .extend(names.flat_map(|of| aliases::found(contract, of)));
    }

    fn keeps_names(&self) -> bool {
        let can = list(&self.recording.turn.version.profile, "capabilities");
        can.contains(&"alias-candidate-extraction".into())
    }

    /// `ingestAliasCandidatesForImportedTarget`, once every card of the set is recorded, but for
    /// what English calls them.
    async fn keep_names(&mut self, claim: &mut Claim<'_, '_>) -> Result<(), Halt> {
        if self.names.is_empty() || !self.keeps_names() {
            return Ok(());
        }
        let turn = self.recording.turn;
        let mut tries = 0;
        loop {
            tries += 1;
            let kept = claim.on(async |held: &mut Held<'_, '_>| {
                let (names, at) = (self.names.clone(), &self.recording.observed_at);
                Ok(keep_aliases(held, &turn.context, names, at).await?)
            });
            match kept.await {
                Err(Halt::Error(Error::Database)) if tries < TRIES && turn.pace.may_try_again() => {
                }
                kept => return kept,
            }
        }
    }

    /// Records the cards that wait, up to one that cannot be read.
    async fn keep(&mut self, claim: &mut Claim<'_, '_>) -> Result<(), Halt> {
        for (several, english) in std::mem::take(&mut self.waiting) {
            let several = self.recording.or_stop(claim, several).await?;
            if let Some(of) = several.first() {
                self.first.get_or_insert_with(|| of.normalized.clone());
                self.provide(claim).await?;
            }
            self.recording.add(claim, several).await?;
            self.recording.english.extend(english);
        }
        Ok(())
    }

    /// `ensurePokemonReferenceHierarchy`, once in a turn and before its first card is recorded.
    async fn provide(&mut self, claim: &mut Claim<'_, '_>) -> Result<(), Halt> {
        let is_card = |facts: &&Value| facts["kind"] == "pokemon-card";
        let Some(facts) = self.first.as_ref().filter(is_card) else {
            return Ok(());
        };
        if std::mem::replace(&mut self.has_set, true) {
            return Ok(());
        }
        let turn = self.recording.turn;
        let profile = &turn.version.profile;
        let (since, mut tries) = (Instant::now(), 0);
        loop {
            tries += 1;
            let step = claim.on(async |held: &mut Held<'_, '_>| {
                Ok(provide(held, &turn.context, profile, facts).await?)
            });
            match step.await {
                Ok(Provided::Found) => return Ok(()),
                Ok(Provided::Wrote) => tries = 0,
                Ok(Provided::Refused(words)) => return Err(Halt::Fail(words)),
                Ok(Provided::Busy) => {
                    if since.elapsed() >= WAIT || !turn.pace.may_try_again() {
                        return Err(match claim.job().attempt >= ATTEMPTS {
                            true => Halt::Fail(BUSY_PROMOTION.into()),
                            false => Error::Database.into(),
                        });
                    }
                    tries = 0;
                    claim.check_since(std::time::Instant::now(), Duration::MAX)?;
                    sleep(LOOK).await;
                }
                Err(Halt::Error(Error::Database)) if tries < TRIES => {}
                Err(halt) => return Err(halt),
            }
        }
    }
}

/// The observations of each card, by its place in the set, that this job or its sync run has
/// recorded with this version of the profile, and when.
type Done = HashMap<usize, Vec<(String, Observation)>>;

async fn recorded(
    claim: &mut Claim<'_, '_>,
    turn: &Turn<'_>,
    contract: &Contract,
    plan: &Plan,
    set: &Set,
) -> Result<Done, Halt> {
    let profile = &turn.version.profile;
    let look = async |held: &mut Held<'_, '_>| {
        let mut done = Done::new();
        let mut asked = HashSet::new();
        let mut open: Vec<(usize, String)> = Vec::new();
        for (at, card) in set.cards.iter().enumerate() {
            let own = plan.observation(card, None);
            let ids = std::iter::once(own).chain(plan.known(card, profile));
            open.extend(ids.filter(|id| asked.insert(id.clone())).map(|id| (at, id)));
        }
        while !open.is_empty() {
            let mut beside = Vec::new();
            for some in open.chunks(STREAMS_AT_ONCE) {
                let streams = some.iter().map(|(_, id)| format!("{STREAM}{id}"));
                let streams: Vec<String> = streams.collect();
                let mut stored = histories(held, &streams).await?;
                let started = held.job().started_at.clone().unwrap_or_default();
                for ((at, id), stream) in some.iter().zip(&streams) {
                    let Some(Ok((state, _))) = stored.remove(stream) else {
                        continue;
                    };
                    if !state.is_of(contract, turn.run.as_deref(), &started) {
                        continue;
                    }
                    beside.extend(
                        plan.beside(&set.cards[*at], &state.normalized, profile)
                            .into_iter()
                            .filter(|id| asked.insert(id.clone()))
                            .map(|id| (*at, id)),
                    );
                    let observed_at = state.observed_at.unwrap_or_default();
                    let of = Observation {
                        id: id.clone(),
                        external: state.external,
                        url: String::new(),
                        language: state.language,
                        hash: state.hash,
                        updated_at: None,
                        normalized: state.normalized,
                        payload: Value::Null,
                    };
                    done.entry(*at).or_default().push((observed_at, of));
                }
            }
            open = beside;
        }
        for rows in done.values_mut() {
            rows.sort_by(|(_, left), (_, right)| {
                Plan::order(profile, &left.normalized, &right.normalized)
            });
        }
        Ok(done)
    };
    claim.on(look).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn english_is_asked_for_a_set_until_it_told_its_name_or_said_nothing_three_times() {
        let mut set = Shared::default();
        set.hears(Said::Lost);
        assert_eq!((set.asks, &set.name), (2, &None));
        set.hears(Said::Told(Some("Dragon Frontiers".into())));
        assert_eq!(
            (set.asks, set.name.as_deref()),
            (0, Some("Dragon Frontiers"))
        );

        let mut nameless = Shared::default();
        nameless.hears(Said::Told(None));
        assert_eq!((nameless.asks, nameless.name), (0, None));

        let mut lost = Shared::default();
        for left in [2, 1, 0] {
            lost.hears(Said::Lost);
            assert_eq!(lost.asks, left);
        }
    }
}
