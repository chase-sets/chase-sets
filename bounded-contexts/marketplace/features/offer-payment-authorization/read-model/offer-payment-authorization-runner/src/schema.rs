//! The incumbent's `authorizationRecordSchema` (`domain/contracts.ts`):
//! whether zod accepts a stored authorization record, and the parsed members
//! its projection handler reads. A refusal is the handler's throw, which
//! quarantines the stream. Every check reads the value as `JSON.parse` gives
//! it to zod.
use serde_json::{Map, Value};

type Object = Map<String, Value>;

/// The members of a parsed record the handler writes.
#[derive(Debug, PartialEq)]
pub struct Record<'a> {
    pub buyer_account_id: &'a str,
    pub state: &'a str,
    pub generation: i64,
    pub source: Option<Source<'a>>,
    pub consent_version: Option<&'a str>,
    pub latest_held_order_id: Option<&'a str>,
}

/// `validatedSourceSchema`'s output: the balance alone, or an instrument of
/// a category with or without it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Source<'a> {
    pub use_balance: bool,
    pub instrument_id: Option<&'a str>,
    pub category: Option<&'a str>,
}

/// `authorizationSnapshotSchema`'s states.
const STATES: [&str; 5] = [
    "none",
    "active",
    "payment-method-unavailable",
    "held",
    "revoked",
];

/// `authorizationRecordSchema.parse(data)`, or `None` where zod throws. The
/// operation and preview are checked and not written.
pub fn record(data: &Object) -> Option<Record<'_>> {
    strict(
        data,
        &["buyerAccountId", "snapshot"],
        &["operation", "preview"],
    )?;
    let buyer_account_id = identity(&data["buyerAccountId"])?;
    let snapshot = data["snapshot"].as_object()?;
    strict(
        snapshot,
        &[
            "state",
            "generation",
            "source",
            "consentVersion",
            "latestHeldOrderId",
        ],
        &[],
    )?;
    if let Some(operation) = data.get("operation") {
        let operation = operation.as_object()?;
        strict(operation, &["id", "requestHash"], &[])?;
        identity(&operation["id"])?;
        hash(&operation["requestHash"])?;
    }
    if let Some(preview) = data.get("preview") {
        let preview = preview.as_object()?;
        strict(
            preview,
            &["previewId", "source", "consentVersion", "authorityVersion"],
            &[],
        )?;
        hash(&preview["previewId"])?;
        source(&preview["source"])?;
        consent_version(&preview["consentVersion"])?;
        version(&preview["authorityVersion"])?;
    }
    Some(Record {
        buyer_account_id,
        state: snapshot["state"].as_str().filter(|s| STATES.contains(s))?,
        generation: version(&snapshot["generation"])?,
        source: nullable(&snapshot["source"], source)?,
        consent_version: nullable(&snapshot["consentVersion"], consent_version)?,
        latest_held_order_id: nullable(&snapshot["latestHeldOrderId"], identity)?,
    })
}

/// A strict object's keys: every required one present, none unknown.
fn strict(object: &Object, required: &[&str], optional: &[&str]) -> Option<()> {
    (required.iter().all(|key| object.contains_key(*key))
        && object
            .keys()
            .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str())))
    .then_some(())
}

/// `.nullable()`: the outer `None` is a refusal, the inner one a stored null.
fn nullable<'a, T>(
    value: &'a Value,
    parse: impl Fn(&'a Value) -> Option<T>,
) -> Option<Option<T>> {
    match value {
        Value::Null => Some(None),
        value => parse(value).map(Some),
    }
}

/// `z.string().min(1).max(128)`, whose length zod 4 counts in code points.
fn identity(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|s| (1..=128).contains(&s.chars().count()))
}

/// `recoveryHashSchema`: `/^[a-f0-9]{64}$/`.
fn hash(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// `/^offer-automatic-charge-v[1-9][0-9]*$/`, at most 64 characters.
fn consent_version(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| {
        s.len() <= 64
            && s.strip_prefix("offer-automatic-charge-v")
                .is_some_and(|n| {
                    !n.is_empty() && !n.starts_with('0') && n.bytes().all(|b| b.is_ascii_digit())
                })
    })
}

/// `z.number().int().nonnegative().safe()`, as the integer `String` writes
/// (`-0` as 0).
fn version(value: &Value) -> Option<i64> {
    let v = value.as_number()?.as_f64()?;
    (v.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&v)).then_some(v as i64)
}

/// `validatedSourceSchema`, discriminated by `category`.
fn source(value: &Value) -> Option<Source<'_>> {
    let source = value.as_object()?;
    strict(source, &["useBalance", "instrumentId", "category"], &[])?;
    let use_balance = source["useBalance"].as_bool()?;
    match &source["category"] {
        Value::Null => (use_balance && source["instrumentId"].is_null()).then_some(Source {
            use_balance,
            instrument_id: None,
            category: None,
        }),
        category => Some(Source {
            use_balance,
            instrument_id: Some(identity(&source["instrumentId"])?),
            category: Some(
                category
                    .as_str()
                    .filter(|c| ["card", "bank-account"].contains(c))?,
            ),
        }),
    }
}
