//! The leased public doc review queue projection: Commercial Terms' policy
//! revisions flag every help article that cites the revised policy, and
//! Platform Operations' review confirmations clear the flag, both
//! subscriptions under the group's one lease, with the group's replay-only
//! reset-and-replay recovery and the operator's blocked-stream retry of either
//! member. No bootstrap, wake or readiness. See the README for what it does
//! not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

mod citations;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub use citations::{Article, articles};

pub const SUBSCRIPTION: &str = "platform-operations.public-doc-review-queue-projection";
pub const PROJECTION: &str = "public-doc-review-queue-projection";
pub const LEASE: &str = "projection-group:platform-operations.public-doc-review-queue-projection";
pub const POLICIES_KEY: &str = "public-doc-review-queue-projection:commercial-terms:v1";
pub const REVIEWS_KEY: &str = "public-doc-review-queue-projection:platform-operations:v1";
pub const REVISED: &str = "platform-policy.document.revised";
pub const CONFIRMED: &str = "platform-operations.public-doc-article-review.confirmed";
pub const POLICIES_EVENT_TYPES: [&str; 1] = [REVISED];
pub const REVIEWS_EVENT_TYPES: [&str; 1] = [CONFIRMED];
/// The subscriptions' manifest orders.
pub const POLICIES_ORDER: u32 = 56;
pub const REVIEWS_ORDER: u32 = 57;
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: [&str; 1] = ["platform_operations_public_doc_review_queue_pages"];

/// The incumbent's statements, verbatim.
pub const FLAG_SQL: &str = r#"INSERT INTO platform_operations_public_doc_review_queue_pages (
             locale,
             article_slug,
             article_title,
             article_href,
             policy_key,
             policy_document_id,
             policy_revision_event_id,
             status,
             flagged_at,
             reviewed_at,
             reviewed_by_user_id,
             updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'needs-review', $8, NULL, NULL, $8)
           ON CONFLICT (locale, article_slug, policy_key) DO UPDATE SET
             article_title = EXCLUDED.article_title,
             article_href = EXCLUDED.article_href,
             policy_document_id = EXCLUDED.policy_document_id,
             policy_revision_event_id = EXCLUDED.policy_revision_event_id,
             status = 'needs-review',
             flagged_at = EXCLUDED.flagged_at,
             reviewed_at = NULL,
             reviewed_by_user_id = NULL,
             updated_at = EXCLUDED.updated_at"#;
pub const CONFIRM_SQL: &str = r#"UPDATE platform_operations_public_doc_review_queue_pages
         SET status = 'confirmed',
             reviewed_at = $5,
             reviewed_by_user_id = $6,
             updated_at = $5
         WHERE locale = $1
           AND article_slug = $2
           AND policy_key = $3
           AND policy_revision_event_id = $4"#;

const fn replay(
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "platform-operations",
        version: 1,
        revision: 1,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "public doc review mutation rejected",
        interrupted: "public doc review transaction interrupted",
    }
}

pub const POLICIES: Replay = replay("commercial-terms", POLICIES_KEY, &POLICIES_EVENT_TYPES);
pub const REVIEWS: Replay = replay("platform-operations", REVIEWS_KEY, &REVIEWS_EVENT_TYPES);

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    /// The handler's statements in order; none when no article cites the
    /// revised policy.
    Run(Vec<Statement>),
    /// A payload that is not an object, which the incumbent's page read
    /// refuses itself, or a citation list this port cannot read: the member
    /// stalls without writing.
    Stall(&'static str),
}

/// node-postgres's `prepareValue`: NULL for null or undefined, a string
/// itself, a number or boolean's text, an object's `JSON.stringify` and an
/// array the literal `arrayString` writes.
fn bind(value: Option<&Value>) -> Option<String> {
    match value.map(js_key_order) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(v @ (Value::Number(_) | Value::Object(_))) => Some(js::stringify(&v)),
        Some(Value::Array(items)) => Some(array_string(&items)),
    }
}

/// node-postgres's `arrayString`: NULL for null, a nested array in braces, and
/// any other element its `prepareValue` text, quoted with backslash escapes.
fn array_string(items: &[Value]) -> String {
    let mut out = String::from("{");
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        match item {
            Value::Null => out.push_str("NULL"),
            Value::Array(nested) => out.push_str(&array_string(nested)),
            Value::String(s) => escape_element(s, &mut out),
            Value::Bool(b) => escape_element(&b.to_string(), &mut out),
            other => escape_element(&js::stringify(other), &mut out),
        }
    }
    out.push('}');
    out
}

fn escape_element(text: &str, out: &mut String) {
    out.push('"');
    out.push_str(&text.replace('\\', "\\\\").replace('"', "\\\""));
    out.push('"');
}

/// A parsed value with each object's members in JavaScript's own-key order:
/// array-index keys ascending, then the rest in payload order.
fn js_key_order(value: &Value) -> Value {
    fn index(key: &str) -> Option<u32> {
        let canonical =
            key == "0" || (!key.starts_with('0') && key.bytes().all(|b| b.is_ascii_digit()));
        key.parse::<u32>()
            .ok()
            .filter(|n| canonical && *n < u32::MAX)
    }
    match value {
        Value::Array(items) => Value::Array(items.iter().map(js_key_order).collect()),
        Value::Object(fields) => {
            let mut indexed: Vec<(u32, &String, &Value)> = Vec::new();
            let mut named = Vec::new();
            for (key, item) in fields {
                match index(key) {
                    Some(n) => indexed.push((n, key, item)),
                    None => named.push((key, item)),
                }
            }
            indexed.sort_by_key(|(n, _, _)| *n);
            Value::Object(
                indexed
                    .into_iter()
                    .map(|(_, k, v)| (k, v))
                    .chain(named)
                    .map(|(k, v)| (k.clone(), js_key_order(v)))
                    .collect(),
            )
        }
        other => other.clone(),
    }
}

/// `platform-policy.document.revised`: one upsert per article whose
/// `citedPolicies` holds the revised policy key by `===`, in the citation
/// list's order. A key that is not a string matches no article.
fn revised(fact: &Fact, data: &Map<String, Value>) -> Step {
    let Ok(articles) = articles() else {
        return Step::Stall("citations");
    };
    let Some(Value::String(key)) = data.get("policyKey") else {
        return Step::Run(vec![]);
    };
    let document = bind(data.get("documentId"));
    Step::Run(
        articles
            .iter()
            .filter(|article| article.cited_policies.iter().any(|p| p == key))
            .map(|article| Statement {
                sql: FLAG_SQL,
                values: vec![
                    Some(article.locale.clone()),
                    Some(article.slug.clone()),
                    Some(article.title.clone()),
                    Some(article.href.clone()),
                    Some(key.clone()),
                    document.clone(),
                    Some(fact.id.clone()),
                    Some(fact.recorded_at.clone()),
                ],
            })
            .collect(),
    )
}

/// `platform-operations.public-doc-article-review.confirmed`: the incumbent's
/// one update, each member bound as node-postgres binds it.
fn confirmed(data: &Map<String, Value>) -> Step {
    Step::Run(vec![Statement {
        sql: CONFIRM_SQL,
        values: [
            "locale",
            "articleSlug",
            "policyKey",
            "policyRevisionEventId",
            "confirmedAt",
            "operatorUserId",
        ]
        .into_iter()
        .map(|member| bind(data.get(member)))
        .collect(),
    }])
}

/// The incumbent's handler for a fact of this group, as a plan, or None for a
/// type the group does not handle.
pub fn plan(fact: &Fact) -> Option<Step> {
    let kind = fact.kind.as_str();
    if kind != REVISED && kind != CONFIRMED {
        return None;
    }
    let Value::Object(data) = &fact.payload else {
        return Some(Step::Stall("payload"));
    };
    Some(if kind == REVISED {
        revised(fact, data)
    } else {
        confirmed(data)
    })
}
