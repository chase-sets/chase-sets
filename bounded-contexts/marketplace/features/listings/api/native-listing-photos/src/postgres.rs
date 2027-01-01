//! A seller's drafts as Marketplace's events tell them, and a photo that goes into one:
//! `readDraftPhotos` and `addDraftPhoto` of `api/draft-photos.ts`.
use crate::{
    CONTENT_TYPES,
    draft::{Draft, IsCard, Outcome},
    limits::{KEY, Limits},
    photos, sha256,
    studio::{Miss, Studio},
};
use chase_sets_projection_runner::postgres::{
    Error, Handler,
    append::{Context, Decided, now},
    steps::Steps,
};
use serde_json::json;
use std::collections::HashMap;

pub const MARKETPLACE: &str = "marketplace";
/// How often a photo is recorded anew when the draft changed meanwhile, as in the incumbent's
/// `decidedAgainOnConflict`.
const TRIES: u32 = 5;

/// A photo as it came, for a draft of `account`.
#[derive(Clone, Copy)]
pub struct Given<'a> {
    pub account: &'a str,
    pub listing: &'a str,
    pub body: &'a [u8],
    pub content_type: &'a str,
    pub is_card: Option<IsCard<'a>>,
}

/// Why it is not known what became of a photo.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    Database(Error),
    /// It was not made or not kept. The draft is as it was.
    Studio(Miss),
}

impl From<Error> for Fault {
    fn from(error: Error) -> Self {
        Self::Database(error)
    }
}

impl From<Miss> for Fault {
    fn from(miss: Miss) -> Self {
        Self::Studio(miss)
    }
}

/// The stream of a listing.
pub fn stream(listing: &str) -> String {
    format!("marketplace.listing-{listing}")
}

async fn limits(handler: &Handler<'_>) -> Result<Limits, Error> {
    let document = handler.active_policy(KEY, &now()?).await?;
    Limits::read(document.as_ref()).ok_or(Error::State)
}

/// The listing, where it is this seller's own.
pub async fn draft(
    handler: &Handler<'_>,
    listing: &str,
    account: &str,
) -> Result<Option<Draft>, Error> {
    let history = handler.target_stream(&stream(listing)).await?;
    Draft::read(&history, listing, account).map_err(|_| Error::State)
}

/// The seller's own listings among these, and what the policy says of their photos.
pub async fn read(
    steps: &mut Steps<'_>,
    account: &str,
    listings: &[&str],
) -> Result<(Limits, HashMap<String, Draft>), Error> {
    steps
        .on(MARKETPLACE, async |handler| {
            drafts(handler, account, listings).await
        })
        .await
}

/// [`read`] in a transaction of Marketplace that its caller has.
pub async fn drafts(
    handler: &Handler<'_>,
    account: &str,
    listings: &[&str],
) -> Result<(Limits, HashMap<String, Draft>), Error> {
    let limits = limits(handler).await?;
    let mut drafts = HashMap::new();
    for listing in listings {
        if let Some(draft) = draft(handler, listing, account).await? {
            drafts.insert((*listing).to_owned(), draft);
        }
    }
    Ok((limits, drafts))
}

/// Puts a photo into a draft, in the last place and without saying which side it shows. One the
/// draft has already is not added again, so all of it is safe to repeat.
///
/// It makes and keeps the pictures between two transactions, which takes up to `DRAWING` and one
/// request to storage.
pub async fn add(
    steps: &mut Steps<'_>,
    studio: &Studio,
    context: &Context,
    given: Given<'_>,
) -> Result<Outcome, Fault> {
    let Given {
        account,
        listing,
        body,
        content_type,
        is_card,
    } = given;
    let hash = sha256(body);
    let looked = steps
        .on(MARKETPLACE, async |handler| {
            let limits = limits(handler).await?;
            if body.len() > limits.upload {
                return Ok(Err(Outcome::TooLarge));
            }
            if body.is_empty() || !CONTENT_TYPES.contains(&content_type) {
                return Ok(Err(Outcome::Unreadable));
            }
            let Some(draft) = draft(handler, listing, account).await? else {
                return Ok(Err(Outcome::Closed));
            };
            if let Some(settled) = draft.judge(&hash, &limits, is_card) {
                return Ok(Err(settled));
            }
            let held = photos::stored_bytes(&draft.photos).map_err(|_| Error::State)?;
            Ok(Ok((limits, held, handler.mint("lpho").await?)))
        })
        .await?;
    let (limits, held, id) = match looked {
        Ok(room) => room,
        Err(settled) => return Ok(settled),
    };
    let at = now()?;
    let Some(drawn) = studio.draw(body).await? else {
        return Ok(Outcome::Unreadable);
    };
    // The incumbent looks at the bytes once they are stored, and removes them again.
    if held + drawn.made.bytes() > limits.total {
        return Ok(Outcome::Full);
    }
    let keys = drawn.made.keys(listing, &id);
    let stored = studio.keep(keys.clone(), &drawn.bodies).await?;
    let photo = drawn.made.recorded(&id, &stored, &at);
    let mut tries = 1;
    let recorded = loop {
        let recorded = steps
            .on_settling(MARKETPLACE, MARKETPLACE, async |handler| {
                // Read again: the draft may have changed while the photo was made.
                let Some(draft) = draft(handler, listing, account).await? else {
                    return Ok(Outcome::Closed);
                };
                // The try before recorded it, and only its answer was lost.
                if draft.photos.iter().any(|photo| photo["photoId"] == id) {
                    return Ok(Outcome::Added(id.clone()));
                }
                if let Some(settled) = draft.judge(&hash, &limits, is_card) {
                    return Ok(settled);
                }
                let added = Decided {
                    kind: "marketplace.listing.photos-added",
                    payload: json!({ "evidence": draft.with(photo.clone()) }),
                };
                let stream = stream(listing);
                handler
                    .append(context, &stream, draft.version, &[added])
                    .await?;
                Ok(Outcome::Added(id.clone()))
            })
            .await;
        match recorded {
            Err(Error::Database) if tries < TRIES => tries += 1,
            recorded => break recorded,
        }
    };
    // After an error the pictures stay, because the draft may have recorded them all the same.
    match recorded? {
        Outcome::Added(id) => Ok(Outcome::Added(id)),
        settled => {
            studio.remove(&keys).await;
            Ok(settled)
        }
    }
}
