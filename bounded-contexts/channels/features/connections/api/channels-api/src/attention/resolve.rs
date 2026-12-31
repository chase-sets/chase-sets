//! A seller's answer to what waits for them: `resolveAttention` of `connection-attention/api/runtime.ts`, and
//! `listOpenReasonGenerations` of `connection-health/api/runtime.ts` that it asks first.
//!
//! The first look applies a health policy that has changed since, as every look at a connection's health does,
//! and is stored whatever becomes of the answer.

use super::{ABSENT, ATTENTION, Health, STORED, Stop};
use crate::{NAME, closing, coded, column, configuration::Which, read_on, safe, text};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce, rows};
use chase_sets_channels_connection_health_runner::postgres::{
    CREATE_HEALTH, FAILURES, LOCK_POLICY, LOCK_STREAM, OPEN_ATTENTION, RESOLVE_ATTENTION,
    SAVE_HEALTH, UNREADABLE,
};
use chase_sets_channels_connection_health_runner::{
    health::{self, Policy, REASONS, Reason, Source, State, identity, rollup},
    observed,
};
use chase_sets_channels_connection_runner::{
    ACTIVATED, CONNECTED, DISCONNECTED, PAUSED, RESUMED, activated, connected, connection_only,
};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Param, Pool, Recorded, Session, Type, append, now,
    read_recorded,
};
use http::StatusCode;
use serde_json::{Value, json};

/// `readHealthSnapshot`
pub const HELD: &str = "SELECT jsonb_build_object('policyRevision', policy_revision, 'evaluationGeneration', evaluation_generation,
      'state', state, 'reasons', reasons, 'observedAt', observed_at) AS snapshot
     FROM channel_connection_health WHERE connection_id = $1 FOR UPDATE";

/// Whether the reason is still as it was looked at.
pub const STANDS: &str = "SELECT 1 FROM channel_connection_health WHERE connection_id=$1 AND account_id=$2 AND reasons @> $3::jsonb FOR UPDATE";

/// `resolvePolicy` of the document in force, and what `resolveChannelHealthPolicy` reads of it besides.
const IN_FORCE: &str = "SELECT d.document_id, d.value, d.effective_from, d.effective_until, d.updated_at, \
    (SELECT h.event_id FROM platform_policy_document_history h \
     WHERE h.document_id = d.document_id ORDER BY h.history_id DESC LIMIT 1) AS event_id \
FROM platform_policy_documents d \
WHERE d.policy_key = $1 AND d.status = 'active' AND d.effective_from <= $2::timestamptz \
  AND (d.effective_until IS NULL OR $2::timestamptz < d.effective_until) \
ORDER BY d.effective_from DESC, d.updated_at DESC, d.document_id DESC LIMIT 1";

/// `channelAttentionResolutions`, but for the one only the workers give.
pub const RESOLUTIONS: [&str; 5] = [
    "handled-on-channel",
    "reconnected",
    "reselected-setup",
    "inventory-adjusted-separately",
    "no-action-required",
];

const OPENED: &str = "channels.connection.attention-opened";
const RESOLVED: &str = "channels.connection.attention-resolved";
const CHANGED: &str = "channels.connection.health-changed";

/// What the seller says of which reason.
#[derive(Debug, PartialEq)]
struct Asked<'a> {
    reason: &'a str,
    generation: i64,
    resolution: &'a str,
}

/// `closed` and `decodeChannelAttentionResolve`, in the order in which they refuse.
fn asked<'a>(sent: Option<&'a Value>, which: Which<'_>) -> Result<Asked<'a>, &'static str> {
    let sent = sent.ok_or(ATTENTION)?;
    let names = ["reasonCode", "generation", "resolutionReason"];
    let row = sent.as_object().filter(|row| row.len() == names.len());
    let row = row.filter(|row| names.iter().all(|name| row.contains_key(*name)));
    let row = row.ok_or(STORED)?;
    if !identity(which.id) || !identity(which.account) {
        return Err(STORED);
    }
    let said = |name: &str, known: &[&str]| {
        let said = row[name].as_str().filter(|said| known.contains(said));
        said.ok_or(ATTENTION)
    };
    let reason = said("reasonCode", &REASONS)?;
    let generation = row["generation"].as_f64().and_then(safe);
    Ok(Asked {
        reason,
        generation: generation.filter(|at| *at >= 1).ok_or(STORED)?,
        resolution: said("resolutionReason", &RESOLUTIONS)?,
    })
}

/// `POST /connections/{connectionId}/attention/resolve`
pub async fn resolve(
    db: &Pool,
    which: Which<'_>,
    body: Body,
    context: &Context,
) -> Result<Answer, Failed> {
    let sent = match body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let told = match asked(sent.as_ref(), which) {
        Ok(asked) => resolved(db, which, &asked, context).await,
        Err(code) => Err(Stop::Refused(code)),
    };
    match told {
        Ok("stale") => Ok(Answer::new(
            StatusCode::CONFLICT,
            json!({ "outcome": "stale" }),
        )),
        Ok(outcome) => Ok(Answer::ok(json!({ "outcome": outcome }))),
        Err(Stop::Failed(failed)) => Err(failed),
        Err(Stop::Refused(ABSENT)) => Ok(coded(StatusCode::NOT_FOUND, ABSENT)),
        Err(Stop::Refused(code)) => Ok(coded(StatusCode::BAD_REQUEST, code)),
    }
}

async fn resolved(
    db: &Pool,
    which: Which<'_>,
    asked: &Asked<'_>,
    context: &Context,
) -> Result<&'static str, Stop> {
    let mut session = begun(db).await?;
    let open = looked_at(&mut session, which).await;
    let open = ended(session, open).await?;
    let mut open = open.into_iter().filter(|it| it.state != State::Closed);
    let reason =
        open.find(|it| it.reason_code == asked.reason && it.generation == asked.generation);
    let Some(reason) = reason else {
        return Ok("stale");
    };
    let mut session = begun(db).await?;
    let told = answered(&mut session, which, &reason, asked.resolution, context).await;
    ended(session, told).await
}

async fn begun(db: &Pool) -> Result<Session, Failed> {
    let mut session = db.session().await?;
    session.begin().await?;
    Ok(session)
}

async fn ended<T>(mut session: Session, done: Result<T, Stop>) -> Result<T, Stop> {
    match done {
        Ok(done) => {
            session.commit().await.map_err(Failed::from)?;
            Ok(done)
        }
        Err(stop) => {
            // One that cannot be rolled back is closed with the session, which undoes it as well.
            let _ = session.rollback().await;
            Err(stop)
        }
    }
}

/// The reasons of a connection's health under the policy in force: `transact`.
async fn looked_at(session: &mut Session, which: Which<'_>) -> Result<Vec<Reason>, Stop> {
    let stream = closing::stream(which.id);
    let id: [Param<'_>; 1] = [(&which.id, Type::TEXT)];
    read_on(session, LOCK_STREAM, &[(&stream, Type::TEXT)]).await?;
    let events = read_recorded(session, &stream, usize::MAX).await;
    let events = events.map_err(Failed::from)?;
    let (known, status) = standing(&events).ok_or_else(rows::unread)?;
    let first = events
        .first()
        .filter(|_| known == Some((which.account, which.id)));
    let first = first.ok_or(Stop::Refused(ABSENT))?;
    let context = Context {
        tenant_id: first.tenant_id.clone(),
        performed_by_user_id: "usr_system".to_owned(),
        for_account_id: first.event.for_account_id.clone(),
        trace: None,
    };
    let at = now();
    let held = read_on(session, HELD, &id).await?;
    let held = held.first().map(Health::of).transpose()?;
    let policy = in_force(session, &at).await?;
    let is_changing = observed(status);
    let Some(mut health) = held else {
        if is_changing {
            let revision = policy.as_ref().map_or(UNREADABLE, |(_, revision)| revision);
            let binds: [Param<'_>; 3] = [
                (&which.id, Type::TEXT),
                (&which.account, Type::TEXT),
                (&revision, Type::TEXT),
            ];
            session
                .execute(CREATE_HEALTH, &binds)
                .await
                .map_err(Failed::from)?;
        }
        return Ok(Vec::new());
    };
    let Some((policy, revision)) = policy.filter(|(_, it)| is_changing && *it != health.revision)
    else {
        return Ok(health.reasons);
    };
    let window = f64::from(policy.window_seconds);
    let binds: [Param<'_>; 3] = [
        (&which.id, Type::TEXT),
        (&at, Type::TEXT),
        (&window, Type::FLOAT8),
    ];
    let failures = session
        .query(FAILURES, &binds)
        .await
        .map_err(Failed::from)?;
    let before = std::mem::take(&mut health.reasons);
    for reason in &before {
        let mut trailing_failures = 0;
        for row in &failures {
            let failed = |_| Stop::Failed(rows::unread());
            let of: (String, i64) = (
                row.try_get(0).map_err(failed)?,
                row.try_get(1).map_err(failed)?,
            );
            if of == (reason.reason_code.clone(), reason.generation) {
                trailing_failures = row.try_get(2).map_err(failed)?;
            }
        }
        let reason = Reason {
            trailing_failures,
            ..reason.clone()
        };
        health.reasons.push(reason.evaluate(&policy));
    }
    let evaluated = health.evaluated + 1;
    let (state, reasons) = (rollup(&health.reasons), written(&health.reasons)?);
    let binds: [Param<'_>; 6] = [
        (&which.id, Type::TEXT),
        (&revision, Type::TEXT),
        (&evaluated, Type::INT8),
        (&state, Type::TEXT),
        (&reasons, Type::TEXT),
        (&health.observed_at, Type::TEXT),
    ];
    let saved = session.execute(SAVE_HEALTH, &binds).await;
    if saved.map_err(Failed::from)? != 1 {
        return Err(Stop::Refused("health-write-conflict"));
    }
    // A policy opens and closes nothing: a reason it changes has begun to fail.
    for (_, reason) in before
        .iter()
        .zip(&health.reasons)
        .filter(|(before, after)| before.state != after.state)
    {
        opened(session, which, reason, &context).await?;
        let payload = json!({
            "schemaVersion": "ChannelHealthChanged/v1",
            "connection": connection(which),
            "reasonCode": reason.reason_code,
            "generation": reason.generation,
            "diagnosticCode": "reason-failing",
            "observedAt": at,
        });
        let stream = format!("{NAME}.connection-health-{}", which.id);
        store(session, &stream, &context, CHANGED, payload).await?;
    }
    Ok(health.reasons)
}

/// `evolveChannelConnection` over the whole stream: the account and the id of the connection, and how it
/// stands. None for an event nobody can read.
fn standing(events: &[Recorded]) -> Option<(Option<(&str, &str)>, &'static str)> {
    let mut standing = (None, "");
    for Recorded { event, .. } in events {
        let data = event.payload.as_object()?;
        let status = match event.kind.as_str() {
            CONNECTED => {
                let made = connected(data)?;
                standing.0 = Some((made.account, made.connection));
                "pending-setup"
            }
            ACTIVATED => activated(data).map(|_| "active")?,
            PAUSED => connection_only(data).map(|_| "paused")?,
            RESUMED => connection_only(data).map(|_| "active")?,
            DISCONNECTED => connection_only(data).map(|_| "disconnected")?,
            _ => return None,
        };
        standing.1 = status;
    }
    Some(standing)
}

/// `resolveChannelHealthPolicy`: the policy in force and its revision, or none where nobody can read it. The
/// lock keeps the document from changing before what was decided by it is stored.
async fn in_force(session: &mut Session, at: &String) -> Result<Option<(Policy, String)>, Failed> {
    session.execute(LOCK_POLICY, &[]).await?;
    let binds: [Param<'_>; 2] = [(&Policy::KEY, Type::TEXT), (at, Type::TEXT)];
    let found = read_on(session, IN_FORCE, &binds).await?;
    let Some(row) = found.first() else {
        let revision = health::revision(None, &Policy::LAUNCH);
        return Ok(Some((Policy::LAUNCH, revision)));
    };
    let maybe = |name: &str| Ok::<_, Failed>(column(row, name)?.as_str().map(str::to_owned));
    let policy = Policy::decode(column(row, "value")?.clone());
    let (Ok(policy), Some(event)) = (policy, maybe("event_id")?) else {
        return Ok(None);
    };
    let source = Source {
        document: text(row, "document_id")?.to_owned(),
        from: text(row, "effective_from")?.to_owned(),
        until: maybe("effective_until")?,
        updated: text(row, "updated_at")?.to_owned(),
        event,
    };
    let revision = health::revision(Some(&source), &policy);
    Ok(Some((policy, revision)))
}

/// What becomes of the answer to one reason.
async fn answered(
    session: &mut Session,
    which: Which<'_>,
    reason: &Reason,
    resolution: &str,
    context: &Context,
) -> Result<&'static str, Stop> {
    let stream = closing::stream(which.id);
    read_on(session, LOCK_STREAM, &[(&stream, Type::TEXT)]).await?;
    let holds = written(std::slice::from_ref(reason))?;
    let binds: [Param<'_>; 3] = [
        (&which.id, Type::TEXT),
        (&which.account, Type::TEXT),
        (&holds, Type::TEXT),
    ];
    if read_on(session, STANDS, &binds).await?.is_empty() {
        return Ok("stale");
    }
    opened(session, which, reason, context).await?;
    let at = now();
    let binds: [Param<'_>; 8] = [
        (&which.id, Type::TEXT),
        (&which.account, Type::TEXT),
        (&reason.reason_code, Type::TEXT),
        (&reason.generation, Type::INT8),
        (&reason.fingerprint, Type::TEXT),
        (&at, Type::TEXT),
        (&holds, Type::TEXT),
        (&resolution, Type::TEXT),
    ];
    if read_on(session, RESOLVE_ATTENTION, &binds)
        .await?
        .is_empty()
    {
        return Ok("inert");
    }
    let unread = |_| Stop::Failed(rows::unread());
    let since = health::millis(&reason.opening.occurred_at).map_err(unread)?;
    if health::millis(&at).map_err(unread)? < since {
        return Err(Stop::Refused(ATTENTION));
    }
    let fact = fact(which, reason, Some((resolution, &at)));
    store(session, &attention(which), context, RESOLVED, fact).await?;
    Ok("resolved")
}

/// `recordAttentionHealthTransition` of a reason that is open: it waits for the seller from now on.
async fn opened(
    session: &mut Session,
    which: Which<'_>,
    reason: &Reason,
    context: &Context,
) -> Result<(), Stop> {
    let holds = written(std::slice::from_ref(reason))?;
    let binds: [Param<'_>; 7] = [
        (&which.id, Type::TEXT),
        (&which.account, Type::TEXT),
        (&reason.reason_code, Type::TEXT),
        (&reason.generation, Type::INT8),
        (&reason.fingerprint, Type::TEXT),
        (&reason.opening.occurred_at, Type::TEXT),
        (&holds, Type::TEXT),
    ];
    if !read_on(session, OPEN_ATTENTION, &binds).await?.is_empty() {
        let fact = fact(which, reason, None);
        store(session, &attention(which), context, OPENED, fact).await?;
    }
    Ok(())
}

fn attention(which: Which<'_>) -> String {
    format!("{NAME}.connection-attention-{}", which.id)
}

fn connection(which: Which<'_>) -> Value {
    json!({ "connectionId": which.id, "accountId": which.account })
}

/// `decodeChannelAttentionFact`, of a reason that was opened or that somebody has answered.
fn fact(which: Which<'_>, reason: &Reason, answer: Option<(&str, &str)>) -> Value {
    let version = match answer {
        None => "ChannelAttentionOpened/v1",
        Some(_) => "ChannelAttentionResolved/v1",
    };
    json!({
        "schemaVersion": version,
        "connection": connection(which),
        "reasonCode": reason.reason_code,
        "generation": reason.generation,
        "resolutionReason": answer.map(|(resolution, _)| resolution),
        "openedAt": reason.opening.occurred_at,
        "resolvedAt": answer.map(|(_, at)| at),
    })
}

fn written(reasons: &[Reason]) -> Result<String, Failed> {
    serde_json::to_string(reasons).map_err(|_| rows::unread())
}

async fn store(
    session: &mut Session,
    stream: &str,
    context: &Context,
    kind: &'static str,
    payload: Value,
) -> Result<(), Failed> {
    let event = NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    };
    let appending = Append {
        stream,
        expected: Expected::Any,
        context,
        events: std::slice::from_ref(&event),
    };
    append(session, appending).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const WHICH: Which<'static> = Which {
        account: "acc_1",
        id: "chn_1",
    };

    #[test]
    fn an_answer_is_refused_for_the_first_thing_that_is_wrong_with_it() {
        let good =
            json!({ "reasonCode": "drift", "generation": 2, "resolutionReason": "reconnected" });
        let right = Asked {
            reason: "drift",
            generation: 2,
            resolution: "reconnected",
        };
        assert_eq!(asked(Some(&good), WHICH), Ok(right));
        assert_eq!(asked(None, WHICH), Err(ATTENTION));
        for (name, value, code) in [
            ("reasonCode", json!("nobody"), ATTENTION),
            ("reasonCode", json!(1), ATTENTION),
            ("generation", json!(0), STORED),
            ("generation", json!(1.5), STORED),
            ("generation", json!("2"), STORED),
            (
                "resolutionReason",
                json!("recovered-automatically"),
                ATTENTION,
            ),
            ("resolutionReason", json!(null), ATTENTION),
            ("more", json!(1), STORED),
        ] {
            let mut sent = good.clone();
            sent[name] = value;
            assert_eq!(asked(Some(&sent), WHICH), Err(code), "{name}");
        }
        for sent in [json!(null), json!([]), json!({ "reasonCode": "drift" })] {
            assert_eq!(asked(Some(&sent), WHICH), Err(STORED), "{sent}");
        }
        let nobody = Which { id: "", ..WHICH };
        assert_eq!(asked(Some(&good), nobody), Err(STORED));
    }
}
