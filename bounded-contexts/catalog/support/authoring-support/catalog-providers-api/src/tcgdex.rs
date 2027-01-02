//! What TCGdex knows of a set that its list of sets leaves out: when it was released, its code, and
//! whether it was printed at all. `readProposalSetFacts` and `fetchTcgdexSetFacts`.

use crate::scopes::Desk;
use chase_sets_api_mounts::rows::{self, Bind};
use chase_sets_catalog_api::creating::{Facts, Proposal, Said, Unsaid};
use chase_sets_catalog_provider_scope_refresh_runner::{
    Tcgdex as Profile,
    http::{Providers, Unread},
    scope::{Domain, Kind, UNQUALIFIED},
    text,
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::task::JoinSet;

const TCGDEX: &str = "tcgdex";
/// What a setting stops, as it names it.
const CAPABILITY: &str = "provider-option-query";
const UNIT: &str = "tcgdex:pokemon:single-card:source-observation-import";
/// Where all of it is found.
const HOST: &str = "https://api.tcgdex.net/";
/// TCGdex files the cards of the Pokemon TCG Pocket app here. They were never printed.
const APP_ONLY: &str = "tcgp";

/// No set is asked about after that, so that those TCGdex told of are still created.
pub const LIMIT: Duration = Duration::from_secs(10);
/// How long one answer may take, all of it.
const ONE: Duration = Duration::from_secs(8);
/// How many are asked about at once.
const AT_ONCE: usize = 5;
/// Far above what is told of one set.
const LONGEST: usize = 1 << 20;

/// TCGdex, or what stands in for it.
pub struct Tcgdex(Providers);

impl Tcgdex {
    /// None for a stand-in that is no plain HTTP address of this machine.
    pub fn new(stand_in: Option<&str>) -> Option<Self> {
        Providers::below(HOST, stand_in).map(Self)
    }
}

/// A set as TCGdex names it.
#[derive(Clone, Debug, PartialEq)]
struct Set {
    language: String,
    id: String,
}

impl Set {
    /// `tcgdexSet`: the one the proposal is named after, or the only one that was seen for it. None
    /// for a proposal that was decided about, or that TCGdex has nothing to say of.
    fn of(proposal: &Proposal) -> Option<Self> {
        let is_open = proposal.text("reviewStatus") == "proposed";
        if !is_open || proposal.domain != Domain::Pokemon || proposal.kind == Kind::Series {
            return None;
        }
        let mut seen: Vec<(Self, &Value)> = Vec::new();
        for said in proposal.evidence() {
            let id = said["externalId"].as_str();
            let Some(id) = id.filter(|_| said["providerKey"] == TCGDEX) else {
                continue;
            };
            let language = said["languageCode"].as_str();
            let language = language.filter(|language| !language.is_empty());
            let set = Self {
                language: language.unwrap_or(UNQUALIFIED).into(),
                id: id.into(),
            };
            match seen.iter_mut().find(|(known, _)| *known == set) {
                Some((_, label)) => *label = &said["label"],
                None => seen.push((set, &said["label"])),
            }
        }
        if seen.len() > 1 {
            seen.retain(|(_, label)| **label == *proposal.text("name"));
        }
        if seen.len() != 1 {
            return None;
        }
        Some(seen.pop()?.0)
    }

    /// A later scan might have stopped between two sets. Only a 404 can justify trying this id,
    /// and never for Japanese sets: distinct sets there often share the exact same name.
    fn alternative(&self, proposal: &Proposal) -> Option<(String, Value)> {
        let newer = &proposal.told["renamedSet"];
        let id = newer["setId"].as_str()?;
        (self.language == "en"
            && newer["previousId"] == self.id
            && newer["languageCode"] == self.language)
            .then(|| (id.to_owned(), newer.clone()))
    }

    fn details(&self) -> Value {
        json!({ "providerKey": TCGDEX, "languageCode": self.language, "setId": self.id })
    }

    fn url(&self, profile: &Profile) -> String {
        let language = text::key(&self.language);
        let values = [
            ("language", &*language),
            ("expansionId", js::trim(&self.id)),
        ];
        profile.url(&profile.endpoints.expansion_detail, &values)
    }
}

/// How TCGdex is read: of the version in force, if records may be imported by it.
const PROFILE: &str = "SELECT profile->'connector' AS connector,
        profile->>'status' = 'active' AND profile->'capabilities' ? 'source-observation-import' AS imports
     FROM (
        SELECT CASE jsonb_typeof(profile_json) WHEN 'string' THEN (profile_json #>> '{}')::jsonb ELSE profile_json END AS profile
        FROM catalog_provider_integration_profile_versions
        WHERE provider_key = $1 AND active AND lifecycle = 'active'
     ) AS stored";

async fn profile(db: &Pool) -> Option<Profile> {
    let found = rows::all(db, PROFILE, &[Bind::Text(TCGDEX)]).await;
    let found = match found {
        Ok(found) => found,
        Err(error) => {
            tracing::warn!(%error, "how TCGdex is read could not be looked up");
            return None;
        }
    };
    let [one] = found.as_slice() else {
        return None;
    };
    let connector = &one["connector"];
    let is_usable = one["imports"] == true && connector["kind"] == "tcgdex-json";
    is_usable.then(|| serde_json::from_value(connector.clone()).ok())?
}

/// What TCGdex says of each proposal it can say something of. Nobody is asked where a setting stops
/// it.
pub async fn ask(desk: &Desk, proposals: &[Proposal], until: Instant) -> HashMap<String, Said> {
    let sets = proposals.iter();
    let sets: Vec<_> = sets
        .filter_map(|proposal| {
            let set = Set::of(proposal)?;
            let alternative = set.alternative(proposal);
            Some((proposal.id().to_owned(), set, alternative))
        })
        .collect();
    let all = |why: Unsaid| {
        let sets = sets.iter();
        let said = sets.map(|(id, set, _)| (id.clone(), Said::Nothing(why, set.details())));
        said.collect()
    };
    if sets.is_empty() {
        return HashMap::new();
    }
    if !desk.controls.stopping(CAPABILITY, TCGDEX, UNIT).is_empty() {
        return all(Unsaid::Stopped);
    }
    let Some(profile) = profile(&desk.catalog).await else {
        tracing::warn!("TCGdex has no one profile version in force that imports");
        return all(Unsaid::Unavailable);
    };
    let profile = Arc::new(profile);
    let mut said: HashMap<String, Said> = HashMap::new();
    let mut waiting = sets.iter().cloned();
    let mut asked = JoinSet::new();
    loop {
        while asked.len() < AT_ONCE && Instant::now() < until {
            let Some((id, set, alternative)) = waiting.next() else {
                break;
            };
            let (providers, profile) = (desk.tcgdex.0.clone(), profile.clone());
            asked.spawn(
                async move { (id, one(&providers, &profile, set, alternative, until).await) },
            );
        }
        match asked.join_next().await {
            Some(Ok((id, of))) => {
                said.insert(id, of);
            }
            Some(Err(_)) => {}
            None => break,
        }
    }
    for (id, _, _) in sets {
        said.entry(id).or_insert(Said::Late);
    }
    said
}

async fn one(
    providers: &Providers,
    profile: &Profile,
    mut set: Set,
    alternative: Option<(String, Value)>,
    until: Instant,
) -> Said {
    let first = read(providers, profile, &set).await;
    let Some((id, newer)) = alternative else {
        return first;
    };
    match first {
        Said::Nothing(Unsaid::NotListed, _) => {
            if Instant::now() >= until {
                return Said::Late;
            }
            set.id = id;
            match read(providers, profile, &set).await {
                Said::Facts(facts, _) => Said::Facts(facts, Some(newer)),
                other => other,
            }
        }
        Said::Facts(facts, _) => Said::Facts(
            facts,
            Some(json!({
                "unitKey":newer["unitKey"], "languageCode":set.language, "previousId":set.id, "setId":set.id,
            })),
        ),
        other => other,
    }
}

async fn read(providers: &Providers, profile: &Profile, set: &Set) -> Said {
    let until = tokio::time::Instant::now() + ONE;
    let url = set.url(profile);
    let facts = match providers.read(&url, LONGEST, until, |_| false).await {
        Ok((_, body)) => facts(&body, &set.id).ok_or("it is not what was asked for".to_owned()),
        Err(Unread::Refused(404, _)) => return Said::Nothing(Unsaid::NotListed, set.details()),
        Err(unread) => Err(format!("{unread:?}")),
    };
    match facts {
        Ok(Some(facts)) => Said::Facts(facts, None),
        Ok(None) => Said::Nothing(Unsaid::NeverPrinted, set.details()),
        Err(error) => {
            let (set, language) = (&set.id, &set.language);
            tracing::warn!(%error, %set, %language, "TCGdex could not be asked about a proposed set");
            let set = Set {
                language: language.clone(),
                id: set.clone(),
            };
            Said::Nothing(Unsaid::Unavailable, set.details())
        }
    }
}

/// None for an answer about another set, or one that cannot be read, and none in it for a set that was
/// never printed.
fn facts(body: &[u8], id: &str) -> Option<Option<Facts>> {
    let set: Value = serde_json::from_slice(body).ok()?;
    let told = set["id"].as_str()?;
    if told.to_lowercase() != js::trim(id).to_lowercase() {
        return None;
    }
    // What is there has to be a text.
    let text = |value: &Value| match value {
        Value::Null => Some(None),
        value => value
            .as_str()
            .map(|text| text::filled(text).map(str::to_owned)),
    };
    let official = &set["abbreviation"]["official"];
    let code = match official {
        Value::Null => &set["tcgOnline"],
        official => official,
    };
    let (code, released) = (text(code)?, text(&set["releaseDate"])?);
    if set["serie"]["id"] == APP_ONLY {
        return Some(None);
    }
    Some(Some(Facts {
        code,
        released: released.filter(|day| is_day(day)),
    }))
}

/// Four digits, two and two. Whether there is such a day is not looked at.
fn is_day(text: &str) -> bool {
    let shape = text.bytes().map(|byte| match byte {
        b'0'..=b'9' => b'0',
        byte => byte,
    });
    shape.eq(*b"0000-00-00")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(provider: &str, id: &str, language: Option<&str>, label: &str) -> Value {
        json!({
            "providerKey": provider, "externalId": id, "languageCode": language, "label": label,
        })
    }

    fn set(change: Value) -> Option<(String, String)> {
        let mut told = json!({
            "proposalId": "a", "productDomain": "pokemon", "scopeKind": "expansion",
            "name": "Base", "reviewStatus": "proposed",
            "evidence": { "1": said("tcgdex", "base1", None, "Base Set") },
        });
        for (name, value) in change.as_object().unwrap() {
            told[name] = value.clone();
        }
        let set = Set::of(&Proposal::read(told).unwrap())?;
        Some((set.language, set.id))
    }

    #[test]
    fn the_stored_id_always_comes_first_and_only_english_has_a_fallback() {
        for (stored, id, language, fallback) in [
            ("en", "base1", "en", true),
            ("en", "base1", "ja", false),
            ("en", "other", "en", false),
            ("ja", "base1", "ja", false),
        ] {
            let proposal = Proposal::read(json!({
                "proposalId":"a", "productDomain":"pokemon", "scopeKind":"expansion",
                "name":"Base", "reviewStatus":"proposed",
                "evidence":{"1":said("tcgdex","base1",Some(stored),"Base")},
                "renamedSet":{"previousId":id,"languageCode":language,"setId":"current"}
            }))
            .unwrap();
            let first = Set::of(&proposal).unwrap();
            assert_eq!(first.id, "base1");
            assert_eq!(first.alternative(&proposal).is_some(), fallback);
        }
    }

    #[test]
    fn a_proposal_is_asked_about_as_the_set_it_is_named_after() {
        let base = Some(("en".to_owned(), "base1".to_owned()));
        assert_eq!(set(json!({})), base);
        for of_none in [
            json!({ "reviewStatus": "accepted" }),
            json!({ "scopeKind": "series" }),
            json!({ "productDomain": "magic", "scopeKind": "set" }),
            json!({ "evidence": {} }),
            json!({ "evidence": { "1": 1, "2": ["tcgdex"], "3": { "providerKey": "tcgdex" } } }),
            json!({ "evidence": { "1": said("scrydex", "base1", None, "Base") } }),
        ] {
            assert_eq!(set(of_none.clone()), None, "{of_none}");
        }
        let many = |all: &[Value]| {
            let all = all.iter().enumerate();
            let all = all.map(|(at, one)| (at.to_string(), one.clone())).collect();
            set(json!({ "evidence": Value::Object(all) }))
        };
        let (one, ja) = (
            said("tcgdex", "base1", Some(""), "Base"),
            said("tcgdex", "base1", Some("ja"), "Other"),
        );
        assert_eq!(many(&[ja.clone(), one.clone()]), base);
        assert_eq!(
            many(&[one.clone(), said("tcgdex", "b2", None, "Base")]),
            None
        );
        assert_eq!(many(&[ja, said("tcgdex", "b2", None, "Another")]), None);
        // The same set seen twice is one, and has the last of its names.
        let again = said("tcgdex", "base1", Some("en"), "Another");
        assert_eq!(many(&[one.clone(), again.clone()]), base);
        let other = said("tcgdex", "b2", None, "Base");
        assert_eq!(many(&[one, again, other]), Some(("en".into(), "b2".into())));
    }

    #[test]
    fn an_answer_is_read_as_far_as_it_can_be() {
        let read = |change: Value| {
            let mut told = json!({
                "id": "BASE1", "serie": { "id": "base" }, "abbreviation": { "official": " BS " },
                "tcgOnline": "BO", "releaseDate": " 1999-01-09 ",
            });
            for (name, value) in change.as_object().unwrap() {
                told[name] = value.clone();
            }
            facts(told.to_string().as_bytes(), " base1 ")
        };
        let known = |code: Option<&str>, released: Option<&str>| {
            Some(Some(Facts {
                code: code.map(str::to_owned),
                released: released.map(str::to_owned),
            }))
        };
        let day = Some("1999-01-09");
        for (change, told) in [
            (json!({}), known(Some("BS"), day)),
            (json!({ "abbreviation": null }), known(Some("BO"), day)),
            (
                json!({ "abbreviation": { "official": " " } }),
                known(None, day),
            ),
            (
                json!({ "abbreviation": {}, "tcgOnline": null, "serie": null }),
                known(None, day),
            ),
            (
                json!({ "releaseDate": "1999-1-9" }),
                known(Some("BS"), None),
            ),
            (json!({ "releaseDate": null }), known(Some("BS"), None)),
            (
                json!({ "releaseDate": "1999-13-40" }),
                known(Some("BS"), Some("1999-13-40")),
            ),
            (json!({ "serie": { "id": "tcgp" } }), Some(None)),
            (json!({ "id": "base2" }), None),
            (json!({ "id": null }), None),
            (json!({ "id": 1 }), None),
            (json!({ "releaseDate": 1999 }), None),
            (json!({ "abbreviation": { "official": 1 } }), None),
        ] {
            assert_eq!(read(change.clone()), told, "{change}");
        }
        for body in ["", "null", "[]", "{", "\"base1\""] {
            assert_eq!(facts(body.as_bytes(), "base1"), None, "{body}");
        }
    }

    #[test]
    fn a_set_is_looked_for_where_the_profile_says() {
        let profile: Result<Profile, _> = serde_json::from_value(json!({
            "baseUrl": "https://api.tcgdex.net/v2",
            "endpoints": {
                "seriesList": "/{language}/series", "seriesDetail": "/{language}/series/{seriesId}",
                "expansionList": "/{language}/sets", "expansionDetail": "/{language}/sets/{expansionId}",
            },
        }));
        let set = Set {
            language: " JA ".into(),
            id: " SV8a/b ".into(),
        };
        let url = set.url(&profile.unwrap());
        assert_eq!(url, "https://api.tcgdex.net/v2/ja/sets/SV8a%2Fb");
    }

    #[test]
    fn only_this_machine_can_stand_in() {
        assert!(Tcgdex::new(None).is_some());
        assert!(Tcgdex::new(Some("http://127.0.0.1:4010")).is_some());
        for address in ["https://127.0.0.1:4010", "http://example.com", "tcgdex"] {
            assert!(Tcgdex::new(Some(address)).is_none(), "{address}");
        }
    }
}
