//! `platformEmailTemplateRenderer`: the text and HTML of each email.
use crate::Mail;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value};

const CLOSING: &str = "Chase Sets";

/// The page around an email's lines. The subject follows the first piece and the
/// second, and the lines the third.
const HEAD: &str = concat!(
    "<!doctype html>",
    "<html lang=\"en\">",
    "<head>",
    "<meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
    "</head>",
    "<body style=\"margin:0;padding:0;background:#f4f6f2;color:#141a16;\">",
    "<div style=\"display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;\">",
);
const TITLE: &str = concat!(
    "</div>",
    "<table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" style=\"border-collapse:collapse;background:#f4f6f2;\">",
    "<tr>",
    "<td align=\"center\" style=\"padding:32px 16px;\">",
    "<table role=\"presentation\" width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" style=\"border-collapse:collapse;max-width:640px;\">",
    "<tr>",
    "<td style=\"padding:0 0 14px 0;\">",
    "<div style=\"font-family:Arial,'Helvetica Neue',Helvetica,sans-serif;font-size:22px;font-weight:700;letter-spacing:0;color:#101511;\">Chase Sets</div>",
    "<div style=\"margin-top:4px;font-family:Arial,'Helvetica Neue',Helvetica,sans-serif;font-size:13px;color:#5f6f65;\">Card marketplace updates</div>",
    "</td>",
    "</tr>",
    "<tr>",
    "<td style=\"background:#ffffff;border:1px solid #dde5dc;border-radius:8px;padding:32px;box-shadow:0 1px 2px rgba(20,26,22,0.06);\">",
    "<div style=\"width:48px;height:4px;background:#22c55e;border-radius:999px;margin:0 0 22px 0;\">",
    "</div>",
    "<h1 style=\"margin:0 0 20px 0;color:#101511;font-family:Arial,'Helvetica Neue',Helvetica,sans-serif;font-size:28px;font-weight:700;line-height:1.2;\">",
);
const OPENING: &str = "</h1>";
const FOOT: &str = concat!(
    "<div style=\"margin-top:24px;padding-top:20px;border-top:1px solid #e7ece6;font-family:Arial,'Helvetica Neue',Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#26312b;\">Chase Sets</div>",
    "</td>",
    "</tr>",
    "<tr>",
    "<td style=\"padding:18px 2px 0 2px;font-family:Arial,'Helvetica Neue',Helvetica,sans-serif;font-size:12px;line-height:1.5;color:#6d7a70;\">You received this email because of activity or consent on Chase Sets.</td>",
    "</tr>",
    "</table>",
    "</td>",
    "</tr>",
    "</table>",
    "</body>",
    "</html>",
);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rendered {
    pub html: String,
    pub text: String,
    /// Where a mail program can stop this kind of email. Only commercial email has it.
    pub unsubscribe_url: Option<String>,
}

/// None for data holding a list or an object, which no template writes, and for a
/// commercial email without a way to stop it or our postal address, where the
/// incumbent throws.
pub fn render(mail: &Mail) -> Option<Rendered> {
    if mail
        .data
        .values()
        .any(|value| value.is_array() || value.is_object())
    {
        return None;
    }
    let unsubscribe_url = if commercial(&mail.template_id) {
        let [link, _] = footer(&mail.data)?;
        Some(link)
    } else {
        None
    };
    let lines = lines(&mail.template_id, &mail.data);
    let text = format!("{}\n\n{}", mail.subject, lines.join("\n"));
    let subject = escaped(&mail.subject);
    let paragraphs = paragraphs(&lines);
    let html = [HEAD, &subject, TITLE, &subject, OPENING, &paragraphs, FOOT].concat();
    Some(Rendered {
        html,
        text,
        unsubscribe_url,
    })
}

/// `isCommercialWaitlistEmail`.
pub(crate) fn commercial(template: &str) -> bool {
    template.starts_with("waitlist_nurture_") || template == "waitlist_beta_invitation"
}

/// `commercialFooter`: the unsubscribe link and our postal address.
fn footer(data: &Map<String, Value>) -> Option<[String; 2]> {
    let of = |name: &str| {
        let value = data.get(name).filter(|value| !value.is_null());
        value.map(string).filter(|text| !text.is_empty())
    };
    Some([of("unsubscribeLink")?, of("postalAddress")?])
}

fn paragraphs(lines: &[String]) -> String {
    lines
        .iter()
        .filter(|line| !matches!(js::trim(line), "" | CLOSING))
        .enumerate()
        .map(|(at, line)| {
            let (weight, size) = if at == 0 { ("600", "18px") } else { ("400", "15px") };
            let line = linked(&escaped(line));
            format!(
                "<p style=\"margin:0 0 16px 0;color:#26312b;font-family:Arial,'Helvetica Neue',Helvetica,sans-serif;font-size:{size};font-weight:{weight};line-height:1.55;\">{line}</p>"
            )
        })
        .collect()
}

/// `renderPlatformEmailBodyLines`, whose every template ends with a blank and the
/// closing.
fn lines(template: &str, data: &Map<String, Value>) -> Vec<String> {
    let value = |name: &str| data.get(name).filter(|value| !value.is_null()).map(string);
    let or = |name: &str, other: &str| value(name).unwrap_or_else(|| other.to_owned());
    let of = |name: &str| or(name, "");
    let line = str::to_owned;
    let mut lines = match template {
        _ if commercial(template) => nurture(value),
        "auth_magic_link" => vec![
            line("Use this secure link to sign in to Chase Sets:"),
            of("magicLink"),
            line(""),
            line("This link expires soon. If you did not request this email, you can ignore it."),
        ],
        "auth_invitation_acceptance_link" => vec![
            format!(
                "You've been invited to {} as {}.",
                or("accountName", "a Chase Sets account"),
                or("roleLabel", "member")
            ),
            line("Accept your invitation:"),
            of("invitationLink"),
            line(""),
            line("This secure link expires soon."),
        ],
        "auth_guest_checkout_claim_link" => vec![
            line(
                "Use this secure link to save your guest checkout order to your Chase Sets account:",
            ),
            of("claimLink"),
            line(""),
            line("This link expires soon. If you did not request this email, you can ignore it."),
        ],
        "auth_sign_in_method_changed" => vec![
            of("headline"),
            line("If this was you, you don't need to do anything."),
            line(
                "If it wasn't you, someone else may be able to sign in to your account. Set a new password, which signs out every other browser, and remove any passkey you don't recognize:",
            ),
            of("securityLink"),
            line(""),
            line(
                "If you can't sign in, ask for an email link on the sign-in page. If you need help, contact support@chasesets.com.",
            ),
        ],
        "waitlist_signup_confirmation" => vec![
            or("headline", "You are on the Chase Sets early access list."),
            or(
                "intro",
                "Thanks for requesting early access to a faster card marketplace with sharper pricing and cleaner workflows.",
            ),
            or(
                "nextStep",
                "We will send launch updates and beta invites as access opens.",
            ),
        ],
        "order_confirmed" => vec![
            line("Your Chase Sets order has been confirmed."),
            format!("Order reference: {}", of("orderReference")),
            format!("Order total: {}", of("orderTotal")),
        ],
        "order_cancelled" => vec![of("headline"), of("moneyLine"), of("purchaseHref")],
        "support_request_opened" => support("opened", value),
        "support_request_resolved" => {
            let mut lines = support("resolved", value);
            lines.push(format!("Resolution: {}", of("resolutionType")));
            lines
        }
        "payment_captured" => vec![
            line("Your Chase Sets payment was received."),
            format!("Payment reference: {}", of("paymentReference")),
            format!("Amount: {} {}", of("amount"), of("currencyCode")),
        ],
        "shipment_delivered" => vec![
            line("Your Chase Sets shipment has been delivered."),
            format!("Order reference: {}", of("orderReference")),
            format!("Tracking number: {}", of("trackingNumber")),
        ],
        _ => {
            let mut lines = vec![line("A Chase Sets account update is available.")];
            lines.extend(data.keys().map(|name| format!("{name}: {}", of(name))));
            lines
        }
    };
    lines.extend([line(""), line(CLOSING)]);
    lines
}

fn support(what: &str, value: impl Fn(&str) -> Option<String>) -> Vec<String> {
    let of = |name: &str| value(name).unwrap_or_default();
    let reference = value("supportReference").unwrap_or_else(|| of("supportRequestId"));
    vec![
        format!("Your Chase Sets support request was {what}."),
        format!("Support reference: {reference}"),
        format!("Order: {}", of("orderId")),
        format!("Issue: {}", of("flowType")),
    ]
}

/// `renderWaitlistNurtureBodyLines`.
fn nurture(value: impl Fn(&str) -> Option<String>) -> Vec<String> {
    let of = |name: &str| value(name).unwrap_or_default();
    let headline = value("headline");
    let mut lines = vec![
        headline.unwrap_or_else(|| "Your Chase Sets early access update is ready.".into()),
        of("intro"),
        of("founders"),
        of("checklist"),
        of("missingAsk"),
    ];
    lines.retain(|line| !js::trim(line).is_empty());
    let details = value("detailsLink").unwrap_or_else(|| of("welcomeLink"));
    let (terms, invite) = (of("foundersTermsLink"), of("discordInviteLink"));
    for (label, link) in [
        ("Open the next step:", details),
        ("Read the founders offer terms:", terms),
        ("Open your founders circle Discord invite:", invite),
        ("Your referral link:", of("referralLink")),
    ] {
        if !link.is_empty() {
            lines.extend([label.to_owned(), link]);
        }
    }
    lines.push(String::new());
    let preferences = of("preferencesLink");
    if preferences.is_empty() {
        let joined =
            "You received this early-access email because you joined the Chase Sets waitlist.";
        lines.push(joined.into());
    } else {
        lines.push("Manage early-access email preferences:".into());
        lines.push(preferences);
    }
    lines.push("Stop news and invitations from the waitlist:".into());
    lines.extend(["unsubscribeLink", "postalAddress"].map(of));
    lines
}

/// `String(value)` of a text, number or boolean.
fn string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        value => js::stringify(value),
    }
}

fn escaped(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

/// Each `https?://` address of an escaped text as a link to itself.
fn linked(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = [rest.find("http://"), rest.find("https://")]
        .into_iter()
        .flatten()
        .min()
    {
        let (before, from) = rest.split_at(at);
        let scheme = from.find("//").map_or(0, |at| at + 2);
        let end = from[scheme..]
            .find(|c| c == '<' || js::is_whitespace(c))
            .map_or(from.len(), |end| scheme + end);
        let (link, after) = from.split_at(end);
        out.push_str(before);
        if end == scheme {
            out.push_str(link);
        } else {
            out.push_str(&format!(
                "<a href=\"{link}\" rel=\"noopener noreferrer\">{link}</a>"
            ));
        }
        rest = after;
    }
    out.push_str(rest);
    out
}
