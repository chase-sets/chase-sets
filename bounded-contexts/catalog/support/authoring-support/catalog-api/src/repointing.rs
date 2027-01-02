//! Carries what providers call a proposed set over to the record the proposal was accepted onto:
//! `repointProposalMappings` of `provider-scope-discovery/api/proposal-acceptance.ts`. Each mapping
//! is proposed for the record before the one it replaces is retired, so a caller who asks again
//! after a break finds the old one alive and finishes the rest. Then, where many are created at once,
//! accepts those of them that no other set can have: `settleMappings` of `proposal-bulk-creation.ts`.

use crate::{
    NAME, Refused, Stop,
    acceptance::Proposal,
    command::{Commands, Event, told},
    must, order,
    reviews::{
        CONFIDENCES, Decision, Intent, MAPPING, MAPPING_PROPOSED, NO_COORDINATE, Review, mapping_id,
    },
};
use chase_sets_api_mounts::rows::{self, Bind};
use chase_sets_catalog_provider_scope_refresh_runner::{
    ProviderScope,
    text::{filled, key},
    unit_domain,
};
use chase_sets_event_store::{Stored, read_stream};
use serde_json::{Value, json};
use std::collections::HashSet;

/// What the units of providers ask for, whether or not a profile is still in use. Older rows keep a
/// profile as JSON text.
const ASKED: &str = r#"SELECT DISTINCT version.provider_key AS "providerKey",
            version.ingestion_unit_key AS "unitKey", query ->> 'scope' AS scope
     FROM (
         SELECT provider_key, ingestion_unit_key,
                CASE jsonb_typeof(profile_json)
                    WHEN 'string' THEN (profile_json #>> '{}')::jsonb ELSE profile_json
                END AS profile
         FROM catalog_provider_integration_profile_versions
     ) AS version
     CROSS JOIN LATERAL jsonb_path_query(version.profile, 'lax $.optionQueries[*]') AS query
     WHERE version.profile -> 'capabilities' ? 'provider-option-query'"#;

const MAPPED: &str = r#"SELECT provider_key AS "providerKey", unit_key AS "unitKey"
     FROM catalog_provider_scope_mappings WHERE scope_record_id = $1"#;

/// A unit of a provider: the provider's key and its own.
type Unit = (String, String);

fn unit(of: &Value) -> Option<Unit> {
    let text = |name: &str| of[name].as_str().map(str::to_owned);
    Some((text("providerKey")?, text("unitKey")?))
}

/// Whether a unit asks its provider for sets of the proposal's game and kind.
fn asks_for(row: &Value, proposal: &Proposal) -> bool {
    let named = |name: &str| row[name].as_str().unwrap_or_default();
    let domain = unit_domain(named("unitKey")).ok().flatten();
    let scope = ProviderScope::named(named("scope"));
    domain == Some(proposal.domain)
        && scope.is_some_and(|scope| scope.kind(proposal.domain) == proposal.kind)
}

/// Every unit that may call the proposed set something, each once and in the order they are told.
async fn units(commands: &Commands<'_>, proposal: &Proposal) -> Result<Vec<Unit>, Stop> {
    let asked = rows::all(commands.db, ASKED, &[]).await?;
    let asked = asked.into_iter().map(Value::from);
    let asked = asked.filter(|row| asks_for(row, proposal));
    let asked = asked.filter_map(|row| unit(&row).map(|(provider, unit)| (key(&provider), unit)));
    let mut units: Vec<Unit> = asked.collect();
    let scope = [Bind::Text(proposal.text("scopeRecordId"))];
    let mapped = rows::all(commands.db, MAPPED, &scope).await?;
    units.extend(mapped.into_iter().filter_map(|row| unit(&row.into())));
    units.extend(proposal.evidence().filter_map(unit));
    let mut seen = HashSet::new();
    units.retain(|unit| seen.insert(unit.clone()));
    units.sort_by(|left, right| {
        order::compare(&left.0, &right.0).then_with(|| order::compare(&left.1, &right.1))
    });
    Ok(units)
}

/// A mapping as its events have it.
struct Mapping {
    stream: String,
    id: String,
    now: Option<Review>,
    version: i64,
    /// What was proposed, one after another.
    proposed: Vec<Value>,
}

impl Mapping {
    async fn on(
        commands: &Commands<'_>,
        scope: &str,
        (provider, unit): (&str, &str),
    ) -> Result<Self, Stop> {
        let id = mapping_id(scope, provider, unit);
        let stream = format!("{}{id}", MAPPING.stream);
        let mut db = commands.db.session().await?;
        let events = read_stream(&mut db, &stream, usize::MAX).await?;
        Ok(Self {
            stream,
            id,
            now: told(None, &events)?,
            version: events.last().map_or(0, |event| event.version),
            proposed: proposed(events),
        })
    }

    async fn append(&self, commands: &Commands<'_>, event: Event) -> Result<(), Stop> {
        let stored = commands.append(&self.stream, self.version, [event]).await?;
        commands.commits.record(NAME, &stored);
        Ok(())
    }
}

fn proposed(events: Vec<Stored>) -> Vec<Value> {
    let events = events.into_iter();
    let proposed = events.filter(|event| event.kind == MAPPING_PROPOSED);
    proposed.map(|event| event.payload).collect()
}

/// `providerSetCoordinate`: what tells one set of a provider from another.
fn coordinate(proposed: &Value) -> Option<&str> {
    let coordinates = &proposed["coordinates"];
    let mut names = ["setId", "setName", "seriesId"].iter();
    names.find_map(|name| coordinates[*name].as_str())
}

/// `observedName`
fn observed(proposed: &Value) -> Option<&str> {
    let label = proposed["evidence"]["label"].as_str();
    label
        .or_else(|| coordinate(proposed))
        .or_else(|| proposed["mappingId"].as_str())
}

/// `ownMappingObservation`: sets of a provider that have the same code share a proposal, and each of
/// them wrote over the one before. This finds the one that has the proposal's own name.
fn own<'a>(proposed: &'a [Value], name: &str) -> Option<&'a Value> {
    let sets = sets(proposed);
    if let [only] = sets.as_slice() {
        return Some(only);
    }
    let mut named = sets.into_iter().filter(|one| observed(one) == Some(name));
    let own = named.next();
    own.filter(|_| named.next().is_none())
}

/// A later scan can propose the same set by a new id without changing the original proposal.
/// Use the observation that supplied the facts. A missing set needs an operator even on retry.
fn for_creation(proposed: &[Value], proposal: &Proposal) -> Option<Value> {
    let choice = &proposal.told["evidence"]["tcgdexCreation"];
    let first = proposed.first()?;
    let name = proposal.text("name");
    if first["providerKey"] != "tcgdex" || !choice.is_object() {
        return own(proposed, name).cloned();
    }
    if choice["missing"] == true {
        return None;
    }
    if choice["unitKey"] != first["unitKey"] {
        return own(proposed, name).cloned();
    }
    let sets = sets(proposed);
    let matching = |key: &str| {
        sets.iter().copied().find(|one| {
            (sets.len() == 1 || observed(one) == Some(name))
                && one["coordinates"]["setId"] == choice[key]
                && one["coordinates"]["language"]["languageCode"] == choice["languageCode"]
        })
    };
    if let Some(current) = matching("setId") {
        return Some(current.clone());
    }
    // A protected mapping may still name the earlier observation.
    let mut previous = matching("previousId")?.clone();
    let parents = choice["parents"].as_array()?;
    previous["coordinates"]["setId"] = choice["setId"].clone();
    previous["coordinates"]["seriesId"] = match parents.as_slice() {
        [Value::String(id)] => json!(id),
        _ => Value::Null,
    };
    previous["provenance"]["sourceId"] = choice["observationHash"].clone();
    previous["provenance"]["mappingFingerprint"] = choice["observationHash"].clone();
    previous["evidence"]["externalId"] = choice["setId"].clone();
    previous["evidence"]["observationHash"] = choice["observationHash"].clone();
    previous["evidence"]["parents"] = choice["parents"].clone();
    Some(previous)
}

/// The last word on each of the sets that were proposed.
fn sets(proposed: &[Value]) -> Vec<&Value> {
    let mut sets: Vec<(&str, &Value)> = Vec::new();
    for one in proposed {
        let set = coordinate(one).unwrap_or_default();
        match sets.iter_mut().find(|(known, _)| *known == set) {
            Some((_, last)) => *last = one,
            None => sets.push((set, one)),
        }
    }
    sets.into_iter().map(|(_, one)| one).collect()
}

/// `buildProviderScopeMappingCandidate` for the record a proposal was accepted onto.
fn moved(
    own: &Value,
    proposal: &Proposal,
    scope: &str,
    (provider, unit): (&str, &str),
    actor: &str,
) -> Result<Event, Refused> {
    let confidence = own["confidence"].as_str().unwrap_or("generated");
    must(
        CONFIDENCES.contains(&confidence),
        &format!("Unknown Provider Scope Mapping confidence '{confidence}'."),
    )?;
    let text = |of: &Value| of.as_str().and_then(filled).map(str::to_owned);
    let small = |of: &Value| of.as_str().map(key).filter(|key| !key.is_empty());
    let said = &own["coordinates"];
    // TCGplayer's names of sets are kept as they are written.
    let set_name = match provider {
        "tcgplayer" => said["setName"].as_str().map(str::to_owned),
        _ => text(&said["setName"]),
    };
    let language = &said["language"];
    let coordinates = json!({
        "productLineId": text(&said["productLineId"]),
        "seriesId": text(&said["seriesId"]),
        "setId": text(&said["setId"]),
        "setName": set_name,
        "language": {
            "languageCode": small(&language["languageCode"]),
            "providerLanguageCode": small(&language["providerLanguageCode"]),
            "providerLanguageId": text(&language["providerLanguageId"]),
            "providerLocale": small(&language["providerLocale"]),
            "providerLanguageName": text(&language["providerLanguageName"]),
        },
    });
    must(names_something(&coordinates), NO_COORDINATE)?;
    let from = &own["provenance"];
    let source = text(&from["source"]);
    must(
        source.is_some(),
        "Provider Scope Mapping requires provenance source.",
    )?;
    let mut evidence = own["evidence"].as_object().cloned().unwrap_or_default();
    evidence.insert("proposedCanonicalScopeRecord".into(), false.into());
    evidence.insert(BY.into(), proposal.id().into());
    evidence.insert(FROM.into(), proposal.text("scopeRecordId").into());
    let payload = json!({
        "mappingId": mapping_id(scope, provider, unit),
        "scopeRecordId": scope,
        "providerKey": provider,
        "unitKey": unit,
        "coordinates": coordinates,
        "confidence": confidence,
        "reviewStatus": "proposed",
        "provenance": {
            "source": source,
            "sourceId": text(&from["sourceId"]),
            "sourceProfileKey": small(&from["sourceProfileKey"]),
            "sourceProfileVersion": text(&from["sourceProfileVersion"]),
            "mappingFingerprint": text(&from["mappingFingerprint"]),
        },
        "evidence": evidence,
        "disposition": null,
        "dispositionReason": null,
        "actor": actor,
        "policyVersion": MAPPING.policy,
    });
    Ok((MAPPING_PROPOSED, payload))
}

/// `hasProviderCoordinate`: the first one there is may not be empty.
fn names_something(coordinates: &Value) -> bool {
    let names = ["productLineId", "seriesId", "setId", "setName"];
    let names = names.iter().map(|name| &coordinates[*name]);
    let language = coordinates["language"].as_object();
    let mut all = names.chain(language.into_iter().flat_map(|language| language.values()));
    all.find_map(Value::as_str)
        .is_some_and(|first| !first.is_empty())
}

/// The proposal that a mapping was carried over for, and the record it was carried over from.
const BY: &str = "canonicalScopeRecordProposalId";
const FROM: &str = "repointedFromScopeRecordId";

/// `isThisRepoint`: whether an earlier try proposed the mapping a record has.
fn is_ours(there: &Review, proposal: &Proposal) -> bool {
    let evidence = &there.proposal["evidence"];
    !is_over(there)
        && evidence[BY] == proposal.id()
        && evidence[FROM] == proposal.text("scopeRecordId")
}

fn is_over(review: &Review) -> bool {
    ["rejected", "revoked"].contains(&review.status.as_str())
}

/// `requires a provider key`, for what evidence names.
fn named((provider, unit): &Unit) -> Result<Unit, Refused> {
    let (provider, unit) = (key(provider), key(unit));
    must(
        !provider.is_empty(),
        "Provider Scope Mapping requires a provider key.",
    )?;
    must(
        !unit.is_empty(),
        "Provider Scope Mapping requires a unit key.",
    )?;
    Ok((provider, unit))
}

/// Carries all of them over, and tells what became of each.
pub async fn repoint(
    commands: &Commands<'_>,
    proposal: &Proposal,
    scope: &str,
) -> Result<Value, Stop> {
    let actor = format!("user:{}", commands.context.performed_by_user_id);
    let reason = format!(
        "Canonical Scope Record proposal {} was accepted onto Scope Record {scope}.",
        proposal.id()
    );
    let (mut repointed, mut conflicts, mut retained) = (Vec::new(), Vec::new(), Vec::new());
    for unit in units(commands, proposal).await? {
        let (provider_key, unit_key) = &unit;
        let (provider, name) = named(&unit)?;
        let at = (provider.as_str(), name.as_str());
        let old = Mapping::on(commands, proposal.text("scopeRecordId"), at).await?;
        let Some(now) = &old.now else { continue };
        if is_over(now) {
            retained.push(json!({
                "mappingId": old.id,
                "providerKey": provider_key,
                "unitKey": unit_key,
                "reviewStatus": now.status,
            }));
            continue;
        }
        let (intent, retired_as) = if now.is_accepted() {
            (Intent::Revoke, "revoked")
        } else {
            (Intent::Reject, "rejected")
        };
        let new = Mapping::on(commands, scope, at).await?;
        match &new.now {
            Some(there) if !is_ours(there, proposal) => conflicts.push(json!({
                "providerKey": provider_key,
                "unitKey": unit_key,
                "fromMappingId": old.id,
                "keptMappingId": new.id,
                "keptReviewStatus": there.status,
                "retiredAs": retired_as,
            })),
            there => {
                if there.is_none() {
                    let own = for_creation(&old.proposed, proposal);
                    let event = moved(
                        own.as_ref().unwrap_or(&now.proposal),
                        proposal,
                        scope,
                        at,
                        &actor,
                    )?;
                    new.append(commands, event).await?;
                }
                repointed.push(json!({
                    "providerKey": provider_key,
                    "unitKey": unit_key,
                    "fromMappingId": old.id,
                    "toMappingId": new.id,
                    "retiredAs": retired_as,
                    "targetAlreadyPresent": there.is_some(),
                }));
            }
        }
        let decision = Decision {
            intent,
            reason: &reason,
        };
        if let Some(event) = decision.on(&MAPPING, Some(now), &actor)? {
            old.append(commands, event).await?;
        }
    }
    Ok(json!({ "repointed": repointed, "conflicts": conflicts, "retained": retained }))
}

/// `listOtherScopesMappedToProviderSet`
const SHARING: &str = "SELECT DISTINCT scope_record_id
     FROM catalog_provider_scope_mappings
     WHERE provider_key = $1
       AND unit_key = $2
       AND COALESCE(set_id, set_name, series_id) = $3
       AND language_coordinates->>'languageCode' IS NOT DISTINCT FROM $4
       AND review_status IN ('proposed', 'accepted', 'auto-accepted')
       AND scope_record_id <> ALL($5)
     ORDER BY scope_record_id ASC";

/// What became of the mappings of a record that was made of a proposal.
#[derive(Debug, Default)]
pub struct Mapped {
    pub accepted: usize,
    /// Those that are left to an operator, and why.
    pub undecided: Vec<Value>,
    /// Other sets that providers give the same code, so that they have no proposal of their own.
    pub other_names: Vec<String>,
}

/// Accepts each mapping that `carried` has and that no other set can have.
pub async fn settle(
    commands: &Commands<'_>,
    proposal: &Proposal,
    scope: &str,
    carried: &Value,
) -> Result<Mapped, Stop> {
    let actor = format!("user:{}", commands.context.performed_by_user_id);
    let reason = format!(
        "Scope Record {scope} was created from the proposal that observed this provider set."
    );
    let was = proposal.text("scopeRecordId");
    let mut mapped = Mapped::default();
    for unit in carried_units(carried) {
        let (provider, name) = named(&unit)?;
        let at = (provider.as_str(), name.as_str());
        let old = Mapping::on(commands, was, at).await?;
        let selected = for_creation(&old.proposed, proposal);
        for name in others(&old.proposed, selected.as_ref(), proposal.text("name")) {
            if !mapped.other_names.iter().any(|known| known == name) {
                mapped.other_names.push(name.into());
            }
        }
        let new = Mapping::on(commands, scope, at).await?;
        let Some(now) = &new.now else { continue };
        if now.is_accepted() {
            mapped.accepted += 1;
            continue;
        }
        if now.status != "proposed" {
            continue;
        }
        let sharing = sharing(commands, &unit, &now.proposal, [scope, was]).await?;
        if let Some(why) = undecided(&now.proposal, proposal, selected.as_ref(), &sharing) {
            mapped.undecided.push(json!({
                "mappingId": new.id,
                "providerKey": unit.0,
                "unitKey": unit.1,
                "reason": why,
                "otherScopeRecordIds": sharing,
            }));
            continue;
        }
        let decision = Decision {
            intent: Intent::Accept,
            reason: &reason,
        };
        if let Some(event) = decision.on(&MAPPING, Some(now), &actor)? {
            new.append(commands, event).await?;
        }
        mapped.accepted += 1;
    }
    Ok(mapped)
}

/// The units of what [`repoint`] tells, each once.
fn carried_units(carried: &Value) -> Vec<Unit> {
    let told = ["repointed", "retained", "conflicts"].into_iter();
    let told = told.filter_map(|name| carried[name].as_array()).flatten();
    let mut seen = HashSet::new();
    let units = told.filter_map(unit);
    units.filter(|unit| seen.insert(unit.clone())).collect()
}

/// What the sets are called that are not the proposal's own.
fn others<'a>(proposed: &'a [Value], own: Option<&Value>, name: &str) -> Vec<&'a str> {
    let others = sets(proposed).into_iter();
    let others = others.filter(|one| own.is_none_or(|own| coordinate(one) != coordinate(own)));
    let names = others.filter_map(observed);
    names.filter(|other| *other != name).collect()
}

/// Other records that the same set of a provider may be.
async fn sharing(
    commands: &Commands<'_>,
    (provider, unit): &Unit,
    proposed: &Value,
    but: [&str; 2],
) -> Result<Vec<String>, Stop> {
    let binds = [
        Bind::Text(provider),
        Bind::Text(unit),
        Bind::Maybe(coordinate(proposed)),
        Bind::Maybe(proposed["coordinates"]["language"]["languageCode"].as_str()),
        Bind::Texts(&but),
    ];
    let rows = rows::all(commands.db, SHARING, &binds).await?;
    let ids = rows
        .iter()
        .filter_map(|row| row["scope_record_id"].as_str());
    Ok(ids.map(str::to_owned).collect())
}

/// `reviewReason`: why only an operator can say what a mapping of a new record is.
fn undecided(
    proposed: &Value,
    proposal: &Proposal,
    own: Option<&Value>,
    sharing: &[String],
) -> Option<&'static str> {
    if proposed["evidence"][BY] != proposal.id() {
        return Some("mapped-by-someone-else");
    }
    if proposed["evidence"]["matchedBy"] == "release-date-proximity" {
        return Some("matched-by-release-date");
    }
    let Some(own) = own else {
        return Some("provider-names-differ");
    };
    if coordinate(proposed) != coordinate(own) {
        return Some("provider-set-differs");
    }
    (!sharing.is_empty()).then_some("provider-set-used-elsewhere")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acceptance::tests::a_proposal;

    fn mapped(more: Value) -> Value {
        let mut one = json!({
            "mappingId": "m", "confidence": "exact", "reviewStatus": "proposed",
            "coordinates": { "setId": " ts1 ", "setName": " Time Spiral ", "language": null },
            "provenance": { "source": " scan ", "sourceProfileKey": " Main " },
            "evidence": { "label": "Time Spiral", "externalId": "ts1" },
        });
        for (name, value) in more.as_object().unwrap() {
            one[name] = value.clone();
        }
        one
    }

    fn at_set(set: &str, label: &str, confidence: &str) -> Value {
        mapped(json!({
            "coordinates": { "setId": set }, "evidence": { "label": label }, "confidence": confidence,
        }))
    }

    #[test]
    fn creation_and_its_retry_use_the_same_renamed_set() {
        let choice = json!({"unitKey":"cards","previousId":"old","setId":"new","languageCode":"en","observationHash":"current","parents":["swsh"]});
        let proposal = a_proposal(json!({"evidence":{"tcgdexCreation":choice}}));
        let event = |id: &str| {
            mapped(
                json!({"providerKey":"tcgdex","unitKey":"cards","coordinates":{"setId":id,"language":{"languageCode":"en"}}}),
            )
        };
        let both = [event("old"), event("new")];
        assert_eq!(for_creation(&both, &proposal), Some(event("new")));
        let corrected = for_creation(&both[..1], &proposal).unwrap();
        assert_eq!(corrected["coordinates"]["setId"], "new");
        assert_eq!(corrected["coordinates"]["seriesId"], "swsh");
        assert_eq!(corrected["provenance"]["sourceId"], "current");
        let manual = a_proposal(json!({"evidence":{"tcgdexCreation":{"missing":true}}}));
        assert!(for_creation(&both[..1], &manual).is_none());
        let mut different = event("old");
        different["evidence"]["label"] = json!("Other name");
        let events = [different];
        let choice = for_creation(&events, &manual);
        assert_eq!(
            others(&events, choice.as_ref(), manual.text("name")),
            ["Other name"]
        );
    }

    #[test]
    fn the_last_word_on_the_set_with_the_name_of_the_proposal_counts() {
        let own = |proposed: &[Value]| {
            let own = own(proposed, "A").cloned();
            own.map(|one| one["confidence"].as_str().unwrap().to_owned())
        };
        let exact = Some("exact".to_owned());
        assert_eq!(own(&[]), None);
        // Of a single set its name does not matter.
        assert_eq!(
            own(&[at_set("1", "B", "high"), at_set("1", "C", "exact")]),
            exact
        );
        let two = [
            at_set("1", "A", "high"),
            at_set("2", "B", "manual"),
            at_set("1", "A", "exact"),
        ];
        assert_eq!(own(&two), exact);
        assert_eq!(
            own(&[at_set("1", "A", "high"), at_set("2", "A", "exact")]),
            None
        );
        assert_eq!(
            own(&[at_set("1", "B", "high"), at_set("2", "C", "exact")]),
            None
        );
        // Without a label its coordinate is its name.
        let named = mapped(json!({ "coordinates": { "setName": "A" }, "evidence": {} }));
        assert_eq!(own(&[at_set("1", "B", "high"), named]), exact);
    }

    #[test]
    fn what_shares_a_code_with_the_proposal_is_named_once_it_has_another_name() {
        let names = |proposed: &[Value]| {
            let own = own(proposed, "A");
            let others = others(proposed, own, "A").into_iter();
            others.map(str::to_owned).collect::<Vec<_>>()
        };
        assert!(names(&[at_set("1", "B", "high")]).is_empty());
        let (a, b, c) = (
            at_set("1", "A", "high"),
            at_set("2", "B", "high"),
            at_set("3", "C", "high"),
        );
        assert_eq!(names(&[c.clone(), a.clone(), b.clone()]), ["C", "B"]);
        assert_eq!(names(&[b.clone(), c]), ["B", "C"]);
        // Nobody says which of two is its own, but the name is no other one.
        assert_eq!(names(&[a.clone(), at_set("4", "A", "high"), b]), ["B"]);
    }

    #[test]
    fn a_unit_that_was_carried_over_is_looked_at_once() {
        let of = |provider: &str| json!({ "providerKey": provider, "unitKey": "cards" });
        let carried = json!({
            "repointed": [of("a"), of("b")], "conflicts": [of("c"), of("a")], "retained": [of("b")],
        });
        let units = carried_units(&carried);
        let providers: Vec<_> = units
            .iter()
            .map(|(provider, _)| provider.as_str())
            .collect();
        assert_eq!(providers, ["a", "b", "c"]);
    }

    #[test]
    fn a_mapping_that_could_be_of_another_set_is_left_to_an_operator() {
        let proposal = a_proposal(json!({}));
        let proposed = |set: &str, more: Value| {
            let mut evidence = json!({ BY: "a" });
            for (name, value) in more.as_object().unwrap() {
                evidence[name] = value.clone();
            }
            json!({ "coordinates": { "setId": set }, "evidence": evidence })
        };
        let own = at_set("1", "Time Spiral", "high");
        let elsewhere = ["ref_9".to_owned()];
        for (one, own, sharing, why) in [
            (proposed("1", json!({})), Some(&own), &[][..], None),
            (
                proposed("1", json!({})),
                Some(&own),
                &elsewhere[..],
                Some("provider-set-used-elsewhere"),
            ),
            (
                proposed("2", json!({})),
                Some(&own),
                &elsewhere[..],
                Some("provider-set-differs"),
            ),
            (
                proposed("2", json!({})),
                None,
                &elsewhere[..],
                Some("provider-names-differ"),
            ),
            (
                proposed("2", json!({ "matchedBy": "release-date-proximity" })),
                None,
                &elsewhere[..],
                Some("matched-by-release-date"),
            ),
            (
                proposed(
                    "1",
                    json!({ BY: "b", "matchedBy": "release-date-proximity" }),
                ),
                Some(&own),
                &[][..],
                Some("mapped-by-someone-else"),
            ),
        ] {
            assert_eq!(undecided(&one, &proposal, own, sharing), why, "{one}");
        }
    }

    fn payload(own: &Value, provider: &str) -> Result<Value, String> {
        let at = (provider, "cards");
        let moved = moved(own, &a_proposal(json!({})), "ref_1", at, "user:usr_1");
        moved
            .map(|(_, payload)| payload)
            .map_err(|refused| refused.0)
    }

    #[test]
    fn a_mapping_is_carried_over_with_what_was_seen_of_it() {
        let one = payload(&mapped(json!({})), "tcgdex").unwrap();
        assert_eq!(one["mappingId"], mapping_id("ref_1", "tcgdex", "cards"));
        assert_eq!(one["scopeRecordId"], "ref_1");
        assert_eq!(one["confidence"], "exact");
        assert_eq!(
            (&one["coordinates"]["setId"], &one["coordinates"]["setName"]),
            (&json!("ts1"), &json!("Time Spiral"))
        );
        assert_eq!(
            one["coordinates"]["language"]["providerLocale"],
            Value::Null
        );
        assert_eq!(one["provenance"]["source"], "scan");
        assert_eq!(one["provenance"]["sourceProfileKey"], "main");
        assert_eq!(
            one["evidence"],
            json!({
                "label": "Time Spiral", "externalId": "ts1", "proposedCanonicalScopeRecord": false,
                "canonicalScopeRecordProposalId": "a",
                "repointedFromScopeRecordId": "proposed-scope-a",
            })
        );
        // TCGplayer's names stay as they are written.
        let one = payload(&mapped(json!({})), "tcgplayer").unwrap();
        assert_eq!(one["coordinates"]["setName"], " Time Spiral ");
        let one = payload(
            &mapped(json!({ "confidence": null, "evidence": null })),
            "a",
        )
        .unwrap();
        assert_eq!(one["confidence"], "generated");
    }

    #[test]
    fn a_mapping_that_says_nothing_is_not_carried_over() {
        for (more, provider, told) in [
            (json!({ "coordinates": {} }), "tcgdex", NO_COORDINATE),
            (
                json!({ "coordinates": { "setName": "" } }),
                "tcgplayer",
                NO_COORDINATE,
            ),
            (
                json!({ "confidence": "sure" }),
                "tcgdex",
                "Unknown Provider Scope Mapping confidence 'sure'.",
            ),
            (
                json!({ "provenance": { "source": " " } }),
                "tcgdex",
                "Provider Scope Mapping requires provenance source.",
            ),
        ] {
            assert_eq!(payload(&mapped(more), provider), Err(told.into()));
        }
        let language = json!({ "coordinates": { "language": { "providerLocale": " JA-jp " } } });
        let one = payload(&mapped(language), "tcgdex").unwrap();
        assert_eq!(one["coordinates"]["language"]["providerLocale"], "ja-jp");
    }

    #[test]
    fn only_a_live_mapping_of_the_same_proposal_is_an_earlier_try() {
        let proposal = a_proposal(json!({}));
        let there = |status: &str, by: &str, from: &str| Review {
            status: status.into(),
            proposal: json!({ "evidence": { BY: by, FROM: from } }),
        };
        for (status, by, from, is_it) in [
            ("proposed", "a", "proposed-scope-a", true),
            ("accepted", "a", "proposed-scope-a", true),
            ("rejected", "a", "proposed-scope-a", false),
            ("revoked", "a", "proposed-scope-a", false),
            ("proposed", "b", "proposed-scope-a", false),
            ("proposed", "a", "proposed-scope-b", false),
        ] {
            assert_eq!(
                is_ours(&there(status, by, from), &proposal),
                is_it,
                "{status}"
            );
        }
    }

    #[test]
    fn a_unit_is_looked_at_if_it_asks_for_sets_of_the_same_game() {
        let asks = |unit: &str, scope: &str| {
            asks_for(
                &json!({ "unitKey": unit, "scope": scope }),
                &a_proposal(json!({})),
            )
        };
        assert!(asks("tcgplayer:magic:cards", "set-name"));
        assert!(asks("tcgplayer:mtg:cards", "set-name"));
        assert!(!asks("tcgplayer:magic:cards", "series"));
        assert!(!asks("tcgplayer:magic:cards", "card"));
        assert!(!asks("tcgplayer:pokemon:cards", "set-name"));
        assert!(!asks("tcgplayer:sports:cards", "set-name"));
        assert!(!asks("magic", "set-name"));
    }

    #[test]
    fn a_unit_has_two_keys() {
        let named = |provider: &str, unit: &str| named(&(provider.into(), unit.into()));
        assert_eq!(
            named(" TCGdex ", "Cards"),
            Ok(("tcgdex".into(), "cards".into()))
        );
        for (provider, unit, told) in [
            (" ", "a", "Provider Scope Mapping requires a provider key."),
            ("a", "", "Provider Scope Mapping requires a unit key."),
        ] {
            assert_eq!(named(provider, unit), Err(Refused(told.into())));
        }
    }
}
