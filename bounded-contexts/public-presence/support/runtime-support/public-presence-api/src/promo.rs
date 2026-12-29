//! The messages above the pages of the shop: `promo-bar/read-model/queries.ts`.

use crate::message::Message;
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_projection_runner::time;
use http::StatusCode;
use serde_json::{Map, Value, json};

pub const NOT_FOUND: &str = "Promo bar message was not found.";
const TABLE: &str = "public_presence_promo_bar_messages";
const COLUMNS: &str = "id, title, description, href, link_label, tone, is_active, display_order, \
    floor(extract(epoch FROM starts_at) * 1000)::int8 AS starts_at, \
    floor(extract(epoch FROM ends_at) * 1000)::int8 AS ends_at, \
    created_at::text AS created_at, updated_at::text AS updated_at";

/// `GET /promo-bar-messages`: those to show now.
pub async fn shown(db: &Pool) -> Result<Answer, Failed> {
    let now = now();
    let only = "is_active AND (starts_at IS NULL OR starts_at <= $1::timestamptz) \
        AND (ends_at IS NULL OR ends_at > $1::timestamptz)";
    list(db, only, &[Bind::Text(&now)]).await
}

/// `GET /admin/promo-bar-messages`
pub async fn all(db: &Pool) -> Result<Answer, Failed> {
    list(db, "TRUE", &[]).await
}

async fn list(db: &Pool, only: &str, binds: &[Bind<'_>]) -> Result<Answer, Failed> {
    let sql = format!(
        "SELECT {COLUMNS} FROM {TABLE} WHERE {only} \
        ORDER BY display_order, updated_at DESC, id"
    );
    let rows = rows::all(db, &sql, binds).await?;
    let items = rows.into_iter().map(told).collect::<Result<Vec<_>, _>>()?;
    Ok(Answer::ok(json!({ "items": items })))
}

/// `POST /admin/promo-bar-messages`
pub async fn create(db: &Pool, body: &Value) -> Result<Answer, Failed> {
    let message = match Message::of(body) {
        Ok(message) => message,
        Err(why) => return Ok(refused(why)),
    };
    let now = now();
    let sql = format!(
        "INSERT INTO {TABLE} (id, title, description, href, link_label, tone, is_active, display_order, \
        starts_at, ends_at, created_at, updated_at) \
        VALUES ('pbm_' || replace(gen_random_uuid()::text, '-', ''), $1, $2, $3, $4, $5, $6, $7, \
        $8::timestamptz, $9::timestamptz, $10::timestamptz, $10::timestamptz) RETURNING {COLUMNS}"
    );
    let mut binds = message.binds().to_vec();
    binds.push(Bind::Text(&now));
    let stored = one(db, &sql, &binds).await?.ok_or_else(rows::unread)?;
    Ok(Answer::new(StatusCode::CREATED, stored))
}

/// `PUT /admin/promo-bar-messages/:messageId`, which leaves nothing of what the message was but when it was
/// made.
pub async fn update(db: &Pool, id: &str, body: &Value) -> Result<Answer, Failed> {
    let message = match Message::of(body) {
        Ok(message) => message,
        Err(why) => return Ok(refused(why)),
    };
    let now = now();
    let sql = format!(
        "UPDATE {TABLE} SET title = $1, description = $2, href = $3, link_label = $4, tone = $5, \
        is_active = $6, display_order = $7, starts_at = $8::timestamptz, ends_at = $9::timestamptz, \
        updated_at = $10::timestamptz WHERE id = $11 RETURNING {COLUMNS}"
    );
    let mut binds = message.binds().to_vec();
    binds.extend([Bind::Text(&now), Bind::Text(id)]);
    Ok(found(one(db, &sql, &binds).await?))
}

/// `POST /admin/promo-bar-messages/:messageId/activate` and `/deactivate`
pub async fn show(db: &Pool, id: &str, is_active: bool) -> Result<Answer, Failed> {
    let sql = format!(
        "UPDATE {TABLE} SET is_active = $1, updated_at = $2::timestamptz WHERE id = $3 \
        RETURNING {COLUMNS}"
    );
    let now = now();
    let binds = [Bind::Flag(is_active), Bind::Text(&now), Bind::Text(id)];
    Ok(found(one(db, &sql, &binds).await?))
}

/// `DELETE /admin/promo-bar-messages/:messageId`
pub async fn delete(db: &Pool, id: &str) -> Result<Answer, Failed> {
    let sql = format!("DELETE FROM {TABLE} WHERE id = $1 RETURNING id");
    let gone = rows::all(db, &sql, &[Bind::Text(id)]).await?;
    let told = json!({ "id": id, "status": "deleted" });
    Ok(found((!gone.is_empty()).then_some(told)))
}

async fn one(db: &Pool, sql: &str, binds: &[Bind<'_>]) -> Result<Option<Value>, Failed> {
    let row = rows::all(db, sql, binds).await?.into_iter().next();
    row.map(told).transpose()
}

fn found(message: Option<Value>) -> Answer {
    let missing = || Answer::error(StatusCode::NOT_FOUND, "not_found", NOT_FOUND);
    message.map_or_else(missing, Answer::ok)
}

fn refused(why: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, "validation_failed", why)
}

/// A message, with the time it begins and the time it ends as `toISOString` writes them.
fn told(mut message: Map<String, Value>) -> Result<Value, Failed> {
    for name in ["starts_at", "ends_at"] {
        let at = message.get_mut(name).ok_or_else(rows::unread)?;
        if let Some(ms) = at.as_str() {
            let ms = ms.parse().ok().and_then(time::iso);
            *at = ms.ok_or_else(rows::unread)?.into();
        }
    }
    Ok(message.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_tells_when_it_begins_and_ends_in_its_own_place() {
        let row = |ends: &str| match json!({ "id": 1, "starts_at": null, "ends_at": ends, "z": 2 })
        {
            Value::Object(row) => row,
            _ => unreachable!(),
        };
        assert_eq!(
            told(row("1782950400123")).unwrap().to_string(),
            r#"{"id":1,"starts_at":null,"ends_at":"2026-07-02T00:00:00.123Z","z":2}"#
        );
        // The year 26, and one that has five digits.
        let year = told(row("-61330953600000")).unwrap();
        assert_eq!(year["ends_at"], "0026-07-02T00:00:00.000Z");
        assert_eq!(told(row("253402300800000")), Err(rows::unread()));
    }
}
