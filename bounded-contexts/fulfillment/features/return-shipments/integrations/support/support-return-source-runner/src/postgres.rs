use crate::{REPLAY, plan};
use chase_sets_fulfillment_order_source_runner::postgres::{run, stopped};
pub use chase_sets_projection_runner::postgres::{
    Applied, BlockedStreamRetried, BlockedStreamRetryState, Endpoint, Endpoints, Error, Receipt,
    Recovered, Recovery, Request, Retried, STREAM_ID_LIMIT, StillBlocked,
};
use chase_sets_projection_runner::{
    Fact, Replay,
    postgres::{self, Handler, Projection, append::Context},
    recovery::Reset,
};
use serde_json::{Map, Value, json};

pub async fn run_once(endpoints: Endpoints<'_>, owner: &str) -> Result<Receipt, Error> {
    postgres::run_once(SupportReturnSources, endpoints, owner).await
}

/// None means contention. The receipt is returned only once the drain and the
/// lease release are confirmed (see the shared runner's `run_fenced`).
pub async fn run_fenced(endpoints: Endpoints<'_>, owner: &str) -> Result<Option<Applied>, Error> {
    postgres::run_fenced(SupportReturnSources, endpoints, owner).await
}

/// One leased step of the group's replay-only reset and replay (see the
/// shared runner's `recover_fenced`).
pub async fn recover_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    request: Request,
) -> Result<Option<Recovered>, Error> {
    postgres::recover_fenced(SupportReturnSources, endpoints, owner, request).await
}

/// An operator's retry of one blocked stream (see the shared runner's `retry_fenced`).
pub async fn retry_fenced(
    endpoints: Endpoints<'_>,
    owner: &str,
    stream: &str,
) -> Result<Option<Retried>, Error> {
    postgres::retry_fenced(SupportReturnSources, endpoints, owner, stream).await
}

/// `eventContext` as `JSON.stringify` leaves it: an absent trace member is
/// undefined, which it omits.
fn stored(context: &Context) -> Value {
    let trace: Map<String, Value> = [
        ("traceId", &context.trace_id),
        ("spanId", &context.span_id),
        ("parentSpanId", &context.parent_span_id),
        ("traceState", &context.trace_state),
    ]
    .into_iter()
    .filter_map(|(name, value)| Some((name.to_owned(), value.as_deref()?.into())))
    .collect();
    json!({
        "tenantId": context.audit.tenant_id,
        "audit": {
            "performedByUserId": context.audit.performed_by_user_id,
            "forAccountId": context.audit.for_account_id,
        },
        "trace": trace,
    })
}

/// Public so the host's registry reads that this group does not signal.
pub struct SupportReturnSources;
impl Projection for SupportReturnSources {
    const REPLAY: Replay = REPLAY;
    // context.json: replay-only. A replay re-applies each fact over the kept
    // rows, and label work already queued stays as it is.
    const RESET: Option<Reset> = Some(Reset::ReplayOnly);
    async fn apply(&self, handler: &mut Handler<'_>, row: &Fact) -> Result<(), Error> {
        let Some(planned) = plan(row).map_err(stopped)? else {
            return Ok(());
        };
        if let Some(statement) = &planned.write {
            run(handler, statement).await?;
        }
        if let Some(work) = planned.work {
            let context = stored(&handler.source_context().await?);
            run(handler, &work.statement(&context)).await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_projection_runner::postgres::Audit;

    #[test]
    fn it_appends_nothing() {
        const { assert!(!SupportReturnSources::SIGNALS && !SupportReturnSources::REACTION) }
        assert!(SupportReturnSources::STREAM_PREFIXES.is_empty());
    }

    #[test]
    fn an_absent_trace_member_is_omitted() {
        let mut context = Context {
            audit: Audit {
                performed_by_user_id: "usr_1".into(),
                for_account_id: "acc_1".into(),
                tenant_id: "tnt_1".into(),
            },
            trace_id: None,
            span_id: None,
            parent_span_id: None,
            trace_state: None,
        };
        let audit = json!({ "performedByUserId": "usr_1", "forAccountId": "acc_1" });
        assert_eq!(
            stored(&context),
            json!({ "tenantId": "tnt_1", "audit": audit, "trace": {} })
        );
        context.trace_id = Some("t".into());
        context.span_id = Some("s".into());
        context.parent_span_id = Some("p".into());
        context.trace_state = Some("k=v".into());
        assert_eq!(
            stored(&context)["trace"],
            json!({ "traceId": "t", "spanId": "s", "parentSpanId": "p", "traceState": "k=v" })
        );
    }
}
