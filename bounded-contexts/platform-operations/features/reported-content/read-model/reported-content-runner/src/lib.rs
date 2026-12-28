//! The leased reported content queue projection: reports from Marketplace and
//! Identity, listing removals, and operators' actions and acknowledgements
//! build one queue page per target, and each write derives the response state
//! (severity, deadlines, open or closed) of the target and of its owner's
//! other targets. Its three subscriptions run under the group's one lease,
//! with the group's replay-only reset-and-replay recovery and the operator's
//! blocked-stream retry of any member. No bootstrap, wake or readiness. See
//! the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js, time};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod facts;
pub mod policy;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod response;
#[cfg(test)]
mod tests;

use facts::Report;

pub const SUBSCRIPTION: &str = "platform-operations.reported-content-queue-projection";
pub const PROJECTION: &str = "reported-content-queue-projection";
pub const LEASE: &str = "projection-group:platform-operations.reported-content-queue-projection";
pub const PROFILES_KEY: &str = "reported-content-queue-projection:identity:v1";
pub const MARKETPLACE_KEY: &str = "reported-content-queue-projection:marketplace:v1";
pub const OPERATORS_KEY: &str = "reported-content-queue-projection:platform-operations:v1";
pub const PROFILE_REPORTED: &str = "identity.account-profile.report-submitted";
pub const REPORT_SUBMITTED: &str = "marketplace.report.submitted";
pub const AUTO_UNLISTED: &str = "marketplace.listing.auto-unlisted";
pub const OPERATOR_UNLISTED: &str = "marketplace.listing.operator-unlisted";
pub const ACTION_RECORDED: &str = "platform-operations.reported-content.action-recorded";
pub const ACKNOWLEDGED: &str = "platform-operations.reported-content.acknowledged";
/// The worker graph's order, which each member's event page binds.
pub const PROFILES_EVENT_TYPES: [&str; 1] = [PROFILE_REPORTED];
pub const MARKETPLACE_EVENT_TYPES: [&str; 3] = [REPORT_SUBMITTED, AUTO_UNLISTED, OPERATOR_UNLISTED];
pub const OPERATORS_EVENT_TYPES: [&str; 2] = [ACTION_RECORDED, ACKNOWLEDGED];
/// The subscriptions' manifest orders. They are one order: a stream blocked in
/// a lower order would keep every later member from running, and no member
/// needs another's facts first.
pub const PROFILES_ORDER: u32 = 59;
pub const MARKETPLACE_ORDER: u32 = PROFILES_ORDER;
pub const OPERATORS_ORDER: u32 = PROFILES_ORDER;
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: [&str; 1] = ["platform_operations_reported_content_queue_pages"];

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
        rejected: "reported content mutation rejected",
        interrupted: "reported content transaction interrupted",
    }
}

pub const PROFILES: Replay = replay("identity", PROFILES_KEY, &PROFILES_EVENT_TYPES);
pub const MARKETPLACE: Replay = replay("marketplace", MARKETPLACE_KEY, &MARKETPLACE_EVENT_TYPES);
pub const OPERATORS: Replay = replay("platform-operations", OPERATORS_KEY, &OPERATORS_EVENT_TYPES);

/// The incumbent's statements, verbatim: `projection.ts`'s in its order, then
/// `response-state.ts`'s read and compare-and-swap update.
pub const REPORT_SQL: &str = r#"INSERT INTO platform_operations_reported_content_queue_pages (
       target_type,
       target_id,
       target_owner_account_id,
       status,
       report_count,
       reasons,
       reports,
       first_reported_at,
       last_reported_at,
       updated_at
     ) VALUES ($1, $2, $3, 'needs-review', 1, $4::jsonb, $5::jsonb, $6, $6, $7)
     ON CONFLICT (target_type, target_id) DO UPDATE SET
       response_version = platform_operations_reported_content_queue_pages.response_version + 1,
       target_owner_account_id = COALESCE(EXCLUDED.target_owner_account_id, platform_operations_reported_content_queue_pages.target_owner_account_id),
       report_count = CASE
         WHEN EXISTS (
           SELECT 1
           FROM jsonb_array_elements(platform_operations_reported_content_queue_pages.reports) AS existing_report
           WHERE existing_report->>'reportId' = EXCLUDED.reports->0->>'reportId'
         ) THEN platform_operations_reported_content_queue_pages.report_count
         ELSE platform_operations_reported_content_queue_pages.report_count + 1
       END,
       reasons = CASE
         WHEN EXISTS (
           SELECT 1
           FROM jsonb_array_elements(platform_operations_reported_content_queue_pages.reports) AS existing_report
           WHERE existing_report->>'reportId' = EXCLUDED.reports->0->>'reportId'
         ) THEN platform_operations_reported_content_queue_pages.reasons
         ELSE (
           SELECT jsonb_agg(jsonb_build_object('reason', merged.reason, 'count', merged.count) ORDER BY merged.count DESC, merged.reason)
           FROM (
             SELECT reason, SUM(count)::integer AS count
             FROM (
               SELECT entry->>'reason' AS reason, (entry->>'count')::integer AS count
               FROM jsonb_array_elements(platform_operations_reported_content_queue_pages.reasons) AS existing_reason(entry)
               UNION ALL
               SELECT entry->>'reason' AS reason, (entry->>'count')::integer AS count
               FROM jsonb_array_elements(EXCLUDED.reasons) AS incoming_reason(entry)
             ) AS reason_counts
             GROUP BY reason
           ) AS merged
         )
       END,
       reports = CASE
         WHEN EXISTS (
           SELECT 1
           FROM jsonb_array_elements(platform_operations_reported_content_queue_pages.reports) AS existing_report
           WHERE existing_report->>'reportId' = EXCLUDED.reports->0->>'reportId'
         ) THEN platform_operations_reported_content_queue_pages.reports
         ELSE (
           SELECT jsonb_agg(entry ORDER BY entry->>'submittedAt')
           FROM jsonb_array_elements(platform_operations_reported_content_queue_pages.reports || EXCLUDED.reports) AS report_entries(entry)
         )
       END,
       first_reported_at = CASE
         WHEN platform_operations_reported_content_queue_pages.report_count = 0 THEN EXCLUDED.first_reported_at
         ELSE LEAST(platform_operations_reported_content_queue_pages.first_reported_at, EXCLUDED.first_reported_at)
       END,
       last_reported_at = CASE
         WHEN platform_operations_reported_content_queue_pages.report_count = 0 THEN EXCLUDED.last_reported_at
         ELSE GREATEST(platform_operations_reported_content_queue_pages.last_reported_at, EXCLUDED.last_reported_at)
       END,
       updated_at = GREATEST(platform_operations_reported_content_queue_pages.updated_at, EXCLUDED.updated_at)
       WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(platform_operations_reported_content_queue_pages.reports) r
         WHERE r->>'reportId' = EXCLUDED.reports->0->>'reportId') RETURNING 1"#;
pub const OPERATOR_UNLISTED_SQL: &str = r#"UPDATE platform_operations_reported_content_queue_pages
         SET status = CASE WHEN last_action_at IS NULL OR last_action_at <= $2::timestamptz THEN 'manually-unlisted' ELSE status END,
             response_open = CASE WHEN last_action_at IS NULL OR last_action_at <= $2::timestamptz THEN false ELSE response_open END,
             response_removed_at = GREATEST(response_removed_at, $2::timestamptz),
             acknowledge_due_at = CASE WHEN last_action_at IS NULL OR last_action_at <= $2::timestamptz THEN NULL ELSE acknowledge_due_at END,
             disposition_due_at = CASE WHEN last_action_at IS NULL OR last_action_at <= $2::timestamptz THEN NULL ELSE disposition_due_at END,
             response_version = response_version + 1,
             updated_at = GREATEST(updated_at, $2::timestamptz)
         WHERE target_type = 'listing'
           AND target_id = $1"#;
pub const AUTO_UNLISTED_SQL: &str = r#"UPDATE platform_operations_reported_content_queue_pages
         SET status = CASE
               WHEN last_action_at IS NULL OR last_action_at <= $2::timestamptz THEN 'auto-unlisted'
               ELSE status
             END,
             auto_unlisted_at = $2,
             auto_unlist_report_id = $3,
             auto_unlist_threshold = $4,
             response_version = response_version + 1,
             updated_at = GREATEST(updated_at, $5::timestamptz)
         WHERE target_type = 'listing'
           AND target_id = $1"#;
pub const ACKNOWLEDGED_SQL: &str = r#"INSERT INTO platform_operations_reported_content_queue_pages
        (target_type, target_id, status, report_count, first_reported_at, last_reported_at, updated_at, response_acknowledgements)
        VALUES ($1, $2, 'needs-review', 0, $3, $3, $3, $4::jsonb)
        ON CONFLICT (target_type, target_id) DO UPDATE SET
          response_acknowledgements = platform_operations_reported_content_queue_pages.response_acknowledgements || EXCLUDED.response_acknowledgements,
          updated_at = GREATEST(platform_operations_reported_content_queue_pages.updated_at, EXCLUDED.updated_at),
          response_version = platform_operations_reported_content_queue_pages.response_version + 1
        WHERE NOT platform_operations_reported_content_queue_pages.response_acknowledgements @> EXCLUDED.response_acknowledgements"#;
pub const ACTION_SQL: &str = r#"INSERT INTO platform_operations_reported_content_queue_pages (
           target_type,
           target_id,
           status,
           report_count,
           first_reported_at,
           last_reported_at,
           last_action,
           last_action_at,
           last_action_note,
           last_action_by_user_id,
           updated_at
         ) VALUES ($1, $2, $3, 0, $5, $5, $4, $5, $6, $7, $5)
         ON CONFLICT (target_type, target_id) DO UPDATE SET
           response_version = platform_operations_reported_content_queue_pages.response_version + 1,
           status = CASE
             WHEN platform_operations_reported_content_queue_pages.auto_unlisted_at IS NULL
               OR platform_operations_reported_content_queue_pages.auto_unlisted_at <= EXCLUDED.last_action_at
             THEN EXCLUDED.status
             ELSE platform_operations_reported_content_queue_pages.status
           END,
           last_action = EXCLUDED.last_action,
           last_action_at = EXCLUDED.last_action_at,
           last_action_note = EXCLUDED.last_action_note,
           last_action_by_user_id = EXCLUDED.last_action_by_user_id,
           updated_at = GREATEST(platform_operations_reported_content_queue_pages.updated_at, EXCLUDED.updated_at)
         WHERE platform_operations_reported_content_queue_pages.last_action_at IS NULL
           OR platform_operations_reported_content_queue_pages.last_action_at <= EXCLUDED.last_action_at"#;
pub const ACTION_HISTORY_SQL: &str = r#"UPDATE platform_operations_reported_content_queue_pages SET
        response_actions = (SELECT jsonb_agg(a ORDER BY a->>'recordedAt', a->>'actionId')
          FROM jsonb_array_elements(response_actions || $3::jsonb) a), response_version = response_version + 1
        WHERE target_type = $1 AND target_id = $2 AND NOT response_actions @> $3::jsonb"#;
pub const TARGETS_SQL: &str = r#"
      SELECT q.*, q.last_action_at::text AS last_action_at, q.response_removed_at::text AS response_removed_at,
        (SELECT COUNT(*)::integer FROM platform_operations_reported_content_queue_pages p,
          jsonb_array_elements(p.response_actions) a
          WHERE p.target_owner_account_id = q.target_owner_account_id
            AND a->>'action' <> 'dismiss'
            AND (a->>'recordedAt')::timestamptz < q.last_reported_at
            AND (a->>'recordedAt')::timestamptz >= q.last_reported_at - make_interval(days => $3::integer)) AS prior_dispositions
      FROM platform_operations_reported_content_queue_pages q
      WHERE q.report_count > 0 AND ((q.target_type = $1 AND q.target_id = $2)
        OR q.target_owner_account_id = (SELECT target_owner_account_id
          FROM platform_operations_reported_content_queue_pages WHERE target_type = $1 AND target_id = $2))"#;
pub const RESPONSE_SQL: &str = r#"UPDATE platform_operations_reported_content_queue_pages SET
        severity = $4, policy_revision = $5, policy_code = $6, response_started_at = $7,
        acknowledged_at = $8, acknowledge_due_at = $9, disposition_due_at = $10,
        accountable_role = $11, response_open = $12, status = $13,
        response_version = response_version + CASE WHEN
          (severity, policy_revision, policy_code, response_started_at, acknowledged_at,
           acknowledge_due_at, disposition_due_at, accountable_role, response_open, status)
          IS DISTINCT FROM ($4::text, $5::text, $6::text, $7::timestamptz, $8::timestamptz,
            $9::timestamptz, $10::timestamptz, $11::text, $12::boolean, $13::text)
          THEN 1 ELSE 0 END
        WHERE target_type = $1 AND target_id = $2 AND response_version = $3 RETURNING 1"#;

/// `OPERATIONS_ATTENTION_REALTIME_TOPIC`, the one topic of the queue.
pub const ATTENTION_TOPIC: &str = "platform-operations:admin:operations-attention";
/// The queue source the subscription handlers are wrapped with.
pub const ATTENTION_SOURCE: &str = "reported-content-response";
/// The name each member's patch carries: the outbox keys a patch by name and
/// position, and each source counts positions on its own.
pub const PROFILES_PATCH: &str = "identity.reported-content-queue-projection";
pub const MARKETPLACE_PATCH: &str = "marketplace.reported-content-queue-projection";
pub const OPERATORS_PATCH: &str = "platform-operations.reported-content-queue-projection";

/// `platformOperationsRealtimeTopicPolicyManifest`'s one policy.
pub fn attention_topic(topic: &str) -> bool {
    topic == ATTENTION_TOPIC
}

/// `createOperationsAttentionInvalidationPatch`: it names only the source,
/// never the report, so it is the same for every fact of a member.
pub fn invalidation(projection: &str) -> Value {
    json!({
        "kind": "projection.patch",
        "context": "platform-operations",
        "projection": projection,
        "topics": [ATTENTION_TOPIC],
        "changes": [{
            "op": "summary",
            "entity": "platformOperations.operationsAttention",
            "id": ATTENTION_SOURCE,
            "value": { "source": ATTENTION_SOURCE },
        }],
    })
}

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// One awaited step of a handler, in its order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Step {
    Run(Statement),
    /// `refreshReportedContentResponses` of a target and its owner's others.
    Refresh {
        target_type: String,
        target_id: String,
    },
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its member stalls on it.
    Data,
    /// The incumbent handler throws (a closed payload reader refuses the
    /// record), so the stream is quarantined on both sides.
    Poison,
    /// A time in a form this port does not evaluate. The member stalls.
    Time,
    /// An array or object bound as itself. The member stalls.
    Coercion(&'static str),
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion(name)),
    })
}

/// `event.streamId.replace("marketplace.listing-", "")`: the first match only.
fn listing_id(fact: &Fact) -> String {
    fact.stream.replacen("marketplace.listing-", "", 1)
}

/// `projectReport`: the guarded upsert, then the refresh, which runs for a
/// redelivered report too.
fn report(fact: &Fact, report: Report) -> Vec<Step> {
    let entry = json!([{
        "reportId": report.report_id,
        "reporterKind": report.reporter_kind,
        "reporterKey": report.reporter_key,
        "reporterAccountId": report.reporter_account_id,
        "reason": report.reason,
        "details": report.details,
        "submittedAt": report.submitted_at,
    }]);
    vec![
        Step::Run(Statement {
            sql: REPORT_SQL,
            values: vec![
                Some(report.target_type.clone()),
                Some(report.target_id.clone()),
                report.owner,
                Some(js::stringify(
                    &json!([{ "reason": report.reason, "count": 1 }]),
                )),
                Some(js::stringify(&entry)),
                Some(report.submitted_at),
                Some(fact.recorded_at.clone()),
            ],
        }),
        Step::Refresh {
            target_type: report.target_type,
            target_id: report.target_id,
        },
    ]
}

fn operator_unlisted(fact: &Fact, data: &Map<String, Value>) -> Result<Vec<Step>, Stop> {
    let at = facts::operator_unlisted(data)?.occurred_at;
    Ok(vec![Step::Run(Statement {
        sql: OPERATOR_UNLISTED_SQL,
        values: vec![Some(listing_id(fact)), Some(at)],
    })])
}

fn auto_unlisted(fact: &Fact, data: &Map<String, Value>) -> Result<Vec<Step>, Stop> {
    let unlisted = facts::auto_unlisted(data)?;
    Ok(vec![Step::Run(Statement {
        sql: AUTO_UNLISTED_SQL,
        values: vec![
            Some(listing_id(fact)),
            unlisted.at,
            unlisted.report_id,
            unlisted.threshold,
            Some(fact.recorded_at.clone()),
        ],
    })])
}

fn acknowledged(data: &Map<String, Value>) -> Result<Vec<Step>, Stop> {
    let ack = facts::acknowledged(data)?;
    let entry = json!([{
        "startedAt": ack.started_at,
        "acknowledgedAt": ack.acknowledged_at,
        "operatorUserId": ack.operator,
    }]);
    Ok(vec![
        Step::Run(Statement {
            sql: ACKNOWLEDGED_SQL,
            values: vec![
                Some(ack.target_type.clone()),
                Some(ack.target_id.clone()),
                Some(ack.acknowledged_at),
                Some(js::stringify(&entry)),
            ],
        }),
        Step::Refresh {
            target_type: ack.target_type,
            target_id: ack.target_id,
        },
    ])
}

fn action_recorded(data: &Map<String, Value>) -> Result<Vec<Step>, Stop> {
    let acted = facts::action_recorded(data)?;
    let entry = json!([{
        "actionId": acted.action_id,
        "action": acted.action,
        "recordedAt": acted.recorded_at,
    }]);
    let (target_type, target_id) = (acted.target_type, acted.target_id);
    Ok(vec![
        Step::Run(Statement {
            sql: ACTION_SQL,
            values: vec![
                Some(target_type.clone()),
                Some(target_id.clone()),
                Some(acted.status.to_owned()),
                Some(acted.action),
                Some(acted.recorded_at),
                acted.note,
                acted.operator,
            ],
        }),
        Step::Run(Statement {
            sql: ACTION_HISTORY_SQL,
            values: vec![
                Some(target_type.clone()),
                Some(target_id.clone()),
                Some(js::stringify(&entry)),
            ],
        }),
        Step::Refresh {
            target_type,
            target_id,
        },
    ])
}

type Handler = fn(&Fact, &Map<String, Value>) -> Result<Vec<Step>, Stop>;

/// The incumbent handler's steps for a stored fact, `None` for another type.
pub fn plan(fact: &Fact) -> Result<Option<Vec<Step>>, Stop> {
    let handler: Handler = match fact.kind.as_str() {
        PROFILE_REPORTED => |fact, data| Ok(report(fact, facts::profile_report(data)?)),
        REPORT_SUBMITTED => |fact, data| Ok(report(fact, facts::marketplace_report(data)?)),
        AUTO_UNLISTED => auto_unlisted,
        OPERATOR_UNLISTED => operator_unlisted,
        ACTION_RECORDED => |_, data| action_recorded(data),
        ACKNOWLEDGED => |_, data| acknowledged(data),
        _ => return Ok(None),
    };
    handler(fact, fact.payload.as_object().ok_or(Stop::Data)?).map(Some)
}
