//! `decideShipmentAdmission` and the commands of one plan, over the shipment
//! they decide on in turn.
use crate::{Command, Plan, Tolerates};
use chase_sets_fulfillment_order_source_runner::{
    Stop,
    admission::{COMMITTED, Identity, Phase, REJECTED, RELEASED, RESERVED},
    shipment::Shipment,
};
use serde_json::Value;

/// One admission event a command decides, before its shipment version.
#[derive(Debug, PartialEq)]
pub struct Decision {
    pub kind: &'static str,
    pub payload: Value,
}

/// The result statuses the handlers tell apart.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// `accepted`, `replayed` or `released`
    Settled,
    /// `not-reserved`
    NotReserved,
    /// Any other refusal
    Refused,
}

/// The events of a plan's commands on a shipment at a version, each decided on
/// what the one before it left. `now` is read for each, as the incumbent reads
/// its clock. The shipment is left as they leave it.
pub fn decide(
    plan: &Plan,
    shipment: &mut Shipment,
    version: i64,
    mut now: impl FnMut() -> Result<String, Stop>,
) -> Result<Vec<Decision>, Stop> {
    let mut decided = Vec::new();
    for command in &plan.commands {
        let next = version + 1 + decided.len() as i64;
        let (outcome, event) = command_on(shipment, *command, &plan.identity, next, &now()?);
        let tolerated = match (outcome, plan.tolerates, command) {
            (Outcome::Settled, _, _) | (_, Tolerates::Anything, _) => true,
            (Outcome::NotReserved, Tolerates::Unreserved, _) => true,
            (_, Tolerates::Unreserved, command) => *command != Command::Abort,
            (_, Tolerates::Nothing, _) => false,
        };
        if !tolerated {
            return Err(Stop::Poison);
        }
        if let Some(event) = event {
            shipment.evolve(event.kind, &event.payload)?;
            decided.push(event);
        }
    }
    Ok(decided)
}

/// `decideShipmentAdmission`, whose shipment and order the caller has compared.
fn command_on(
    shipment: &Shipment,
    command: Command,
    identity: &Identity,
    version: i64,
    now: &str,
) -> (Outcome, Option<Decision>) {
    let admissions = shipment.admissions();
    let prior = || {
        let history = admissions.history().iter();
        history.filter(|receipt| receipt.identity == *identity)
    };
    // A request that was released answers every command without an event. Only
    // whether it repeats differs, which no handler reads.
    if prior().any(|receipt| receipt.kind == RELEASED) {
        return (Outcome::Settled, None);
    }
    if prior().any(|receipt| receipt.kind == REJECTED) {
        let outcome = match command {
            Command::Reserve => Outcome::Refused,
            _ => Outcome::NotReserved,
        };
        return (outcome, None);
    }
    let event = |kind, own: &[(&str, Value)]| {
        let mut payload = identity.base();
        payload.insert("shipmentVersion".into(), version.into());
        for (name, value) in own {
            payload.insert((*name).to_owned(), value.clone());
        }
        Some(Decision {
            kind,
            payload: Value::Object(payload),
        })
    };
    let occupied = admissions
        .active()
        .filter(|(phase, _)| *phase != Phase::Released);
    let matching = occupied.filter(|(_, receipt)| receipt.identity == *identity);
    if command == Command::Reserve {
        if matching.is_some() {
            return (Outcome::Settled, None);
        }
        let repeats = || {
            admissions.history().iter().any(|receipt| {
                let same = |name| receipt.identity.text(name) == identity.text(name);
                same("requestId")
                    || same("groupId")
                    || same("quoteFingerprint")
                    || receipt.identity.generation() == identity.generation()
            })
        };
        let reason = if occupied.is_some() {
            "identity-conflict"
        } else if shipment.status() == Some("cancelled") {
            "cancelled"
        } else if shipment.has_conflicts() || repeats() {
            "identity-conflict"
        } else if shipment.status() != Some("awaiting-package") {
            "packing-started"
        } else {
            let own = [("reservedAt", now.into())];
            return (Outcome::Settled, event(RESERVED, &own));
        };
        let own = [("reason", reason.into()), ("rejectedAt", now.into())];
        return (Outcome::Refused, event(REJECTED, &own));
    }
    let Some((phase, receipt)) = matching else {
        let outcome = match admissions.phase() {
            None => Outcome::NotReserved,
            Some(_) => Outcome::Refused,
        };
        return (outcome, None);
    };
    match (command, phase) {
        (Command::Commit(order), Phase::Committed) => {
            let outcome = if receipt.order_version == Some(order) {
                Outcome::Settled
            } else {
                Outcome::Refused
            };
            (outcome, None)
        }
        (Command::Commit(order), _) => {
            let own = [
                ("anchorOrderVersion", order.into()),
                ("committedAt", now.into()),
            ];
            (Outcome::Settled, event(COMMITTED, &own))
        }
        (Command::Abort, Phase::Committed) => (Outcome::Refused, None),
        (Command::Dissolve(order), _)
            if phase != Phase::Committed || receipt.order_version != Some(order) =>
        {
            (Outcome::NotReserved, None)
        }
        _ => {
            let reason = match command {
                Command::Abort => "aborted",
                _ => "group-dissolved",
            };
            let own = [("reason", reason.into()), ("releasedAt", now.into())];
            (Outcome::Settled, event(RELEASED, &own))
        }
    }
}

/// Whether a dissolved group's release is still the shipment's last admission,
/// which the cancellation of its anchor asks.
pub fn released(shipment: &Shipment, identity: &Identity) -> bool {
    let last = shipment.admissions().active();
    last.is_some_and(|(phase, receipt)| {
        phase == Phase::Released && receipt.identity == *identity
    })
}
