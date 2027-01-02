//! What a seller says of how a connection publishes their listings: the changes of
//! `listing-composition/api/route.ts`, by the rules of `domain/configuration.ts` over the events that
//! `domain/codecs.ts` reads.

pub mod history;

use crate::{NAME, holds_null, refused, safe, sent};
use chase_sets_api_mounts::{Answer, Body, Failed, Params, coerce};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, Session, StoreError, Type, append, column,
    read_stream,
};
use history::{Configuration, Mapping, Message, Settings, closed, text};
use http::StatusCode;
use serde_json::{Value, json};

pub const SETTINGS_SAID: &str = "channels.channel-publication-configuration.settings-replaced";
pub const MESSAGE_SAID: &str =
    "channels.channel-publication-configuration.shipped-message-replaced";
pub const CANDIDATES_FOUND: &str =
    "channels.channel-publication-configuration.mapping-candidate-recorded";
pub const MAPPING_DECIDED: &str =
    "channels.channel-publication-configuration.mapping-review-decided";

/// `ownsConnection`, with the channel it is one to.
const OWNED: &str = "SELECT provider_key FROM channels_connection_facts WHERE account_id=$1 AND connection_id=$2 LIMIT 1";

/// `channelMappingDimensions`
pub const DIMENSIONS: [&str; 3] = ["category", "condition", "attribute"];
const DECISIONS: [&str; 4] = ["accept", "auto-accept", "reject", "revoke"];

/// The channel whose buyers are told that an order was shipped.
const TOLD_OF_SHIPPING: &str = "tcgplayer";

const OVERTAKEN: &str = "stream-version-conflict";

/// `ConfigurationDecision`
#[derive(Debug, PartialEq)]
enum Decided {
    Event(&'static str, Value),
    Unchanged,
    Refused(&'static str),
}

fn invalid() -> Answer {
    refused(StatusCode::BAD_REQUEST, "invalid_input")
}

/// `ChannelCommandResult`. Only who was overtaken is told so by the status.
fn refusal(code: &str) -> Answer {
    let status = match code == OVERTAKEN {
        true => StatusCode::CONFLICT,
        false => StatusCode::OK,
    };
    Answer::new(status, json!({ "kind": "refused", "code": code }))
}

fn settled(kind: &str, version: i64) -> Answer {
    Answer::ok(json!({ "kind": kind, "streamVersion": version }))
}

/// The version of the configuration the seller has seen.
fn seen(body: &Value) -> Option<i64> {
    let version = body.get("expectedStreamVersion")?.as_f64().and_then(safe);
    version.filter(|version| *version >= 0)
}

/// `PUT /publication/{connectionId}/settings`
pub async fn settings(
    db: &Pool,
    which: Which<'_>,
    body: Body,
    context: &Context,
) -> Result<Answer, Failed> {
    let body = match sent(body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(refused) => return Ok(refused),
    };
    let said = || {
        closed(&body, &["expectedStreamVersion", "settings"], &[])?;
        seen(&body).zip(Settings::asked(&body["settings"]))
    };
    let Some((seen, settings)) = said() else {
        return Ok(invalid());
    };
    let decide = |kept: &Configuration| match kept.settings.as_ref() == Some(&settings) {
        true => Decided::Unchanged,
        false => {
            let said = json!({ "connectionId": which.id, "settings": settings.told() });
            Decided::Event(SETTINGS_SAID, said)
        }
    };
    change(db, which, None, seen, context, decide).await
}

/// `PUT /publication/{connectionId}/shipped-message`
pub async fn message(
    db: &Pool,
    which: Which<'_>,
    body: Body,
    context: &Context,
) -> Result<Answer, Failed> {
    let body = match sent(body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(refused) => return Ok(refused),
    };
    let said = || {
        closed(&body, &["expectedStreamVersion", "shippedMessage"], &[])?;
        let message = Message::of(&body["shippedMessage"])?;
        seen(&body).zip(Some(message.trimmed()))
    };
    let Some((seen, message)) = said() else {
        return Ok(invalid());
    };
    let decide = |kept: &Configuration| match kept.message.as_ref() == Some(&message) {
        true => Decided::Unchanged,
        false => {
            let said = json!({ "connectionId": which.id, "shippedMessage": message.told() });
            Decided::Event(MESSAGE_SAID, said)
        }
    };
    change(db, which, Some(TOLD_OF_SHIPPING), seen, context, decide).await
}

/// `POST /publication/{connectionId}/mappings/{dimension}/{sourceKey}/decision`
pub async fn mapping(
    db: &Pool,
    which: Which<'_>,
    params: &Params,
    body: Body,
    context: &Context,
) -> Result<Answer, Failed> {
    let mut dimensions = DIMENSIONS.into_iter();
    let dimension = dimensions.find(|dimension| *dimension == params.get("dimension"));
    // The route decodes it once more than the router does.
    let key = coerce::decode_uri_component(params.get("sourceKey"));
    let (Some(dimension), Some(key)) = (dimension, key) else {
        return Ok(invalid());
    };
    let body = match sent(body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(refused) => return Ok(refused),
    };
    let Some((seen, said)) = Said::of(&body).filter(|_| text(&json!(key), 512)) else {
        return Ok(invalid());
    };
    let decide = |kept: &Configuration| {
        let mapping = kept.mappings.get(&(dimension.to_owned(), key.clone()));
        let decided = mapping.ok_or("unknown-mapping");
        let mapping = match decided.and_then(|mapping| said.over(mapping)) {
            Ok(mapping) => mapping,
            Err(code) => return Decided::Refused(code),
        };
        let said = json!({
            "connectionId": which.id,
            "dimension": dimension,
            "sourceKey": key,
            "targetKey": said.target.as_ref().filter(|_| mapping.is_accepted()),
            "confidenceTier": mapping.tier,
            "reviewStatus": mapping.status,
            "evidence": mapping.evidence,
        });
        Decided::Event(MAPPING_DECIDED, said)
    };
    change(db, which, None, seen, context, decide).await
}

/// What a seller decides of a mapping.
#[derive(Clone, Debug, PartialEq)]
struct Said {
    decision: &'static str,
    target: Option<String>,
}

impl Said {
    /// `parseMappingDecisionRequest`, with the version the seller has seen.
    fn of(body: &Value) -> Option<(i64, Self)> {
        closed(
            body,
            &["decision", "targetKey", "expectedStreamVersion"],
            &[],
        )?;
        let mut known = DECISIONS.into_iter();
        let decision = known.find(|decision| body["decision"] == **decision)?;
        let target = match &body["targetKey"] {
            Value::Null => None,
            target if text(target, 512) => target.as_str().map(str::to_owned),
            _ => return None,
        };
        // To accept a mapping is to say where it leads.
        if target.is_none() && matches!(decision, "accept" | "auto-accept") {
            return None;
        }
        Some((seen(body)?, Self { decision, target }))
    }

    /// `decideChannelMappingReview` of a mapping there is.
    fn over(&self, mapping: &Mapping) -> Result<Mapping, &'static str> {
        let tier = match self.decision {
            "auto-accept" => mapping.tier.clone(),
            _ => "manual".into(),
        };
        Ok(Mapping {
            tier,
            status: next(&mapping.status, self.decision)?.into(),
            evidence: mapping.evidence.clone(),
        })
    }
}

/// `transitionMappingReview`
fn next(status: &str, decision: &str) -> Result<&'static str, &'static str> {
    match (status, decision) {
        ("proposed", "auto-accept") => Ok("auto-accepted"),
        ("accepted", "accept") => Err("already-decided"),
        ("accepted" | "auto-accepted", "auto-accept") => Err("already-decided"),
        ("rejected" | "revoked", "auto-accept") => Err("not-proposed"),
        (_, "accept") => Ok("accepted"),
        ("rejected", "reject") => Err("already-decided"),
        (_, "reject") => Ok("rejected"),
        ("proposed", _) => Err("not-decided"),
        ("rejected", _) => Err("not-accepted"),
        ("revoked", _) => Err("already-revoked"),
        _ => Ok("revoked"),
    }
}

/// The connection that is spoken of, and whose it has to be.
#[derive(Clone, Copy)]
pub struct Which<'a> {
    pub account: &'a str,
    pub id: &'a str,
}

/// Stores what `decide` makes of the configuration the seller has seen.
async fn change(
    db: &Pool,
    which: Which<'_>,
    provider: Option<&str>,
    seen: i64,
    context: &Context,
    decide: impl FnOnce(&Configuration) -> Decided,
) -> Result<Answer, Failed> {
    let mut session = db.session().await?;
    let owned = owned(&mut session, which).await?;
    if owned.is_none_or(|owned| provider.is_some_and(|provider| provider != owned)) {
        return Ok(refused(StatusCode::NOT_FOUND, "not_found"));
    }
    let stream = format!("{NAME}.channel-publication-configuration-{}", which.id);
    let said = read_stream(&mut session, &stream, usize::MAX).await?;
    let kept = said.iter().map(|event| (&*event.kind, &event.payload));
    let unknown = || Failed("a stored event is not one of a connection's configuration".into());
    let kept = Configuration::of(kept).ok_or_else(unknown)?;
    let version = said.last().map_or(0, |event| event.version);
    if version != seen {
        return Ok(refusal(OVERTAKEN));
    }
    let (kind, payload) = match decide(&kept) {
        Decided::Event(kind, payload) => (kind, payload),
        Decided::Unchanged => return Ok(settled("unchanged", version)),
        Decided::Refused(code) => return Ok(refusal(code)),
    };
    if holds_null(&payload) {
        return Ok(invalid());
    }
    let events = [NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }];
    let appending = Append {
        stream: &stream,
        expected: Expected::Version(version),
        context,
        events: &events,
    };
    let stored = match append(&mut session, appending).await {
        Ok(stored) => stored,
        Err(StoreError::Conflict) => return Ok(refusal(OVERTAKEN)),
        Err(error) => return Err(error.into()),
    };
    let version = stored.first().map_or(version, |event| event.version);
    Ok(settled("applied", version))
}

/// The channel of a connection, where the account has it.
async fn owned(session: &mut Session, which: Which<'_>) -> Result<Option<String>, Failed> {
    let Which { account, id } = which;
    // None the database keeps is called that.
    if id.contains('\0') {
        return Ok(None);
    }
    let binds = [(&account as _, Type::TEXT), (&id as _, Type::TEXT)];
    let rows = session.query(OWNED, &binds).await?;
    let provider = rows.first().map(|row| column(row, 0)).transpose();
    Ok(provider?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mapping_goes_from_one_state_to_the_next() {
        let decided: Vec<String> = history::STATUSES
            .iter()
            .map(|status| {
                let decided = DECISIONS.map(|decision| match next(status, decision) {
                    Ok(next) => next.to_owned(),
                    Err(code) => format!("refused:{code}"),
                });
                format!("{status}: {}", decided.join(" "))
            })
            .collect();
        let table = [
            "proposed: accepted auto-accepted rejected refused:not-decided",
            "accepted: refused:already-decided refused:already-decided rejected revoked",
            "auto-accepted: accepted refused:already-decided rejected revoked",
            "rejected: accepted refused:not-proposed refused:already-decided refused:not-accepted",
            "revoked: accepted refused:not-proposed rejected refused:already-revoked",
        ];
        assert_eq!(decided, table);
    }

    #[test]
    fn a_decision_says_where_what_it_accepts_leads() {
        let said = |decision: &str, target: Value| {
            let body =
                json!({ "decision": decision, "targetKey": target, "expectedStreamVersion": 2 });
            Said::of(&body).map(|(seen, said)| (seen, said.target))
        };
        assert_eq!(said("accept", json!("3")), Some((2, Some("3".into()))));
        assert_eq!(said("reject", json!(null)), Some((2, None)));
        assert_eq!(said("reject", json!("3")), Some((2, Some("3".into()))));
        for (decision, target) in [
            ("accept", json!(null)),
            ("auto-accept", json!(null)),
            ("accept", json!("")),
            ("revoke", json!(3)),
            ("revoke", json!("k".repeat(513))),
            ("keep", json!("3")),
        ] {
            assert_eq!(said(decision, target), None, "{decision}");
        }
        for body in [
            json!({ "decision": "reject", "expectedStreamVersion": 2 }),
            json!({ "decision": "reject", "targetKey": null, "expectedStreamVersion": -1 }),
            json!({ "decision": "reject", "targetKey": null, "expectedStreamVersion": 0.5 }),
            json!({ "decision": "reject", "targetKey": null, "expectedStreamVersion": 1, "more": 1 }),
            json!([]),
            json!(null),
        ] {
            assert_eq!(Said::of(&body), None, "{body}");
        }
    }

    #[test]
    fn only_what_is_accepted_as_it_was_found_keeps_its_confidence() {
        let mapping = |status: &str| Mapping {
            tier: "high".into(),
            status: status.into(),
            evidence: json!({ "listingId": "lst_1", "derivedFrom": "title" }),
        };
        let said = |decision| Said {
            decision,
            target: Some("3".into()),
        };
        let told = said("auto-accept").over(&mapping("proposed")).unwrap();
        assert_eq!((told.tier.as_str(), told.is_accepted()), ("high", true));
        let told = said("reject").over(&mapping("accepted")).unwrap();
        assert_eq!((told.tier.as_str(), told.is_accepted()), ("manual", false));
        let refused = said("revoke").over(&mapping("proposed"));
        assert_eq!(refused, Err("not-decided"));
    }

    #[test]
    fn only_who_was_overtaken_is_told_of_a_conflict() {
        assert_eq!(refusal(OVERTAKEN).status, StatusCode::CONFLICT);
        assert_eq!(refusal("not-decided").status, StatusCode::OK);
        let told = json!({ "kind": "applied", "streamVersion": 3 });
        assert_eq!(settled("applied", 3).body, told);
    }
}
