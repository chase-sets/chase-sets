//! A provider's profile version, as planning reads it.
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use chase_sets_projection_runner::js;

/// One version of a profile and the unit it is for. `record` is the version as it is kept.
#[derive(Clone, Debug)]
pub struct Profile {
    pub unit: String,
    pub record: Value,
}

/// What a unit's observations are used for.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Role {
    Primary,
    Supplemental,
    Reference,
    Image,
}

impl Role {
    pub fn name(self) -> &'static str {
        match self {
            Self::Primary => "primary-source-observation",
            Self::Supplemental => "supplemental-marketplace-reference",
            Self::Reference => "reference-data",
            Self::Image => "image-evidence",
        }
    }
}

/// The parts of a mapping that shape what an import writes.
const MAPPED: [&str; 8] = [
    "connector",
    "sourceObservation",
    "normalizedObservation",
    "externalReferences",
    "referenceHierarchy",
    "aliasCandidates",
    "duplicatePrevention",
    "promotionCommandPlan",
];

impl Profile {
    pub fn provider(&self) -> &str {
        self.text("providerKey")
    }

    pub fn key(&self) -> &str {
        self.text("profileKey")
    }

    pub fn version(&self) -> &str {
        self.text("profileVersion")
    }

    pub fn display_name(&self) -> &str {
        self.record["profile"]["displayName"].as_str().unwrap_or("")
    }

    fn text(&self, name: &str) -> &str {
        self.record[name].as_str().unwrap_or("")
    }

    pub fn is_active(&self) -> bool {
        self.record["active"] == json!(true)
            && self.record["lifecycle"] == "active"
            && self.record["profile"]["status"] == "active"
    }

    pub fn can(&self, capability: &str) -> bool {
        self.lists("capabilities", capability)
    }

    pub fn supports(&self, scope: &str) -> bool {
        self.lists("supportedScopes", scope)
    }

    fn lists(&self, name: &str, wanted: &str) -> bool {
        let listed = self.record["profile"][name].as_array();
        listed.is_some_and(|listed| listed.iter().any(|one| one == wanted))
    }

    pub fn role(&self) -> Role {
        if self.can("catalog-item-promotion") {
            Role::Primary
        } else if self.can("reference-data-promotion") {
            Role::Reference
        } else if self.key().contains("image") {
            Role::Image
        } else {
            Role::Supplemental
        }
    }

    /// A digest of what shapes this version's observations. A profile can be corrected without a
    /// new version, so its version alone does not say what an import wrote.
    pub fn digest(&self) -> String {
        let mut profile = self.record["profile"]
            .as_object()
            .cloned()
            .unwrap_or_default();
        profile.remove("status");
        profile.remove("displayName");
        let mapping = self.record["executableMappingContract"].as_object();
        let mapping = mapping.map(|mapping| {
            let parts = MAPPED
                .into_iter()
                .filter_map(|name| Some((name.to_owned(), mapping.get(name)?.clone())));
            parts.collect::<Map<_, _>>()
        });
        let content = js::identity(&json!({ "profile": profile, "executableMapping": mapping }));
        let digest = Sha256::digest(content.as_bytes());
        digest.iter().map(|byte| format!("{byte:02x}")).collect()
    }
}
