//! A sync run: the imports that a planned scope comes to, and which of them it skips.
//! `source-observation-catalog-sync-run-runtime.ts` and `source-observation-settled-sync-units.ts`.
use crate::{
    job::{self, Scope},
    profile::Stored,
    sync,
};
use chase_sets_catalog_admin_item_runner::{Collation, Stop};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::{list, text};
use chase_sets_catalog_sync_scope_planner::{game::cards_line, profile::Profile};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

/// A unit of a plan that imports: `CatalogSyncRunSelectedUnitSnapshot`.
#[derive(Debug, Clone, PartialEq)]
pub struct Selected {
    pub value: Value,
    pub scope: Scope,
}

/// `selectedCatalogSyncRunUnits`
pub fn selected(plan: &Value) -> Result<Vec<Selected>, Stop> {
    let goes = |unit: &&Value| {
        unit["selected"] == true
            && unit["eligibility"] == "eligible"
            && unit["childExecutionScope"].is_object()
    };
    let units = list(plan, "units").iter().filter(goes).map(|unit| {
        let scope = Scope::read(&unit["childExecutionScope"]);
        let mut value = Map::new();
        for member in [
            "providerKey",
            "unitKey",
            "profileKey",
            "profileVersion",
            "displayName",
            "role",
            "requirement",
        ] {
            value.insert(member.to_owned(), unit[member].clone());
        }
        value.insert("childExecutionScope".to_owned(), scope.value());
        if let Some(digest) = text(unit, "profileContentDigest").filter(|of| !of.is_empty()) {
            value.insert("profileContentDigest".to_owned(), digest.into());
        }
        Selected {
            value: value.into(),
            scope,
        }
    });
    let mut units: Vec<_> = units.collect();
    let collation = Collation::new()?;
    units.sort_by(|left, right| collation.compare(left.unit(), right.unit()));
    Ok(units)
}

impl Selected {
    pub fn provider(&self) -> &str {
        text(&self.value, "providerKey").unwrap_or_default()
    }

    pub fn unit(&self) -> &str {
        text(&self.value, "unitKey").unwrap_or_default()
    }

    /// Whether the operator's browser extension has to ask for it, and not the worker.
    pub fn is_for_the_browser(&self) -> bool {
        self.scope.of("execution").is_some()
    }

    /// `catalogSyncProviderConsumesCredits`
    pub fn is_paid(&self) -> bool {
        self.provider().to_lowercase() == "scrydex"
    }

    /// `catalogSyncUnitIsFreeToRepeat`
    pub fn is_free_to_repeat(&self) -> bool {
        !self.is_for_the_browser() && !self.is_paid()
    }

    /// Whether a run may do without this unit's import, given that its scope holds a candidate
    /// with conflicts: `catalogSyncUnitMayBeSkipped`.
    pub fn may_be_skipped(&self, holds_conflicts: bool) -> bool {
        self.scope.of("execution") != Some("extension-set-names")
            && cards_line(self.unit()).is_none()
            && !(holds_conflicts && self.is_free_to_repeat())
    }

    /// Whether what was stored of an import answers for this one: `catalogSyncUnitIsSettled`.
    pub fn is_settled(&self, state: &str, stored: &Value) -> bool {
        const DIGEST: &str = "profileContentDigest";
        let mut wanted = sync::child(&self.value);
        let empty = Map::new();
        let texts = stored.as_object().unwrap_or(&empty).iter();
        let texts = texts.filter(|(_, value)| value.is_string());
        let stored: Map<_, _> = texts.map(|(name, of)| (name.clone(), of.clone())).collect();
        if !stored.contains_key(DIGEST) && wanted.contains_key(DIGEST) {
            // It says nothing of the profile's content, and asking again would cost credits.
            if !self.is_paid() {
                return false;
            }
            wanted.remove(DIGEST);
        }
        state == "settled" && Value::from(stored) == Value::from(wanted)
    }

    /// The keys that the state of this unit may be stored under: `catalogSyncUnitScopeKeys`.
    pub fn keys(&self, scope: &Value) -> Vec<String> {
        let forms = [
            text(scope, "productForm"),
            self.unit().split(':').nth(2),
            None,
        ];
        let languages = [text(scope, "languageCode"), self.scope.of("language"), None];
        let mut keys = Vec::new();
        for form in forms {
            for language in languages {
                let key = scope_key(scope, form, language);
                if !keys.contains(&key) {
                    keys.push(key);
                }
            }
        }
        keys
    }

    /// How the run tells of this unit's import: `CatalogSyncRunChildJobLink`.
    pub fn link(&self, job: Option<&str>, state: &str, error: Option<&str>) -> Value {
        json!({
            "providerKey": self.value["providerKey"],
            "unitKey": self.value["unitKey"],
            "profileKey": self.value["profileKey"],
            "profileVersion": self.value["profileVersion"],
            "displayName": self.value["displayName"],
            "childExecutionScope": self.scope.value(),
            "childJobId": job,
            "syncRunLinkState": state,
            "errorMessage": error,
        })
    }
}

/// The key of a scope, with this form and language in place of its own.
pub fn scope_key(scope: &Value, form: Option<&str>, language: Option<&str>) -> String {
    let reference = |member| text(&scope["reference"], member).unwrap_or_default();
    sync::key(
        text(scope, "productDomain").unwrap_or_default(),
        form,
        language,
        reference("kind"),
        reference("scopeRecordId"),
    )
}

/// What two runs have in common that ask for the same: `catalogSyncRunIdempotencyKey`, and the
/// time of the operator's choice to import again.
pub fn key(context: &Value, scope: &Value, units: &[Selected], again: Option<&str>) -> String {
    let units: Vec<_> = units.iter().map(|unit| &unit.value).collect();
    let all = json!({
        "tenantId": context["tenantId"],
        "forAccountId": context["audit"]["forAccountId"],
        "performedByUserId": context["audit"]["performedByUserId"],
        "scope": scope,
        "selectedUnits": units,
    });
    let key = digest(&all);
    match again {
        Some(again) => format!("{key}:import-again:{again}"),
        None => key,
    }
}

/// The digest of a value, whatever the order of its members.
pub fn digest(value: &Value) -> String {
    let digest = Sha256::digest(js::identity(value));
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `catalogSyncRunFanoutProgress`
pub fn progress(completed: usize, total: usize, status: Option<&str>, phase: &str) -> Value {
    json!({
        "phase": phase,
        "completed": completed,
        "total": total,
        "currentName": null,
        "status": status,
    })
}

/// How a run ends that has asked for all it wants: its status, progress and first refusal.
pub fn ended(links: &[Value], units: usize) -> (&'static str, Value, Option<&str>) {
    let is_refused = |link: &&Value| link["syncRunLinkState"] == "child-enqueue-failed";
    let refused = links.iter().find(is_refused);
    let (status, told) = match refused {
        Some(_) => ("failed", "child-job-failed"),
        None => ("completed", "child-job-enqueued"),
    };
    let progress = progress(links.len(), units, Some(told), status);
    let words = refused.and_then(|link| text(link, "errorMessage"));
    (status, progress, words)
}

/// A stored version as planning reads it.
pub fn planned(stored: &Stored) -> Profile {
    let of = &stored.version;
    Profile {
        unit: of.unit.clone(),
        record: json!({
            "providerKey": of.provider,
            "profileKey": of.key,
            "profileVersion": of.version,
            "lifecycle": of.lifecycle,
            "active": of.is_active,
            "profile": *of.profile,
            "executableMappingContract": stored.contract,
        }),
    }
}

/// What an import keeps of the version it is queued with: `snapshotCatalogProfileVersion`.
pub fn snapshot(stored: &Stored) -> Result<Value, String> {
    let of = &stored.version;
    let connector = &of.profile["connector"];
    let source = match connector.get("sourceRepository") {
        Some(repository) => repository.get("commit"),
        None => connector.get("sourceContractDocument"),
    };
    let maps = |member| stored.contract.get(member).is_some();
    let fingerprint = match maps("sourceObservation") && maps("normalizedObservation") {
        true => Some(stored.contract()?.fingerprint),
        false => None,
    };
    Ok(json!({
        "providerKey": of.provider,
        "profileKey": of.key,
        "profileVersion": of.version,
        "ingestionUnitKey": of.unit,
        "lifecycle": of.lifecycle,
        "connectorKind": connector["kind"],
        "connectorSourceVersion": source,
        "sourceMappingFingerprint": fingerprint,
    }))
}

/// What the import of a unit is queued with.
pub fn payload(scope: &Scope, run: &str, snapshot: &Value) -> Value {
    json!({
        "action": "import",
        "scope": scope.value(),
        "syncRunId": run,
        "profileSnapshot": snapshot,
        "reapplyProfileMode": null,
    })
}

/// Whether an import that is under way asks for the same, by the same version of the profile.
pub fn is_same_import(payload: &Value, scope: &Scope, snapshot: &Value) -> bool {
    let version = |of: &Value| {
        [
            "providerKey",
            "profileKey",
            "profileVersion",
            "ingestionUnitKey",
        ]
        .map(|member| text(of, member).map(str::to_owned))
    };
    Scope::read(&payload["scope"]) == *scope
        && job::mode(payload).is_none()
        && version(&payload["profileSnapshot"]) == version(snapshot)
}
