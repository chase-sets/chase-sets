//! What is kept of every call and every read of a resource: `mcpAudit` of the TypeScript API's `main.ts`,
//! and `createPostgresMcpAuditLog`. What a call said is never kept, only the reason a tool gave.

use super::{admission::Asker, places::Kind};
use crate::streams::Streams;
use chase_sets_event_store::{DbError, Param, Pool, Type, create_id};
use chase_sets_projection_runner::js;
use opentelemetry::{KeyValue, global, metrics::Counter};
use serde_json::json;

const KEEP: &str = "INSERT INTO platform_mcp_audit_log (id, occurred_at, outcome, method, tool_name, resource_uri, actor_id, account_id, agent_grant_id, agent_grant_scopes, audit_event_name, target_type, reason, limit_kind) VALUES ($1, date_trunc('milliseconds', clock_timestamp()), $2, $3, $4, $5, $6, $7, $8, $9::text::jsonb, $10, $11, $12, $13)";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Outcome {
    Allowed,
    Denied,
    Failed,
}

impl Outcome {
    fn name(self) -> &'static str {
        match self {
            Self::Allowed => "allowed",
            Self::Denied => "denied",
            Self::Failed => "failed",
        }
    }
}

/// Who called: `mcpAuditActor`.
#[derive(Clone, Debug, Default)]
pub struct Who {
    actor: Option<String>,
    account: Option<String>,
    grant: Option<String>,
    /// As a JSON list.
    scopes: String,
}

impl Who {
    pub fn of(asker: Option<Asker<'_>>) -> Self {
        let scopes = asker.and_then(|asker| asker.acting.scopes.as_ref());
        let scopes = scopes.map_or(&[][..], |scopes| &scopes.granted);
        Self {
            actor: asker.map(|asker| asker.caller.user_id.clone()),
            account: asker.map(|asker| asker.caller.account_id.clone()),
            grant: asker.and_then(|asker| asker.acting.grant_id.clone()),
            scopes: js::stringify(&json!(scopes)),
        }
    }
}

/// `McpAuditRecord`
#[derive(Clone, Debug)]
pub struct Record {
    pub outcome: Outcome,
    pub method: &'static str,
    pub tool: Option<String>,
    /// The address of a resource. It can name what somebody looked at, so the log says only that there is one.
    pub resource: Option<String>,
    pub who: Who,
    pub event: String,
    pub target: String,
    pub reason: Option<String>,
    pub limit: Option<Kind>,
}

pub struct Audit {
    streams: Streams,
    counted: Counter<u64>,
}

impl Audit {
    pub fn new(streams: Streams) -> Self {
        Self {
            streams,
            counted: global::meter("@chase-sets/observability")
                .u64_counter("chase_sets_mcp_audit_records_total")
                .build(),
        }
    }

    /// Counts, logs and stores it. The caller does not wait for it to be stored, and is not told when that
    /// fails.
    pub fn keep(&self, record: Record) {
        self.counted.add(1, &labels(&record));
        let Record { who, .. } = &record;
        macro_rules! log {
            ($level:ident, $words:literal) => {
                tracing::$level!(
                    r#type = "mcp.audit.record",
                    outcome = record.outcome.name(),
                    method = record.method,
                    toolName = record.tool,
                    resourceUriPresent = record.resource.as_ref().map(|_| true),
                    actorId = who.actor,
                    accountId = who.account,
                    agentGrantId = who.grant,
                    auditEventName = record.event,
                    targetType = record.target,
                    reason = record.reason,
                    limitKind = record.limit.map(Kind::name),
                    $words
                )
            };
        }
        if record.outcome == Outcome::Allowed {
            log!(info, "Native MCP invocation completed.");
        } else {
            log!(warn, "Native MCP invocation did not complete.");
        }
        let lost = |why: &str| {
            tracing::warn!(
                r#type = "mcp.audit.persist_failed",
                reason = why,
                "Failed to persist MCP audit record."
            );
        };
        let stored = self.streams.store(move |pool| async move {
            if let Err(why) = store(&pool, &record).await {
                lost(&why.to_string());
            }
        });
        if stored.is_err() {
            lost("the host is stopping");
        }
    }
}

async fn store(pool: &Pool, record: &Record) -> Result<(), DbError> {
    fn some(text: &Option<String>) -> Param<'_> {
        (text, Type::TEXT)
    }
    let (id, who) = (create_id("mal"), &record.who);
    let (outcome, limit) = (record.outcome.name(), record.limit.map(Kind::name));
    let of: [Param<'_>; 13] = [
        (&id, Type::TEXT),
        (&outcome, Type::TEXT),
        (&record.method, Type::TEXT),
        some(&record.tool),
        some(&record.resource),
        some(&who.actor),
        some(&who.account),
        some(&who.grant),
        (&who.scopes, Type::TEXT),
        (&record.event, Type::TEXT),
        (&record.target, Type::TEXT),
        some(&record.reason),
        (&limit, Type::TEXT),
    ];
    pool.session().await?.execute(KEEP, &of).await.map(drop)
}

/// `recordMcpAuditRecord`
fn labels(record: &Record) -> [KeyValue; 7] {
    let resource = record.resource.as_ref().filter(|uri| !uri.is_empty());
    [
        KeyValue::new("outcome", record.outcome.name()),
        KeyValue::new("method", record.method),
        KeyValue::new("tool", label(record.tool.as_deref().unwrap_or("none"))),
        KeyValue::new("resource", resource.map_or("none", |_| "present")),
        KeyValue::new("audit_event", label(&record.event)),
        KeyValue::new("target_type", label(&record.target)),
        KeyValue::new("reason", reason(record.reason.as_deref().unwrap_or("none"))),
    ]
}

/// Every run of other characters as one `_`.
fn plain(text: &str, is_plain: impl Fn(char) -> bool) -> String {
    let mut told = String::new();
    let mut in_run = false;
    for one in text.chars() {
        let is_plain = is_plain(one);
        if is_plain {
            told.push(one);
        } else if !in_run {
            told.push('_');
        }
        in_run = !is_plain;
    }
    told
}

/// `boundedMetricLabel`
fn label(text: &str) -> String {
    let text = js::trim(text);
    if text.is_empty() {
        return "none".into();
    }
    let mut told = plain(text, |one| {
        one.is_ascii_alphanumeric() || matches!(one, '_' | '.' | '-')
    });
    told.truncate(80);
    told
}

/// `normalizeReason`
fn reason(text: &str) -> String {
    let text = text.to_lowercase();
    let told = plain(&text, |one| {
        one.is_ascii_lowercase() || one.is_ascii_digit()
    });
    let mut told = told.trim_matches('_').to_owned();
    told.truncate(80);
    if told.is_empty() {
        told = "unknown".into();
    }
    told
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_have_few_values() {
        let long = "x".repeat(100);
        for (text, expected) in [
            ("discovery.get-item_detail", "discovery.get-item_detail"),
            (" a  b/c\u{e9} ", "a_b_c_"),
            (" ", "none"),
            (long.as_str(), &long[..80]),
        ] {
            assert_eq!(label(text), expected);
        }
        for (text, expected) in [
            ("Item not found.", "item_not_found"),
            ("internal-error", "internal_error"),
            ("...", "unknown"),
            (long.as_str(), &long[..80]),
        ] {
            assert_eq!(reason(text), expected);
        }
    }
}
