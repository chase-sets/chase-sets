//! What somebody changed on eBay itself, and the listings that ended there while they are still for sale
//! here: `readDifferences` of `ebay-publication/api/outside-changes.ts`.

use crate::{Row, column, differences::PAGE, digest, read_on, text, told};
use chase_sets_api_mounts::{
    Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Param, Pool, Session, Type};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

pub const COMPARED: &str = r#"SELECT max(look.compared_at) AS "comparedAt",coalesce(bool_or(link.publish_state IN ('published','delisted')
         AND (look.compared_at IS NULL OR look.compared_at<now()-make_interval(secs=>$3))),false) AS incomplete
     FROM channel_connections connection
     LEFT JOIN (channels_ebay_sale_links sale JOIN channels_channel_listing_links link ON link.connection_id=sale.connection_id
  AND link.listing_id=sale.listing_id AND link.external_listing_id=sale.external_listing_id
  AND link.external_offer_id IS NOT NULL AND sale.ended_at IS NULL
       LEFT JOIN channels_ebay_listing_looks look ON look.connection_id=sale.connection_id AND look.external_listing_id=sale.external_listing_id
  AND look.variation=sale.variation) ON sale.connection_id=connection.connection_id
     WHERE connection.account_id=$1 AND connection.connection_id=$2 AND connection.provider_key='ebay'
       AND connection.status<>'disconnected' GROUP BY connection.connection_id"#;

pub const OPEN: &str = r#"SELECT link.channel_listing_id AS "channelListingId",sale.listing_id AS "listingId",look.finding,
       look.wanted_hash AS "wantedHash",look.observed,look.wanted,listing.item_title AS title,nullif(concat_ws(' · ',nullif(listing.item_subtitle,''),nullif(listing.product_summary,'')),'') AS detail,
       count(*) OVER ()::int AS total
     FROM channels_ebay_sale_links sale JOIN channel_connections connection ON connection.connection_id=sale.connection_id
  AND connection.account_id=sale.account_id AND connection.provider_key='ebay' AND connection.status<>'disconnected' JOIN channels_channel_listing_links link ON link.connection_id=sale.connection_id
  AND link.listing_id=sale.listing_id AND link.external_listing_id=sale.external_listing_id
  AND link.external_offer_id IS NOT NULL AND sale.ended_at IS NULL
  JOIN channels_ebay_listing_looks look ON look.connection_id=sale.connection_id AND look.external_listing_id=sale.external_listing_id
  AND look.variation=sale.variation AND look.confirmed AND look.answer IS NULL
    AND look.wanted_hash=link.last_desired_state_hash AND NOT EXISTS (SELECT 1 FROM channel_outbound_operations operation
  WHERE operation.connection_id=link.connection_id AND operation.channel_listing_id=link.channel_listing_id
    AND operation.status IN ('pending','in-flight'))
     LEFT JOIN channels_listing_publication_facts listing ON listing.listing_id=sale.listing_id
       AND listing.account_id=sale.account_id
     WHERE sale.account_id=$1 AND sale.connection_id=$2
     ORDER BY (look.observed->>'quantity')::bigint<=(look.wanted->>'quantity')::bigint,
       listing.item_title NULLS LAST,link.channel_listing_id LIMIT $3"#;

/// All of them, or those of the listings of a list.
pub const ENDED: &str = r#"SELECT sale.connection_id AS "connectionId",sale.external_listing_id AS "externalListingId",sale.variation,
       sale.listing_id AS "listingId",sale.ended_at AS "endedAt",listing.item_title AS title,nullif(concat_ws(' · ',nullif(listing.item_subtitle,''),nullif(listing.product_summary,'')),'') AS detail,
       count(*) OVER ()::int AS total
     FROM channels_ebay_sale_links sale JOIN channel_connections connection ON connection.connection_id=sale.connection_id
  AND connection.account_id=sale.account_id AND connection.provider_key='ebay' AND connection.status<>'disconnected'
  JOIN channels_listing_publication_facts listing ON listing.listing_id=sale.listing_id
    AND listing.account_id=sale.account_id AND listing.listing_status='active'
  LEFT JOIN channels_ebay_listing_looks look ON look.connection_id=sale.connection_id AND look.external_listing_id=sale.external_listing_id
  AND look.variation=sale.variation
     WHERE sale.account_id=$1 AND sale.connection_id=$2 AND sale.ended_at>now()-interval '2592000 seconds'
  AND (look.end_seen_at IS NULL OR look.end_seen_at<sale.ended_at)
  AND NOT EXISTS (SELECT 1 FROM channels_ebay_sale_links newer WHERE newer.connection_id=sale.connection_id
    AND newer.listing_id=sale.listing_id AND (newer.ended_at IS NULL OR newer.ended_at>sale.ended_at))
       AND ($4::text[] IS NULL OR sale.listing_id=ANY($4))
     ORDER BY sale.ended_at DESC,sale.listing_id LIMIT $3"#;

/// `ebayListingLooks.staleMs`, in seconds
pub const STALE: i64 = 43_200;

/// What waits for the seller, or none for a connection that is not this seller's eBay.
pub async fn read(db: &Pool, account: &str, id: &str) -> Result<Option<Value>, Failed> {
    let of = |last| [Bind::Text(account), Bind::Text(id), Bind::Whole(last)];
    let compared = rows::all(db, COMPARED, &of(STALE)).await?;
    let Some(compared) = compared.first() else {
        return Ok(None);
    };
    let open = rows::all(db, OPEN, &of(PAGE)).await?;
    let ended = ended(&mut db.session().await?, account, id, PAGE, None).await?;
    let all = |rows: &[Row], one: fn(&Row) -> Result<Value, Failed>| {
        rows.iter().map(one).collect::<Result<Vec<_>, _>>()
    };
    Ok(Some(json!({
        "providerKey": "ebay",
        "comparedAt": told(compared, "comparedAt")?,
        "incomplete": told(compared, "incomplete")?,
        "total": total(&open)?,
        "otherCount": 0,
        "rows": all(&open, changed)?,
        "ended": { "total": total(&ended)?, "rows": all(&ended, over)? },
    })))
}

/// The listings that ended and that the seller has not seen end. `only` names those that are asked for.
pub async fn ended(
    session: &mut Session,
    account: &str,
    id: &str,
    most: i64,
    only: Option<&[&str]>,
) -> Result<Vec<Row>, Failed> {
    let binds: [Param<'_>; 4] = [
        (&account, Type::TEXT),
        (&id, Type::TEXT),
        (&most, Type::INT8),
        (&only, Type::TEXT_ARRAY),
    ];
    read_on(session, ENDED, &binds).await
}

/// How many there are, of which these are the first.
fn total(rows: &[Row]) -> Result<Value, Failed> {
    rows.first().map_or(Ok(0.into()), |row| told(row, "total"))
}

fn changed(row: &Row) -> Result<Value, Failed> {
    let key = format!(
        "0.{}.{}.{}",
        text(row, "finding")?,
        text(row, "wantedHash")?,
        text(row, "channelListingId")?,
    );
    let observed = column(row, "observed")?;
    Ok(json!({
        "key": key,
        "title": told(row, "title")?,
        "detail": told(row, "detail")?,
        "currency": observed.pointer("/price/currency").ok_or_else(rows::unread)?,
        "onChannel": side(observed)?,
        "inChaseSets": side(column(row, "wanted")?)?,
        // eBay counts its own sales, and those are taken off before anything is called different.
        "maybeSold": false,
        "listingId": told(row, "listingId")?,
    }))
}

/// `EbayListingValues`
fn side(values: &Value) -> Result<Value, Failed> {
    let minor = values.pointer("/price/amountMinor").and_then(Value::as_f64);
    let price = js::to_fixed_2(minor.ok_or_else(rows::unread)? / 100.0);
    let quantity = values.get("quantity").ok_or_else(rows::unread)?;
    Ok(json!({ "price": price, "quantity": quantity }))
}

/// `endedKey`: one that ended has no values to compare; its key carries zeros in their place.
pub fn end_key(row: &Row) -> Result<String, Failed> {
    let of = |name| text(row, name);
    let end = json!([of("externalListingId")?, of("variation")?, of("endedAt")?]);
    Ok(format!("0.{}.{:064}.{}", digest(&end), 0, of("listingId")?))
}

fn over(row: &Row) -> Result<Value, Failed> {
    Ok(json!({
        "key": end_key(row)?,
        "title": told(row, "title")?,
        "detail": told(row, "detail")?,
        "endedAt": told(row, "endedAt")?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(value: Value) -> Row {
        value.as_object().unwrap().clone()
    }

    #[test]
    fn a_change_on_ebay_says_both_sides() {
        let stored = row(json!({
            "channelListingId": "chl_1",
            "listingId": "lst_1",
            "finding": "a",
            "wantedHash": "b",
            "observed": { "price": { "amountMinor": 1205, "currency": "USD" }, "quantity": 1 },
            "wanted": { "price": { "amountMinor": 1000, "currency": "USD" }, "quantity": 3 },
            "title": "Pikachu",
            "detail": null,
            "total": 1,
        }));
        let told = json!({
            "key": "0.a.b.chl_1",
            "title": "Pikachu",
            "detail": null,
            "currency": "USD",
            "onChannel": { "price": "12.05", "quantity": 1 },
            "inChaseSets": { "price": "10.00", "quantity": 3 },
            "maybeSold": false,
            "listingId": "lst_1",
        });
        assert_eq!(changed(&stored).unwrap(), told);
        let mut unread = stored;
        unread["wanted"] = json!({ "quantity": 3 });
        assert!(changed(&unread).is_err());
    }

    #[test]
    fn a_listing_that_ended_is_named_by_its_end() {
        let stored = row(json!({
            "externalListingId": "110",
            "variation": "",
            "listingId": "lst_1",
            "endedAt": "2026-12-01T00:00:00.000Z",
            "title": null,
            "detail": "Base Set",
            "total": 1,
        }));
        // `lookDigest(["110", "", "2026-12-01T00:00:00.000Z"])`
        let digest = "bf48b37bea1e54bd7489c6d1a5b2151f4f6e5c1714d66069c4d1f7fd20543434";
        let told = json!({
            "key": format!("0.{digest}.{}.lst_1", "0".repeat(64)),
            "title": null,
            "detail": "Base Set",
            "endedAt": "2026-12-01T00:00:00.000Z",
        });
        assert_eq!(over(&stored).unwrap(), told);
    }

    #[test]
    fn a_total_is_that_of_the_first_row_or_nothing() {
        assert_eq!(total(&[]).unwrap(), 0);
        assert_eq!(total(&[row(json!({ "total": 52 }))]).unwrap(), 52);
    }
}
