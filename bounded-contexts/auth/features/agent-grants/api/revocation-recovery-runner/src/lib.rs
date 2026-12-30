//! Auth's `auth.agent-grant-revocation-recovery` as a leased job: it takes each revoked
//! agent grant through the steps that end its access and records every one, so that a
//! revocation cut short is finished. Nothing here gives access back. See the README for
//! what differs from the incumbent.
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

#[cfg(feature = "native-postgres")]
pub mod closing;
pub mod epoch;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// The stream whose one event turns recovery on (`streamId` of revocation-release.ts).
pub const RELEASE: &str = "identity.agent-grant-revocation-release-v1";
pub(crate) const ACTIVATED: &str = "identity.agent-grant-revocation-release.activated";
pub const PUBLISHED: &str = "payments.checkout-affordances-published";
pub(crate) const CLEANED: &str = "payments.agent-grant-cleanup.completed";
/// `adoptionContext`.
pub(crate) const ADOPTED_FOR: (&str, &str) = ("tnt_identity", "usr_identity_revocation_adoption");
/// The most grants one delivery may name (`withActiveGrants`).
pub(crate) const GRANTS: usize = 500;
/// The most a reason may hold, in UTF-16 units (`MAX_REASON_LENGTH`).
pub(crate) const REASON: usize = 128;
/// The most one event may hold (`EVENT_STORE_MAX_PAYLOAD_BYTES`).
pub(crate) const EVENT: usize = 64 * 1024;
/// The most of it that the methods in every part of a list may take
/// (`KEPT_METHODS_MAX_BYTES`).
pub(crate) const KEPT: usize = 48 * 1024;
/// What a grant must allow for order updates to be sent under it.
pub const READS_ORDERS: &str = "dev.ucp.shopping.order:read";

/// What is stored is not what the incumbent writes, or a step does not follow from it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refused;

/// How far a revocation has come (`REVOCATION_PHASES`). Each is one event of its stream,
/// in this order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Phase {
    Admitted,
    /// Identity shows the grant as revoked.
    IdentityTerminal,
    /// Payments removed the payment methods saved under it.
    PaymentsTerminal,
    /// Auth ended the webhook deliveries that waited for it alone.
    WebhookExcluded,
    Completed,
}

impl Phase {
    pub(crate) const ALL: [Self; 5] = [
        Self::Admitted,
        Self::IdentityTerminal,
        Self::PaymentsTerminal,
        Self::WebhookExcluded,
        Self::Completed,
    ];

    /// None once the revocation is complete.
    pub fn next(self) -> Option<Self> {
        Self::ALL.get(self as usize + 1).copied()
    }

    /// The type of the event that records it.
    pub fn kind(self) -> &'static str {
        match self {
            Self::Admitted => "identity.agent-grant-revocation.admitted",
            Self::IdentityTerminal => "identity.agent-grant-revocation.identity-terminal",
            Self::PaymentsTerminal => "identity.agent-grant-revocation.payments-terminal",
            Self::WebhookExcluded => "identity.agent-grant-revocation.webhook-excluded",
            Self::Completed => "identity.agent-grant-revocation.completed",
        }
    }
}

/// One event of a stream, with whom it was recorded for.
#[derive(Debug, Clone, PartialEq)]
pub struct Stored {
    pub version: i64,
    pub kind: String,
    pub payload: Value,
    pub tenant: String,
    pub user: String,
    pub account: String,
}

/// A grant's revocation as its own stream tells it (`RevocationState`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Revocation {
    pub account: String,
    pub grant: String,
    pub operation: String,
    pub revoked_at: String,
    pub reason: Option<String>,
    /// Who asked for it: a session, a token, or nobody known when it was adopted.
    pub provenance: String,
    pub phase: Phase,
    /// Whom its first event was recorded for, as each later one is.
    pub tenant: String,
    pub user: String,
}

impl Revocation {
    /// `parseRevocationHistory`, with the account and tenant of every event as `load`
    /// checks them. None for a stream without events.
    pub fn read(history: &[Stored], account: &str, grant: &str) -> Result<Option<Self>, Refused> {
        let Some(first) = history.first() else {
            return Ok(None);
        };
        let mut phase = Phase::Admitted;
        for (at, event) in history.iter().enumerate() {
            phase = *Phase::ALL.get(at).ok_or(Refused)?;
            // Every event repeats the first one's payload.
            if event.version != phase as i64 + 1
                || event.kind != phase.kind()
                || event.payload != first.payload
                || event.account != account
                || event.tenant != first.tenant
            {
                return Err(Refused);
            }
        }
        let of = &first.payload;
        let text = |field: &str| of[field].as_str().map(str::to_owned).ok_or(Refused);
        let found = Self {
            account: text("accountId")?,
            grant: text("grantId")?,
            operation: text("operationId")?,
            revoked_at: text("revokedAt")?,
            reason: match &of["reason"] {
                Value::Null => None,
                _ => Some(text("reason")?),
            },
            provenance: text("provenance")?,
            phase,
            tenant: first.tenant.clone(),
            user: first.user.clone(),
        };
        // The payload it would write holds the fields the incumbent requires and no other.
        let whole = *of == found.payload() && found.account == account && found.grant == grant;
        (whole && found.valid())
            .then_some(Some(found))
            .ok_or(Refused)
    }

    /// The revocation of a grant that Identity shows as revoked and no stream tells of
    /// (`pending`). `operation` is a new UUID.
    pub fn adopt(
        account: &str,
        grant: &str,
        operation: String,
        revoked_at: String,
        reason: Option<String>,
    ) -> Result<Self, Refused> {
        let adopted = Self {
            account: account.into(),
            grant: grant.into(),
            operation,
            revoked_at,
            reason: reason.as_deref().and_then(adopted_reason),
            provenance: "adoption".into(),
            phase: Phase::Admitted,
            tenant: ADOPTED_FOR.0.into(),
            user: ADOPTED_FOR.1.into(),
        };
        adopted.valid().then_some(adopted).ok_or(Refused)
    }

    fn valid(&self) -> bool {
        let reason = self.reason.as_deref().map(js::length);
        uuid(&self.operation)
            && instant(&self.revoked_at)
            && ["session", "token", "adoption"].contains(&&*self.provenance)
            && reason.is_none_or(|length| (1..=REASON).contains(&length))
    }

    /// What each of its events holds (`RevocationOwner`).
    pub fn payload(&self) -> Value {
        json!({
            "operationId": self.operation,
            "accountId": self.account,
            "grantId": self.grant,
            "revokedAt": self.revoked_at,
            "reason": self.reason,
            "provenance": self.provenance,
        })
    }

    /// Its stream (`ownerStream`).
    pub fn stream(&self) -> String {
        stream(&digest(&self.account, &self.grant))
    }

    /// The stream that tells whether Payments removed its payment methods.
    pub fn cleanup_stream(&self) -> String {
        let digest = digest(&self.account, &self.grant);
        format!("payments.agent-grant-cleanup-{digest}")
    }

    /// What Payments records once it did.
    pub fn cleanup(&self) -> Value {
        json!({
            "accountId": self.account,
            "agentGrantId": self.grant,
            "revokedAt": self.revoked_at,
            "operationId": self.operation,
        })
    }

    /// Whether Payments recorded that for this very revocation (`completed`).
    pub fn cleaned(&self, history: &[Stored]) -> Result<bool, Refused> {
        if self.tenant.is_empty() || self.user.is_empty() {
            return Err(Refused);
        }
        let event = match history {
            [] => return Ok(false),
            [event] => event,
            _ => return Err(Refused),
        };
        let own = event.version == 1
            && event.kind == CLEANED
            && event.payload == self.cleanup()
            && event.tenant == self.tenant
            && event.account == self.account;
        own.then_some(true).ok_or(Refused)
    }
}

/// The reason an adopted revocation records (`adoptedRevocationReason`). A grant may hold
/// any text, so a blank one is recorded as none and a longer one is cut to what a record
/// may hold, never inside a character.
pub fn adopted_reason(held: &str) -> Option<String> {
    if js::trim(held).is_empty() {
        return None;
    }
    let mut units = 0;
    let fits = |c: &char| {
        units += c.len_utf16();
        units <= REASON
    };
    Some(held.chars().take_while(fits).collect())
}

/// What names a grant's streams: a hash, so that neither id is read from a name or a log.
pub fn digest(account: &str, grant: &str) -> String {
    hash(&[&js::stringify(&json!([account, grant]))])
}

/// The revocation stream with that digest.
pub fn stream(digest: &str) -> String {
    format!("identity.agent-grant-revocation-{digest}")
}

/// Whether recovery is turned on (`isActivated`). Anything but its one event with a proof
/// that holds is refused.
pub fn activated(history: &[Stored]) -> Result<bool, Refused> {
    let event = match history {
        [] => return Ok(false),
        [event] => event,
        _ => return Err(Refused),
    };
    let of = &event.payload;
    let fields = [
        "proof",
        "proofDigest",
        "reconciledDormantRequests",
        "supportVersion",
    ];
    let proof = &of["proof"];
    let holds = event.version == 1
        && event.kind == ACTIVATED
        && has_only(of, &fields)
        && whole(&of["supportVersion"]) == Some(1)
        && whole(&of["reconciledDormantRequests"]).is_some()
        && proven(proof)
        && of["proofDigest"] == hash(&[&js::identity(proof)]);
    holds.then_some(true).ok_or(Refused)
}

/// `assertRevocationActivationProof` of a proof as of the moment it was captured.
fn proven(proof: &Value) -> bool {
    let text = |of: &Value, field: &str| of[field].as_str().unwrap_or_default().to_owned();
    let list = |field: &str| proof[field].as_array().map(Vec::as_slice).unwrap_or(&[]);
    let (commit, image) = (text(proof, "releaseCommit"), text(proof, "imageDigest"));
    let named = |of: &str, most: usize, also: &[u8]| {
        (1..=most).contains(&of.len())
            && of
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || also.contains(&b))
    };
    let hex = |of: &str, length: usize| {
        of.len() == length && of.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    };
    let (expected, replicas) = (list("expectedReplicas"), list("replicas"));
    let distinct = |of: &[Value]| {
        let texts = of.iter().filter_map(Value::as_str);
        texts
            .filter(|id| (1..=256).contains(&js::length(id)))
            .map(str::to_owned)
            .collect::<HashSet<_>>()
    };
    let each = |field: &str| {
        replicas
            .iter()
            .map(|r| r[field].clone())
            .collect::<Vec<_>>()
    };
    let (ids, uids) = (distinct(expected), distinct(&each("uid")));
    let role = |role: &str| replicas.iter().any(|replica| replica["role"] == role);
    has_only(
        proof,
        &[
            "capturedAt",
            "environment",
            "evidenceId",
            "expectedReplicas",
            "fenceId",
            "imageDigest",
            "namespace",
            "releaseCommit",
            "replicas",
        ],
    ) && ["staging", "production"].contains(&&*text(proof, "environment"))
        && ["namespace", "evidenceId", "fenceId"]
            .iter()
            .all(|field| named(&text(proof, field), 256, b"_.:/-"))
        && hex(&commit, 40)
        && image.strip_prefix("sha256:").is_some_and(|of| hex(of, 64))
        && instant(&text(proof, "capturedAt"))
        && (1..=500).contains(&expected.len())
        && ids.len() == expected.len()
        // As many replicas as expected, no id twice and none that was not expected.
        && replicas.len() == expected.len()
        && ids == distinct(&each("id"))
        && uids.len() == replicas.len()
        && role("platform-api")
        && role("platform-worker")
        && replicas.iter().all(|replica| {
            has_only(
                replica,
                &["commit", "digest", "id", "role", "supportVersion", "uid"],
            ) && named(&text(replica, "uid"), 128, b"-")
                && ["platform-api", "platform-worker"].contains(&&*text(replica, "role"))
                && whole(&replica["supportVersion"]) == Some(1)
                && replica["commit"] == commit
                && replica["digest"] == image
        })
        && js::stringify(proof).len() <= 64 * 1024
}

/// The grants a delivery was queued for. None for one that may not go out: it names no
/// grants, one of them twice, or more than a delivery may.
pub fn queued_for(grants: Option<&Value>) -> Option<Vec<&str>> {
    let ids: Vec<&str> = grants?
        .as_array()?
        .iter()
        .map(Value::as_str)
        .collect::<Option<_>>()?;
    let distinct: HashSet<_> = ids.iter().collect();
    ((1..=GRANTS).contains(&ids.len()) && distinct.len() == ids.len()).then_some(ids)
}

/// Whether a waiting delivery to `client` may still go out: one of its grants is among
/// the `active`, each a client and a grant.
pub fn permitted(grants: Option<&Value>, client: &str, active: &HashSet<(String, String)>) -> bool {
    queued_for(grants).is_some_and(|ids| {
        ids.iter()
            .any(|id| active.contains(&(client.to_owned(), (*id).to_owned())))
    })
}

/// A saved payment method as checkout is told of it (`mapCheckoutAffordanceInstrument`),
/// from its row as node-postgres renders it.
pub fn affordance(row: &Map<String, Value>) -> Value {
    let field = |name: &str| row.get(name).cloned().unwrap_or_default();
    let text = |name: &str| row.get(name).and_then(Value::as_str).unwrap_or_default();
    let (category, fingerprint) = (
        text("payment_method_category"),
        text("provider_fingerprint"),
    );
    let cluster = (!fingerprint.is_empty() && category != "platform-credit").then(|| {
        let of = format!("{}:{category}:{fingerprint}", text("provider"));
        format!("instrument:{}", hash(&[&of]))
    });
    let named = |name: &str| !js::trim(text(name)).is_empty();
    json!({
        "instrumentId": field("instrument_id"),
        "paymentMethodCategory": category,
        "instrumentRiskClusterKey": cluster,
        "displayLabel": field("display_label"),
        "confirmationExperience": field("confirmation_experience"),
        "readiness": field("readiness"),
        "checkoutEligible": text("readiness") == "ready"
            && named("provider_customer_reference")
            && named("provider_reference"),
        "isDefault": field("is_default"),
        "removedAt": field("removed_at"),
        "createdAt": field("created_at"),
        "updatedAt": field("updated_at"),
    })
}

/// The payloads that tell checkout of an account's methods, in the order to append them
/// (`checkoutAffordancePayloads`). A list that fits in one event is one payload.
///
/// Otherwise every payload begins with the same methods: those that are not removed, in
/// their order, as far as there is room for them. Each of the others is in one payload.
/// Readers replace an account's methods with each event's list, so the first stay in
/// place throughout. Only a method that is too large by itself makes a payload the event
/// store refuses.
pub fn affordances(account: &str, methods: Vec<Value>, published_at: &str) -> Vec<Value> {
    let payload = |methods: &[&Value]| {
        json!({
            "accountId": account,
            "savedCheckoutInstruments": methods,
            "publishedAt": published_at,
        })
    };
    let bytes = |value: &Value| js::stringify(value).len();
    let whole = payload(&methods.iter().collect::<Vec<_>>());
    if bytes(&whole) <= EVENT {
        return vec![whole];
    }
    let available = EVENT.saturating_sub(bytes(&payload(&[])));
    // Each is counted with the comma that separates it from the next.
    let sized: Vec<_> = methods.iter().map(|of| (of, bytes(of) + 1)).collect();
    let largest = sized.iter().map(|(_, bytes)| *bytes).max().unwrap_or(0);
    // What is kept leaves room for the largest of the others.
    let room = available.saturating_sub(largest).min(KEPT);
    let (mut kept, mut kept_bytes, mut others) = (Vec::new(), 0, Vec::new());
    for (method, bytes) in sized {
        if method["readiness"] != "removed" && kept_bytes + bytes <= room {
            kept.push(method);
            kept_bytes += bytes;
        } else {
            others.push((method, bytes));
        }
    }
    let (mut parts, mut taken) = (Vec::<Vec<&Value>>::new(), 0);
    for (method, bytes) in others {
        match parts.last_mut() {
            Some(part) if taken + bytes <= available => part.push(method),
            _ => {
                parts.push([&*kept, &[method]].concat());
                taken = kept_bytes;
            }
        }
        taken += bytes;
    }
    parts.iter().map(|part| payload(part)).collect()
}

/// The hex SHA-256 of the parts put together.
pub(crate) fn hash(parts: &[&str]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update(part);
    }
    let bytes = hash.finalize();
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A whole number from zero that JavaScript holds exactly.
pub(crate) fn whole(value: &Value) -> Option<u64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&number))
        .then_some(number as u64)
}

fn has_only(of: &Value, fields: &[&str]) -> bool {
    of.as_object().is_some_and(|of| {
        of.len() == fields.len() && fields.iter().all(|field| of.contains_key(*field))
    })
}

/// A time exactly as `toISOString` writes it.
fn instant(text: &str) -> bool {
    matches!(time::parse(text), Parsed::Ms(ms) if time::iso(ms).as_deref() == Some(text))
}

/// The incumbent's `UUID` pattern.
fn uuid(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(at, b)| match at {
            8 | 13 | 18 | 23 => b == b'-',
            14 => (b'1'..=b'8').contains(&b),
            19 => matches!(b.to_ascii_lowercase(), b'8' | b'9' | b'a' | b'b'),
            _ => b.is_ascii_hexdigit(),
        })
}
