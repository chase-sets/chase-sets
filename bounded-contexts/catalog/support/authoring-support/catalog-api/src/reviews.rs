//! What an operator decides about the other names of items and sets, and about what providers call
//! a set. `alias-equivalence/api/route.ts`, `provider-scope-mapping/api/route.ts` and the `domain.ts`
//! of both.

use crate::{
    NAME, Refused, Stop, aliases,
    command::{Commands, Event, Record, Seen},
    lines::sha256,
    must, sent,
};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce};
use chase_sets_event_store::{Type, column};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub const ALIASES: &str = "/api/catalog/alias-review/commands";
pub const MAPPINGS: &str = "/api/catalog/provider-scope-mappings/commands";
pub const PROPOSE: &str = "/api/catalog/provider-scope-mappings/propose";

const ACCEPTED: [&str; 2] = ["accepted", "auto-accepted"];
pub const NO_COORDINATE: &str = "Provider Scope Mapping requires at least one provider coordinate.";
pub const CONFIDENCES: [&str; 5] = ["exact", "high", "candidate", "generated", "manual"];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Intent {
    Accept,
    Reject,
    Revoke,
}

impl Intent {
    fn read(text: &str) -> Option<Self> {
        Some(match text {
            "accept" => Self::Accept,
            "reject" => Self::Reject,
            "revoke" => Self::Revoke,
            _ => return None,
        })
    }
}

/// What is decided about, and what its events and refusals say.
pub struct Kind {
    pub stream: &'static str,
    accepted: &'static str,
    rejected: &'static str,
    revoked: &'static str,
    pub policy: &'static str,
    many: &'static str,
    one: &'static str,
    unproposed: &'static str,
    /// The status of one nobody decided about yet.
    waiting: &'static str,
    unacceptable: &'static str,
    /// Whether one that was accepted or revoked can still be rejected.
    always_rejects: bool,
}

const ALIAS: Kind = Kind {
    stream: "catalog.alias-",
    accepted: "catalog.alias.accepted",
    rejected: "catalog.alias.rejected",
    revoked: "catalog.alias.revoked",
    policy: aliases::POLICY,
    many: "aliases",
    one: "alias",
    unproposed: "Catalog Alias must be proposed first.",
    waiting: "pending",
    unacceptable: "Cannot accept an alias in",
    always_rejects: true,
};

pub const MAPPING: Kind = Kind {
    stream: "catalog.provider-scope-mapping-",
    accepted: "catalog.provider-scope-mapping.accepted",
    rejected: "catalog.provider-scope-mapping.rejected",
    revoked: "catalog.provider-scope-mapping.revoked",
    policy: "provider-scope-mapping-v1",
    many: "Provider Scope Mappings",
    one: "mapping",
    unproposed: "Provider Scope Mapping must be proposed first.",
    waiting: "proposed",
    unacceptable: "Cannot accept a Provider Scope Mapping in",
    always_rejects: false,
};

const ALIAS_PROPOSED: &str = "catalog.alias.proposed";
pub const MAPPING_PROPOSED: &str = "catalog.provider-scope-mapping.proposed";

/// How far the review of one of them is, and what was proposed last.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Review {
    pub status: String,
    pub proposal: Value,
}

impl Review {
    pub fn is_accepted(&self) -> bool {
        ACCEPTED.contains(&self.status.as_str())
    }
}

impl Record for Review {
    fn after(now: Option<Self>, kind: &str, payload: &Value) -> Option<Self> {
        let status = payload["reviewStatus"].as_str()?.to_owned();
        let proposal = if [ALIAS_PROPOSED, MAPPING_PROPOSED].contains(&kind) {
            payload.clone()
        } else {
            let decided = [&ALIAS, &MAPPING]
                .iter()
                .any(|of| [of.accepted, of.rejected, of.revoked].contains(&kind));
            now.filter(|_| decided)?.proposal
        };
        Some(Self { status, proposal })
    }
}

/// What is decided, and why. The reason of an acceptance may be empty.
pub struct Decision<'a> {
    pub intent: Intent,
    pub reason: &'a str,
}

impl Decision<'_> {
    /// None for what was decided already.
    pub fn on(
        &self,
        of: &Kind,
        now: Option<&Review>,
        actor: &str,
    ) -> Result<Option<Event>, Refused> {
        let now = now.ok_or_else(|| Refused(of.unproposed.into()))?;
        let (many, one, status) = (of.many, of.one, &now.status);
        match self.intent {
            Intent::Accept if now.is_accepted() => return Ok(None),
            Intent::Accept => {
                must(
                    [of.waiting, "rejected", "revoked"].contains(&status.as_str()),
                    &format!("{} '{status}' state.", of.unacceptable),
                )?;
            }
            Intent::Reject if status == "rejected" => return Ok(None),
            Intent::Reject => {
                must(
                    of.always_rejects || status == of.waiting,
                    &format!("Only proposed {many} can be rejected; {one} is '{status}'."),
                )?;
            }
            Intent::Revoke if status == "revoked" => return Ok(None),
            Intent::Revoke => {
                must(
                    now.is_accepted(),
                    &format!(
                        "Only accepted or auto-accepted {many} can be revoked; {one} is '{status}'."
                    ),
                )?;
            }
        }
        Ok(Some(self.event(of, actor)))
    }

    /// The same of what still waits. One that was decided about meanwhile is left as it is.
    fn on_waiting(
        &self,
        of: &Kind,
        now: Option<&Review>,
        actor: &str,
    ) -> Result<Option<Event>, Refused> {
        match now {
            Some(now) if now.status != of.waiting => Ok(None),
            _ => self.on(of, now, actor),
        }
    }

    fn event(&self, of: &Kind, actor: &str) -> Event {
        let (event, decided) = match self.intent {
            Intent::Accept => (of.accepted, "accepted"),
            Intent::Reject => (of.rejected, "rejected"),
            Intent::Revoke => (of.revoked, "revoked"),
        };
        let payload = json!({
            "reviewStatus": decided,
            "actor": js::trim(actor),
            "reason": filled(self.reason),
            "policyVersion": of.policy,
        });
        (event, payload)
    }
}

/// How far a review is after a command.
struct Told {
    status: String,
    version: i64,
}

impl Told {
    fn as_answer(&self, name: &str, id: &str) -> Value {
        json!({ name: id, "reviewStatus": self.status, "version": self.version })
    }
}

/// Writes what was decided on one of them as it was seen. Nothing to change writes nothing and tells what
/// there is.
async fn store(
    commands: &Commands<'_>,
    stream: &str,
    seen: Seen<Review>,
    events: Vec<Event>,
) -> Result<Told, Stop> {
    let Some((_, last)) = events.last() else {
        let now = seen.now.ok_or_else(unread)?;
        return Ok(Told {
            status: now.status,
            version: seen.version,
        });
    };
    let status = last["reviewStatus"].as_str().ok_or_else(unread)?;
    let status = status.to_owned();
    let stored = commands.append(stream, seen.version, events).await?;
    commands.commits.record(NAME, &stored);
    let version = stored.last().ok_or_else(unread)?.version;
    Ok(Told { status, version })
}

fn unread() -> Failed {
    Failed("a review has no status".into())
}

async fn review(
    commands: &Commands<'_>,
    of: &Kind,
    id: &str,
    decision: &Decision<'_>,
    only_waiting: bool,
) -> Result<Told, Stop> {
    let actor = &commands.context.performed_by_user_id;
    let stream = format!("{}{id}", of.stream);
    let seen: Seen<Review> = commands.look(&stream).await?;
    let now = seen.now.as_ref();
    let event = match only_waiting {
        true => decision.on_waiting(of, now, actor)?,
        false => decision.on(of, now, actor)?,
    };
    store(commands, &stream, seen, event.into_iter().collect()).await
}

/// Each of the three. None for a path that is none of them.
pub async fn command(
    commands: &Commands<'_>,
    path: &str,
    body: Body,
) -> Result<Option<Answer>, Stop> {
    if ![ALIASES, MAPPINGS, PROPOSE].contains(&path) {
        return Ok(None);
    }
    let sent = sent::any(body).await?.unwrap_or_default();
    let answer = match path {
        ALIASES => review_aliases(commands, &sent).await?,
        MAPPINGS => review_mappings(commands, &sent).await?,
        _ => propose(commands, &sent).await?,
    };
    Ok(Some(answer))
}

/// `String(value ?? "").trim()`
pub fn said(sent: &Value, name: &str) -> Result<String, Refused> {
    let text = coerce::text(sent.get(name));
    let text = text.ok_or_else(|| Refused(format!("{name} must be text.")))?;
    Ok(js::trim(&text).to_owned())
}

/// A text without the blanks around it. None where nothing is left.
pub fn filled(text: &str) -> Option<&str> {
    Some(js::trim(text)).filter(|text| !text.is_empty())
}

fn refused(code: &str, told: &str) -> Stop {
    Stop::Told(Answer::error(StatusCode::BAD_REQUEST, code, told))
}

/// Each once, in the order they were first named in.
fn once<'a>(ids: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    let mut seen = HashSet::new();
    ids.filter(|id| seen.insert(*id)).collect()
}

fn no_alias() -> Stop {
    refused(
        "alias_review_no_candidates",
        "Select at least one alias candidate to review.",
    )
}

/// What is asked about the names, before any of them is looked at.
struct AskedAliases {
    intent: Intent,
    named: String,
    hashes: String,
    only_eligible: bool,
    reason: String,
}

impl AskedAliases {
    fn read(sent: &Value) -> Result<Self, Stop> {
        let named = said(sent, "intent")?;
        let intent = Intent::read(&named).ok_or_else(|| {
            refused(
                "alias_review_invalid_intent",
                "Alias review action must be accept, reject, or revoke.",
            )
        })?;
        let hashes = sent["aliasHashes"].as_str().unwrap_or_default().to_owned();
        if each(&hashes).is_empty() {
            return Err(no_alias());
        }
        let only_eligible = sent["eligibleOnly"] == true;
        if only_eligible && intent != Intent::Accept {
            return Err(refused(
                "alias_review_eligible_only_accept",
                "Only an accept can be limited to the auto-accept eligible candidates.",
            ));
        }
        let reason = said(sent, "reason")?;
        if intent != Intent::Accept && reason.is_empty() {
            return Err(refused(
                "alias_review_reason_required",
                "Rejecting or revoking an alias requires a reason.",
            ));
        }
        Ok(Self {
            intent,
            named,
            hashes,
            only_eligible,
            reason,
        })
    }
}

/// `parseAliasHashes`
fn each(hashes: &str) -> Vec<&str> {
    once(hashes.split(',').filter_map(filled))
}

async fn review_aliases(commands: &Commands<'_>, sent: &Value) -> Result<Answer, Stop> {
    let asked = AskedAliases::read(sent)?;
    let hashes = each(&asked.hashes);
    let found = aliases::chosen(commands.db, &hashes).await?;
    let found: HashMap<&str, _> = found.iter().map(|one| (one.hash(), one)).collect();
    // None is decided about unless there is something to decide about each of them.
    let known = hashes.iter().map(|hash| {
        let one = found.get(hash).filter(|one| one.is_known());
        one.copied().ok_or_else(no_alias)
    });
    let known = known.collect::<Result<Vec<_>, _>>()?;
    let decision = Decision {
        intent: asked.intent,
        reason: &asked.reason,
    };
    let (mut applied, mut skipped) = (Vec::new(), Vec::new());
    for one in known {
        let hash = one.hash();
        if asked.only_eligible && !one.is_eligible()? {
            skipped.push(json!({ "aliasHash": hash, "reason": "not-eligible" }));
            continue;
        }
        let told = review(commands, &ALIAS, hash, &decision, false).await?;
        applied.push(told.as_answer("aliasHash", hash));
    }
    Ok(Answer::ok(json!({
        "intent": asked.named,
        "count": applied.len(),
        "applied": applied,
        "skipped": skipped,
    })))
}

async fn review_mappings(commands: &Commands<'_>, sent: &Value) -> Result<Answer, Stop> {
    // An intent or a reason that is no text is told as an intent there is none of.
    let unknown = || {
        refused(
            "provider_scope_mapping_invalid_intent",
            "Unknown review intent.",
        )
    };
    let named = said(sent, "intent").map_err(|_| unknown())?;
    let intent = Intent::read(&named).ok_or_else(unknown)?;
    let ids = sent["mappingIds"].as_array().into_iter().flatten();
    let ids = ids.filter_map(Value::as_str);
    let ids = once(ids.filter(|id| filled(id).is_some()));
    if ids.is_empty() {
        return Err(refused(
            "provider_scope_mapping_no_candidates",
            "No mapping ids were provided.",
        ));
    }
    let reason = said(sent, "reason").map_err(|_| unknown())?;
    if intent != Intent::Accept && reason.is_empty() {
        return Err(no_reason());
    }
    let only_waiting = match sent.get("waitingOnly") {
        None => false,
        Some(Value::Bool(is_said)) => *is_said,
        Some(_) => return Err(Refused("waitingOnly must be true or false.".into()).into()),
    };
    let only_waiting = only_waiting && intent == Intent::Accept;
    let decision = Decision {
        intent,
        reason: &reason,
    };
    let mut applied = Vec::new();
    for id in ids {
        let told = review(commands, &MAPPING, id, &decision, only_waiting).await?;
        applied.push(told.as_answer("mappingId", id));
    }
    Ok(Answer::ok(json!({
        "intent": named,
        "count": applied.len(),
        "applied": applied,
    })))
}

fn no_reason() -> Stop {
    refused(
        "provider_scope_mapping_reason_required",
        "A reason is required.",
    )
}

/// `computeProviderScopeMappingId` of what is normalized already.
pub fn mapping_id(scope: &str, provider: &str, unit: &str) -> String {
    let id = json!({ "scopeRecordId": scope, "providerKey": provider, "unitKey": unit });
    sha256(&js::stringify(&id))
}

/// `buildProviderScopeMappingCandidate`: the id of a mapping, and what is proposed.
fn proposal(sent: &Value) -> Result<(String, Value), Stop> {
    let scope = said(sent, "scopeRecordId")?;
    let provider = said(sent, "providerKey")?;
    let unit = said(sent, "unitKey")?;
    if [&scope, &provider, &unit]
        .iter()
        .any(|text| text.is_empty())
    {
        return Err(refused(
            "provider_scope_mapping_missing_fields",
            "A scope record, provider key, and unit key are required.",
        ));
    }
    let has_none = sent["disposition"] == "no-equivalent";
    if has_none && said(sent, "dispositionReason")?.is_empty() {
        return Err(no_reason());
    }
    must(
        sent["autoAccept"].is_null() || sent["autoAccept"].is_boolean(),
        "autoAccept must be true or false.",
    )?;
    let (provider, unit) = (provider.to_lowercase(), unit.to_lowercase());
    let id = mapping_id(&scope, &provider, &unit);

    let text = |value: &Value| value.as_str().and_then(filled).map(str::to_owned);
    let names = ["productLineId", "seriesId", "setId", "setName"];
    let named = names.map(|name| text(&sent["coordinates"][name]));
    let is_named = named.iter().any(Option::is_some);
    let why = text(&sent["dispositionReason"]);
    if has_none {
        must(
            why.is_some(),
            "A no-equivalent Provider Scope Mapping requires a reason.",
        )?;
        must(
            !is_named,
            "A no-equivalent Provider Scope Mapping cannot have provider coordinates.",
        )?;
    } else {
        must(is_named, NO_COORDINATE)?;
        must(
            why.is_none(),
            "A Provider Scope Mapping disposition reason requires a disposition.",
        )?;
    }
    let confidence = sent["confidence"].as_str();
    let confidence = confidence.filter(|one| CONFIDENCES.contains(one));
    let [line, series, set, name] = named;
    let proposal = json!({
        "mappingId": id,
        "scopeRecordId": scope,
        "providerKey": provider,
        "unitKey": unit,
        "coordinates": {
            "productLineId": line,
            "seriesId": series,
            "setId": set,
            "setName": name,
            "language": {
                "languageCode": null,
                "providerLanguageCode": null,
                "providerLanguageId": null,
                "providerLocale": null,
                "providerLanguageName": null,
            },
        },
        "confidence": confidence.unwrap_or("manual"),
        "reviewStatus": "proposed",
        "provenance": {
            "source": "operator-manual-mapping",
            "sourceId": null,
            "sourceProfileKey": null,
            "sourceProfileVersion": null,
            "mappingFingerprint": null,
        },
        "evidence": {},
        "disposition": has_none.then_some("no-equivalent"),
        "dispositionReason": why,
    });
    Ok((id, proposal))
}

/// What of a mapping's proposal only names the observation it was made from.
const OF_THE_OBSERVATION: [(&str, &str); 3] = [
    ("provenance", "sourceId"),
    ("provenance", "mappingFingerprint"),
    ("evidence", "observationHash"),
];

/// What a field of a proposal says, whichever observation it was made from.
fn words(field: &str, proposal: &Value) -> String {
    let mut value = proposal[field].clone();
    for (_, name) in OF_THE_OBSERVATION.iter().filter(|(of, _)| *of == field) {
        if let Some(members) = value.as_object_mut() {
            members.remove(*name);
        }
    }
    js::identity(&value)
}

/// Whether a proposal says anything else than the one that waits: `isIdenticalProposal`.
fn says_more(now: Option<&Review>, proposal: &Value) -> bool {
    let Some(now) = now else { return true };
    let compared = [
        "mappingId",
        "confidence",
        "disposition",
        "dispositionReason",
        "coordinates",
        "provenance",
        "evidence",
        "reviewStatus",
    ];
    let mut compared = compared.iter();
    compared.any(|name| words(name, &now.proposal) != words(name, proposal))
}

/// The product line and the language are the provider unit's, so an operator's mapping keeps those it had.
/// An operator's own proposal names no language.
fn complete(proposal: &mut Value, held: &Value) {
    if !held.is_object() || !proposal["disposition"].is_null() {
        return;
    }
    let given = &mut proposal["coordinates"];
    if given["productLineId"].is_null() {
        given["productLineId"] = held["productLineId"].clone();
    }
    given["language"] = held["language"].clone();
}

/// Whether a mapping that was decided about names the operator's set already: `saysTheSame`. A series that
/// was not sent is not compared.
fn says_the_same(held: &Value, proposal: &Value) -> bool {
    let is_same = |name: &str| held[name] == proposal[name];
    if !is_same("disposition") || !is_same("dispositionReason") {
        return false;
    }
    let (had, given) = (&held["coordinates"], &proposal["coordinates"]);
    let mut all = ["productLineId", "setId", "setName", "language"].into_iter();
    !proposal["disposition"].is_null()
        || all.all(|name| had[name] == given[name])
            && (given["seriesId"].is_null() || given["seriesId"] == had["seriesId"])
}

/// A set can be held by its id and its name. Where only the one it has already is sent, the other is asked
/// for, as that may be what is wrong: `refuseHalfASet`.
fn must_name_both(held: &Value, proposal: &Value) -> Result<(), Refused> {
    if !proposal["disposition"].is_null() {
        return Ok(());
    }
    let (held, given) = (&held["coordinates"], &proposal["coordinates"]);
    for (sent, sent_as, missing, missing_as) in [
        ("setName", "name", "setId", "id"),
        ("setId", "id", "setName", "name"),
    ] {
        let is_half = given[missing].is_null() && given[sent].is_string();
        if let Some(other) = held[missing].as_str()
            && is_half
            && given[sent] == held[sent]
        {
            return Err(Refused(format!(
                "The mapping has this set {sent_as} with the set {missing_as} '{other}'. Enter the set {missing_as} too."
            )));
        }
    }
    Ok(())
}

/// What an operator's own mapping changes: `correctProviderScopeMapping`. It may replace one that was
/// decided about, if it is accepted at once wherever that one is in use.
fn corrected(
    now: Option<&Review>,
    mut proposal: Value,
    accept: Option<&Decision<'_>>,
    actor: &str,
) -> Result<Vec<Event>, Refused> {
    let scope = proposal["scopeRecordId"].as_str().unwrap_or_default();
    must(
        !scope.starts_with("proposed-scope-"),
        "This Scope Record is only proposed. Accept its proposal first, then map the Scope Record.",
    )?;
    if let Some(now) = now {
        complete(&mut proposal, &now.proposal["coordinates"]);
    }
    let accepted = accept.map(|decision| decision.event(&MAPPING, actor));
    let is_new = if let Some(decided) = now.filter(|now| now.status != MAPPING.waiting) {
        let is_used = decided.is_accepted();
        if says_the_same(&decided.proposal, &proposal) && (is_used || accepted.is_some()) {
            return Ok(accepted.filter(|_| !is_used).into_iter().collect());
        }
        must_name_both(&decided.proposal, &proposal)?;
        must(
            !is_used || accepted.is_some(),
            "This provider unit has a mapping that is already accepted. Accept the new one at once to replace it.",
        )?;
        true
    } else {
        says_more(now, &proposal)
    };
    let mut events = Vec::new();
    if is_new {
        proposal["actor"] = js::trim(actor).into();
        proposal["policyVersion"] = MAPPING.policy.into();
        events.push((MAPPING_PROPOSED, proposal));
    }
    events.extend(accepted);
    Ok(events)
}

/// How many items that came from a set hold an id of a provider: `countScopeItemsWithProviderReference`.
const WITH_AN_ID: &str = "SELECT COUNT(DISTINCT reference.catalog_item_id)::int AS items FROM catalog_merge_candidates candidate JOIN catalog_external_catalog_item_references reference ON reference.catalog_item_id = candidate.applied_catalog_item_id AND reference.provider_key = $2 WHERE candidate.scope_record_id = $1 AND candidate.status = 'promoted'";

async fn with_an_id(commands: &Commands<'_>, scope: &str, provider: &str) -> Result<i32, Stop> {
    let mut db = commands.db.session().await?;
    let binds = [(&scope as _, Type::TEXT), (&provider as _, Type::TEXT)];
    let found = db.query(WITH_AN_ID, &binds).await?;
    Ok(match found.first() {
        Some(row) => column(row, 0)?,
        None => 0,
    })
}

async fn propose(commands: &Commands<'_>, sent: &Value) -> Result<Answer, Stop> {
    let (id, proposal) = proposal(sent)?;
    let [scope, provider] = ["scopeRecordId", "providerKey"]
        .map(|name| proposal[name].as_str().unwrap_or_default().to_owned());
    let decision = Decision {
        intent: Intent::Accept,
        reason: sent["reason"].as_str().unwrap_or_default(),
    };
    let accept = (sent["autoAccept"] == true).then_some(&decision);
    let actor = &commands.context.performed_by_user_id;
    let stream = format!("{}{id}", MAPPING.stream);
    let seen: Seen<Review> = commands.look(&stream).await?;
    let events = corrected(seen.now.as_ref(), proposal, accept, actor)?;
    let is_changed = !events.is_empty();
    let mut kinds = events.iter().map(|(kind, _)| *kind);
    let is_replaced = seen.version > 0 && kinds.any(|kind| kind == MAPPING_PROPOSED);
    let mut told = store(commands, &stream, seen, events)
        .await?
        .as_answer("mappingId", &id);
    told["changed"] = is_changed.into();
    told["replaced"] = is_replaced.into();
    told["itemsWithProductId"] = match is_replaced {
        true => with_an_id(commands, &scope, &provider).await?.into(),
        false => 0.into(),
    };
    Ok(Answer::new(StatusCode::CREATED, told))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(status: &str) -> Option<Review> {
        Some(Review {
            status: status.into(),
            proposal: json!({}),
        })
    }

    /// The kind of the event a decision becomes, or nothing, or why it is refused.
    fn decided(of: &Kind, intent: Intent, status: &str) -> String {
        let decision = Decision {
            intent,
            reason: " why ",
        };
        match decision.on(of, at(status).as_ref(), " usr_1 ") {
            Ok(Some((kind, payload))) => {
                assert_eq!(
                    (&payload["actor"], &payload["reason"]),
                    (&json!("usr_1"), &json!("why"))
                );
                assert!(kind.ends_with(payload["reviewStatus"].as_str().unwrap()));
                kind.into()
            }
            Ok(None) => String::new(),
            Err(Refused(told)) => told,
        }
    }

    #[test]
    fn a_name_can_be_decided_about_again() {
        use Intent::{Accept, Reject, Revoke};
        for (intent, status, told) in [
            (Accept, "pending", ALIAS.accepted),
            (Accept, "rejected", ALIAS.accepted),
            (Accept, "revoked", ALIAS.accepted),
            (Accept, "accepted", ""),
            (Accept, "auto-accepted", ""),
            (
                Accept,
                "proposed",
                "Cannot accept an alias in 'proposed' state.",
            ),
            (Reject, "pending", ALIAS.rejected),
            (Reject, "accepted", ALIAS.rejected),
            (Reject, "revoked", ALIAS.rejected),
            (Reject, "rejected", ""),
            (Revoke, "accepted", ALIAS.revoked),
            (Revoke, "auto-accepted", ALIAS.revoked),
            (Revoke, "revoked", ""),
            (
                Revoke,
                "pending",
                "Only accepted or auto-accepted aliases can be revoked; alias is 'pending'.",
            ),
        ] {
            assert_eq!(decided(&ALIAS, intent, status), told, "{intent:?} {status}");
        }
    }

    #[test]
    fn a_mapping_is_rejected_only_while_it_waits() {
        use Intent::{Accept, Reject, Revoke};
        for (intent, status, told) in [
            (Accept, "rejected", MAPPING.accepted),
            (Accept, "proposed", MAPPING.accepted),
            (
                Accept,
                "pending",
                "Cannot accept a Provider Scope Mapping in 'pending' state.",
            ),
            (Reject, "proposed", MAPPING.rejected),
            (Reject, "rejected", ""),
            (
                Reject,
                "accepted",
                "Only proposed Provider Scope Mappings can be rejected; mapping is 'accepted'.",
            ),
            (
                Revoke,
                "proposed",
                "Only accepted or auto-accepted Provider Scope Mappings can be revoked; mapping is 'proposed'.",
            ),
            (Revoke, "auto-accepted", MAPPING.revoked),
        ] {
            assert_eq!(
                decided(&MAPPING, intent, status),
                told,
                "{intent:?} {status}"
            );
        }
        let decision = Decision {
            intent: Accept,
            reason: "",
        };
        assert_eq!(
            decision.on(&MAPPING, None, "a"),
            Err(Refused(MAPPING.unproposed.into()))
        );
    }

    #[test]
    fn what_was_decided_about_meanwhile_can_be_left_as_it_is() {
        let decision = Decision {
            intent: Intent::Accept,
            reason: "",
        };
        let kind = |now: Option<Review>| {
            let event = decision.on_waiting(&MAPPING, now.as_ref(), "a");
            event.map(|event| event.map(|(kind, _)| kind))
        };
        assert_eq!(kind(at("proposed")), Ok(Some(MAPPING.accepted)));
        for status in ["rejected", "revoked", "accepted", "auto-accepted"] {
            assert_eq!(kind(at(status)), Ok(None), "{status}");
        }
        assert_eq!(kind(None), Err(Refused(MAPPING.unproposed.into())));
    }

    #[test]
    fn a_review_follows_its_events() {
        let status = |status: &str| json!({ "reviewStatus": status, "confidence": status });
        let one = Review::after(None, MAPPING_PROPOSED, &status("proposed")).unwrap();
        let one = Review::after(Some(one), MAPPING.accepted, &status("accepted")).unwrap();
        assert_eq!(
            (one.status.as_str(), &one.proposal["confidence"]),
            ("accepted", &json!("proposed"))
        );
        let again = Review::after(Some(one.clone()), ALIAS_PROPOSED, &status("pending")).unwrap();
        assert_eq!(again.status, "pending");
        for (now, kind, payload) in [
            (None, MAPPING.accepted, status("accepted")),
            (Some(one.clone()), "catalog.alias.renamed", status("a")),
            (Some(one), MAPPING.accepted, json!({})),
        ] {
            assert_eq!(Review::after(now, kind, &payload), None, "{kind}");
        }
    }

    fn given(more: Value) -> Value {
        let mut sent = json!({
            "scopeRecordId": " csr_1 ", "providerKey": " TCGdex ", "unitKey": "CARDS",
            "coordinates": { "setId": " base1 ", "setName": " ", "seriesId": 7 },
        });
        for (name, value) in more.as_object().unwrap() {
            sent[name] = value.clone();
        }
        sent
    }

    fn told(sent: Value) -> String {
        match proposal(&given(sent)) {
            Err(Stop::Told(answer)) => answer.body["error"]["message"].as_str().unwrap().into(),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_proposal_is_known_by_what_it_is_for() {
        let (id, one) = proposal(&given(json!({ "confidence": "sure" }))).unwrap();
        // sha256 of {"scopeRecordId":"csr_1","providerKey":"tcgdex","unitKey":"cards"}, by Node.
        assert_eq!(
            id,
            "43d502c5a1b5c8d8c03a31aa93b7cb54930e08bc27d542617ee7e247c9b82be4"
        );
        assert_eq!(
            (&one["mappingId"], &one["confidence"]),
            (&json!(id), &json!("manual"))
        );
        let coordinates = &one["coordinates"];
        assert_eq!(
            (
                &coordinates["setId"],
                &coordinates["setName"],
                &coordinates["seriesId"]
            ),
            (&json!("base1"), &Value::Null, &Value::Null)
        );
    }

    #[test]
    fn a_proposal_has_coordinates_or_a_reason_why_not() {
        let none = "no-equivalent";
        for (sent, reason) in [
            (
                json!({ "unitKey": " " }),
                "A scope record, provider key, and unit key are required.",
            ),
            (json!({ "disposition": none }), "A reason is required."),
            (
                json!({ "disposition": none, "dispositionReason": 7 }),
                "A no-equivalent Provider Scope Mapping requires a reason.",
            ),
            (
                json!({ "disposition": none, "dispositionReason": "a" }),
                "A no-equivalent Provider Scope Mapping cannot have provider coordinates.",
            ),
            (
                json!({ "coordinates": ["setId"], "dispositionReason": "a" }),
                "Provider Scope Mapping requires at least one provider coordinate.",
            ),
            (
                json!({ "disposition": "other", "dispositionReason": "a" }),
                "A Provider Scope Mapping disposition reason requires a disposition.",
            ),
            (
                json!({ "providerKey": { "toString": 1 } }),
                "providerKey must be text.",
            ),
            (
                json!({ "autoAccept": 0, "coordinates": {} }),
                "autoAccept must be true or false.",
            ),
            (
                json!({ "autoAccept": null, "coordinates": {} }),
                "Provider Scope Mapping requires at least one provider coordinate.",
            ),
        ] {
            assert_eq!(told(sent), reason);
        }
    }

    #[test]
    fn a_proposal_that_says_the_same_changes_nothing() {
        let (_, same) = proposal(&given(json!({}))).unwrap();
        let mut now = Review::after(None, MAPPING_PROPOSED, &same).unwrap();
        assert!(says_more(None, &same));
        assert!(!says_more(Some(&now), &same));
        let (_, surer) = proposal(&given(json!({ "confidence": "exact" }))).unwrap();
        assert!(says_more(Some(&now), &surer));
        // One made from an observation says more than an operator's, and the same after a new one.
        let observed = |hash: &str, label: &str| {
            let mut observed = same.clone();
            observed["provenance"]["source"] = json!("provider-scope-observation");
            observed["provenance"]["sourceId"] = json!(hash);
            observed["provenance"]["mappingFingerprint"] = json!(hash);
            observed["evidence"] = json!({ "observationHash": hash, "label": label });
            observed
        };
        assert!(says_more(Some(&now), &observed("a", "Alpha")));
        now = Review::after(None, MAPPING_PROPOSED, &observed("a", "Alpha")).unwrap();
        assert!(!says_more(Some(&now), &observed("b", "Alpha")));
        assert!(says_more(Some(&now), &observed("b", "Beta")));
        assert!(says_more(Some(&now), &same));
    }

    /// What an operator's mapping changes of one in a state: the status after each event, or why it is refused.
    fn corrects(status: &str, held: &Value, sent: Value, accept: bool) -> Result<String, String> {
        let now = (!status.is_empty()).then(|| Review {
            status: status.into(),
            proposal: held.clone(),
        });
        let (_, proposal) = proposal(&given(sent)).unwrap();
        let decision = Decision {
            intent: Intent::Accept,
            reason: " ",
        };
        let accept = accept.then_some(&decision);
        let events = corrected(now.as_ref(), proposal, accept, " usr_1 ");
        let events = events.map_err(|refused| refused.0)?;
        let told = events.iter().map(|(kind, payload)| {
            assert_eq!(payload["actor"], "usr_1");
            assert_eq!(payload["policyVersion"], MAPPING.policy);
            assert!(kind.ends_with(payload["reviewStatus"].as_str().unwrap()));
            payload["reviewStatus"].as_str().unwrap()
        });
        Ok(told.collect::<Vec<_>>().join(" "))
    }

    fn of_a_set(coordinates: Value) -> Value {
        json!({ "coordinates": coordinates })
    }

    #[test]
    fn an_operator_s_mapping_replaces_one_that_was_decided_about() {
        let by_id = || of_a_set(json!({ "setId": "base1" }));
        let (_, mut held) = proposal(&given(by_id())).unwrap();
        held["coordinates"]["productLineId"] = json!("3");
        held["coordinates"]["language"]["languageCode"] = json!("en");
        let other = || of_a_set(json!({ "setId": "base2" }));
        let both = "proposed accepted";
        let used = "This provider unit has a mapping that is already accepted. Accept the new one at once to replace it.";
        for (status, same, alone) in [
            ("", both, Ok("proposed")),
            ("proposed", "accepted", Ok("proposed")),
            ("accepted", "", Err(used)),
            ("auto-accepted", "", Err(used)),
            ("rejected", "accepted", Ok("proposed")),
            ("revoked", "accepted", Ok("proposed")),
        ] {
            let told = |told: Result<&str, &str>| told.map(str::to_owned).map_err(str::to_owned);
            let does = |sent: Value, accept| corrects(status, &held, sent, accept);
            assert_eq!(does(by_id(), true), told(Ok(same)), "{status}");
            assert_eq!(does(other(), false), told(alone), "{status}");
            assert_eq!(does(other(), true), told(Ok(both)), "{status}");
        }
        // The same again without accepting it: nothing where it waits or is used, else it waits again.
        for (status, told) in [
            ("proposed", ""),
            ("accepted", ""),
            ("auto-accepted", ""),
            ("rejected", "proposed"),
            ("revoked", "proposed"),
        ] {
            let same = corrects(status, &held, by_id(), false);
            assert_eq!(same, Ok(told.into()), "{status}");
        }
        let odd = json!({ "scopeRecordId": " proposed-scope-1", "coordinates": { "setId": "a" } });
        let refused = "This Scope Record is only proposed. Accept its proposal first, then map the Scope Record.";
        for status in ["", "accepted"] {
            let told = corrects(status, &held, odd.clone(), true);
            assert_eq!(told, Err(refused.into()), "{status}");
        }
    }

    #[test]
    fn a_mapping_keeps_the_line_and_the_language_of_its_unit() {
        let (_, mut held) = proposal(&given(of_a_set(json!({
            "productLineId": "3", "seriesId": "s1", "setId": "base1", "setName": "Base",
        }))))
        .unwrap();
        held["coordinates"]["language"]["languageCode"] = json!("en");
        let now = Review {
            status: "accepted".into(),
            proposal: held.clone(),
        };
        let decision = Decision {
            intent: Intent::Accept,
            reason: "",
        };
        let after = |sent: Value| {
            let (_, proposal) = proposal(&given(sent)).unwrap();
            let events = corrected(Some(&now), proposal, Some(&decision), "usr_1").unwrap();
            events
                .first()
                .map(|(_, payload)| payload["coordinates"].clone())
        };
        let mut moved = held["coordinates"].clone();
        moved["setId"] = json!("base2");
        moved["seriesId"] = Value::Null;
        moved["setName"] = Value::Null;
        assert_eq!(
            after(of_a_set(json!({ "setId": "base2" }))),
            Some(moved.clone())
        );
        moved["productLineId"] = json!("4");
        let elsewhere = json!({ "productLineId": "4", "setId": "base2" });
        assert_eq!(after(of_a_set(elsewhere)), Some(moved));
        // A series that is not sent is no change. Another one is.
        let set = json!({ "setId": "base1", "setName": "Base" });
        assert_eq!(after(of_a_set(set.clone())), None);
        let mut series = set;
        series["seriesId"] = json!("s2");
        assert!(after(of_a_set(series)).is_some());
        // One the provider has no equivalent for takes nothing over.
        let none = json!({
            "coordinates": {}, "disposition": "no-equivalent", "dispositionReason": "a",
        });
        let none = after(none).unwrap();
        assert_eq!(
            (&none["productLineId"], &none["language"]["languageCode"]),
            (&Value::Null, &Value::Null)
        );
    }

    #[test]
    fn half_of_a_set_is_not_taken_for_all_of_it() {
        let both = json!({ "setId": "base1", "setName": "Base" });
        let (_, held) = proposal(&given(of_a_set(both))).unwrap();
        let told = |sent: Value| corrects("accepted", &held, of_a_set(sent), true);
        let name = "The mapping has this set name with the set id 'base1'. Enter the set id too.";
        let id = "The mapping has this set id with the set name 'Base'. Enter the set name too.";
        assert_eq!(told(json!({ "setName": "Base" })), Err(name.into()));
        assert_eq!(told(json!({ "setId": "base1" })), Err(id.into()));
        for sent in [
            json!({ "setName": "Base 2" }),
            json!({ "setId": "base2" }),
            json!({ "setId": "base2", "setName": "Base" }),
            json!({ "seriesId": "s1" }),
        ] {
            assert_eq!(told(sent.clone()), Ok("proposed accepted".into()), "{sent}");
        }
        // One that waits is replaced as it is.
        let waits = corrects(
            "proposed",
            &held,
            of_a_set(json!({ "setId": "base1" })),
            false,
        );
        assert_eq!(waits, Ok("proposed".into()));
    }

    #[test]
    fn the_same_reason_why_there_is_none_is_no_change() {
        let none = |why: &str| json!({ "coordinates": {}, "disposition": "no-equivalent", "dispositionReason": why });
        let (_, held) = proposal(&given(none("a"))).unwrap();
        let told = |sent: Value, accept| corrects("accepted", &held, sent, accept);
        assert_eq!(told(none("a"), false), Ok(String::new()));
        assert_eq!(told(none("b"), true), Ok("proposed accepted".into()));
        let set = of_a_set(json!({ "setId": "base1" }));
        assert_eq!(told(set, true), Ok("proposed accepted".into()));
    }

    #[test]
    fn what_is_asked_about_names_is_read_in_order() {
        let code = |sent: Value| match AskedAliases::read(&sent) {
            Err(Stop::Told(answer)) => answer.body["error"]["code"].as_str().unwrap().to_owned(),
            Err(Stop::Failed(_)) => panic!("{sent}"),
            Ok(asked) => each(&asked.hashes).join("|"),
        };
        for (sent, told) in [
            (json!(null), "alias_review_invalid_intent"),
            (json!({ "intent": "Accept" }), "alias_review_invalid_intent"),
            (json!({ "intent": "reject" }), "alias_review_no_candidates"),
            (
                json!({ "intent": "accept", "aliasHashes": ["a"] }),
                "alias_review_no_candidates",
            ),
            (
                json!({ "intent": "accept", "aliasHashes": " ,," }),
                "alias_review_no_candidates",
            ),
            (
                json!({ "intent": "reject", "aliasHashes": "a", "eligibleOnly": true }),
                "alias_review_eligible_only_accept",
            ),
            (
                json!({ "intent": "revoke", "aliasHashes": "a", "eligibleOnly": 1 }),
                "alias_review_reason_required",
            ),
            (
                json!({ "intent": [" accept"], "aliasHashes": "b, a,b ,a,c" }),
                "b|a|c",
            ),
        ] {
            assert_eq!(code(sent.clone()), told, "{sent}");
        }
    }
}
