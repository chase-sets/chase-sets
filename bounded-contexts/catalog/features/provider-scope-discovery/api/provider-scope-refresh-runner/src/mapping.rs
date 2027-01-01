//! Proposing that a scope record is what a provider means by one of its scopes
//! (`provider-scope-mapping/domain`).
use crate::{Event, Refused, observation::Observation, observation::Target, text};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

const PROPOSED: &str = "catalog.provider-scope-mapping.proposed";
const POLICY: &str = "provider-scope-mapping-v1";
/// `SCHEDULED_ACTOR`.
pub const ACTOR: &str = "system:scheduled-provider-scope-refresh";
/// What of a proposal only names the observation it was made from.
const OF_THE_OBSERVATION: [(&str, &str); 3] = [
    ("provenance", "sourceId"),
    ("provenance", "mappingFingerprint"),
    ("evidence", "observationHash"),
];

/// How a proposal is to be read: `reviewStatus` and `confidence` together.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Standing {
    /// Exact, so accepted without a person.
    AutoAccepted,
    /// For a person to review.
    Candidate,
    /// The same, for a scope record that is itself only proposed here.
    Generated,
}

impl Standing {
    fn review_status(self) -> &'static str {
        match self {
            Self::AutoAccepted => "auto-accepted",
            Self::Candidate | Self::Generated => "proposed",
        }
    }

    fn confidence(self) -> &'static str {
        match self {
            Self::AutoAccepted => "exact",
            Self::Candidate => "candidate",
            Self::Generated => "generated",
        }
    }
}

/// `ProviderScopeMappingCandidate`. A scheduled refresh never proposes that there is
/// no equivalent.
#[derive(Debug, Clone, PartialEq)]
pub struct Candidate {
    pub mapping_id: String,
    scope_record_id: String,
    provider_key: String,
    unit_key: String,
    coordinates: Value,
    standing: Standing,
    provenance: Value,
    evidence: Value,
}

impl Candidate {
    /// `buildProviderScopeMappingCandidate`. The evidence names the record that
    /// matched and how.
    pub fn new(
        target: &Target,
        observation: &Observation,
        scope_record_id: &str,
        coordinates: Value,
        standing: Standing,
        evidence: Value,
    ) -> Self {
        let scope_record_id = js::trim(scope_record_id).to_owned();
        let profile = Some(text::key(&target.profile_key)).filter(|key| !key.is_empty());
        Self {
            mapping_id: mapping_id(
                &scope_record_id,
                &observation.provider_key,
                &observation.unit_key,
            ),
            scope_record_id,
            provider_key: observation.provider_key.clone(),
            unit_key: observation.unit_key.clone(),
            coordinates,
            standing,
            provenance: json!({
                "source": "provider-scope-observation",
                "sourceId": observation.hash,
                "sourceProfileKey": profile,
                "sourceProfileVersion": null,
                "mappingFingerprint": observation.hash,
            }),
            evidence,
        }
    }

    pub fn stream(&self) -> String {
        format!("catalog.provider-scope-mapping-{}", self.mapping_id)
    }

    /// `isIdenticalProposal`.
    fn stands_in(&self, proposal: &Value) -> bool {
        let same = |name: &str, value: &Value| {
            proposal
                .get(name)
                .is_some_and(|stored| words(name, stored) == words(name, value))
        };
        proposal["mappingId"] == self.mapping_id.as_str()
            && proposal["confidence"] == self.standing.confidence()
            && proposal["reviewStatus"] == self.standing.review_status()
            && proposal["disposition"].is_null()
            && proposal["dispositionReason"].is_null()
            && same("coordinates", &self.coordinates)
            && same("provenance", &self.provenance)
            && same("evidence", &self.evidence)
    }
}

/// What a field of a proposal says, whichever observation it was made from.
fn words(field: &str, value: &Value) -> String {
    let mut value = value.clone();
    for (_, name) in OF_THE_OBSERVATION.iter().filter(|(of, _)| *of == field) {
        if let Some(members) = value.as_object_mut() {
            members.remove(*name);
        }
    }
    js::identity(&value)
}

/// `computeProviderScopeMappingId`.
fn mapping_id(scope_record_id: &str, provider_key: &str, unit_key: &str) -> String {
    text::sha256(&text::object([
        ("scopeRecordId", text::quoted(scope_record_id)),
        ("providerKey", text::quoted(provider_key)),
        ("unitKey", text::quoted(unit_key)),
    ]))
}

/// What the last event of its stream leaves of a mapping to decide a proposal from. A
/// proposal replaces the one before it, and none follows a review.
#[derive(Debug, Default)]
pub enum Mapping {
    #[default]
    New,
    /// The proposal as it was recorded.
    Proposed(Value),
    Reviewed,
}

impl Mapping {
    pub fn after(kind: &str, payload: Value) -> Result<Self, Refused> {
        Ok(match kind {
            PROPOSED => match payload["reviewStatus"].as_str() {
                Some("accepted" | "auto-accepted" | "rejected" | "revoked") => Self::Reviewed,
                _ => Self::Proposed(payload),
            },
            "catalog.provider-scope-mapping.accepted"
            | "catalog.provider-scope-mapping.rejected"
            | "catalog.provider-scope-mapping.revoked" => Self::Reviewed,
            _ => return Err(Refused),
        })
    }

    /// `ProposeProviderScopeMapping`. None where the mapping has been reviewed, which
    /// no refresh undoes, or was proposed in the same words already.
    pub fn propose(&self, candidate: &Candidate, actor: &str) -> Option<Event> {
        match self {
            Self::Reviewed => return None,
            Self::Proposed(proposal) if candidate.stands_in(proposal) => return None,
            Self::New | Self::Proposed(_) => {}
        }
        let payload = json!({
            "mappingId": candidate.mapping_id,
            "scopeRecordId": candidate.scope_record_id,
            "providerKey": candidate.provider_key,
            "unitKey": candidate.unit_key,
            "coordinates": candidate.coordinates,
            "confidence": candidate.standing.confidence(),
            "reviewStatus": candidate.standing.review_status(),
            "provenance": candidate.provenance,
            "evidence": candidate.evidence,
            "disposition": null,
            "dispositionReason": null,
            "actor": actor,
            "policyVersion": POLICY,
        });
        Some((PROPOSED, payload))
    }
}
