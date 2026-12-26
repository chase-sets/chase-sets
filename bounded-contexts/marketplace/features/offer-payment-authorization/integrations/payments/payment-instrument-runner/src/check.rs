//! The incumbent's `reconcile`, over the `load` of
//! `createOfferPaymentAuthorization`: the buyer's whole authorization stream is
//! read and checked, and an active authorization whose payment method no longer
//! works is marked so.
use crate::Stop;
use chase_sets_marketplace_offer_payment_authorization_runner::{
    EVENT_TYPES as LIFECYCLE, PREVIEWED, UNAVAILABLE, schema,
};
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Value, json};
use std::collections::HashSet;

/// The public fact each change of an authorization is followed by.
pub const CHANGED: &str = "marketplace.offer-payment-authorization.changed";
/// `MAX_MARKETPLACE_RECOVERY_HISTORY_EVENTS`.
pub const HISTORY_LIMIT: usize = 10_000;
const ACTIVE: &str = "active";
const ENDED: &str = "payment-method-unavailable";

/// The payment method an active authorization charges, with the authorization
/// it is part of.
#[derive(Clone, Debug, PartialEq)]
pub struct Charged<'a> {
    pub instrument: &'a str,
    pub category: &'a str,
    snapshot: &'a Value,
}

/// The payment method the buyer's authorization charges now, `None` unless it
/// is active and charges one. `history` is the buyer's whole stream.
///
/// The incumbent throws on a history it cannot trust: a record its schema or
/// this buyer refuses, a type it does not know, a preview on another fact or a
/// previewed fact without one, an operation recorded twice, or a change that its
/// standing fact does not follow at once.
pub fn charged<'a>(history: &'a [Fact], buyer: &str) -> Result<Option<Charged<'a>>, Stop> {
    if history.len() > HISTORY_LIMIT {
        return Err(Stop::Poison);
    }
    let mut operations = HashSet::new();
    let mut expected = None;
    let mut current = None;
    for event in history {
        if let Some(standing) = expected.take() {
            // `hashMarketplaceRequest` of both, whose text has sorted keys.
            if event.kind != CHANGED || js::identity(&event.payload) != standing {
                return Err(Stop::Poison);
            }
            continue;
        }
        let data = event.payload.as_object().ok_or(Stop::Poison)?;
        let record = schema::record(data).ok_or(Stop::Poison)?;
        let previewed = event.kind == PREVIEWED;
        if record.buyer_account_id != buyer
            || !LIFECYCLE.contains(&event.kind.as_str())
            || previewed != data.contains_key("preview")
        {
            return Err(Stop::Poison);
        }
        if let Some(operation) = data.get("operation")
            && !operations.insert(operation["id"].as_str())
        {
            return Err(Stop::Poison);
        }
        if previewed {
            continue;
        }
        expected = Some(js::identity(&standing(
            buyer,
            record.state,
            event.version + 1,
        )));
        current = Some((record, &data["snapshot"]));
    }
    if expected.is_some() {
        return Err(Stop::Poison);
    }
    Ok(current.and_then(|(record, snapshot)| {
        let source = record.source.filter(|_| record.state == ACTIVE)?;
        Some(Charged {
            instrument: source.instrument_id?,
            category: source.category?,
            snapshot,
        })
    }))
}

impl Charged<'_> {
    /// `markPaymentMethodUnavailable`: the change, and the standing fact that
    /// follows it, for a stream read up to version `loaded`.
    pub fn end(&self, buyer: &str, loaded: i64) -> [(&'static str, Value); 2] {
        let mut snapshot = self.snapshot.clone();
        snapshot["state"] = json!(ENDED);
        [
            (
                UNAVAILABLE,
                json!({ "buyerAccountId": buyer, "snapshot": snapshot }),
            ),
            (CHANGED, standing(buyer, ENDED, loaded + 2)),
        ]
    }
}

/// `standing`: what others may know of an authorization, at the version of the
/// fact that says so.
fn standing(buyer: &str, state: &str, version: i64) -> Value {
    json!({
        "buyerAccountId": buyer,
        "state": state,
        "available": state == ACTIVE,
        "streamVersion": version,
    })
}
