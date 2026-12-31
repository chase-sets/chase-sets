//! What Amazon SES tells of an email: `parseSesNotificationEvent` and what the gateway makes of it.

use super::{Stop, record::Event};
use chase_sets_projection_runner::{
    js,
    time::{Parsed, parse},
};
use serde::de::IgnoredAny;
use serde_json::{Value, json};

/// None for an event we do not keep.
pub fn event(message: &str, received_at: String) -> Result<Option<Event>, Stop> {
    let read = serde_json::from_str(message);
    // Half a character, or a number no double holds. SNS told us of an event, so it is not to be lost.
    if read.is_err() && serde_json::from_str::<IgnoredAny>(message).is_ok() {
        let why = "the event of Amazon SES holds what this host cannot read";
        return Err(Stop::Failed(why.to_owned()));
    }
    let message: Value = read
        .ok()
        .filter(|message: &Value| message.is_object() || message.is_array())
        .ok_or_else(|| Stop::refused("The SNS message is not an event of Amazon SES."))?;
    let kind = match message["eventType"].as_str() {
        Some("Delivery") => "delivery",
        Some("Bounce") => "bounce",
        Some("Complaint") => "complaint",
        _ => return Ok(None),
    };
    let mail = &message["mail"];
    let id = js::trim(mail["messageId"].as_str().unwrap_or_default());
    if id.is_empty() {
        return Ok(None);
    }
    let recipients = mail["destination"].as_array().into_iter().flatten();
    let recipients: Vec<_> = recipients.filter(|it| it.is_string()).collect();
    // An email can bounce or arrive more than once, so when it did comes before when it was sent.
    let times = [&message[kind]["timestamp"], &mail["timestamp"]];
    let mut times = times.into_iter().filter_map(Value::as_str);
    let occurred_at = times.find(|time| matches!(parse(time), Parsed::Ms(_)));
    let occurred_at = occurred_at.unwrap_or(&received_at);
    Ok(Some(Event::of_email(json!({
        "providerEventId": format!("amazon-ses:{id}:{kind}:{occurred_at}"),
        "providerName": "amazon-ses",
        "eventKind": kind,
        "providerMessageId": id,
        "recipients": recipients,
        "occurredAt": occurred_at,
        "receivedAt": received_at,
    }))))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-12-30T12:00:00.000Z";

    fn told(message: Value) -> Option<Value> {
        let event = event(&message.to_string(), NOW.into()).unwrap();
        event.map(|event| event.payload().clone())
    }

    #[test]
    fn an_event_keeps_what_the_mail_says() {
        let mail = json!({ "messageId": " m-1\n", "timestamp": "2026-12-30T11:00:00.000Z", "destination": ["a@b.test", 1, null, "c@d.test"] });
        let event = told(json!({ "eventType": "Bounce", "mail": mail })).unwrap();
        assert_eq!(
            event.to_string(),
            concat!(
                r#"{"providerEventId":"amazon-ses:m-1:bounce:2026-12-30T11:00:00.000Z","providerName":"amazon-ses","#,
                r#""eventKind":"bounce","providerMessageId":"m-1","recipients":["a@b.test","c@d.test"],"#,
                r#""occurredAt":"2026-12-30T11:00:00.000Z","receivedAt":"2026-12-30T12:00:00.000Z"}"#
            )
        );
    }

    #[test]
    fn a_mail_that_leaves_something_out_is_told_with_what_there_is() {
        let event = told(
            json!({ "eventType": "Delivery", "mail": { "messageId": "m", "destination": "a@b.test" } }),
        );
        let event = event.unwrap();
        assert_eq!(
            (&event["occurredAt"], &event["recipients"]),
            (&json!(NOW), &json!([]))
        );
    }

    #[test]
    fn an_event_was_when_it_says_so_before_its_mail() {
        let (first, sent) = ("2026-12-30T11:00:02Z", "2026-12-30T11:00:00.000Z");
        for (kind, own, mail, is) in [
            ("Bounce", json!(first), json!(sent), first),
            ("Bounce", json!("soon"), json!(sent), sent),
            ("Bounce", json!(5), json!(sent), sent),
            ("Bounce", json!(null), json!([sent]), NOW),
            ("Complaint", json!(first), json!(5), first),
            ("Delivery", json!(""), json!("2026-02-30T00:00:00Z"), NOW),
        ] {
            let event = told(json!({
                "eventType": kind,
                "mail": { "messageId": "m", "timestamp": mail },
                "bounce": { "timestamp": own },
                "complaint": { "timestamp": own },
                "delivery": { "timestamp": own },
            }));
            assert_eq!(event.unwrap()["occurredAt"], is, "{kind} {own} {mail}");
        }
        let event = told(json!({
            "eventType": "Delivery",
            "mail": { "messageId": "m", "timestamp": sent },
            "bounce": { "timestamp": first },
        }));
        assert_eq!(event.unwrap()["occurredAt"], sent);
    }

    #[test]
    fn other_events_are_left_out() {
        for message in [
            json!({ "eventType": "Open", "mail": { "messageId": "m" } }),
            json!({ "eventType": "bounce", "mail": { "messageId": "m" } }),
            json!({ "notificationType": "Bounce", "mail": { "messageId": "m" } }),
            json!({ "eventType": "Bounce", "mail": { "messageId": "  " } }),
            json!({ "eventType": "Bounce", "mail": { "messageId": 7 } }),
            json!({ "eventType": "Bounce" }),
            json!([]),
        ] {
            assert_eq!(told(message.clone()), None, "{message}");
        }
    }

    #[test]
    fn an_event_this_host_cannot_read_is_told_again() {
        for held in [
            r#""\ud800""#,
            "1e999",
            &format!("{}{}", "[".repeat(200), "]".repeat(200)),
        ] {
            let message =
                format!(r#"{{"eventType":"Bounce","mail":{{"messageId":"m"}},"a":{held}}}"#);
            assert!(
                matches!(event(&message, NOW.into()), Err(Stop::Failed(_))),
                "{held}"
            );
        }
    }

    #[test]
    fn what_is_no_event_is_refused() {
        for message in [
            "Successfully validated SNS topic.",
            "",
            "null",
            "{",
            "1",
            "\"Bounce\"",
        ] {
            assert!(
                matches!(event(message, NOW.into()), Err(Stop::Refused(_))),
                "{message}"
            );
        }
    }
}
