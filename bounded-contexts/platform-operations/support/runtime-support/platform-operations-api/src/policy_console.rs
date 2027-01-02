//! What the policy console tells of every policy that is registered with it, whichever context owns it, and how it
//! sets one: `features/policy-console/api/policy-console-route.ts` with `platform-policy/queries.ts`. A value is told
//! as it is stored, so none of the policies' own rules is needed for that. To set one takes them, and each context
//! hands over its own. The console has a name of its own in the host, because it works on the databases of
//! eleven contexts.

use crate::{NAME as PLATFORM_OPERATIONS, routes::PROJECTIONS};
use chase_sets_api_mounts::{
    Access, Answer, Answering, Answers, Call, Failed, Hosted, Mount, Refusals, Rule, Waits, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now, room::changes_only_databases};
use chase_sets_policy_documents::{
    Definition, Maker,
    governed::{self, Governed},
    reads::history,
};
use http::{Method, StatusCode};
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock},
};

/// The mount, which has no database of its own.
pub const NAME: &str = "policy-console";

const ALL: &str = "/api/platform/policy-console";
const ONE: &str = "/api/platform/policy-console/{policyKey}";
const DOCUMENT: &str = "/api/platform/policy-console/{policyKey}/documents/{documentId}";
const REVISIONS: &str = "/api/platform/policy-console/{policyKey}/revisions";

pub(crate) const NO_POLICY: &str = "Policy not found.";
pub(crate) const NO_DOCUMENT: &str = "Policy document not found.";
/// Where the schedules and agreements are, which are not told here.
pub(crate) const SCHEDULES: &str = "/commerce/terms";

/// The last document of each policy there is one of.
pub(crate) const REGISTRY: &str = "SELECT DISTINCT ON (policy_key)
       policy_key,
       context_name,
       schema_summary,
       status,
       value,
       effective_from,
       effective_until,
       updated_at
     FROM platform_policy_documents
     ORDER BY policy_key, effective_from DESC, updated_at DESC";

const ACTIVE: &str = "SELECT document_id, status, value, effective_from, effective_until \
    FROM platform_policy_documents WHERE policy_key = $1 AND status = 'active' \
    ORDER BY effective_from DESC, updated_at DESC, document_id DESC";

const ONE_DOCUMENT: &str = "SELECT document_id, policy_key, context_name, schema_summary, status, value, \
        effective_from, effective_until, created_at, updated_at \
    FROM platform_policy_documents WHERE document_id = $1";

const fn rule(method: Method, path: &'static str, permission: &'static str, waits: Waits) -> Rule {
    Rule {
        method,
        path,
        access: Access::Permission(permission),
        refusals: Refusals {
            signed_out: Some("Authentication required."),
            forbidden: Some("Forbidden."),
        },
        waits,
    }
}

const fn read(path: &'static str) -> Rule {
    rule(Method::GET, path, "platform-policy.view", Waits::All)
}

/// The contexts whose policies are told, in the order they are.
pub const OWNERS: &[&str] = &[
    PLATFORM_OPERATIONS,
    "payments",
    "identity",
    "settlement",
    "commercial-terms",
    "marketplace",
    "pricing",
    "public-presence",
    "discovery",
    "ordering",
    "channels",
];

pub static MOUNT: Mount = Mount {
    name: NAME,
    rules: &[
        read(ALL),
        read(ONE),
        read(DOCUMENT),
        rule(
            Method::POST,
            REVISIONS,
            "platform-policy.manage",
            Waits::None,
        ),
    ],
    relayed: &[],
    projections: PROJECTIONS,
};

/// The handlers, with the policies of every context whose values can be judged here. This crate knows the rules of
/// its own ones alone, so the host names them all.
pub fn answers(hosted: &Hosted, governed: &[&'static [Governed]]) -> Arc<dyn Answers> {
    let owners = OWNERS.iter().map(|name| (*name, hosted.database(name)));
    let governed = governed.iter().flat_map(|one| one.iter());
    Arc::new(Console {
        databases: owners.collect(),
        governed: governed.map(|policy| (policy.key, policy)).collect(),
    })
}

/// A policy as its context declares it.
pub struct Policy {
    pub key: &'static str,
    pub context: &'static str,
    schema: &'static str,
    /// What holds while no document does.
    pub launch: &'static Value,
}

/// `policies.json`, which the TypeScript's own definitions are written to.
pub static POLICIES: LazyLock<Vec<Policy>> = LazyLock::new(|| {
    let list = include_str!("policies.json");
    let list: Value = serde_json::from_str(list).expect("the policies are JSON");
    let list: &'static Value = Box::leak(Box::new(list));
    let policies = list.as_array().into_iter().flatten();
    let policy = |of: &'static Value| {
        let text = |name: &str| of[name].as_str().expect("a policy has a text");
        Policy {
            key: text("policyKey"),
            context: text("contextName"),
            schema: text("schemaSummary"),
            launch: &of["defaultValue"],
        }
    };
    policies.map(policy).collect()
});

fn policy(key: &str) -> Option<&'static Policy> {
    POLICIES.iter().find(|policy| policy.key == key)
}

struct Console {
    databases: HashMap<&'static str, Pool>,
    /// By the key of each.
    governed: HashMap<&'static str, &'static Governed>,
}

impl Answers for Console {
    fn answer(self: Arc<Self>, rule: &'static Rule, call: Call) -> Answering {
        Box::pin(async move {
            if rule.path == ALL {
                return self.all().await;
            }
            let Some(policy) = policy(call.params.get("policyKey")) else {
                return Ok(missing(NO_POLICY));
            };
            match rule.path {
                ONE => self.one(policy).await,
                REVISIONS => self.revise(policy, call).await,
                _ => self.document(policy, call.params.get("documentId")).await,
            }
        })
    }
}

fn missing(what: &str) -> Answer {
    Answer::error(StatusCode::NOT_FOUND, "not_found", what)
}

type Row = Map<String, Value>;

fn take(row: &mut Row, column: &str) -> Value {
    row.remove(column).unwrap_or_default()
}

impl Console {
    fn database(&self, context: &str) -> Result<&Pool, Failed> {
        let database = self.databases.get(context);
        database.ok_or_else(|| Failed("a policy has no database".into()))
    }

    /// Every policy, with its last document or what holds without one.
    async fn all(&self) -> Result<Answer, Failed> {
        let mut items = Vec::new();
        for owner in OWNERS {
            for mut row in rows::all(self.database(owner)?, REGISTRY, &[]).await? {
                // A policy that is not in the console is told by its own routes.
                let Some(policy) = row["policy_key"].as_str().and_then(policy) else {
                    continue;
                };
                items.push(json!({
                    "policyKey": policy.key,
                    "contextName": take(&mut row, "context_name"),
                    "schemaSummary": policy.schema,
                    "status": take(&mut row, "status"),
                    "value": take(&mut row, "value"),
                    "effectiveFrom": take(&mut row, "effective_from"),
                    "effectiveUntil": take(&mut row, "effective_until"),
                    "updatedAt": take(&mut row, "updated_at"),
                }));
            }
        }
        let is_told = |policy: &&Policy| items.iter().any(|item| item["policyKey"] == policy.key);
        let others = POLICIES.iter().filter(|policy| !is_told(policy));
        let others = others.map(|policy| {
            json!({
                "policyKey": policy.key,
                "contextName": policy.context,
                "schemaSummary": policy.schema,
                "status": "fallback",
                "value": policy.launch,
                "effectiveFrom": "",
                "effectiveUntil": null,
                "updatedAt": "",
            })
        });
        let others: Vec<Value> = others.collect();
        items.extend(others);
        Ok(Answer::ok(json!({
            "items": items,
            "commercialTermsSchedulesHref": SCHEDULES,
        })))
    }

    /// What holds of a policy now, and what will.
    async fn one(&self, policy: &Policy) -> Result<Answer, Failed> {
        let binds = [Bind::Text(policy.key)];
        let active = rows::all(self.database(policy.context)?, ACTIVE, &binds).await?;
        Ok(Answer::ok(overview(policy, active, &now())))
    }

    /// One document of a policy as it is stored, with its history.
    async fn document(&self, policy: &Policy, id: &str) -> Result<Answer, Failed> {
        let db = self.database(policy.context)?;
        let found = rows::all(db, ONE_DOCUMENT, &[Bind::Text(id)]).await?;
        let found = found.into_iter().next();
        let Some(mut document) = found.filter(|document| document["policy_key"] == policy.key)
        else {
            return Ok(missing(NO_DOCUMENT));
        };
        document.insert("history".into(), history(db, id).await?.into());
        Ok(Answer::ok(document.into()))
    }

    /// Sets a policy now or from later on. The TypeScript API sets one whose values cannot be judged here, and
    /// answers what this host cannot read or no database can store.
    async fn revise(&self, policy: &Policy, call: Call) -> Result<Answer, Failed> {
        changes_only_databases();
        let Some(governed) = self.governed.get(policy.key) else {
            return Ok(Answer::relayed());
        };
        let maker = Maker::new(call.signed_in()?, call.trace.clone(), call.commits.clone());
        let bytes = match call.body.read().await {
            Ok(bytes) => bytes,
            Err(refusal) => return Ok(refusal),
        };
        let body = coerce::parse(&bytes).filter(|body| !body.is_null() && !has_nul(body));
        let Some(body) = body else {
            return Ok(Answer::relayed());
        };
        let definition = Definition {
            context: policy.context,
            key: policy.key,
            schema: policy.schema,
            source: governed.source,
        };
        let db = self.database(policy.context)?;
        match governed::set(db, definition, governed.decode, &body, &maker).await {
            Ok(told) => Ok(Answer::new(StatusCode::CREATED, told)),
            Err(stop) => stop.answer(),
        }
    }
}

/// Whether a text or a name in it has the one character that PostgreSQL stores nowhere.
fn has_nul(value: &Value) -> bool {
    match value {
        Value::String(text) => text.contains('\0'),
        Value::Array(items) => items.iter().any(has_nul),
        Value::Object(fields) => fields
            .iter()
            .any(|(name, value)| name.contains('\0') || has_nul(value)),
        _ => false,
    }
}

/// `loadOverview`. Times are compared as the texts they are told in.
fn overview(policy: &Policy, active: Vec<Row>, now: &str) -> Value {
    let time = |row: &Row, column: &str| row.get(column).and_then(Value::as_str).map(str::to_owned);
    let mut current = None;
    let mut upcoming = Vec::new();
    for mut row in active {
        let begins = time(&row, "effective_from").unwrap_or_default();
        let ends = time(&row, "effective_until");
        let mut told = || {
            json!({
                "documentId": take(&mut row, "document_id"),
                "status": take(&mut row, "status"),
                "value": take(&mut row, "value"),
                "effectiveFrom": take(&mut row, "effective_from"),
                "effectiveUntil": take(&mut row, "effective_until"),
            })
        };
        if begins.as_str() > now {
            upcoming.push(told());
        } else if current.is_none() && ends.is_none_or(|ends| now < ends.as_str()) {
            let mut held = json!({ "source": "policy" });
            if let (Some(held), Value::Object(told)) = (held.as_object_mut(), told()) {
                held.extend(told);
            }
            current = Some(held);
        }
    }
    let launch = || {
        json!({
            "source": "fallback",
            "documentId": null,
            "status": null,
            "value": policy.launch,
            "effectiveFrom": null,
            "effectiveUntil": null,
        })
    };
    json!({
        "policyKey": policy.key,
        "contextName": policy.context,
        "schemaSummary": policy.schema,
        "current": current.unwrap_or_else(launch),
        "upcoming": upcoming,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(id: &str, from: &str, until: Option<&str>) -> Row {
        let row = json!({
            "document_id": id, "status": "active", "value": { "b": 1, "a": 1.5 },
            "effective_from": from, "effective_until": until,
        });
        row.as_object().unwrap().clone()
    }

    #[test]
    fn the_first_that_holds_now_is_told_and_all_that_will() {
        let now = "2026-12-01T00:00:00.000Z";
        let after = "2026-12-01T00:00:00.001Z";
        let policy = &POLICIES[0];
        let told = overview(
            policy,
            vec![
                row("later", after, None),
                row("over", "2026-11-01T00:00:00.000Z", Some(now)),
                row("held", now, Some(after)),
                row("older", "2026-10-01T00:00:00.000Z", None),
            ],
            now,
        );
        assert_eq!(told["current"]["documentId"], "held");
        let held = r#"{"source":"policy","documentId":"held","status":"active","value":{"b":1,"a":1.5},"effectiveFrom":"2026-12-01T00:00:00.000Z","effectiveUntil":"2026-12-01T00:00:00.001Z"}"#;
        assert_eq!(told["current"].to_string(), held);
        assert_eq!(told["upcoming"].as_array().unwrap().len(), 1);
        assert_eq!(told["upcoming"][0]["documentId"], "later");
        let told = overview(policy, Vec::new(), now);
        assert_eq!(told["current"]["source"], "fallback");
        assert_eq!(&told["current"]["value"], policy.launch);
    }

    #[test]
    fn what_no_database_stores_is_found_wherever_it_is() {
        for (text, has) in [
            (r#"{"value":{"a":["b",{"c":"d"}]},"e":1}"#, false),
            (r#"{"value":{"a":["b",{"c":"d\u0000"}]}}"#, true),
            (r#"{"value":{"a\u0000":1}}"#, true),
            (r#""\\u0000""#, false),
        ] {
            assert_eq!(has_nul(&serde_json::from_str(text).unwrap()), has, "{text}");
        }
    }

    #[test]
    fn every_policy_is_of_a_context_whose_database_is_read() {
        let mut owners: Vec<_> = POLICIES.iter().map(|policy| policy.context).collect();
        owners.dedup();
        assert_eq!(owners, OWNERS);
        let mut keys: Vec<_> = POLICIES.iter().map(|policy| policy.key).collect();
        let all = keys.len();
        keys.sort();
        keys.dedup();
        assert_eq!(keys.len(), all);
    }
}
