//! How each listing an extension has taken stands at TCGplayer, as far as we know it: `staged-live-basis.ts` of the
//! connector feed, and `readStagedUploads`.
//!
//! What TCGplayer has staged is only what somebody staged, so for a listing that is not there the extension starts
//! from the seller's last Live export. One that is too old, or that a move of ours came after, says nothing.

use crate::{Row, column, count, millis, read_on, text, whole};
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_channels_desired_state_runner::awaiting::{external, parse};
use chase_sets_event_store::{Param, Session, Type};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// `stagedLiveBasisMaxAgeSeconds`
pub const OLDEST_MS: i64 = 25_200_000;
/// `stagedLiveBasisFutureSkewSeconds`
pub const AHEAD_MS: i64 = 300_000;
/// `maxReferenceColumns`
pub const COLUMNS: usize = 64;
/// `stagedLiveBasisMaxEncodedBytes`: what the extension has room for.
pub const LARGEST: usize = 12_288;
/// `stagedLeftoverMaxUploads`
pub const UPLOADS: i64 = 8;

pub const EXPORT: &str = "SELECT snapshot_id, captured_at FROM channel_inventory_snapshots
       WHERE connection_id=$1 AND provider_key='tcgplayer' AND surface='live'
       ORDER BY snapshot_generation DESC LIMIT 1";
pub const LIVE: &str = "SELECT external_key, condition_text, total_quantity, pending_quantity_delta,
              price_amount_minor::text AS price_amount_minor, reference_columns
       FROM channel_inventory_snapshot_rows
       WHERE snapshot_id=$1 AND connection_id=$2 AND surface='live' AND external_key = ANY($3::text[])";
/// What we moved to Live after the export was taken.
pub const MOVED: &str = "SELECT DISTINCT r.channel_listing_id FROM channel_sync_run_rows r
             JOIN channel_sync_runs s ON s.run_id=r.run_id
             WHERE r.channel_listing_id = ANY($1::text[]) AND r.member_kind <> 'refused' AND s.connection_id=$2
               AND s.move_attempted_at IS NOT NULL AND s.move_attempted_at >= $3::timestamptz";
/// The last uploads of each listing, the newest first, and what was seen of each.
pub const UPLOADED: &str = "SELECT channel_listing_id, external_key, condition_text, proven_on_live, proven_in_staged, basis_total_quantity,
            target_quantity, target_price_amount_minor
     FROM (
       SELECT r.channel_listing_id, r.external_key, r.condition_text, s.state='applied' AS proven_on_live,
              (s.state='staged-applied' OR s.move_attempted_at IS NOT NULL) AS proven_in_staged,
              r.basis_total_quantity, r.target_quantity, r.target_price_amount_minor::text AS target_price_amount_minor,
              row_number() OVER (PARTITION BY r.channel_listing_id, r.external_key, r.condition_text
                                 ORDER BY s.sequence DESC, s.run_id DESC) AS newest
       FROM channel_sync_run_rows r JOIN channel_sync_runs s ON s.run_id=r.run_id
       WHERE r.channel_listing_id = ANY($1::text[]) AND r.member_kind='composed' AND s.connection_id=$2
         AND s.basis_kind='connector-readback' AND s.upload_attempted_at IS NOT NULL
     ) AS uploads
     WHERE newest <= $3
     ORDER BY channel_listing_id, newest";

/// What one upload of ours put there.
#[derive(Clone, Copy, Debug)]
struct Upload {
    is_on_live: bool,
    is_in_staged: bool,
    adds: i64,
    price: i64,
}

impl Upload {
    fn of(row: &Row) -> Result<Self, Failed> {
        let is = |name| column(row, name)?.as_bool().ok_or_else(rows::unread);
        Ok(Self {
            is_on_live: is("proven_on_live")?,
            is_in_staged: is("proven_in_staged")?,
            adds: count(row, "target_quantity")? - count(row, "basis_total_quantity")?,
            price: count(row, "target_price_amount_minor")?,
        })
    }
}

/// The listing a row of TCGplayer's is.
fn listing(row: &Row) -> Result<String, Failed> {
    let condition = column(row, "condition_text")?.as_str();
    Ok(external(text(row, "external_key")?, condition))
}

/// `stagedLeftoversOf`: what our uploads may have left waiting. One that was seen there is all there is, one that
/// was seen on Live left nothing, and one that was never seen may not have arrived.
fn leftovers(uploads: &[Upload]) -> Vec<Value> {
    let mut left = Vec::new();
    for upload in uploads.iter().take_while(|upload| !upload.is_on_live) {
        let one = json!({ "addToQuantity": upload.adds, "priceAmountMinor": upload.price });
        if !left.contains(&one) {
            left.push(one);
        }
        if upload.is_in_staged {
            break;
        }
    }
    left
}

/// `readStagedUploads`, by listing, each with the one at TCGplayer that it is now.
async fn uploads(
    db: &mut Session,
    connection: &str,
    named: &HashMap<String, Option<String>>,
) -> Result<HashMap<String, Vec<Upload>>, Failed> {
    let listings: Vec<&str> = named.keys().map(String::as_str).collect();
    let params: [Param<'_>; 3] = [
        (&listings, Type::TEXT_ARRAY),
        (&connection, Type::TEXT),
        (&UPLOADS, Type::INT8),
    ];
    let mut uploads: HashMap<String, Vec<Upload>> = HashMap::new();
    for row in read_on(db, UPLOADED, &params).await? {
        let id = text(&row, "channel_listing_id")?;
        // A listing that is another one at TCGplayer now has nothing of ours there.
        if named.get(id).and_then(Option::as_ref) == Some(&listing(&row)?) {
            let its_own = uploads.entry(id.to_owned()).or_default();
            its_own.push(Upload::of(&row)?);
        }
    }
    Ok(uploads)
}

/// What our uploads may have left waiting of these listings.
pub async fn left(
    db: &mut Session,
    connection: &str,
    named: &HashMap<String, Option<String>>,
) -> Result<HashMap<String, Vec<Value>>, Failed> {
    let uploads = uploads(db, connection, named).await?.into_iter();
    Ok(uploads
        .map(|(listing, its_own)| (listing, leftovers(&its_own)))
        .collect())
}

/// Whether the export is of a time something can be told from it.
fn is_fresh(taken: i64, at: i64) -> bool {
    (-AHEAD_MS..=OLDEST_MS).contains(&(at - taken))
}

fn stale() -> Value {
    json!({ "state": "stale" })
}

fn missing() -> Value {
    json!({ "state": "missing" })
}

/// What an export that counts says of a listing. A row the extension would not read says nothing.
fn stands(row: Option<&Row>) -> Result<Value, Failed> {
    let Some(row) = row else {
        return Ok(missing());
    };
    if count(row, "pending_quantity_delta")? != 0 {
        return Ok(stale());
    }
    let price = match column(row, "price_amount_minor")? {
        Value::Null => None,
        price => Some(whole(Some(price))?),
    };
    let columns = column(row, "reference_columns")?;
    let is_read = columns.as_object().is_some_and(|columns| {
        columns.len() <= COLUMNS
            && columns.iter().all(|(name, cell)| {
                !name.is_empty()
                    && js::length(name) <= 256
                    && cell.as_str().is_some_and(|cell| js::length(cell) <= 1024)
            })
    });
    if !is_read {
        return Ok(stale());
    }
    let basis = json!({
        "state": "fresh",
        "totalQuantity": count(row, "total_quantity")?,
        "priceAmountMinor": price,
        "referenceColumns": columns,
    });
    let has_room = js::stringify(&basis).len() <= LARGEST;
    Ok(if has_room { basis } else { stale() })
}

/// `readStagedLiveBasis`: adds to each of these what is known of its listing.
pub async fn add(
    db: &mut Session,
    connection: &str,
    at: &str,
    members: &mut [Row],
    has_leftovers: bool,
) -> Result<(), Failed> {
    // Of a listing that was taken twice, the last counts.
    let (mut named, mut keys) = (HashMap::new(), HashMap::new());
    for member in members.iter() {
        let listing = text(member, "channelListingId")?.to_owned();
        let of = column(member, "externalListingId")?.as_str();
        if let Some((key, _)) = of.and_then(parse) {
            keys.insert(listing.clone(), key.to_owned());
        }
        named.insert(listing, of.map(str::to_owned));
    }
    let listings: Vec<&str> = named.keys().map(String::as_str).collect();

    let export = read_on(db, EXPORT, &[(&connection, Type::TEXT)]).await?;
    let export = match export.first() {
        Some(row) => Some((text(row, "snapshot_id")?, text(row, "captured_at")?)),
        None => None,
    };
    let (mut live, mut moved) = (HashMap::new(), HashSet::new());
    if let Some((id, taken)) = export {
        let of: Vec<&str> = keys.values().map(String::as_str).collect();
        let params: [Param<'_>; 3] = [
            (&id, Type::TEXT),
            (&connection, Type::TEXT),
            (&of, Type::TEXT_ARRAY),
        ];
        for row in read_on(db, LIVE, &params).await? {
            live.insert(listing(&row)?, row);
        }
        let params: [Param<'_>; 3] = [
            (&listings, Type::TEXT_ARRAY),
            (&connection, Type::TEXT),
            (&taken, Type::TEXT),
        ];
        for row in read_on(db, MOVED, &params).await? {
            moved.insert(text(&row, "channel_listing_id")?.to_owned());
        }
    }
    let uploads = uploads(db, connection, &named).await?;

    let is_fresh = match export {
        Some((_, taken)) => is_fresh(millis(taken)?, millis(at)?),
        None => false,
    };
    for member in members {
        let id = text(member, "channelListingId")?;
        let basis = match named.get(id).and_then(Option::as_ref) {
            Some(of) if keys.contains_key(id) => match is_fresh && !moved.contains(id) {
                true => stands(live.get(of))?,
                false => stale(),
            },
            _ => missing(),
        };
        let its_own = uploads.get(id).map(Vec::as_slice).unwrap_or_default();
        let newest = its_own.first();
        let newest = newest.filter(|upload| upload.is_on_live || upload.is_in_staged);
        member.insert("liveBasis".into(), basis);
        let price = newest.map(|upload| upload.price);
        member.insert("chaseSetsPriceAmountMinor".into(), price.into());
        if has_leftovers {
            let left = leftovers(its_own);
            member.insert("stagedLeftovers".into(), left.into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(change: Value) -> Row {
        let mut row = json!({
            "total_quantity": 4,
            "pending_quantity_delta": 0,
            "price_amount_minor": "150",
            "reference_columns": { "Product Name": "Card" },
        });
        let (Value::Object(row), Value::Object(change)) = (&mut row, change) else {
            unreachable!()
        };
        row.extend(change);
        row.clone()
    }

    #[test]
    fn an_export_counts_for_seven_hours() {
        let at = 1_800_000_000_000;
        for (taken, is_one) in [
            (at, true),
            (at - OLDEST_MS, true),
            (at - OLDEST_MS - 1, false),
            (at + AHEAD_MS, true),
            (at + AHEAD_MS + 1, false),
        ] {
            assert_eq!(is_fresh(taken, at), is_one, "{}", at - taken);
        }
    }

    #[test]
    fn a_row_says_how_a_listing_stands_if_the_extension_can_read_it() {
        let fresh = |price: Value, columns: Value| json!({ "state": "fresh", "totalQuantity": 4, "priceAmountMinor": price, "referenceColumns": columns });
        let of = |change| stands(Some(&row(change))).unwrap();
        let columns = json!({ "Product Name": "Card" });
        assert_eq!(stands(None).unwrap(), missing());
        assert_eq!(of(json!({})), fresh(json!(150), columns.clone()));
        let none = json!({ "price_amount_minor": null });
        assert_eq!(of(none), fresh(Value::Null, columns));
        assert_eq!(of(json!({ "pending_quantity_delta": 1 })), stale());
        let many = |count: usize, length: usize| -> Value {
            let cell = |n| (format!("c{n}"), "x".repeat(length).into());
            Value::Object((0..count).map(cell).collect())
        };
        for (columns, is_read) in [
            (json!({}), true),
            (many(64, 1), true),
            (many(65, 1), false),
            (many(11, 1000), true),
            (many(13, 1000), false),
            (many(1, 1024), true),
            (many(1, 1025), false),
            (json!({ "": "x" }), false),
            (json!({ "a": 1 }), false),
            (json!({ "\u{1f600}".repeat(128): "x" }), true),
            (json!({ "\u{1f600}".repeat(129): "x" }), false),
        ] {
            let said = of(json!({ "reference_columns": columns }));
            assert_eq!(said["state"] == "fresh", is_read, "{columns}");
        }
        // The last byte there is room for.
        let long = |length: usize| {
            let mut columns = many(12, 1000);
            columns["last"] = "x".repeat(length).into();
            fresh(json!(150), columns)
        };
        let length = LARGEST - js::stringify(&long(0)).len();
        for (length, is_read) in [(length, true), (length + 1, false)] {
            let columns = long(length)["referenceColumns"].take();
            let said = of(json!({ "reference_columns": columns }));
            assert_eq!(said["state"] == "fresh", is_read);
        }
    }

    #[test]
    fn an_upload_may_be_there_until_something_was_seen() {
        const LIVE: u8 = 1;
        const STAGED: u8 = 2;
        let of = |uploads: &[(i64, i64, u8)]| {
            let upload = |&(adds, price, seen)| Upload {
                is_on_live: seen == LIVE,
                is_in_staged: seen == STAGED,
                adds,
                price,
            };
            let left = leftovers(&uploads.iter().map(upload).collect::<Vec<_>>());
            let told = |one: &Value| {
                (
                    one["addToQuantity"].as_i64(),
                    one["priceAmountMinor"].as_i64(),
                )
            };
            left.iter()
                .map(told)
                .map(|(adds, price)| (adds.unwrap(), price.unwrap()))
                .collect::<Vec<_>>()
        };
        assert!(of(&[]).is_empty());
        assert!(of(&[(2, 150, LIVE), (4, 150, 0)]).is_empty());
        assert_eq!(of(&[(2, 150, STAGED), (4, 150, 0)]), [(2, 150)]);
        assert_eq!(
            of(&[
                (-2, 150, 0),
                (-2, 150, 0),
                (0, 140, 0),
                (2, 130, STAGED),
                (8, 120, 0)
            ]),
            [(-2, 150), (0, 140), (2, 130)]
        );
    }
}
