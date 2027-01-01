//! Whether an address wants news and invitations from the waitlist, which it says by the link in each of them:
//! the `/waitlist/emails` route of `api.ts`, `setWaitlistEmails` of `waitlist/api/runtime.ts`,
//! `waitlist/domain/email-choice.ts`, `waitlist/domain/email-policy.ts` and
//! `waitlist/read-model/email-choices.ts`.

use crate::{
    cohort,
    referral::TRIES,
    signup::{self, Maker},
    standing::NO_ID,
    waves,
};
use chase_sets_api_mounts::{Answer, Failed, rows};
use chase_sets_event_store::{
    Append, Expected, Pool, Session, StoreError, Type, append, column, read_stream,
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

pub const STOPPED: &str = "public-presence.waitlist-emails.stopped";
pub const RESUMED: &str = "public-presence.waitlist-emails.resumed";

/// Why an email that waited is not sent.
pub const ENDED: &str = "not sent: the address stopped waitlist emails";

pub const POLICY: &str = "public-presence.waitlist-emails";
pub const NO_TEXT: &str = "Waitlist email policy must have a postalAddress text.";
/// `POSTAL_ADDRESS_MAX_LENGTH`
pub const LONGEST: usize = 300;
pub const NO_ADDRESS: &str = "Set the postal address of waitlist emails before inviting a wave.";

/// More choices than one address will ever make.
const MOST: usize = 100_000;

pub const FIND: &str = "SELECT email, stopped_at IS NOT NULL AS stopped, choice_version AS version
           FROM public_presence_waitlist_email_choices WHERE link_key = $1";

pub const CHOOSE: &str = "UPDATE public_presence_waitlist_email_choices
           SET stopped_at = CASE WHEN $2::boolean THEN NULL ELSE COALESCE(stopped_at, $3::timestamptz) END,
               choice_version = $4::bigint
           WHERE link_key = $1 AND choice_version <= $4::bigint";

pub const END: &str = "UPDATE notification_outbox AS outbox
           SET status = 'failed', claim_owner_id = NULL, claimed_until = NULL, last_error = $3, updated_at = $4::timestamptz
           FROM public_presence_waitlist_email_choices AS choice
           WHERE choice.link_key = $1 AND choice.stopped_at IS NOT NULL
             AND outbox.status IN ('pending', 'sending')
             AND outbox.channel_json::jsonb #>> '{templateData,unsubscribeLink}' = $2";

/// `isWaitlistEmailLinkKey`
fn is_key(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// `waitlistUnsubscribeLink`
fn link(key: &str) -> String {
    format!("https://chasesets.com/unsubscribe?key={key}")
}

/// `waitlistEmailsStreamId`
fn stream_of(email: &str) -> String {
    let email = js::trim(email).to_lowercase();
    format!("public-presence.waitlist-emails-{}", signup::digest(&email))
}

/// What is stored of the choice of an address, and the version of its stream that said so.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Choice {
    stopped: bool,
    version: i64,
}

impl Choice {
    /// The row can be behind its stream when an earlier request ended between the two writes.
    fn after<'a>(self, events: impl IntoIterator<Item = (&'a str, i64)>) -> Self {
        let last = events.into_iter().last();
        last.filter(|(_, version)| *version > self.version)
            .map_or(self, |(kind, version)| Self {
                stopped: kind == STOPPED,
                version,
            })
    }
}

/// `POST /waitlist/emails`, whose answer is the same for a key nobody has.
pub async fn choose(db: &Pool, body: &Value, maker: &Maker) -> Result<Answer, Failed> {
    let (Some(key), Some(wanted)) = (body["key"].as_str(), body["wanted"].as_bool()) else {
        return Ok(cohort::refused(NO_ID));
    };
    if is_key(key) {
        set(db, key, wanted, maker).await?;
    }
    let status = if wanted { "on" } else { "off" };
    Ok(Answer::ok(json!({ "status": status })))
}

async fn set(db: &Pool, key: &str, wanted: bool, maker: &Maker) -> Result<(), Failed> {
    let mut session = db.session().await?;
    for _ in 0..TRIES {
        let rows = session.query(FIND, &[(&key, Type::TEXT)]).await?;
        let Some(row) = rows.first() else {
            return Ok(());
        };
        let email: String = column(row, 0)?;
        let stored = Choice {
            stopped: column(row, 1)?,
            version: column(row, 2)?,
        };
        let stream = stream_of(&email);
        let history = read_stream(&mut session, &stream, MOST).await?;
        let now = stored.after(history.iter().map(|event| (&*event.kind, event.version)));
        let mut version = now.version;
        if now.stopped == wanted {
            let (kind, name) = match wanted {
                true => (RESUMED, "resumedAt"),
                false => (STOPPED, "stoppedAt"),
            };
            let appending = Append {
                stream: &stream,
                expected: Expected::Version(version),
                context: maker.context(),
                events: &[signup::event(kind, json!({ name: maker.at }))],
            };
            // The caller is not told of the commit, which no projection follows and only a known key has.
            match append(&mut session, appending).await {
                Ok(_) => version += 1,
                Err(StoreError::Conflict) => continue,
                Err(error) => return Err(error.into()),
            }
        }
        return keep(&mut session, key, wanted, version, &maker.at).await;
    }
    Err(Failed(
        "a waitlist email choice could not settle beside others".into(),
    ))
}

/// `storeWaitlistEmailChoice`. The two statements commit apart on purpose: the second sees all that was queued
/// before the first.
async fn keep(
    session: &mut Session,
    key: &str,
    wanted: bool,
    version: i64,
    at: &str,
) -> Result<(), Failed> {
    let (text, link) = (Type::TEXT, link(key));
    let chosen = [
        (&key as _, text.clone()),
        (&wanted as _, Type::BOOL),
        (&at as _, text.clone()),
        (&version as _, Type::INT8),
    ];
    session.query(CHOOSE, &chosen).await?;
    let ended = [
        (&key as _, text.clone()),
        (&link as _, text.clone()),
        (&ENDED as _, text.clone()),
        (&at as _, text),
    ];
    session.query(END, &ended).await?;
    Ok(())
}

/// Why no invitation can be sent, which whoever lets a wave in is told: nobody has set our postal address, or
/// the document in force is no such policy.
pub async fn unsendable(db: &Pool, now: &str) -> Result<Option<String>, Failed> {
    let Some(mut document) = waves::document(db, POLICY, now).await? else {
        return Ok(Some(NO_ADDRESS.into()));
    };
    let value = document.remove("value").ok_or_else(rows::unread)?;
    Ok(why(&value))
}

/// `decodeWaitlistEmailPolicyValue`, and what `admitWave` makes of it.
fn why(value: &Value) -> Option<String> {
    let Some(address) = value["postalAddress"].as_str() else {
        return Some(NO_TEXT.into());
    };
    let words = address.split(js::is_whitespace);
    let words: Vec<&str> = words.filter(|word| !word.is_empty()).collect();
    if js::length(&words.join(" ")) > LONGEST {
        return Some(format!(
            "Postal address must be at most {LONGEST} characters."
        ));
    }
    words.is_empty().then(|| NO_ADDRESS.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_is_sixty_four_small_hex_digits() {
        assert!(is_key(&"0a".repeat(32)));
        for none in [
            "",
            "0a",
            &"0A".repeat(32),
            &"0g".repeat(32),
            &"0".repeat(65),
        ] {
            assert!(!is_key(none), "{none}");
        }
    }

    /// As the TypeScript makes them, under Node 24.
    #[test]
    fn a_choice_has_a_stream_of_its_own() {
        let stream = "public-presence.waitlist-emails-18168b370f3593cf585f5a938912a4aa302808b779aa87f159954a2405726e13";
        assert_eq!(
            stream_of(
                " One@Example.test
"
            ),
            stream
        );
        assert_eq!(link("ab"), "https://chasesets.com/unsubscribe?key=ab");
    }

    #[test]
    fn a_later_event_says_more_than_the_row() {
        let stored = Choice {
            stopped: true,
            version: 2,
        };
        assert_eq!(stored.after([]), stored);
        assert_eq!(stored.after([(STOPPED, 1), (RESUMED, 2)]), stored);
        let resumed = Choice {
            stopped: false,
            version: 3,
        };
        assert_eq!(stored.after([(STOPPED, 1), (RESUMED, 3)]), resumed);
    }

    #[test]
    fn a_wave_needs_our_postal_address() {
        let of = |address: Value| why(&json!({ "postalAddress": address }));
        assert_eq!(of(json!("1 Example Street")), None);
        assert_eq!(
            of(json!(format!(
                " {}
",
                "a".repeat(LONGEST)
            ))),
            None
        );
        assert_eq!(
            of(json!("a".repeat(LONGEST + 1))).as_deref(),
            Some("Postal address must be at most 300 characters.")
        );
        assert_eq!(
            of(json!(
                "  
"
            ))
            .as_deref(),
            Some(NO_ADDRESS)
        );
        for none in [json!(null), json!(1)] {
            assert_eq!(of(none).as_deref(), Some(NO_TEXT));
        }
        assert_eq!(why(&json!([])).as_deref(), Some(NO_TEXT));
    }
}
