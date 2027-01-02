//! Creates the records of many proposed sets in one request, and accepts what providers call each of
//! them: `createScopesFromProposals` of `provider-scope-discovery/api/proposal-bulk-creation.ts`. Who
//! calls it has asked the provider before, so that nobody waits for the provider under the lease.

pub use crate::acceptance::Proposal;
use crate::{
    Stop,
    acceptance::{
        self, Accept, Asked, BUSY, Given, NEVER_PRINTED, NOT_LISTED, PROVIDER_STOPPED,
        PROVIDER_UNAVAILABLE, REASONS, Turn, is_overtaken,
    },
    command::Commands,
    repointing,
};
use chase_sets_api_mounts::{Answer, Commits};
use chase_sets_catalog_provider_scope_refresh_runner::text::filled;
use chase_sets_event_store::{Context, Pool};
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

pub const CREATE: &str =
    "/api/catalog/provider-scope-discovery/canonical-scope-record-proposals/create";

/// No further set is started after that, so that an answer arrives before a proxy gives up.
pub const LIMIT: Duration = Duration::from_secs(25);
/// `MAX_SCOPES_PER_CREATION`
const MOST: usize = 50;
/// What became of a set, as the answer counts it.
const OUTCOMES: [&str; 5] = [
    "created",
    "already-created",
    "refused",
    "failed",
    "not-started",
];

/// The code of a request that names no proposals.
pub const INVALID: &str = "scope_record_proposal_create_invalid_request";

pub fn unclear() -> Answer {
    Answer::error(
        StatusCode::BAD_REQUEST,
        INVALID,
        "Send 1 to 50 different proposals, each with a proposalId and optional officialSetCode and releaseDate (YYYY-MM-DD).",
    )
}

/// A proposal to create a record of, and what a caller adds to it.
#[derive(Debug, PartialEq)]
pub struct Item {
    pub id: String,
    given: Given,
}

impl Item {
    fn can_fill(&self, why: Unsaid, proposal: Option<&Proposal>) -> bool {
        let known = |name: &str| proposal.is_some_and(|one| !one.text(name).is_empty());
        matches!(why, Unsaid::NotListed)
            && (self.given.code.is_some() || known("officialSetCode"))
            && (self.given.released.is_some() || known("releaseDate"))
    }

    /// What the body of a request asks for. None for one that says anything else.
    pub fn sent(body: &Value) -> Option<Vec<Self>> {
        let body = body.as_object()?;
        let is_all = body.keys().all(|name| name == "proposals");
        Self::all(body.get("proposals").filter(|_| is_all)?)
    }

    /// `parseScopeCreationItems`
    pub fn all(proposals: &Value) -> Option<Vec<Self>> {
        let proposals = proposals.as_array()?;
        if !(1..=MOST).contains(&proposals.len()) {
            return None;
        }
        let mut items: Vec<Self> = Vec::new();
        for one in proposals {
            let mut more = one.as_object()?.clone();
            let id = more.shift_remove("proposalId")?;
            let id = id.as_str().and_then(filled)?;
            let is_new =
                !more.contains_key("parentScopeRecordId") && items.iter().all(|item| item.id != id);
            let Some(Asked::Create(given)) = Asked::read(&json!({ "create": more })) else {
                return None;
            };
            items.push(Self {
                id: is_new.then(|| id.into())?,
                given,
            });
        }
        Some(items)
    }

    /// What the caller adds, and then what the provider said of what the proposal lacks.
    fn filled(&self, proposal: Option<&Proposal>, said: Option<&Facts>) -> Given {
        let lacks = |name: &str| proposal.is_none_or(|one| one.text(name).is_empty());
        let mut given = self.given.clone();
        let Some(said) = said else { return given };
        if given.code.is_none() && lacks("officialSetCode") {
            given.code.clone_from(&said.code);
        }
        if given.released.is_none() && lacks("releaseDate") {
            given.released.clone_from(&said.released);
        }
        given
    }
}

/// The proposals that items name, those there are.
pub async fn proposals(db: &Pool, items: &[Item]) -> Result<Vec<Proposal>, Stop> {
    let ids: Vec<&str> = items.iter().map(|item| item.id.as_str()).collect();
    acceptance::all(db, &ids).await
}

/// What a provider knows of a set.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Facts {
    pub code: Option<String>,
    pub released: Option<String>,
}

/// Why a provider said nothing that a set can be created with.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Unsaid {
    NeverPrinted,
    NotListed,
    Stopped,
    Unavailable,
}

/// What came of asking a provider about a proposal. One that nobody had to ask about has none.
#[derive(Clone, Debug, PartialEq)]
pub enum Said {
    /// The facts, with the chosen observation when two English ids shared a name.
    Facts(Facts, Option<Value>),
    /// The reason, and what was asked about.
    Nothing(Unsaid, Value),
    /// There was no time left to ask.
    Late,
}

/// Who creates them, and where.
pub struct Creating<'a> {
    pub db: &'a Pool,
    pub context: Context,
    pub commits: &'a Commits,
}

/// What a caller is told of one set.
type Outcome = (&'static str, Map<String, Value>);

fn outcome(name: &'static str, more: Value) -> Outcome {
    let Value::Object(more) = more else {
        return (name, Map::new());
    };
    (name, more)
}

impl Creating<'_> {
    /// Creates them one after another. A refusal does not stop the others, and a failure does. Who
    /// sends the same proposals again finishes the rest, and repeats nothing.
    pub async fn all(
        self,
        items: &[Item],
        proposals: &[Proposal],
        said: &HashMap<String, Said>,
        until: Instant,
    ) -> Result<Value, Stop> {
        // None of them changes an item, so no request rests on what is written here.
        let commands = Commands {
            db: self.db,
            requests: self.db,
            context: self.context,
            commits: self.commits,
        };
        let turn = Turn::first(self.db, until).await?;
        let mut turn = turn.ok_or_else(busy)?;
        let mut is_over = false;
        let (mut told, mut counts) = (Vec::new(), [0; OUTCOMES.len()]);
        for item in items {
            let proposal = proposals.iter().find(|one| one.id() == item.id);
            is_over = is_over || Instant::now() >= until;
            let (name, more) = match said.get(&item.id) {
                _ if is_over => outcome("not-started", Value::Null),
                Some(Said::Late) => outcome("not-started", Value::Null),
                Some(Said::Nothing(why, details)) if !item.can_fill(*why, proposal) => {
                    let why = match why {
                        Unsaid::NeverPrinted => &NEVER_PRINTED,
                        Unsaid::NotListed => &NOT_LISTED,
                        Unsaid::Stopped => &PROVIDER_STOPPED,
                        Unsaid::Unavailable => &PROVIDER_UNAVAILABLE,
                    };
                    outcome("refused", json!({ "error": why.told(details) }))
                }
                said => {
                    // A retry must finish the same mapping even though it no longer asks TCGdex.
                    let missing = json!({ "missing": true });
                    let (facts, tcgdex_creation) = match said {
                        Some(Said::Nothing(Unsaid::NotListed, _)) => (None, Some(&missing)),
                        Some(Said::Facts(facts, choice)) => (Some(facts), choice.as_ref()),
                        _ => (None, None),
                    };
                    let asked = Asked::Create(item.filled(proposal, facts));
                    let accept = Accept {
                        commands: &commands,
                        id: &item.id,
                        asked: &asked,
                        tcgdex_creation,
                    };
                    let made = match one(&accept, &mut turn).await {
                        // Someone else wrote to one of the streams. What there is now decides.
                        Err(stop) if is_overtaken(&stop) => one(&accept, &mut turn).await,
                        made => made,
                    };
                    made.unwrap_or_else(|stop| {
                        let (stopped, outcome) = ended(stop);
                        is_over = stopped;
                        outcome
                    })
                }
            };
            for (count, one) in counts.iter_mut().zip(OUTCOMES) {
                *count += usize::from(one == name);
            }
            let mut one = json!({
                "proposalId": item.id,
                "name": proposal.map(|one| one.text("name")),
                "outcome": name,
            });
            for (name, value) in more {
                one[name] = value;
            }
            told.push(one);
        }
        turn.end().await;
        let counts = OUTCOMES.into_iter().zip(counts);
        let counts: Map<_, _> = counts
            .map(|(name, count)| (name.into(), count.into()))
            .collect();
        Ok(json!({ "items": told, "counts": counts }))
    }
}

async fn one(accept: &Accept<'_>, turn: &mut Turn) -> Result<Outcome, Stop> {
    let accepted = accept.carry_out(turn).await?;
    let (proposal, scope) = (&accepted.proposal, &accepted.scope);
    let settled = repointing::settle(accept.commands, proposal, scope, &accepted.mappings).await?;
    let name = if accepted.is_new() {
        "created"
    } else {
        "already-created"
    };
    let more = json!({
        "scopeRecordId": scope,
        "mappingsAccepted": settled.accepted,
        "mappingsNeedingReview": settled.undecided,
        "otherNames": settled.other_names,
    });
    Ok(outcome(name, more))
}

/// What a caller is told of a set that was not created, and whether the rest is left.
fn ended(stop: Stop) -> (bool, Outcome) {
    let stop = match stop {
        Stop::Told(told) => {
            let error = &told.body["error"];
            let code = error["code"].as_str().unwrap_or_default();
            if code == BUSY.1 {
                return (true, outcome("not-started", Value::Null));
            }
            if code.starts_with(REASONS) {
                return (false, outcome("refused", json!({ "error": error })));
            }
            code.to_owned()
        }
        Stop::Failed(failed) => failed.0,
    };
    tracing::warn!(error = %stop, "a scope record could not be created from its proposal");
    let error = json!({
        "code": "scope_record_proposal_creation_failed",
        "message": FAILED,
    });
    (true, outcome("failed", json!({ "error": error })))
}

const FAILED: &str =
    "Something went wrong while creating this Scope Record. Send the proposal again to finish it.";

fn busy() -> Stop {
    Stop::Told(Answer::new(
        StatusCode::CONFLICT,
        json!({ "error": BUSY.told(&json!({})) }),
    ))
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::acceptance::tests::a_proposal;

    /// What a caller is told besides what an acceptance tells.
    pub fn words() -> [String; 2] {
        let unclear = unclear().body["error"]["message"].clone();
        [unclear.as_str().unwrap().into(), FAILED.into()]
    }

    #[test]
    fn only_a_missing_set_can_be_filled_in_and_it_needs_both_fields() {
        let mut item = Item::all(
            &json!([{"proposalId":"p","officialSetCode":"TG","releaseDate":"2022-02-25"}]),
        )
        .unwrap()
        .remove(0);
        let known = a_proposal(json!({}));
        assert!(item.can_fill(Unsaid::NotListed, None));
        for why in [Unsaid::Unavailable, Unsaid::NeverPrinted, Unsaid::Stopped] {
            assert!(!item.can_fill(why, Some(&known)));
        }
        let day = item.given.released.take();
        assert!(!item.can_fill(Unsaid::NotListed, None));
        assert!(item.can_fill(Unsaid::NotListed, Some(&known)));
        item.given.released = day;
        item.given.code = None;
        assert!(!item.can_fill(Unsaid::NotListed, None));
        assert!(item.can_fill(Unsaid::NotListed, Some(&known)));
        item.given.released = None;
        assert!(item.can_fill(Unsaid::NotListed, Some(&known)));
    }

    #[test]
    fn a_caller_names_up_to_fifty_proposals_once_each() {
        let read = |body: Value| {
            let items = Item::sent(&body)?.into_iter();
            Some(
                items
                    .map(|one| (one.id, one.given.released, one.given.code))
                    .collect::<Vec<_>>(),
            )
        };
        let many = |count: usize| {
            let ids = (0..count).map(|at| json!({ "proposalId": format!("p{at}") }));
            json!({ "proposals": ids.collect::<Vec<_>>() })
        };
        let of = |one: Value| json!({ "proposals": [one] });
        assert_eq!(
            read(json!({ "proposals": [
                { "proposalId": " a ", "releaseDate": " 2024-02-29", "officialSetCode": "A " },
                { "proposalId": "b", "releaseDate": null },
            ] })),
            Some(vec![
                ("a".into(), Some("2024-02-29".into()), Some("A".into())),
                ("b".into(), None, None),
            ])
        );
        assert_eq!(read(many(50)).unwrap().len(), 50);
        for body in [
            many(0),
            many(51),
            json!(null),
            json!([]),
            json!({}),
            json!({ "proposals": {} }),
            json!({ "proposals": [{ "proposalId": "a" }], "more": 1 }),
            json!({ "proposals": [{ "proposalId": "a" }, { "proposalId": " a" }] }),
            of(json!("a")),
            of(json!({})),
            of(json!({ "proposalId": " " })),
            of(json!({ "proposalId": 1 })),
            of(json!({ "proposalId": "a", "parentScopeRecordId": null })),
            of(json!({ "proposalId": "a", "releaseDate": "2023-02-29" })),
            of(json!({ "proposalId": "a", "officialSetCode": " " })),
            of(json!({ "proposalId": "a", "name": "A" })),
        ] {
            assert_eq!(read(body.clone()), None, "{body}");
        }
    }

    #[test]
    fn what_the_caller_adds_counts_before_what_the_proposal_and_the_provider_say() {
        let facts = Facts {
            code: Some("TWO".into()),
            released: Some("2002-02-02".into()),
        };
        let filled = |sent: Value, proposal: Value| {
            let items = Item::all(&json!([sent])).unwrap();
            let proposal = a_proposal(proposal);
            let given = items[0].filled(Some(&proposal), Some(&facts));
            (given.code, given.released)
        };
        let (two, second) = (facts.code.clone(), facts.released.clone());
        let bare = json!({ "officialSetCode": null, "releaseDate": null });
        let only = json!({ "proposalId": "a" });
        assert_eq!(
            filled(only.clone(), bare.clone()),
            (two.clone(), second.clone())
        );
        assert_eq!(filled(only.clone(), json!({})), (None, None));
        assert_eq!(filled(only, json!({ "releaseDate": null })), (None, second));
        let given = json!({ "proposalId": "a", "releaseDate": "2001-01-01" });
        assert_eq!(filled(given, bare), (two, Some("2001-01-01".into())));
    }

    #[test]
    fn a_refusal_leaves_the_others_and_whatever_else_stops_them() {
        let (stopped, (name, more)) = ended(busy());
        assert_eq!((stopped, name, more.len()), (true, "not-started", 0));
        let refused = json!({ "error": NEVER_PRINTED.told(&json!({ "a": 1 })) });
        let told = Answer::new(StatusCode::CONFLICT, refused.clone());
        let (stopped, (name, more)) = ended(Stop::Told(told));
        assert_eq!((stopped, name), (false, "refused"));
        assert_eq!(Value::Object(more), refused);
        for stop in [
            Stop::Told(crate::command::conflict("It changed.")),
            crate::Refused("It names nothing.".into()).into(),
            chase_sets_api_mounts::Failed("no answer".into()).into(),
        ] {
            let (stopped, (name, more)) = ended(stop);
            assert_eq!((stopped, name), (true, "failed"));
            assert_eq!(more["error"]["message"], FAILED);
        }
    }
}
