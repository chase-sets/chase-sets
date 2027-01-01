use super::*;

fn with(base: Value, changes: Value) -> String {
    let mut all = base.as_object().unwrap().clone();
    for (name, value) in changes.as_object().unwrap() {
        if value == "(absent)" {
            all.shift_remove(name);
        } else {
            all.insert(name.clone(), value.clone());
        }
    }
    Value::Object(all).to_string()
}

fn message(changes: Value, channel: Value) -> Message {
    let base = json!({
        "messageType": "ordering.order.confirmed",
        "criticality": "operational",
        "title": "Title",
        "body": "Body",
        "templateId": "order_confirmed",
        "templateVersion": 1,
        "locale": "en",
        "templateData": {},
        "channels": [channel],
        "idempotencyKey": "key_1",
        "correlationId": "trace_1",
        "actor": { "userId": null, "accountId": null },
    });
    Message::read(&with(base, changes), &channel.to_string()).unwrap()
}

fn email() -> Value {
    json!({ "channel": "email", "to": [{ "email": "buyer@example.test", "name": "Buyer" }] })
}

fn web() -> Value {
    json!({ "channel": "web", "recipient": { "userId": null, "accountId": "acc_web" } })
}

#[test]
fn a_message_without_what_a_delivery_needs_is_not_read() {
    let whole = json!({
        "messageType": "a.b", "criticality": "commerce", "title": "", "body": "",
        "templateId": "t", "templateVersion": 1, "templateData": {},
        "idempotencyKey": "k", "correlationId": "c",
    });
    let channel = email().to_string();
    assert!(Message::read(&whole.to_string(), &channel).is_some());
    for name in whole.as_object().unwrap().keys() {
        let absent = with(whole.clone(), json!({ name: "(absent)" }));
        assert_eq!(Message::read(&absent, &channel), None, "{name}");
        let wrong = with(whole.clone(), json!({ name: [1] }));
        assert_eq!(Message::read(&wrong, &channel), None, "{name}");
    }
    let whole = whole.to_string();
    for (message, channel) in [
        ("", channel.as_str()),
        ("[]", &channel),
        (&whole, "null"),
        (&whole, "{}"),
        (&whole, "{\"channel\":7}"),
        // JavaScript keeps half of a surrogate pair, which no column can hold.
        (&whole, "{\"channel\":\"\\ud800\"}"),
    ] {
        assert_eq!(Message::read(message, channel), None, "{channel}");
    }
}

#[test]
fn preferences_are_the_named_recipient_s_or_the_actor_s_or_the_feed_s() {
    let account = |changes| message(changes, web()).account().map(str::to_owned);
    let actor = json!({ "userId": null, "accountId": "acc_actor" });
    assert_eq!(account(json!({})), Some("acc_web".into()));
    assert_eq!(account(json!({ "actor": actor })), Some("acc_actor".into()));
    let named = json!({ "actor": actor, "recipientAccountId": "acc_named" });
    assert_eq!(account(named), Some("acc_named".into()));
    // A recipient known to have no account has no preferences, whoever acted.
    let nobody = json!({ "actor": actor, "recipientAccountId": null });
    assert_eq!(account(nobody), None);
    assert_eq!(message(json!({}), email()).account(), None);
}

#[test]
fn a_preference_stops_only_what_an_account_may_turn_off() {
    let off = |key: &str| vec![(key.to_owned(), false)];
    let on = |channel: &str, changes: Value, saved: Option<&[(String, bool)]>| {
        message(changes, json!({ "channel": channel })).wanted(saved)
    };
    let none = || json!({});
    for channel in ["web", "email", "push", "sms", "rcs"] {
        // Without an account every channel is on, the unoffered ones included.
        assert!(on(channel, none(), None), "{channel}");
        let offered = !matches!(channel, "sms" | "rcs");
        assert_eq!(on(channel, none(), Some(&[])), offered, "{channel}");
        let chosen = off(channel);
        let stops = matches!(channel, "web" | "email");
        assert_eq!(on(channel, none(), Some(&chosen)), offered && !stops);
        for mandatory in [
            json!({ "criticality": "security", "category": "product-alerts" }),
            json!({ "criticality": "commerce" }),
            json!({ "category": "order-critical" }),
            json!({ "category": "legal" }),
        ] {
            assert!(on(channel, mandatory, Some(&chosen)), "{channel}");
        }
    }
    let alerts = off("product-alerts");
    let alert = || json!({ "criticality": "commerce", "category": "product-alerts" });
    assert!(!on("email", alert(), Some(&alerts)));
    assert!(on("email", alert(), Some(&off("web"))));
    assert!(on("email", none(), Some(&alerts)));
    let kept = [("email".to_owned(), true)];
    assert!(on("email", none(), Some(&kept)));
}

#[test]
fn a_follow_up_needs_its_case_s_leave() {
    let follow = |data: Value| {
        let changes = json!({
            "messageType": "customer-feedback.case.follow-up-requested",
            "templateData": data,
            "templateVersion": 2,
            "recipientAccountId": "acc_1",
        });
        message(changes, email())
    };
    assert!(matches!(
        message(json!({}), email()).leave(),
        Leave::NotNeeded
    ));
    for data in [
        json!({}),
        json!({ "caseId": "fbc_1" }),
        json!({ "caseId": " ", "consentVersion": "v1" }),
        json!({ "caseId": "fbc_1", "consentVersion": 1 }),
    ] {
        assert!(matches!(follow(data).leave(), Leave::Refused));
    }
    let named = follow(json!({ "caseId": "fbc_1", "consentVersion": " v1" }));
    let Leave::Asked(asked) = named.leave() else {
        panic!("not asked");
    };
    assert_eq!((asked.case, asked.consent_version), ("fbc_1", " v1"));
    assert_eq!(asked.recipient, Some(&json!("acc_1")));
    assert_eq!(asked.channel, Some(&json!("email")));
    assert_eq!(asked.template, Some(&json!(2)));
}

#[test]
fn the_feed_shows_the_channel_s_own_words_first() {
    let plain = message(json!({ "actionHref": " /account " }), web());
    let shown = plain.web().unwrap();
    assert_eq!((shown.user, shown.account), (None, Some("acc_web")));
    assert_eq!((shown.title, shown.body), ("Title", "Body"));
    assert_eq!(shown.action, Some("/account"));
    let own = json!({
        "channel": "web", "recipient": { "userId": "usr_1" },
        "title": " Own ", "body": "  ", "actionHref": "/own",
    });
    let own = message(json!({ "actionHref": "/account" }), own);
    let shown = own.web().unwrap();
    assert_eq!((shown.user, shown.account), (Some("usr_1"), None));
    assert_eq!((shown.title, shown.body), ("Own", "Body"));
    assert_eq!(shown.action, Some("/own"));
    for recipient in [
        json!(null),
        json!({}),
        json!({ "userId": "", "accountId": null }),
    ] {
        let nobody = json!({ "channel": "web", "recipient": recipient });
        assert_eq!(message(json!({}), nobody).web(), None);
    }
}

#[test]
fn an_email_takes_the_channel_s_own_subject_template_and_data() {
    let plain = message(json!({ "templateData": { "a": 1, "b": 2 } }), email())
        .mail()
        .unwrap();
    assert_eq!(plain.to, ["buyer@example.test"]);
    assert!(plain.cc.is_empty() && plain.bcc.is_empty());
    assert_eq!(
        (plain.subject.as_str(), plain.template_id.as_str()),
        ("Title", "order_confirmed")
    );
    assert_eq!(plain.template_version, "1");
    let own = json!({
        "channel": "email", "to": [{ "email": "a@example.test" }, { "email": "b@example.test" }],
        "cc": [{ "email": "c@example.test" }], "bcc": [{ "email": "d@example.test" }],
        "subject": " Own ", "templateId": " own_template ", "templateVersion": 2.5,
        "templateData": { "c": 3, "a": 4 },
    });
    let own = message(json!({ "templateData": { "a": 1, "b": 2 } }), own)
        .mail()
        .unwrap();
    assert_eq!(own.to, ["a@example.test", "b@example.test"]);
    assert_eq!(
        (own.cc, own.bcc),
        (vec!["c@example.test".into()], vec!["d@example.test".into()])
    );
    assert_eq!(
        (own.subject.as_str(), own.template_id.as_str()),
        ("Own", "own_template")
    );
    assert_eq!(own.template_version, "2.5");
    // A key the channel repeats keeps its place, as a spread does.
    assert_eq!(
        Value::Object(own.data).to_string(),
        r#"{"a":4,"b":2,"c":3}"#
    );
    for to in [json!(null), json!([]), json!([{}]), json!("a@example.test")] {
        let nobody = json!({ "channel": "email", "to": to });
        assert_eq!(message(json!({}), nobody).mail(), None);
    }
}

#[test]
fn customer_feedback_is_told_of_its_own_deliveries() {
    let data = json!({
        "sourceTenantId": "tnt_1", "caseId": "fbc_1", "attentionId": "att_1", "digestId": "dig_1",
    });
    let report = |kind: &str, changes: Value| {
        let mut all = json!({ "messageType": kind, "templateData": data, "templateVersion": 3 });
        for (name, value) in changes.as_object().unwrap() {
            all[name] = value.clone();
        }
        message(all, email()).report(
            "dlv_1",
            Outcome::Exhausted,
            5,
            5,
            "2026-12-24T00:00:00.000Z",
        )
    };
    for (kind, purpose, case, attention, digest) in [
        (
            "attention-requested",
            "attention",
            json!("fbc_1"),
            json!("att_1"),
            json!(null),
        ),
        (
            "follow-up-requested",
            "follow-up",
            json!("fbc_1"),
            json!(null),
            json!(null),
        ),
        (
            "attention-digest",
            "digest",
            json!(null),
            json!(null),
            json!("dig_1"),
        ),
    ] {
        let told = report(&format!("customer-feedback.case.{kind}"), json!({})).unwrap();
        assert_eq!(
            (told.tenant.as_str(), told.account.as_str()),
            ("tnt_1", "acc_platform")
        );
        assert_eq!(told.trace, "trace_1");
        // sha256 of "dlv_1", 5 and "retry-exhausted" with a NUL between them.
        assert_eq!(
            told.stream,
            format!("notifications.customer-feedback-delivery-{DIGEST}")
        );
        assert_eq!(
            told.payload,
            json!({
                "eventSchemaVersion": 1, "purpose": purpose, "caseId": case,
                "attentionId": attention, "digestId": digest, "deliveryReference": "dlv_1",
                "outcome": "retry-exhausted", "channel": "email", "templateVersion": 3,
                "attemptCount": 5, "maxAttempts": 5, "reportedAt": "2026-12-24T00:00:00.000Z",
            })
        );
    }
    let digest = "customer-feedback.case.attention-digest";
    let named = report(digest, json!({ "recipientAccountId": "acc_1" })).unwrap();
    assert_eq!(named.account, "acc_1");
    assert_eq!(report("ordering.order.confirmed", json!({})), None);
    assert_eq!(
        report(digest, json!({ "templateData": { "digestId": "dig_1" } })),
        None
    );
}

const DIGEST: &str = "eeef852fe01f450de4167966175212c900b9a2eb9c86cfccfc80e441b5d28217";

#[test]
fn a_retry_waits_longer_each_time_up_to_a_quarter_of_an_hour() {
    let waits = [1, 2, 4, 30, 31, i32::MAX].map(retry_seconds);
    assert_eq!(waits, [30, 60, 120, 900, 900, 900]);
}

#[test]
fn only_a_plain_message_type_is_logged() {
    let label = |kind: &str| {
        message(json!({ "messageType": kind }), email())
            .label()
            .to_owned()
    };
    assert_eq!(
        label("ordering.order.confirmed"),
        "ordering.order.confirmed"
    );
    for kind in ["", "a b", "a@example.test", &"a".repeat(97)] {
        assert_eq!(label(kind), "message");
    }
}

fn rendered(template: &str, subject: &str, data: Value) -> Option<Rendered> {
    let changes = json!({ "templateId": template, "title": subject, "templateData": data });
    render(&message(changes, email()).mail().unwrap())
}

/// The text of each template, with its data present and absent.
#[test]
fn every_template_writes_the_incumbent_s_lines() {
    for (template, data, lines) in [
        (
            "auth_magic_link",
            json!({ "magicLink": "https://x.test/a" }),
            "Use this secure link to sign in to Chase Sets:|https://x.test/a||This link expires soon. If you did not request this email, you can ignore it.",
        ),
        (
            "auth_invitation_acceptance_link",
            json!({ "accountName": null, "invitationLink": "https://x.test/i" }),
            "You've been invited to a Chase Sets account as member.|Accept your invitation:|https://x.test/i||This secure link expires soon.",
        ),
        (
            "auth_guest_checkout_claim_link",
            json!({}),
            "Use this secure link to save your guest checkout order to your Chase Sets account:|||This link expires soon. If you did not request this email, you can ignore it.",
        ),
        (
            "auth_sign_in_method_changed",
            json!({ "headline": "H", "securityLink": "https://x.test/s" }),
            "H|If this was you, you don't need to do anything.|If it wasn't you, someone else may be able to sign in to your account. Set a new password, which signs out every other browser, and remove any passkey you don't recognize:|https://x.test/s||If you can't sign in, ask for an email link on the sign-in page. If you need help, contact support@chasesets.com.",
        ),
        (
            "waitlist_signup_confirmation",
            json!({ "intro": "" }),
            "You are on the Chase Sets early access list.||We will send launch updates and beta invites as access opens.",
        ),
        (
            "order_confirmed",
            json!({ "orderReference": "ORD-1", "orderTotal": 18.50 }),
            "Your Chase Sets order has been confirmed.|Order reference: ORD-1|Order total: 18.5",
        ),
        (
            "order_cancelled",
            json!({ "headline": "H", "moneyLine": "M", "purchaseHref": "/p" }),
            "H|M|/p",
        ),
        (
            "support_request_opened",
            json!({ "supportRequestId": "sup_1", "orderId": "ord_1", "flowType": "f" }),
            "Your Chase Sets support request was opened.|Support reference: sup_1|Order: ord_1|Issue: f",
        ),
        (
            "support_request_resolved",
            json!({ "supportReference": "SUP-1", "supportRequestId": "sup_1", "resolutionType": "r" }),
            "Your Chase Sets support request was resolved.|Support reference: SUP-1|Order: |Issue: |Resolution: r",
        ),
        (
            "payment_captured",
            json!({ "paymentReference": "ORD-1", "amount": "20.00", "currencyCode": "USD" }),
            "Your Chase Sets payment was received.|Payment reference: ORD-1|Amount: 20.00 USD",
        ),
        (
            "shipment_delivered",
            json!({ "orderReference": "ORD-1", "trackingNumber": "94" }),
            "Your Chase Sets shipment has been delivered.|Order reference: ORD-1|Tracking number: 94",
        ),
        (
            "waitlist_nurture_welcome",
            json!({
                "intro": " ", "founders": "F", "detailsLink": null, "welcomeLink": "https://x.test/w",
                "foundersTermsLink": "https://x.test/t", "discordInviteLink": "https://x.test/d",
                "referralLink": "https://x.test/r", "unsubscribeLink": "https://x.test/u", "postalAddress": "P",
            }),
            "Your Chase Sets early access update is ready.|F|Open the next step:|https://x.test/w|Read the founders offer terms:|https://x.test/t|Open your founders circle Discord invite:|https://x.test/d|Your referral link:|https://x.test/r||You received this early-access email because you joined the Chase Sets waitlist.|Stop news and invitations from the waitlist:|https://x.test/u|P",
        ),
        (
            "waitlist_nurture_wave_admitted",
            json!({
                "headline": "H", "detailsLink": "", "welcomeLink": "w", "preferencesLink": "https://x.test/p", "unsubscribeLink": "https://x.test/u", "postalAddress": "P",
            }),
            "H||Manage early-access email preferences:|https://x.test/p|Stop news and invitations from the waitlist:|https://x.test/u|P",
        ),
        (
            "waitlist_beta_invitation",
            json!({ "headline": "H", "intro": "I", "detailsLink": "https://x.test/r", "unsubscribeLink": "https://x.test/u", "postalAddress": "P" }),
            "H|I|Open the next step:|https://x.test/r||You received this early-access email because you joined the Chase Sets waitlist.|Stop news and invitations from the waitlist:|https://x.test/u|P",
        ),
        (
            "order_payment_deadline_cancelled",
            json!({ "z": "last", "a": true, "n": null }),
            "A Chase Sets account update is available.|z: last|a: true|n: ",
        ),
    ] {
        let text = rendered(template, "Subject", data).unwrap().text;
        let lines = lines.replace('|', "\n");
        assert_eq!(
            text,
            format!("Subject\n\n{lines}\n\nChase Sets"),
            "{template}"
        );
    }
}

/// A mail program is told of the link of an email that has to have one, and such an
/// email is refused without it or without our postal address.
#[test]
fn news_is_not_rendered_without_its_link_and_our_postal_address() {
    for template in ["waitlist_nurture_later", "waitlist_beta_invitation"] {
        let url = |link: Value, address: Value| {
            let data = json!({ "unsubscribeLink": link, "postalAddress": address });
            rendered(template, "S", data).map(|email| email.unsubscribe_url.unwrap())
        };
        let link = json!("https://x.test/u");
        assert_eq!(
            url(link.clone(), json!("P")).as_deref(),
            Some("https://x.test/u")
        );
        for missing in [json!(""), json!(null)] {
            assert_eq!(url(missing.clone(), json!("P")), None);
            assert_eq!(url(link.clone(), missing), None);
        }
        assert_eq!(rendered(template, "S", json!({})), None);
    }
    let data = json!({ "unsubscribeLink": "https://x.test/u", "postalAddress": "P" });
    let other = rendered("waitlist_signup_confirmation", "S", data).unwrap();
    assert_eq!(other.unsubscribe_url, None);
}

#[test]
fn a_list_or_an_object_is_not_rendered() {
    assert_eq!(rendered("order_confirmed", "S", json!({ "x": [] })), None);
    assert_eq!(rendered("order_confirmed", "S", json!({ "x": {} })), None);
}

#[test]
fn the_page_escapes_its_words_and_links_its_addresses() {
    let data = json!({
        "headline": "<b> & 'c' \"d\"",
        "moneyLine": "See https://x.test/?a=1&b=2, http:// and http://y.test\u{85}z<",
        "purchaseHref": " Chase Sets ",
    });
    let html = rendered("order_cancelled", "A <B>", data).unwrap().html;
    assert_eq!(html.matches("A &lt;B&gt;").count(), 2);
    let lines: Vec<&str> = html
        .split("<p style=")
        .skip(1)
        .map(|line| {
            line.split_once('>')
                .unwrap()
                .1
                .split("</p>")
                .next()
                .unwrap()
        })
        .collect();
    let link = |to: &str| format!("<a href=\"{to}\" rel=\"noopener noreferrer\">{to}</a>");
    assert_eq!(
        lines,
        [
            "&lt;b&gt; &amp; &#39;c&#39; &quot;d&quot;".to_owned(),
            // An address runs to a blank, taking the comma and the escaped sign.
            format!(
                "See {} http:// and {}",
                link("https://x.test/?a=1&amp;b=2,"),
                link("http://y.test\u{85}z&lt;")
            ),
        ]
    );
    assert_eq!(html.matches("font-size:18px;font-weight:600").count(), 1);
    assert_eq!(html.matches("font-size:15px;font-weight:400").count(), 1);
}

fn source(text: &str) -> String {
    text.replace("\r\n", "\n")
}

/// FNV-1a over the text, a stable fingerprint of the incumbent source.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// The text from `start` to the first `end` after it, inclusive.
fn slice<'a>(text: &'a str, start: &str, end: &str) -> &'a str {
    let from = text.find(start).unwrap_or_else(|| panic!("{start}"));
    let to = from + text[from..].find(end).unwrap() + end.len();
    &text[from..to]
}

/// Each page's length and fingerprint are of the one the incumbent renderer
/// writes for the same message.
#[test]
fn a_whole_page_is_the_incumbent_s() {
    let words = json!({
        "headline": "<b> & 'c' \"d\"",
        "moneyLine": "See https://x.test/?a=1&b=2, http:// and http://y.test\u{85}z<",
        "purchaseHref": " Chase Sets ",
    });
    for (subject, data, length, hash) in [
        ("A <B>", words, 2335, 0x11ad_d541_c24d_6e7e),
        ("S", json!({ "headline": "H" }), 1928, 0xfd72_90c9_016a_2a10),
    ] {
        let html = rendered("order_cancelled", subject, data).unwrap().html;
        assert_eq!((html.len(), fnv(&html)), (length, hash), "{html}");
    }
}

#[test]
fn the_incumbent_s_code_is_unchanged() {
    let outbox = source(include_str!(
        "../../../../../../../infrastructure/notification-outbox/index.ts"
    ));
    let feed = source(include_str!(
        "../../../../../../../infrastructure/web-notifications/index.ts"
    ));
    let messaging = source(include_str!(
        "../../../../../../../contracts/outbound-messaging/index.ts"
    ));
    let ses = source(include_str!(
        "../../../../../../../infrastructure/ses-email/index.ts"
    ));
    let runners = source(include_str!(
        "../../../../../support/runtime-support/worker-jobs.ts"
    ));
    let renderer = source(include_str!(
        "../../../../../support/runtime-support/email-template-renderer.ts"
    ));
    let report = source(include_str!(
        "../../../domain/customer-feedback-delivery.ts"
    ));
    let preferences = source(include_str!(
        "../../../../preferences/domain/preferences.ts"
    ));
    let guard = source(include_str!(
        "../../../../../../customer-feedback/features/attention/integrations/notifications/delivery-authorization.ts"
    ));
    let choices = source(include_str!(
        "../../../../../../public-presence/features/waitlist/read-model/email-choices.ts"
    ));
    let waitlist = source(include_str!(
        "../../../../../../public-presence/features/waitlist/integrations/transactional-email/waitlist-send-check.ts"
    ));
    let end = "\n}\n";
    for (name, text, length, hash) in [
        (
            "the dispatcher",
            slice(
                &outbox,
                "export function createNotificationOutboxDispatcher(",
                end,
            ),
            6834,
            0x7c53_ddd9_cc65_69b9,
        ),
        (
            "the feed",
            slice(
                &feed,
                "export function createPostgresWebNotificationAdapter(",
                end,
            ),
            1845,
            0xff81_cd0d_60bd_209d,
        ),
        (
            "the feed's recipient",
            slice(&feed, "function assertWebChannel(", end),
            453,
            0xfeb9_70a6_49a4_4bb9,
        ),
        (
            "who is asked and what applies",
            slice(
                &messaging,
                "export function notificationCategory(",
                "export function createNotificationDeliveryId(",
            ),
            2026,
            0xec6b_dc24_3a98_119a,
        ),
        (
            "the adapter that sends nothing",
            slice(
                &messaging,
                "export function createNoopNotificationAdapter(",
                end,
            ),
            446,
            0x7a95_0a60_047c_acd7,
        ),
        (
            "the email adapter",
            slice(
                &ses,
                "export function createSesEmailNotificationAdapter(",
                end,
            ),
            1433,
            0x2c15_5596_7f9c_1bf2,
        ),
        (
            "the runners",
            slice(
                &runners,
                "export function createNotificationDispatchRunners(",
                end,
            ),
            2397,
            0x5004_c097_4de4_1cb7,
        ),
        (
            "the templates",
            renderer.as_str(),
            10829,
            0xb464_ae68_9f22_d108,
        ),
        ("the report", report.as_str(), 4025, 0x8c50_ab60_5d90_41b7),
        (
            "the preferences",
            preferences.as_str(),
            1723,
            0x7ebb_09a8_f645_b092,
        ),
        ("the guard", guard.as_str(), 2413, 0x5f9d_1773_ceab_29a0),
        (
            "the last word on a waitlist email",
            waitlist.as_str(),
            2622,
            0x103c_ec78_2515_f563,
        ),
        (
            "what it reads",
            slice(&choices, "export async function readWaitlistSend(", end),
            1799,
            0x4ec4_3a97_6d3a_1f34,
        ),
    ] {
        assert_eq!(
            (text.len(), fnv(text)),
            (length, hash),
            "{name} changed: revisit the port"
        );
    }
}

#[cfg(feature = "native-postgres")]
mod sql {
    use super::source;
    use crate::postgres::*;

    /// A statement's words, without its comments or how it is laid out.
    fn words(sql: &str) -> String {
        sql.lines()
            .filter(|line| !line.trim_start().starts_with("--"))
            .flat_map(str::split_whitespace)
            .collect::<Vec<_>>()
            .join(" ")
    }

    /// The statements are the incumbent's own but for the retention, which it
    /// binds as an interval and this as text.
    #[test]
    fn the_statements_are_the_incumbent_s() {
        let outbox = source(include_str!(
            "../../../../../../../infrastructure/notification-outbox/index.ts"
        ))
        .replace("${tableName}", "notification_outbox");
        let feed = source(include_str!(
            "../../../../../../../infrastructure/web-notifications/index.ts"
        ))
        .replace("${tableName}", "web_notifications");
        let services = source(include_str!("../../../api/services.ts"));
        let choices = source(include_str!(
            "../../../../../../public-presence/features/waitlist/read-model/email-choices.ts"
        ));
        for (sql, incumbent) in [
            (CLAIM_DUE, &outbox),
            (RENEW, &outbox),
            (MARK_SENT, &outbox),
            (MARK_FAILED, &outbox),
            (SHOW, &feed),
            (PREFERENCES, &services),
            (WAITLIST_SEND, &choices),
        ] {
            let sql = words(&sql.replace("::text::interval", "::interval"));
            let quoted = format!("`{sql}`");
            assert_eq!(words(incumbent).matches(&quoted).count(), 1, "{sql}");
        }
        for text in [STRANDED, RETENTION, REPLAYED] {
            assert!(outbox.contains(&format!("= \"{text}\";")), "{text}");
        }
        assert!(outbox.contains("const DEFAULT_CLAIM_TTL_MS = 60_000;"));
        let waitlist = include_str!(
            "../../../../../../public-presence/features/waitlist/integrations/transactional-email/waitlist-send-check.ts"
        );
        for reason in [NO_LINK, STOPPED, NO_POSTAL_ADDRESS] {
            assert!(waitlist.contains(&format!("\"{reason}\"")), "{reason}");
        }
        assert!(waitlist.contains(&format!("\"{UNADDRESSED}\"")));
        assert!(
            include_str!(
                "../../../../../../public-presence/features/waitlist/domain/email-policy.ts"
            )
            .contains(&format!("policyKey: \"{WAITLIST_POLICY}\","))
        );
    }

    /// Keeps the text of what is logged.
    #[derive(Clone, Default)]
    struct Log(std::sync::Arc<std::sync::Mutex<Vec<String>>>);

    impl tracing::Subscriber for Log {
        fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
            true
        }
        fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
            tracing::span::Id::from_u64(1)
        }
        fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
        fn event(&self, event: &tracing::Event<'_>) {
            let mut line = event.metadata().level().to_string();
            event.record(
                &mut |field: &tracing::field::Field, value: &dyn std::fmt::Debug| {
                    line += &format!(" {field}={value:?}");
                },
            );
            self.0.lock().unwrap().push(line);
        }
        fn enter(&self, _: &tracing::span::Id) {}
        fn exit(&self, _: &tracing::span::Id) {}
    }

    /// The incumbent's `createWaitlistSendCheck`, case by case.
    #[test]
    fn the_last_word_on_a_waitlist_email_counts_while_its_claim_holds() {
        let at = chrono::DateTime::UNIX_EPOCH;
        let soon = at + chrono::TimeDelta::microseconds(1);
        let answer = |known, stopped, until, address: Option<&str>| {
            Some(Answer {
                known,
                stopped,
                until,
                address: address.map(str::to_owned),
            })
        };
        let log = Log::default();
        let said = tracing::subscriber::with_default(log.clone(), || {
            [
                answer(true, false, soon, Some("2 New Street")),
                answer(false, false, soon, None),
                answer(true, true, soon, None),
                answer(true, false, soon, None),
                // It came as the claim or the policy ran out, whatever it says.
                answer(true, false, at, Some("2 New Street")),
                answer(true, true, at, None),
                None,
            ]
            .map(|answer| word("delivery_1", answer, at))
        });
        assert_eq!(
            said,
            [
                Word::Goes("2 New Street".into()),
                Word::Ends(NO_LINK),
                Word::Ends(STOPPED),
                Word::Ends(NO_POSTAL_ADDRESS),
                Word::Lost,
                Word::Lost,
                Word::Lost,
            ]
        );
        assert_eq!(
            *log.0.lock().unwrap(),
            [format!(
                "WARN message={UNADDRESSED} delivery_id=\"delivery_1\""
            )]
        );
    }

    #[test]
    fn a_delivery_that_takes_its_longest_ends_within_the_pass() {
        let schedule = dispatcher("ordering.notification-dispatcher", "ordering");
        assert!(schedule.valid());
        let sending = chase_sets_ses_email::LIMIT;
        // One statement may still be running when the last delivery starts, and
        // two transactions follow it.
        let statements = 2 * schedule.statement_seconds.get();
        assert!(DELIVERING + sending + SECOND * statements <= schedule.pass_timeout);
        assert!(sending < CLAIM.to_std().unwrap());
        assert!(CLAIMING < DELIVERING);
    }

    const SECOND: std::time::Duration = std::time::Duration::from_secs(1);
}
