//! The versions of a provider's profile, and which of them a promotion may go by.
//! `providers/provider-integration-profile-store.ts` and `providers/registry.ts`.
use super::{Refusal, list, source::Revision, text};
use chase_sets_projection_runner::js;
use serde_json::Value;
use std::sync::{Arc, LazyLock};

/// `catalogProviderProfileVersion`, as far as a promotion asks for it.
#[derive(Debug, Clone, PartialEq)]
pub struct Version {
    pub provider: String,
    pub key: String,
    pub version: String,
    /// The ingestion unit it is for.
    pub unit: String,
    pub lifecycle: String,
    pub is_active: bool,
    pub profile: Arc<Value>,
    /// The hash of all that is stored of it but for its times. Two versions with the same one are
    /// the same.
    pub seal: String,
}

/// A row of `catalog_provider_integration_profile_versions` as it is read.
#[derive(Debug, Clone, Default)]
pub struct Row {
    pub provider: String,
    pub key: String,
    pub version: String,
    pub unit: String,
    pub lifecycle: String,
    pub is_active: bool,
    pub profile: Value,
    /// The unit its mapping contract names.
    pub contract_unit: Option<String>,
    pub seal: String,
}

/// What a plan keeps of a version.
#[derive(Debug, Clone, PartialEq)]
pub struct Pinned {
    pub provider: String,
    pub key: String,
    pub version: String,
}

impl Pinned {
    pub fn read(of: &Value) -> Self {
        let said = |member| text(of, member).unwrap_or_default().to_owned();
        Self {
            provider: said("providerKey"),
            key: said("profileKey"),
            version: said("profileVersion"),
        }
    }

    pub fn is(&self, version: &Version) -> bool {
        (&self.provider, &self.key, &self.version)
            == (&version.provider, &version.key, &version.version)
    }
}

impl Version {
    /// `rowToProfileVersion`
    pub fn read(row: Row) -> Result<Self, Refusal> {
        let profile = match row.profile {
            // An older row keeps its JSON as a text.
            Value::String(json) => serde_json::from_str(&json)
                .map_err(|_| Refusal::plain("A provider profile version cannot be read."))?,
            profile => profile,
        };
        let unit = Some(row.unit).filter(|unit| !unit.is_empty());
        if let Some(unit) = &unit {
            check_unit(unit)?;
        }
        let unit = unit.or(row.contract_unit);
        let (provider, key, version) = (row.provider, row.key, row.version);
        let told = format!("Provider profile {provider}/{key}@{version} names no ingestion unit.");
        Ok(Self {
            unit: unit.ok_or(Refusal::plain(told))?,
            provider,
            key,
            version,
            lifecycle: row.lifecycle,
            is_active: row.is_active,
            profile: Arc::new(profile),
            seal: row.seal,
        })
    }

    pub fn pinned(&self) -> Pinned {
        Pinned {
            provider: self.provider.clone(),
            key: self.key.clone(),
            version: self.version.clone(),
        }
    }

    /// The kind of record it maps.
    pub fn kind(&self) -> &str {
        text(&self.profile["normalizedObservationMapping"], "kind").unwrap_or_default()
    }

    /// Whether a record it maps becomes an Item.
    pub fn makes_items(&self) -> bool {
        self.can(Makes::Item)
    }

    fn can(&self, makes: Makes) -> bool {
        list(&self.profile, "capabilities").contains(&makes.capability().into())
    }

    /// `promotesCatalogItems`
    fn promotes(&self) -> bool {
        self.profile["status"] == "active" && self.makes_items()
    }

    pub fn is_current(&self) -> bool {
        self.is_active && self.lifecycle == "active"
    }

    /// `isActivePromotionProfile`
    pub fn promotes_now(&self) -> bool {
        self.is_current() && self.promotes()
    }

    /// `catalogProviderProfileVersionsCompete`: whether only one of the two can be active.
    pub fn competes(&self, other: &Self) -> bool {
        same(&self.provider, &other.provider) && (self.key == other.key || self.unit == other.unit)
    }
}

/// What a record becomes when it is promoted by itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Makes {
    Item,
    /// A record of reference data.
    Set,
}

impl Makes {
    fn capability(self) -> &'static str {
        match self {
            Self::Item => "catalog-item-promotion",
            Self::Set => "reference-data-promotion",
        }
    }

    /// What it is called where a profile cannot make it, and its promotion.
    fn called(self) -> [&'static str; 2] {
        match self {
            Self::Item => ["Catalog Item", "promotion"],
            Self::Set => ["Reference Data", "reference promotion"],
        }
    }
}

/// Which version of a provider's profiles a record is promoted under.
#[derive(Debug, Clone, PartialEq)]
pub enum Choice {
    /// The one that promotes its kind of record now.
    Now,
    /// The one that did when its job was asked for, of this ingestion unit if one was named.
    Then {
        pinned: Pinned,
        unit: Option<String>,
    },
    /// The one its record was read with.
    Original,
}

impl Choice {
    /// Whose versions it is one of.
    pub fn provider<'a>(&'a self, of: &'a Revision) -> &'a str {
        match self {
            Self::Then { pinned, .. } => &pinned.provider,
            Self::Now | Self::Original => &of.provider,
        }
    }

    /// `requireCatalogPromotionProfileVersionForReapply`, or
    /// `requireReferenceDataPromotionProfileVersionForReapply`. A version of before need not be
    /// active any more.
    pub fn among<'a>(
        &self,
        versions: &'a [Version],
        of: &Revision,
        makes: Makes,
    ) -> Result<&'a Version, Refusal> {
        let (pinned, unit, whose) = match self {
            Self::Now => return promoting(versions, &of.provider, of.kind(), makes),
            Self::Then { pinned, unit } => {
                let whose = "the integration job snapshot".to_owned();
                (pinned.clone(), unit.as_ref(), whose)
            }
            Self::Original => {
                let whose = format!("Source Observation {}", of.id);
                (original(of)?, None, whose)
            }
        };
        let mut found = versions.iter().filter(|version| pinned.is(version));
        let found = found.find(|version| unit.is_none_or(|unit| *unit == version.unit));
        let version = found.ok_or_else(|| {
            let told = format!("{}@{}", pinned.provider, pinned.version);
            let words =
                format!("Catalog provider profile version {told} from {whose} was not found.");
            Refusal::plain(words)
        })?;
        let (provider, [what, promotion]) = (&version.provider, makes.called());
        if !version.can(makes) {
            let words = format!("Provider '{provider}' does not support {what} promotion.");
            return Err(Refusal::plain(words));
        }
        let (own, kind) = (version.kind(), of.kind());
        if own != kind {
            return Err(Refusal::plain(format!(
                "Provider '{provider}' {promotion} mapping '{own}' is not compatible with '{kind}' observations."
            )));
        }
        Ok(version)
    }
}

/// `requireOriginalSourceProfileMarker` of each: the version a record was read with.
fn original(of: &Revision) -> Result<Pinned, Refusal> {
    let marker = |said: &str, label: &str| {
        let marker = js::trim(said);
        if !marker.is_empty() && marker.to_lowercase() != "legacy" {
            return Ok(marker.to_owned());
        }
        Err(Refusal::plain(format!(
            "Source Observation {} is missing original {label} and cannot be reapplied with original-source-profile mode.",
            of.id
        )))
    };
    let key = marker(&of.profile, "source profile key")?;
    let version = marker(&of.profile_version, "source profile version")?;
    marker(&of.mapping_fingerprint, "source mapping fingerprint")?;
    Ok(Pinned {
        provider: of.provider.clone(),
        key: key.to_lowercase(),
        version,
    })
}

/// `requireCatalogPromotionProfileVersion`, or `requireReferenceDataPromotionProfileVersion`: the
/// one version of a provider's profiles that promotes this kind of record now.
pub fn promoting<'a>(
    versions: &'a [Version],
    provider: &str,
    kind: &str,
    makes: Makes,
) -> Result<&'a Version, Refusal> {
    let mut found = versions.iter().filter(|version| {
        same(&version.provider, provider)
            && version.is_current()
            && version.profile["status"] == "active"
            && version.can(makes)
            && version.kind() == kind
    });
    let [what, promotion] = makes.called();
    let version = found.next().ok_or_else(|| {
        let words = format!("Provider '{provider}' does not support {what} promotion.");
        Refusal::plain(words)
    })?;
    if found.next().is_some() {
        return Err(Refusal::plain(format!(
            "Catalog provider '{provider}' has multiple active {promotion} profile units for '{kind}' observations. Select a profileKey or ingestionUnitKey."
        )));
    }
    Ok(version)
}

/// `requirePinnedProfileEligible`: the version a plan was made under, unless it lost its authority
/// in another way than to a later version of itself.
pub fn eligible<'a>(versions: &'a [Version], pinned: &Pinned) -> Result<&'a Version, Refusal> {
    let told = format!("{}@{}", pinned.provider, pinned.version);
    let mut matches = versions.iter().filter(|version| pinned.is(version));
    let (Some(version), None) = (matches.next(), matches.next()) else {
        return Err(Refusal::refused("profile-missing", &told));
    };
    let revoked = || Refusal::refused("profile-revoked", &told);
    if !version.promotes() {
        return Err(revoked());
    }
    let is_superseded = || {
        version.lifecycle == "deprecated"
            && versions.iter().any(|other| {
                !pinned.is(other)
                    && other.promotes_now()
                    && other.kind() == version.kind()
                    && other.competes(version)
            })
    };
    let is_eligible = version.is_current() || is_superseded();
    is_eligible.then_some(version).ok_or_else(revoked)
}

/// `sameKey`
pub fn same(left: &str, right: &str) -> bool {
    small(left) == small(right)
}

pub fn small(key: &str) -> String {
    js::trim(key).to_lowercase()
}

/// `parseCatalogIntegrationUnitKey`
fn check_unit(unit: &str) -> Result<(), Refusal> {
    let segments: Vec<&str> = unit.split(':').collect();
    let told = |of: &str| Refusal::plain(format!("Catalog integration unit key '{unit}' {of}"));
    if ![3, 4].contains(&segments.len()) {
        return Err(told("must have 3 or 4 segments."));
    }
    let is_plain = |part: &str| {
        let mut bytes = part.bytes();
        !part.is_empty() && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    };
    let mut segments = segments.iter().enumerate();
    // An empty purpose counts for none.
    let is_valid =
        segments.all(|(at, one)| (at == 3 && one.is_empty()) || one.split('-').all(is_plain));
    let words = "contains an invalid segment.";
    is_valid.then_some(()).ok_or_else(|| told(words))
}

/// The versions the incumbent has in its code: `catalogProviderIntegrationProfileVersions`.
static REGISTRY: LazyLock<Vec<Value>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../registry.json")).expect("the registry is JSON")
});

/// `getCatalogProviderIntegrationProfileVersion` of a version and key.
pub fn known(pinned: &Pinned) -> Option<&'static Value> {
    let is = |of: &Value, member, wanted: &str| {
        text(of, member).is_some_and(|known| same(known, wanted))
    };
    REGISTRY.iter().find(|of| {
        is(of, "providerKey", &pinned.provider)
            && text(of, "profileVersion") == Some(js::trim(&pinned.version))
            && is(of, "profileKey", &pinned.key)
    })
}

pub fn registry() -> &'static [Value] {
    &REGISTRY
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use serde_json::json;

    pub fn version(key: &str, version: &str) -> Version {
        let row = Row {
            provider: "scrydex".into(),
            key: key.into(),
            version: version.into(),
            unit: "scrydex:pokemon:single-card:source-observation-import".into(),
            lifecycle: "active".into(),
            is_active: true,
            profile: json!({
                "status": "active", "capabilities": ["catalog-item-promotion"],
                "displayName": "Scrydex", "normalizedObservationMapping": { "kind": "pokemon-card" },
            }),
            contract_unit: None,
            seal: "seal".into(),
        };
        Version::read(row).unwrap()
    }

    #[test]
    fn one_version_promotes_a_kind_by_itself() {
        let card = version("cards", "1");
        let of = |versions: &[Version], makes| {
            let found = promoting(versions, " Scrydex", "pokemon-card", makes);
            found.map(|of| of.key.clone()).map_err(|told| told.words)
        };
        let versions = [card.clone()];
        assert_eq!(of(&versions, Makes::Item), Ok("cards".into()));
        let none = "Provider ' Scrydex' does not support Reference Data promotion.";
        assert_eq!(of(&versions, Makes::Set), Err(none.into()));
        let mut old = version("other", "1");
        old.is_active = false;
        assert_eq!(
            of(&[old.clone(), card.clone()], Makes::Item),
            Ok("cards".into())
        );
        old.is_active = true;
        let many = "Catalog provider ' Scrydex' has multiple active promotion profile units for 'pokemon-card' observations. Select a profileKey or ingestionUnitKey.";
        assert_eq!(of(&[old, card], Makes::Item), Err(many.into()));
    }

    #[test]
    fn a_version_of_before_is_gone_by_whatever_became_of_it() {
        let mut old = version("cards", "1");
        old.is_active = false;
        old.lifecycle = "deprecated".into();
        let versions = [version("cards", "2"), old];
        let record = |kind: &str, markers: [&str; 3]| Revision {
            id: "o1".into(),
            provider: "scrydex".into(),
            normalized: Some(Arc::new(json!({ "kind": kind }))),
            profile: markers[0].into(),
            profile_version: markers[1].into(),
            mapping_fingerprint: markers[2].into(),
            ..Revision::default()
        };
        let of = |choice: &Choice, record: &Revision, makes| {
            let found = choice.among(&versions, record, makes);
            found
                .map(|of| of.version.clone())
                .map_err(|told| told.words)
        };
        let card = record("pokemon-card", [" Cards ", " 1 ", "m"]);
        assert_eq!(of(&Choice::Now, &card, Makes::Item), Ok("2".into()));
        assert_eq!(of(&Choice::Original, &card, Makes::Item), Ok("1".into()));
        let then = |version: &str, unit: Option<&str>| Choice::Then {
            pinned: Pinned {
                provider: "scrydex".into(),
                key: "cards".into(),
                version: version.into(),
            },
            unit: unit.map(str::to_owned),
        };
        let unit = versions[1].unit.as_str();
        for unit in [None, Some(unit)] {
            assert_eq!(of(&then("1", unit), &card, Makes::Item), Ok("1".into()));
        }
        let none = "Catalog provider profile version scrydex@1 from the integration job snapshot was not found.";
        let other = then("1", Some("another:unit:key"));
        assert_eq!(of(&other, &card, Makes::Item), Err(none.into()));
        let none =
            "Catalog provider profile version scrydex@3 from Source Observation o1 was not found.";
        let gone = record("pokemon-card", ["cards", "3", "m"]);
        assert_eq!(of(&Choice::Original, &gone, Makes::Item), Err(none.into()));
        for (markers, label) in [
            ([" ", "1", "m"], "source profile key"),
            (["cards", "Legacy", "m"], "source profile version"),
            (["cards", "1", ""], "source mapping fingerprint"),
        ] {
            let words = format!(
                "Source Observation o1 is missing original {label} and cannot be reapplied with original-source-profile mode."
            );
            let lacking = record("pokemon-card", markers);
            assert_eq!(of(&Choice::Original, &lacking, Makes::Item), Err(words));
        }
        let words = "Provider 'scrydex' does not support Reference Data promotion.";
        assert_eq!(of(&then("1", None), &card, Makes::Set), Err(words.into()));
        let words = "Provider 'scrydex' promotion mapping 'pokemon-card' is not compatible with 'other' observations.";
        let other = record("other", ["cards", "1", "m"]);
        assert_eq!(of(&then("1", None), &other, Makes::Item), Err(words.into()));
    }

    #[test]
    fn a_plan_keeps_a_version_only_a_later_one_replaced() {
        let mut old = version("cards", "1");
        let pinned = old.pinned();
        let code = |versions: &[Version]| match eligible(versions, &pinned) {
            Ok(_) => Ok(()),
            Err(told) => Err(told.words),
        };
        assert!(code(std::slice::from_ref(&old)).is_ok());
        old.lifecycle = "deprecated".into();
        old.is_active = false;
        let revoked = "promotion-application-profile-revoked: scrydex@1";
        assert_eq!(code(std::slice::from_ref(&old)).unwrap_err(), revoked);
        let mut new = version("other", "2");
        assert!(code(&[new.clone(), old.clone()]).is_ok());
        new.unit = "scrydex:pokemon:sealed-product".into();
        assert_eq!(code(&[new.clone(), old.clone()]).unwrap_err(), revoked);
        let missing = "promotion-application-profile-missing: scrydex@1";
        assert_eq!(code(&[new]).unwrap_err(), missing);
    }

    #[test]
    fn a_unit_key_has_three_or_four_plain_segments() {
        for good in ["a:b:c", "a-1:b:c:d", "a:b:c:"] {
            assert_eq!(check_unit(good), Ok(()));
        }
        for bad in ["a:b", "a:b:c:d:e", "a::c", "A:b:c", "a:b-:c"] {
            assert!(check_unit(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_registry_names_each_version_once() {
        for of in registry() {
            let pinned = Pinned::read(of);
            assert!(std::ptr::eq(known(&pinned).unwrap(), of));
            check_unit(text(of, "unitKey").unwrap()).unwrap();
        }
    }
}
