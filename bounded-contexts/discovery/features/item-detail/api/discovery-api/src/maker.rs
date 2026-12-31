//! Who makes a change, and where it is told what it stored.

use crate::NAME;
use chase_sets_api_mounts::{Caller, Commits};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Session, StoreError, Stored, Trace, append,
};
use serde_json::{Map, Value, json};

/// Who an event is stored for, and by whom.
pub fn context(caller: &Caller, trace: Option<Trace>) -> Context {
    Context {
        tenant_id: caller.tenant_id.clone(),
        performed_by_user_id: caller.user_id.clone(),
        for_account_id: caller.account_id.clone(),
        trace,
    }
}

pub struct Maker {
    context: Context,
    commits: Commits,
}

impl Maker {
    pub fn new(caller: &Caller, trace: Option<Trace>, commits: Commits) -> Self {
        let context = context(caller, trace);
        Self { context, commits }
    }

    pub fn account(&self) -> &str {
        &self.context.for_account_id
    }

    pub fn user(&self) -> &str {
        &self.context.performed_by_user_id
    }

    /// The `EventStoreContext` that a job keeps, for the events its worker appends.
    pub fn json(&self) -> Value {
        let trace = self.context.trace.iter().flat_map(|trace| {
            [
                ("traceId", Some(&trace.trace_id)),
                ("spanId", trace.span_id.as_ref()),
                ("parentSpanId", trace.parent_span_id.as_ref()),
                ("traceState", trace.trace_state.as_ref()),
            ]
        });
        let trace: Map<String, Value> = trace
            .filter_map(|(name, value)| Some((name.to_owned(), value?.as_str().into())))
            .collect();
        json!({
            "tenantId": self.context.tenant_id,
            "audit": {
                "performedByUserId": self.context.performed_by_user_id,
                "forAccountId": self.context.for_account_id,
            },
            "trace": trace,
        })
    }

    /// Gives a stream its next event, if nobody else has since it had this version.
    pub async fn append(
        &self,
        session: &mut Session,
        stream: &str,
        version: i64,
        event: NewEvent,
    ) -> Result<(), StoreError> {
        let next = Append {
            stream,
            expected: Expected::Version(version),
            context: &self.context,
            events: &[event],
        };
        let stored = append(session, next).await?;
        self.wrote(&stored);
        Ok(())
    }

    /// Events that this change stands on, whoever stored them: the read after it waits for them.
    pub fn wrote(&self, events: &[Stored]) {
        self.commits.record(NAME, events);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_job_keeps_who_asked_and_what_is_known_of_the_trace() {
        let caller = Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: Vec::new(),
        };
        let kept = |trace| Maker::new(&caller, trace, Commits::default()).json();
        let audit = json!({ "performedByUserId": "usr_1", "forAccountId": "acc_1" });
        let whole = json!({ "tenantId": "tnt_1", "audit": audit, "trace": {} });
        assert_eq!(kept(None), whole);
        let trace = Trace {
            trace_id: "1".into(),
            span_id: Some("2".into()),
            ..Trace::default()
        };
        let told = kept(Some(trace));
        assert_eq!(told["trace"], json!({ "traceId": "1", "spanId": "2" }));
    }
}
