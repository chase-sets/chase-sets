//! An account's web notifications: `infrastructure/web-notifications/index.ts`.

use chase_sets_api_mounts::{Query, coerce};
use chase_sets_event_store::{DbError, Row, Session, Type, column, now};
use serde_json::{Value, json};

const PAGE: &str = "SELECT notification_id, delivery_id, user_id, account_id, message_type, criticality, title, body, action_href, correlation_id, source_idempotency_key, \
    to_char(read_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), \
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') \
    FROM web_notifications WHERE account_id = $1 AND ($2 OR read_at IS NULL) \
    ORDER BY created_at DESC, notification_id DESC LIMIT $3 OFFSET $4";

const UNREAD: &str =
    "SELECT COUNT(*) FROM web_notifications WHERE account_id = $1 AND read_at IS NULL";

/// The first time a notification is read is the one that stays.
const READ: &str = "UPDATE web_notifications SET read_at = $1::timestamptz \
    WHERE account_id = $2 AND read_at IS NULL AND ($3 IS NULL OR delivery_id = $3)";

/// Which of an account's notifications a caller is shown.
#[derive(Debug, Eq, PartialEq)]
pub struct Page {
    include_read: bool,
    limit: i64,
    offset: i64,
}

impl Page {
    /// What a write answers with.
    pub const NEWEST: Self = Self {
        include_read: true,
        limit: 25,
        offset: 0,
    };

    /// None for a limit or an offset that is no number, and for an offset no table reaches.
    pub fn asked(query: &Query) -> Option<Self> {
        let whole = |name, or: i64| {
            let number = query.get(name).map_or(or as f64, coerce::number_of);
            (!number.is_nan()).then(|| number.floor())
        };
        let (limit, offset) = (whole("limit", 25)?, whole("offset", 0)?.max(0.0));
        // 2^63, which is one more than `BIGINT` holds.
        (offset < i64::MAX as f64).then(|| Self {
            include_read: query.get("includeRead") != Some("false"),
            limit: limit.clamp(1.0, 100.0) as i64,
            offset: offset as i64,
        })
    }
}

/// A page, and how many notifications the account has not read in all.
pub async fn read(db: &mut Session, account: &str, page: &Page) -> Result<Value, DbError> {
    let rows = db
        .query(
            PAGE,
            &[
                (&account, Type::TEXT),
                (&page.include_read, Type::BOOL),
                (&page.limit, Type::INT8),
                (&page.offset, Type::INT8),
            ],
        )
        .await?;
    let items = rows.iter().map(item).collect::<Result<Vec<_>, _>>()?;
    let unread = unread(db, account).await?;
    Ok(json!({ "items": items, "count": items.len(), "unread": unread }))
}

pub async fn unread(db: &mut Session, account: &str) -> Result<i64, DbError> {
    let rows = db.query(UNREAD, &[(&account, Type::TEXT)]).await?;
    column(rows.first().ok_or(DbError::Column)?, 0)
}

/// Marks one of the account's notifications read, or all of them. One it does not have is none.
pub async fn mark_read(
    db: &mut Session,
    account: &str,
    delivery: Option<&str>,
) -> Result<(), DbError> {
    db.execute(
        READ,
        &[
            (&now(), Type::TEXT),
            (&account, Type::TEXT),
            (&delivery, Type::TEXT),
        ],
    )
    .await
    .map(drop)
}

fn item(row: &Row) -> Result<Value, DbError> {
    let text = |at| column::<&str>(row, at);
    let maybe = |at| column::<Option<&str>>(row, at);
    Ok(json!({
        "notificationId": column::<i64>(row, 0)?.to_string(),
        "deliveryId": text(1)?,
        "userId": maybe(2)?,
        "accountId": maybe(3)?,
        "messageType": text(4)?,
        "criticality": text(5)?,
        "title": text(6)?,
        "body": text(7)?,
        "actionHref": maybe(8)?,
        "correlationId": text(9)?,
        "sourceIdempotencyKey": text(10)?,
        "readAt": maybe(11)?,
        "createdAt": text(12)?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_is_asked_for_as_in_javascript() {
        let page = |include_read, limit, offset| {
            Some(Page {
                include_read,
                limit,
                offset,
            })
        };
        for (query, asked) in [
            ("", Some(Page::NEWEST)),
            ("limit=&offset=", page(true, 1, 0)),
            ("limit=2.9&offset=3.9", page(true, 2, 3)),
            ("limit=0&offset=-1", page(true, 1, 0)),
            ("limit=-Infinity&offset=-Infinity", page(true, 1, 0)),
            ("limit=1e9&offset=1e3", page(true, 100, 1_000)),
            ("limit=Infinity", page(true, 100, 0)),
            ("limit=%207+&offset=0x10", page(true, 7, 16)),
            ("limit=1&limit=2", page(true, 1, 0)),
            ("includeRead=false", page(false, 25, 0)),
            ("includeRead=False", Some(Page::NEWEST)),
            ("includeRead=0&includeRead=false", Some(Page::NEWEST)),
            (
                "offset=9223372036854774784",
                page(true, 25, 9_223_372_036_854_774_784),
            ),
            ("offset=9223372036854775807", None),
            ("offset=Infinity", None),
            ("offset=1,0", None),
            ("limit=ten", None),
        ] {
            assert_eq!(Page::asked(&Query::parse(Some(query))), asked, "{query}");
        }
    }
}
