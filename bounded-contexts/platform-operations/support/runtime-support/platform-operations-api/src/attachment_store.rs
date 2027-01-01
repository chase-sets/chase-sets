//! Keeps the pictures of one upload: `storeSupportEvidenceAttachments` of `support-requests/api/attachments.ts`.
//!
//! Every step is an event of the upload's own stream, stored before anything is asked of the bucket. So the
//! same upload sent again, to either host, goes on where the first one ended, and what it left without a case
//! is found and deleted later.

use crate::{
    NAME,
    attachments::{FAILED, NOT_NOW, OTHER_UPLOAD, Told},
    saying::{MOST, Maker, event},
};
use chase_sets_event_store::{Append, Expected, Pool, StoreError, append, read_to_head};
use chase_sets_object_storage::{Bucket, Fault, Private};
use chase_sets_support_cleanup_locator_runner::{
    command::{Command, Image, staged},
    operation::{Item, Operation, Owner, Status},
};
use chase_sets_support_evidence_pictures::{Drawn, encoder, sha256};
use serde_json::{Value, json};

/// How often what became of a put is stored where others store something at the same time.
const TRIES: usize = 3;

pub struct Storing<'a> {
    pub db: &'a Pool,
    pub bucket: &'a Bucket,
    pub maker: &'a Maker,
    pub owner: Owner,
}

/// An upload as far as it has come.
pub struct Loaded {
    pub operation: Operation,
    version: i64,
}

/// What the bucket has under the key of a picture: `verifyPrivate`.
enum Found {
    Same,
    None,
    Other,
}

impl Storing<'_> {
    /// `attachmentOperationStreamId`
    fn stream(&self) -> String {
        let Owner {
            request, operation, ..
        } = &self.owner;
        format!("support.attachment-operation-{request}-{operation}")
    }

    pub async fn load(&self) -> Result<Loaded, Told> {
        let mut session = self.db.session().await.map_err(|_| FAILED)?;
        let events = read_to_head(&mut session, &self.stream(), MOST).await;
        let events = events.map_err(|_| FAILED)?;
        let is_ours = events.iter().all(|one| {
            one.tenant_id == self.owner.tenant && one.event.for_account_id == self.owner.account
        });
        if !is_ours {
            return Err(OTHER_UPLOAD);
        }
        let mut operation = Operation::ABSENT;
        for one in &events {
            let after = operation.then(&one.event.kind, &one.event.payload);
            operation = after.map_err(|_| FAILED)?;
        }
        let version = events.last().map_or(0, |last| last.event.version);
        Ok(Loaded { operation, version })
    }

    async fn append(&self, loaded: &mut Loaded, command: Command<'_>) -> Result<(), Told> {
        let mut tries = 1;
        loop {
            let decided = loaded.operation.decide(command).map_err(|_| FAILED)?;
            let Some((kind, payload, next)) = decided else {
                return Ok(());
            };
            let appending = Append {
                stream: &self.stream(),
                expected: Expected::Version(loaded.version),
                context: &self.maker.context,
                events: &[event(kind, payload)],
            };
            let mut session = self.db.session().await.map_err(|_| FAILED)?;
            match append(&mut session, appending).await {
                Ok(stored) => {
                    self.maker.commits.record(NAME, &stored);
                    loaded.operation = next;
                    loaded.version += 1;
                    return Ok(());
                }
                // Somebody may ask for a cleanup meanwhile. What became of the put is stored all the same.
                Err(StoreError::Conflict)
                    if matches!(command, Command::Settle { .. }) && tries < TRIES =>
                {
                    drop(session);
                    tries += 1;
                    *loaded = self.load().await?;
                }
                Err(_) => return Err(FAILED),
            }
        }
    }

    /// Its files have to go, and nobody is told of them.
    async fn give_up<T>(&self, loaded: &mut Loaded, why: &'static str) -> Result<T, Told> {
        self.append(loaded, Command::RequireCleanup(why)).await?;
        Err(NOT_NOW)
    }

    async fn look(&self, item: &Item, drawn: &Drawn) -> Result<Found, Told> {
        let found = self.bucket.private_object(&item.key, drawn.bytes.len());
        let Some(object) = found.await.map_err(|_| NOT_NOW)? else {
            return Ok(Found::None);
        };
        // A bucket that does not say what it has is asked again later.
        let kind = object.content_type.filter(|kind| !kind.is_empty());
        let kind = kind.ok_or(NOT_NOW)?;
        let is_same = kind == drawn.kind.name()
            && object.bytes.is_some_and(|bytes| {
                bytes.len() == drawn.bytes.len() && sha256(&bytes) == drawn.sha256
            });
        Ok(if is_same { Found::Same } else { Found::Other })
    }

    /// Whether the picture was put. None where the bucket refused it.
    async fn put(&self, item: &Item, drawn: &Drawn) -> Result<Option<()>, Told> {
        let object = Private {
            key: &item.key,
            bytes: &drawn.bytes,
            content_type: drawn.kind.name(),
        };
        match self.bucket.put_private(object).await {
            Ok(()) => Ok(Some(())),
            Err(Fault::Denied | Fault::Throttled | Fault::Provider) => Ok(None),
            // It may be there. Nothing is settled, and no other put is made until somebody looked.
            Err(Fault::Deadline | Fault::Transport | Fault::Invalid) => Err(NOT_NOW),
        }
    }

    async fn keep(&self, loaded: &mut Loaded, index: usize, drawn: &Drawn) -> Result<(), Told> {
        let manifest = loaded.operation.manifest.as_ref().ok_or(FAILED)?;
        let item = manifest.items.get(index).ok_or(FAILED)?.clone();
        match self.look(&item, drawn).await? {
            Found::Same => return self.append(loaded, Command::Stored(index)).await,
            Found::Other => return self.give_up(loaded, "verification-conflict").await,
            Found::None if item.stored => {
                return self.give_up(loaded, "verification-absent").await;
            }
            Found::None => {}
        }
        let attempt = item.puts() + 1;
        self.append(loaded, Command::Admit { index, attempt })
            .await?;
        let is_completed = self.put(&item, drawn).await?.is_some();
        let settle = Command::Settle {
            index,
            attempt,
            is_completed,
        };
        self.append(loaded, settle).await?;
        if !is_completed {
            return self.give_up(loaded, "put-failed").await;
        }
        match self.look(&item, drawn).await? {
            Found::Same => self.append(loaded, Command::Stored(index)).await,
            Found::None => self.give_up(loaded, "verification-absent").await,
            Found::Other => self.give_up(loaded, "verification-conflict").await,
        }
    }

    /// Keeps all of them, and tells how evidence names them.
    pub async fn store(&self, drawn: &[Drawn]) -> Result<Value, Told> {
        let images = drawn.iter().map(|one| Image {
            sha256: &one.sha256,
            content_type: one.kind.name(),
            length: one.bytes.len(),
        });
        let images: Vec<_> = images.collect();
        let manifest = staged(&self.owner, &encoder(), &images).map_err(|_| FAILED)?;
        let mut loaded = self.load().await?;
        self.append(&mut loaded, Command::Stage(&manifest)).await?;
        if loaded.operation.has_failed_put() {
            return self.give_up(&mut loaded, "put-failed").await;
        }
        for (index, one) in drawn.iter().enumerate() {
            self.keep(&mut loaded, index, one).await?;
        }
        let Loaded { operation, .. } = self.load().await?;
        let is_kept = matches!(
            operation.status,
            Status::Stored | Status::ReferenceClaimed | Status::Referenced
        );
        let kept = operation
            .manifest
            .filter(|kept| is_kept && manifest["manifestFingerprint"] == kept.fingerprint.as_str());
        let kept = kept.ok_or(NOT_NOW)?;
        let told = kept.items.iter().zip(drawn).map(|(item, one)| {
            json!({
                "attachmentId": item.attachment,
                "reference": item.reference,
                "contentType": one.kind.name(),
                "byteSize": one.bytes.len(),
            })
        });
        Ok(json!({ "attachments": told.collect::<Vec<_>>() }))
    }
}
