//! The customer-feedback and repricing facts: the mappers of
//! `customer-feedback-notifications.ts` and `pricing-repricing-notifications.ts`.
use crate::commerce::{OPERATIONAL, version};
use crate::copy::t;
use crate::message::{Message, object, text, web, web_to};
use crate::value::{Js, Stop, data, encode_query, safe, trimmed, truthy};
use crate::{ATTENTION_DIGEST, ATTENTION_REQUESTED, FOLLOW_UP_REQUESTED, REPRICING_DIGEST};
use chase_sets_projection_runner::{Fact, js, time};
use serde_json::{Map, Value};

/// The operators' feedback queue, where an attention link leads. The admin
/// host serves each contributed route under its section.
pub(crate) const ATTENTION_PAGE: &str = "/support/customer-feedback/attention";
const CASE_ID: &str = "caseId";
/// The link parser refuses a URL above 8192 units, its origin included.
const LINK_LIMIT: usize = 8000;

/// The counts of a repricing digest, in the incumbent's order.
pub const COUNTS: [&str; 9] = [
    "policiesEvaluated",
    "listingsChanged",
    "floorClamped",
    "ceilingClamped",
    "maxMoveClamped",
    "budgetExhausted",
    "pausedForMissingInput",
    "withinTolerance",
    "spiralBreakerTrips",
];

/// The message of a customer-feedback fact, whose template data names the
/// stored event's tenant; none for a type this context does not notify about.
pub fn feedback(row: &Fact, tenant: &str) -> Result<Option<Message>, Stop> {
    match row.kind.as_str() {
        ATTENTION_REQUESTED => attention_requested(row, tenant),
        FOLLOW_UP_REQUESTED => follow_up_requested(row, tenant),
        ATTENTION_DIGEST => attention_digest(row, tenant),
        _ => Ok(None),
    }
}

fn attention_requested(row: &Fact, tenant: &str) -> Result<Option<Message>, Stop> {
    let data = data(row)?;
    let owner = data.get("ownerId");
    if !truthy(owner) {
        return Ok(None);
    }
    let href = attention_link(data.get("adminHref"))?;
    let owner = Js::read(owner, "ownerId")?;
    let case = Js::read(data.get(CASE_ID), CASE_ID)?;
    let attention = Js::read(data.get("attentionId"), "attentionId")?;
    let reason = Js::read(data.get("reason"), "reason")?;
    let rule = Js::read(data.get("ruleVersion"), "ruleVersion")?;
    let priority = Js::read(data.get("priority"), "priority")?;
    let rating = Js::read(data.get("rating"), "rating")?;
    Ok(Some(Message {
        message_type: ATTENTION_REQUESTED,
        criticality: OPERATIONAL,
        category: Some(OPERATIONAL),
        recipient: Js::Undefined,
        title: t("notifications.intents.customerFeedbackAttention.title", &[]),
        body: t(
            "notifications.intents.customerFeedbackAttention.body",
            &[("priority", &priority), ("rating", &rating)],
        ),
        template_id: "customer_feedback_attention",
        template_version: version(),
        template_data: object(&[
            ("sourceTenantId", Some(text(tenant))),
            (CASE_ID, case.json()),
            ("attentionId", attention.json()),
            ("reason", reason.json()),
            ("ruleVersion", rule.json()),
            ("priority", priority.json()),
            ("rating", rating.json()),
            ("actionHref", Some(text(&href))),
        ]),
        channels: vec![web_to("userId", &owner, Some(&href))],
        key: format!(
            "notifications:customer-feedback:attention:{}:{}",
            attention.render(),
            owner.render()
        ),
        href: Some(href),
        actor: Js::Undefined,
    }))
}

fn follow_up_requested(row: &Fact, tenant: &str) -> Result<Option<Message>, Stop> {
    let data = data(row)?;
    let Some(account) = trimmed(data.get("recipientAccountId"), "recipientAccountId")? else {
        return Ok(None);
    };
    let account = Js::text(account);
    let case = Js::read(data.get(CASE_ID), CASE_ID)?;
    let consent = Js::read(data.get("consentVersion"), "consentVersion")?;
    Ok(Some(Message {
        message_type: FOLLOW_UP_REQUESTED,
        criticality: OPERATIONAL,
        category: Some(OPERATIONAL),
        recipient: account.clone(),
        title: t("notifications.intents.customerFeedbackFollowUp.title", &[]),
        body: t("notifications.intents.customerFeedbackFollowUp.body", &[]),
        href: None,
        template_id: "customer_feedback_follow_up",
        template_version: Js::read(data.get("templateVersion"), "templateVersion")?.or(version()),
        template_data: object(&[
            ("sourceTenantId", Some(text(tenant))),
            (CASE_ID, case.json()),
            ("consentVersion", consent.json()),
            ("purpose", Some(text("support follow-up"))),
        ]),
        channels: vec![web(&account, None)],
        key: format!(
            "notifications:customer-feedback:follow-up:{}:{}",
            case.render(),
            consent.render()
        ),
        actor: Js::Undefined,
    }))
}

fn attention_digest(row: &Fact, tenant: &str) -> Result<Option<Message>, Stop> {
    let data = data(row)?;
    let recipient = data.get("recipientUserId");
    if !truthy(recipient) {
        return Ok(None);
    }
    let items = match data.get("items") {
        // The incumbent reads `items.length`.
        None | Some(Value::Null) => return Err(Stop::Poison("items")),
        Some(Value::Array(items)) if items.is_empty() => return Ok(None),
        Some(Value::Array(items)) => Js::count(items.len()),
        Some(_) => return Err(Stop::Unported("items")),
    };
    let start = instant(data, "windowStart")?;
    let end = instant(data, "windowEnd")?;
    let recipient = Js::read(recipient, "recipientUserId")?;
    let digest = Js::read(data.get("digestId"), "digestId")?;
    let capped = Js::read(data.get("capped"), "capped")?;
    let group = Js::read(data.get("groupKey"), "groupKey")?;
    Ok(Some(Message {
        message_type: "customer-feedback.case.attention-digest",
        criticality: OPERATIONAL,
        category: Some(OPERATIONAL),
        recipient: Js::Undefined,
        title: t("notifications.intents.customerFeedbackDigest.title", &[]),
        body: t(
            "notifications.intents.customerFeedbackDigest.body",
            &[("count", &items)],
        ),
        href: Some(ATTENTION_PAGE.to_owned()),
        template_id: "customer_feedback_attention_digest",
        template_version: version(),
        template_data: object(&[
            ("sourceTenantId", Some(text(tenant))),
            ("digestId", digest.json()),
            ("windowStart", Some(text(&start))),
            ("windowEnd", Some(text(&end))),
            ("itemCount", items.json()),
            ("capped", capped.json()),
            ("groupKey", group.json()),
        ]),
        channels: vec![web_to("userId", &recipient, Some(ATTENTION_PAGE))],
        key: format!(
            "notifications:customer-feedback:attention-digest:{}",
            digest.render()
        ),
        actor: Js::Undefined,
    }))
}

pub fn repricing_digest(row: &Fact) -> Result<Vec<Message>, Stop> {
    let data = data(row)?;
    let digest = Js::read(data.get("digestId"), "digestId")?;
    let seller = Js::read(data.get("sellerAccountId"), "sellerAccountId")?;
    let day = Js::read(data.get("day"), "day")?;
    let mut counts = Vec::with_capacity(COUNTS.len());
    for name in COUNTS {
        counts.push((name, Js::read(data.get(name), name)?));
    }
    let named: Vec<(&str, &Js)> = counts.iter().map(|(name, count)| (*name, count)).collect();
    let href = "/account/desk/repricing".to_owned();
    let mut fields = vec![("digestId", digest.json()), ("day", day.json())];
    fields.extend(counts.iter().map(|(name, count)| (*name, count.json())));
    fields.push(("actionHref", Some(text(&href))));
    Ok(vec![Message {
        message_type: REPRICING_DIGEST,
        criticality: OPERATIONAL,
        category: Some(OPERATIONAL),
        recipient: seller.clone(),
        title: t(
            "notifications.intents.repricingDigest.title",
            &[("day", &day)],
        ),
        body: t("notifications.intents.repricingDigest.body", &named),
        template_id: "pricing_repricing_activity_digest",
        template_version: version(),
        template_data: object(&fields),
        channels: vec![web(&seller, Some(&href))],
        key: format!("notifications:pricing:repricing-digest:{}", digest.render()),
        href: Some(href),
        actor: Js::Undefined,
    }])
}

/// `new Date(data[name]).toISOString()`, which throws where the date is
/// invalid, as an absent one is.
fn instant(data: &Map<String, Value>, name: &'static str) -> Result<String, Stop> {
    match data.get(name) {
        None => Err(Stop::Poison(name)),
        Some(Value::String(at)) => match time::parse(at) {
            time::Parsed::Ms(ms) => time::iso(ms).ok_or(Stop::Unported(name)),
            time::Parsed::NaN => Err(Stop::Poison(name)),
            time::Parsed::Unknown => Err(Stop::Unported(name)),
        },
        Some(_) => Err(Stop::Unported(name)),
    }
}

/// `links.fromHref(adminHref, "admin-web").href`: the feedback queue's own
/// link, with at most one safe case. Any other link throws. One that needs
/// decoding stalls.
pub(crate) fn attention_link(href: Option<&Value>) -> Result<String, Stop> {
    const NAME: &str = "adminHref";
    let href = match href {
        Some(Value::String(href)) => href,
        // Its text is its members', which may be a link.
        Some(Value::Array(_)) => return Err(Stop::Unported(NAME)),
        _ => return Err(Stop::Poison(NAME)),
    };
    if href.contains('%') || js::length(href) > LINK_LIMIT {
        return Err(Stop::Unported(NAME));
    }
    // The parser drops an empty fragment after a query. After a bare path it
    // stays in the last segment, which no route has.
    let href = match href.strip_suffix('#') {
        Some(link) if link.contains('?') => link,
        _ => href,
    };
    if href.contains(|c: char| c <= '\u{20}' || "\u{7f}\\#".contains(c)) {
        return Err(Stop::Poison(NAME));
    }
    let query = match href.strip_prefix(ATTENTION_PAGE) {
        Some("") => "",
        Some(rest) => rest.strip_prefix('?').ok_or(Stop::Poison(NAME))?,
        None => return Err(Stop::Poison(NAME)),
    };
    let mut case = None;
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
        // A plus is a space, which no safe value holds.
        if name != CASE_ID || case.is_some() || value.contains('+') || !safe(value) {
            return Err(Stop::Poison(NAME));
        }
        case = Some(value);
    }
    Ok(match case {
        Some(case) => format!("{ATTENTION_PAGE}?{CASE_ID}={}", encode_query(case)),
        None => ATTENTION_PAGE.to_owned(),
    })
}
