//! What an extension asks for: `POST /connections/{id}/claim` of `transport-routes.ts`. It is a claim of work, which also
//! says that the extension is there, or its turn to send something to TCGplayer. What is neither goes to the
//! TypeScript API before anything is looked at, and so does one that would pull orders.

use super::{
    ACCEPTED, Connector, Identity, Refusal, finish, grants,
    pairings::Held,
    policy::bearer,
    said::{self, plain},
    skus::Scope,
    unavailable,
    work::{self, Beside, By, Claim},
};
use crate::{
    Row,
    configuration::Which,
    manual::{bind::Said, compose::POLICIES},
    read_on, safe, text, told,
};
use chase_sets_api_mounts::{
    Answer, Call, Failed,
    rows::{self, Bind},
};
use chase_sets_auth_request_actor::hashed;
use chase_sets_channels_live_export_snapshot_runner::{
    policy::{KEY, exports},
    snapshot::Limits,
};
use chase_sets_event_store::{Param, Session, Type, now, room::changes_only_databases};
use chase_sets_projection_runner::js;
use http::{HeaderName, HeaderValue, StatusCode, header};
use serde_json::{Value, json};

/// The note of a claim.
const CLAIM: &str = "claim";
/// How long the body of a claim may be.
pub const LARGEST: usize = 1024;
/// An extension that waits for its turn before it sends anything says 1. Work is only for those.
const TAKES_TURNS: &str = "x-channel-dispatch-protocol";
/// Whether the seller was signed in at TCGplayer when it was last there.
const SIGNED_IN: &str = "x-channel-seller-sign-in";
/// `connectorPolicyDefaults`
pub const POLL_SECONDS: i64 = 60;
pub const OPERATIONS: i64 = 100;
/// How much longer than work the access has to last.
pub const SPARE_MS: i64 = 30_000;
/// What a turn is followed by, and the bounds of what an extension may ask for instead.
const COOLDOWN_MS: i64 = 10_000;
const LONGEST_COOLDOWN_MS: i64 = 600_000;
/// `canaryReservationPrefix`
pub const CANARY: &str = "cor_canary_";

/// Ends a turn. What was sent is not to be followed too soon.
pub const COMPLETE: &str = "UPDATE channel_connector_dispatch_windows
       SET completed = true, not_before = $5::timestamptz + GREATEST(cooldown_ms, $6::integer) * interval '1 millisecond'
       WHERE connection_id = $1 AND pairing_id = $2 AND reservation_id = $3 AND nonce = $4
         AND NOT completed AND not_before > $5::timestamptz
       RETURNING nonce";
/// Begins one, for as long as what was taken may still be sent, unless another is under way.
pub const BEGIN: &str = "WITH eligible AS (
       SELECT claimed_until FROM channel_outbound_operations
       WHERE connection_id = $1 AND claim_owner_id = $2 AND reservation_id = $3
         AND claimant_kind = 'connector' AND status = 'in-flight' AND claimed_until > $5::timestamptz
       UNION ALL
       SELECT claimed_until FROM channel_order_pull_operations
       WHERE connection_id = $1 AND claim_owner_id = $2 AND reservation_id = $3
         AND claimant_kind = 'connector' AND status = 'in-flight' AND claimed_until > $5::timestamptz
       UNION ALL
       SELECT claimed_until FROM channel_live_export_operations
       WHERE connection_id = $1 AND claim_owner_id = $2 AND reservation_id = $3
         AND claimant_kind = 'connector' AND status = 'in-flight' AND claimed_until > $5::timestamptz
       UNION ALL
       SELECT claimed_until FROM channel_tracking_writeback_operations
       WHERE connection_id = $1 AND claim_owner_id = $2 AND reservation_id = $3
         AND claimant_kind = 'connector' AND status = 'in-flight' AND claimed_until > $5::timestamptz
     )
     INSERT INTO channel_connector_dispatch_windows
       (connection_id, pairing_id, reservation_id, nonce, cooldown_ms, not_before, completed)
     SELECT $1, $2, $3, $4, $6::integer,
       MIN(claimed_until) + GREATEST(60000, $6::integer) * interval '1 millisecond', false
     FROM eligible HAVING COUNT(*) > 0
     ON CONFLICT (connection_id) DO UPDATE SET
       pairing_id = EXCLUDED.pairing_id, reservation_id = EXCLUDED.reservation_id,
       nonce = EXCLUDED.nonce, cooldown_ms = EXCLUDED.cooldown_ms,
       not_before = EXCLUDED.not_before, completed = false
     WHERE channel_connector_dispatch_windows.not_before <= $5::timestamptz
       AND channel_connector_dispatch_windows.nonce <> EXCLUDED.nonce
     RETURNING nonce";
/// It was here, and when it is to come again. A time before the last one changes nothing.
pub const SEEN: &str = "UPDATE channel_connector_liveness_authority SET heartbeat_revision=heartbeat_revision+1,
      last_seen_at=$3::timestamptz, served_poll_window_seconds=$4::integer, served_policy_identity=$5,
      heartbeat_due_at=$3::timestamptz + $4::integer * interval '1 second'
     WHERE connection_id=$1 AND live_pairing_id=$2 AND (last_seen_at IS NULL OR last_seen_at < $3::timestamptz)
     RETURNING connection_id";
pub const ALIVE: &str =
    "SELECT live_pairing_id FROM channel_connector_liveness_authority WHERE connection_id=$1";

/// What a claim asks for.
#[derive(Debug, Eq, PartialEq)]
enum Asked {
    Claim(Claim),
    Turn(Turn),
}

/// `ProviderWindow`
#[derive(Debug, Eq, PartialEq)]
struct Turn {
    reservation: String,
    nonce: String,
    begins: bool,
    cooldown_ms: i32,
}

impl Asked {
    /// None of what is neither.
    fn of(body: &[u8]) -> Option<Self> {
        let Value::Object(sent) = serde_json::from_slice(body).ok()? else {
            return None;
        };
        if !sent.contains_key("providerWindow") {
            return Claim::of(&sent).map(Self::Claim);
        }
        let turn = said::record(sent.into(), &["providerWindow"]).ok()?;
        let turn = turn.get("providerWindow")?.clone();
        let turn = said::record(turn, &["reservationId", "nonce", "phase", "cooldownMs"]).ok()?;
        let said = |name| turn.get(name).and_then(Value::as_str);
        let reservation = said("reservationId")?;
        let is_known = (1..=said::LONGEST).contains(&reservation.len())
            && reservation.bytes().all(|byte| byte.is_ascii_graphic())
            && !reservation.starts_with(CANARY);
        let cooldown = match turn.get("cooldownMs") {
            None => COOLDOWN_MS,
            Some(asked) => safe(asked.as_f64()?)
                .filter(|asked| (COOLDOWN_MS..=LONGEST_COOLDOWN_MS).contains(asked))?,
        };
        Some(Self::Turn(Turn {
            reservation: is_known.then(|| reservation.to_owned())?,
            nonce: said("nonce").filter(|nonce| is_random(nonce))?.to_owned(),
            begins: match said("phase")? {
                "begin" => true,
                "complete" => false,
                _ => return None,
            },
            cooldown_ms: i32::try_from(cooldown).ok()?,
        }))
    }
}

/// A random UUID as it is written in small letters.
fn is_random(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            14 => byte == b'4',
            19 => b"89ab".contains(&byte),
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/// The policy of claims as it is now, and the name it is kept under beside who was told of it.
#[derive(Debug, Eq, PartialEq)]
pub struct Served {
    pub lease_ms: i64,
    pub poll_seconds: i64,
    /// How many changes one claim is given.
    pub operations: i64,
    /// Of what it brings in.
    pub limits: Limits,
    identity: String,
}

impl Served {
    /// The body of an answer without work.
    pub fn nothing(&self) -> Value {
        json!({ "reservation": null, "pollWindowSeconds": self.poll_seconds })
    }
}

/// `decodeServedConnectorPolicy` and `deriveServedPolicyIdentity`. None of a document that is none.
fn served(found: &[Row]) -> Result<Option<Served>, Failed> {
    let document = found.first();
    let value = document.map(|row| told(row, "value")).transpose()?;
    let Some(exports) = exports(value.as_ref()) else {
        return Ok(None);
    };
    let member = |name: &str, launch: i64| match &value {
        None => Some(launch),
        Some(value) => value.get(name).and_then(Value::as_f64).and_then(safe),
    };
    let (poll, operations) = (
        member("pollWindowSeconds", POLL_SECONDS),
        member("maxOperationsPerClaim", OPERATIONS),
    );
    let (Some(poll), Some(operations)) = (poll, operations) else {
        return Ok(None);
    };
    let of = |name| document.map_or(Ok(Value::Null), |row| told(row, name));
    if let Some(row) = document
        && plain(text(row, "document_id")?).is_err()
    {
        return Ok(None);
    }
    let identity = js::identity(&json!({
        "policyKey": KEY,
        "source": if document.is_some() { "policy" } else { "fallback" },
        "documentId": of("document_id")?,
        "effectiveFrom": of("effective_from")?,
        "effectiveUntil": of("effective_until")?,
        "value": {
            "leaseMs": exports.lease_ms,
            "pollWindowSeconds": poll,
            "maxOperationsPerClaim": operations,
            "maxIngestBytes": exports.limits.bytes,
            "maxIngestRecords": exports.limits.records,
            "liveExportIntervalSeconds": exports.interval_seconds,
        },
    }));
    Ok(Some(Served {
        lease_ms: exports.lease_ms,
        poll_seconds: poll,
        operations,
        limits: exports.limits,
        identity: hashed(&identity),
    }))
}

/// `safeTransportFailure`: what the extension is told, and the word of its note. Only a claim tells that access is no
/// good.
pub fn refused(refusal: Refusal, route: &str) -> (Answer, &'static str) {
    let (status, code, reason) = match refusal {
        Refusal::InvalidCredential | Refusal::NotFound if route == CLAIM => (
            StatusCode::UNAUTHORIZED,
            "invalid-credential",
            Refusal::NotAllowed,
        ),
        Refusal::InvalidRequest => (StatusCode::BAD_REQUEST, "invalid-input", refusal),
        Refusal::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "unavailable", refusal),
        _ => (
            StatusCode::FORBIDDEN,
            "authorization-refused",
            Refusal::NotAllowed,
        ),
    };
    let mut answer = Answer::new(status, json!({ "code": code }));
    if status == StatusCode::UNAUTHORIZED {
        let bearer = HeaderValue::from_static("Bearer");
        answer.headers.push((header::WWW_AUTHENTICATE, bearer));
    }
    (answer, reason.code())
}

/// The names and values that an answer without work has besides its body.
type Told = (&'static str, String);

impl Connector {
    /// `POST /channel-connector/oauth/connections/{id}/claim`
    pub async fn claim(&self, call: Call) -> Answer {
        // So one there is no room for here may still be handed on.
        changes_only_databases();
        let authorization = call.header("authorization");
        let takes_turns = call.header(TAKES_TURNS).as_deref() == Some("1");
        let signed_in = call.header(SIGNED_IN);
        let connection = call.params.get("id").to_owned();
        let mut identity = Identity::default();
        let done = match authorization.as_deref().and_then(bearer) {
            None => Err(Refusal::InvalidCredential),
            Some(token) => match call.body.read_up_to(LARGEST).await {
                Ok(body) => {
                    let Some((asked, beside)) = said(&body, takes_turns, signed_in.as_deref())
                    else {
                        return Answer::relayed();
                    };
                    let claimed = self.claimed(token, &connection, (&asked, beside), &mut identity);
                    match claimed.await {
                        Ok(None) => return Answer::relayed(),
                        Ok(Some(answer)) => Ok(answer),
                        Err(refusal) => Err(refusal),
                    }
                }
                Err(unread) if unread.status == StatusCode::PAYLOAD_TOO_LARGE => {
                    Err(Refusal::InvalidRequest)
                }
                Err(_) => Err(unavailable("a claim could not be read")),
            },
        };
        let (answer, reason) = match done {
            Ok(answer) => (answer, ACCEPTED),
            Err(refusal) => refused(refusal, CLAIM),
        };
        if self.note(CLAIM, &identity, reason).await.is_err() {
            return refused(Refusal::Unavailable, CLAIM).0;
        }
        if reason != ACCEPTED {
            return answer;
        }
        with(answer, [("x-channel-server-time", now())])
            .unwrap_or_else(|_| refused(Refusal::Unavailable, CLAIM).0)
    }

    /// What the policy of the extension says now.
    pub async fn policy(&self) -> Result<Served, Refusal> {
        let (keys, at) = ([KEY], now());
        let of = [Bind::Texts(&keys), Bind::Text(&at)];
        let found = rows::all(&self.db, POLICIES, &of).await?;
        served(&found)?.ok_or_else(|| unavailable("the policy of the extension is not valid"))
    }

    async fn claimed(
        &self,
        token: &str,
        connection: &str,
        (asked, beside): (&Asked, Beside),
        identity: &mut Identity,
    ) -> Result<Option<Answer>, Refusal> {
        let policy = self.policy().await?;
        let (token, connection) = (plain(token)?, plain(connection)?);
        let grant = grants::by_access(&mut self.auth.session().await?, token).await?;
        let grant = grant.ok_or(Refusal::InvalidCredential)?;
        let of = grant.binding()?;
        if of.connection != connection {
            return Err(Refusal::InvalidCredential);
        }
        let turn = match asked {
            Asked::Claim(claim) => {
                let of = Scope {
                    connection: of.connection,
                    pairing: of.pairing,
                    grant: grant.id()?,
                    account: of.account,
                };
                let grant = &grant;
                let by = By { token, grant, of };
                return self.works(by, claim, &policy, beside, identity).await;
            }
            Asked::Turn(turn) => turn,
        };
        let which = Which {
            account: of.account,
            id: of.connection,
        };
        let mut held = self.hold(which).await?;
        let done = async {
            self.let_in(&mut held, which, (token, &grant), identity)
                .await?;
            takes(&mut held, which.id, of.pairing, &policy, turn).await
        };
        let done = done.await;
        let told = finish(held.db, done).await?;
        Ok(Some(with(Answer::ok(policy.nothing()), told)?))
    }
}

/// What is asked for, and what came with it. None of what is not as agreed, which the TypeScript API says.
fn said(body: &[u8], takes_turns: bool, signed_in: Option<&str>) -> Option<(Asked, Beside)> {
    let signed_in = match signed_in {
        Some(said) => work::signed_in(said, grants::now_ms().ok()?)?,
        None => None,
    };
    let beside = Beside {
        takes_turns,
        signed_in,
    };
    Some((Asked::of(body)?, beside))
}

pub fn with(mut answer: Answer, told: impl IntoIterator<Item = Told>) -> Result<Answer, Failed> {
    for (name, value) in told {
        let value = HeaderValue::from_str(&value).map_err(|_| rows::unread())?;
        answer.headers.push((HeaderName::from_static(name), value));
    }
    Ok(answer)
}

/// Its turn to send something to TCGplayer, which one pairing of a connection has at a time.
async fn takes(
    held: &mut Held,
    connection: &str,
    pairing: &str,
    policy: &Served,
    turn: &Turn,
) -> Result<Vec<Told>, Refusal> {
    if !held.standing.is_active() {
        return Err(Refusal::NotAllowed);
    }
    let (db, at) = (&mut held.db, now());
    // It is kept as a UUID, and the statement tells which of its places take one.
    let nonce = Said::from(&*turn.nonce);
    let params: [Param<'_>; 6] = [
        (&connection, Type::TEXT),
        (&pairing, Type::TEXT),
        (&turn.reservation, Type::TEXT),
        (&nonce, Type::UNKNOWN),
        (&at, Type::TEXT),
        (&turn.cooldown_ms, Type::INT4),
    ];
    let change = if turn.begins { BEGIN } else { COMPLETE };
    if db.query(change, &params).await?.len() == 1 {
        return Ok(vec![("x-channel-provider-window", turn.nonce.clone())]);
    }
    if turn.begins {
        seen(db, connection, pairing, policy, &at).await?;
    }
    Ok(Vec::new())
}

/// `recordConnectorHeartbeat`
pub async fn seen(
    db: &mut Session,
    connection: &str,
    pairing: &str,
    policy: &Served,
    at: &str,
) -> Result<(), Refusal> {
    let poll = i32::try_from(policy.poll_seconds).map_err(|_| Refusal::Unavailable)?;
    let params: [Param<'_>; 5] = [
        (&connection, Type::TEXT),
        (&pairing, Type::TEXT),
        (&at, Type::TEXT),
        (&poll, Type::INT4),
        (&policy.identity, Type::TEXT),
    ];
    if !db.query(SEEN, &params).await?.is_empty() {
        return Ok(());
    }
    let alive = read_on(db, ALIVE, &params[..1]).await?;
    let alive = alive
        .first()
        .and_then(|row| row["live_pairing_id"].as_str());
    (alive == Some(pairing))
        .then_some(())
        .ok_or(Refusal::Conflict)
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONCE: &str = "0a1b2c3d-0000-4000-8000-0123456789ab";

    fn turn(more: Value) -> Value {
        let mut turn = json!({ "reservationId": "cor_1", "nonce": NONCE, "phase": "begin" });
        for (name, value) in more.as_object().unwrap() {
            turn[name] = value.clone();
        }
        json!({ "providerWindow": turn })
    }

    fn asked(body: &Value) -> Option<Asked> {
        Asked::of(body.to_string().as_bytes())
    }

    #[test]
    fn what_is_no_claim_is_left() {
        let nothing = Some(Asked::Claim(Claim::default()));
        assert_eq!(asked(&json!({})), nothing);
        for body in [
            json!({ "capabilities": ["tcgplayer-order-pull"] }),
            json!([]),
            json!(null),
            json!("{}"),
            json!({ "providerWindow": {} }),
            json!({ "providerWindow": null }),
        ] {
            assert_eq!(asked(&body), None, "{body}");
        }
        assert_eq!(Asked::of(b""), None);
        assert_eq!(Asked::of(b"{"), None);
    }

    #[test]
    fn a_turn_is_whole() {
        let whole = |begins, cooldown_ms| {
            Some(Asked::Turn(Turn {
                reservation: "cor_1".into(),
                nonce: NONCE.into(),
                begins,
                cooldown_ms,
            }))
        };
        assert_eq!(asked(&turn(json!({}))), whole(true, 10_000));
        let last = json!({ "phase": "complete", "cooldownMs": 600_000.0 });
        assert_eq!(asked(&turn(last)), whole(false, 600_000));
        for more in [
            json!({ "reservationId": "" }),
            json!({ "reservationId": "a b" }),
            json!({ "reservationId": "cor_canary_1" }),
            json!({ "reservationId": "a".repeat(513) }),
            json!({ "reservationId": 1 }),
            json!({ "nonce": NONCE.to_uppercase() }),
            json!({ "nonce": NONCE.replace("-4", "-1") }),
            json!({ "nonce": NONCE.replace("-8", "-c") }),
            json!({ "nonce": &NONCE[1..] }),
            json!({ "phase": "end" }),
            json!({ "cooldownMs": 9_999 }),
            json!({ "cooldownMs": 600_001 }),
            json!({ "cooldownMs": 10_000.5 }),
            json!({ "cooldownMs": null }),
            json!({ "more": 1 }),
        ] {
            assert_eq!(asked(&turn(more.clone())), None, "{more}");
        }
        let mut beside = turn(json!({}));
        beside["capabilities"] = json!([]);
        assert_eq!(asked(&beside), None);
    }

    fn document(value: Value) -> Vec<Row> {
        let row = json!({
            "document_id": "doc_1",
            "effective_from": "2026-01-01T00:00:00.000Z",
            "effective_until": null,
            "value": value,
        });
        vec![row.as_object().unwrap().clone()]
    }

    #[test]
    fn a_policy_is_served_under_a_name_that_says_all_of_it() {
        let launched = served(&[]).unwrap().unwrap();
        assert_eq!((launched.lease_ms, launched.poll_seconds), (1_800_000, 60));
        let mut value = json!({
            "leaseMs": 1_800_000,
            "pollWindowSeconds": 60,
            "maxOperationsPerClaim": 100,
            "maxIngestBytes": 33_554_432,
            "maxIngestRecords": 100_000,
        });
        let short = served(&document(value.clone())).unwrap().unwrap();
        value["liveExportIntervalSeconds"] = json!(21_600);
        let whole = served(&document(value.clone())).unwrap().unwrap();
        // What a document leaves out is said all the same.
        assert_eq!(short, whole);
        assert_ne!(whole.identity, launched.identity);
        value["pollWindowSeconds"] = json!(0);
        assert_eq!(served(&document(value)).unwrap(), None);
    }

    /// 401 ends what the extension is doing, 403 refuses it, and after anything else it asks again.
    #[test]
    fn only_access_that_is_no_good_is_401() {
        for (refusal, status, code, reason) in [
            (
                Refusal::InvalidCredential,
                401,
                "invalid-credential",
                "authorization-refused",
            ),
            (
                Refusal::NotFound,
                401,
                "invalid-credential",
                "authorization-refused",
            ),
            (
                Refusal::NotAllowed,
                403,
                "authorization-refused",
                "authorization-refused",
            ),
            (
                Refusal::Conflict,
                403,
                "authorization-refused",
                "authorization-refused",
            ),
            (
                Refusal::InvalidRequest,
                400,
                "invalid-input",
                "invalid-request",
            ),
            (Refusal::Unavailable, 503, "unavailable", "unavailable"),
        ] {
            let (answer, noted) = refused(refusal, CLAIM);
            assert_eq!((answer.status.as_u16(), noted), (status, reason));
            assert_eq!(answer.body, json!({ "code": code }));
            assert_eq!(answer.headers.len(), usize::from(status == 401));
            let (elsewhere, noted) = refused(refusal, "ingest");
            let status = if status == 401 { 403 } else { status };
            assert_eq!((elsewhere.status.as_u16(), noted), (status, reason));
            assert!(elsewhere.headers.is_empty());
        }
    }
}
