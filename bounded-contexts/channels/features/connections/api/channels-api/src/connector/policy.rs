//! What an extension is told before it uploads: how long it waits between two requests to TCGplayer, and how each
//! listing it has taken stands there. `staged-import-dispatch-policy.ts` of the connector feed and its route.
//!
//! It reads only. Nothing is taken, kept for longer or reported here.

use super::{
    Connector, Identity, Refusal, Told, basis, done, finish, grants, pairings::Held, said::plain,
};
use crate::{
    Row,
    configuration::Which,
    digest,
    manual::compose::{BATCH, Dial, POLICIES},
    read_on, text, told,
};
use chase_sets_api_mounts::{Answer, Failed};
use chase_sets_event_store::{DbError, Param, Session, Type, now};
use http::StatusCode;
use serde_json::{Value, json};
use url::form_urlencoded;

/// `tcgplayerStagedImportDispatchPolicy`. Without a document there is no pace, and so no upload.
pub const PACE: Dial = Dial {
    key: "channels.tcgplayer-staged-import-dispatch",
    name: "minimumRequestStartIntervalSeconds",
    launch: 60,
    least: 60,
    most: 600,
};
/// `stagedImportDispatchApplicability`
pub const APPLIES: &str = "founder-staged-import-all-provider-requests";
/// `stagedImportMaxBatchRows`: how many listings one upload of an extension has, whatever the policy of them allows.
pub const MOST: i64 = 250;

pub const LOCK: &str = "LOCK TABLE platform_policy_documents IN SHARE MODE";
pub const LAST: &str = "SELECT (SELECT h.event_id FROM platform_policy_document_history h
       WHERE h.document_id=d.document_id ORDER BY h.history_id DESC LIMIT 1) AS event_id
       FROM platform_policy_documents d WHERE d.document_id=$1";
/// Whether the extension still has all of what it says it took.
pub const HOLDS: &str = "SELECT count(*) > 0 AND bool_and(COALESCE(connection_id=$2 AND claimant_kind='connector'
          AND claim_owner_id=$3 AND status='in-flight' AND claimed_until > $4::timestamptz, false)) AS valid
         FROM channel_outbound_operations WHERE reservation_id=$1";
pub const SELLER: &str = "SELECT seller_digest,mismatch_at FROM channel_tcgplayer_seller_bindings WHERE connection_id=$1";
/// What it took, with the listing at TCGplayer only where the change is still the one that is wanted.
pub const MEMBERS: &str = r#"SELECT o.operation_id AS "operationId", o.attempt_id AS "attemptId",
                  o.claim_generation::text AS "claimGeneration",
                  CASE WHEN o.sent_claim_generation=o.claim_generation THEN o.sent_payload_digest
                    ELSE o.payload_digest END AS "payloadDigest",
                  o.source_desired_state_sequence::text AS "desiredStateSequence",
                  o.channel_listing_id AS "channelListingId", o.listing_revision::text AS "listingRevision",
                  l.external_listing_id AS "externalListingId", l.listing_id IS NOT NULL AS "current"
             FROM channel_outbound_operations o
             LEFT JOIN channels_channel_listing_links l
               ON l.connection_id=o.connection_id AND l.channel_listing_id=o.channel_listing_id
              AND l.listing_id=o.listing_id AND l.last_desired_state_sequence=o.source_desired_state_sequence
              AND l.last_desired_listing_revision=o.listing_revision AND l.last_desired_intent=o.operation_kind
              AND l.last_desired_state_hash=o.source_desired_state_hash AND l.publish_state <> 'blocked'
            WHERE o.reservation_id=$1 AND o.connection_id=$2 AND o.claim_owner_id=$3
              AND o.claimant_kind='connector' AND o.status='in-flight' AND o.claimed_until > $4::timestamptz
            ORDER BY o.operation_id LIMIT $5"#;

/// Why it is told nothing.
#[derive(Debug, Eq, PartialEq)]
enum Stop {
    Refused(Refusal),
    /// The pace is not known, and the extension waits until it is.
    NoPace,
}

impl From<Refusal> for Stop {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

impl From<DbError> for Stop {
    fn from(error: DbError) -> Self {
        Self::Refused(error.into())
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Refused(failed.into())
    }
}

impl Stop {
    /// This route says less than those of a pairing, and in other words.
    fn told(&self) -> Told {
        let (status, code, reason) = match self {
            Self::NoPace => (
                StatusCode::SERVICE_UNAVAILABLE,
                "staged-import-policy-unavailable",
                Refusal::Unavailable,
            ),
            Self::Refused(Refusal::InvalidRequest) => (
                StatusCode::BAD_REQUEST,
                "invalid-input",
                Refusal::InvalidRequest,
            ),
            Self::Refused(Refusal::InvalidCredential | Refusal::NotAllowed) => (
                StatusCode::FORBIDDEN,
                "authorization-refused",
                Refusal::NotAllowed,
            ),
            Self::Refused(_) => return unavailable(),
        };
        (Answer::new(status, json!({ "code": code })), reason.code())
    }
}

/// It may be asked again.
pub fn unavailable() -> Told {
    let status = StatusCode::SERVICE_UNAVAILABLE;
    (
        Answer::new(status, json!({ "code": "unavailable" })),
        Refusal::Unavailable.code(),
    )
}

/// How much is told of what the extension took. Each asks for what it was built to read.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Basis {
    Current,
    SparseStaged,
    StagedLeftovers,
}

impl Basis {
    fn of(name: &str) -> Option<Self> {
        Some(match name {
            "current" => Self::Current,
            "sparse-staged" => Self::SparseStaged,
            "staged-leftovers" => Self::StagedLeftovers,
            _ => return None,
        })
    }
}

#[derive(Debug, Eq, PartialEq)]
struct Asked {
    reservation: String,
    nonce: String,
    basis: Option<Basis>,
}

/// Two things are said, and a third where there is a basis. What has another name or is no word is refused as
/// anything that went wrong: the extension asks again.
fn asked(query: &str) -> Result<Asked, Refusal> {
    let said: Vec<_> = form_urlencoded::parse(query.as_bytes()).collect();
    let basis = match said.iter().find(|(name, _)| name == "basis") {
        Some((_, basis)) => Some(Basis::of(basis).ok_or(Refusal::InvalidRequest)?),
        None => None,
    };
    if said.len() != if basis.is_some() { 3 } else { 2 } {
        return Err(Refusal::InvalidRequest);
    }
    let (mut reservation, mut nonce) = (None, None);
    for (name, value) in said {
        match &*name {
            "reservationId" => reservation = Some(value.into_owned()),
            "requestNonce" => nonce = Some(value.into_owned()),
            "basis" => {}
            _ => {
                return Err(super::unavailable(
                    "the pace is asked for with another word",
                ));
            }
        }
    }
    let word = |said: Option<String>| {
        let word = said.filter(|said| plain(said).is_ok());
        word.ok_or_else(|| super::unavailable("the pace is asked for without a word it needs"))
    };
    let (reservation, nonce) = (word(reservation)?, word(nonce)?);
    let is_hex = |byte: u8| matches!(byte, b'0'..=b'9' | b'a'..=b'f');
    if nonce.len() != 32 || !nonce.bytes().all(is_hex) {
        return Err(Refusal::InvalidRequest);
    }
    Ok(Asked {
        reservation,
        nonce,
        basis,
    })
}

/// The token of `Authorization: Bearer`.
pub fn bearer(header: &str) -> Option<&str> {
    let token = header.strip_prefix("Bearer ")?;
    let is_known = |byte: u8| byte.is_ascii_alphanumeric() || b"._~-".contains(&byte);
    (!token.is_empty() && token.bytes().all(is_known)).then_some(token)
}

impl Connector {
    /// `GET /channel-connector/oauth/tcgplayer-staged-import-dispatch-policy`
    pub async fn pace(
        &self,
        authorization: Option<&str>,
        query: &str,
        identity: &mut Identity,
    ) -> Told {
        let paced = self.paced(authorization, query, identity).await;
        paced.map_or_else(|stop| stop.told(), done)
    }

    async fn paced(
        &self,
        authorization: Option<&str>,
        query: &str,
        identity: &mut Identity,
    ) -> Result<Value, Stop> {
        let token = authorization.and_then(bearer);
        let token = token.ok_or(Refusal::InvalidCredential)?;
        let asked = asked(query)?;
        let token =
            plain(token).map_err(|_| super::unavailable("the access is not one of ours"))?;
        let grant = grants::by_access(&mut self.auth.session().await?, token).await?;
        let grant = grant.ok_or(Refusal::InvalidCredential)?;
        let of = grant.binding()?;
        let which = Which {
            account: of.account,
            id: of.connection,
        };
        let mut held = self.hold(which).await?;
        let done = async {
            self.let_in(&mut held, which, (token, &grant), identity)
                .await?;
            if !held.standing.is_active() {
                return Err(Refusal::NotAllowed.into());
            }
            answer(&mut held, which.id, of.pairing, &asked).await
        };
        let done = done.await;
        finish(held.db, done).await
    }
}

async fn answer(
    held: &mut Held,
    connection: &str,
    pairing: &str,
    asked: &Asked,
) -> Result<Value, Stop> {
    let (db, at) = (&mut held.db, now());
    let its_own: [Param<'_>; 4] = [
        (&asked.reservation, Type::TEXT),
        (&connection, Type::TEXT),
        (&pairing, Type::TEXT),
        (&at, Type::TEXT),
    ];
    let holds = read_on(db, HOLDS, &its_own).await?;
    let holds = holds.first().and_then(|row| row.get("valid"));
    if holds != Some(&Value::Bool(true)) {
        return Err(Refusal::NotAllowed.into());
    }
    // Whatever went wrong, it is the pace that is not known.
    let policy = match in_force(db, &at).await {
        Ok(Some(policy)) => policy,
        Ok(None) => {
            super::unavailable("no pace is in force");
            return Err(Stop::NoPace);
        }
        Err(why) => {
            super::unavailable(why);
            return Err(Stop::NoPace);
        }
    };
    let dispatch = json!({
        "schemaVersion": 1,
        "policyKey": PACE.key,
        "unit": "seconds",
        "applicability": APPLIES,
        "connectionId": connection,
        "pairingId": pairing,
        "reservationId": asked.reservation,
        "requestNonce": asked.nonce,
        "policy": policy,
    });
    let Some(basis) = asked.basis else {
        return Ok(dispatch);
    };
    let (batch, _) = BATCH.read(&documents(db, &BATCH, &at).await?)?;
    let most = batch.min(MOST);
    let seller = read_on(db, SELLER, &[(&connection, Type::TEXT)]).await?;
    let seller = seller.first().map(|row| told(row, "seller_digest"));
    let seller = seller.transpose()?;
    let [reservation, of, by, until] = its_own;
    let params: [Param<'_>; 5] = [reservation, of, by, until, (&(most + 1), Type::INT8)];
    let mut members = read_on(db, MEMBERS, &params).await?;
    if basis != Basis::Current {
        let has_leftovers = basis == Basis::StagedLeftovers;
        basis::add(db, connection, &at, &mut members, has_leftovers).await?;
    }
    Ok(json!({
        "dispatch": dispatch,
        "maxRows": most,
        "members": members,
        "seller": seller,
    }))
}

async fn documents(db: &mut Session, of: &Dial, at: &str) -> Result<Vec<Row>, Failed> {
    let keys = [of.key];
    read_on(
        db,
        POLICIES,
        &[(&&keys[..], Type::TEXT_ARRAY), (&at, Type::TEXT)],
    )
    .await
}

/// `resolveStagedImportDispatchPolicy`: the document that says the pace, which nobody changes before this is
/// answered. Its revision names every part of it, so the extension sees when one has changed.
async fn in_force(db: &mut Session, at: &str) -> Result<Option<Value>, Failed> {
    db.batch(LOCK).await?;
    let found = documents(db, &PACE, at).await?;
    let (seconds, Some(document)) = PACE.read(&found)? else {
        return Ok(None);
    };
    let id = text(document, "document_id")?;
    let last = read_on(db, LAST, &[(&id, Type::TEXT)]).await?;
    let event = last.first().and_then(|row| row["event_id"].as_str());
    let event = event.filter(|event| !event.is_empty());
    let Some(event) = event.filter(|_| plain(id).is_ok()) else {
        return Ok(None);
    };
    let (from, until) = (
        told(document, "effective_from")?,
        told(document, "effective_until")?,
    );
    let value = json!({ PACE.name: seconds });
    let revision = digest(&json!([
        PACE.key,
        "TcgplayerStagedImportDispatchPolicy/v1",
        "seconds",
        APPLIES,
        id,
        from,
        until,
        event,
        value,
    ]));
    Ok(Some(json!({
        "source": "policy",
        "documentId": id,
        "effectiveFrom": from,
        "effectiveUntil": until,
        "resolvedAt": at,
        "value": value,
        "revision": revision,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONCE: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn each_thing_is_asked_once() {
        let whole = format!("reservationId=res%3A1&requestNonce={NONCE}");
        let read = |basis| Asked {
            reservation: "res:1".into(),
            nonce: NONCE.into(),
            basis,
        };
        assert_eq!(asked(&whole), Ok(read(None)));
        for (name, basis) in [
            ("current", Basis::Current),
            ("sparse-staged", Basis::SparseStaged),
            ("staged-leftovers", Basis::StagedLeftovers),
        ] {
            assert_eq!(
                asked(&format!("basis={name}&{whole}")),
                Ok(read(Some(basis)))
            );
        }
        for query in [
            "",
            "reservationId=res",
            &format!("requestNonce={NONCE}"),
            &format!("{whole}&basis="),
            &format!("{whole}&basis=mirror"),
            &format!("{whole}&basis=current&basis=current"),
            &format!("{whole}&reservationId=res"),
            &format!("{whole}&more=1"),
            &format!("reservationId=a&requestNonce={}", NONCE.to_uppercase()),
            &format!("reservationId=a&requestNonce={NONCE}0"),
        ] {
            assert_eq!(asked(query), Err(Refusal::InvalidRequest), "{query}");
        }
        for query in [
            &format!("reservationId=a+b&requestNonce={NONCE}"),
            &format!("reservationId=&requestNonce={NONCE}"),
            &format!("reservationId={}&requestNonce={NONCE}", "r".repeat(513)),
            "reservationId=a&requestNonce=",
            "reservationId=a&reservationId=a",
            "reservationId=a&more=1",
            "reservationId=a&basis=current&basis=mirror",
        ] {
            assert_eq!(asked(query), Err(Refusal::Unavailable), "{query}");
        }
    }

    #[test]
    fn a_token_is_one_word_of_plain_letters() {
        assert_eq!(bearer("Bearer cc_at_a.b~c-1"), Some("cc_at_a.b~c-1"));
        for header in [
            "",
            "Bearer",
            "Bearer ",
            "bearer a",
            "Bearer  a",
            "Bearer a b",
            "Bearer a+b",
            "Basic a",
        ] {
            assert_eq!(bearer(header), None, "{header}");
        }
    }

    /// The extension reads the code, and the note keeps one of its own reasons.
    #[test]
    fn a_refusal_says_one_of_four_words() {
        for (stop, status, code, reason) in [
            (
                Stop::NoPace,
                503,
                "staged-import-policy-unavailable",
                "unavailable",
            ),
            (
                Refusal::InvalidRequest.into(),
                400,
                "invalid-input",
                "invalid-request",
            ),
            (
                Refusal::InvalidCredential.into(),
                403,
                "authorization-refused",
                "authorization-refused",
            ),
            (
                Refusal::NotAllowed.into(),
                403,
                "authorization-refused",
                "authorization-refused",
            ),
            (Refusal::NotFound.into(), 503, "unavailable", "unavailable"),
            (Refusal::Conflict.into(), 503, "unavailable", "unavailable"),
            (DbError::Lost.into(), 503, "unavailable", "unavailable"),
        ] {
            let (answer, noted) = stop.told();
            assert_eq!(
                (answer.status.as_u16(), noted),
                (status, reason),
                "{stop:?}"
            );
            assert_eq!(answer.body, json!({ "code": code }));
        }
    }
}
