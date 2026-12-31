//! What somebody's first proof of an address or a number decides: `applyFirstProof` of
//! `features/sign-in/api/first-proof.ts`.
//!
//! Until a person has proved one, nobody knows who set them up. So the first proof ends whatever signed them in
//! before, unless it is made where they are signed in, and a password waits until they confirm or replace it. One
//! row says which proof was the first. It is written before anything ends, and settled by the sign-in that
//! follows, so a proof that stopped part way is finished by the next one.

use crate::{
    agent_grants::AgentGrants,
    changes::{self, Changes, Ended, late},
    others::{self, Which},
    passkey_removal,
};
use chase_sets_api_mounts::rows;
use chase_sets_event_store::{Pool, Session, Type, column};
use chase_sets_identity_api::for_auth::{Contact, ContactProof, ForAuth, Sort};
use chase_sets_owner_writes::transaction;
use serde_json::{Value, json};

/// `readFirstProof`. What it ends began before the millisecond after it.
const PROOF: &str = "SELECT to_char((date_trunc('milliseconds', proven_at) + interval '1 millisecond') \
            AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
        unconfirmed_contact_ids::text, ended_earlier AND settled_at IS NULL, \
        to_char(proven_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
    FROM auth_first_contact_proofs WHERE user_id = $1";
/// `recordFirstProof`
const RECORD: &str = "INSERT INTO auth_first_contact_proofs \
        (user_id, proven_at, unconfirmed_contact_ids, ended_earlier, settled_at) \
    VALUES ($1, clock_timestamp(), $2::text::jsonb, $3, CASE WHEN $3 THEN NULL ELSE now() END) \
    ON CONFLICT (user_id) DO NOTHING RETURNING user_id";
/// What Auth itself keeps that a first proof ends.
const ENDS: [&str; 5] = [
    "UPDATE identity_password_credentials SET set_aside_at = now() WHERE user_id = $1",
    "DELETE FROM identity_passkey_lookup WHERE user_id = $1",
    "DELETE FROM identity_passkey_credentials WHERE user_id = $1",
    "DELETE FROM identity_ucp_oauth_authorization_codes WHERE user_id = $1",
    "UPDATE auth_connector_grants SET revoked_at = now(), revision = revision + 1, \
        code_hash = NULL, access_hash = NULL, refresh_hash = NULL \
     WHERE user_id = $1 AND revoked_at IS NULL",
];
/// `readSignInClock`
const CLOCK: &str = "SELECT clock_timestamp()::text AS now";

/// Somebody who has just proved that an address or a number is theirs.
#[derive(Clone, Copy)]
pub struct Proof<'a> {
    pub user: &'a str,
    pub contact: (Sort, &'a str),
    /// Whether the request comes from a sign-in of theirs.
    pub is_own: bool,
}

/// What a sign-in after it rests on.
#[derive(Debug, Eq, PartialEq)]
pub struct Stands {
    pub since: String,
    /// Whether this proof ended what was before it.
    pub has_ended: bool,
}

impl Stands {
    /// `withFirstProof`: the page they land on may say so.
    pub fn told(&self, mut answer: Value) -> Value {
        if self.has_ended {
            answer["firstProof"] = json!(true);
        }
        answer
    }
}

/// A first proof as it is stored.
struct Stored {
    before: String,
    /// What else they were reached by when it was made.
    unconfirmed: Vec<String>,
    is_unfinished: bool,
    proven: String,
}

impl Stored {
    async fn of(session: &mut Session, user: &str) -> Result<Option<Self>, Ended> {
        let rows = session.query(PROOF, &[(&user, Type::TEXT)]).await;
        let rows = rows.map_err(late)?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let unconfirmed: &str = column(row, 1)?;
        Ok(Some(Self {
            before: column(row, 0)?,
            unconfirmed: ids(unconfirmed),
            is_unfinished: column(row, 2)?,
            proven: column(row, 3)?,
        }))
    }

    /// `isUnconfirmed`: whether this was there before it, and nobody has confirmed it since. One they do not have is
    /// not refused. The times are written alike, to the millisecond.
    fn refuses(&self, known: &ContactProof, contact: (Sort, &str)) -> bool {
        let mut contacts = known.contacts.iter();
        let own = contacts.find(|it| is_it(it, contact));
        own.filter(|own| self.unconfirmed.contains(&own.id))
            .is_some_and(|own| {
                let confirmed = known.confirmed_at(&own.id);
                !own.is_verified || confirmed.is_some_and(|at| at <= self.proven.as_str())
            })
    }
}

/// `isFirstProofUnfinished`: whether one ended what was before it and nobody has signed in since.
pub async fn is_unfinished(db: &Pool, user: &str) -> Result<bool, Ended> {
    let stored = Stored::of(&mut db.session().await?, user).await?;
    Ok(stored.is_some_and(|it| it.is_unfinished))
}

/// What is no list names nobody.
fn ids(stored: &str) -> Vec<String> {
    let stored: Value = serde_json::from_str(stored).unwrap_or_default();
    let each = stored.as_array().into_iter().flatten();
    each.filter_map(|id| id.as_str().map(str::to_owned))
        .collect()
}

/// The time of the database, by which a first proof is recorded.
pub async fn clock(changes: &Changes<'_>) -> Result<String, Ended> {
    let row = rows::all(changes.db, CLOCK, &[]).await?;
    let now = row.first().and_then(|row| row["now"].as_str());
    Ok(now.ok_or_else(rows::unread)?.to_owned())
}

/// None where it is refused: the address or the number was there before the first proof of another one, and nobody
/// has confirmed it since.
pub async fn apply(
    changes: &Changes<'_>,
    identity: &ForAuth<'_>,
    grants: &AgentGrants<'_>,
    proof: Proof<'_>,
) -> Result<Option<Stands>, Ended> {
    let (db, user) = (changes.db, proof.user);
    // Read first: a proof recorded after this is one that this request was not compared with.
    let goes_on = |since| {
        Some(Stands {
            since,
            has_ended: false,
        })
    };
    let began = clock(changes).await?;
    let stored = Stored::of(&mut db.session().await?, user).await?;
    let stored = match stored {
        Some(stored) => stored,
        None => {
            let known = identity.contact_proof(user).await?;
            // What an operator confirmed is verified, and they have not proved it.
            if known.is_by_person {
                return Ok(goes_on(began));
            }
            let others = known.contacts.iter().filter(|it| !is_it(it, proof.contact));
            let others: Vec<&str> = others.map(|it| it.id.as_str()).collect();
            record(changes, user, (!proof.is_own).then_some(&others)).await?
        }
    };
    if !stored.unconfirmed.is_empty()
        && stored.refuses(&identity.contact_proof(user).await?, proof.contact)
    {
        return Ok(None);
    }
    if !stored.is_unfinished {
        return Ok(goes_on(clock(changes).await?));
    }

    others::end(changes, user, Which::Before(&stored.before)).await?;
    grants.end(user, &stored.before).await?;
    if passkey_removal::newest(db, user).await?.is_none() {
        identity.end_passkeys(user).await?;
    }
    Ok(Some(Stands {
        since: clock(changes).await?,
        has_ended: true,
    }))
}

fn is_it(contact: &Contact, (sort, value): (Sort, &str)) -> bool {
    contact.sort == sort.name() && contact.value == value
}

/// Records it, unless another was first, together with the end of what Auth keeps. `unconfirmed` is none for one
/// made where they are signed in, which ends nothing.
async fn record(
    changes: &Changes<'_>,
    user: &str,
    unconfirmed: Option<&Vec<&str>>,
) -> Result<Stored, Ended> {
    let mut session = transaction::begin(changes.db).await?;
    let done = async {
        changes::hold(&mut session, user).await?;
        let ids = json!(unconfirmed.map_or(&[][..], Vec::as_slice)).to_string();
        let of = [
            (&user as _, Type::TEXT),
            (&ids as _, Type::TEXT),
            (&unconfirmed.is_some() as _, Type::BOOL),
        ];
        let recorded = session.query(RECORD, &of).await.map_err(late)?;
        if !recorded.is_empty() && unconfirmed.is_some() {
            for end in ENDS {
                let ended = session.execute(end, &[(&user, Type::TEXT)]).await;
                ended.map_err(late)?;
            }
        }
        let stored = Stored::of(&mut session, user).await?;
        Ok::<_, Ended>(stored.ok_or_else(rows::unread)?)
    };
    let done = done.await;
    transaction::finish(session, done).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_list_names_what_is_not_confirmed() {
        assert_eq!(ids(r#"["ctm_1",7,"ctm_2"]"#), ["ctm_1", "ctm_2"]);
        for none in ["[]", "null", "{}", r#""ctm_1""#] {
            assert!(ids(none).is_empty(), "{none}");
        }
    }

    #[test]
    fn one_that_is_verified_without_a_time_lets_them_in() {
        let stored = Stored {
            before: String::new(),
            unconfirmed: vec!["ctm_1".into()],
            is_unfinished: false,
            proven: "2020-01-01T00:00:00.000Z".into(),
        };
        let email = Sort::Email;
        for (id, is_verified, refuses) in [
            ("ctm_1", false, true),
            ("ctm_1", true, false),
            ("ctm_2", false, false),
        ] {
            let mut known = ContactProof::default();
            known.contacts.push(Contact {
                id: id.into(),
                sort: email.name().into(),
                value: "a@example.test".into(),
                is_verified,
            });
            assert_eq!(stored.refuses(&known, (email, "a@example.test")), refuses);
            assert!(!stored.refuses(&known, (email, "b@example.test")));
        }
    }

    #[test]
    fn a_page_is_told_only_when_something_ended() {
        let stands = |has_ended| Stands {
            since: String::new(),
            has_ended,
        };
        let answer = json!({ "type": "session-started" });
        assert_eq!(stands(false).told(answer.clone()), answer);
        assert_eq!(
            stands(true).told(answer).to_string(),
            r#"{"type":"session-started","firstProof":true}"#
        );
    }
}
