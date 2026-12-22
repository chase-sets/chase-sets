//! The leased Customer Feedback CSAT invitation projection replay pass, its
//! truncating reset-and-replay recovery and the operator's blocked-stream
//! retry. No bootstrap, wake, readiness or serving change. Each stored
//! invitation fact becomes the statements of the incumbent
//! `buildCsatInvitationProjectionHandlers`: the invitation insert or guarded
//! update and, for a privacy hold or redaction, the response privacy audit
//! row under the retention policy's structural audit cutoff. See the README
//! for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod policy;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "customer-feedback.customer-feedback-csat-invitation-projection";
pub const PROJECTION: &str = "customer-feedback-csat-invitation-projection";
pub const CHECKPOINT: &str = "customer-feedback-csat-invitation-projection:customer-feedback:v1";
pub const LEASE: &str =
    "projection-group:customer-feedback.customer-feedback-csat-invitation-projection";
pub const DISMISSED: &str = "customer-feedback.invitation.dismissed";
pub const ELIGIBLE: &str = "customer-feedback.invitation.eligible";
pub const EXPIRED: &str = "customer-feedback.invitation.expired";
pub const ISSUED: &str = "customer-feedback.invitation.issued";
pub const PRESENTED: &str = "customer-feedback.invitation.presented";
pub const REVOKED: &str = "customer-feedback.invitation.revoked";
pub const SUPPRESSED: &str = "customer-feedback.invitation.suppressed";
pub const HOLD_PLACED: &str = "customer-feedback.response.privacy-hold-placed";
pub const HOLD_RELEASED: &str = "customer-feedback.response.privacy-hold-released";
pub const REDACTED: &str = "customer-feedback.response.redacted";
pub const SUBMITTED: &str = "customer-feedback.survey.submitted";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 11] = [
    DISMISSED,
    ELIGIBLE,
    EXPIRED,
    ISSUED,
    PRESENTED,
    REVOKED,
    SUPPRESSED,
    HOLD_PLACED,
    HOLD_RELEASED,
    REDACTED,
    SUBMITTED,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["customer-feedback."];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &[
    "customer_feedback_csat_invitations",
    "customer_feedback_response_privacy_audit",
];
pub const TRUNCATE: &str =
    "TRUNCATE TABLE customer_feedback_csat_invitations, customer_feedback_response_privacy_audit";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "customer-feedback",
    target: "customer-feedback",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "csat invitation mutation rejected",
    interrupted: "csat invitation transaction interrupted",
};

pub const ELIGIBLE_SQL: &str = r#"INSERT INTO customer_feedback_csat_invitations (
           invitation_id, stream_id, state, survey_kind, survey_version, question_version,
           outcome_code, source_context, source_entity_type, source_entity_id,
           outcome_occurred_at, outcome_idempotency_key, correlation_id,
           subject_account_id, subject_kind, eligible_at, created_at, updated_at, last_stream_version
         ) VALUES (
           $1, $2, 'eligible', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $16, $17
         )
         ON CONFLICT (invitation_id) DO UPDATE
         SET state = 'eligible',
             stream_id = $2,
             updated_at = $16,
             last_stream_version = $17
         WHERE customer_feedback_csat_invitations.last_stream_version < $17"#;

/// The incumbent's `update`: the assignments, then the fact's time and
/// version, under the version guard.
macro_rules! update {
    ($assignments:expr) => {
        concat!(
            "UPDATE customer_feedback_csat_invitations\n     SET ",
            $assignments,
            ", updated_at = $2, last_stream_version = $3\n     WHERE invitation_id = $1\n       AND last_stream_version < $3"
        )
    };
}

pub const ISSUED_SQL: &str = update!(
    r#"state = 'issued', public_reference = $4, sampling_decision = $5, sampling_policy_schema_version = $6,
         issued_at = $7, expires_at = $8"#
);
pub const PRESENTED_SQL: &str =
    update!(r#"state = 'presented', presented_at = COALESCE(presented_at, $4)"#);
pub const DISMISSED_SQL: &str =
    update!(r#"state = 'dismissed', dismissed_at = COALESCE(dismissed_at, $4)"#);
pub const SUBMITTED_SQL: &str = update!(
    r#"state = 'submitted', rating = $4, comment = $5, follow_up_consent = $6,
         follow_up_consent_version = $7, follow_up_consent_statement = $8, follow_up_consent_at = $9,
         follow_up_consent_subject_account_id = $10, follow_up_consent_purpose = $11,
         follow_up_consent_applicability = $12, submission_idempotency_key = $13, submitted_at = $14"#
);
pub const EXPIRED_SQL: &str = update!(r#"state = 'expired', expired_at = $4"#);
pub const SUPPRESSED_SQL: &str = update!(
    r#"state = 'suppressed', sampling_decision = $4, sampling_policy_schema_version = $5,
         suppression_diagnostic = $6, suppressed_at = $7"#
);
pub const REVOKED_SQL: &str =
    update!(r#"state = 'revoked', revoked_at = $4, revocation_reason = $5"#);
pub const HOLD_PLACED_SQL: &str = update!(r#"privacy_hold = $4::jsonb"#);
pub const HOLD_RELEASED_SQL: &str = update!(
    r#"privacy_hold = COALESCE(privacy_hold, '{}'::jsonb) || jsonb_build_object('releasedAt', $4::text)"#
);
pub const REDACTED_SQL: &str = update!(
    r#"comment = CASE WHEN $4 THEN NULL ELSE comment END,
         response_content_redacted_at = CASE WHEN $4 THEN $5 ELSE response_content_redacted_at END,
         public_reference = CASE WHEN $6 THEN NULL ELSE public_reference END,
         source_entity_id = CASE WHEN $6 THEN '[redacted]' ELSE source_entity_id END,
         outcome_idempotency_key = CASE WHEN $6 THEN 'redacted:' || invitation_id ELSE outcome_idempotency_key END,
         correlation_id = CASE WHEN $6 THEN NULL ELSE correlation_id END,
         subject_account_id = CASE WHEN $6 THEN 'redacted:' || invitation_id ELSE subject_account_id END,
         follow_up_consent = CASE WHEN $6 THEN FALSE ELSE follow_up_consent END,
         follow_up_consent_at = CASE WHEN $6 THEN NULL ELSE follow_up_consent_at END,
         follow_up_consent_subject_account_id = CASE WHEN $6 THEN NULL ELSE follow_up_consent_subject_account_id END,
         submission_idempotency_key = CASE WHEN $6 THEN NULL ELSE submission_idempotency_key END,
         direct_identifiers_redacted_at = CASE WHEN $6 THEN $5 ELSE direct_identifiers_redacted_at END"#
);

/// `recordPrivacyAudit`'s insert. Its last bind, the structural audit
/// cutoff, comes from the retention policy and the clock when it runs.
pub const AUDIT_SQL: &str = r#"INSERT INTO customer_feedback_response_privacy_audit
       (audit_id, invitation_id, action, actor_id, capability, scope, reason, outcome, occurred_at)
     SELECT $1, $2, $3, $4, $5, $6, $7, 'succeeded', $8
     WHERE $8::timestamptz >= $9::timestamptz
     ON CONFLICT (audit_id) DO NOTHING"#;

/// Every statement this port runs, with its placeholder count.
pub const STATEMENTS: [(&str, usize); 12] = [
    (ELIGIBLE_SQL, 17),
    (ISSUED_SQL, 8),
    (PRESENTED_SQL, 4),
    (DISMISSED_SQL, 4),
    (SUBMITTED_SQL, 14),
    (EXPIRED_SQL, 4),
    (SUPPRESSED_SQL, 7),
    (REVOKED_SQL, 5),
    (HOLD_PLACED_SQL, 4),
    (HOLD_RELEASED_SQL, 4),
    (REDACTED_SQL, 6),
    (AUDIT_SQL, 9),
];

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A handled fact's writes: the invitation statement, then for a privacy
/// hold or redaction the audit insert, whose binds stop short of the cutoff.
#[derive(Clone, Debug, PartialEq)]
pub struct Planned {
    pub invitation: Statement,
    pub audit: Option<Statement>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent handler throws (a `TypeError` reading a member of a
    /// missing or null nested object), so the stream is quarantined on both
    /// sides.
    Poison,
    /// A bind that is an array, which node-postgres sends as a PostgreSQL
    /// array literal. This port does not build those; the group stalls.
    ArrayBind(&'static str),
    /// A bind that is an object, which node-postgres sends as its
    /// `JSON.stringify` text in JavaScript's member order. The group stalls.
    ObjectBind(&'static str),
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Stop`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
    })
}

/// A plain property read: an object's own member, `undefined` on any other
/// value that is not nullish (none of the names read here is inherited by a
/// primitive or an array), and the `TypeError` JavaScript throws on
/// `undefined` or `null`.
fn read<'a>(value: Option<&'a Value>, key: &str) -> Result<Option<&'a Value>, Stop> {
    match value {
        None | Some(Value::Null) => Err(Stop::Poison),
        Some(Value::Object(map)) => Ok(map.get(key)),
        Some(_) => Ok(None),
    }
}

/// `JSON.stringify(value)` bound: `undefined` stringifies to `undefined`,
/// which binds NULL; anything else, `null` included, is its JSON text.
fn json(value: Option<&Value>) -> Option<String> {
    value.map(js::stringify)
}

/// A value interpolated into a template literal: `String(value)`. Arrays and
/// objects, whose conversion this port does not reproduce, stall the group.
fn template(value: Option<&Value>, name: &'static str) -> Result<String, Stop> {
    Ok(match value {
        None => "undefined".to_owned(),
        Some(Value::Null) => "null".to_owned(),
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
        some => bind(some, name)?.unwrap_or_default(),
    })
}

/// `value !== text`: only the same string is equal.
fn differs(value: Option<&Value>, text: &str) -> bool {
    value.and_then(Value::as_str) != Some(text)
}

/// The incumbent's statements for a handled fact, `None` for another type.
/// The version guards are in the SQL.
pub fn plan(row: &Fact) -> Result<Option<Planned>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let get = |key: &str| data.get(key);
    let version = || Some(row.version.to_string());
    let recorded = || Some(row.recorded_at.clone());
    // `update`'s leading binds: the invitation, the fact's time and its version.
    let update = |sql: &'static str, tail: Vec<Option<String>>| -> Result<Statement, Stop> {
        let mut values = vec![
            bind(get("invitationId"), "invitationId")?,
            recorded(),
            version(),
        ];
        values.extend(tail);
        Ok(Statement { sql, values })
    };
    // `recordPrivacyAudit(db, invitationId, action, actorId, capability, scope,
    // reason, occurredAt)` up to its cutoff.
    let audit = |action: &str,
                 capability: &str,
                 scope: Option<String>,
                 occurred: &'static str|
     -> Result<Statement, Stop> {
        let id = format!(
            "{}:{action}:{}",
            template(get("invitationId"), "invitationId")?,
            template(get(occurred), occurred)?
        );
        Ok(Statement {
            sql: AUDIT_SQL,
            values: vec![
                Some(id),
                bind(get("invitationId"), "invitationId")?,
                Some(action.to_owned()),
                bind(get("actorId"), "actorId")?,
                Some(capability.to_owned()),
                scope,
                bind(get("reason"), "reason")?,
                bind(get(occurred), occurred)?,
            ],
        })
    };
    let field = |key: &'static str| bind(get(key), key);
    let planned = match row.kind.as_str() {
        ELIGIBLE => {
            // Every nested read happens before node-postgres sees a bind, so
            // a throw quarantines the stream ahead of any refused bind.
            let survey = get("surveyVersion");
            let provenance = get("provenance");
            let reads = [
                read(survey, "surveyKind")?,
                read(survey, "surveyVersion")?,
                read(survey, "questionVersion")?,
                read(provenance, "outcomeCode")?,
                read(provenance, "sourceContext")?,
                read(read(provenance, "subject")?, "entityType")?,
                read(read(provenance, "subject")?, "entityId")?,
                read(provenance, "outcomeOccurredAt")?,
                read(provenance, "outcomeIdempotencyKey")?,
                read(provenance, "correlationId")?,
                get("subjectAccountId"),
                get("subjectKind"),
                get("eligibleAt"),
            ];
            const NAMES: [&str; 13] = [
                "surveyKind",
                "surveyVersion",
                "questionVersion",
                "outcomeCode",
                "sourceContext",
                "subject.entityType",
                "subject.entityId",
                "outcomeOccurredAt",
                "outcomeIdempotencyKey",
                "correlationId",
                "subjectAccountId",
                "subjectKind",
                "eligibleAt",
            ];
            let mut values = vec![field("invitationId")?, Some(row.stream.clone())];
            for (value, name) in reads.into_iter().zip(NAMES) {
                values.push(bind(value, name)?);
            }
            values.push(recorded());
            values.push(version());
            Planned {
                invitation: Statement {
                    sql: ELIGIBLE_SQL,
                    values,
                },
                audit: None,
            }
        }
        ISSUED => Planned {
            invitation: update(
                ISSUED_SQL,
                vec![
                    field("publicReference")?,
                    json(get("samplingDecision")),
                    field("samplingPolicySchemaVersion")?,
                    field("issuedAt")?,
                    field("expiresAt")?,
                ],
            )?,
            audit: None,
        },
        PRESENTED => Planned {
            invitation: update(PRESENTED_SQL, vec![field("presentedAt")?])?,
            audit: None,
        },
        DISMISSED => Planned {
            invitation: update(DISMISSED_SQL, vec![field("dismissedAt")?])?,
            audit: None,
        },
        SUBMITTED => Planned {
            invitation: update(
                SUBMITTED_SQL,
                vec![
                    field("rating")?,
                    field("comment")?,
                    field("followUpConsent")?,
                    field("followUpConsentVersion")?,
                    field("followUpConsentStatement")?,
                    field("followUpConsentAt")?,
                    field("followUpConsentSubjectAccountId")?,
                    field("followUpConsentPurpose")?,
                    field("followUpConsentApplicability")?,
                    field("submissionIdempotencyKey")?,
                    field("submittedAt")?,
                ],
            )?,
            audit: None,
        },
        EXPIRED => Planned {
            invitation: update(EXPIRED_SQL, vec![field("expiredAt")?])?,
            audit: None,
        },
        SUPPRESSED => {
            // `JSON.stringify` of the decision runs before its member read.
            let decision = get("samplingDecision");
            let text = json(decision);
            let schema = read(decision, "policySchemaVersion")?;
            Planned {
                invitation: update(
                    SUPPRESSED_SQL,
                    vec![
                        text,
                        bind(schema, "policySchemaVersion")?,
                        json(get("diagnostic")),
                        field("suppressedAt")?,
                    ],
                )?,
                audit: None,
            }
        }
        REVOKED => Planned {
            invitation: update(REVOKED_SQL, vec![field("revokedAt")?, field("reason")?])?,
            audit: None,
        },
        HOLD_PLACED => {
            // The hold's members in their order; `JSON.stringify` leaves out
            // the undefined ones. The column is jsonb, so order is not kept.
            let mut hold = Map::new();
            for key in ["holdId", "reason", "actorId", "placedAt"] {
                if let Some(value) = get(key) {
                    hold.insert(key.to_owned(), value.clone());
                }
            }
            hold.insert("releasedAt".to_owned(), Value::Null);
            Planned {
                invitation: update(
                    HOLD_PLACED_SQL,
                    vec![Some(js::stringify(&Value::Object(hold)))],
                )?,
                audit: Some(audit(
                    "hold-placed",
                    "manage-feedback-holds",
                    None,
                    "placedAt",
                )?),
            }
        }
        HOLD_RELEASED => Planned {
            invitation: update(HOLD_RELEASED_SQL, vec![field("releasedAt")?])?,
            audit: Some(audit(
                "hold-released",
                "manage-feedback-holds",
                None,
                "releasedAt",
            )?),
        },
        REDACTED => {
            let scope = get("scope");
            let content = differs(scope, "direct-identifiers");
            let identifiers = differs(scope, "response-content");
            Planned {
                invitation: update(
                    REDACTED_SQL,
                    vec![
                        Some(content.to_string()),
                        field("redactedAt")?,
                        Some(identifiers.to_string()),
                    ],
                )?,
                audit: Some(audit(
                    "redacted",
                    "redact-feedback",
                    bind(scope, "scope")?,
                    "redactedAt",
                )?),
            }
        }
        _ => return Ok(None),
    };
    Ok(Some(planned))
}
