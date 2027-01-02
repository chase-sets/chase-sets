//! What an extension brings in: orders and exports of TCGplayer, as it has read them. `POST /connections/{id}/ingest`
//! of `transport-routes.ts`. Each is kept once and as it came, and a worker reads it afterwards. What a SKU
//! is answers a question of ours ([`skus`]), and so does what was read of the seller's orders ([`history`])
//! and of the market's prices ([`evidence`]).

use super::{
    ACCEPTED, Connector, Identity, Refusal, claims,
    evidence::{self, Evidence},
    finish, grants,
    history::{self, Read},
    policy::bearer,
    skus::{self, Answers},
    unavailable,
};
use crate::{configuration::Which, manual::snapshot::LOCK};
use chase_sets_api_mounts::{Answer, Call, Failed, LARGEST_BODY};
use chase_sets_channels_live_export_snapshot_runner::snapshot::{Limits, Snapshot};
use chase_sets_event_store::{Param, Session, Type, now, room::changes_only_databases};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

/// The note of it.
const INGEST: &str = "ingest";
const EXPORT: &str = "export";
const ORDER: &str = "order";
/// How an order is sent, as it is seen at the channel.
pub const SHIPPING: &str = "channel-order-fulfillment-observation/v1";
/// `ConnectorInboundKind`
const KINDS: [&str; 3] = [ORDER, EXPORT, SHIPPING];
/// `canarySalePullId`: no canary can be asked for any more, so nothing is taken of one.
const CANARY_PULL: &str = "ready-to-ship-canary:";
const CANARY_LENGTH: usize = 47;
/// How deep a record may go, and how long the name of a member may be.
const DEEPEST: usize = 32;
const LONGEST_NAME: usize = 512;
/// `Number.MAX_SAFE_INTEGER`
const MOST: f64 = 9_007_199_254_740_991.0;

/// Whether it was brought before.
pub const KEPT: &str = "SELECT provider_event_id
     FROM channel_connector_inbound_events
     WHERE provider_event_id = $1
     LIMIT 1";
pub const KEEP: &str = "INSERT INTO channel_connector_inbound_events (
       provider_event_id,
       provider_name,
       event_kind,
       provider_object_reference,
       received_at
     ) VALUES ($1, $2, $3, $4, $5::timestamptz)
     ON CONFLICT (provider_event_id) DO NOTHING
     RETURNING provider_event_id";
pub const PAYLOAD: &str = "INSERT INTO channel_connector_inbound_payloads
    (provider_event_id, inbound_kind, received_at, payload) VALUES ($1,$2,$3::timestamptz,$4::jsonb)";

/// `ConnectorInbound`, which has been looked at whole.
#[derive(Debug, Eq, PartialEq)]
struct Brought {
    kind: &'static str,
    reference: String,
    payload: String,
    is_canary: bool,
}

/// What came of looking at a body.
#[derive(Debug, Eq, PartialEq)]
enum Sent {
    Left,
    Refused,
    Brought(Brought),
    Answered(Answers),
    Read(Read),
    Priced(Evidence),
}

impl Sent {
    fn of(body: &[u8], limits: Limits) -> Self {
        // What only JavaScript can read, it reads.
        let Ok(value) = serde_json::from_slice::<Value>(body) else {
            return Self::Left;
        };
        let kind = value.get("inboundKind").and_then(Value::as_str);
        match kind {
            Some(evidence::KIND) => match Evidence::of(&value, limits.bytes) {
                None => Self::Refused,
                Some(sent) if sent.is_early() => Self::Left,
                Some(sent) => Self::Priced(sent),
            },
            Some(history::KIND) if history::is_far(&value) => Self::Left,
            Some(history::KIND) => {
                Read::of(&value, limits.records).map_or(Self::Refused, Self::Read)
            }
            Some(skus::KIND) => Answers::of(&value).map_or(Self::Refused, Self::Answered),
            _ => Brought::of(&value, limits).map_or(Self::Refused, Self::Brought),
        }
    }
}

impl Brought {
    /// `assertConnectorInbound`
    fn of(value: &Value, limits: Limits) -> Option<Self> {
        let sent = closed(
            value,
            &[
                "inboundKind",
                "externalReference",
                "payload",
                "canaryReservationId",
            ],
        )?;
        let kind = sent.get("inboundKind")?.as_str()?;
        let kind = *KINDS.iter().find(|known| **known == kind)?;
        let reference = sent.get("externalReference")?.as_str()?;
        if !is_reference(reference) {
            return None;
        }
        let reservation = match sent.get("canaryReservationId") {
            None => None,
            Some(of) => Some(of.as_str().filter(|of| {
                kind == ORDER && of.starts_with(claims::CANARY) && js::length(of) == CANARY_LENGTH
            })?),
        };
        let payload = sent.get("payload")?;
        let kept = js::stringify(payload);
        let records = match kind {
            // What is stored has no NUL, so its reader does not look for one.
            EXPORT => {
                Snapshot::read(&kept, limits)?;
                has_no_nul(payload).then_some(&[][..])?
            }
            _ => records(payload, limits.records)?,
        };
        let length = i64::try_from(js::stringify(value).len()).ok()?;
        (length <= limits.bytes).then_some(())?;
        let is_pull = |record: &Value| {
            let pull = record.get("pullId").and_then(Value::as_str);
            kind == ORDER && pull.is_some_and(|pull| pull.starts_with(CANARY_PULL))
        };
        Some(Self {
            kind,
            reference: reference.to_owned(),
            payload: kept,
            is_canary: reservation.is_some() || records.iter().any(is_pull),
        })
    }
}

pub fn closed<'v>(value: &'v Value, known: &[&str]) -> Option<&'v Map<String, Value>> {
    let fields = value.as_object()?;
    fields
        .keys()
        .all(|name| known.contains(&name.as_str()))
        .then_some(fields)
}

/// `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/`
fn is_reference(text: &str) -> bool {
    text.len() <= 512
        && text.starts_with(|first: char| first.is_ascii_alphanumeric())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
}

/// The records of an order, which nobody has read yet.
fn records(payload: &Value, most: i64) -> Option<&[Value]> {
    let payload = closed(payload, &["version", "records"])?;
    let is_first = payload.get("version")?.as_f64() == Some(1.0);
    let records = payload.get("records")?.as_array()?;
    let count = i64::try_from(records.len()).ok()?;
    let is_plain = |record: &Value| record.is_object() && is_opaque(record, 0);
    (is_first && (1..=most).contains(&count) && records.iter().all(is_plain)).then_some(records)
}

/// `assertOpaqueJson`. No text of a body this host reads is longer than the policy allows one to be.
pub fn is_opaque(value: &Value, depth: usize) -> bool {
    depth <= DEEPEST
        && match value {
            Value::Null | Value::Bool(_) => true,
            Value::String(text) => !text.contains('\0'),
            Value::Number(number) => number.as_f64().is_some_and(|number| number.abs() <= MOST),
            Value::Array(items) => items.iter().all(|item| is_opaque(item, depth + 1)),
            Value::Object(fields) => fields.iter().all(|(name, item)| {
                !name.is_empty()
                    && js::length(name) <= LONGEST_NAME
                    && !["__proto__", "prototype", "constructor"].contains(&name.as_str())
                    && !name.contains('\0')
                    && is_opaque(item, depth + 1)
            }),
        }
}

/// The names in it are known by now.
fn has_no_nul(value: &Value) -> bool {
    match value {
        Value::String(text) => !text.contains('\0'),
        Value::Array(items) => items.iter().all(has_no_nul),
        Value::Object(fields) => fields.values().all(has_no_nul),
        Value::Null | Value::Bool(_) | Value::Number(_) => true,
    }
}

/// What is kept for a worker.
pub struct Inbound<'a> {
    pub kind: &'a str,
    pub reference: &'a str,
    pub payload: &'a str,
}

/// `admitConnectorInbound`. What was brought before is not kept again, whatever it says now. Whether it is new is told.
pub async fn keep(
    db: &mut Session,
    connection: &str,
    inbound: Inbound<'_>,
    at: &str,
) -> Result<bool, Failed> {
    let Inbound {
        kind,
        reference,
        payload,
    } = inbound;
    // Each has a number, and who reads them goes by it. So none gets one while an earlier one may still come.
    let lock = js::stringify(&json!(["channels.connector-inbound", connection, kind]));
    db.query(LOCK, &[(&lock, Type::TEXT)]).await?;
    let id = js::stringify(&json!([connection, kind, reference]));
    let by = "channel-connector";
    let params: [Param<'_>; 5] = [
        (&id, Type::TEXT),
        (&by, Type::TEXT),
        (&kind, Type::TEXT),
        (&reference, Type::TEXT),
        (&at, Type::TEXT),
    ];
    if !db.query(KEPT, &params[..1]).await?.is_empty() || db.query(KEEP, &params).await?.is_empty()
    {
        return Ok(false);
    }
    let params: [Param<'_>; 4] = [
        (&id, Type::TEXT),
        (&kind, Type::TEXT),
        (&at, Type::TEXT),
        (&payload, Type::TEXT),
    ];
    db.query(PAYLOAD, &params).await?;
    Ok(true)
}

impl Connector {
    /// `POST /channel-connector/oauth/connections/{id}/ingest`
    pub async fn ingest(&self, call: Call) -> Answer {
        // So what is not for this host may still be handed on.
        changes_only_databases();
        let mut identity = Identity::default();
        let (answer, reason) = match self.brought(call, &mut identity).await {
            Ok(true) => (Answer::new(StatusCode::ACCEPTED, json!({})), ACCEPTED),
            Ok(false) => return Answer::relayed(),
            Err(refusal) => claims::refused(refusal, INGEST),
        };
        match self.note(INGEST, &identity, reason).await {
            Ok(()) => answer,
            Err(_) => claims::refused(Refusal::Unavailable, INGEST).0,
        }
    }

    /// False of what is not for this host, which then has done nothing of it.
    async fn brought(&self, call: Call, identity: &mut Identity) -> Result<bool, Refusal> {
        let authorization = call.header("authorization");
        let token = authorization.as_deref().and_then(bearer);
        let token = token.ok_or(Refusal::InvalidCredential)?;
        // Only who is let in has a body read.
        let grant = grants::by_access(&mut self.auth.session().await?, token).await?;
        let grant = grant.ok_or(Refusal::InvalidCredential)?;
        let of = grant.binding()?;
        if of.connection != call.params.get("id") {
            return Err(Refusal::InvalidCredential);
        }
        let limits = self.policy().await?.limits;
        let body = match call.body.read_up_to(LARGEST_BODY).await {
            Ok(body) => body,
            // One that would need too much here is handed on by the host.
            Err(answer) if answer.status == StatusCode::PAYLOAD_TOO_LARGE => return Ok(false),
            Err(_) => return Err(unavailable("an upload could not be read")),
        };
        let sent = Sent::of(&body, limits);
        let which = Which {
            account: of.account,
            id: of.connection,
        };
        let brought = match sent {
            Sent::Left => return Ok(false),
            Sent::Refused => return Err(Refusal::InvalidRequest),
            Sent::Answered(answers) => {
                self.answered(which, (token, &grant), answers, identity)
                    .await?;
                return Ok(true);
            }
            Sent::Read(read) => {
                self.read(which, (token, &grant), read, identity).await?;
                return Ok(true);
            }
            Sent::Priced(sent) => {
                self.priced(which, (token, &grant), sent, identity).await?;
                return Ok(true);
            }
            Sent::Brought(brought) => brought,
        };
        let mut held = self.hold(which).await?;
        let done = async {
            // Who paired it may have left the account since. What was read for the account still counts.
            self.known(&mut held, which, (token, &grant), identity)
                .await?;
            if brought.is_canary {
                return Err(Refusal::NotAllowed);
            }
            let inbound = Inbound {
                kind: brought.kind,
                reference: &brought.reference,
                payload: &brought.payload,
            };
            keep(&mut held.db, which.id, inbound, &now()).await?;
            Ok(())
        };
        let done = done.await;
        finish(held.db, done).await?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMITS: Limits = Limits {
        records: 3,
        bytes: 1_048_576,
    };

    fn order(record: Value) -> Value {
        json!({
            "inboundKind": "order",
            "externalReference": "tcgplayer-orders:1",
            "payload": { "version": 1, "records": [record] },
        })
    }

    fn with(mut value: Value, name: &str, is: Value) -> Value {
        value[name] = is;
        value
    }

    fn sent(value: &Value) -> Sent {
        Sent::of(value.to_string().as_bytes(), LIMITS)
    }

    fn brought(value: &Value) -> Option<Brought> {
        match sent(value) {
            Sent::Brought(brought) => Some(brought),
            Sent::Refused => None,
            Sent::Left | Sent::Answered(_) | Sent::Read(_) | Sent::Priced(_) => {
                panic!("no order and no export: {value}")
            }
        }
    }

    #[test]
    fn what_answers_a_question_is_told_apart() {
        let answer = json!({ "inboundKind": skus::KIND, "results": [{
            "skuId": "1", "evidenceDigest": "a".repeat(64), "claim": 1, "outcome": { "kind": "sku-absent" },
        }] });
        assert!(matches!(sent(&answer), Sent::Answered(_)));
        assert_eq!(sent(&json!({ "inboundKind": skus::KIND })), Sent::Refused);
        let prices = json!({ "inboundKind": evidence::KIND });
        assert_eq!(sent(&prices), Sent::Refused);
        assert_eq!(
            sent(&json!({ "inboundKind": history::KIND })),
            Sent::Refused
        );
        let far = json!({ "order": { "soldAt": "9999-12-31T23:00:00-05:00" } });
        let far = json!({ "inboundKind": history::KIND, "result": far });
        assert_eq!(sent(&far), Sent::Left);
        for body in [
            &b""[..],
            b"{",
            b"{\"a\":\"\\ud800\"}",
            b"\xff",
            b"\xef\xbb\xbf{}",
        ] {
            assert_eq!(Sent::of(body, LIMITS), Sent::Left, "{body:?}");
        }
        for value in [
            json!(null),
            json!([]),
            json!("order"),
            json!({}),
            json!({ "inboundKind": "orders" }),
        ] {
            assert_eq!(sent(&value), Sent::Refused, "{value}");
        }
    }

    #[test]
    fn an_order_is_kept_as_javascript_writes_it() {
        let body = br#"{"payload":{"records":[{"a":1.0,"b":"\u00e9","a":2e0}],"version":1},
            "externalReference":"A","inboundKind":"order"}"#;
        let Sent::Brought(brought) = Sent::of(body, LIMITS) else {
            panic!("an order");
        };
        assert_eq!((brought.kind, &*brought.reference), (ORDER, "A"));
        let payload = serde_json::from_str::<Value>(&brought.payload).unwrap();
        assert_eq!(
            payload,
            json!({ "version": 1, "records": [{ "a": 2, "b": "é" }] })
        );
        assert!(brought.payload.contains("\"a\":2,") || brought.payload.contains("\"a\":2}"));
        assert!(!brought.is_canary);
    }

    #[test]
    fn an_order_has_a_name_and_some_records() {
        let whole = order(json!({ "orderId": "1" }));
        assert!(brought(&whole).is_some());
        assert!(brought(&with(whole.clone(), "inboundKind", SHIPPING.into())).is_some());
        let longest = format!("a{}", "-".repeat(511));
        assert!(
            brought(&with(
                whole.clone(),
                "externalReference",
                longest.clone().into()
            ))
            .is_some()
        );
        for (name, is) in [
            ("more", json!(1)),
            ("externalReference", json!("")),
            ("externalReference", json!(".a")),
            ("externalReference", json!("a b")),
            ("externalReference", json!("a\n")),
            ("externalReference", json!(format!("{longest}-"))),
            ("externalReference", json!(1)),
            ("payload", json!(null)),
            ("payload", json!({ "version": 2, "records": [{}] })),
            ("payload", json!({ "version": "1", "records": [{}] })),
            ("payload", json!({ "version": 1, "records": [] })),
            (
                "payload",
                json!({ "version": 1, "records": [{}, {}, {}, {}] }),
            ),
            ("payload", json!({ "version": 1, "records": [[]] })),
            ("payload", json!({ "version": 1, "records": [null] })),
            (
                "payload",
                json!({ "version": 1, "records": [{}], "more": 1 }),
            ),
            ("canaryReservationId", json!(null)),
            ("canaryReservationId", json!("cor_canary_1")),
        ] {
            assert_eq!(
                brought(&with(whole.clone(), name, is.clone())),
                None,
                "{name}: {is}"
            );
        }
    }

    #[test]
    fn a_record_is_plain_json() {
        let deep = |levels: usize| (0..levels).fold(json!(1), |inner, _| json!({ "a": inner }));
        let name = |length: usize| json!({ ("n".repeat(length)): 1 });
        for record in [
            json!({}),
            json!({ "a": [null, true, "é", -9_007_199_254_740_991_i64, 0.5] }),
            deep(DEEPEST),
            name(LONGEST_NAME),
        ] {
            assert!(brought(&order(record.clone())).is_some(), "{record}");
        }
        for record in [
            json!({ "a": 9_007_199_254_740_992_i64 }),
            json!({ "a": 1e300 }),
            json!({ "a": "\0" }),
            json!({ "\0": 1 }),
            json!({ "": 1 }),
            json!({ "constructor": 1 }),
            json!({ "a": [{ "__proto__": 1 }] }),
            deep(DEEPEST + 1),
            name(LONGEST_NAME + 1),
        ] {
            assert_eq!(brought(&order(record.clone())), None, "{record}");
        }
    }

    #[test]
    fn nothing_of_a_canary_is_taken() {
        let id = format!("{}{}", claims::CANARY, "0".repeat(36));
        assert_eq!(id.len(), CANARY_LENGTH);
        let whole = order(json!({ "pullId": "ready-to-ship-canary:1" }));
        assert!(brought(&whole).unwrap().is_canary);
        // Only of orders.
        let shipping = with(whole.clone(), "inboundKind", SHIPPING.into());
        assert!(!brought(&shipping).unwrap().is_canary);
        assert_eq!(
            brought(&with(shipping, "canaryReservationId", (*id).into())),
            None
        );
        let plain = order(json!({ "pullId": "pull_1" }));
        assert!(!brought(&plain).unwrap().is_canary);
        assert!(
            brought(&with(plain, "canaryReservationId", (*id).into()))
                .unwrap()
                .is_canary
        );
    }

    /// A number can be longer as JavaScript writes it than it was sent.
    #[test]
    fn what_is_written_is_within_the_policy() {
        let many = format!("[{}1]", "1e9,".repeat(200_000));
        let text = order(json!({ "a": "here" })).to_string();
        let text = text.replace("\"here\"", &many);
        assert!(text.len() < LARGEST_BODY);
        assert_eq!(Sent::of(text.as_bytes(), LIMITS), Sent::Refused);
        let wider = Limits {
            bytes: 4 * LIMITS.bytes,
            ..LIMITS
        };
        assert!(matches!(Sent::of(text.as_bytes(), wider), Sent::Brought(_)));
    }
}
