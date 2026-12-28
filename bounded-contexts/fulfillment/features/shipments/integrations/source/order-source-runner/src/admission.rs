//! What a shipment's history says of the order groups it was asked to join: the
//! closed payloads `orderGroupPayloadValidators` reads and the receipts
//! `evolveFulfillmentShipment` accepts in turn.
use chase_sets_projection_runner::{js, time::days_in_month};
use serde_json::{Map, Value};

pub const RESERVED: &str = "fulfillment.shipment-group.admission-reserved";
pub const REJECTED: &str = "fulfillment.shipment-group.admission-rejected";
pub const COMMITTED: &str = "fulfillment.shipment-group.admission-committed";
pub const RELEASED: &str = "fulfillment.shipment-group.admission-released";

/// The tuple that names one admission request.
#[derive(Clone, Debug, PartialEq)]
pub struct Identity {
    generation: f64,
    /// The other members, in `IDENTITY`'s order.
    texts: Vec<String>,
}

impl Identity {
    /// `admissionIdentityFromFact` of a payload that passed a schema with every
    /// `IDENTITY` member.
    pub fn of(data: &Map<String, Value>) -> Self {
        let texts = IDENTITY.iter().filter_map(|(name, _)| data.get(*name));
        Self {
            generation: data.get(GENERATION).and_then(Value::as_f64).unwrap_or(0.0),
            texts: texts.filter_map(Value::as_str).map(str::to_owned).collect(),
        }
    }

    pub fn generation(&self) -> f64 {
        self.generation
    }

    /// A member beside the generation.
    pub fn text(&self, name: &str) -> &str {
        let named = IDENTITY.iter().filter(|(member, _)| *member != GENERATION);
        let mut texts = named.zip(&self.texts);
        texts
            .find(|((member, _), _)| *member == name)
            .map_or("", |(_, text)| text)
    }

    /// The members a receipt of this request starts with.
    pub fn base(&self) -> Map<String, Value> {
        let named = IDENTITY.iter().filter(|(member, _)| *member != GENERATION);
        let texts = named.zip(&self.texts);
        let mut base: Map<_, _> = texts
            .map(|((name, _), text)| ((*name).to_owned(), text.as_str().into()))
            .collect();
        base.insert("contractVersion".into(), CONTRACT_VERSION.into());
        base.insert(GENERATION.into(), self.generation.into());
        base
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Reserved,
    Committed,
    Released,
}

/// One admission event of a shipment.
#[derive(Clone, Debug)]
pub struct Receipt {
    pub kind: &'static str,
    pub identity: Identity,
    /// `reason` of a rejection or a release
    pub reason: Option<String>,
    /// `anchorOrderVersion` of a commit
    pub order_version: Option<f64>,
}

/// The admission a shipment last entered, and every one it was asked for.
#[derive(Clone, Debug, Default)]
pub struct Admissions {
    active: Option<(Phase, usize)>,
    history: Vec<Receipt>,
}

impl Admissions {
    pub fn phase(&self) -> Option<Phase> {
        self.active.map(|(phase, _)| phase)
    }

    /// `state.admission`
    pub fn active(&self) -> Option<(Phase, &Receipt)> {
        self.active
            .map(|(phase, index)| (phase, &self.history[index]))
    }

    /// `state.admissionHistory`
    pub fn history(&self) -> &[Receipt] {
        &self.history
    }

    /// Takes the next receipt, whose shipment and order the caller has
    /// compared. `open` is whether the shipment could be reserved. `None` is a
    /// throw.
    pub fn take(&mut self, kind: &str, data: &Map<String, Value>, open: bool) -> Option<()> {
        let receipt = receipt(kind, data)?;
        let identity = &receipt.identity;
        let repeated = self.history.iter().any(|prior| prior.identity == *identity);
        let next = match (receipt.kind, self.phase()) {
            (RESERVED, None | Some(Phase::Released)) if !repeated && open => Some(Phase::Reserved),
            (REJECTED, _) if !repeated => None,
            (COMMITTED | RELEASED, Some(phase)) => {
                if self
                    .active()
                    .is_none_or(|(_, active)| active.identity != *identity)
                {
                    return None;
                }
                let aborted = receipt.reason.as_deref() == Some("aborted");
                match (receipt.kind, phase) {
                    (COMMITTED, Phase::Reserved) => Some(Phase::Committed),
                    (RELEASED, Phase::Reserved) if aborted => Some(Phase::Released),
                    (RELEASED, Phase::Committed) if !aborted => Some(Phase::Released),
                    _ => return None,
                }
            }
            _ => return None,
        };
        if let Some(phase) = next {
            self.active = Some((phase, self.history.len()));
        }
        self.history.push(receipt);
        Some(())
    }
}

/// Whether a member of a closed payload is what its schema asks.
pub type Check = fn(&Value) -> bool;
pub type Members = &'static [(&'static str, Check)];

const CONTRACT_VERSION: &str = "order-group-admission/v1";
const GENERATION: &str = "sourceGeneration";
pub const CONTRACT: (&str, Check) = ("contractVersion", |v| v.as_str() == Some(CONTRACT_VERSION));
pub const IDENTITY: [(&str, Check); 8] = [
    ("requestId", plain),
    (GENERATION, |v| integer(v, 0.0)),
    ("draftKey", plain),
    ("anchorShipmentId", shipment_id),
    ("anchorOrderId", order_id),
    ("proposedMemberOrderId", order_id),
    ("groupId", |v| ulid(v, "ogr_")),
    ("quoteFingerprint", plain),
];

/// `closedObject` of an admission payload: the contract, the identity and its
/// own members, no others, and two distinct orders.
pub fn admission(data: &Map<String, Value>, own: Members) -> bool {
    data.len() == 1 + IDENTITY.len() + own.len()
        && passes(data, &[CONTRACT])
        && passes(data, &IDENTITY)
        && passes(data, own)
        && data.get("anchorOrderId") != data.get("proposedMemberOrderId")
}

pub fn passes(data: &Map<String, Value>, members: &[(&str, Check)]) -> bool {
    members
        .iter()
        .all(|(name, check)| data.get(*name).is_some_and(check))
}

/// The type of each receipt and the members it has beside the common ones.
const RECEIPTS: [(&str, Members); 4] = {
    const VERSION: (&str, Check) = ("shipmentVersion", |v| integer(v, 1.0));
    [
        (RESERVED, &[("reservedAt", instant), VERSION]),
        (
            REJECTED,
            &[
                ("reason", |v| {
                    one_of(
                        v,
                        &[
                            "packing-started",
                            "cancelled",
                            "already-grouped",
                            "identity-conflict",
                        ],
                    )
                }),
                ("rejectedAt", instant),
                VERSION,
            ],
        ),
        (
            COMMITTED,
            &[
                ("anchorOrderVersion", |v| integer(v, 1.0)),
                ("committedAt", instant),
                VERSION,
            ],
        ),
        (
            RELEASED,
            &[
                ("reason", |v| one_of(v, &["aborted", "group-dissolved"])),
                ("releasedAt", instant),
                VERSION,
            ],
        ),
    ]
};

/// The receipt once its payload passes its closed schema.
fn receipt(kind: &str, data: &Map<String, Value>) -> Option<Receipt> {
    let (kind, own) = RECEIPTS.iter().find(|(name, _)| *name == kind)?;
    admission(data, own).then(|| Receipt {
        kind,
        identity: Identity::of(data),
        reason: data
            .get("reason")
            .and_then(Value::as_str)
            .map(str::to_owned),
        order_version: data.get("anchorOrderVersion").and_then(Value::as_f64),
    })
}

pub fn one_of(value: &Value, allowed: &[&str]) -> bool {
    value.as_str().is_some_and(|text| allowed.contains(&text))
}

/// A nonempty text without surrounding whitespace.
pub fn plain(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|text| !text.is_empty() && js::trim(text) == text)
}

/// `Number.isSafeInteger` from a minimum.
pub fn integer(value: &Value, minimum: f64) -> bool {
    const MAX_SAFE: f64 = 9_007_199_254_740_991.0;
    value
        .as_f64()
        .is_some_and(|n| n.fract() == 0.0 && (minimum..=MAX_SAFE).contains(&n))
}

/// `parseStrictTypedUlid`: 26 upper-case Crockford digits whose time fits.
pub fn ulid(value: &Value, prefix: &str) -> bool {
    body(value, prefix).is_some_and(|body| crockford(body) && body.as_bytes()[0] <= b'7')
}

/// `parseShipmentId`: 26 Crockford digits, whatever time they tell, or a seed's name.
pub fn shipment_id(value: &Value) -> bool {
    body(value, "shp_").is_some_and(|body| crockford(body) || seeded(body))
}

/// `parseOrderId`: a ULID, or a seed's name.
pub fn order_id(value: &Value) -> bool {
    ulid(value, "ord_") || body(value, "ord_").is_some_and(seeded)
}

fn body<'a>(value: &'a Value, prefix: &str) -> Option<&'a str> {
    value.as_str()?.strip_prefix(prefix)
}

fn crockford(body: &str) -> bool {
    body.len() == 26
        && body
            .bytes()
            .all(|b| b.is_ascii_digit() || (b.is_ascii_uppercase() && !b"ILOU".contains(&b)))
}

fn seeded(body: &str) -> bool {
    body.strip_prefix("seed_").is_some_and(|name| {
        (1..=128).contains(&name.len())
            && name
                .bytes()
                .all(|b| b.is_ascii_digit() || b.is_ascii_lowercase() || b == b'_')
    })
}

/// `YYYY-MM-DDTHH:MM:SS` with up to three digits of a second and a zone, on a
/// real calendar day.
pub fn instant(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|text| instant_parts(text.as_bytes()).is_some())
}

fn instant_parts(b: &[u8]) -> Option<()> {
    let two = |from: usize| -> Option<i64> {
        let part = b.get(from..from + 2)?;
        part.iter()
            .all(u8::is_ascii_digit)
            .then(|| i64::from(part[0] - b'0') * 10 + i64::from(part[1] - b'0'))
    };
    let at = |from: usize, mark: u8| (b.get(from) == Some(&mark)).then_some(());
    let year = two(0)? * 100 + two(2)?;
    at(4, b'-')?;
    let month = two(5)?;
    at(7, b'-')?;
    let day = two(8)?;
    at(10, b'T')?;
    let hour = two(11)?;
    at(13, b':')?;
    let minute = two(14)?;
    at(16, b':')?;
    let second = two(17)?;
    let mut rest = b.get(19..)?;
    if let Some(fraction) = rest.strip_prefix(b".") {
        let digits = fraction.iter().take_while(|c| c.is_ascii_digit()).count();
        if !(1..=3).contains(&digits) {
            return None;
        }
        rest = &fraction[digits..];
    }
    let zone = match rest {
        b"Z" => true,
        [b'+' | b'-', _, _, b':', _, _] => {
            let from = b.len() - 5;
            two(from)? <= 23 && two(from + 3)? <= 59
        }
        _ => false,
    };
    let valid = zone
        && (1..=12).contains(&month)
        && (1..=days_in_month(year, month)).contains(&day)
        && hour <= 23
        && minute <= 59
        && second <= 59;
    valid.then_some(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_instant_is_a_real_time_with_a_zone() {
        for good in [
            "2026-07-01T00:00:00Z",
            "2028-02-29T23:59:59.1Z",
            "0001-01-01T00:00:00.123+23:59",
            "2026-07-01T00:00:00-06:00",
        ] {
            assert!(instant(&json!(good)), "{good}");
        }
        for bad in [
            "",
            "2026-07-01",
            "2026-07-01T00:00:00",
            "2026-07-01 00:00:00Z",
            "2026-07-01T00:00:00.1234Z",
            "2026-07-01T00:00:00.Z",
            "2026-07-01T00:00:00z",
            "2026-07-01T00:00:00+0600",
            "2026-07-01T00:00:00+24:00",
            "2026-07-01T00:00:00+06:60",
            "2026-02-29T00:00:00Z",
            "2026-13-01T00:00:00Z",
            "2026-00-01T00:00:00Z",
            "2026-07-00T00:00:00Z",
            "2026-07-01T24:00:00Z",
            "2026-07-01T00:60:00Z",
            "2026-07-01T00:00:60Z",
            " 2026-07-01T00:00:00Z",
        ] {
            assert!(!instant(&json!(bad)), "{bad}");
        }
        assert!(!instant(&json!(5)));
    }

    #[test]
    fn an_id_is_a_canonical_ulid() {
        let body = "01ARYZ6S41TSV4RRFFQ69G5FAV";
        assert!(ulid(&json!(format!("ord_{body}")), "ord_"));
        assert!(ulid(&json!(format!("ord_7{}", &body[1..])), "ord_"));
        for bad in [
            format!("shp_{body}"),
            format!("ord_8{}", &body[1..]),
            format!("ord_{}", body.to_lowercase()),
            format!("ord_{}", &body[1..]),
            format!("ord_I{}", &body[1..]),
        ] {
            assert!(!ulid(&json!(bad), "ord_"), "{bad}");
            assert!(!order_id(&json!(bad)), "{bad}");
        }
    }

    #[test]
    fn an_order_and_a_shipment_may_be_named_by_a_seed() {
        let digits = "01ARYZ6S41TSV4RRFFQ69G5FAV";
        assert!(order_id(&json!(format!("ord_{digits}"))));
        assert!(shipment_id(&json!(format!("shp_{digits}"))));
        // Derived from its order, a shipment's digits may tell a time no ULID holds.
        assert!(shipment_id(&json!(format!("shp_Z{}", &digits[1..]))));
        let longest = format!("seed_{}", "a".repeat(128));
        for name in ["seed_1", "seed_a_9", longest.as_str()] {
            assert!(order_id(&json!(format!("ord_{name}"))), "{name}");
            assert!(shipment_id(&json!(format!("shp_{name}"))), "{name}");
        }
        for bad in [
            "seed_".to_owned(),
            "seed_A".to_owned(),
            "seed_a-b".to_owned(),
            "seed_a\n".to_owned(),
            format!("{longest}a"),
            "1".to_owned(),
            format!("I{}", &digits[1..]),
            digits[1..].to_owned(),
        ] {
            assert!(!order_id(&json!(format!("ord_{bad}"))), "{bad}");
            assert!(!shipment_id(&json!(format!("shp_{bad}"))), "{bad}");
        }
        for other in [json!(null), json!(1), json!("ord_seed_1")] {
            assert!(!shipment_id(&other), "{other}");
        }
        assert!(!order_id(&json!("shp_seed_1")));
    }

    #[test]
    fn an_integer_is_safe_and_whole() {
        assert!(integer(&json!(0), 0.0) && integer(&json!(2.0), 1.0));
        for bad in [
            json!(-1),
            json!(0.5),
            json!("1"),
            json!(9_007_199_254_740_992_u64),
        ] {
            assert!(!integer(&bad, 0.0), "{bad}");
        }
        assert!(!integer(&json!(0), 1.0));
        assert!(plain(&json!("a b")) && !plain(&json!(" a")) && !plain(&json!("")));
    }
}
