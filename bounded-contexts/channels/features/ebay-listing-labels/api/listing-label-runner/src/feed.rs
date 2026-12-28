//! What a label file asks of eBay's Sell Feed API, one step at a time (`api/feed.ts`). A
//! task takes one file, and eBay works through the file afterwards.
use crate::file::{MOST, SCHEMA};
use chase_sets_channels_ebay::{ANSWER, Ebay, Feed, Reply, Unread};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::{Instant, timeout_at};

/// The longest a step may take, with reading its answer.
pub const CALLING: Duration = Duration::from_secs(20);
/// What eBay calls a file that revises fixed-price listings.
const KIND: &str = "LMS_REVISE_FIXED_PRICE_ITEM";
const NAME: &str = "chase-sets-labels.xml";
/// The most of eBay's own numbers that are kept of one refusal.
const IDS: usize = 5;
/// `Number.MAX_SAFE_INTEGER`
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Create,
    Upload,
    Status,
    Result,
}

impl Step {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Create => "create",
            Self::Upload => "upload",
            Self::Status => "status",
            Self::Result => "result",
        }
    }
}

/// Why a step did not work (`EbayFeedError`). It has nothing in eBay's words, which may
/// repeat what was sent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failed {
    pub step: Step,
    /// eBay did nothing. Otherwise a later try may work, and an upload may have arrived.
    pub refused: bool,
    pub status: Option<u16>,
    pub ids: Vec<i64>,
}

impl Failed {
    fn passing(step: Step, status: Option<u16>) -> Self {
        Self {
            step,
            refused: false,
            status,
            ids: Vec::new(),
        }
    }
}

/// Those say nothing about whether eBay acted.
fn temporary(status: u16) -> bool {
    matches!(status, 401 | 408 | 409 | 425 | 429 | 500..)
}

/// eBay's feed, asked as one seller until `until` at the latest.
pub struct Asking<'a> {
    pub ebay: &'a Ebay,
    pub token: &'a str,
    pub until: Instant,
}

impl Asking<'_> {
    /// Asks for a task and returns its number. A task without a file does nothing and
    /// expires after an hour.
    pub async fn create(&self) -> Result<String, Failed> {
        let body = json!({ "feedType": KIND, "schemaVersion": SCHEMA }).to_string();
        let until = self.ends();
        let reply = self.ask(Step::Create, Feed::Create(&body), until).await?;
        let task = reply.location().and_then(task);
        task.ok_or_else(|| Failed::passing(Step::Create, Some(reply.status())))
    }

    /// Hands the file to its task, which starts eBay's work. It must never be repeated for
    /// the same task.
    pub async fn upload(&self, task: &str, document: &str) -> Result<(), Failed> {
        let upload = Feed::Upload {
            id: task,
            name: NAME,
            document,
        };
        let until = self.ends();
        self.ask(Step::Upload, upload, until).await.map(drop)
    }

    /// Where the task stands, in eBay's word for it.
    pub async fn status(&self, task: &str) -> Result<String, Failed> {
        let until = self.ends();
        let reply = self.ask(Step::Status, Feed::Status(task), until).await?;
        let status = reply.status();
        let answer = timeout_at(until, reply.json(ANSWER)).await.ok().flatten();
        let word = answer.as_ref().and_then(|answer| word(answer, task));
        word.map(str::to_owned)
            .ok_or_else(|| Failed::passing(Step::Status, Some(status)))
    }

    /// The file eBay answers with.
    pub async fn result(&self, task: &str) -> Result<Vec<u8>, Failed> {
        let until = self.ends();
        let reply = self.ask(Step::Result, Feed::Answers(task), until).await?;
        let status = reply.status();
        match timeout_at(until, reply.body(MOST)).await {
            Ok(Ok(file)) => Ok(file.to_vec()),
            Ok(Err(Unread::TooMany)) => Err(Failed {
                refused: true,
                ..Failed::passing(Step::Result, Some(status))
            }),
            Ok(Err(Unread::Broken)) | Err(_) => Err(Failed::passing(Step::Result, Some(status))),
        }
    }

    fn ends(&self) -> Instant {
        self.until.min(Instant::now() + CALLING)
    }

    async fn ask(&self, step: Step, what: Feed<'_>, until: Instant) -> Result<Reply, Failed> {
        let reply = timeout_at(until, self.ebay.feed(what, self.token)).await;
        // The token is never sent where eBay points.
        let reply = reply.ok().flatten().filter(|reply| !reply.elsewhere());
        let reply = reply.ok_or_else(|| Failed::passing(step, None))?;
        if reply.ok() {
            return Ok(reply);
        }
        let status = reply.status();
        let answer = timeout_at(until, reply.json(ANSWER)).await.ok().flatten();
        Err(Failed {
            step,
            refused: !temporary(status),
            status: Some(status),
            ids: answer.map_or_else(Vec::new, |answer| ids(&answer)),
        })
    }
}

/// The number at the end of the address eBay names. The address itself is never followed.
fn task(location: &str) -> Option<String> {
    let location = location.strip_suffix('/').unwrap_or(location);
    let (before, id) = location.rsplit_once('/')?;
    let named = (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
    (named && before.ends_with("/task")).then(|| id.to_owned())
}

fn word<'a>(answer: &'a Value, task: &str) -> Option<&'a str> {
    let status = answer["status"].as_str()?;
    let word = (1..=40).contains(&status.len())
        && status
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte == b'_');
    let own = answer.get("taskId").is_none_or(|id| id == task);
    (word && own).then_some(status)
}

fn ids(answer: &Value) -> Vec<i64> {
    let errors = answer["errors"].as_array().into_iter().flatten().take(IDS);
    errors
        .filter_map(|error| error["errorId"].as_f64())
        .filter(|id| id.fract() == 0.0 && id.abs() <= MAX_SAFE)
        .map(|id| id as i64)
        .collect()
}
