//! Where an account has things sent: `shipping-addresses/api/route.ts` and its queries.

use crate::{
    address_checks::{self, Asked},
    attempts::{DECISION, IS_USUAL},
    books::Book,
    changes,
    commands::{Commands, Ended, refused},
    id,
    list::told,
    owners::Refused,
};
use chase_sets_api_mounts::{
    Answer, Caller, Failed, Query, coerce,
    rows::{self, Bind},
};
use chase_sets_easypost::{
    EasyPost,
    choice::{Decision, Verdict},
};
use chase_sets_event_store::{Pool, create_id};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

pub const COLUMNS: &str = "shipping_address_id, account_id, label, recipient_name, company, line1, line2, city, \
    state, postal_code, country, phone, email, verification, is_default, is_archived, created_at, updated_at";

/// `GET /accounts/{accountId}/shipping-addresses`
pub async fn all(
    db: &Pool,
    caller: &Caller,
    is_admin: bool,
    given: &str,
    query: &Query,
) -> Result<Answer, Failed> {
    let account = match id(given, "acc", "accountId") {
        Ok(account) => account,
        Err(refused) => return Ok(refused),
    };
    if !is_admin && caller.account_id != account {
        return Ok(crate::forbidden());
    }
    let archived = match query.get("includeArchived") {
        Some("true") => "",
        _ => " AND is_archived = false",
    };
    let sql = format!(
        "SELECT {COLUMNS} FROM identity_shipping_addresses WHERE account_id = $1{archived} \
            ORDER BY is_default DESC, updated_at DESC, label ASC"
    );
    let items = rows::all(db, &sql, &[Bind::Text(account)]).await?;
    let total = items.len() as i64;
    Ok(told(items, total))
}

/// `POST /accounts/:accountId/shipping-addresses/:shippingAddressId/default`, and `/archive`, without a key
pub async fn change(
    commands: &Commands<'_>,
    account: &str,
    id: &str,
    is_kept: bool,
    now: i64,
) -> Result<Answer, Ended> {
    let done = commands.carry_out(account, |book: &Book| {
        let is_archived = book.is_archived(id);
        let is_archived = is_archived.ok_or_else(|| refused("Shipping address not found."))?;
        if !is_kept {
            return Ok(book.archived(account, id, now)?);
        }
        if is_archived {
            let why = "Archived shipping addresses cannot be default.";
            return Err(refused(why));
        }
        Ok(book.chosen(account, id, now)?)
    });
    let version = done.await?.version;
    let status = if is_kept { "default-set" } else { "archived" };
    Ok(Answer::ok(
        json!({ "id": id, "version": version, "status": status }),
    ))
}

pub const INVALID: &str = "Some details are invalid. Check the information you provided.";
pub const UNDELIVERABLE: &str =
    "We could not confirm that mail can be delivered to this address. Check it and try again.";
pub const SUGGESTED: &str = "We found a standardized version of this address. Choose the suggested address or confirm \
    the address as entered.";

/// `addressFromBody`, with the label and the wishes beside it. None where the TypeScript fails to read it.
fn wanted(
    body: &Value,
) -> Option<(
    Option<String>,
    chase_sets_easypost::Address,
    Option<Decision>,
    bool,
)> {
    if body.is_null() {
        return None;
    }
    let or = |name: &str, other: &str| {
        let value = &body[name];
        if value.is_null() { &body[other] } else { value }.clone()
    };
    let country = match &body["country"] {
        Value::Null | Value::Bool(false) => "US".into(),
        Value::String(text) if text.is_empty() => "US".into(),
        Value::Number(number) if number.as_f64() == Some(0.0) => "US".into(),
        country => country.clone(),
    };
    let mut parts = Vec::new();
    for (name, value) in [
        ("name", or("name", "recipientName")),
        ("company", body["company"].clone()),
        ("line1", body["line1"].clone()),
        ("line2", body["line2"].clone()),
        ("city", body["city"].clone()),
        ("state", body["state"].clone()),
        ("postalCode", or("postalCode", "postal_code")),
        ("country", country),
        ("phone", body["phone"].clone()),
        ("email", body["email"].clone()),
        ("label", body["label"].clone()),
    ] {
        let text = coerce::text(Some(&value))?;
        parts.push((name, js::trim(&text).to_owned()));
    }
    let text = |name: &str| {
        let part = parts.iter().find(|part| part.0 == name);
        part.map(|part| part.1.clone()).unwrap_or_default()
    };
    let decision = body[DECISION].as_str().and_then(Decision::named);
    let is_usual = body[IS_USUAL] == true || body[IS_USUAL] == "true";
    let label = Some(text("label")).filter(|label| !label.is_empty());
    Some((label, address_checks::address(text), decision, is_usual))
}

/// `POST /accounts/:accountId/shipping-addresses`, and `PUT` of the one that is named, without a key
pub async fn keep(
    commands: &Commands<'_>,
    easypost: &EasyPost,
    account: &str,
    id: Option<&str>,
    body: &Value,
) -> Result<Answer, Ended> {
    let wanted = wanted(body);
    let (label, address, decision, is_usual) =
        wanted.ok_or_else(|| Failed("an address that cannot be read".into()))?;
    let checked = match address_checks::check(easypost, address, decision).await {
        Verdict::Accepted(checked) => checked,
        Verdict::Undeliverable => {
            let code = "shipping_address_undeliverable";
            return Err(Answer::error(StatusCode::BAD_REQUEST, code, UNDELIVERABLE).into());
        }
        Verdict::Choice(suggested) => {
            let told = json!({
                "error": { "code": "address_standardization_suggested", "message": SUGGESTED },
                "suggestedAddress": suggested.json(),
                "verification": suggested.verification,
                "messages": suggested.verification["messages"],
            });
            return Ok(Answer::new(StatusCode::CONFLICT, told));
        }
    };
    let asked = Asked {
        label,
        checked,
        is_usual,
    };
    let now = changes::now() as i64;
    let made = create_id("adr");
    let named = id.unwrap_or(&made);
    let done = commands.carry_out(account, |book: &Book| {
        let event = match id {
            None => book.added(account, named, &asked, now),
            Some(id) => book.updated(account, id, &asked, now),
        };
        event.map(Some).map_err(|why| match why {
            Refused::Missing(_) => why.into(),
            _ => refused(INVALID),
        })
    });
    let version = done.await?.version;
    let (code, status) = match id {
        None => (StatusCode::CREATED, "added"),
        Some(_) => (StatusCode::OK, "updated"),
    };
    let told = json!({ "id": named, "version": version, "status": status });
    Ok(Answer::new(code, told))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_is_read_as_javascript_reads_it() {
        let read = |body: Value| wanted(&body);
        assert!(read(Value::Null).is_none());
        assert!(read(json!({ "city": { "toString": 1 } })).is_none());
        let (label, address, decision, is_usual) = read(json!({
            "recipientName": " Ada ",
            "line1": 12,
            "line2": " ",
            "city": ["Aus", "tin"],
            "postal_code": 78701,
            "country": 0,
            "phone": false,
            "label": " Home ",
            "makeDefault": "true",
            "addressVerificationDecision": "keep-original",
        }))
        .unwrap();
        assert_eq!(label.as_deref(), Some("Home"));
        assert_eq!(
            (address.name.as_str(), address.line1.as_str()),
            ("Ada", "12")
        );
        assert_eq!((address.line2, address.city.as_str()), (None, "Aus,tin"));
        assert_eq!(
            (address.postal_code.as_str(), address.country.as_str()),
            ("78701", "US")
        );
        assert_eq!(address.phone.as_deref(), Some("false"));
        assert_eq!((decision, is_usual), (Some(Decision::Original), true));
        let (label, address, decision, is_usual) = read(json!({
            "name": "",
            "recipientName": "Ada",
            "makeDefault": 1,
            "addressVerificationDecision": "neither",
        }))
        .unwrap();
        assert_eq!((label, address.name.as_str()), (None, ""));
        assert_eq!((decision, is_usual), (None, false));
    }
}
