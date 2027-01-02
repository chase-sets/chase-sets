//! What an account still has to do before it can be paid out: `payout-readiness/read-model/queries.ts`
//! and `payout-readiness/domain/setup-progress.ts`.

use crate::{milliseconds, one, seconds};
use chase_sets_event_store::{DbError, Session, Type};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

macro_rules! page {
    ($filter:literal) => {
        concat!(
            "SELECT ",
            object!(
                account_id,
                status,
                missing_requirements,
                advisory_requirements,
                disabled_reason,
                requirements_deadline time,
                provider_reference,
                contact_email,
                onboarding_status,
                transfer_capability_status,
                payout_capability_status,
                payout_destination_status,
                payout_destination_fingerprint,
                payout_destination_changed_at time,
                payout_account_dashboard,
                losses_collector,
                fees_collector,
                requirements_collector,
                updated_at time,
            ),
            " FROM settlement_payout_readiness_pages WHERE ",
            $filter
        )
    };
}

const READINESS: &str = page!("account_id = $1");
const OF_PROVIDER_ACCOUNT: &str = page!("provider_reference = $1");

/// What each status can be. The first stands for any other word.
const WORDS: [(&str, &[&str]); 9] = [
    ("status", &["not-started", "pending", "ready", "restricted"]),
    ("onboarding_status", &["not-started", "pending", "complete"]),
    (
        "transfer_capability_status",
        &["inactive", "pending", "active"],
    ),
    (
        "payout_capability_status",
        &["inactive", "pending", "active"],
    ),
    (
        "payout_destination_status",
        &["missing", "pending", "ready"],
    ),
    (
        "payout_account_dashboard",
        &["unknown", "none", "express", "full"],
    ),
    ("losses_collector", &["unknown", "application", "stripe"]),
    ("fees_collector", &["unknown", "application", "stripe"]),
    (
        "requirements_collector",
        &["unknown", "application", "stripe"],
    ),
];

/// How exactly a time is read. `Date.parse` reads the text of an event to the millisecond, and a `Date` of a page to the
/// whole second.
type Clock = fn(&str) -> Result<i64, DbError>;

/// A readiness page as `getPayoutReadiness` returns it, and how its times are read.
pub struct Readiness(Value, Clock);

/// `getPayoutReadiness`: an account that never began has everything to do.
pub async fn read(db: &mut Session, account: &str) -> Result<Readiness, DbError> {
    let page = one(db, READINESS, &[(&account, Type::TEXT)]).await?;
    Ok(page.map_or_else(|| Readiness::none(account), Readiness::kept))
}

/// `getPayoutReadinessByProviderReference`
pub async fn of_provider_account(
    db: &mut Session,
    reference: &str,
) -> Result<Option<Readiness>, DbError> {
    let page = one(db, OF_PROVIDER_ACCOUNT, &[(&reference, Type::TEXT)]).await?;
    Ok(page.map(Readiness::kept))
}

/// The stream of an account's own setup.
pub fn stream(account: &str) -> String {
    format!("settlement.payout-readiness-{account}")
}

impl Readiness {
    /// What the last event of its stream says of an account, as its page.
    pub fn recorded(account: &str, fact: &Value) -> Self {
        let mut page = json!({ "account_id": account });
        for (name, of) in [
            ("status", "status"),
            ("missing_requirements", "missingRequirements"),
            ("advisory_requirements", "advisoryRequirements"),
            ("disabled_reason", "disabledReason"),
            ("requirements_deadline", "requirementsDeadline"),
            ("provider_reference", "providerReference"),
            ("contact_email", "contactEmail"),
            ("onboarding_status", "onboardingStatus"),
            ("transfer_capability_status", "transferCapabilityStatus"),
            ("payout_capability_status", "payoutCapabilityStatus"),
            ("payout_destination_status", "payoutDestinationStatus"),
            (
                "payout_destination_fingerprint",
                "payoutDestinationFingerprint",
            ),
            (
                "payout_destination_changed_at",
                "payoutDestinationChangedAt",
            ),
            ("payout_account_dashboard", "payoutAccountDashboard"),
            ("losses_collector", "lossesCollector"),
            ("fees_collector", "feesCollector"),
            ("requirements_collector", "requirementsCollector"),
            ("updated_at", "recordedAt"),
        ] {
            page[name] = fact[of].clone();
        }
        Self::told(page)
    }

    /// A page as it was read.
    fn kept(page: Value) -> Self {
        Self::of(page, seconds)
    }

    /// The page that follows from what Stripe just said, or from an event.
    pub fn told(page: Value) -> Self {
        Self::of(page, milliseconds)
    }

    fn of(mut page: Value, clock: Clock) -> Self {
        for (name, words) in WORDS {
            let known = page[name]
                .as_str()
                .is_some_and(|word| words.contains(&word));
            if !known {
                page[name] = words[0].into();
            }
        }
        for name in ["missing_requirements", "advisory_requirements"] {
            let mut requirements = match page[name].take() {
                Value::Array(requirements) => requirements,
                _ => Vec::new(),
            };
            requirements.retain(Value::is_string);
            page[name] = requirements.into();
        }
        Self(page, clock)
    }

    /// `createEmptyPayoutReadiness`
    pub fn none(account: &str) -> Self {
        let page = json!({
            "account_id": account,
            "status": "not-started",
            "missing_requirements": ["provider-onboarding", "seller-agreement"],
            "advisory_requirements": [],
            "disabled_reason": null,
            "requirements_deadline": null,
            "provider_reference": null,
            "contact_email": null,
            "onboarding_status": "not-started",
            "transfer_capability_status": "inactive",
            "payout_capability_status": "inactive",
            "payout_destination_status": "missing",
            "payout_destination_fingerprint": null,
            "payout_destination_changed_at": null,
            "payout_account_dashboard": "unknown",
            "losses_collector": "unknown",
            "fees_collector": "unknown",
            "requirements_collector": "unknown",
            "updated_at": null,
        });
        Self(page, seconds)
    }

    /// That of an account that never began, with some of it changed.
    #[cfg(test)]
    pub fn example(changes: Value) -> Self {
        let mut page = Self::none("acc_1").0;
        for (name, value) in fields(changes) {
            page[name] = value;
        }
        Self::kept(page)
    }

    pub fn get(&self, name: &str) -> &Value {
        &self.0[name]
    }

    /// Empty for one that is null.
    fn text(&self, name: &str) -> &str {
        self.0[name].as_str().unwrap_or_default()
    }

    pub fn is_ready(&self) -> bool {
        self.text("status") == "ready"
    }

    pub fn has_provider_account(&self) -> bool {
        !self.text("provider_reference").is_empty()
    }

    /// The account at Stripe, without the space around it.
    pub fn provider_account(&self) -> Option<&str> {
        self.named_account()
            .map(js::trim)
            .filter(|reference| !reference.is_empty())
    }

    /// The same as it was written down, which is how Stripe is asked to show a form for it.
    pub fn named_account(&self) -> Option<&str> {
        let reference = self.text("provider_reference");
        (!reference.is_empty()).then_some(reference)
    }

    /// `payoutReadinessIsStale`: Stripe was not asked for more than thirty days.
    pub fn is_stale(&self, now: i64) -> Result<bool, DbError> {
        Ok(self.age(now)?.is_some_and(|age| age > 30 * DAY))
    }

    /// `payoutSetupIsComplete`
    pub fn is_complete(&self) -> bool {
        self.is_ready() && self.has_provider_account() && !self.has_missing_requirements()
    }

    /// `payoutReadinessStalenessIsOnlySetupBlocker`
    pub fn is_only_stale(&self, now: i64) -> Result<bool, DbError> {
        Ok(self.is_complete() && self.is_stale(now)?)
    }

    /// `payoutDestinationCoolingWindowEndsAt`: where payouts go was changed within a day.
    pub fn is_cooling(&self, now: i64) -> Result<bool, DbError> {
        let changed_at = self.0["payout_destination_changed_at"].as_str();
        let changed_at = changed_at.map(self.1).transpose()?;
        Ok(changed_at.is_some_and(|at| now < at + DAY))
    }

    pub fn has_missing_requirements(&self) -> bool {
        self.requirements("missing_requirements").next().is_some()
    }

    fn requirements(&self, name: &str) -> impl Iterator<Item = &str> {
        self.0[name]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
    }

    /// How long ago Stripe was last asked, in milliseconds.
    pub fn age(&self, now: i64) -> Result<Option<i64>, DbError> {
        let updated_at = self.0["updated_at"].as_str().map(self.1).transpose()?;
        Ok(updated_at.map(|at| now - at))
    }

    /// `derivePayoutSetupDecision`
    fn decision(&self) -> Map<String, Value> {
        let missing = self.counts("missing_requirements");
        let has_missing = missing.iter().any(|count| *count > 0);
        let only_platform_review = has_missing
            && GROUPS
                .iter()
                .zip(missing)
                .all(|(group, count)| count == 0 || group.id == PLATFORM_REVIEW);
        let is_pending = [
            "onboarding_status",
            "transfer_capability_status",
            "payout_capability_status",
            "payout_destination_status",
        ]
        .iter()
        .any(|name| self.text(name) == "pending");
        let next_step = match self.text("status") {
            "restricted" => restricted(self.text("disabled_reason")),
            "ready" => "none",
            _ if only_platform_review => "platform_review",
            _ if has_missing => "complete_requirements",
            _ if self.text("payout_destination_status") == "missing" => "add_destination",
            _ if is_pending => "provider_review",
            _ => "none",
        };
        fields(json!({
            "next_step": next_step,
            "support_recommended": self.text("status") == "restricted" || has_missing,
            "provider_setup_available": !self.is_ready() && !only_platform_review,
            "provider_management_available": self.has_provider_account(),
        }))
    }

    /// As it is recorded, without what is decided of it.
    pub fn as_recorded(&self) -> Value {
        self.0.clone()
    }

    /// `withPayoutSetupDecision`
    pub fn decided(&self) -> Value {
        let mut told = fields(self.0.clone());
        told.extend(self.decision());
        told.into()
    }

    /// `GET /payout-readiness`
    pub fn with_decision(self, now: i64) -> Result<Value, DbError> {
        let mut told = fields(self.0.clone());
        told.extend(self.decision());
        told.extend(fields(json!({
            "setup_blocked": !self.is_ready() || !self.has_provider_account(),
            "setup_stale": self.is_stale(now)?,
            "setup_stale_after_days": 30,
        })));
        Ok(told.into())
    }

    /// `GET /payout-setup/progress`
    pub fn progress(&self) -> Value {
        let mut told = fields(json!({
            "account_id": self.0["account_id"],
            "status": self.0["status"],
            "ready": self.is_ready(),
            "last_checked_at": self.0["updated_at"],
            "missing_requirement_groups": self.groups("missing_requirements"),
            "advisory_requirement_groups": self.groups("advisory_requirements"),
            "disabled_reason": self.0["disabled_reason"],
            "requirements_deadline": self.0["requirements_deadline"],
            "steps": self.steps(),
        }));
        told.extend(self.decision());
        told.into()
    }

    /// How many different requirements there are of each group.
    fn counts(&self, name: &str) -> [usize; GROUPS.len()] {
        let mut seen = Vec::new();
        let mut counts = [0; GROUPS.len()];
        for requirement in self.requirements(name).map(js::trim) {
            if !requirement.is_empty() && !seen.contains(&requirement) {
                seen.push(requirement);
                counts[group_of(requirement)] += 1;
            }
        }
        counts
    }

    /// `buildMissingRequirementGroups`
    fn groups(&self, name: &str) -> Vec<Value> {
        GROUPS
            .iter()
            .zip(self.counts(name))
            .filter(|(_, count)| *count > 0)
            .map(|(group, count)| {
                json!({ "id": group.id, "label": group.label, "count": count, "detail": group.detail })
            })
            .collect()
    }

    /// The five steps of a payout setup, as `buildPayoutSetupProgressDetails` tells them.
    pub fn steps(&self) -> Value {
        let onboarding = self.text("onboarding_status");
        let onboarded = match onboarding {
            "complete" => "ready",
            other => other,
        };
        let has_open_details = self
            .requirements("missing_requirements")
            .any(|requirement| {
                let requirement = requirement.to_lowercase();
                has(&requirement, IDENTITY) || has(&requirement, AGREEMENT)
            });
        let details = match onboarding {
            "not-started" => "not-started",
            _ if has_open_details => "needs-attention",
            _ => onboarded,
        };
        let step = |id, label, status, done: bool, detail: [&str; 2]| {
            let detail = detail[usize::from(!done)];
            json!({ "id": id, "label": label, "status": status, "detail": detail })
        };
        // A part Stripe has not turned on is the seller's to do unless Stripe is still looking.
        let part = |id, label, name, on, detail| {
            let status = match self.text(name) {
                status if status == on => "ready",
                "pending" => "pending",
                _ => "needs-attention",
            };
            step(id, label, status, status == "ready", detail)
        };
        json!([
            step(
                "payout-setup",
                "Payout setup",
                onboarded,
                onboarded == "ready",
                [
                    "Payout setup is complete.",
                    "Continue the payout setup page."
                ],
            ),
            step(
                "identity-and-business",
                "Identity and business details",
                details,
                !has_open_details,
                [
                    "Verification details are being tracked.",
                    "Some verification details need attention.",
                ],
            ),
            part(
                "transfer-capability",
                "Transfers enabled",
                "transfer_capability_status",
                "active",
                [
                    "Funds can move from the platform balance.",
                    "Transfers must be enabled before payouts can be requested.",
                ],
            ),
            part(
                "payout-capability",
                "Payouts enabled",
                "payout_capability_status",
                "active",
                [
                    "Payout creation is enabled.",
                    "Payouts must be enabled before funds can be sent.",
                ],
            ),
            part(
                "payout-destination",
                "Payout destination",
                "payout_destination_status",
                "ready",
                [
                    "A payout destination is ready.",
                    "Add or confirm the payout destination.",
                ],
            ),
        ])
    }
}

pub const DAY: i64 = 86_400_000;

fn fields(object: Value) -> Map<String, Value> {
    match object {
        Value::Object(fields) => fields,
        _ => Map::new(),
    }
}

struct Group {
    id: &'static str,
    label: &'static str,
    detail: &'static str,
}

const PLATFORM_REVIEW: &str = "platform-review";

/// In the order a seller is told of them.
const GROUPS: [Group; 5] = [
    Group {
        id: "payout-account",
        label: "Payout account",
        detail: "Add or confirm the payout account before requesting payouts.",
    },
    Group {
        id: "identity-and-business",
        label: "Identity and business details",
        detail: "Review the account, identity, or business details requested during setup.",
    },
    Group {
        id: "account-agreement",
        label: "Account agreement",
        detail: "Review and accept the required account terms.",
    },
    Group {
        id: PLATFORM_REVIEW,
        label: "Platform review",
        detail: "Contact support while Chase Sets reviews the payout provider configuration.",
    },
    Group {
        id: "verification-review",
        label: "Verification review",
        detail: "Review the remaining verification details requested during setup.",
    },
];

const ACCOUNT: &[&str] = &["external_account", "bank", "payout"];
const IDENTITY: &[&str] = &[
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
];
const AGREEMENT: &[&str] = &["tos", "terms"];

fn has(text: &str, parts: &[&str]) -> bool {
    parts.iter().any(|part| text.contains(part))
}

/// `missingRequirementGroupId`, as a place in [`GROUPS`].
fn group_of(requirement: &str) -> usize {
    let requirement = requirement.to_lowercase();
    if requirement.starts_with("provider_") && requirement.ends_with("_posture") {
        3
    } else if has(&requirement, ACCOUNT) {
        0
    } else if has(&requirement, IDENTITY) {
        1
    } else if has(&requirement, AGREEMENT) {
        2
    } else {
        4
    }
}

/// `restrictedNextStep`
fn restricted(reason: &str) -> &'static str {
    let reason = reason.to_lowercase();
    if has(&reason, &["past_due"]) {
        "restricted_past_due"
    } else if has(&reason, &["review", "pending"]) {
        "restricted_review"
    } else if has(&reason, &["rejected", "fraud"]) {
        "restricted_rejected"
    } else if has(&reason, &["paused", "inactivity"]) {
        "restricted_paused"
    } else {
        "restricted"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use Readiness as Page;

    fn page(changes: Value) -> Page {
        Page::example(changes)
    }

    fn next_step(changes: Value) -> Value {
        page(changes).decision()["next_step"].take()
    }

    #[test]
    fn an_account_at_stripe_is_named_as_it_was_written_down() {
        for (reference, named, account) in [
            (json!(null), None, None),
            (json!(""), None, None),
            (json!(" "), Some(" "), None),
            (json!(" acct_1 "), Some(" acct_1 "), Some("acct_1")),
        ] {
            let read = page(json!({ "provider_reference": reference }));
            assert_eq!(read.named_account(), named, "{reference}");
            assert_eq!(read.provider_account(), account, "{reference}");
        }
    }

    #[test]
    fn a_wait_ends_to_the_second_on_a_page_and_exactly_where_stripe_was_just_asked() {
        let (changed, at) = ("2026-12-01T10:00:00.900Z", "2026-12-02T10:00:00.500Z");
        let at = milliseconds(at).unwrap();
        let of_page = page(json!({ "payout_destination_changed_at": changed }));
        let of_event = Page::recorded("acc_1", &json!({ "payoutDestinationChangedAt": changed }));
        let just_told = Page::told(json!({ "payout_destination_changed_at": changed }));
        for (read, now, is_cooling) in [
            (&of_page, at - 501, true),
            (&of_page, at, false),
            (&of_event, at, true),
            (&of_event, at + 399, true),
            (&of_event, at + 400, false),
            (&just_told, at + 399, true),
            (&just_told, at + 400, false),
        ] {
            assert_eq!(read.is_cooling(now).ok(), Some(is_cooling), "{now}");
        }
    }

    #[test]
    fn an_unknown_word_is_read_as_the_least() {
        let read = page(json!({
            "status": "READY",
            "onboarding_status": "done",
            "transfer_capability_status": "active",
            "payout_destination_status": "",
            "payout_account_dashboard": "express",
            "losses_collector": "seller",
            "missing_requirements": { "0": "bank" },
            "advisory_requirements": ["url", 5, null, ["x"], ""],
        }));
        assert_eq!(read.get("status"), "not-started");
        assert_eq!(read.get("onboarding_status"), "not-started");
        assert_eq!(read.get("transfer_capability_status"), "active");
        assert_eq!(read.get("payout_destination_status"), "missing");
        assert_eq!(read.get("payout_account_dashboard"), "express");
        assert_eq!(read.get("losses_collector"), "unknown");
        assert_eq!(read.get("missing_requirements"), &json!([]));
        assert_eq!(read.get("advisory_requirements"), &json!(["url", ""]));
    }

    #[test]
    fn requirements_are_counted_by_group_and_once_each() {
        let read = page(json!({ "missing_requirements": [
            "tos_acceptance.date",
            " external_account ",
            "external_account",
            "provider_losses_posture",
            "PERSON.id_number",
            "business_profile.url",
            "documents",
            "  ",
        ] }));
        let told: Vec<_> = read
            .groups("missing_requirements")
            .iter()
            .map(|group| {
                (
                    group["id"].as_str().unwrap().to_owned(),
                    group["count"].clone(),
                )
            })
            .collect();
        assert_eq!(
            told,
            [
                ("payout-account".to_owned(), json!(1)),
                ("identity-and-business".to_owned(), json!(2)),
                ("account-agreement".to_owned(), json!(1)),
                ("platform-review".to_owned(), json!(1)),
                ("verification-review".to_owned(), json!(1)),
            ]
        );
        assert!(read.groups("advisory_requirements").is_empty());
    }

    #[test]
    fn the_next_step_is_the_first_thing_in_the_way() {
        let open = json!([]);
        for (changes, step) in [
            (json!({}), "complete_requirements"),
            (json!({ "status": "ready" }), "none"),
            (
                json!({ "missing_requirements": ["provider_fees_posture"] }),
                "platform_review",
            ),
            (
                json!({ "missing_requirements": ["provider_fees_posture", "url"] }),
                "complete_requirements",
            ),
            (json!({ "missing_requirements": open }), "add_destination"),
            (
                json!({ "missing_requirements": [" "], "payout_destination_status": "pending" }),
                "provider_review",
            ),
            (
                json!({ "missing_requirements": open, "payout_destination_status": "ready" }),
                "none",
            ),
            (
                json!({ "status": "restricted", "disabled_reason": null }),
                "restricted",
            ),
            (
                json!({ "status": "restricted", "disabled_reason": "requirements.PAST_DUE" }),
                "restricted_past_due",
            ),
            (
                json!({ "status": "restricted", "disabled_reason": "under_review" }),
                "restricted_review",
            ),
            (
                json!({ "status": "restricted", "disabled_reason": "rejected.fraud" }),
                "restricted_rejected",
            ),
            (
                json!({ "status": "restricted", "disabled_reason": "platform_paused" }),
                "restricted_paused",
            ),
        ] {
            assert_eq!(next_step(changes.clone()), step, "{changes}");
        }
    }

    #[test]
    fn a_setup_that_waits_for_the_platform_alone_is_not_the_seller_s_to_do() {
        let may = |changes| page(changes).decision()["provider_setup_available"].clone();
        assert_eq!(may(json!({})), true);
        assert_eq!(may(json!({ "missing_requirements": [] })), true);
        assert_eq!(may(json!({ "status": "ready" })), false);
        assert_eq!(
            may(json!({ "missing_requirements": ["provider_fees_posture"] })),
            false
        );
    }

    #[test]
    fn a_setup_is_stale_after_thirty_whole_days() {
        let read = |updated_at: Value, now| {
            let page = page(json!({ "updated_at": updated_at }));
            page.with_decision(now).unwrap()["setup_stale"].clone()
        };
        // 2026-12-01T10:00:00Z, and its milliseconds do not count.
        let then = 1_796_119_200_000;
        for updated_at in ["2026-12-01T10:00:00.000Z", "2026-12-01T10:00:00.999Z"] {
            assert_eq!(read(updated_at.into(), then + 30 * DAY), false);
            assert_eq!(read(updated_at.into(), then + 30 * DAY + 1), true);
        }
        assert_eq!(read(Value::Null, then), false);
    }

    #[test]
    fn a_step_is_the_seller_s_until_stripe_has_it() {
        let statuses = |changes| -> Vec<String> {
            let steps = page(changes).steps();
            let status = |step: &Value| step["status"].as_str().unwrap().to_owned();
            steps.as_array().unwrap().iter().map(status).collect()
        };
        assert_eq!(
            statuses(json!({})),
            [
                "not-started",
                "not-started",
                "needs-attention",
                "needs-attention",
                "needs-attention"
            ]
        );
        let begun = json!({
            "onboarding_status": "pending",
            "missing_requirements": ["Terms"],
            "transfer_capability_status": "pending",
            "payout_capability_status": "active",
            "payout_destination_status": "pending",
        });
        assert_eq!(
            statuses(begun),
            ["pending", "needs-attention", "pending", "ready", "pending"]
        );
        let done = json!({
            "onboarding_status": "complete",
            "missing_requirements": ["bank"],
            "transfer_capability_status": "active",
            "payout_capability_status": "active",
            "payout_destination_status": "ready",
        });
        assert_eq!(statuses(done), ["ready"; 5]);
    }
}
