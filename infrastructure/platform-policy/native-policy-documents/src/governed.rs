//! Any policy of any context, as an operator sets it at the policy console: `createScheduledOrImmediateRevision` and
//! `findUnreadableDocumentInEffect` of `policy-console-route.ts`. A context that offers its policies lists them as
//! [`Governed`].

use crate::{
    Change, Decode, Definition, Instead, Maker, Stop, WORDS,
    body::{Fields, NO_TEXT, Window},
    change,
    instant::instant,
    reads::{Policy, Wrong, document_at},
    replace, unknown,
};
use chase_sets_event_store::{Pool, now};
use serde_json::{Value, json};

pub const UNREADABLE: &str =
    "The value in effect cannot be read. Replace it now before you schedule a later one.";

/// A policy whose values this host can judge.
#[derive(Clone, Copy, Debug)]
pub struct Governed {
    pub key: &'static str,
    /// What a read after a change is told to wait for, as in [`Definition`].
    pub source: &'static str,
    /// The words of a refusal are told as they are.
    pub decode: Decode,
}

/// `decodeValue` of a policy that its context reads by itself.
pub fn decoded(policy: impl Policy, stored: &Value) -> Result<Value, Stop> {
    policy.decode(stored.clone()).map_err(|wrong| match wrong {
        Wrong::Refused(words) => Stop::Refused(words),
        Wrong::Unread => Stop::refused(NO_TEXT),
    })
}

/// Stores what a body says of a policy, from now on or from later on. What is from now on changes the document in
/// force in its place. What is from later on is a new document, and the one in force ends with its beginning, so that
/// the policy never holds what it did at launch in between.
pub async fn set(
    db: &Pool,
    policy: Definition,
    decode: Decode,
    body: &Value,
    maker: &Maker,
) -> Result<Value, Stop> {
    let time = now();
    let present = instant(&time).ok_or_else(unknown)?;
    let begins = body.get("effectiveFrom").and_then(Value::as_str);
    let is_later = begins
        .and_then(instant)
        .is_some_and(|begins| begins > present);

    let document = document_at(db, policy.key, &time).await?;
    let in_force = match &document {
        Some(document) => {
            let id = document.get("document_id").and_then(Value::as_str);
            let id = id.ok_or_else(unknown)?;
            let value = document.get("value").ok_or_else(unknown)?;
            Some((id, decode(value).is_ok()))
        }
        None => None,
    };
    if is_later && matches!(in_force, Some((_, false))) {
        return Err(Stop::refused(UNREADABLE));
    }

    let value = body.get("value").unwrap_or(&Value::Null);
    decode(value)?;
    let window = Window::read(Fields::of(body, "value")?, &time, &WORDS)?;
    let to = &Change {
        is_active: body.get("status").and_then(Value::as_str) != Some("inactive"),
        window: &window,
        value,
    };
    let told = |id: &Value, version: &Value, is_later: bool| json!({ "id": id, "version": version, "scheduled": is_later });
    if let (true, Some((id, _))) = (is_later, in_force) {
        let instead = Instead {
            ends: Some((id, decode)),
            with: None,
        };
        let made = replace(db, policy, instead, to, maker).await?;
        return Ok(told(&made.into(), &1.into(), true));
    }
    let id = in_force.map(|(id, _)| id);
    let made = change(db, policy, id, to, maker).await?.body;
    Ok(told(
        &made["id"],
        &made["version"],
        is_later && id.is_none(),
    ))
}
