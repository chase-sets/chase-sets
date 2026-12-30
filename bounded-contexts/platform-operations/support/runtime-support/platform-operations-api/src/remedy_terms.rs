//! What a remedy is made of, and what a proposal of one leads to: `normalizeSupportRequestRemedyAuthorizedV1` of
//! `platform-coverage-facts.ts` with the values of `platform-coverage.ts`, and `evaluatePlatformRemedyProposal` of
//! `support-requests/api/runtime.ts`.

use crate::{
    decisions::money,
    remedy_policy::{Authority, Policy, TRIGGERS, signed},
    saying::Stop,
    steps::check,
};
use chase_sets_api_mounts::Failed;
use chase_sets_projection_runner::{js, time};
use chase_sets_support_request_page_runner::deadlines::cents;
use serde_json::{Value, json};

pub const NOT_ELIGIBLE: &str = "The selected reason is not eligible for platform funding.";
pub const WHO_PAYS: &str = "Say who pays for the remedy: the seller, Chase Sets, or both.";
pub const OTHER_PAYS: &str = "Who pays for the remedy does not match the amounts entered.";
pub const NO_SPLIT: &str = "Split funding is not allowed by the active policy.";
pub const NO_TRIGGER: &str = "The selected refund trigger is not allowed by the active policy.";
pub const OTHER_AMOUNT: &str = "Proposed remedy amount must match the decided refund amount.";
pub const MAY_NOT_KEEP: &str = "This remedy requires return-override authority.";
pub const NO_EXCEPTION: &str = "A policy-approved return exception reason is required.";
pub const NO_CURRENCY: &str = "Platform-coverage currency must be a three-letter code.";
pub const NO_MONEY: &str = "Money amount must be a non-negative decimal at or below 9999999999.99.";
pub const TOO_MUCH: &str = "Money cents must be between 0 and 999999999999.";
pub const NOTHING: &str = "Buyer remedy amount must be a positive monetary amount.";
pub const TWO_CURRENCIES: &str =
    "Liability allocation currency must match the authorized remedy currency.";
pub const OTHER_SUM: &str =
    "Liability allocation components must sum exactly to the authorized remedy amount.";
pub const NEEDS_COVERAGE: &str = "A platform-funded remedy fact requires a coverageId.";
pub const NO_COVERAGE: &str = "A seller-funded remedy fact must not carry a coverageId.";
pub const NO_REASON: &str = "Platform-coverage fact requires a reason code.";

pub const SELLER: &str = "seller-funded";
const PLATFORM: &str = "platform-funded";
const SPLIT: &str = "split";
pub const KEEP: &str = "no-return";
const TO_PLATFORM: &str = "return-to-platform";
/// `buyerRemedyKinds`
pub const KINDS: [&str; 2] = ["full-refund", "partial-refund"];
/// `returnDirectives`
pub const DIRECTIVES: [&str; 3] = ["return-to-seller", TO_PLATFORM, KEEP];
/// `liabilityFundingKinds`
pub const FUNDINGS: [&str; 3] = [SELLER, PLATFORM, SPLIT];
const HOUR: i64 = 60 * 60 * 1000;

/// What somebody asks for, as they wrote it: `PlatformRemedyTermsInput`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Terms {
    pub kind: String,
    pub amount: String,
    pub currency: String,
    pub seller: String,
    pub platform: String,
    pub funding_currency: String,
    /// Who pays, as it is said. The amounts tell it too.
    pub funding: String,
    pub directive: String,
    pub trigger: String,
    pub reason: String,
    pub exception: Option<String>,
}

/// The names a remedy goes by once it is proposed.
#[derive(Clone, Copy, Debug)]
pub struct Named<'a> {
    pub request: &'a str,
    pub remedy: &'a str,
    pub coverage: Option<&'a str>,
    pub key: &'a str,
}

/// `normalizePlatformCoverageCurrencyCode`
fn currency(code: &str) -> Result<String, Stop> {
    let code = js::trim(code).to_lowercase();
    let is_code = code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_lowercase());
    check(is_code, NO_CURRENCY)?;
    Ok(code)
}

/// `moneyToCents`
fn whole(amount: &str) -> Result<i64, Stop> {
    cents(amount).ok_or(Stop::Refused(NO_MONEY))
}

fn known(names: &[&str], name: &str, what: &str) -> Result<(), Stop> {
    match names.contains(&name) {
        true => Ok(()),
        false => Err(Stop::Told(format!("Unknown {what}: {name}"))),
    }
}

impl Terms {
    /// Whether the platform pays a part, as it is said.
    pub fn is_covered(&self) -> bool {
        self.funding != SELLER
    }

    /// `normalizeLiabilityAllocation`: the currency, what the seller and the platform pay, and what that is called.
    fn allocated(&self) -> Result<(String, [i64; 2], &'static str), Stop> {
        let code = currency(&self.funding_currency)?;
        let [seller, platform] = [whole(&self.seller)?, whole(&self.platform)?];
        let funding = match (seller, platform) {
            (_, 0) => SELLER,
            (0, _) => PLATFORM,
            _ => SPLIT,
        };
        Ok((code, [seller, platform], funding))
    }

    /// `assertRemedyFundingKind`: who pays is one of the three, and is who the amounts say.
    fn is_paid_as_said(&self) -> Result<(), Stop> {
        check(FUNDINGS.contains(&&*self.funding), WHO_PAYS)?;
        let (_, _, funding) = self.allocated()?;
        check(funding == self.funding, OTHER_PAYS)
    }

    /// `normalizeRemedyAuthorization`: the terms as every context reads them.
    pub fn fact(&self, named: Named<'_>, version: &str, at: &str) -> Result<Value, Stop> {
        known(&KINDS, &self.kind, "buyer remedy kind")?;
        let code = currency(&self.currency)?;
        let amount = whole(&self.amount)?;
        check(amount > 0, NOTHING)?;
        let (funding_code, [seller, platform], funding) = self.allocated()?;
        check(funding_code == code, TWO_CURRENCIES)?;
        check(seller + platform <= 999_999_999_999, TOO_MUCH)?;
        check(seller + platform == amount, OTHER_SUM)?;
        check(
            funding == SELLER || named.coverage.is_some(),
            NEEDS_COVERAGE,
        )?;
        check(funding != SELLER || named.coverage.is_none(), NO_COVERAGE)?;
        let said = &*self.funding;
        if FUNDINGS.contains(&said) && said != funding {
            return Err(Stop::Told(format!(
                "Liability allocation fundingKind '{said}' disagrees with its components ('{funding}')."
            )));
        }
        known(&DIRECTIVES, &self.directive, "return directive")?;
        known(&TRIGGERS, &self.trigger, "refund trigger")?;
        let reason = js::trim(&self.reason);
        check(!reason.is_empty(), NO_REASON)?;
        Ok(json!({
            "factSchemaVersion": 1,
            "supportRequestId": named.request,
            "remedyId": named.remedy,
            "idempotencyKey": named.key,
            "causationId": null,
            "policyVersion": version,
            "occurredAt": at,
            "coverageId": named.coverage,
            "remedy": { "kind": self.kind, "amount": money(amount), "currencyCode": code },
            "allocation": {
                "sellerFundedAmount": money(seller),
                "platformFundedAmount": money(platform),
                "currencyCode": code,
                "fundingKind": funding,
            },
            "returnDirective": self.directive,
            "refundTrigger": self.trigger,
            "reasonCode": reason,
        }))
    }
}

/// What a proposal would lead to: `PlatformRemedyProposalPreview`.
#[derive(Clone, Debug, PartialEq)]
pub struct Outlook {
    /// How long the platform's part is kept for it.
    pub expires: Option<String>,
    pub approvals: i64,
    pub needs_elevated: bool,
    /// Whether the buyer keeps what a return is usual for.
    pub is_exception: bool,
}

impl Outlook {
    /// `evaluatePlatformRemedyProposal`, once there is a decision with an amount.
    pub fn of(
        terms: &Terms,
        decided: &str,
        policy: &Policy,
        may: impl Fn(&str) -> bool,
        request: &str,
        at: &str,
        now: i64,
    ) -> Result<Self, Stop> {
        let authority = Authority::strongest(&may);
        check(policy.reasons.contains(&terms.reason), NOT_ELIGIBLE)?;
        terms.is_paid_as_said()?;
        let is_split = terms.funding == SPLIT;
        check(!is_split || policy.may_split, NO_SPLIT)?;
        check(policy.triggers.contains(&terms.trigger), NO_TRIGGER)?;
        let amount = signed(&terms.amount)?;
        check(amount == signed(decided)?, OTHER_AMOUNT)?;
        policy.allows(authority, &terms.amount, decided)?;
        let named = Named {
            request,
            remedy: "rmd_preview",
            coverage: terms.is_covered().then_some("cov_preview"),
            key: "preview",
        };
        terms.fact(named, &policy.version, at)?;
        let is_exception = terms.directive == KEEP && policy.needs_return.is_reached(amount)?;
        if is_exception {
            check(may(crate::remedy_policy::OVERRIDE_RETURN), MAY_NOT_KEEP)?;
            let reason = terms.exception.as_deref().unwrap_or_default();
            let is_known = policy.exceptions.iter().any(|known| known == reason);
            check(is_known, NO_EXCEPTION)?;
        }
        let needs_two =
            policy.needs_two.is_reached(amount)? || (is_split && policy.split_needs_two);
        let needs_elevated = is_split || policy.most(Authority::Approve).is_passed(amount)?;
        let expires = terms
            .is_covered()
            .then(|| time::iso(now + policy.hours * HOUR));
        let expires = expires.map(|at| at.ok_or_else(|| Failed("no time is so late".into())));
        Ok(Self {
            expires: expires.transpose()?,
            approvals: if needs_two { 2 } else { 1 },
            needs_elevated,
            is_exception,
        })
    }

    /// As whoever proposes it reads it.
    pub fn told(&self, terms: &Terms, version: &str) -> Value {
        let label = match &*terms.directive {
            KEEP => "not-applicable",
            TO_PLATFORM => "platform",
            _ if terms.is_covered() => "platform",
            _ => "seller",
        };
        let Terms {
            kind,
            amount,
            currency,
            seller,
            platform,
            funding_currency,
            ..
        } = terms;
        json!({
            "customerOutcome": format!("{amount} {currency} {kind}"),
            "sellerImpact": format!("{seller} {funding_currency}"),
            "protectionReserveImpact": format!("{platform} {funding_currency}"),
            "returnLabelCostPayer": label,
            "refundTrigger": terms.trigger,
            "reservationExpiresAt": self.expires,
            "requiredApprovalCount": self.approvals,
            "requiresElevatedApproval": self.needs_elevated,
            "returnOverrideRequired": self.is_exception,
            "policyVersion": version,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remedy_policy::{self, APPROVE_ELEVATED, OVERRIDE_RETURN, PROPOSE};

    const AT: &str = "2026-12-30T10:00:00.000Z";
    const NOW: i64 = 1_798_624_800_000;

    fn terms(amount: &str, seller: &str, platform: &str, funding: &str) -> Terms {
        Terms {
            kind: "full-refund".into(),
            amount: amount.into(),
            currency: " USD ".into(),
            seller: seller.into(),
            platform: platform.into(),
            funding_currency: "usd".into(),
            funding: funding.into(),
            directive: KEEP.into(),
            trigger: "immediate".into(),
            reason: "carrier-exception".into(),
            exception: None,
        }
    }

    fn looked(terms: &Terms, decided: &str, may: &[&str]) -> Result<Outlook, Stop> {
        let policy = remedy_policy::decode(&remedy_policy::launch(), "v".into()).unwrap();
        let may = |permission: &str| may.contains(&permission);
        Outlook::of(terms, decided, &policy, may, "sup_1", AT, NOW)
    }

    fn told<T: std::fmt::Debug>(result: Result<T, Stop>) -> String {
        match result.unwrap_err() {
            Stop::Refused(message) => message.into(),
            Stop::Told(message) => message,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn terms_are_written_down_the_way_every_context_reads_them() {
        let named = Named {
            request: "sup_1",
            remedy: "rmd_1",
            coverage: Some("cov_1"),
            key: "key:acc_1",
        };
        let fact = terms("20", " 7.5 ", "12.50", "split").fact(named, "v", AT);
        assert_eq!(
            fact.unwrap(),
            json!({
                "factSchemaVersion": 1,
                "supportRequestId": "sup_1",
                "remedyId": "rmd_1",
                "idempotencyKey": "key:acc_1",
                "causationId": null,
                "policyVersion": "v",
                "occurredAt": AT,
                "coverageId": "cov_1",
                "remedy": { "kind": "full-refund", "amount": "20.00", "currencyCode": "usd" },
                "allocation": {
                    "sellerFundedAmount": "7.50",
                    "platformFundedAmount": "12.50",
                    "currencyCode": "usd",
                    "fundingKind": "split",
                },
                "returnDirective": KEEP,
                "refundTrigger": "immediate",
                "reasonCode": "carrier-exception",
            })
        );
    }

    #[test]
    fn terms_that_do_not_add_up_are_refused_in_turn() {
        let good = || terms("20.00", "7.50", "12.50", "split");
        let all = "9999999999.99";
        for (change, coverage, message) in [
            (
                Terms {
                    kind: "gift".into(),
                    currency: "x".into(),
                    ..good()
                },
                Some("cov_1"),
                "Unknown buyer remedy kind: gift",
            ),
            (
                Terms {
                    currency: "us".into(),
                    amount: "x".into(),
                    ..good()
                },
                None,
                NO_CURRENCY,
            ),
            (
                Terms {
                    amount: "-1".into(),
                    ..good()
                },
                None,
                NO_MONEY,
            ),
            (
                Terms {
                    amount: "0.00".into(),
                    funding_currency: "x".into(),
                    ..good()
                },
                None,
                NOTHING,
            ),
            (
                Terms {
                    funding_currency: "".into(),
                    seller: "x".into(),
                    ..good()
                },
                None,
                NO_CURRENCY,
            ),
            (
                Terms {
                    platform: "1.234".into(),
                    funding_currency: "eur".into(),
                    ..good()
                },
                None,
                NO_MONEY,
            ),
            (
                Terms {
                    funding_currency: "eur".into(),
                    seller: "1".into(),
                    ..good()
                },
                None,
                TWO_CURRENCIES,
            ),
            (
                Terms {
                    seller: all.into(),
                    platform: all.into(),
                    ..good()
                },
                None,
                TOO_MUCH,
            ),
            (
                Terms {
                    seller: "7.49".into(),
                    ..good()
                },
                None,
                OTHER_SUM,
            ),
            (good(), None, NEEDS_COVERAGE),
            (terms("20", "20", "0", ""), Some("cov_1"), NO_COVERAGE),
            (
                terms("20", "0", "20", "split"),
                Some("cov_1"),
                "Liability allocation fundingKind 'split' disagrees with its components ('platform-funded').",
            ),
            (
                Terms {
                    directive: "keep".into(),
                    trigger: "x".into(),
                    ..good()
                },
                Some("cov_1"),
                "Unknown return directive: keep",
            ),
            (
                Terms {
                    trigger: "later".into(),
                    reason: "".into(),
                    ..good()
                },
                Some("cov_1"),
                "Unknown refund trigger: later",
            ),
            (
                Terms {
                    reason: "  ".into(),
                    ..good()
                },
                Some("cov_1"),
                NO_REASON,
            ),
        ] {
            let named = Named {
                request: "sup_1",
                remedy: "rmd_1",
                coverage,
                key: "key",
            };
            assert_eq!(told(change.fact(named, "v", AT)), message);
        }
    }

    #[test]
    fn a_larger_or_shared_remedy_needs_more_people() {
        let expires = Some("2026-12-31T10:00:00.000Z".to_owned());
        let sell = |amount: &str| terms(amount, amount, "0", SELLER);
        for (terms, approvals, needs_elevated, expires) in [
            (sell("250.00"), 1, false, None),
            (sell("250.01"), 1, true, None),
            (terms("20", "0", "20", PLATFORM), 1, false, expires.clone()),
            (terms("20", "7.50", "12.50", SPLIT), 2, true, expires),
            (
                Terms {
                    directive: "return-to-seller".into(),
                    ..sell("500")
                },
                2,
                true,
                None,
            ),
        ] {
            let outlook = looked(&terms, &terms.amount, &[PROPOSE]).unwrap();
            let wanted = Outlook {
                expires,
                approvals,
                needs_elevated,
                is_exception: false,
            };
            assert_eq!(outlook, wanted, "{terms:?}");
        }
    }

    #[test]
    fn a_proposal_is_refused_in_the_order_of_the_policy() {
        let good = || terms("600.00", "600.00", "0", SELLER);
        let all = &[PROPOSE, OVERRIDE_RETURN][..];
        let odd = |reason: &str| Terms {
            exception: Some(reason.into()),
            ..good()
        };
        for (terms, decided, may, message) in [
            (
                Terms {
                    reason: " carrier-exception".into(),
                    trigger: "x".into(),
                    ..good()
                },
                "600",
                all,
                NOT_ELIGIBLE,
            ),
            (terms("x", "x", "0", "nobody"), "600", all, WHO_PAYS),
            (
                Terms {
                    funding_currency: "us".into(),
                    seller: "x".into(),
                    ..good()
                },
                "600",
                all,
                NO_CURRENCY,
            ),
            (terms("x", "1", "x", SELLER), "600", all, NO_MONEY),
            (terms("x", "0", "600", SELLER), "600", all, OTHER_PAYS),
            (terms("x", "600", "0", SPLIT), "600", all, OTHER_PAYS),
            (
                Terms {
                    trigger: "x".into(),
                    amount: "x".into(),
                    ..good()
                },
                "600",
                all,
                NO_TRIGGER,
            ),
            (
                Terms {
                    amount: "x".into(),
                    ..good()
                },
                "600",
                all,
                remedy_policy::NO_SIGNED_AMOUNT,
            ),
            (good(), "600.01", all, OTHER_AMOUNT),
            (
                Terms {
                    amount: "-1".into(),
                    ..good()
                },
                "-1.00",
                all,
                remedy_policy::NO_AMOUNT,
            ),
            (
                terms("1000.01", "1000.01", "0", SELLER),
                "1000.01",
                all,
                "Remedy amount exceeds the propose amount limit.",
            ),
            (
                terms("5000.01", "1", "0", SELLER),
                "5000.01",
                &[PROPOSE, APPROVE_ELEVATED],
                "Remedy amount exceeds the approveElevated amount limit.",
            ),
            (
                Terms {
                    seller: "1".into(),
                    ..good()
                },
                "600",
                all,
                OTHER_SUM,
            ),
            (odd("unsafe-return"), "600", &[PROPOSE], MAY_NOT_KEEP),
            (good(), "600", all, NO_EXCEPTION),
            (odd("because"), "600", all, NO_EXCEPTION),
        ] {
            assert_eq!(told(looked(&terms, decided, may)), message, "{terms:?}");
        }
        assert!(
            looked(&odd("unsafe-return"), "600", all)
                .unwrap()
                .is_exception
        );
    }

    #[test]
    fn a_label_is_paid_by_the_platform_where_it_pays_a_part_or_gets_the_goods() {
        for (funding, directive, payer) in [
            (SELLER, KEEP, "not-applicable"),
            (SELLER, "return-to-seller", "seller"),
            (SELLER, TO_PLATFORM, "platform"),
            (PLATFORM, "return-to-seller", "platform"),
            (SPLIT, KEEP, "not-applicable"),
        ] {
            let terms = Terms {
                directive: directive.into(),
                ..terms("20", "7.5", "12.50", funding)
            };
            let outlook = Outlook {
                expires: None,
                approvals: 1,
                needs_elevated: false,
                is_exception: false,
            };
            let told = outlook.told(&terms, "v");
            assert_eq!(told["returnLabelCostPayer"], payer, "{funding} {directive}");
            assert_eq!(told["customerOutcome"], "20  USD  full-refund");
            assert_eq!(told["sellerImpact"], "7.5 usd");
        }
    }
}
