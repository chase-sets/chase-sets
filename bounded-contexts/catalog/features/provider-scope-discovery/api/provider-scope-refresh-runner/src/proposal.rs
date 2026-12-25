//! A scope record discovery suggests for a scope nobody has recorded
//! (`catalog_scope_record_proposals`).
use crate::{
    observation::{Observation, Target},
    scope::{Domain, Kind, UNQUALIFIED},
    text,
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// `CanonicalScopeRecordProposalReviewStatus`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Review {
    Proposed,
    Accepted,
    Rejected,
}

impl Review {
    pub fn named(name: &str) -> Option<Self> {
        Some(match name {
            "proposed" => Self::Proposed,
            "accepted" => Self::Accepted,
            "rejected" => Self::Rejected,
            _ => return None,
        })
    }
}

/// A stored proposal, as far as an observation is matched with it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Proposal {
    pub scope_record_id: String,
    pub kind: Kind,
    pub name: String,
    pub code: Option<String>,
    pub released: Option<String>,
    pub review: Review,
    /// The scope record it was accepted onto.
    pub accepted_as: Option<String>,
}

/// A proposal to store (`normalizeProposal`).
#[derive(Debug, Clone, PartialEq)]
pub struct Proposing {
    pub id: String,
    pub scope_record_id: String,
    pub domain: Domain,
    pub kind: Kind,
    pub name: String,
    pub normalized_name: String,
    pub code: Option<String>,
    pub released: Option<String>,
    pub languages: Vec<String>,
    pub parents: Vec<String>,
    pub evidence: Value,
}

impl Proposing {
    /// The scope an observation that matches none stands for.
    pub fn of(target: &Target, observation: &Observation, scan_id: &str) -> Self {
        let code = observation.codes().first().map_or_else(
            // Such a name leaves nothing to match by, so the provider's id stands in.
            || (target.language_code != UNQUALIFIED).then_some(observation.external_id.as_str()),
            |code| Some(*code),
        );
        let code = code.and_then(text::filled).map(str::to_owned);
        let name = js::trim(&observation.label).to_owned();
        let languages = text::list([observation.language_code.as_str()]);
        let id = identity(
            target.domain,
            observation.kind,
            &name,
            code.as_deref(),
            &languages,
        );
        Self {
            scope_record_id: format!("proposed-scope-{id}"),
            id,
            domain: target.domain,
            kind: observation.kind,
            normalized_name: text::match_key(&name),
            name,
            code,
            released: observation.released().map(str::to_owned),
            languages,
            parents: observation.parents.clone(),
            evidence: json!({
                format!("observation:{}", observation.hash): {
                    "providerKey": observation.provider_key,
                    "unitKey": observation.unit_key,
                    "externalId": observation.external_id,
                    "label": observation.label,
                    "languageCode": observation.language_code,
                    "parents": observation.parents,
                    "profileKey": target.profile_key,
                    "scanId": scan_id,
                },
            }),
        }
    }
}

/// `computeCanonicalScopeRecordProposalId`: by code where there is one, else by name,
/// and apart for each language edition but the unqualified one.
fn identity(
    domain: Domain,
    kind: Kind,
    name: &str,
    code: Option<&str>,
    languages: &[String],
) -> String {
    let named = match code {
        Some(code) => format!("code:{}", text::identifier_key(code)),
        None => format!("name:{}", text::match_key(name)),
    };
    let (domain, kind, named) = (
        ("productDomain", text::quoted(domain.as_str())),
        ("scopeKind", text::quoted(kind.as_str())),
        ("identityKey", text::quoted(&named)),
    );
    let unqualified = match languages {
        [] => true,
        [language] => language == UNQUALIFIED,
        _ => false,
    };
    text::sha256(&if unqualified {
        text::object([domain, kind, named])
    } else {
        text::object([
            domain,
            kind,
            named,
            ("languageEditions", text::array(languages)),
        ])
    })
}
