//! What operators' agents read and ask of Google Shopping: `google-shopping-operations/api/mcp.ts`. A sync
//! they ask for only looks at what it would send.

use super::{AgentCatalog, tools::told};
use crate::{
    maker::Maker,
    shopping::{NO_SUCH_JOB, Reads, now_ms, status},
    shopping_jobs::{self, Work},
};
use chase_sets_api_mounts::{
    Commits, Failed,
    agent_tools::{NotWhole, Stopped, ToolCall},
    rows::unread,
};
use chase_sets_discovery_google_shopping_feed_rows::{
    FeedFilter,
    maintenance_preview::{MaintenanceError, MaintenanceRequest},
    response::{FeedRowsError, FeedRowsRequest, read_feed_rows},
};
use serde_json::Value;

/// `MAX_REFRESH_WINDOW_DAYS`
const MOST_DAYS: f64 = 36_500.0;

/// `readOptionalPositiveInteger`
fn some(call: &ToolCall, name: &str) -> Result<Option<f64>, Stopped> {
    (call.whole(name, 1.0)).map_err(|NotWhole| told(&format!("{name} must be a positive integer.")))
}

/// `readRefreshWindowDays`
fn days(call: &ToolCall) -> Result<Option<f64>, Stopped> {
    let days = some(call, "refreshWindowDays")?;
    if days.is_some_and(|days| days > MOST_DAYS) {
        return Err(told("refreshWindowDays must be at most 36500."));
    }
    Ok(days)
}

const DRY: &str = "dry-run";

/// `readDryRunMode`
fn mode(call: &ToolCall) -> Result<&'static str, Stopped> {
    if call.text("mode").is_some_and(|mode| mode != DRY) {
        return Err(told("Google Shopping MCP tools only support dry-run mode."));
    }
    Ok(DRY)
}

/// Whoever asks for a sync, which its job keeps.
fn maker(call: &ToolCall) -> Result<Maker, Stopped> {
    let caller = call.caller.as_ref();
    let caller = caller.ok_or_else(|| Failed("a sync is asked for by nobody".into()))?;
    Ok(Maker::new(caller, None, Commits::default()))
}

/// What is asked of the rows, in the order it is refused in.
#[derive(Debug, PartialEq)]
struct Asked {
    filter: FeedFilter,
    search: String,
    limit: Option<f64>,
    days: Option<f64>,
}

impl Asked {
    fn of(call: &ToolCall) -> Result<Self, Stopped> {
        let filter = match call.text("filter") {
            None => FeedFilter::All,
            Some(wanted) => {
                let filter = FeedFilter::from_wire(&wanted);
                if filter.as_wire() != wanted {
                    let words = "filter is not a supported Google Shopping feed-row filter.";
                    return Err(told(words));
                }
                filter
            }
        };
        let limit = some(call, "limit")?;
        let days = days(call)?;
        Ok(Self {
            filter,
            search: call.text("search").unwrap_or_default(),
            limit,
            days,
        })
    }
}

impl AgentCatalog {
    pub(super) async fn sync_job(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let id = (call.text("jobId")).ok_or_else(|| told("jobId is required."))?;
        let job = status(&self.db, &id).await?;
        job.ok_or_else(|| told(NO_SUCH_JOB))
    }

    pub(super) async fn feed_rows(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let asked = Asked::of(call)?;
        let request = FeedRowsRequest {
            filter: asked.filter,
            search: &asked.search,
            limit: asked.limit,
            refresh_window_days: asked.days,
            now_ms: now_ms(),
        };
        let read = read_feed_rows(&Reads(&self.db), request).await;
        read.map_err(|why| {
            Stopped::Failed(match why {
                FeedRowsError::Read(failed) => failed,
                FeedRowsError::InvalidTimestamp => Failed("a cutoff is no time".into()),
            })
        })
    }

    pub(super) async fn sync(&self, call: &ToolCall, work: Work) -> Result<Value, Stopped> {
        let (mode, size) = (mode(call)?, some(call, "batchSize")?);
        Ok(shopping_jobs::start(&self.db, &maker(call)?, work, mode, size).await?)
    }

    pub(super) async fn maintain(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let request = MaintenanceRequest {
            mode: Some(mode(call)?),
            limit: some(call, "limit")?,
            refresh_window_days: days(call)?,
            now_ms: now_ms(),
        };
        let kept = shopping_jobs::keep_up(&self.db, &maker(call)?, request).await;
        kept.map_err(|why| {
            Stopped::Failed(match why {
                MaintenanceError::Read(failed) => failed,
                MaintenanceError::InvalidTimestamp => Failed("a cutoff is no time".into()),
                MaintenanceError::OverLimit | MaintenanceError::UnexpectedAction => unread(),
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{super::tools::TOOLS, *};
    use serde_json::json;

    #[test]
    fn rows_are_asked_for_as_the_typescript_reads_it() {
        let asked = |arguments: Value| {
            let Value::Object(arguments) = arguments else {
                unreachable!("arguments are named")
            };
            Asked::of(&ToolCall {
                tool: &TOOLS.tools[0],
                arguments,
                caller: None,
                acting: None,
                is_operators: false,
                is_repeat: false,
                origin: String::new(),
                address: None,
                trace: None,
            })
        };
        let plain = Asked {
            filter: FeedFilter::All,
            search: String::new(),
            limit: None,
            days: None,
        };
        assert_eq!(asked(json!({ "filter": " ", "limit": null })), Ok(plain));
        let given = json!({ "filter": " stale ", "search": " a ", "limit": 7, "refreshWindowDays": 36_500 });
        let expected = Asked {
            filter: FeedFilter::Stale,
            search: "a".into(),
            limit: Some(7.0),
            days: Some(36_500.0),
        };
        assert_eq!(asked(given), Ok(expected));
        for (given, words) in [
            (
                json!({ "filter": "Stale", "limit": 0 }),
                "filter is not a supported Google Shopping feed-row filter.",
            ),
            (
                json!({ "limit": 1.5, "refreshWindowDays": 0 }),
                "limit must be a positive integer.",
            ),
            (
                json!({ "refreshWindowDays": 0 }),
                "refreshWindowDays must be a positive integer.",
            ),
            (
                json!({ "refreshWindowDays": 36_501 }),
                "refreshWindowDays must be at most 36500.",
            ),
        ] {
            assert_eq!(asked(given), Err(told(words)));
        }
    }
}
