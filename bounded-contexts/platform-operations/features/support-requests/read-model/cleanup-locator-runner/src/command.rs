//! What an upload does to an attachment operation: `createAttachmentManifest` and the part of
//! `decideAttachmentOperation` that stores files. Claims of evidence and of a cleanup are decided where
//! they are made.

use crate::operation::{
    CLEANUP_REQUIRED, Operation, Outcome, Owner, PROFILE, PUT_ADMITTED, PUT_SETTLED, STAGED,
    STORED, Status, Stop, attachment_id, check, fingerprint, manifest,
};
use serde_json::{Value, json};

/// A picture as it is kept.
#[derive(Debug, Clone, Copy)]
pub struct Image<'a> {
    pub sha256: &'a str,
    pub content_type: &'a str,
    pub length: usize,
}

/// `AttachmentOperationCommand`
#[derive(Debug, Clone, Copy)]
pub enum Command<'a> {
    /// What `staged` made.
    Stage(&'a Value),
    Admit {
        index: usize,
        attempt: usize,
    },
    Settle {
        index: usize,
        attempt: usize,
        is_completed: bool,
    },
    Stored(usize),
    /// Why its files have to go.
    RequireCleanup(&'static str),
}

/// `createAttachmentManifest`. `encoder` says what drew the pictures.
pub fn staged(owner: &Owner, encoder: &Value, images: &[Image<'_>]) -> Result<Value, Stop> {
    let items: Vec<Value> = images
        .iter()
        .enumerate()
        .map(|(index, image)| {
            json!({
                "index": index,
                "attachmentId": attachment_id(owner, index, image.sha256),
                "canonicalSha256": image.sha256,
                "contentType": image.content_type,
                "byteSize": image.length,
            })
        })
        .collect();
    let mut staged = json!({
        "owner": {
            "tenantId": owner.tenant,
            "accountId": owner.account,
            "supportRequestId": owner.request,
            "operationId": owner.operation,
        },
        "profile": PROFILE,
        "encoderFingerprint": encoder,
        "items": items,
    });
    staged["manifestFingerprint"] = json!(fingerprint(&staged));
    manifest(&staged)?;
    Ok(staged)
}

fn is_being_cleaned(status: Status) -> bool {
    use Status::{CleanupClaimed, CleanupRequired, DeletedUnreferenced};
    matches!(
        status,
        CleanupRequired | CleanupClaimed | DeletedUnreferenced
    )
}

impl Operation {
    /// The one event a command makes, and what the operation is after it. None where it is so already.
    pub fn decide(
        &self,
        command: Command<'_>,
    ) -> Result<Option<(&'static str, Value, Self)>, Stop> {
        let item = |index: usize| {
            let items = self.manifest.as_ref().map(|manifest| &manifest.items);
            items.and_then(|items| items.get(index))
        };
        let is_ending = is_being_cleaned(self.status);
        let (kind, data) = match command {
            Command::Stage(staged) => {
                let new = manifest(staged)?;
                if let Some(known) = &self.manifest {
                    check(known.fingerprint == new.fingerprint && !is_ending)?;
                    return Ok(None);
                }
                (STAGED, staged.clone())
            }
            Command::RequireCleanup(reason) => {
                if is_ending {
                    return Ok(None);
                }
                (CLEANUP_REQUIRED, json!({ "reason": reason }))
            }
            Command::Stored(index) => {
                check(!is_ending)?;
                if item(index).is_some_and(|item| item.stored) {
                    return Ok(None);
                }
                (STORED, json!({ "index": index }))
            }
            Command::Admit { index, attempt } => {
                (PUT_ADMITTED, json!({ "index": index, "attempt": attempt }))
            }
            Command::Settle {
                index,
                attempt,
                is_completed,
            } => {
                let (outcome, word) = if is_completed {
                    (Outcome::Completed, "completed")
                } else {
                    (Outcome::Failed, "failed")
                };
                let is_held = matches!(self.status, Status::ReferenceClaimed | Status::Referenced);
                check(!is_held && (!is_ending || self.status == Status::CleanupRequired))?;
                let attempts = item(index).map(|item| &item.attempts);
                let known = attempts.and_then(|attempts| attempts.get(attempt.checked_sub(1)?));
                if known == Some(&outcome) {
                    return Ok(None);
                }
                let data = json!({ "index": index, "attempt": attempt, "outcome": word });
                (PUT_SETTLED, data)
            }
        };
        let next = self.then(kind, &data)?;
        Ok(Some((kind, data, next)))
    }
}
