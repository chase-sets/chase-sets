//! What a remedy may be and who may allow it: `support-requests/domain/platform-remedy-policy.ts`, with the
//! document that is in force of it.

use crate::saying::{Stop, UNREADABLE};
use chase_sets_api_mounts::{coerce, rows};
use chase_sets_event_store::Pool;
use chase_sets_policy_documents::{Stop as Told, body::NO_TEXT, reads};
use chase_sets_projection_runner::js;
use chase_sets_support_request_page_runner::deadlines::{cents, signed_cents};
use serde_json::{Map, Value, json};

pub const KEY: &str = "platform-operations.platform-remedies";
pub const PROPOSE: &str = "support.remedies.propose";
pub const APPROVE: &str = "support.remedies.approve";
pub const APPROVE_ELEVATED: &str = "support.remedies.approve-elevated";
pub const OVERRIDE_RETURN: &str = "support.remedies.override-return";
pub const RETRY: &str = "support.remedies.retry";
pub const WAIVE: &str = "support.remedies.waive";
pub const CORRECT: &str = "support.remedies.correct";

/// `refundTriggers`
pub const TRIGGERS: [&str; 5] = [
    "immediate",
    "carrier-accepted",
    "delivered",
    "facility-intake",
    "operator-release",
];

pub const NO_SIGNED_AMOUNT: &str =
    "Money amount must be a signed decimal at or below 9999999999.99.";
pub const NO_AMOUNT: &str = "Remedy amount must be a valid money amount.";
pub const NO_ELIGIBLE: &str = "Remedy eligible amount must be a valid money amount.";
pub const UNKNOWN_TRIGGER: &str = "Allowable refund triggers contain an unknown trigger.";
pub const NO_HOURS: &str = "Reservation expiry must be a whole number of hours between 1 and 168.";

/// `PLATFORM_REMEDY_LAUNCH_POLICY_VALUE`
pub fn launch() -> Value {
    json!({
        "eligibleReasonCodes": [
            "insufficient-evidence",
            "platform-service-failure",
            "carrier-exception",
            "customer-protection",
        ],
        "maximumAmountByCapability": {
            "propose": "1000.00",
            "approve": "250.00",
            "approveElevated": "5000.00",
        },
        "maximumPercentageByCapability": { "propose": 100, "approve": 100, "approveElevated": 100 },
        "splitFundingAllowed": true,
        "returnRequiredAtOrAboveAmount": "500.00",
        "allowableRefundTriggers": TRIGGERS,
        "dualControlAtOrAboveAmount": "500.00",
        "splitFundingRequiresDualControl": true,
        "reservationExpiryHours": 24,
        "returnExceptionReasonCodes": [
            "unsafe-return",
            "lost-return",
            "cost-disproportionate",
            "documented-exception",
        ],
        "escalationReasonCodes": [
            "coverage-rejected",
            "reservation-expired",
            "carrier-exception",
            "refund-failure",
            "reconciliation-stuck",
            "policy-exception",
        ],
    })
}

/// Whose limit counts.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Authority {
    Propose,
    Approve,
    ApproveElevated,
}

impl Authority {
    const ALL: [Self; 3] = [Self::Propose, Self::Approve, Self::ApproveElevated];

    pub const fn name(self) -> &'static str {
        match self {
            Self::Propose => "propose",
            Self::Approve => "approve",
            Self::ApproveElevated => "approveElevated",
        }
    }

    const fn whose(self) -> &'static str {
        match self {
            Self::Propose => "Proposer",
            Self::Approve => "Approver",
            Self::ApproveElevated => "Elevated approver",
        }
    }

    pub const fn permission(self) -> &'static str {
        match self {
            Self::Propose => PROPOSE,
            Self::Approve => APPROVE,
            Self::ApproveElevated => APPROVE_ELEVATED,
        }
    }

    /// `strongestRemedyPolicyAuthority` of somebody who may propose at least.
    pub fn strongest(may: impl Fn(&str) -> bool) -> Self {
        let mut strongest = Self::ALL.into_iter().rev();
        strongest
            .find(|authority| may(authority.permission()))
            .unwrap_or(Self::Propose)
    }
}

/// An amount a policy names, in cents. None is above every amount there can be, with which nothing can be
/// compared.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Bound(Option<i64>);

impl Bound {
    /// What `compareMoneyAmounts` has on its right.
    fn cents(self) -> Result<i64, Stop> {
        self.0.ok_or(Stop::Refused(NO_SIGNED_AMOUNT))
    }

    pub fn is_reached(self, amount: i64) -> Result<bool, Stop> {
        Ok(amount >= self.cents()?)
    }

    pub fn is_passed(self, amount: i64) -> Result<bool, Stop> {
        Ok(amount > self.cents()?)
    }
}

/// `PlatformRemedyPolicyValue`, and `platformRemedyPolicyVersion` of its document.
#[derive(Clone, Debug, PartialEq)]
pub struct Policy {
    pub version: String,
    pub reasons: Vec<String>,
    most: [Bound; 3],
    percent: [f64; 3],
    pub may_split: bool,
    pub needs_return: Bound,
    pub triggers: Vec<String>,
    pub needs_two: Bound,
    pub split_needs_two: bool,
    pub hours: i64,
    pub exceptions: Vec<String>,
    /// Why a case can be taken further. They are only told.
    pub escalations: Vec<String>,
}

fn refused(message: String) -> Stop {
    Stop::Told(message)
}

/// `requiredRecord`
fn record<'a>(value: Option<&'a Value>, field: &str) -> Result<&'a Map<String, Value>, Stop> {
    value
        .and_then(Value::as_object)
        .ok_or_else(|| refused(format!("{field} must be an object.")))
}

/// `textArray`
fn texts(value: Option<&Value>, field: &str) -> Result<Vec<String>, Stop> {
    let given = value.and_then(Value::as_array);
    let given = given.filter(|given| !given.is_empty());
    let given =
        given.ok_or_else(|| refused(format!("{field} must contain at least one value.")))?;
    let mut texts: Vec<String> = Vec::new();
    for one in given {
        let text = coerce::string(one).ok_or(Stop::Refused(UNREADABLE))?;
        texts.push(js::trim(&text).to_owned());
    }
    if texts.iter().any(String::is_empty) {
        return Err(refused(format!("{field} cannot contain empty values.")));
    }
    let mut known: Vec<String> = Vec::new();
    for text in texts {
        if !known.contains(&text) {
            known.push(text);
        }
    }
    Ok(known)
}

/// `money`
fn bound(value: Option<&Value>, field: &str) -> Result<Bound, Stop> {
    let text = coerce::text(value).ok_or(Stop::Refused(UNREADABLE))?;
    let text = js::trim(&text);
    let (whole, part) = text
        .split_once('.')
        .map_or((text, "0"), |(whole, part)| (whole, part));
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    if !digits(whole) || !digits(part) || part.len() > 2 {
        return Err(refused(format!(
            "{field} must be a non-negative decimal amount with at most two decimals."
        )));
    }
    Ok(Bound(cents(text)))
}

/// `Number(value)`, which is no number for one that is not there.
fn number(value: Option<&Value>) -> Result<f64, Stop> {
    let number = value.map(|value| coerce::number(value).ok_or(Stop::Refused(UNREADABLE)));
    Ok(number.transpose()?.unwrap_or(f64::NAN))
}

/// `percentage`
fn percentage(value: Option<&Value>, field: &str) -> Result<f64, Stop> {
    let number = number(value)?;
    if !(0.0..=100.0).contains(&number) {
        return Err(refused(format!("{field} must be between 0 and 100.")));
    }
    Ok(number)
}

/// `decodePlatformRemedyPolicyValue`
pub fn decode(value: &Value, version: String) -> Result<Policy, Stop> {
    let policy = record(Some(value), "Platform remedy policy")?;
    let of = |name: &str| policy.get(name);
    let most = record(
        of("maximumAmountByCapability"),
        "Maximum amount by capability",
    )?;
    let percent = record(
        of("maximumPercentageByCapability"),
        "Maximum percentage by capability",
    )?;
    let triggers = texts(of("allowableRefundTriggers"), "Allowable refund triggers")?;
    if triggers.iter().any(|one| !TRIGGERS.contains(&&**one)) {
        return Err(Stop::Refused(UNKNOWN_TRIGGER));
    }
    let reasons = texts(of("eligibleReasonCodes"), "Eligible reason codes")?;
    let mut amounts = [Bound(None); 3];
    for (amount, authority) in amounts.iter_mut().zip(Authority::ALL) {
        let field = format!("{} maximum amount", authority.whose());
        *amount = bound(most.get(authority.name()), &field)?;
    }
    let mut percents = [0.0; 3];
    for (share, authority) in percents.iter_mut().zip(Authority::ALL) {
        let field = format!("{} maximum percentage", authority.whose());
        *share = percentage(percent.get(authority.name()), &field)?;
    }
    let is_set = |name: &str| of(name) == Some(&Value::Bool(true));
    let needs_return = bound(
        of("returnRequiredAtOrAboveAmount"),
        "Return-required threshold",
    )?;
    let needs_two = bound(of("dualControlAtOrAboveAmount"), "Dual-control threshold")?;
    let hours = number(of("reservationExpiryHours"))?;
    if hours.fract() != 0.0 || !(1.0..=168.0).contains(&hours) {
        return Err(Stop::Refused(NO_HOURS));
    }
    let exceptions = texts(
        of("returnExceptionReasonCodes"),
        "Return exception reason codes",
    )?;
    let escalations = texts(of("escalationReasonCodes"), "Escalation reason codes")?;
    Ok(Policy {
        version,
        reasons,
        most: amounts,
        percent: percents,
        may_split: is_set("splitFundingAllowed"),
        needs_return,
        triggers,
        needs_two,
        split_needs_two: is_set("splitFundingRequiresDualControl"),
        hours: hours as i64,
        exceptions,
        escalations,
    })
}

/// A value as the TypeScript writes it down once it has read it, for the policy console.
pub fn judged(stored: &Value) -> Result<Value, Told> {
    let policy = decode(stored, String::new()).map_err(|stop| match stop {
        Stop::Refused(UNREADABLE) => Told::refused(NO_TEXT),
        Stop::Refused(words) => Told::refused(words),
        Stop::Told(words) => Told::Refused(words),
        // `decode` stops for nothing else.
        _ => Told::Failed(rows::unread()),
    })?;
    let of_each = |one: &dyn Fn(Authority) -> Value| {
        let each = Authority::ALL.map(|authority| (authority.name().to_owned(), one(authority)));
        Value::Object(each.into_iter().collect())
    };
    let most = &stored["maximumAmountByCapability"];
    Ok(json!({
        "eligibleReasonCodes": policy.reasons,
        "maximumAmountByCapability": of_each(&|one| written(&most[one.name()])),
        "maximumPercentageByCapability": of_each(&|one| policy.percent[one as usize].into()),
        "splitFundingAllowed": policy.may_split,
        "returnRequiredAtOrAboveAmount": written(&stored["returnRequiredAtOrAboveAmount"]),
        "allowableRefundTriggers": policy.triggers,
        "dualControlAtOrAboveAmount": written(&stored["dualControlAtOrAboveAmount"]),
        "splitFundingRequiresDualControl": policy.split_needs_two,
        "reservationExpiryHours": policy.hours,
        "returnExceptionReasonCodes": policy.exceptions,
        "escalationReasonCodes": policy.escalations,
    }))
}

/// `Number(amount).toFixed(2)` of an amount that `bound` has read.
fn written(amount: &Value) -> Value {
    let text = coerce::text(Some(amount)).unwrap_or_default();
    let number: f64 = js::trim(&text).parse().unwrap_or(f64::NAN);
    // Above that JavaScript writes the number as it does everywhere else.
    if number < 1e21 {
        js::to_fixed_2(number).into()
    } else if number.is_finite() {
        js::stringify(&json!(number)).into()
    } else {
        "Infinity".into()
    }
}

/// `resolvePlatformRemedyPolicy`: what holds at a time.
pub async fn in_force(db: &Pool, at: &str) -> Result<Policy, Stop> {
    let Some(document) = reads::document_at(db, KEY, at).await? else {
        return decode(&launch(), format!("{KEY}:compiled-v1"));
    };
    let text = |name: &str| document.get(name).and_then(Value::as_str);
    let id = text("document_id").ok_or_else(rows::unread)?;
    let from = text("effective_from").ok_or_else(rows::unread)?;
    let value = document.get("value").ok_or_else(rows::unread)?;
    decode(value, format!("{KEY}:{id}:{from}"))
}

/// `signedMoneyToCents`, which both sides of `compareMoneyAmounts` go through.
pub fn signed(amount: &str) -> Result<i64, Stop> {
    signed_cents(Some(&json!(amount))).map_err(|_| Stop::Refused(NO_SIGNED_AMOUNT))
}

impl Policy {
    /// The most somebody may do without anybody stronger.
    pub fn most(&self, authority: Authority) -> Bound {
        self.most[authority as usize]
    }

    /// `assertRemedyPolicyLimit`
    pub fn allows(&self, authority: Authority, amount: &str, eligible: &str) -> Result<(), Stop> {
        let name = authority.name();
        let amount = cents(amount).ok_or(Stop::Refused(NO_AMOUNT))?;
        if self.most(authority).is_passed(amount)? {
            return Err(refused(format!(
                "Remedy amount exceeds the {name} amount limit."
            )));
        }
        let eligible = cents(eligible).ok_or(Stop::Refused(NO_ELIGIBLE))?;
        if is_above(self.percent[authority as usize], amount, eligible) {
            return Err(refused(format!(
                "Remedy amount exceeds the {name} percentage limit."
            )));
        }
        Ok(())
    }
}

/// Whether an amount is more than so many percent of another, by the digits the number is written with.
fn is_above(percent: f64, amount: i64, of: i64) -> bool {
    if of == 0 {
        return percent < 100.0;
    }
    let written = js::stringify(&json!(percent));
    let (decimal, exponent) = written.split_once('e').unwrap_or((&*written, "0"));
    let part = decimal.split_once('.').map_or(0, |(_, part)| part.len());
    let digits: i128 = decimal.replace('.', "").parse().unwrap_or(0);
    let scale = part as i64 - exponent.parse::<i64>().unwrap_or(0);
    let ten = u32::try_from(scale)
        .ok()
        .and_then(|scale| 10_i128.checked_pow(scale));
    let share = ten.and_then(|ten| (i128::from(amount) * 100).checked_mul(ten));
    // What is too large to be written down is above every share there is.
    share.map_or(amount > 0, |share| share > digits * i128::from(of))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_holds_at_launch_is_a_policy() {
        let policy = decode(&launch(), "v".into()).unwrap();
        assert_eq!(
            policy.most,
            [100_000, 25_000, 500_000].map(|most| Bound(Some(most)))
        );
        assert_eq!(policy.percent, [100.0; 3]);
        assert_eq!(
            (policy.needs_return, policy.needs_two),
            (Bound(Some(50_000)), Bound(Some(50_000)))
        );
        assert_eq!(
            (policy.may_split, policy.split_needs_two, policy.hours),
            (true, true, 24)
        );
        assert_eq!(policy.triggers, TRIGGERS);
        assert_eq!((policy.reasons.len(), policy.exceptions.len()), (4, 4));
    }

    #[test]
    fn a_document_is_read_as_javascript_reads_it() {
        let mut stored = launch();
        stored["eligibleReasonCodes"] = json!([" a ", 7, "a"]);
        stored["maximumAmountByCapability"]["propose"] = json!(12.5);
        stored["maximumAmountByCapability"]["approve"] = json!("99999999999");
        stored["maximumPercentageByCapability"]["propose"] = json!("50");
        stored["maximumPercentageByCapability"]["approve"] = json!(null);
        stored["reservationExpiryHours"] = json!("0x10");
        stored["splitFundingAllowed"] = json!("true");
        let policy = decode(&stored, "v".into()).unwrap();
        assert_eq!(policy.reasons, ["a", "7"]);
        assert_eq!(policy.most, [Some(1_250), None, Some(500_000)].map(Bound));
        assert_eq!(policy.percent, [50.0, 0.0, 100.0]);
        assert_eq!((policy.may_split, policy.hours), (false, 16));
        // Nothing can be compared with an amount above all there are.
        let refused = policy.allows(Authority::Approve, "1", "1");
        assert_eq!(refused, Err(Stop::Refused(NO_SIGNED_AMOUNT)));
    }

    #[test]
    fn a_policy_is_written_down_as_javascript_has_read_it() {
        let at_launch = judged(&launch()).map(|value| js::stringify(&value));
        assert_eq!(at_launch, Ok(js::stringify(&launch())));
        let mut stored = launch();
        stored["note"] = json!(1);
        stored["eligibleReasonCodes"] = json!([" a ", 7, "a"]);
        stored["maximumAmountByCapability"] =
            json!({ "approveElevated": 1e3, "approve": " 7.5 ", "propose": "99999999999" });
        stored["maximumPercentageByCapability"]["approve"] = json!("12.5");
        stored["returnRequiredAtOrAboveAmount"] = json!("1000000000000000000000");
        stored["reservationExpiryHours"] = json!("0x10");
        stored["splitFundingAllowed"] = json!(1);
        let written = js::stringify(&judged(&stored).unwrap());
        for part in [
            r#"{"eligibleReasonCodes":["a","7"],"maximumAmountByCapability":{"propose":"99999999999.00","approve":"7.50","approveElevated":"1000.00"},"#,
            r#""maximumPercentageByCapability":{"propose":100,"approve":12.5,"approveElevated":100},"splitFundingAllowed":false,"#,
            r#""returnRequiredAtOrAboveAmount":"1e+21","#,
            r#""reservationExpiryHours":16,"#,
        ] {
            assert!(written.contains(part), "{part}");
        }
        assert!(!written.contains("note"));
        stored["escalationReasonCodes"] = json!([{ "toString": 1 }]);
        assert_eq!(judged(&stored), Err(Told::refused(NO_TEXT)));
        stored["escalationReasonCodes"] = json!([]);
        let least = "Escalation reason codes must contain at least one value.";
        assert_eq!(judged(&stored), Err(Told::refused(least)));
    }

    #[test]
    fn a_document_that_is_no_such_policy_is_refused_in_turn() {
        let refused = |field: &str, value: Value| {
            let mut stored = launch();
            *stored.pointer_mut(field).unwrap() = value;
            match decode(&stored, "v".into()).unwrap_err() {
                Stop::Refused(message) => message.to_owned(),
                Stop::Told(message) => message,
                other => panic!("{other:?}"),
            }
        };
        let least = |field: &str| format!("{field} must contain at least one value.");
        let amount = |field: &str| {
            format!("{field} must be a non-negative decimal amount with at most two decimals.")
        };
        let share = |field: &str| format!("{field} must be between 0 and 100.");
        for (field, value, message) in [
            (
                "",
                json!([]),
                "Platform remedy policy must be an object.".to_owned(),
            ),
            (
                "/maximumAmountByCapability",
                json!(1),
                "Maximum amount by capability must be an object.".into(),
            ),
            (
                "/maximumPercentageByCapability",
                json!(null),
                "Maximum percentage by capability must be an object.".into(),
            ),
            (
                "/allowableRefundTriggers",
                json!([]),
                least("Allowable refund triggers"),
            ),
            (
                "/allowableRefundTriggers",
                json!(["later"]),
                UNKNOWN_TRIGGER.into(),
            ),
            (
                "/eligibleReasonCodes",
                json!("a"),
                least("Eligible reason codes"),
            ),
            (
                "/eligibleReasonCodes",
                json!(["a", " "]),
                "Eligible reason codes cannot contain empty values.".into(),
            ),
            (
                "/maximumAmountByCapability/propose",
                json!(null),
                amount("Proposer maximum amount"),
            ),
            (
                "/maximumAmountByCapability/approve",
                json!("1.234"),
                amount("Approver maximum amount"),
            ),
            (
                "/maximumAmountByCapability/approveElevated",
                json!("1."),
                amount("Elevated approver maximum amount"),
            ),
            (
                "/maximumPercentageByCapability/propose",
                json!(100.1),
                share("Proposer maximum percentage"),
            ),
            (
                "/maximumPercentageByCapability/approve",
                json!("x"),
                share("Approver maximum percentage"),
            ),
            (
                "/maximumPercentageByCapability/approveElevated",
                json!(-1),
                share("Elevated approver maximum percentage"),
            ),
            (
                "/returnRequiredAtOrAboveAmount",
                json!("-1"),
                amount("Return-required threshold"),
            ),
            (
                "/dualControlAtOrAboveAmount",
                json!(""),
                amount("Dual-control threshold"),
            ),
            ("/reservationExpiryHours", json!(1.5), NO_HOURS.into()),
            ("/reservationExpiryHours", json!(169), NO_HOURS.into()),
            (
                "/returnExceptionReasonCodes",
                json!(null),
                least("Return exception reason codes"),
            ),
            (
                "/escalationReasonCodes",
                json!([]),
                least("Escalation reason codes"),
            ),
        ] {
            assert_eq!(refused(field, value), message, "{field}");
        }
    }

    #[test]
    fn a_share_is_exact_to_the_last_digit_it_is_written_with() {
        for (percent, amount, of, above) in [
            (100.0, 2_000, 2_000, false),
            (50.0, 1_000, 2_000, false),
            (50.0, 1_001, 2_000, true),
            (33.3, 333, 1_000, false),
            (33.3, 334, 1_000, true),
            (1e-7, 1, 1_000_000_000, false),
            (1e-7, 1, 999_999_999, true),
            (5e-324, 1, 999_999_999_999, true),
            (5e-324, 0, 1, false),
            (0.0, 0, 1, false),
            (0.0, 1, 1, true),
            (100.0, 0, 0, false),
            (99.9, 0, 0, true),
        ] {
            assert_eq!(
                is_above(percent, amount, of),
                above,
                "{percent} {amount} {of}"
            );
        }
    }

    #[test]
    fn the_strongest_permission_counts() {
        for (may, authority) in [
            (&[PROPOSE][..], Authority::Propose),
            (&[PROPOSE, APPROVE], Authority::Approve),
            (
                &[PROPOSE, APPROVE_ELEVATED, APPROVE],
                Authority::ApproveElevated,
            ),
        ] {
            assert_eq!(Authority::strongest(|one| may.contains(&one)), authority);
        }
    }
}
