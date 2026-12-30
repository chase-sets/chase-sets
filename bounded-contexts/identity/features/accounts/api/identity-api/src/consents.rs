//! What a user has agreed to: `consents/api/route.ts`, `consents/read-model/queries.ts` and
//! `consents/domain/`.

use crate::{
    list::{List, asked},
    owners::{Asker, Invalid, Refused, WITHDRAWN, event},
};
use chase_sets_api_mounts::{Answer, Caller, Failed, Query};
use chase_sets_event_store::{NewEvent, Pool};
use chase_sets_projection_runner::time;
use serde_json::{Map, Value};

pub const RECORDED: &str = "identity.consent.recorded";
/// What a consent says for as long as there is one.
const FIELDS: [&str; 6] = [
    "consentId",
    "subjectType",
    "userId",
    "accountId",
    "policyKey",
    "policyVersion",
];
/// `sharedUserIds` and `sharedAccountIds`: they stand for nobody who could agree to anything.
const SHARED_USERS: [&str; 2] = ["usr_guest_checkout", "usr_identity_system"];
const SHARED_ACCOUNT: &str = "acc_identity_system";

pub const CONSENTS: List = List {
    columns: "consent_id, subject_type, user_id, account_id, policy_key, policy_version, status, recorded_at, \
        withdrawn_at, updated_at, \
        EXISTS ( \
            SELECT 1 FROM identity_consent_current_states c \
            WHERE c.subject_type = h.subject_type \
                AND c.subject_id = CASE WHEN h.subject_type = 'user' THEN h.user_id ELSE h.account_id END \
                AND c.policy_key = h.policy_key AND c.consent_id = h.consent_id \
        ) AS is_current",
    from: "identity_consents h",
    status: "status",
    searched: &["policy_key", "policy_version", "subject_type"],
    order: "recorded_at DESC",
};

/// What the caller's user agreed to for themselves, under any account, and for the caller's account.
const OWN: &str = "((subject_type = 'user' AND user_id = $1) \
    OR (subject_type = 'account' AND user_id = $1 AND account_id = $2))";

/// `GET /consents`
pub async fn all(db: &Pool, caller: &Caller, query: &Query) -> Result<Answer, Failed> {
    let of = [caller.user_id.as_str(), caller.account_id.as_str()];
    CONSENTS
        .page(db, query, Some((OWN, &of)), asked(query, "search"))
        .await
}

/// Whom or what a consent is for, which of the two that is first, and to which policy. Only one of them counts
/// at a time. None where that is not said.
pub fn about(recorded: &Value) -> Option<[&str; 3]> {
    let sort = recorded["subjectType"].as_str()?;
    let subject = match sort {
        "user" => &recorded["userId"],
        "account" => &recorded["accountId"],
        _ => return None,
    };
    Some([sort, subject.as_str()?, recorded["policyKey"].as_str()?])
}

/// A consent, as its stream says: `evolveConsent`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Consent {
    /// `FIELDS`, once it is recorded.
    told: Option<[Value; 6]>,
    is_withdrawn: bool,
}

impl Consent {
    /// What takes one back says once more what it is about.
    pub fn take(&mut self, id: &str, kind: &str, payload: &Value) -> Result<(), Invalid> {
        let told = Some(FIELDS.map(|name| payload[name].clone()));
        match kind {
            RECORDED if self.told.is_none() && payload["consentId"] == id => self.told = told,
            WITHDRAWN if self.told == told && !self.is_withdrawn => self.is_withdrawn = true,
            _ => return Err(Invalid),
        }
        Ok(())
    }

    pub fn status(&self) -> &'static str {
        match (&self.told, self.is_withdrawn) {
            (None, _) => "unrecorded",
            (_, false) => "recorded",
            (_, true) => "withdrawn",
        }
    }

    /// Whether it is one the caller may take back or ask about: `assertOwnerAuthorization`. One for an account
    /// is for who gave it, while they still manage that account.
    pub fn is_of(&self, caller: &Caller, is_admin: bool) -> bool {
        let Some([_, sort, user, account, ..]) = &self.told else {
            return false;
        };
        let manages = || {
            let is_theirs = *account == caller.account_id;
            let may = |permission| caller.may(permission);
            is_theirs && (is_admin || may("accounts.manage") || may("security.manage"))
        };
        *user == caller.user_id && (sort != "account" || manages())
    }

    /// `WithdrawConsent`, behind `assertConsentCommandAuthorization`: only from the account it was given in.
    pub fn withdrawn(&self, asker: Asker<'_>) -> Result<Option<NewEvent>, Refused> {
        let told = self.told.as_ref().ok_or(Refused::State)?;
        let [_, sort, user, account, ..] = told;
        let is_shared =
            SHARED_USERS.iter().any(|shared| user == shared) || account == SHARED_ACCOUNT;
        let is_from_here = account == asker.account || (sort == "user" && account.is_null());
        if is_shared || user != asker.user || !is_from_here {
            return Err(Refused::Unsure);
        }
        if self.is_withdrawn {
            return Ok(None);
        }
        let said = FIELDS.into_iter().map(str::to_owned);
        let mut payload: Map<String, Value> = said.zip(told.iter().cloned()).collect();
        let at = time::iso(asker.now).ok_or(Refused::State)?;
        payload.insert("withdrawnAt".into(), at.into());
        Ok(Some(event(WITHDRAWN, payload.into())))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn recorded(sort: &str, user: &str, account: Value) -> Value {
        json!({
            "consentId": "cns_1",
            "subjectType": sort,
            "userId": user,
            "accountId": account,
            "policyKey": "terms-of-service",
            "policyVersion": "3",
            "recordedAt": "2026-12-28T00:00:00.000Z",
        })
    }

    fn consent(sort: &str, user: &str, account: Value) -> Consent {
        let mut consent = Consent::default();
        let payload = recorded(sort, user, account);
        consent.take("cns_1", RECORDED, &payload).unwrap();
        consent
    }

    /// By the user and the account they act in, at 2026-12-28T00:00:00Z.
    fn withdrawn(consent: &Consent) -> Result<Option<Value>, Refused> {
        let change = consent.withdrawn(Asker {
            user: "usr_1",
            account: "acc_1",
            role: "viewer",
            now: 1_798_416_000_000,
        })?;
        assert!(change.iter().all(|event| event.kind == WITHDRAWN));
        Ok(change.map(|event| event.payload))
    }

    #[test]
    fn a_consent_is_taken_back_once_and_says_what_it_was() {
        let mut consent = consent("user", "usr_1", json!("acc_1"));
        assert_eq!(consent.status(), "recorded");
        let payload = withdrawn(&consent).unwrap().unwrap();
        assert_eq!(
            payload.to_string(),
            r#"{"consentId":"cns_1","subjectType":"user","userId":"usr_1","accountId":"acc_1","policyKey":"terms-of-service","policyVersion":"3","withdrawnAt":"2026-12-28T00:00:00.000Z"}"#
        );
        let mut other = payload.clone();
        other["policyVersion"] = "4".into();
        assert_eq!(consent.take("cns_1", WITHDRAWN, &other), Err(Invalid));
        consent.take("cns_1", WITHDRAWN, &payload).unwrap();
        assert_eq!(consent.status(), "withdrawn");
        assert_eq!(withdrawn(&consent), Ok(None));
        assert_eq!(consent.take("cns_1", WITHDRAWN, &payload), Err(Invalid));
    }

    #[test]
    fn a_history_no_consent_has_decides_nothing() {
        let payload = recorded("user", "usr_1", Value::Null);
        let mut consent = Consent::default();
        assert_eq!(consent.status(), "unrecorded");
        assert_eq!(withdrawn(&consent), Err(Refused::State));
        assert_eq!(consent.take("cns_1", WITHDRAWN, &payload), Err(Invalid));
        assert_eq!(consent.take("cns_2", RECORDED, &payload), Err(Invalid));
        consent.take("cns_1", RECORDED, &payload).unwrap();
        assert_eq!(consent.take("cns_1", RECORDED, &payload), Err(Invalid));
    }

    #[test]
    fn a_consent_is_taken_back_from_the_account_it_was_given_in() {
        for (sort, user, account, is_done) in [
            ("user", "usr_1", Value::Null, true),
            ("user", "usr_1", json!("acc_1"), true),
            ("account", "usr_1", json!("acc_1"), true),
            ("user", "usr_1", json!("acc_2"), false),
            ("user", "usr_2", json!("acc_1"), false),
            ("account", "usr_1", json!("acc_2"), false),
            ("account", "usr_1", Value::Null, false),
            ("user", "usr_1", json!("acc_identity_system"), false),
        ] {
            let told = withdrawn(&consent(sort, user, account));
            assert_eq!(told.is_ok(), is_done, "{sort} {user}");
            assert!(is_done || told == Err(Refused::Unsure));
        }
        for shared in SHARED_USERS {
            let asker = Asker {
                user: shared,
                account: "acc_1",
                role: "",
                now: 0,
            };
            let told = consent("user", shared, Value::Null).withdrawn(asker);
            assert_eq!(told.err(), Some(Refused::Unsure));
        }
    }

    #[test]
    fn a_consent_for_an_account_is_for_who_gave_it_and_manages_it() {
        let is_of = |consent: &Consent, permission: &'static str, is_admin| {
            let caller = Caller {
                tenant_id: "tnt_1".into(),
                user_id: "usr_1".into(),
                account_id: "acc_1".into(),
                permissions: vec![permission],
            };
            consent.is_of(&caller, is_admin)
        };
        let own = consent("user", "usr_1", json!("acc_2"));
        assert!(is_of(&own, "accounts.view", false));
        let accounts = consent("account", "usr_1", json!("acc_1"));
        for (permission, is_admin, is_one) in [
            ("accounts.view", false, false),
            ("accounts.view", true, true),
            ("accounts.manage", false, true),
            ("security.manage", false, true),
        ] {
            assert_eq!(is_of(&accounts, permission, is_admin), is_one);
        }
        for other in [
            Consent::default(),
            consent("user", "usr_2", Value::Null),
            consent("account", "usr_1", json!("acc_2")),
            consent("account", "usr_2", json!("acc_1")),
        ] {
            assert!(!is_of(&other, "accounts.manage", true));
        }
    }

    #[test]
    fn a_consent_is_about_one_subject_and_one_policy() {
        let user = recorded("user", "usr_1", Value::Null);
        assert_eq!(about(&user), Some(["user", "usr_1", "terms-of-service"]));
        let account = recorded("account", "usr_1", json!("acc_1"));
        assert_eq!(
            about(&account),
            Some(["account", "acc_1", "terms-of-service"])
        );
        for other in [
            recorded("account", "usr_1", Value::Null),
            recorded("shop", "usr_1", json!("acc_1")),
            json!({}),
        ] {
            assert_eq!(about(&other), None);
        }
    }
}
