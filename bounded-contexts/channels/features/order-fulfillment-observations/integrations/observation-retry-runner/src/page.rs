//! The place a sweep over what a connection's connector sent in one kind has
//! reached, as `readAdmittedConnectorInboundEvents` counts and stores it.
use crate::Stop;
use base64::{
    Engine,
    alphabet::URL_SAFE,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

/// How many reads one sweep page takes.
pub const LIMIT: i64 = 100;
const CURSOR_LIMIT: usize = 2048;
const SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
/// `Buffer.from(text, "base64url")`, which ignores spare trailing bits.
const NODE: GeneralPurpose = GeneralPurpose::new(
    &URL_SAFE,
    GeneralPurposeConfig::new()
        .with_encode_padding(false)
        .with_decode_padding_mode(DecodePaddingMode::Indifferent)
        .with_decode_allow_trailing_bits(true),
);

/// A sweep between two pages.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cursor {
    /// The newest read when the sweep began.
    pub horizon: i64,
    /// The last read it took.
    pub after: i64,
    pub seen: i64,
    pub total: i64,
}

/// `assertOpaqueId`: 1 to 128 Unicode scalars.
pub fn opaque(connection: &str) -> Result<(), Stop> {
    if connection.is_empty() || connection.chars().count() > 128 {
        return Err(Stop::Poison);
    }
    Ok(())
}

impl Cursor {
    /// `decodeCursor`: anything it refuses throws.
    pub fn decode(text: &str, connection: &str, kind: &str) -> Result<Self, Stop> {
        Self::read(text, connection, kind).ok_or(Stop::Poison)
    }

    fn read(text: &str, connection: &str, kind: &str) -> Option<Self> {
        let plain = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-');
        if text.is_empty() || text.len() > CURSOR_LIMIT || !text.bytes().all(plain) {
            return None;
        }
        // A single character over holds no byte, and Node drops it.
        let whole = &text[..text.len() - usize::from(text.len() % 4 == 1)];
        let bytes = NODE.decode(whole).ok()?;
        let stored: Value = serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok()?;
        let record = stored.as_object()?;
        let known = [
            "connectionId",
            "inboundKind",
            "horizon",
            "after",
            "seen",
            "total",
        ];
        if record.keys().any(|key| !known.contains(&key.as_str()))
            || record.get("connectionId")?.as_str()? != connection
            || record.get("inboundKind")?.as_str()? != kind
        {
            return None;
        }
        let cursor = Self {
            horizon: sequence(record.get("horizon")?)?,
            after: sequence(record.get("after")?)?,
            seen: count(record.get("seen")?)?,
            total: count(record.get("total")?)?,
        };
        (cursor.after <= cursor.horizon && cursor.total >= cursor.seen).then_some(cursor)
    }

    /// `encodeCursor`.
    pub fn encode(&self, connection: &str, kind: &str) -> String {
        let Self {
            horizon,
            after,
            seen,
            total,
        } = self;
        let (connection, kind) = (
            js::stringify(&json!(connection)),
            js::stringify(&json!(kind)),
        );
        NODE.encode(format!(
            "{{\"connectionId\":{connection},\"inboundKind\":{kind},\"horizon\":\"{horizon}\",\"after\":\"{after}\",\"seen\":{seen},\"total\":{total}}}"
        ))
    }
}

/// `/^(0|[1-9]\d{0,18})$/`, no larger than a bigint.
fn sequence(value: &Value) -> Option<i64> {
    let text = value.as_str()?;
    if text.is_empty()
        || !text.bytes().all(|b| b.is_ascii_digit())
        || (text.len() > 1 && text.starts_with('0'))
    {
        return None;
    }
    text.parse().ok()
}

/// A safe integer that is not negative.
fn count(value: &Value) -> Option<i64> {
    let count = value.as_f64()?;
    (count.fract() == 0.0 && (0.0..=SAFE_INTEGER).contains(&count)).then_some(count as i64)
}

/// The counts one page was read beside.
#[derive(Debug, Clone, Copy)]
pub struct Counts {
    /// Reads up to the horizon.
    pub total: i64,
    /// Those of them up to the cursor.
    pub before: i64,
    /// Rows the page returned, one more than `LIMIT` when others follow.
    pub rows: i64,
    /// The last read the page takes.
    pub last: Option<i64>,
}

/// Where the sweep goes on: None inside once it has taken every read, so the
/// next one starts over. None outside is a page whose counts disagree, which
/// the incumbent does not interpret.
pub fn next(cursor: Option<&Cursor>, horizon: i64, counts: Counts) -> Option<Option<Cursor>> {
    let Counts {
        total,
        before,
        rows,
        last,
    } = counts;
    if before != cursor.map_or(0, |cursor| cursor.seen)
        || cursor.is_some_and(|cursor| cursor.total != total)
    {
        return None;
    }
    let more = rows > LIMIT;
    let seen = before + rows.min(LIMIT);
    if seen > total || (!more && seen != total) || (more && seen >= total) {
        return None;
    }
    Some(match last {
        Some(after) if more => Some(Cursor {
            horizon,
            after,
            seen,
            total,
        }),
        _ => None,
    })
}
