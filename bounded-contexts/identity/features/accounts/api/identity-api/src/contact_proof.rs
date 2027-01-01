//! Where a person is reached, what of it was confirmed and when, and whether they proved any of it themselves:
//! `users/api/contact-proof.ts`.
//!
//! Auth records a proof as the system, whoever the browser is signed in as. A confirmation that names anybody else,
//! also the person, was made by an operator, and says nothing about who they are.

use crate::{
    commands::Told,
    owners::{Contact, Invalid, Kind, Owner, User},
    switched_off::SYSTEM,
    user_commands::VERIFIED,
};
use chase_sets_event_store::Recorded;
use std::collections::BTreeMap;

const CREATED: &str = "identity.user.created";

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct ContactProof {
    /// Whether they have proved one, also where they are not reached by it any more.
    pub is_by_person: bool,
    pub contacts: Vec<Contact>,
    confirmed: BTreeMap<String, String>,
}

impl ContactProof {
    pub(crate) fn of(user: &str, history: &[Recorded]) -> Result<Self, Invalid> {
        let mut owner = Owner::of(Kind::User, user, [].iter())?;
        let mut proof = Self::default();
        for Recorded {
            event, recorded_at, ..
        } in history
        {
            let by = event.performed_by_user_id.as_str();
            owner.take(user, &event.kind, &event.payload, by)?;
            let first = || {
                let first = User::of(&owner)?.contacts.first()?;
                first.is_verified.then(|| first.id.clone())
            };
            let confirmed = match event.kind.as_str() {
                VERIFIED => event.payload["contactMethodId"].as_str().map(str::to_owned),
                CREATED => first(),
                _ => None,
            };
            if let Some(confirmed) = confirmed {
                proof.confirmed.insert(confirmed, recorded_at.clone());
                proof.is_by_person |= by == SYSTEM;
            }
        }
        if let Some(user) = User::of(&owner) {
            proof.contacts.clone_from(&user.contacts);
        }
        Ok(proof)
    }

    /// When this one was confirmed last, whoever did.
    pub fn confirmed_at(&self, contact: &str) -> Option<&str> {
        self.confirmed.get(contact).map(String::as_str)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_event_store::Stored;
    use serde_json::{Value, json};

    const OPERATOR: &str = "usr_operator";

    fn recorded(kind: &str, payload: Value, by: &str, at: &str) -> Recorded {
        Recorded {
            event: Stored {
                id: "evt_1".into(),
                version: 1,
                position: 1,
                kind: format!("identity.user.{kind}"),
                payload,
                metadata: json!({}),
                performed_by_user_id: by.into(),
                for_account_id: "acc_1".into(),
            },
            tenant_id: "tnt_identity".into(),
            occurred_at: at.into(),
            recorded_at: at.into(),
        }
    }

    fn made(verified: Value, by: &str) -> Recorded {
        let first = json!({
            "contactMethodId": "ctm_1", "type": "email", "value": "a@example.test", "verifiedAt": verified,
        });
        let person = json!({
            "userId": "usr_1", "displayName": "A", "givenName": "A", "familyName": "B",
            "primaryEmail": "a@example.test", "primaryContactMethod": first,
        });
        recorded("created", person, by, "at-1")
    }

    fn confirmed(contact: &str, by: &str, at: &str) -> Recorded {
        let payload =
            json!({ "contactMethodId": contact, "verifiedAt": "2020-01-01T00:00:00.000Z" });
        recorded("contact-method-verified", payload, by, at)
    }

    fn told(history: &[Recorded]) -> ContactProof {
        ContactProof::of("usr_1", history).unwrap_or_else(|_| panic!("it cannot be read"))
    }

    #[test]
    fn only_what_the_system_recorded_was_proved_by_the_person() {
        let then = || json!("2020-01-01T00:00:00.000Z");
        for (history, is_by_person, at) in [
            (vec![], false, None),
            (vec![made(Value::Null, SYSTEM)], false, None),
            (vec![made(then(), SYSTEM)], true, Some("at-1")),
            (vec![made(then(), OPERATOR)], false, Some("at-1")),
            // An operator may be the person.
            (
                vec![
                    made(Value::Null, SYSTEM),
                    confirmed("ctm_1", "usr_1", "at-2"),
                ],
                false,
                Some("at-2"),
            ),
            (
                vec![made(then(), SYSTEM), confirmed("ctm_1", OPERATOR, "at-2")],
                true,
                Some("at-2"),
            ),
            (
                vec![
                    made(Value::Null, SYSTEM),
                    confirmed("ctm_gone", SYSTEM, "at-2"),
                ],
                true,
                None,
            ),
        ] {
            let proof = told(&history);
            assert_eq!(proof.is_by_person, is_by_person, "{history:?}");
            assert_eq!(proof.confirmed_at("ctm_1"), at, "{history:?}");
            let is_verified = proof.contacts.first().is_some_and(|it| it.is_verified);
            assert_eq!(is_verified, at.is_some(), "{history:?}");
        }
    }

    /// Its event names no contact, so its id is made from theirs.
    #[test]
    fn the_address_somebody_registered_with_is_judged_as_any_other() {
        let person = json!({
            "userId": "usr_1", "displayName": "A", "givenName": "A", "familyName": "B",
            "primaryEmail": "a@example.test",
        });
        let email = "usr_1-primary-email";
        let mut history = vec![recorded("created", person, SYSTEM, "at-1")];
        for (by, at, is_by_person) in [
            (None, None, false),
            (Some(OPERATOR), Some("at-2"), false),
            (Some(SYSTEM), Some("at-3"), true),
        ] {
            history.extend(by.zip(at).map(|(by, at)| confirmed(email, by, at)));
            let proof = told(&history);
            assert_eq!(proof.is_by_person, is_by_person, "{by:?}");
            assert_eq!(proof.confirmed_at(email), at, "{by:?}");
            let contact = proof.contacts.first().map(|it| (&*it.id, it.is_verified));
            assert_eq!(contact, Some((email, at.is_some())), "{by:?}");
        }
    }
}
