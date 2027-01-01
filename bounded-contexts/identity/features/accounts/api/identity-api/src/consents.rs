//! What a user has agreed to: `consents/api/route.ts`, `consents/read-model/queries.ts` and
//! `consents/domain/`.

use crate::{
    commands::{Commands, Ended, refused},
    list::{List, asked},
    owners::{Asker, Invalid, Owner, Refused, WITHDRAWN, event},
};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Query,
    rows::{self, Bind},
};
use chase_sets_event_store::{NewEvent, Pool};
use chase_sets_projection_runner::time;
use http::StatusCode;
use serde_json::{Map, Value, json};

pub const RECORDED: &str = "identity.consent.recorded";
/// For whom somebody agrees: for themselves, or for their account.
pub const FOR_USER: &str = "user";
pub const FOR_ACCOUNT: &str = "account";
pub const NOT_FOUND: &str = "Consent not found.";
pub const NOT_THEIRS: &str = "You cannot withdraw this consent.";
pub const SUPERSEDED: &str = "Only the current consent record can be withdrawn.";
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
        CASE WHEN h.subject_type = 'user' THEN COALESCE(h.consent_id = ( \
            SELECT c.consent_id FROM identity_consents c \
            WHERE c.subject_type = 'user' AND c.user_id = h.user_id AND c.account_id = h.account_id \
                AND c.policy_key = h.policy_key \
            ORDER BY c.recorded_at DESC, c.consent_id DESC LIMIT 1 \
        ), false) ELSE EXISTS ( \
            SELECT 1 FROM identity_consent_current_states c \
            WHERE c.subject_type = 'account' AND c.subject_id = h.account_id AND c.policy_key = h.policy_key \
                AND c.consent_id = h.consent_id \
        ) END AS is_current",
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

/// `POST /consents/:id/withdraw` without a key. Whose it is and whether it counts is looked up in the rows
/// first, and in the stream when it is stored.
pub async fn take_back(
    commands: &Commands<'_>,
    caller: &Caller,
    is_admin: bool,
    id: &str,
    now: i64,
) -> Result<Answer, Ended> {
    let forbidden = |code: &str, why: &str| Answer::error(StatusCode::FORBIDDEN, code, why);
    let sql = CONSENTS.one("consent_id");
    let row = rows::all(commands.db, &sql, &[Bind::Text(id)]).await?.pop();
    let row = row.ok_or_else(|| crate::found(None, NOT_FOUND))?;
    let of = |name: &str| row.get(name).unwrap_or(&Value::Null);
    let whom = [of("subject_type"), of("user_id"), of("account_id")];
    if !is_managed(whom, caller, is_admin) {
        return Err(forbidden("authorization_forbidden", NOT_THEIRS).into());
    }
    if *of("is_current") != true {
        let superseded = Answer::error(StatusCode::CONFLICT, "consent_superseded", SUPERSEDED);
        return Err(superseded.into());
    }
    if of("status") == "withdrawn" {
        let (status, at) = (of("status"), of("withdrawn_at"));
        let told = json!({ "id": id, "status": status, "withdrawnAt": at });
        return Ok(Answer::ok(told));
    }
    let done = commands.carry_out(id, |consent: &Consent| {
        if consent.told.is_none() {
            let why = "Consent must be recorded before it can be withdrawn.";
            return Err(refused(why));
        }
        if let Some((code, why)) = consent.is_from_elsewhere(&caller.user_id, &caller.account_id) {
            return Err(forbidden(code, why).into());
        }
        Ok(consent.withdrawn(Asker {
            user: &caller.user_id,
            account: &caller.account_id,
            role: "",
            now,
        })?)
    });
    let done = done.await?;
    let mut told = done.told(id);
    if let Owner::Consent(consent) = &done.owner {
        told["withdrawnAt"] = consent.withdrawn_at.clone().into();
    }
    Ok(Answer::ok(told))
}

/// Whether a consent of this kind, user and account is one the caller may take back: one they gave in this account. One
/// for the account also needs that they still manage it.
fn is_managed([sort, user, account]: [&Value; 3], caller: &Caller, is_admin: bool) -> bool {
    let may = |permission| caller.may(permission);
    let manages = || is_admin || may("accounts.manage") || may("security.manage");
    *user == caller.user_id && *account == caller.account_id && (sort != FOR_ACCOUNT || manages())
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

/// Why nobody agrees to anything as this user or in this account, with the code of that. None where they may.
pub fn shared(user: &str, account: &str) -> Option<(&'static str, &'static str)> {
    let is_shared = SHARED_USERS.contains(&user) || account == SHARED_ACCOUNT;
    let why = "Shared platform principals cannot be Consent subjects.";
    is_shared.then_some(("consent_shared_principal_forbidden", why))
}

/// A consent, as its stream says: `evolveConsent`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Consent {
    /// `FIELDS`, once it is recorded.
    told: Option<[Value; 6]>,
    withdrawn_at: Option<String>,
}

impl Consent {
    /// What takes one back says once more what it is about.
    pub fn take(&mut self, id: &str, kind: &str, payload: &Value) -> Result<(), Invalid> {
        let told = Some(FIELDS.map(|name| payload[name].clone()));
        match kind {
            RECORDED if self.told.is_none() && payload["consentId"] == id => self.told = told,
            WITHDRAWN if self.told == told && self.withdrawn_at.is_none() => {
                let at = payload["withdrawnAt"].as_str().ok_or(Invalid)?;
                self.withdrawn_at = Some(at.to_owned());
            }
            _ => return Err(Invalid),
        }
        Ok(())
    }

    pub fn status(&self) -> &'static str {
        match (&self.told, self.withdrawn_at.is_some()) {
            (None, _) => "unrecorded",
            (_, false) => "recorded",
            (_, true) => "withdrawn",
        }
    }

    /// Whether this user agreed in this account to this version of a policy, and it was not taken back. For an
    /// account anybody may have.
    pub fn is_given(
        &self,
        sort: &str,
        [user, account]: [&str; 2],
        [policy, version]: [&str; 2],
    ) -> bool {
        let Some([_, for_whom, by, told @ ..]) = &self.told else {
            return false;
        };
        let of = [account, policy, version];
        self.withdrawn_at.is_none()
            && *for_whom == sort
            && (sort == FOR_ACCOUNT || *by == user)
            && told.iter().zip(of).all(|(told, wanted)| *told == wanted)
    }

    /// `about`, of what its stream says.
    pub fn about(&self) -> Option<[&str; 3]> {
        let [_, sort, user, account, policy, _] = self.told.as_ref()?;
        let subject = if sort == "account" { account } else { user };
        Some([sort.as_str()?, subject.as_str()?, policy.as_str()?])
    }

    /// The account it was given in, where that is said.
    pub fn account(&self) -> Option<&str> {
        self.told.as_ref()?[3].as_str()
    }

    /// Whether it is one the caller may take back or ask about: `assertOwnerAuthorization`.
    pub fn is_of(&self, caller: &Caller, is_admin: bool) -> bool {
        let Some([_, sort, user, account, ..]) = &self.told else {
            return false;
        };
        is_managed([sort, user, account], caller, is_admin)
    }

    /// Why it cannot be taken back by this user from this account, with the code of that: `assertConsentCommandAuthorization`. None where it can.
    fn is_from_elsewhere(&self, by: &str, from: &str) -> Option<(&'static str, &'static str)> {
        const ANOTHER_ACCOUNT: &str = "consent_account_not_authorized";
        let [_, sort, user, account, ..] = self.told.as_ref()?;
        let is_for_account = sort == "account";
        let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
        if let Some(refused) = shared(&text(user), &text(account)) {
            Some(refused)
        } else if is_for_account && account != from {
            let why = "Account-scoped Consent must name the authoritative request Account.";
            Some((ANOTHER_ACCOUNT, why))
        } else if is_for_account && user != by {
            let why = "Account-scoped Consent must name the authoritative acting User.";
            Some(("consent_acting_user_not_authorized", why))
        } else if user != by {
            let why = "User-scoped Consent must name the authoritative request User.";
            Some(("consent_user_not_authorized", why))
        } else if !account.is_null() && account != from {
            let why = "Consent Account context must match the authoritative request Account.";
            Some((ANOTHER_ACCOUNT, why))
        } else {
            None
        }
    }

    /// `WithdrawConsent`, behind `assertConsentCommandAuthorization`: only from the account it was given in.
    pub fn withdrawn(&self, asker: Asker<'_>) -> Result<Option<NewEvent>, Refused> {
        let told = self.told.as_ref().ok_or(Refused::State)?;
        if self.is_from_elsewhere(asker.user, asker.account).is_some() {
            return Err(Refused::Unsure);
        }
        if self.withdrawn_at.is_some() {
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
        let own = consent("user", "usr_1", json!("acc_1"));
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
            consent("user", "usr_2", json!("acc_1")),
            consent("user", "usr_1", json!("acc_2")),
            consent("user", "usr_1", Value::Null),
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
