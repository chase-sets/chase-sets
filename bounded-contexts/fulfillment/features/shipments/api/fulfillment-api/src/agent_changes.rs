//! What agents change of Fulfillment at `/mcp`: the changes of the `mcp.ts` of its features. Each tool ends in the change
//! of a route, and refuses before it in the order and the words of its `mcp.ts`.

use crate::{
    NAME, evidence,
    intake::{
        self, KEY_WORDS as CORRECTION_WORDS, NO_PACKAGE, NO_RETURN, NOT_EXPECTED, OVERTAKEN, Stop,
        command_key, version,
    },
    preferences, returns,
    routes::{COMPLETE, CORRECTIONS, ORDERING, PREFERENCES, RECONCILE, UNNAMED},
    setup::acting_for,
    taking::{self, Arrival, Stray, list},
};
use chase_sets_api_mounts::{
    Commits, Failed,
    agent_tools::{KEY, Running, Runs, Stopped, Tool, ToolCall, Tools},
};
use chase_sets_event_store::{Context, Pool};
use chase_sets_object_storage::Bucket;
use chase_sets_support_evidence_pictures::bucket;
use http::Method;
use serde_json::{Map, Value, json};
use std::sync::Arc;

const SAVE_PREFERENCES: &str = "fulfillment.update-channel-shipping-preferences";
/// Operators' own.
const TAKE_IN: &str = "fulfillment.complete-return-intake";
const CORRECT: &str = "fulfillment.correct-return-intake";
const RECORD: &str = "fulfillment.record-unidentified-return-package";
const MATCH: &str = "fulfillment.reconcile-unidentified-return-package";

pub(crate) const NO_DRY_INTAKE: &str = "dryRun is not supported for return-intake MCP writes.";
pub(crate) const NO_STORAGE: &str = "Intake evidence storage is unavailable.";
/// Its words are only this host's.
const NO_ZONE: &str = "The times of evidence must be full times with their time zone.";

const fn tool(name: &'static str, method: Method, path: &'static str) -> Tool {
    Tool {
        name,
        same_as: (method, path),
        answers_once: false,
        reads_too: &[],
    }
}

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &[
        tool(SAVE_PREFERENCES, Method::PUT, PREFERENCES),
        tool(TAKE_IN, Method::POST, COMPLETE),
        tool(CORRECT, Method::POST, CORRECTIONS),
        tool(RECORD, Method::POST, UNNAMED),
        tool(MATCH, Method::POST, RECONCILE),
    ],
    runs: |hosted| {
        Arc::new(Changes {
            db: hosted.database(NAME),
            ordering: hosted.database(ORDERING),
            pictures: bucket(|name| hosted.setting(name)),
        })
    },
};

struct Changes {
    db: Pool,
    ordering: Pool,
    pictures: Option<Bucket>,
}

impl Runs for Changes {
    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.make(&call).await })
    }
}

impl Changes {
    async fn make(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let caller = call.caller.as_ref();
        let caller = caller.ok_or_else(|| Failed("a change that nobody makes".into()))?;
        let context = &acting_for(caller, None);
        match call.tool.name {
            SAVE_PREFERENCES => self.preferences(call, context).await,
            TAKE_IN => self.take_in(call, context).await,
            CORRECT => self.correct(call, context).await,
            RECORD => self.record(call, context).await,
            MATCH => self.reconcile(call, context).await,
            _ => Err(Failed("a tool nobody runs".into()).into()),
        }
    }

    async fn preferences(&self, call: &ToolCall, context: &Context) -> Result<Value, Stopped> {
        let account = call.own_account()?;
        let of = |name: &str| call.arguments.get(name).cloned().unwrap_or_default();
        let asked = json!({ "version": of("version"), "preferences": of("preferences") });
        let (db, ordering) = (&self.db, &self.ordering);
        let answer = preferences::saved_as(db, ordering, context, Some(&asked)).await?;
        preferences::for_agents(account, answer)
    }

    async fn take_in(&self, call: &ToolCall, context: &Context) -> Result<Value, Stopped> {
        tried(call)?;
        let facility = required(call, "facilityId")?;
        let id = call.id("returnShipmentId", "rsh")?;
        let mut found = returns::named(&self.db, &id, &facility).await?;
        if found.len() != 1 {
            return Err(Stopped::told(NOT_EXPECTED));
        }
        let page = found.remove(0);
        let evidence = self.pictures(&facility, &body(call, &[])?).await?;
        let key = required(call, KEY)?;
        let body = body(
            call,
            &[
                "stationId",
                "receivedAt",
                "packageCondition",
                "sealCondition",
                "disposition",
                "custodyIdentifier",
            ],
        )?;
        let user = &context.performed_by_user_id;
        let arrival = Arrival::read(&facility, user, evidence, key, &body)?;
        let (commits, seen) = (&Commits::default(), version(&body));
        let made = taking::taken_in(&self.db, commits, context, &page, &arrival, seen).await;
        made.map_err(refused)
    }

    async fn correct(&self, call: &ToolCall, context: &Context) -> Result<Value, Stopped> {
        tried(call)?;
        let facility = required(call, "facilityId")?;
        let id = call.id("returnShipmentId", "rsh")?;
        let mut found = returns::named(&self.db, &id, &facility).await?;
        if found.len() != 1 {
            return Err(Stopped::told(NO_RETURN));
        }
        let key = command_key(call.arguments.get("correctionId"), CORRECTION_WORDS);
        let key = key.map_err(Stopped::told)?;
        let body = body(call, &["reason"])?;
        let (commits, page) = (&Commits::default(), found.remove(0));
        let made = intake::corrected(&self.db, commits, context, &page, key, &body).await;
        made.map_err(refused)
    }

    async fn record(&self, call: &ToolCall, context: &Context) -> Result<Value, Stopped> {
        tried(call)?;
        let facility = required(call, "facilityId")?;
        let id = call.id("unidentifiedPackageId", "urp")?;
        let evidence = self.pictures(&facility, &body(call, &[])?).await?;
        let body = body(
            call,
            &[
                "stationId",
                "receivedAt",
                "packageCondition",
                "sealCondition",
                "custodyIdentifier",
                "owner",
                "nextAction",
            ],
        )?;
        let user = &context.performed_by_user_id;
        let stray = Stray::read(id, facility, user, evidence, &body)?;
        let made = taking::recorded(&self.db, &Commits::default(), context, &stray).await;
        made.map_err(refused)
    }

    async fn reconcile(&self, call: &ToolCall, context: &Context) -> Result<Value, Stopped> {
        tried(call)?;
        let db = &self.db;
        let package = call.id("unidentifiedPackageId", "urp")?;
        let facility = intake::facility_of(db, &package).await?;
        let facility = facility.ok_or_else(|| Stopped::told(NO_PACKAGE))?;
        let named = call.id("returnShipmentId", "rsh")?;
        let id = intake::expected_at(db, &named, &facility).await;
        let id = id.map_err(refused)?;
        let reason = required(call, "reason")?;
        let commits = &Commits::default();
        let made = intake::reconciled(db, commits, context, &package, &id, &reason).await;
        made.map_err(refused)
    }

    /// The pictures a call names, once each was found as it is described. To read them changes nothing where they are.
    async fn pictures(&self, facility: &str, body: &Value) -> Result<Vec<Value>, Stopped> {
        let pictures = self.pictures.as_ref();
        let pictures = pictures.ok_or_else(|| Stopped::told(NO_STORAGE))?;
        let evidence = list(body, "evidence");
        let verified = evidence::verify(pictures, facility, &evidence).await;
        verified.map_err(refused)?;
        Ok(evidence)
    }
}

/// The arguments as the body of a route, with those it needs as [`required`] reads them.
fn body(call: &ToolCall, needed: &[&str]) -> Result<Value, Stopped> {
    let mut body = Map::clone(&call.arguments);
    for name in needed {
        body.insert((*name).to_owned(), required(call, name)?.into());
    }
    Ok(body.into())
}

/// `rejectDryRun`: nothing at a facility can only be tried.
fn tried(call: &ToolCall) -> Result<(), Stopped> {
    if call.arguments.get("dryRun") == Some(&Value::Bool(true)) {
        return Err(Stopped::told(NO_DRY_INTAKE));
    }
    Ok(())
}

/// `requiredString`
pub(crate) fn required(call: &ToolCall, name: &str) -> Result<String, Stopped> {
    let text = call.text(name);
    text.ok_or_else(|| Stopped::Told(format!("{name} is required.")))
}

fn refused(stop: Stop) -> Stopped {
    match stop {
        Stop::Told(words) => Stopped::told(words),
        Stop::Named(words) => Stopped::Told(words),
        Stop::Overtaken => Stopped::told(OVERTAKEN),
        Stop::Relayed => Stopped::told(NO_ZONE),
        Stop::Failed(why) => why.into(),
    }
}
