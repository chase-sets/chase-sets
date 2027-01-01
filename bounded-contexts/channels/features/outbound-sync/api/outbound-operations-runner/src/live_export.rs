//! When a TCGplayer connection's Live inventory is read next, and the operation
//! that asks the seller's extension for it (`scheduleDueLiveExports` of
//! `api/live-export.ts`). Nothing here contacts TCGplayer: the extension takes
//! the operation.
//!
//! The incumbent's other scheduler, `scheduleDueOrderPulls`, is not ported: it
//! writes nothing without an order-pull authority, and no deployment has one.
use chase_sets_channels_live_export_snapshot_runner::policy::Exports;
use chase_sets_channels_live_export_snapshot_runner::snapshot::Limits;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::sync::{Mutex, PoisonError};

/// `liveExportOperationKind`
pub const KIND: &str = "tcgplayer-live-export";
/// How many due connections one pass looks at.
pub const DUE_PER_PASS: usize = 100;
/// `liveExportHeaderSha256`: the columns the extension must find.
const HEADER: &str = "bc90276b42c802563f2cc025d4e87b9123a3fdb4b84d85e7ae8a46db64121bcc";
const FETCH_MS: i64 = 60_000;
const POST_MS: i64 = 10_000;
const REPORT_MS: i64 = 10_000;
/// How long one export may take, with half a minute to spare.
const BUDGET_MS: i64 = FETCH_MS + POST_MS + REPORT_MS + 30_000;

/// `liveExportFitsLease`: a claim lasts long enough for one export.
pub fn fits_lease(lease_ms: i64) -> bool {
    BUDGET_MS + 30_000 < lease_ms
}

/// Where a connection's schedule stands, in milliseconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Schedule {
    pub generation: i64,
    pub next_due: i64,
    pub last: i64,
}

impl Schedule {
    /// `orderPullScheduleDue`: a shorter interval never brings a promised time
    /// forward, and a longer one holds at once.
    pub fn due(&self, at: i64, interval_ms: i64) -> bool {
        self.next_due <= at && self.last + interval_ms <= at
    }
}

/// The schedule after the export asked for at `at`. A due one keeps to the times
/// the interval gives, so a missed one is not made up for (`advanceScheduledBoundary`).
/// The first, and one read ahead of its time, start from now. None past the
/// largest generation JavaScript counts.
pub fn next(current: Option<Schedule>, at: i64, interval_ms: i64) -> Option<Schedule> {
    let generation = current.map_or(1, |schedule| schedule.generation + 1);
    let last = match current {
        Some(schedule) if schedule.due(at, interval_ms) => {
            schedule.last + (at - schedule.last).max(0) / interval_ms * interval_ms
        }
        _ => at,
    };
    (generation < 1 << 53).then_some(Schedule {
        generation,
        next_due: last + interval_ms,
        last,
    })
}

/// One export the extension is asked for.
#[derive(Debug, Clone, PartialEq)]
pub struct Export {
    pub operation: String,
    pub export: String,
    pub payload: Value,
    pub digest: String,
}

impl Export {
    /// None for a connection id `assertLiveExportPayload` refuses.
    pub fn of(connection: &str, generation: i64, policy: &Exports) -> Option<Self> {
        Self::within(connection, generation, policy.limits)
    }

    fn within(connection: &str, generation: i64, limits: Limits) -> Option<Self> {
        let named = !js::trim(connection).is_empty() && js::length(connection) <= 512;
        named.then_some(())?;
        let identity = sha256(&format!("live-export\0{connection}\0{generation}"));
        let identity = &identity[..40];
        let export = format!("cxpl_{identity}");
        let payload = json!({
            "kind": "live-export",
            "version": 1,
            "connectionId": connection,
            "exportId": export,
            "scheduleGeneration": generation,
            "parserProfile": { "id": "tcgplayer-live-export/v1", "headerSha256": HEADER },
            "limits": { "maxBytes": limits.bytes, "maxRecords": limits.records },
            "bounds": {
                "fetchTimeoutMs": FETCH_MS,
                "postTimeoutMs": POST_MS,
                "reportTimeoutMs": REPORT_MS,
                "budgetMs": BUDGET_MS,
            },
        });
        Some(Self {
            operation: format!("cxp_{identity}"),
            // `canonicalJson`, whose keys sort the same way.
            digest: sha256(&js::identity(&payload)),
            export,
            payload,
        })
    }
}

/// Whether a stored operation is the one that asks for its export (`mapRow`).
pub fn is_as_asked(row: &Map<String, Value>) -> bool {
    let text = |name: &str| row.get(name).and_then(Value::as_str);
    let asked = || {
        let limit = |name: &str| row.get("payload")?["limits"][name].as_i64();
        let limits = Limits {
            bytes: limit("maxBytes")?,
            records: limit("maxRecords")?,
        };
        let generation = match row.get("schedule_generation")? {
            Value::String(text) => text.parse().ok()?,
            number => number.as_i64()?,
        };
        Export::within(text("connection_id")?, generation, limits)
    };
    asked().is_some_and(|asked| {
        row.get("payload") == Some(&asked.payload)
            && text("operation_kind") == Some(KIND)
            && text("operation_id") == Some(asked.operation.as_str())
            && text("export_id") == Some(asked.export.as_str())
            && text("payload_digest") == Some(asked.digest.as_str())
            && row.get("outcome") == Some(&Value::Null)
    })
}

pub(crate) fn sha256(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// A place in the scan of due connections (`OrderPullScanPosition`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Position {
    lap: u64,
    step: u64,
    /// The last connection looked at, None at the start of a lap.
    pub after: Option<String>,
}

/// Where the next pass goes on (`createOrderPullScanCursor`), so connections that
/// may not be read cannot keep the ones after them waiting. A process's lanes
/// share one; a new process starts over.
#[derive(Debug, Default)]
pub struct Scan(Mutex<Position>);

impl Scan {
    pub const fn new() -> Self {
        Self(Mutex::new(Position {
            lap: 0,
            step: 0,
            after: None,
        }))
    }

    pub fn current(&self) -> Position {
        let position = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        position.clone()
    }

    /// Goes on past `after`, or starts over for None. A pass that began from a
    /// place another has moved on from changes nothing.
    pub fn advance(&self, from: &Position, after: Option<String>) {
        let next = match after {
            None => Position {
                lap: from.lap + 1,
                step: 0,
                after,
            },
            Some(_) => Position {
                lap: from.lap,
                step: from.step + 1,
                after,
            },
        };
        let mut position = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if (next.lap, next.step) > (position.lap, position.step) {
            *position = next;
        }
    }
}
