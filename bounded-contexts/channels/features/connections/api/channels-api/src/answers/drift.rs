//! `decideDrift` of `reconciliation/api/runtime.ts`: one answer to the difference of one listing, in one
//! transaction with the event that says it, the row that keeps it and what is sent to the channel for it.

use super::{
    ABSENT, CHANGED, Choice, DECIDED, REUSED, SETTLED, Stop, UNREAD, Values, is_digest, sending,
};
use crate::{NAME, Row, column, configuration::Which, digest, read_on, text, told, whole};
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_channels_drift_runner::{
    generation::{Generation, Kind},
    history::{Decided, Decision, Event},
};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Param, Pool, Session, Stored, Type, append, now,
    read_stream,
};
use serde_json::{Value, json};
use statements::*;

/// The TypeScript's own, but for the types of the times, which that one gives none.
pub mod statements {
    pub const CONNECTION: &str =
        "SELECT connection_id,account_id,provider_key,environment,status,bindings
     FROM channel_connections WHERE connection_id=$1";

    pub const TOLD: &str = "SELECT decision.revision,accepted_observed_fingerprint,accepted_expected_material_fingerprint,
            accepted_at_run_generation,repush_requested,last_operation_id
     FROM channel_connections AS connection
     JOIN channel_reconciliation_items AS item ON item.connection_id=connection.connection_id
     LEFT JOIN channel_drift_decisions AS decision
       ON decision.connection_id=item.connection_id AND decision.channel_listing_id=item.channel_listing_id
     WHERE connection.connection_id=$1 AND item.channel_listing_id=$2 AND connection.account_id=$3";

    pub const OPEN: &str = "SELECT drift_generation FROM channel_reconciliation_state
       WHERE connection_id=$1 AND account_id=$2 FOR SHARE";

    pub const FOUND: &str =
        "SELECT classification,observed_fingerprint,expected_material_fingerprint,run_generation
       FROM channel_reconciliation_items WHERE connection_id=$1 AND channel_listing_id=$2 FOR UPDATE";

    pub const ANSWERED: &str = "SELECT command_fingerprint,resulting_revision FROM channel_drift_decision_operations WHERE operation_id=$1";

    pub const STILL_WANTED: &str = "SELECT 1 FROM channels_channel_listing_links
         WHERE connection_id=$1 AND channel_listing_id=$2 AND last_desired_state_hash=$3 FOR SHARE";

    pub const FIRST: &str = "INSERT INTO channel_drift_decisions
         (connection_id,channel_listing_id,revision,accepted_observed_fingerprint,
          accepted_expected_material_fingerprint,accepted_at_run_generation,repush_requested,last_operation_id,updated_at)
       VALUES ($1,$2,0,NULL,NULL,NULL,false,NULL,$3::timestamptz) ON CONFLICT DO NOTHING";

    pub const KEPT: &str =
        "SELECT revision,accepted_observed_fingerprint,accepted_expected_material_fingerprint,
            accepted_at_run_generation,repush_requested,last_operation_id
     FROM channel_drift_decisions WHERE connection_id=$1 AND channel_listing_id=$2 FOR UPDATE";

    pub const KEEP: &str =
        "UPDATE channel_drift_decisions SET revision=$4,accepted_observed_fingerprint=$5,
               accepted_expected_material_fingerprint=$6,accepted_at_run_generation=$7,
               repush_requested=false,last_operation_id=$8,updated_at=$9::timestamptz
             WHERE connection_id=$1 AND channel_listing_id=$2 AND revision=$3";

    pub const RESTORE: &str =
        "UPDATE channel_drift_decisions SET revision=$4,accepted_observed_fingerprint=NULL,
               accepted_expected_material_fingerprint=NULL,accepted_at_run_generation=NULL,
               repush_requested=true,last_operation_id=$5,updated_at=$6::timestamptz
             WHERE connection_id=$1 AND channel_listing_id=$2 AND revision=$3";

    pub const ANSWER: &str = "INSERT INTO channel_drift_decision_operations
         (operation_id,connection_id,channel_listing_id,command_kind,command_fingerprint,resulting_revision,recorded_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)";

    pub const SENT: &str = "UPDATE channel_drift_decisions SET revision=revision+1,repush_requested=false,updated_at=$4::timestamptz
       WHERE connection_id=$1 AND channel_listing_id=$2 AND revision=$3 AND repush_requested=true AND last_operation_id=$5";

    pub const KEEP_SAID: &str = "channels.channel-drift.accepted";
    pub const RESTORE_SAID: &str = "channels.channel-drift.repush-requested";
    pub const SENT_SAID: &str = "channels.channel-drift.repush-enqueued";
}

/// The most events the answers to one listing may have.
const LONGEST: usize = 10_000;

/// One answer, as its route has checked it.
pub(super) struct Asked<'a> {
    pub which: Which<'a>,
    pub listing: &'a str,
    pub choice: Choice,
    /// The name the caller gives it, under which it is done once.
    pub operation: &'a str,
    /// The answers there were when the seller saw the difference.
    pub revision: i64,
    /// What the seller saw. Whoever restores one listing by itself does not say it.
    pub values: Option<Values<'a>>,
    /// One of many, which must still be what Chase Sets wants now.
    pub is_of_many: bool,
}

impl Asked<'_> {
    fn stream(&self) -> String {
        let (id, listing) = (self.which.id, self.listing);
        format!("{NAME}.channel-drift-decision-{id}-{listing}")
    }

    fn word(&self) -> &'static str {
        match self.choice {
            Choice::Keep => "accept",
            Choice::Restore => "repush",
        }
    }

    /// The values that are part of what is said, which are those a seller keeps.
    fn kept(&self) -> Option<Values<'_>> {
        self.values.filter(|_| self.choice == Choice::Keep)
    }

    /// `commandFingerprint`. The two routes name the members in an order of their own.
    fn fingerprint(&self) -> String {
        let (id, listing, operation) = (self.which.id, self.listing, self.operation);
        let mut said = match self.is_of_many {
            true => json!({
                "kind": self.word(), "connectionId": id, "channelListingId": listing,
                "expectedDecisionRevision": self.revision, "operationId": operation,
            }),
            false => json!({
                "kind": self.word(), "connectionId": id, "channelListingId": listing,
                "operationId": operation, "expectedDecisionRevision": self.revision,
            }),
        };
        if let Some(kept) = self.kept() {
            said["observedFingerprint"] = json!(kept.observed);
            said["expectedMaterialFingerprint"] = json!(kept.expected);
        }
        digest(&said)
    }

    /// What its event says. `found_by` is the run that found the difference.
    fn event(&self, found_by: i64) -> NewEvent {
        let mut payload = named(self, self.revision);
        if let Some(kept) = self.kept() {
            payload["observedFingerprint"] = json!(kept.observed);
            payload["expectedMaterialFingerprint"] = json!(kept.expected);
            payload["acceptedAtRunGeneration"] = json!(found_by);
        }
        let kind = match self.choice {
            Choice::Keep => KEEP_SAID,
            Choice::Restore => RESTORE_SAID,
        };
        event(kind, payload)
    }

    /// Whether these events say this answer, as `decisionInputFingerprint` compares them.
    fn is_among(&self, said: &[Stored]) -> bool {
        let wanted = self.event(0);
        let mut answers = said.iter().filter(|event| event.kind != SENT_SAID);
        let answer = answers.find(|event| event.payload["operationId"] == self.operation);
        let member = |event: &Value, name: &str| event.get(name).cloned().unwrap_or_default();
        answer.is_some_and(|event| {
            let names = [
                "expectedDecisionRevision",
                "observedFingerprint",
                "expectedMaterialFingerprint",
            ];
            let is_same =
                |name: &&str| member(&event.payload, name) == member(&wanted.payload, name);
            event.kind == wanted.kind && names.iter().all(is_same)
        })
    }
}

fn named(asked: &Asked<'_>, revision: i64) -> Value {
    json!({
        "connectionId": asked.which.id,
        "channelListingId": asked.listing,
        "operationId": asked.operation,
        "expectedDecisionRevision": revision,
    })
}

fn event(kind: &'static str, payload: Value) -> NewEvent {
    NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }
}

/// Whether the account has this connection and has not ended it.
pub(super) async fn is_open(db: &Pool, which: Which<'_>) -> Result<bool, Stop> {
    let mut session = db.session().await?;
    Ok(is_owned(&mut session, which).await?)
}

async fn is_owned(session: &mut Session, which: Which<'_>) -> Result<bool, Failed> {
    let found = read_on(session, CONNECTION, &[(&which.id, Type::TEXT)]).await?;
    let Some(row) = found.first() else {
        return Ok(false);
    };
    Ok(text(row, "account_id")? == which.account && text(row, "status")? != "disconnected")
}

/// The answer that then stands, `ChannelDriftDecision`.
pub(super) async fn decide(db: &Pool, asked: &Asked<'_>, context: &Context) -> Result<Value, Stop> {
    let mut session = db.session().await?;
    session.begin().await?;
    match decided(&mut session, asked, context).await {
        Ok(told) => {
            session.commit().await?;
            Ok(told)
        }
        Err(stop) => {
            // One that cannot be rolled back is closed with the session, which undoes it as well.
            let _ = session.rollback().await;
            Err(stop)
        }
    }
}

async fn decided(
    session: &mut Session,
    asked: &Asked<'_>,
    context: &Context,
) -> Result<Value, Stop> {
    let at = now();
    let Asked { which, listing, .. } = asked;
    if !is_owned(session, *which).await? {
        return Err(Stop::Refused(ABSENT));
    }
    standing(session, asked).await?;
    let own: [Param<'_>; 2] = [(&which.id, Type::TEXT), (&which.account, Type::TEXT)];
    let open = read_on(session, OPEN, &own).await?;
    let one: [Param<'_>; 2] = [(&which.id, Type::TEXT), (listing, Type::TEXT)];
    let found = read_on(session, FOUND, &one).await?;
    let found = found.first().ok_or(Stop::Refused(ABSENT))?;
    let said = read_stream(session, &asked.stream(), LONGEST).await?;
    let history = history(asked, &said)?;
    let answered = read_on(session, ANSWERED, &[(&asked.operation, Type::TEXT)]).await?;
    if let Some(answered) = answered.first() {
        again(session, asked, context, &at, (&said, &history), answered).await?;
        return standing(session, asked).await;
    }
    let decision = &history.decision;
    if decision.revision != asked.revision {
        return Err(Stop::Refused(DECIDED));
    }
    let found = Found::of(found)?.ok_or(Stop::Refused(SETTLED))?;
    if let Some(values) = asked.values {
        if asked.is_of_many {
            let hash: Param<'_> = (&values.expected, Type::TEXT);
            let wanted = session
                .query(STILL_WANTED, &[one[0].clone(), one[1].clone(), hash])
                .await?;
            if wanted.len() != 1 {
                return Err(Stop::Refused(CHANGED));
            }
        }
        if values != found.values {
            return Err(Stop::Refused(CHANGED));
        }
    }
    if !found.is_open(listing, open.first())? {
        return Err(Stop::Refused(SETTLED));
    }
    let first: [Param<'_>; 3] = [one[0].clone(), one[1].clone(), (&at, Type::TEXT)];
    session.execute(FIRST, &first).await?;
    stands(session, asked, decision).await?;
    let events = [asked.event(found.by)];
    store(session, asked, decision.revision, context, &events).await?;
    let next = decision.revision + 1;
    keep(session, asked, &found, next, &at).await?;
    if asked.choice == Choice::Restore {
        send(session, asked, next, context, &at).await?;
    }
    standing(session, asked).await
}

/// `loadDecisionHistory`
fn history(asked: &Asked<'_>, said: &[Stored]) -> Result<Decided, Failed> {
    let events = said.iter().map(|event| Event {
        version: event.version,
        kind: event.kind.clone(),
        payload: event.payload.clone(),
    });
    let events: Vec<Event> = events.collect();
    Decided::of(asked.which.id, asked.listing, &events).map_err(|_| rows::unread())
}

/// An answer that was given before under the same name. One that is not sent yet is sent now.
async fn again(
    session: &mut Session,
    asked: &Asked<'_>,
    context: &Context,
    at: &str,
    (said, history): (&[Stored], &Decided),
    answered: &Row,
) -> Result<(), Stop> {
    if text(answered, "command_fingerprint")? != asked.fingerprint() {
        return Err(Stop::Refused(REUSED));
    }
    if !asked.is_among(said) {
        return Err(Stop::Refused(UNREAD));
    }
    let decision = &history.decision;
    let resulting = whole(answered.get("resulting_revision"))?;
    let is_last =
        asked.choice == Choice::Restore && decision.operation.as_deref() == Some(asked.operation);
    let is_sent = is_last
        && !decision.repush
        && history.requested == resulting
        && decision.revision == resulting + 1;
    if resulting != decision.revision && !is_sent {
        return Err(Stop::Refused(DECIDED));
    }
    stands(session, asked, decision).await?;
    if is_last && decision.repush {
        send(session, asked, decision.revision, context, at).await?;
    }
    Ok(())
}

/// A difference that a run found and that only the seller can settle.
#[derive(Debug, PartialEq)]
struct Found<'a> {
    values: Values<'a>,
    /// The run.
    by: i64,
}

impl<'a> Found<'a> {
    fn of(row: &'a Row) -> Result<Option<Self>, Failed> {
        let observed = column(row, "observed_fingerprint")?.as_str();
        let expected = text(row, "expected_material_fingerprint")?;
        let is_edit = text(row, "classification")? == "foreign-edit" && is_digest(expected);
        let observed = observed.filter(|observed| is_edit && is_digest(observed));
        let by = whole(row.get("run_generation"))?;
        Ok(observed.map(|observed| Self {
            values: Values { observed, expected },
            by,
        }))
    }

    /// Whether the last run left it for the seller.
    fn is_open(&self, listing: &str, run: Option<&Row>) -> Result<bool, Failed> {
        let left = run.map(|run| column(run, "drift_generation")).transpose()?;
        let left = Generation::read(left.unwrap_or(&Value::Null)).map_err(|_| rows::unread())?;
        let identity = format!("listing:{listing}");
        Ok(left.is_some_and(|left| {
            left.members.iter().any(|member| {
                member.identity == identity
                    && member.kind == Kind::ForeignEdit
                    && member.open()
                    && member.observed_fingerprint.as_deref() == Some(self.values.observed)
                    && member.expected_fingerprint.as_deref() == Some(self.values.expected)
            })
        }))
    }
}

/// `readChannelDriftDecision`
async fn standing(session: &mut Session, asked: &Asked<'_>) -> Result<Value, Stop> {
    let Which { account, id } = asked.which;
    let binds: [Param<'_>; 3] = [
        (&id, Type::TEXT),
        (&asked.listing, Type::TEXT),
        (&account, Type::TEXT),
    ];
    let found = read_on(session, TOLD, &binds).await?;
    let row = found.first().ok_or(Stop::Refused(ABSENT))?;
    let of = |name: &str| Ok::<_, Failed>(column(row, name)?.as_str().unwrap_or_default());
    let observed = of("accepted_observed_fingerprint")?;
    let expected = of("accepted_expected_material_fingerprint")?;
    let accepted = match observed.is_empty() || expected.is_empty() {
        true => Value::Null,
        false => json!({
            "observedFingerprint": observed,
            "expectedMaterialFingerprint": expected,
            "acceptedAtRunGeneration": whole(row.get("accepted_at_run_generation"))?,
        }),
    };
    Ok(json!({
        "connectionId": id,
        "channelListingId": asked.listing,
        "revision": whole(row.get("revision"))?,
        "accepted": accepted,
        "repushRequested": column(row, "repush_requested")?.as_bool().unwrap_or(false),
        "operationId": told(row, "last_operation_id")?,
    }))
}

/// `assertDecisionProjection`: the row says what the events do.
async fn stands(
    session: &mut Session,
    asked: &Asked<'_>,
    decision: &Decision,
) -> Result<(), Failed> {
    let one: [Param<'_>; 2] = [(&asked.which.id, Type::TEXT), (&asked.listing, Type::TEXT)];
    let kept = read_on(session, KEPT, &one).await?;
    let is_so = match kept.first() {
        None => decision.revision == 0,
        Some(row) => Kept::of(row)? == Kept::from(decision),
    };
    is_so.then_some(()).ok_or_else(rows::unread)
}

/// The columns of `channel_drift_decisions` that say an answer.
#[derive(Debug, PartialEq)]
struct Kept<'a> {
    revision: i64,
    observed: Option<&'a str>,
    expected: Option<&'a str>,
    found_by: Option<i64>,
    is_to_send: bool,
    operation: Option<&'a str>,
}

impl<'a> Kept<'a> {
    fn of(row: &'a Row) -> Result<Self, Failed> {
        let maybe = |name: &str| Ok::<_, Failed>(column(row, name)?.as_str());
        let by = column(row, "accepted_at_run_generation")?;
        Ok(Self {
            revision: whole(row.get("revision"))?,
            observed: maybe("accepted_observed_fingerprint")?,
            expected: maybe("accepted_expected_material_fingerprint")?,
            found_by: (!by.is_null()).then(|| whole(Some(by))).transpose()?,
            is_to_send: column(row, "repush_requested")? == true,
            operation: maybe("last_operation_id")?,
        })
    }

    fn from(decision: &'a Decision) -> Self {
        Self {
            revision: decision.revision,
            observed: decision.observed.as_deref(),
            expected: decision.expected.as_deref(),
            found_by: decision.found_by,
            is_to_send: decision.repush,
            operation: decision.operation.as_deref(),
        }
    }
}

async fn store(
    session: &mut Session,
    asked: &Asked<'_>,
    version: i64,
    context: &Context,
    events: &[NewEvent],
) -> Result<(), Failed> {
    let appending = Append {
        stream: &asked.stream(),
        expected: Expected::Version(version),
        context,
        events,
    };
    append(session, appending).await?;
    Ok(())
}

/// Keeps the answer, and the name it was given under.
async fn keep(
    session: &mut Session,
    asked: &Asked<'_>,
    found: &Found<'_>,
    next: i64,
    at: &String,
) -> Result<(), Stop> {
    let id: Param<'_> = (&asked.which.id, Type::TEXT);
    let listing: Param<'_> = (&asked.listing, Type::TEXT);
    let operation: Param<'_> = (&asked.operation, Type::TEXT);
    let mut binds = vec![
        id.clone(),
        listing.clone(),
        (&asked.revision, Type::INT8),
        (&next, Type::INT8),
    ];
    let sql = match asked.choice {
        Choice::Keep => {
            binds.extend([
                (&found.values.observed as _, Type::TEXT),
                (&found.values.expected as _, Type::TEXT),
                (&found.by as _, Type::INT8),
            ]);
            KEEP
        }
        Choice::Restore => RESTORE,
    };
    binds.extend([operation.clone(), (at, Type::TEXT)]);
    if session.execute(sql, &binds).await? != 1 {
        return Err(Stop::Refused(DECIDED));
    }
    let (word, fingerprint) = (asked.word(), asked.fingerprint());
    let binds: [Param<'_>; 7] = [
        operation,
        id,
        listing,
        (&word, Type::TEXT),
        (&fingerprint, Type::TEXT),
        (&next, Type::INT8),
        (at, Type::TEXT),
    ];
    match session.execute(ANSWER, &binds).await {
        Ok(_) => Ok(()),
        // Somebody else gave another answer this name just now.
        Err(DbError::Refused(code)) if code == "23505" => Err(Stop::Refused(REUSED)),
        Err(error) => Err(error.into()),
    }
}

/// `enqueueDecisionRepush`: sends what Chase Sets wants of the listing once more, and says so.
async fn send(
    session: &mut Session,
    asked: &Asked<'_>,
    revision: i64,
    context: &Context,
    at: &str,
) -> Result<(), Stop> {
    let Which { id, .. } = asked.which;
    let wanted = sending::wanted(session, id, asked.listing).await?;
    if !sending::repush(session, &wanted, asked.operation).await? {
        return Err(Stop::Waiting);
    }
    let binds: [Param<'_>; 5] = [
        (&id, Type::TEXT),
        (&asked.listing, Type::TEXT),
        (&revision, Type::INT8),
        (&at, Type::TEXT),
        (&asked.operation, Type::TEXT),
    ];
    if session.execute(SENT, &binds).await? != 1 {
        return Err(rows::unread().into());
    }
    let events = [event(SENT_SAID, named(asked, revision))];
    Ok(store(session, asked, revision, context, &events).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(choice: Choice, is_of_many: bool) -> Asked<'static> {
        Asked {
            which: Which {
                account: "acc_1",
                id: "chn_1",
            },
            listing: "chl_1",
            choice,
            operation: "op_1",
            revision: 2,
            values: Some(Values {
                observed: "a",
                expected: "b",
            }),
            is_of_many,
        }
    }

    /// `digest(JSON.stringify({ kind, ...input }))` of both routes' inputs.
    #[test]
    fn a_command_has_the_fingerprint_the_typescript_gives_it() {
        for (choice, is_of_many, told) in [
            (
                Choice::Keep,
                false,
                "8a250f1a76773843d3f8ed036e320e017528725a17bedf033e1c474e8b7eb482",
            ),
            (
                Choice::Keep,
                true,
                "7bd08a23bd15d61e229cc637a048da786554ffcc3274395de30eacb900632c51",
            ),
            (
                Choice::Restore,
                false,
                "2ef31444623da6ef64aa6fc7112d039d5680eb84dbd80e093f08b376528cfa32",
            ),
            (
                Choice::Restore,
                true,
                "69dff12d22fe32049dd9fa296510418f58a49a9aa096a9d9bd5df4d3f3b94bdf",
            ),
        ] {
            assert_eq!(asked(choice, is_of_many).fingerprint(), told);
        }
    }

    #[test]
    fn an_answer_is_among_what_was_said_when_all_of_it_is_the_same() {
        let stored = |event: NewEvent| Stored {
            id: "evt_1".into(),
            version: 3,
            position: 9,
            kind: event.kind.into(),
            payload: event.payload,
            metadata: json!({}),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        };
        let keep = asked(Choice::Keep, false);
        // Whichever run it was found by.
        assert!(keep.is_among(&[stored(keep.event(7))]));
        assert!(!keep.is_among(&[]));
        assert!(!keep.is_among(&[stored(asked(Choice::Restore, false).event(7))]));
        let later = Asked {
            revision: 3,
            ..asked(Choice::Keep, false)
        };
        assert!(!later.is_among(&[stored(keep.event(7))]));
        let restore = asked(Choice::Restore, false);
        let sent = stored(event(SENT_SAID, named(&restore, 2)));
        assert!(!restore.is_among(std::slice::from_ref(&sent)));
        assert!(restore.is_among(&[stored(restore.event(7)), sent]));
    }

    #[test]
    fn only_a_change_on_the_channel_is_the_sellers_to_settle() {
        let (a, b) = ("a".repeat(64), "b".repeat(64));
        let row = json!({
            "classification": "foreign-edit",
            "observed_fingerprint": a,
            "expected_material_fingerprint": b,
            "run_generation": "4",
        });
        let row = row.as_object().unwrap().clone();
        let found = Found::of(&row).unwrap().unwrap();
        assert_eq!((found.values.observed, found.by), (a.as_str(), 4));
        assert_eq!(found.is_open("chl_1", None), Ok(false));
        for (name, value) in [
            ("classification", json!("structural")),
            ("observed_fingerprint", json!(null)),
            ("observed_fingerprint", json!("a")),
            ("expected_material_fingerprint", json!("b")),
        ] {
            let mut row = row.clone();
            row[name] = value;
            assert_eq!(Found::of(&row), Ok(None), "{name}");
        }
    }

    #[test]
    fn a_row_says_the_answer_its_events_do() {
        let row = json!({
            "revision": "3",
            "accepted_observed_fingerprint": "a",
            "accepted_expected_material_fingerprint": "b",
            "accepted_at_run_generation": "4",
            "repush_requested": false,
            "last_operation_id": "op_1",
        });
        let mut row = row.as_object().unwrap().clone();
        let decision = Decision {
            revision: 3,
            observed: Some("a".into()),
            expected: Some("b".into()),
            found_by: Some(4),
            repush: false,
            operation: Some("op_1".into()),
        };
        assert_eq!(Kept::of(&row).unwrap(), Kept::from(&decision));
        row["accepted_at_run_generation"] = json!(null);
        assert_ne!(Kept::of(&row).unwrap(), Kept::from(&decision));
    }
}
