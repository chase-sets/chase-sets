//! The leased Fulfillment support return source projection replay pass, its
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! readiness or serving change. Each step of a support case becomes the
//! incumbent `buildFulfillmentSupportReturnSourceProjectionHandlers` statement for
//! the return sources. A return agreed on, or a cancelled case, also queues the
//! label work that the worker's job asks the carrier for. This runner asks no
//! carrier. See the README for what it does not cover.
use chase_sets_fulfillment_order_source_runner::bind;
pub use chase_sets_fulfillment_order_source_runner::{Statement, Stop};
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "fulfillment.support-return-source-projection";
pub const PROJECTION: &str = "fulfillment-support-return-source-projection";
pub const CHECKPOINT: &str = "fulfillment-support-return-source-projection:platform-operations:v2";
pub const LEASE: &str = "projection-group:fulfillment.fulfillment-support-return-source-projection";
pub const OPENED: &str = "support.support-request.opened";
pub const LINES: &str = "support.support-request.affected-line-items-recorded";
pub const REMEDY: &str = "support.support-request.remedy-authorized.v1";
pub const RESOLVED: &str = "support.support-request.resolved";
pub const CANCELLED: &str = "support.support-request.cancelled";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 5] = [OPENED, LINES, REMEDY, RESOLVED, CANCELLED];
/// The group's `ownedTables`. Its reset is replay-only. The label work it queues
/// is not among them: a replay must find it.
pub const OWNED_TABLES: &[&str] = &[
    "fulfillment_support_return_sources",
    "fulfillment_support_return_remedy_sources",
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "platform-operations",
    target: "fulfillment",
    version: 2,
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
    rejected: "fulfillment support return source mutation rejected",
    interrupted: "fulfillment support return source transaction interrupted",
};

// The incumbent's statements, byte for byte.
pub const OPENED_SQL: &str = r#"INSERT INTO fulfillment_support_return_sources (
           support_request_id, order_id, affected_order_line_ids, updated_at
         ) VALUES ($1, $2, '[]'::jsonb, $3)
         ON CONFLICT (support_request_id) DO UPDATE SET
           order_id = EXCLUDED.order_id,
           updated_at = EXCLUDED.updated_at"#;
pub const LINES_SQL: &str = r#"UPDATE fulfillment_support_return_sources
         SET affected_order_line_ids = $2::jsonb,
             updated_at = $3
         WHERE support_request_id = $1"#;
/// A remedy with the directive its authorization gave.
pub const REMEDY_SQL: &str = r#"INSERT INTO fulfillment_support_return_remedy_sources (
           remedy_id, support_request_id, return_directive, updated_at
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (remedy_id) DO UPDATE SET
           support_request_id = EXCLUDED.support_request_id,
           return_directive = EXCLUDED.return_directive,
           updated_at = EXCLUDED.updated_at"#;
/// The remedy of a resolution that returns the item to its seller.
pub const RETURN_SQL: &str = r#"INSERT INTO fulfillment_support_return_remedy_sources (
           remedy_id, support_request_id, return_directive, updated_at
         ) VALUES ($1, $2, 'return-to-seller', $3)
         ON CONFLICT (remedy_id) DO UPDATE SET
           support_request_id = EXCLUDED.support_request_id,
           return_directive = EXCLUDED.return_directive,
           updated_at = EXCLUDED.updated_at"#;
/// `queueSupportReturnLabelWork`: a request already queued stays as it is.
pub const QUEUE_SQL: &str = r#"INSERT INTO fulfillment_support_return_label_work (
       support_request_id, operation, flow_type, resolved_at, context_json
     ) VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (support_request_id, operation) DO NOTHING"#;

/// Label work as the incumbent queues it, but for the fact's context, which
/// `QUEUE_SQL` binds last.
#[derive(Debug, PartialEq, Eq)]
pub struct Work {
    values: [Option<String>; 4],
}

impl Work {
    /// The queue's statement, with `JSON.stringify(work.context)`.
    pub fn statement(self, context: &Value) -> Statement {
        let mut values = Vec::from(self.values);
        values.push(Some(js::stringify(context)));
        Statement {
            sql: QUEUE_SQL,
            values,
        }
    }
}

/// The incumbent's steps for a stored fact, in its order.
#[derive(Debug, PartialEq, Eq)]
pub struct Planned {
    pub write: Option<Statement>,
    pub work: Option<Work>,
}

/// The incumbent's steps for a handled fact, or `None` for another type and
/// for a resolution that returns nothing.
pub fn plan(row: &Fact) -> Result<Option<Planned>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let of = |name: &str| bind(data.get(name));
    let request = || of("supportRequestId");
    let write = |sql, values| {
        Ok(Some(Planned {
            write: Some(Statement { sql, values }),
            work: None,
        }))
    };
    match kind {
        OPENED => write(
            OPENED_SQL,
            vec![request()?, of("orderId")?, of("openedAt")?],
        ),
        LINES => {
            let lines = Some(js::stringify(&lines(data)?));
            let at = Some(row.recorded_at.clone());
            write(LINES_SQL, vec![request()?, lines, at])
        }
        REMEDY => write(
            REMEDY_SQL,
            vec![
                of("remedyId")?,
                request()?,
                of("returnDirective")?,
                of("occurredAt")?,
            ],
        ),
        RESOLVED => {
            // Reading a member of null or undefined throws. Of another value
            // without the member it is undefined, which returns nothing.
            let resolution = match data.get("resolution") {
                None | Some(Value::Null) => return Err(Stop::Poison),
                Some(resolution) => resolution,
            };
            if resolution.get("resolutionType").and_then(Value::as_str) != Some("return-for-refund")
            {
                return Ok(None);
            }
            let remedy = Some(remedy(data)?);
            let at = bind(resolution.get("resolvedAt"))?;
            Ok(Some(Planned {
                write: Some(Statement {
                    sql: RETURN_SQL,
                    values: vec![remedy, request()?, at.clone()],
                }),
                work: Some(Work {
                    values: [request()?, Some("issue".into()), of("flowType")?, at],
                }),
            }))
        }
        _ => Ok(Some(Planned {
            write: None,
            work: Some(Work {
                values: [request()?, Some("void".into()), None, None],
            }),
        })),
    }
}

/// `data.affectedLineItems.map((line) => line.lineId.trim())`. Anything but a
/// list has no `map`, and anything but text no `trim`.
fn lines(data: &Map<String, Value>) -> Result<Value, Stop> {
    data.get("affectedLineItems")
        .and_then(Value::as_array)
        .ok_or(Stop::Poison)?
        .iter()
        .map(|line| {
            let id = line.get("lineId").and_then(Value::as_str);
            Ok(js::trim(id.ok_or(Stop::Poison)?).into())
        })
        .collect::<Result<Vec<Value>, _>>()
        .map(Value::Array)
}

/// `returnLabelRemedyIdForSupportRequest`, which throws without a suffix.
fn remedy(data: &Map<String, Value>) -> Result<String, Stop> {
    let request = data.get("supportRequestId").and_then(Value::as_str);
    let request = js::trim(request.ok_or(Stop::Poison)?);
    match request.strip_prefix("sup_").unwrap_or(request) {
        "" => Err(Stop::Poison),
        suffix => Ok(format!("rmd_{suffix}")),
    }
}
