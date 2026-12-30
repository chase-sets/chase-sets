//! What a seller says one stamped letter costs them: `sale-earnings/api/stamp-cost.ts` and its route. The last
//! figure they saved stands.

use super::{NEEDS, dollars};
use crate::{NAME, coded, refused, safe, sent, unkept};
use chase_sets_api_mounts::{Answer, Body, Caller, Failed, money, rows};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, Session, append, read_stream,
};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

const SAID: &str = "channels.stamp-cost.set";
/// `maxStampCostCents`
const MOST: i64 = 1_000;

fn stream(account: &str) -> String {
    format!("{NAME}.stamp-cost-{account}")
}

/// `createStampCost`: what one costs in cents, or none for a seller who does not say.
pub async fn read(session: &mut Session, account: &str) -> Result<Option<i64>, Failed> {
    let said = read_stream(session, &stream(account), usize::MAX).await?;
    let Some(last) = said.last() else {
        return Ok(None);
    };
    let is_own = last.kind == SAID && last.for_account_id == account;
    match last.payload.get("cents") {
        Some(Value::Null) if is_own => Ok(None),
        Some(cents) if is_own => {
            let cents = cents.as_f64().and_then(safe).filter(|cents| *cents > 0);
            cents.map(Some).ok_or_else(rows::unread)
        }
        _ => Err(rows::unread()),
    }
}

/// `parseStampCost` of what a body says. None where that is neither an amount nor null.
fn amount(body: &Value) -> Option<Option<i64>> {
    match body.as_object()?.get("amount")? {
        Value::Null => Some(None),
        Value::String(text) => {
            let cents = money::cents(js::trim(text));
            cents.filter(|cents| (1..=MOST).contains(cents)).map(Some)
        }
        _ => None,
    }
}

/// `PUT /sale-earnings/stamp-cost`
pub async fn save(
    db: &Pool,
    caller: &Caller,
    body: Body,
    context: &Context,
) -> Result<Answer, Failed> {
    if !NEEDS.iter().all(|permission| caller.may(permission)) {
        return Ok(refused(StatusCode::FORBIDDEN, "authorization_forbidden"));
    }
    let body = match sent(body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(refused) => return Ok(refused),
    };
    let Some(cents) = amount(&body) else {
        let invalid = coded(StatusCode::BAD_REQUEST, "invalid-input");
        return Ok(unkept(invalid, "no-store"));
    };
    let mut session = db.session().await?;
    // The figure in use is not said again, so a request may be sent twice.
    if read(&mut session, &caller.account_id).await? != cents {
        let events = [NewEvent {
            kind: SAID,
            payload: json!({ "cents": cents }),
            metadata: Value::Null,
        }];
        let appending = Append {
            stream: &stream(&caller.account_id),
            expected: Expected::Any,
            context,
            events: &events,
        };
        append(&mut session, appending).await?;
    }
    let told = dollars(cents.map(|cents| cents as f64));
    let told = Answer::ok(json!({ "stampCost": told }));
    Ok(unkept(told, "no-store"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stamp_costs_an_amount_or_nobody_says() {
        for (said, told) in [
            (json!(null), Some(None)),
            (json!("0.78"), Some(Some(78))),
            (json!(" 0.5\n"), Some(Some(50))),
            (json!("0010"), Some(Some(1_000))),
            (json!("10.01"), None),
            (json!("0"), None),
            (json!("-1"), None),
            (json!("1."), None),
            (json!(".5"), None),
            (json!("0.785"), None),
            (json!(""), None),
            (json!(0.78), None),
        ] {
            assert_eq!(amount(&json!({ "amount": said })), told, "{said}");
        }
        for body in [json!({}), json!([]), json!("0.78"), json!(null)] {
            assert_eq!(amount(&body), None, "{body}");
        }
    }
}
