//! The texts somebody agrees to, which of them have to be agreed to now, and who did: `consent-bundle.ts`,
//! `terms-of-service-policy.ts` and `consent-bundle-acceptance.ts` of Identity. The events and the rows that say so
//! are in Identity's database.
//!
//! A text has to be agreed to once it is published as one that can be and an operator put that version in force.
//! Before that nothing is asked for, and nobody counts as having agreed.

use crate::{
    Definition, SOURCE,
    consent::{self, Authority},
};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Append, Context, Expected, Pool, Session, StoreError};
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::{Map, Value, json};
use std::ops::Deref;

/// `CONSENT_POLICY_SCHEMA_SUMMARY`
const SCHEMA: &str = "{ version: string matching /^v[1-9][0-9]*$/ }";

/// `findCurrentConsent` for a person in an account. `identity_consent_current_states` keeps one row for a person and a
/// text, whatever account it was in, so it does not say this.
const OF_A_PERSON: &str = "SELECT policy_version, recorded_at, status FROM identity_consents \
    WHERE subject_type = 'user' AND user_id = $2 AND account_id = $3 AND policy_key = $1 \
    ORDER BY recorded_at DESC, consent_id DESC LIMIT 1";
/// The same for an account.
const OF_AN_ACCOUNT: &str = "SELECT policy_version, recorded_at, status FROM identity_consent_current_states \
    WHERE subject_type = 'account' AND subject_id = $2 AND policy_key = $1";

/// A text as it is published: `PublicPolicyPublicationRecord`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Text {
    pub key: &'static str,
    /// The policy that says which version is in force.
    pub policy: &'static str,
    pub version: &'static str,
    pub href: &'static str,
    pub fingerprint: &'static str,
    /// `effectiveAt`, from when on it can be put in force.
    pub from: Option<&'static str>,
    /// `consentActivatable`
    pub is_open: bool,
}

/// A text that a person agrees to for themselves, in the account they act for. Both are needed to say whether they did.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Personal(Text);

/// A text that somebody agrees to for an account, whoever it was.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Shared(Text);

impl Deref for Personal {
    type Target = Text;

    fn deref(&self) -> &Text {
        &self.0
    }
}

impl Deref for Shared {
    type Target = Text;

    fn deref(&self) -> &Text {
        &self.0
    }
}

pub static TERMS: Personal = Personal(Text {
    key: "terms-of-service",
    policy: "identity.terms-of-service-active-version",
    version: "v3",
    href: "/terms",
    fingerprint: "sha256:5070cdb7ecd63c4db27228804d2ae3d171918bca8df4d3257208aa64f76fd496",
    from: Some("2027-01-03T06:00:00.000Z"),
    is_open: true,
});

pub static PRIVACY: Personal = Personal(Text {
    key: "privacy-policy",
    policy: "identity.privacy-policy-active-version",
    version: "v3",
    href: "/privacy",
    fingerprint: "sha256:8c9f9e468c2642f79fbace0dcd8bc05c59d8147f1bed1691ed1f280ecf788dbb",
    from: Some("2027-01-03T06:00:00.000Z"),
    is_open: true,
});

pub static SELLING: Shared = Shared(Text {
    key: "seller-agreement",
    policy: "identity.seller-agreement-active-version",
    version: "v2",
    href: "/seller-agreement",
    fingerprint: "sha256:96769382bc335291d23b36338003568dec291053513f3fecaf748a591575b9b8",
    from: Some("2027-01-03T06:00:00.000Z"),
    is_open: true,
});

pub static PAYMENTS: Shared = Shared(Text {
    key: "payments-terms",
    policy: "identity.payments-terms-active-version",
    version: "v3",
    href: "/payments-terms",
    fingerprint: "sha256:3dcb9d56e8f7a7279f367a6d222374b5ad37d8ffd1b905dd71a4d5070fd4b33e",
    from: Some("2027-01-03T06:00:00.000Z"),
    is_open: true,
});

/// `IDENTITY_CONSENT_POLICY_KEYS`
pub static TEXTS: [&Text; 4] = [&TERMS.0, &PRIVACY.0, &SELLING.0, &PAYMENTS.0];

/// What a new person agrees to, in the order they are asked: the bundle `registration`.
pub static REGISTRATION: [&Text; 2] = [&TERMS.0, &PRIVACY.0];

/// What is agreed to for an account that sells: the bundle `seller-onboarding`.
pub static ONBOARDING: [&Text; 2] = [&SELLING.0, &PAYMENTS.0];

/// What is so of a text now: `ConsentBundleMemberOutcome`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Standing {
    /// It is published as one that nobody can agree to. What is in force of it is not even read.
    Closed,
    /// No version of it is in force.
    Inactive(Guard),
    /// The published version is in force, so it has to be agreed to.
    Required(Guard),
    /// Another version is in force than the published one, or nobody can read which.
    Unresolved,
}

/// Where the history ended that says what is in force of a text: `ConsentActivationGuardBinding`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Guard {
    stream: String,
    version: i64,
}

impl Guard {
    /// Stores nothing, and lets what is appended beside it only be stored while that is still so.
    pub fn append<'a>(&'a self, context: &'a Context) -> Append<'a> {
        Append {
            stream: &self.stream,
            expected: Expected::Version(self.version),
            context,
            events: &[],
        }
    }
}

impl Text {
    pub fn of(key: &str) -> Option<&'static Self> {
        TEXTS.into_iter().find(|text| text.key == key)
    }

    /// `identityConsentActiveVersionPolicyFor`
    pub fn definition(&self) -> Definition {
        Definition {
            context: "identity",
            key: self.policy,
            schema: SCHEMA,
            source: SOURCE,
        }
    }

    /// When it can be put in force from, in milliseconds. None where that is not said as `isPublicPolicyEffectiveAt`
    /// has it, and then it cannot be at all.
    pub fn starts(&self) -> Option<i64> {
        let from = self.from?;
        let Parsed::Ms(at) = time::parse(from) else {
            return None;
        };
        let is_said = |told: String| from == told || from == told.replace(".000Z", "Z");
        time::iso(at).is_some_and(is_said).then_some(at)
    }

    pub async fn standing(&self, session: &mut Session) -> Result<Standing, StoreError> {
        if !self.is_open {
            return Ok(Standing::Closed);
        }
        match Authority::read(session, self.policy).await {
            Ok(known) => Ok(self.standing_by(known.as_ref())),
            Err(StoreError::TooLong) => Ok(Standing::Unresolved),
            Err(error) => Err(error),
        }
    }

    /// The same by what was read already, which is nothing where the history can not be read.
    pub fn standing_by(&self, known: Option<&Authority>) -> Standing {
        if !self.is_open {
            return Standing::Closed;
        }
        let Some(known) = known else {
            return Standing::Unresolved;
        };
        let guard = Guard {
            stream: consent::stream(self.policy),
            version: known.version,
        };
        match known.active.as_deref() {
            None => Standing::Inactive(guard),
            Some(version) if version == self.version => Standing::Required(guard),
            Some(_) => Standing::Unresolved,
        }
    }

    async fn last(
        &self,
        identity: &Pool,
        standing: Standing,
        (sql, whom): (&str, &[&str]),
    ) -> Result<Acceptance, Failed> {
        let of = std::iter::once(&self.key).chain(whom);
        let of: Vec<Bind> = of.map(|text| Bind::Text(text)).collect();
        let last = rows::all(identity, sql, &of).await?.pop();
        Ok(Acceptance {
            text: *self,
            standing,
            last,
        })
    }
}

impl Personal {
    /// `resolveConsentPolicyAcceptanceStatus`: whether this person agreed to what has to be agreed to now, in this
    /// account.
    pub async fn acceptance(
        &self,
        identity: &Pool,
        user: &str,
        account: &str,
    ) -> Result<Acceptance, Failed> {
        let standing = self.standing(&mut identity.session().await?).await?;
        let whom = (OF_A_PERSON, &[user, account][..]);
        self.last(identity, standing, whom).await
    }
}

impl Shared {
    /// The same for an account, for which anybody who may can have agreed.
    pub async fn acceptance(&self, identity: &Pool, account: &str) -> Result<Acceptance, Failed> {
        let standing = self.standing(&mut identity.session().await?).await?;
        self.acceptance_by(identity, standing, account).await
    }

    /// The same once it is known what is in force.
    pub async fn acceptance_by(
        &self,
        identity: &Pool,
        standing: Standing,
        account: &str,
    ) -> Result<Acceptance, Failed> {
        self.last(identity, standing, (OF_AN_ACCOUNT, &[account]))
            .await
    }
}

/// What has to be agreed to of a text, and what was agreed to last.
#[derive(Clone, Debug)]
pub struct Acceptance {
    text: Text,
    pub standing: Standing,
    last: Option<Map<String, Value>>,
}

impl Acceptance {
    pub fn is_required(&self) -> bool {
        matches!(self.standing, Standing::Required(_))
    }

    /// Only the version that is asked for now counts, and only until it is taken back.
    pub fn is_given(&self) -> bool {
        let is = |name: &str, wanted: &str| {
            let told = self.last.as_ref().and_then(|last| last.get(name));
            told.and_then(Value::as_str) == Some(wanted)
        };
        self.is_required() && is("status", "recorded") && is("policy_version", self.text.version)
    }

    /// `ConsentPolicyAcceptanceStatus`
    pub fn told(&self) -> Value {
        let last = |name: &str| self.last.as_ref().and_then(|last| last.get(name)).cloned();
        let required = if self.is_required() {
            self.text.version
        } else {
            ""
        };
        json!({
            "policyKey": self.text.key,
            "requiredVersion": required,
            "accepted": self.is_given(),
            "acceptedVersion": last("policy_version"),
            "acceptedAt": last("recorded_at"),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const OPEN: Text = Text {
        is_open: true,
        version: "v3",
        ..TERMS.0
    };
    const CLOSED: Text = Text {
        is_open: false,
        ..OPEN
    };

    fn in_force(version: Option<&str>) -> Authority {
        let mut known = Authority::default();
        known.active = version.map(str::to_owned);
        known.version = 2;
        known
    }

    #[test]
    fn a_text_is_asked_for_once_its_published_version_is_in_force() {
        let guard = Guard {
            stream: "platform-policy.consent-activation-authority-identity.terms-of-service-active-version".into(),
            version: 2,
        };
        let of = |text: Text, version| text.standing_by(Some(&in_force(version)));
        assert_eq!(of(OPEN, None), Standing::Inactive(guard.clone()));
        assert_eq!(of(OPEN, Some("v3")), Standing::Required(guard));
        for other in ["v2", "v4"] {
            assert_eq!(of(OPEN, Some(other)), Standing::Unresolved);
        }
        assert_eq!(OPEN.standing_by(None), Standing::Unresolved);
        for version in [None, Some("v3")] {
            assert_eq!(of(CLOSED, version), Standing::Closed);
        }
        assert_eq!(CLOSED.standing_by(None), Standing::Closed);
    }

    #[test]
    fn only_what_is_asked_for_now_counts_as_agreed_to() {
        let given = |version: Option<&str>, last: Option<(&str, &str)>| {
            let last = last.map(|(version, status)| {
                let last =
                    json!({ "policy_version": version, "recorded_at": "at", "status": status });
                last.as_object().unwrap().clone()
            });
            Acceptance {
                text: OPEN,
                standing: OPEN.standing_by(Some(&in_force(version))),
                last,
            }
        };
        let now = Some("v3");
        for (version, last, is_given) in [
            (now, Some(("v3", "recorded")), true),
            (now, Some(("v3", "withdrawn")), false),
            (now, Some(("v2", "recorded")), false),
            (now, None, false),
            (None, Some(("v3", "recorded")), false),
            (Some("v2"), Some(("v2", "recorded")), false),
            (Some("v2"), Some(("v3", "recorded")), false),
        ] {
            assert_eq!(
                given(version, last).is_given(),
                is_given,
                "{version:?} {last:?}"
            );
        }
        assert_eq!(
            given(now, Some(("v2", "recorded"))).told().to_string(),
            r#"{"policyKey":"terms-of-service","requiredVersion":"v3","accepted":false,"acceptedVersion":"v2","acceptedAt":"at"}"#
        );
        assert_eq!(
            given(None, None).told().to_string(),
            r#"{"policyKey":"terms-of-service","requiredVersion":"","accepted":false,"acceptedVersion":null,"acceptedAt":null}"#
        );
    }

    #[test]
    fn a_text_says_when_it_can_be_put_in_force() {
        let from = |from| Text { from, ..OPEN }.starts();
        let at = Some(1_798_956_000_000);
        for said in ["2027-01-03T06:00:00.000Z", "2027-01-03T06:00:00Z"] {
            assert_eq!(from(Some(said)), at, "{said}");
        }
        for other in [
            "not-a-date",
            "2026-02-30T00:00:00.000Z",
            "2027-01-03",
            "2027-01-03T06:00:00.00Z",
            "2027-01-03T07:00:00+01:00",
        ] {
            assert_eq!(from(Some(other)), None, "{other}");
        }
        assert_eq!(from(None), None);
        for text in TEXTS {
            assert!(text.starts().is_some(), "{}", text.key);
        }
    }

    #[test]
    fn a_text_is_found_by_its_key() {
        for text in TEXTS {
            assert_eq!(Text::of(text.key), Some(text));
            assert_eq!(text.policy, format!("identity.{}-active-version", text.key));
        }
        assert_eq!(Text::of("agent-connector-terms"), None);
    }
}
