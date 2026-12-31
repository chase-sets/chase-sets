//! What a visitor did on the page of the waitlist: counted and logged, and never stored.
//! `analytics.ts`, with what the TypeScript API records of it.

use crate::NAME;
use chase_sets_api_mounts::{Answer, coerce};
use chase_sets_projection_runner::js;
use http::StatusCode;
use opentelemetry::{
    KeyValue, global,
    metrics::{Counter, Meter},
};
use serde_json::{Map, Value};

pub const REFUSED: &str = "Invalid waitlist analytics event.";
pub const COUNTED: &str = "chase_sets_public_presence_waitlist_events_total";
pub const LOGGED: &str = "public_presence.waitlist.analytics_event";
pub const SAID: &str = "Public waitlist analytics event captured.";
const NONE: &str = "none";

pub const EVENTS: [&str; 16] = [
    "landing_page_view",
    "cta_clicked",
    "waitlist_form_started",
    "waitlist_form_submitted",
    "waitlist_signup_succeeded",
    "waitlist_signup_failed",
    "waitlist_signup_attributed",
    "waitlist_role_selected",
    "waitlist_interest_selected",
    "waitlist_marketing_consent_checked",
    "waitlist_cohort_field_saved",
    "referral_link_copied",
    "referral_share_clicked",
    "section_viewed",
    "disclosure_opened",
    "policy_link_clicked",
];

/// What the counter tells apart besides the event, in its order, each with what the pages say of it:
/// `waitlistAnalyticsLabels`. Anything else that is well formed is told as `OTHER`.
pub const LABELS: [(&str, &[&str]); 7] = [
    (
        "section",
        &[
            "hero",
            "game_roster",
            "open_offers",
            "fee_comparison",
            "founders_offer",
            "final_cta",
            "faq",
            "nav",
            "mobile_sticky",
            "desktop_sticky",
            "welcome",
            "fee_calculator",
            "compare_tcgplayer",
            "compare_ebay",
        ],
    ),
    (
        "target",
        &[
            "waitlist_form",
            "waitlist_form_final",
            "founders_terms",
            "fee_comparison_source_note",
            "faq",
            "compare_tcgplayer",
            "compare_ebay",
            "copy_share_link",
            "discord",
            "x",
            "pokemon",
            "magic-the-gathering",
            "yu-gi-oh",
            "disney-lorcana",
            "one-piece-card-game",
        ],
    ),
    ("field", &["email", "role", "interests", "marketingConsent"]),
    ("role", &["buy", "sell", "both"]),
    (
        "interest",
        &[
            "low-sales-fees",
            "bulk-listing",
            "set-completion",
            "pricing-tools",
            "efficient-shipping",
        ],
    ),
    ("variant", &["seller_first_v1", "seller_first_v2"]),
    ("status", &[]),
];
pub const OTHER: &str = "other";
/// Where a visitor came from. Only the log has it.
pub const SOURCES: [&str; 3] = ["utm_source", "utm_medium", "utm_campaign"];

/// One thing a visitor did. What was not told is absent.
#[derive(Debug, Eq, PartialEq)]
pub struct Did {
    event: &'static str,
    labels: [Option<&'static str>; LABELS.len()],
    page_path: Option<String>,
    sources: [Option<String>; SOURCES.len()],
    checked: Option<bool>,
}

/// A part that says more, or something else, than it may refuses all of it.
struct TooMuch;

fn is_label(text: &str) -> bool {
    text.len() <= 80 && text.bytes().all(|it| is_one_of(it, b"_.-"))
}

fn is_source(text: &str) -> bool {
    text.len() <= 120
        && text.starts_with(|first: char| first.is_ascii_alphanumeric())
        && text.bytes().all(|it| is_one_of(it, b" _%+.-"))
}

fn is_path(text: &str) -> bool {
    text.len() <= 160 && text.starts_with('/') && text.bytes().all(|it| is_one_of(it, b"/_.~%=&?-"))
}

fn is_one_of(byte: u8, others: &[u8]) -> bool {
    byte.is_ascii_alphanumeric() || others.contains(&byte)
}

fn part(
    body: &Map<String, Value>,
    name: &str,
    is_allowed: fn(&str) -> bool,
) -> Result<Option<String>, TooMuch> {
    match body.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => {
            let text = js::trim(text);
            let is_told = !text.is_empty() && is_allowed(text);
            is_told.then(|| Some(text.to_owned())).ok_or(TooMuch)
        }
        Some(_) => Err(TooMuch),
    }
}

/// `readOptionalLabel`
fn labels(body: &Map<String, Value>) -> Result<[Option<&'static str>; LABELS.len()], TooMuch> {
    let mut labels = [None; LABELS.len()];
    for (label, (name, known)) in labels.iter_mut().zip(LABELS) {
        let told = part(body, name, is_label)?;
        let known = |told: String| known.iter().copied().find(|known| *known == told);
        *label = told.map(|told| known(told).unwrap_or(OTHER));
    }
    Ok(labels)
}

fn sources(body: &Map<String, Value>) -> Result<[Option<String>; SOURCES.len()], TooMuch> {
    let mut sources = [const { None }; SOURCES.len()];
    for (source, name) in sources.iter_mut().zip(SOURCES) {
        *source = part(body, name, is_source)?;
    }
    Ok(sources)
}

/// `parseWaitlistAnalyticsPayload`
fn read(body: &[u8]) -> Option<Did> {
    let body = coerce::parse(body)?;
    let body = body.as_object()?;
    let named = js::trim(body.get("event")?.as_str()?);
    let event = EVENTS.into_iter().find(|event| *event == named)?;
    let told = || {
        Ok::<_, TooMuch>(Did {
            event,
            labels: labels(body)?,
            page_path: part(body, "page_path", is_path)?,
            sources: sources(body)?,
            checked: body.get("checked").and_then(Value::as_bool),
        })
    };
    told().ok()
}

pub struct Analytics(Counter<u64>);

impl Analytics {
    pub fn for_service() -> Self {
        Self::for_meter(&global::meter("@chase-sets/observability"))
    }

    fn for_meter(meter: &Meter) -> Self {
        Self(meter.u64_counter(COUNTED).build())
    }

    pub fn told(&self, body: &[u8]) -> Answer {
        let Some(did) = read(body) else {
            return Answer::text(StatusCode::BAD_REQUEST, REFUSED);
        };
        self.record(&did);
        Answer::no_content()
    }

    fn record(&self, did: &Did) {
        let of_event = [("context", NAME), ("event", did.event)];
        let labels = LABELS.iter().zip(&did.labels);
        let labels = labels.map(|((name, _), told)| (*name, told.unwrap_or(NONE)));
        let counted: Vec<KeyValue> = of_event
            .into_iter()
            .chain(labels)
            .map(|(name, told)| KeyValue::new(name, told.to_owned()))
            .collect();
        self.0.add(1, &counted);
        let [section, target, field, role, interest, variant, status] = did.labels;
        let [utm_source, utm_medium, utm_campaign] = did.sources.each_ref().map(Option::as_deref);
        tracing::info!(
            r#type = LOGGED,
            event = did.event,
            section,
            target,
            field,
            role,
            interest,
            variant,
            status,
            page_path = did.page_path.as_deref(),
            utm_source,
            utm_medium,
            utm_campaign,
            checked = did.checked,
            "{SAID}"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn told(body: &Value) -> Option<Did> {
        read(body.to_string().as_bytes())
    }

    #[test]
    fn an_event_is_read_with_all_it_tells() {
        let did = told(&json!({
            "event": " cta_clicked ", "section": "hero", "target": "\u{a0}waitlist_form\n", "field": null,
            "variant": "seller_first.v-1", "role": "sell", "page_path": "/?utm_source=launch&utm_campaign=beta%20one~",
            "utm_source": "launch", "utm_medium": "Social + mail", "checked": false, "other": {},
        }));
        let text = |text: &str| Some(text.to_owned());
        let wanted = Did {
            event: "cta_clicked",
            labels: [
                Some("hero"),
                Some("waitlist_form"),
                None,
                Some("sell"),
                None,
                Some(OTHER),
                None,
            ],
            page_path: text("/?utm_source=launch&utm_campaign=beta%20one~"),
            sources: [text("launch"), text("Social + mail"), None],
            checked: Some(false),
        };
        assert_eq!(did, Some(wanted));
        let unchecked = told(&json!({ "event": "section_viewed", "checked": "true" }));
        assert_eq!(unchecked.unwrap().checked, None);
    }

    #[test]
    fn a_part_that_says_more_than_it_may_refuses_all_of_it() {
        let with = |name: &str, value: Value| {
            let mut body = json!({ "event": "cta_clicked" });
            body[name] = value;
            told(&body).is_some()
        };
        for (name, _) in LABELS {
            assert!(with(name, "a".repeat(80).into()), "{name}");
            for bad in ["", " ", "a b", "a@b", "a/b", "\u{e9}", &"a".repeat(81)] {
                assert!(!with(name, bad.into()), "{name}: {bad}");
            }
            for bad in [json!(1), json!(true), json!([]), json!({})] {
                assert!(!with(name, bad), "{name}");
            }
        }
        for name in SOURCES {
            assert!(with(name, "a".repeat(120).into()), "{name}");
            for bad in ["", "-a", "a@b", "a/b", &"a".repeat(121)] {
                assert!(!with(name, bad.into()), "{name}: {bad}");
            }
        }
        assert!(with("page_path", format!("/{}", "a".repeat(159)).into()));
        for bad in [
            "",
            "a",
            "https://a.test",
            "/a b",
            "/#a",
            "/a@b",
            &"/".repeat(161),
        ] {
            assert!(!with("page_path", bad.into()), "{bad}");
        }
    }

    #[test]
    fn a_label_is_what_the_pages_say_or_another() {
        for (at, (name, known)) in LABELS.into_iter().enumerate() {
            let label = |said: &str| {
                told(&json!({ "event": "cta_clicked", name: said }))
                    .unwrap()
                    .labels[at]
            };
            for known in known {
                assert_eq!(label(&format!(" {known} ")), Some(*known), "{name}");
            }
            for unknown in ["none", "Hero", "a"] {
                assert_eq!(label(unknown), Some(OTHER), "{name}: {unknown}");
            }
        }
    }

    #[test]
    fn what_names_no_event_is_refused() {
        for body in [
            "",
            "{",
            "null",
            "[]",
            "\"cta_clicked\"",
            "{}",
            r#"{ "event": null }"#,
            r#"{ "event": 1 }"#,
            r#"{ "event": "" }"#,
            r#"{ "event": "email_submitted" }"#,
            r#"{ "event": "CTA_CLICKED" }"#,
        ] {
            assert_eq!(read(body.as_bytes()), None, "{body}");
        }
        assert!(read("\u{feff}{ \"event\": \"section_viewed\" }".as_bytes()).is_some());
    }
}
