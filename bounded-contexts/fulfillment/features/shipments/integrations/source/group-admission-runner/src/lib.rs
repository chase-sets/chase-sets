//! The leased Fulfillment order group admission replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, readiness or
//! serving change. A stored order group fact becomes the admission events the
//! incumbent `buildShipmentGroupAdmissionSourceHandlers` appends to the anchor
//! order's shipment, and the cancellation of a shipment whose order left its
//! dissolved group. See the README for what it does not cover.
use chase_sets_fulfillment_order_source_runner::{
    Stop,
    admission::{CONTRACT, Check, Identity, Members, admission, instant, integer, one_of, passes},
    admission::{order_id, plain, shipment_id, ulid},
    shipment::{CREATED, Shipment},
};
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod decide;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "fulfillment.order-group-admission-subscription";
pub const PROJECTION: &str = "fulfillment-order-group-admission-subscription";
pub const CHECKPOINT: &str = "fulfillment-order-group-admission-subscription:ordering:v1";
pub const LEASE: &str =
    "projection-group:fulfillment.fulfillment-order-group-admission-subscription";
pub const REQUESTED: &str = "ordering.order-group.admission-requested";
pub const FORMED: &str = "ordering.order-group.formed";
pub const ABORTED: &str = "ordering.order-group.admission-aborted";
pub const MEMBER_REMOVED: &str = "ordering.order-group.member-removed";
pub const DISSOLVED: &str = "ordering.order-group.dissolved";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 5] = [REQUESTED, FORMED, ABORTED, MEMBER_REMOVED, DISSOLVED];
/// The group's `ownedTables`: it only appends. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &[];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "ordering",
    target: "fulfillment",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "fulfillment order group admission mutation rejected",
    interrupted: "fulfillment order group admission transaction interrupted",
};

/// One admission command of a request.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Command {
    Reserve,
    /// At the anchor order's version the group formed at.
    Commit(f64),
    Abort,
    /// Of the group formed at this version of the anchor order.
    Dissolve(f64),
}

/// A stored order group fact that passed its closed schema and its binding to
/// the anchor order's stream.
#[derive(Clone, Copy)]
pub struct Decoded<'a> {
    event: &'a Fact,
    data: &'a Map<String, Value>,
}

/// What a fact asks of its anchor shipment.
#[derive(Debug, PartialEq)]
pub struct Plan {
    pub identity: Identity,
    pub commands: Vec<Command>,
    /// Which refusals quarantine the fact.
    pub tolerates: Tolerates,
    /// Whether the decided events are appended. A removed member is only
    /// checked: its dissolution releases the shipment.
    pub writes: bool,
    /// Whether the anchor order itself left the group, so its shipment is
    /// cancelled once released.
    pub cancels: bool,
}

/// What a command may come to without a throw.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tolerates {
    /// A request records a rejection and asks nothing more.
    Anything,
    /// An abort's reservation may be refused, and its release may find none.
    Unreserved,
    /// A formed group needs each command accepted, or already done.
    Nothing,
}

const ORDER_VERSION: (&str, Check) = ("anchorOrderVersion", |v| integer(v, 1.0));

const ADMISSION_MEMBERS: [(&str, Members); 3] = [
    (REQUESTED, &[("requestedAt", instant), ORDER_VERSION]),
    (
        ABORTED,
        &[
            ("reason", |v| {
                one_of(
                    v,
                    &[
                        "quote-stale",
                        "reservation-rejected",
                        "capacity-rejected",
                        "stage-failed",
                        "cancelled",
                        "compensating",
                    ],
                )
            }),
            ("abortedAt", instant),
            ORDER_VERSION,
        ],
    ),
    (
        FORMED,
        &[
            ("memberOrderIds", members),
            ("formedAt", instant),
            ORDER_VERSION,
            ("stagedMemberOrderVersion", |v| integer(v, 1.0)),
        ],
    ),
];

const REMOVAL_MEMBERS: Members = &[
    CONTRACT,
    ("requestId", plain),
    ("groupId", |v| ulid(v, "ogr_")),
    ("anchorOrderId", order_id),
    ("anchorShipmentId", shipment_id),
    ("memberOrderIds", members),
    ("removedOrderId", order_id),
    ("reason", |v| {
        one_of(
            v,
            &[
                "buyer-cancelled",
                "seller-cancelled",
                "support-cancel-order",
                "seller-cannot-fulfill",
                "payment-deadline",
                "payment-dispute-lost",
                "inventory-unavailable",
                "fraud",
                "compensating",
            ],
        )
    }),
    ORDER_VERSION,
];

/// Two distinct orders.
fn members(value: &Value) -> bool {
    matches!(value.as_array().map(Vec::as_slice), Some([first, second])
        if order_id(first) && order_id(second) && first != second)
}

impl<'a> Decoded<'a> {
    /// The incumbent's `decode`: a payload that passes its type's closed
    /// schema, on its anchor order's stream at the version it names.
    pub fn of(event: &'a Fact) -> Result<Self, Stop> {
        let data = event.payload.as_object().ok_or(Stop::Data)?;
        let decoded = Self { event, data };
        let valid = match event.kind.as_str() {
            MEMBER_REMOVED => decoded.removal("removedAt"),
            DISSOLVED => decoded.removal("dissolvedAt"),
            kind => {
                let own = ADMISSION_MEMBERS.iter().find(|(name, _)| *name == kind);
                own.is_some_and(|(_, own)| admission(data, own))
                    && (kind != FORMED
                        || decoded.members()
                            == [data.get("anchorOrderId"), data.get("proposedMemberOrderId")])
            }
        };
        let bound = event.stream == format!("ordering.order-{}", decoded.text("anchorOrderId"))
            && decoded.order_version() == event.version as f64;
        (valid && bound).then_some(decoded).ok_or(Stop::Poison)
    }

    fn removal(&self, at: &str) -> bool {
        let [anchor, other] = self.members();
        self.data.len() == REMOVAL_MEMBERS.len() + 1
            && passes(self.data, REMOVAL_MEMBERS)
            && self.data.get(at).is_some_and(instant)
            && anchor == self.data.get("anchorOrderId")
            && [anchor, other].contains(&self.data.get("removedOrderId"))
    }

    fn members(&self) -> [Option<&'a Value>; 2] {
        let members = self.data.get("memberOrderIds");
        [0, 1].map(|index| members.and_then(|members| members.get(index)))
    }

    pub fn text(&self, name: &str) -> &'a str {
        self.data.get(name).and_then(Value::as_str).unwrap_or("")
    }

    fn order_version(&self) -> f64 {
        let version = self.data.get("anchorOrderVersion");
        version.and_then(Value::as_f64).unwrap_or(0.0)
    }

    fn is(&self, kind: &str) -> bool {
        self.event.kind == kind
    }

    fn after(&self, other: &Self) -> bool {
        self.event.version > other.event.version
    }

    /// Whether the plan needs the facts before this one.
    pub fn needs_history(&self) -> bool {
        !self.is(REQUESTED)
    }
}

/// The incumbent's plan for a fact. `prefix` is its stream up to and including
/// it, which a request does not read.
pub fn plan(current: &Decoded<'_>, prefix: &[Fact]) -> Result<Plan, Stop> {
    if !current.needs_history() {
        return Ok(Plan {
            identity: Identity::of(current.data),
            commands: vec![Command::Reserve],
            tolerates: Tolerates::Anything,
            writes: true,
            cancels: false,
        });
    }
    let subscribed = prefix
        .iter()
        .filter(|event| EVENT_TYPES.contains(&event.kind.as_str()));
    let facts = subscribed.map(Decoded::of).collect::<Result<Vec<_>, _>>()?;
    lineage(current, &facts).ok_or(Stop::Poison)
}

/// The request a later fact settles, and what settles it. `None` is a throw.
fn lineage(current: &Decoded<'_>, facts: &[Decoded<'_>]) -> Option<Plan> {
    let anchored = facts
        .iter()
        .all(|fact| fact.text("anchorShipmentId") == current.text("anchorShipmentId"));
    if !anchored || facts.last()?.event.id != current.event.id {
        return None;
    }
    let related: Vec<_> = facts
        .iter()
        .filter(|fact| {
            fact.text("requestId") == current.text("requestId")
                || fact.text("groupId") == current.text("groupId")
        })
        .collect();
    let of = |kind: &str| -> Vec<&Decoded<'_>> {
        let named = related.iter().filter(|fact| fact.is(kind));
        named.copied().collect()
    };
    let [requested] = of(REQUESTED)[..] else {
        return None;
    };
    let identity = Identity::of(requested.data);
    for fact in &related {
        let agrees = if fact.is(MEMBER_REMOVED) || fact.is(DISSOLVED) {
            let [anchor, other] = fact.members().map(|member| member.and_then(Value::as_str));
            fact.text("requestId") == identity.text("requestId")
                && fact.text("groupId") == identity.text("groupId")
                && anchor == Some(identity.text("anchorOrderId"))
                && other == Some(identity.text("proposedMemberOrderId"))
        } else {
            Identity::of(fact.data) == identity
        };
        let requests = fact.event.id == requested.event.id;
        if !agrees || !(requests || fact.after(requested)) {
            return None;
        }
    }
    let (forms, aborts) = (of(FORMED), of(ABORTED));
    if of(DISSOLVED).len() > 1 || forms.len() + aborts.len() > 1 {
        return None;
    }
    let mut plan = Plan {
        identity,
        commands: vec![Command::Reserve],
        tolerates: Tolerates::Nothing,
        writes: !current.is(MEMBER_REMOVED),
        cancels: false,
    };
    if current.is(ABORTED) {
        plan.commands.push(Command::Abort);
        plan.tolerates = Tolerates::Unreserved;
        return Some(plan);
    }
    let formed = *forms.first()?;
    plan.commands.push(Command::Commit(formed.order_version()));
    if current.is(FORMED) {
        return Some(plan);
    }
    let [removed] = of(MEMBER_REMOVED)[..] else {
        return None;
    };
    let same = |name: &str| removed.text(name) == current.text(name);
    if !removed.after(formed) || !same("removedOrderId") || !same("reason") {
        return None;
    }
    if current.is(DISSOLVED) {
        if !current.after(removed) {
            return None;
        }
        plan.commands
            .push(Command::Dissolve(formed.order_version()));
        plan.cancels = current.text("removedOrderId") == plan.identity.text("anchorOrderId");
    }
    Some(plan)
}

/// `loadAdmissionShipment`: the anchor shipment after its complete history, or
/// a throw where the history is missing, contradicts itself or is another
/// order's. The caller has compared its tenant.
pub fn anchor(fact: &Decoded<'_>, history: &[Fact]) -> Result<Shipment, Stop> {
    let id = Value::from(fact.text("anchorShipmentId"));
    let mut shipment = Shipment::default();
    for (index, event) in history.iter().enumerate() {
        let version = event.payload.get("shipmentVersion").and_then(Value::as_f64);
        let receipt = event.kind.starts_with("fulfillment.shipment-group.");
        if (index == 0) != (event.kind == CREATED)
            || (receipt && version != Some(event.version as f64))
        {
            return Err(Stop::Poison);
        }
        shipment.evolve(&event.kind, &event.payload)?;
        if shipment.id() != Some(&id) || !shipment.has_seller() {
            return Err(Stop::Poison);
        }
    }
    let order = Value::from(fact.text("anchorOrderId"));
    if history.is_empty() || shipment.order() != Some(&order) {
        return Err(Stop::Poison);
    }
    Ok(shipment)
}
