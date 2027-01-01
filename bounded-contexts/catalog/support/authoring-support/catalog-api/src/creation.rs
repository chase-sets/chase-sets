//! Makes sets of many proposals, one after the other: `createScopesFromProposals` of
//! `provider-scope-discovery/api/proposal-bulk-creation.ts`. What a provider says of each is read before, by
//! who calls this. A refusal does not stop the others. What stops early is told, and who sends the same
//! proposals again finishes it.

use crate::{
    Stop,
    acceptance::{
        Accept, Accepted, Asked, BUSY, Given, PROPOSALS, Proposal, Reason, Unshown, is_conflict,
        refusal,
    },
    command::Commands,
    repointing::{self, BY, Mapping, coordinate, own, unit},
    reviews::{Decision, Intent, MAPPING, Review, filled},
};
use chase_sets_api_mounts::{
    Answer, Caller, Commits, Failed,
    rows::{self, Bind, unread},
};
use chase_sets_catalog_provider_scope_refresh_runner::scope::{Domain, Kind, UNQUALIFIED};
use chase_sets_event_store::{Context, Pool, Trace};
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

const MOST: usize = 50;
/// No set is begun later than this after the request.
pub const LAST: Duration = Duration::from_secs(25);

const TCGDEX: &str = "tcgdex";

const NEVER_PRINTED: Reason = Reason(
    StatusCode::CONFLICT,
    "scope_record_proposal_never_printed",
    "This set belongs to the Pokemon TCG Pocket app and was never printed, so nobody can sell its cards.",
);
const STOPPED: Reason = Reason(
    StatusCode::CONFLICT,
    "scope_record_proposal_provider_stopped",
    "Requests to TCGdex are stopped, so this set's date and code could not be read. Nothing was changed.",
);
const UNAVAILABLE: Reason = Reason(
    StatusCode::CONFLICT,
    "scope_record_proposal_provider_unavailable",
    "TCGdex gave no usable answer for this set. Nothing was changed. Try again later.",
);
/// The code of a set that could not be made, and what a caller is told of it.
pub const FAILED: [&str; 2] = [
    "scope_record_proposal_creation_failed",
    "Something went wrong while creating this Scope Record. Send the proposal again to finish it.",
];

/// The same of a request that cannot be read.
pub const UNCLEAR: [&str; 2] = [
    "scope_record_proposal_create_invalid_request",
    "Send 1 to 50 different proposals, each with a proposalId and optional officialSetCode and releaseDate (YYYY-MM-DD).",
];

/// A set of TCGdex that is asked about before it is made.
#[derive(Clone, Debug, PartialEq)]
pub struct Question {
    pub proposal: String,
    pub language: String,
    pub set: String,
}

/// What TCGdex says of a set.
#[derive(Clone, Debug, PartialEq)]
pub enum Said {
    Facts {
        code: Option<String>,
        released: Option<String>,
    },
    NeverPrinted,
    Stopped,
    Unavailable,
}

/// A proposal, and what a caller adds to it.
#[derive(Debug, PartialEq)]
struct Item {
    proposal: String,
    given: Given,
}

/// `parseScopeCreationItems`: None for anything but one to fifty different proposals.
fn items(sent: &Value) -> Option<Vec<Item>> {
    let sent = sent.as_object()?;
    let all = sent.get("proposals").filter(|_| sent.len() == 1)?;
    let all = all
        .as_array()
        .filter(|all| (1..=MOST).contains(&all.len()))?;
    let mut items: Vec<Item> = Vec::new();
    for one in all {
        let mut create = one.as_object()?.clone();
        let proposal = create.remove("proposalId")?;
        let proposal = filled(proposal.as_str()?)?;
        // A caller who makes many does not say what each belongs to.
        if create.contains_key("parentScopeRecordId")
            || items.iter().any(|item| item.proposal == proposal)
        {
            return None;
        }
        let Some(Asked::Create(given)) = Asked::read(&json!({ "create": create })) else {
            return None;
        };
        items.push(Item {
            proposal: proposal.into(),
            given,
        });
    }
    Some(items)
}

/// `tcgdexSet`: the set of TCGdex that a proposal is named after, or the only one that it was seen as.
fn question(proposal: &Proposal) -> Option<Question> {
    let is_asked = proposal.text("reviewStatus") == "proposed"
        && proposal.domain == Domain::Pokemon
        && proposal.kind != Kind::Series;
    let mut seen: Vec<(&str, &str, &Value)> = Vec::new();
    for said in proposal.evidence().filter(|_| is_asked) {
        let Some(set) = said["externalId"].as_str() else {
            continue;
        };
        if said["providerKey"] != TCGDEX {
            continue;
        }
        let language = said["languageCode"].as_str();
        let language = language.filter(|code| !code.is_empty());
        let (language, label) = (language.unwrap_or(UNQUALIFIED), &said["label"]);
        match seen
            .iter_mut()
            .find(|one| (one.0, one.1) == (language, set))
        {
            Some(known) => known.2 = label,
            None => seen.push((language, set, label)),
        }
    }
    let is_alone = seen.len() == 1;
    let name = proposal.text("name");
    let mut own = seen.iter().filter(|one| is_alone || *one.2 == name);
    let (language, set, _) = own.next().filter(|_| own.next().is_none())?;
    Some(Question {
        proposal: proposal.id().into(),
        language: (*language).into(),
        set: (*set).into(),
    })
}

/// Who asks, and where it is kept.
pub struct By<'a> {
    pub db: &'a Pool,
    pub caller: &'a Caller,
    pub trace: Option<&'a Trace>,
    pub commits: &'a Commits,
}

/// What a caller wants made.
pub struct Creation {
    items: Vec<Item>,
    proposals: HashMap<String, Proposal>,
}

impl Creation {
    pub async fn read(db: &Pool, sent: &Value) -> Result<Self, Stop> {
        let items = items(sent).ok_or_else(|| {
            let [code, told] = UNCLEAR;
            Stop::Told(Answer::error(StatusCode::BAD_REQUEST, code, told))
        })?;
        let ids: Vec<&str> = items.iter().map(|item| item.proposal.as_str()).collect();
        let rows = rows::all(db, PROPOSALS, &[Bind::Texts(&ids)]).await?;
        let proposals = rows.into_iter().map(|row| {
            // Each row is one column, which holds the proposal.
            let told = row.into_values().next().ok_or_else(unread)?;
            let proposal = Proposal::read(told)?;
            Ok((proposal.id().to_owned(), proposal))
        });
        let proposals = proposals.collect::<Result<_, Failed>>()?;
        Ok(Self { items, proposals })
    }

    /// What TCGdex is asked before, in the order the sets were named in.
    pub fn questions(&self) -> Vec<Question> {
        let proposals = self.items.iter();
        let proposals = proposals.filter_map(|item| self.proposals.get(&item.proposal));
        proposals.filter_map(question).collect()
    }

    /// Makes one after the other until `last`. A set that TCGdex was to be asked about and was not is not
    /// begun.
    pub async fn carry_out(
        &self,
        by: &By<'_>,
        said: &HashMap<String, Said>,
        last: Instant,
    ) -> Result<Answer, Stop> {
        let commands = Commands {
            db: by.db,
            // Only a change of an item asks there.
            requests: by.db,
            context: Context {
                tenant_id: by.caller.tenant_id.clone(),
                performed_by_user_id: by.caller.user_id.clone(),
                for_account_id: by.caller.account_id.clone(),
                trace: by.trace.cloned(),
            },
            commits: by.commits,
        };
        let questions = self.questions();
        let questions = questions.iter().map(|one| (one.proposal.as_str(), one));
        let questions: HashMap<&str, &Question> = questions.collect();
        let unshown = Unshown::default();
        let (mut told, mut progress) = (Vec::new(), Progress::default());
        for Item {
            proposal: id,
            given,
        } in &self.items
        {
            let proposal = self.proposals.get(id);
            let (question, said) = (questions.get(id.as_str()), said.get(id));
            progress.is_over = progress.is_over || Instant::now() >= last;
            let outcome = if progress.is_over || (question.is_some() && said.is_none()) {
                not_started()
            } else if let Some((question, reason)) = question.zip(said.and_then(reason)) {
                refused(reason.error(json!({
                    "providerKey": TCGDEX,
                    "languageCode": question.language,
                    "setId": question.set,
                })))
            } else {
                let asked = Asked::Create(with(given, proposal, said));
                let accept = Accept {
                    commands: &commands,
                    id,
                    asked: &asked,
                    unshown: &unshown,
                };
                progress.after(id, made(&accept).await)?
            };
            let name = proposal.map(|proposal| proposal.text("name"));
            let mut one = json!({ "proposalId": id, "name": name });
            for (member, value) in outcome {
                one[member] = value;
            }
            told.push(one);
        }
        Ok(answered(told))
    }
}

/// How far a request is.
#[derive(Default)]
struct Progress {
    /// Whether anything may have been stored for it.
    has_begun: bool,
    /// Whether no other set is begun.
    is_over: bool,
}

impl Progress {
    /// What becomes of a set that was tried. An error ends the request.
    fn after(&mut self, proposal: &str, made: Result<Outcome, Stop>) -> Result<Outcome, Stop> {
        let stop = match made {
            // Others make sets all the time.
            Err(stop) if BUSY.is_why(&stop) => {
                if !self.has_begun {
                    return Err(stop);
                }
                self.is_over = true;
                return Ok(not_started());
            }
            Err(stop) => stop,
            Ok(made) => {
                self.has_begun = true;
                return Ok(made);
            }
        };
        self.has_begun = true;
        Ok(match refusal(stop) {
            Ok(error) => refused(error),
            Err(stop) => {
                // Something may have been stored that the next set would have to know of.
                self.is_over = true;
                tracing::warn!(
                    r#type = "catalog.scope-creation.failed",
                    proposal_id = %proposal,
                    reason = %why(&stop),
                    "A Scope Record could not be created from its proposal."
                );
                failed()
            }
        })
    }
}

/// `scopeCreationResponse`, with how many came to what.
fn answered(items: Vec<Value>) -> Answer {
    let outcomes = [
        "created",
        "already-created",
        "refused",
        "failed",
        "not-started",
    ];
    let counts = outcomes.map(|outcome| {
        let count = items.iter().filter(|item| item["outcome"] == outcome);
        (outcome.to_owned(), Value::from(count.count()))
    });
    Answer::ok(json!({ "items": items, "counts": Map::from_iter(counts) }))
}

type Outcome = Vec<(&'static str, Value)>;

fn not_started() -> Outcome {
    vec![("outcome", "not-started".into())]
}

fn refused(error: Value) -> Outcome {
    vec![("outcome", "refused".into()), ("error", error)]
}

fn failed() -> Outcome {
    let [code, message] = FAILED;
    let error = json!({ "code": code, "message": message });
    vec![("outcome", "failed".into()), ("error", error)]
}

fn reason(said: &Said) -> Option<&'static Reason> {
    match said {
        Said::Facts { .. } => None,
        Said::NeverPrinted => Some(&NEVER_PRINTED),
        Said::Stopped => Some(&STOPPED),
        Said::Unavailable => Some(&UNAVAILABLE),
    }
}

/// What a caller gives goes first, then what the proposal has, then what TCGdex says.
fn with(given: &Given, proposal: Option<&Proposal>, said: Option<&Said>) -> Given {
    let (code, released) = match said {
        Some(Said::Facts { code, released }) => (code.clone(), released.clone()),
        _ => (None, None),
    };
    let lacks = |name| proposal.is_none_or(|proposal| proposal.text(name).is_empty());
    let code = code.filter(|_| lacks("officialSetCode"));
    let released = released.filter(|_| lacks("releaseDate"));
    Given {
        parent: None,
        released: given.released.clone().or(released),
        code: given.code.clone().or(code),
    }
}

fn why(stop: &Stop) -> String {
    match stop {
        Stop::Told(answer) => answer.body["error"]["code"].to_string(),
        Stop::Failed(failed) => failed.0.clone(),
    }
}

/// `createOneAgainOnConflict`
async fn made(accept: &Accept<'_>) -> Result<Outcome, Stop> {
    match once(accept).await {
        Err(stop) if is_conflict(&stop) => match once(accept).await {
            // The first try may have stored something, so it is not as if nothing was done.
            Err(stop) if BUSY.is_why(&stop) => {
                Err(Failed("others made sets before this one was finished".into()).into())
            }
            made => made,
        },
        made => made,
    }
}

/// `createOne`
async fn once(accept: &Accept<'_>) -> Result<Outcome, Stop> {
    let accepted = accept.carry_out().await?;
    let is_new = ["created", "published"]
        .iter()
        .any(|did| accepted.record[*did] == true);
    let outcome = if is_new { "created" } else { "already-created" };
    let settled = settle(accept.commands, &accepted).await?;
    Ok(vec![
        ("outcome", outcome.into()),
        ("scopeRecordId", accepted.scope.into()),
        ("mappingsAccepted", settled.accepted.into()),
        ("mappingsNeedingReview", settled.review.into()),
        ("otherNames", settled.others.into()),
    ])
}

/// What became of what providers call a set that was made.
#[derive(Default)]
struct Settled {
    accepted: usize,
    /// Those that an operator has to decide about, each with why.
    review: Vec<Value>,
    /// What other sets are called that have the code of this one, and so no proposal of their own.
    others: Vec<String>,
}

/// `listOtherScopesMappedToProviderSet`
const ELSEWHERE: &str = "SELECT DISTINCT scope_record_id
     FROM catalog_provider_scope_mappings
     WHERE provider_key = $1
       AND unit_key = $2
       AND COALESCE(set_id, set_name, series_id) = $3
       AND language_coordinates->>'languageCode' IS NOT DISTINCT FROM $4
       AND review_status IN ('proposed', 'accepted', 'auto-accepted')
       AND scope_record_id <> ALL($5)
     ORDER BY scope_record_id ASC";

/// `settleMappings`: accepts each mapping that the proposal was seen by. One that could be of another set
/// waits for an operator.
async fn settle(commands: &Commands<'_>, accepted: &Accepted) -> Result<Settled, Stop> {
    let Accepted {
        proposal, scope, ..
    } = accepted;
    let actor = format!("user:{}", commands.context.performed_by_user_id);
    let because = format!(
        "Scope Record {scope} was created from the proposal that observed this provider set."
    );
    let mut settled = Settled::default();
    let all = ["repointed", "retained", "conflicts"].iter();
    let all = all.flat_map(|of| accepted.mappings[*of].as_array().into_iter().flatten());
    for known in all.filter_map(unit) {
        let (provider, name) = repointing::named(&known)?;
        let at = (provider.as_str(), name.as_str());
        let old = Mapping::on(commands, proposal.text("scopeRecordId"), at).await?;
        let (own, others) = own(&old.proposed, proposal.text("name"));
        for other in others {
            if other != proposal.text("name") && !settled.others.iter().any(|one| one == other) {
                settled.others.push(other.into());
            }
        }
        let new = Mapping::on(commands, scope, at).await?;
        let Some(there) = &new.now else { continue };
        if there.is_accepted() {
            settled.accepted += 1;
            continue;
        }
        if there.status != "proposed" {
            continue;
        }
        let language = &there.proposal["coordinates"]["language"]["languageCode"];
        let besides = [scope.as_str(), proposal.text("scopeRecordId")];
        let binds = [
            Bind::Text(&known.0),
            Bind::Text(&known.1),
            Bind::Maybe(coordinate(&there.proposal)),
            Bind::Maybe(language.as_str()),
            Bind::Texts(&besides),
        ];
        let elsewhere = rows::all(commands.db, ELSEWHERE, &binds).await?;
        let elsewhere = elsewhere
            .into_iter()
            .map(|mut row| row.remove("scope_record_id"));
        let elsewhere = elsewhere
            .collect::<Option<Vec<Value>>>()
            .ok_or_else(unread)?;
        if let Some(reason) = doubt(there, proposal.id(), own, !elsewhere.is_empty()) {
            settled.review.push(json!({
                "mappingId": new.id,
                "providerKey": known.0,
                "unitKey": known.1,
                "reason": reason,
                "otherScopeRecordIds": elsewhere,
            }));
            continue;
        }
        let decision = Decision {
            intent: Intent::Accept,
            reason: &because,
        };
        if let Some(event) = decision.on(&MAPPING, Some(there), &actor)? {
            new.append(commands, event).await?;
        }
        settled.accepted += 1;
    }
    Ok(settled)
}

/// `reviewReason`: why an operator has to look at a mapping first.
fn doubt(
    there: &Review,
    proposal: &str,
    own: Option<&Value>,
    is_elsewhere: bool,
) -> Option<&'static str> {
    let evidence = &there.proposal["evidence"];
    if evidence[BY] != proposal {
        return Some("mapped-by-someone-else");
    }
    if evidence["matchedBy"] == "release-date-proximity" {
        return Some("matched-by-release-date");
    }
    let Some(own) = own else {
        return Some("provider-names-differ");
    };
    if coordinate(&there.proposal) != coordinate(own) {
        return Some("provider-set-differs");
    }
    is_elsewhere.then_some("provider-set-used-elsewhere")
}

#[cfg(test)]
pub mod tests;
