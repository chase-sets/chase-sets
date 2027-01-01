//! Which texts the caller has to agree to now, and that they agree to one of them as it was shown to them:
//! `consents/api/agreements-route.ts` with `recordAgreement` of `consents/api/runtime.ts`.
//!
//! A person agrees to the terms of service and the privacy policy for themselves, and to the other two for their
//! account. An agent agrees to nothing.

use crate::{
    NAME, activation, changes,
    commands::Ended,
    consents::{self, Consent, FOR_ACCOUNT, FOR_USER},
    owners::{Kind, Owner},
    registering::{self, Lost},
    uncached,
};
use chase_sets_api_mounts::{
    Acting, Answer, Body, Call, Caller, Commits, Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Append, Context, Expected, Pool, read_stream};
use chase_sets_policy_documents::agreements::{Guard, ONBOARDING, REGISTRATION, Standing, Text};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value, json};

/// What a person agreed to last of each text in this account: `listSubjectExactCurrentConsents`.
const PERSONAL: &str = "SELECT c.policy_key, c.consent_id, c.policy_version, c.status, c.recorded_at \
    FROM unnest($1::text[]) AS m(policy_key) \
    JOIN LATERAL ( \
        SELECT h.* FROM identity_consents h \
        WHERE h.subject_type = 'user' AND h.user_id = $2 AND h.account_id = $3 AND h.policy_key = m.policy_key \
        ORDER BY h.recorded_at DESC, h.consent_id DESC LIMIT 1 \
    ) c ON true";
/// The same of an account.
const SHARED: &str = "SELECT policy_key, consent_id, policy_version, status, recorded_at \
    FROM identity_consent_current_states \
    WHERE subject_type = 'account' AND subject_id = $2 AND policy_key = ANY($1)";
/// What a person agreed to last of a text, where that was in another account: `agreementsElsewhere`.
const ELSEWHERE: &str = "SELECT policy_key, policy_version FROM identity_consent_current_states \
    WHERE subject_type = 'user' AND subject_id = $1 AND account_id <> $2 AND status = 'recorded'";

/// `CONSENT_BUNDLE_KEYS`: for whom the texts of each are agreed to, and which those are.
pub static BUNDLES: [(&str, [&Text; 2]); 2] = [(FOR_USER, REGISTRATION), (FOR_ACCOUNT, ONBOARDING)];

/// How often a text is looked up when others changed it or agreed to it meanwhile.
const TRIES: usize = 2;
const GUEST: &str = "guest-buyer";

pub type Refusal = (StatusCode, &'static str, &'static str);

pub const CHANGED: Refusal = (
    StatusCode::CONFLICT,
    "agreement_changed",
    "This agreement changed. Read the current version on Your agreements before agreeing.",
);
pub const FORBIDDEN: Refusal = (
    StatusCode::FORBIDDEN,
    "agreement_forbidden",
    "A person authorized for this account must agree on Your agreements.",
);
pub const AGENT: Refusal = (
    StatusCode::FORBIDDEN,
    "agreement_agent",
    "An agent can't agree for you. Sign in yourself to review Your agreements.",
);
pub const VISITOR: Refusal = (
    StatusCode::FORBIDDEN,
    "agreement_guest",
    "Sign in to your own account to agree.",
);
pub const UNAVAILABLE: Refusal = (
    StatusCode::SERVICE_UNAVAILABLE,
    "agreements_unavailable",
    "We can't confirm the current agreements. Try again later.",
);
pub const REQUIRED: Refusal = (
    StatusCode::BAD_REQUEST,
    "agreement_required",
    "Choose an agreement and check its box.",
);

fn refused((status, code, why): Refusal) -> Answer {
    Answer::error(status, code, why)
}

/// Who asks or agrees.
struct Person<'a> {
    user: &'a str,
    account: &'a str,
    is_person: bool,
    manages: bool,
}

impl<'a> Person<'a> {
    fn of(caller: &'a Caller, acting: &Acting) -> Self {
        Self {
            user: &caller.user_id,
            account: &caller.account_id,
            is_person: acting.grant_id.is_none() && acting.role_key != GUEST,
            manages: caller.may("accounts.manage"),
        }
    }

    /// `mayAgree`
    fn may_agree(&self, sort: &str) -> bool {
        self.is_person && (sort == FOR_USER || self.manages)
    }
}

/// A text that is in force, and how the caller stands to it.
struct Agreement {
    text: &'static Text,
    sort: &'static str,
    guard: Guard,
    /// The id the consent gets. It is another one as soon as anything is different that was shown.
    revision: String,
    /// When they said something of it last.
    last_at: Value,
    is_given: bool,
    /// The person agreed to it in another account, for which alone it counts, and never to any version in this one.
    is_elsewhere: bool,
    may_agree: bool,
}

impl Agreement {
    fn of(
        (sort, text, guard): (&'static str, &'static Text, Guard),
        person: &Person<'_>,
        last: Option<&Map<String, Value>>,
        elsewhere: &[Map<String, Value>],
    ) -> Self {
        let is_elsewhere = last.is_none()
            && elsewhere
                .iter()
                .any(|row| row["policy_key"] == text.key && row["policy_version"] == text.version);
        let last = |name: &str| last.and_then(|last| last.get(name)).unwrap_or(&Value::Null);
        let seed = json!([
            sort,
            person.subject(sort),
            person.account,
            text.key,
            text.version,
            text.fingerprint,
            last("consent_id"),
            last("status"),
        ]);
        let digest = registering::digest(&js::stringify(&seed));
        Self {
            text,
            sort,
            guard,
            revision: format!("cns_0{}", digest[..25].to_uppercase()),
            last_at: last("recorded_at").clone(),
            is_given: last("status") == "recorded" && last("policy_version") == text.version,
            is_elsewhere,
            may_agree: person.may_agree(sort),
        }
    }

    fn told(&self) -> Value {
        json!({
            "policyKey": self.text.key,
            "version": self.text.version,
            "href": self.text.href,
            "contentFingerprint": self.text.fingerprint,
            "revision": self.revision,
            "accepted": self.is_given,
            "otherAccount": self.is_elsewhere,
            "canAccept": self.may_agree,
        })
    }
}

impl Person<'_> {
    fn subject(&self, sort: &str) -> &str {
        if sort == FOR_USER {
            self.user
        } else {
            self.account
        }
    }

    /// Every text that is in force. None where one is that nobody can agree to, or nobody can read whether one is.
    async fn agreements(&self, db: &Pool) -> Result<Option<Vec<Agreement>>, Failed> {
        let mut agreements = Vec::new();
        for (sort, texts) in BUNDLES {
            let mut required = Vec::new();
            let mut session = db.session().await?;
            for text in texts {
                match text.standing(&mut session).await? {
                    Standing::Required(guard) => required.push((sort, text, guard)),
                    Standing::Unresolved => return Ok(None),
                    Standing::Closed | Standing::Inactive(_) => {}
                }
            }
            drop(session);
            if required.is_empty() {
                continue;
            }
            let keys = texts.map(|text| text.key);
            let (user, account) = (Bind::Text(self.user), Bind::Text(self.account));
            let is_personal = sort == FOR_USER;
            let known = if is_personal {
                rows::all(db, PERSONAL, &[Bind::Texts(&keys), user, account]).await?
            } else {
                rows::all(db, SHARED, &[Bind::Texts(&keys), account]).await?
            };
            let elsewhere = if is_personal && known.len() < required.len() {
                let of = [Bind::Text(self.user), Bind::Text(self.account)];
                rows::all(db, ELSEWHERE, &of).await?
            } else {
                Vec::new()
            };
            for one in required {
                let last = known.iter().find(|row| row["policy_key"] == one.1.key);
                agreements.push(Agreement::of(one, self, last, &elsewhere));
            }
        }
        Ok(Some(agreements))
    }
}

fn signed_out() -> Answer {
    Answer::refused(StatusCode::UNAUTHORIZED, "authentication_required", None)
}

/// Whoever asks, with the account they act for.
fn asking<'a>(
    caller: Option<&'a Caller>,
    acting: Option<&'a Acting>,
) -> Result<Option<(&'a Caller, &'a Acting)>, Failed> {
    let Some(caller) = caller.filter(|caller| !caller.account_id.is_empty()) else {
        return Ok(None);
    };
    let acting = acting.ok_or_else(|| Failed("a caller acts in no role".into()))?;
    Ok(Some((caller, acting)))
}

/// `GET /consents/agreements`
pub async fn all(db: &Pool, call: Call, acting: Option<&Acting>) -> Result<Answer, Failed> {
    let Some((caller, acting)) = asking(call.caller.as_ref(), acting)? else {
        return Ok(uncached(signed_out()));
    };
    let agreements = Person::of(caller, acting).agreements(db).await?;
    let told = agreements.map(|agreements| {
        let told = agreements.iter().map(Agreement::told);
        Answer::ok(json!({ "agreements": told.collect::<Value>() }))
    });
    Ok(uncached(told.unwrap_or_else(|| refused(UNAVAILABLE))))
}

/// `POST /consents/agreements/accept`
pub async fn agree(db: &Pool, call: Call, acting: Option<&Acting>) -> Result<Answer, Failed> {
    let Some((caller, acting)) = asking(call.caller.as_ref(), acting)? else {
        return Ok(uncached(signed_out()));
    };
    let asked = Asked {
        db,
        person: Person::of(caller, acting),
        tenant: &caller.tenant_id,
        context: &changes::context(caller, call.trace.clone()),
        commits: &call.commits,
    };
    let done = if acting.grant_id.is_some() {
        Ok(refused(AGENT))
    } else if acting.role_key == GUEST {
        Ok(refused(VISITOR))
    } else {
        asked.agree(call.body).await
    };
    done.or_else(Ended::answer).map(uncached)
}

/// Somebody who agrees.
struct Asked<'a> {
    db: &'a Pool,
    person: Person<'a>,
    tenant: &'a str,
    context: &'a Context,
    commits: &'a Commits,
}

impl Asked<'_> {
    async fn agree(&self, body: Body) -> Result<Answer, Ended> {
        let body = match body.read().await {
            Ok(body) => coerce::parse(&body).unwrap_or_default(),
            Err(refused) => return Ok(refused),
        };
        let Some((sort, text)) = named(&body) else {
            return Ok(refused(REQUIRED));
        };
        let person = &self.person;
        if !person.may_agree(sort) || consents::shared(person.user, person.account).is_some() {
            return Ok(refused(FORBIDDEN));
        }
        let agreed = |status| Ok(Answer::new(status, json!({ "accepted": true })));
        for _ in 0..TRIES {
            let Some(agreements) = person.agreements(self.db).await? else {
                return Ok(refused(UNAVAILABLE));
            };
            let agreement = agreements.iter().find(|one| one.text.key == text.key);
            let Some(agreement) = agreement.filter(|_| is_shown(text, &body)) else {
                return Ok(refused(CHANGED));
            };
            if agreement.is_given {
                return agreed(StatusCode::OK);
            }
            if body["revision"] != agreement.revision {
                return Ok(refused(CHANGED));
            }
            match self.store(agreement).await {
                Ok(Stored::Now) => return agreed(StatusCode::CREATED),
                Ok(Stored::Before) => return agreed(StatusCode::OK),
                Ok(Stored::Otherwise) => return Ok(refused(CHANGED)),
                Err(Lost::Overtaken) => {}
                Err(Lost::Ended(ended)) => return Err(ended),
            }
        }
        Ok(refused(CHANGED))
    }

    /// The same page sent twice names the same stream, so it is stored once also before the rows say so.
    async fn store(&self, agreement: &Agreement) -> Result<Stored, Lost> {
        let (id, sort, text) = (&agreement.revision, agreement.sort, agreement.text);
        let of = [self.person.user, self.person.account];
        let named = [text.key, text.version];
        let stream = format!("{NAME}.consent-{id}");
        let history = read_stream(&mut self.db.session().await?, &stream, usize::MAX).await?;
        let known = Owner::of(Kind::Consent, id, history.iter()).map_err(Ended::from);
        match known.map_err(Lost::Ended)? {
            Owner::Consent(known) if known.is_given(sort, of, named) => return Ok(Stored::Before),
            Owner::Consent(known) if *known == Consent::default() => {}
            _ => return Ok(Stored::Otherwise),
        }
        let at = activation::next_time(&agreement.last_at);
        let at = at.map_err(|failed| Lost::Ended(failed.into()))?;
        let agreed = [activation::recorded(id, sort, of, named, &at)];
        let writes = [
            Append {
                stream: &stream,
                expected: Expected::Version(0),
                context: self.context,
                events: &agreed,
            },
            agreement.guard.append(self.context),
        ];
        let about = [sort, self.person.subject(sort), text.key];
        let scope = changes::consent_scope(self.tenant, about);
        let stored = registering::store_with(self.db, &[scope], false, &writes).await?;
        self.commits.record(NAME, &stored.concat());
        Ok(Stored::Now)
    }
}

enum Stored {
    Now,
    Before,
    /// Something else is there by now.
    Otherwise,
}

/// Which text is agreed to, and for whom.
fn named(body: &Value) -> Option<(&'static str, &'static Text)> {
    let key = body["policyKey"]
        .as_str()
        .filter(|_| body["accepted"] == true)?;
    BUNDLES.into_iter().find_map(|(sort, texts)| {
        let text = texts.into_iter().find(|text| text.key == key)?;
        Some((sort, text))
    })
}

/// Whether the text was shown as it is published now.
pub fn is_shown(text: &Text, body: &Value) -> bool {
    body["version"] == text.version && body["contentFingerprint"] == text.fingerprint
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_policy_documents::{
        agreements::{SELLING, TERMS},
        consent::Authority,
    };

    fn guard(text: &Text) -> Guard {
        let mut known = Authority::default();
        known.active = Some(text.version.to_owned());
        known.version = 1;
        match text.standing_by(Some(&known)) {
            Standing::Required(guard) => guard,
            other => panic!("{other:?}"),
        }
    }

    fn person(manages: bool) -> Person<'static> {
        Person {
            user: "usr_1",
            account: "acc_1",
            is_person: true,
            manages,
        }
    }

    fn row(row: Value) -> Map<String, Value> {
        row.as_object().unwrap().clone()
    }

    fn agreement(sort: &'static str, text: &'static Text, last: Option<[&str; 3]>) -> Agreement {
        let last = last.map(|[id, version, status]| {
            row(json!({ "consent_id": id, "policy_version": version, "status": status }))
        });
        let of = (sort, text, guard(text));
        Agreement::of(of, &person(true), last.as_ref(), &[])
    }

    #[test]
    fn a_text_counts_as_agreed_to_in_the_version_that_is_shown() {
        for (last, is_given) in [
            (None, false),
            (Some(["cns_1", TERMS.version, "recorded"]), true),
            (Some(["cns_1", "v2", "recorded"]), false),
            (Some(["cns_1", TERMS.version, "withdrawn"]), false),
        ] {
            let told = agreement(FOR_USER, &TERMS, last);
            assert_eq!(told.is_given, is_given, "{last:?}");
            assert!(!told.is_elsewhere);
        }
    }

    #[test]
    fn what_was_agreed_to_in_another_account_is_only_mentioned() {
        let elsewhere = |text: &Text, version: &str| {
            [row(
                json!({ "policy_key": text.key, "policy_version": version }),
            )]
        };
        let here =
            row(json!({ "consent_id": "cns_1", "policy_version": "v2", "status": "recorded" }));
        for text in REGISTRATION {
            for (last, there, is_elsewhere) in [
                (None, elsewhere(text, text.version), true),
                (None, elsewhere(text, "v2"), false),
                (None, elsewhere(&SELLING, text.version), false),
                (Some(&here), elsewhere(text, text.version), false),
            ] {
                let of = (FOR_USER, text, guard(text));
                let told = Agreement::of(of, &person(true), last, &there);
                assert_eq!(told.is_elsewhere, is_elsewhere, "{last:?} {there:?}");
                assert!(!told.is_given);
            }
        }
    }

    #[test]
    fn what_was_shown_has_an_id_of_its_own() {
        let of = |last| agreement(FOR_USER, &TERMS, last).revision;
        let first = of(None);
        assert_eq!(first.len(), 30);
        assert_eq!(first, of(None));
        let given = Some(["cns_1", TERMS.version, "recorded"]);
        let withdrawn = Some(["cns_1", TERMS.version, "withdrawn"]);
        let others = [
            of(given),
            of(withdrawn),
            agreement(FOR_ACCOUNT, &SELLING, None).revision,
        ];
        assert!(!others.contains(&first));
        assert_ne!(others[0], others[1]);
        let told = agreement(FOR_USER, &TERMS, None).told().to_string();
        let names = [
            "policyKey",
            "version",
            "href",
            "contentFingerprint",
            "revision",
            "accepted",
            "otherAccount",
            "canAccept",
        ];
        let places = names.map(|name| told.find(&format!("\"{name}\":")).unwrap());
        assert!(places.is_sorted());
    }

    #[test]
    fn a_person_agrees_for_themselves_and_who_manages_it_for_the_account() {
        for (is_person, manages, sort, may) in [
            (true, false, FOR_USER, true),
            (true, false, FOR_ACCOUNT, false),
            (true, true, FOR_ACCOUNT, true),
            (false, true, FOR_USER, false),
            (false, true, FOR_ACCOUNT, false),
        ] {
            let person = Person {
                is_person,
                ..person(manages)
            };
            assert_eq!(person.may_agree(sort), may, "{is_person} {manages} {sort}");
        }
    }

    #[test]
    fn a_text_is_named_and_its_box_is_checked() {
        let named = |body: Value| named(&body).map(|(sort, text)| (sort, text.key));
        for (sort, texts) in BUNDLES {
            for text in texts {
                let body = json!({ "policyKey": text.key, "accepted": true });
                assert_eq!(named(body), Some((sort, text.key)));
            }
        }
        for body in [
            json!({ "policyKey": TERMS.key }),
            json!({ "policyKey": TERMS.key, "accepted": "true" }),
            json!({ "policyKey": "terms", "accepted": true }),
            json!({ "policyKey": [TERMS.key], "accepted": true }),
            json!([]),
            json!("terms-of-service"),
            Value::Null,
        ] {
            assert_eq!(named(body), None);
        }
        let shown = json!({ "version": TERMS.version, "contentFingerprint": TERMS.fingerprint });
        assert!(is_shown(&TERMS, &shown));
        assert!(!is_shown(&SELLING, &shown));
        assert!(!is_shown(&TERMS, &Value::Null));
    }
}
