//! Catalog's enqueue for an admitted bulk deferral. The caller still owns
//! the HTTP permission and request parsing, actor context, and resolved ports.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;

const KIND: &str = "defer";
const DEFAULT_REASON: &str = "Deferred during Source Observation review.";

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Scope {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub search: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub product_line_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub series_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expansion_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub set_id: Option<String>,
}

impl Scope {
    fn canonical(self) -> Self {
        Self {
            search: self.search.and_then(nonblank),
            status: self.status.and_then(nonblank),
            provider: self.provider.and_then(nonblank),
            language: self.language.and_then(nonblank),
            product_line_id: self.product_line_id.and_then(nonblank),
            series_id: self.series_id.and_then(nonblank),
            set_id: self
                .expansion_id
                .and_then(nonblank)
                .or_else(|| self.set_id.and_then(nonblank)),
            expansion_id: None,
        }
    }

    fn narrowed(&self) -> bool {
        [
            &self.search,
            &self.status,
            &self.provider,
            &self.language,
            &self.product_line_id,
            &self.series_id,
            &self.set_id,
        ]
        .into_iter()
        .any(Option::is_some)
    }
}

// Match ECMAScript trim: for example a BOM is whitespace but NEL is not.
fn nonblank(value: String) -> Option<String> {
    let trimmed = value.trim_matches(|c: char| {
        matches!(
            c, '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' |
            '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' |
            '\u{205f}' | '\u{3000}' | '\u{feff}'
        )
    });
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DeferRequest {
    pub observation_ids: Vec<String>,
    /// The scope already interpreted by the route. HTTP aliases and coercions
    /// must be resolved by the caller, not inferred by the writer.
    pub scope: Option<Scope>,
    pub reason: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum EnqueueError<E> {
    SelectionRequired,
    Store(E),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Job<'a> {
    pub job_id: &'a str,
    pub job_kind: &'static str,
    pub payload: Value,
    pub progress: Value,
    pub event_context: &'a Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkUnit<'a> {
    pub unit_id: &'a str,
    pub unit_kind: &'static str,
    pub payload: Value,
}

/// These capabilities belong to the one existing Catalog writer. Opening a
/// job does not give this module a provider client or a database session.
pub trait DeferWriter {
    type Error;
    type Response;

    fn allocate_job_id(&mut self) -> String;
    fn eligible_observations(
        &mut self,
        scope: &Scope,
    ) -> impl Future<Output = Result<Vec<String>, Self::Error>>;
    fn retain_provider_binding(
        &mut self,
        job_id: &str,
    ) -> impl Future<Output = Result<(), Self::Error>>;
    fn enqueue_parent(
        &mut self,
        job: Job<'_>,
    ) -> impl Future<Output = Result<Self::Response, Self::Error>>;
    fn enqueue_units(
        &mut self,
        job_id: &str,
        units: &[WorkUnit<'_>],
    ) -> impl Future<Output = Result<(), Self::Error>>;
}

/// Respond only after the work-unit write returns success. Preserve the
/// current write order and propagate an uncertain failure without replay.
/// The event context is resolved by the mounting host, never by the body.
pub async fn enqueue<W: DeferWriter>(
    writer: &mut W,
    request: DeferRequest,
    event_context: &Value,
) -> Result<W::Response, EnqueueError<W::Error>> {
    let mut seen = HashSet::new();
    let ids: Vec<_> = request
        .observation_ids
        .into_iter()
        .filter_map(nonblank)
        .filter(|id| seen.insert(id.clone()))
        .collect();
    let explicit = !ids.is_empty();
    let scope = if explicit {
        Scope::default()
    } else {
        request.scope.unwrap_or_default().canonical()
    };
    if !explicit && !scope.narrowed() {
        return Err(EnqueueError::SelectionRequired);
    }
    let job_id = writer.allocate_job_id();
    let reason = request
        .reason
        .and_then(nonblank)
        .unwrap_or_else(|| DEFAULT_REASON.to_owned());
    let selected;
    let units = if explicit {
        &ids
    } else {
        selected = writer
            .eligible_observations(&scope)
            .await
            .map_err(EnqueueError::Store)?;
        &selected
    };
    let progress = json!({
        "phase": "queued", "completed": 0, "total": units.len(), "currentName": null, "status": null,
    });
    writer
        .retain_provider_binding(&job_id)
        .await
        .map_err(EnqueueError::Store)?;
    let result = writer
        .enqueue_parent(Job {
            job_id: &job_id,
            job_kind: KIND,
            payload: json!({
                "action": KIND, "selectionMode": if explicit { "ids" } else { "filter" },
                "observationIds": ids, "scope": scope, "reason": reason,
                "profileSnapshot": null, "reapplyProfileMode": null, "promoteAsDraft": false,
            }),
            progress,
            event_context,
        })
        .await
        .map_err(EnqueueError::Store)?;
    let work: Vec<_> = units.iter().map(|id| WorkUnit {
        unit_id: id, unit_kind: KIND,
        payload: json!({
            "observationId": id, "profileSnapshot": null, "reapplyProfileMode": null, "promoteAsDraft": false,
        }),
    }).collect();
    writer
        .enqueue_units(&job_id, &work)
        .await
        .map_err(EnqueueError::Store)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct RecordingWriter {
        calls: Vec<Value>,
        matches: Vec<String>,
        fail_on: Option<&'static str>,
    }

    impl RecordingWriter {
        fn record(&mut self, step: &'static str, input: Value) -> Result<(), &'static str> {
            self.calls.push(json!([step, input]));
            if self.fail_on == Some(step) {
                Err(step)
            } else {
                Ok(())
            }
        }
    }

    impl DeferWriter for RecordingWriter {
        type Error = &'static str;
        type Response = &'static str;

        fn allocate_job_id(&mut self) -> String {
            self.calls.push(json!(["allocate", null]));
            "job_owner".to_owned()
        }

        async fn eligible_observations(
            &mut self,
            scope: &Scope,
        ) -> Result<Vec<String>, Self::Error> {
            self.record("lookup", json!(scope))?;
            Ok(self.matches.clone())
        }

        async fn retain_provider_binding(&mut self, job_id: &str) -> Result<(), Self::Error> {
            self.record("binding", json!(job_id))
        }

        async fn enqueue_parent(&mut self, job: Job<'_>) -> Result<Self::Response, Self::Error> {
            self.record("parent", json!(job))?;
            Ok("public response from owner")
        }

        async fn enqueue_units(
            &mut self,
            job_id: &str,
            units: &[WorkUnit<'_>],
        ) -> Result<(), Self::Error> {
            self.record("units", json!({"jobId": job_id, "units": units}))
        }
    }

    fn request(value: Value) -> DeferRequest {
        serde_json::from_value(value).expect("typed fixture")
    }

    #[tokio::test]
    async fn explicit_ids_win_over_filter_and_keep_first_seen_order_and_actor_context() {
        let mut writer = RecordingWriter::default();
        let actor = json!({"tenantId": "tnt_test", "actorId": "usr_test"});
        let result = enqueue(
            &mut writer,
            request(json!({
                "observationIds": ["\u{feff}obs_b ", "", "obs_a", "obs_b"],
                "scope": {"provider": "must-not-query"},
                "reason": "\u{a0} ",
                "context": {"actorId": "must-not-use"}
            })),
            &actor,
        )
        .await;

        assert_eq!(result, Ok("public response from owner"));
        assert_eq!(
            json!(writer.calls),
            json!([
                ["allocate", null],
                ["binding", "job_owner"],
                ["parent", {
                    "jobId": "job_owner", "jobKind": "defer", "eventContext": actor,
                    "payload": {
                        "action": "defer", "selectionMode": "ids", "observationIds": ["obs_b", "obs_a"],
                        "scope": {}, "reason": "Deferred during Source Observation review.",
                        "profileSnapshot": null, "reapplyProfileMode": null, "promoteAsDraft": false
                    },
                    "progress": {"phase": "queued", "completed": 0, "total": 2, "currentName": null, "status": null}
                }],
                ["units", {"jobId": "job_owner", "units": [
                    {"unitId": "obs_b", "unitKind": "defer", "payload": {"observationId": "obs_b",
                        "profileSnapshot": null, "reapplyProfileMode": null, "promoteAsDraft": false}},
                    {"unitId": "obs_a", "unitKind": "defer", "payload": {"observationId": "obs_a",
                        "profileSnapshot": null, "reapplyProfileMode": null, "promoteAsDraft": false}}
                ]}]
            ])
        );
    }

    #[tokio::test]
    async fn filter_preserves_owner_matches_and_still_queues_when_no_rows_match() {
        for matches in [vec!["obs_z".to_owned(), "obs_a".to_owned()], vec![]] {
            let mut writer = RecordingWriter {
                matches: matches.clone(),
                ..Default::default()
            };
            let scope = json!({"provider": "AP", "status": "new", "setId": "set_primary"});
            assert_eq!(enqueue(&mut writer, request(json!({
                "scope": {"provider": " AP ", "status": "new", "language": "  ", "expansionId": " set_primary ", "setId": "set_shadowed"},
                "reason": "  wait for review  "
            })), &json!({})).await, Ok("public response from owner"));
            assert_eq!(writer.calls.len(), 5);
            assert_eq!(writer.calls[0], json!(["allocate", null]));
            assert_eq!(writer.calls[1], json!(["lookup", scope]));
            assert_eq!(writer.calls[2], json!(["binding", "job_owner"]));
            assert_eq!(
                writer.calls[3][1]["payload"],
                json!({
                    "action": "defer", "selectionMode": "filter", "observationIds": [],
                    "scope": scope, "reason": "wait for review", "profileSnapshot": null,
                    "reapplyProfileMode": null, "promoteAsDraft": false
                })
            );
            assert_eq!(
                writer.calls[3][1]["progress"]["total"],
                json!(matches.len())
            );
            let units = writer.calls[4][1]["units"]
                .as_array()
                .expect("enqueued units");
            assert_eq!(
                units
                    .iter()
                    .map(|u| u["unitId"].as_str().unwrap())
                    .collect::<Vec<_>>(),
                matches
            );
        }
    }

    #[tokio::test]
    async fn unscoped_or_blank_selection_never_reaches_owner() {
        let mut writer = RecordingWriter::default();
        assert_eq!(
            enqueue(
                &mut writer,
                request(json!({
                    "observationIds": ["\t\u{feff}"], "scope": {"provider": "\u{a0}"}
                })),
                &Value::Null
            )
            .await,
            Err(EnqueueError::SelectionRequired)
        );
        assert!(writer.calls.is_empty());
    }

    #[tokio::test]
    async fn a_failing_owner_step_does_not_return_success_retry_or_enqueue_later_steps() {
        let steps = ["allocate", "lookup", "binding", "parent", "units"];
        for (i, step) in steps.iter().enumerate().skip(1) {
            let mut writer = RecordingWriter {
                fail_on: Some(step),
                ..Default::default()
            };
            assert_eq!(
                enqueue(
                    &mut writer,
                    request(json!({"scope":{"provider":"ap"}})),
                    &Value::Null
                )
                .await,
                Err(EnqueueError::Store(*step))
            );
            assert_eq!(
                writer
                    .calls
                    .iter()
                    .map(|call| call[0].as_str().unwrap())
                    .collect::<Vec<_>>(),
                steps[..=i]
            );
        }
    }
}
