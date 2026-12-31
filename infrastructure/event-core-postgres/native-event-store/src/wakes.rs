//! The notice of a commit. It wakes the projections that follow the stream, which otherwise find
//! the events on their next poll, so one that cannot be sent is logged and costs only time.

use crate::{
    pool::{DbError, Session},
    room::Weight,
    store::{Context, Stored, now},
};
use chase_sets_projection_runner::event_store::{NOTIFY, WAKE_LIMIT, category, wake};
use tokio_postgres::types::Type;

/// Tells the wake relay what one stream was given, if the session's pool names a context. The
/// error is one the caller has to weigh: a refused notice has ended an open transaction.
pub async fn announce(
    session: &mut Session,
    stream: &str,
    by: &Context,
    stored: &[Stored],
) -> Result<(), DbError> {
    let ends = stored.first().zip(stored.last());
    let Some((context, (first, last))) = session.wakes.zip(ends) else {
        return Ok(());
    };
    let correlation = correlation(by, first);
    let unsent = |kind: &str, error: Option<&DbError>, reason: Option<&str>| {
        tracing::warn!(
            r#type = kind,
            sourceContextName = context,
            streamCategory = category(stream),
            firstGlobalPosition = %first.position,
            lastGlobalPosition = %last.position,
            eventCount = stored.len(),
            correlationId = correlation,
            error = error.map(tracing::field::display),
            reason,
            "Event store wake not sent; projections find the events on their next poll."
        );
    };
    let events: Vec<_> = stored
        .iter()
        .map(|event| (event.kind.as_str(), event.position))
        .collect();
    let Some(notice) = wake(context, stream, correlation, &now(), &events) else {
        let reason = format!("the notice is over {WAKE_LIMIT} bytes");
        unsent("event_store_wake.payload_rejected", None, Some(&reason));
        return Ok(());
    };
    match session
        .query_weighing(NOTIFY, &[(&notice, Type::TEXT)], Weight::NOTHING)
        .await
    {
        Ok(_) => Ok(()),
        Err(error) => {
            unsent("event_store_wake.notification_failed", Some(&error), None);
            Err(error)
        }
    }
}

/// The trace of the request that asked, or else the first event's id.
fn correlation<'a>(context: &'a Context, first: &'a Stored) -> &'a str {
    let trace = context.trace.as_ref();
    trace.map_or(&first.id, |trace| &trace.trace_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Trace;
    use serde_json::Value;

    #[test]
    fn a_notice_carries_the_request_s_trace_or_the_first_event() {
        let first = Stored {
            id: "evt_1".into(),
            version: 1,
            position: 7,
            kind: "a.b".into(),
            payload: Value::Null,
            metadata: Value::Null,
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
        };
        let mut context = Context {
            tenant_id: "tnt_1".into(),
            performed_by_user_id: "usr_1".into(),
            for_account_id: "acc_1".into(),
            trace: None,
        };
        assert_eq!(correlation(&context, &first), "evt_1");
        context.trace = Some(Trace {
            trace_id: "4bf92f3577b34da6a3ce929d0e0e4736".into(),
            ..Trace::default()
        });
        assert_eq!(
            correlation(&context, &first),
            "4bf92f3577b34da6a3ce929d0e0e4736"
        );
    }
}
