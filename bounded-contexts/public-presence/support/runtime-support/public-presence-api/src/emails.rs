//! Whether an address wants news and invitations from the waitlist, which it says by the link in each of them:
//! the `/waitlist/emails` route of `api.ts`, `setWaitlistEmails` of `waitlist/api/runtime.ts`,
//! `waitlist/domain/email-choice.ts`, `waitlist/domain/email-policy.ts` and
//! `waitlist/read-model/email-choices.ts`.

use crate::{
    cohort,
    signup::{self, Maker},
    standing::NO_ID,
    waves,
};
use chase_sets_api_mounts::{Answer, Failed, rows};
use chase_sets_event_store::{Append, Expected, Pool, Session, Type, append, column, read_stream};
use chase_sets_policy_documents::{SOURCE, Stop, governed::Governed};
use chase_sets_projection_runner::js;
use http::StatusCode;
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
pub const NO_LINK: &str = "This unsubscribe link does not work.";

/// Our postal address as an operator sets it at the policy console.
pub const GOVERNED: Governed = Governed {
    key: POLICY,
    source: SOURCE,
    decode: |value| {
        let address = decode(value).map_err(Stop::Refused)?;
        Ok(json!({ "postalAddress": address }))
    },
};

/// More choices than one address will ever make.
const MOST: usize = 100_000;

pub const FIND: &str = "SELECT email, stopped_at IS NOT NULL AS stopped, choice_version AS version
           FROM public_presence_waitlist_email_choices WHERE link_key = $1 FOR UPDATE";

pub const CHOOSE: &str = "UPDATE public_presence_waitlist_email_choices
           SET stopped_at = CASE WHEN $2::boolean THEN NULL ELSE COALESCE(stopped_at, $3::timestamptz) END,
               choice_version = $4::bigint
           WHERE link_key = $1 AND choice_version <= $4::bigint";

pub const END: &str = "UPDATE notification_outbox AS outbox
           SET status = 'failed', claim_owner_id = NULL, claimed_until = NULL, last_error = $2, updated_at = $3::timestamptz
           FROM public_presence_waitlist_email_choices AS choice
           WHERE choice.link_key = $1 AND choice.stopped_at IS NOT NULL
             AND outbox.status IN ('pending', 'sending')
             AND outbox.channel_json::jsonb #>> '{templateData,unsubscribeLink}' LIKE '%?key=' || choice.link_key";

/// `isWaitlistEmailLinkKey`
fn is_key(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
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
    /// The events decide should the row ever be behind them, as after a restore of one without the other.
    fn after<'a>(self, events: impl IntoIterator<Item = (&'a str, i64)>) -> Self {
        let last = events.into_iter().last();
        last.filter(|(_, version)| *version > self.version)
            .map_or(self, |(kind, version)| Self {
                stopped: kind == STOPPED,
                version,
            })
    }
}

/// `POST /waitlist/emails`. A key nobody has and a text that is no key are refused alike.
pub async fn choose(db: &Pool, body: &Value, maker: &Maker) -> Result<Answer, Failed> {
    let (Some(key), Some(wanted)) = (body["key"].as_str(), body["wanted"].as_bool()) else {
        return Ok(cohort::refused(NO_ID));
    };
    if !is_key(key) || !set(db, key, wanted, maker).await? {
        return Ok(Answer::error(StatusCode::NOT_FOUND, "not_found", NO_LINK));
    }
    let status = if wanted { "on" } else { "off" };
    Ok(Answer::ok(json!({ "status": status })))
}

/// The event, the choice and the end of what waits are stored together or not at all. False for a key nobody has.
async fn set(db: &Pool, key: &str, wanted: bool, maker: &Maker) -> Result<bool, Failed> {
    let mut session = db.session().await?;
    session.begin().await?;
    match stored(&mut session, key, wanted, maker).await {
        Ok(found) => {
            session.commit().await?;
            Ok(found)
        }
        Err(error) => {
            // A connection that cannot roll back is closed, which does.
            let _ = session.rollback().await;
            Err(error)
        }
    }
}

async fn stored(
    session: &mut Session,
    key: &str,
    wanted: bool,
    maker: &Maker,
) -> Result<bool, Failed> {
    let text = Type::TEXT;
    let rows = session.query(FIND, &[(&key, text.clone())]).await?;
    let Some(row) = rows.first() else {
        return Ok(false);
    };
    let email: String = column(row, 0)?;
    let choice = Choice {
        stopped: column(row, 1)?,
        version: column(row, 2)?,
    };
    let stream = stream_of(&email);
    let history = read_stream(session, &stream, MOST).await?;
    let now = choice.after(history.iter().map(|event| (&*event.kind, event.version)));
    let mut version = now.version;
    if now.stopped == wanted {
        let (kind, name) = match wanted {
            true => (RESUMED, "resumedAt"),
            false => (STOPPED, "stoppedAt"),
        };
        // The caller is not told of the commit, which no projection follows.
        let appending = Append {
            stream: &stream,
            expected: Expected::Version(version),
            context: maker.context(),
            events: &[signup::event(kind, json!({ name: maker.at }))],
        };
        append(session, appending).await?;
        version += 1;
    }
    let at = &maker.at;
    let chosen = [
        (&key as _, text.clone()),
        (&wanted as _, Type::BOOL),
        (at as _, text.clone()),
        (&version as _, Type::INT8),
    ];
    session.query(CHOOSE, &chosen).await?;
    let ended = [
        (&key as _, text.clone()),
        (&ENDED as _, text.clone()),
        (at as _, text),
    ];
    session.query(END, &ended).await?;
    Ok(true)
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

/// `decodeWaitlistEmailPolicyValue`: our postal address in one line, or why the value holds none.
fn decode(value: &Value) -> Result<String, String> {
    let address = value["postalAddress"].as_str().ok_or(NO_TEXT)?;
    let words = address.split(js::is_whitespace);
    let words: Vec<&str> = words.filter(|word| !word.is_empty()).collect();
    let line = words.join(" ");
    if js::length(&line) > LONGEST {
        return Err(format!(
            "Postal address must be at most {LONGEST} characters."
        ));
    }
    Ok(line)
}

/// What `admitWave` makes of it.
fn why(value: &Value) -> Option<String> {
    match decode(value) {
        Ok(address) => address.is_empty().then(|| NO_ADDRESS.into()),
        Err(words) => Some(words),
    }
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
    fn our_postal_address_is_set_in_one_line() {
        let set = |value: Value| (GOVERNED.decode)(&value);
        let address = "Chase Sets Limited, PO Box 164, Maize, KS 67101-0164";
        let stored = json!({ "postalAddress": address });
        assert_eq!(set(stored.clone()), Ok(stored.clone()));
        let given = address.replace(", ", ",\n ");
        assert_eq!(
            set(json!({ "postalAddress": format!(" {given}\t"), "more": 1 })),
            Ok(stored)
        );
        let none = json!({ "postalAddress": "" });
        assert_eq!(set(none.clone()), Ok(none));
        assert_eq!(set(json!(address)), Err(Stop::Refused(NO_TEXT.into())));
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
