//! A batch of labels as its seller confirmed it: `readConfirmation` and `joinedConfirmation` of
//! `postage.ts`, and the names of a batch and of its purchases, of `domain/postage.ts`.

use crate::{
    Row,
    pick_sources::safe,
    recovery::{hex, payload, said},
    text,
};
use chase_sets_api_mounts::{Failed, rows::unread};
use chase_sets_event_store::{Context, DbError};
use serde_json::Value;

pub const CONFIRMED: &str = "fulfillment.channel-postage-batch.confirmed";
pub const CONFIRMED_IN_PARTS: &str = "fulfillment.channel-postage-batch.confirmed-in-parts";
pub const CONFIRMED_PART: &str = "fulfillment.channel-postage-batch.confirmed-part";
pub const CONFIRMED_ANOTHER: &str = "fulfillment.channel-postage-batch.confirmed-another";
/// The first event of any confirmation.
pub const BEGINS: [&str; 3] = [CONFIRMED, CONFIRMED_IN_PARTS, CONFIRMED_ANOTHER];

/// `batchPrefix`
pub const PREFIX: &str = "fulfillment.channel-postage-batch-";

/// Why a confirmation is not known.
#[derive(Debug)]
pub enum Torn {
    /// `IncompletePostageConfirmationError`: its parts do not add up.
    Incomplete,
    Unread(Failed),
}

impl From<Failed> for Torn {
    fn from(why: Failed) -> Self {
        Self::Unread(why)
    }
}

impl From<DbError> for Torn {
    fn from(why: DbError) -> Self {
        Self::Unread(why.into())
    }
}

/// A whole confirmation.
#[derive(Debug)]
pub struct Confirmation<'a> {
    /// The event that says who confirmed it.
    pub first: &'a Row,
    /// What the first event and the parts after it say, in order.
    parts: Vec<&'a Value>,
}

impl<'a> Confirmation<'a> {
    /// The confirmation in these events. None where there is none, or where it is not this seller's.
    pub fn read(events: &'a [Row], context: &Context) -> Result<Option<Self>, Torn> {
        let is = |event: &Row, kinds: &[&str]| {
            said(event, "event_type").is_ok_and(|kind| kinds.contains(&kind))
        };
        let Some(first) = events.iter().find(|event| is(event, &BEGINS)) else {
            return Ok(None);
        };
        let is_own = text(first, "for_account_id")? == context.for_account_id
            && text(first, "tenant_id")? == context.tenant_id;
        if !is_own {
            return Ok(None);
        }
        let head = payload(first);
        let parts = events.iter().filter(|event| is(event, &[CONFIRMED_PART]));
        let parts = parts.map(payload);
        let parts = parts.filter(|part| part["batch"] == head["batch"]);
        let mut parts: Vec<_> = parts.map(|part| (safe(&part["part"]), part)).collect();
        parts.sort_by_key(|(at, _)| *at);
        let announced = head.get("parts");
        let count = if is(first, &[CONFIRMED_IN_PARTS]) {
            announced.and_then(safe)
        } else {
            announced.is_none().then_some(1)
        };
        let is_whole = count == Some(parts.len() as i64 + 1)
            && (1..).zip(&parts).all(|(at, (part, _))| *part == Some(at));
        if !is_whole {
            return Err(Torn::Incomplete);
        }
        let parts = parts.into_iter().map(|(_, part)| part);
        Ok(Some(Self {
            first,
            parts: std::iter::once(head).chain(parts).collect(),
        }))
    }

    /// `separate` through all its parts. An older batch has none.
    pub fn separate(&self) -> Vec<&'a Value> {
        let lists = self
            .parts
            .iter()
            .filter_map(|part| part["separate"].as_array());
        lists.flatten().collect()
    }

    /// How long it is.
    pub fn size(&self) -> usize {
        self.parts.iter().map(|part| part.to_string().len()).sum()
    }

    /// What it says of the batch as a whole.
    pub fn head(&self) -> &'a Value {
        self.parts[0]
    }

    /// One of its lists, through all its parts.
    pub fn list(&self, name: &str) -> Result<Vec<&'a Value>, Failed> {
        let lists = self.parts.iter().map(|part| part[name].as_array());
        let lists: Option<Vec<&Vec<Value>>> = lists.collect();
        Ok(lists.ok_or_else(unread)?.into_iter().flatten().collect())
    }
}

/// `postageBatchId`
pub fn batch_id(seller: &str, attempt: &str) -> String {
    let digest = hex(format!("channel-postage-batch/v1\n{seller}\n{attempt}"));
    format!("cpb_{digest}")
}

/// `packageKeyDigest`
pub fn label_key(batch: &str, record: &str) -> String {
    hex(format!("channel-postage-package/v1\n{batch}\n{record}"))
}

/// `channelLabelVoidDigest`
pub fn void_key(purchase: &str) -> String {
    hex(format!("channel-postage-void/v1\n{purchase}"))
}
