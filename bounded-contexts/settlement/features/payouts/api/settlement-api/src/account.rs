//! A seller's payout account as Stripe tells of it: `mapAccountReadiness` of infrastructure/stripe-connect, and
//! `readinessStatus` of `payout-readiness/api/runtime.ts`.

use chase_sets_api_mounts::coerce;
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use chase_sets_stripe::{accounts::AccountsApi, onboarding::OWNER};
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use serde_json::{Value, json};
use std::{cmp::Ordering, sync::LazyLock};

/// The answer is not one that can be understood.
#[derive(Debug, PartialEq, Eq)]
pub struct Unreadable;

/// `ProviderPayoutReadiness`
#[derive(Debug)]
pub struct Account {
    pub reference: String,
    /// Whose it is, by what Stripe was told when it was created.
    pub owner: Option<String>,
    pub contact_email: Option<String>,
    /// The bank account or card payouts go to, in a form that changes with it.
    pub destination: Option<String>,
    transfers: &'static str,
    payouts: &'static str,
    dashboard: &'static str,
    losses: &'static str,
    fees: &'static str,
    requirements: &'static str,
    missing: Vec<String>,
    advisory: Vec<String>,
    disabled_reason: Option<String>,
    deadline: Option<String>,
}

/// The first of two that is there.
fn or<'a>(first: &'a Value, second: &'a Value) -> &'a Value {
    if first.is_null() { second } else { first }
}

/// Without the space around it, and empty for one that is not there.
fn text(value: &Value) -> Result<&str, Unreadable> {
    match value {
        Value::Null => Ok(""),
        Value::String(text) => Ok(js::trim(text)),
        _ => Err(Unreadable),
    }
}

fn said(value: &Value) -> Result<Option<String>, Unreadable> {
    let text = text(value)?;
    Ok((!text.is_empty()).then(|| text.to_owned()))
}

/// The things in a list, none of which is null.
fn things(value: &Value) -> Result<&[Value], Unreadable> {
    match value {
        Value::Null => Ok(&[]),
        Value::Array(things) if !things.iter().any(Value::is_null) => Ok(things),
        _ => Err(Unreadable),
    }
}

/// `localeCompare` in the API's default locale.
fn compare(left: &str, right: &str) -> Ordering {
    static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
        Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
            .expect("the collation of en-US is compiled in")
    });
    COLLATOR.compare(left, right)
}

/// Each of them once and in order.
fn sorted(requirements: Vec<String>) -> Vec<String> {
    let mut each: Vec<String> = Vec::new();
    for requirement in requirements {
        if !requirement.is_empty() && !each.contains(&requirement) {
            each.push(requirement);
        }
    }
    each.sort_by(|left, right| compare(left, right));
    each
}

/// `statusToCapabilityStatus`
fn capability(status: &Value) -> &'static str {
    match status.as_str() {
        Some("active" | "enabled") => "active",
        Some("pending") => "pending",
        _ => "inactive",
    }
}

/// `collectorToPayoutAccountResponsibility`
fn collector(status: &Value) -> &'static str {
    match status.as_str() {
        Some("application") => "application",
        Some("stripe") => "stripe",
        _ => "unknown",
    }
}

/// `dashboardToPayoutAccountDashboard`
fn dashboard(status: &Value) -> &'static str {
    match status.as_str() {
        Some("none") => "none",
        Some("express") => "express",
        Some("full") => "full",
        _ => "unknown",
    }
}

/// Something Stripe asks for, by what it is about, and whether it can wait: `requirementEntryKey` and
/// `requirementEntryIsAdvisory`.
fn entry(entry: &Value) -> Result<(&'static str, bool), Unreadable> {
    let restrictions = things(&entry["impact"]["restricts_capabilities"])?;
    let deadlines = std::iter::once(&entry["minimum_deadline"]).chain(
        restrictions
            .iter()
            .map(|restriction| &restriction["deadline"]),
    );
    let (mut is_due, mut can_wait) = (false, false);
    for deadline in deadlines {
        match text(&deadline["status"])? {
            "currently_due" | "past_due" => is_due = true,
            "eventually_due" => can_wait = true,
            _ => {}
        }
    }

    let reference = &entry["reference"];
    let mut words = vec![
        &reference["type"],
        &reference["resource"],
        &reference["inquiry"],
    ];
    for restriction in restrictions {
        words.extend([&restriction["configuration"], &restriction["capability"]]);
    }
    for reason in things(&entry["requested_reasons"])? {
        words.push(&reason["code"]);
    }
    for error in things(&entry["errors"])? {
        words.extend([&error["code"], &error["description"]]);
    }
    let words = words
        .into_iter()
        .map(|word| Ok(text(word)?.to_lowercase()))
        .collect::<Result<Vec<_>, _>>()?
        .join(" ");
    let is_about = |parts: &[&str]| parts.iter().any(|part| words.contains(part));
    let key = if is_about(&[
        "external_account",
        "payment_method",
        "bank_account",
        "payout",
    ]) {
        "payout_account"
    } else if is_about(&["tos", "terms", "agreement"]) {
        "account_terms"
    } else if is_about(&[
        "individual",
        "representative",
        "owner",
        "person",
        "identity",
        "business",
        "company",
        "profile",
        "mcc",
        "url",
    ]) {
        "identity_and_business"
    } else {
        "verification_review"
    };
    Ok((key, can_wait && !is_due))
}

/// `collectCapabilityRequirements`: whether one of the reasons why a part is not on is for the seller to deal with.
fn is_open(details: &Value) -> Result<bool, Unreadable> {
    let details = match details {
        Value::Array(_) => things(details)?,
        one => std::slice::from_ref(one),
    };
    let mut is_open = false;
    for detail in details {
        let (resolution, code) = (text(&detail["resolution"])?, text(&detail["code"])?);
        let is_rejected = code == "rejected" || code.starts_with("rejected_");
        is_open |=
            !is_rejected && (resolution == "provide_info" || code == "requirements_past_due");
    }
    Ok(is_open)
}

/// `v1AccountLaunchPostureRequirements`: what an account of the first interface was not created with.
fn posture(controller: &Value) -> impl Iterator<Item = &'static str> {
    [
        (
            dashboard(&controller["stripe_dashboard"]["type"]) == "none",
            "provider_dashboard_posture",
        ),
        (
            collector(&controller["losses"]["payments"]) == "application",
            "provider_loss_liability_posture",
        ),
        (
            collector(&controller["fees"]["payer"]) == "application",
            "provider_fee_payer_posture",
        ),
        (
            collector(&controller["requirement_collection"]) == "application",
            "provider_requirement_collection_posture",
        ),
    ]
    .into_iter()
    .filter_map(|(is_right, requirement)| (!is_right).then_some(requirement))
}

/// The last time there is in JavaScript, in milliseconds.
const LAST: f64 = 8.64e15;

/// `requirementDeadline`: one that is no time is none.
fn deadline(requirements: &Value) -> Result<Option<String>, Unreadable> {
    let time = or(
        &requirements["summary"]["minimum_deadline"]["time"],
        &requirements["current_deadline"],
    );
    let ms = milliseconds(time)?.filter(|ms| ms.abs() <= LAST);
    Ok(ms.and_then(|ms| time::iso(ms.trunc() as i64)))
}

/// `expiresAtFromStripeTimestamp`: one past the last time there is cannot be told.
pub fn expiry(time: &Value) -> Result<Option<String>, Unreadable> {
    match milliseconds(time)? {
        None => Ok(None),
        Some(ms) if ms.abs() <= LAST => Ok(time::iso(ms.trunc() as i64)),
        Some(_) => Err(Unreadable),
    }
}

/// A time in seconds, or as text.
fn milliseconds(time: &Value) -> Result<Option<f64>, Unreadable> {
    let seconds: Option<f64> = match time {
        Value::Null => return Ok(None),
        Value::Number(seconds) => seconds.as_f64(),
        Value::String(text) if text.is_empty() => return Ok(None),
        Value::String(text) if text.bytes().all(|byte| byte.is_ascii_digit()) => text.parse().ok(),
        Value::String(text) => {
            return match time::parse(text) {
                Parsed::Ms(ms) => Ok(Some(ms as f64)),
                Parsed::NaN => Ok(None),
                // A date has a number in it.
                Parsed::Unknown if !text.contains(|one: char| one.is_ascii_digit()) => Ok(None),
                Parsed::Unknown => Err(Unreadable),
            };
        }
        _ => return Err(Unreadable),
    };
    let ms = seconds.ok_or(Unreadable)? * 1_000.0;
    Ok(ms.is_finite().then_some(ms))
}

/// `payoutDestinationFingerprint`: of the one that is used unless another is asked for.
fn destination(accounts: &Value) -> Result<Option<String>, Unreadable> {
    let mut destinations: Vec<&Value> = things(&accounts["data"])?
        .iter()
        .filter(|one| matches!(one["object"].as_str(), Some("bank_account" | "card")))
        .collect();
    destinations.sort_by(|left, right| {
        let is_other = |one: &Value| one["default_for_currency"] != true;
        let id = |one: &Value| coerce::text(one.get("id")).unwrap_or_default();
        is_other(left)
            .cmp(&is_other(right))
            .then_with(|| compare(&id(left), &id(right)))
    });
    let Some(first) = destinations.first() else {
        return Ok(None);
    };
    let Some(id) = said(&first["id"])? else {
        return Ok(None);
    };
    let mut parts = vec![id];
    for name in ["object", "country", "currency", "last4", "status"] {
        parts.push(match &first[name] {
            Value::Null => "unknown".into(),
            part => coerce::string(part).ok_or(Unreadable)?,
        });
    }
    Ok(Some(parts.join(":")))
}

impl Account {
    pub fn read(account: &Value, api: AccountsApi) -> Result<Self, Unreadable> {
        let reference = said(&account["id"])?.ok_or(Unreadable)?;
        let requirements = &account["requirements"];
        let balance = &account["configuration"]["recipient"]["capabilities"]["stripe_balance"];
        let (transfers, payouts) = (&balance["stripe_transfers"], &balance["payouts"]);

        let named = |name: &str| {
            things(&requirements[name])?
                .iter()
                .map(|requirement| Ok(text(requirement)?.to_owned()))
                .collect::<Result<Vec<_>, _>>()
        };
        let mut missing = named("currently_due")?;
        missing.extend(named("past_due")?);
        let mut advisory = named("eventually_due")?;
        for one in things(&requirements["entries"])? {
            let (key, can_wait) = entry(one)?;
            let list = if can_wait {
                &mut advisory
            } else {
                &mut missing
            };
            list.push(key.into());
        }
        if api == AccountsApi::V1 {
            missing.extend(posture(&account["controller"]).map(str::to_owned));
        }
        if is_open(&transfers["status_details"])? {
            missing.push("identity_and_business".into());
        }
        if is_open(&payouts["status_details"])? {
            missing.push("payout_account".into());
        }
        let missing = sorted(missing);
        let mut advisory = sorted(advisory);
        advisory.retain(|requirement| !missing.contains(requirement));

        let (capabilities, controller) = (&account["capabilities"], &account["controller"]);
        let kept_by = &account["defaults"]["responsibilities"];
        let owner = account["metadata"][OWNER].as_str().map(js::trim);
        let can_pay_out = or(&payouts["status"], &capabilities["payouts"]);
        Ok(Self {
            reference,
            owner: owner.filter(|owner| !owner.is_empty()).map(str::to_owned),
            contact_email: said(&account["email"])?,
            destination: destination(&account["external_accounts"])?,
            transfers: capability(or(&transfers["status"], &capabilities["transfers"])),
            payouts: if can_pay_out.is_null() && account["payouts_enabled"] == true {
                "active"
            } else {
                capability(can_pay_out)
            },
            dashboard: dashboard(or(
                &account["dashboard"],
                &controller["stripe_dashboard"]["type"],
            )),
            losses: collector(or(
                &kept_by["losses_collector"],
                &controller["losses"]["payments"],
            )),
            fees: collector(or(&kept_by["fees_collector"], &controller["fees"]["payer"])),
            requirements: collector(or(
                &kept_by["requirements_collector"],
                &controller["requirement_collection"],
            )),
            missing,
            advisory,
            disabled_reason: said(&requirements["disabled_reason"])?,
            deadline: deadline(requirements)?,
        })
    }

    fn onboarding(&self) -> &'static str {
        if self.missing.is_empty() {
            "complete"
        } else {
            "pending"
        }
    }

    fn destination_status(&self) -> &'static str {
        let is_asked_for = |requirement: &String| {
            requirement.contains("external_account") || requirement.contains("payout")
        };
        if self.payouts == "active" && self.missing.is_empty() {
            "ready"
        } else if self.missing.iter().any(is_asked_for) {
            "missing"
        } else {
            "pending"
        }
    }

    /// `readinessStatus`
    pub fn status(&self) -> &'static str {
        let is_on = self.transfers == "active" && self.payouts == "active";
        if is_on && self.missing.is_empty() && self.disabled_reason.is_none() {
            "ready"
        } else if self.transfers == "inactive" || self.payouts == "inactive" {
            "restricted"
        } else {
            "pending"
        }
    }

    /// Whether Chase Sets, and not Stripe, asks its owner for what is missing.
    pub fn is_asked_here(&self) -> bool {
        self.requirements == "application"
    }

    /// `settlement.payout-readiness.recorded` of it.
    pub fn fact(&self, account: &str, previous_status: &str, kept: &Kept, at: &str) -> Value {
        json!({
            "accountId": account,
            "previousStatus": previous_status,
            "status": self.status(),
            "missingRequirements": self.missing,
            "advisoryRequirements": self.advisory,
            "disabledReason": self.disabled_reason,
            "requirementsDeadline": self.deadline,
            "providerReference": self.reference,
            "contactEmail": kept.contact_email,
            "onboardingStatus": self.onboarding(),
            "transferCapabilityStatus": self.transfers,
            "payoutCapabilityStatus": self.payouts,
            "payoutDestinationStatus": self.destination_status(),
            "payoutDestinationFingerprint": kept.destination,
            "payoutDestinationChangedAt": kept.destination_changed_at,
            "payoutAccountDashboard": self.dashboard,
            "lossesCollector": self.losses,
            "feesCollector": self.fees,
            "requirementsCollector": self.requirements,
            "recordedAt": at,
        })
    }

    /// `payoutReadinessRowFromProviderReadiness`: it as a page that was just written.
    pub fn page(&self, account: &str, kept: &Kept, at: &str) -> Value {
        json!({
            "account_id": account,
            "status": self.status(),
            "missing_requirements": self.missing,
            "advisory_requirements": self.advisory,
            "disabled_reason": self.disabled_reason,
            "requirements_deadline": self.deadline,
            "provider_reference": self.reference,
            "contact_email": self.contact_email,
            "onboarding_status": self.onboarding(),
            "transfer_capability_status": self.transfers,
            "payout_capability_status": self.payouts,
            "payout_destination_status": self.destination_status(),
            "payout_destination_fingerprint": self.destination,
            "payout_destination_changed_at": kept.destination_changed_at,
            "payout_account_dashboard": self.dashboard,
            "losses_collector": self.losses,
            "fees_collector": self.fees,
            "requirements_collector": self.requirements,
            "updated_at": at,
        })
    }
}

/// What is stored of an account together with what was known of it before.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Kept {
    pub contact_email: Option<String>,
    pub destination: Option<String>,
    pub destination_changed_at: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(account: Value) -> Account {
        Account::read(&account, AccountsApi::V2).unwrap()
    }

    /// An account in order, with some of it changed.
    fn account(changes: Value) -> Value {
        let on = json!({ "status": "active" });
        let parts = json!({ "stripe_transfers": on, "payouts": on });
        let mut account = json!({
            "id": "acct_1",
            "dashboard": "none",
            "metadata": { "chase_sets_account_id": " acc_1 " },
            "configuration": { "recipient": { "capabilities": { "stripe_balance": parts } } },
            "defaults": { "responsibilities": {
                "losses_collector": "application", "fees_collector": "application",
            } },
        });
        for (name, value) in changes.as_object().unwrap() {
            account[name] = value.clone();
        }
        account
    }

    #[test]
    fn an_account_in_order_is_ready() {
        let told = read(account(json!({})));
        assert_eq!(told.status(), "ready");
        assert_eq!(told.owner.as_deref(), Some("acc_1"));
        let page = told.page("acc_1", &Kept::default(), "now");
        assert_eq!(page["onboarding_status"], "complete");
        assert_eq!(page["payout_destination_status"], "ready");
        assert_eq!(page["requirements_collector"], "unknown");
    }

    /// One of the first interface says the same in other places, and has to have been created in one way.
    #[test]
    fn an_account_of_the_first_interface_is_read_too() {
        let told = |account: Value| Account::read(&account, AccountsApi::V1).unwrap();
        let bare = told(json!({ "id": "acct_1" }));
        assert_eq!(bare.status(), "restricted");
        assert_eq!(
            bare.missing,
            [
                "provider_dashboard_posture",
                "provider_fee_payer_posture",
                "provider_loss_liability_posture",
                "provider_requirement_collection_posture"
            ]
        );
        let whole = told(json!({
            "id": " acct_1 ",
            "email": " a@example.test ",
            "capabilities": { "transfers": "active" },
            "payouts_enabled": true,
            "controller": {
                "stripe_dashboard": { "type": "none" },
                "losses": { "payments": "application" },
                "fees": { "payer": "application" },
                "requirement_collection": "application",
            },
        }));
        assert_eq!(whole.status(), "ready");
        assert_eq!(whole.reference, "acct_1");
        assert_eq!(whole.contact_email.as_deref(), Some("a@example.test"));
        assert_eq!(whole.owner, None);
        let kept_by = [whole.losses, whole.fees, whole.requirements];
        assert_eq!((whole.dashboard, kept_by), ("none", ["application"; 3]));
    }

    #[test]
    fn what_stripe_asks_for_is_named_once_and_in_order() {
        let later = json!({ "status": "eventually_due" });
        let entries = json!([
            { "reference": { "type": "external_account" } },
            { "minimum_deadline": later, "requested_reasons": [{ "code": "TOS" }] },
            {
                "minimum_deadline": later,
                "impact": { "restricts_capabilities": [
                    { "capability": "transfers", "deadline": { "status": " past_due " } },
                ] },
                "errors": [{ "code": "bad", "description": "The company is wrong." }],
            },
            { "minimum_deadline": later, "errors": [{ "description": "Else." }] },
        ]);
        let told = read(account(json!({ "requirements": {
            "currently_due": [" Zeta ", "alpha", "", "tos_acceptance.date"],
            "past_due": ["alpha"],
            "eventually_due": ["alpha", "beta"],
            "entries": entries,
            "disabled_reason": " requirements.past_due ",
        } })));
        assert_eq!(
            told.missing,
            [
                "alpha",
                "identity_and_business",
                "payout_account",
                "tos_acceptance.date",
                "Zeta"
            ]
        );
        assert_eq!(
            told.advisory,
            ["account_terms", "beta", "verification_review"]
        );
        assert_eq!(told.status(), "pending");
        assert_eq!(told.destination_status(), "missing");
        assert_eq!(
            told.disabled_reason.as_deref(),
            Some("requirements.past_due")
        );
    }

    #[test]
    fn a_part_that_is_not_on_says_what_the_seller_can_do() {
        let on = json!({ "status": "active" });
        let info = json!({ "code": "x", "resolution": "provide_info" });
        let late = json!([{ "code": "requirements_past_due" }]);
        let rejected = json!([{ "code": "rejected_fraud", "resolution": "provide_info" }]);
        for (transfers, payouts, missing, status) in [
            (
                json!({ "status": "pending", "status_details": info }),
                on.clone(),
                &["identity_and_business"][..],
                "pending",
            ),
            (
                on.clone(),
                json!({ "status": "restricted", "status_details": late }),
                &["payout_account"],
                "restricted",
            ),
            (
                on.clone(),
                json!({ "status": "revoked", "status_details": rejected }),
                &[],
                "restricted",
            ),
            (on, json!({ "status": "enabled" }), &[], "ready"),
        ] {
            let parts = json!({ "stripe_transfers": transfers, "payouts": payouts });
            let recipient = json!({ "capabilities": { "stripe_balance": parts } });
            let told = read(account(
                json!({ "configuration": { "recipient": recipient } }),
            ));
            assert_eq!(told.missing, missing);
            assert_eq!(told.status(), status);
        }
    }

    #[test]
    fn a_destination_is_known_by_all_that_is_told_of_it() {
        let told = |data: Value| {
            let accounts = json!({ "external_accounts": { "data": data } });
            read(account(accounts)).destination
        };
        let bank = |id: &str, is_default: bool| {
            json!({
                "id": id,
                "object": "bank_account",
                "country": "US",
                "currency": "usd",
                "last4": "6789",
                "default_for_currency": is_default,
            })
        };
        let first = told(json!([
            bank("ba_1", false),
            { "id": "x", "object": "other", "default_for_currency": true },
            bank("ba_3", true),
            bank("ba_2", true),
        ]));
        let second = "ba_2:bank_account:US:usd:6789:unknown";
        assert_eq!(first.as_deref(), Some(second));
        assert_eq!(told(json!([])), None);
        assert_eq!(told(json!([bank(" ", true)])), None);
    }

    #[test]
    fn a_deadline_is_seconds_or_a_time() {
        let day = "2026-12-01T10:00:00.000Z";
        let summary = json!({ "minimum_deadline": { "time": day } });
        for (requirements, told) in [
            (json!({ "current_deadline": 1_796_119_200 }), Some(day)),
            (json!({ "current_deadline": "1796119200" }), Some(day)),
            (json!({ "current_deadline": day }), Some(day)),
            (
                json!({ "current_deadline": 5, "summary": summary }),
                Some(day),
            ),
            (json!({ "current_deadline": "" }), None),
            (json!({ "current_deadline": 1e300 }), None),
            (json!({ "current_deadline": "soon" }), None),
            (json!({}), None),
        ] {
            let read = deadline(&requirements).unwrap();
            assert_eq!(read.as_deref(), told, "{requirements}");
        }
    }

    #[test]
    fn a_form_ends_at_a_time_or_never() {
        let end = "2027-01-01T00:00:00.000Z";
        for (time, told) in [
            (json!(1_798_761_600), Ok(Some(end))),
            (json!("1798761600"), Ok(Some(end))),
            (json!(end), Ok(Some(end))),
            (json!(null), Ok(None)),
            (json!("soon"), Ok(None)),
            // JavaScript may know when that is.
            (json!("next 1"), Err(Unreadable)),
            (json!(1e17), Err(Unreadable)),
        ] {
            let read = expiry(&time);
            let told = told.map(|told| told.map(str::to_owned));
            assert_eq!(read, told, "{time}");
        }
    }

    #[test]
    fn an_answer_nobody_can_understand_is_no_account() {
        for wrong in [
            json!(null),
            json!([]),
            json!({ "id": " " }),
            json!({ "id": 5 }),
            account(json!({ "requirements": { "currently_due": "all" } })),
            account(json!({ "requirements": { "past_due": [null] } })),
            account(json!({ "requirements": { "entries": [null] } })),
            account(json!({ "external_accounts": { "data": {} } })),
            account(json!({ "email": 5 })),
        ] {
            let told = Account::read(&wrong, AccountsApi::V2);
            assert_eq!(told.err(), Some(Unreadable), "{wrong}");
        }
    }
}
