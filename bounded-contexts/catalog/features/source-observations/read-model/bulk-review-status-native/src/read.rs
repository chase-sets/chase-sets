//! Closed Catalog bulk-job statements and parameter types. This module
//! does not open a connection, resolve a login, or confer database access.

use crate::{
    STATUS_SQL,
    list::{ACTIVE_SQL, COMPLETED_SQL, FAILED_SQL, OBS_SQL},
    outcome::OUTCOME_EVENTS_SQL,
};
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReadKind {
    Status,
    ActiveObservationList,
    ActiveCandidateList,
    FailedCandidateList,
    CompletedCandidateList,
    OutcomeEvents,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ReadParam {
    Text(String),
    NullableText(Option<String>),
    TextArray(&'static [&'static str]),
    NullableTimestampKey(Option<String>),
    Int4(i32),
    Int8(i64),
}

/// Synthetic wire probes use the incumbent driver's JSON representation.
/// A PostgreSQL adapter should bind the variants directly, not decode JSON.
impl From<&ReadParam> for Value {
    fn from(parameter: &ReadParam) -> Self {
        match parameter {
            ReadParam::Text(value) => json!(value),
            ReadParam::NullableText(value) | ReadParam::NullableTimestampKey(value) => json!(value),
            ReadParam::TextArray(values) => json!(values),
            ReadParam::Int4(value) => json!(value),
            ReadParam::Int8(value) => json!(value),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Read {
    kind: ReadKind,
    params: Vec<ReadParam>,
}

impl Read {
    pub fn status(id: &str) -> Self {
        Self::new(ReadKind::Status, vec![ReadParam::Text(id.to_owned())])
    }

    pub(super) fn outcome_events(id: &str) -> Self {
        Self::new(
            ReadKind::OutcomeEvents,
            vec![ReadParam::Text(id.to_owned()), ReadParam::Int4(0)],
        )
    }

    pub(super) fn new(kind: ReadKind, params: Vec<ReadParam>) -> Self {
        Self { kind, params }
    }

    pub fn kind(&self) -> ReadKind {
        self.kind
    }

    pub fn sql(&self) -> &'static str {
        match self.kind {
            ReadKind::Status => STATUS_SQL,
            ReadKind::ActiveObservationList => OBS_SQL,
            ReadKind::ActiveCandidateList => ACTIVE_SQL,
            ReadKind::FailedCandidateList => FAILED_SQL,
            ReadKind::CompletedCandidateList => COMPLETED_SQL,
            ReadKind::OutcomeEvents => OUTCOME_EVENTS_SQL,
        }
    }

    pub fn params(&self) -> &[ReadParam] {
        &self.params
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        Owner,
        list::{ListFilter, plan, plan_failed},
        outcome::admitted_events,
    };

    const OWNER: Owner<'static> = Owner {
        tenant: "tenant_fixture",
        account: "account_fixture",
        user: "user_fixture",
    };
    const KEY: &str = "2026-12-01T04:04:02.987654Z";
    // The incumbent cursor is base64url of [UTC microsecond key, opaque job ID].
    const CURSOR: &str = "WyIyMDI2LTEyLTAxVDA0OjA0OjAyLjk4NzY1NFoiLCJqb2JfNDkiXQ";

    #[test]
    fn failed_jobs_require_scope_and_keep_the_owner_before_the_newest_first_limit() {
        use ReadParam::{Int8, NullableText, Text, TextArray};
        assert!(plan_failed(None, OWNER).is_none());
        assert!(plan_failed(Some(" \u{feff}"), OWNER).is_none());
        let read = plan_failed(Some("\u{feff} scope_fixture "), OWNER).unwrap();
        assert_eq!(read.query().kind(), ReadKind::FailedCandidateList);
        assert_eq!(read.query().sql(), ACTIVE_SQL.replace("ASC", "DESC"));
        assert_eq!(
            read.query().params(),
            &[
                TextArray(&[
                    "merge-candidate-promote-application-v1",
                    "merge-candidate-promote",
                    "merge-candidate-defer",
                ]),
                TextArray(&["failed"]),
                NullableText(Some("scope_fixture".into())),
                Text(OWNER.tenant.into()),
                Text(OWNER.account.into()),
                Text(OWNER.user.into()),
                Int8(50)
            ]
        );
        assert_eq!(read.finish(&[]).unwrap(), json!({"items": [], "count": 0}));
    }

    #[test]
    fn each_list_binds_only_its_declared_values_and_types() {
        use ReadParam::{Int8, NullableText, NullableTimestampKey, Text, TextArray};
        let observations = plan(ListFilter::default(), OWNER).expect("default list");
        assert_eq!(observations.query().sql(), OBS_SQL);
        assert_eq!(
            observations.query().params(),
            &[TextArray(&["promote", "reject", "defer", "reapply"])]
        );

        let active = plan(
            ListFilter {
                scope_record_id: Some(" scope_fixture "),
                kind: Some("merge-candidate-defer"),
                ..ListFilter::default()
            },
            OWNER,
        )
        .expect("active list");
        assert_eq!(active.query().sql(), ACTIVE_SQL);
        assert_eq!(
            active.query().params(),
            &[
                TextArray(&["merge-candidate-defer"]),
                TextArray(&["queued", "running"]),
                NullableText(Some("scope_fixture".into())),
                Text(OWNER.tenant.into()),
                Text(OWNER.account.into()),
                Text(OWNER.user.into()),
                Int8(50),
            ]
        );

        for cursor in [None, Some(CURSOR)] {
            let completed = plan(
                ListFilter {
                    status: Some("completed"),
                    cursor,
                    ..ListFilter::default()
                },
                OWNER,
            )
            .expect("completed list");
            assert_eq!(completed.query().sql(), COMPLETED_SQL);
            assert_eq!(
                completed.query().params(),
                &[
                    TextArray(&[
                        "merge-candidate-promote-application-v1",
                        "merge-candidate-promote",
                        "merge-candidate-defer"
                    ]),
                    NullableText(None),
                    Text(OWNER.tenant.into()),
                    Text(OWNER.account.into()),
                    Text(OWNER.user.into()),
                    NullableTimestampKey(cursor.map(|_| KEY.into())),
                    NullableText(cursor.map(|_| "job_49".into())),
                    Int8(51),
                ]
            );
        }
    }

    #[test]
    fn event_read_is_bound_to_the_owned_observation_promotion_job() {
        let job_id = "job/%+";
        let status = Read::status(job_id);
        assert_eq!(status.sql(), STATUS_SQL);
        assert_eq!(status.params(), &[ReadParam::Text(job_id.into())]);

        let row = json!({
            "job_id": job_id,
            "job_kind": "promote",
            "payload": { "action": "promote", "scope": {} },
            "event_context": {
                "tenantId": OWNER.tenant,
                "audit": { "forAccountId": OWNER.account, "performedByUserId": OWNER.user },
            },
        });
        let query = admitted_events(OWNER, job_id, &row)
            .unwrap()
            .expect("owned job");
        assert_eq!(query.kind(), ReadKind::OutcomeEvents);
        assert_eq!(query.sql(), OUTCOME_EVENTS_SQL);
        assert_eq!(
            query.params(),
            &[ReadParam::Text(job_id.into()), ReadParam::Int4(0)]
        );
        assert_eq!(admitted_events(OWNER, "different_job", &row), Ok(None));
        assert_eq!(
            admitted_events(
                Owner {
                    user: "different_user",
                    ..OWNER
                },
                job_id,
                &row
            ),
            Ok(None),
        );
    }
}
