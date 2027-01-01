//! The leased Payments wallet funding projection replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored wallet funding
//! fact becomes the read and write of the incumbent
//! `buildWalletFundingProjectionHandlers`: the stored page, the fact folded
//! into its state by `evolveWalletFunding` with JavaScript's semantics over
//! the passthrough payload, and the guarded upsert. See the README for what it
//! does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "payments.payments-wallet-funding-projection";
pub const PROJECTION: &str = "payments-wallet-funding-projection";
pub const CHECKPOINT: &str = "payments-wallet-funding-projection:payments:v1";
pub const LEASE: &str = "projection-group:payments.payments-wallet-funding-projection";
pub const AUTHORIZED: &str = "payments.wallet-funding-authorized";
pub const CANCELLED: &str = "payments.wallet-funding-cancelled";
pub const CAPTURED: &str = "payments.wallet-funding-captured";
pub const CREATED: &str = "payments.wallet-funding-created";
pub const DISPUTE_RECORDED: &str = "payments.wallet-funding-dispute-recorded";
pub const FAILED: &str = "payments.wallet-funding-failed";
pub const FRAUD_WARNING_RECORDED: &str = "payments.wallet-funding-fraud-warning-recorded";
pub const QUOTED: &str = "payments.wallet-funding-quoted";
pub const REFUND_ATTENTION_RECORDED: &str = "payments.wallet-funding-refund-attention-recorded";
pub const REFUND_FAILED: &str = "payments.wallet-funding-refund-failed";
pub const REFUND_OPERATION_RECORDED: &str = "payments.wallet-funding-refund-operation-recorded";
pub const REFUNDED: &str = "payments.wallet-funding-refunded";
pub const SUBMISSION_CLAIMED: &str = "payments.wallet-funding-submission-claimed";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 13] = [
    AUTHORIZED,
    CANCELLED,
    CAPTURED,
    CREATED,
    DISPUTE_RECORDED,
    FAILED,
    FRAUD_WARNING_RECORDED,
    QUOTED,
    REFUND_ATTENTION_RECORDED,
    REFUND_FAILED,
    REFUND_OPERATION_RECORDED,
    REFUNDED,
    SUBMISSION_CLAIMED,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["payments."];
/// The prefix the handler slices from the stream id for the funding id.
pub const FUNDING_STREAM: &str = "payments.wallet-funding-";
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["payments_wallet_funding_pages"];
pub const TRUNCATE: &str = "TRUNCATE TABLE payments_wallet_funding_pages";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "payments",
    target: "payments",
    version: 1,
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
    rejected: "payments wallet funding mutation rejected",
    interrupted: "payments wallet funding transaction interrupted",
};

pub const READ_SQL: &str =
    "SELECT state, last_stream_version FROM payments_wallet_funding_pages WHERE funding_id = $1";
pub const WRITE_SQL: &str = r#"INSERT INTO payments_wallet_funding_pages (funding_id, account_id, processor_payment_reference, status, state, last_stream_version)
      VALUES ($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT (funding_id) DO UPDATE SET
      processor_payment_reference = EXCLUDED.processor_payment_reference, status = EXCLUDED.status,
      state = EXCLUDED.state, last_stream_version = EXCLUDED.last_stream_version, updated_at = now()
      WHERE payments_wallet_funding_pages.last_stream_version < EXCLUDED.last_stream_version"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent handler throws (a `TypeError` from the fold, an invalid
    /// refund amount, or a state with no quote or status), so the stream is
    /// quarantined on both sides.
    Poison,
    /// A shape whose JavaScript result this port does not reproduce (see the
    /// README). The group stalls until an operator hands it back.
    Shape(&'static str),
    /// A bind that is an array, which node-postgres sends as a PostgreSQL
    /// array literal. This port does not build those; the group stalls.
    ArrayBind(&'static str),
    /// A bind that is an object, which node-postgres sends as its
    /// `JSON.stringify` text in JavaScript's member order. The group stalls.
    ObjectBind(&'static str),
}

/// The stored page the handler reads: its state and `last_stream_version`.
pub struct Page {
    pub state: Value,
    pub version: i64,
}

/// `initialWalletFundingState`.
pub fn initial_state() -> Map<String, Value> {
    match json!({
        "quote": null,
        "status": null,
        "processorPaymentReference": null,
        "processorRedirectUrl": null,
        "submissionClaimed": false,
        "capturedAt": null,
        "refundedAmount": "0.00",
        "refunds": {},
        "refundAttention": [],
        "disputes": {},
        "fraudWarningIds": [],
    }) {
        Value::Object(state) => state,
        _ => unreachable!(),
    }
}

/// `event.streamId.slice("payments.wallet-funding-".length)`, in UTF-16 code
/// units. A slice that splits a surrogate pair is not a well-formed string
/// node-postgres would send, so the group stalls.
pub fn funding_id(stream: &str) -> Result<String, Stop> {
    let units: Vec<u16> = stream.encode_utf16().collect();
    let start = FUNDING_STREAM.len().min(units.len());
    String::from_utf16(&units[start..]).map_err(|_| Stop::Shape("streamId"))
}

/// node-postgres's `prepareValue` for a state member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Stop`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
    })
}

/// The incumbent's write for a handled fact given the stored page, `None`
/// for another type or a fact the version guard passes over.
pub fn plan(row: &Fact, page: Option<Page>) -> Result<Option<Statement>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let funding_id = funding_id(&row.stream)?;
    // `row && Number(row.last_stream_version) >= event.streamVersion`
    if page.as_ref().is_some_and(|p| p.version >= row.version) {
        return Ok(None);
    }
    // `row?.state ?? initialWalletFundingState`
    let prior = match page.map(|p| p.state) {
        None | Some(Value::Null) => initial_state(),
        Some(Value::Object(state)) => state,
        Some(_) => return Err(Stop::Shape("state")),
    };
    let state = evolve(prior, &row.kind, data)?;
    // `if (!state.quote || !state.status) throw`
    if !truthy(state.get("quote")) || !truthy(state.get("status")) {
        return Err(Stop::Poison);
    }
    let account = member(state.get("quote"), "accountId");
    Ok(Some(Statement {
        sql: WRITE_SQL,
        values: vec![
            Some(funding_id),
            bind(account, "accountId")?,
            bind(
                state.get("processorPaymentReference"),
                "processorPaymentReference",
            )?,
            bind(state.get("status"), "status")?,
            Some(js::stringify(&Value::Object(state))),
            Some(row.version.to_string()),
        ],
    }))
}

/// `evolveWalletFunding(state, { type, data })`. A missing member is
/// JavaScript's `undefined`; a member set to `undefined` is removed, as
/// `JSON.stringify` drops it from the stored state.
pub fn evolve(
    mut state: Map<String, Value>,
    kind: &str,
    data: &Map<String, Value>,
) -> Result<Map<String, Value>, Stop> {
    match kind {
        QUOTED => {
            state.insert("quote".into(), Value::Object(data.clone()));
            state.insert("status".into(), "quoted".into());
        }
        SUBMISSION_CLAIMED => {
            state.insert("submissionClaimed".into(), true.into());
        }
        CREATED => {
            // `{ ...state, ...event.data, status }`, the status from the prior state.
            let quoted = strict_eq(state.get("status"), Some(&json!("quoted")));
            let prior = state.get("status").cloned();
            state.extend(data.clone());
            set(
                &mut state,
                "status",
                if quoted {
                    Some("pending-confirmation".into())
                } else {
                    prior
                },
            );
        }
        AUTHORIZED => {
            // A debit that is tried again has not failed.
            if truthy(state.get("bankFailure")) {
                state.retain(|name, _| !["bankFailure", "bankFailedAt"].contains(&name.as_str()));
            }
            state.insert("status".into(), "authorized".into());
        }
        CAPTURED => {
            let status = if any_not_won(state.get("disputes"))? {
                "disputed"
            } else {
                captured_status(&state)
            };
            set(&mut state, "capturedAt", data.get("occurredAt").cloned());
            state.insert("status".into(), status.into());
        }
        FAILED => {
            state.insert("status".into(), "failed".into());
            let reason = data.get("reason").filter(|reason| {
                let known = reason
                    .as_str()
                    .is_some_and(|it| BANK_FAILURES.contains(&it));
                known && is_bank(&state)
            });
            if let Some(reason) = reason.cloned() {
                state.insert("bankFailure".into(), reason);
                let at = data.get("occurredAt").cloned();
                set(&mut state, "bankFailedAt", at);
            }
        }
        CANCELLED => {
            state.insert("status".into(), "cancelled".into());
        }
        REFUND_OPERATION_RECORDED => {
            let mut refunds = spread(state.get("refunds"), "refunds")?;
            let key = property_key(data.get("refundId"), "refundId")?;
            refunds.insert(key, normalize_refund_operation(data));
            state.insert("refunds".into(), Value::Object(refunds));
        }
        REFUND_ATTENTION_RECORDED => {
            let mut entries = match state.get("refundAttention") {
                None | Some(Value::Null) => Vec::new(),
                Some(Value::Array(entries)) => entries.clone(),
                // `.findIndex` of a value that is not an array throws.
                Some(_) => return Err(Stop::Poison),
            };
            let attention = Value::Object(data.clone());
            let mut recorded = None;
            for (at, entry) in entries.iter().enumerate() {
                if attention_key(Some(entry))? == attention_key(Some(&attention))? {
                    recorded = Some(at);
                    break;
                }
            }
            match recorded.and_then(|at| entries[at].as_object_mut()) {
                None => entries.push(attention),
                // The same matter again says nothing new, but the first
                // acknowledgement of it is kept on its entry, in place.
                Some(entry) => {
                    let acknowledgement = data.get("acknowledgement");
                    if !truthy(acknowledgement) || truthy(entry.get("acknowledgement")) {
                        return Ok(state);
                    }
                    set(entry, "acknowledgement", acknowledgement.cloned());
                }
            }
            state.insert("refundAttention".into(), Value::Array(entries));
        }
        // A refund that failed did not reach the card, so it no longer counts.
        REFUNDED | REFUND_FAILED => {
            let change = if kind == REFUNDED {
                add_money
            } else {
                subtract_money
            };
            let amount = change(state.get("refundedAmount"), data.get("refundAmount"))?;
            let disputed = strict_eq(state.get("status"), Some(&json!("disputed")));
            state.insert("refundedAmount".into(), amount.into());
            let status = if disputed {
                "disputed"
            } else {
                captured_status(&state)
            };
            state.insert("status".into(), status.into());
        }
        DISPUTE_RECORDED => {
            let mut disputes = spread(state.get("disputes"), "disputes")?;
            let key = property_key(data.get("disputeId"), "disputeId")?;
            let lifecycle = data.get("lifecycle").cloned();
            // `Object.values(next.disputes)` still sees an undefined lifecycle.
            let open = lifecycle.is_none()
                || disputes
                    .iter()
                    .any(|(k, v)| *k != key && !strict_eq(Some(v), Some(&json!("won"))))
                || lifecycle
                    .as_ref()
                    .is_some_and(|v| !strict_eq(Some(v), Some(&json!("won"))));
            set(&mut disputes, &key, lifecycle);
            state.insert("disputes".into(), Value::Object(disputes));
            let status = if open {
                "disputed"
            } else {
                captured_status(&state)
            };
            state.insert("status".into(), status.into());
        }
        FRAUD_WARNING_RECORDED => {
            let mut ids = match state.get("fraudWarningIds") {
                Some(Value::Array(ids)) => ids.clone(),
                // A string spreads into its code points.
                Some(Value::String(s)) => s.chars().map(|c| Value::String(c.into())).collect(),
                // Anything else is not iterable, so the spread throws.
                _ => return Err(Stop::Poison),
            };
            ids.push(data.get("warningId").cloned().unwrap_or(Value::Null));
            state.insert("fraudWarningIds".into(), Value::Array(ids));
        }
        _ => return Err(Stop::Shape("type")),
    }
    Ok(state)
}

/// Why a bank refused a debit, as the account is told (`bankFailure`).
pub const BANK_FAILURES: [&str; 3] = ["insufficient-funds", "account-unavailable", "debit-refused"];

/// Whether the money comes from a bank account. A quote that says nothing of it is for a card.
pub fn is_bank(state: &Map<String, Value>) -> bool {
    let method = member(state.get("quote"), "paymentMethodCategory");
    strict_eq(method, Some(&json!("bank-account")))
}

/// Sets a member, or removes it for `undefined`.
fn set(map: &mut Map<String, Value>, key: &str, value: Option<Value>) {
    match value {
        Some(value) => {
            map.insert(key.into(), value);
        }
        None => {
            map.remove(key);
        }
    }
}

/// A property read on a value that is not null or undefined: an object's
/// own member, otherwise `undefined` for the names this handler reads.
fn member<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    match value {
        Some(Value::Object(map)) => map.get(key),
        _ => None,
    }
}

/// JavaScript truthiness.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// `===` over parsed JSON: two parsed objects or arrays are never the same
/// reference, and numbers compare as doubles.
fn strict_eq(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Value::Null), Some(Value::Null)) => true,
        (Some(Value::Bool(x)), Some(Value::Bool(y))) => x == y,
        (Some(Value::Number(x)), Some(Value::Number(y))) => x.as_f64() == y.as_f64(),
        (Some(Value::String(x)), Some(Value::String(y))) => x == y,
        _ => false,
    }
}

/// `capturedStatus(state)`.
fn captured_status(state: &Map<String, Value>) -> &'static str {
    let refunded = state.get("refundedAmount");
    if strict_eq(refunded, member(state.get("quote"), "requestedAmount")) {
        "refunded"
    } else if strict_eq(refunded, Some(&json!("0.00"))) {
        "captured"
    } else {
        "partially-refunded"
    }
}

/// `Object.values(value).some((s) => s !== "won")`. Null and undefined throw.
fn any_not_won(value: Option<&Value>) -> Result<bool, Stop> {
    let won = json!("won");
    Ok(match value {
        None | Some(Value::Null) => return Err(Stop::Poison),
        Some(Value::Object(map)) => map.values().any(|v| !strict_eq(Some(v), Some(&won))),
        Some(Value::Array(items)) => items.iter().any(|v| !strict_eq(Some(v), Some(&won))),
        // Each value is one UTF-16 code unit, never "won".
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Bool(_) | Value::Number(_)) => false,
    })
}

/// An object spread's own members: an object's, none for null, undefined, a
/// boolean or a number. Arrays and strings spread their indices, which this
/// port does not rebuild.
fn spread(value: Option<&Value>, name: &'static str) -> Result<Map<String, Value>, Stop> {
    match value {
        Some(Value::Object(map)) => Ok(map.clone()),
        None | Some(Value::Null | Value::Bool(_) | Value::Number(_)) => Ok(Map::new()),
        Some(Value::Array(_) | Value::String(_)) => Err(Stop::Shape(name)),
    }
}

/// A computed member name (`ToPropertyKey`) of a primitive. An array or
/// object name is refused (see [`Stop::Shape`]).
fn property_key(value: Option<&Value>, name: &'static str) -> Result<String, Stop> {
    Ok(match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(number @ Value::Number(_)) => js::stringify(number),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Shape(name)),
    })
}

/// `normalizeRefundOperation(event.data)`.
fn normalize_refund_operation(data: &Map<String, Value>) -> Value {
    let mut operation = data.clone();
    if strict_eq(data.get("status"), Some(&json!("intent")))
        && strict_eq(data.get("exception"), Some(&json!("authority-refused")))
    {
        operation.insert("status".into(), "refused".into());
    }
    Value::Object(operation)
}

/// `refundAttentionKey(attention)`: the `JSON.stringify` of its identifying
/// members. A null or undefined attention, reservation or observation throws.
fn attention_key(attention: Option<&Value>) -> Result<String, Stop> {
    fn present(v: Option<&Value>) -> Result<&Value, Stop> {
        match v {
            None | Some(Value::Null) => Err(Stop::Poison),
            Some(v) => Ok(v),
        }
    }
    let attention = present(attention)?;
    let reason = member(Some(attention), "reason");
    let (base, names): (&Value, &[&str]) =
        if strict_eq(reason, Some(&json!("reservation-after-refusal"))) {
            (
                present(member(Some(attention), "reservation"))?,
                &[
                    "accountId",
                    "fundingId",
                    "refundId",
                    "currencyCode",
                    "amount",
                    "reservationId",
                ],
            )
        } else {
            (
                present(member(Some(attention), "observation"))?,
                &[
                    "refundId",
                    "processorRefundReference",
                    "amount",
                    "currencyCode",
                    "status",
                ],
            )
        };
    let mut key = vec![reason.cloned().unwrap_or(Value::Null)];
    key.extend(
        names
            .iter()
            .map(|name| member(Some(base), name).cloned().unwrap_or(Value::Null)),
    );
    Ok(js::stringify(&Value::Array(key)))
}

/// The largest amount `contracts/primitives/money.ts` holds, in cents.
const MONEY_AMOUNT_MAX_CENTS: i64 = 999_999_999_999;

/// `value.trim()`, which throws for a value that is not a string.
fn trimmed(value: Option<&Value>) -> Result<&str, Stop> {
    match value {
        Some(Value::String(text)) => Ok(js::trim(text)),
        _ => Err(Stop::Poison),
    }
}

/// `moneyToCents(value)`.
fn money_to_cents(value: Option<&Value>) -> Result<i64, Stop> {
    unsigned_cents(trimmed(value)?)
}

/// `signedMoneyToCents(value)`: the same after one optional minus sign.
fn signed_money_to_cents(value: Option<&Value>) -> Result<i64, Stop> {
    let text = trimmed(value)?;
    match text.strip_prefix('-') {
        Some(text) => Ok(-unsigned_cents(text)?),
        None => unsigned_cents(text),
    }
}

/// ASCII digits with at most two places, at most 9999999999.99. Anything else
/// throws.
fn unsigned_cents(text: &str) -> Result<i64, Stop> {
    let (whole, fraction) = match text.split_once('.') {
        Some((whole, fraction)) if (1..=2).contains(&fraction.len()) => (whole, fraction),
        Some(_) => return Err(Stop::Poison),
        None => (text, ""),
    };
    if whole.is_empty()
        || !whole.bytes().all(|b| b.is_ascii_digit())
        || !fraction.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(Stop::Poison);
    }
    let whole = whole.trim_start_matches('0');
    if whole.len() > 10 {
        return Err(Stop::Poison);
    }
    let whole: i64 = if whole.is_empty() {
        0
    } else {
        whole.parse().map_err(|_| Stop::Poison)?
    };
    let fraction: i64 = format!("{fraction:0<2}")
        .parse()
        .map_err(|_| Stop::Poison)?;
    let cents = whole * 100 + fraction;
    if cents > MONEY_AMOUNT_MAX_CENTS {
        return Err(Stop::Poison);
    }
    Ok(cents)
}

/// `addMoney(left, right)`: the sum rendered by `formatCents`, which throws
/// above the maximum.
fn add_money(left: Option<&Value>, right: Option<&Value>) -> Result<String, Stop> {
    let sum = money_to_cents(left)? + money_to_cents(right)?;
    if sum > MONEY_AMOUNT_MAX_CENTS {
        return Err(Stop::Poison);
    }
    Ok(format_cents(sum))
}

/// `subtractMoney(left, right)`: signed amounts and a signed difference, which
/// throws beyond the maximum on either side.
fn subtract_money(left: Option<&Value>, right: Option<&Value>) -> Result<String, Stop> {
    let difference = signed_money_to_cents(left)? - signed_money_to_cents(right)?;
    if difference.abs() > MONEY_AMOUNT_MAX_CENTS {
        return Err(Stop::Poison);
    }
    Ok(format_cents(difference))
}

/// `formatCents(cents)`.
fn format_cents(cents: i64) -> String {
    let sign = if cents < 0 { "-" } else { "" };
    let cents = cents.abs();
    format!("{sign}{}.{:02}", cents / 100, cents % 100)
}
