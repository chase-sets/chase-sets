//! The Support attachment operation as its event history replays it: a port of
//! `replayAttachmentOperation` (`domain/attachment-operation.ts`), kept to what
//! the cleanup locator and the evidence cleanup read. One event the incumbent's
//! `evolve` refuses makes the whole history invalid.
use chase_sets_projection_runner::{Fact, js, time};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

pub const STAGED: &str = "support.attachment-operation.staged";
pub const PUT_ADMITTED: &str = "support.attachment-operation.put-admitted";
pub const PUT_SETTLED: &str = "support.attachment-operation.put-settled";
pub const STORED: &str = "support.attachment-operation.stored";
pub const CLEANUP_REQUIRED: &str = "support.attachment-operation.cleanup-required";
pub const REFERENCE_CLAIMED: &str = "support.attachment-operation.reference-claimed";
pub const REFERENCE_CLAIM_RELEASED: &str = "support.attachment-operation.reference-claim-released";
pub const REFERENCED: &str = "support.attachment-operation.referenced";
pub const CLEANUP_CLAIMED: &str = "support.attachment-operation.cleanup-claimed";
pub const DELETED_UNREFERENCED: &str = "support.attachment-operation.deleted-unreferenced";
pub const CLEANUP_FAILED: &str = "support.attachment-operation.cleanup-failed";

/// `SUPPORT_EVIDENCE_ATTACHMENT_MAX_COUNT`
pub const MAX_COUNT: usize = 5;
/// `SUPPORT_EVIDENCE_ATTACHMENT_MAX_BYTES`
pub const MAX_BYTES: u32 = 10 * 1024 * 1024;
pub(crate) const PROFILE: &str = "support-evidence-raster/v1";
const CLEANUP_REASONS: [&str; 5] = [
    "verification-conflict",
    "verification-absent",
    "put-failed",
    "human-request",
    "abandoned",
];
const FAILURE_REASONS: [&str; 2] = ["delete-failed", "confirm-failed"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    /// The incumbent's replay throws: the locator's state is invalid-history.
    Invalid,
    /// A time in a form this port does not evaluate. The pass stalls rather
    /// than guess which side of the incumbent's check it falls on.
    Time,
}

pub fn check(holds: bool) -> Result<(), Stop> {
    if holds { Ok(()) } else { Err(Stop::Invalid) }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Absent,
    Staged,
    PartiallyStored,
    Stored,
    CleanupRequired,
    ReferenceClaimed,
    Referenced,
    CleanupClaimed,
    DeletedUnreferenced,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Outcome {
    Unsettled,
    Completed,
    Failed,
}

/// Whose files an operation holds. No other operation can hold the same ones:
/// where each is stored derives from all four.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Owner {
    pub tenant: String,
    pub account: String,
    pub request: String,
    pub operation: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Item {
    pub attachment: String,
    /// `createSupportEvidenceAttachmentReference` of the item.
    pub reference: String,
    /// `attachmentStorageKey` of the item (`api/attachments.ts`).
    pub key: String,
    pub stored: bool,
    /// Its put attempts; the first is attempt 1.
    pub(crate) attempts: Vec<Outcome>,
}

impl Item {
    /// How often it was put, settled or not.
    pub fn puts(&self) -> usize {
        self.attempts.len()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Manifest {
    pub owner: Owner,
    pub fingerprint: String,
    pub items: Vec<Item>,
}

impl Manifest {
    /// `attachmentManifestReferences`: what a case's evidence calls the files.
    pub fn references(&self) -> impl Iterator<Item = &str> {
        self.items.iter().map(|item| item.reference.as_str())
    }

    /// Where the files are stored.
    pub fn storage_keys(&self) -> Vec<String> {
        self.items.iter().map(|item| item.key.clone()).collect()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Operation {
    pub status: Status,
    pub manifest: Option<Manifest>,
    /// The evidence of the open reference claim.
    evidence: Option<String>,
    /// How many cleanup claims were made: also the open claim's attempt.
    pub cleanup_attempts: u32,
}

impl Operation {
    /// One nobody began.
    pub const ABSENT: Self = Self {
        status: Status::Absent,
        manifest: None,
        evidence: None,
        cleanup_attempts: 0,
    };

    fn any_attempt(&self, test: impl Fn(Outcome) -> bool) -> bool {
        self.manifest
            .iter()
            .flat_map(|manifest| &manifest.items)
            .flat_map(|item| &item.attempts)
            .any(|outcome| test(*outcome))
    }

    /// `hasUnsettledAttachmentPut`
    pub fn has_unsettled_put(&self) -> bool {
        self.any_attempt(|outcome| outcome == Outcome::Unsettled)
    }

    pub fn has_failed_put(&self) -> bool {
        self.any_attempt(|outcome| outcome == Outcome::Failed)
    }

    /// The operation after one more event. A writer that appends only what this
    /// accepts never leaves a history the replay refuses.
    pub fn then(&self, kind: &str, data: &Value) -> Result<Self, Stop> {
        let mut next = self.clone();
        evolve(&mut next, kind, data)?;
        Ok(next)
    }
}

/// `replayAttachmentOperation`
pub fn replay(history: &[Fact]) -> Result<Operation, Stop> {
    let mut operation = Operation::ABSENT;
    for fact in history {
        evolve(&mut operation, &fact.kind, &fact.payload)?;
    }
    Ok(operation)
}

/// The incumbent's `object`: a JSON object with exactly these keys.
pub fn object<'a>(value: &'a Value, keys: &[&str]) -> Result<&'a Map<String, Value>, Stop> {
    let record = value.as_object().ok_or(Stop::Invalid)?;
    check(record.len() == keys.len() && keys.iter().all(|key| record.contains_key(*key)))?;
    Ok(record)
}

/// A member of an object `object` has checked.
pub fn text<'a>(record: &'a Map<String, Value>, key: &str) -> Result<&'a str, Stop> {
    record.get(key).and_then(Value::as_str).ok_or(Stop::Invalid)
}

/// The member as a JavaScript number, where `1.0` is `1`.
pub fn number(record: &Map<String, Value>, key: &str) -> Result<f64, Stop> {
    record.get(key).and_then(Value::as_f64).ok_or(Stop::Invalid)
}

/// An integer from `least` to `most`.
fn integer(value: f64, least: u32, most: u32) -> Result<u32, Stop> {
    check(value.fract() == 0.0 && value >= f64::from(least) && value <= f64::from(most))?;
    Ok(value as u32)
}

/// `/^[A-Za-z0-9_-]{1,100}$/`
pub fn safe_id(text: &str) -> bool {
    (1..=100).contains(&text.len())
        && text
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// `/^[0-9A-HJKMNP-TV-Z]{26}$/`
pub fn ulid_text(text: &str) -> bool {
    text.len() == 26
        && text.bytes().all(|b| {
            b.is_ascii_digit()
                || (b.is_ascii_uppercase() && !matches!(b, b'I' | b'L' | b'O' | b'U'))
        })
}

/// `parseStrictTypedUlid(value, "sao")`: its time fits 48 bits, so the first
/// character is at most 7.
pub fn operation_id(value: &str) -> bool {
    value
        .strip_prefix("sao_")
        .is_some_and(|body| ulid_text(body) && body.as_bytes()[0] <= b'7')
}

/// `/^[a-f0-9]{64}$/`
fn sha256_text(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

/// `contentTypeExtensions`, for the content types the policy accepts.
fn extension(content_type: &str) -> Option<&'static str> {
    match content_type {
        "image/jpeg" => Some("jpg"),
        "image/png" => Some("png"),
        "image/webp" => Some("webp"),
        _ => None,
    }
}

/// The incumbent's `canonicalJson`: members in UTF-16 key order.
fn canonical_json(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            let items: Vec<String> = items.iter().map(canonical_json).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(record) => {
            let mut keys: Vec<String> = record.keys().cloned().collect();
            js::sort(&mut keys);
            let members: Vec<String> = keys
                .into_iter()
                .map(|key| {
                    let member = canonical_json(&record[&key]);
                    format!("{}:{member}", js::stringify(&Value::String(key)))
                })
                .collect();
            format!("{{{}}}", members.join(","))
        }
        scalar => js::stringify(scalar),
    }
}

fn digest(text: &str) -> [u8; 32] {
    Sha256::digest(text.as_bytes()).into()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `deriveSupportEvidenceAttachmentId`'s unpadded lowercase base32.
fn base32(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
    let mut out = String::new();
    let (mut buffer, mut bits) = (0u32, 0u32);
    for byte in bytes {
        buffer = (buffer << 8) | u32::from(*byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(char::from(ALPHABET[(buffer >> bits) as usize & 31]));
        }
    }
    if bits > 0 {
        out.push(char::from(ALPHABET[(buffer << (5 - bits)) as usize & 31]));
    }
    out
}

/// `deriveSupportEvidenceAttachmentId`
pub(crate) fn attachment_id(owner: &Owner, index: usize, sha256: &str) -> String {
    let Owner {
        tenant,
        account,
        request,
        operation,
    } = owner;
    let tuple = format!(
        "support-evidence-attachment-id/v1\n{tenant}\n{account}\n{request}\n{operation}\n{index}\n{sha256}"
    );
    format!("sea_{}", base32(&digest(&tuple)))
}

/// `manifestFingerprint` of the rest of a manifest.
pub(crate) fn fingerprint(authority: &Value) -> String {
    hex(&digest(&canonical_json(authority)))
}

/// `validateManifest`: the incumbent rebuilds the manifest from the event and
/// compares the two, which holds when each item carries its own index and
/// derived attachment id and the fingerprint is the digest of the rest.
pub(crate) fn manifest(value: &Value) -> Result<Manifest, Stop> {
    let record = object(
        value,
        &[
            "owner",
            "profile",
            "encoderFingerprint",
            "items",
            "manifestFingerprint",
        ],
    )?;
    let ids = object(
        &record["owner"],
        &["tenantId", "accountId", "supportRequestId", "operationId"],
    )?;
    let id = |key: &str, prefix: &str| {
        let id = text(ids, key)?;
        check(id.starts_with(prefix) && safe_id(id))?;
        Ok(id.to_owned())
    };
    let owner = Owner {
        tenant: id("tenantId", "tnt_")?,
        account: id("accountId", "acc_")?,
        request: id("supportRequestId", "sup_")?,
        operation: id("operationId", "sao_")?,
    };
    check(operation_id(&owner.operation))?;

    let encoder = object(
        &record["encoderFingerprint"],
        &["profile", "sharp", "libvips", "platform", "arch", "libc"],
    )?;
    check(text(record, "profile")? == PROFILE && text(encoder, "profile")? == PROFILE)?;
    for value in encoder.values() {
        let value = value.as_str().ok_or(Stop::Invalid)?;
        check((1..=100).contains(&js::length(value)))?;
    }

    let images = record["items"].as_array().ok_or(Stop::Invalid)?;
    check((1..=MAX_COUNT).contains(&images.len()))?;
    let mut items = Vec::new();
    for (index, image) in images.iter().enumerate() {
        let image = object(
            image,
            &[
                "index",
                "attachmentId",
                "canonicalSha256",
                "contentType",
                "byteSize",
            ],
        )?;
        let sha256 = text(image, "canonicalSha256")?;
        check(sha256_text(sha256))?;
        let extension = extension(text(image, "contentType")?).ok_or(Stop::Invalid)?;
        integer(number(image, "byteSize")?, 1, MAX_BYTES)?;
        let id = attachment_id(&owner, index, sha256);
        let request = &owner.request;
        check(number(image, "index")? == index as f64 && text(image, "attachmentId")? == id)?;
        items.push(Item {
            reference: format!("support-attachment:v1:{id}:{sha256}:{extension}"),
            // The incumbent cleans a request id for its path. One that is safe is clean.
            key: format!("support-evidence/{request}/{id}/{sha256}.{extension}"),
            attachment: id,
            stored: false,
            attempts: Vec::new(),
        });
    }

    let authority = json!({
        "owner": record["owner"],
        "profile": record["profile"],
        "encoderFingerprint": record["encoderFingerprint"],
        "items": record["items"],
    });
    let fingerprint = fingerprint(&authority);
    check(text(record, "manifestFingerprint")? == fingerprint)?;
    Ok(Manifest {
        owner,
        fingerprint,
        items,
    })
}

/// `isoInstant` and the incumbent's `toISOString` round trip: a real UTC
/// instant to the millisecond, in the one form JavaScript renders.
fn iso_instant(text: &str) -> bool {
    let b = text.as_bytes();
    let shaped = b.len() == 24
        && b.iter().enumerate().all(|(at, byte)| match at {
            4 | 7 => *byte == b'-',
            10 => *byte == b'T',
            13 | 16 => *byte == b':',
            19 => *byte == b'.',
            23 => *byte == b'Z',
            _ => byte.is_ascii_digit(),
        });
    if !shaped {
        return false;
    }
    let part = |from: usize, to: usize| {
        b[from..to]
            .iter()
            .fold(0i64, |n, digit| n * 10 + i64::from(digit - b'0'))
    };
    let (year, month, day) = (part(0, 4), part(5, 7), part(8, 10));
    (1..=12).contains(&month)
        && (1..=time::days_in_month(year, month)).contains(&day)
        && part(11, 13) <= 23
        && part(14, 16) <= 59
        && part(17, 19) <= 59
}

/// A cleanup binding's revision: `Number.isInteger`, from 1 to 2147483647.
pub fn revision(record: &Map<String, Value>, key: &str) -> Result<u32, Stop> {
    integer(number(record, key)?, 1, i32::MAX as u32)
}

/// `/^[a-z0-9-]{1,64}$/`
pub fn binding_id(text: &str) -> bool {
    (1..=64).contains(&text.len())
        && text
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// The incumbent's `evolve`, one event at a time. Its checks run in no
/// observable order, since every refusal is the same one.
fn evolve(operation: &mut Operation, kind: &str, data: &Value) -> Result<(), Stop> {
    use Status::*;
    let status = operation.status;
    match kind {
        STAGED => {
            check(status == Absent)?;
            operation.manifest = Some(manifest(data)?);
            operation.status = Staged;
            return Ok(());
        }
        REFERENCE_CLAIMED => {
            let data = object(data, &["evidenceId", "attachments", "submittedAt"])?;
            let stored = operation.manifest.as_ref().ok_or(Stop::Invalid)?;
            check(status == Stored && !operation.any_attempt(|o| o != Outcome::Completed))?;
            let evidence = text(data, "evidenceId")?;
            check(safe_id(evidence))?;
            let references: Vec<&str> = stored.references().collect();
            check(data["attachments"] == json!(references))?;
            match time::parse(text(data, "submittedAt")?) {
                time::Parsed::Ms(_) => {}
                time::Parsed::NaN => return Err(Stop::Invalid),
                time::Parsed::Unknown => return Err(Stop::Time),
            }
            operation.evidence = Some(evidence.to_owned());
            operation.status = ReferenceClaimed;
            return Ok(());
        }
        REFERENCE_CLAIM_RELEASED | REFERENCED => {
            let data = object(data, &["evidenceId"])?;
            check(
                status == ReferenceClaimed
                    && Some(text(data, "evidenceId")?) == operation.evidence.as_deref(),
            )?;
            if kind == REFERENCED {
                operation.status = Referenced;
            } else {
                operation.status = Stored;
                operation.evidence = None;
            }
            return Ok(());
        }
        _ => {}
    }
    check(!matches!(
        status,
        ReferenceClaimed | Referenced | DeletedUnreferenced
    ))?;
    match kind {
        CLEANUP_REQUIRED => {
            let data = object(data, &["reason"])?;
            check(
                CLEANUP_REASONS.contains(&text(data, "reason")?)
                    && !matches!(status, CleanupRequired | CleanupClaimed),
            )?;
            operation.status = CleanupRequired;
            return Ok(());
        }
        CLEANUP_CLAIMED => {
            let data = object(
                data,
                &[
                    "attempt",
                    "manifestFingerprint",
                    "bindingId",
                    "bindingRevision",
                    "claimedAt",
                ],
            )?;
            let staged = operation.manifest.as_ref().ok_or(Stop::Invalid)?;
            let attempt = operation.cleanup_attempts + 1;
            check(
                matches!(status, CleanupRequired | CleanupClaimed)
                    && !operation.has_unsettled_put()
                    && number(data, "attempt")? == f64::from(attempt)
                    && text(data, "manifestFingerprint")? == staged.fingerprint
                    && binding_id(text(data, "bindingId")?)
                    && iso_instant(text(data, "claimedAt")?),
            )?;
            revision(data, "bindingRevision")?;
            operation.cleanup_attempts = attempt;
            operation.status = CleanupClaimed;
            return Ok(());
        }
        DELETED_UNREFERENCED | CLEANUP_FAILED => {
            let failed = kind == CLEANUP_FAILED;
            let keys: &[&str] = if failed {
                &["attempt", "reason"]
            } else {
                &["attempt"]
            };
            let data = object(data, keys)?;
            check(
                status == CleanupClaimed
                    && number(data, "attempt")? == f64::from(operation.cleanup_attempts)
                    && (!failed || FAILURE_REASONS.contains(&text(data, "reason")?)),
            )?;
            operation.status = if failed {
                CleanupRequired
            } else {
                DeletedUnreferenced
            };
            return Ok(());
        }
        _ => {}
    }
    // A writer admitted before cleanup was required may still settle; nothing
    // else enters the cleanup phase, and nothing follows a failed put but its
    // cleanup.
    check(match status {
        CleanupClaimed => false,
        CleanupRequired => kind == PUT_SETTLED,
        _ => !operation.any_attempt(|o| o == Outcome::Failed),
    })?;
    let keys: &[&str] = match kind {
        STORED => &["index"],
        PUT_ADMITTED => &["index", "attempt"],
        PUT_SETTLED => &["index", "attempt", "outcome"],
        _ => return Err(Stop::Invalid),
    };
    let data = object(data, keys)?;
    let items = &mut operation.manifest.as_mut().ok_or(Stop::Invalid)?.items;
    let last = items.len() as u32 - 1;
    let item = &mut items[integer(number(data, "index")?, 0, last)? as usize];
    match kind {
        PUT_ADMITTED => {
            check(!item.stored && number(data, "attempt")? == (item.attempts.len() + 1) as f64)?;
            item.attempts.push(Outcome::Unsettled);
        }
        PUT_SETTLED => {
            let attempt = integer(number(data, "attempt")?, 1, item.attempts.len() as u32)?;
            let outcome = match text(data, "outcome")? {
                "completed" => Outcome::Completed,
                "failed" => Outcome::Failed,
                _ => return Err(Stop::Invalid),
            };
            let settled = &mut item.attempts[attempt as usize - 1];
            check(*settled == Outcome::Unsettled)?;
            *settled = outcome;
        }
        _ => {
            check(!item.stored)?;
            item.stored = true;
            operation.status = if items.iter().all(|item| item.stored) {
                Stored
            } else {
                PartiallyStored
            };
        }
    }
    Ok(())
}
