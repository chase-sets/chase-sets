//! What support finds under a reference that a buyer or a seller reads out: `support-lookup`. It says
//! how far a checkout came, and nothing of who it is or what they pay.

use crate::Row;
use chase_sets_api_mounts::{
    Acting, Answer, Caller, Failed,
    rows::{Bind, all},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub(crate) const SESSION: &str = "\
SELECT
  source_type,
  optimization_goal,
  split_group_handoff,
  lines,
  order_ids,
  payment_id,
  submitted_offer_id,
  created_at,
  updated_at
FROM checkout_session_pages
WHERE split_group_handoff ->> 'supportReference' = $1
   OR split_group_handoff @> jsonb_build_object(
     'groups',
     jsonb_build_array(jsonb_build_object('supportReference', $1::text))
   )
ORDER BY updated_at DESC
LIMIT 1";

pub(crate) const CONFIRMATION: &str = "\
SELECT
  confirmation_id,
  confirmed_at,
  handoff_summary
FROM checkout_sell_list_confirmation_pages
WHERE confirmation_id = ANY($1::text[])
ORDER BY confirmed_at DESC
LIMIT 1";

pub const SIGNED_OUT: &str = "Sign in with a support account to look up checkout references.";
pub(crate) const FORBIDDEN: &str =
    "Support checkout lookup requires internal support management access.";
pub(crate) const UNNAMED: &str = "Provide a support-safe checkout reference.";
pub(crate) const NOT_FOUND: &str = "No checkout state was found for that support reference.";
const SUPPORT: &str = "support.manage";

const PREFIX: &str = "CS-SL-";

const NOT_ATTEMPTED: &str = "not-attempted";
const NOT_APPLICABLE: &str = "not-applicable";
const RECORDED: &str = "handoff-recorded";
const PENDING: &str = "pending-downstream";
const FAILED: &str = "failed";

/// Whether somebody may look up what others have bought and sold.
pub fn may(caller: &Caller, acting: Option<&Acting>) -> bool {
    acting.is_some_and(Acting::is_platform_admin) && caller.may(SUPPORT)
}

pub async fn lookup(db: &Pool, reference: &str) -> Result<Answer, Failed> {
    let reference = js::trim(reference);
    if reference.is_empty() {
        let code = "invalid_support_reference";
        return Ok(Answer::error(StatusCode::BAD_REQUEST, code, UNNAMED));
    }
    if let Some(row) = all(db, SESSION, &[Bind::Text(reference)]).await?.first() {
        return Ok(Answer::ok(json!({ "result": session(row, reference) })));
    }
    let ids = confirmation_ids(reference);
    if !ids.is_empty() {
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        if let Some(row) = all(db, CONFIRMATION, &[Bind::Texts(&ids)]).await?.first() {
            return Ok(Answer::ok(json!({ "result": confirmation(row) })));
        }
    }
    let code = "support_reference_not_found";
    Ok(Answer::error(StatusCode::NOT_FOUND, code, NOT_FOUND))
}

/// `arrayValue`
fn list(value: Option<&Value>) -> &[Value] {
    let list = value.and_then(Value::as_array);
    list.map(Vec::as_slice).unwrap_or_default()
}

/// `stringValue`
fn said(value: Option<&Value>) -> &str {
    js::trim(value.and_then(Value::as_str).unwrap_or_default())
}

/// `nonNegativeIntegerValue`
fn count(value: Option<&Value>) -> i64 {
    let count = value.and_then(Value::as_f64).unwrap_or_default();
    match count.fract() == 0.0 && count > 0.0 {
        true => count as i64,
        false => 0,
    }
}

/// `lookupBuyCheckoutReference`
fn session(row: &Row, reference: &str) -> Value {
    let handoff = row.get("split_group_handoff");
    let of = |name: &str| handoff.and_then(|handoff| handoff.get(name));
    let is_group = |group: &&Value| group.is_object() || group.is_array();
    let groups: Vec<&Value> = list(of("groups")).iter().filter(is_group).collect();
    let matched = groups
        .iter()
        .find(|group| said(group.get("supportReference")) == reference);
    let matched = matched.map(|group| {
        let promise = said(group.get("deliveryPromise"));
        let status = match said(group.get("downstreamReferenceStatus")) {
            "not-started" => "not-started",
            _ => "unknown",
        };
        json!({
            "supportReference": reference,
            "itemCount": count(group.get("itemCount")),
            "packageCount": count(group.get("packageCount")),
            "deliveryPromise": (!promise.is_empty()).then_some(promise),
            "downstreamReferenceStatus": status,
        })
    });
    let orders = list(row.get("order_ids")).iter();
    let orders = orders.filter(|id| !said(Some(id)).is_empty()).count();
    let is_paid = !said(row.get("payment_id")).is_empty();
    let is_offered = !said(row.get("submitted_offer_id")).is_empty();
    let source = match row.get("source_type").and_then(Value::as_str) {
        Some("buy-now") => "buy-now",
        Some("offer-intent") => "offer-intent",
        _ => "cart",
    };
    let goal = match row.get("optimization_goal").and_then(Value::as_str) {
        Some("fewest-shipments") => "fewest-shipments",
        _ => "lowest-total",
    };
    let is_whole = said(of("supportReference")) == reference;
    json!({
        "type": "buy-checkout-session",
        "supportReference": reference,
        "matchedReference": if is_whole { "checkout-session" } else { "fulfillment-group" },
        "state": if orders > 0 || is_offered { "committed" } else { "pending" },
        "sourceType": source,
        "optimizationGoal": goal,
        "lineCount": list(row.get("lines")).len(),
        "groupCount": groups.len(),
        "matchedGroup": matched,
        "ownerFacts": { "orderCount": orders, "paymentStarted": is_paid, "offerSubmitted": is_offered },
        "sideEffects": bought(source == "offer-intent", orders > 0, is_paid, is_offered),
        "createdAt": row.get("created_at"),
        "updatedAt": row.get("updated_at"),
    })
}

/// `buyCheckoutSideEffects`
fn bought(is_offer: bool, is_ordered: bool, is_paid: bool, is_offered: bool) -> Value {
    let follows = if is_ordered || is_paid || is_offered {
        PENDING
    } else {
        NOT_ATTEMPTED
    };
    json!({
        "order": match (is_ordered, is_offer) {
            (true, _) => RECORDED,
            (false, true) => NOT_APPLICABLE,
            (false, false) => NOT_ATTEMPTED,
        },
        "payment": match (is_paid, is_ordered) {
            (true, _) => RECORDED,
            (false, true) => PENDING,
            (false, false) => NOT_ATTEMPTED,
        },
        "offer": match (is_offered, is_offer) {
            (true, _) => RECORDED,
            (false, true) => NOT_ATTEMPTED,
            (false, false) => NOT_APPLICABLE,
        },
        "sale": NOT_APPLICABLE,
        "label": if is_ordered { PENDING } else { NOT_APPLICABLE },
        "payout": NOT_APPLICABLE,
        "settlement": if is_paid { PENDING } else { NOT_APPLICABLE },
        "notification": follows,
        "accountHistory": follows,
    })
}

/// `lookupSellListConfirmationReference`
fn confirmation(row: &Row) -> Value {
    let summary = row.get("handoff_summary");
    let of = |name: &str| summary.and_then(|summary| summary.get(name));
    let accepted = count(of("acceptedOfferCount"));
    let published = count(of("publishedListingCount"));
    let skipped = count(of("skippedLineCount"));
    let effect = |name: &str, happened: bool, usual: &'static str| {
        let known = [NOT_ATTEMPTED, NOT_APPLICABLE, RECORDED, PENDING, FAILED];
        let said = of("sideEffects").and_then(|effects| effects.get(name)?.as_str());
        let said = known.into_iter().find(|status| said == Some(*status));
        said.unwrap_or(if happened { usual } else { NOT_APPLICABLE })
    };
    let (is_sold, is_handed) = (accepted > 0, accepted > 0 || published > 0);
    let sale = effect("sale", is_sold, RECORDED);
    let later = [
        ("label", is_sold),
        ("payout", is_sold),
        ("settlement", is_sold),
        ("notification", is_handed),
        ("accountHistory", is_handed),
    ];
    let later = later.map(|(name, happened)| effect(name, happened, PENDING));
    let is_outcome = |line: &&Value| line.is_object() || line.is_array();
    let lines = list(of("lineOutcomes")).iter().filter(is_outcome);
    let lines: Vec<Value> = lines.map(outcome).collect();
    let state = if sale == FAILED || later.contains(&FAILED) {
        "failed"
    } else if is_handed || sale == RECORDED {
        "committed"
    } else if skipped > 0 || !lines.is_empty() {
        "no-side-effect"
    } else {
        "pending"
    };
    let [label, payout, settlement, notification, history] = later;
    json!({
        "type": "sell-list-confirmation",
        "supportReference": reference(said(row.get("confirmation_id"))),
        "state": state,
        "acceptedOfferCount": accepted,
        "publishedListingCount": published,
        "skippedLineCount": skipped,
        "sideEffects": {
            "order": NOT_APPLICABLE,
            "payment": NOT_APPLICABLE,
            "offer": NOT_APPLICABLE,
            "sale": sale,
            "label": label,
            "payout": payout,
            "settlement": settlement,
            "notification": notification,
            "accountHistory": history,
        },
        "lineOutcomes": lines,
        "confirmedAt": row.get("confirmed_at"),
    })
}

/// `sanitizeSellListLineOutcome`
fn outcome(line: &Value) -> Value {
    let known = |name: &str, words: &[&str], other: &'static str| {
        let word = line.get(name).and_then(Value::as_str);
        word.filter(|word| words.contains(word))
            .unwrap_or(other)
            .to_owned()
    };
    let status = known("status", &["completed", "partial"], "skipped");
    let actions = [
        "accepted-offer",
        "accepted-smart-match",
        "published-listing",
        "mixed",
    ];
    let action = known("action", &actions, "kept-in-sell-list");
    json!({
        "itemTitle": said(line.get("itemTitle")),
        "status": status,
        "action": action,
        "quantity": count(line.get("quantity")),
        "remainingQuantity": count(line.get("remainingQuantity")),
        "detail": said(line.get("detail")),
    })
}

/// `supportReferencePart`: its characters are those of UTF-16.
fn part(text: &str) -> String {
    let is_kept = |unit: u8| unit.is_ascii_alphanumeric() || unit == b'_' || unit == b'-';
    let units = text.encode_utf16().take(80);
    let kept = units.map(|unit| match u8::try_from(unit) {
        Ok(unit) if is_kept(unit) => unit.to_ascii_uppercase() as char,
        _ => '_',
    });
    let kept: String = kept.collect();
    if kept.is_empty() {
        return "UNKNOWN".into();
    }
    kept
}

/// `sellListConfirmationSupportReference`
fn reference(confirmation: &str) -> String {
    let id = match confirmation.get(..3) {
        Some(prefix) if prefix.eq_ignore_ascii_case("slc") => {
            let rest = &confirmation[3..];
            rest.strip_prefix(['_', '-']).unwrap_or(rest)
        }
        _ => confirmation,
    };
    format!("{PREFIX}{}", part(id))
}

/// `confirmationIdsFromSellListSupportReference`: the ids a reference can stand for, as it doesn't
/// tell whether a ULID at its end was written in capitals.
fn confirmation_ids(reference: &str) -> Vec<String> {
    if !reference.to_uppercase().starts_with(PREFIX) {
        return Vec::new();
    }
    let rest: String = reference.chars().skip(PREFIX.len()).collect();
    let rest = js::trim(&rest);
    let id = part(rest);
    if rest.is_empty() || id != rest.to_uppercase() {
        return Vec::new();
    }
    let mut ids = vec![format!("slc_{}", id.to_ascii_lowercase())];
    if let Some((kind, ulid)) = ends_with_ulid(&id) {
        ids.push(format!("slc_{}{ulid}", kind.to_ascii_lowercase()));
    }
    ids
}

/// `ENDS_WITH_ULID`: what names its kind, up to the last `_`, and the ULID.
fn ends_with_ulid(id: &str) -> Option<(&str, &str)> {
    let (kind, ulid) = id.split_at_checked(id.len().checked_sub(26)?)?;
    let is_ulid = ulid.starts_with(|first| matches!(first, '0'..='7'))
        && ulid.bytes().all(|sign| {
            matches!(sign, b'0'..=b'9' | b'A'..=b'Z') && !matches!(sign, b'I' | b'L' | b'O' | b'U')
        });
    (is_ulid && (kind.is_empty() || kind.ends_with('_'))).then_some((kind, ulid))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_reference_names_the_ids_it_can_stand_for() {
        let ulid = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
        let small = ulid.to_ascii_lowercase();
        for (told, ids) in [
            ("CS-SL-01ABC".to_owned(), vec!["slc_01abc".to_owned()]),
            (
                format!("CS-SL-CHK_{ulid}"),
                vec![format!("slc_chk_{small}"), format!("slc_chk_{ulid}")],
            ),
            (
                format!("cs-sl-a_chk_{small}"),
                vec![format!("slc_a_chk_{small}"), format!("slc_a_chk_{ulid}")],
            ),
            (
                format!("CS-SL-{ulid}"),
                vec![format!("slc_{small}"), format!("slc_{ulid}")],
            ),
            // No ULID: after no `_`, too large, too short, and with a letter none has.
            (format!("CS-SL-CHK{ulid}"), vec![format!("slc_chk{small}")]),
            (
                format!("CS-SL-CHK-{ulid}"),
                vec![format!("slc_chk-{small}")],
            ),
            (
                format!("CS-SL-CHK_8{}", &ulid[1..]),
                vec![format!("slc_chk_8{}", &small[1..])],
            ),
            (
                format!("CS-SL-CHK_{}", &ulid[1..]),
                vec![format!("slc_chk_{}", &small[1..])],
            ),
            (
                format!("CS-SL-CHK_{}U", &ulid[..25]),
                vec![format!("slc_chk_{}u", &small[..25])],
            ),
        ] {
            assert_eq!(confirmation_ids(&told), ids, "{told}");
        }
        for (told, id) in [
            ("cs-sl- 01-a_c", Some("slc_01-a_c")),
            // Two letters that become an S and a K.
            ("c\u{17f}-\u{17f}l-01", Some("slc_01")),
            ("CS-SL-", None),
            ("CS-SL-  ", None),
            ("CS-SL-01.2", None),
            ("CS-SL-\u{17f}", None),
            ("CSG-01ABC", None),
        ] {
            let ids: Vec<&str> = id.into_iter().collect();
            assert_eq!(confirmation_ids(told), ids, "{told}");
        }
        let long = format!("CS-SL-{}", "x".repeat(81));
        assert!(confirmation_ids(&long).is_empty());
        assert_eq!(confirmation_ids(&long[..86]).len(), 1);
        for (id, told) in [
            ("slc_01abc", "CS-SL-01ABC"),
            ("SLC-01abc", "CS-SL-01ABC"),
            ("slc01", "CS-SL-01"),
            ("slc_", "CS-SL-UNKNOWN"),
            ("sé\u{1f600}", "CS-SL-S___"),
        ] {
            assert_eq!(reference(id), told, "{id}");
        }
    }

    #[test]
    fn only_support_looks_up_what_others_bought() {
        let caller = |permissions: &[&'static str]| Caller {
            tenant_id: "tnt_1".into(),
            user_id: "usr_1".into(),
            account_id: "acc_1".into(),
            permissions: permissions.to_vec(),
        };
        let acting = |role: &str| Acting {
            membership_id: "mem_1".into(),
            role_key: role.into(),
            session_id: Some("ses_1".into()),
            withheld: Vec::new(),
            grant_id: None,
            signed_in_at: None,
            scopes: None,
        };
        let admin = acting("platform-admin");
        assert!(may(&caller(&[SUPPORT]), Some(&admin)));
        assert!(!may(&caller(&[]), Some(&admin)));
        assert!(!may(&caller(&[SUPPORT]), Some(&acting("owner"))));
        assert!(!may(&caller(&[SUPPORT]), None));
    }

    #[test]
    fn what_a_seller_did_is_told_as_far_as_it_is_known() {
        let state = |summary: Value| {
            let row = json!({ "confirmation_id": "slc_1", "confirmed_at": "T", "handoff_summary": summary });
            confirmation(row.as_object().unwrap())["state"].clone()
        };
        assert_eq!(state(Value::Null), "pending");
        assert_eq!(state(json!({ "skippedLineCount": 1 })), "no-side-effect");
        assert_eq!(state(json!({ "lineOutcomes": [1, {}] })), "no-side-effect");
        assert_eq!(state(json!({ "lineOutcomes": [1] })), "pending");
        assert_eq!(state(json!({ "publishedListingCount": 1 })), "committed");
        assert_eq!(state(json!({ "publishedListingCount": 1.5 })), "pending");
        let effects = json!({ "sale": RECORDED, "label": "lost" });
        assert_eq!(state(json!({ "sideEffects": effects })), "committed");
        let effects = json!({ "payout": FAILED });
        assert_eq!(
            state(json!({ "sideEffects": effects, "acceptedOfferCount": 1 })),
            "failed"
        );
    }
}
