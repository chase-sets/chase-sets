//! Telling somebody that how they sign in has changed: `features/sign-in/api/sign-in-method-notice.ts` and the
//! message of `features/sign-in/integrations/notifications/notification-intents.ts`.

use crate::{
    changes::{Ended, late},
    outbox::{self, Source},
};
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::{Session, Trace, Type, column, create_id, now};
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::{Value, json};

/// `listSecurityNoticeEmails`
const ADDRESSES: &str = "SELECT primary_email AS email FROM auth_identity_users \
        WHERE user_id = $1 AND primary_email <> '' \
    UNION SELECT email FROM auth_identity_user_emails WHERE user_id = $1 AND is_verified \
    ORDER BY email";
pub const PROJECTION: &str = "auth-sign-in-method-changed-notification-intent";
/// Of the marketplace's page where they look after how they sign in.
const PAGE: &str = "/account/security";

/// `SignInMethodChange`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Notice {
    PasswordSet,
    PasswordChanged,
    PasskeyAdded,
    PasskeyRemoved,
}

impl Notice {
    /// The subject, and what happened.
    fn words(self) -> [&'static str; 2] {
        match self {
            Self::PasswordSet => [
                "A password was added to your Chase Sets account",
                "A password was added to your account",
            ],
            Self::PasswordChanged => [
                "Your Chase Sets password was changed",
                "Your password was changed",
            ],
            Self::PasskeyAdded => [
                "A passkey was added to your Chase Sets account",
                "A passkey was added to your account",
            ],
            Self::PasskeyRemoved => [
                "A passkey was removed from your Chase Sets account",
                "A passkey was removed from your account",
            ],
        }
    }
}

/// Keeps an email for each address of theirs, in the transaction that stores the change, so that there is never one
/// without the other. Somebody without an address is not told.
pub async fn keep(
    session: &mut Session,
    user: &str,
    notice: Notice,
    site: &str,
    trace: Option<&Trace>,
) -> Result<(), Ended> {
    let rows = session.query(ADDRESSES, &[(&user, Type::TEXT)]).await;
    let rows = rows.map_err(late)?;
    let addresses = rows.iter().map(|row| column::<String>(row, 0));
    let addresses = addresses.collect::<Result<Vec<_>, _>>()?;
    if addresses.is_empty() {
        return Ok(());
    }
    let (id, at) = (create_id("cmd"), now());
    let request = trace.map_or(id.as_str(), |trace| &trace.trace_id);
    let written = written(&at).ok_or_else(|| Failed("a time that cannot be written".into()))?;
    let message = message(notice, &written, &addresses, site, (&id, request));
    let source = Source {
        id: &id,
        projection: PROJECTION,
        at: &at,
        tries: outbox::TRIES,
    };
    outbox::send(session, &message, &source).await
}

/// `mapSignInMethodChangedToNotification`. Each address has an email of its own, so that none shows another.
fn message(
    notice: Notice,
    at: &str,
    addresses: &[String],
    site: &str,
    (id, request): (&str, &str),
) -> Value {
    // The name of a template, and no table.
    const TEMPLATE: &str = "auth_sign_in_method_changed";
    let [subject, happened] = notice.words();
    let headline = format!("{happened} on {at} UTC.");
    let data = json!({ "headline": headline, "securityLink": format!("{site}{PAGE}") });
    let channels = addresses.iter().map(|address| {
        json!({
            "channel": "email",
            "to": [{ "email": address }],
            "subject": subject,
            "templateId": TEMPLATE,
            "templateVersion": 1,
            "templateData": data,
        })
    });
    json!({
        "messageType": "auth.sign-in-method.changed",
        "criticality": "security",
        "title": subject,
        "body": headline,
        "templateId": TEMPLATE,
        "templateVersion": 1,
        "locale": "en",
        "templateData": data,
        "channels": channels.collect::<Vec<_>>(),
        "idempotencyKey": format!("auth:sign-in-method-changed:{id}"),
        "correlationId": request,
        "actor": { "userId": null, "accountId": null },
    })
}

/// A time as `Intl.DateTimeFormat` writes it in American English, with the long date and the short time of UTC.
fn written(at: &str) -> Option<String> {
    const MONTHS: &str =
        "January February March April May June July August September October November December";
    let Parsed::Ms(ms) = time::parse(at) else {
        return None;
    };
    let minutes = ms.div_euclid(60_000);
    let (year, month, day) = time::civil_from_days(minutes.div_euclid(24 * 60));
    let month = MONTHS.split(' ').nth(usize::try_from(month - 1).ok()?)?;
    let minutes = minutes.rem_euclid(24 * 60);
    let (hour, minute) = (minutes / 60, minutes % 60);
    let half = if hour < 12 { "AM" } else { "PM" };
    let hour = match hour % 12 {
        0 => 12,
        hour => hour,
    };
    Some(format!(
        "{month} {day}, {year} at {hour}:{minute:02} {half}"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The texts are what Node writes of these times.
    #[test]
    fn a_time_is_written_as_the_email_says_it() {
        for (at, text) in [
            ("2026-12-30T00:05:59.999Z", "December 30, 2026 at 12:05 AM"),
            ("2026-01-02T12:00:00.000Z", "January 2, 2026 at 12:00 PM"),
            ("2028-02-29T23:59:00.000Z", "February 29, 2028 at 11:59 PM"),
            ("2026-07-04T09:30:00.000Z", "July 4, 2026 at 9:30 AM"),
        ] {
            assert_eq!(written(at).as_deref(), Some(text));
        }
        assert_eq!(written("soon"), None);
    }

    #[test]
    fn nobody_sees_the_address_of_another() {
        let to = ["a@example.test", "b@example.test"].map(str::to_owned);
        let site = "https://shop.example";
        let told = message(Notice::PasswordChanged, "today", &to, site, ("cmd_1", "t"));
        assert_eq!(told["body"], "Your password was changed on today UTC.");
        let link = &told["templateData"]["securityLink"];
        assert_eq!(link, "https://shop.example/account/security");
        let channels = told["channels"].as_array().unwrap();
        assert_eq!(channels.len(), 2);
        for (channel, address) in channels.iter().zip(&to) {
            assert_eq!(channel["to"], json!([{ "email": address }]));
            assert_eq!(channel.to_string().matches("@example.test").count(), 1);
        }
    }
}
