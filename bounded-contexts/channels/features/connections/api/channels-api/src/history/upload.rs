//! Takes a file of the orders a seller had on TCGplayer: `tcgplayer-orders/api/history-route.ts`, with
//! `recordHistoryFile`. It has no event. What a connector read of an order stands over what a file says.

use super::file::{MOST_BYTES, Order, Problem, parse};
use crate::{coded, digest, read_on, refused, text, unkept, whole};
use chase_sets_api_mounts::{Answer, Body, Caller, Failed, rows};
use chase_sets_event_store::{Param, Pool, Session, Type, now};
use chase_sets_projection_runner::js;
use http::{HeaderMap, StatusCode, header};
use serde_json::{Value, json};

/// `lockTcgplayerSellerAccount`: an account that closes takes the same row, and keeps no history after it.
pub const SELLER: &str = "INSERT INTO channel_tcgplayer_seller_binding_accounts (account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING";
pub const CLOSED: &str = "SELECT (closed_at IS NOT NULL) AS closed FROM channel_tcgplayer_seller_binding_accounts WHERE account_id=$1 FOR UPDATE";

pub const TAKEN: &str = "INSERT INTO channel_order_history_files(account_id,attempt,digest)
       VALUES($1,$2::uuid,$3) ON CONFLICT DO NOTHING RETURNING attempt";
pub const RECEIPT: &str = "SELECT inserted,digest FROM channel_order_history_files WHERE account_id=$1 AND attempt=$2::uuid";
pub const COUNTED: &str =
    "UPDATE channel_order_history_files SET inserted=$3 WHERE account_id=$1 AND attempt=$2::uuid";

/// `recordHistory` for a file, which only adds what nobody has said of an order.
const ADD: &str = "WITH saved AS (
       INSERT INTO channel_order_history(account_id,order_number,sold_at,revision,source,facts)
       SELECT $1,$2,$3::timestamptz,1,'file',$4::jsonb
       WHERE NOT EXISTS (
         SELECT 1 FROM channel_order_observations WHERE account_id=$1 AND order_reference=$2
       )
       ON CONFLICT(account_id,order_number) DO NOTHING
       RETURNING account_id,order_number,revision,source,facts
     ) INSERT INTO channel_order_history_revisions (account_id,order_number,revision,source,facts,observed_at)
       SELECT account_id,order_number,revision,source,facts,$5::timestamptz FROM saved
       ON CONFLICT DO NOTHING RETURNING revision";

fn invalid(status: StatusCode) -> Answer {
    coded(status, "invalid-input")
}

/// What is wrong, and where, for the page to say.
fn problem(problem: Problem) -> Answer {
    let mut answer = coded(StatusCode::BAD_REQUEST, "invalid-history-file");
    let mut error = json!({ "code": "invalid-history-file", "reason": problem.reason });
    if let Some(row) = problem.row {
        error["row"] = row.into();
    }
    if let Some(column) = problem.column {
        error["column"] = column.into();
    }
    answer.body = json!({ "error": error });
    answer
}

/// The one name a caller gives an upload: a random UUID in either case.
fn attempt(headers: &HeaderMap) -> Option<&str> {
    let mut said = headers.get_all("idempotency-key").iter();
    let said = said.next().filter(|_| said.next().is_none())?;
    let text = said.to_str().ok()?;
    let is_uuid = text.len() == 36
        && text.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            14 => byte == b'4',
            19 => b"89abAB".contains(&byte),
            _ => byte.is_ascii_hexdigit(),
        });
    is_uuid.then_some(text)
}

/// `POST /order-history`
pub async fn upload(
    db: &Pool,
    caller: &Caller,
    headers: &HeaderMap,
    body: Body,
) -> Result<Answer, Failed> {
    let needs = ["orders.view", "listings.view", "orders.manage"];
    if !needs.iter().all(|permission| caller.may(permission)) {
        return Ok(refused(StatusCode::FORBIDDEN, "authorization_forbidden"));
    }
    let answer = match body.read_up_to(MOST_BYTES).await {
        Ok(bytes) => taken(db, &caller.account_id, headers, &bytes).await?,
        Err(refused) => refused,
    };
    Ok(unkept(answer, "no-store"))
}

async fn taken(
    db: &Pool,
    account: &str,
    headers: &HeaderMap,
    bytes: &[u8],
) -> Result<Answer, Failed> {
    let kind = headers
        .get(header::CONTENT_TYPE)
        .map(|kind| kind.as_bytes());
    let kind = kind.and_then(|kind| kind.split(|byte| *byte == b';').next());
    if kind != Some(b"text/csv") {
        return Ok(invalid(StatusCode::UNSUPPORTED_MEDIA_TYPE));
    }
    let orders = match parse(bytes) {
        Ok(orders) => orders,
        Err(wrong) => return Ok(problem(wrong)),
    };
    let Some(attempt) = attempt(headers) else {
        return Ok(invalid(StatusCode::BAD_REQUEST));
    };
    let mut session = db.session().await?;
    session.begin().await?;
    let inserted = recorded(&mut session, account, &orders, attempt).await?;
    session.commit().await?;
    Ok(match inserted {
        None => coded(StatusCode::CONFLICT, "attempt-conflict"),
        Some(inserted) => Answer::ok(json!({
            "inserted": inserted,
            "unchanged": orders.len() as i64 - inserted,
        })),
    })
}

/// `recordHistoryFile`: how many orders are new. None for an account that closed, and for a name that was given
/// to another file.
async fn recorded(
    session: &mut Session,
    account: &str,
    orders: &[Order],
    attempt: &str,
) -> Result<Option<i64>, Failed> {
    let told = Value::Array(orders.iter().map(Order::told).collect());
    let digest = digest(&told);
    let binds: [Param<'_>; 3] = [
        (&account, Type::TEXT),
        (&attempt, Type::TEXT),
        (&digest, Type::TEXT),
    ];
    session.execute(SELLER, &binds[..1]).await?;
    let seller = read_on(session, CLOSED, &binds[..1]).await?;
    let is_closed = seller.first().and_then(|row| row["closed"].as_bool());
    if is_closed.ok_or_else(rows::unread)? {
        return Ok(None);
    }
    if session.execute(TAKEN, &binds).await? == 0 {
        let receipt = read_on(session, RECEIPT, &binds[..2]).await?;
        let Some(receipt) = receipt.first() else {
            return Ok(None);
        };
        let is_same = text(receipt, "digest")? == digest;
        let inserted = whole(receipt.get("inserted"))?;
        return Ok(is_same.then_some(inserted));
    }
    let (now, mut inserted) = (now(), 0);
    for (order, told) in orders.iter().zip(told.as_array().into_iter().flatten()) {
        let facts = js::stringify(told);
        let binds: [Param<'_>; 5] = [
            (&account, Type::TEXT),
            (&order.number, Type::TEXT),
            (&order.sold_at, Type::TEXT),
            (&facts, Type::TEXT),
            (&now, Type::TEXT),
        ];
        inserted += read_on(session, ADD, &binds).await?.len() as i64;
    }
    let binds: [Param<'_>; 3] = [
        (&account, Type::TEXT),
        (&attempt, Type::TEXT),
        (&inserted, Type::INT8),
    ];
    session.execute(COUNTED, &binds).await?;
    Ok(Some(inserted))
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::HeaderValue;

    #[test]
    fn an_upload_is_named_once_by_a_random_uuid() {
        let good = "0Aa1b2c3-d4e5-4f60-Ab12-0123456789ab";
        for (said, is_name) in [
            (vec![good], true),
            (vec![], false),
            (vec![good, good], false),
            (vec!["0aa1b2c3-d4e5-5f60-ab12-0123456789ab"], false),
            (vec!["0aa1b2c3-d4e5-4f60-cb12-0123456789ab"], false),
            (vec!["0aa1b2c3-d4e5-4f60-ab12-0123456789a"], false),
            (vec!["0aa1b2c3d4e54f60ab120123456789abcdef"], false),
            (vec!["0aa1b2c3-d4e5-4f60-ab12-0123456789ag"], false),
        ] {
            let mut headers = HeaderMap::new();
            for said in &said {
                headers.append("idempotency-key", HeaderValue::from_static(said));
            }
            assert_eq!(attempt(&headers).is_some(), is_name, "{said:?}");
        }
    }

    #[test]
    fn a_problem_says_only_what_it_knows() {
        for (row, column, told) in [
            (None, None, json!({ "reason": "empty" })),
            (Some(2), None, json!({ "reason": "empty", "row": 2 })),
            (
                Some(3),
                Some("SKU ID"),
                json!({ "reason": "empty", "row": 3, "column": "SKU ID" }),
            ),
        ] {
            let answer = problem(Problem {
                reason: "empty",
                row,
                column: column.map(Into::into),
            });
            assert_eq!(answer.status, StatusCode::BAD_REQUEST);
            let mut error = answer.body["error"].clone();
            let code = error.as_object_mut().unwrap().shift_remove("code");
            assert_eq!(code, Some("invalid-history-file".into()));
            assert_eq!(error, told);
        }
    }
}
