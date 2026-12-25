use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DurableJobStatus {
    Queued,
    Running,
    Completed,
    Failed,
}

impl DurableJobStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        [Self::Queued, Self::Running, Self::Completed, Self::Failed]
            .into_iter()
            .find(|status| status.as_str() == text)
    }
}

/// The default incumbent status event, not a serialization of the stored row.
/// Input timestamps are already in the database adapter's wire representation.
/// Contexts with custom snapshots supply their own event projection.
pub struct DurableJobPublicFields<'a> {
    pub job_id: &'a str,
    pub job_kind: &'a str,
    pub status: DurableJobStatus,
    pub progress: &'a Value,
    pub result: Option<&'a Value>,
    pub error_message: Option<&'a str>,
    pub created_at: &'a str,
    pub started_at: Option<&'a str>,
    pub completed_at: Option<&'a str>,
    pub updated_at: &'a str,
}

impl DurableJobPublicFields<'_> {
    pub fn to_json(&self) -> Value {
        json!({
            "jobId": self.job_id,
            "jobKind": self.job_kind,
            "status": self.status.as_str(),
            "progress": self.progress,
            "result": self.result,
            "errorMessage": self.error_message,
            "createdAt": self.created_at,
            "startedAt": self.started_at,
            "completedAt": self.completed_at,
            "updatedAt": self.updated_at,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stored_status_is_read_back_and_no_other_text_is_one() {
        use DurableJobStatus::*;
        for status in [Queued, Running, Completed, Failed] {
            assert_eq!(DurableJobStatus::parse(status.as_str()), Some(status));
        }
        for text in ["", "Queued", "skipped", "running "] {
            assert_eq!(DurableJobStatus::parse(text), None, "{text}");
        }
    }

    #[test]
    fn status_projection_preserves_the_exact_fields_and_explicit_nulls() {
        let progress = json!({"completed":7});
        let fields = DurableJobPublicFields {
            job_id: "job-1",
            job_kind: "full-sync",
            status: DurableJobStatus::Failed,
            progress: &progress,
            result: None,
            error_message: Some("operation stopped"),
            created_at: "2026-12-02T10:00:00.000Z",
            started_at: None,
            completed_at: Some("2026-12-02T10:00:00.123Z"),
            updated_at: "2026-12-02T10:00:00.123Z",
        };
        let snapshot = fields.to_json();
        assert_eq!(
            snapshot,
            json!({
                "jobId":"job-1","jobKind":"full-sync","status":"failed",
                "progress":{"completed":7},"result":null,"errorMessage":"operation stopped",
                "createdAt":"2026-12-02T10:00:00.000Z","startedAt":null,
                "completedAt":"2026-12-02T10:00:00.123Z","updatedAt":"2026-12-02T10:00:00.123Z",
            })
        );
        assert_eq!(
            DurableJobPublicFields {
                result: Some(&Value::Null),
                ..fields
            }
            .to_json(),
            snapshot
        );
    }
}
