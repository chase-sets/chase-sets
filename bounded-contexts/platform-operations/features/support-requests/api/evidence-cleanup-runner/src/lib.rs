//! Platform Operations' `support-evidence-operation-cleanup` as a leased job: it deletes the
//! files that were uploaded as evidence for a support case and that the case does not name,
//! and records them as deleted once the bucket says they are gone. It runs only where an
//! operator's binding allows it. See the README for what differs from the incumbent.
use chase_sets_projection_runner::{Fact, js};
use chase_sets_support_cleanup_locator_runner::{
    ABANDONMENT_MS, PUT_GRACE_MS,
    operation::{
        Manifest, Operation, Owner, PUT_ADMITTED, Status, Stop, binding_id, check, number, object,
        replay, revision, safe_id, text,
    },
    recorded,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// `SUPPORT_EVIDENCE_CLEANUP_BINDING_STREAM`, and the one event it holds.
pub const RECEIPTS: &str = "support.evidence-cleanup-binding";
pub const RECEIPT: &str = "support.evidence-cleanup-binding.recorded";
/// `EVIDENCE_ACCESS_EVENT`
pub const ACCESS: &str = "support.evidence-access-attempt-recorded";
/// The only event of a case that names files.
pub const EVIDENCE: &str = "support.support-request.evidence-submitted";
/// Whom the incumbent's cleanup records as acting.
pub const USER: &str = "usr_support_evidence_cleanup";
pub const ACCOUNT: &str = "acc_support_evidence_cleanup";

/// The longest declaration of a binding, in bytes.
const LONGEST: usize = 1024;
/// The most receipts the incumbent reads.
const MOST_RECEIPTS: usize = 10_000;
const ENVIRONMENTS: [&str; 7] = [
    "dev",
    "local",
    "remote-dev",
    "test",
    "preview",
    "staging",
    "production",
];

/// The deployment a binding must be declared for.
#[derive(Debug, Clone, Copy)]
pub struct Scope<'a> {
    pub environment: &'a str,
    /// `CHASE_SETS_DEPLOYMENT_INSTANCE`
    pub instance: Option<&'a str>,
    /// `CHASE_SETS_IMPLEMENTATION_SHA`
    pub implementation: Option<&'a str>,
}

/// Why this deployment may not delete anything.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Denied {
    Absent,
    Invalid,
    Inactive,
}

impl Denied {
    /// The incumbent's diagnostic.
    pub fn code(self) -> &'static str {
        match self {
            Self::Absent => "binding_absent",
            Self::Invalid => "binding_invalid",
            Self::Inactive => "binding_inactive",
        }
    }
}

/// An operator's permission for one deployment to delete evidence files. Only `parse` makes
/// one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Binding {
    id: String,
    revision: u32,
    /// Of all it declares.
    digest: String,
    implementation: String,
}

impl Binding {
    /// `parseSupportEvidenceCleanupBinding` of `SUPPORT_EVIDENCE_CLEANUP_BINDING_JSON`.
    pub fn parse(raw: Option<&str>, scope: Scope<'_>) -> Result<Self, Denied> {
        let raw = raw.filter(|raw| !raw.is_empty()).ok_or(Denied::Absent)?;
        match Self::declared(raw, scope) {
            Ok((binding, true)) => Ok(binding),
            Ok((_, false)) => Err(Denied::Inactive),
            Err(_) => Err(Denied::Invalid),
        }
    }

    /// What is declared for `scope`, and whether it is active.
    fn declared(raw: &str, scope: Scope<'_>) -> Result<(Self, bool), Stop> {
        let environment = scope.environment;
        let instance = scope.instance.unwrap_or_default();
        let implementation = scope.implementation.unwrap_or_default();
        check(raw.len() <= LONGEST && deployment_instance(instance) && hex(implementation, 40))?;
        let value: Value = serde_json::from_str(raw).map_err(|_| Stop::Invalid)?;
        let declared = object(
            &value,
            &[
                "version",
                "environment",
                "deploymentInstance",
                "bindingId",
                "revision",
                "active",
            ],
        )?;
        let id = text(declared, "bindingId")?;
        let revision = revision(declared, "revision")?;
        let active = declared["active"].as_bool().ok_or(Stop::Invalid)?;
        check(
            number(declared, "version")? == 1.0
                && ENVIRONMENTS.contains(&environment)
                && text(declared, "environment")? == environment
                && text(declared, "deploymentInstance")? == instance
                && binding_id(id),
        )?;
        let effective = format!(
            r#"{{"version":1,"environment":"{environment}","deploymentInstance":{},"bindingId":"{id}","revision":{revision},"active":true}}"#,
            js::stringify(&json!(instance)),
        );
        let digest = Sha256::digest(effective);
        let digest: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        let binding = Self {
            id: id.to_owned(),
            revision,
            digest: format!("sha256:{digest}"),
            implementation: implementation.to_owned(),
        };
        Ok((binding, active))
    }

    /// The receipt a deployment leaves before it deletes anything under its binding.
    pub fn receipt(&self) -> Value {
        json!({
            "bindingId": self.id,
            "revision": self.revision,
            "configDigest": self.digest,
            "implementationSha": self.implementation,
        })
    }

    /// `recordService`: that this service is about to read a case. None for a tenant whose
    /// record could not be read back.
    pub fn access(&self, tenant: &str, ids: [&str; 2], at: &str) -> Option<Value> {
        let [attempt, correlation] = ids;
        let body = tenant.strip_prefix("tnt_")?;
        (body.len() <= 80 && safe_id(body)).then(|| {
            json!({
                "attemptId": attempt,
                "action": "cleanup-audit-read",
                "decision": "allowed",
                "reason": "cleanup-binding",
                "tenantId": tenant,
                "userId": null,
                "accountId": null,
                "membershipId": null,
                "participation": "service",
                "assignmentId": null,
                "assignmentVersion": null,
                "correlationId": correlation,
                "at": at,
                "serviceBinding": { "bindingId": self.id, "revision": self.revision },
            })
        })
    }

    /// The claim on an operation's files, after which nothing can come to name them.
    pub fn claim(&self, operation: &Operation, manifest: &Manifest, at: &str) -> Value {
        json!({
            "attempt": operation.cleanup_attempts + 1,
            "manifestFingerprint": manifest.fingerprint,
            "bindingId": self.id,
            "bindingRevision": self.revision,
            "claimedAt": at,
        })
    }
}

/// `validInstance`: the name of the tuple and two DNS labels, as `JSON.stringify` writes them.
fn deployment_instance(text: &str) -> bool {
    let label = |text: &str| {
        let edge = |byte: Option<u8>| byte.is_some_and(|byte| byte != b'-');
        text.len() <= 63
            && edge(text.bytes().next())
            && edge(text.bytes().last())
            && text
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    text.strip_prefix(r#"["support-deployment-instance/v1",""#)
        .and_then(|rest| rest.strip_suffix(r#""]"#))
        .and_then(|rest| rest.split_once(r#"",""#))
        .is_some_and(|(first, second)| label(first) && label(second))
}

/// So many digits, in lower case.
fn hex(text: &str, length: usize) -> bool {
    text.len() == length
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

/// What the receipts say of a binding.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Standing {
    /// The last one is its own.
    Current,
    /// It is newer than every one of them, and has to leave its own before it acts.
    New,
    /// A later binding has replaced it.
    Superseded,
}

/// What `createSupportEvidenceCleanupBindingReceipt` makes of the receipts so far. An error
/// for a history it refuses, and for a revision that was declared twice and not alike.
pub fn standing(binding: &Binding, receipts: &[Fact]) -> Result<Standing, Stop> {
    check(receipts.len() <= MOST_RECEIPTS)?;
    let mut last: Option<(u32, &str, &str)> = None;
    for fact in receipts {
        let receipt = receipt(fact)?;
        check(last.is_none_or(|(revision, ..)| receipt.0 > revision))?;
        last = Some(receipt);
    }
    let Some((revision, id, digest)) = last else {
        return Ok(Standing::New);
    };
    Ok(match revision.cmp(&binding.revision) {
        Ordering::Less => Standing::New,
        Ordering::Equal => {
            check(id == binding.id && digest == binding.digest)?;
            Standing::Current
        }
        Ordering::Greater => Standing::Superseded,
    })
}

/// A receipt's revision, binding and digest.
fn receipt(fact: &Fact) -> Result<(u32, &str, &str), Stop> {
    check(fact.kind == RECEIPT)?;
    let receipt = object(
        &fact.payload,
        &["bindingId", "revision", "configDigest", "implementationSha"],
    )?;
    let id = text(receipt, "bindingId")?;
    let digest = text(receipt, "configDigest")?;
    check(
        binding_id(id)
            && digest.strip_prefix("sha256:").is_some_and(|d| hex(d, 64))
            && hex(text(receipt, "implementationSha")?, 40),
    )?;
    Ok((revision(receipt, "revision")?, id, digest))
}

/// An operation whose files may go, unless its case names them.
#[derive(Debug, PartialEq, Eq)]
pub struct Due {
    pub operation: Operation,
    pub manifest: Manifest,
    /// Nobody has asked for the cleanup, which has to be recorded first.
    pub abandoned: bool,
}

/// What `cleanOne` decides from the operation alone. None while its files stay: they are
/// somebody's evidence, may still be on their way, or are deleted already. An error for a
/// history that does not say so beyond doubt, or that is not `owner`'s.
pub fn due(history: &[Fact], owner: &Owner, now: i64) -> Result<Option<Due>, Stop> {
    let operation = replay(history)?;
    let manifest = operation.manifest.clone().ok_or(Stop::Invalid)?;
    check(manifest.owner == *owner)?;
    let abandoned = match operation.status {
        Status::Staged | Status::PartiallyStored | Status::Stored => true,
        Status::CleanupRequired | Status::CleanupClaimed => false,
        _ => return Ok(None),
    };
    let last = history.last().ok_or(Stop::Invalid)?;
    let put = history.iter().rfind(|fact| fact.kind == PUT_ADMITTED);
    let put = put.map(recorded).transpose()?;
    if operation.has_unsettled_put()
        || put.is_some_and(|at| now < at + PUT_GRACE_MS)
        || (abandoned && now < recorded(last)? + ABANDONMENT_MS)
    {
        return Ok(None);
    }
    Ok(Some(Due {
        operation,
        manifest,
        abandoned,
    }))
}

/// Whether the evidence of a case names any of these files. An error if some of it cannot be
/// read.
pub fn refers(case: &[Fact], manifest: &Manifest) -> Result<bool, Stop> {
    let mut named = false;
    for fact in case.iter().filter(|fact| fact.kind == EVIDENCE) {
        let attachments = &fact.payload["evidence"]["attachments"];
        for attachment in attachments.as_array().ok_or(Stop::Invalid)? {
            let attachment = attachment.as_str().ok_or(Stop::Invalid)?;
            named |= manifest.references().any(|file| file == attachment);
        }
    }
    Ok(named)
}
