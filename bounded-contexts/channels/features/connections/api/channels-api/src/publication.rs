//! How each connection publishes a seller's listings, and what of it waits for the seller:
//! `listing-composition/read-model/queries.ts`.

use crate::{Row, column, count, cursor, refused, safe, text, texts, told, whole};
use chase_sets_api_mounts::{
    Answer, Failed, Query, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::{Value, json};

pub const CONNECTIONS: &str = "SELECT connection.connection_id,connection.provider_key,connection.environment,connection.status,
       CASE WHEN settings.connection_id IS NULL THEN 'missing' ELSE 'configured' END AS settings_state,
       COUNT(mapping.source_key) FILTER (WHERE mapping.review_status NOT IN ('accepted','auto-accepted')) AS review_count
     FROM channels_connection_facts AS connection
     LEFT JOIN channels_connection_publication_settings AS settings ON settings.connection_id=connection.connection_id
     LEFT JOIN channels_channel_mappings AS mapping ON mapping.connection_id=connection.connection_id
     WHERE connection.account_id=$1
     GROUP BY connection.connection_id,connection.provider_key,connection.environment,connection.status,settings.connection_id
     ORDER BY connection.connection_id";

pub const SETTINGS: &str = "SELECT title_prefix,title_suffix,description_footer,category_allowlist,excluded_listing_ids,publish_quantity_cap,
            low_stock_withhold_units,price_increase_percent,minimum_price_amount_minor,unmatched_condition
      FROM channels_connection_publication_settings WHERE connection_id=$1";

pub const MESSAGE: &str = "SELECT enabled, template FROM channels_connection_shipped_message_settings WHERE connection_id=$1";

pub const MAPPINGS: &str = "WITH queue AS MATERIALIZED (
       SELECT connection_id,dimension,source_key,target_key,confidence_tier,review_status,provenance,evidence,last_stream_version
       FROM channels_channel_mappings
       WHERE connection_id=$1 AND review_status NOT IN ('accepted','auto-accepted')
     ), page AS (
       SELECT * FROM queue
       WHERE (($2::text IS NULL) OR (dimension,source_key)>($2,$3))
       ORDER BY dimension,source_key LIMIT $4
     )
     SELECT COALESCE(jsonb_agg(page ORDER BY dimension,source_key),'[]'::jsonb) AS page_rows,
       (SELECT COUNT(*) FROM queue) AS total
     FROM page";

pub const BLOCKED: &str = "SELECT link.listing_id,link.channel_listing_id,listing.item_title,link.blocking_reason_codes,
            COUNT(*) OVER () AS total
     FROM channels_channel_listing_links AS link
     LEFT JOIN channels_listing_publication_facts AS listing ON listing.listing_id=link.listing_id
     WHERE link.connection_id=$1 AND link.publish_state='blocked'
       AND (link.external_listing_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM channel_connections connection
         WHERE connection.connection_id=link.connection_id AND connection.provider_key='ebay'))
     ORDER BY link.listing_id LIMIT $2";

pub const WRITTEN: &str = "SELECT GREATEST(
       COALESCE((SELECT last_stream_version FROM channels_connection_publication_settings WHERE connection_id=$1),0),
       COALESCE((SELECT last_stream_version FROM channels_connection_shipped_message_settings WHERE connection_id=$1),0),
       COALESCE((SELECT MAX(last_stream_version) FROM channels_channel_mappings WHERE connection_id=$1),0)
     ) AS last_stream_version";

/// `defaultShippedMessageTemplate`
pub const SHIPPED: &str = "Your order has shipped. Track it here: {trackingLink}";

/// `blockedListingPageLimit`
const BLOCKED_ROWS: i64 = 25;

/// The providers `compositionProfiles` has a profile for, each of them for both environments and
/// without a template of its own for a listing's title or description.
const COMPOSED: [&str; 2] = ["tcgplayer", "ebay"];

/// `GET /publication`
pub async fn list(db: &Pool, account: &str) -> Result<Answer, Failed> {
    Ok(Answer::ok(
        json!({ "items": connections(db, account).await? }),
    ))
}

/// `listChannelPublicationConnections`
async fn connections(db: &Pool, account: &str) -> Result<Vec<Value>, Failed> {
    let found = rows::all(db, CONNECTIONS, &[Bind::Text(account)]).await?;
    found.iter().map(connection).collect()
}

fn connection(row: &Row) -> Result<Value, Failed> {
    let provider = text(row, "provider_key")?;
    Ok(json!({
        "connectionId": told(row, "connection_id")?,
        "providerKey": provider,
        "environment": told(row, "environment")?,
        "connectionStatus": told(row, "status")?,
        "settingsState": told(row, "settings_state")?,
        "syncAvailable": COMPOSED.contains(&provider),
        "usesListingText": false,
        "reviewCount": count(row, "review_count")?,
    }))
}

/// `parseLimit`, held as `readChannelMappingReviewQueue` holds it.
fn limit(query: &Query) -> i64 {
    let limit = query.get("limit").map_or(50.0, coerce::number_of);
    safe(limit).unwrap_or(50).clamp(1, 200)
}

/// `decodeCursor`: where the page before ended, or the first page for what is no cursor.
fn after(query: &Query) -> Option<(String, String)> {
    let given = query.get("cursor").filter(|cursor| !cursor.is_empty())?;
    let value = cursor::read(given)?;
    let said = |at: usize| value.as_array()?.get(at)?.as_str().map(str::to_owned);
    said(0).zip(said(1))
}

/// `GET /publication/{connectionId}`
pub async fn single(db: &Pool, account: &str, id: &str, query: &Query) -> Result<Answer, Failed> {
    let connections = connections(db, account).await?;
    let mut connections = connections.into_iter();
    let Some(connection) = connections.find(|connection| connection["connectionId"] == id) else {
        return Ok(refused(StatusCode::NOT_FOUND, "not_found"));
    };
    let which = [Bind::Text(id)];
    let kept = rows::all(db, SETTINGS, &which).await?;
    let shipped = rows::all(db, MESSAGE, &which).await?;
    let review = review(db, id, query).await?;
    let blocked = rows::all(db, BLOCKED, &[Bind::Text(id), Bind::Whole(BLOCKED_ROWS)]).await?;
    let written = rows::all(db, WRITTEN, &which).await?;
    let written = written
        .first()
        .and_then(|row| row.get("last_stream_version"));
    Ok(Answer::ok(json!({
        "connection": connection,
        "settings": kept.first().map(settings).transpose()?,
        "shippedMessage": message(shipped.first())?,
        "mappingReview": review,
        "blockedListings": blocked_listings(&blocked)?,
        "configurationStreamVersion": whole(written)?,
    })))
}

/// `readSettings`. The last two are left out while they are off.
fn settings(row: &Row) -> Result<Value, Failed> {
    let allowed = column(row, "category_allowlist")?;
    let mut settings = json!({
        "titlePrefix": told(row, "title_prefix")?,
        "titleSuffix": told(row, "title_suffix")?,
        "descriptionFooter": told(row, "description_footer")?,
        "categoryAllowlist": (!allowed.is_null()).then(|| texts(allowed)),
        "excludedListingIds": texts(column(row, "excluded_listing_ids")?),
        "publishQuantityCap": told(row, "publish_quantity_cap")?,
        "lowStockWithholdUnits": told(row, "low_stock_withhold_units")?,
        "priceIncreasePercent": told(row, "price_increase_percent")?,
    });
    for (name, kept) in [
        ("minimumPriceAmountMinor", "minimum_price_amount_minor"),
        ("unmatchedCondition", "unmatched_condition"),
    ] {
        let value = told(row, kept)?;
        if !value.is_null() {
            settings[name] = value;
        }
    }
    Ok(settings)
}

fn message(row: Option<&Row>) -> Result<Value, Failed> {
    Ok(match row {
        None => json!({ "enabled": true, "template": SHIPPED, "isDefault": true }),
        Some(row) => json!({
            "enabled": told(row, "enabled")?,
            "template": told(row, "template")?,
            "isDefault": false,
        }),
    })
}

/// `readChannelMappingReviewQueue`
async fn review(db: &Pool, id: &str, query: &Query) -> Result<Value, Failed> {
    let limit = limit(query);
    let after = after(query);
    let (dimension, key) = match &after {
        Some((dimension, key)) => (Some(dimension.as_str()), Some(key.as_str())),
        None => (None, None),
    };
    let binds = [
        Bind::Text(id),
        Bind::Maybe(dimension),
        Bind::Maybe(key),
        Bind::Whole(limit + 1),
    ];
    let found = rows::all(db, MAPPINGS, &binds).await?;
    let found = found.first().ok_or_else(rows::unread)?;
    let mappings = column(found, "page_rows")?.as_array();
    let mappings = mappings.ok_or_else(rows::unread)?;
    let limit = limit as usize;
    let page = &mappings[..mappings.len().min(limit)];
    let items: Vec<Value> = page.iter().map(mapping).collect::<Result<_, _>>()?;
    let last = page.last().filter(|_| mappings.len() > limit);
    let next = last.map(|last| cursor::written(&json!([last["dimension"], last["source_key"]])));
    Ok(json!({
        "items": items,
        "nextCursor": next,
        "completeness": { "kind": "complete", "total": count(found, "total")? },
    }))
}

fn mapping(row: &Value) -> Result<Value, Failed> {
    let row = row.as_object().ok_or_else(rows::unread)?;
    Ok(json!({
        "connectionId": told(row, "connection_id")?,
        "dimension": told(row, "dimension")?,
        "sourceKey": told(row, "source_key")?,
        "targetKey": told(row, "target_key")?,
        "confidenceTier": told(row, "confidence_tier")?,
        "reviewStatus": told(row, "review_status")?,
        "provenance": told(row, "provenance")?,
        "evidence": told(row, "evidence")?,
        "lastStreamVersion": whole(row.get("last_stream_version"))?,
    }))
}

/// `readChannelPublicationBlockedListings`
fn blocked_listings(found: &[Row]) -> Result<Value, Failed> {
    let item = |row: &Row| -> Result<Value, Failed> {
        Ok(json!({
            "listingId": told(row, "listing_id")?,
            "channelListingId": told(row, "channel_listing_id")?,
            "itemTitle": told(row, "item_title")?,
            "blockingReasonCodes": texts(column(row, "blocking_reason_codes")?),
        }))
    };
    let items: Vec<Value> = found.iter().map(item).collect::<Result<_, _>>()?;
    let total = whole(found.first().and_then(|row| row.get("total")))?;
    Ok(json!({ "items": items, "total": total }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn query(raw: &str) -> Query {
        Query::parse(Some(raw))
    }

    #[test]
    fn a_limit_that_is_none_is_the_usual_one() {
        for (raw, told) in [
            ("", 50),
            ("limit=7", 7),
            ("limit=0", 1),
            ("limit=", 1),
            ("limit=-3", 1),
            ("limit=1e3", 200),
            ("limit=1.5", 50),
            ("limit=ten", 50),
            ("limit=Infinity", 50),
        ] {
            assert_eq!(limit(&query(raw)), told, "{raw}");
        }
    }

    #[test]
    fn a_cursor_that_is_none_starts_over() {
        let cursor = cursor::written(&json!(["condition", "Near Mint"]));
        let told = Some(("condition".to_owned(), "Near Mint".to_owned()));
        assert_eq!(after(&query(&format!("cursor={cursor}"))), told);
        for raw in ["", "cursor=", "cursor=abc", "cursor=e30", "cursor=WyJhIl0"] {
            assert_eq!(after(&query(raw)), None, "{raw}");
        }
    }

    #[test]
    fn a_connection_without_a_message_of_its_own_has_the_usual_one() {
        let usual = message(None).unwrap();
        assert_eq!(
            (&usual["template"], &usual["isDefault"]),
            (&json!(SHIPPED), &json!(true))
        );
        let row = json!({ "enabled": false, "template": "Sent" });
        let own = json!({ "enabled": false, "template": "Sent", "isDefault": false });
        assert_eq!(message(row.as_object()).unwrap(), own);
    }

    #[test]
    fn only_a_provider_listings_are_composed_for_can_be_synced() {
        for (provider, told) in [("tcgplayer", true), ("ebay", true), ("etsy", false)] {
            let row = json!({
                "connection_id": "chn_1",
                "provider_key": provider,
                "environment": "sandbox",
                "status": "active",
                "settings_state": "missing",
                "review_count": "3",
            });
            let connection = connection(row.as_object().unwrap()).unwrap();
            assert_eq!(connection["syncAvailable"], told, "{provider}");
            assert_eq!(connection["reviewCount"], 3);
        }
    }

    #[test]
    fn nothing_blocked_is_none_of_none() {
        assert_eq!(
            blocked_listings(&[]).unwrap(),
            json!({ "items": [], "total": 0 })
        );
    }
}
