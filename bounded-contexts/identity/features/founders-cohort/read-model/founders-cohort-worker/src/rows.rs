use chase_sets_bounded_context_runtime::ApplicationEvent;
use serde_json::{Map, Value};

use crate::{OwnedFounderClaim, OwnedFounderCohortEvent, matches_projection};

/// The columns the Identity worker needs from the event store page. Resolve
/// bigint through the database driver's exact integer codec, not a JSON number.
pub struct FounderClaimPgRow {
    pub event_id: String,
    pub stream_id: String,
    pub stream_version: i64,
    pub global_position: i64,
    pub event_type: String,
    pub payload: Value,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FounderClaimRowError {
    InvalidIdentity,
    OutsideSelection,
    PayloadIsNotAnObject,
}

impl TryFrom<FounderClaimPgRow> for OwnedFounderCohortEvent {
    type Error = FounderClaimRowError;

    fn try_from(row: FounderClaimPgRow) -> Result<Self, Self::Error> {
        use FounderClaimRowError::*;
        if row.event_id.is_empty() || row.stream_version <= 0 || row.global_position < 0 {
            return Err(InvalidIdentity);
        }
        if !matches_projection(ApplicationEvent {
            id: &row.event_id,
            stream_id: &row.stream_id,
            stream_version: row.stream_version,
            global_position: row.global_position,
            event_type: &row.event_type,
        }) {
            return Err(OutsideSelection);
        }
        let Value::Object(payload) = row.payload else {
            return Err(PayloadIsNotAnObject);
        };
        Ok(Self {
            id: row.event_id,
            stream_id: row.stream_id,
            stream_version: row.stream_version,
            global_position: row.global_position,
            event_type: row.event_type,
            claim: decode_claim(payload),
        })
    }
}

fn decode_claim(mut payload: Map<String, Value>) -> Option<OwnedFounderClaim> {
    fn text(payload: &mut Map<String, Value>, name: &str) -> Option<String> {
        match payload.remove(name)? {
            Value::String(text) => Some(text),
            _ => None,
        }
    }

    // The incumbent reads JSON numbers through JavaScript Number and sends
    // base-ten integers to Postgres. Accept integral JSON decimals too, and
    // let the existing database constraints judge business ranges and values.
    // An object missing a usable claim stays an event so the application layer
    // can record its failure against this identity rather than losing the page.
    let number = match payload.remove("founderNumber")? {
        Value::Number(number) => number.as_f64().filter(|number| {
            number.fract() == 0.0
                && *number >= f64::from(i32::MIN)
                && *number <= f64::from(i32::MAX)
        })? as i32,
        Value::String(number) => number.trim_ascii().parse::<i32>().ok()?,
        _ => return None,
    };
    Some(OwnedFounderClaim {
        account_id: text(&mut payload, "accountId")?,
        founder_number: number,
        qualifying_act_type: text(&mut payload, "qualifyingActType")?,
        qualifying_act_id: text(&mut payload, "qualifyingActId")?,
        claimed_at: text(&mut payload, "claimedAt")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{EVENT_TYPE, FounderProjectionEvent};
    use chase_sets_bounded_context_runtime::SubscriptionEvent;
    use serde_json::json;

    fn row(payload: Value) -> FounderClaimPgRow {
        FounderClaimPgRow {
            event_id: "evt_fixture".into(),
            stream_id: "identity.founders-cohort-global".into(),
            stream_version: 8,
            global_position: 9_007_199_254_740_995,
            event_type: EVENT_TYPE.into(),
            payload,
        }
    }

    fn payload(founder_number: Value) -> Value {
        json!({
            "accountId": "acc_fixture",
            "founderNumber": founder_number,
            "qualifyingActType": "listing-created",
            "qualifyingActId": "listing_fixture",
            "claimedAt": "2026-01-01T12:00:00.000Z",
            "unused": true
        })
    }

    #[test]
    fn carries_the_stored_identity_and_exact_position_with_each_claim() {
        for number in [json!(17), json!(17.0), json!(" +17 ")] {
            let event = OwnedFounderCohortEvent::try_from(row(payload(number))).unwrap();
            let identity = event.application_identity();
            assert_eq!(identity.global_position, 9_007_199_254_740_995);
            assert_eq!(identity.stream_version, 8);
            assert_eq!(identity.id, "evt_fixture");
            let claim = event.claim_view().unwrap();
            assert_eq!(claim.account_id, "acc_fixture");
            assert_eq!(claim.founder_number, 17);
            assert_eq!(claim.qualifying_act_type, "listing-created");
            assert_eq!(claim.qualifying_act_id, "listing_fixture");
            assert_eq!(claim.claimed_at, "2026-01-01T12:00:00.000Z");
        }
    }

    #[test]
    fn separates_invalid_rows_from_invalid_event_payloads() {
        for non_object in [Value::Null, json!([]), json!("object-as-text")] {
            assert_eq!(
                OwnedFounderCohortEvent::try_from(row(non_object)),
                Err(FounderClaimRowError::PayloadIsNotAnObject)
            );
        }
        for malformed in [
            json!({}),
            payload(json!(17.5)),
            payload(json!(2_147_483_648_i64)),
            payload(Value::Null),
        ] {
            let event = OwnedFounderCohortEvent::try_from(row(malformed)).unwrap();
            assert_eq!(event.application_identity().id, "evt_fixture");
            assert!(event.claim_view().is_none());
        }
        // Out-of-range integers still reach the reviewed table constraint.
        let event = OwnedFounderCohortEvent::try_from(row(payload(json!(501)))).unwrap();
        assert_eq!(event.claim_view().unwrap().founder_number, 501);
    }

    #[test]
    fn refuses_an_ineligible_or_broken_row_without_a_projection_identity() {
        let mut foreign = row(payload(json!(17)));
        foreign.stream_id = "marketplace.founders-cohort-global".into();
        assert_eq!(
            OwnedFounderCohortEvent::try_from(foreign),
            Err(FounderClaimRowError::OutsideSelection)
        );
        let mut wrong_type = row(payload(json!(17)));
        wrong_type.event_type = "identity.unrelated".into();
        assert_eq!(
            OwnedFounderCohortEvent::try_from(wrong_type),
            Err(FounderClaimRowError::OutsideSelection)
        );
        let mut broken = row(payload(json!(17)));
        broken.stream_version = 0;
        assert_eq!(
            OwnedFounderCohortEvent::try_from(broken),
            Err(FounderClaimRowError::InvalidIdentity)
        );
    }
}
