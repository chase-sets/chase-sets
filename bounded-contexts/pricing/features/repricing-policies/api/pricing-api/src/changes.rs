//! What a seller changes of a policy, or of the halt of all of them: the changes of
//! `repricing-policies/api/route.ts`, with what `runtime.ts`, `activation.ts` and the commands of `domain.ts` and
//! `halt.ts` make of them. `writer.rs` brings them in force.

use crate::{
    Row,
    authored::{self, Refused},
    configuration::{Head, halt_key, policy_key},
    dry_runs, health, history, invalid,
    maker::Maker,
    policies::is_of,
    refused, shipping_terms,
    writer::{ACTIVATION, Asked, Prepare, Prepared, Stop, Writer},
};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce, rows};
use chase_sets_event_store::{NewEvent, Param, Pool, Session, Type, create_id, now};
use chase_sets_pricing_repricing_round_planner::sha256;
use chase_sets_projection_runner::{js, postgres::row::node_row};
use http::StatusCode;
use serde_json::{Map, Value, json};

const RUN: &str = "SELECT run.body, run.body_hash, run.status = 'completed' \
        AND job.status NOT IN ('failed', 'cancelled') AND run.consumed_at IS NULL AS is_usable \
    FROM pricing_repricing_dry_runs AS run JOIN pricing_repricing_dry_run_jobs AS job \
        ON job.job_id = run.dry_run_id AND job.payload->>'sellerAccountId' = run.seller_account_id \
    WHERE run.seller_account_id = $1 AND run.dry_run_id = $2";

/// A dry run is used once.
const CONSUME: &str = "UPDATE pricing_repricing_dry_runs AS run \
    SET consumed_at = $3::text::timestamptz, updated_at = $3::text::timestamptz \
    WHERE seller_account_id = $1 AND dry_run_id = $2 AND consumed_at IS NULL \
        AND status = 'completed' AND body_hash = $4 AND body = $5::jsonb \
        AND EXISTS (SELECT 1 FROM pricing_repricing_dry_run_jobs AS job \
            WHERE job.job_id = run.dry_run_id AND job.status NOT IN ('failed', 'cancelled') \
                AND job.payload->>'sellerAccountId' = run.seller_account_id) \
    RETURNING dry_run_id";

/// What is asked of a policy there is.
#[derive(Debug)]
pub enum Command {
    /// The body of a policy, as it is given.
    Revise(Value),
    Pause,
    Resume,
    Delete,
}

impl Command {
    /// `canonicalJson` of the command without when it was given.
    fn fingerprint(&self) -> String {
        let (mut command, name) = match self {
            // What is not a body is refused, and never recorded by this.
            Self::Revise(body) => (
                body.as_object().cloned().unwrap_or_default(),
                "ReviseRepricingPolicy",
            ),
            Self::Pause => (Map::new(), "PauseRepricingPolicy"),
            Self::Resume => (Map::new(), "ResumeRepricingPolicy"),
            Self::Delete => (Map::new(), "DeleteRepricingPolicy"),
        };
        for time in ["pausedAt", "resumedAt", "deletedAt", "revisedAt"] {
            command.remove(time);
        }
        command.insert("type".into(), name.into());
        js::identity(&command.into())
    }

    /// `decideRepricingPolicy` of a policy that was created. None where nothing changes.
    fn decide(&self, state: &Row, at: &str) -> Result<Option<NewEvent>, Refused> {
        let status = state.get("status").and_then(Value::as_str);
        let refuse = |done: &str| {
            let message = format!("A deleted repricing policy cannot be {done}.");
            Err(Refused::Told(message))
        };
        let is_deleted = status == Some("deleted");
        let (kind, payload) = match self {
            Self::Revise(_) if is_deleted => return refuse("revised"),
            Self::Pause if is_deleted => return refuse("paused"),
            Self::Resume if is_deleted => return refuse("resumed"),
            Self::Revise(body) => {
                let mut next = authored::revised(body)?;
                let intent = state.get("authoringIntent").filter(|own| !own.is_null());
                let is_said = intent.is_some() || body.get("authoringIntent").is_some();
                if is_said && !next.contains_key("authoringIntent") {
                    next.insert("authoringIntent".into(), Value::Null);
                }
                if is_unchanged(state, &next) {
                    return Ok(None);
                }
                next.insert("revisedAt".into(), at.into());
                ("pricing.repricing-policy.revised", next.into())
            }
            Self::Pause if status == Some("paused") => return Ok(None),
            Self::Pause => ("pricing.repricing-policy.paused", json!({ "pausedAt": at })),
            Self::Resume if status == Some("active") => return Ok(None),
            Self::Resume => (
                "pricing.repricing-policy.resumed",
                json!({ "resumedAt": at }),
            ),
            Self::Delete if is_deleted => return Ok(None),
            Self::Delete => (
                "pricing.repricing-policy.deleted",
                json!({ "deletedAt": at }),
            ),
        };
        Ok(Some(event(kind, payload)))
    }
}

fn event(kind: &'static str, payload: Value) -> NewEvent {
    NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    }
}

/// `isPolicyBodyUnchanged`, which compares texts: what comes from a stream may name its members in
/// another order, and then is not the same.
fn is_unchanged(state: &Row, next: &Row) -> bool {
    let text = |of: &Row, name: &str| js::stringify(of.get(name).unwrap_or(&Value::Null));
    [
        "authoringIntent",
        "name",
        "maxChangesPerDay",
        "scope",
        "excludedListingIds",
        "rules",
    ]
    .iter()
    .all(|name| text(state, name) == text(next, name))
}

/// What an event makes of a state, which is told with it.
fn followed(
    mut state: Row,
    event: Option<&NewEvent>,
    evolve: fn(&mut Row, &str, &Row) -> Option<()>,
) -> Result<Value, Stop> {
    if let Some(event) = event {
        let data = event.payload.as_object();
        data.and_then(|data| evolve(&mut state, event.kind, data))
            .ok_or_else(|| Failed("an event of a policy could not be followed".into()))?;
    }
    Ok(state.into())
}

/// What a change was made for, which has to be what is in force.
#[derive(Clone, Copy, Debug)]
pub enum Since {
    /// `expectedPolicyVersion`: how many events the policy had.
    Version(i64),
    /// `expectedInstalledRevision`: the revision a seller is told, which a change without an event moves too.
    Revision(i64),
}

impl Since {
    fn is_now(self, version: i64, head: Option<Head>) -> bool {
        match self {
            Self::Version(since) => since == version,
            Self::Revision(since) => since == head.map_or(version, |head| head.installed),
        }
    }
}

struct OfPolicy<'a> {
    id: &'a str,
    account: &'a str,
    command: &'a Command,
    since: Option<Since>,
    at: String,
}

impl Prepare for OfPolicy<'_> {
    async fn prepare(
        &self,
        session: &mut Session,
        head: Option<Head>,
    ) -> Result<Option<Prepared>, Stop> {
        let loaded = history::policy(session, self.id).await?;
        if !is_of(&loaded, self.account) {
            return Ok(None);
        }
        let is_now = |since: Since| since.is_now(loaded.version, head);
        if !self.since.is_none_or(is_now) {
            return Err(Stop::Overtaken);
        }
        let decided = self.command.decide(&loaded.state, &self.at);
        let event = decided.map_err(|why| Stop::Told(dry_runs::unkept(why)))?;
        Ok(Some(Prepared {
            stream: format!("pricing.repricing-policy-{}", self.id),
            version: Some(loaded.version),
            state: followed(loaded.state, event.as_ref(), history::evolve_policy)?,
            events: event.into_iter().collect(),
            context: None,
        }))
    }
}

/// A change of a policy: `executeOwnedRepricingPolicy`.
pub struct OfOne<'a> {
    pub id: &'a str,
    pub name: Option<&'a str>,
    pub command: Command,
    /// What it is known by, where that is not the command.
    pub fingerprint: Option<String>,
    pub since: Option<Since>,
    pub is_held_by_halt: bool,
}

impl OfOne<'_> {
    pub async fn make(self, writer: &Writer<'_>) -> Result<Option<Value>, Stop> {
        let account = writer.maker.account();
        let fingerprint = self.fingerprint;
        let asked = Asked {
            key: policy_key(account, self.id),
            name: self.name,
            fingerprint: fingerprint.unwrap_or_else(|| self.command.fingerprint()),
            is_held_by_halt: self.is_held_by_halt,
        };
        let prepare = OfPolicy {
            id: self.id,
            account,
            command: &self.command,
            since: self.since,
            at: now(),
        };
        writer.request(&asked, &prepare).await
    }
}

/// How a request stands, where `applied` is said of one that is in force.
pub fn told(made: Result<Option<Value>, Stop>, applied: StatusCode) -> Result<Answer, Failed> {
    let receipt = match made {
        Ok(Some(receipt)) => receipt,
        Ok(None) => return Ok(dry_runs::missing()),
        Err(stop) => return stop.answer(),
    };
    let status = match receipt["status"].as_str() {
        Some("accepted-pending") => StatusCode::ACCEPTED,
        Some("applied") => applied,
        _ => StatusCode::CONFLICT,
    };
    Ok(Answer::new(status, receipt))
}

async fn read(body: Body) -> Result<Value, Answer> {
    let body = body.read().await?;
    coerce::parse(&body).ok_or_else(invalid)
}

/// `POST /account/repricing-policies/{policyId}/pause`, `resume` and `delete`
pub async fn turn(
    writer: &Writer<'_>,
    id: &str,
    name: Option<&str>,
    command: Command,
) -> Result<Answer, Failed> {
    let change = OfOne {
        id,
        name,
        command,
        fingerprint: None,
        since: None,
        is_held_by_halt: false,
    };
    told(change.make(writer).await, StatusCode::OK)
}

/// The policy a change is of. Whether it is the seller's is said before what is asked is read.
async fn owned(db: &Pool, maker: &Maker, id: &str) -> Result<Option<Row>, Failed> {
    let loaded = history::policy(&mut db.session().await?, id).await?;
    Ok(is_of(&loaded, maker.account()).then_some(loaded.state))
}

/// `POST /account/repricing-policies/{policyId}/revise`
pub async fn revise(
    writer: &Writer<'_>,
    id: &str,
    name: Option<&str>,
    body: Body,
) -> Result<Answer, Failed> {
    if owned(writer.db, writer.maker, id).await?.is_none() {
        return Ok(dry_runs::missing());
    }
    match read(body).await {
        Ok(body) => turn(writer, id, name, Command::Revise(body)).await,
        Err(refused) => Ok(refused),
    }
}

/// `POST /account/repricing-policies/{policyId}/shipping-terms`
pub async fn ship(
    writer: &Writer<'_>,
    id: &str,
    name: Option<&str>,
    body: Body,
) -> Result<Answer, Failed> {
    let Some(state) = owned(writer.db, writer.maker, id).await? else {
        return Ok(dry_runs::missing());
    };
    let edit = match read(body).await {
        Ok(body) => shipping_terms::Edit::read(&body),
        Err(refused) => return Ok(refused),
    };
    let Some((edit, body)) = edit.and_then(|edit| edit.revised(&state).map(|body| (edit, body)))
    else {
        return Ok(invalid());
    };
    let change = OfOne {
        id,
        name,
        command: Command::Revise(body),
        fingerprint: Some(js::identity(
            &json!({ "policyId": id, "shippingTerms": edit.told() }),
        )),
        since: Some(Since::Revision(edit.revision)),
        is_held_by_halt: false,
    };
    told(change.make(writer).await, StatusCode::OK)
}

struct OfHalt<'a> {
    account: &'a str,
    is_engaged: bool,
}

impl Prepare for OfHalt<'_> {
    async fn prepare(
        &self,
        session: &mut Session,
        _: Option<Head>,
    ) -> Result<Option<Prepared>, Stop> {
        let loaded = history::halt(session, self.account).await?;
        let kind = if self.is_engaged {
            "pricing.repricing-halt.engaged"
        } else {
            "pricing.repricing-halt.released"
        };
        let is_so = loaded.state.get("engaged") == Some(&self.is_engaged.into());
        let event = (!is_so).then(|| event(kind, json!({ "changedAt": now() })));
        Ok(Some(Prepared {
            stream: format!("pricing.repricing-halt-{}", self.account),
            version: Some(loaded.version),
            state: followed(loaded.state, event.as_ref(), history::evolve_halt)?,
            events: event.into_iter().collect(),
            context: None,
        }))
    }
}

/// `POST /account/repricing-policies/halt`
pub async fn halt(writer: &Writer<'_>, name: Option<&str>, body: Body) -> Result<Answer, Failed> {
    let is_engaged = match read(body).await {
        Ok(body) => body.get("engaged").and_then(Value::as_bool),
        Err(refused) => return Ok(refused),
    };
    let Some(is_engaged) = is_engaged else {
        return Ok(invalid());
    };
    let account = writer.maker.account();
    let asked = Asked {
        key: halt_key(account),
        name,
        fingerprint: js::stringify(&json!({ "engaged": is_engaged })),
        is_held_by_halt: false,
    };
    let prepare = OfHalt {
        account,
        is_engaged,
    };
    told(writer.request(&asked, &prepare).await, StatusCode::OK)
}

struct OfRun<'a> {
    account: &'a str,
    run: &'a str,
    name: &'a str,
}

impl OfRun<'_> {
    /// `DryRunRequiredError`
    fn unusable() -> Stop {
        Stop::Told(refused(StatusCode::CONFLICT, "dry_run_required"))
    }

    /// The body of a run that still is what was run, and what a policy keeps of it.
    fn kept(run: &Row) -> Option<(&Value, Row)> {
        let is_same = |body: &Value| {
            let body = body.as_object().map(health::body);
            body.is_some_and(|body| run["body_hash"] == sha256(&body))
        };
        let body = Some(&run["body"]).filter(|body| run["is_usable"] == true && is_same(body))?;
        match authored::kept(body).ok().filter(is_same)? {
            Value::Object(kept) => Some((body, kept)),
            _ => None,
        }
    }
}

impl Prepare for OfRun<'_> {
    async fn prepare(
        &self,
        session: &mut Session,
        _: Option<Head>,
    ) -> Result<Option<Prepared>, Stop> {
        let of: [Param<'_>; 2] = [(&self.account, Type::TEXT), (&self.run, Type::TEXT)];
        let rows = session.query(RUN, &of).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let run = node_row(row).map_err(|_| rows::unread())?;
        let (body, kept) = Self::kept(&run).ok_or_else(Self::unusable)?;
        let (id, at) = (create_id("rpp"), now());
        let mut policy = Map::new();
        policy.insert("policyId".into(), id.as_str().into());
        policy.insert("accountId".into(), self.account.into());
        policy.insert("name".into(), js::trim(self.name).into());
        policy.extend(kept);
        policy.insert("createdAt".into(), at.as_str().into());

        let (hash, body) = (run["body_hash"].as_str(), js::stringify(body));
        let of: [Param<'_>; 5] = [
            (&self.account, Type::TEXT),
            (&self.run, Type::TEXT),
            (&at, Type::TEXT),
            (&hash, Type::TEXT),
            (&body, Type::TEXT),
        ];
        if session.query(CONSUME, &of).await?.is_empty() {
            return Err(Self::unusable());
        }
        let event = event("pricing.repricing-policy.created", policy.into());
        let Value::Object(state) = history::unwritten_policy() else {
            return Err(rows::unread().into());
        };
        Ok(Some(Prepared {
            stream: format!("pricing.repricing-policy-{id}"),
            version: None,
            state: followed(state, Some(&event), history::evolve_policy)?,
            events: vec![event],
            context: None,
        }))
    }
}

/// `POST /account/repricing-policies`: the policy a dry run was of.
pub async fn create(writer: &Writer<'_>, key: Option<&str>, body: Body) -> Result<Answer, Failed> {
    let body = match read(body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let text = |name: &str| body.get(name).and_then(Value::as_str);
    let Some(run) = text("dryRunId").filter(|run| !run.is_empty()) else {
        return Ok(refused(StatusCode::CONFLICT, "dry_run_required"));
    };
    let Some(name) = text("name").filter(|name| !js::trim(name).is_empty()) else {
        return Ok(invalid());
    };
    let account = writer.maker.account();
    let asked = Asked {
        key: format!("{ACTIVATION}{account}:{run}"),
        name: key,
        fingerprint: js::stringify(&json!({ "dryRunId": run, "name": name })),
        is_held_by_halt: false,
    };
    let prepare = OfRun { account, run, name };
    told(writer.request(&asked, &prepare).await, StatusCode::CREATED)
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: &str = "2026-12-01T10:00:00.000Z";

    fn body() -> Value {
        json!({
            "name": " Mine ", "scope": { "kind": "all-listings" }, "maxChangesPerDay": 5,
            "rules": [{ "conditions": [], "directive": {
                "currencyCode": "USD", "anchorChain": [{ "source": "last-sold" }],
                "offset": { "mode": "percent", "percent": 0 }, "floor": { "mode": "absolute", "amount": "1.00" },
                "ceiling": null, "tolerance": { "mode": "percent", "percent": 0 }, "rounding": { "mode": "none" },
                "maxMovePercent": null, "terminal": { "kind": "hold" },
            } }],
        })
    }

    fn policy(status: &str) -> Row {
        let mut state = history::unwritten_policy().as_object().unwrap().clone();
        let revised = authored::revised(&body()).unwrap();
        state.extend(revised);
        state.insert("status".into(), status.into());
        state
    }

    #[test]
    fn a_change_is_of_what_is_in_force() {
        let head = |installed: i64| Head {
            created: 2,
            installed,
            requested: 9,
        };
        assert!(Since::Version(4).is_now(4, Some(head(6))));
        assert!(!Since::Version(6).is_now(4, Some(head(6))));
        assert!(Since::Revision(6).is_now(4, Some(head(6))));
        assert!(!Since::Revision(4).is_now(4, Some(head(6))));
        // Nothing was ever asked of it, so its events say what is in force.
        assert!(Since::Revision(4).is_now(4, None));
        assert!(!Since::Revision(5).is_now(4, None));
    }

    fn decided(command: Command, state: &Row) -> Result<Option<(&'static str, Value)>, Refused> {
        let event = command.decide(state, AT)?;
        Ok(event.map(|event| (event.kind, event.payload)))
    }

    #[test]
    fn a_policy_is_turned_only_the_other_way() {
        let deleted = |done: &str| {
            let message = format!("A deleted repricing policy cannot be {done}.");
            Err(Refused::Told(message))
        };
        for (command, status, told) in [
            (Command::Pause, "active", Ok(Some(("paused", "pausedAt")))),
            (Command::Pause, "paused", Ok(None)),
            (Command::Pause, "deleted", deleted("paused")),
            (
                Command::Resume,
                "paused",
                Ok(Some(("resumed", "resumedAt"))),
            ),
            (Command::Resume, "active", Ok(None)),
            (Command::Resume, "deleted", deleted("resumed")),
            (
                Command::Delete,
                "paused",
                Ok(Some(("deleted", "deletedAt"))),
            ),
            (Command::Delete, "deleted", Ok(None)),
            (Command::Revise(Value::Null), "deleted", deleted("revised")),
        ] {
            let told = told.map(|told| {
                told.map(|(kind, time)| {
                    let kind = format!("pricing.repricing-policy.{kind}");
                    (kind, json!({ time: AT }))
                })
            });
            let event = command.decide(&policy(status), AT);
            let event =
                event.map(|event| event.map(|event| (event.kind.to_owned(), event.payload)));
            assert_eq!(event, told, "{command:?} {status}");
        }
    }

    #[test]
    fn a_revision_says_all_of_a_policy() {
        let state = policy("paused");
        assert_eq!(decided(Command::Revise(body()), &state), Ok(None));
        let mut other = body();
        other["maxChangesPerDay"] = 6.into();
        let (kind, payload) = decided(Command::Revise(other), &state).unwrap().unwrap();
        assert_eq!(kind, "pricing.repricing-policy.revised");
        let names: Vec<&str> = payload
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        let expected = [
            "name",
            "scope",
            "excludedListingIds",
            "rules",
            "maxChangesPerDay",
            "revisedAt",
        ];
        assert_eq!(names, expected);
        assert_eq!(payload["name"], "Mine");

        // That nothing is known of how it was made is said once it was, or when it is asked.
        let mut asked = body();
        asked["authoringIntent"] = json!({ "version": 1 });
        assert_eq!(decided(Command::Revise(asked), &state), Ok(None));
        let mut made = state.clone();
        made.insert("authoringIntent".into(), json!({ "version": 1 }));
        let (_, payload) = decided(Command::Revise(body()), &made).unwrap().unwrap();
        assert_eq!(payload["authoringIntent"], Value::Null);

        // The same rules in another order of their members are a change.
        let mut stored = state;
        let floor = stored["rules"][0]["directive"]["floor"]
            .as_object_mut()
            .unwrap();
        let mode = floor.shift_remove("mode").unwrap();
        floor.insert("mode".into(), mode);
        assert!(decided(Command::Revise(body()), &stored).unwrap().is_some());
        for unread in [Value::Null, json!([1]), json!("a"), json!({ "name": 1 })] {
            assert_eq!(
                decided(Command::Revise(unread), &policy("active")),
                Err(Refused::Unread)
            );
        }
        let mut blank = body();
        blank["name"] = " ".into();
        blank["rules"] = json!([]);
        let message = "Repricing policy name must not be blank.";
        let told = decided(Command::Revise(blank), &policy("active"));
        assert_eq!(told, Err(Refused::Told(message.into())));
    }

    /// The texts are those `canonicalJson` writes.
    #[test]
    fn a_command_is_known_by_what_it_asks() {
        for (command, text) in [
            (Command::Pause, r#"{"type":"PauseRepricingPolicy"}"#),
            (Command::Resume, r#"{"type":"ResumeRepricingPolicy"}"#),
            (Command::Delete, r#"{"type":"DeleteRepricingPolicy"}"#),
            (
                Command::Revise(
                    json!({ "type": "a", "revisedAt": 1, "pausedAt": 2, "name": "A", "b": [{ "d": 1.0, "c": null }] }),
                ),
                r#"{"b":[{"c":null,"d":1}],"name":"A","type":"ReviseRepricingPolicy"}"#,
            ),
            (
                Command::Revise(Value::Null),
                r#"{"type":"ReviseRepricingPolicy"}"#,
            ),
        ] {
            assert_eq!(command.fingerprint(), text);
        }
    }

    #[test]
    fn a_run_is_used_as_it_was_run() {
        let kept = authored::kept(&body()).unwrap();
        let hash = sha256(&health::body(kept.as_object().unwrap()));
        let run = |body: &Value, hash: &str, is_usable: bool| {
            let run = json!({ "body": body, "body_hash": hash, "is_usable": is_usable });
            let run = run.as_object().unwrap().clone();
            OfRun::kept(&run).map(|(_, kept)| kept)
        };
        assert_eq!(run(&kept, &hash, true).map(Value::from), Some(kept.clone()));
        assert_eq!(run(&kept, &hash, false), None);
        assert_eq!(run(&kept, "another", true), None);
        // What a policy would not keep as it is was never run.
        let raw = body();
        let mut raw = raw.as_object().unwrap().clone();
        raw["rules"][0]["directive"]["currencyCode"] = "usd".into();
        let raw = health::body(&raw);
        assert_eq!(run(&raw, &sha256(&raw), true), None);
    }
}
