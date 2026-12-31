//! The incumbent codec's decode (`buyerOfferPolicyCodec` in
//! `domain/codec.ts` over the schemas of `domain/contracts.ts`): whether zod
//! accepts a policy fact's payload, and the parsed members its projection
//! handler reads. A refusal is the codec's throw, which quarantines the
//! stream. Every check reads the value as `JSON.parse` gives it to zod.
use serde_json::{Map, Value, json};

type Object = Map<String, Value>;

/// The members of a decoded policy fact the handler writes.
#[derive(Debug, PartialEq)]
pub struct Decoded<'a> {
    pub policy_id: &'a str,
    pub buyer_account_id: &'a str,
    /// `revision` of an authorized fact.
    pub revision: Option<i64>,
    /// The preview of a previewed or authorized fact.
    pub preview: Option<Preview<'a>>,
}

#[derive(Debug, PartialEq)]
pub struct Preview<'a> {
    pub preview_id: &'a str,
    pub policy_version: i64,
    /// The parsed terms: `itemCommitmentAllowance` removed, `adjustmentBps`
    /// defaulted to 0, every number an integer.
    pub terms: Value,
    /// What each offer came to in the preview, where the fact has it.
    pub outcomes: Option<Value>,
}

/// `buyerOfferPolicyAuditSchema`'s members.
const AUDIT: [&str; 7] = [
    "schemaVersion",
    "policyId",
    "buyerAccountId",
    "actorUserId",
    "operationId",
    "requestHash",
    "recordedAt",
];
/// The preview schema's own members, `outcomes` optional.
const PREVIEW: [&str; 4] = ["previewId", "policyVersion", "terms", "outcomes"];
/// The authorized fact's: the preview's and its own.
const AUTHORIZED_MEMBERS: [&str; 6] = [
    "previewId",
    "policyVersion",
    "terms",
    "outcomes",
    "revision",
    "consentedAt",
];
const CONSUMED: [&str; 9] = [
    "offerId",
    "offerVersion",
    "revision",
    "currency",
    "unitItemAmount",
    "quantity",
    "itemAmount",
    "consumedItemAmount",
    "evaluationEvidence",
];

/// `eventSchema.parse({ type, data })` for a policy fact type, or `None`
/// where zod throws.
pub fn decode<'a>(kind: &str, data: &'a Object) -> Option<Decoded<'a>> {
    let (extra, optional): (&[&str], &[&str]) = match kind {
        crate::CREATED | crate::PAUSED | crate::STOPPED => (&[], &[]),
        crate::PREVIEWED => (&PREVIEW, &["outcomes"]),
        crate::AUTHORIZED => (&AUTHORIZED_MEMBERS, &["outcomes"]),
        crate::COMMITMENT_CONSUMED => (&CONSUMED, &[]),
        _ => return None,
    };
    // A strict object: no member outside the shape, every required one present.
    let known = |key: &str| AUDIT.contains(&key) || extra.contains(&key);
    if !data.keys().all(|key| known(key))
        || !AUDIT
            .iter()
            .chain(extra)
            .all(|key| optional.contains(key) || data.contains_key(*key))
    {
        return None;
    }
    let get = |key: &str| data.get(key);
    let policy_id = identity(get("policyId"))?;
    let buyer_account_id = identity(get("buyerAccountId"))?;
    let audit = literal_one(get("schemaVersion"))
        && identity(get("actorUserId")).is_some()
        && identity(get("operationId")).is_some()
        && hex64(get("requestHash")).is_some()
        && string(get("recordedAt")).is_some_and(datetime);
    if !audit {
        return None;
    }
    let mut decoded = Decoded {
        policy_id,
        buyer_account_id,
        revision: None,
        preview: None,
    };
    match kind {
        crate::PREVIEWED | crate::AUTHORIZED => {
            let preview = preview(data)?;
            if kind == crate::AUTHORIZED {
                decoded.revision = Some(safe_integer(get("revision")).filter(|v| *v > 0)?);
                if !string(get("consentedAt")).is_some_and(datetime) {
                    return None;
                }
            }
            decoded.preview = Some(preview);
        }
        crate::COMMITMENT_CONSUMED => {
            let positive = |key: &str| safe_integer(get(key)).is_some_and(|v| v > 0);
            // The retired fact's offerId is `z.string().min(1)`, not an identity.
            let valid = string(get("offerId")).is_some_and(|s| !s.is_empty())
                && positive("offerVersion")
                && positive("revision")
                && currency(get("currency")).is_some()
                && string(get("unitItemAmount")).is_some()
                && positive("quantity")
                && string(get("itemAmount")).is_some()
                && string(get("consumedItemAmount")).is_some()
                && record(get("evaluationEvidence"));
            if !valid {
                return None;
            }
        }
        _ => {}
    }
    Some(decoded)
}

/// The members of a preview, whatever else is beside them.
pub fn preview(data: &Object) -> Option<Preview<'_>> {
    let outcomes = match data.get("outcomes") {
        Some(outcomes) => {
            let outcomes = outcomes
                .as_array()
                .filter(|outcomes| outcomes.len() <= 100)?;
            Some(outcomes.iter().map(outcome).collect::<Option<Value>>()?)
        }
        None => None,
    };
    Some(Preview {
        preview_id: hex64(data.get("previewId"))?,
        policy_version: safe_integer(data.get("policyVersion")).filter(|v| *v > 0)?,
        terms: terms(data.get("terms"))?,
        outcomes,
    })
}

fn string(value: Option<&Value>) -> Option<&str> {
    match value {
        Some(Value::String(s)) => Some(s),
        _ => None,
    }
}

/// A string's length as zod 4's `min` and `max` checks count it: in Unicode
/// code points, not UTF-16 units.
fn length(s: &str) -> usize {
    s.chars().count()
}

/// `z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/)`.
pub fn identity(value: Option<&Value>) -> Option<&str> {
    string(value).filter(|s| {
        !s.is_empty()
            && s.len() <= 128
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

/// `z.string().regex(/^[a-f0-9]{64}$/)`.
pub fn hex64(value: Option<&Value>) -> Option<&str> {
    string(value).filter(|s| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

/// `z.string().regex(/^[A-Z]{3}$/)`.
fn currency(value: Option<&Value>) -> Option<&str> {
    string(value).filter(|s| s.len() == 3 && s.bytes().all(|b| b.is_ascii_uppercase()))
}

/// `z.literal(1)`: the number 1 (JSON `1.0` parses to it).
fn literal_one(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Number(n)) if n.as_f64() == Some(1.0))
}

/// `z.number().int().safe()`: a number `Number.isSafeInteger` accepts, as
/// the integer `JSON.stringify` writes (`-0` as 0).
pub fn safe_integer(value: Option<&Value>) -> Option<i64> {
    let Some(Value::Number(n)) = value else {
        return None;
    };
    let v = n.as_f64()?;
    (v.is_finite() && v.fract() == 0.0 && v.abs() <= 9_007_199_254_740_991.0).then_some(v as i64)
}

/// `amount`: `z.string().max(13)` and `isCanonicalMoneyAmount`, which is
/// `/^\d+\.\d{2}$/`, at most 9999999999.99 and spelled as `formatCents`
/// writes it (no leading zero but a lone one).
fn amount(value: Option<&Value>) -> Option<&str> {
    string(value).filter(|s| {
        length(s) <= 13
            && match s.split_once('.') {
                Some((whole, cents)) => {
                    !whole.is_empty()
                        && whole.len() <= 10
                        && whole.bytes().all(|b| b.is_ascii_digit())
                        && (whole == "0" || !whole.starts_with('0'))
                        && cents.len() == 2
                        && cents.bytes().all(|b| b.is_ascii_digit())
                }
                None => false,
            }
    })
}

/// `z.record(z.string(), z.json())`: any plain object (every JSON value is
/// `z.json()`).
fn record(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Object(_)))
}

fn strict(object: &Object, required: &[&str], optional: &[&str]) -> bool {
    object
        .keys()
        .all(|key| required.contains(&key.as_str()) || optional.contains(&key.as_str()))
        && required.iter().all(|key| object.contains_key(*key))
}

/// The preview's `terms`: `buyerOfferPolicyTermsSchema` extended with the
/// retired optional `itemCommitmentAllowance`, which the transform drops.
pub fn terms(value: Option<&Value>) -> Option<Value> {
    let terms = value?.as_object()?;
    if !strict(
        terms,
        &["currency", "offers"],
        &["adjustmentBps", "itemCommitmentAllowance"],
    ) {
        return None;
    }
    let currency = currency(terms.get("currency"))?;
    let adjustment = match terms.get("adjustmentBps") {
        // `.default(0)` only for an absent member.
        None => 0,
        bps => safe_integer(bps).filter(|v| (-2500..=0).contains(v))?,
    };
    if let Some(retired) = terms.get("itemCommitmentAllowance") {
        string(Some(retired))?;
    }
    let offers = terms.get("offers")?.as_array()?;
    if offers.is_empty() || offers.len() > 100 {
        return None;
    }
    let offers = offers.iter().map(selection).collect::<Option<Vec<_>>>()?;
    Some(json!({
        "currency": currency,
        "adjustmentBps": adjustment,
        "offers": offers,
    }))
}

/// `buyerOfferPolicySelectionSchema`.
fn selection(value: &Value) -> Option<Value> {
    let offer = value.as_object()?;
    let keys = [
        "offerId",
        "offerVersion",
        "catalogItemId",
        "productId",
        "selectedOptions",
        "quantity",
        "maximumUnitItemAmount",
    ];
    if !strict(offer, &keys, &[]) {
        return None;
    }
    let product_id = string(offer.get("productId")).filter(|s| (1..=1024).contains(&length(s)))?;
    let options = offer.get("selectedOptions")?.as_array()?;
    if options.len() > 100 {
        return None;
    }
    let options = options
        .iter()
        .map(|option| {
            let option = option.as_object()?;
            if !strict(option, &["dimensionId", "optionId"], &[]) {
                return None;
            }
            Some(json!({
                "dimensionId": identity(option.get("dimensionId"))?,
                "optionId": identity(option.get("optionId"))?,
            }))
        })
        .collect::<Option<Vec<_>>>()?;
    Some(json!({
        "offerId": identity(offer.get("offerId"))?,
        "offerVersion": safe_integer(offer.get("offerVersion")).filter(|v| *v > 0)?,
        "catalogItemId": identity(offer.get("catalogItemId"))?,
        "productId": product_id,
        "selectedOptions": options,
        "quantity": safe_integer(offer.get("quantity")).filter(|v| *v > 0)?,
        "maximumUnitItemAmount": amount(offer.get("maximumUnitItemAmount")).filter(|a| *a != "0.00")?,
    }))
}

/// `buyerOfferPolicyOutcomeSchema`, whose `result` is discriminated by
/// `status`.
fn outcome(value: &Value) -> Option<Value> {
    let outcome = value.as_object()?;
    if !strict(
        outcome,
        &["offerId", "currentUnitItemAmount", "result"],
        &[],
    ) {
        return None;
    }
    let result = outcome.get("result")?.as_object()?;
    let status = string(result.get("status"))?;
    let (name, told) = match status {
        "target" => ("unitItemAmount", amount(result.get("unitItemAmount"))?),
        "held" => ("reason", string(result.get("reason"))?),
        _ => return None,
    };
    let evidence = result.get("evidence");
    if !strict(result, &["status", name, "evidence"], &[]) || !record(evidence) {
        return None;
    }
    Some(json!({
        "offerId": identity(outcome.get("offerId"))?,
        "currentUnitItemAmount": amount(outcome.get("currentUnitItemAmount"))?,
        "result": { "status": status, name: told, "evidence": evidence },
    }))
}

/// `z.iso.datetime()`: zod 4's date (with leap years), `T`, hours, minutes
/// and seconds with an optional fraction of at least one digit, then `Z`.
pub fn datetime(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() < 20 || b[10] != b'T' || *b.last().unwrap() != b'Z' {
        return false;
    }
    date(&b[..10]) && time(&b[11..b.len() - 1])
}

fn digits(b: &[u8]) -> bool {
    b.iter().all(u8::is_ascii_digit)
}

/// `dateSource`.
fn date(b: &[u8]) -> bool {
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' || !digits(&b[..4]) {
        return false;
    }
    let (year, month, day) = (&b[..4], &b[5..7], &b[8..10]);
    if !digits(month) || !digits(day) {
        return false;
    }
    let day_in = |high: u8| -> bool {
        // `0[1-9]|[12]\d` and the month's last days.
        match day[0] {
            b'0' => day[1] != b'0',
            b'1' | b'2' => true,
            b'3' => high == b'1' && day[1] <= b'1' || high == b'0' && day[1] == b'0',
            _ => false,
        }
    };
    match month {
        b"01" | b"03" | b"05" | b"07" | b"08" | b"10" | b"12" => day_in(b'1'),
        b"04" | b"06" | b"09" | b"11" => day_in(b'0'),
        b"02" => {
            // `0[1-9]|1\d|2[0-8]`, or the 29th of a leap year.
            match day[0] {
                b'0' => day[1] != b'0',
                b'1' => true,
                b'2' => day[1] <= b'8' || day[1] == b'9' && leap(year),
                _ => false,
            }
        }
        _ => false,
    }
}

/// `\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00`.
fn leap(y: &[u8]) -> bool {
    let (a, b, c, d) = (y[0], y[1], y[2], y[3]);
    let even = |v: u8| b"02468".contains(&v);
    let odd = |v: u8| b"13579".contains(&v);
    b"2468".contains(&c) && b"048".contains(&d)
        || odd(c) && b"26".contains(&d)
        || c == b'0' && b"48".contains(&d)
        || even(a) && b"048".contains(&b) && c == b'0' && d == b'0'
        || odd(a) && b"26".contains(&b) && c == b'0' && d == b'0'
}

/// `(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?`.
fn time(b: &[u8]) -> bool {
    if b.len() < 8 || b[2] != b':' || b[5] != b':' {
        return false;
    }
    let hours = match b[0] {
        b'0' | b'1' => b[1].is_ascii_digit(),
        b'2' => (b'0'..=b'3').contains(&b[1]),
        _ => false,
    };
    let sixty = |p: &[u8]| (b'0'..=b'5').contains(&p[0]) && p[1].is_ascii_digit();
    hours
        && sixty(&b[3..5])
        && sixty(&b[6..8])
        && match &b[8..] {
            [] => true,
            [b'.', fraction @ ..] => !fraction.is_empty() && digits(fraction),
            _ => false,
        }
}
