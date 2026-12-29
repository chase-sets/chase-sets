//! The messages above the pages of the shop: `promo-bar/read-model/queries.ts`.

use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_projection_runner::time;
use serde_json::{Map, Value, json};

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
        "SELECT {COLUMNS} FROM public_presence_promo_bar_messages WHERE {only} \
        ORDER BY display_order, updated_at DESC, id"
    );
    let rows = rows::all(db, &sql, binds).await?;
    let items = rows.into_iter().map(told).collect::<Result<Vec<_>, _>>()?;
    Ok(Answer::ok(json!({ "items": items })))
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
